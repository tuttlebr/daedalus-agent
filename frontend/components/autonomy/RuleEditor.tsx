'use client';

import { useEffect, useRef, useState } from 'react';

import { scheduleLabel } from '@/utils/app/autonomyPresentation';

import type { AutomationRule, LightingRule } from '@/types/autonomy';

import { buttonClass } from './AutonomyJson';

import { applyConfigPatch, defaultConfig } from '@/server/autonomy/config';

export const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const months = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
export function describeWindow(days: number[], selectedMonths: number[]) {
  return `${
    days.length === 7
      ? 'Every day'
      : days.map((day) => weekdays[day]).join(', ')
  } · ${
    selectedMonths.length === 12
      ? 'All year'
      : selectedMonths.map((month) => months[month - 1]).join(', ')
  }`;
}

type Rule = AutomationRule | LightingRule;
const field =
  'mt-1 block min-h-touch-min w-full min-w-0 rounded-lg border border-separator bg-control px-3 py-2 focus-visible:ring-2 focus-visible:ring-focus';
const splitList = (value: string) =>
  value.split(',').map((part) => part.trim());

export function RuleEditor({
  rule,
  busy,
  submit,
  onSave,
  onCancel,
}: {
  rule: Rule;
  busy: boolean;
  submit: string;
  onSave: (edited: Rule) => void;
  onCancel: () => void;
}) {
  const [fixed, setFixed] = useState(
    'dailyTimes' in rule && rule.dailyTimes.length > 0,
  );
  const [tools, setTools] = useState(
    'allowedTools' in rule ? rule.allowedTools.join(', ') : '',
  );
  const [error, setError] = useState('');
  const nameField = useRef<HTMLInputElement>(null);
  useEffect(() => {
    nameField.current?.focus();
  }, []);
  const custom = 'dailyTimes' in rule;
  const intervalUnit =
    rule.intervalSeconds % 86400 === 0
      ? 86400
      : rule.intervalSeconds % 3600 === 0
      ? 3600
      : rule.intervalSeconds % 60 === 0
      ? 60
      : 1;

  return (
    <form
      className="space-y-3 text-sm"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy) return;
        const data = new FormData(event.currentTarget);
        const value = (name: string) => String(data.get(name));
        const edited = {
          ...rule,
          title: value('title'),
          instructions: value('instructions'),
          weekdays: data.getAll('weekdays').map(Number),
          months: data.getAll('months').map(Number),
          intervalSeconds: fixed
            ? rule.intervalSeconds
            : Number(value('interval')) * Number(value('unit')),
          catchUpMinutes:
            custom && !fixed ? rule.catchUpMinutes : Number(value('window')),
          ...(custom
            ? {
                allowedTools: splitList(value('tools')),
                dailyTimes: fixed ? splitList(value('times')) : [],
              }
            : { team: value('team'), scene: value('scene') }),
        };
        // Keep an existing non-calendar ordering if the selection did not change.
        for (const key of ['weekdays', 'months'] as const) {
          if (!edited[key].length) {
            setError('Choose at least one weekday and one month.');
            return;
          }
          if (
            edited[key].length === rule[key].length &&
            edited[key].every((n) => rule[key].includes(n))
          )
            edited[key] = rule[key];
        }
        try {
          applyConfigPatch(defaultConfig(), {
            responsibilities: {
              [custom ? 'automations' : 'lighting']: { rules: [edited] },
            },
          });
        } catch {
          setError(
            'Check the name, tools and schedule. Use unique times in HH:MM format or an interval of 5 minutes to 7 days.',
          );
          return;
        }
        setError('');
        onSave(edited);
      }}
    >
      <fieldset disabled={busy} className="min-w-0 space-y-3">
        <legend className="font-semibold">Edit automation</legend>
        <label className="block">
          Name
          <input
            className={field}
            name="title"
            ref={nameField}
            required
            maxLength={80}
            defaultValue={rule.title}
          />
        </label>
        <label className="block">
          Instructions and intended effects
          <textarea
            className={field}
            name="instructions"
            required={custom}
            rows={3}
            maxLength={4000}
            defaultValue={rule.instructions}
          />
        </label>
        {custom ? (
          <fieldset className="space-y-2">
            <legend className="font-medium">Allowed tools</legend>
            {[
              ['browser_tool', 'Browse websites and allow private sign-in'],
              ['briefing_renderer_tool', 'Render the Daily Summary in HTML'],
            ].map(([name, description]) => {
              const selected = splitList(tools).filter(Boolean);
              return (
                <label
                  key={name}
                  className="flex min-h-touch-min items-center gap-2"
                >
                  <input
                    type="checkbox"
                    checked={selected.includes(name)}
                    onChange={(event) =>
                      setTools(
                        (event.target.checked
                          ? [...selected, name]
                          : selected.filter((tool) => tool !== name)
                        ).join(', '),
                      )
                    }
                  />
                  {description}
                </label>
              );
            })}
            <label className="block text-xs text-secondary">
              Tool names (comma separated)
              <input
                className={field}
                name="tools"
                required
                value={tools}
                onChange={(event) => setTools(event.target.value)}
              />
            </label>
          </fieldset>
        ) : (
          <>
            <label className="block">
              Team
              <input
                className={field}
                name="team"
                required
                maxLength={160}
                defaultValue={rule.team}
              />
            </label>
            <label className="block">
              Scene at game start
              <input
                className={field}
                name="scene"
                required
                maxLength={160}
                defaultValue={rule.scene}
              />
            </label>
          </>
        )}
        <p>
          Current schedule · {scheduleLabel(rule)} ·{' '}
          {describeWindow(rule.weekdays, rule.months)}
        </p>
        <p>
          Time zone · America/Detroit (Eastern). This scheduler uses one fixed
          zone.
        </p>
        {custom && (
          <label className="block">
            Schedule
            <select
              className={field}
              value={fixed ? 'fixed' : 'interval'}
              onChange={(event) => setFixed(event.target.value === 'fixed')}
            >
              <option value="fixed">Fixed local times</option>
              <option value="interval">Repeating interval</option>
            </select>
          </label>
        )}
        {custom && (
          <label className={fixed ? 'block' : 'hidden'}>
            Local times (HH:MM, comma separated)
            <input
              className={field}
              name="times"
              disabled={!fixed}
              required
              defaultValue={rule.dailyTimes.join(', ')}
            />
          </label>
        )}
        <div className={fixed ? 'hidden' : 'flex flex-wrap gap-2'}>
          <label className="min-w-0 flex-1">
            Repeat every
            <input
              className={field}
              type="number"
              name="interval"
              disabled={fixed}
              min={1}
              required
              defaultValue={rule.intervalSeconds / intervalUnit}
            />
          </label>
          <label>
            Unit
            <select
              className={field}
              name="unit"
              disabled={fixed}
              defaultValue={intervalUnit}
            >
              <option value={86400}>Days</option>
              <option value={3600}>Hours</option>
              <option value={60}>Minutes</option>
              <option value={1}>Seconds</option>
            </select>
          </label>
        </div>
        <label className={!custom || fixed ? 'block' : 'hidden'}>
          Run window after scheduled start (minutes)
          <input
            className={field}
            type="number"
            name="window"
            disabled={custom && !fixed}
            min={custom ? 1 : 0}
            max={60}
            required
            defaultValue={rule.catchUpMinutes}
          />
        </label>
        {(['weekdays', 'months'] as const).map((key) => (
          <fieldset key={key} className="min-w-0">
            <legend>{key === 'weekdays' ? 'Weekdays' : 'Months'}</legend>
            <div className="flex flex-wrap gap-x-3">
              {(key === 'weekdays' ? weekdays : months).map((label, i) => {
                const index = key === 'weekdays' ? i : i + 1;
                return (
                  <label
                    key={label}
                    className="inline-flex min-h-touch-min items-center gap-1"
                  >
                    <input
                      type="checkbox"
                      name={key}
                      value={index}
                      defaultChecked={rule[key].includes(index)}
                    />
                    {label}
                  </label>
                );
              })}
            </div>
          </fieldset>
        ))}
        {error && <p role="alert">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="submit" className={buttonClass}>
            {submit}
          </button>
          <button type="button" className={buttonClass} onClick={onCancel}>
            Cancel edit
          </button>
        </div>
      </fieldset>
    </form>
  );
}
