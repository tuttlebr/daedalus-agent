import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { getWebSocketManager } from '@/services/websocket';

import type {
  AutomationRule,
  AutonomyAction,
  AutonomyConfig,
  AutonomyState,
  Outcome,
} from '@/types/autonomy';

import { AutonomyDashboard } from '@/components/autonomy/AutonomyDashboard';

import { defaultConfig } from '@/server/autonomy/config';
import { dashboardState } from '@/server/autonomy/presentation';
import { useConversationStore, useUISettingsStore } from '@/state';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// Exercise the real preview without Next's client-only dynamic import.
vi.mock('@/components/markdown/LazyCodeBlock', async () => ({
  LazyCodeBlock: (await import('@/components/markdown/CodeBlock')).CodeBlock,
}));

let root: Root;
let container: HTMLDivElement;
let state: AutonomyState;
let config: AutonomyConfig;
beforeEach(() => {
  useUISettingsStore.setState({
    activeView: 'autonomy',
    autonomyArea: 'cluster',
  });
  useConversationStore.setState(useConversationStore.getInitialState());
  config = defaultConfig();
  state = {
    version: 2,
    actions: {},
    schedules: {},
    records: {},
    proposals: {},
    notes: {},
    runs: [],
    summaries: [],
    reported: {},
  };
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  (
    globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }
  ).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal('fetch', vi.fn(dashboardResponse));
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});
async function render() {
  await act(async () => {
    root.render(<AutonomyDashboard />);
  });
}
it('refreshes on return and status changes without polling in another view or a hidden tab', async () => {
  vi.useFakeTimers();
  const subscribe = vi.spyOn(getWebSocketManager(), 'on');
  const visible = vi
    .spyOn(document, 'visibilityState', 'get')
    .mockReturnValue('visible');
  await render();
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => useUISettingsStore.getState().setActiveView('chat'));
  await act(async () => vi.advanceTimersByTimeAsync(45000));
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () =>
    useUISettingsStore.getState().setActiveView('autonomy'),
  );
  expect(fetch).toHaveBeenCalledTimes(4);
  const [event, notify] = subscribe.mock.calls.at(-1)!;
  expect(event).toBe('autonomy_status');
  visible.mockReturnValue('hidden');
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    notify({});
    await vi.advanceTimersByTimeAsync(45000);
  });
  expect(fetch).toHaveBeenCalledTimes(4);
  visible.mockReturnValue('visible');
  await act(async () => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(fetch).toHaveBeenCalledTimes(6);
  await act(async () => {
    notify({});
    notify({});
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(fetch).toHaveBeenCalledTimes(8);
});
it('shows current work and ignores private history sent by older servers', async () => {
  state.summaries.push({
    id: 'old',
    date: '2026-11-07',
    title: 'Stored private title',
    message: 'Stored private briefing',
    createdAt: 1,
    items: [],
  });
  // Bypass dashboardState, which strips the history on current servers.
  vi.mocked(fetch).mockImplementation(async (url) =>
    response(String(url).endsWith('/config') ? config : state),
  );
  await render();
  expect(container.textContent).toContain('Calendar');
  expect(container.textContent).toContain('Home');
  expect(container.textContent).not.toContain('Stored private');
  expect(container.querySelector('input[type=number]')).toBeNull();
  expect(vi.mocked(fetch).mock.calls.map(([url]) => url)).toEqual([
    '/api/autonomy/config',
    '/api/autonomy/state',
  ]);
});
it('shows a human handoff without mounting diagnostic records', async () => {
  state.actions.issue = {
    id: 'issue',
    kind: 'cluster_maintenance',
    responsibility: 'cluster',
    status: 'failed',
    dueAt: 0,
    createdAt: 0,
    updatedAt: 1,
    attempts: 1,
    payload: {},
    outcome: {
      status: 'deferred',
      summary: 'Document search cannot load its collection.',
      recommendations: [
        'Raise the querynode limit in your chart and verify a search after deploying.',
      ],
      skipped: ['DIAGNOSTIC_SKIP'],
      evidence: [{ description: 'DIAGNOSTIC_LOG' }],
    },
  };
  await render();
  expect(container.textContent).toContain(
    'Document search cannot load its collection.',
  );
  expect(container.textContent).toContain(
    'Raise the querynode limit in your chart',
  );
  expect(container.textContent).not.toContain('DIAGNOSTIC_');
  expect(container.textContent).not.toContain('Details');
});
it('does not present a failed load as an empty successful dashboard', async () => {
  vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
  await render();
  expect(container.querySelector('[role="alert"]')?.textContent).toContain(
    'unavailable',
  );
  expect(container.querySelector('[aria-label="Autonomy status"]')).toBeNull();
  expect(button('Refresh').disabled).toBe(false);
});

it('records useful-idea feedback without representing it as new action authority', async () => {
  const proposal = {
    id: 'idea',
    title: 'A useful idea',
    benefit: 'Saves effort',
    trigger: 'Daily',
    requiredAccess: 'Existing tools',
    actions: 'A proposed task',
    limits: 'Needs a defined charter',
    status: 'proposed' as const,
    updatedAt: 0,
  };
  state.proposals.idea = proposal;
  await render();
  await act(async () => button('Mark useful').click());
  const writes = vi
    .mocked(fetch)
    .mock.calls.filter(([, options]) => options?.body);
  expect(writes).toEqual([
    [
      '/api/autonomy/state',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ operation: 'accept', id: 'idea' }),
      }),
    ],
  ]);
  expect(container.textContent).toContain('No automation enabled.');
});

