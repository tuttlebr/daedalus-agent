'use client';

import {
  IconArrowDown,
  IconArrowUp,
  IconKeyboard,
  IconRefresh,
  IconZoomIn,
  IconZoomOut,
} from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';

import { Button, IconButton, Input } from '@/components/primitives';

import {
  type Challenge,
  type SignInTarget,
  SignInRateLimitError,
  decodeBase64,
  encryptCommand,
  signInRequest,
} from './signInTransport';

type Command =
  | { op: 'view' | 'watch' | 'finish' | 'discard' }
  | { op: 'fill'; text: string }
  | { op: 'click'; x: number; y: number }
  | { op: 'scroll'; y: number }
  | { op: 'press'; code: string };

interface MaskedBox {
  x: number;
  y: number;
  width: number;
  height: number;
  selected: boolean;
  disabled: boolean;
  filled: boolean;
}

interface Frame {
  origin: string;
  jpeg: string;
  editable: boolean;
  field?: 'password' | 'code' | 'username' | 'text';
  token: string;
  skipped?: boolean;
  canSharePage?: boolean;
  passwords?: MaskedBox[];
  codes?: MaskedBox[];
  passwordFill?: 'matched' | 'cleared' | 'changed' | 'unknown';
}

// The worker masks the page image before sending it. Use the same viewport
// as the click handler, so zoom and fit keep the marker over its field.
function FieldMarker({
  box,
  label,
}: {
  box: MaskedBox;
  label: 'Password' | 'Code';
}) {
  const active = box.selected && !box.disabled;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute flex items-center overflow-hidden whitespace-nowrap rounded text-left"
      style={{
        left: (box.x / 1280) * 100 + '%',
        top: (box.y / 800) * 100 + '%',
        width: (box.width / 1280) * 100 + '%',
        height: (box.height / 800) * 100 + '%',
        background: box.disabled ? '#e2e8f0' : '#fff',
        color: box.filled ? '#0f172a' : '#475569',
        border: active ? '2px solid #2563eb' : '1px solid #64748b',
        boxShadow: active ? '0 0 0 2px #bfdbfe' : undefined,
        fontSize: 'clamp(7px, 1.35cqw, 18px)',
      }}
    >
      <span style={{ paddingInline: '1cqw' }}>
        {box.filled
          ? '••••••••'
          : box.disabled
          ? label + ' unavailable'
          : label}
      </span>
    </span>
  );
}

function PasswordFeedback({ frame }: { frame: Frame }) {
  switch (frame.passwordFill) {
    case 'matched':
      return (
        <p role="status">
          Password filled. Click the site’s sign-in button when ready.
        </p>
      );
    case 'cleared':
      return (
        <p role="alert">
          The password field is empty after filling. Check the site’s message
          before trying again.
        </p>
      );
    case 'changed':
      return (
        <p role="alert">
          The password field contains a different value. Check the site’s length
          and character limits.
        </p>
      );
    case 'unknown':
      return (
        <p role="alert">
          The form changed before the password could be checked. Review the page
          before trying again.
        </p>
      );
  }
  const box = frame.passwords?.find((box) => box.selected);
  if (!box) return null;
  if (box.disabled)
    return <p role="status">This password field is unavailable.</p>;
  return (
    <p role="status">
      {box.filled
        ? 'Password selected. Filling it again replaces the current value.'
        : 'Password selected. Enter your password below.'}
    </p>
  );
}

async function readFrame(sealed: string, key: Uint8Array): Promise<Frame> {
  const bytes = decodeBase64(sealed);
  const clear = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: bytes.subarray(0, 12) },
    await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['decrypt']),
    bytes.subarray(12),
  );
  try {
    const frame = JSON.parse(new TextDecoder().decode(clear));
    if (
      !/^[a-f0-9]{32}$/.test(frame.token) ||
      !frame.origin.startsWith('https://') ||
      new URL(frame.origin).origin !== frame.origin ||
      !frame.jpeg.startsWith('/9j/')
    )
      throw new Error();
    return frame;
  } finally {
    new Uint8Array(clear).fill(0);
  }
}

