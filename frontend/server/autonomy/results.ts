import {
  outcomeNote,
  reportsFailedJob,
  shortText,
} from '@/utils/app/autonomyPresentation';

import type {
  AutonomyAction,
  AutonomyRun,
  AutonomyState,
  Outcome,
  Responsibility,
  RunDetail,
  RunFacts,
} from '@/types/autonomy';

export function runFacts(
  outcome: Outcome,
  action?: AutonomyAction,
  run?: AutonomyRun,
): RunFacts {
  const id = run?.id ?? action?.runId;
  return {
    ...(run?.kind === 'automation' &&
    run.documentDigest &&
    run.completedAt != null
      ? { documentRunId: run.id }
      : {}),
    ...(id && action?.verifiedRunId === id ? { verified: true } : {}),
    ...(typeof outcome.mutationAttempted === 'boolean'
      ? { mutationAttempted: outcome.mutationAttempted }
      : {}),
    ...(run?.reportFailure &&
    ['report_validation', 'summary_format'].includes(run.reportFailure.reason)
      ? { validationFailed: true }
      : {}),
    ...((run?.responsibility ?? action?.responsibility) === 'cluster' &&
    (reportsFailedJob(outcome.summary) ||
      outcome.evidence?.some((item) => reportsFailedJob(item?.description)))
      ? { failedJob: true }
      : {}),
  };
}

// Apply the same evidence boundary as Discuss in chat. References, tool
// responses, report diagnostics and observed state never cross it.
export function evidenceNotes(outcome: Outcome, prioritizeFailure = false) {
  const items = (outcome.evidence ?? []).filter(
    (item) => typeof item?.description === 'string' && item.description.trim(),
  );
  if (prioritizeFailure)
    items.sort(
      (a, b) =>
        Number(reportsFailedJob(b.description)) -
        Number(reportsFailedJob(a.description)),
    );
  return items.slice(0, 3).map((item) => shortText(item.description, 35, 220));
}

export function publicResult(
  outcome: Outcome,
  action?: AutonomyAction,
  run?: AutonomyRun,
) {
  const facts = runFacts(outcome, action, run);
  const step = outcome.recommendations?.[0];
  return {
    ...facts,
    status: outcome.status,
    summary: outcomeNote(outcome),
    evidence: evidenceNotes(outcome, facts.failedJob),
    ...(typeof step === 'string' && step.trim()
      ? { nextStep: shortText(step, 35, 220) }
      : {}),
  };
}

export function runHistory(
  state: AutonomyState,
  area: Responsibility,
  ruleId?: string,
): RunDetail[] {
  const matches = (action?: AutonomyAction) =>
    !ruleId ||
    (action?.responsibility === area && action.payload.ruleId === ruleId);
  const runs = state.runs
    .filter(
      (run): run is AutonomyRun & { outcome: Outcome; completedAt: number } =>
        run.responsibility === area &&
        !!run.outcome &&
        Number.isFinite(run.completedAt) &&
        matches(state.actions[run.actionId]),
    )
    .sort((a, b) => b.completedAt - a.completedAt)
    .slice(0, 10);
  const results: RunDetail[] = runs.map((run) => ({
    ...publicResult(run.outcome, state.actions[run.actionId], run),
    runId: run.id,
    completedAt: run.completedAt,
  }));
  // An action can outlive its run. Use its public note without inventing
  // a completion time or an ID for a discussion that can no longer open.
  const last = Object.values(state.actions)
    .filter(
      (action) =>
        action.responsibility === area &&
        matches(action) &&
        action.outcome &&
        action.status !== 'running' &&
        action.status !== 'pending',
    )
    .sort((a, b) => b.updatedAt - a.updatedAt)[0];
  if (
    last?.outcome &&
    (!runs.length ||
      (last.updatedAt > runs[0].completedAt &&
        !runs.some((run) =>
          last.runId ? run.id === last.runId : run.actionId === last.id,
        )))
  ) {
    results.unshift(publicResult(last.outcome, last));
  }
  return results.slice(0, 10);
}
