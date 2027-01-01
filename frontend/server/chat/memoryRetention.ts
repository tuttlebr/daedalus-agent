import {
  buildBackendBaseUrlForMode,
  buildBackendUrlFromBase,
} from '@/utils/app/backendApi';
import { isMcpApprovalMarkerMessage } from '@/utils/app/mcpApproval';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';
import { Logger } from '@/utils/logger';

import {
  finalizationJournalKey,
  type JobFinalizationJournal,
} from './jobState';
import {
  AuthorityRejected,
  proposeRetention,
  retentionOperation,
  retentionStatus,
  usingRetentionAuthority,
} from './retentionAuthority';

import { buildNatRequestHeaders } from '@/server/chat/natMessages';
import {
  getRedis,
  jsonGet,
  jsonSetWithExpiry,
  sessionKey,
} from '@/server/session/redis';
import { v4 as uuidv4 } from 'uuid';

const logger = new Logger('MemoryRetention');
const RETENTION_RECORD_TTL_SECONDS = 30 * 24 * 60 * 60;
const RETENTION_TIMEOUT_MS = 30 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 20_000;
const POLL_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000, 60_000];
const RETAIN_MAX_PART_CHARS = 5_500;
// A submission holds turn text only until the backend accepts it or the
// retention deadline passes; this TTL bounds it if no worker polls.
const SUBMISSION_TTL_SECONDS = 24 * 60 * 60;
// Enough to ride out a backend restart (about two minutes with the poll
// backoff) without retrying a turn indefinitely.
const MAX_SUBMISSION_ATTEMPTS = 6;
// Other statuses do not change on retry: the runtime answers 503 when memory
// is not enabled, and 4xx for a request it will never accept.
const RETRYABLE_SUBMISSION_STATUSES = new Set([408, 429, 500, 502, 504]);

class RetentionRejectedError extends Error {
  constructor(readonly status?: number) {
    super(
      status === undefined
        ? 'memory retention returned no operation ID'
        : `memory retention returned HTTP ${status}`,
    );
    this.name = 'RetentionRejectedError';
  }
}

export type MemoryRetentionStatus =
  | 'accepted'
  | 'pending'
  | 'processing'
  | 'completed'
  | 'zero_fact'
  | 'failed'
  | 'cancelled'
  | 'not_found'
  | 'timed_out';

export interface MemoryRetentionRecord {
  jobId: string;
  userId: string;
  operationId: string;
  authorityTicket?: string;
  status: MemoryRetentionStatus;
  acceptedAt: number;
  updatedAt: number;
  completedAt?: number;
  unitIdsCount?: number;
  extractionErrorsCount?: number;
  retryCount: number;
  retrySubmitted: boolean;
  notFoundCount: number;
  pollIndex: number;
}

export interface MemoryRetentionHealth {
  total: number;
  counts: Record<MemoryRetentionStatus, number>;
  recent: Array<Omit<MemoryRetentionRecord, 'userId' | 'authorityTicket'>>;
  attention: Pick<
    MemoryRetentionRecord,
    'jobId' | 'operationId' | 'status' | 'updatedAt'
  >[];
}

// Keep isolated work outside every legacy queue, including after rollback.
// Drain or reconcile legacy submissions before migrating the owner's workers.
const queueVersion = () => (usingRetentionAuthority() ? 'v2' : 'v1');
const queueKey = () =>
  sessionKey(['memory-retention', 'queue', queueVersion()]);
// Submissions have their own queue: a poller from an earlier version drops
// queue entries that have no accepted record, which a submission lacks.
const submissionQueueKey = () =>
  sessionKey(['memory-retention', 'submission-queue', queueVersion()]);
const submissionKey = (jobId: string) =>
  sessionKey(['memory-retention', 'submission', queueVersion(), jobId]);
const recordKey = (jobId: string) =>
  sessionKey(['memory-retention', 'record', queueVersion(), jobId]);
const recordLockKey = (jobId: string) =>
  sessionKey(['memory-retention', 'lock', queueVersion(), jobId]);
const userIndexKey = (userId: string) =>
  sessionKey(['memory-retention', 'user', userId, queueVersion()]);

/**
 * A completed turn waiting to be sent to the backend's memory service. The
 * finalization journal write that records the attempt creates it, so chat
 * completion never waits for the memory service; the worker's retention poll
 * sends it. The backend derives the stored document and its operation from the
 * request ID and content, so a repeated send after a lost reply is idempotent.
 */
