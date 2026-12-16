'use client';

import { useEffect, useRef, useState } from 'react';

import { Button, Input } from '@/components/primitives';

import {
  type Challenge,
  decodeBase64,
  encryptCommand,
  signInRequest,
} from './signInTransport';

type Command =
  | { op: 'view' | 'finish' | 'discard' }
  | { op: 'fill'; text: string }
  | { op: 'click'; x: number; y: number }
  | { op: 'scroll'; y: number }
  | { op: 'press'; code: string };

interface PasswordBox {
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
  token: string;
  skipped?: boolean;
  passwords?: PasswordBox[];
  passwordFill?: 'matched' | 'cleared' | 'changed' | 'unknown';
}

// The worker masks the page image before sending it. Use the same viewport
// as the click handler, so zoom and fit keep the marker over its field.
function PasswordMarker({ box }: { box: PasswordBox }) {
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
          ? 'Password unavailable'
          : 'Password'}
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
  onClose,
  onFinish,
}: {
  conversationId: string;
  onClose: () => void;
  onFinish: () => void;
}) {
  const [frame, setFrame] = useState<Frame>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [zoom, setZoom] = useState(false);
  const field = useRef<HTMLInputElement>(null);
  const challenge = useRef<Challenge | undefined>(undefined);
  const active = useRef(false);
  const pending = useRef(false);

  async function act(command: Command) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setError('');
    if (field.current) field.current.value = '';
    const key = crypto.getRandomValues(new Uint8Array(32));
    try {
      if (!frame) {
        const fresh = await signInRequest(
          conversationId,
          'preparePrivateSignIn',
        );
        if (!active.current) return;
        if (fresh.reason) {
          setError(
            fresh.reason === 'no-tab'
              ? 'This tab has closed. Ask the agent to reopen the site.'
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
        return onClose();
      const next = await readFrame(result.sealed, key);
      if (active.current) setFrame(next);
    } catch (cause) {
      if (!active.current) return;
      if (cause instanceof RangeError && command.op === 'fill') {
        setError('This value is too long. Use a shorter value.');
      } else {
        setFrame(undefined);
        setError(
          'The view was interrupted. Reconnect to check the page before repeating an action.',
        );
      }
    } finally {
      key.fill(0);
      pending.current = false;
      if (active.current) setBusy(false);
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

  useEffect(() => {
    if (!frame || busy) return;
    const timer = window.setTimeout(() => {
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
  return (
    <div className="mt-2 space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <strong className="break-all font-mono" dir="ltr">
          {frame?.origin}
        </strong>
        <span role="status">
          {busy
            ? 'Updating…'
            : frame
            ? 'Agent paused · Refresh to see changes'
            : 'Private view'}
        </span>
      </div>
      {frame && (
        <>
          <div
            className="overflow-auto rounded-lg bg-control"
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
                <PasswordMarker key={i} box={box} />
              ))}
            </button>
          </div>
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={busy}
              onClick={() => act({ op: 'view' })}
            >
              Refresh
            </Button>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setZoom(!zoom)}
            >
              {zoom ? 'Fit' : 'Zoom'}
            </Button>
            {[-500, 500].map((y) => (
              <Button
                type="button"
                key={y}
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => act({ op: 'scroll', y })}
              >
                {y < 0 ? 'Scroll up' : 'Scroll down'}
              </Button>
            ))}
            {['Tab', 'Enter', 'Backspace', 'Escape'].map((code) => (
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
          {!busy && !frame.skipped && <PasswordFeedback frame={frame} />}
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
                  password
                    ? 'Password for selected field'
                    : 'Value for selected field'
                }
                placeholder={
                  password
                    ? password.filled
                      ? 'Enter a replacement password'
                      : 'Enter password'
                    : 'Enter text or a code'
                }
                ref={field}
                disabled={busy}
                type="password"
                autoComplete="off"
                spellCheck={false}
                required
                wrapperClassName="min-w-0 sm:flex-1"
              />
              <Button type="submit" disabled={busy}>
                {password
                  ? password.filled
                    ? 'Replace password'
                    : 'Fill password'
                  : 'Fill selected field'}
              </Button>
            </form>
          ) : (
            <p>
              Click a field on the page to enter text. Check the address before
              filling it.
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
