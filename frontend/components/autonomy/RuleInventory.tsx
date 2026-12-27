'use client';

import { IconAlertTriangle } from '@tabler/icons-react';
import { useRef, useState } from 'react';

import {
  outcomeNote,
  reconcile,
  runLabel,
  scheduleLabel,
  uncertainEffect,
} from '@/utils/app/autonomyPresentation';

import type {
  AutomationRule,
  LightingRule,
  AutonomyConfig,
  AutonomyView,
} from '@/types/autonomy';

import { buttonClass } from './AutonomyJson';
import { RuleEditor, describeWindow } from './RuleEditor';
import { RunHistory, timestamp } from './RunHistory';

type Item = AutonomyView['actions'][string];
type Rule = AutomationRule | LightingRule;
type Props = {
  area: 'lighting' | 'automations';
  config: AutonomyConfig;
  state: AutonomyView;
  pending: string;
  failure: { key: string; message: string } | null;
  perform: (
    key: string,
    path: string,
    body: unknown,
    message: string,
    method?: string,
  ) => Promise<boolean>;
  resultControls: (item?: Item) => React.ReactNode;
};

function VerifyResult({ busy, verify }: { busy: boolean; verify: () => void }) {
  const [checked, setChecked] = useState(false);
  return (
    <div className="space-y-2 border-t border-separator pt-2">
      <p>Clearing the hold skips missed runs. It does not undo changes.</p>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={checked}
          disabled={busy}
          onChange={(event) => setChecked(event.target.checked)}
        />
        I checked the affected service and it’s safe to run again.
      </label>
      <button
        className={buttonClass}
        disabled={!checked || busy}
        onClick={verify}
      >
        Clear hold
      </button>
    </div>
  );
}

function ResultAlerts({
  alert,
  busy,
  update,
}: {
  alert?: NonNullable<AutonomyView['alerts']>[number];
  busy: boolean;
  update: (operation: 'watch' | 'unwatch' | 'seen', revision?: string) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-3">
      <label className="flex min-h-touch-min items-center gap-2">
        <input
          type="checkbox"
          checked={!!alert}
          disabled={busy}
          onChange={() => update(alert ? 'unwatch' : 'watch')}
        />
        Notify in Chat<span className="sr-only"> when the result changes</span>
      </label>
      {alert?.changed && (
        <button
          type="button"
          className={buttonClass}
          disabled={busy}
          onClick={() => update('seen', alert.revision)}
        >
          Mark result as seen
        </button>
      )}
    </div>
  );
}

function ruleActivity(rule: Rule, actions: Item[]) {
  const items = actions.filter(
    (item) =>
      item.payload.ruleId === rule.id &&
      item.responsibility ===
        ('dailyTimes' in rule ? 'automations' : 'lighting'),
  );
  const latest = items
    .filter((item) => item.outcome)
    .sort(
      (a, b) => (b.lastRunAt ?? b.updatedAt) - (a.lastRunAt ?? a.updatedAt),
    )[0];
  const hold = items.find((item) => item.held || item.verificationRunId);
  const running = items.find((item) => item.status === 'running');
  const queued = items
    .filter((item) => item.status === 'pending')
    .sort((a, b) => a.dueAt - b.dueAt)[0];
  const uncertain =
    latest?.outcome && uncertainEffect(latest.outcome.status, latest);
  const priority = hold
    ? -1
    : uncertain
    ? 0
    : latest?.outcome?.status === 'failed' || latest?.validationFailed
    ? 1
    : running
    ? 2
    : !latest || latest.outcome?.status !== 'completed'
    ? 3
    : 4;
  return { rule, latest, hold, running, queued, uncertain, priority };
}

export function RuleInventory(props: Props) {
  const actions = Object.values(props.state.actions);
  return props.config.responsibilities[props.area].rules
    .map((rule) => ruleActivity(rule, actions))
    .sort((a, b) => a.priority - b.priority)
    .map((activity) => (
      <RuleCard key={activity.rule.id} {...props} {...activity} />
    ));
}

