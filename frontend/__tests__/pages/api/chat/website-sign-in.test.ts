import type { NextApiRequest, NextApiResponse } from 'next';

import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import reviewHandler from '@/pages/api/chat/website-review';
import handler from '@/pages/api/chat/website-sign-in';

import { defaultConfig } from '@/server/autonomy/config';
import { automationRevision, getConfig } from '@/server/autonomy/store';
import { workerStatus } from '@/server/autonomy/worker';
import { requireAuthenticatedUser } from '@/server/session/_utils';
import {
  readConversationForUser,
  ConversationWriteError,
} from '@/server/session/conversationStore';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/server/autonomy/store', async (original) => ({
  ...(await original<typeof import('@/server/autonomy/store')>()),
  getConfig: vi.fn(),
}));
vi.mock('@/server/autonomy/worker', () => ({
  workerPolicy: vi.fn(),
  workerStatus: vi.fn(),
}));
vi.mock('@/server/session/_utils', () => ({
  requireAuthenticatedUser: vi.fn(),
}));
vi.mock('@/server/session/conversationStore', () => ({
  readConversationForUser: vi.fn(),
  ConversationWriteError: class extends Error {},
}));
vi.mock('@/utils/fetchWithTimeout', () => ({ fetchWithTimeout: vi.fn() }));

const prepare = { operation: 'prepareSignIn', conversationId: 'chat-1' };
const submit = {
  ...prepare,
  operation: 'submitSignIn',
  ciphertext: 'a'.repeat(512),
};

async function call(body: object, site = 'same-origin', route = handler) {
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
  await route(req, res as unknown as NextApiResponse);
  return res;
}

