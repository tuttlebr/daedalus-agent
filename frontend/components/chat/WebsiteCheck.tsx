'use client';

import { IconLock } from '@tabler/icons-react';
import { useState } from 'react';

import type { Message } from '@/types/chat';

import { Button } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces/ModalSurface';

import { PrivateBrowserView } from './PrivateBrowserView';

export function WebsiteCheck({
  conversationId,
  onSend,
}: {
  conversationId: string;
  onSend: (message: Message) => void;
}) {
  const [open, setOpen] = useState(false);
  const [discarded, setDiscarded] = useState(false);
  if (discarded)
    return (
      <div role="status" className="chat-content-rail pt-2 text-sm">
        Website tab closed.
      </div>
    );

  return (
    <div className="chat-content-rail pt-2">
      <Button type="button" onClick={() => setOpen(true)}>
        <IconLock size={18} aria-hidden />
        Finish website check
      </Button>
      {open && (
        <ModalSurface
          open
          onClose={() => setOpen(false)}
          aria-label="Finish website check"
          className="w-full max-w-5xl overflow-y-auto rounded-2xl border border-separator bg-panel p-5 text-primary"
        >
          <h2 className="text-lg font-semibold">Finish website check</h2>
          {window.crypto?.subtle ? (
            <PrivateBrowserView
              conversationId={conversationId}
              websiteCheck
              notice="Check the address and complete the step here."
              onClose={() => setOpen(false)}
              onDiscard={() => setDiscarded(true)}
              onFinish={() => {
                setOpen(false);
                onSend({
                  role: 'user',
                  content:
                    'I returned control after a website check. Read the open tab and continue my request. Reopen the original public page if needed. Do not repeat any submission.',
                });
              }}
            />
          ) : (
            <div className="mt-3 space-y-3">
              <p role="alert">Open Chat over HTTPS to use the private view.</p>
              <Button type="button" onClick={() => setOpen(false)}>
                Close
              </Button>
            </div>
          )}
        </ModalSurface>
      )}
    </div>
  );
}
