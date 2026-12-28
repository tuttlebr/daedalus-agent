// @vitest-environment node
import { applyConfigPatch, defaultConfig } from '@/server/autonomy/config';
import { parseAutomationPlan } from '@/server/autonomy/planning';
import {
  autonomyKey,
  verifyAutomation,
  cancelAction,
  reviewProposal,
  emptyState,
  getConfig,
  getState,
  getRunDocument,
  requestAutomation,
  requestResponsibility,
  saveAutomationPlan,
  saveConfig,
  setRunFeedback,
} from '@/server/autonomy/store';
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mock = vi.hoisted(() => ({
  data: new Map<string, string>(),
  set: vi.fn(),
  publish: vi.fn(),
}));
vi.mock('@/server/session/redis', () => ({
  getRedis: () => ({
    get: async (key: string) => mock.data.get(key) || null,
    set: mock.set,
  }),
}));
vi.mock('@/utils/sync/publish', () => ({ publishSyncEvent: mock.publish }));
vi.mock('@/server/atomicJson', () => ({
  updateJsonAtomically: async (
    key: string,
    update: (v: unknown) => unknown,
  ) => {
    const next = await update(
      mock.data.has(key) ? JSON.parse(mock.data.get(key)!) : null,
    );
    if (next !== null) mock.data.set(key, JSON.stringify(next));
    return next;
  },
}));
beforeEach(() => {
  mock.data.clear();
  vi.clearAllMocks();
});

it('requires a matching completed attempt and account for saved HTML', async () => {
  const state = emptyState();
  const id = 'run_' + 'b'.repeat(32);
  const page = '<html>' + 'abc'.repeat(10000) + '</html>';
  state.runs = [
    {
      id,
      actionId: 'one',
      kind: 'automation',
      responsibility: 'automations',
      status: 'completed',
      startedAt: 5,
      completedAt: 8,
      outcome: { status: 'completed', summary: 'Your briefing.' },
      documentDigest: createHash('sha256').update(page).digest('hex'),
    },
  ];
  const key = autonomyKey('alice', 'document:' + id);
  mock.data.set(autonomyKey('alice', 'state'), JSON.stringify(state));
  mock.data.set(key, page);
  expect(await getRunDocument('alice', id)).toBe(page);
  expect(await getRunDocument('bob', id)).toBeNull();
  mock.data.set(key, page + 'altered');
  expect(await getRunDocument('alice', id)).toBeNull();
  mock.data.set(key, page);
  state.runs[0].completedAt = null;
  mock.data.set(autonomyKey('alice', 'state'), JSON.stringify(state));
  expect(await getRunDocument('alice', id)).toBeNull();
});

describe('strict charter config', () => {
  it.each([
    { mode: 'hybrid' },
    { sourcePolicy: {} },
    { intervalSeconds: 0 },
    { enabled: 'true' },
    { timezone: 'UTC' },
    { maxAttempts: 99 },
    { maxToolCalls: -1 },
    { responsibilities: { calendar: { sources: ['file:///private'] } } },
    {
      responsibilities: {
        calendar: { sources: ['https://user:secret@example.com'] },
      },
    },
    { responsibilities: { calendar: { reminderMinutes: [-1] } } },
    { responsibilities: { cluster: { intervalSeconds: 0 } } },
    { responsibilities: { lighting: { catchUpMinutes: 61 } } },
    { expansionPolicy: 'unrestricted' },
    null,
    [],
  ])(
    'rejects invalid settings without clamping or reviving legacy modes: %j',
    (patch) => {
      expect(() => applyConfigPatch(defaultConfig(), patch)).toThrow();
    },
  );
  it('merges one responsibility without resetting other settings', () => {
    const config = defaultConfig();
    config.responsibilities.calendar.calendarId = 'calendar';
    const next = applyConfigPatch(config, {
      responsibilities: { lighting: { enabled: false } },
    });
    expect(next.responsibilities.lighting.enabled).toBe(false);
    expect(next.responsibilities.calendar.calendarId).toBe('calendar');
    expect(config.responsibilities.lighting.enabled).toBe(true);
  });
});

