import type { Outcome, Responsibility, RunFeedback } from '@/types/autonomy';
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
    typeof result.summary !== 'string' ||
    typeof result.completedAt !== 'number' ||
    !Number.isFinite(new Date(result.completedAt).getTime()) ||
    typeof result.responsibility !== 'string' ||
    !Object.hasOwn(areaLabels, result.responsibility) ||
    typeof result.status !== 'string' ||
    !Object.hasOwn(statusLabels, result.status) ||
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
  // Older reports kept the owner's next step in recommendations. Carry just
  // that first step forward, never the audit trail or a list of rejected actions.
  if (
    !outcome.reportVersion &&
    outcome.status !== 'completed' &&
    outcome.recommendations?.[0]
  ) {
    const result = firstSentence(outcome.summary);
    const next = firstSentence(outcome.recommendations[0]);
    if (next && !result.includes(next))
      return shortText(`${shortText(result, 35, 250)} ${next}`);
  }
  return shortText(outcome.summary);
}
