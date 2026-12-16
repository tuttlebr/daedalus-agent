import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import { WebsiteSignIn } from '@/components/chat/WebsiteSignIn';

import { generateKeyPairSync, privateDecrypt, webcrypto } from 'node:crypto';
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
