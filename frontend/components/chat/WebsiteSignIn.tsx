'use client';

import { IconKey, IconLoader2, IconLock } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';

import { signInPage } from '@/utils/app/signInPage';

import type { Message } from '@/types/chat';

import { Button, IconButton, Input } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces/ModalSurface';

import { PrivateBrowserView } from './PrivateBrowserView';
import {
  type Challenge,
  SignInRateLimitError,
  encryptCommand,
  signInRequest,
} from './signInTransport';

type Screen =
  | { kind: 'checking' }
  | { kind: 'address' }
  | { kind: 'form'; challenge: Challenge }
  | { kind: 'problem'; origin?: string; message: string }
  | { kind: 'private'; start?: Challenge; notice?: string };

const rateLimited =
  'Too many sign-in requests. Wait a moment, then choose Check again for a fresh form.';

function unavailable(reason: string, origin?: string) {
  switch (reason) {
    case 'unauthorized':
      return 'Reopen this chat while signed in.';
    case 'busy':
      return 'The browser is busy. Check the tab again in a moment.';
    case 'insecure':
      return 'Open the HTTPS version of the site before signing in.';
    case 'no-form':
      return (
        'No login form is open on ' +
        (origin || 'this page') +
        '. You can open it yourself in private view.'
      );
    case 'unsupported':
      return 'This page needs you to sign in directly in private view.';
    default:
      return 'Couldn’t check the open tab. Try again in a moment.';
  }
}

type WebsiteSignInProps =
  | { conversationId: string; onSend: (message: Message) => void }
  | { automationId: string; disabled: boolean };

