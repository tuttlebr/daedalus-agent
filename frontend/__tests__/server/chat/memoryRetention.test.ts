import {
  buildMemoryRetentionSubmission,
  enqueueMemoryRetention,
  getMemoryRetentionHealth,
  processDueMemoryRetentions,
} from '@/server/chat/memoryRetention';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, writeFile, rm, chmod } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const values = new Map<string, any>();
  const sorted = new Map<string, Map<string, number>>();
  const fetchWithTimeout = vi.fn();
  const redis = {
    zadd: vi.fn(async (key: string, score: number, member: string) => {
      const set = sorted.get(key) || new Map<string, number>();
      set.set(member, Number(score));
      sorted.set(key, set);
      return 1;
    }),
    expire: vi.fn(async () => 1),
    zremrangebyrank: vi.fn(async () => 0),
    zrem: vi.fn(async (key: string, member: string) => {
      sorted.get(key)?.delete(member);
      return 1;
    }),
    zrangebyscore: vi.fn(
      async (key: string, _minimum: number, maximum: number) =>
        Array.from(sorted.get(key)?.entries() || [])
          .filter(([, score]) => score <= Number(maximum))
          .sort((left, right) => left[1] - right[1])
          .map(([member]) => member),
    ),
    zrevrange: vi.fn(async (key: string) =>
      Array.from(sorted.get(key)?.entries() || [])
        .sort((left, right) => right[1] - left[1])
        .map(([member]) => member),
    ),
    set: vi.fn(async (key: string, value: string, ...options: any[]) => {
      if (options.includes('NX') && values.has(key)) return null;
      values.set(key, value);
      return 'OK';
    }),
    get: vi.fn(async (key: string) => {
      const value = values.get(key);
      return typeof value === 'string' ? value : null;
    }),
    del: vi.fn(async (...keys: string[]) => {
      for (const key of keys) values.delete(key);
      return keys.length;
    }),
    eval: vi.fn(
      async (_script: string, keys: number, key: string, ...args: string[]) => {
        if (keys === 2) {
          const [submission, lock, old, value] = args;
          if (values.get(key) !== lock || values.get(submission) !== old)
            return 0;
          values.set(submission, value);
          return 1;
        }
        values.delete(key);
        return 1;
      },
    ),
  };
  return { values, sorted, fetchWithTimeout, redis };
});

vi.mock('@/utils/fetchWithTimeout', () => ({
  fetchWithTimeout: mocks.fetchWithTimeout,
}));
vi.mock('@/utils/app/backendApi', () => ({
  buildBackendBaseUrlForMode: () => 'http://backend.test',
  buildBackendUrlFromBase: (base: string, path: string) => `${base}${path}`,
}));
vi.mock('@/server/chat/natMessages', () => ({
  buildNatRequestHeaders: () => ({ Authorization: 'internal' }),
}));
vi.mock('@/server/session/redis', () => ({
  getRedis: () => mocks.redis,
  jsonGet: async (key: string) => mocks.values.get(key) || null,
  jsonSetWithExpiry: async (key: string, value: any) => {
    mocks.values.set(key, structuredClone(value));
  },
  sessionKey: (parts: string[]) => parts.filter(Boolean).join(':'),
}));

function trackedResponse(body: string, status: number) {
  const cancel = vi.fn();
  const response = new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(body));
      },
      cancel,
    }),
    { status },
  );
  return { response, cancel };
}

