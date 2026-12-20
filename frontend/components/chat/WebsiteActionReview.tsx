'use client';

import { IconWorld } from '@tabler/icons-react';
import { useEffect, useRef, useState } from 'react';

import {
  parseWebsiteReview,
  type WebsiteReview,
} from '@/utils/app/websiteReview';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import type { Message } from '@/types/chat';

import { Button } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces/ModalSurface';

type Operation = 'reviewAction' | 'approveAction' | 'cancelAction';
type Status =
  | 'ready'
  | 'loading'
  | 'deciding'
  | 'approved'
  | 'cancelled'
  | 'changed'
  | 'inactive'
  | 'unknown'
  | 'unavailable';

const notices: Partial<Record<Status, string>> = {
  approved: 'Clicked once. Checking the site for a response…',
  cancelled: 'Cancelled. The website tab is closed.',
  changed:
    'The page changed before the click. Ask the agent to check the form again.',
  inactive: 'This review expired or was already handled.',
  unknown: 'The result is unclear. Check the site before trying again.',
  unavailable: 'Couldn’t load the review. Check again in a moment.',
};

export function WebsiteActionReview({
  conversationId,
  onSend,
}: {
  conversationId: string;
  onSend: (message: Message) => void;
}) {
  const [review, setReview] = useState<WebsiteReview>();
  const [status, setStatus] = useState<Status>('ready');
  const busy = useRef(false);
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  async function request(operation: Operation) {
    const preview = operation === 'reviewAction';
    if (busy.current || (!preview && !review)) return;
    busy.current = true;
    setStatus(preview ? 'loading' : 'deciding');
    try {
      const response = await fetchWithTimeout(
        '/api/chat/website-review',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            conversationId,
            operation,
            ...(preview ? {} : { reviewId: review?.reviewId }),
          }),
          redirect: 'error',
          cache: 'no-store',
        },
        38000,
      );
      const result = await response.json();
      if (!mounted.current) return;
      if (response.status === 422) {
        setReview(undefined);
        setStatus(
          result.reason === 'changed'
            ? 'changed'
            : result.reason === 'busy'
            ? 'unavailable'
            : 'inactive',
        );
        return;
      }
      if (!response.ok) throw new Error();
      if (preview) {
        const data = parseWebsiteReview(result);
        if (!data) throw new Error();
        setReview(data);
        setStatus('ready');
      } else if (operation === 'cancelAction' && result.cancelled === true) {
        setReview(undefined);
        setStatus('cancelled');
      } else if (operation === 'approveAction' && result.clicked === true) {
        setReview(undefined);
        setStatus('approved');
        // Keep the review ID and preview fields out of the follow-up message.
        onSend({
          role: 'user',
          content:
            'I approved one website click. Read the open tab and report what the site confirmed and any steps left. Do not repeat the action.',
        });
      } else throw new Error();
    } catch {
      if (mounted.current) {
        setReview(undefined);
        setStatus(preview ? 'unavailable' : 'unknown');
      }
    } finally {
      busy.current = false;
    }
  }

  const deciding = status === 'deciding';
  return (
    <div className="chat-content-rail pt-2">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-separator bg-panel px-4 py-3 text-sm text-primary">
        <div role="status" className="flex items-center gap-2">
          <IconWorld size={18} aria-hidden className="shrink-0" />
          {notices[status] || 'Website action waiting for approval'}
        </div>
        {['ready', 'loading', 'unavailable'].includes(status) && (
          <Button
            size="sm"
            type="button"
            isLoading={status === 'loading'}
            onClick={() => request('reviewAction')}
          >
            Review website action
          </Button>
        )}
      </div>
      {review && (
        <ModalSurface
          open
          onClose={() => {
            if (!busy.current) setReview(undefined);
          }}
          aria-label="Review website action"
          className="w-full max-w-lg overflow-y-auto rounded-2xl border border-separator bg-panel p-5 text-primary"
        >
          <h2 className="text-lg font-semibold">Review website action</h2>
          <dl className="my-4 space-y-3 rounded-xl bg-control p-3 text-sm">
            {review.site !== review.origin && (
              <div>
                <dt className="text-secondary">Page</dt>
                <dd className="break-all font-mono" dir="ltr">
                  {review.site}
                </dd>
              </div>
            )}
            <div>
              <dt className="text-secondary">Website</dt>
              <dd className="break-all font-mono font-semibold" dir="ltr">
                {review.origin}
              </dd>
            </div>
            {review.destination && review.destination !== review.origin && (
              <div>
                <dt className="text-secondary">Form or link destination</dt>
                <dd className="break-all font-mono font-semibold" dir="ltr">
                  {review.destination}
                </dd>
              </div>
            )}
            <div>
              <dt className="text-secondary">Click once</dt>
              <dd className="break-words font-semibold">
                <bdi>{review.label}</bdi>
              </dd>
            </div>
          </dl>
          {review.fields.length > 0 && (
            <>
              <h3 className="text-sm font-semibold">Visible form fields</h3>
              <dl className="mt-2 max-h-[32dvh] space-y-2 overflow-auto rounded-xl border border-separator p-3 text-sm">
                {review.fields.map(({ label, value }, index) => (
                  <div key={index} className="break-words">
                    <dt className="text-secondary">
                      <bdi>{label}</bdi>
                    </dt>
                    <dd className="whitespace-pre-wrap">
                      <bdi>{value || '(empty)'}</bdi>
                    </dd>
                  </div>
                ))}
              </dl>
            </>
          )}
          <p className="mt-4 text-sm text-secondary">
            The site can read fields as they’re filled. Its scripts control what
            happens after the click. This review lasts two minutes. Cancelling
            closes the tab.
          </p>
          <div className="mt-5 flex flex-wrap justify-end gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={deciding}
              onClick={() => setReview(undefined)}
            >
              Hide
            </Button>
            <Button
              type="button"
              variant="secondary"
              disabled={deciding}
              onClick={() => request('cancelAction')}
            >
              Cancel action
            </Button>
            <Button
              type="button"
              disabled={deciding}
              onClick={() => request('approveAction')}
            >
              Approve once
            </Button>
          </div>
        </ModalSurface>
      )}
    </div>
  );
}
