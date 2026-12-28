import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import { WebsiteSignIn } from '@/components/chat/WebsiteSignIn';

import {
  createCipheriv,
  randomBytes,
  generateKeyPairSync,
  privateDecrypt,
  webcrypto,
} from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/utils/fetchWithTimeout', () => ({ fetchWithTimeout: vi.fn() }));

const { privateKey, publicKey } = generateKeyPairSync('rsa', {
  modulusLength: 3072,
});
const origin = 'https://example.org';
const onSend = vi.fn();
const fetchMock = vi.mocked(fetchWithTimeout);
let root: ReturnType<typeof createRoot>;
const click = async (selector: string) => {
  await act(async () =>
    document.querySelector<HTMLButtonElement>(selector)!.click(),
  );
};
const button = (text: string) =>
  Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === text,
  )!;
beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('crypto', webcrypto);
  const container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  fetchMock.mockResolvedValueOnce(
    Response.json({
      origin,
      publicKey: publicKey
        .export({ type: 'spki', format: 'der' })
        .toString('base64'),
    }),
  );
  await act(async () =>
    root.render(<WebsiteSignIn conversationId="chat" onSend={onSend} />),
  );
  await click('button[aria-label="Website sign-in"]');
  expect(document.querySelector('dialog')?.textContent).toContain(origin);
  document.querySelector<HTMLInputElement>('dialog input')!.value =
    'user@example.org';
  document.querySelector<HTMLInputElement>('input[type=password]')!.value =
    'test-only-value';
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it('encrypts only for the displayed origin and sends a fixed chat turn after submission', async () => {
  fetchMock.mockResolvedValueOnce(Response.json({ submitted: true }));
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });
  const request = JSON.parse(String(fetchMock.mock.calls[1][1]?.body));
  expect(request).toMatchObject({
    operation: 'submitSignIn',
    conversationId: 'chat',
  });
  const clear = privateDecrypt(
    { key: privateKey, oaepHash: 'sha256', oaepLabel: Buffer.from(origin) },
    Buffer.from(request.ciphertext, 'base64'),
  );
  expect(JSON.parse(clear.toString())).toEqual({
    username: 'user@example.org',
    password: 'test-only-value',
  });
  expect(JSON.stringify(fetchMock.mock.calls)).not.toMatch(
    /user@example|test-only-value/,
  );
  expect(onSend.mock.calls[0][0]).toEqual({
    role: 'user',
    content: expect.stringContaining('Check the open tab'),
  });
  expect(JSON.stringify(onSend.mock.calls)).not.toMatch(
    /user@example|test-only-value|ciphertext/,
  );
  expect(document.querySelector('dialog')).toBeNull();
});

it('discards values on cancellation without sending', async () => {
  await click('form button[type=button]');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(onSend).not.toHaveBeenCalled();
  expect(document.querySelector('input[type=password]')).toBeNull();
});

it('clears the form and stops on uncertain outcome', async () => {
  fetchMock.mockRejectedValueOnce(new Error('private diagnostic'));
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
  expect(document.querySelector('input[type=password]')).toBeNull();
  expect(document.body.textContent).toContain('could not be confirmed');
  expect(document.body.textContent).not.toContain('private diagnostic');
  expect(onSend).not.toHaveBeenCalled();
});

const launch = 'button[aria-label="Website sign-in"]';
const site = {
  origin: 'https://other.example.org',
  mode: 'site',
  publicKey: publicKey
    .export({ type: 'spki', format: 'der' })
    .toString('base64'),
};

const limited = () => new Response('private diagnostic', { status: 429 });
const operations = () =>
  fetchMock.mock.calls.map(
    ([, init]) => JSON.parse(String(init?.body)).operation,
  );

it('clears a throttled submission and only checks again on request', async () => {
  fetchMock
    .mockResolvedValueOnce(limited())
    .mockResolvedValueOnce(limited())
    .mockResolvedValueOnce(Response.json(site));
  await act(async () => {
    button('Sign in and continue').click();
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
  });
  expect(document.querySelector('input[type=password]')).toBeNull();
  expect(document.body.textContent).toContain('Too many sign-in requests');
  expect(document.body.textContent).not.toContain('private diagnostic');
  await act(async () => button('Check again').click());
  expect(document.body.textContent).toContain('Too many sign-in requests');
  await act(async () => button('Check again').click());
  expect(
    document.querySelector<HTMLInputElement>('input[type=password]')?.value,
  ).toBe('');
  expect(button('Sign in and continue').disabled).toBe(true);
  expect(operations()).toEqual([
    'prepareSignIn',
    'submitSignIn',
    'prepareSignIn',
    'prepareSignIn',
  ]);
  expect(onSend).not.toHaveBeenCalled();
});

