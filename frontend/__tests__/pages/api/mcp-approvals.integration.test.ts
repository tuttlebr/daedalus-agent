import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/server/session/_utils', () => ({
  requireAuthenticatedUser: vi.fn().mockResolvedValue({ username: 'alice' }),
}));
vi.mock('@/utils/fetchWithTimeout', () => ({ fetchWithTimeout: vi.fn() }));

describe.skipIf(process.env.RUN_REDIS_STREAM_INTEGRATION !== '1')(
  'MCP approval status with real Redis',
  () => {
    let redis: typeof import('@/server/session/redis');
    let handler: typeof import('@/pages/api/mcp-approvals/[requestId]').default;
    let fetchStatus: typeof import('@/utils/fetchWithTimeout').fetchWithTimeout;
    let client: ReturnType<typeof redis.getRedis>;

    beforeAll(async () => {
      if (!process.env.REDIS_URL)
        throw new Error('Disposable REDIS_URL required');
      redis = await import('@/server/session/redis');
      handler = (await import('@/pages/api/mcp-approvals/[requestId]')).default;
      fetchStatus = (await import('@/utils/fetchWithTimeout')).fetchWithTimeout;
      client = redis.getRedis();
      if (client.status === 'wait') await client.connect();
    });

    afterAll(() => {
      client?.disconnect();
      redis?.getPublisher().disconnect();
    });

    it.each(['immediate', 'polled', 'expired-job', 'legacy'])(
      'delivers %s execution output to the saved conversation without replaying the call',
      async (mode) => {
        const { saveConversationForUser, readConversationForUser } =
          await import('@/server/session/conversationStore');
        const requestId = randomUUID();
        const conversationId = randomUUID();
        const jobId = randomUUID();
        const safeUser = createHash('sha256')
          .update('alice')
          .digest('hex')
          .slice(0, 16);
        const pendingKey = `approval-pending:${safeUser}:${requestId}`;
        const statusKey = redis.sessionKey([
          'mcp-approval-status',
          safeUser,
          requestId,
        ]);
        const jobKey = redis.sessionKey(['async-job-request', jobId]);
        const canonicalArguments = '{"namespace":"daedalus","types":"pods"}';
        const digest = createHash('sha256')
          .update(canonicalArguments)
          .digest('hex');
        const marker = `<!--daedalus-mcp-approval:${Buffer.from(
          JSON.stringify({
            version: 1,
            requestId,
            serverName: 'k8s_mcp_server',
            toolName: 'getNamespaceResources',
            target: 'daedalus',
            summary: 'Read pods',
            argumentsSha256: digest,
          }),
        ).toString('base64url')}-->`;
        const result = { content: 'pod-a Running\npod-b Running' };
        await client.set(
          pendingKey,
          JSON.stringify({
            request_id: requestId,
            ...(mode !== 'legacy' && {
              conversation_id: conversationId,
              job_id: jobId,
            }),
            user_id: 'alice',
            action_type: 'mcp_mutation',
            action: 'Read pods',
            reason: 'Review',
            target: 'daedalus',
            server_name: 'k8s_mcp_server',
            tool_name: 'getNamespaceResources',
            canonical_arguments: canonicalArguments,
            arguments_sha256: digest,
            created_at: 1,
          }),
          'EX',
          120,
        );
        await redis.jsonSetWithExpiry(
          jobKey,
          {
            jobId,
            userId: 'alice',
            conversationId,
            natBaseUrl: 'http://backend:8000',
          },
          120,
        );
        if (mode === 'expired-job') await client.del(jobKey);
        await saveConversationForUser(
          'alice',
          conversationId,
          () => ({
            id: conversationId,
            name: 'Read pods',
            messages: [
              {
                id: 'a1',
                role: 'assistant',
                content: marker,
                metadata: { jobId },
              },
            ],
          }),
          true,
        );
        vi.mocked(fetchStatus).mockReset();
        if (mode === 'polled')
          vi.mocked(fetchStatus).mockResolvedValueOnce(
            Response.json(
              { status: 'running', executionId: 'fixture-execution' },
              { status: 202 },
            ),
          );
        vi.mocked(fetchStatus).mockResolvedValueOnce(
          Response.json({
            status: 'completed',
            executionId: 'fixture-execution',
            result,
          }),
        );
        const response = () =>
          ({
            status: vi.fn().mockReturnThis(),
            json: vi.fn().mockReturnThis(),
            setHeader: vi.fn(),
          } as any);
        try {
          const first = response();
          const otherId = randomUUID();
          const decision = {
            method: 'POST',
            query: { requestId },
            body: { decision: 'approved', jobId, conversationId },
          } as any;
          if (mode === 'immediate') {
            const saved = (await client.get(pendingKey))!;
            await client.set(
              pendingKey,
              JSON.stringify({ ...JSON.parse(saved), target: 'different' }),
              'EX',
              120,
            );
            const changed = response();
            await handler(decision, changed);
            expect(changed.status).toHaveBeenCalledWith(409);
            expect(fetchStatus).not.toHaveBeenCalled();
            await client.set(pendingKey, saved, 'EX', 120);

            // Ownership lost between the initial read and token issuance.
            const owners = redis.sessionKey(['user', 'alice', 'conversations']);
            const evaluate = client.eval.bind(client);
            const race = vi
              .spyOn(client, 'eval')
              .mockImplementation(async (...args: any[]) => {
                if (args[2] === pendingKey)
                  await client.srem(owners, conversationId);
                return evaluate(...(args as Parameters<typeof client.eval>));
              });
            try {
              const revoked = response();
              await handler(decision, revoked);
              expect(revoked.status).toHaveBeenCalledWith(409);
              expect(fetchStatus).not.toHaveBeenCalled();
              expect(await client.exists(pendingKey)).toBe(1);
            } finally {
              race.mockRestore();
              await client.sadd(owners, conversationId);
            }
          }
          // Copying a valid card into a different, owned conversation cannot
          // change its origin. Nor can the client swap in a different job.
          if (mode !== 'legacy') {
            await saveConversationForUser(
              'alice',
              otherId,
              () => ({
                id: otherId,
                messages: [
                  { role: 'assistant', content: marker, metadata: { jobId } },
                ],
              }),
              true,
            );
            try {
              for (const body of [
                { decision: 'approved', conversationId: otherId },
                { decision: 'denied', jobId, conversationId: otherId },
                { decision: 'approved', jobId: otherId, conversationId },
                { decision: 'approved' },
              ]) {
                const refused = response();
                await handler(
                  { method: 'POST', query: { requestId }, body } as any,
                  refused,
                );
                expect(refused.status).toHaveBeenCalledWith(409);
                expect(fetchStatus).not.toHaveBeenCalled();
                expect(await client.exists(pendingKey)).toBe(1);
              }
            } finally {
              await client.del(redis.sessionKey(['conversation', otherId]));
              await client.srem(
                redis.sessionKey(['user', 'alice', 'conversations']),
                otherId,
              );
            }
          }
          await handler(decision, first);
          let completed = first;
          if (mode === 'polled') {
            completed = response();
            await handler(
              { method: 'GET', query: { requestId } } as any,
              completed,
            );
          }
          expect(completed.json).toHaveBeenCalledWith(
            expect.objectContaining({
              status: 'completed',
              result,
              conversationPending: false,
            }),
          );
          const saved = await readConversationForUser('alice', conversationId);
          expect(saved?.messages[0].content).toContain(result.content);
          expect(saved?.messages[0].content).not.toContain(
            '<!--daedalus-mcp-approval:',
          );
          expect(saved?.messages[0].metadata.mcpApprovalRequestId).toBe(
            requestId,
          );
          expect(await redis.jsonGet(statusKey)).toMatchObject({
            result,
            resultSaved: true,
          });
          const reload = response();
          await handler({ method: 'GET', query: { requestId } } as any, reload);
          expect(reload.json).toHaveBeenCalledWith(
            expect.objectContaining({ status: 'completed', result }),
          );
          expect(
            vi
              .mocked(fetchStatus)
              .mock.calls.filter(([, init]) => init?.method === 'POST'),
          ).toHaveLength(1);
          expect(fetchStatus).toHaveBeenCalledTimes(mode === 'polled' ? 2 : 1);
          expect(await client.exists(pendingKey)).toBe(0);
          const headers = vi.mocked(fetchStatus).mock.calls[0][1]!
            .headers as Record<string, string>;
          expect(headers['x-conversation-id']).toBe(conversationId);
          expect(headers['x-daedalus-request-id']).toBe(
            mode === 'legacy' ? requestId : jobId,
          );
          const token = headers['x-daedalus-approval-token'];
          const issued = JSON.parse(
            (await client.get(`approval:${safeUser}:${token}`))!,
          );
          expect(issued).toMatchObject({
            request_id: requestId,
            conversation_id: conversationId,
            ...(mode !== 'legacy' && { job_id: jobId }),
          });
          const replay = response();
          await handler(decision, replay);
          expect(replay.status).toHaveBeenCalledWith(409);
          expect(fetchStatus).toHaveBeenCalledTimes(mode === 'polled' ? 2 : 1);
        } finally {
          // The synthetic backend does not consume the real one-use credential.
          const headers = vi.mocked(fetchStatus).mock.calls[0]?.[1]
            ?.headers as Record<string, string>;
          const token = headers?.['x-daedalus-approval-token'];
          await client.del(
            pendingKey,
            statusKey,
            jobKey,
            redis.sessionKey(['conversation', conversationId]),
            ...(token ? [`approval:${safeUser}:${token}`] : []),
          );
          await client.srem(
            redis.sessionKey(['user', 'alice', 'conversations']),
            conversationId,
          );
        }
      },
    );

    it.each(
      [
        ['plain', 'completed'],
        ['json', 'completed'],
        ['plain', 'failed'],
        ['json', 'failed'],
      ].flatMap(([format, status]) =>
        ['http', 'commit'].map((phase) => [format, status, phase]),
      ),
    )(
      'retains %s %s when an older poll is delayed at %s',
      async (format, status, phase) => {
        const requestId = randomUUID();
        const key = redis.sessionKey([
          'mcp-approval-status',
          createHash('sha256').update('alice').digest('hex').slice(0, 16),
          requestId,
        ]);
        const state = {
          requestId,
          userId: 'alice',
          decision: 'approved',
          status: 'running',
          backendBaseUrl: 'http://backend:8000',
          executionId: 'fixture-execution',
          approval: {
            serverName: 'fixture',
            toolName: 'inspect',
            target: '{}',
          },
          updatedAt: 1,
        };
        if (format === 'plain')
          await client.set(key, JSON.stringify(state), 'EX', 120);
        else await client.call('JSON.SET', key, '$', JSON.stringify(state));
        const response = () =>
          ({
            status: vi.fn().mockReturnThis(),
            json: vi.fn().mockReturnThis(),
            setHeader: vi.fn(),
          } as any);
        const request = { method: 'GET', query: { requestId } } as any;
        const old = response();
        const fresh = response();
        let releaseOld!: (response: Response) => void;
        let started!: () => void;
        const entered = new Promise<void>((resolve) => {
          started = resolve;
        });
        let releaseSnapshot!: () => void;
        const snapshotReleased = new Promise<void>((resolve) => {
          releaseSnapshot = resolve;
        });
        let snapshotHeld = false;
        const evaluate = client.eval.bind(client);
        const snapshot = vi
          .spyOn(client, 'eval')
          .mockImplementation(async (...args: any[]) => {
            const result = await evaluate(
              ...(args as Parameters<typeof client.eval>),
            );
            if (
              phase === 'commit' &&
              !snapshotHeld &&
              args[2] === key &&
              String(args[0]).includes('return {kind, raw}')
            ) {
              snapshotHeld = true;
              started();
              await snapshotReleased;
            }
            return result;
          });
        vi.mocked(fetchStatus).mockReset();
        vi.mocked(fetchStatus)
          .mockImplementationOnce(() => {
            if (phase === 'commit')
              return Promise.resolve(Response.json({ status: 'running' }));
            started();
            return new Promise<Response>((resolve) => {
              releaseOld = resolve;
            });
          })
          .mockResolvedValueOnce(
            Response.json({
              status,
              ...(status === 'completed'
                ? { result: { content: 'pod-a Running' } }
                : {}),
              error: status === 'failed' ? 'Fixture failure' : undefined,
            }),
          );
        const log = vi.spyOn(console, 'info').mockImplementation(() => {});
        const pending = handler(request, old);
        try {
          await entered;
          await handler(request, fresh);
          expect(fresh.json).toHaveBeenCalledWith(
            expect.objectContaining({ status }),
          );
          releaseOld?.(Response.json({ status: 'running' }));
          releaseSnapshot();
          await pending;
          expect(old.json).toHaveBeenCalledWith(
            expect.objectContaining({ status }),
          );
          expect(await redis.jsonGet(key)).toMatchObject({
            status,
            resultLogged: true,
            ...(status === 'completed'
              ? { result: { content: 'pod-a Running' } }
              : {}),
            ...(status === 'failed' ? { error: 'Fixture failure' } : {}),
          });
          const later = response();
          await handler(request, later);
          expect(later.json).toHaveBeenCalledWith(
            expect.objectContaining({ status }),
          );
          expect(fetchStatus).toHaveBeenCalledTimes(2);
          expect(log).toHaveBeenCalledTimes(1);
          expect(snapshotHeld).toBe(phase === 'commit');
        } finally {
          releaseOld?.(Response.json({ status: 'running' }));
          releaseSnapshot();
          await pending;
          snapshot.mockRestore();
          log.mockRestore();
          await client.del(key);
        }
      },
    );
  },
);