describe('durable memory retention polling', () => {
  beforeEach(() => {
    mocks.values.clear();
    mocks.sorted.clear();
    mocks.fetchWithTimeout.mockReset();
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-23T12:00:00Z'));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('releases an unread error body and backs off before the next status poll', async () => {
    await enqueueMemoryRetention({
      jobId: 'job-unavailable',
      userId: 'alice',
      operationId: 'operation-unavailable',
      acceptedAt: Date.now() - 3000,
    });
    const unavailable = trackedResponse('<html>gateway</html>', 503);
    mocks.fetchWithTimeout.mockResolvedValueOnce(unavailable.response);

    await processDueMemoryRetentions();

    // fetchWithTimeout keeps its deadline and connection until the body is
    // consumed or cancelled.
    expect(unavailable.cancel).toHaveBeenCalled();
    await processDueMemoryRetentions();
    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('settles every due job even when one of them fails', async () => {
    for (const jobId of ['job-fails', 'job-sibling']) {
      await enqueueMemoryRetention({
        jobId,
        userId: 'alice',
        operationId: `operation-${jobId}`,
        acceptedAt: Date.now() - 3000,
      });
    }
    const originalSet = mocks.redis.set.getMockImplementation()!;
    mocks.redis.set.mockImplementation((async (key: string, ...rest: any[]) => {
      if (key.includes('job-fails')) throw new Error('Redis lock failure');
      return (originalSet as any)(key, ...rest);
    }) as any);
    mocks.fetchWithTimeout.mockResolvedValue(
      new Response(JSON.stringify({ status: 'completed' }), { status: 200 }),
    );

    // The batch reports both jobs and the sibling's poll still ran.
    await expect(processDueMemoryRetentions()).resolves.toBe(2);
    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(String(mocks.fetchWithTimeout.mock.calls[0][0])).toContain(
      'operation-job-sibling',
    );
    mocks.redis.set.mockImplementation(originalSet as any);
  });

  it('backs off instead of re-polling every loop when a status body is not JSON', async () => {
    await enqueueMemoryRetention({
      jobId: 'job-invalid',
      userId: 'alice',
      operationId: 'operation-invalid',
      acceptedAt: Date.now() - 3000,
    });
    mocks.fetchWithTimeout.mockResolvedValue(
      new Response('not json', { status: 200 }),
    );

    await expect(processDueMemoryRetentions()).resolves.toBe(1);
    vi.advanceTimersByTime(1000);
    await processDueMemoryRetentions();

    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
    const health = await getMemoryRetentionHealth('alice');
    expect(health.recent[0]).toMatchObject({
      jobId: 'job-invalid',
      pollIndex: 1,
    });
  });

  it('classifies completed zero-fact extraction without retrying it', async () => {
    await enqueueMemoryRetention({
      jobId: 'job-zero',
      userId: 'alice',
      operationId: 'operation-zero',
      acceptedAt: Date.now() - 3000,
    });
    mocks.fetchWithTimeout.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          status: 'zero_fact',
          unit_ids_count: 0,
          extraction_errors_count: 0,
        }),
        { status: 200 },
      ),
    );

    await processDueMemoryRetentions();
    const health = await getMemoryRetentionHealth('alice');

    expect(health.counts.zero_fact).toBe(1);
    expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(mocks.fetchWithTimeout.mock.calls[0][1].method).toBe('GET');
  });

  it('retries a failed operation once and then leaves a repeated failure terminal', async () => {
    await enqueueMemoryRetention({
      jobId: 'job-failed',
      userId: 'alice',
      operationId: 'operation-failed',
      acceptedAt: Date.now() - 3000,
    });
    mocks.fetchWithTimeout
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'failed', retry_count: 0 }), {
          status: 200,
        }),
      )
      .mockResolvedValueOnce(new Response('{}', { status: 200 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'failed', retry_count: 1 }), {
          status: 200,
        }),
      );

    await processDueMemoryRetentions();
    vi.advanceTimersByTime(3000);
    await processDueMemoryRetentions();
    const health = await getMemoryRetentionHealth('alice');

    expect(health.counts.failed).toBe(1);
    expect(health.attention).toEqual([
      {
        jobId: 'job-failed',
        operationId: 'operation-failed',
        status: 'failed',
        updatedAt: expect.any(Number),
      },
    ]);
    expect((await getMemoryRetentionHealth('other')).attention).toEqual([]);
    expect(
      mocks.fetchWithTimeout.mock.calls.filter(
        (call) => call[1].method === 'POST',
      ),
    ).toHaveLength(1);
  });

  describe('queued submissions', () => {
    const turn = {
      jobId: 'job-turn',
      userId: 'alice',
      conversationId: 'conversation-1',
      assistantMessageId: 'answer-1',
      messages: [
        { role: 'user', content: 'Earlier question' },
        { role: 'assistant', content: 'Earlier answer' },
        {
          role: 'user',
          content:
            'Remember my build server is atlas [IDENTITY] internal\n![x](data:image/png;base64,AAAA)',
        },
      ],
      content: 'Noted: your build server is atlas.',
    };

    // The finalization journal write stores the submission and queues it.
    function queue(submission: NonNullable<ReturnType<typeof build>>) {
      mocks.values.set(submission.key, submission.value);
      void mocks.redis.zadd(submission.queueKey, submission.dueAt, turn.jobId);
    }
    const build = () =>
      buildMemoryRetentionSubmission({ ...turn, createdAt: Date.now() });

    it('sends the latest user turn once, then polls the accepted operation', async () => {
      const submission = build()!;
      // Pollers from earlier versions drop poll-queue entries that have no
      // accepted record, so submissions wait in their own queue.
      expect(submission.queueKey).toBe('memory-retention:submission-queue:v1');
      queue(submission);
      mocks.fetchWithTimeout.mockResolvedValueOnce(
        new Response(JSON.stringify({ operation_id: 'operation-turn' }), {
          status: 200,
        }),
      );

      await processDueMemoryRetentions();
      expect(
        mocks.sorted
          .get('memory-retention:submission-queue:v1')
          ?.has('job-turn'),
      ).toBe(false);

      expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
      const [url, request] = mocks.fetchWithTimeout.mock.calls[0];
      expect(url).toBe('http://backend.test/v1/memory/retain-turn');
      expect(JSON.parse(request.body)).toEqual({
        request_id: 'job-turn',
        conversation_id: 'conversation-1',
        assistant_message_id: 'answer-1',
        // Only the latest user message, without identity or inline data.
        user_content: 'Remember my build server is atlas',
        assistant_content: 'Noted: your build server is atlas.',
      });
      // The turn text is dropped once the operation is recorded.
      expect(mocks.values.has(submission.key)).toBe(false);
      expect(await getMemoryRetentionHealth('alice')).toMatchObject({
        total: 1,
        counts: { accepted: 1 },
      });

      mocks.fetchWithTimeout.mockResolvedValueOnce(
        new Response(JSON.stringify({ status: 'completed' }), { status: 200 }),
      );
      vi.advanceTimersByTime(2_000);
      await processDueMemoryRetentions();
      expect(mocks.fetchWithTimeout.mock.calls[1][1].method).toBe('GET');
      expect((await getMemoryRetentionHealth('alice')).counts.completed).toBe(
        1,
      );
    });

    it('retries an unavailable memory service with backoff and the same request', async () => {
      const submission = build()!;
      queue(submission);
      const unavailable = trackedResponse('<html>gateway</html>', 502);
      mocks.fetchWithTimeout.mockResolvedValueOnce(unavailable.response);

      await processDueMemoryRetentions();
      expect(unavailable.cancel).toHaveBeenCalled();
      // Not yet due again: no tight retry loop.
      await processDueMemoryRetentions();
      expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
      expect(JSON.parse(mocks.values.get(submission.key))).toMatchObject({
        attempts: 1,
      });

      mocks.fetchWithTimeout.mockResolvedValueOnce(
        new Response(JSON.stringify({ operation_id: 'operation-retry' }), {
          status: 200,
        }),
      );
      vi.advanceTimersByTime(2_000);
      await processDueMemoryRetentions();
      expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(2);
      expect(mocks.fetchWithTimeout.mock.calls[1][1].body).toBe(
        mocks.fetchWithTimeout.mock.calls[0][1].body,
      );
      expect(mocks.values.has(submission.key)).toBe(false);
    });

    it('drops a submission that could not be sent before the retention deadline', async () => {
      const submission = build()!;
      queue(submission);
      vi.advanceTimersByTime(30 * 60 * 1000);

      await processDueMemoryRetentions();

      expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
      expect(mocks.values.has(submission.key)).toBe(false);
      expect((await getMemoryRetentionHealth('alice')).total).toBe(0);
    });

    it('retains the request with the directions applied to a steered answer', () => {
      const direction = (
        id: string,
        content: string,
        steeringStatus: string,
      ) => ({
        id,
        role: 'user',
        content,
        metadata: { steeringCommandId: id, steeringStatus, jobId: 'job-turn' },
      });
      const submission = buildMemoryRetentionSubmission({
        ...turn,
        messages: [
          ...turn.messages,
          direction('d1', 'Use metric units [IDENTITY] internal', 'applied'),
          direction('d2', 'Never mind that', 'cancelled'),
        ],
        createdAt: 1,
      })!;
      // The answer responds to the request as directed, not to a direction
      // alone; a cancelled direction never reached the model.
      expect(JSON.parse(submission.value).userContent).toBe(
        'Remember my build server is atlas\n\nDirection while answering: Use metric units',
      );
    });

    it('never splits an emoji at the length bound into a lone surrogate', () => {
      // 5,499 characters, then an emoji whose two UTF-16 units straddle the
      // 5,500-character bound. A lone \ud83d escape is invalid JSON for the
      // runtime (422, never retried), so the turn would not be retained.
      const atBound = `${'a'.repeat(5_499)}😀 tail`;
      const submission = buildMemoryRetentionSubmission({
        ...turn,
        messages: [{ role: 'user', content: atBound }],
        content: `${'b'.repeat(5_499)}😀 tail`,
        createdAt: 1,
      })!;

      expect(submission.value).not.toMatch(/\\ud[89ab][0-9a-f]{2}/i);
      const parsed = JSON.parse(submission.value);
      for (const text of [parsed.userContent, parsed.assistantContent]) {
        expect(text.isWellFormed()).toBe(true);
        expect(text).toHaveLength(5_499);
      }
      // A pair inside the bound is kept whole.
      const kept = buildMemoryRetentionSubmission({
        ...turn,
        messages: [{ role: 'user', content: `${'a'.repeat(5_498)}😀` }],
        createdAt: 1,
      })!;
      expect(JSON.parse(kept.value).userContent).toBe(`${'a'.repeat(5_498)}😀`);
    });

    it('replaces lone surrogates already in the turn text', () => {
      const submission = buildMemoryRetentionSubmission({
        ...turn,
        messages: [{ role: 'user', content: 'broken \ud83d pair' }],
        content: 'answer \ude00 here',
        createdAt: 1,
      })!;

      expect(submission.value).not.toMatch(/\\ud[89a-f][0-9a-f]{2}/i);
      const parsed = JSON.parse(submission.value);
      expect(parsed.userContent).toBe('broken \uFFFD pair');
      expect(parsed.assistantContent).toBe('answer \uFFFD here');
    });

    it('queues nothing for an approval prompt or a turn without user text', () => {
      expect(
        buildMemoryRetentionSubmission({
          ...turn,
          messages: [{ role: 'assistant', content: 'only' }],
          createdAt: 1,
        }),
      ).toBeNull();
      expect(
        buildMemoryRetentionSubmission({
          ...turn,
          content: `<!--daedalus-mcp-approval:${Buffer.from(
            JSON.stringify({
              version: 1,
              requestId: 'approval_request_12345',
              serverName: 'docs_mcp_server',
              toolName: 'update_doc',
              target: 'doc-1',
              summary: 'Update Google document doc-1',
              argumentsSha256: 'a'.repeat(64),
            }),
          ).toString('base64url')}-->`,
          createdAt: 1,
        }),
      ).toBeNull();
    });

    it.each([503, 404, 422])(
      'stops at once when the backend rejects a turn with %s',
      async (status) => {
        // 503 is the runtime's answer when memory is not enabled.
        const submission = build()!;
        queue(submission);
        mocks.fetchWithTimeout.mockResolvedValue(
          new Response('{"detail":"no"}', { status }),
        );

        await processDueMemoryRetentions();
        vi.advanceTimersByTime(60_000);
        await processDueMemoryRetentions();

        expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(1);
        expect(mocks.values.has(submission.key)).toBe(false);
      },
    );

    it('gives up after a bounded number of transient failures', async () => {
      const submission = build()!;
      queue(submission);
      mocks.fetchWithTimeout.mockImplementation(async () => {
        throw new TypeError('fetch failed');
      });

      for (let poll = 0; poll < 12; poll += 1) {
        await processDueMemoryRetentions();
        vi.advanceTimersByTime(60_000);
      }

      expect(mocks.fetchWithTimeout).toHaveBeenCalledTimes(6);
      expect(mocks.values.has(submission.key)).toBe(false);
    });

    describe('permission-gated chat retention', () => {
      const token = randomBytes(32).toString('base64url');
      const ticket = randomBytes(32).toString('base64url');
      const result = { status: 'accepted', operation_id: 'operation-turn' };
      const completed = { ok: true, value: { state: 'completed', result } };
      const status = {
        operation_id: result.operation_id,
        status: 'completed',
        unit_ids_count: 1,
        extraction_errors_count: 0,
        retry_count: 0,
      };
      let server: Server;
      let dir: string;
      let file: string;
      let calls: any[];
      let replies: Record<string, unknown>;
      let staged: ReturnType<typeof build>;
      let beforeDispatch: string | undefined;
      let finalizedAt: number;
      const journal = (changes = {}, chat = {}) => {
        mocks.values.set(
          'async-job-finalization:job-turn',
          JSON.stringify({
            version: 1,
            jobId: turn.jobId,
            userId: turn.userId,
            outcome: 'completed',
            state: 'completed',
            finalizedAt,
            conversationAppliedAt: Date.now(),
            memoryRetentionAttemptedAt: Date.now(),
            conversation: {
              id: turn.conversationId,
              turnId: 'turn-1',
              isPartial: false,
              assistantMessageId: turn.assistantMessageId,
              messages: turn.messages,
              content: turn.content,
              ...chat,
            },
            ...changes,
          }),
        );
      };
      async function poll() {
        vi.setSystemTime(Date.now() + 60000);
        await processDueMemoryRetentions();
      }
      beforeEach(async () => {
        vi.useRealTimers();
        vi.useFakeTimers({ toFake: ['Date'] });
        dir = await mkdtemp('/tmp/h4-');
        file = join(
          dir,
          createHash('sha256').update('alice').digest('hex') + '.token',
        );
        await writeFile(file, token + '\n', { mode: 0o600 });
        vi.stubEnv('DAEDALUS_RETENTION_AUTHORITY_DIR', dir);
        calls = [];
        beforeDispatch = undefined;
        finalizedAt = Date.now() - 3000;
        replies = {
          propose: { ok: true, value: { ticket, state: 'ready' } },
          dispatch: completed,
          receipt: completed,
          retention_status: { ok: true, value: status },
        };
        server = createServer((socket) => {
          let raw = '';
          socket.on('data', (chunk) => {
            raw += chunk.toString();
            if (!raw.endsWith('\n')) return;
            const request = JSON.parse(raw);
            calls.push(request);
            if (request.action === 'dispatch')
              beforeDispatch = mocks.values.get(staged!.key);
            const reply = replies[request.action];
            if (reply === null) socket.destroy();
            else socket.end(JSON.stringify(reply) + '\n');
          });
        });
        await new Promise<void>((ready) =>
          server.listen(join(dir, 'authority.sock'), ready),
        );
        journal();
        staged = build();
        queue(staged!);
      });

      afterEach(async () => {
        vi.unstubAllEnvs();
        await new Promise<void>((done) => server.close(() => done()));
        await rm(dir, { recursive: true, force: true });
        expect(mocks.fetchWithTimeout).not.toHaveBeenCalled();
      });

      it('derives the exact turn from the journal and stores a ticket before dispatch', async () => {
        expect(staged!.queueKey).toBe('memory-retention:submission-queue:v2');
        expect(staged!.value).not.toContain('build server');
        await processDueMemoryRetentions();
        expect(calls).toEqual([
          {
            owner: 'alice',
            token,
            action: 'propose',
            params: {
              resource: 'chat-memory',
              operation: 'hindsight.retain_turn',
              run: 'job-turn',
              args: {
                status: 'completed',
                private: false,
                excluded: false,
                turn_id: 'turn-1',
                finalized_at_ms: finalizedAt,
                conversation_id: turn.conversationId,
                assistant_message_id: turn.assistantMessageId,
                user_content: 'Remember my build server is atlas',
                assistant_content: turn.content,
              },
            },
          },
          { owner: 'alice', token, action: 'dispatch', params: { ticket } },
        ]);
        expect(JSON.parse(beforeDispatch!).ticket).toEqual(ticket);
        expect(JSON.stringify([...mocks.values])).not.toContain(token);
        expect(mocks.values.has(staged!.key)).toBe(false);
        const health = await getMemoryRetentionHealth('alice');
        expect(health.counts.accepted).toBe(1);
        expect(JSON.stringify(health)).not.toContain(ticket);
        await poll();
        expect(calls[2]).toEqual({
          owner: 'alice',
          token,
          action: 'retention_status',
          params: { ticket },
        });
        expect((await getMemoryRetentionHealth('alice')).counts.completed).toBe(
          1,
        );
      });

      it('keeps the journal completion time across an interrupted proposal', async () => {
        const original = replies.propose;
        replies.propose = null;
        await processDueMemoryRetentions();
        replies.propose = original;
        await poll();
        expect(calls.map((c) => c.action)).toEqual([
          'propose',
          'propose',
          'dispatch',
        ]);
        for (const request of calls.slice(0, 2)) {
          expect(request.params.args.finalized_at_ms).toBe(finalizedAt);
        }
      });

      it.each([null, { ok: true, value: { state: 'uncertain' } }])(
        'reads only a receipt after uncertain dispatch %j',
        async (reply) => {
          replies.dispatch = reply;
          await processDueMemoryRetentions();
          expect(JSON.parse(mocks.values.get(staged!.key)).ticket).toBe(ticket);
          await poll();
          expect(calls.map((c) => c.action)).toEqual([
            'propose',
            'dispatch',
            'receipt',
          ]);
          expect(
            (await getMemoryRetentionHealth('alice')).counts.accepted,
          ).toBe(1);
        },
      );

      it('recovers an earlier accepted proposal by receipt and never resubmits a failed operation', async () => {
        replies.propose = { ok: true, value: { state: 'completed', ticket } };
        replies.retention_status = {
          ok: true,
          value: { ...status, status: 'failed' },
        };
        await processDueMemoryRetentions();
        await poll();
        await poll();
        expect(calls.map((c) => c.action)).toEqual([
          'propose',
          'receipt',
          'retention_status',
        ]);
        expect((await getMemoryRetentionHealth('alice')).counts.failed).toBe(1);
      });

      it.each(['propose', 'dispatch'])(
        'stops on a denied %s',
        async (action) => {
          replies[action] = { ok: false };
          await processDueMemoryRetentions();
          await poll();
          expect(calls.map((c) => c.action)).toEqual(
            action === 'propose' ? ['propose'] : ['propose', 'dispatch'],
          );
          expect(mocks.values.has(staged!.key)).toBe(false);
        },
      );

      it.each([
        [{ userId: 'bob' }, {}],
        [{ outcome: 'error' }, {}],
        [{ state: 'pending' }, {}],
        [{ finalizedAt: undefined }, {}],
        [{ finalizedAt: false }, {}],
        [{ finalizedAt: 0 }, {}],
        [{ finalizedAt: 1.5 }, {}],
        [{ finalizedAt: Number.MAX_SAFE_INTEGER }, {}],
        [{ conversationSuppressedAt: 42 }, {}],
        [{}, { skipMemoryRetention: true }],
        [{}, { isPartial: true }],
        [{}, { stopped: true }],
      ])(
        'rejects excluded or ineligible journals %j %j',
        async (changes, chat) => {
          journal(changes, chat);
          await processDueMemoryRetentions();
          expect(calls).toHaveLength(0);
          expect(mocks.values.has(staged!.key)).toBe(false);
        },
      );

      it('ignores legacy queue items and leaves protected jobs isolated on rollback', async () => {
        vi.stubEnv('DAEDALUS_RETENTION_AUTHORITY_DIR', undefined);
        expect(await processDueMemoryRetentions()).toBe(0);
        const old = build()!;
        queue(old);
        vi.stubEnv('DAEDALUS_RETENTION_AUTHORITY_DIR', dir);
        await processDueMemoryRetentions();
        expect(mocks.values.has(old.key)).toBe(true);
        expect(mocks.values.has(staged!.key)).toBe(false);
      });

      it('cannot send before the ticket commits under the same worker lock', async () => {
        mocks.redis.eval.mockResolvedValueOnce(0);
        await processDueMemoryRetentions();
        expect(calls.map((c) => c.action)).toEqual(['propose']);
        expect(mocks.values.get(staged!.key)).toEqual(staged!.value);
      });

      it('keeps oversized replies and reflected tokens out of queue storage', async () => {
        replies.propose = {
          ok: true,
          value: { state: 'ready', ticket: token },
        };
        await processDueMemoryRetentions();
        replies.propose = {
          ok: true,
          value: { state: 'ready', ticket, padding: 'X'.repeat(8200) },
        };
        await poll();
        expect(calls.map((c) => c.action)).toEqual(['propose', 'propose']);
        expect(JSON.stringify([...mocks.values])).not.toContain(token);
      });

      it('rejects insecure credentials and an empty configuration', async () => {
        await chmod(file, 0o644);
        await processDueMemoryRetentions();
        vi.stubEnv('DAEDALUS_RETENTION_AUTHORITY_DIR', '');
        await poll();
        expect(calls).toHaveLength(0);
      });

      it('ignores status results for a different operation or an unknown outcome', async () => {
        await processDueMemoryRetentions();
        for (const bad of [
          { status: 'other' },
          { operation_id: 'different' },
          { retry_count: -1 },
        ]) {
          replies.retention_status = { ok: true, value: { ...status, ...bad } };
          await poll();
          expect(
            (await getMemoryRetentionHealth('alice')).counts.accepted,
          ).toBe(1);
        }
        replies.retention_status = { ok: false };
        await poll();
        const count = calls.length;
        vi.setSystemTime(Date.now() + 30 * 60 * 1000);
        await processDueMemoryRetentions();
        expect(calls).toHaveLength(count);
        expect((await getMemoryRetentionHealth('alice')).counts.timed_out).toBe(
          1,
        );
      });
    });
  });
});
