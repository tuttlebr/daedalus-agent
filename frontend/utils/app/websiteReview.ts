import type { Message } from '@/types/chat';

// This cue only makes the review button visible. A message cannot populate a
// preview or approve an action. Both need the owner's active browser session.
export const WEBSITE_REVIEW_NOTICE =
  'Review the website action in Chat. The final click is waiting for your approval.';

export const WEBSITE_CHECK_NOTICE =
  'This site needs your help. Choose Finish website check, then return to the agent.';

function hasNotice(last: Message | undefined, notice: string) {
  return (
    last?.role === 'assistant' &&
    typeof last.content === 'string' &&
    last.content.trimEnd().endsWith(notice)
  );
}

export function needsWebsiteReview(last?: Message) {
  return hasNotice(last, WEBSITE_REVIEW_NOTICE);
}

export function needsWebsiteCheck(last?: Message) {
  if (hasNotice(last, WEBSITE_CHECK_NOTICE)) return true;
  if (last?.role !== 'assistant') return false;
  // A check can remain on the tab while the agent finishes other work.
  // Offer the private view even if it ended the turn without calling handoff.
  const steps = last.intermediateSteps;
  if (!Array.isArray(steps)) return false;
  for (let i = steps.length - 1; i >= 0; --i) {
    const step = steps[i]?.payload;
    if (step?.name !== 'browser_tool' || step.event_type !== 'TOOL_END')
      continue;
    const output = step.data?.output;
    try {
      const page = typeof output === 'string' ? JSON.parse(output) : output;
      // A later navigation, cleared check or closed tab supersedes older checks.
      return (
        typeof page?.url === 'string' &&
        page.url.startsWith('https://') &&
        (page.websiteCheck === 'pending' || page.websiteCheck === 'human')
      );
    } catch {
      return false;
    }
  }
  return false;
}

export interface WebsiteReview {
  site: string;
  origin: string;
  destination: string | null;
  label: string;
  fields: { label: string; value: string }[];
  reviewId: string;
}

function isOrigin(value: unknown): value is string {
  if (typeof value !== 'string' || !/^https:\/\/[a-z0-9.-]{1,255}$/.test(value))
    return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

export function parseWebsiteReview(data: unknown): WebsiteReview | undefined {
  if (!data || typeof data !== 'object') return;
  const { site, origin, destination, label, fields, reviewId } =
    data as WebsiteReview;
  if (
    !isOrigin(site) ||
    !isOrigin(origin) ||
    (destination !== null && !isOrigin(destination)) ||
    typeof label !== 'string' ||
    !label.trim() ||
    label.length > 200 ||
    typeof reviewId !== 'string' ||
    !/^[a-f0-9]{32}$/.test(reviewId) ||
    !Array.isArray(fields) ||
    fields.length > 32 ||
    !fields.every(
      (f) =>
        typeof f?.label === 'string' &&
        f.label.length <= 100 &&
        typeof f.value === 'string' &&
        f.value.length <= 2000,
    )
  )
    return;
  return {
    site,
    origin,
    destination,
    label,
    reviewId,
    fields: fields.map((f) => ({ label: f.label, value: f.value })),
  };
}
