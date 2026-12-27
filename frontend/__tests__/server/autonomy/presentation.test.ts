// @vitest-environment node
import { outcomeNote } from '@/utils/app/autonomyPresentation';

import type { AutonomyAction } from '@/types/autonomy';

import { dashboardState } from '@/server/autonomy/presentation';
import { runHistory } from '@/server/autonomy/results';
import { emptyState } from '@/server/autonomy/store';
import { expect, it } from 'vitest';

function action(
  id: string,
  time: number,
  status = 'completed',
): AutonomyAction {
  return {
    id,
    kind: 'cluster_maintenance',
    responsibility: 'cluster',
    status,
    dueAt: time,
    createdAt: time,
    updatedAt: time,
    attempts: 1,
    payload: { secret: 'DIAGNOSTIC' },
    outcome: {
      reportVersion: 1,
      status: 'deferred',
      summary:
        'Search is blocked. Update the chart and test a search after deployment.',
      evidence: [{ description: 'DIAGNOSTIC'.repeat(1000) }],
      recommendations: ['DIAGNOSTIC'],
      observedState: { raw: 'DIAGNOSTIC' },
    },
  };
}
it('returns the latest handoff once and excludes every diagnostic/history surface', () => {
  const state = emptyState();
  for (let i = 0; i < 500; i++) state.actions[String(i)] = action(String(i), i);
  state.notes.cluster = 'DIAGNOSTIC';
  state.records.private = 'DIAGNOSTIC';
  state.summaries = [
    {
      id: 'old',
      date: '2026-11-08',
      title: 'Daily summary',
      message: 'DIAGNOSTIC',
      createdAt: 0,
      items: [],
    },
  ];
  const before = structuredClone(state);
  const view = dashboardState(state, 1000);
  expect(Object.keys(view.actions)).toEqual(['499']);
  expect(view).not.toHaveProperty('summaries');
  expect(view).not.toHaveProperty('runs');
  expect(view).not.toHaveProperty('notes');
  expect(JSON.stringify(view)).not.toContain('DIAGNOSTIC');
  expect(JSON.stringify(view).length).toBeLessThan(1000);
  expect(state).toEqual(before);
});
it('keeps running work stoppable and counts queued work without returning a log', () => {
  const state = emptyState();
  for (let i = 0; i < 100; i++)
    state.actions[String(i)] = {
      ...action(String(i), i, 'pending'),
      outcome: null,
    };
  state.actions.running = action('running', 101, 'running');
  const view = dashboardState(state, 1000);
  expect(view.runningCount).toBe(1);
  expect(view.queuedCount).toBe(100);
  expect(Object.keys(view.actions)).toHaveLength(4);
  expect(view.actions.running.status).toBe('running');
});
it('preserves a short next step from legacy recommendations without reproducing skipped actions', () => {
  const note = outcomeNote({
    status: 'deferred',
    summary: 'Search is unavailable. Repeated old diagnostics. More inventory.',
    recommendations: [
      'Raise the querynode limit in your chart. Detailed numbers follow.',
    ],
    skipped: ['Do not restart', 'No network change'],
  });
  expect(note).toBe(
    'Search is unavailable. Raise the querynode limit in your chart.',
  );
});
it('bounds legacy notes and ideas without exposing their long detail fields', () => {
  const state = emptyState();
  const legacy = action('legacy', 1);
  delete legacy.outcome!.reportVersion;
  delete legacy.outcome!.recommendations;
  legacy.outcome!.summary = 'A long sentence '.repeat(500);
  state.actions.legacy = legacy;
  state.proposals.p = {
    id: 'p',
    title: 'A title '.repeat(50),
    benefit: 'A benefit '.repeat(100),
    status: 'proposed',
    updatedAt: 1,
    trigger: 'DIAGNOSTIC',
    actions: 'DIAGNOSTIC',
    requiredAccess: 'DIAGNOSTIC',
    limits: 'DIAGNOSTIC',
  };
  const view = dashboardState(state);
  expect(view.actions.legacy.outcome!.summary.length).toBeLessThanOrEqual(600);
  expect(
    view.actions.legacy.outcome!.summary.split(/\s+/).length,
  ).toBeLessThanOrEqual(80);
  expect(view.proposals.p.title.length).toBeLessThanOrEqual(80);
  expect(view.proposals.p.benefit.length).toBeLessThanOrEqual(240);
  expect(JSON.stringify(view)).not.toContain('DIAGNOSTIC');
});

it('preserves a detailed result through both dashboard projections and history', () => {
  const state = emptyState();
  const item = action('long', 1);
  const report =
    'Inspection results\n\n' +
    Array.from({ length: 100 }, (_, n) => `• Check ${n} passed.`).join('\n') +
    '\n\nOne service still needs review.';
  item.outcome!.summary = report;
  state.actions.long = item;
  const view = dashboardState(state);
  expect(outcomeNote(view.actions.long.outcome!)).toBe(report);
  expect(runHistory(state, 'cluster')[0].summary).toBe(report);
  expect(JSON.stringify(view)).not.toContain('DIAGNOSTIC');
});