export interface MemoryRetentionSubmission {
  version: 1;
  jobId: string;
  userId: string;
  conversationId: string;
  assistantMessageId: string;
  userContent: string;
  assistantContent: string;
  createdAt: number;
  attempts: number;
}

type AuthoritySubmission = Pick<
  MemoryRetentionSubmission,
  'jobId' | 'userId' | 'createdAt' | 'attempts'
> & {
  version: 2;
  ticket?: string;
};
type Submission = MemoryRetentionSubmission | AuthoritySubmission;

export interface MemoryRetentionSubmissionWrite {
  key: string;
  queueKey: string;
  value: string;
  ttlSeconds: number;
  dueAt: number;
}

/** The turn's request, then the steering directions applied to its answer.
 * The stream reader appends each direction as a user message, so the last
 * user message alone can be a direction without the request it changed. */
function turnUserParts(messages: unknown): {
  request: string;
  directions: string[];
} {
  const none = { request: '', directions: [] };
  if (!Array.isArray(messages)) return none;
  const userText = (message: any): string =>
    message?.role === 'user' && typeof message?.content === 'string'
      ? message.content
      : '';
  const isDirection = (message: any) =>
    Boolean(message?.metadata?.steeringCommandId);
  let index = messages.length - 1;
  while (
    index >= 0 &&
    (!userText(messages[index]) || isDirection(messages[index]))
  )
    index -= 1;
  if (index < 0) return none;
  return {
    request: userText(messages[index]),
    directions: messages
      .slice(index + 1)
      .filter(
        (message: any) =>
          isDirection(message) &&
          message.metadata.steeringStatus === 'applied' &&
          userText(message),
      )
      .map(userText),
  };
}

const LONE_SURROGATE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g;

/**
 * Bound text without splitting a surrogate pair. JSON.stringify writes a lone
 * surrogate as an escape such as `\ud83d`, which the runtime's strict JSON
 * parser rejects with 422; that status is permanent, so the turn would never
 * be retained. Lone surrogates already in the input become U+FFFD.
 */
export function clipRetentionText(value: string, maxChars: number): string {
  const wellFormed = value.replace(LONE_SURROGATE, '\uFFFD');
  if (wellFormed.length <= maxChars) return wellFormed;
  const clipped = wellFormed.slice(0, maxChars);
  return /[\uD800-\uDBFF]$/.test(clipped) ? clipped.slice(0, -1) : clipped;
}

function sanitizeRetentionText(value: string): string {
  return clipRetentionText(
    value
      .replace(
        /\[(?:IDENTITY|MEMORY_CONTEXT|SOURCE_POLICY)\][\s\S]*?(?=\n\[[A-Z_]+\]|$)/gi,
        '',
      )
      .replace(/data:[^\s)\]]+/gi, '[embedded data omitted]')
      .replace(/redis(?:s)?:\/\/[^\s)\]]+/gi, '[internal reference omitted]')
      .trim(),
    RETAIN_MAX_PART_CHARS,
  );
}

interface CompletedTurn {
  jobId: string;
  userId: string;
  conversationId: string;
  assistantMessageId: string;
  messages: unknown;
  content: string;
  createdAt: number;
}

function sanitizedTurn(input: CompletedTurn): MemoryRetentionSubmission | null {
  if (isMcpApprovalMarkerMessage(input.content)) return null;
  const turn = turnUserParts(input.messages);
  const request = sanitizeRetentionText(turn.request);
  if (!request) return null;
  // Sanitize each part: identity scrubbing runs to the end of its text.
  const userContent = clipRetentionText(
    [
      request,
      ...turn.directions
        .map(sanitizeRetentionText)
        .filter(Boolean)
        .map((direction) => `Direction while answering: ${direction}`),
    ].join('\n\n'),
    RETAIN_MAX_PART_CHARS,
  );
  return {
    version: 1,
    jobId: input.jobId,
    userId: input.userId,
    conversationId: input.conversationId,
    assistantMessageId: input.assistantMessageId,
    userContent,
    assistantContent: sanitizeRetentionText(input.content),
    createdAt: input.createdAt,
    attempts: 0,
  };
}

/** The journal and this reference commit atomically. Protected queues never
 * copy turn content, secrets or caller-provided eligibility assertions. */
