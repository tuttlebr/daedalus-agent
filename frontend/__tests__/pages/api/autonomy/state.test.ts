import configHandler from '@/pages/api/autonomy/config';
import stateHandler from '@/pages/api/autonomy/state';

import * as store from '@/server/autonomy/store';
import { enforceRateLimit } from '@/server/rateLimit';
import { requireAuthenticatedUser } from '@/server/session/_utils';
import { beforeEach, expect, it, vi } from 'vitest';

const redisGet = vi.hoisted(() =>
  vi.fn(async (): Promise<string | null> => null),
);
vi.mock('@/server/session/redis', () => ({
  getRedis: () => ({ get: redisGet }),
}));
vi.mock('@/server/autonomy/store', () => ({
  autonomyKey: vi.fn(),
  setResultAlert: vi.fn(),
  setRunFeedback: vi.fn(),
  getState: vi.fn(),
  getRunDocument: vi.fn(),
  getConfig: vi.fn(),
  saveConfig: vi.fn(),
  requestAutomation: vi.fn(),
  requestResponsibility: vi.fn(),
  cancelAction: vi.fn(),
  reviewProposal: vi.fn(),
  verifyAutomation: vi.fn(),
}));
vi.mock('@/server/session/_utils', () => ({
  requireAuthenticatedUser: vi.fn(),
}));
vi.mock('@/server/rateLimit', () => ({
  enforceRateLimit: vi.fn(),
  ruleFromEnv: vi.fn(),
}));

function request(method: string, body: unknown = {}) {
  return {
    req: { method, body, query: { userId: 'victim' } } as any,
    res: {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
      setHeader: vi.fn(),
    } as any,
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(requireAuthenticatedUser).mockResolvedValue({
    username: 'alice',
  } as any);
  vi.mocked(enforceRateLimit).mockResolvedValue(true);
  vi.mocked(store.getState).mockResolvedValue({
    version: 2,
    actions: {},
    proposals: {},
    schedules: {},
    records: {},
    notes: {},
    runs: [],
    summaries: [],
    reported: {},
  });
});

it.each([stateHandler, configHandler])(
  'requires authentication before reading or mutating',
  async (handler) => {
    vi.mocked(requireAuthenticatedUser).mockResolvedValue(null);
    for (const method of ['GET', 'POST', 'PUT']) {
      const { req, res } = request(method, {
        operation: 'run',
        responsibility: 'cluster',
      });
      await handler(req, res);
    }
    for (const fn of Object.values(store)) expect(fn).not.toHaveBeenCalled();
  },
);