it('edits only the retained result feedback without changing holds or schedules', async () => {
  const key = autonomyKey('alice', 'state');
  const state = emptyState();
  const task = {
    id: 'item',
    runId: 'run',
    kind: 'automation',
    responsibility: 'automations',
    status: 'uncertain',
    payload: { ruleId: 'rule' },
    attempts: 1,
    updatedAt: 10,
    createdAt: 5,
    dueAt: 5,
    outcome: {
      status: 'uncertain',
      mutationAttempted: true,
      summary: 'Check first.',
    },
  } as const;
  state.actions.item = task;
  state.schedules['automation:rule'] = 5;
  const run = {
    id: 'run',
    actionId: task.id,
    kind: task.kind,
    responsibility: task.responsibility,
    status: task.status,
    startedAt: 5,
    completedAt: 10,
    outcome: task.outcome,
  };
  state.runs = [
    run,
    {
      ...run,
      id: 'active',
      status: 'running',
      completedAt: null,
      outcome: null,
    },
  ];
  mock.data.set(key, JSON.stringify(state));
  const feedback = {
    rating: 'needs_work',
    comment: ' Verify the time. ',
  } as const;
  expect(await setRunFeedback('bob', 'run', feedback)).toBe(false);
  expect(await setRunFeedback('alice', 'missing', feedback)).toBe(false);
  expect(await setRunFeedback('alice', 'active', feedback)).toBe(false);
  expect(
    await setRunFeedback('alice', 'run', {
      ...feedback,
      comment: 'x'.repeat(301),
    }),
  ).toBe(false);
  expect(mock.publish).not.toHaveBeenCalled();
  expect(await setRunFeedback('alice', 'run', feedback)).toBe(true);
  expect((await getState('alice')).runs[0].feedback).toEqual({
    rating: 'needs_work',
    comment: 'Verify the time.',
  });
  const edited = { rating: 'helpful', comment: '' } as const;
  expect(await setRunFeedback('alice', 'run', edited)).toBe(true);
  expect(await getState('alice')).toEqual({
    ...state,
    runs: [{ ...run, feedback: edited }, state.runs[1]],
  });
  expect(await setRunFeedback('alice', 'run', null)).toBe(true);
  expect(await getState('alice')).toEqual(state);
  expect(mock.publish).toHaveBeenCalledTimes(3);
  expect(JSON.stringify(mock.publish.mock.calls)).not.toContain(
    'Verify the time',
  );
});
it('rejects a stale settings plan without overwriting a later edit or notifying twice', async () => {
  const plan = parseAutomationPlan(
    {
      type: 'settings',
      responsibility: 'lighting',
      settings: { enabled: false },
    },
    await getConfig('alice'),
    '',
  );
  const saved = await saveAutomationPlan('alice', plan);
  expect(saved.responsibilities.lighting.enabled).toBe(false);
  await saveConfig('alice', { enabled: false });
  mock.publish.mockClear();
  await expect(saveAutomationPlan('alice', plan)).rejects.toThrow();
  expect(await getConfig('alice')).toEqual({ ...saved, enabled: false });
  expect(mock.publish).not.toHaveBeenCalled();
});

it('reads only the new user-scoped config namespace', async () => {
  mock.data.set(
    'autonomy:alice:config',
    JSON.stringify({ mode: 'research_feed', enabled: false }),
  );
  expect((await getConfig('alice')).enabled).toBe(true);
  await saveConfig('alice', { enabled: false });
  expect((await getConfig('alice')).enabled).toBe(false);
  expect((await getConfig('bob')).enabled).toBe(true);
});
it('returns empty initial state and rejects malformed state', async () => {
  expect(await getState('alice')).toEqual(emptyState());
  mock.data.set(autonomyKey('alice', 'state'), '{"version":1}');
  await expect(getState('alice')).rejects.toThrow();
});
it('queues one existing responsibility and deduplicates another request', async () => {
  const id = await requestResponsibility('alice', 'cluster');
  expect(await requestResponsibility('alice', 'cluster')).toBe(id);
  const state = await getState('alice');
  expect(Object.values(state.actions)).toHaveLength(1);
  expect(state.actions[id].kind).toBe('cluster_maintenance');
  await expect(
    requestResponsibility('alice', 'arbitrary-shell-command'),
  ).rejects.toThrow();
});
it('rejects manual runs of paused responsibilities', async () => {
  await saveConfig('alice', {
    responsibilities: { calendar: { enabled: false } },
  });
  await expect(requestResponsibility('alice', 'calendar')).rejects.toThrow();
});