export function buildMemoryRetentionSubmission(
  input: CompletedTurn,
): MemoryRetentionSubmissionWrite | null {
  const turn = sanitizedTurn(input);
  if (!turn) return null;
  const submission: Submission = usingRetentionAuthority()
    ? {
        version: 2,
        jobId: input.jobId,
        userId: input.userId,
        createdAt: input.createdAt,
        attempts: 0,
      }
    : turn;
  return {
    key: submissionKey(input.jobId),
    queueKey: submissionQueueKey(),
    value: JSON.stringify(submission),
    ttlSeconds: SUBMISSION_TTL_SECONDS,
    dueAt: input.createdAt,
  };
}

async function readSubmission(jobId: string): Promise<Submission | null> {
  const raw = await getRedis().get(submissionKey(jobId));
  if (!raw) return null;
  try {
    const submission = JSON.parse(raw) as Submission;
    if (submission?.jobId === jobId) {
      if (!usingRetentionAuthority() && submission.version === 1)
        return submission;
      if (
        usingRetentionAuthority() &&
        submission.version === 2 &&
        typeof submission.userId === 'string' &&
        submission.userId &&
        Number.isSafeInteger(submission.createdAt) &&
        submission.createdAt <= Date.now() &&
        Number.isSafeInteger(submission.attempts) &&
        submission.attempts >= 0 &&
        (submission.ticket === undefined ||
          (typeof submission.ticket === 'string' &&
            /^[\w-]{43}$/.test(submission.ticket)))
      ) {
        return submission;
      }
    }
  } catch {
    // Fall through: an unreadable submission cannot be sent.
  }
  logger.warn(`Discarding an invalid retention submission for ${jobId}`);
  await getRedis().del(submissionKey(jobId));
  await getRedis().zrem(submissionQueueKey(), jobId);
  return null;
}

async function submitRetention(
  submission: MemoryRetentionSubmission,
): Promise<string> {
  const response = await fetchWithTimeout(
    buildBackendUrlFromBase(
      buildBackendBaseUrlForMode(),
      '/v1/memory/retain-turn',
    ),
    {
      method: 'POST',
      headers: buildNatRequestHeaders(
        submission.userId,
        { 'Content-Type': 'application/json' },
        undefined,
        undefined,
        submission.conversationId,
        submission.jobId,
      ),
      body: JSON.stringify({
        request_id: submission.jobId,
        conversation_id: submission.conversationId,
        assistant_message_id: submission.assistantMessageId,
        user_content: submission.userContent,
        assistant_content: submission.assistantContent,
      }),
    },
    REQUEST_TIMEOUT_MS,
  );
  if (!response.ok) {
    // Release the connection and deadline timer instead of leaving an unread
    // diagnostic body open until fetchWithTimeout aborts it.
    await response.body?.cancel().catch(() => undefined);
    throw new RetentionRejectedError(response.status);
  }
  const body = (await response.json()) as { operation_id?: string };
  if (!body.operation_id) throw new RetentionRejectedError();
  return body.operation_id;
}

/** Authenticate only a completed finalizer journal. An isolated compatibility
 * request has no saved turn, or an approval conversation excluded from memory. */
async function proposeCompletedTurn(submission: AuthoritySubmission) {
  const { jobId, userId, createdAt } = submission;
  const raw = await getRedis().get(finalizationJournalKey(jobId));
  if (!raw) throw new AuthorityRejected();
  let journal: JobFinalizationJournal;
  try {
    journal = JSON.parse(raw);
  } catch {
    throw new AuthorityRejected();
  }
  const chat = journal?.conversation;
  if (
    journal?.version !== 1 ||
    journal.jobId !== jobId ||
    journal.userId !== userId ||
    journal.state !== 'completed' ||
    journal.outcome !== 'completed' ||
    !Number.isSafeInteger(journal.finalizedAt) ||
    journal.finalizedAt <= 0 ||
    journal.finalizedAt > Date.now() ||
    journal.conversationSuppressedAt !== undefined ||
    !journal.conversationAppliedAt ||
    !journal.memoryRetentionAttemptedAt ||
    !chat ||
    chat.isPartial !== false ||
    chat.error ||
    chat.stopped ||
    chat.create ||
    chat.skipMemoryRetention ||
    !chat.id ||
    !chat.assistantMessageId ||
    typeof chat.content !== 'string'
  ) {
    throw new AuthorityRejected();
  }
  const turn = sanitizedTurn({
    jobId,
    userId,
    createdAt,
    conversationId: chat.id,
    assistantMessageId: chat.assistantMessageId,
    messages: chat.messages,
    content: chat.content,
  });
  if (!turn) throw new AuthorityRejected();
  // A later queue write or retry must not make a pre-consent turn eligible.
  return proposeRetention(turn, chat.turnId ?? jobId, journal.finalizedAt);
}

