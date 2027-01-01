import type { NextApiRequest, NextApiResponse } from 'next';

import { buildBackendUrlFromBase } from '@/utils/app/backendApi';
import { parseMcpApprovalResult } from '@/utils/app/mcpApproval';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import { updateJsonAtomically } from '@/server/atomicJson';
import {
  getNatBaseUrl,
  resolveAsyncBackendBaseUrls,
} from '@/server/chat/backendSelection';
import { isValidConversationId } from '@/server/chat/conversationId';
import {
  type ApprovalExecutionState,
  mcpApprovalStatusKey,
  buildMcpApprovalPreview,
  getMcpApprovalPreview,
  type McpApprovalPreview,
  McpApprovalDecisionError,
  resolveMcpApprovalDecision,
  revokeMcpApprovalToken,
} from '@/server/chat/mcpApproval';
import { saveMcpApprovalResult } from '@/server/chat/mcpApprovalResult';
import { buildNatRequestHeaders } from '@/server/chat/natMessages';
import type { AsyncJobRequest } from '@/server/chat/types';
import { saveOAuthCallbackTarget } from '@/server/mcpOAuth';
import { requireAuthenticatedUser } from '@/server/session/_utils';
import { jsonGet, jsonSetWithExpiry, sessionKey } from '@/server/session/redis';
import { JOB_ID_PATTERN } from '@/server/session/redisShared';

const APPROVAL_STATUS_TTL_SECONDS = 7 * 24 * 60 * 60;
const EXECUTION_START_TIMEOUT_MS = 135_000;
const EXECUTION_POLL_TIMEOUT_MS = 15_000;
// `cancelled`: the backend stopped the approved operation (for example at
// shutdown) before it confirmed success; its state is unknown like `failed`.
const TERMINAL_STATUSES = ['completed', 'failed', 'denied', 'cancelled'];

function logApprovalEvent(
  event: 'decision' | 'result',
  userId: string,
  approval: McpApprovalPreview | undefined,
  value: string,
): void {
  if (!approval) return;
  console.info(`[SECURITY] MCP approval ${event}`, {
    actor: userId,
    value,
    serverName: approval.serverName,
    toolName: approval.toolName,
    target: approval.target,
    argumentsSha256: approval.argumentsSha256,
    timestamp: new Date().toISOString(),
  });
}

async function persistState(state: ApprovalExecutionState): Promise<void> {
  await jsonSetWithExpiry(
    mcpApprovalStatusKey(state.userId, state.requestId),
    state,
    APPROVAL_STATUS_TTL_SECONDS,
  );
}

async function returnState(
  res: NextApiResponse,
  state: ApprovalExecutionState,
  status = 200,
) {
  // Persist execution output before delivering it to chat. A failed save can
  // then be retried by a status read without replaying the approved operation.
  let conversationPending =
    state.status === 'completed' &&
    Boolean(state.conversationId && state.approval) &&
    !state.resultSaved;
  if (conversationPending) {
    try {
      if (
        await saveMcpApprovalResult({
          userId: state.userId,
          requestId: state.requestId,
          conversationId: state.conversationId!,
          approval: state.approval!,
          result: state.result,
        })
      ) {
        await updateJsonAtomically<ApprovalExecutionState>(
          mcpApprovalStatusKey(state.userId, state.requestId),
          (current) =>
            current &&
            current.userId === state.userId &&
            current.requestId === state.requestId &&
            current.conversationId === state.conversationId
              ? { ...current, resultSaved: true }
              : null,
          APPROVAL_STATUS_TTL_SECONDS,
        );
        conversationPending = false;
      }
    } catch {
      console.warn('MCP approval result delivery will be retried');
    }
  }
  return res.status(status).json({
    status: state.status,
    authUrl: state.authUrl,
    error: state.error,
    approval: state.approval,
    result: state.result,
    conversationPending,
    ...(state.status === 'completed' &&
    state.conversationId &&
    !conversationPending
      ? { savedConversationId: state.conversationId }
      : {}),
  });
}

async function loadOwnedJob(
  jobId: unknown,
  userId: string,
): Promise<AsyncJobRequest | null> {
  if (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId)) return null;
  const job = (await jsonGet(
    sessionKey(['async-job-request', jobId]),
  )) as AsyncJobRequest | null;
  if (
    job &&
    (job.userId !== userId ||
      job.jobId !== jobId ||
      !isValidConversationId(job.conversationId))
  ) {
    throw new McpApprovalDecisionError(
      'This approval does not match the original job.',
    );
  }
  return job;
}