export function PrivateBrowserView({
  conversationId,
  initialChallenge,
  notice,
  websiteCheck = false,
  onClose,
  onDiscard,
  onFinish,
}: {
  conversationId: SignInTarget;
  initialChallenge?: Challenge;
  notice?: string;
  websiteCheck?: boolean;
  onClose: () => void;
  onDiscard?: () => void;
  onFinish: () => void;
}) {
  const [frame, setFrame] = useState<Frame>();
  const [busy, setBusy] = useState(false);
  const [hint, setHint] = useState(notice);
  const [watching, setWatching] = useState(false);
  const watchUntil = useRef(0);
  const nextDelay = useRef(1200);
  const focusAfterClick = useRef(false);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(false);
  const [keyboard, setKeyboard] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const challenge = useRef<Challenge | undefined>(initialChallenge);
  const active = useRef(false);
  const pending = useRef(false);

  async function act(command: Command) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setWatching(command.op === 'watch');
    if (command.op !== 'watch' && command.op !== 'view') setHint(undefined);
    setError('');
    if (field.current) field.current.value = '';
    const key = crypto.getRandomValues(new Uint8Array(32));
    try {
      if (!challenge.current) {
        const fresh = await signInRequest(
          conversationId,
          'preparePrivateSignIn',
        );
        if (!active.current) return;
        if (fresh.reason) {
          setError(
            fresh.reason === 'no-tab'
              ? 'This tab has closed. Ask the agent to open the page again.'
              : 'Couldn’t reach the tab. Try reconnecting in a moment.',
          );
          return;
        }
        challenge.current = fresh;
      }
      if (command.op === 'fill' && command.text.length > 200)
        throw new RangeError();
      const ciphertext = await encryptCommand(challenge.current!, 'private:', {
        token: frame?.token ?? '',
        key: btoa(String.fromCharCode(...key)),
        ...command,
        ...(websiteCheck && command.op === 'view'
          ? { websiteCheck: true }
          : {}),
        ...(websiteCheck && frame?.canSharePage && command.op === 'finish'
          ? { sharePage: true }
          : {}),
      });
      if (!active.current) return;
      const result = await signInRequest(
        conversationId,
        'privateSignIn',
        ciphertext,
      );
      if (!active.current) return;
      if (command.op === 'finish' && result.submitted === true)
        return onFinish();
      if (command.op === 'discard' && result.discarded === true)
        return (onDiscard ?? onClose)();
      const next = await readFrame(result.sealed, key);
      if (!active.current) return;
      if (command.op !== 'watch') {
        watchUntil.current = Date.now() + 30000;
        nextDelay.current = 1200;
      } else {
        nextDelay.current = Math.min(5000, nextDelay.current + 800);
      }
      focusAfterClick.current =
        next.editable &&
        !next.skipped &&
        (command.op === 'click' || command.op === 'press');
      setFrame(next);
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof SignInRateLimitError) {
        // Keep the last frame and its token. A new command still has to
        // pass the worker's single-use token and page identity checks.
        watchUntil.current = 0;
        setError(
          frame
            ? 'Too many website requests. Wait a moment, then choose Refresh to check the page.'
            : 'Too many website requests. Wait a moment, then choose Reconnect.',
        );
      } else if (cause instanceof RangeError && command.op === 'fill') {
        setError('This value is too long. Use a shorter value.');
      } else {
        challenge.current = undefined;
        setFrame(undefined);
        setError(
          'The view was interrupted. Reconnect to check the page before repeating an action.',
        );
      }
    } finally {
      key.fill(0);
      pending.current = false;
      if (active.current) {
        setBusy(false);
        setWatching(false);
      }
    }
  }

  const start = useRef(() => act({ op: 'view' }));
  useEffect(() => {
    active.current = true;
    const timer = window.setTimeout(start.current, 0);
    return () => {
      active.current = false;
      window.clearTimeout(timer);
    };
  }, []);

  // A site may redirect or finish verification well after the first frame.
  // Use the same single-use channel. Never refresh over an editable field
  // or replay a click, and stop when hidden or the short watch window ends.
  const watch = useRef(() => {});
  useEffect(() => {
    watch.current = () => void act({ op: 'watch' });
  });
  useEffect(() => {
    if (!frame || busy) return;
    if (focusAfterClick.current) {
      focusAfterClick.current = false;
      field.current?.focus();
    }
    if (
      frame.editable ||
      frame.skipped ||
      frame.passwordFill ||
      Date.now() >= watchUntil.current
    )
      return;
    const timer = window.setTimeout(() => {
      if (!document.hidden && Date.now() < watchUntil.current) watch.current();
    }, nextDelay.current);
    return () => window.clearTimeout(timer);
  }, [frame, busy]);

  useEffect(() => {
    if (!frame || busy) return;
    const timer = window.setTimeout(() => {
      challenge.current = undefined;
      setFrame(undefined);
      setError(
        'This view expired. Reconnect to check whether your tab is still open.',
      );
    }, 300000);
    return () => window.clearTimeout(timer);
  }, [frame, busy]);

  const password = frame?.passwords?.find(
    (box) => box.selected && !box.disabled,
  );
  const canFinish = frame && frame.origin === challenge.current?.origin;
  const code = frame?.field === 'code';
  const codeEntered =
    code && frame?.codes?.some((box) => box.selected && box.filled);
  const username = frame?.field === 'username';
  const selectedPassword = password || frame?.field === 'password';
  return (
    <div className="mt-2 space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="break-all font-mono" dir="ltr">
          {frame?.origin}
        </strong>
        <span role="status" className="text-sm text-secondary">
          {busy && !watching
            ? 'Updating…'
            : frame
            ? 'Agent paused'
            : 'Private view'}
        </span>
      </div>
      {hint && <p role="status">{hint}</p>}
      {frame && (
        <>
          <div
            className="overflow-auto rounded-xl border border-separator bg-control"
            style={{ maxHeight: '55dvh' }}
          >
            <button
              type="button"
              aria-label="Private website"
              disabled={busy}
              className="relative mx-auto block overflow-hidden"
              style={{
                containerType: 'inline-size',
                width: zoom ? '1280px' : 'min(100%, 88dvh)',
              }}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                if (event.detail === 0 || !rect.width || !rect.height) return;
                void act({
                  op: 'click',
                  x: Math.floor(
                    ((event.clientX - rect.left) * 1280) / rect.width,
                  ),
                  y: Math.floor(
                    ((event.clientY - rect.top) * 800) / rect.height,
                  ),
                });
              }}
            >
              {/* The frame exists only in memory. Never send it to an image optimizer. */}
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img
                className="block w-full"
                alt="Private site view"
                draggable={false}
                src={'data:image/jpeg;base64,' + frame.jpeg}
              />
              {frame.passwords?.map((box, i) => (
                <FieldMarker key={i} box={box} label="Password" />
              ))}
              {frame.codes?.map((box, i) => (
                <FieldMarker key={i} box={box} label="Code" />
              ))}
            </button>
          </div>
          <div
            className="flex flex-wrap items-center gap-1"
            role="group"
            aria-label="Website controls"
          >
            <IconButton
              variant="ghost"
              size="sm"
              aria-label="Refresh"
              icon={<IconRefresh />}
              disabled={busy}
              onClick={() => act({ op: 'view' })}
            />
            <IconButton
              variant="ghost"
              size="sm"
              aria-label={zoom ? 'Fit' : 'Zoom'}
              icon={zoom ? <IconZoomOut /> : <IconZoomIn />}
              onClick={() => setZoom(!zoom)}
            />
            {[-500, 500].map((y) => (
              <IconButton
                variant="ghost"
                size="sm"
                key={y}
                aria-label={y < 0 ? 'Scroll up' : 'Scroll down'}
                icon={y < 0 ? <IconArrowUp /> : <IconArrowDown />}
                disabled={busy}
                onClick={() => act({ op: 'scroll', y })}
              />
            ))}
            <IconButton
              variant={keyboard ? 'outline' : 'ghost'}
              size="sm"
              aria-label="Keyboard"
              aria-expanded={keyboard}
              icon={<IconKeyboard />}
              onClick={() => setKeyboard(!keyboard)}
            />
            {keyboard &&
              ['Tab', 'Enter', 'Backspace', 'Escape'].map((code) => (
                <Button
                  type="button"
                  key={code}
                  size="sm"
                  variant="secondary"
                  disabled={busy}
                  onClick={() => act({ op: 'press', code })}
                >
                  {code}
                </Button>
              ))}
          </div>
          {frame.skipped && (
            <p role="alert">
              The page changed. Your last action was skipped. Check the address
              and try again.
            </p>
          )}
          {!busy && !error && !frame.skipped && (
            <PasswordFeedback frame={frame} />
          )}
          {!error && codeEntered && (
            <p role="status">
              Code entered. Follow the site’s instructions to finish.
            </p>
          )}
          {frame.editable ? (
            <form
              autoComplete="off"
              className="flex flex-col gap-2 sm:flex-row sm:items-center"
              onSubmit={(event) => {
                event.preventDefault();
                if (field.current?.value && !busy)
                  void act({ op: 'fill', text: field.current.value });
              }}
            >
              <Input
                key={frame.token}
                aria-label={
                  selectedPassword
                    ? 'Password for selected field'
                    : code
                    ? 'Verification code'
                    : username
                    ? 'Username or email'
                    : 'Value for selected field'
                }
                placeholder={
                  selectedPassword
                    ? password?.filled
                      ? 'Enter a replacement password'
                      : 'Enter password'
                    : code
                    ? 'Verification code'
                    : username
                    ? 'Username or email'
                    : 'Enter text or a code'
                }
                ref={field}
                disabled={busy}
                type={username ? 'text' : 'password'}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                required
                wrapperClassName="min-w-0 sm:flex-1"
              />
              <Button type="submit" disabled={busy}>
                {selectedPassword
                  ? password?.filled
                    ? 'Replace password'
                    : 'Fill password'
                  : code
                  ? codeEntered
                    ? 'Replace code'
                    : 'Fill code'
                  : username
                  ? 'Fill username'
                  : 'Fill selected field'}
              </Button>
            </form>
          ) : !websiteCheck ? (
            <p>
              Click a field to type. Check the address before entering anything.
              Return control when you’re done.
            </p>
          ) : null}
          {websiteCheck && canFinish && (
            <p>
              {frame.canSharePage
                ? 'Returning control shares this page with the agent. If you type, the agent will resume in a fresh tab instead.'
                : 'The agent will resume on the site’s home page. Only the site’s cookies move to the new tab.'}
            </p>
          )}
          {!canFinish && (
            <p>Finish on {challenge.current?.origin} to return control.</p>
          )}
        </>
      )}
      {error && <p role="alert">{error}</p>}
      <div className="flex flex-wrap justify-end gap-2">
        <Button type="button" variant="ghost" onClick={onClose}>
          Hide
        </Button>
        <Button
          type="button"
          variant="secondary"
          disabled={busy}
          onClick={() => act({ op: 'discard' })}
        >
          Discard tab
        </Button>
        {frame ? (
          <Button
            type="button"
            variant={
              frame.editable || frame.passwords?.length || frame.codes?.length
                ? 'secondary'
                : 'primary'
            }
            disabled={busy || !canFinish}
            onClick={() => act({ op: 'finish' })}
          >
            Return to agent
          </Button>
        ) : (
          <Button
            type="button"
            disabled={busy}
            onClick={() => act({ op: 'view' })}
          >
            Reconnect
          </Button>
        )}
      </div>
    </div>
  );
}