describe('website sign-in', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(requireAuthenticatedUser).mockResolvedValue({
      username: 'alice',
    } as Awaited<ReturnType<typeof requireAuthenticatedUser>>);
    vi.mocked(readConversationForUser).mockResolvedValue({ id: 'chat-1' });
  });

  it('binds private controls to the saved rule and rechecks access on each command', async () => {
    const config = defaultConfig();
    const rule = {
      id: 'balance',
      title: 'Account balance',
      instructions: 'Read my balance.',
      enabled: true,
      allowedTools: ['browser_tool'],
      intervalSeconds: 86400,
      dailyTimes: [],
      catchUpMinutes: 15,
      weekdays: [1],
      months: [1],
    };
    config.responsibilities.automations.rules = [rule];
    vi.mocked(getConfig).mockResolvedValue(config);
    vi.mocked(workerStatus).mockResolvedValue({
      scope: 'primary',
      suspended: false,
    });
    const open = { operation: 'preparePrivateSignIn', automationId: rule.id };
    const control = {
      operation: 'privateSignIn',
      automationId: rule.id,
      ciphertext: submit.ciphertext,
    };
    expect((await call(open, 'cross-site')).status).toHaveBeenCalledWith(403);
    expect(
      (await call(open, 'same-origin', reviewHandler)).status,
    ).toHaveBeenCalledWith(400);
    expect(
      (await call({ ...open, conversationId: 'chat' })).status,
    ).toHaveBeenCalledWith(400);
    expect(
      (await call({ ...open, revision: 'arbitrary' })).status,
    ).toHaveBeenCalledWith(400);
    expect(
      (await call({ ...open, automationId: 'foreign' })).status,
    ).toHaveBeenCalledWith(403);
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
      Response.json({ reason: 'no-tab' }, { status: 422 }),
    );
    expect((await call(open)).json).toHaveBeenCalledWith({ reason: 'no-tab' });
    expect(getConfig).toHaveBeenCalledWith('alice');
    const options = vi.mocked(fetchWithTimeout).mock.calls[0][1];
    expect(options?.headers).toMatchObject({
      'x-user-id': 'alice',
      'x-daedalus-execution-scope': 'automation-owner',
      'x-daedalus-browser-rule': automationRevision(rule),
    });
    expect(options?.headers).not.toHaveProperty('x-conversation-id');
    expect(JSON.parse(String(options?.body))).toEqual({
      operation: open.operation,
    });
    vi.mocked(workerStatus).mockResolvedValueOnce({
      scope: 'personal',
      active: false,
      allowedTools: rule.allowedTools,
      suspended: false,
    });
    expect((await call(control)).status).toHaveBeenCalledWith(403);
    rule.enabled = false;
    expect((await call(control)).status).toHaveBeenCalledWith(403);
    rule.enabled = true;
    rule.allowedTools = ['webscrape_tool'];
    expect((await call(control)).status).toHaveBeenCalledWith(403);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
    expect(readConversationForUser).not.toHaveBeenCalled();
  });

  it('only allows an owner to open a plain HTTPS page in the private worker', async () => {
    const open = {
      ...prepare,
      operation: 'openPrivateSignIn',
      url: 'https://example.org/login',
    };
    for (const url of [
      undefined,
      'http://example.org',
      'https://user:pass@example.org/',
      'https://example.org/?a=b',
      'https://example.org/#otp',
      'https://example.org:8100/',
      'https://example.org/' + 'a'.repeat(512),
    ]) {
      expect((await call({ ...open, url })).status).toHaveBeenCalledWith(400);
    }
    expect(
      (await call({ ...open, password: 'forbidden' })).status,
    ).toHaveBeenCalledWith(400);
    expect((await call(open, 'cross-site')).status).toHaveBeenCalledWith(403);
    vi.mocked(readConversationForUser).mockResolvedValueOnce(null);
    expect((await call(open)).status).toHaveBeenCalledWith(403);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
    const challenge = {
      origin: 'https://example.org',
      publicKey: 'A'.repeat(564),
    };
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
      Response.json({ ...challenge, diagnostic: 'ignored' }),
    );
    expect((await call(open)).json).toHaveBeenCalledWith(challenge);
    expect(
      JSON.parse(String(vi.mocked(fetchWithTimeout).mock.calls[0][1]?.body)),
    ).toEqual({ operation: open.operation, url: open.url });
  });

  it('binds both requests to the authenticated owner and relays only the challenge and receipt', async () => {
    const challenge = {
      origin: 'https://example.org',
      publicKey: 'A'.repeat(564),
    };
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(Response.json({ ...challenge, extra: 'discard' }))
      .mockResolvedValueOnce(
        Response.json({ submitted: true, extra: 'discard' }),
      );
    const first = await call(prepare);
    expect(first.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(first.json).toHaveBeenCalledWith(challenge);
    const second = await call(submit);
    expect(second.json).toHaveBeenCalledWith({ submitted: true });
    expect(readConversationForUser).toHaveBeenCalledTimes(2);
    expect(readConversationForUser).toHaveBeenCalledWith('alice', 'chat-1');
    for (const [url, options] of vi.mocked(fetchWithTimeout).mock.calls) {
      expect(url).toMatch(/\/v1\/browser\/sign-in$/);
      expect(options).toMatchObject({
        method: 'POST',
        redirect: 'error',
        headers: {
          'x-user-id': 'alice',
          'x-conversation-id': 'chat-1',
        },
      });
      expect(options?.body).not.toContain('conversationId');
    }
  });

  it('rejects anonymous, cross-site, foreign, deleted and tools-off conversations before forwarding', async () => {
    vi.mocked(requireAuthenticatedUser).mockResolvedValueOnce(null);
    await call(prepare);
    expect((await call(submit, 'cross-site')).status).toHaveBeenCalledWith(403);
    vi.mocked(readConversationForUser)
      .mockRejectedValueOnce(new ConversationWriteError('forbidden'))
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ discussion: {} });
    for (const body of [prepare, submit, submit])
      expect((await call(body)).status).toHaveBeenCalledWith(403);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('rejects arbitrary actions, credentials, invalid scope and caller-provided destinations', async () => {
    for (const body of [
      { ...prepare, operation: 'type' },
      { ...submit, password: 'dummy' },
      { ...submit, ciphertext: 'invalid' },
      { ...prepare, conversationId: '../other' },
      { ...prepare, origin: 'https://example.org' },
    ])
      expect((await call(body)).status).toHaveBeenCalledWith(400);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('never reflects a backend error or retries an uncertain submission', async () => {
    vi.mocked(fetchWithTimeout).mockResolvedValue(
      new Response('private', { status: 502 }),
    );
    const res = await call(submit);
    expect(res.status).toHaveBeenCalledWith(502);
    expect(res.json).not.toHaveBeenCalled();
    expect(fetchWithTimeout).toHaveBeenCalledTimes(1);
  });

  it('keeps site consent explicit and only exposes known preparation errors', async () => {
    const origin = 'https://example.org';
    const site = { origin, mode: 'site', publicKey: 'A'.repeat(564) };
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(Response.json(site))
      .mockResolvedValueOnce(Response.json({ ...site, mode: 'unknown' }))
      .mockResolvedValueOnce(
        Response.json(
          { reason: 'no-form', origin, error: 'private' },
          { status: 422 },
        ),
      )
      .mockResolvedValueOnce(
        Response.json({ reason: 'unknown', error: 'private' }, { status: 422 }),
      );
    expect((await call(prepare)).json).toHaveBeenCalledWith(site);
    expect((await call(prepare)).status).toHaveBeenCalledWith(502);
    expect((await call(prepare)).json).toHaveBeenCalledWith({
      origin,
      reason: 'no-form',
    });
    expect((await call(prepare)).json).not.toHaveBeenCalled();
  });
});

it('relays private control only to the owner and strips diagnostics from frames and pending results', async () => {
  vi.mocked(requireAuthenticatedUser).mockResolvedValue({
    username: 'alice',
  } as Awaited<ReturnType<typeof requireAuthenticatedUser>>);
  vi.mocked(readConversationForUser).mockResolvedValue({ id: 'chat-1' });
  const start = { ...prepare, operation: 'preparePrivateSignIn' };
  const control = { ...submit, operation: 'privateSignIn' };
  const origin = 'https://example.org';
  const responses = [
    [submit, 422, { origin, reason: 'private-verification' }],
    [prepare, 422, { origin, reason: 'private-active' }],
    [start, 200, { origin, publicKey: 'a'.repeat(564) }],
    [control, 200, { sealed: 'a'.repeat(1000) }],
    [control, 200, { submitted: true }],
    [control, 200, { discarded: true }],
  ] as const;
  for (const [body, status, result] of responses) {
    vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
      Response.json(
        { ...result, jpeg: 'private', error: 'private' },
        { status },
      ),
    );
    const res = await call(body);
    expect(res.status).toHaveBeenCalledWith(status);
    expect(res.json).toHaveBeenCalledWith(result);
    expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  }
  for (const body of [
    { ...control, text: 'clear' },
    { ...start, origin },
    { ...control, ciphertext: 'bad' },
  ])
    expect((await call(body)).status).toHaveBeenCalledWith(400);
  vi.mocked(fetchWithTimeout).mockResolvedValueOnce(
    Response.json({ sealed: 'bad' }),
  );
  expect((await call(control)).status).toHaveBeenCalledWith(502);
  vi.mocked(readConversationForUser).mockResolvedValueOnce(null);
  expect((await call(control)).status).toHaveBeenCalledWith(403);
});

