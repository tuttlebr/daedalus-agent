'use client';

import { IconMaximize } from '@tabler/icons-react';
import { memo, useEffect, useState } from 'react';

import {
  classifyResponseContent,
  RESPONSE_PROSE_CLASSES,
  ResponseDocument,
} from '@/components/chat/ResponseDocument';
import { ResponseViewer } from '@/components/chat/ResponseViewer';

import { remarkRunSummary } from './remarkRunSummary';

const summaryPlugins = [remarkRunSummary];
const prose = `${RESPONSE_PROSE_CLASSES} prose-p:whitespace-pre-wrap [&_ol>li]:list-decimal [&_ol>li]:marker:text-inherit`;

function ResultDocument({ content }: { content: string }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const document = classifyResponseContent(content);
  const expand = (
    <button
      type="button"
      className="grid h-10 w-10 shrink-0 place-items-center rounded-lg text-secondary hover:bg-fill/[0.07] focus-visible:ring-2 focus-visible:ring-focus"
      aria-label="View fullscreen"
      title="View fullscreen"
      onClick={() => setOpen(true)}
    >
      <IconMaximize size={18} aria-hidden />
    </button>
  );
  return (
    <div className="min-w-0">
      {document.kind === 'markdown' && (
        <div className="float-right ml-2">{expand}</div>
      )}
      <ResponseDocument
        document={document}
        documentActions={document.kind === 'html' ? expand : undefined}
        remarkPlugins={summaryPlugins}
        messageIndex={0}
        className={prose}
      />
      <ResponseViewer
        open={open}
        onClose={() => setOpen(false)}
        document={document}
        className={prose}
        remarkPlugins={summaryPlugins}
        messageIndex={0}
        copied={copied}
        onCopy={async () => {
          await navigator.clipboard.writeText(content);
          setCopied(true);
          window.setTimeout(() => setCopied(false), 2000);
        }}
      />
    </div>
  );
}

// Fetch only the visible attempt. Keep the report available when the page
// has expired, and keep qualifications visible alongside a partial edition.
function SavedDocument({ runId, summary }: { runId: string; summary: string }) {
  const [page, setPage] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      controller.abort();
      setFailed(true);
    }, 35000);
    setFailed(false);
    async function load() {
      try {
        const response = await fetch(
          '/api/autonomy/state?document=' + encodeURIComponent(runId),
          {
            cache: 'no-store',
            signal: controller.signal,
          },
        );
        if (!response.ok) throw new Error();
        const { content } = await response.json();
        if (
          typeof content !== 'string' ||
          classifyResponseContent(content).kind !== 'html'
        )
          throw new Error();
        if (!controller.signal.aborted) setPage(content);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        window.clearTimeout(timer);
      }
    }
    void load();
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [runId, retry]);
  if (failed)
    return (
      <>
        <p role="alert">
          Document unavailable.{' '}
          <button
            type="button"
            className="underline"
            onClick={() => setRetry(retry + 1)}
          >
            Try again
          </button>
        </p>
        <ResultDocument content={summary} />
      </>
    );
  if (!page)
    return (
      <p role="status" className="py-4 text-secondary">
        Opening document…
      </p>
    );
  return (
    <>
      <ResultDocument content={page} />
      <p className="mt-2 whitespace-pre-wrap text-sm text-secondary">
        {summary}
      </p>
    </>
  );
}

export const RunSummary = memo(function RunSummary({
  summary,
  documentRunId,
}: {
  summary: string;
  documentRunId?: string;
}) {
  return documentRunId ? (
    <SavedDocument
      key={documentRunId}
      runId={documentRunId}
      summary={summary}
    />
  ) : (
    <ResultDocument content={summary} />
  );
});
