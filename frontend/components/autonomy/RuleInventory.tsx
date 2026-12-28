'use client';

import {
  IconAlertTriangle,
  IconCircleCheck,
  IconClock,
  IconPlayerPlay,
  IconSettings,
  IconSearch,
} from '@tabler/icons-react';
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

import { WebsiteSignIn } from '@/components/chat/WebsiteSignIn';

import { buttonClass } from './AutonomyJson';
import { RuleEditor, describeWindow } from './RuleEditor';
import { RunHistory, timestamp } from './RunHistory';
import { RunSummary } from './RunSummary';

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
  const [filter, setFilter] = useState('');
  const activities = props.config.responsibilities[props.area].rules
    .map((rule) => ruleActivity(rule, actions))
    .sort((a, b) => a.priority - b.priority);
  // Keep the reader on the same task when a background refresh reorders runs.
  const [selection, setSelection] = useState(activities[0]?.rule.id);
  const searchable = activities.length > 5;
  const matches = activities.filter(
    ({ rule }) =>
      !searchable ||
      rule.title.toLowerCase().includes(filter.toLowerCase().trim()),
  );
  const selected =
    matches.find(({ rule }) => rule.id === selection) ?? matches[0];
  if (selected && !activities.some(({ rule }) => rule.id === selection))
    setSelection(selected.rule.id);
  if (!activities.length) return null;
  return (
    <div
      className={
        activities.length > 1
          ? 'grid min-w-0 gap-5 lg:grid-cols-[minmax(12rem,25%)_minmax(0,1fr)] lg:gap-8'
          : 'min-w-0'
      }
    >
      {activities.length > 1 && (
        <nav aria-label="Saved tasks" className="min-w-0 space-y-2">
          {searchable && (
            <label className="flex items-center gap-2 rounded-xl bg-control px-3 text-secondary">
              <IconSearch size={16} aria-hidden />
              <input
                type="search"
                value={filter}
                onChange={(event) => setFilter(event.target.value)}
                className="min-h-touch-min w-full min-w-0 bg-transparent text-sm text-primary"
                placeholder="Find a task"
                aria-label="Find a task"
              />
            </label>
          )}
          {!matches.length ? (
            <p role="status" className="py-2 text-sm text-secondary">
              No matching tasks.
            </p>
          ) : (
            <>
              <select
                aria-label="Choose a task"
                value={selected.rule.id}
                onChange={(event) => setSelection(event.target.value)}
                className="h-11 w-full min-w-0 rounded-xl border border-separator bg-panel px-3 text-sm lg:hidden"
              >
                {matches.map(({ rule, hold, running, latest }) => (
                  <option key={rule.id} value={rule.id}>
                    {rule.title}
                    {hold
                      ? ' · On hold'
                      : running
                      ? ' · In progress'
                      : !rule.enabled
                      ? ' · Paused'
                      : latest?.outcome
                      ? ' · ' + runLabel(props.area, latest.outcome, latest)
                      : ''}
                  </option>
                ))}
              </select>
              <div className="hidden max-h-[65vh] space-y-1 overflow-y-auto lg:block">
                {matches.map(
                  ({ rule, hold, running, queued, latest, priority }) => (
                    <button
                      key={rule.id}
                      type="button"
                      aria-label={'Open ' + rule.title}
                      aria-pressed={selected.rule.id === rule.id}
                      onClick={() => setSelection(rule.id)}
                      className={`block w-full rounded-xl px-3 py-3 text-left text-sm focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus ${
                        selected.rule.id === rule.id
                          ? 'bg-fill/[0.08]'
                          : 'hover:bg-fill/[0.04]'
                      }`}
                    >
                      <span className="block break-words font-medium">
                        {rule.title}
                      </span>
                      <span className="mt-1 flex items-center gap-1.5 text-xs text-secondary">
                        {priority < 2 ? (
                          <IconAlertTriangle size={14} aria-hidden />
                        ) : priority === 4 && !queued && rule.enabled ? (
                          <IconCircleCheck size={14} aria-hidden />
                        ) : (
                          <IconClock size={14} aria-hidden />
                        )}
                        {hold
                          ? 'On hold'
                          : running
                          ? 'In progress'
                          : !rule.enabled
                          ? 'Paused'
                          : queued
                          ? 'Queued'
                          : latest?.outcome
                          ? runLabel(props.area, latest.outcome, latest)
                          : 'No runs yet'}
                      </span>
                    </button>
                  ),
                )}
              </div>
            </>
          )}
        </nav>
      )}
      {selected && <RuleCard key={selected.rule.id} {...props} {...selected} />}
    </div>
  );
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
      className="min-w-0 space-y-5 text-sm"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1 basis-52">
          <h4 className="break-words text-xl font-semibold tracking-tight">
            {rule.title}
          </h4>
          <p className="mt-1 flex items-start gap-1.5 text-sm text-secondary">
            <IconClock size={16} className="mt-0.5 shrink-0" aria-hidden />
            {scheduleLabel(rule)}
          </p>
          {(paused || hold) && (
            <p className="mt-1 font-medium">
              {paused}
              {hold && (paused ? ' · ' : '')}
              {hold && 'On hold until verified'}
            </p>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {custom && (
            <button
              type="button"
              className="inline-flex min-h-touch-min items-center gap-2 rounded-xl bg-action px-4 py-2 font-medium text-on-action hover:bg-action-hover disabled:opacity-50"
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
              <IconPlayerPlay size={16} aria-hidden />
              {pending === runKey ? 'Queueing…' : 'Run Now'}
            </button>
          )}
          {custom && rule.allowedTools.includes('browser_tool') && (
            <WebsiteSignIn
              automationId={rule.id}
              disabled={busy || !!editing || !!paused || !!hold || !!running}
            />
          )}
        </div>
      </div>
      <div className="space-y-3 border-t border-separator pt-4">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-secondary">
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
                {lastAt != null &&
                Number.isFinite(new Date(lastAt).getTime()) ? (
                  <time dateTime={new Date(lastAt).toISOString()}>
                    {timestamp(lastAt)}
                  </time>
                ) : (
                  'Unavailable'
                )}
              </span>
              {custom && latest.verified && <span>Reviewed by you</span>}
            </>
          ) : (
            <span>{running ? 'No previous result' : 'No runs yet'}</span>
          )}
        </div>
        {summary ? (
          <RunSummary summary={summary} documentRunId={latest?.documentRunId} />
        ) : (
          <p className="whitespace-pre-wrap leading-relaxed text-secondary">
            {rule.instructions}
          </p>
        )}
      </div>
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
      {resultControls(latest)}
      <div className="flex flex-wrap items-start justify-between gap-x-6 border-t border-separator pt-2">
        <RunHistory
          area={area}
          ruleId={rule.id}
          revision={latest?.runId + ':' + latest?.verified + ':' + lastAt}
        />
        <details
          className="min-w-0 text-sm open:w-full"
          onToggle={(event) => setInstructionsOpen(event.currentTarget.open)}
        >
          <summary className="min-h-touch-min cursor-pointer rounded-lg py-2 font-medium focus-visible:ring-2 focus-visible:ring-focus">
            <IconSettings size={16} aria-hidden className="mr-1 inline" /> Task
            settings
          </summary>
          <div className="space-y-3 rounded-xl bg-fill/[0.035] p-4">
            <p className="whitespace-pre-wrap">
              {rule.instructions || 'Instructions unavailable'}
            </p>
            {queued && !paused && !hold && (
              <p>
                Next run ·{' '}
                {queued.dueAt <= Date.now()
                  ? 'Queued'
                  : timestamp(queued.dueAt)}
              </p>
            )}
            <p>
              {describeWindow(rule.weekdays, rule.months)} · America/Detroit
            </p>
            {custom && instructionsOpen && (
              <p>Allowed tools · {rule.allowedTools.join(', ')}</p>
            )}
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
            <div className="flex flex-wrap items-start gap-2">
              <button
                className={buttonClass}
                disabled={busy || !!editing}
                aria-busy={pending === pauseKey}
                aria-label={`${rule.enabled ? 'Pause' : 'Resume'} task ${
                  rule.title
                }`}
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
                submit={
                  pending === editKey ? 'Saving changes…' : 'Save changes'
                }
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
          </div>
        </details>
      </div>
      {failed && (
        <p className="font-medium">Change unconfirmed. {failure.message}</p>
      )}
    </div>
  );
}