it('drafts only the displayed idea text and protects the existing draft and preview', async () => {
  state.proposals.idea = {
    id: 'idea',
    title: 'Morning rain',
    benefit: 'Pack an umbrella.',
    trigger: 'HIDDEN',
    requiredAccess: 'HIDDEN',
    actions: 'HIDDEN',
    limits: 'HIDDEN',
    status: 'proposed',
    updatedAt: 1,
  };
  // Even a legacy server returning the entire proposal cannot populate hidden fields.
  vi.mocked(fetch).mockImplementation(async (url) =>
    response(String(url).endsWith('/config') ? config : state),
  );
  await render();
  const field = container.querySelector<HTMLTextAreaElement>(
    '#automation-instructions',
  )!;
  const panel = field.closest<HTMLElement>('#automation-composer')!;
  expect(panel.hidden).toBe(true);
  act(() => button('Draft automation').click());
  expect(panel.hidden).toBe(false);
  expect(document.activeElement).toBe(field);
  expect(field.value).toBe('Morning rain\nPack an umbrella.');
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(button('Draft automation').disabled).toBe(true);

  const edit = (text: string) =>
    act(() => {
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(field, text);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  edit('My own instructions');
  const pending = deferred<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => pending.promise);
  act(() => button('Preview automation').click());
  expect(button('Draft automation').disabled).toBe(true);
  await act(async () =>
    pending.resolve(
      response({
        type: 'settings',
        responsibility: 'calendar',
        settings: { enabled: true },
        baseRevision: 'old',
      }),
    ),
  );
  act(() => button('Draft automation').click());
  expect(field.value).toBe('My own instructions');
  expect(button('Save automation').disabled).toBe(false);
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(vi.mocked(fetch).mock.calls[2]).toEqual([
    '/api/autonomy/plan',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ instructions: field.value }),
    }),
  ]);
  edit('');
  expect(button('Draft automation').disabled).toBe(false);
});

function button(name: string) {
  const match = Array.from(container.querySelectorAll('button')).find(
    (node) =>
      node.getAttribute('aria-label') === name || node.textContent === name,
  );
  if (!match) throw new Error(`Missing button: ${name}`);
  return match;
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function response(value: unknown) {
  return Response.json(value);
}
async function dashboardResponse(url: RequestInfo | URL) {
  return response(
    String(url).endsWith('/config') ? config : dashboardState(state),
  );
}
it('shows refresh progress until data arrives and confirms completion', async () => {
  await render();
  const pending = deferred<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => pending.promise);
  act(() => button('Refresh').click());
  expect(button('Refreshing…').disabled).toBe(true);
  expect(button('Refreshing…').getAttribute('aria-busy')).toBe('true');
  await act(async () => pending.resolve(response(config)));
  expect(button('Refresh').disabled).toBe(false);
  expect(container.textContent).toContain('Up to date.');
});
it('distinguishes queueing from queued and running work, preventing duplicate checks', async () => {
  await render();
  const pending = deferred<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => pending.promise);
  act(() => button('Check System health now').click());
  expect(button('Check System health now').textContent).toContain('Queueing…');
  state.actions.check = {
    id: 'check',
    kind: 'cluster_maintenance',
    responsibility: 'cluster',
    status: 'pending',
    dueAt: 0,
    createdAt: 0,
    updatedAt: 0,
    attempts: 0,
    payload: {},
    outcome: null,
  };
  await act(async () => pending.resolve(response({ id: 'check' })));
  expect(button('Check System health now').textContent).toBe('Queued');
  expect(button('Check System health now').disabled).toBe(true);
  state.actions.check.status = 'running';
  await act(async () => button('Refresh').click());
  expect(button('Check System health now').textContent).toBe('Working…');
  expect(button('Stop action').disabled).toBe(false);
});
it('retains the last good state on refresh failure and can recover', async () => {
  await render();
  vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
  await act(async () => button('Refresh').click());
  expect(container.querySelector('[role=alert]')?.textContent).toContain(
    'last saved activity',
  );
  expect(button('Refresh').disabled).toBe(false);
  expect(container.textContent).toContain('Automations');
  await act(async () => button('Refresh').click());
  expect(container.querySelector('[role=alert]')).toBeNull();
});
it('pauses all work and rejects an earlier refresh that finishes after the save', async () => {
  await render();
  const oldRead = deferred<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => oldRead.promise);
  act(() => button('Refresh').click());
  const oldConfig = config;
  config = { ...config, enabled: false };
  await act(async () => button('Pause all').click());
  expect(fetch).toHaveBeenCalledWith(
    '/api/autonomy/config',
    expect.objectContaining({ method: 'PUT', body: '{"enabled":false}' }),
  );
  await act(async () => oldRead.resolve(response(oldConfig)));
  expect(button('Resume all').disabled).toBe(false);
  expect(container.textContent).toContain('Autonomy paused');
});
async function upload(patch: string, size = patch.length) {
  const input = container.querySelector('input[type=file]')!;
  Object.defineProperty(input, 'files', {
    configurable: true,
    value: [{ name: 'automations.json', size, text: async () => patch }],
  });
  await act(async () =>
    input.dispatchEvent(new Event('change', { bubbles: true })),
  );
}
it('validates an uploaded patch before applying and retains it after a failed save', async () => {
  await render();
  await upload('{broken');
  expect(container.textContent).toContain('could not be read as JSON');
  await upload('{"responsibilities":{"cluster":{"intervalSeconds":0}}}');
  expect(container.textContent).toContain('Invalid autonomy setting');
  expect(container.textContent).not.toContain('Apply JSON');
  await upload('{"enabled":false}');
  expect(container.textContent).toContain('Ready to apply: automations.json');
  const pending = deferred<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => pending.promise);
  act(() => button('Apply JSON').click());
  expect(button('Applying JSON…').disabled).toBe(true);
  await act(async () => pending.resolve({ ok: false } as Response));
  expect(container.textContent).toContain('Ready to apply: automations.json');
  expect(button('Apply JSON').disabled).toBe(false);
  config = { ...config, enabled: false };
  await act(async () => button('Apply JSON').click());
  expect(container.textContent).toContain('Automation JSON applied.');
  expect(container.textContent).not.toContain('Ready to apply:');
  expect(button('Resume all').disabled).toBe(false);
});
it('rejects oversized files and unknown automation types without writes', async () => {
  await render();
  await upload('{}', 129 * 1024);
  expect(container.textContent).toContain('smaller than 128 KB');
  await upload('{"responsibilities":{"shell":{"enabled":true}}}');
  expect(container.textContent).toContain('Invalid autonomy setting');
  expect(
    vi.mocked(fetch).mock.calls.every(([, options]) => !options?.method),
  ).toBe(true);
});

