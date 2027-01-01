'use client';

import {
  IconAlertTriangle,
  IconCheck,
  IconExternalLink,
  IconLoader2,
  IconShieldCheck,
  IconX,
} from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import {
  formatMcpApprovalResult,
  matchesMcpApproval,
  type GithubContinuation,
  requiresAdditionalMcpConfirmation,
  parseMcpApprovalResult,
  type McpApprovalResult,
  type McpApprovalMarker,
} from '@/utils/app/mcpApproval';

import type { McpApprovalPreview } from '@/server/chat/mcpApproval';

type ApprovalState =
  | 'checking'
  | 'pending'
  | 'submitting'
  | 'running'
  | 'oauth_required'
  | 'completed'
  | 'denied'
  | 'failed';

// The backend can also report `cancelled`: it stopped the approved operation
// before it confirmed success, which the card presents like a failure.
function approvalState(status: unknown): ApprovalState {
  return status === 'cancelled' ? 'failed' : (status as ApprovalState);
}

interface McpApprovalCardProps {
  conversationId?: string;
  approval: McpApprovalMarker;
  jobId?: string;
  onContinueGithub?: (result: GithubContinuation) => void;
}

export function McpApprovalCard({
  approval,
  jobId,
  conversationId,
  onContinueGithub,
}: McpApprovalCardProps) {
  const [state, setState] = useState<ApprovalState>('checking');
  const [authUrl, setAuthUrl] = useState<string | undefined>();
  const [error, setError] = useState<string | undefined>();
  const [details, setDetails] = useState<McpApprovalPreview | undefined>();
  const [result, setResult] = useState<McpApprovalResult | undefined>();
  const [conversationPending, setConversationPending] = useState(false);
  const [confirmingHighImpact, setConfirmingHighImpact] = useState(false);
  const decisionStarted = useRef(false);
  const continueAfterSave = useRef(false);
  const statusReadSequence = useRef(0);
  const latestStatusApplied = useRef(0);
  const requiresAdditionalConfirmation =
    details && requiresAdditionalMcpConfirmation(details);
  const invalidateStatusReads = useCallback(() => {
    latestStatusApplied.current = ++statusReadSequence.current;
  }, []);

  // Only the tab that submitted this approval can start a follow-up. A
  // saved result may replace this card over WebSocket before HTTP returns.
  const deliverResult = useCallback(
    (payload: {
      status: string;
      savedConversationId?: string;
      approval?: McpApprovalPreview;
      result?: unknown;
    }) => {
      if (
        !continueAfterSave.current ||
        !conversationId ||
        payload.status !== 'completed' ||
        payload.savedConversationId !== conversationId ||
        payload.approval?.serverName !== 'github_mcp_server'
      )
        return;
      continueAfterSave.current = false;
      onContinueGithub?.({
        requestId: approval.requestId,
        content: formatMcpApprovalResult(
          payload.approval,
          parseMcpApprovalResult(payload.result),
        ),
      });
    },
    [approval.requestId, conversationId, onContinueGithub],
  );

  const readStatus = useCallback(async () => {
    const read = ++statusReadSequence.current;
    try {
      const response = await fetch(
        `/api/mcp-approvals/${encodeURIComponent(approval.requestId)}` +
          (conversationId
            ? `?conversationId=${encodeURIComponent(conversationId)}`
            : ''),
        { credentials: 'include', cache: 'no-store' },
      );
      if (response.status === 404) {
        if (read < latestStatusApplied.current) return;
        latestStatusApplied.current = read;
        setState('failed');
        setError('This approval request is missing or has expired.');
        return;
      }
      const payload = await response.json();
      if (response.ok) deliverResult(payload);
      if (read < latestStatusApplied.current) return;
      if (!response.ok) throw new Error(payload.error || 'Status check failed');
      // An unfinished newer poll must not starve responses that take longer
      // than the polling interval. Only a newer applied response wins.
      latestStatusApplied.current = read;
      // Conversation text can supply a marker but cannot describe or
      // downgrade the action being approved.
      if (
        payload.status === 'pending' &&
        (!payload.approval || !matchesMcpApproval(approval, payload.approval))
      ) {
        setDetails(undefined);
        setState('failed');
        setError(
          'This review no longer matches the requested action. Reopen the original chat.',
        );
        return;
      }
      setState(approvalState(payload.status));
      setResult(parseMcpApprovalResult(payload.result));
      setConversationPending(payload.conversationPending === true);
      setAuthUrl(
        typeof payload.authUrl === 'string' ? payload.authUrl : undefined,
      );
      setError(typeof payload.error === 'string' ? payload.error : undefined);
      if (payload.approval && typeof payload.approval === 'object') {
        setDetails(payload.approval as McpApprovalPreview);
      }
    } catch (error) {
      if (read >= latestStatusApplied.current) {
        latestStatusApplied.current = read;
        throw error;
      }
    }
  }, [approval, conversationId, deliverResult]);

  useEffect(() => {
    void readStatus().catch(() => {});
    return invalidateStatusReads;
  }, [invalidateStatusReads, readStatus]);

  useEffect(() => {
    // Keep reading while the first status is unknown too: a transient failure
    // would otherwise leave the decision buttons unreachable.
    if (
      !['checking', 'running', 'oauth_required'].includes(state) &&
      !conversationPending
    )
      return;
    const timer = window.setInterval(() => {
      void readStatus().catch((statusError) => {
        setError(
          statusError instanceof Error
            ? statusError.message
            : 'Status check failed',
        );
      });
    }, 1500);
    return () => window.clearInterval(timer);
  }, [readStatus, state, conversationPending]);

  const decide = async (decision: 'approved' | 'denied') => {
    if (!details || !matchesMcpApproval(approval, details)) return;
    if (
      decision === 'approved' &&
      requiresAdditionalConfirmation &&
      !confirmingHighImpact
    ) {
      setConfirmingHighImpact(true);
      return;
    }
    if (decisionStarted.current) return;
    decisionStarted.current = true;
    invalidateStatusReads();
    setState('submitting');
    setError(undefined);
    try {
      const response = await fetch(
        `/api/mcp-approvals/${encodeURIComponent(approval.requestId)}`,
        {
          method: 'POST',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ decision, jobId, conversationId }),
        },
      );
      const payload = await response.json();
      if (!response.ok) {
        throw new Error(payload.error || 'Approval could not be resolved');
      }
      continueAfterSave.current = decision === 'approved';
      deliverResult(payload);
      setError(typeof payload.error === 'string' ? payload.error : undefined);
      setState(approvalState(payload.status));
      setResult(parseMcpApprovalResult(payload.result));
      setConversationPending(payload.conversationPending === true);
      if (typeof payload.authUrl === 'string') {
        setAuthUrl(payload.authUrl);
      }
    } catch (decisionError) {
      decisionStarted.current = false;
      setState('failed');
      setError(
        decisionError instanceof Error
          ? decisionError.message
          : 'Approval could not be resolved',
      );
    }
  };

  const busy = ['checking', 'submitting', 'running'].includes(state);

  return (
    <div className="rounded-2xl rounded-tl-lg border border-nvidia-green/25 bg-dark-bg-secondary/90 px-4 py-4">
      <div className="flex items-start gap-3">
        <IconShieldCheck
          size={20}
          className="mt-0.5 flex-shrink-0 text-nvidia-green"
        />
        <div className="min-w-0 flex-1">
          <div className="font-medium text-dark-text-primary">
            {state === 'completed'
              ? 'Action completed'
              : state === 'failed'
              ? 'Action stopped'
              : state === 'denied'
              ? 'Action denied'
              : busy && state !== 'checking'
              ? 'Action in progress'
              : 'Approval required'}
          </div>
          <div className="mt-1 text-sm text-dark-text-secondary">
            {details?.action}
          </div>
          <div className="mt-1 text-xs text-dark-text-muted">
            The exact action and argument hash are locked to this request.
            Credentials and sensitive free text are redacted below.
          </div>

          {details && (
            <div className="mt-3 rounded-lg border border-separator/70 bg-fill/[0.04] p-3 text-xs text-dark-text-secondary">
              <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
                <dt className="text-dark-text-muted">Server</dt>
                <dd className="break-all font-mono">{details.serverName}</dd>
                <dt className="text-dark-text-muted">Tool</dt>
                <dd className="break-all font-mono">{details.toolName}</dd>
                <dt className="text-dark-text-muted">Target</dt>
                <dd className="break-all">{details.target}</dd>
                <dt className="text-dark-text-muted">Argument hash</dt>
                <dd className="break-all font-mono">
                  {details.argumentsSha256}
                </dd>
              </dl>
              <div className="mt-3 text-dark-text-muted">Arguments</div>
              <pre className="mt-1 max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-dark-bg-primary/50 p-2 font-mono text-dark-text-primary">
                {JSON.stringify(details.arguments, null, 2)}
              </pre>
            </div>
          )}

          {error && (
            <div role="alert" className="mt-3 text-xs text-primary">
              {error}
            </div>
          )}

          {state === 'completed' && (
            <div className="mt-3 text-sm">
              <div className="flex items-center gap-1.5 text-nvidia-green">
                <IconCheck size={16} /> Operation completed
              </div>
              {conversationPending && (
                <div role="status">Saving the result to chat…</div>
              )}
              <pre className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap break-words rounded-md bg-dark-bg-primary/50 p-2 font-mono text-dark-text-primary">
                {result
                  ? result.content || 'The operation returned no output.'
                  : 'The operation completed, but its output is unavailable.'}
              </pre>
            </div>
          )}
          {state === 'denied' && (
            <div className="mt-3 flex items-center gap-1.5 text-sm text-dark-text-muted">
              <IconX size={16} /> Operation denied; no action was taken
            </div>
          )}
          {busy && (
            <div
              role="status"
              className="mt-3 flex items-center gap-1.5 text-sm text-dark-text-muted"
            >
              <IconLoader2 size={16} className="animate-spin" />
              {state === 'checking'
                ? 'Loading approval…'
                : state === 'submitting'
                ? 'Starting operation…'
                : 'Running operation…'}
            </div>
          )}
          {state === 'oauth_required' && authUrl && (
            <a
              href={authUrl}
              target="_blank"
              rel="noreferrer"
              className="mt-3 inline-flex items-center gap-1.5 rounded-lg bg-action px-3 py-2 text-sm font-medium text-on-action hover:bg-action-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
            >
              Authorize Google Docs <IconExternalLink size={14} />
            </a>
          )}

          {state === 'pending' &&
            details &&
            matchesMcpApproval(approval, details) && (
              <div className="mt-4">
                {onContinueGithub &&
                  details.serverName === 'github_mcp_server' && (
                    <p className="mb-3 text-sm text-dark-text-secondary">
                      After this action succeeds, the agent will continue your
                      request. Each new write needs your approval.
                    </p>
                  )}
                {confirmingHighImpact && (
                  <div
                    role="alert"
                    className="mb-3 flex items-start gap-2 rounded-lg border border-nvidia-yellow/40 bg-nvidia-yellow/10 p-3 text-xs text-dark-text-primary"
                  >
                    <IconAlertTriangle
                      size={16}
                      className="mt-0.5 flex-shrink-0 text-nvidia-yellow"
                    />
                    This is a high-impact operation. Review the server, target,
                    and redacted arguments, then confirm once more.
                  </div>
                )}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    onClick={() => void decide('approved')}
                    className="rounded-lg bg-action px-4 py-2 text-sm font-medium text-on-action hover:bg-action-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                  >
                    {confirmingHighImpact ? 'Confirm approval' : 'Approve'}
                  </button>
                  <button
                    type="button"
                    onClick={() => void decide('denied')}
                    className="rounded-lg border border-separator/70 px-4 py-2 text-sm font-medium text-dark-text-primary hover:bg-fill/[0.05] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-separator/70"
                  >
                    Deny
                  </button>
                </div>
              </div>
            )}
        </div>
      </div>
    </div>
  );
}
