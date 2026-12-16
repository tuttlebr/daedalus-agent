import type { NextApiRequest, NextApiResponse } from 'next';

import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import handler from '@/pages/api/chat/shared-tab';

import { requireAuthenticatedUser } from '@/server/session/_utils';
import { readConversationForUser } from '@/server/session/conversationStore';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/server/session/_utils', () => ({
  requireAuthenticatedUser: vi.fn(),
}));
vi.mock('@/server/session/conversationStore', () => ({
  readConversationForUser: vi.fn(),
  ConversationWriteError: class extends Error {},
}));
vi.mock('@/utils/fetchWithTimeout', () => ({ fetchWithTimeout: vi.fn() }));

async function call(body: object, site = 'same-origin') {
  const req = {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'sec-fetch-site': site,
      'x-user-id': 'spoof',
    },
    body,
  } as unknown as NextApiRequest;
  const res = {
    setHeader: vi.fn(),
    status: vi.fn().mockReturnThis(),
    end: vi.fn(),
    json: vi.fn(),
  };
  await handler(req, res as unknown as NextApiResponse);
  return res;
}

describe('shared tabs', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(requireAuthenticatedUser).mockResolvedValue({
      username: 'alice',
    } as Awaited<ReturnType<typeof requireAuthenticatedUser>>);
    vi.mocked(readConversationForUser).mockResolvedValue({ id: 'chat-1' });
  });

  const poll = {
    conversationId: 'chat-1',
    operation: 'poll',
    token: '0'.repeat(64),
  };
  it('pins every poll to the owner and chat', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      Response.json({
        active: true,
        command: { operation: 'observe' },
        extra: 'ignored',
      }),
    );
    const result = await call(poll);
    expect(result.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(result.json).toHaveBeenCalledWith({
      active: true,
      command: { operation: 'observe' },
    });
    expect(readConversationForUser).toHaveBeenCalledWith('alice', 'chat-1');
    const [url, options] = vi.mocked(fetchWithTimeout).mock.calls[0];
    expect(url).toMatch(/\/v1\/browser\/shared-tab$/);
    expect(options).toMatchObject({
      method: 'POST',
      redirect: 'error',
      headers: { 'x-user-id': 'alice', 'x-conversation-id': 'chat-1' },
    });
    expect(JSON.parse(String(options?.body))).toEqual({
      operation: 'poll',
      token: poll.token,
    });
  });
  it('rejects forged scopes, navigation, invalid origins and foreign chats', async () => {
    for (const extra of [
      { operation: 'start', origin: 'http://example.org' },
      { operation: 'navigate' },
      { conversationId: 'autonomous-agent-thoughts' },
      { user: 'bob' },
      { token: '' },
    ])
      expect((await call({ ...poll, ...extra })).status).toHaveBeenCalledWith(
        400,
      );
    expect((await call(poll, 'same-site')).status).toHaveBeenCalledWith(403);
    vi.mocked(readConversationForUser).mockResolvedValueOnce(null);
    expect((await call(poll)).status).toHaveBeenCalledWith(403);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });
});