async function handlePost(
  req: NextApiRequest,
  res: NextApiResponse,
  requestId: string,
  userId: string,
) {
  const decision = req.body?.decision;
  if (decision !== 'approved' && decision !== 'denied') {
    return res
      .status(400)
      .json({ error: 'Decision must be approved or denied' });
  }

  const { jobId, conversationId: requestedConversation } = req.body;
  if (
    (jobId !== undefined &&
      (typeof jobId !== 'string' || !JOB_ID_PATTERN.test(jobId))) ||
    (requestedConversation !== undefined &&
      !isValidConversationId(requestedConversation))
  ) {
    return res.status(400).json({ error: 'Invalid approval origin' });
  }

  let job: AsyncJobRequest | null;
  let conversationId: string;
  let resolved: Awaited<ReturnType<typeof resolveMcpApprovalDecision>>;
  try {
    job = await loadOwnedJob(jobId, userId);
    if (
      job &&
      requestedConversation &&
      job.conversationId !== requestedConversation
    ) {
      throw new McpApprovalDecisionError(
        'This approval belongs to another conversation.',
      );
    }
    // The saved marker survives expiry of the job record. Verify it against
    // the original pending record before minting an execution token.
    const origin = job?.conversationId ?? requestedConversation;
    if (!isValidConversationId(origin)) {
      throw new McpApprovalDecisionError(
        'Open the original chat to review this action.',
      );
    }
    conversationId = origin;
    resolved = await resolveMcpApprovalDecision(requestId, decision, userId, {
      jobId,
      conversationId,
    });
  } catch (error) {
    if (error instanceof McpApprovalDecisionError) {
      return res.status(409).json({ error: error.message });
    }
    throw error;
  }
  const approval = buildMcpApprovalPreview(resolved.pending);
  logApprovalEvent('decision', userId, approval, decision);

  if (decision === 'denied') {
    const state: ApprovalExecutionState = {
      requestId,
      userId,
      decision,
      status: 'denied',
      conversationId,
      approval,
      resultLogged: true,
      updatedAt: Date.now(),
    };
    logApprovalEvent('result', userId, approval, 'denied');
    await persistState(state);
    return res.status(200).json({ status: state.status });
  }

  const approvalToken = resolved.approvalToken!;
  const backendBaseUrl = job
    ? getNatBaseUrl(job)
    : (await resolveAsyncBackendBaseUrls())[0];
  const natSessionId = job?.natSessionId || userId;
  const executeUrl = buildBackendUrlFromBase(
    backendBaseUrl,
    `/v1/mcp-approvals/${encodeURIComponent(requestId)}/execute`,
  );

  let response: Response;
  try {
    response = await fetchWithTimeout(
      executeUrl,
      {
        method: 'POST',
        redirect: 'error',
        headers: buildNatRequestHeaders(
          userId,
          { 'Content-Type': 'application/json' },
          natSessionId,
          job?.timezone,
          conversationId,
          resolved.pending.job_id ?? requestId,
          approvalToken,
        ),
        body: JSON.stringify({
          server_name: resolved.pending.server_name,
          tool_name: resolved.pending.tool_name,
          canonical_arguments: resolved.pending.canonical_arguments,
          arguments_sha256: resolved.pending.arguments_sha256,
        }),
      },
      EXECUTION_START_TIMEOUT_MS,
    );
  } catch (error) {
    await revokeMcpApprovalToken(userId, approvalToken).catch(() => {});
    await persistState({
      requestId,
      userId,
      decision,
      status: 'failed',
      approval,
      resultLogged: true,
      backendBaseUrl,
      natSessionId,
      timezone: job?.timezone,
      conversationId,
      error: 'The approved operation could not reach the backend',
      updatedAt: Date.now(),
    }).catch(() => {});
    logApprovalEvent('result', userId, approval, 'backend-unreachable');
    throw error;
  }

  const payload = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (!response.ok && response.status !== 202) {
    await revokeMcpApprovalToken(userId, approvalToken).catch(() => {});
    const error =
      typeof payload.error === 'string'
        ? payload.error
        : typeof payload.detail === 'string'
        ? payload.detail
        : 'The approved operation failed';
    await persistState({
      requestId,
      userId,
      decision,
      status: 'failed',
      approval,
      resultLogged: true,
      backendBaseUrl,
      natSessionId,
      timezone: job?.timezone,
      conversationId,
      error,
      updatedAt: Date.now(),
    });
    logApprovalEvent('result', userId, approval, `failed:${response.status}`);
    return res.status(response.status).json({
      status: 'failed',
      error,
    });
  }

  const state: ApprovalExecutionState = {
    requestId,
    userId,
    decision,
    status: typeof payload.status === 'string' ? payload.status : 'running',
    approval,
    backendBaseUrl,
    natSessionId,
    timezone: job?.timezone,
    conversationId,
    jobId: resolved.pending.job_id,
    executionId:
      typeof payload.executionId === 'string' ? payload.executionId : undefined,
    authUrl: typeof payload.authUrl === 'string' ? payload.authUrl : undefined,
    oauthState:
      typeof payload.oauthState === 'string' ? payload.oauthState : undefined,
    result:
      payload.status === 'completed'
        ? parseMcpApprovalResult(payload.result)
        : undefined,
    updatedAt: Date.now(),
  };
  // The backend waits for fast operations, so execute can already be final.
  // Polling skips terminal states; record the audit result here instead.
  const terminal = TERMINAL_STATUSES.includes(state.status);
  if (terminal) state.resultLogged = true;
  if (state.oauthState && state.authUrl) {
    await saveOAuthCallbackTarget(
      state.oauthState,
      backendBaseUrl,
      requestId,
      userId,
    );
  }
  await persistState(state);
  if (terminal) logApprovalEvent('result', userId, approval, state.status);
  return returnState(res, state, response.status);
}

