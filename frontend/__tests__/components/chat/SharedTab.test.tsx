import {
  SharedTabSession,
  type ShareStatus,
} from '@/components/chat/sharedTabSession';

import { afterEach, expect, it, vi } from 'vitest';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(['allow', 'deny', 'expire', 'stop'])(
  'requires a fresh user decision before a local click (%s)',
  async (choice) => {
    const ref = 'abcd1234-0';
    const command = {
      id: 'f'.repeat(32),
      operation: 'click',
      label: 'View membership',
      ref,
      role: 'button',
      remainingMs: choice === 'expire' ? 1200 : 26000,
    };
    const states: ShareStatus[] = [];
    const session = new SharedTabSession('one', (status) =>
      states.push(status),
    );
    const requests: Record<string, unknown>[] = [];
    let sent = false;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url, options) => {
        expect(url).toBe('/api/chat/shared-tab');
        const body = JSON.parse(options.body);
        expect(body.conversationId).toBe('one');
        requests.push(body);
        if (body.operation === 'poll' && !sent) {
          sent = true;
          return Response.json({ active: true, command });
        }
        return Response.json({ active: body.operation !== 'poll' });
      }),
    );
    const calls = vi.spyOn(window, 'postMessage').mockImplementation(() => {});
    const reply = (data: Record<string, unknown>, origin = location.origin) =>
      window.dispatchEvent(
        new MessageEvent('message', {
          source: window,
          origin,
          data: { ...data, source: 'daedalus-extension' },
        }),
      );
    const arm = session.arm();
    const { request, token } = calls.mock.calls[0][0];
    reply({ request, token, response: { armed: true } });
    await arm;
    expect(states.at(-1)?.stage).toBe('waiting');
    const attachment = {
      event: 'attached',
      token,
      origin: 'https://example.org',
    };
    reply(attachment, 'https://other.example.org');
    reply({ ...attachment, token: 'wrong' });
    expect(requests).toHaveLength(0);
    reply(attachment);
    await vi.waitFor(() => expect(states.at(-1)?.approval).toEqual(command));
    expect(calls).toHaveBeenCalledTimes(1);
    if (choice === 'stop') session.stop();
    else if (choice !== 'expire') session.decide(choice === 'allow');
    if (choice === 'allow') {
      await vi.waitFor(() =>
        expect(calls.mock.calls[1]?.[0].command?.ref).toBe(ref),
      );
      reply({
        token,
        request: calls.mock.calls[1][0].request,
        response: { text: 'Membership', controls: [] },
      });
    }
    await vi.waitFor(() => expect(states.at(-1)?.stage).toBe('ended'));
    session.decide(true);
    expect(
      calls.mock.calls.filter(([m]) => m.operation === 'run'),
    ).toHaveLength(choice === 'allow' ? 1 : 0);
    const replies = requests.filter((m) => m.operation === 'reply');
    if (choice === 'stop') expect(replies).toHaveLength(0);
    else
      expect(replies[0]).toMatchObject({
        id: command.id,
        ...(choice === 'allow'
          ? { snapshot: { text: 'Membership', controls: [] } }
          : { denied: true }),
      });
  },
);
