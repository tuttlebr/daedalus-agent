import type {
  AutomationRule,
  LightingRule,
  RunFacts,
  Outcome,
  Responsibility,
  RunFeedback,
} from '@/types/autonomy';
import type { Conversation } from '@/types/chat';

export const areaLabels: Record<Responsibility, string> = {
  calendar: 'Calendar',
  lighting: 'Home',
  cluster: 'System health',
  evolution: 'Learning',
  automations: 'Custom automations',
};
export const statusLabels: Record<Outcome['status'], string> = {
  completed: 'Verified',
  partial: 'Partly completed',
  failed: 'Needs attention',
  deferred: 'Blocked',
  uncertain: 'Needs verification',
};
export const automationStatusLabels = {
  ...statusLabels,
  completed: 'Succeeded',
  failed: 'Failed',
};

export const feedbackCommentLimit = 300;

export function isRunFeedback(value: unknown): value is RunFeedback {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === 2 &&
    'rating' in value &&
    (value.rating === 'helpful' || value.rating === 'needs_work') &&
    'comment' in value &&
    typeof value.comment === 'string' &&
    value.comment.length <= feedbackCommentLimit &&
    value.comment.isWellFormed()
  );
}

// The original plain note survives older clients and partial history records.
export function savedResult(
  discussion: NonNullable<Conversation['discussion']>,
) {
  const { result } = discussion;
  if (
    !result ||
    typeof result.title !== 'string' ||
    (result.documentRunId !== undefined &&
      result.documentRunId !== discussion.runId) ||
    typeof result.summary !== 'string' ||
    typeof result.completedAt !== 'number' ||
    !Number.isFinite(new Date(result.completedAt).getTime()) ||
    typeof result.responsibility !== 'string' ||
    !Object.hasOwn(areaLabels, result.responsibility) ||
    typeof result.status !== 'string' ||
    !Object.hasOwn(statusLabels, result.status) ||
    (result.nextStep !== undefined && typeof result.nextStep !== 'string') ||
    [
      result.verified,
      result.mutationAttempted,
      result.failedJob,
      result.validationFailed,
    ].some((value) => value !== undefined && typeof value !== 'boolean') ||
    !Array.isArray(result.evidence) ||
    result.evidence.length > 3 ||
    !result.evidence.every((item) => typeof item === 'string')
  )
    return;
  return result;
}

/** Keep legacy results readable without exposing their diagnostic fields. New
 * results are validated at publication; this also bounds old/cached responses. */
export function shortText(text: string, words = 80, characters = 600): string {
  const plain = text.replace(/\s+/g, ' ').trim();
  if (plain.length <= characters && plain.split(/\s+/).length <= words)
    return plain;
  const parts = plain.split(/\s+/).slice(0, words);
  while (parts.length && parts.join(' ').length > characters - 1) parts.pop();
  return parts.join(' ').replace(/[,:;.]$/, '') + '…';
}
function firstSentence(text: string): string {
  const plain = text.replace(/\s+/g, ' ').trim();
  const segments = new Intl.Segmenter('en', {
    granularity: 'sentence',
  }).segment(plain);
  return segments[Symbol.iterator]().next().value?.segment.trim() || plain;
}
export function outcomeNote(outcome: Outcome): string {
  // Match ActionOutcome.summary. Count Unicode code points like the worker,
  // and preserve paragraphs in the dashboard, history and discussion.
  if (outcome.reportVersion === 1) {
    const limit = 16_000;
    if (outcome.summary.length <= limit) return outcome.summary;
    const characters = Array.from(outcome.summary);
    return characters.length <= limit
      ? outcome.summary
      : characters.slice(0, limit - 1).join('') + '…';
  }
  // Older reports kept the owner's next step in recommendations. Carry just
  // that first step forward, never the audit trail or a list of rejected actions.
  if (outcome.status !== 'completed' && outcome.recommendations?.[0]) {
    const result = firstSentence(outcome.summary);
    const next = firstSentence(outcome.recommendations[0]);
    if (next && !result.includes(next))
      return shortText(`${shortText(result, 35, 250)} ${next}`);
  }
  return shortText(outcome.summary);
}

export function intervalLabel(seconds: number) {
  if (!Number.isInteger(seconds) || seconds <= 0) return 'Interval unavailable';
  for (const [unit, size] of [
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
    ['second', 1],
  ] as const) {
    if (seconds % size) continue;
    const count = seconds / size;
    return `Every ${count} ${unit}${count === 1 ? '' : 's'}`;
  }
  return 'Interval unavailable';
}

export function scheduleLabel(rule: AutomationRule | LightingRule) {
  return 'dailyTimes' in rule && rule.dailyTimes.length
    ? `At ${rule.dailyTimes.join(', ')} Eastern · ${
        rule.catchUpMinutes
      }-minute window`
    : `${intervalLabel(rule.intervalSeconds)} · interval`;
}

// Health reports describe the inspection. A completed inspection can report
// a broken job. Older results have only prose, no individual check statuses.
export function reportsFailedJob(text: string) {
  if (typeof text !== 'string') return false;
  return /\bfailed (?:[\w-]+ ){0,2}jobs?\b|\bjobs? (?:[\w.\/-]+ ){0,3}(?:failed|failing)\b|\bjobs?\s*[:=]\s*failed\b/i.test(
    text.replace(
      /\b(?:no|zero|0) failed jobs?\b|\b(?:no|zero|0) jobs? (?:have |are )?(?:failed|failing)\b|\bfailed jobs?\s*[:=]\s*0\b|\b(?:has |have |is |are )?not (?:failed|failing)\b/gi,
      '',
    ),
  );
}

export function runLabel(
  area: Responsibility,
  outcome: Pick<Outcome, 'status' | 'summary'>,
  facts: RunFacts = {},
) {
  const { status, summary } = outcome;
  if (!Object.hasOwn(statusLabels, status)) return 'Unknown';
  if (
    facts.validationFailed ||
    (status !== 'completed' &&
      /^(the result did not pass validation|validation failed|the summary did not meet the format requirements)/i.test(
        summary,
      ))
  )
    return 'Validation failed';
  if (
    status === 'uncertain' &&
    /^Execution (stopped without a verified result|was interrupted)/i.test(
      summary,
    )
  )
    return 'Stopped · unverified';
  if (area === 'cluster') {
    if (facts.failedJob || reportsFailedJob(summary))
      return status === 'completed'
        ? 'Failed job reported'
        : 'Failed job reported · ' + automationStatusLabels[status];
    if (status === 'completed') return 'Health report completed';
  }
  return area !== 'automations' && status === 'completed'
    ? statusLabels.completed
    : automationStatusLabels[status];
}

export function uncertainEffect(status: Outcome['status'], facts: RunFacts) {
  return (
    status === 'uncertain' ||
    (status === 'failed' && facts.mutationAttempted === true)
  );
}
export const reconcile =
  'Reconcile remote state with the affected service before taking another action.';