const forecast = {
  id: 'weather',
  title: 'Prévision 🌦',
  instructions: '\u0085  Check today’s forecast.\n',
  allowedTools: ['weather'],
  dailyTimes: ['08:00'],
  weekdays: [0],
  months: [11],
};

it('queues only the requested saved revision off cycle and leaves every schedule untouched', async () => {
  const config = await saveConfig('alice', {
    responsibilities: {
      automations: { rules: [forecast, { ...forecast, id: 'other' }] },
    },
  });
  const state = emptyState();
  state.schedules = { 'automation:weather': 123, 'automation:other': 456 };
  const key = autonomyKey('alice', 'state');
  mock.data.set(key, JSON.stringify(state));
  mock.publish.mockClear();
  expect(await requestAutomation('bob', 'weather')).toBeNull();
  expect(await requestAutomation('alice', 'missing')).toBeNull();
  expect(await requestAutomation('alice', 'weather', ['clock'])).toBeNull();
  expect(mock.publish).not.toHaveBeenCalled();
  const id = (await requestAutomation('alice', 'weather', ['weather']))!;
  expect(mock.publish).toHaveBeenCalledWith(
    'alice',
    expect.objectContaining({ type: 'autonomy_status' }),
  );
  const next = await getState('alice');
  expect(Object.keys(next.actions)).toEqual([id]);
  const task = next.actions[id];
  expect(task).toMatchObject({
    kind: 'automation',
    responsibility: 'automations',
    status: 'pending',
    attempts: 0,
    dueAt: task.createdAt,
  });
  expect(task.payload).toEqual({
    ruleId: forecast.id,
    title: forecast.title,
    // charter.revision on the normalized Python AutomationRule, including defaults.
    ruleRevision: 'b274e9750a27865f25ff21a8cfc5158b',
    scheduledAt: task.createdAt,
    manual: true,
  });
  expect(next.schedules).toEqual(state.schedules);
  expect(await requestAutomation('alice', 'weather')).toBe(id);
  task.status = 'running';
  mock.data.set(key, JSON.stringify(next));
  expect(await requestAutomation('alice', 'weather')).toBe(id);
  expect(await getState('alice')).toEqual(next);
  expect(await getConfig('alice')).toEqual(config);
});

it('respects every pause, unresolved effects, pending retries and queue capacity', async () => {
  const user = 'alice';
  const save = (enabled: boolean, area: boolean, rule: boolean) =>
    saveConfig(user, {
      enabled,
      maxPendingActions: 10,
      responsibilities: {
        automations: { enabled: area, rules: [{ ...forecast, enabled: rule }] },
      },
    });
  for (const [enabled, area, rule] of [
    [false, true, true],
    [true, false, true],
    [true, true, false],
  ]) {
    await save(enabled, area, rule);
    expect(await requestAutomation(user, 'weather')).toBeNull();
  }
  expect(await getState(user)).toEqual(emptyState());
  await save(true, true, true);
  const id = (await requestAutomation(user, 'weather'))!;
  const state = await getState(user);
  const action = state.actions[id];
  const persist = () =>
    mock.data.set(autonomyKey(user, 'state'), JSON.stringify(state));
  delete action.payload.manual;
  action.dueAt = Date.now() + 60000;
  persist();
  expect(await requestAutomation(user, 'weather')).toBe(id);
  expect(await getState(user)).toEqual(state);
  for (const status of ['uncertain', 'failed'] as const) {
    action.status = status;
    action.outcome = {
      status,
      summary: 'Check first.',
      mutationAttempted: true,
    };
    persist();
    expect(await requestAutomation(user, 'weather')).toBeNull();
    expect(await getState(user)).toEqual(state);
  }
  action.runId = action.verifiedRunId = 'reviewed';
  for (let index = 0; index < 10; index++) {
    state.actions[index] = {
      ...action,
      id: String(index),
      status: 'pending',
      payload: { ruleId: 'other' },
    };
  }
  persist();
  await expect(requestAutomation(user, 'weather')).rejects.toThrow(/capacity/);
  expect(await getState(user)).toEqual(state);
});