function RuleCard({
  area,
  config,
  state,
  pending,
  failure,
  perform,
  resultControls,
  rule,
  latest,
  hold,
  running,
  queued,
  uncertain,
}: Props & ReturnType<typeof ruleActivity>) {
  const [editing, setEditing] = useState<Rule | null>(null);
  const [instructionsOpen, setInstructionsOpen] = useState(false);
  const editButton = useRef<HTMLButtonElement>(null);
  const custom = 'dailyTimes' in rule;
  const busy = !!pending;
  const worker = state.worker;
  const personal = worker?.scope === 'personal' ? worker : undefined;
  const paused = !config.enabled
    ? 'Paused globally'
    : !config.responsibilities[area].enabled
    ? 'Paused by category'
    : !rule.enabled
    ? 'Paused individually'
    : worker?.suspended ||
      worker?.scope === 'unassigned' ||
      (personal && !personal.active)
    ? 'Scheduling off'
    : custom &&
      personal &&
      rule.allowedTools.some((tool) => !personal.allowedTools.includes(tool))
    ? 'Tool unavailable'
    : null;
  const outcome = latest?.outcome;
  const summary = outcome?.summary ? outcomeNote(outcome) : '';
  const attention =
    uncertain ||
    hold ||
    latest?.validationFailed ||
    outcome?.status === 'failed';
  const lastAt = latest?.lastRunAt ?? latest?.updatedAt;
  const runKey = 'run:automation:' + rule.id;
  const editKey = 'edit:' + rule.id;
  const pauseKey = 'rule:' + rule.id;
  const removeKey = 'remove:' + rule.id;
  const failed =
    failure &&
    [
      runKey,
      editKey,
      pauseKey,
      removeKey,
      'alert:' + rule.id,
      'verify:' + hold?.verificationRunId,
    ].includes(failure.key);
  function closeEdit() {
    setEditing(null);
    editButton.current?.focus();
  }
  return (
    <div
      role="group"
      aria-label={rule.title}
      className="min-w-0 space-y-2 rounded-xl border border-separator bg-control p-3 text-sm"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="min-w-0 text-base font-semibold">{rule.title}</h4>
        <span className="font-medium">
          {paused || (!hold && 'Enabled')}
          {hold && (paused ? ' · ' : '')}
          {hold && 'On hold until verified'}
        </span>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {running && (
          <strong>
            {running.cancelledByUser ? 'Stopping…' : 'In progress'}
          </strong>
        )}
        {outcome ? (
          <>
            <span className="inline-flex items-center gap-1 font-semibold">
              {attention && (
                <IconAlertTriangle
                  size={17}
                  aria-hidden="true"
                  className="shrink-0"
                />
              )}
              {runLabel(area, outcome, latest)}
            </span>
            <span className="text-secondary">
              Last run ·{' '}
              {lastAt != null && Number.isFinite(new Date(lastAt).getTime()) ? (
                <time dateTime={new Date(lastAt).toISOString()}>
                  {timestamp(lastAt)}
                </time>
              ) : (
                'Unavailable'
              )}
            </span>
            {custom && (
              <span>
                <span className="sr-only">Review · </span>
                {latest.verified
                  ? 'Reviewed by you'
                  : hold
                  ? 'Review needed'
                  : 'No review recorded'}
              </span>
            )}
          </>
        ) : (
          <span>{running ? 'No previous result' : 'Last run · Unknown'}</span>
        )}
      </div>
      <p className="whitespace-pre-wrap break-words leading-relaxed">
        {summary || 'Effect unavailable'}
      </p>
      {(uncertain || hold) && !/reconcile remote state/i.test(summary) && (
        <p className="font-medium">Effect unverified. {reconcile}</p>
      )}
      {hold?.verificationRunId && (
        <VerifyResult
          key={hold.verificationRunId}
          busy={busy}
          verify={() =>
            void perform(
              'verify:' + hold.verificationRunId,
              '/api/autonomy/state',
              {
                operation: 'verify',
                id: hold.id,
                runId: hold.verificationRunId,
                confirmed: true,
              },
              'Hold cleared. The schedule and pause settings are unchanged.',
            )
          }
        />
      )}
      {hold && !hold.verificationRunId && (
        <p>Hold release unavailable for this attempt.</p>
      )}
      {!custom && (
        <p>
          {rule.team} · {rule.scene}
        </p>
      )}
      <div className="flex flex-wrap gap-x-4 gap-y-1">
        <span>
          Next run ·{' '}
          {paused || hold
            ? 'On hold'
            : queued && queued.dueAt <= Date.now()
            ? 'Queued'
            : queued
            ? timestamp(queued.dueAt)
            : 'Unknown (Eastern)'}
        </span>
        <span>{scheduleLabel(rule)}</span>
      </div>
      <div className="flex flex-wrap gap-x-4">
        <details
          className="min-w-0 text-sm"
          onToggle={(event) => setInstructionsOpen(event.currentTarget.open)}
        >
          <summary className="min-h-touch-min cursor-pointer rounded-lg py-2 font-medium focus-visible:ring-2 focus-visible:ring-focus">
            Instructions and schedule
          </summary>
          <p>{rule.instructions || 'Instructions unavailable'}</p>
          <p>{describeWindow(rule.weekdays, rule.months)} · America/Detroit</p>
          {custom && instructionsOpen && (
            <p>Allowed tools · {rule.allowedTools.join(', ')}</p>
          )}
        </details>
        <RunHistory
          area={area}
          ruleId={rule.id}
          revision={latest?.runId + ':' + latest?.verified + ':' + lastAt}
        />
        {custom && (
          <ResultAlerts
            busy={busy}
            alert={state.alerts?.find((alert) => alert.ruleId === rule.id)}
            update={(operation, revision) =>
              void perform(
                'alert:' + rule.id,
                '/api/autonomy/state',
                { operation, id: rule.id, revision },
                operation === 'watch'
                  ? 'Chat will flag changes to this result.'
                  : operation === 'unwatch'
                  ? 'Result notifications off.'
                  : 'Result marked as seen.',
              )
            }
          />
        )}
      </div>
      <div className="flex flex-wrap items-start gap-2">
        {resultControls(latest)}
        {custom && (
          <button
            type="button"
            className={buttonClass}
            disabled={
              busy || !!editing || !!paused || !!hold || !!running || !!queued
            }
            aria-busy={pending === runKey}
            aria-label={'Run Now · ' + rule.title}
            title="Run once without changing the schedule"
            onClick={() =>
              void perform(
                runKey,
                '/api/autonomy/state',
                {
                  operation: 'run',
                  responsibility: 'automations',
                  ruleId: rule.id,
                },
                `${rule.title} queued. The regular schedule is unchanged.`,
              )
            }
          >
            {pending === runKey ? 'Queueing…' : 'Run Now'}
          </button>
        )}
        <button
          className={buttonClass}
          disabled={busy || !!editing}
          aria-busy={pending === pauseKey}
          aria-label={`${rule.enabled ? 'Pause' : 'Resume'} task ${rule.title}`}
          onClick={() =>
            void perform(
              pauseKey,
              '/api/autonomy/plan',
              {
                type: custom ? 'automation_state' : 'rule_state',
                id: rule.id,
                enabled: !rule.enabled,
              },
              `${rule.title} ${
                rule.enabled ? 'paused' : 'enabled'
              }. Other pauses and holds still apply.`,
              'PUT',
            )
          }
        >
          {pending === pauseKey
            ? 'Updating…'
            : rule.enabled
            ? 'Pause task'
            : 'Resume task'}
        </button>
        <button
          ref={editButton}
          className={buttonClass}
          aria-label={'Edit ' + rule.title}
          disabled={busy}
          aria-expanded={!!editing}
          onClick={() => (editing ? closeEdit() : setEditing(rule))}
        >
          Edit
        </button>
        <button
          className={buttonClass}
          disabled={busy || !!editing}
          aria-busy={pending === removeKey}
          aria-label={'Remove ' + rule.title}
          onClick={() => {
            if (
              !window.confirm(
                `Remove “${rule.title}”? This deletes its schedule and cannot be undone. Any changes already made to services will remain.`,
              )
            )
              return;
            void perform(
              removeKey,
              '/api/autonomy/plan',
              {
                type: custom ? 'remove_automation' : 'remove_rule',
                id: rule.id,
              },
              'Automation removed.',
              'PUT',
            );
          }}
        >
          {pending === removeKey ? 'Removing…' : 'Remove'}
        </button>
      </div>
      {editing && (
        <RuleEditor
          rule={editing}
          busy={busy}
          submit={pending === editKey ? 'Saving changes…' : 'Save changes'}
          onCancel={closeEdit}
          onSave={async (edited) => {
            if (
              await perform(
                editKey,
                '/api/autonomy/plan',
                {
                  type: custom ? 'update_automation' : 'update_rule',
                  original: editing,
                  rule: edited,
                },
                'Automation updated.',
                'PUT',
              )
            )
              closeEdit();
          }}
        />
      )}
      {failed && (
        <p className="font-medium">Change unconfirmed. {failure.message}</p>
      )}
    </div>
  );
}