export function WebsiteSignIn(props: WebsiteSignInProps) {
  const automation = 'automationId' in props;
  const conversationId = automation
    ? { automationId: props.automationId }
    : props.conversationId;
  const [returned, setReturned] = useState(false);
  const [screen, setScreen] = useState<Screen>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [consent, setConsent] = useState(false);
  const username = useRef<HTMLInputElement>(null);
  const password = useRef<HTMLInputElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const generation = useRef(0);
  const sending = useRef(false);
  const challenge = screen?.kind === 'form' ? screen.challenge : undefined;
  const privateView = screen?.kind === 'private';

  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  useEffect(() => {
    if (!challenge || busy) return;
    const timer = window.setTimeout(() => {
      setScreen({
        kind: 'problem',
        message: 'This form expired. Check the tab again for a fresh form.',
      });
    }, 120000);
    return () => window.clearTimeout(timer);
  }, [challenge, busy]);

  function close() {
    generation.current++;
    setScreen(undefined);
    setError('');
    setConsent(false);
  }

  function resume(manual: boolean) {
    close();
    // Never send the page, form fields or private frames into Chat.
    if (automation) {
      setReturned(true);
      return;
    }
    props.onSend({
      role: 'user',
      content: manual
        ? 'I returned control of the browser. Check the open tab and continue my request if signed in.'
        : 'I submitted the website sign-in form. Check the open tab and continue my request if signed in.',
    });
  }

  async function prepare() {
    const id = ++generation.current;
    setConsent(false);
    setReturned(false);
    setScreen({ kind: 'checking' });
    setError('');
    if (!window.crypto?.subtle) {
      setScreen({
        kind: 'problem',
        message: 'Open Daedalus over HTTPS to use website sign-in.',
      });
      return;
    }
    try {
      const result = await signInRequest(
        conversationId,
        automation ? 'preparePrivateSignIn' : 'prepareSignIn',
      );
      if (generation.current !== id) return;
      if (result.reason === 'no-tab') setScreen({ kind: 'address' });
      else if (result.reason === 'private-active')
        setScreen({ kind: 'private' });
      else if (result.reason)
        setScreen({
          kind: 'problem',
          origin: result.origin,
          message:
            automation && result.reason === 'unauthorized'
              ? 'Refresh Autonomy and check this task’s browser access.'
              : unavailable(result.reason, result.origin),
        });
      else if (automation) setScreen({ kind: 'private', start: result });
      else setScreen({ kind: 'form', challenge: result });
    } catch (cause) {
      if (generation.current === id)
        setScreen({
          kind: 'problem',
          message:
            cause instanceof SignInRateLimitError
              ? rateLimited
              : unavailable(''),
        });
    }
  }

  async function openPage(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (sending.current) return;
    const url = signInPage(address.current?.value);
    if (!url) {
      setError(
        'Use a public HTTPS address without sign-in details, query parameters or a fragment.',
      );
      return;
    }
    const id = generation.current;
    sending.current = true;
    setBusy(true);
    setError('');
    try {
      const result = await signInRequest(
        conversationId,
        'openPrivateSignIn',
        url,
      );
      if (id !== generation.current) return;
      if (result.reason === 'private-active' || result.reason === 'busy')
        return await prepare();
      if (result.reason) throw new Error();
      setScreen({ kind: 'private', start: result });
    } catch (cause) {
      if (id === generation.current)
        setError(
          cause instanceof SignInRateLimitError
            ? 'Too many sign-in requests. Wait a moment, then open the website again.'
            : 'Couldn’t open that page. Check the address or try the site’s homepage.',
        );
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!challenge || sending.current || !username.current || !password.current)
      return;
    if (challenge.mode === 'site' && !consent) return;
    const id = generation.current;
    sending.current = true;
    setBusy(true);
    setError('');
    // Read uncontrolled fields once, then clear the form before the request.
    const encrypted = encryptCommand(
      challenge,
      challenge.mode === 'site' ? 'site:' : '',
      { username: username.current.value, password: password.current.value },
    );
    event.currentTarget.reset();
    setConsent(false);
    try {
      const ciphertext = await encrypted;
      if (generation.current !== id) return;
      const result = await signInRequest(
        conversationId,
        'submitSignIn',
        ciphertext,
      );
      if (generation.current !== id) return;
      if (result.submitted === true) return resume(false);
      if (
        result.reason === 'private-password' ||
        result.reason === 'private-verification' ||
        result.reason === 'private-pending'
      ) {
        setScreen({
          kind: 'private',
          notice:
            result.reason === 'private-password'
              ? 'The password field is still open. Check the site’s message before trying again.'
              : result.reason === 'private-verification'
              ? 'The site is asking for a verification code.'
              : 'Check the site’s response before returning control.',
        });
        return;
      }
      throw new Error();
    } catch (cause) {
      if (generation.current !== id) return;
      if (cause instanceof RangeError) {
        setError('These details are too long for this form. Try private view.');
        return;
      }
      setScreen({
        kind: 'problem',
        message:
          cause instanceof SignInRateLimitError
            ? rateLimited
            : 'Sign-in could not be confirmed. Check the tab before trying again.',
      });
    } finally {
      sending.current = false;
      setBusy(false);
    }
  }

  const site =
    challenge?.origin ??
    (screen?.kind === 'problem' ? screen.origin : undefined);
  return (
    <>
      {automation ? (
        <>
          <Button
            size="sm"
            variant="secondary"
            disabled={props.disabled}
            onClick={prepare}
          >
            <IconKey size={16} aria-hidden /> Website sign-in
          </Button>
          {returned && (
            <p role="status" className="w-full text-sm text-secondary">
              Control returned. Choose Run Now to check the site before this
              temporary session expires.
            </p>
          )}
        </>
      ) : (
        <IconButton
          icon={<IconKey />}
          aria-label="Website sign-in"
          title="Website sign-in"
          variant="ghost"
          size="sm"
          className="chat-input-action flex-shrink-0"
          onClick={prepare}
        />
      )}
      <ModalSurface
        open={!!screen}
        onClose={() => {
          if (!sending.current) close();
        }}
        aria-label="Website sign-in"
        className={`w-full ${
          privateView ? 'max-w-5xl' : 'max-w-md'
        } overflow-y-auto rounded-2xl border border-separator bg-panel p-5 text-primary`}
      >
        <h2 className="flex items-center gap-2 text-lg font-semibold">
          <IconLock size={19} aria-hidden="true" />
          Website sign-in
        </h2>
        {automation && (
          <p className="mt-2 text-sm text-secondary">
            This tab belongs only to this automation. After you return control,
            it can read the site and use the signed-in account until the tab
            closes. Check the address before typing.
          </p>
        )}
        {site && (
          <p
            className="mt-3 break-all rounded-xl bg-control px-3 py-2 font-mono text-sm font-semibold"
            dir="ltr"
          >
            {site}
          </p>
        )}
        {privateView ? (
          <PrivateBrowserView
            conversationId={conversationId}
            initialChallenge={screen.start}
            websiteCheck={automation}
            notice={screen.notice}
            onClose={close}
            onFinish={() => resume(true)}
          />
        ) : busy ? (
          <div role="status" className="mt-5 flex items-start gap-3 text-sm">
            <IconLoader2
              aria-hidden="true"
              className="shrink-0 motion-safe:animate-spin"
            />
            {challenge ? (
              <p>
                Waiting for the site to respond. If it needs another step,
                you’ll see it here.
              </p>
            ) : (
              <p>Opening the site in the sandbox…</p>
            )}
          </div>
        ) : screen?.kind === 'address' ? (
          <form
            className="mt-4 space-y-4 text-sm"
            onSubmit={openPage}
            autoComplete="off"
          >
            <label className="block">
              Website address
              <Input
                ref={address}
                required
                maxLength={512}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                inputMode="url"
                placeholder="example.org/login"
                wrapperClassName="mt-1"
              />
            </label>
            <p>
              Private view hides your input from the agent. Check the address
              first. The site’s scripts and sign-in provider can see what you
              enter.
            </p>
            {error && <p role="alert">{error}</p>}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={close}>
                Cancel
              </Button>
              <Button type="submit">Open website</Button>
            </div>
          </form>
        ) : challenge ? (
          <form
            key={challenge.publicKey}
            autoComplete="off"
            className="mt-3 space-y-3 text-sm"
            onSubmit={submit}
          >
            <p>
              Check the site address. Your details stay out of chat. The agent
              can use the account after sign-in.
            </p>
            <label className="block">
              Username or email
              <Input
                ref={username}
                required
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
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
                wrapperClassName="mt-1"
              />
            </label>
            {challenge.mode === 'site' && (
              <label className="flex items-start gap-3 rounded-xl bg-control p-3">
                <input
                  type="checkbox"
                  className="mt-1 shrink-0"
                  checked={consent}
                  required
                  onChange={(event) => setConsent(event.target.checked)}
                />
                <span>
                  Use this site’s own form this time. Its scripts and sign-in
                  provider can receive my username and password.
                </span>
              </label>
            )}
            {error && <p role="alert">{error}</p>}
            <div className="flex flex-wrap justify-end gap-2">
              <Button type="button" variant="secondary" onClick={close}>
                Cancel
              </Button>
              <Button
                type="submit"
                disabled={challenge.mode === 'site' && !consent}
              >
                Sign in and continue
              </Button>
            </div>
          </form>
        ) : (
          <div className="mt-3 space-y-4 text-sm">
            <p role="status">
              {screen?.kind === 'problem'
                ? screen.message
                : 'Checking the open tab…'}
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" variant="secondary" onClick={close}>
                Close
              </Button>
              {screen?.kind === 'problem' && window.crypto?.subtle && (
                <Button
                  type="button"
                  variant={site ? 'secondary' : 'primary'}
                  onClick={prepare}
                >
                  Check again
                </Button>
              )}
            </div>
          </div>
        )}
        {site && !privateView && !busy && (
          <div className="mt-4 space-y-2 border-t border-separator pt-3 text-sm">
            <p className="text-secondary">
              In private view, you control the site. Its scripts and sign-in
              provider can see what you enter.
            </p>
            <Button
              type="button"
              variant={challenge ? 'ghost' : 'primary'}
              fullWidth
              onClick={() => {
                setError('');
                setScreen({ kind: 'private' });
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
