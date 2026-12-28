import { isRunFeedback } from '@/utils/app/autonomyPresentation';
import { publishSyncEvent } from '@/utils/sync/publish';

import type {
  AutomationRule,
  AutonomyConfig,
  AutonomyState,
  Responsibility,
  RunFeedback,
  TaskKind,
} from '@/types/autonomy';

import { applyConfigPatch, defaultConfig } from './config';
import { applyAutomationPlan } from './planning';
import { dashboardState, needsVerification } from './presentation';

import { updateJsonAtomically } from '@/server/atomicJson';
import { getRedis } from '@/server/session/redis';
import { createHash, randomUUID } from 'node:crypto';

export function autonomyKey(userId: string, name: string): string {
  return `autonomy:${userId}:charter:${name}`;
}
export function emptyState(): AutonomyState {
  return {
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
}
async function notify(userId: string) {
  await publishSyncEvent(userId, {
    type: 'autonomy_status',
    timestamp: Date.now(),
    data: { charter: true },
  });
}
export async function getConfig(userId: string): Promise<AutonomyConfig> {
  const raw = await getRedis().get(autonomyKey(userId, 'config'));
  return raw
    ? applyConfigPatch(defaultConfig(), JSON.parse(raw))
    : defaultConfig();
}
export async function saveConfig(
  userId: string,
  patch: unknown,
): Promise<AutonomyConfig> {
  const config = await updateJsonAtomically<AutonomyConfig>(
    autonomyKey(userId, 'config'),
    (current) =>
      applyConfigPatch(applyConfigPatch(defaultConfig(), current || {}), patch),
  );
  await notify(userId);
  return config!;
}
export async function saveAutomationPlan(
  userId: string,
  plan: unknown,
): Promise<AutonomyConfig> {
  const config = await updateJsonAtomically<AutonomyConfig>(
    autonomyKey(userId, 'config'),
    (current) =>
      applyAutomationPlan(
        applyConfigPatch(defaultConfig(), current || {}),
        plan,
      ),
  );
  await notify(userId);
  return config!;
}
export async function getState(userId: string): Promise<AutonomyState> {
  const raw = await getRedis().get(autonomyKey(userId, 'state'));
  if (!raw) return emptyState();
  const state = JSON.parse(raw) as AutonomyState;
  if (
    state.version !== 2 ||
    !state.actions ||
    !Array.isArray(state.runs) ||
    !Array.isArray(state.summaries)
  )
    throw new Error('Invalid charter state');
  return state;
}
// The run is the authorization and retention boundary. Never resolve a
// document key supplied by a caller or expose unvalidated tool receipts.
export async function getRunDocument(userId: string, runId: string) {
  const state = await getState(userId);
  const run = state.runs.find((item) => item.id === runId);
  if (
    run?.kind !== 'automation' ||
    run.completedAt == null ||
    !run.documentDigest ||
    !run.outcome ||
    !['completed', 'partial'].includes(run.outcome.status)
  )
    return null;
  const content = await getRedis().get(
    autonomyKey(userId, 'document:' + run.id),
  );
  if (
    !content ||
    createHash('sha256').update(content).digest('hex') !== run.documentDigest
  )
    return null;
  return content;
}

const kinds: Record<Exclude<Responsibility, 'automations'>, TaskKind> = {
  calendar: 'calendar_discovery',
  lighting: 'sports_discovery',
  cluster: 'cluster_maintenance',
  evolution: 'evolution',
};

function queueCheck(
  state: AutonomyState,
  config: AutonomyConfig,
  kind: TaskKind,
  responsibility: Responsibility,
  payload: Record<string, unknown>,
  timestamp: number,
): string {
  const active = Object.values(state.actions).filter((item) =>
    ['pending', 'running'].includes(item.status),
  );
  const existing = active.find(
    (item) => item.kind === kind && item.payload.ruleId === payload.ruleId,
  );
  if (existing) return existing.id;
  if (active.length >= config.maxPendingActions)
    throw new Error('Pending action capacity reached');
  const id = `${kind}:${createHash('sha256')
    .update(`${kind}:${randomUUID()}`)
    .digest('hex')
    .slice(0, 32)}`;
  state.actions[id] = {
    id,
    kind,
    responsibility,
    status: 'pending',
    dueAt: timestamp,
    createdAt: timestamp,
    updatedAt: timestamp,
    attempts: 0,
    payload,
    outcome: null,
  };
  return id;
}

// Match the worker's revision(AutomationRule.model_dump()). Pydantic trims
// Unicode whitespace. Python's JSON encoder escapes each non-ASCII code unit.
export function automationRevision(rule: AutomationRule): string {
  const whitespace = /^\p{White_Space}+|\p{White_Space}+$/gu;
  const normalized = {
    ...rule,
    title: rule.title.replace(whitespace, ''),
    instructions: rule.instructions.replace(whitespace, ''),
  };
  const json = JSON.stringify(normalized, Object.keys(rule).sort()).replace(
    /[\u007f-\uffff]/g,
    (unit) => '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'),
  );
  return createHash('sha256').update(json).digest('hex').slice(0, 32);
}