it('shows one area at a time and makes the other controls reachable', async () => {
  await render();
  expect(container.querySelectorAll('article[aria-label]').length).toBe(1);
  expect(
    container.querySelector('article[aria-label="System health"]'),
  ).not.toBeNull();
  act(() => button('Calendar').click());
  expect(
    container.querySelector('article[aria-label="System health"]'),
  ).toBeNull();
  expect(button('Check Calendar now').disabled).toBe(false);
  expect(button('Calendar').getAttribute('aria-pressed')).toBe('true');
});
it('pages pending ideas and hides reviewed ideas', async () => {
  state.proposals = Object.fromEntries(
    Array.from({ length: 8 }, (_, index) => [
      `idea-${index}`,
      {
        id: `idea-${index}`,
        title: `Idea ${index}`,
        benefit: 'Less effort',
        trigger: 'Recurring',
        requiredAccess: 'Existing access',
        actions: 'Review evidence',
        limits: 'Within scope',
        status: index === 7 ? 'dismissed' : 'proposed',
        updatedAt: index,
      },
    ]),
  );
  await render();
  expect(container.textContent).toContain('Idea 6');
  expect(container.textContent).not.toContain('Idea 7');
  expect(container.textContent).not.toContain('Idea 0');
  expect(button('Previous ideas').disabled).toBe(true);
  act(() => button('More ideas').click());
  expect(container.textContent).toContain('Idea 3');
  act(() => button('More ideas').click());
  expect(container.textContent).toContain('Idea 0');
  expect(button('More ideas').disabled).toBe(true);
});

it('shows a custom automation schedule and supports its own pause and removal controls', async () => {
  config.responsibilities.automations.rules = [
    {
      id: 'weather',
      title: 'Morning forecast',
      instructions: 'Summarize the forecast.',
      allowedTools: ['nws_weather_tool'],
      enabled: true,
      intervalSeconds: 3600,
      dailyTimes: ['08:00'],
      catchUpMinutes: 15,
      weekdays: [0, 1, 2, 3, 4],
      months: [11],
    },
  ];
  await render();
  act(() => button('Custom automations').click());
  expect(container.textContent).toContain('Morning forecast');
  expect(container.textContent).toContain('08:00 Eastern');
  expect(container.textContent).not.toContain('nws_weather_tool');
  await act(async () => button('Pause task').click());
  expect(fetch).toHaveBeenCalledWith(
    '/api/autonomy/plan',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({
        type: 'automation_state',
        id: 'weather',
        enabled: false,
      }),
    }),
  );
  const confirm = vi
    .spyOn(window, 'confirm')
    .mockReturnValueOnce(false)
    .mockReturnValueOnce(true);
  const calls = vi.mocked(fetch).mock.calls.length;
  await act(async () => button('Remove Morning forecast').click());
  expect(confirm).toHaveBeenCalledWith(
    expect.stringContaining('cannot be undone'),
  );
  expect(fetch).toHaveBeenCalledTimes(calls);
  await act(async () => button('Remove Morning forecast').click());
  expect(fetch).toHaveBeenCalledWith(
    '/api/autonomy/plan',
    expect.objectContaining({
      method: 'PUT',
      body: JSON.stringify({ type: 'remove_automation', id: 'weather' }),
    }),
  );
});

it('preserves the API reason when saving an automation is blocked', async () => {
  await render();
  const field = container.querySelector<HTMLTextAreaElement>(
    '#automation-instructions',
  )!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLTextAreaElement.prototype,
      'value',
    )!.set!.call(field, 'Clean up completed pods hourly.');
    field.dispatchEvent(new Event('input', { bubbles: true }));
  });
  vi.mocked(fetch).mockResolvedValueOnce(
    response({
      type: 'settings',
      responsibility: 'cluster',
      settings: { intervalSeconds: 3600 },
      baseRevision: 'one',
    }),
  );
  await act(async () => button('Preview automation').click());
  const error =
    'Settings changed after this preview. Preview your instructions again before saving.';
  vi.mocked(fetch).mockResolvedValueOnce(
    new Response(JSON.stringify({ error }), { status: 409 }),
  );
  await act(async () => button('Save automation').click());
  expect(
    Array.from(container.querySelectorAll('[role=alert]')).some(
      (alert) => alert.textContent === error,
    ),
  ).toBe(true);
  expect(field.value).toBe('Clean up completed pods hourly.');
});

