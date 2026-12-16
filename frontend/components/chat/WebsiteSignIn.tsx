'use client';

import { IconKey } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';

import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import type { Message } from '@/types/chat';

import { Button, IconButton, Input } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces/ModalSurface';

interface Challenge {
  origin: string;
  publicKey: string;
}

async function request(conversationId: string, ciphertext?: string) {
  const response = await fetchWithTimeout(
    '/api/chat/website-sign-in',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      body: JSON.stringify({
        conversationId,
        operation: ciphertext ? 'submitSignIn' : 'prepareSignIn',
        ciphertext,
      }),
    },
    38000,
  );
  if (!response.ok) throw new Error();
  return response.json();
}

export function WebsiteSignIn({
  conversationId,
  onSend,
}: {
  conversationId: string;
  onSend: (message: Message) => void;
}) {
  const [open, setOpen] = useState(false);
  const [challenge, setChallenge] = useState<Challenge>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const generation = useRef(0);

  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );

  useEffect(() => {
    if (!challenge || busy) return;
    const timer = window.setTimeout(() => {
      setChallenge(undefined);
      setError('This form expired. Reopen Website sign-in to try again.');
    }, 120000);
    return () => window.clearTimeout(timer);
  }, [challenge, busy]);

  function close() {
    generation.current++;
    setOpen(false);
    setChallenge(undefined);
    setError('');
  }

  async function prepare() {
    const id = ++generation.current;
    setOpen(true);
    setError('');
    if (!window.crypto?.subtle) {
      setError('Open Chat over HTTPS to use website sign-in.');
      return;
    }
    try {
      const result = await request(conversationId);
      if (generation.current === id) setChallenge(result);
    } catch {
      if (generation.current === id)
        setError(
          'Ask the agent to open the site’s HTTPS login page in this chat. Website sign-in needs a username and password on the same form.',
        );
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge || busy || !username.current || !password.current) return;
    const id = generation.current;
    setBusy(true);
    setError('');
    // Read uncontrolled fields once. Chat drafts, attachments and the stream
    // worker receive only the fixed continuation below.
    const encoder = new TextEncoder();
    const bytes = encoder.encode(
      JSON.stringify({
        username: username.current.value,
        password: password.current.value,
      }),
    );
    event.currentTarget.reset();
    try {
      const key = await crypto.subtle.importKey(
        'spki',
        Uint8Array.from(atob(challenge.publicKey), (c) => c.charCodeAt(0)),
        { name: 'RSA-OAEP', hash: 'SHA-256' },
        false,
        ['encrypt'],
      );
      // RSA-OAEP with a 3072-bit key and SHA-256 holds 318 bytes.
      if (bytes.length > 318) {
        setError('These details are too long for website sign-in.');
        return;
      }
      const encrypted = await crypto.subtle.encrypt(
        { name: 'RSA-OAEP', label: encoder.encode(challenge.origin) },
        key,
        bytes,
      );
      bytes.fill(0);
      if (generation.current !== id) return;
      const result = await request(
        conversationId,
        btoa(String.fromCharCode(...new Uint8Array(encrypted))),
      );
      if (generation.current !== id) return;
      if (result.submitted !== true) throw new Error();
      close();
      onSend({
        role: 'user',
        content:
          'I submitted the website sign-in form. Check the open tab and continue my request if signed in.',
      });
    } catch {
      if (generation.current === id) {
        setChallenge(undefined);
        setError(
          'Sign-in could not be confirmed. Ask the agent to check the site before you try again.',
        );
      }
    } finally {
      bytes.fill(0);
      setBusy(false);
    }
  }

  return (
    <>
      <IconButton
        icon={<IconKey />}
        aria-label="Website sign-in"
        variant="ghost"
        size="sm"
        className="chat-input-action flex-shrink-0"
        onClick={prepare}
      />
      <ModalSurface
        open={open}
        onClose={() => {
          if (!busy) close();
        }}
        aria-label="Website sign-in"
        className="w-full max-w-md overflow-y-auto rounded-2xl border border-separator bg-panel p-5 text-primary"
      >
        <h2 className="text-lg font-semibold">Website sign-in</h2>
        {challenge ? (
          <form
            autoComplete="off"
            className="mt-3 space-y-4 text-sm"
            onSubmit={submit}
          >
            <p>
              Check the address before you sign in. This form expires in two
              minutes.
            </p>
            <p
              className="break-all rounded-xl bg-control px-3 py-2 font-mono font-semibold"
              dir="ltr"
            >
              {challenge.origin}
            </p>
            <p className="text-secondary">
              The sandbox sends your details to this site. The agent can read
              account pages and act on your request. Keep passwords out of
              messages.
            </p>
            <label className="block">
              Username or email
              <Input
                ref={username}
                required
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                disabled={busy}
                wrapperClassName="mt-1"
              />
            </label>
            <label className="block">
              Password
              <Input
                ref={password}
                required
                type="password"
                autoComplete="off"
                disabled={busy}
                wrapperClassName="mt-1"
              />
            </label>
            {error && <p role="alert">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                disabled={busy}
                onClick={close}
              >
                Cancel
              </Button>
              <Button type="submit" disabled={busy}>
                {busy ? 'Submitting…' : 'Sign in and continue'}
              </Button>
            </div>
          </form>
        ) : (
          <div className="mt-3 space-y-4 text-sm">
            <p role="status">{error || 'Checking the open tab…'}</p>
            <div className="flex justify-end">
              <Button type="button" variant="secondary" onClick={close}>
                Close
              </Button>
            </div>
          </div>
        )}
      </ModalSurface>
    </>
  );
}
