'use client';

import { IconKey } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';

import type { Message } from '@/types/chat';

import { Button, IconButton, Input } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces/ModalSurface';

import { PrivateBrowserView } from './PrivateBrowserView';
import {
  type Challenge,
  encryptCommand,
  signInRequest,
} from './signInTransport';

function unavailable(reason: string, origin?: string) {
  switch (reason) {
    case 'private-password':
      return 'The password field is still open. Check the site’s response in private view.';
    case 'private-verification':
      return 'The site is asking for a verification code. Enter it in private view.';
    case 'private-pending':
      return 'The site is still signing you in. Check its progress in private view.';
    case 'private-active':
      return 'The agent is paused. Reopen private view to finish or discard this tab.';
    case 'unauthorized':
      return 'Reopen this chat while signed in to check its browser tab.';
    case 'no-tab':
      return 'This chat has no open tab. Ask the agent to reopen the login page.';
    case 'busy':
      return 'The browser is busy. Check again when the agent finishes.';
    case 'insecure':
      return 'Ask the agent to open the HTTPS version of the login page.';
    case 'no-form':
      return `No login form is open on ${
        origin || 'this page'
      }. Ask the agent to open the form or check whether you’re already signed in.`;
    case 'unsupported':
      return `Website sign-in can’t use this form on ${
        origin || 'this page'
      }. Ask the agent to look for a separate HTTPS login page.`;
    default:
      return 'Couldn’t check the open tab. Try again in a moment.';
  }
}

export function WebsiteSignIn({
  conversationId,
  onSend,
}: {
  conversationId: string;
  onSend: (message: Message) => void;
}) {
  const [privateView, setPrivateView] = useState(false);
  const [paused, setPaused] = useState(false);
  const [site, setSite] = useState('');
  const [open, setOpen] = useState(false);
  const [challenge, setChallenge] = useState<Challenge>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [consent, setConsent] = useState(false);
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
    setPrivateView(false);
    setSite('');
    setPaused(false);
    setChallenge(undefined);
    setError('');
  }

  async function prepare() {
    const id = ++generation.current;
    setChallenge(undefined);
    setConsent(false);
    setSite('');
    setPaused(false);
    setOpen(true);
    setError('');
    if (!window.crypto?.subtle) {
      setError('Open Chat over HTTPS to use website sign-in.');
      return;
    }
    try {
      const result = await signInRequest(conversationId, 'prepareSignIn');
      if (generation.current !== id) return;
      setSite(result.origin || '');
      setPaused(result.reason === 'private-active');
      if (result.reason) setError(unavailable(result.reason, result.origin));
      else setChallenge(result);
    } catch {
      if (generation.current === id) setError(unavailable(''));
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge || busy || !username.current || !password.current) return;
    if (challenge.mode === 'site' && !consent) return;
    const id = generation.current;
    setBusy(true);
    setError('');
    // Read uncontrolled fields once. Chat drafts, attachments and the stream
    // worker receive only the fixed continuation below.
    const encrypted = encryptCommand(
      challenge,
      challenge.mode === 'site' ? 'site:' : '',
      {
        username: username.current.value,
        password: password.current.value,
      },
    );
    event.currentTarget.reset();
    try {
      const ciphertext = await encrypted;
      if (generation.current !== id) return;
      const result = await signInRequest(
        conversationId,
        'submitSignIn',
        ciphertext,
      );
      if (generation.current !== id) return;
      if (result.reason) {
        setChallenge(undefined);
        setPaused(true);
        setError(unavailable(result.reason, result.origin));
        return;
      }
      if (result.submitted !== true) throw new Error();
      close();
      onSend({
        role: 'user',
        content:
          'I submitted the website sign-in form. Check the open tab and continue my request if signed in.',
      });
    } catch (cause) {
      if (generation.current === id) {
        if (cause instanceof RangeError) {
          setError('These details are too long for website sign-in.');
          return;
        }
        setSite('');
        setChallenge(undefined);
        setError(
          'Sign-in could not be confirmed. Ask the agent to check the site and reopen the login page if needed.',
        );
      }
    } finally {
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
        className={`w-full ${
          privateView ? 'max-w-5xl' : 'max-w-md'
        } overflow-y-auto rounded-2xl border border-separator bg-panel p-5 text-primary`}
      >
        <h2 className="text-lg font-semibold">Website sign-in</h2>
        {privateView ? (
          <PrivateBrowserView
            conversationId={conversationId}
            onClose={close}
            onFinish={() => {
              close();
              onSend({
                role: 'user',
                content:
                  'I returned control of the browser. Check the open tab and continue my request if signed in.',
              });
            }}
          />
        ) : challenge ? (
          <form
            key={challenge.publicKey}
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
            {challenge.mode === 'site' ? (
              <label className="flex items-start gap-3 rounded-xl bg-control p-3">
                <input
                  type="checkbox"
                  className="mt-1 shrink-0"
                  checked={consent}
                  required
                  disabled={busy}
                  onChange={(event) => setConsent(event.target.checked)}
                />
                <span>
                  Use this site’s own form for this attempt. Its scripts and
                  sign-in provider can receive my username and password.
                </span>
              </label>
            ) : (
              <p>The sandbox sends your details directly to this site.</p>
            )}
            <p className="text-secondary">
              The agent can read account pages and act on your request. Keep
              passwords out of messages.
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
              <Button
                type="submit"
                disabled={busy || (challenge.mode === 'site' && !consent)}
              >
                {busy ? 'Submitting…' : 'Sign in and continue'}
              </Button>
            </div>
          </form>
        ) : (
          <div className="mt-3 space-y-4 text-sm">
            <p role="status">{error || 'Checking the open tab…'}</p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={close}>
                Close
              </Button>
              {error && !paused && window.crypto?.subtle && (
                <Button type="button" onClick={prepare}>
                  Check again
                </Button>
              )}
            </div>
          </div>
        )}
        {site && !privateView && !busy && (
          <div className="mt-4 space-y-2 border-t border-separator pt-3 text-sm">
            {!challenge && (
              <p className="break-all font-mono" dir="ltr">
                {site}
              </p>
            )}
            <p>
              In private view, you control the tab. The site’s scripts and
              sign-in provider can receive what you enter. The agent can use the
              account once you return control.
            </p>
            <p className="text-secondary">
              The tab closes after five minutes of inactivity.
            </p>
            <Button
              type="button"
              variant={paused ? 'primary' : 'secondary'}
              fullWidth
              onClick={() => {
                setChallenge(undefined);
                setError('');
                setPrivateView(true);
              }}
            >
              Open private view
            </Button>
          </div>
        )}
      </ModalSurface>
    </>
  );
}
