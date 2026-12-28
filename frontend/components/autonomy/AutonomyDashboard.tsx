'use client';

import {
  IconPlus,
  IconPlayerPause,
  IconPlayerPlay,
  IconX,
  IconArrowRight,
  IconLoader2,
  IconRefresh,
} from '@tabler/icons-react';
import { useCallback, useEffect, useRef, useState } from 'react';

import { getWebSocketManager } from '@/services/websocket';

import {
  areaLabels as labels,
  runLabel,
  reconcile,
  uncertainEffect,
  outcomeNote,
  shortText,
} from '@/utils/app/autonomyPresentation';
import {
  AutonomyRequestError,
  autonomyResponseError,
} from '@/utils/app/autonomyRequest';
import { persistSelectedConversation } from '@/utils/app/conversation';

import type {
  AutonomyConfig,
  AutonomyView,
  Responsibility,
} from '@/types/autonomy';
import type { Conversation } from '@/types/chat';

import { AutomationComposer, type DraftTarget } from './AutomationComposer';
import { AutonomyJson, buttonClass } from './AutonomyJson';
import { ResultFeedback } from './ResultFeedback';
import { RuleInventory } from './RuleInventory';
import { RunHistory, timestamp } from './RunHistory';
import { RunSummary } from './RunSummary';

import { useConversationStore, useUISettingsStore } from '@/state';