it('applies the worker limit to Unicode characters without splitting a pair', () => {
  const summary = '🌲'.repeat(16_000);
  const outcome = action('unicode', 1).outcome!;
  expect(outcomeNote({ ...outcome, summary })).toBe(summary);
  expect(outcomeNote({ ...outcome, summary: summary + 'x' })).toBe(
    '🌲'.repeat(15_999) + '…',
  );
});

it('keeps one latest result per automation, even when an older action was updated later', () => {
  const state = emptyState();
  for (const [id, ruleId, time] of [
    ['old-cleanup', 'cleanup', 30],
    ['cleanup', 'cleanup', 20],
    ['weather', 'weather', 15],
  ] as const) {
    state.actions[id] = {
      ...action(id, time),
      kind: 'automation',
      responsibility: 'automations',
      payload: { ruleId, title: ruleId, instructions: 'DIAGNOSTIC' },
    };
  }
  state.runs = [
    {
      id: 'first-attempt',
      actionId: 'old-cleanup',
      kind: 'automation',
      responsibility: 'automations',
      status: 'completed',
      startedAt: 5,
      completedAt: 10,
      outcome: state.actions['old-cleanup'].outcome,
    },
  ];
  const view = dashboardState(state);
  expect(Object.keys(view.actions).sort()).toEqual(['cleanup', 'weather']);
  expect(view.actions.cleanup.lastRunAt).toBe(20);
  expect(view.actions.weather.payload.ruleId).toBe('weather');
  expect(JSON.stringify(view)).not.toContain('DIAGNOSTIC');
  expect(view).not.toHaveProperty('runs');
});

it('preserves the result time while an automation retries', () => {
  const state = emptyState();
  state.actions.retry = {
    ...action('retry', 30, 'running'),
    kind: 'automation',
    responsibility: 'automations',
    payload: { ruleId: 'cleanup' },
  };
  state.runs = [
    {
      id: 'retry',
      actionId: 'retry',
      kind: 'automation',
      responsibility: 'automations',
      status: 'running',
      startedAt: 30,
      completedAt: null,
      outcome: null,
    },
    {
      id: 'first',
      actionId: 'retry',
      kind: 'automation',
      responsibility: 'automations',
      status: 'deferred',
      startedAt: 5,
      completedAt: 10,
      outcome: state.actions.retry.outcome,
    },
  ];
  const view = dashboardState(state);
  expect(Object.keys(view.actions)).toEqual(['retry']);
  expect(view.actions.retry.lastRunAt).toBe(10);
  expect(view.actions.retry.runId).toBe('first');
  expect(view.actions.retry.status).toBe('running');
  expect(view.actions.retry.outcome?.status).toBe('deferred');
});

it('projects feedback only for the displayed result and never includes older attempts', () => {
  const state = emptyState();
  state.actions.latest = action('latest', 30);
  state.actions.retry = action('retry', 40, 'running');
  const feedback = { rating: 'helpful', comment: 'Keep the time.' } as const;
  const hidden = { rating: 'needs_work', comment: 'OLD_COMMENT' } as const;
  const latest = {
    id: 'current',
    actionId: 'latest',
    kind: 'cluster_maintenance',
    responsibility: 'cluster',
    status: 'deferred',
    startedAt: 1,
    completedAt: 30,
    outcome: state.actions.latest.outcome,
    feedback,
  } as const;
  state.runs = [
    latest,
    { ...latest, id: 'old', completedAt: 20, feedback: hidden },
    {
      ...latest,
      id: 'prior',
      actionId: 'retry',
      completedAt: 10,
      feedback: hidden,
    },
  ];
  const view = dashboardState(state);
  expect(view.actions.latest.feedback).toEqual(feedback);
  expect(view.actions.retry).not.toHaveProperty('feedback');
  expect(JSON.stringify(view)).not.toMatch(/OLD_COMMENT|DIAGNOSTIC/);
});

it('skips incomplete legacy ideas while keeping complete proposals visible', () => {
  const state = emptyState();
  state.proposals = JSON.parse(`{
    "accepted": {"id":"accepted","status":"accepted","updatedAt":1},
    "dismissed": {"id":"dismissed","status":"dismissed","updatedAt":1},
    "empty": {"id":"empty","status":"proposed","updatedAt":1},
    "invalid": {"id":"invalid","status":"proposed","title":"Broken","benefit":42,"updatedAt":2},
    "valid": {"id":"valid","status":"proposed","title":"Weather","benefit":"Pack an umbrella","updatedAt":3}
  }`);
  expect(Object.keys(dashboardState(state).proposals)).toEqual(['valid']);
});

