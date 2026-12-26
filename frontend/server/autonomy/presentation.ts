import {
  isRunFeedback,
  outcomeNote,
  shortText,
} from '@/utils/app/autonomyPresentation';

import type {
  AutonomyAction,
  AutonomyState,
  AutonomyRun,
  AutonomyView,
} from '@/types/autonomy';

import { createHash } from 'node:crypto';

const areas = [
  'calendar',
  'lighting',
  'cluster',
  'evolution',
  'automations',
] as const;

/** Match scheduling.needs_reconciliation, even after a run ages out of history. */
export function needsVerification(item: AutonomyAction): boolean {
  return (
    item.kind === 'automation' &&
    !(item.runId && item.verifiedRunId === item.runId) &&
    (item.status === 'uncertain' ||
      (item.status === 'failed' && item.outcome?.mutationAttempted === true))
  );
}

/** The dashboard receives current work and short public notes, never stored
 * runs, notes, briefings, raw evidence, observed state or repeated history. */
export function dashboardState(
  state: AutonomyState,
  now = Date.now(),
  savedRules?: ReadonlySet<string>,
): AutonomyView {
  const actions: AutonomyView['actions'] = {};
  // Retrying or cancelling an action changes updatedAt. Keep its last result
  // tied to the completed attempt instead of presenting that change as a run.
  const latestRuns = new Map<string, AutonomyRun>();
  for (const run of state.runs) {
    if (
      run.outcome &&
      run.completedAt !== null &&
      run.completedAt > (latestRuns.get(run.actionId)?.completedAt ?? -1)
    )
      latestRuns.set(run.actionId, run);
  }
  const lastRunAt = (item: AutonomyAction) =>
    latestRuns.get(item.id)?.completedAt ?? item.updatedAt;
  const visible = Object.values(state.actions).filter(
    (item) =>
      areas.includes(item.responsibility as (typeof areas)[number]) &&
      (item.kind !== 'automation' ||
        !savedRules ||
        savedRules.has(String(item.payload.ruleId)) ||
        item.status === 'running' ||
        item.status === 'pending'),
  );
  const running = visible.filter((item) => item.status === 'running');
  const queued = visible.filter(
    (item) => item.status === 'pending' && item.dueAt <= now,
  );
  const add = (item: AutonomyAction, showFeedback = false) => {
    if (Object.hasOwn(actions, item.id)) return;
    const latest = latestRuns.get(item.id);
    const outcome = latest?.outcome ?? item.outcome;
    actions[item.id] = {
      id: item.id,
      kind: item.kind,
      responsibility: item.responsibility,
      status: item.status,
      dueAt: item.dueAt,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
      ...(latest ? { runId: latest.id } : {}),
      ...(showFeedback && isRunFeedback(latest?.feedback)
        ? { feedback: latest.feedback }
        : {}),
      ...(needsVerification(item) && item.runId
        ? { verificationRunId: item.runId }
        : {}),
      ...(item.runId && item.verifiedRunId === item.runId
        ? { verified: true }
        : {}),
      ...(outcome && (latest || item.kind === 'automation')
        ? { lastRunAt: lastRunAt(item) }
        : {}),
      attempts: item.attempts,
      cancelledByUser: item.cancelledByUser,
      payload:
        item.kind === 'automation'
          ? {
              ruleId: item.payload.ruleId,
              title: shortText(
                String(item.payload.title || 'Automation'),
                10,
                80,
              ),
            }
          : {},
      outcome: outcome
        ? {
            status: outcome.status,
            summary: outcomeNote(outcome),
            reportVersion: 1,
          }
        : null,
    };
  };
  // Keep the most recent result for each saved task. Removed rules can
  // otherwise displace a weekly check from the bounded dashboard.
  const latestRules = new Map<string, AutonomyAction>();
  for (const item of visible) {
    const id = String(item.payload.ruleId);
    if (
      item.kind !== 'automation' ||
      !item.outcome ||
      (savedRules && !savedRules.has(id))
    )
      continue;
    const current = latestRules.get(id);
    if (!current || lastRunAt(item) > lastRunAt(current))
      latestRules.set(id, item);
  }
  Array.from(latestRules.values())
    .sort((a, b) => lastRunAt(b) - lastRunAt(a))
    .slice(0, 50)
    .forEach((item) => add(item, true));
  for (const area of areas) {
    const latest = visible
      .filter((item) => item.responsibility === area && item.outcome)
      .sort((a, b) => lastRunAt(b) - lastRunAt(a))[0];
    if (latest && area !== 'automations') add(latest, true);
    // Keep every running action stoppable, plus a bounded sample of queued work.
    running
      .filter((item) => item.responsibility === area)
      .forEach((item) => add(item));
    queued
      .filter((item) => item.responsibility === area)
      .sort((a, b) => a.dueAt - b.dueAt)
      .slice(0, 3)
      .forEach((item) => add(item));
  }
  // Compare only the result the person can read. A later timestamp, new
  // receipt or regenerated run ID should never be a reason to interrupt them.
  const alerts = (state.chatAlerts ?? [])
    .filter((alert) => !savedRules || savedRules.has(alert.ruleId))
    .map(({ ruleId, seen }) => {
      const item = latestRules.get(ruleId);
      const result = item && actions[item.id]?.outcome;
      if (!result) return { ruleId, changed: false };
      const revision = createHash('sha256')
        .update(JSON.stringify([result.status, result.summary]))
        .digest('hex');
      return { ruleId, changed: seen !== revision, revision };
    });
  const proposals: AutonomyView['proposals'] = {};
  // Older decisions may retain only an ID, status and timestamp.
  const ideas = Object.values(state.proposals)
    .filter(
      (idea) =>
        typeof idea?.title === 'string' &&
        typeof idea.benefit === 'string' &&
        typeof idea.id === 'string' &&
        !!idea.id &&
        Number.isFinite(idea.updatedAt),
    )
    .map(({ id, title, benefit, status, updatedAt }) => ({
      id,
      title: shortText(title, 10, 80),
      benefit: shortText(benefit, 35, 240),
      status,
      updatedAt,
    }));
  const keyFor = (idea: AutonomyView['proposals'][string]) =>
    JSON.stringify([idea.title, idea.benefit]).toLowerCase();
  const seen = new Set(
    ideas.filter((idea) => idea.status !== 'proposed').map(keyFor),
  );
  for (const idea of ideas
    .filter((idea) => idea.status === 'proposed')
    .sort((a, b) => b.updatedAt - a.updatedAt)) {
    const key = keyFor(idea);
    if (seen.has(key)) continue;
    seen.add(key);
    proposals[idea.id] = idea;
    if (Object.keys(proposals).length >= 30) break;
  }
  return {
    version: 2,
    ...(alerts.length ? { alerts } : {}),
    actions,
    proposals,
    runningCount: running.length,
    queuedCount: queued.length,
  };
}