function automation(id: string, title: string): AutomationRule {
  return {
    id,
    title,
    instructions: 'Carry out this saved task.',
    allowedTools: ['private_tool_name'],
    enabled: true,
    intervalSeconds: 86400,
    dailyTimes: ['02:00'],
    catchUpMinutes: 15,
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  };
}
function automationAction(
  id: string,
  ruleId: string,
  status: Outcome['status'],
  updatedAt: number,
): AutonomyAction {
  return {
    id,
    kind: 'automation',
    responsibility: 'automations',
    status,
    dueAt: updatedAt - 1000,
    createdAt: updatedAt - 1000,
    updatedAt,
    attempts: 1,
    payload: { ruleId },
    outcome: {
      status,
      summary: `Result for ${id}.`,
      evidence: [{ description: 'DIAGNOSTIC' }],
    },
  };
}
it('opens the visible document on demand, retries a missing page and expands it like Chat', async () => {
  config.responsibilities.automations.rules = [
    automation('news', 'Morning edition'),
  ];
  const task = automationAction('morning', 'news', 'partial', 10000);
  const id = 'run_' + 'a'.repeat(32);
  task.runId = id;
  state.actions.morning = task;
  state.runs = [
    {
      id,
      actionId: task.id,
      kind: task.kind,
      responsibility: task.responsibility,
      status: task.status,
      startedAt: 9000,
      completedAt: 10000,
      outcome: task.outcome,
      documentDigest: 'f'.repeat(64),
    },
  ];
  await render();
  expect(JSON.stringify(dashboardState(state))).not.toContain('documentDigest');
  expect(fetch).toHaveBeenCalledTimes(2);
  vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }));
  await act(async () => button('Custom automations').click());
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/autonomy/state?document=' + id,
    expect.objectContaining({ cache: 'no-store' }),
  );
  expect(container.textContent).toContain('Result for morning.');
  expect(container.textContent).toContain('Document unavailable');
  vi.mocked(fetch).mockResolvedValueOnce(
    response({
      content:
        '```html\n<html><body><h1>Edition</h1>' +
        'x'.repeat(24000) +
        '</body></html>\n```',
    }),
  );
  await act(async () => button('Try again').click());
  expect(container.textContent).toContain('Result for morning.');
  expect(container.textContent).not.toContain('Document unavailable');
  act(() => button('View fullscreen').click());
  const viewer = document.querySelector('[aria-label="Response document"]')!;
  expect(viewer.textContent).toContain('HTML Document');
  act(() =>
    viewer
      .querySelector<HTMLButtonElement>('[aria-label="Close fullscreen"]')!
      .click(),
  );
  expect(document.querySelector('[aria-label="Response document"]')).toBeNull();
});

it('runs just the selected custom task and keeps its regular schedule visible', async () => {
  config.responsibilities.automations.rules = [
    automation('weather', 'Forecast'),
    automation('second', 'Other task'),
  ];
  await render();
  act(() => button('Custom automations').click());
  const run = () => button('Run Now · Forecast');
  expect(run().textContent).toBe('Run Now');
  const pending = deferred<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => pending.promise);
  act(() => run().click());
  expect(run().getAttribute('aria-busy')).toBe('true');
  expect(run().disabled).toBe(true);
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/autonomy/state',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        operation: 'run',
        responsibility: 'automations',
        ruleId: 'weather',
      }),
    }),
  );
  state.actions.manual = {
    ...automationAction('manual', 'weather', 'completed', Date.now()),
    status: 'pending',
    outcome: null,
  };
  await act(async () => pending.resolve(response({ id: 'manual' })));
  expect(container.textContent).toContain(
    'Forecast queued. The regular schedule is unchanged.',
  );
  expect(container.textContent).toContain('At 02:00 Eastern');
  expect(run().disabled).toBe(true);
  act(() => button('Open Other task').click());
  expect(button('Run Now · Other task').disabled).toBe(false);
  act(() => button('Open Forecast').click());
  state.actions.manual.status = 'running';
  await act(async () => button('Refresh').click());
  expect(run().disabled).toBe(true);
  expect(button('Stop action').disabled).toBe(false);
  state.actions.manual.status = 'cancelled';
  await act(async () => button('Refresh').click());
  expect(run().disabled).toBe(false);
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ error: 'Task is on hold.' }, { status: 409 }),
  );
  await act(async () => run().click());
  expect(
    container.querySelector('[aria-label="Forecast"]')!.textContent,
  ).toContain('Task is on hold.');
  expect(run().disabled).toBe(false);
});

it('distinguishes an empty automation list from a saved task awaiting its first run', async () => {
  await render();
  act(() => button('Custom automations').click());
  expect(container.textContent).toContain('No custom automations saved.');
  expect(container.textContent).not.toContain('Awaiting first check');

  config.responsibilities.automations.rules = [
    automation('cleanup', 'Completed pod cleanup'),
  ];
  await act(async () => button('Refresh').click());
  expect(container.textContent).not.toContain('No custom automations saved.');
  expect(container.textContent).toContain('1 saved');
  expect(container.textContent).toContain('No runs yet');
  expect(container.textContent).not.toContain('Succeeded');
});