it.each(['accepted', 'dismissed'] as const)(
  'hides a duplicate of an %s idea under a new ID',
  (status) => {
    const state = emptyState();
    const prior = {
      id: 'reviewed',
      title: 'Check the forecast',
      benefit: 'Plan a trip',
      status,
      updatedAt: 10,
      trigger: '',
      actions: '',
      requiredAccess: '',
      limits: '',
    };
    state.proposals = {
      duplicate: {
        ...prior,
        id: 'duplicate',
        title: 'CHECK  the forecast',
        status: 'proposed',
        updatedAt: 20,
      },
      reviewed: prior,
      distinct: {
        ...prior,
        id: 'distinct',
        status: 'proposed',
        benefit: 'Choose a running route',
      },
    };
    expect(Object.keys(dashboardState(state).proposals)).toEqual(['distinct']);
  },
);

it('keeps a saved weekly result when 50 removed rules have newer outcomes', () => {
  const state = emptyState();
  for (let index = 0; index <= 50; index++) {
    const id = String(index);
    state.actions[id] = {
      ...action(id, index),
      kind: 'automation',
      responsibility: 'automations',
      payload: { ruleId: id },
    };
  }
  const view = dashboardState(state, 100, new Set(['0']));
  expect(Object.keys(view.actions)).toEqual(['0']);
});

it('keeps only the latest result and next queued event for each saved Home rule', () => {
  const state = emptyState();
  for (const [id, ruleId, time, status] of [
    ['early', 'one', 1, 'completed'],
    ['last', 'one', 2, 'completed'],
    ['another', 'two', 3, 'completed'],
    ['next', 'one', 50, 'pending'],
    ['later', 'one', 60, 'pending'],
  ] as const) {
    const item = action(id, time, status);
    state.actions[id] = {
      ...item,
      kind: 'game_lighting',
      responsibility: 'lighting',
      payload: { ruleId, raw: 'DIAGNOSTIC' },
      outcome: status === 'pending' ? null : item.outcome,
    };
  }
  const view = dashboardState(state, 10, new Set(), new Set(['one', 'two']));
  expect(Object.keys(view.actions).sort()).toEqual(['another', 'last', 'next']);
  expect(view.actions.next.payload).toEqual({ ruleId: 'one' });
  expect(JSON.stringify(view)).not.toContain('DIAGNOSTIC');
});

it('provides bounded evidence and a next step for a retained action with no run', async () => {
  const state = emptyState();
  state.actions.one = {
    ...action('one', 1234, 'uncertain'),
    kind: 'automation',
    responsibility: 'automations',
    payload: { ruleId: 'forecast' },
    runId: 'expired',
    verifiedRunId: 'expired',
    outcome: {
      status: 'uncertain',
      summary: 'Remote state unclear.',
      reportVersion: 1,
      evidence: [{ description: 'First check', reference: 'PRIVATE' }],
      recommendations: ['Inspect the service.'],
    },
  };
  expect(runHistory(state, 'automations', 'forecast')).toEqual([
    {
      status: 'uncertain',
      summary: 'Remote state unclear.',
      verified: true,
      evidence: ['First check'],
      nextStep: 'Inspect the service.',
    },
  ]);
});

it('never pairs a newer hold with another attempt’s evidence, discussion or feedback', () => {
  const state = emptyState();
  const item: AutonomyAction = {
    ...action('repeat', 40, 'uncertain'),
    kind: 'automation',
    responsibility: 'automations',
    payload: { ruleId: 'task' },
    runId: 'held',
    verifiedRunId: 'old',
    outcome: {
      status: 'uncertain',
      summary: 'Change unverified.',
      mutationAttempted: true,
    },
  };
  state.actions.repeat = item;
  state.runs = [
    {
      id: 'old',
      actionId: 'repeat',
      kind: 'automation',
      responsibility: 'automations',
      startedAt: 10,
      completedAt: 20,
      status: 'completed',
      outcome: {
        status: 'completed',
        summary: 'Previous success.',
        evidence: [{ description: 'Old check.' }],
      },
      feedback: { rating: 'helpful', comment: 'Previous rating.' },
    },
  ];
  const current = dashboardState(state).actions.repeat;
  expect(current).toMatchObject({
    held: true,
    verificationRunId: 'held',
    outcome: { status: 'uncertain' },
    lastRunAt: 40,
  });
  expect(current.runId).toBeUndefined();
  expect(current.feedback).toBeUndefined();
  expect(current.verified).toBeUndefined();
  const [latest, older] = runHistory(state, 'automations', 'task');
  expect(latest).toMatchObject({ status: 'uncertain', evidence: [] });
  expect(latest.verified).toBeUndefined();
  expect(older).toMatchObject({
    verified: true,
    runId: 'old',
    evidence: ['Old check.'],
  });
});
