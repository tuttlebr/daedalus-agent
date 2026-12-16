import { publishSyncEvent } from '@/utils/sync/publish';

import type {
  AutonomyConfig,
  WorkerPolicy,
  WorkerStatus,
} from '@/types/autonomy';

import { applyConfigPatch, defaultConfig } from './config';
import { autonomyKey } from './store';

import { getRedis } from '@/server/session/redis';

// Only the chart or daemon operator assigns accounts. A legacy frontend with
// no worker configuration cannot infer who is running a standalone worker.
export function workerPolicy(userId: string): WorkerPolicy | undefined {
  const primary = process.env.AUTONOMOUS_USER_ID?.trim();
  const raw = process.env.AUTONOMOUS_PERSONAL_USERS;
  if (!primary && !raw) return undefined;
  const suspended = process.env.AUTONOMY_WORKER_SUSPENDED === 'true';
  if (primary === userId) return { scope: 'primary', suspended };
  const accounts = JSON.parse(raw ?? '[]');
  const personal = accounts.find(
    (account: { userId: string }) => account.userId === userId,
  );
  return personal
    ? { scope: 'personal', allowedTools: personal.allowedTools, suspended }
    : { scope: 'unassigned', suspended };
}

function sameTools(value: unknown, tools: string[]) {
  return (
    Array.isArray(value) &&
    value.length === tools.length &&
    tools.every((tool) => value.includes(tool))
  );
}

export async function workerStatus(
  userId: string,
  policy?: WorkerPolicy,
): Promise<WorkerStatus | undefined> {
  if (!policy || policy.scope === 'primary') return policy;
  const raw = await getRedis().get(autonomyKey(userId, 'personal'));
  if (policy.scope !== 'personal')
    return raw ? { ...policy, previousOptIn: true } : policy;
  let active = false;
  if (raw) {
    try {
      active = sameTools(JSON.parse(raw), policy.allowedTools);
    } catch {
      // A corrupt or stale opt-in grants nothing. The owner can replace it.
    }
  }
  return {
    ...policy,
    active,
    ...(raw && !active ? { previousOptIn: true } : {}),
  };
}

// Match the exact Redis snapshot reviewed above, including a missing config.
// A concurrent rule edit requires a new confirmation.
const ACTIVATE = `
local current = redis.call('GET', KEYS[1]) or ''
if current ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[2], ARGV[2])
return 1
`;

export async function setPersonalScheduling(
  userId: string,
  policy: WorkerPolicy | undefined,
  request: {
    enabled: boolean;
    allowedTools?: unknown;
    automations?: AutonomyConfig['responsibilities']['automations'];
  },
): Promise<boolean> {
  const redis = getRedis();
  const key = autonomyKey(userId, 'personal');
  if (request.enabled === false) {
    await redis.del(key);
  } else {
    if (
      request.enabled !== true ||
      policy?.scope !== 'personal' ||
      policy.suspended ||
      !sameTools(request.allowedTools, policy.allowedTools)
    )
      return false;
    const configKey = autonomyKey(userId, 'config');
    const raw = await redis.get(configKey);
    const config = raw
      ? applyConfigPatch(defaultConfig(), JSON.parse(raw))
      : defaultConfig();
    if (
      JSON.stringify(request.automations) !==
      JSON.stringify(config.responsibilities.automations)
    )
      return false;
    if (
      !(await redis.eval(
        ACTIVATE,
        2,
        configKey,
        key,
        raw ?? '',
        JSON.stringify(policy.allowedTools),
      ))
    )
      return false;
  }
  await publishSyncEvent(userId, {
    type: 'autonomy_status',
    timestamp: Date.now(),
    data: { charter: true },
  });
  return true;
}
