import { isMcpApprovalMarkerMessage } from '@/utils/app/mcpApproval';
import {
  resolveTimezoneFromHeaders,
  stripTimezoneHeaders,
  withInternalBackendAuth,
  withTimezoneHeader,
} from '@/utils/server/backendAuth';

import { isValidConversationId } from './conversationId';

import { JOB_ID_PATTERN } from '@/server/session/redisShared';
import { createHash } from 'node:crypto';

// The request scope is the job ID; the backend's run identity alphabet is the
// same one every job-scoped route accepts.
const REQUEST_SCOPE_PATTERN = JOB_ID_PATTERN;
const APPROVAL_TOKEN_PATTERN = /^[A-Za-z0-9_-]{20,128}$/;

function priorToolActivity(steps: unknown): string {
  if (!Array.isArray(steps)) return '';
  const names = new Set<string>();
  for (const step of steps) {
    const event = step?.payload;
    if (event?.event_type !== 'TOOL_END') continue;
    const name = event.name;
    if (typeof name !== 'string' || !/^[a-zA-Z0-9_-]{1,64}$/.test(name))
      continue;
    names.add(name);
    if (names.size === 24) break;
  }
  if (!names.size) return '';
  const list = [...names].join(', ');
  return `\n\n[Prior turn activity: tools with recorded results include ${list}. This list may be incomplete. Results can include errors.]`;
}

// Normalize messages for the OpenAI-compatible /v1/chat/completions backend.
// Preserves the full conversation history (both user and assistant turns) so
// follow-ups like "convert your last response to HTML" have actual context.
// Strips Daedalus-internal fields that aren't part of the OpenAI schema so the
// backend agent and downstream LLMs receive a clean payload.
export function buildBoundedMessagesForNat(
  messages: any[],
  storedMessages: any[] = [],
): any[] {
  if (!Array.isArray(messages)) return messages;

  const savedAnswers = new Map(
    storedMessages
      .filter((m) => m?.id && (m.role === 'assistant' || m.role === 'agent'))
      .map((m) => [m.id, m]),
  );
  return messages
    .map((message) => {
      if (!message || typeof message !== 'object') return null;

      const rawRole = typeof message.role === 'string' ? message.role : '';
      const role = rawRole === 'agent' ? 'assistant' : rawRole;
      if (role !== 'user' && role !== 'assistant') {
        return null;
      }

      const content =
        typeof message.content === 'string' ? message.content : '';
      // Drop assistant messages with empty content — Bedrock/Claude reject
      // ContentBlock entries whose `text` field is blank.
      if (role === 'assistant' && !content.trim()) {
        return null;
      }
      // Approval cards are application state, not conversation text. Never
      // replay their protocol marker into a later model request.
      if (role === 'assistant' && isMcpApprovalMarkerMessage(content)) {
        return null;
      }

      const saved = role === 'assistant' ? savedAnswers.get(message.id) : null;
      const activity =
        typeof saved?.content === 'string' &&
        saved.content.trim() === content.trim()
          ? priorToolActivity(saved.intermediateSteps)
          : '';
      return { role, content: content + activity };
    })
    .filter(Boolean);
}

export function buildNatSessionId(username: string): string {
  // NAT uses this cookie as the per-user MCP/OAuth cache key. Keep it opaque,
  // but stable across turns so a completed Google authorization remains usable
  // for the authenticated user instead of starting a new OAuth flow per job.
  return `daedalus-user-${createHash('sha256')
    .update(username)
    .digest('hex')
    .slice(0, 32)}`;
}

export function buildNatRequestHeaders(
  username: string,
  headers: Record<string, string> = {},
  natSessionId?: string,
  timezone?: string,
  conversationId?: string,
  requestId?: string,
  approvalToken?: string,
): Record<string, string> {
  const {
    Cookie: existingCookie,
    cookie: lowercaseExistingCookie,
    ...restHeaders
  } = headers;
  const sessionId = natSessionId?.trim() || username;
  const natCookie = `nat-session=${encodeURIComponent(sessionId)}`;
  const cookieHeader = existingCookie || lowercaseExistingCookie;
  const resolvedTimezone = timezone || resolveTimezoneFromHeaders(headers);
  const conversationCandidate = conversationId?.trim();
  const trustedConversationId =
    conversationCandidate && isValidConversationId(conversationCandidate)
      ? conversationCandidate
      : undefined;
  const requestCandidate = requestId?.trim();
  const trustedRequestId =
    requestCandidate && REQUEST_SCOPE_PATTERN.test(requestCandidate)
      ? requestCandidate
      : undefined;
  const approvalCandidate = approvalToken?.trim();
  const trustedApprovalToken =
    approvalCandidate && APPROVAL_TOKEN_PATTERN.test(approvalCandidate)
      ? approvalCandidate
      : undefined;

  return withInternalBackendAuth(
    withTimezoneHeader(
      {
        ...stripTimezoneHeaders(restHeaders),
        'x-user-id': username,
        ...(trustedConversationId
          ? { 'x-conversation-id': trustedConversationId }
          : {}),
        ...(trustedRequestId
          ? { 'x-daedalus-request-id': trustedRequestId }
          : {}),
        ...(trustedApprovalToken
          ? { 'x-daedalus-approval-token': trustedApprovalToken }
          : {}),
        Cookie: cookieHeader ? `${cookieHeader}; ${natCookie}` : natCookie,
      },
      resolvedTimezone,
    ),
  );
}
