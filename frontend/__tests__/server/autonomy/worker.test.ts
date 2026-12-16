// @vitest-environment node
import { defaultConfig } from '@/server/autonomy/config';
import {
  setPersonalScheduling,
  workerPolicy,
  workerStatus,
} from '@/server/autonomy/worker';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const redis = vi.hoisted(() => ({
  get: vi.fn(),
  del: vi.fn(),
  eval: vi.fn(),
  publish: vi.fn(),
}));
vi.mock('@/server/session/redis', () => ({ getRedis: () => redis }));
vi.mock('@/utils/sync/publish', () => ({ publishSyncEvent: redis.publish }));

const policy = {
  scope: 'personal' as const,
  allowedTools: ['weather', 'clock'],
  suspended: false,
};
const optIn = {
  enabled: true,
  allowedTools: policy.allowedTools,
  automations: defaultConfig().responsibilities.automations,
};
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv('AUTONOMOUS_USER_ID', 'owner');
  vi.stubEnv(
    'AUTONOMOUS_PERSONAL_USERS',
    JSON.stringify([{ userId: 'alex', allowedTools: policy.allowedTools }]),
  );
  vi.stubEnv('AUTONOMY_WORKER_SUSPENDED', 'false');
});
afterEach(() => vi.unstubAllEnvs());

it('reports only the session account and accepts the exact tool set in either order', async () => {
  expect(workerPolicy('alex')).toEqual(policy);
  expect(workerPolicy('owner')).toEqual({ scope: 'primary', suspended: false });
  expect(workerPolicy('other')).toEqual({
    scope: 'unassigned',
    suspended: false,
  });
  for (const raw of [
    null,
    'bad',
    '{}',
    '["weather"]',
    '["clock","weather","extra"]',
  ]) {
    redis.get.mockResolvedValueOnce(raw);
    expect(await workerStatus('alex', policy)).toEqual({
      ...policy,
      active: false,
      ...(raw ? { previousOptIn: true } : {}),
    });
  }
  redis.get.mockResolvedValueOnce('["clock","weather"]');
  expect(await workerStatus('alex', policy)).toEqual({
    ...policy,
    active: true,
  });
  expect(redis.get).toHaveBeenLastCalledWith('autonomy:alex:charter:personal');
});

it('refuses stale permissions, rules or a concurrent edit and still permits revocation during suspension', async () => {
  redis.get.mockResolvedValue(JSON.stringify(defaultConfig()));
  const suspended = { ...policy, suspended: true };
  expect(await setPersonalScheduling('alex', suspended, optIn)).toBe(false);
  expect(
    await setPersonalScheduling('alex', policy, {
      ...optIn,
      allowedTools: ['weather'],
    }),
  ).toBe(false);
  expect(
    await setPersonalScheduling('alex', policy, {
      ...optIn,
      automations: { rules: [], enabled: false },
    }),
  ).toBe(false);
  expect(redis.eval).not.toHaveBeenCalled();
  redis.eval.mockResolvedValueOnce(0);
  expect(await setPersonalScheduling('alex', policy, optIn)).toBe(false);
  expect(redis.publish).not.toHaveBeenCalled();
  expect(
    await setPersonalScheduling('alex', suspended, { enabled: false }),
  ).toBe(true);
  expect(redis.del).toHaveBeenCalledWith('autonomy:alex:charter:personal');
  expect(redis.publish).toHaveBeenCalledTimes(1);
});

it('can opt in before the first task without creating a schedule', async () => {
  redis.get.mockResolvedValueOnce(null);
  redis.eval.mockResolvedValueOnce(1);
  expect(await setPersonalScheduling('alex', policy, optIn)).toBe(true);
  expect(redis.eval).toHaveBeenCalledWith(
    expect.any(String),
    2,
    'autonomy:alex:charter:config',
    'autonomy:alex:charter:personal',
    '',
    '["weather","clock"]',
  );
});

it('can clear prior permission even after the deployment removes an account', async () => {
  const unassigned = workerPolicy('other');
  redis.get.mockResolvedValueOnce('["old_tool"]');
  expect(await workerStatus('other', unassigned)).toEqual({
    ...unassigned,
    previousOptIn: true,
  });
  expect(await setPersonalScheduling('other', unassigned, optIn)).toBe(false);
  expect(
    await setPersonalScheduling('other', unassigned, { enabled: false }),
  ).toBe(true);
  expect(redis.del).toHaveBeenCalledWith('autonomy:other:charter:personal');
});