// Persist the only right to dispatch before sending. A lost Redis reply or
// worker crash can leave a ready ticket for reconciliation, never a replay.
async function saveAuthoritySubmission(
  previous: AuthoritySubmission,
  next: AuthoritySubmission,
  lock: string,
) {
  return (
    (await getRedis().eval(
      "if redis.call('get', KEYS[1]) ~= ARGV[1] or redis.call('get', KEYS[2]) ~= ARGV[2] then return 0 end " +
        "redis.call('set', KEYS[2], ARGV[3], 'KEEPTTL') return 1",
      2,
      recordLockKey(previous.jobId),
      submissionKey(previous.jobId),
      lock,
      JSON.stringify(previous),
      JSON.stringify(next),
    )) === 1
  );
}

/** Retry proposals and read-only receipts with backoff. An isolated dispatch
 * gets just one attempt, even after an ambiguous timeout. */
async function processSubmission(
  submission: Submission,
  lock: string,
): Promise<void> {
  const redis = getRedis();
  const { jobId } = submission;
  const now = Date.now();
  const accepted = (await jsonGet(
    recordKey(jobId),
  )) as MemoryRetentionRecord | null;
  if (accepted?.operationId) {
    // Accepted before its submission could be removed; polling owns it now.
    await redis.zadd(queueKey(), now + POLL_DELAYS_MS[0], jobId);
    await redis.del(submissionKey(jobId));
    await redis.zrem(submissionQueueKey(), jobId);
    return;
  }
  if (now - submission.createdAt >= RETENTION_TIMEOUT_MS) {
    logger.warn(`Retention submission for ${jobId} expired without a receipt`);
    await redis.del(submissionKey(jobId));
    await redis.zrem(submissionQueueKey(), jobId);
    return;
  }
  let operationId: string;
  try {
    if (submission.version === 1) {
      operationId = await submitRetention(submission);
    } else if (submission.ticket) {
      operationId = await retentionOperation(
        submission.userId,
        submission.ticket,
        'receipt',
      );
    } else {
      const { ticket, ready } = await proposeCompletedTurn(submission);
      const claimed = { ...submission, ticket };
      if (!(await saveAuthoritySubmission(submission, claimed, lock))) return;
      submission = claimed;
      operationId = await retentionOperation(
        submission.userId,
        ticket,
        ready ? 'dispatch' : 'receipt',
      );
    }
  } catch (error) {
    // Chat completion has already been published. Only recovery work is
    // retried after the authority received a dispatch.
    logger.warn(`Automatic memory retention failed for ${jobId}`);
    const permanent =
      error instanceof AuthorityRejected ||
      (error instanceof RetentionRejectedError &&
        (error.status === undefined ||
          !RETRYABLE_SUBMISSION_STATUSES.has(error.status)));
    if (permanent || submission.attempts + 1 >= MAX_SUBMISSION_ATTEMPTS) {
      await redis.del(submissionKey(jobId));
      await redis.zrem(submissionQueueKey(), jobId);
      return;
    }
    const retry: Submission = {
      ...submission,
      attempts: submission.attempts + 1,
    };
    if (submission.version === 2 && retry.version === 2) {
      if (!(await saveAuthoritySubmission(submission, retry, lock))) return;
    } else
      await redis.set(
        submissionKey(jobId),
        JSON.stringify(retry),
        'EX',
        SUBMISSION_TTL_SECONDS,
      );
    await redis.zadd(
      submissionQueueKey(),
      now +
        POLL_DELAYS_MS[
          Math.min(submission.attempts, POLL_DELAYS_MS.length - 1)
        ],
      jobId,
    );
    return;
  }
  // Persist the accepted receipt before removing the submission. Recovery
  // uses the ticket on the protected path and the legacy idempotent ID otherwise.
  await enqueueMemoryRetention({
    jobId,
    userId: submission.userId,
    operationId,
    ...(submission.version === 2 ? { authorityTicket: submission.ticket } : {}),
    acceptedAt: now,
  });
  await redis.del(submissionKey(jobId));
  await redis.zrem(submissionQueueKey(), jobId);
}