it('offers the correct recovery when throttled before the first private frame', async () => {
  await click('form button[type=button]');
  fetchMock
    .mockResolvedValueOnce(Response.json({ reason: 'no-tab' }, { status: 422 }))
    .mockResolvedValueOnce(limited())
    .mockResolvedValueOnce(Response.json({ origin, publicKey: site.publicKey }))
    .mockResolvedValueOnce(limited());
  await click(launch);
  const open = async () => {
    document.querySelector<HTMLInputElement>('input[inputmode=url]')!.value =
      'example.org/login';
    await act(async () => button('Open website').click());
  };
  await open();
  expect(document.body.textContent).toContain('open the website again');
  await open();
  await act(async () => {
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(5));
  });
  expect(document.body.textContent).toContain('choose Reconnect');
  expect(operations().slice(2)).toEqual([
    'openPrivateSignIn',
    'openPrivateSignIn',
    'privateSignIn',
  ]);
  expect(onSend).not.toHaveBeenCalled();
});

it('checks the current tab again and requires fresh consent for each site form', async () => {
  await click('form button[type=button]');
  fetchMock
    .mockResolvedValueOnce(
      Response.json({ reason: 'no-form', origin }, { status: 422 }),
    )
    .mockResolvedValueOnce(Response.json(site))
    .mockResolvedValueOnce(Response.json(site))
    .mockResolvedValueOnce(Response.json({ submitted: true }));
  await click(launch);
  expect(document.body.textContent).toContain(
    'No login form is open on ' + origin,
  );
  await click('dialog button:last-child');
  expect(document.querySelector('dialog')?.textContent).toContain(site.origin);
  const consent = 'dialog input[type=checkbox]';
  const submit = 'form button[type=submit]';
  const password = 'dialog input[type=password]';
  expect(document.querySelector<HTMLInputElement>(password)?.value).toBe('');
  expect(document.querySelector<HTMLButtonElement>(submit)?.disabled).toBe(
    true,
  );
  await click(consent);
  document.querySelector<HTMLInputElement>(password)!.value = 'do-not-reuse';
  await click('form button[type=button]');
  await click(launch);
  expect(document.querySelector<HTMLInputElement>(consent)?.checked).toBe(
    false,
  );
  expect(document.querySelector<HTMLInputElement>(password)?.value).toBe('');
  await click(consent);
  document.querySelector<HTMLInputElement>('dialog input:not([type])')!.value =
    'sample';
  document.querySelector<HTMLInputElement>(password)!.value = 'test-only-value';
  await act(async () => {
    document.querySelector<HTMLButtonElement>(submit)!.click();
    await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
  });
  const request = JSON.parse(String(fetchMock.mock.calls.at(-1)?.[1]?.body));
  const clear = privateDecrypt(
    {
      key: privateKey,
      oaepHash: 'sha256',
      oaepLabel: Buffer.from('site:' + site.origin),
    },
    Buffer.from(request.ciphertext, 'base64'),
  );
  expect(JSON.parse(clear.toString())).toEqual({
    username: 'sample',
    password: 'test-only-value',
  });
  expect(fetchMock).toHaveBeenCalledTimes(5);
});

it('ignores a delayed challenge after close and reopen', async () => {
  await click('form button[type=button]');
  let resolve!: (response: Response) => void;
  fetchMock
    .mockReturnValueOnce(
      new Promise<Response>((done) => {
        resolve = done;
      }),
    )
    .mockResolvedValueOnce(Response.json(site));
  await click(launch);
  await click('dialog button');
  await click(launch);
  await act(async () =>
    resolve(Response.json({ origin, publicKey: site.publicKey })),
  );
  expect(document.querySelector('dialog')?.textContent).toContain(site.origin);
  expect(document.querySelector('dialog input[type=checkbox]')).not.toBeNull();
});

function privateCommand(options?: RequestInit) {
  const body = JSON.parse(String(options?.body));
  expect(body.operation).toBe('privateSignIn');
  return JSON.parse(
    privateDecrypt(
      {
        key: privateKey,
        oaepHash: 'sha256',
        oaepLabel: Buffer.from('private:' + origin),
      },
      Buffer.from(body.ciphertext, 'base64'),
    ).toString(),
  );
}

