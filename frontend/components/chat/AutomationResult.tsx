'use client';

import {
  IconCircleCheck,
  IconActivity,
  IconClock,
  IconCopy,
  IconAlertCircle,
} from '@tabler/icons-react';
import toast from 'react-hot-toast';

import {
  runLabel,
  savedResult,
  reportsFailedJob,
} from '@/utils/app/autonomyPresentation';

import type { Conversation } from '@/types/chat';

import { RunInformation } from '@/components/autonomy/RunHistory';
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

/** Structured results share Autonomy's summary renderer. Older notes stay plain text. */
export function AutomationResult({ discussion }: { discussion: Discussion }) {
  const { note } = discussion;
  const result = savedResult(discussion);
  const label =
    result &&
    runLabel(result.responsibility, result, {
      ...result,
      failedJob: result.failedJob || result.evidence.some(reportsFailedJob),
    });
  const StatusIcon =
    result?.status === 'deferred'
      ? IconClock
      : result?.status === 'completed' &&
        result.responsibility !== 'cluster' &&
        !result.validationFailed
      ? IconCircleCheck
      : result?.responsibility === 'cluster' &&
        label === 'Health report completed'
      ? IconActivity
      : IconAlertCircle;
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
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-sm text-primary">
              <span className="inline-flex items-center gap-1 font-medium">
                <StatusIcon size={16} aria-hidden />
                {label}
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
      {result ? (
        <RunInformation area={result.responsibility} result={result} />
      ) : (
        <p className="whitespace-pre-line leading-relaxed">{note}</p>
      )}
    </article>
  );
}