async function persistRecord(
  record: MemoryRetentionRecord,
  nextPollAt?: number,
): Promise<void> {
  const redis = getRedis();
  if (nextPollAt === undefined) delete record.authorityTicket;
  await jsonSetWithExpiry(
    recordKey(record.jobId),
    record,
    RETENTION_RECORD_TTL_SECONDS,
  );
  await redis.zadd(
    userIndexKey(record.userId),
    record.acceptedAt,
    record.jobId,
  );
  await redis.expire(userIndexKey(record.userId), RETENTION_RECORD_TTL_SECONDS);
  await redis.zremrangebyrank(userIndexKey(record.userId), 0, -101);
  if (nextPollAt !== undefined) {
    await redis.zadd(queueKey(), nextPollAt, record.jobId);
  } else {
    await redis.zrem(queueKey(), record.jobId);
  }
}

export async function enqueueMemoryRetention(input: {
  jobId: string;
  userId: string;
  operationId: string;
  authorityTicket?: string;
  acceptedAt?: number;
}): Promise<MemoryRetentionRecord> {
  if (usingRetentionAuthority() !== Boolean(input.authorityTicket))
    throw new AuthorityRejected();
  const acceptedAt = input.acceptedAt ?? Date.now();
  const existing = (await jsonGet(
    recordKey(input.jobId),
  )) as MemoryRetentionRecord | null;
  if (existing?.operationId === input.operationId) {
    await getRedis().zadd(
      queueKey(),
      Date.now() + POLL_DELAYS_MS[0],
      input.jobId,
    );
    return existing;
  }
  const record: MemoryRetentionRecord = {
    jobId: input.jobId,
    userId: input.userId,
    operationId: input.operationId,
    ...(input.authorityTicket
      ? { authorityTicket: input.authorityTicket }
      : {}),
    status: 'accepted',
    acceptedAt,
    updatedAt: acceptedAt,
    retryCount: 0,
    retrySubmitted: false,
    notFoundCount: 0,
    pollIndex: 0,
  };
  await persistRecord(record, acceptedAt + POLL_DELAYS_MS[0]);
  return record;
}

function nextDelay(record: MemoryRetentionRecord): number {
  return POLL_DELAYS_MS[Math.min(record.pollIndex, POLL_DELAYS_MS.length - 1)];
}

async function backendRequest(
  record: MemoryRetentionRecord,
  method: 'GET' | 'POST',
  suffix = '',
): Promise<Response> {
  const encodedId = encodeURIComponent(record.operationId);
  return fetchWithTimeout(
    buildBackendUrlFromBase(
      buildBackendBaseUrlForMode(),
      `/v1/memory/operations/${encodedId}${suffix}`,
    ),
    {
      method,
      headers: buildNatRequestHeaders(record.userId, {
        Accept: 'application/json',
      }),
    },
    REQUEST_TIMEOUT_MS,
  );
}

async function releaseLock(key: string, token: string): Promise<void> {
  await getRedis().eval(
    "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
    1,
    key,
    token,
  );
}