function privateResponse(key: string, frame: object) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', Buffer.from(key, 'base64'), iv);
  const sealed = Buffer.concat([
    iv,
    cipher.update(JSON.stringify({ origin, jpeg: '/9j/', ...frame })),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString('base64');
  return Response.json({ sealed });
}

it('opens private controls for the saved task and returns without starting a job or chat', async () => {
  await act(async () =>
    root.render(
      <WebsiteSignIn key="task" automationId="miles" disabled={false} />,
    ),
  );
  fetchMock.mockReset();
  const ops: string[] = [];
  fetchMock.mockImplementation(async (_, options) => {
    const body = JSON.parse(String(options?.body));
    expect(body.automationId).toBe('miles');
    expect(body).not.toHaveProperty('conversationId');
    if (body.operation === 'preparePrivateSignIn')
      return Response.json({ origin, publicKey: site.publicKey });
    const command = privateCommand(options);
    ops.push(command.op);
    if (command.op === 'finish') return Response.json({ submitted: true });
    return privateResponse(command.key, {
      editable: false,
      token: 'a'.repeat(32),
    });
  });
  await act(async () => {
    document.querySelector<HTMLButtonElement>('button')!.click();
  });
  await act(async () => {
    await vi.waitFor(() => expect(ops).toEqual(['view']));
  });
  await act(async () => {
    button('Return to agent').click();
    await vi.waitFor(() => expect(ops).toEqual(['view', 'finish']));
  });
  expect(document.querySelector('dialog')).toBeNull();
  expect(document.body.textContent).toContain('Choose Run Now');
  expect(onSend).not.toHaveBeenCalled();
  expect(fetchMock).toHaveBeenCalledTimes(3);
});

it.each(['watch', 'fill'])(
  'keeps the private frame after a throttled %s until the owner refreshes',
  async (operation) => {
    vi.useFakeTimers();
    const ops: string[] = [];
    let token = '';
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ origin, publicKey: site.publicKey }),
      )
      .mockImplementation(async (_, options) => {
        const command = privateCommand(options);
        expect(command.token).toBe(token);
        ops.push(command.op);
        if (command.op === operation) return limited();
        token = randomBytes(16).toString('hex');
        return privateResponse(command.key, {
          token,
          editable: operation === 'fill',
          field: 'password',
          passwordFill: operation === 'fill' ? 'matched' : undefined,
        });
      });
    await act(async () => button('Open private view').click());
    await act(async () => {
      await vi.waitFor(() => expect(ops).toEqual(['view']));
    });
    const page = document.querySelector('img[alt="Private site view"]');
    expect(page).not.toBeNull();
    const field = document.querySelector<HTMLInputElement>(
      'input[type=password]',
    );
    await act(async () => {
      if (operation === 'fill') {
        field!.value = 'private-code';
        button('Fill password').click();
      } else await vi.advanceTimersByTimeAsync(1200);
      await vi.waitFor(() => expect(ops).toEqual(['view', operation]));
    });
    expect(document.body.textContent).toContain('choose Refresh');
    expect(document.body.textContent).not.toContain('Password filled.');
    expect(document.body.textContent).not.toContain('private diagnostic');
    expect(document.querySelector('img[alt="Private site view"]')).toBe(page);
    if (field) expect(field.value).toBe('');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30000);
    });
    expect(fetchMock).toHaveBeenCalledTimes(4);
    await act(async () => {
      document
        .querySelector<HTMLButtonElement>('button[aria-label="Refresh"]')!
        .click();
      await vi.waitFor(() => expect(ops).toEqual(['view', operation, 'view']));
    });
    expect(document.body.textContent).not.toContain('choose Refresh');
    expect(document.querySelector('img[alt="Private site view"]')).toBe(page);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain('private-code');
    expect(onSend).not.toHaveBeenCalled();
  },
);

