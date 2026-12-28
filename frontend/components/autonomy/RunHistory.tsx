'use client';

import { useEffect, useState } from 'react';

import {
  areaLabels,
  reconcile,
  runLabel,
  uncertainEffect,
} from '@/utils/app/autonomyPresentation';

import type { Responsibility, RunDetail } from '@/types/autonomy';

import { buttonClass } from './AutonomyJson';
import { RunSummary } from './RunSummary';

const eastern = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Detroit',
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
  timeZoneName: 'short',
});

export function timestamp(value: number) {
  return Number.isFinite(new Date(value).getTime())
    ? eastern.format(value)
    : 'Unavailable';
}

export function RunInformation({
  area,
  result,
}: {
  area: Responsibility;
  result: RunDetail;
}) {
  const uncertain = uncertainEffect(result.status, result);
  return (
    <div className="space-y-2 text-sm">
      {result.summary ? (
        <RunSummary
          summary={result.summary}
          documentRunId={result.documentRunId}
        />
      ) : (
        <p>Summary unavailable</p>
      )}
      {uncertain && <p className="font-medium">{reconcile}</p>}
      {!!result.evidence?.length && (
        <ul
          aria-label="Recorded evidence"
          className="list-disc space-y-1 pl-5 text-secondary"
        >
          {result.evidence.map((text, index) => (
            <li key={index}>{text}</li>
          ))}
        </ul>
      )}
      <details className="space-y-2 text-secondary">
        <summary className="cursor-pointer py-2 font-medium">
          Run details
        </summary>
        <dl className="space-y-1">
          <div className="flex flex-wrap gap-x-2">
            <dt className="font-medium">Service</dt>
            <dd>{area === 'automations' ? 'Unavailable' : areaLabels[area]}</dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="font-medium">Change attempted</dt>
            <dd>
              {result.mutationAttempted === true
                ? 'Yes'
                : result.mutationAttempted === false
                ? 'No'
                : 'Unavailable'}
            </dd>
          </div>
          <div className="flex flex-wrap gap-x-2">
            <dt className="font-medium">Effect</dt>
            <dd>
              {uncertain
                ? 'Unverified'
                : result.mutationAttempted === false
                ? 'No change attempted'
                : 'Unavailable'}
            </dd>
          </div>
          {area === 'automations' && (
            <div className="flex flex-wrap gap-x-2">
              <dt className="font-medium">Review</dt>
              <dd>
                {result.verified === true
                  ? 'Reviewed by you'
                  : 'No review recorded'}
              </dd>
            </div>
          )}
        </dl>
        {!result.evidence?.length && (
          <div>
            <p className="font-medium">Recorded evidence</p>
            <p>Unavailable</p>
          </div>
        )}
      </details>
      {!uncertain && result.nextStep && <p>{result.nextStep}</p>}
    </div>
  );
}

function HistoryEntry({
  area,
  result,
  initiallyOpen,
}: {
  area: Responsibility;
  result: RunDetail;
  initiallyOpen: boolean;
}) {
  // Keep hidden runs from loading their HTML previews and rich blocks.
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <li className="py-2">
      <details
        open={open}
        onToggle={(event) => setOpen(event.currentTarget.open)}
      >
        <summary className="min-h-touch-min cursor-pointer rounded-lg py-2 focus-visible:ring-2 focus-visible:ring-focus">
          <strong>{runLabel(area, result, result)}</strong> ·{' '}
          {result.completedAt == null
            ? 'Time unavailable'
            : timestamp(result.completedAt)}
        </summary>
        {open && <RunInformation area={area} result={result} />}
      </details>
    </li>
  );
}

export function RunHistory({
  area,
  ruleId,
  revision,
}: {
  area: Responsibility;
  ruleId?: string;
  revision?: string;
}) {
  const [open, setOpen] = useState(false);
  const [results, setResults] = useState<RunDetail[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    if (!open) return;
    setResults(null);
    setFailed(false);
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      controller.abort();
      setFailed(true);
    }, 35000);
    const query = new URLSearchParams({ history: area });
    if (ruleId) query.set('ruleId', ruleId);
    async function read() {
      try {
        const response = await fetch('/api/autonomy/state?' + query, {
          signal: controller.signal,
          cache: 'no-store',
        });
        if (!response.ok) throw new Error();
        const data = await response.json();
        if (!Array.isArray(data.results)) throw new Error();
        if (!controller.signal.aborted) setResults(data.results);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        window.clearTimeout(timer);
      }
    }
    void read();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [area, ruleId, revision, open, retry]);

  return (
    <details
      onToggle={(event) => setOpen(event.currentTarget.open)}
      className="min-w-0 text-sm open:w-full"
    >
      <summary className="min-h-touch-min cursor-pointer rounded-lg py-2 font-medium focus-visible:ring-2 focus-visible:ring-focus">
        Run history and evidence
      </summary>
      {open &&
        (failed ? (
          <div role="alert">
            Run history unavailable.{' '}
            <button className={buttonClass} onClick={() => setRetry(retry + 1)}>
              Try again
            </button>
          </div>
        ) : !results ? (
          <p role="status">Loading results…</p>
        ) : !results.length ? (
          <p>No retained runs. Evidence unavailable.</p>
        ) : (
          <ol className="divide-y divide-separator">
            {results.map((result, index) => (
              <HistoryEntry
                key={result.runId ?? 'retained-action'}
                area={area}
                result={result}
                initiallyOpen={index === 0}
              />
            ))}
          </ol>
        ))}
    </details>
  );
}