/** Only the scheduler advances the rule's clock. A manual check gets its
 * own action and the same saved revision, holds and queue limits. */
export async function requestAutomation(
  userId: string,
  ruleId: string,
  allowedTools?: string[],
): Promise<string | null> {
  let id = '';
  const updated = await updateJsonAtomically<AutonomyState>(
    autonomyKey(userId, 'state'),
    async (current) => {
      const state = current ?? emptyState();
      const config = await getConfig(userId);
      const area = config.responsibilities.automations;
      const rule = area.rules.find((item) => item.id === ruleId);
      if (
        !config.enabled ||
        !area.enabled ||
        !rule?.enabled ||
        (allowedTools &&
          rule.allowedTools.some((tool) => !allowedTools.includes(tool))) ||
        Object.values(state.actions).some(
          (item) => needsVerification(item) && item.payload.ruleId === ruleId,
        )
      )
        return null;
      const now = Date.now();
      id = queueCheck(
        state,
        config,
        'automation',
        'automations',
        {
          ruleId,
          title: rule.title,
          ruleRevision: automationRevision(rule),
          scheduledAt: now,
          manual: true,
        },
        now,
      );
      return state;
    },
  );
  if (!updated) return null;
  await notify(userId);
  return id;
}

export async function requestResponsibility(
  userId: string,
  responsibility: unknown,
): Promise<string> {
  if (
    typeof responsibility !== 'string' ||
    !Object.hasOwn(kinds, responsibility)
  )
    throw new Error('Select an existing responsibility');
  const name = responsibility as Exclude<Responsibility, 'automations'>;
  const config = await getConfig(userId);
  if (!config.enabled || !config.responsibilities[name].enabled)
    throw new Error('Resume this responsibility before running it');
  const kind = kinds[name];
  const timestamp = Date.now();
  const local = new Intl.DateTimeFormat('en-US', {
    timeZone: config.timezone,
    weekday: 'short',
    month: 'numeric',
  }).formatToParts(timestamp);
  const day = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'].indexOf(
    local.find((part) => part.type === 'weekday')!.value,
  );
  const month = Number(local.find((part) => part.type === 'month')!.value);
  const checks = [
    {
      settings: config.responsibilities[name],
      ruleId: undefined as string | undefined,
    },
    ...(name === 'lighting'
      ? config.responsibilities.lighting.rules.map((rule) => ({
          settings: rule,
          ruleId: rule.id,
        }))
      : []),
  ].filter(
    ({ settings }) =>
      settings.enabled &&
      settings.weekdays.includes(day) &&
      settings.months.includes(month),
  );
  if (!checks.length) throw new Error('Outside the configured days and months');
  let selectedId = '';
  await updateJsonAtomically<AutonomyState>(
    autonomyKey(userId, 'state'),
    (current) => {
      const state = current || emptyState();
      for (const { ruleId } of checks) {
        selectedId = queueCheck(
          state,
          config,
          kind,
          name,
          ruleId ? { ruleId } : {},
          timestamp,
        );
      }
      return state;
    },
  );
  await notify(userId);
  return selectedId;
}
// These preferences affect only the in-app notice. Never edit a task, its
// acknowledgement of remote effects, or a user's permission to run work.
export async function setResultAlert(
  userId: string,
  ruleId: string,
  operation: 'watch' | 'unwatch' | 'seen',
  revision?: string,
) {
  const updated = await updateJsonAtomically<AutonomyState>(
    autonomyKey(userId, 'state'),
    async (current) => {
      const state = current ?? emptyState();
      const config = await getConfig(userId);
      const rules = new Set(
        config.responsibilities.automations.rules.map((rule) => rule.id),
      );
      if (!rules.has(ruleId)) return null;
      const prior = state.chatAlerts?.find((alert) => alert.ruleId === ruleId);
      if (operation === 'watch' && prior) return state;
      if (operation === 'seen' && !prior) return null;
      state.chatAlerts = (state.chatAlerts ?? []).filter(
        (alert) => rules.has(alert.ruleId) && alert.ruleId !== ruleId,
      );
      if (operation !== 'unwatch') {
        const entry = { ruleId, seen: undefined as string | undefined };
        state.chatAlerts.push(entry);
        const result = dashboardState(state, Date.now(), rules).alerts!.find(
          (alert) => alert.ruleId === ruleId,
        )!;
        if (operation === 'seen' && (!revision || result.revision !== revision))
          return null;
        entry.seen = result.revision;
      }
      return state;
    },
  );
  if (!updated) return false;
  await notify(userId);
  return true;
}

