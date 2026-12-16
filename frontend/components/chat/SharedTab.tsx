'use client';

import { IconBrowser } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';

import { Button, IconButton } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces/ModalSurface';

import {
  downloadExtension,
  SharedTabSession,
  type ShareStatus,
} from './sharedTabSession';

export function SharedTab({
  conversationId,
  children,
}: {
  conversationId?: string;
  children?: React.ReactNode;
}) {
  const session = useRef<SharedTabSession | null>(null);
  const [status, setStatus] = useState<ShareStatus>({ stage: 'ended' });
  const [open, setOpen] = useState(false);
  const { stage, origin, error, approval } = status;
  const shared = stage === 'shared';
  useEffect(() => () => session.current?.stop(), []);

  function close() {
    if (approval) session.current?.decide(false);
    else {
      session.current?.stop();
      setOpen(false);
    }
  }
  function connect() {
    if (!conversationId) return;
    session.current = new SharedTabSession(conversationId, (next) => {
      setStatus(next);
      setOpen(
        next.stage !== 'shared' && (next.stage !== 'ended' || !!next.error),
      );
    });
    void session.current.arm();
  }
  return (
    <>
      {shared ? (
        <Button
          type="button"
          size="sm"
          className="shrink-0"
          title={'Stop sharing ' + origin}
          aria-label={'Stop sharing ' + origin}
          onClick={() => session.current?.stop()}
        >
          Stop sharing
        </Button>
      ) : (
        <IconButton
          aria-label="Share browser tab"
          title="Share browser tab"
          icon={<IconBrowser />}
          variant="ghost"
          size="sm"
          className="chat-input-action flex-shrink-0"
          onClick={() => setOpen(true)}
        />
      )}
      {!shared && children}
      <ModalSurface
        open={open || !!approval}
        onClose={close}
        aria-label={approval ? 'Approve tab action' : 'Share browser tab'}
        className="w-full max-w-md overflow-y-auto rounded-2xl border border-separator bg-panel p-5 text-primary"
      >
        <div className="space-y-4 text-sm">
          <h2 className="text-lg font-semibold">
            {approval ? 'Approve tab action' : 'Share browser tab'}
          </h2>
          {approval ? (
            <>
              <p className="break-words">{origin}</p>
              <p className="whitespace-pre-wrap break-words">
                {approval.operation === 'click' ? (
                  <>
                    Click {approval.role} “<bdi>{approval.label}</bdi>”?
                  </>
                ) : (
                  <>
                    Enter “<bdi>{approval.text}</bdi>” in “
                    <bdi>{approval.label}</bdi>”?
                  </>
                )}
              </p>
              <p>
                This can change your account. This request expires
                automatically.
              </p>
              <div className="flex flex-wrap justify-end gap-2">
                <Button
                  type="button"
                  variant="secondary"
                  onClick={() => session.current?.stop()}
                >
                  Stop sharing
                </Button>
                <Button type="button" variant="secondary" onClick={close}>
                  Deny
                </Button>
                <Button
                  type="button"
                  onClick={() => session.current?.decide(true)}
                >
                  Allow once
                </Button>
              </div>
            </>
          ) : stage === 'waiting' ? (
            <>
              <p>
                Switch to your signed-in tab. Click{' '}
                <strong>Daedalus Tab Share</strong> in the browser toolbar, then{' '}
                <strong>Share this tab</strong> within two minutes.
              </p>
              <p>
                Once connected, ask the agent to use your shared tab. Keep this
                chat open.
              </p>
              <Button type="button" variant="secondary" onClick={close}>
                Cancel
              </Button>
            </>
          ) : (
            <>
              <p>
                Sign in on a trusted site in another tab first. The agent can
                read visible text and scroll for up to 15 minutes. Site text and
                control labels go to the model and may appear in chat. Cookies
                stay in your browser.
              </p>
              <p>
                Approve each click or search here. Stop sharing at any time.
              </p>
              <details>
                <summary className="cursor-pointer font-medium">
                  Install Daedalus Tab Share
                </summary>
                <div className="mt-3 space-y-2">
                  <Button
                    type="button"
                    variant="secondary"
                    onClick={() =>
                      downloadExtension().catch(() =>
                        setStatus({
                          stage: 'ended',
                          error:
                            'Download failed. Reopen Chat over HTTPS and try again.',
                        }),
                      )
                    }
                  >
                    Download extension
                  </Button>
                  <p>
                    Unzip the download. In Chrome or Edge, open Extensions,
                    enable Developer mode, then choose Load unpacked and select
                    the folder.
                  </p>
                  <p>
                    In Firefox, open about:debugging, select This Firefox and
                    Load Temporary Add-on, then select manifest.json. Repeat
                    after restarting Firefox.
                  </p>
                  <p>Allow access to this Chat site and reload Chat.</p>
                </div>
              </details>
              {!conversationId && (
                <p>
                  Send a message to start this chat before connecting a tab.
                </p>
              )}
              {error && <p role="alert">{error}</p>}
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="secondary" onClick={close}>
                  Cancel
                </Button>
                <Button
                  type="button"
                  disabled={!conversationId || stage === 'connecting'}
                  onClick={connect}
                >
                  {stage === 'connecting' ? 'Connecting…' : 'Connect this chat'}
                </Button>
              </div>
            </>
          )}
        </div>
      </ModalSurface>
    </>
  );
}