async function handleGet(
  res: NextApiResponse,
  requestId: string,
  userId: string,
  conversationId?: string,
) {
  const state = (await jsonGet(
    mcpApprovalStatusKey(userId, requestId),
  )) as ApprovalExecutionState | null;
  if (!state || state.userId !== userId || state.requestId !== requestId) {
    try {
      const approval = await getMcpApprovalPreview(
        requestId,
        userId,
        undefined,
        conversationId,
      );
      return res.status(200).json({ status: 'pending', approval });
    } catch (error) {
      if (error instanceof McpApprovalDecisionError) {
        return res.status(404).json({ error: error.message });
      }
      throw error;
    }
  }
  if (
    conversationId &&
    state.conversationId &&
    conversationId !== state.conversationId
  )
    return res.status(404).json({ error: 'Approval not found' });
  if (
    !state.executionId ||
    !state.backendBaseUrl ||
    TERMINAL_STATUSES.includes(state.status)
  ) {
    return returnState(res, state);
  }

  const response = await fetchWithTimeout(
    buildBackendUrlFromBase(
      state.backendBaseUrl,
      `/executions/${encodeURIComponent(state.executionId)}`,
    ),
    {
      method: 'GET',
      redirect: 'error',
      headers: buildNatRequestHeaders(
        userId,
        {},
        state.natSessionId,
        state.timezone,
        state.conversationId,
        state.jobId ?? requestId,
      ),
    },
    EXECUTION_POLL_TIMEOUT_MS,
  );
  const payload = (await response.json().catch(() => ({}))) as Record<
    string,
    unknown
  >;
  if (!response.ok) {
    return res.status(response.status).json({
      error: 'Unable to read approved operation status',
    });
  }

  let shouldLog = false;
  const updated = await updateJsonAtomically<ApprovalExecutionState>(
    mcpApprovalStatusKey(userId, requestId),
    (current) => {
      shouldLog = false;
      if (
        !current ||
        current.userId !== userId ||
        current.requestId !== requestId ||
        current.conversationId !== state.conversationId
      )
        return null;
      // Another poll may have committed a terminal result while this backend
      // request was in flight. Never replace it with an older observation.
      if (
        current.executionId !== state.executionId ||
        TERMINAL_STATUSES.includes(current.status)
      )
        return current;
      const next = {
        ...current,
        status:
          typeof payload.status === 'string' ? payload.status : current.status,
        authUrl:
          typeof payload.auth_url === 'string'
            ? payload.auth_url
            : current.authUrl,
        oauthState:
          typeof payload.oauth_state === 'string'
            ? payload.oauth_state
            : current.oauthState,
        error: typeof payload.error === 'string' ? payload.error : undefined,
        result:
          payload.status === 'completed'
            ? parseMcpApprovalResult(payload.result)
            : current.result,
        updatedAt: Date.now(),
      };
      shouldLog = !next.resultLogged && TERMINAL_STATUSES.includes(next.status);
      if (shouldLog) next.resultLogged = true;
      return next;
    },
    APPROVAL_STATUS_TTL_SECONDS,
  );
  if (!updated)
    return res.status(404).json({ error: 'Approval status has expired' });
  if (shouldLog) {
    logApprovalEvent('result', userId, updated.approval, updated.status);
  }
  if (updated.oauthState && updated.authUrl) {
    await saveOAuthCallbackTarget(
      updated.oauthState,
      updated.backendBaseUrl!,
      requestId,
      userId,
    );
  }
  return returnState(res, updated);
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  const requestId = Array.isArray(req.query.requestId)
    ? req.query.requestId[0]
    : req.query.requestId;
  if (!requestId || !/^[A-Za-z0-9_-]{12,128}$/.test(requestId)) {
    return res.status(400).json({ error: 'Invalid approval request ID' });
  }

  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (req.method === 'POST') {
      const site = req.headers?.['sec-fetch-site'];
      const type = req.headers?.['content-type'];
      if (
        (site && site !== 'same-origin') ||
        (type && type.split(';')[0].trim().toLowerCase() !== 'application/json')
      ) {
        return res
          .status(403)
          .json({ error: 'Use the approval in the original chat.' });
      }
      return await handlePost(req, res, requestId, session.username);
    }
    if (req.method === 'GET') {
      const conversationId = req.query.conversationId;
      if (
        conversationId !== undefined &&
        !isValidConversationId(conversationId)
      )
        return res.status(400).json({ error: 'Invalid conversation ID' });
      return await handleGet(res, requestId, session.username, conversationId);
    }
    res.setHeader('Allow', ['GET', 'POST']);
    return res.status(405).json({ error: 'Method not allowed' });
  } catch {
    console.error('MCP approval execution failed');
    return res.status(502).json({
      status: 'failed',
      error: 'The approved operation could not reach the backend',
    });
  }
}