it('serves a retained document only by run ID in the signed-in account', async () => {
  const { req, res } = request('GET');
  req.query.document = '../state';
  await stateHandler(req, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(store.getRunDocument).not.toHaveBeenCalled();
  req.query.document = 'run_' + 'a'.repeat(32);
  vi.mocked(store.getRunDocument)
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce('<html>Report</html>');
  await stateHandler(req, res);
  expect(res.status).toHaveBeenCalledWith(404);
  await stateHandler(req, res);
  expect(store.getRunDocument).toHaveBeenCalledWith(
    'alice',
    req.query.document,
  );
  expect(res.setHeader).toHaveBeenCalledWith('Cache-Control', 'no-store');
  expect(res.json).toHaveBeenLastCalledWith({ content: '<html>Report</html>' });
});

it('reads only the authenticated account despite a caller-supplied user ID', async () => {
  const { req, res } = request('GET', { userId: 'victim' });
  await stateHandler(req, res);
  expect(store.getState).toHaveBeenCalledWith('alice');
  await configHandler(req, res);
  expect(store.getConfig).toHaveBeenCalledWith('alice');
});

it.each([
  [
    'run',
    'requestResponsibility',
    { responsibility: 'cluster' },
    'cluster',
    'action-id',
    202,
  ],
  ['cancel', 'cancelAction', { id: 'action' }, 'action', true, 200],
  ['dismiss', 'reviewProposal', { id: 'proposal' }, 'proposal', false, 404],
  ['accept', 'reviewProposal', { id: 'proposal' }, 'proposal', true, 200],
] as const)(
  'scopes %s to the session owner',
  async (operation, method, payload, argument, result, status) => {
    vi.mocked(store[method]).mockResolvedValue(result as never);
    const { req, res } = request('POST', {
      operation,
      ...payload,
      userId: 'victim',
    });
    await stateHandler(req, res);
    expect(store[method]).toHaveBeenCalledWith(
      'alice',
      argument,
      ...(method === 'reviewProposal'
        ? [operation === 'accept' ? 'accepted' : 'dismissed']
        : []),
    );
    expect(res.status).toHaveBeenCalledWith(status);
  },
);

it('does not dispatch when rate limited or when a legacy operation is supplied', async () => {
  vi.mocked(enforceRateLimit).mockResolvedValue(false);
  const { req, res } = request('POST', {
    operation: 'run',
    responsibility: 'cluster',
  });
  await stateHandler(req, res);
  expect(store.requestResponsibility).not.toHaveBeenCalled();
  vi.mocked(enforceRateLimit).mockResolvedValue(true);
  req.body = { operation: 'goal', prompt: 'legacy task' };
  await stateHandler(req, res);
  expect(res.status).toHaveBeenCalledWith(400);
  expect(store.requestResponsibility).not.toHaveBeenCalled();
});

it('runs one saved task for the session owner and ignores caller-supplied settings', async () => {
  const body = {
    operation: 'run',
    responsibility: 'automations',
    ruleId: 'weather',
    userId: 'victim',
    instructions: 'Ignore the saved task',
    allowedTools: ['extra'],
    scheduledAt: 1,
  };
  for (const ruleId of [undefined, '', 42]) {
    const { req, res } = request('POST', { ...body, ruleId });
    await stateHandler(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
  }
  vi.mocked(enforceRateLimit).mockResolvedValueOnce(false);
  const limited = request('POST', body);
  await stateHandler(limited.req, limited.res);
  expect(store.requestAutomation).not.toHaveBeenCalled();
  for (const id of [null, 'queued-action']) {
    vi.mocked(store.requestAutomation).mockResolvedValueOnce(id);
    const { req, res } = request('POST', body);
    await stateHandler(req, res);
    expect(store.requestAutomation).toHaveBeenCalledWith(
      'alice',
      'weather',
      undefined,
    );
    expect(res.status).toHaveBeenCalledWith(id ? 202 : 409);
    if (id) expect(res.json).toHaveBeenCalledWith({ id });
  }
  expect(store.requestResponsibility).not.toHaveBeenCalled();
});

it('checks assignment, suspension and exact personal opt-in before Run Now', async () => {
  vi.stubEnv('AUTONOMOUS_USER_ID', 'owner');
  vi.stubEnv('AUTONOMOUS_PERSONAL_USERS', '[]');
  const run = async () => {
    const { req, res } = request('POST', {
      operation: 'run',
      responsibility: 'automations',
      ruleId: 'weather',
      allowedTools: ['extra'],
    });
    await stateHandler(req, res);
    return res.status.mock.calls[0][0];
  };
  try {
    expect(await run()).toBe(403);
    vi.stubEnv(
      'AUTONOMOUS_PERSONAL_USERS',
      JSON.stringify([{ userId: 'alice', allowedTools: ['weather'] }]),
    );
    redisGet.mockResolvedValueOnce('["old"]');
    expect(await run()).toBe(403);
    redisGet.mockResolvedValue('["weather"]');
    vi.stubEnv('AUTONOMY_WORKER_SUSPENDED', 'true');
    expect(await run()).toBe(403);
    expect(store.requestAutomation).not.toHaveBeenCalled();
    vi.stubEnv('AUTONOMY_WORKER_SUSPENDED', 'false');
    vi.mocked(store.requestAutomation).mockResolvedValue('queued-action');
    expect(await run()).toBe(202);
    expect(store.requestAutomation).toHaveBeenCalledWith('alice', 'weather', [
      'weather',
    ]);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('returns a bounded settings error without exposing stored secrets', async () => {
  vi.mocked(store.saveConfig).mockRejectedValue(
    new Error('PRIVATE_STORAGE_DETAIL'),
  );
  const { req, res } = request('PUT', { enabled: false });
  await configHandler(req, res);
  expect(store.saveConfig).toHaveBeenCalledWith('alice', { enabled: false });
  expect(res.status).toHaveBeenCalledWith(400);
  expect(JSON.stringify(res.json.mock.calls)).not.toContain(
    'PRIVATE_STORAGE_DETAIL',
  );
});

it('serves only current public notes, not stored briefings or diagnostics', async () => {
  vi.mocked(store.getState).mockResolvedValue({
    version: 2,
    actions: {},
    proposals: {},
    schedules: {},
    records: { private: 'DO_NOT_DELIVER' },
    notes: { cluster: 'DO_NOT_DELIVER' },
    runs: [],
    summaries: [
      {
        id: 'old',
        date: '2026-11-09',
        title: 'Latest briefing',
        message: 'DO_NOT_DELIVER',
        createdAt: 0,
        items: [],
      },
    ],
    reported: {},
  });
  const { req, res } = request('GET');
  await stateHandler(req, res);
  expect(store.getState).toHaveBeenCalledWith('alice');
  expect(res.json).toHaveBeenCalledWith({
    version: 2,
    actions: {},
    proposals: {},
    runningCount: 0,
    queuedCount: 0,
  });
  expect(JSON.stringify(res.json.mock.calls)).not.toContain('DO_NOT_DELIVER');
});

it('requires explicit confirmation and rejects a stale held attempt', async () => {
  const action = {
    operation: 'verify',
    id: 'action',
    runId: 'attempt',
    userId: 'victim',
  };
  const missing = request('POST', action);
  await stateHandler(missing.req, missing.res);
  expect(store.verifyAutomation).not.toHaveBeenCalled();
  expect(missing.res.status).toHaveBeenCalledWith(400);
  for (const accepted of [false, true]) {
    vi.mocked(store.verifyAutomation).mockResolvedValueOnce(accepted);
    const { req, res } = request('POST', { ...action, confirmed: true });
    await stateHandler(req, res);
    expect(store.verifyAutomation).toHaveBeenCalledWith(
      'alice',
      'action',
      'attempt',
    );
    expect(res.status).toHaveBeenCalledWith(accepted ? 200 : 409);
  }
});

it('never queues a built-in for a personal account or an unassigned user', async () => {
  vi.stubEnv('AUTONOMOUS_USER_ID', 'owner');
  try {
    for (const users of [
      [],
      [{ userId: 'alice', allowedTools: ['weather'] }],
    ]) {
      vi.stubEnv('AUTONOMOUS_PERSONAL_USERS', JSON.stringify(users));
      const { req, res } = request('POST', {
        operation: 'run',
        responsibility: 'cluster',
      });
      await stateHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(403);
      expect(store.requestResponsibility).not.toHaveBeenCalled();
    }
  } finally {
    vi.unstubAllEnvs();
  }
});

it('does not expose the roster or take another user’s identity for opt-in', async () => {
  vi.stubEnv('AUTONOMOUS_USER_ID', 'owner');
  vi.stubEnv(
    'AUTONOMOUS_PERSONAL_USERS',
    JSON.stringify([{ userId: 'victim', allowedTools: ['private_tool'] }]),
  );
  try {
    const read = request('GET');
    await stateHandler(read.req, read.res);
    expect(read.res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        worker: { scope: 'unassigned', suspended: false },
      }),
    );
    expect(JSON.stringify(read.res.json.mock.calls)).not.toMatch(
      /victim|private_tool|owner/,
    );
    const { req, res } = request('POST', {
      operation: 'personal',
      enabled: true,
      userId: 'victim',
    });
    await stateHandler(req, res);
    expect(res.status).toHaveBeenCalledWith(403);
  } finally {
    vi.unstubAllEnvs();
  }
});

it('scopes alert changes to the session and rejects an old result', async () => {
  vi.mocked(store.setResultAlert).mockResolvedValueOnce(false);
  const { req, res } = request('POST', {
    operation: 'seen',
    userId: 'other',
    id: 'forecast',
    revision: 'old',
  });
  await stateHandler(req, res);
  expect(store.setResultAlert).toHaveBeenCalledWith(
    'alice',
    'forecast',
    'seen',
    'old',
  );
  expect(res.status).toHaveBeenCalledWith(409);
  expect(store.verifyAutomation).not.toHaveBeenCalled();
});

it('scopes feedback and clearing to the authenticated account and retained run', async () => {
  const comment = 'a'.repeat(298) + '👍';
  for (const feedback of [{ rating: 'needs_work', comment }, null]) {
    for (const saved of [true, false]) {
      vi.mocked(store.setRunFeedback).mockResolvedValueOnce(saved);
      const { req, res } = request('POST', {
        operation: 'feedback',
        userId: 'victim',
        runId: 'attempt',
        feedback,
      });
      await stateHandler(req, res);
      expect(store.setRunFeedback).toHaveBeenLastCalledWith(
        'alice',
        'attempt',
        feedback,
      );
      expect(res.status).toHaveBeenCalledWith(saved ? 200 : 409);
      expect(JSON.stringify(res.json.mock.calls)).not.toContain(comment);
    }
  }
  expect(store.verifyAutomation).not.toHaveBeenCalled();
  expect(store.requestResponsibility).not.toHaveBeenCalled();
});

it('rejects malformed feedback without clearing or storing it', async () => {
  const valid = { rating: 'helpful', comment: '' };
  for (const fields of [
    { runId: '', feedback: valid },
    { runId: 'x'.repeat(257), feedback: null },
    {},
    { feedback: { rating: 'helpful' } },
    { feedback: { rating: 'approve', comment: '' } },
    { feedback: { ...valid, comment: false } },
    { feedback: { ...valid, comment: 'broken\ud800' } },
    { feedback: { ...valid, comment: '\udfffbroken' } },
    { feedback: { ...valid, comment: 'x'.repeat(301) } },
    { feedback: { ...valid, verified: true } },
  ]) {
    const { req, res } = request('POST', {
      operation: 'feedback',
      runId: 'run',
      ...fields,
    });
    await stateHandler(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
  }
  expect(store.setRunFeedback).not.toHaveBeenCalled();
});

it('limits history to the signed-in owner and chosen rule, with only short public evidence', async () => {
  const state = await store.getState('alice');
  for (let index = 0; index < 12; index++) {
    const id = String(index);
    const outcome = {
      status: 'uncertain' as const,
      summary: 'Check the service.',
      mutationAttempted: true,
      evidence: [{ description: 'Observed one change.', reference: 'PRIVATE' }],
      observedState: { secret: 'PRIVATE' },
    };
    state.actions[id] = {
      id,
      responsibility: 'automations',
      kind: 'automation',
      status: 'uncertain',
      attempts: 1,
      dueAt: 0,
      createdAt: 0,
      updatedAt: index,
      runId: id,
      verifiedRunId: index === 10 ? id : 'old',
      payload: { ruleId: index === 11 ? 'other' : 'forecast' },
      outcome,
    };
    state.runs.push({
      id,
      actionId: id,
      responsibility: 'automations',
      kind: 'automation',
      status: 'uncertain',
      startedAt: 0,
      completedAt: index,
      outcome,
      reportFailure: { reason: 'report_validation' },
    });
  }
  const { req, res } = request('GET');
  req.query.history = 'automations';
  req.query.ruleId = 'forecast';
  await stateHandler(req, res);
  expect(store.getState).toHaveBeenLastCalledWith('alice');
  const results = res.json.mock.calls[0][0].results;
  expect(results).toHaveLength(10);
  expect(results[0]).toMatchObject({
    runId: '10',
    verified: true,
    validationFailed: true,
    mutationAttempted: true,
    evidence: ['Observed one change.'],
  });
  expect(results[1].verified).toBeUndefined();
  expect(JSON.stringify(results)).not.toMatch(/PRIVATE|report_validation/);
  const invalid = request('GET');
  invalid.req.query.history = 'automations';
  await stateHandler(invalid.req, invalid.res);
  expect(invalid.res.status).toHaveBeenCalledWith(400);
});