it.each([
  ['code', 'Fill code', ''],
  ['matched', 'Fill password', 'Password filled.'],
  ['cleared', 'Fill password', 'empty after filling'],
  ['changed', 'Fill password', 'contains a different value'],
  ['unknown', 'Fill password', 'before the password could be checked'],
])(
  'keeps a pending sign-in private and shows the %s outcome',
  async (outcome, label, message) => {
    const password = outcome !== 'code';
    const ops: string[] = [];
    let token = '';
    fetchMock
      .mockResolvedValueOnce(
        Response.json({ origin, reason: 'private-password' }, { status: 422 }),
      )
      .mockResolvedValueOnce(
        Response.json({ origin, publicKey: site.publicKey }),
      )
      .mockImplementation(async (_, options) => {
        const command = privateCommand(options);
        expect(command.token).toBe(token);
        if (command.op === 'fill') expect(command.text).toBe('private-code');
        ops.push(command.op);
        if (command.op === 'finish') return Response.json({ submitted: true });
        token = randomBytes(16).toString('hex');
        return privateResponse(command.key, {
          token,
          editable: true,
          field: password ? 'password' : 'code',
          passwords: password
            ? [
                {
                  x: 790,
                  y: 298,
                  width: 295,
                  height: 64,
                  filled:
                    command.op === 'fill' &&
                    ['matched', 'changed'].includes(outcome),
                  selected: true,
                  disabled: false,
                },
              ]
            : undefined,
          codes: password
            ? undefined
            : [
                {
                  x: 240,
                  y: 90,
                  width: 140,
                  height: 36,
                  filled: command.op === 'fill',
                  selected: true,
                  disabled: false,
                },
              ],
          passwordFill: password && command.op === 'fill' ? outcome : undefined,
        });
      });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    });
    expect(document.body.textContent).toContain('password field is still open');
    expect(document.body.textContent).not.toContain('Check again');
    expect(button('Open private view')).toBeUndefined();
    await act(async () => {
      await vi.waitFor(() => expect(ops).toEqual(['view']));
    });
    if (password) {
      expect(document.body.textContent).toContain('Password selected.');
      expect(document.body.textContent).not.toContain('••••••••');
      await act(async () => button(label).click());
      expect(ops).toEqual(['view']);
    }
    const field = password
      ? 'input[aria-label="Password for selected field"]'
      : 'input[aria-label="Verification code"]';
    document.querySelector<HTMLInputElement>(field)!.value = 'private-code';
    await act(async () => {
      button(label).click();
      await vi.waitFor(() => expect(ops).toEqual(['view', 'fill']));
    });
    expect(document.querySelector<HTMLInputElement>(field)!.value).toBe('');
    if (!password) {
      expect(document.body.textContent).toContain('Code entered.');
      expect(document.body.textContent).toContain('••••••••');
      expect(document.body.textContent).not.toContain('private-code');
      expect(button('Replace code')).toBeTruthy();
      const keyboard = document.querySelector<HTMLButtonElement>(
        'button[aria-label="Keyboard"]',
      )!;
      expect(button('Enter')).toBeUndefined();
      await act(async () => keyboard.click());
      expect(button('Enter')).toBeTruthy();
      expect(ops).toEqual(['view', 'fill']);
    } else {
      expect(document.body.textContent).toContain(message);
      expect(document.body.textContent).not.toContain('private-code');
      const filled = ['matched', 'changed'].includes(outcome);
      expect(document.body.textContent?.includes('••••••••')).toBe(filled);
      expect(
        button(filled ? 'Replace password' : 'Fill password'),
      ).toBeTruthy();
      if (outcome !== 'matched')
        expect(document.body.textContent).not.toContain('Password filled.');
    }
    expect(onSend).not.toHaveBeenCalled();
    await act(async () => {
      button('Return to agent').click();
      await vi.waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    });
    expect(ops).toEqual(['view', 'fill', 'finish']);
    expect(
      JSON.stringify([fetchMock.mock.calls, onSend.mock.calls]),
    ).not.toMatch(/private-code|test-only-value|user@example/);
    expect(document.querySelector('dialog')).toBeNull();
  },
);

it('opens a missing tab through the existing private channel and reopens a paused view directly', async () => {
  await click('form button[type=button]');
  fetchMock
    .mockResolvedValueOnce(Response.json({ reason: 'no-tab' }, { status: 422 }))
    .mockResolvedValueOnce(Response.json({ origin, publicKey: site.publicKey }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockResolvedValueOnce(
      Response.json({ reason: 'private-active', origin }, { status: 422 }),
    )
    .mockResolvedValueOnce(Response.json({ origin, publicKey: site.publicKey }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }));
  await click(launch);
  const enter = document.querySelector<HTMLInputElement>(
    'input[inputmode=url]',
  )!;
  enter.value = 'https://example.org/login?token=private';
  await click('form button[type=submit]');
  expect(fetchMock).toHaveBeenCalledTimes(2);
  enter.value = 'example.org/login';
  await click('form button[type=submit]');
  await act(async () => {
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(4));
  });
  const requests = () =>
    fetchMock.mock.calls.map(([, opts]) => JSON.parse(String(opts?.body)));
  expect(requests()[2]).toEqual({
    conversationId: 'chat',
    operation: 'openPrivateSignIn',
    url: origin + '/login',
  });
  expect(requests()[3].operation).toBe('privateSignIn');
  const hide = Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === 'Hide',
  )!;
  await act(async () => hide.click());
  await click(launch);
  await act(async () => {
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(7));
  });
  expect(
    requests()
      .slice(-3)
      .map((body) => body.operation),
  ).toEqual(['prepareSignIn', 'preparePrivateSignIn', 'privateSignIn']);
  expect(onSend).not.toHaveBeenCalled();
  expect(JSON.stringify(requests())).not.toMatch(
    /private diagnostic|token=private|test-only-value/,
  );
});