it('shows only the selected result, starting with failures and keeping the choice on refresh', async () => {
  config.responsibilities.automations.rules = [
    automation('cleanup', 'Completed pod cleanup'),
    automation('weather', 'Morning forecast'),
  ];
  const lastRun = Date.parse('2026-11-15T07:05:00Z');
  state.actions.old = automationAction(
    'old',
    'cleanup',
    'failed',
    lastRun - 86400000,
  );
  state.actions.latest = automationAction(
    'latest',
    'cleanup',
    'completed',
    lastRun,
  );
  state.actions.weather = automationAction(
    'weather',
    'weather',
    'failed',
    lastRun + 1000,
  );
  await render();
  act(() => button('Custom automations').click());
  const weather = container.querySelector(
    '[role="group"][aria-label="Morning forecast"]',
  )!;
  expect(weather.textContent).toContain('Failed');
  expect(weather.textContent).not.toContain('Result for latest.');
  expect(button('Open Morning forecast').getAttribute('aria-pressed')).toBe(
    'true',
  );
  act(() => button('Open Completed pod cleanup').click());
  await act(async () => button('Refresh').click());
  const cleanup = container.querySelector(
    '[role="group"][aria-label="Completed pod cleanup"]',
  )!;
  expect(cleanup.textContent).toContain('Succeeded');
  expect(cleanup.textContent).toContain('Nov 15, 2:05 AM EST');
  expect(cleanup.querySelector('time')?.dateTime).toBe(
    '2026-11-15T07:05:00.000Z',
  );
  expect(cleanup.textContent).toContain('Result for latest.');
  expect(cleanup.textContent).not.toContain('Result for old.');
  expect(container.querySelectorAll('h4')).toHaveLength(1);
  expect(
    button('Open Completed pod cleanup').getAttribute('aria-pressed'),
  ).toBe('true');
  expect(container.textContent).not.toMatch(
    /DIAGNOSTIC|private_tool_name|Awaiting first check/,
  );
});

it.each([
  ['partial', 'Partly completed'],
  ['deferred', 'Blocked'],
  ['uncertain', 'Needs verification'],
] as const)('reports %s without claiming success', async (status, label) => {
  config.responsibilities.automations.rules = [
    automation('cleanup', 'Pod cleanup'),
  ];
  state.actions.cleanup = automationAction(
    'cleanup',
    'cleanup',
    status,
    Date.now(),
  );
  await render();
  act(() => button('Custom automations').click());
  expect(container.textContent).toContain(label);
  expect(container.textContent).not.toContain('Succeeded');
});

it('keeps the last result visible and identifies the automation currently running', async () => {
  config.responsibilities.automations.rules = [
    automation('cleanup', 'Pod cleanup'),
  ];
  const lastRun = Date.parse('2026-11-15T07:05:00Z');
  state.actions.cleanup = automationAction(
    'cleanup',
    'cleanup',
    'completed',
    lastRun,
  );
  state.actions.running = {
    ...automationAction('running', 'cleanup', 'completed', lastRun + 86400000),
    status: 'running',
    outcome: null,
  };
  await render();
  act(() => button('Custom automationsworking').click());
  expect(container.textContent).toContain('Pod cleanup: Check in progress');
  expect(container.textContent).toContain('Succeeded');
  expect(container.querySelector('time')?.dateTime).toBe(
    '2026-11-15T07:05:00.000Z',
  );
  expect(button('Stop action').disabled).toBe(false);
});

it.each([false, true])(
  'opens the recorded attempt and preserves a live reply (streaming=%s)',
  async (streaming) => {
    const completed = {
      ...automationAction('health', 'health', 'completed', 10),
      kind: 'cluster_maintenance' as const,
      responsibility: 'cluster' as const,
    };
    state.actions.health = {
      ...completed,
      runId: 'in-progress',
      status: 'running',
      updatedAt: 20,
    };
    state.runs.push({
      id: 'recorded-run',
      actionId: 'health',
      kind: completed.kind,
      responsibility: 'cluster',
      status: 'completed',
      startedAt: 5,
      completedAt: 10,
      outcome: completed.outcome,
    });
    const conversation = {
      id: 'result-chat',
      name: 'Health check result',
      folderId: null,
      messages: [{ role: 'assistant' as const, content: 'Result for health.' }],
    };
    const liveMessages = [
      ...conversation.messages,
      { role: 'user' as const, content: 'What changed?' },
      { role: 'assistant' as const, content: 'Checking the saved result…' },
    ];
    if (streaming) {
      const store = useConversationStore.getState();
      store.addConversation({ ...conversation, messages: liveMessages });
      store.setStreaming(conversation.id, true);
    }
    await render();
    vi.mocked(fetch).mockResolvedValueOnce(response(conversation));
    await act(async () => button('Discuss in chat').click());
    expect(fetch).toHaveBeenCalledWith(
      '/api/autonomy/discuss',
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ runId: 'recorded-run' }),
      }),
    );
    const store = useConversationStore.getState();
    expect(store.selectedConversationId).toBe(conversation.id);
    expect(store.conversations).toEqual([
      {
        ...conversation,
        messages: streaming ? liveMessages : conversation.messages,
      },
    ]);
    expect(store.streamingConversationIds.has(conversation.id)).toBe(streaming);
    expect(useUISettingsStore.getState().activeView).toBe('chat');
    expect(
      vi
        .mocked(fetch)
        .mock.calls.filter(
          ([url, init]) =>
            url === '/api/autonomy/state' && init?.method === 'POST',
        ),
    ).toEqual([]);
  },
);

