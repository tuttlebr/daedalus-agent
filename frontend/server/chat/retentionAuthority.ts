import type { MemoryRetentionSubmission } from './memoryRetention';

import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, realpath } from 'node:fs/promises';
import { createConnection } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';

// An empty or malformed setting must never select the credentialed backend.
export function usingRetentionAuthority(): boolean {
  return process.env.DAEDALUS_RETENTION_AUTHORITY_DIR !== undefined;
}

export class AuthorityRejected extends Error {}

function check(value: unknown): asserts value {
  if (!value) throw new Error('Invalid retention authority exchange');
}

// The only permitted destination is a private, operator-mounted directory.
// Read a fresh credential for each call. Never put it in Redis or diagnostics.
async function call(
  owner: string,
  action: 'propose' | 'dispatch' | 'receipt' | 'retention_status',
  params: object,
) {
  try {
    const dir = process.env.DAEDALUS_RETENTION_AUTHORITY_DIR;
    check(dir && isAbsolute(dir) && (await realpath(dir)) === resolve(dir));
    const directory = await lstat(dir);
    check(directory.isDirectory() && !(directory.mode & 0o022));
    const path = join(dir, 'authority.sock');
    check(Buffer.byteLength(path) <= 107 && (await lstat(path)).isSocket());
    const name = createHash('sha256').update(owner).digest('hex') + '.token';
    const file = await open(
      join(dir, name),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    let token: string;
    try {
      const info = await file.stat();
      check(info.isFile() && !(info.mode & 0o037) && info.size <= 130);
      token = (await file.readFile('utf8')).trim();
      check(/^[!-~]{43,128}$/.test(token));
    } finally {
      await file.close();
    }
    const line = await new Promise<string>((accept, reject) => {
      const socket = createConnection({ path });
      const timeout = setTimeout(
        () => socket.destroy(new Error('Timeout')),
        action === 'propose' ? 4000 : 22000,
      );
      let response = '';
      socket.setEncoding('utf8');
      socket.once('connect', () => {
        socket.write(JSON.stringify({ owner, token, action, params }) + '\n');
      });
      socket.on('data', (chunk) => {
        response += chunk;
        if (response.length > 8192)
          socket.destroy(new Error('Oversize response'));
      });
      socket.once('error', reject);
      socket.once('close', () => {
        clearTimeout(timeout);
        accept(response);
      });
    });
    check(line.endsWith('\n') && line.indexOf('\n') === line.length - 1);
    const packet = JSON.parse(line);
    check(!JSON.stringify(packet).includes(token));
    if (packet?.ok === false) throw new AuthorityRejected();
    check(
      packet?.ok === true && packet.value && typeof packet.value === 'object',
    );
    return packet.value;
  } catch (error) {
    if (error instanceof AuthorityRejected) throw error;
    // Do not propagate socket paths, parser excerpts or raw transport errors.
    throw new Error('Retention authority unavailable');
  }
}

export async function proposeRetention(
  turn: MemoryRetentionSubmission,
  turnId: string,
  finalizedAt: number,
) {
  const value = await call(turn.userId, 'propose', {
    operation: 'hindsight.retain_turn',
    resource: 'chat-memory',
    run: turn.jobId,
    args: {
      turn_id: turnId,
      finalized_at_ms: finalizedAt,
      conversation_id: turn.conversationId,
      assistant_message_id: turn.assistantMessageId,
      user_content: turn.userContent,
      assistant_content: turn.assistantContent,
      status: 'completed',
      private: false,
      excluded: false,
    },
  });
  check(
    ['ready', 'sending', 'completed', 'uncertain'].includes(value.state) &&
      typeof value.ticket === 'string' &&
      /^[\w-]{43}$/.test(value.ticket),
  );
  return { ticket: value.ticket as string, ready: value.state === 'ready' };
}

export async function retentionOperation(
  owner: string,
  ticket: string,
  action: 'dispatch' | 'receipt',
): Promise<string> {
  const value = await call(owner, action, { ticket });
  check(value.state === 'completed' && value.result?.status === 'accepted');
  const id = value.result.operation_id;
  check(typeof id === 'string' && /^[a-zA-Z0-9][\w.:-]{0,191}$/.test(id));
  return id;
}

const statuses = [
  'accepted',
  'pending',
  'processing',
  'completed',
  'zero_fact',
  'failed',
  'cancelled',
  'not_found',
] as const;

export async function retentionStatus(
  owner: string,
  ticket: string,
  operationId: string,
) {
  const value = await call(owner, 'retention_status', { ticket });
  check(value.operation_id === operationId && statuses.includes(value.status));
  for (const key of [
    'unit_ids_count',
    'extraction_errors_count',
    'retry_count',
  ]) {
    check(Number.isSafeInteger(value[key]) && value[key] >= 0);
  }
  return {
    status: value.status as (typeof statuses)[number],
    unit_ids_count: Number(value.unit_ids_count),
    extraction_errors_count: Number(value.extraction_errors_count),
    retry_count: Number(value.retry_count),
  };
}
