// @vitest-environment node
import { searchConversations } from '@/utils/app/conversationSearch';
import { procedureProposal } from '@/utils/app/procedureProposal';

import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

vi.mock('@/utils/auth/session', () => ({
  getSession: async (req: any) =>
    req.headers['test-user'] ? { username: req.headers['test-user'] } : null,
}));
vi.mock('@/server/chat/backendSelection', () => ({
  selectStreamBackendBaseUrl: async () => 'http://127.0.0.1:1',
}));

describe.skipIf(process.env.RUN_REDIS_STREAM_INTEGRATION !== '1')(
  'owner-bound chat workflows with Redis',
  () => {
    const prefix = 'workflow-' + randomUUID();
    const alice = prefix + '-alice',
      bob = prefix + '-bob';
    const keys = new Set<string>();
    const jobs = new Set<string>();
    let redis: typeof import('@/server/session/redis');
    let client: ReturnType<typeof redis.getRedis>;
    beforeAll(async () => {
      if (!process.env.REDIS_URL) throw new Error('Disposable Redis required');
      redis = await import('@/server/session/redis');
      client = redis.getRedis();
      await client.ping();
    });
    afterAll(async () => {
      if (!client) return;
      const { STREAM_QUEUE_KEY, acknowledgeStreamQueueEntry } = await import(
        '@/server/chat/streamQueue'
      );
      for (const [entryId, fields] of await client.xrange(
        STREAM_QUEUE_KEY,
        '-',
        '+',
      )) {
        const jobId = fields[fields.indexOf('jobId') + 1];
        if (jobs.has(jobId))
          await acknowledgeStreamQueueEntry({
            entryId,
            jobId,
            reclaimed: false,
          });
      }
      for (const tag of [prefix, ...jobs, ...keys]) {
        let cursor = '0';
        do {
          const [next, matched] = await client.scan(
            cursor,
            'MATCH',
            '*' + tag + '*',
            'COUNT',
            100,
          );
          if (matched.length) await client.del(...matched);
          cursor = next;
        } while (cursor !== '0');
      }
      redis.getPublisher().disconnect();
      client.disconnect();
    });

    async function api(
      handler: any,
      user: string,
      body: any,
      method = 'POST',
      query = {},
    ) {
      const res = {
        status: vi.fn().mockReturnThis(),
        json: vi.fn(),
        setHeader: vi.fn(),
        end: vi.fn(),
      };
      await handler(
        {
          body,
          method,
          query,
          headers: { 'test-user': user, cookie: 'sid=synthetic' },
        },
        res,
      );
      return {
        status: res.status.mock.calls.at(-1)?.[0],
        body: res.json.mock.calls[0]?.[0],
      };
    }
    async function followUp(username: string, id: string, text: string) {
      const handler = (await import('@/pages/api/chat/async')).default;
      const { streamPayloadKey } = await import('@/server/chat/streamQueue');
      const result = await api(handler, username, {
        conversationId: id,
        messages: [{ id: randomUUID(), role: 'user', content: text }],
      });
      expect(result.status).toBe(200);
      const job = result.body.jobId;
      jobs.add(job);
      const request = await redis.jsonGet(
        redis.sessionKey(['async-job-request', job]),
      );
      const { messagesForNat } = await redis.jsonGet(streamPayloadKey(job));
      return { request, messagesForNat, job };
    }

    it.each(['completed', 'deferred'] as const)(
      'discusses only the selected %s attempt and keeps the next turn tool-free',
      async (status) => {
        const { emptyState, autonomyKey } = await import(
          '@/server/autonomy/store'
        );
        const { finalizeSuccess } = await import('@/server/chat/finalization');
        const { readConversationForUser } = await import(
          '@/server/session/conversationStore'
        );
        const handler = (await import('@/pages/api/autonomy/discuss')).default;
        const state = emptyState(),
          runId = prefix + '-' + status;
        const summary =
          status === 'completed'
            ? Array.from(
                { length: 60 },
                (_, i) => `Day ${i + 1} had one event.`,
              ).join('\n')
            : 'The calendar account needs to be reconnected.';
        state.runs.push({
          id: runId,
          actionId: 'calendar',
          kind: 'calendar_discovery',
          responsibility: 'calendar',
          status,
          startedAt: 1,
          completedAt: 2,
          outcome: {
            status,
            summary,
            reportVersion: 1,
            evidence: [
              {
                description: 'Recorded calendar check.',
                reference: 'hidden-reference',
              },
            ],
            observedState: { raw: 'private-diagnostic' },
          },
        });
        await client.set(autonomyKey(alice, 'state'), JSON.stringify(state));
        expect(
          (await api(handler, bob, { runId, username: alice })).status,
        ).toBe(404);
        expect((await api(handler, '', { runId })).status).toBe(401);
        const opened = await api(handler, alice, { runId, outcome: 'forged' });
        expect(opened.status).toBe(200);
        const convo = opened.body;
        keys.add(convo.id);
        expect(convo.messages).toHaveLength(1);
        expect(convo.messages[0].content).toContain(summary);
        expect(convo.messages[0].content).toContain('Recorded calendar check.');
        expect(convo.discussion.result).toEqual({
          title: 'Calendar',
          responsibility: 'calendar',
          completedAt: 2,
          status,
          summary,
          evidence: ['Recorded calendar check.'],
        });
        expect(JSON.stringify(convo)).not.toMatch(
          /hidden-reference|private-diagnostic|forged/,
        );
        const save = (await import('@/pages/api/conversations/[id]')).default;
        const edited = await api(
          save,
          alice,
          { baseRevision: convo.revision, discussion: null },
          'PUT',
          { id: convo.id },
        );
        expect(edited.status).toBe(200);
        const { request, messagesForNat, job } = await followUp(
          alice,
          convo.id,
          'What happened during that run?',
        );
        expect(request.toolsDisabled).toBe(true);
        expect(messagesForNat.at(-2).content).toContain(runId);
        expect(convo.discussion.note).toContain(summary);
        expect(messagesForNat.at(-2).content).toContain(
          JSON.stringify(convo.discussion.note),
        );
        expect(messagesForNat.at(-2).content).not.toContain('"result":');
        await finalizeSuccess(job, request, summary, []);
        expect(
          (await readConversationForUser(alice, convo.id))?.discussion,
        ).toEqual(convo.discussion);
        expect(
          (await api(handler, alice, { runId })).body.messages,
        ).toHaveLength(3);
        expect(await client.get(autonomyKey(alice, 'state'))).toBe(
          JSON.stringify(state),
        );
      },
    );

    it('searches each owner’s messages, including imports, and forgets deleted conversations immediately', async () => {
      const {
        listConversationHistoryForUser,
        mergeConversationHistoryForUser,
      } = await import('@/server/session/conversationHistory');
      const { saveConversationForUser } = await import(
        '@/server/session/conversationStore'
      );
      const { deleteConversationForUser } = await import(
        '@/server/session/conversationDeletion'
      );
      for (const [user, kind] of [
        [alice, 'imported'],
        [bob, 'owned'],
      ]) {
        const convo = {
          id: user + '-lookup',
          name: 'Saved chat',
          folderId: null,
          messages: [{ role: 'user' as const, content: 'kestrel ' + kind }],
        };
        if (user === alice)
          await mergeConversationHistoryForUser(user, [convo]);
        else await saveConversationForUser(user, convo.id, () => convo, true);
      }
      for (const user of [alice, bob]) {
        const matches = searchConversations(
          await listConversationHistoryForUser(user),
          'kestrel',
        );
        expect(matches.map((r) => r.conversation.id)).toEqual([
          user + '-lookup',
        ]);
        expect(matches[0].match?.index).toBe(0);
      }
      await deleteConversationForUser(alice, alice + '-lookup');
      expect(
        searchConversations(
          await listConversationHistoryForUser(alice),
          'kestrel',
        ),
      ).toEqual([]);
      expect(
        searchConversations(
          await listConversationHistoryForUser(bob),
          'kestrel',
        ),
      ).toHaveLength(1);
    });

    it('saves a correction, recalls it in a fresh chat, and edits and undoes it only for its owner', async () => {
      const { saveConversationForUser } = await import(
        '@/server/session/conversationStore'
      );
      const { finalizeSuccess } = await import('@/server/chat/finalization');
      const handler = (await import('@/pages/api/procedures')).default;
      const source = {
        conversationId: prefix + '-source',
        messageIndex: 0,
        messageId: 'correction',
      };
      await saveConversationForUser(
        alice,
        source.conversationId,
        () => ({
          name: 'Briefing',
          messages: [
            {
              role: 'user',
              id: 'correction',
              content: 'Use a single paragraph.',
            },
          ],
        }),
        true,
      );
      const save = {
        operation: 'save',
        source,
        trigger: 'morning briefing',
        instruction: 'Use a single paragraph.',
      };
      expect(
        (await api(handler, bob, { ...save, username: alice })).status,
      ).toBe(404);
      const created = await api(handler, alice, save);
      expect(created.status).toBe(200);
      const first = created.body[0];
      expect((await api(handler, alice, save)).body).toEqual([first]);
      const observation = procedureProposal(first);
      expect(observation['proposed-rule']).toBe(save.instruction);
      expect(observation.source).toContain('/id/correction');
      async function newTurn(user: string, phrase: string) {
        const { request, messagesForNat, job } = await followUp(
          user,
          prefix + '-' + randomUUID(),
          phrase,
        );
        expect(request.additionalProps || {}).not.toHaveProperty(
          'allowedTools',
        );
        expect(request.messages).toHaveLength(1);
        await finalizeSuccess(job, request, 'Acknowledged.', []);
        return messagesForNat.map((m: any) => m.content).join('\n');
      }
      expect(await newTurn(alice, 'My morning briefing please')).toContain(
        save.instruction,
      );
      expect(await newTurn(bob, 'My morning briefing please')).not.toContain(
        save.instruction,
      );
      expect(await newTurn(alice, 'A different request')).not.toContain(
        save.instruction,
      );
      const edited = await api(handler, alice, {
        operation: 'edit',
        id: first.id,
        revision: first.revision,
        trigger: first.trigger,
        instruction: 'Use two paragraphs.',
      });
      expect(
        (
          await api(handler, bob, {
            operation: 'undo',
            id: first.id,
            revision: edited.body[0].revision,
          })
        ).status,
      ).toBe(404);
      expect(
        (
          await api(handler, alice, {
            operation: 'undo',
            id: first.id,
            revision: first.revision,
          })
        ).status,
      ).toBe(409);
      expect(await newTurn(alice, 'morning briefing')).toContain(
        'Use two paragraphs.',
      );
      const undone = await api(handler, alice, {
        operation: 'undo',
        id: first.id,
        revision: edited.body[0].revision,
      });
      expect(undone.body[0].instruction).toBe(save.instruction);
      expect(
        (
          await api(handler, alice, {
            operation: 'undo',
            id: first.id,
            revision: undone.body[0].revision,
          })
        ).body,
      ).toEqual([]);
      expect(await newTurn(alice, 'morning briefing')).not.toContain(
        save.instruction,
      );
    });
  },
);