it('binds confirmation to the displayed attempt and requires checking again after refresh to a newer run', async () => {
  config.responsibilities.automations.rules = [
    automation('cleanup', 'Pod cleanup'),
  ];
  const task = automationAction('item', 'cleanup', 'uncertain', Date.now());
  task.runId = 'first';
  state.actions.item = task;
  await render();
  act(() => button('Custom automations').click());
  expect(container.textContent).toContain('On hold until verified');
  expect(button('Run Now · Pod cleanup').disabled).toBe(true);
  expect(button('Clear hold').disabled).toBe(true);
  const check = () =>
    container.querySelector<HTMLInputElement>(
      '[role="group"] input[type="checkbox"]',
    )!;
  act(() => check().click());
  expect(button('Clear hold').disabled).toBe(false);
  task.runId = 'second';
  await act(async () => button('Refresh').click());
  expect(button('Clear hold').disabled).toBe(true);
  act(() => check().click());
  await act(async () => button('Clear hold').click());
  expect(fetch).toHaveBeenCalledWith(
    '/api/autonomy/state',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        operation: 'verify',
        id: 'item',
        runId: 'second',
        confirmed: true,
      }),
    }),
  );
  task.verifiedRunId = 'second';
  await act(async () => button('Refresh').click());
  expect(container.textContent).toContain('Reviewed by you');
  expect(container.textContent).not.toContain('Clear hold');
  expect(container.textContent).not.toContain('DIAGNOSTIC');
});

it.each([false, true])(
  'saves, edits and clears feedback for a displayed result (custom=%s)',
  async (custom) => {
    const task = automationAction('item', 'cleanup', 'uncertain', 10);
    if (custom) {
      config.responsibilities.automations.rules = [
        automation('cleanup', 'Pod cleanup'),
      ];
    } else {
      task.kind = 'cluster_maintenance';
      task.responsibility = 'cluster';
    }
    state.actions.item = { ...task, runId: 'first' };
    state.runs.push({
      id: 'first',
      actionId: task.id,
      kind: task.kind,
      responsibility: task.responsibility,
      status: task.status,
      startedAt: 5,
      completedAt: 10,
      outcome: task.outcome,
    });
    const writes: unknown[] = [];
    vi.mocked(fetch).mockImplementation(async (url, options) => {
      if (url === '/api/autonomy/state' && options?.method === 'POST') {
        const data = JSON.parse(String(options.body));
        writes.push(data);
        state.runs[0].feedback = data.feedback ?? undefined;
        return response({});
      }
      return dashboardResponse(url);
    });
    await render();
    if (custom) act(() => button('Custom automations').click());
    expect(button('Discuss in chat')).toBeTruthy();
    act(() => button('Give feedback').click());
    expect(button('Save feedback').disabled).toBe(true);
    expect(container.textContent).toContain('send your feedback to the model');
    expect(container.textContent).toContain(
      'Permissions and holds stay unchanged',
    );
    const field = () =>
      container.querySelector<HTMLTextAreaElement>(
        'textarea[maxlength="300"]',
      )!;
    act(() => {
      container
        .querySelector<HTMLInputElement>('input[value="needs_work"]')!
        .click();
      Object.getOwnPropertyDescriptor(
        HTMLTextAreaElement.prototype,
        'value',
      )!.set!.call(field(), 'Include the time.');
      field().dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => button('Save feedback').click());
    act(() => button('Edit feedback').click());
    expect(field().value).toBe('Include the time.');
    act(() =>
      container
        .querySelector<HTMLInputElement>('input[value="helpful"]')!
        .click(),
    );
    await act(async () => button('Save feedback').click());
    act(() => button('Edit feedback').click());
    await act(async () => button('Clear feedback').click());
    expect(button('Give feedback').getAttribute('aria-expanded')).toBe('false');
    expect(writes).toEqual([
      {
        operation: 'feedback',
        runId: 'first',
        feedback: { rating: 'needs_work', comment: 'Include the time.' },
      },
      {
        operation: 'feedback',
        runId: 'first',
        feedback: { rating: 'helpful', comment: 'Include the time.' },
      },
      { operation: 'feedback', runId: 'first', feedback: null },
    ]);
    if (custom) expect(button('Clear hold').disabled).toBe(true);
  },
);

it('keeps feedback on a failed save and resets the editor when the result changes', async () => {
  const task = automationAction('item', 'cleanup', 'completed', 10);
  state.actions.item = task;
  config.responsibilities.automations.rules = [
    automation('cleanup', 'Pod cleanup'),
  ];
  state.runs.push({
    id: 'first',
    actionId: task.id,
    kind: task.kind,
    responsibility: task.responsibility,
    status: task.status,
    startedAt: 5,
    completedAt: 10,
    outcome: task.outcome,
  });
  await render();
  act(() => button('Custom automations').click());
  act(() => button('Give feedback').click());
  const helpful = () =>
    container.querySelector<HTMLInputElement>('input[value="helpful"]')!;
  act(() => helpful().click());
  vi.mocked(fetch).mockRejectedValueOnce(new Error('offline'));
  await act(async () => button('Save feedback').click());
  expect(helpful().checked).toBe(true);
  state.runs.unshift({ ...state.runs[0], id: 'second', completedAt: 20 });
  await act(async () => button('Refresh').click());
  expect(button('Give feedback').getAttribute('aria-expanded')).toBe('false');
  act(() => button('Give feedback').click());
  expect(helpful().checked).toBe(false);
});

it('lets a personal account review saved tasks before opting in, with no built-in checks', async () => {
  const rule = automation('weather', 'Morning forecast');
  config.responsibilities.automations.rules = [rule];
  const worker = {
    scope: 'personal',
    allowedTools: rule.allowedTools,
    active: false,
    suspended: false,
  };
  vi.mocked(fetch).mockImplementation(async (url) =>
    response(
      String(url).endsWith('/config')
        ? config
        : { ...dashboardState(state), worker },
    ),
  );
  await render();
  expect(container.textContent).toContain('Morning forecast');
  expect(container.textContent).not.toContain('System health');
  expect(container.textContent).not.toContain('Check now');
  expect(button('Run Now · Morning forecast').disabled).toBe(true);
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => button('Enable my automations').click());
  expect(fetch).toHaveBeenCalledWith(
    '/api/autonomy/state',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({
        operation: 'personal',
        enabled: true,
        allowedTools: rule.allowedTools,
        automations: config.responsibilities.automations,
      }),
    }),
  );
  worker.active = true;
  await act(async () => button('Refresh').click());
  expect(button('Run Now · Morning forecast').disabled).toBe(false);
  await act(async () => button('Turn off scheduling').click());
  expect(fetch).toHaveBeenCalledWith(
    '/api/autonomy/state',
    expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ operation: 'personal', enabled: false }),
    }),
  );
});