it('cancels pending work and signals running work without claiming its effects were undone', async () => {
  const id = await requestResponsibility('alice', 'cluster');
  expect(await cancelAction('alice', id)).toBe(true);
  expect((await getState('alice')).actions[id].status).toBe('cancelled');
  const state = await getState('alice');
  state.actions[id].status = 'running';
  state.actions[id].runId = 'run-one';
  mock.data.set(autonomyKey('alice', 'state'), JSON.stringify(state));
  expect(await cancelAction('alice', id)).toBe(true);
  expect(mock.set).toHaveBeenCalledWith(
    autonomyKey('alice', 'cancel:run-one'),
    '1',
    'EX',
    7200,
  );
  expect((await getState('alice')).actions[id].status).toBe('running');
  expect(await cancelAction('bob', id)).toBe(false);
});
it('rejects inherited proposal IDs without changing state or notifying', async () => {
  const state = emptyState();
  mock.data.set(autonomyKey('alice', 'state'), JSON.stringify(state));
  for (const id of ['constructor', 'toString', '__proto__'])
    expect(await reviewProposal('alice', id, 'accepted')).toBe(false);
  expect(await getState('alice')).toEqual(state);
  expect(mock.publish).not.toHaveBeenCalled();
});

it('retains dismissed proposal feedback in this user’s state', async () => {
  const state = emptyState();
  state.proposals.p = {
    id: 'p',
    title: 'New task',
    benefit: 'Helpful',
    trigger: 'Daily',
    requiredAccess: 'Calendar',
    actions: 'Prepare',
    limits: 'No sends',
    status: 'proposed',
    updatedAt: 0,
  };
  mock.data.set(autonomyKey('alice', 'state'), JSON.stringify(state));
  expect(await reviewProposal('alice', 'p', 'dismissed')).toBe(true);
  expect((await getState('alice')).proposals.p.status).toBe('dismissed');
  expect(await reviewProposal('alice', 'p', 'accepted')).toBe(true);
  const accepted = await getState('alice');
  expect(accepted.proposals.p.status).toBe('accepted');
  expect(accepted.actions).toEqual({});
  expect(await reviewProposal('alice', 'missing', 'dismissed')).toBe(false);
});

it.each(['pending', 'running'])(
  'preserves remote calendar identity when cancelling %s work',
  async (status) => {
    const state = emptyState();
    state.records.leaves = {
      externalId: 'google-event',
      observedState: { title: 'User title' },
    };
    state.actions.event = {
      id: 'event',
      kind: 'calendar_event',
      responsibility: 'calendar',
      status,
      dueAt: 0,
      createdAt: 0,
      updatedAt: 0,
      attempts: 1,
      runId: 'run-calendar',
      payload: { sourceKey: 'leaves' },
      outcome: null,
    };
    mock.data.set(autonomyKey('alice', 'state'), JSON.stringify(state));
    await cancelAction('alice', 'event');
    const saved = await getState('alice');
    expect(saved.records.leaves).toMatchObject({
      externalId: 'google-event',
      observedState: { title: 'User title' },
      dismissed: true,
    });
    expect(saved.actions.event.cancelledByUser).toBe(true);
    expect(saved.actions.event.status).toBe(
      status === 'running' ? 'running' : 'cancelled',
    );
  },
);

it('checks independent lighting rules once and respects their calendar windows', async () => {
  vi.spyOn(Date, 'now').mockReturnValue(
    Date.parse('2026-11-08T12:00:00-05:00'),
  );
  try {
    await saveConfig('alice', {
      responsibilities: {
        lighting: {
          rules: [
            {
              id: 'sunday',
              title: 'Sunday lights',
              weekdays: [6],
              months: [11],
            },
            {
              id: 'monday',
              title: 'Monday lights',
              weekdays: [0],
              months: [11],
            },
          ],
        },
      },
    });
    await requestResponsibility('alice', 'lighting');
    await requestResponsibility('alice', 'lighting');
    const actions = Object.values((await getState('alice')).actions);
    expect(actions).toHaveLength(2);
    expect(actions.map((item) => item.payload.ruleId)).toEqual([
      undefined,
      'sunday',
    ]);
  } finally {
    vi.restoreAllMocks();
  }
});

it('reads old briefing configuration without returning unsupported settings', () => {
  const config = applyConfigPatch(defaultConfig(), {
    summary: { time: '18:00', destination: 'autonomy_dashboard' },
    maxSummariesStored: 90,
  });
  expect(config).not.toHaveProperty('summary');
  expect(config).not.toHaveProperty('maxSummariesStored');
});

