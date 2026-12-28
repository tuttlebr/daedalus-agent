import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import toast from 'react-hot-toast';

import type { Conversation } from '@/types/chat';

import { AutomationResult } from '@/components/chat/AutomationResult';

import { expect, it, vi } from 'vitest';

vi.mock('react-hot-toast', () => ({
  default: { success: vi.fn(), error: vi.fn() },
}));

type Discussion = NonNullable<Conversation['discussion']>;
const result: NonNullable<Discussion['result']> = {
  title: 'Calendar <update>',
  status: 'completed',
  responsibility: 'calendar',
  completedAt: Date.parse('2026-11-16T02:45:00Z'),
  summary: 'Appointment moved.',
  evidence: ['Read back <event>.'],
};

it.each([
  ['calendar', 'Verified'],
  ['automations', 'Succeeded'],
] as const)(
  'renders a completed %s result with its local date and escaped evidence',
  (responsibility, label) => {
    const discussion = {
      runId: 'run',
      note: 'Original note',
      result: { ...result, responsibility },
    };
    const html = renderToStaticMarkup(
      <AutomationResult discussion={discussion} />,
    );
    expect(html).toContain(label);
    expect(html).toContain('Nov 15, 2026');
    expect(html).toContain('Calendar &lt;update&gt;');
    expect(html).toContain('Read back &lt;event&gt;.');
    expect(html).toContain(result.summary);
    expect(html).not.toContain(discussion.note);
  },
);

it('formats only the public answer in a saved result', () => {
  const discussion = {
    runId: 'run',
    note: 'Original note',
    result: {
      ...result,
      summary: 'Updated **schedule**.\n\n- Friday at `10:00`',
      evidence: ['<em>Friday</em>'],
      nextStep: '[Review](https://example.org)',
    },
  };
  const container = document.createElement('div');
  container.innerHTML = renderToStaticMarkup(
    <AutomationResult discussion={discussion} />,
  );
  expect(container.querySelector('strong')?.textContent).toBe('schedule');
  expect(container.querySelector('li code')?.textContent).toBe('10:00');
  expect(container.textContent).toContain('<em>Friday</em>');
  expect(container.textContent).toContain(discussion.result.nextStep);
  expect(container.querySelector('em, a')).toBeNull();
});

it('copies the original note and reports a denied clipboard write without losing the result', async () => {
  const discussion = { runId: 'run', note: 'Original note\n<event>', result };
  const writeText = vi
    .fn()
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new Error('denied'));
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    act(() => root.render(<AutomationResult discussion={discussion} />));
    const copy = container.querySelector<HTMLButtonElement>(
      '[aria-label="Copy result"]',
    )!;
    await act(async () => copy.click());
    expect(writeText).toHaveBeenCalledWith(discussion.note);
    expect(toast.success).toHaveBeenCalledOnce();
    await act(async () => copy.click());
    expect(toast.error).toHaveBeenCalledWith('Could not copy the result.');
    expect(toast.success).toHaveBeenCalledOnce();
    expect(container.textContent).toContain(result.summary);
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

it('preserves the plain note in old or damaged records without executing markup', () => {
  const note = 'Reconnect <a href="/private">calendar</a>.';
  for (const stored of [
    undefined,
    { ...result, completedAt: 1e30 },
    { ...result, evidence: ['one', 'two', 'three', 'four'] },
    { ...result, evidence: [{ description: 'internal' }] },
    { ...result, status: 'constructor' },
    { ...result, responsibility: '__proto__' },
  ]) {
    // Simulate unvalidated JSON from conversation history.
    const discussion = { runId: 'run', note, result: stored } as Discussion;
    const html = renderToStaticMarkup(
      <AutomationResult discussion={discussion} />,
    );
    expect(html).toContain('Reconnect &lt;a');
    expect(html).not.toContain('<a href');
    expect(html).not.toContain(result.summary);
    expect(html).not.toContain('Recorded evidence');
  }
});

it.each([
  [
    'Execution stopped without a verified result.',
    false,
    'Stopped · unverified',
  ],
  ['Could not validate the reported change.', true, 'Validation failed'],
] as const)(
  'shows execution and review independently in the saved discussion for %s',
  (summary, validationFailed, label) => {
    const html = renderToStaticMarkup(
      <AutomationResult
        discussion={{
          runId: 'one',
          note: 'original',
          result: {
            ...result,
            responsibility: 'automations',
            summary,
            status: 'uncertain',
            validationFailed,
            verified: true,
            mutationAttempted: true,
            evidence: [],
          },
        }}
      />,
    );
    expect(html).toContain(label);
    expect(html).toContain('Reviewed by you');
    expect(html).toContain('Reconcile remote state');
    expect(html).toContain('Unavailable');
    expect(html).not.toContain('Succeeded');
  },
);
it('does not present a successful health inspection as a passing job', () => {
  const html = renderToStaticMarkup(
    <AutomationResult
      discussion={{
        runId: 'one',
        note: 'original',
        result: {
          ...result,
          responsibility: 'cluster',
          summary: 'Completed inspection.',
          evidence: ['One failed job.'],
        },
      }}
    />,
  );
  expect(html).toContain('Failed job reported');
  expect(html).not.toContain('Verified');
});