it.each([
  [
    'uncertain',
    'Execution stopped without a verified result.',
    'Stopped · unverified',
  ],
  [
    'uncertain',
    'The result did not pass validation after the automation attempted a change.',
    'Validation failed',
  ],
  ['failed', 'The request failed.', 'Failed'],
] as const)(
  'keeps a reviewed %s outcome visible for %s',
  async (status, summary, label) => {
    config.responsibilities.automations.rules = [
      automation('success', 'Successful'),
      automation('problem', 'Check me'),
    ];
    state.actions.success = automationAction(
      'success',
      'success',
      'completed',
      200,
    );
    const task = automationAction('item', 'problem', status, 100);
    task.runId = task.verifiedRunId = 'attempt';
    task.outcome = { summary, status, mutationAttempted: true };
    state.actions.item = task;
    await render();
    act(() => button('Custom automations').click());
    const group = container.querySelector('[aria-label="Check me"]')!;
    expect(container.querySelector('h4')?.textContent).toBe('Check me');
    expect(group.textContent).toContain(label);
    expect(group.textContent).toContain('Reviewed by you');
    expect(group.textContent).toContain('Reconcile remote state');
    expect(group.textContent).not.toMatch(/Succeeded|Clear hold/);
  },
);

it('renders the complete report of a custom automation with paragraphs and line breaks', async () => {
  config.responsibilities.automations.rules = [
    automation('report', 'Weekly report'),
  ];
  const task = automationAction('item', 'report', 'completed', 100);
  const detail = 'More detail. '.repeat(100).trimEnd() + '\nFinal finding.';
  const summary = '**First finding.**\n\n' + detail;
  task.outcome = { summary, reportVersion: 1, status: 'completed' };
  state.actions.item = task;
  await render();
  act(() => button('Custom automations').click());
  const group = container.querySelector('[aria-label="Weekly report"]')!;
  const paragraphs = group.querySelectorAll('.prose p');
  expect(paragraphs).toHaveLength(2);
  expect(paragraphs[0].querySelector('strong')?.textContent).toBe(
    'First finding.',
  );
  expect(paragraphs[1].textContent).toBe(detail);
});

it('formats area results with Chat tables, links, math and sanitized inline HTML', async () => {
  const task = automationAction('check', 'cluster', 'completed', 100);
  task.kind = 'cluster_maintenance';
  task.responsibility = 'cluster';
  task.outcome = {
    status: 'completed',
    reportVersion: 1,
    summary: [
      '## Health',
      'See [details](https://example.org/status) and <em onclick="ignored()">notes</em>.',
      '| Check | Result |\n| --- | --- |\n| Jobs | **OK** |',
      'Formula \\(x^2\\)',
      '<script>ignored()</script>',
    ].join('\n\n'),
  };
  state.actions.check = task;
  await render();
  const report = container.querySelector('[data-testid="autonomy-note"]')!;
  expect(report.querySelector('h2')?.textContent).toBe('Health');
  expect(report.querySelector('a')?.getAttribute('rel')).toBe(
    'noopener noreferrer',
  );
  expect(report.querySelector('em')?.textContent).toBe('notes');
  expect(report.querySelector('td strong')?.textContent).toBe('OK');
  expect(report.querySelector('.katex')).not.toBeNull();
  expect(report.querySelector('script, [onclick], iframe')).toBeNull();
});

it('surfaces a failed job inside a completed health report, even in later evidence', async () => {
  const task = automationAction('check', 'cluster', 'completed', 100);
  task.kind = 'cluster_maintenance';
  task.responsibility = 'cluster';
  task.outcome = {
    status: 'completed',
    summary: 'Inspection completed.',
    evidence: ['Ok', 'Ok', 'Ok', 'Job backup failed.'].map((description) => ({
      description,
    })),
  };
  state.actions.check = task;
  await render();
  expect(container.textContent).toContain('Failed job reported');
  expect(container.textContent).not.toContain('Verified');
  task.outcome.evidence = [];
  task.outcome.summary = 'No failed jobs.';
  await act(async () => button('Refresh').click());
  expect(container.textContent).toContain('Health report completed');
  expect(container.textContent).not.toContain('Failed job reported');
});

