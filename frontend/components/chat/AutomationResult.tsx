'use client';

import {
  IconCircleCheck,
  IconClock,
  IconCopy,
  IconAlertCircle,
} from '@tabler/icons-react';
import toast from 'react-hot-toast';

import {
  automationStatusLabels,
  savedResult,
  statusLabels,
} from '@/utils/app/autonomyPresentation';

import type { Conversation } from '@/types/chat';

import { IconButton } from '@/components/primitives';

type Discussion = NonNullable<Conversation['discussion']>;

const timestamp = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Detroit',
  year: 'numeric',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
});

/** Render saved descriptions as text. They can contain links or markup from tools. */
export function AutomationResult({ discussion }: { discussion: Discussion }) {
  const { note } = discussion;
  const result = savedResult(discussion);
  const StatusIcon =
    result?.status === 'completed'
      ? IconCircleCheck
      : result?.status === 'deferred'
      ? IconClock
      : IconAlertCircle;
  const labels =
    result?.responsibility === 'automations'
      ? automationStatusLabels
      : statusLabels;
  return (
    <article
      tabIndex={-1}
      data-message-index={0}
      aria-label="Saved automation result"
      className="min-w-0 space-y-3 break-words rounded-2xl border border-separator bg-panel p-4 text-sm text-primary"
    >
      <header className="flex items-start justify-between gap-2">
        <div className="min-w-0 space-y-1">
          <h2 className="text-base font-semibold">
            {result?.title || 'Automation result'}
          </h2>
          {result && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-secondary">
              <span className="inline-flex items-center gap-1 font-medium">
                <StatusIcon size={16} aria-hidden />
                {labels[result.status]}
              </span>
              <time dateTime={new Date(result.completedAt).toISOString()}>
                {timestamp.format(result.completedAt)}
              </time>
            </div>
          )}
        </div>
        <IconButton
          aria-label="Copy result"
          icon={<IconCopy />}
          size="sm"
          variant="ghost"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(note);
              toast.success('Result copied');
            } catch {
              toast.error('Could not copy the result.');
            }
          }}
        />
      </header>
      <p className="whitespace-pre-line leading-relaxed">
        {result?.summary ?? note}
      </p>
      {!!result?.evidence.length && (
        <div className="space-y-1 border-t border-separator pt-3 text-secondary">
          <h3 className="text-xs font-medium">Recorded evidence</h3>
          <ul className="list-disc space-y-1 pl-5">
            {result.evidence.map((text, index) => (
              <li key={index}>{text}</li>
            ))}
          </ul>
        </div>
      )}
    </article>
  );
}