/** Send or poll one job's retention, if it is not being processed elsewhere. */
export async function processMemoryRetention(jobId: string): Promise<void> {
  const redis = getRedis();
  const lockKey = recordLockKey(jobId);
  const token = uuidv4();
  if ((await redis.set(lockKey, token, 'PX', 30_000, 'NX')) !== 'OK') return;
  try {
    const submission = await readSubmission(jobId);
    if (submission) {
      await processSubmission(submission, token);
      return;
    }
    const record = (await jsonGet(
      recordKey(jobId),
    )) as MemoryRetentionRecord | null;
    if (!record) {
      await redis.zrem(queueKey(), jobId);
      await redis.zrem(submissionQueueKey(), jobId);
      return;
    }
    const now = Date.now();
    if (now - record.acceptedAt >= RETENTION_TIMEOUT_MS) {
      record.status = 'timed_out';
      record.updatedAt = now;
      record.completedAt = now;
      await persistRecord(record);
      return;
    }

    let body: {
      status?: MemoryRetentionStatus;
      unit_ids_count?: number;
      extraction_errors_count?: number;
      retry_count?: number;
    };
    try {
      if (usingRetentionAuthority()) {
        if (!record.authorityTicket) throw new AuthorityRejected();
        body = await retentionStatus(
          record.userId,
          record.authorityTicket,
          record.operationId,
        );
      } else {
        if (record.authorityTicket) throw new AuthorityRejected();
        const response = await backendRequest(record, 'GET');
        if (!response.ok) {
          await response.body?.cancel().catch(() => undefined);
          throw new Error('Unavailable status');
        }
        body = await response.json();
        if (!body || typeof body !== 'object')
          throw new Error('Invalid status');
      }
    } catch (error) {
      record.updatedAt = now;
      if (error instanceof AuthorityRejected) {
        // Revocation stops polling. It does not prove Hindsight cancelled
        // an already accepted write. Keep its last state until the deadline.
        delete record.authorityTicket;
        await persistRecord(record, record.acceptedAt + RETENTION_TIMEOUT_MS);
      } else {
        logger.warn(`Retention status request failed for ${jobId}`);
        record.pollIndex += 1;
        await persistRecord(record, now + nextDelay(record));
      }
      return;
    }
    const status = body.status || 'not_found';
    record.status = status;
    record.updatedAt = now;
    record.unitIdsCount = Number(body.unit_ids_count || 0);
    record.extractionErrorsCount = Number(body.extraction_errors_count || 0);
    record.retryCount = Number(body.retry_count || record.retryCount || 0);

    if (
      status === 'completed' ||
      status === 'zero_fact' ||
      status === 'cancelled'
    ) {
      record.completedAt = now;
      await persistRecord(record);
      return;
    }
    if (status === 'failed') {
      if (!usingRetentionAuthority() && !record.retrySubmitted) {
        const retry = await backendRequest(record, 'POST', '/retry').catch(
          () => null,
        );
        await retry?.body?.cancel().catch(() => undefined);
        if (retry?.ok) {
          record.status = 'pending';
          record.retrySubmitted = true;
          record.retryCount = Math.max(1, record.retryCount);
          record.pollIndex = 0;
          await persistRecord(record, now + POLL_DELAYS_MS[0]);
          return;
        }
      }
      record.completedAt = now;
      await persistRecord(record);
      return;
    }
    if (status === 'not_found') {
      record.notFoundCount += 1;
      if (record.notFoundCount >= 3) {
        record.completedAt = now;
        await persistRecord(record);
        return;
      }
    } else {
      record.notFoundCount = 0;
    }
    record.pollIndex += 1;
    await persistRecord(record, now + nextDelay(record));
  } finally {
    await releaseLock(lockKey, token).catch(() => undefined);
  }
}

export async function processDueMemoryRetentions(limit = 10): Promise<number> {
  const count = Math.max(1, Math.min(limit, 50));
  const now = Date.now();
  const redis = getRedis();
  const [submissions, polls] = await Promise.all(
    [submissionQueueKey(), queueKey()].map((key) =>
      redis.zrangebyscore(key, 0, now, 'LIMIT', 0, count),
    ),
  );
  const due = [...new Set([...submissions, ...polls])].slice(0, count);
  // Every job settles before this poll ends, so the worker's single-poll
  // guard is released only when nothing is still running; a failed job is
  // logged and retried by its own schedule instead of aborting the batch.
  const outcomes = await Promise.allSettled(
    due.map((jobId) => processMemoryRetention(jobId)),
  );
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'rejected') {
      logger.warn(
        `Job ${due[index]}: memory retention processing failed`,
        outcome.reason,
      );
    }
  });
  return due.length;
}

export async function getMemoryRetentionHealth(
  userId: string,
): Promise<MemoryRetentionHealth> {
  const redis = getRedis();
  const jobIds = await redis.zrevrange(userIndexKey(userId), 0, 99);
  const records = (
    await Promise.all(
      jobIds.map(
        (jobId) =>
          jsonGet(recordKey(jobId)) as Promise<MemoryRetentionRecord | null>,
      ),
    )
  ).filter((record): record is MemoryRetentionRecord =>
    Boolean(record && record.userId === userId),
  );
  const statuses: MemoryRetentionStatus[] = [
    'accepted',
    'pending',
    'processing',
    'completed',
    'zero_fact',
    'failed',
    'cancelled',
    'not_found',
    'timed_out',
  ];
  const counts = Object.fromEntries(
    statuses.map((status) => [status, 0]),
  ) as Record<MemoryRetentionStatus, number>;
  for (const record of records) counts[record.status] += 1;
  return {
    total: records.length,
    counts,
    // Counts span the whole window. A failure can be older than the recent 20.
    attention: records
      .filter(
        (record) => record.status === 'failed' || record.status === 'timed_out',
      )
      .map(({ jobId, operationId, status, updatedAt }) => ({
        jobId,
        operationId,
        status,
        updatedAt,
      })),
    recent: records
      .slice(0, 20)
      .map(
        ({ userId: _userId, authorityTicket: _ticket, ...record }) => record,
      ),
  };
}