const names: Responsibility[] = [
  'automations',
  'calendar',
  'lighting',
  'cluster',
  'evolution',
];

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const controller = new AbortController();
  const timer = window.setTimeout(() => controller.abort(), 35000);
  try {
    const response = await fetch(path, {
      ...options,
      signal: controller.signal,
    });
    if (!response.ok)
      throw await autonomyResponseError(
        response,
        'The request could not be completed. Your changes have not been confirmed. Try again.',
      );
    return await response.json();
  } finally {
    window.clearTimeout(timer);
  }
}
function Spinner() {
  return (
    <IconLoader2
      size={16}
      aria-hidden="true"
      className="shrink-0 motion-safe:animate-spin"
    />
  );
}
export function AutonomyDashboard() {
  const [config, setConfig] = useState<AutonomyConfig | null>(null);
  const [state, setState] = useState<AutonomyView | null>(null);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pending, setPending] = useState('');
  const [failure, setFailure] = useState<{
    key: string;
    message: string;
  } | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [updatedAt, setUpdatedAt] = useState<number | null>(null);
  const [ideaPage, setIdeaPage] = useState(0);
  const composer = useRef<HTMLDivElement>(null);
  const [composing, setComposing] = useState(false);
  useEffect(() => {
    if (composing) composer.current?.querySelector('textarea')?.focus();
  }, [composing]);
  const [draftTarget, setDraftTarget] = useState<DraftTarget | null>(null);
  const active = useUISettingsStore((s) => s.activeView === 'autonomy');
  const preferredArea = useUISettingsStore((s) => s.autonomyArea);
  const setSelectedArea = useUISettingsStore((s) => s.setAutonomyArea);
  const generation = useRef(0);
  const working = useRef(false);
  const reading = useRef(false);

  const refresh = useCallback(async (manual = false) => {
    if (manual) {
      setRefreshing(true);
      setNotice('');
    }
    const current = ++generation.current;
    reading.current = true;
    try {
      const [settings, activity] = await Promise.all([
        request<AutonomyConfig>('/api/autonomy/config'),
        request<AutonomyView>('/api/autonomy/state'),
      ]);
      if (current !== generation.current) return;
      setConfig(settings);
      setState(activity);
      setUpdatedAt(Date.now());
      setError('');
      if (manual) {
        setNotice('Up to date.');
        setFailure(null);
      }
    } catch {
      if (current === generation.current)
        setError('Updates are unavailable. Showing any last saved activity.');
    } finally {
      if (current === generation.current) reading.current = false;
      if (manual) setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    const update = () => {
      if (
        document.visibilityState === 'visible' &&
        !working.current &&
        !reading.current
      )
        void refresh();
    };
    // Events only invalidate the view. Fetch authoritative data through the
    // authenticated API and retain polling for disconnected clients.
    let pendingUpdate: number | undefined;
    const unsubscribe = getWebSocketManager().on('autonomy_status', () => {
      if (document.visibilityState !== 'visible' || pendingUpdate !== undefined)
        return;
      pendingUpdate = window.setTimeout(() => {
        pendingUpdate = undefined;
        update();
      }, 250);
    });
    update();
    document.addEventListener('visibilitychange', update);
    const timer = window.setInterval(update, 15000);
    return () => {
      unsubscribe();
      window.clearTimeout(pendingUpdate);
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', update);
      generation.current += 1;
      reading.current = false;
    };
  }, [active, refresh]);

  async function perform(
    key: string,
    path: string,
    body: unknown,
    message: string,
    method = 'POST',
  ) {
    if (working.current) return false;
    working.current = true;
    // Invalidate reads started before this mutation; they cannot restore old settings.
    generation.current += 1;
    reading.current = false;
    setPending(key);
    setFailure(null);
    setError('');
    setNotice('');
    try {
      const result = await request<AutonomyConfig>(path, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      if (method === 'PUT') setConfig(result);
      setNotice(message);
      await refresh();
      return true;
    } catch (error) {
      const message =
        error instanceof AutonomyRequestError
          ? error.message
          : 'Your changes have not been confirmed. Refresh to check the saved settings.';
      setFailure({ key, message });
      return false;
    } finally {
      working.current = false;
      setPending('');
    }
  }
  async function openDiscussion(runId: string) {
    if (working.current) return;
    working.current = true;
    setPending('discuss:' + runId);
    setError('');
    try {
      const conversation = await request<Conversation>(
        '/api/autonomy/discuss',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ runId }),
        },
      );
      const store = useConversationStore.getState();
      if (!store.streamingConversationIds.has(conversation.id))
        store.addConversation(conversation);
      store.selectConversation(conversation.id);
      void persistSelectedConversation(conversation.id);
      useUISettingsStore.getState().setActiveView('chat');
    } catch (error) {
      setError(
        error instanceof AutonomyRequestError
          ? error.message
          : 'Could not open this result.',
      );
    } finally {
      setPending('');
      working.current = false;
    }
  }
  const save = (key: string, patch: unknown, message: string) =>
    perform(key, '/api/autonomy/config', patch, message, 'PUT');
  const operate = (key: string, body: unknown, message: string) =>
    perform(key, '/api/autonomy/state', body, message);
  const busy = !!pending;
  const resultControls = (item?: AutonomyView['actions'][string]) => {
    if (!item?.runId) return null;
    const { runId } = item;
    return (
      <div className="flex min-w-0 flex-wrap gap-2" key={runId}>
        <button
          className={buttonClass}
          disabled={busy}
          onClick={() => void openDiscussion(runId)}
        >
          {pending === 'discuss:' + runId ? 'Opening…' : 'Discuss in chat'}
        </button>
        <ResultFeedback
          feedback={item.feedback}
          busy={busy}
          saving={pending === 'feedback:' + runId}
          save={(feedback) =>
            operate(
              'feedback:' + runId,
              { operation: 'feedback', runId, feedback },
              feedback ? 'Feedback saved.' : 'Feedback cleared.',
            )
          }
        />
      </div>
    );
  };
  const actions = Object.values(state?.actions || {}).sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );
  const running = actions.filter((item) => item.status === 'running');
  const queued = actions.filter(
    (item) => item.status === 'pending' && item.dueAt <= Date.now(),
  );
  const proposals = Object.values(state?.proposals || {})
    .filter((item) => item.status === 'proposed')
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .map(({ id, title, benefit }) => ({
      id,
      title: shortText(title, 10, 80),
      benefit: shortText(benefit, 35, 240),
    }));
  const page = Math.min(
    ideaPage,
    Math.max(0, Math.ceil(proposals.length / 3) - 1),
  );
  const worker = state?.worker;
  const personal = worker?.scope === 'personal' ? worker : undefined;
  const areas: Responsibility[] = personal ? ['automations'] : names;
  const selectedArea = personal ? 'automations' : preferredArea;
  const unavailable = worker?.suspended || worker?.scope === 'unassigned';
  const enabledCount = config
    ? areas.filter((name) => config.responsibilities[name].enabled).length
    : 0;

  return (
    <div className="app-page app-workspace h-full overflow-y-auto pb-8 text-dark-text-primary">
      <div className="app-content-rail !max-w-6xl space-y-5 break-words pt-6">
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h1 className="text-2xl font-semibold tracking-tight">Autonomy</h1>
            {config && (
              <div
                aria-label="Autonomy status"
                className="flex flex-wrap items-center gap-2 mt-1 text-xs text-secondary"
              >
                <span
                  aria-hidden
                  className={`h-2 w-2 rounded-full ${
                    config.enabled &&
                    enabledCount &&
                    !unavailable &&
                    (!personal || personal.active)
                      ? 'bg-nvidia-green'
                      : 'bg-fill/30'
                  }`}
                />
                <span>
                  {!state
                    ? 'Activity unavailable'
                    : worker?.suspended
                    ? 'Worker paused'
                    : worker?.scope === 'unassigned'
                    ? 'No worker assigned'
                    : personal && !personal.active
                    ? 'Scheduling off'
                    : !config.enabled || !enabledCount
                    ? 'Autonomy paused'
                    : running.length
                    ? 'Checking…'
                    : 'Active'}
                </span>
                {!!(state?.queuedCount ?? queued.length) && (
                  <span>· {state?.queuedCount ?? queued.length} queued</span>
                )}
                {updatedAt && (
                  <span className="hidden sm:inline">
                    · Updated {timestamp(updatedAt)}
                  </span>
                )}
              </div>
            )}
          </div>
          <div className="flex max-w-full flex-wrap gap-2">
            <button
              className={buttonClass}
              title="Refresh"
              disabled={refreshing || busy}
              aria-busy={refreshing}
              onClick={() => void refresh(true)}
            >
              {refreshing ? (
                <Spinner />
              ) : (
                <IconRefresh size={16} aria-hidden="true" />
              )}
              <span className="sr-only">
                {refreshing ? 'Refreshing…' : 'Refresh'}
              </span>
            </button>
            {config && (
              <button
                className={buttonClass}
                disabled={busy}
                aria-label={
                  config.enabled
                    ? 'Pause all automations'
                    : 'Resume all automations'
                }
                title={
                  config.enabled
                    ? 'Pause all automations'
                    : 'Resume all automations'
                }
                aria-busy={pending === 'toggle'}
                onClick={() =>
                  void save(
                    'toggle',
                    { enabled: !config.enabled },
                    config.enabled
                      ? 'Autonomy paused. Active work is being stopped.'
                      : 'Autonomy resumed.',
                  )
                }
              >
                {pending === 'toggle' ? (
                  <Spinner />
                ) : config.enabled ? (
                  <IconPlayerPause size={16} aria-hidden />
                ) : (
                  <IconPlayerPlay size={16} aria-hidden />
                )}
                <span className="hidden sm:inline">
                  {pending === 'toggle'
                    ? 'Updating…'
                    : config.enabled
                    ? 'Pause all'
                    : 'Resume all'}
                </span>
              </button>
            )}
            {config && (
              <button
                type="button"
                className="inline-flex items-center gap-2 rounded-xl bg-action px-3 py-2 text-sm font-medium text-on-action hover:bg-action-hover focus-visible:ring-2 focus-visible:ring-focus"
                aria-expanded={composing}
                aria-controls="automation-composer"
                onClick={() => setComposing(!composing)}
              >
                {composing ? (
                  <IconX aria-hidden size={17} />
                ) : (
                  <IconPlus aria-hidden size={17} />
                )}
                {composing ? 'Close draft' : 'Add automation'}
              </button>
            )}
          </div>
        </header>
        {(error || failure) && (
          <p
            role="alert"
            className="rounded-xl border border-separator bg-control p-3 text-sm"
          >
            {error || failure?.message}
          </p>
        )}
        <div
          role="status"
          aria-live="polite"
          aria-atomic="true"
          className={notice ? 'text-sm' : 'sr-only'}
        >
          {notice}
        </div>
        {!config && !error && (
          <p role="status" className="flex items-center gap-2">
            <Spinner />
            Loading autonomy…
          </p>
        )}
        {config && (
          <>
            {unavailable && (
              <p className="text-sm text-dark-text-secondary">
                {worker?.suspended
                  ? 'Scheduled work is off for this installation. You can still edit saved tasks.'
                  : 'Your tasks are saved here. Ask the operator to assign a worker to this account before they can run.'}
              </p>
            )}
            {worker?.previousOptIn && (
              <div className="space-y-2 text-sm">
                <p>
                  Your previous scheduling permission is inactive. Remove it to
                  prevent tasks from restarting if the same tools are restored.
                </p>
                <button
                  className={buttonClass}
                  disabled={busy}
                  onClick={() =>
                    void operate(
                      'personal',
                      { operation: 'personal', enabled: false },
                      'Previous permission removed.',
                    )
                  }
                >
                  Remove previous permission
                </button>
              </div>
            )}
            {personal && (
              <section
                aria-label="Personal scheduling"
                className="space-y-2 rounded-2xl border border-separator bg-panel p-4 text-sm"
              >
                <h2 className="font-semibold">Personal scheduling</h2>
                <p>
                  {personal.active
                    ? 'Your enabled custom tasks can run while chat is closed. Turning off scheduling keeps your saved tasks.'
                    : 'Review your saved tasks below. Turning on scheduling lets enabled custom tasks run while chat is closed. Existing pauses still apply.'}
                </p>
                <p className="text-dark-text-secondary">
                  Available tools for your tasks ·{' '}
                  {personal.allowedTools.join(', ')}
                </p>
                <button
                  className={buttonClass}
                  disabled={busy || (!personal.active && personal.suspended)}
                  onClick={() =>
                    void operate(
                      'personal',
                      personal.active
                        ? { operation: 'personal', enabled: false }
                        : {
                            operation: 'personal',
                            enabled: true,
                            allowedTools: personal.allowedTools,
                            automations: config.responsibilities.automations,
                          },
                      personal.active
                        ? 'Personal scheduling turned off.'
                        : 'Personal scheduling enabled. Existing pauses still apply.',
                    )
                  }
                >
                  {personal.active
                    ? 'Turn off scheduling'
                    : 'Enable my automations'}
                </button>
              </section>
            )}
            <div ref={composer} id="automation-composer" hidden={!composing}>
              <AutomationComposer
                onDraftTarget={setDraftTarget}
                lightingPaused={!config.responsibilities.lighting.enabled}
                automationsPaused={!config.responsibilities.automations.enabled}
                busy={busy}
                paused={!config.enabled}
                onApply={(plan) =>
                  perform(
                    'plan',
                    '/api/autonomy/plan',
                    plan,
                    'Automation saved.',
                    'PUT',
                  )
                }
              />
            </div>
            <div className="space-y-4">
              <section aria-labelledby="areas-heading" className="min-w-0">
                <div className="sr-only">
                  <h2 id="areas-heading">Automations</h2>
                </div>
                <select
                  aria-label="Automation category"
                  className="h-11 w-full rounded-xl border border-separator bg-control px-3 text-sm font-medium md:hidden"
                  value={selectedArea}
                  onChange={(event) =>
                    setSelectedArea(event.target.value as Responsibility)
                  }
                >
                  {areas.map((name) => (
                    <option key={name} value={name}>
                      {labels[name]}
                    </option>
                  ))}
                </select>
                <div
                  role="group"
                  aria-label="Areas"
                  className="hidden flex-wrap gap-x-5 border-b border-separator md:flex lg:gap-x-7"
                >
                  {areas.map((name) => (
                    <button
                      key={name}
                      className={`inline-flex min-h-touch-min shrink-0 items-center gap-2 border-b-2 py-3 text-sm font-medium focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus ${
                        selectedArea === name
                          ? 'border-action text-primary'
                          : 'border-transparent text-secondary hover:text-primary'
                      }`}
                      aria-pressed={selectedArea === name}
                      onClick={() => setSelectedArea(name)}
                    >
                      {labels[name]}
                      {running.some((item) => item.responsibility === name) && (
                        <>
                          <Spinner />
                          <span className="sr-only">working</span>
                        </>
                      )}
                    </button>
                  ))}
                </div>
                {areas
                  .filter((name) => name === selectedArea)
                  .map((name) => {
                    const active = actions.filter(
                      (item) =>
                        item.responsibility === name &&
                        (item.status === 'running' ||
                          (item.status === 'pending' &&
                            item.dueAt <= Date.now())),
                    );
                    const latest = actions
                      .filter(
                        (item) =>
                          item.responsibility === name &&
                          item.outcome &&
                          !(
                            name === 'lighting' &&
                            config.responsibilities.lighting.rules.some(
                              (rule) => item.payload.ruleId === rule.id,
                            )
                          ),
                      )
                      .sort(
                        (a, b) =>
                          (b.lastRunAt ?? b.updatedAt) -
                          (a.lastRunAt ?? a.updatedAt),
                      )[0];
                    const enabled =
                      config.enabled && config.responsibilities[name].enabled;
                    const runKey = `run:${name}`;
                    const toggleKey = `toggle:${name}`;
                    return (
                      <article
                        key={name}
                        aria-label={labels[name]}
                        className="min-w-0 space-y-3 pt-2"
                      >
                        <div className="flex flex-wrap items-center gap-x-3 text-xs text-secondary">
                          <span className="mr-auto flex items-center gap-2 font-medium">
                            {name === 'automations' ||
                            (name === 'lighting' &&
                              !latest &&
                              !active.length &&
                              config.responsibilities.lighting.rules.length >
                                0) ? (
                              `${config.responsibilities[name].rules.length} saved`
                            ) : active.some(
                                (item) => item.status === 'running',
                              ) ? (
                              <>
                                <Spinner />
                                Working
                              </>
                            ) : active.length ? (
                              'Queued'
                            ) : latest?.outcome ? (
                              runLabel(name, latest.outcome, latest)
                            ) : !enabled ? (
                              'Paused'
                            ) : (
                              'Awaiting first check'
                            )}
                          </span>
                          <span>
                            {!config.enabled
                              ? 'Paused globally'
                              : !config.responsibilities[name].enabled
                              ? 'Category paused'
                              : unavailable || (personal && !personal.active)
                              ? 'Scheduling off'
                              : null}
                          </span>
                          <button
                            className="inline-flex min-h-touch-min items-center gap-1 hover:text-primary focus-visible:ring-2 focus-visible:ring-focus"
                            disabled={busy}
                            aria-label={`${
                              config.responsibilities[name].enabled
                                ? 'Pause'
                                : 'Resume'
                            } ${labels[name]} category`}
                            aria-busy={pending === toggleKey}
                            onClick={() =>
                              void save(
                                toggleKey,
                                {
                                  responsibilities: {
                                    [name]: {
                                      enabled:
                                        !config.responsibilities[name].enabled,
                                    },
                                  },
                                },
                                `${labels[name]} ${
                                  config.responsibilities[name].enabled
                                    ? 'paused.'
                                    : config.enabled
                                    ? 'resumed.'
                                    : 'enabled. Resume all to start scheduled work.'
                                }`,
                              )
                            }
                          >
                            {pending === toggleKey ? (
                              <Spinner />
                            ) : config.responsibilities[name].enabled ? (
                              <IconPlayerPause size={14} aria-hidden />
                            ) : (
                              <IconPlayerPlay size={14} aria-hidden />
                            )}
                            {pending === toggleKey
                              ? 'Updating…'
                              : config.responsibilities[name].enabled
                              ? 'Pause category'
                              : 'Resume category'}
                          </button>
                        </div>
                        {failure?.key === toggleKey && (
                          <p className="text-sm">
                            Category change unconfirmed. {failure.message}
                          </p>
                        )}
                        {name === 'automations' &&
                          !config.responsibilities.automations.rules.length && (
                            <p className="text-sm text-dark-text-secondary">
                              No custom automations saved. Use Add automation to
                              create one.
                            </p>
                          )}
                        {(name === 'lighting' || name === 'automations') &&
                          state && (
                            <RuleInventory
                              area={name}
                              config={config}
                              state={state}
                              pending={pending}
                              failure={failure}
                              perform={perform}
                              resultControls={resultControls}
                            />
                          )}
                        {latest?.outcome && name !== 'automations' && (
                          <div className="mx-auto max-w-4xl space-y-4">
                            <p className="text-sm text-secondary">
                              {!!active.length && (
                                <strong>
                                  {runLabel(name, latest.outcome, latest)} ·{' '}
                                </strong>
                              )}
                              Last run ·{' '}
                              {timestamp(latest.lastRunAt ?? latest.updatedAt)}
                            </p>
                            <div data-testid="autonomy-note">
                              <RunSummary
                                summary={outcomeNote(latest.outcome)}
                              />
                            </div>
                            {uncertainEffect(latest.outcome.status, latest) && (
                              <p className="text-sm font-medium">{reconcile}</p>
                            )}
                            {resultControls(latest)}
                            <RunHistory area={name} revision={latest.runId} />
                          </div>
                        )}
                        {active.map((item) => (
                          <div
                            key={item.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-xl bg-control px-3 py-2 text-sm"
                          >
                            <span>
                              {name === 'automations' && (
                                <span className="font-medium">
                                  {config.responsibilities.automations.rules.find(
                                    (rule) => rule.id === item.payload.ruleId,
                                  )?.title ||
                                    String(item.payload.title || 'Automation')}
                                  {': '}
                                </span>
                              )}
                              {item.cancelledByUser
                                ? 'Stopping…'
                                : item.status === 'running'
                                ? 'Check in progress'
                                : 'Check queued'}
                            </span>
                            <button
                              className={buttonClass}
                              disabled={busy || item.cancelledByUser}
                              aria-busy={pending === `cancel:${item.id}`}
                              onClick={() =>
                                void operate(
                                  `cancel:${item.id}`,
                                  { operation: 'cancel', id: item.id },
                                  'Stop requested. Any uncertain effects will be recorded.',
                                )
                              }
                            >
                              {pending === `cancel:${item.id}` && <Spinner />}
                              {pending === `cancel:${item.id}`
                                ? 'Stopping…'
                                : item.status === 'running'
                                ? 'Stop action'
                                : 'Cancel check'}
                            </button>
                          </div>
                        ))}
                        <div className="flex flex-wrap gap-2">
                          {name !== 'automations' && (
                            <button
                              className={buttonClass}
                              disabled={
                                busy ||
                                unavailable ||
                                !enabled ||
                                !!active.length
                              }
                              aria-label={`${
                                name === 'evolution' ? 'Review' : 'Check'
                              } ${labels[name]} now`}
                              aria-busy={pending === runKey}
                              onClick={() =>
                                void operate(
                                  runKey,
                                  { operation: 'run', responsibility: name },
                                  `${labels[name]} check queued. Status updates automatically.`,
                                )
                              }
                            >
                              {pending === runKey && <Spinner />}
                              {pending === runKey
                                ? 'Queueing…'
                                : active.some(
                                    (item) => item.status === 'running',
                                  )
                                ? 'Working…'
                                : active.length
                                ? 'Queued'
                                : name === 'evolution'
                                ? 'Review now'
                                : 'Check now'}
                            </button>
                          )}
                        </div>
                      </article>
                    );
                  })}
              </section>
              {!personal && (
                <details
                  aria-labelledby="learning-heading"
                  className="min-w-0 space-y-4 border-t border-separator py-2 text-sm text-secondary"
                >
                  <summary className="min-h-touch-min cursor-pointer rounded-lg py-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
                    <h2 id="learning-heading" className="inline font-semibold">
                      Ideas
                    </h2>
                  </summary>
                  {!proposals.length && (
                    <p className="rounded-xl bg-control p-4 text-sm text-dark-text-secondary">
                      No new ideas.
                    </p>
                  )}
                  {!!proposals.length && !busy && !draftTarget && (
                    <p className="text-sm text-dark-text-secondary">
                      Finish or clear your draft in Add automation to start
                      another.
                    </p>
                  )}
                  {proposals.slice(page * 3, page * 3 + 3).map((proposal) => (
                    <article
                      key={proposal.id}
                      className="space-y-3 rounded-xl border border-separator p-4"
                    >
                      <h3 className="font-medium">{proposal.title}</h3>
                      <p className="text-sm leading-relaxed">
                        {proposal.benefit}
                      </p>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          className={buttonClass}
                          disabled={busy || !draftTarget}
                          onClick={() => {
                            if (!draftTarget) return;
                            setComposing(true);
                            draftTarget.start(
                              `${proposal.title}\n${proposal.benefit}`,
                            );
                          }}
                        >
                          Draft automation
                        </button>
                        {(['accept', 'dismiss'] as const).map((operation) => {
                          const key = `${operation}:${proposal.id}`;
                          return (
                            <button
                              key={operation}
                              className={buttonClass}
                              disabled={busy}
                              aria-busy={pending === key}
                              onClick={() =>
                                void operate(
                                  key,
                                  { operation, id: proposal.id },
                                  operation === 'accept'
                                    ? 'Saved as useful. No automation enabled.'
                                    : 'Idea dismissed.',
                                )
                              }
                            >
                              {pending === key && <Spinner />}
                              {pending === key
                                ? 'Saving…'
                                : operation === 'accept'
                                ? 'Mark useful'
                                : 'Dismiss idea'}
                            </button>
                          );
                        })}
                      </div>
                    </article>
                  ))}
                  {proposals.length > 3 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        className={buttonClass}
                        disabled={page === 0}
                        onClick={() => setIdeaPage(page - 1)}
                      >
                        Previous ideas
                      </button>
                      <span className="text-sm">
                        {page + 1} / {Math.ceil(proposals.length / 3)}
                      </span>
                      <button
                        className={buttonClass}
                        disabled={(page + 1) * 3 >= proposals.length}
                        onClick={() => setIdeaPage(page + 1)}
                      >
                        More ideas
                        <IconArrowRight size={16} aria-hidden="true" />
                      </button>
                    </div>
                  )}
                </details>
              )}
            </div>
            <AutonomyJson
              config={config}
              busy={busy}
              saving={pending === 'import'}
              onApply={(patch) =>
                save('import', patch, 'Automation configuration saved.')
              }
            />
          </>
        )}
      </div>
    </div>
  );
}
