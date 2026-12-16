import type { AutonomyAction, Outcome } from '@/types/autonomy';

import attention from '@/pages/api/autonomy/attention';

import { applyConfigPatch, defaultConfig } from '@/server/autonomy/config';
import { getConfig, getState } from '@/server/autonomy/store';
import { requireAuthenticatedUser } from '@/server/session/_utils';
import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/server/session/_utils', () => ({
  requireAuthenticatedUser: vi.fn(),
}));
vi.mock('@/server/autonomy/store', () => ({
  getConfig: vi.fn(),
  getState: vi.fn(),
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireAuthenticatedUser).mockResolvedValue({
    username: 'alice',
  } as any);
  vi.mocked(getConfig).mockResolvedValue(defaultConfig());
});

async function request(method = 'GET') {
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn(),
    setHeader: vi.fn(),
  };
  await attention({ method, query: { userId: 'bob' } } as any, res as any);
  return res;
}

it('counts saved rules once, including paused rules, without returning private details', async () => {
  const ids = ['uncertain', 'paused', 'reviewed', 'failed-read', 'completed'];
  const config = applyConfigPatch(defaultConfig(), {
    responsibilities: {
      automations: {
        rules: ids.map((id) => ({
          id,
          enabled: id !== 'paused',
          title: 'Private task',
          instructions: 'Private instructions',
          allowedTools: ['nws_weather_tool'],
        })),
      },
    },
  });
  vi.mocked(getConfig).mockResolvedValue(config);
  function result(
    ruleId: string,
    status: Outcome['status'],
    mutationAttempted = false,
  ): AutonomyAction {
    return {
      id: ruleId,
      runId: 'private-run',
      payload: { ruleId },
      kind: 'automation',
      responsibility: 'automations',
      dueAt: 0,
      createdAt: 0,
      updatedAt: 0,
      attempts: 1,
      status,
      outcome: { status, mutationAttempted, summary: 'Private summary' },
    };
  }
  vi.mocked(getState).mockResolvedValue({
    version: 2,
    actions: {
      first: result('uncertain', 'uncertain'),
      duplicate: result('uncertain', 'uncertain'),
      paused: result('paused', 'failed', true),
      reviewed: {
        ...result('reviewed', 'uncertain'),
        verifiedRunId: 'private-run',
      },
      failed: result('failed-read', 'failed'),
      completed: result('completed', 'completed', true),
      removed: result('removed', 'uncertain'),
      builtin: { ...result('completed', 'uncertain'), kind: 'calendar_event' },
    },
    proposals: {},
    schedules: {},
    records: {},
    notes: {},
    runs: [],
    summaries: [],
    reported: {},
  });
  const res = await request();
  expect(getConfig).toHaveBeenCalledWith('alice');
  expect(getState).toHaveBeenCalledWith('alice');
  expect(res.status).toHaveBeenCalledWith(200);
  expect(res.setHeader).toHaveBeenCalledWith(
    'Cache-Control',
    'private, no-store',
  );
  expect(res.json.mock.calls).toEqual([[{ count: 2 }]]);
});

it('skips loading private run history when the account has no saved rules', async () => {
  expect((await request()).json).toHaveBeenCalledWith({ count: 0 });
  expect(getState).not.toHaveBeenCalled();
});

it('requires a signed-in GET before reading anything', async () => {
  vi.mocked(requireAuthenticatedUser).mockResolvedValueOnce(null);
  expect((await request()).json).not.toHaveBeenCalled();
  const res = await request('POST');
  expect(res.status).toHaveBeenCalledWith(405);
  expect(res.setHeader).toHaveBeenCalledWith('Allow', 'GET');
  expect(getConfig).not.toHaveBeenCalled();
  expect(getState).not.toHaveBeenCalled();
});

it('hides storage errors and distinguishes an unavailable check from a zero count', async () => {
  vi.mocked(getConfig).mockRejectedValueOnce(new Error('Private diagnostics'));
  const res = await request();
  expect(res.status).toHaveBeenCalledWith(503);
  expect(JSON.stringify(res.json.mock.calls)).not.toContain('Private');
});

it('reports only counts for changed results, excluding holds and removed tasks', async () => {
  const config = applyConfigPatch(defaultConfig(), {
    responsibilities: {
      automations: {
        rules: ['rain', 'held'].map((id) => ({
          id,
          title: 'Forecast',
          instructions: 'Forecast',
          allowedTools: ['weather'],
        })),
      },
    },
  });
  vi.mocked(getConfig).mockResolvedValue(config);
  const actions = Object.fromEntries(
    ['rain', 'held', 'removed'].map((id): [string, AutonomyAction] => {
      const status = id === 'held' ? 'uncertain' : 'completed';
      return [
        id,
        {
          id,
          kind: 'automation',
          responsibility: 'automations',
          payload: { ruleId: id },
          updatedAt: 1,
          dueAt: 1,
          createdAt: 1,
          attempts: 1,
          status,
          outcome: { summary: 'private', status },
        },
      ];
    }),
  );
  vi.mocked(getState).mockResolvedValue({
    version: 2,
    actions,
    schedules: {},
    records: {},
    notes: {},
    proposals: {},
    runs: [],
    summaries: [],
    reported: {},
    chatAlerts: Object.keys(actions).map((ruleId) => ({ ruleId })),
  });
  const res = await request();
  expect(res.json.mock.calls).toEqual([[{ count: 1, changes: 1 }]]);
});