it.each(['uncertain', 'failed'] as const)(
  'clears only the current %s hold and consumes missed work',
  async (status) => {
    const base = emptyState();
    const task = {
      id: 'action',
      runId: 'run',
      kind: 'automation',
      responsibility: 'automations',
      status,
      payload: { ruleId: 'rule' },
      attempts: 1,
      updatedAt: 10,
      createdAt: 5,
      dueAt: 5,
      outcome: { status, mutationAttempted: true, summary: 'Check first.' },
    } as const;
    base.actions.action = task;
    const key = autonomyKey('alice', 'state');
    const save = () => mock.data.set(key, JSON.stringify(base));
    save();
    expect(await verifyAutomation('bob', 'action', 'run')).toBe(false);
    expect(await verifyAutomation('alice', 'action', 'old')).toBe(false);
    base.actions.newer = { ...task, id: 'newer', runId: 'next', updatedAt: 20 };
    save();
    expect(await verifyAutomation('alice', 'action', 'run')).toBe(false);
    delete base.actions.newer;
    save();
    const before = Date.now();
    expect(await verifyAutomation('alice', 'action', 'run')).toBe(true);
    const state = await getState('alice');
    expect(state.actions.action).toMatchObject({
      ...task,
      verifiedRunId: 'run',
    });
    expect(state.schedules['automation:rule']).toBeGreaterThanOrEqual(before);
    expect(await verifyAutomation('alice', 'action', 'run')).toBe(false);
    expect(mock.publish).toHaveBeenCalledTimes(1);
  },
);

it('follows a saved result until seen and ignores repeated checks, private evidence and removed rules', async () => {
  const { setResultAlert } = await import('@/server/autonomy/store');
  const { dashboardState } = await import('@/server/autonomy/presentation');
  const user = 'alex';
  const key = autonomyKey(user, 'state');
  const config = await saveConfig(user, {
    responsibilities: {
      automations: {
        rules: [
          {
            id: 'rain',
            title: 'Forecast',
            instructions: 'Check weather',
            allowedTools: ['weather'],
          },
        ],
      },
    },
  });
  const ids = new Set(
    config.responsibilities.automations.rules.map((r) => r.id),
  );
  const view = async () =>
    dashboardState(await getState(user), Date.now(), ids);
  expect(await setResultAlert(user, 'rain', 'watch')).toBe(true);
  expect(await setResultAlert('sam', 'rain', 'watch')).toBe(false);
  expect((await view()).alerts).toEqual([{ ruleId: 'rain', changed: false }]);
  const state = await getState(user);
  const check = (state.actions.check = {
    id: 'check',
    kind: 'automation' as const,
    responsibility: 'automations' as const,
    status: 'completed',
    dueAt: 1,
    attempts: 1,
    createdAt: 1,
    updatedAt: 2,
    payload: { ruleId: 'rain' },
    outcome: {
      status: 'completed' as const,
      summary: 'Dry today.',
      evidence: [{ description: 'private' }],
    },
  });
  mock.data.set(key, JSON.stringify(state));
  const notice = (await view()).alerts![0];
  expect(notice.changed).toBe(true);
  check.outcome.summary = 'Rain after lunch.';
  check.updatedAt = 3;
  mock.data.set(key, JSON.stringify(state));
  expect(await setResultAlert(user, 'rain', 'seen', notice.revision)).toBe(
    false,
  );
  expect(
    await setResultAlert(
      user,
      'rain',
      'seen',
      (
        await view()
      ).alerts![0].revision,
    ),
  ).toBe(true);
  const next = await getState(user);
  next.actions.check.updatedAt = 4;
  next.actions.check.outcome!.evidence = [
    { description: 'A different private receipt.' },
  ];
  mock.data.set(key, JSON.stringify(next));
  expect((await view()).alerts![0].changed).toBe(false);
  next.actions.check.outcome!.status = 'failed';
  mock.data.set(key, JSON.stringify(next));
  expect((await view()).alerts![0].changed).toBe(true);
  expect(dashboardState(next, 10, new Set()).alerts).toBeUndefined();
  expect(await setResultAlert(user, 'rain', 'unwatch')).toBe(true);
  expect((await view()).alerts).toBeUndefined();
});