/** Keep feedback with its exact result. It expires when the worker trims that run. */
export async function setRunFeedback(
  userId: string,
  runId: string,
  feedback: RunFeedback | null,
): Promise<boolean> {
  if (feedback !== null && !isRunFeedback(feedback)) return false;
  const updated = await updateJsonAtomically<AutonomyState>(
    autonomyKey(userId, 'state'),
    (state) => {
      const run = state?.runs.find((item) => item.id === runId);
      if (
        !run?.outcome ||
        !Number.isFinite(run.completedAt) ||
        run.status === 'running'
      )
        return null;
      if (feedback === null) delete run.feedback;
      else
        run.feedback = {
          rating: feedback.rating,
          comment: feedback.comment.trim(),
        };
      return state;
    },
  );
  if (!updated) return false;
  await notify(userId);
  return true;
}

/** Acknowledge one specific attempt. Never dispatch or enable work here. */
export async function verifyAutomation(
  userId: string,
  actionId: string,
  runId: string,
): Promise<boolean> {
  const result = await updateJsonAtomically<AutonomyState>(
    autonomyKey(userId, 'state'),
    (state) => {
      const item = state?.actions[actionId];
      if (
        !state ||
        !item ||
        !runId ||
        item.runId !== runId ||
        !needsVerification(item)
      )
        return null;
      const ruleId = item.payload.ruleId;
      if (
        typeof ruleId !== 'string' ||
        !ruleId ||
        Object.values(state.actions).some(
          (other) =>
            other.kind === 'automation' &&
            other.id !== actionId &&
            other.payload.ruleId === ruleId &&
            (other.updatedAt >= item.updatedAt ||
              ['pending', 'running'].includes(other.status)),
        )
      )
        return null;
      const now = Date.now();
      item.verifiedRunId = runId;
      item.verifiedAt = now;
      // Mark the current window consumed, including any missed daily slot.
      state.schedules['automation:' + ruleId] = now;
      return state;
    },
  );
  if (!result) return false;
  await notify(userId);
  return true;
}

export async function cancelAction(
  userId: string,
  actionId: string,
): Promise<boolean> {
  let found = false;
  await updateJsonAtomically<AutonomyState>(
    autonomyKey(userId, 'state'),
    async (current) => {
      const item = current?.actions[actionId];
      if (!current || !item || !['pending', 'running'].includes(item.status))
        return null;
      found = true;
      if (item.status === 'running' && item.runId) {
        await getRedis().set(
          autonomyKey(userId, `cancel:${item.runId}`),
          '1',
          'EX',
          7200,
        );
      }
      let records = { ...current.records };
      if (
        item.kind === 'calendar_event' &&
        typeof item.payload.sourceKey === 'string'
      ) {
        records = {
          ...records,
          [item.payload.sourceKey]: {
            ...(Object.hasOwn(records, item.payload.sourceKey)
              ? (records[item.payload.sourceKey] as Record<string, unknown>)
              : {}),
            dismissed: true,
            updatedAt: Date.now(),
          },
        };
      }
      return {
        ...current,
        records,
        actions: {
          ...current.actions,
          [actionId]: {
            ...item,
            // Keep dispatched work running until the worker records whether
            // remote effects occurred; cancellation is not proof of no effect.
            status: item.status === 'running' ? 'running' : 'cancelled',
            cancelledByUser: true,
            updatedAt: Date.now(),
          },
        },
      };
    },
  );
  if (found) await notify(userId);
  return found;
}
export async function reviewProposal(
  userId: string,
  proposalId: string,
  status: 'accepted' | 'dismissed',
): Promise<boolean> {
  const updated = await updateJsonAtomically<AutonomyState>(
    autonomyKey(userId, 'state'),
    (current) => {
      if (!current || !Object.hasOwn(current.proposals, proposalId))
        return null;
      const proposal = current.proposals[proposalId];
      if (!proposal) return null;
      return {
        ...current,
        proposals: {
          ...current.proposals,
          [proposalId]: {
            ...proposal,
            status,
            updatedAt: Date.now(),
          },
        },
      };
    },
  );
  if (!updated) return false;
  await notify(userId);
  return true;
}