describe('website reviews', () => {
  const request = { conversationId: 'chat-1', operation: 'reviewAction' };
  const reviewId = 'a'.repeat(32);
  const approve = { ...request, operation: 'approveAction', reviewId };
  const preview = {
    site: 'https://example.org',
    origin: 'https://forms.example.org',
    destination: null,
    label: 'Continue',
    fields: [{ label: 'Email', value: 'reader@example.com' }],
    reviewId,
  };
  const review = (body: object, site = 'same-origin') =>
    call(body, site, reviewHandler);

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(requireAuthenticatedUser).mockResolvedValue({
      username: 'alice',
    } as Awaited<ReturnType<typeof requireAuthenticatedUser>>);
    vi.mocked(readConversationForUser).mockResolvedValue({ id: 'chat-1' });
  });

  it('accepts only an owned interactive chat and a known decision with the expected ID', async () => {
    vi.mocked(requireAuthenticatedUser).mockResolvedValueOnce(null);
    await review(request);
    expect((await review(approve, 'cross-site')).status).toHaveBeenCalledWith(
      403,
    );
    vi.mocked(readConversationForUser)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ discussion: {} });
    for (const body of [request, approve])
      expect((await review(body)).status).toHaveBeenCalledWith(403);
    for (const body of [
      { ...request, conversationId: 'autonomous-agent-thoughts' },
      { ...request, operation: 'click' },
      { ...request, reviewId },
      { ...approve, reviewId: 'xxx' },
      { ...approve, url: 'https://example.org/' },
      { ...approve, scope: 'not-allowed' },
    ])
      expect((await review(body)).status).toHaveBeenCalledWith(400);
    expect(fetchWithTimeout).not.toHaveBeenCalled();
  });

  it('forwards only the decision and token, strips diagnostics and never retries', async () => {
    vi.mocked(fetchWithTimeout)
      .mockResolvedValueOnce(
        Response.json({ ...preview, diagnostic: 'private' }),
      )
      .mockResolvedValueOnce(
        Response.json({ clicked: true, diagnostic: 'private' }),
      )
      .mockResolvedValueOnce(
        Response.json({ reason: 'changed', error: 'private' }, { status: 422 }),
      )
      .mockRejectedValueOnce(new Error('lost'));
    const first = await review(request);
    expect(first.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
    expect(first.json).toHaveBeenCalledWith(preview);
    expect((await review(approve)).json).toHaveBeenCalledWith({
      clicked: true,
    });
    const [url, options] = vi.mocked(fetchWithTimeout).mock.calls[1];
    expect(url).toMatch(/\/v1\/browser\/review$/);
    expect(options).toMatchObject({
      headers: { 'x-user-id': 'alice', 'x-conversation-id': 'chat-1' },
      redirect: 'error',
    });
    expect(JSON.parse(String(options?.body))).toEqual({
      operation: 'approveAction',
      reviewId,
    });
    expect((await review(approve)).json).toHaveBeenCalledWith({
      reason: 'changed',
    });
    expect((await review(approve)).status).toHaveBeenCalledWith(502);
    expect(fetchWithTimeout).toHaveBeenCalledTimes(4);
  });

  it('rejects malformed origins and receipts', async () => {
    for (const result of [
      { ...preview, site: 'https://example.org/token' },
      { ...preview, origin: 'http://example.org' },
      { ...preview, destination: 'https://user@example.org' },
      { ...preview, fields: [{ label: 'private' }] },
      { clicked: true },
    ]) {
      vi.mocked(fetchWithTimeout).mockResolvedValueOnce(Response.json(result));
      expect((await review(request)).status).toHaveBeenCalledWith(502);
    }
  });
});
