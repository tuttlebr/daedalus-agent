'use client';

import { memo } from 'react';

import {
  classifyResponseContent,
  RESPONSE_PROSE_CLASSES,
  ResponseDocument,
} from '@/components/chat/ResponseDocument';

import { remarkRunSummary } from './remarkRunSummary';

const summaryPlugins = [remarkRunSummary];

// Only the public answer is a response document. Evidence and other fields
// can quote tools verbatim and stay plain text.
export const RunSummary = memo(function RunSummary({
  summary,
}: {
  summary: string;
}) {
  return (
    <ResponseDocument
      document={classifyResponseContent(summary)}
      remarkPlugins={summaryPlugins}
      messageIndex={0}
      className={`${RESPONSE_PROSE_CLASSES} prose-p:whitespace-pre-wrap [&_ol>li]:list-decimal [&_ol>li]:marker:text-inherit`}
    />
  );
});