it('distinguishes elapsed days from a fixed time and only gives a next time for queued work', async () => {
  const fixed = automation('fixed', 'Clock');
  const daily = { ...automation('interval', 'Interval'), dailyTimes: [] };
  const third = {
    ...daily,
    id: 'third',
    title: 'Third',
    intervalSeconds: 259200,
  };
  config.responsibilities.automations.rules = [fixed, daily, third];
  const dueAt = Date.parse('2099-06-10T16:30:00Z');
  state.actions.later = {
    ...automationAction('later', 'interval', 'completed', 2),
    status: 'pending',
    dueAt,
    outcome: null,
  };
  await render();
  act(() => button('Custom automations').click());
  const byName = (name: string) => {
    act(() => button('Open ' + name).click());
    return container.querySelector('[aria-label="' + name + '"]')!.textContent;
  };
  expect(byName('Interval')).toContain('Every 1 day');
  expect(byName('Interval')).toContain('Next run · Jun 10, 12:30 PM EDT');
  expect(byName('Third')).toContain('Every 3 days');
  expect(byName('Third')).not.toContain('Next run');
  expect(byName('Clock')).toContain('At 02:00 Eastern');
  expect(byName('Clock')).not.toContain('Every 1 day');
  expect(byName('Clock')).toContain('No runs yet');
});

it('distinguishes pause scopes, pending changes and a rejected individual pause', async () => {
  config.responsibilities.automations.rules = [
    automation('forecast', 'Forecast'),
  ];
  config.enabled = false;
  await render();
  act(() => button('Custom automations').click());
  expect(button('Resume all automations')).toBeTruthy();
  const group = container.querySelector('[aria-label="Forecast"]')!;
  expect(group.textContent).toContain('Paused globally');
  expect(button('Run Now · Forecast').disabled).toBe(true);
  config.enabled = true;
  config.responsibilities.automations.enabled = false;
  await act(async () => button('Refresh').click());
  expect(group.textContent).toContain('Paused by category');
  expect(button('Run Now · Forecast').disabled).toBe(true);
  expect(button('Resume Custom automations category')).toBeTruthy();
  const hold = deferred<Response>();
  vi.mocked(fetch).mockImplementationOnce(() => hold.promise);
  act(() => button('Pause task Forecast').click());
  expect(button('Pause task Forecast').getAttribute('aria-busy')).toBe('true');
  expect(button('Resume Custom automations category').disabled).toBe(true);
  await act(async () =>
    hold.resolve(Response.json({ error: 'Could not pause.' }, { status: 409 })),
  );
  expect(group.textContent).toContain('Change unconfirmed');
  expect(group.textContent).toContain('Paused by category');
  expect(button('Pause task Forecast').disabled).toBe(false);
  config.responsibilities.automations.enabled = true;
  config.responsibilities.automations.rules[0].enabled = false;
  await act(async () => button('Refresh').click());
  expect(group.textContent).toContain('Paused individually');
  expect(button('Run Now · Forecast').disabled).toBe(true);
  expect(button('Resume task Forecast')).toBeTruthy();
});

it('keeps the exact schedule through an edit and preserves the draft after a failed save', async () => {
  const original = {
    ...automation('weather', 'Forecast'),
    weekdays: [6, 1],
    months: [12, 1],
    intervalSeconds: 3611,
    catchUpMinutes: 29,
  };
  config.responsibilities.automations.rules = [original];
  await render();
  act(() => button('Custom automations').click());
  act(() => button('Edit Forecast').click());
  expect(button('Run Now · Forecast').disabled).toBe(true);
  const title = container.querySelector<HTMLInputElement>(
    'input[name="title"]',
  )!;
  act(() => {
    Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      'value',
    )!.set!.call(title, 'New name');
    title.dispatchEvent(new Event('input', { bubbles: true }));
  });
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({ error: 'Stale edit.' }, { status: 409 }),
  );
  await act(async () => button('Save changes').click());
  const options = vi.mocked(fetch).mock.calls.at(-1)![1]!;
  expect(options.method).toBe('PUT');
  expect(JSON.parse(String(options.body))).toEqual({
    type: 'update_automation',
    original,
    rule: { ...original, title: 'New name' },
  });
  expect(title.value).toBe('New name');
  expect(container.textContent).toContain('Stale edit');
  act(() => button('Cancel edit').click());
  expect(document.activeElement).toBe(button('Edit Forecast'));
  expect(container.contains(title)).toBe(false);
});

it('loads evidence on demand and handles an unavailable history without changing the run', async () => {
  config.responsibilities.automations.rules = [
    automation('weather', 'Forecast'),
  ];
  state.actions.forecast = automationAction(
    'forecast',
    'weather',
    'uncertain',
    1,
  );
  await render();
  act(() => button('Custom automations').click());
  const details = Array.from(container.querySelectorAll('details')).find(
    (el) =>
      el.querySelector('summary')?.textContent === 'Run history and evidence',
  )!;
  expect(fetch).toHaveBeenCalledTimes(2);
  vi.mocked(fetch).mockResolvedValueOnce(Response.json({}, { status: 503 }));
  await act(async () => {
    details.open = true;
    details.dispatchEvent(new Event('toggle'));
  });
  expect(details.textContent).toContain('Run history unavailable');
  vi.mocked(fetch).mockResolvedValueOnce(
    Response.json({
      results: [
        {
          runId: 'old',
          status: 'uncertain',
          summary: 'Stopped.',
          validationFailed: true,
          verified: true,
          mutationAttempted: true,
          evidence: [],
        },
      ],
    }),
  );
  await act(async () => button('Try again').click());
  expect(details.textContent).toContain('Validation failed');
  expect(details.textContent).toContain('Reviewed by you');
  expect(details.textContent).toContain('Reconcile remote state');
  expect(details.textContent).toContain('Recorded evidenceUnavailable');
  expect(details.textContent).toContain('Time unavailable');
  expect(fetch).toHaveBeenLastCalledWith(
    '/api/autonomy/state?history=automations&ruleId=weather',
    expect.objectContaining({ cache: 'no-store' }),
  );
});
