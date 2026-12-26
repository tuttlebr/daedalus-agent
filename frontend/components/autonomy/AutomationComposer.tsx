'use client';

import { useEffect, useRef, useState } from 'react';

import { intervalLabel, scheduleLabel } from '@/utils/app/autonomyPresentation';
import {
  AutonomyRequestError,
  autonomyResponseError,
} from '@/utils/app/autonomyRequest';

import type { AutomationPlan } from '@/types/autonomy';

import { buttonClass } from './AutonomyJson';
import { describeWindow, months, RuleEditor, weekdays } from './RuleEditor';

import { applyConfigPatch, defaultConfig } from '@/server/autonomy/config';

function displaySetting(key: string, value: unknown): string {
  if (key === 'weekdays' && Array.isArray(value))
    return value.map((day) => weekdays[day]).join(', ');
  if (key === 'months' && Array.isArray(value))
    return value.map((month) => months[month - 1]).join(', ');
  if (key === 'intervalSeconds') return intervalLabel(Number(value));
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  if (Array.isArray(value)) return value.join(', ') || 'None';
  return String(value);
}
const example =
  'Every weekday at 8:00 AM, check the weather forecast for Saline and summarize whether I should expect rain.';

export type DraftTarget = { start: (text: string) => void };

export function AutomationComposer({
  busy,
  paused,
  lightingPaused,
  automationsPaused = false,
  onDraftTarget,
  onApply,
}: {
  busy: boolean;
  paused: boolean;
  lightingPaused: boolean;
  automationsPaused?: boolean;
  onDraftTarget?: (target: DraftTarget | null) => void;
  onApply: (plan: AutomationPlan) => Promise<boolean>;
}) {
  const [instructions, setInstructions] = useState('');
  const [plan, setPlan] = useState<AutomationPlan | null>(null);
  const [planning, setPlanning] = useState(false);
  const [editing, setEditing] = useState(false);
  const [elapsed, setElapsed] = useState(0);
  const [saving, setSaving] = useState(false);
  const [answer, setAnswer] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const activeRequest = useRef<AbortController | null>(null);
  useEffect(
    () => () => {
      activeRequest.current?.abort();
      activeRequest.current = null;
    },
    [],
  );
  useEffect(() => {
    if (!planning) return;
    const start = Date.now();
    const timer = window.setInterval(
      () => setElapsed(Math.floor((Date.now() - start) / 1000)),
      1000,
    );
    return () => window.clearInterval(timer);
  }, [planning]);

  function cancelPreview(timeout = false) {
    activeRequest.current?.abort();
    activeRequest.current = null;
    setPlanning(false);
    if (timeout)
      setError(
        'The automation preview timed out. Your instructions are still here. Try previewing again.',
      );
    else setNotice('Preview cancelled. No changes saved.');
    field.current?.focus();
  }
  async function preview() {
    if (activeRequest.current || saving || editing) return;
    const text =
      plan?.type === 'clarify' && answer.trim()
        ? `${instructions}\n${plan.message}\n${answer}`
        : instructions;
    if (!text.trim() || text.length > 4000) {
      setError('Use 4,000 characters or fewer.');
      return;
    }
    setElapsed(0);
    setPlanning(true);
    setError('');
    setNotice('');
    if (plan?.type !== 'clarify') setPlan(null);
    const controller = new AbortController();
    activeRequest.current = controller;
    const timeout = window.setTimeout(() => {
      if (activeRequest.current === controller) cancelPreview(true);
    }, 125000);
    controller.signal.addEventListener(
      'abort',
      () => window.clearTimeout(timeout),
      { once: true },
    );
    try {
      const response = await fetch('/api/autonomy/plan', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instructions: text }),
        signal: controller.signal,
      });
      if (!response.ok)
        throw await autonomyResponseError(
          response,
          'The automation preview failed. Your instructions are still here; try again.',
        );
      let result: AutomationPlan;
      try {
        result = await response.json();
        if (
          !result ||
          ![
            'automation',
            'lighting_rule',
            'settings',
            'clarify',
            'unsupported',
          ].includes(result.type)
        )
          throw new Error('Invalid preview');
        if (result.type === 'automation' || result.type === 'lighting_rule') {
          const custom = result.type === 'automation';
          if (
            !Array.isArray(result.rule.weekdays) ||
            !Array.isArray(result.rule.months) ||
            !Number.isInteger(result.rule.intervalSeconds) ||
            !Number.isInteger(result.rule.catchUpMinutes) ||
            (result.type === 'automation' &&
              !Array.isArray(result.rule.dailyTimes)) ||
            (result.type === 'lighting_rule' &&
              (!Array.isArray(result.rule.sports) ||
                !Array.isArray(result.rule.lightIds) ||
                !result.rule.team ||
                !result.rule.scene))
          )
            throw new Error('Incomplete schedule');
          applyConfigPatch(defaultConfig(), {
            responsibilities: {
              [custom ? 'automations' : 'lighting']: { rules: [result.rule] },
            },
          });
        } else if (result.type === 'settings') {
          if (
            !result.settings ||
            !result.baseRevision ||
            !Object.keys(result.settings).length
          )
            throw new Error('Incomplete settings');
          applyConfigPatch(defaultConfig(), {
            responsibilities: { [result.responsibility]: result.settings },
          });
        } else if (typeof result.message !== 'string')
          throw new Error('Invalid message');
      } catch {
        throw new AutonomyRequestError(
          'Daedalus returned an unreadable automation preview. Your instructions are still here; try again.',
        );
      }
      // A cancelled transport can still resolve or finish parsing after
      // another preview starts. Only its current owner may publish a draft.
      if (activeRequest.current !== controller) return;
      setPlan(result);
      setInstructions(text);
      setAnswer('');
    } catch (error) {
      if (activeRequest.current !== controller) return;
      setError(
        error instanceof AutonomyRequestError
          ? error.message
          : 'Could not reach Daedalus. Check your connection, then preview again. Your instructions are still here.',
      );
    } finally {
      window.clearTimeout(timeout);
      if (activeRequest.current === controller) {
        activeRequest.current = null;
        setPlanning(false);
      }
    }
  }
  const disabled = busy || planning || saving;
  const field = useRef<HTMLTextAreaElement>(null);
  const review = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (
      plan &&
      !editing &&
      !planning &&
      document.activeElement === document.body
    )
      review.current?.focus();
  }, [plan, editing, planning]);
  const available = !disabled && !instructions && !plan;
  // Offer a way to start a draft only while this composer is empty and idle.
  useEffect(() => {
    if (!available || !onDraftTarget) return;
    onDraftTarget({
      start(text) {
        setInstructions(text);
        setAnswer('');
        setError('');
        setNotice('');
        field.current?.focus();
      },
    });
    return () => onDraftTarget(null);
  }, [available, onDraftTarget]);
  return (
    <section
      aria-labelledby="composer-heading"
      className="space-y-3 rounded-2xl border border-separator bg-panel p-4"
    >
      <h2 id="composer-heading" className="font-semibold">
        Describe an automation
      </h2>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          void preview();
        }}
      >
        <label htmlFor="automation-instructions" className="sr-only">
          What should Daedalus do?
        </label>
        <textarea
          id="automation-instructions"
          ref={field}
          rows={3}
          maxLength={4000}
          value={instructions}
          readOnly={planning}
          disabled={busy || saving || editing}
          placeholder={example}
          className="w-full rounded-xl border border-separator bg-control p-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          onChange={(event) => {
            setInstructions(event.target.value);
            setPlan(null);
            setError('');
            setNotice('');
          }}
        />
        {plan?.type === 'clarify' && (
          <div className="space-y-2">
            <label className="block text-sm" htmlFor="automation-answer">
              {plan.message}
            </label>
            <input
              id="automation-answer"
              aria-label="Your answer"
              value={answer}
              disabled={disabled}
              onChange={(event) => setAnswer(event.target.value)}
              className="w-full rounded-xl border border-separator bg-control p-3 text-sm"
            />
          </div>
        )}
        <div className="flex flex-wrap gap-2">
          <button
            className={buttonClass}
            type="submit"
            disabled={
              disabled ||
              editing ||
              !instructions.trim() ||
              (plan?.type === 'clarify' && !answer.trim())
            }
            aria-busy={planning}
          >
            {planning ? 'Reading instructions…' : 'Preview automation'}
          </button>
          {planning && (
            <button
              type="button"
              className={buttonClass}
              onClick={() => cancelPreview()}
            >
              Cancel preview
            </button>
          )}
          {!instructions && (
            <button
              type="button"
              className={buttonClass}
              disabled={disabled}
              onClick={() => setInstructions(example)}
            >
              Try a weather example
            </button>
          )}
        </div>
        {planning && (
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <progress aria-label="Preparing preview" className="max-w-full" />
            <span role="status">
              {elapsed >= 15
                ? 'Still waiting for the preview. You can cancel and keep your instructions.'
                : 'Preparing a preview. No changes saved.'}
            </span>
            <span aria-hidden="true">{elapsed}s elapsed</span>
          </div>
        )}
      </form>
      {error && (
        <p role="alert" className="text-sm">
          {error}
        </p>
      )}
      {notice && (
        <p role="status" className="text-sm">
          {notice}
        </p>
      )}
      {plan?.type === 'unsupported' && (
        <p role="status" className="text-sm">
          Automation blocked: {plan.message}
        </p>
      )}
      {editing &&
        (plan?.type === 'automation' || plan?.type === 'lighting_rule') && (
          <RuleEditor
            rule={plan.rule}
            busy={disabled}
            submit="Review changes"
            onCancel={() => setEditing(false)}
            onSave={(rule) => {
              setPlan(
                'dailyTimes' in rule
                  ? { type: 'automation', rule }
                  : { type: 'lighting_rule', rule },
              );
              setEditing(false);
              setNotice('Preview updated. Review the changes before saving.');
            }}
          />
        )}
      {!editing &&
        plan &&
        (plan.type === 'automation' ||
          plan.type === 'lighting_rule' ||
          plan.type === 'settings') && (
          <div className="space-y-3 rounded-xl border border-separator p-4">
            <h3 ref={review} tabIndex={-1} className="font-medium">
              {plan.type !== 'settings'
                ? plan.rule.title
                : `Update ${plan.responsibility}`}
            </h3>
            {plan.type === 'automation' ? (
              <div className="space-y-2 text-sm">
                <p>
                  <strong>Intended effect</strong> · {plan.rule.instructions}
                </p>
                <p className="text-dark-text-secondary">
                  Requested tools · {plan.rule.allowedTools.join(', ')}
                </p>
                <p>
                  {describeWindow(plan.rule.weekdays, plan.rule.months)}{' '}
                  (Eastern)
                </p>
                <p>{scheduleLabel(plan.rule)}</p>
              </div>
            ) : plan.type === 'lighting_rule' ? (
              <div className="space-y-1 text-sm">
                <p>
                  At {plan.rule.team} game start: {plan.rule.scene}
                </p>
                <p>
                  {plan.rule.sports
                    .map((sport) =>
                      sport === 'football' ? 'Football' : 'Men’s basketball',
                    )
                    .join(', ')}
                </p>
                <p>
                  {describeWindow(plan.rule.weekdays, plan.rule.months)}{' '}
                  (Eastern)
                </p>
                <p>
                  {intervalLabel(plan.rule.intervalSeconds)} ·{' '}
                  {plan.rule.catchUpMinutes}-minute start window.{' '}
                  {plan.rule.lightIds.length
                    ? `${plan.rule.lightIds.length} selected lights.`
                    : 'All household lights.'}
                </p>
                <p className="text-dark-text-secondary">
                  Scene availability is checked when this runs.
                </p>
              </div>
            ) : (
              <dl className="space-y-2 text-sm">
                {Object.entries(plan.settings).map(([key, value]) => (
                  <div key={key}>
                    <dt className="font-medium">
                      {key.replace(/([A-Z])/g, ' $1')}
                    </dt>
                    <dd>{displaySetting(key, value)}</dd>
                  </div>
                ))}
              </dl>
            )}
            <p className="text-sm">
              Time zone · America/Detroit (Eastern, fixed)
            </p>
            {plan.type === 'settings' ? (
              <p className="text-sm">
                To change these settings, revise your instructions and preview
                again.
              </p>
            ) : (
              <button
                className={buttonClass}
                disabled={disabled}
                onClick={() => {
                  setError('');
                  setNotice('');
                  setEditing(true);
                }}
              >
                Edit preview
              </button>
            )}
            {paused && (
              <p className="text-sm text-dark-text-secondary">
                Autonomy is paused. Save now and resume when ready.
              </p>
            )}
            {!paused && automationsPaused && plan.type === 'automation' && (
              <p className="text-sm text-dark-text-secondary">
                Custom automations are paused. Resume them to run this
                automation.
              </p>
            )}
            {!paused && lightingPaused && plan.type === 'lighting_rule' && (
              <p className="text-sm text-dark-text-secondary">
                Home automations are paused. Resume Home to run this rule.
              </p>
            )}
            <button
              className={buttonClass}
              disabled={disabled}
              aria-busy={saving}
              onClick={async () => {
                if (saving) return;
                setError('');
                setSaving(true);
                try {
                  if (await onApply(plan)) {
                    setPlan(null);
                    setInstructions('');
                    setNotice('Automation saved.');
                  } else {
                    setError(
                      'Could not save. Your draft is still here; try again.',
                    );
                  }
                } catch {
                  setError(
                    'Could not save. Your draft is still here; try again.',
                  );
                } finally {
                  setSaving(false);
                }
              }}
            >
              {saving ? 'Saving automation…' : 'Save automation'}
            </button>
          </div>
        )}
      <details className="text-sm">
        <summary className="min-h-touch-min cursor-pointer py-2 focus-visible:ring-2 focus-visible:ring-focus">
          What can I automate?
        </summary>
        <p>
          Describe a task using your connected services, when it should run, and
          any conditions to check. Daedalus checks its available tools before
          preparing a preview. You can choose regular intervals or daily times,
          weekdays and months. Preview checks the plan only. A test run is
          unavailable.
        </p>
      </details>
    </section>
  );
}
