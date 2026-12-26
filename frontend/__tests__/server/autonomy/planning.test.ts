// @vitest-environment node
import { defaultConfig } from '@/server/autonomy/config';
import {
  applyAutomationPlan,
  parseAutomationPlan,
} from '@/server/autonomy/planning';
import { describe, expect, it } from 'vitest';

const draft = {
  type: 'lighting_rule',
  settings: {
    title: 'Steelers kickoff',
    team: 'Pittsburgh Steelers',
    sports: ['football'],
    scene: 'Go Steelers!',
    weekdays: [6, 0, 3],
    months: [9, 10, 11, 12, 1, 2],
    intervalSeconds: 3600,
  },
};
describe('automation planning', () => {
  it('previews without changing config, appends once, and preserves existing lighting', () => {
    const config = defaultConfig();
    const before = structuredClone(config);
    const plan = parseAutomationPlan(draft, config, 'My instructions');
    expect(config).toEqual(before);
    const next = applyAutomationPlan(config, plan);
    expect(config).toEqual(before);
    expect(next.responsibilities.lighting.scene).toBe('Go Green!');
    expect(next.responsibilities.lighting.rules).toHaveLength(1);
    expect(next.responsibilities.lighting.rules[0]).toMatchObject({
      ...draft.settings,
      instructions: 'My instructions',
    });
    expect(applyAutomationPlan(next, plan)).toEqual(next);
    expect(() =>
      applyAutomationPlan(next, { type: 'clarify', message: 'When?' }),
    ).toThrow();
  });
  it.each([
    { ...draft, settings: { ...draft.settings, command: 'anything' } },
    { ...draft, settings: { ...draft.settings, months: [0] } },
    { ...draft, settings: { ...draft.settings, weekdays: [6, 6] } },
    { ...draft, settings: { ...draft.settings, sports: ['baseball'] } },
    { ...draft, settings: { title: 'Missing details' } },
    {
      type: 'settings',
      responsibility: 'cluster',
      settings: { permissions: 'all' },
    },
    { type: 'settings', responsibility: 'lighting', settings: { rules: [] } },
    { type: 'unsupported', message: 'x'.repeat(501) },
  ])('rejects invalid or unsupported output %j', (value) => {
    expect(() => parseAutomationPlan(value, defaultConfig(), '')).toThrow();
  });
  it('rejects a stale settings preview while appending rules to the latest config', () => {
    const config = defaultConfig();
    const edit = parseAutomationPlan(
      {
        type: 'settings',
        responsibility: 'cluster',
        settings: { intervalSeconds: 1800 },
      },
      config,
      'Check twice an hour',
    );
    const first = parseAutomationPlan(draft, config, 'First');
    const second = parseAutomationPlan(draft, config, 'Second');
    const next = applyAutomationPlan(config, first);
    expect(() => applyAutomationPlan(next, edit)).toThrow('Settings changed');
    const both = applyAutomationPlan(next, second);
    expect(both.responsibilities.lighting.rules).toHaveLength(2);
    const id = both.responsibilities.lighting.rules[0].id;
    const paused = applyAutomationPlan(both, {
      type: 'rule_state',
      id,
      enabled: false,
    });
    expect(
      paused.responsibilities.lighting.rules.map((rule) => rule.enabled),
    ).toEqual([false, true]);
    const removed = applyAutomationPlan(paused, { type: 'remove_rule', id });
    expect(removed.responsibilities.lighting.rules).toHaveLength(1);
    expect(removed.responsibilities.lighting.rules[0].instructions).toBe(
      'Second',
    );
  });
});

const custom = {
  type: 'automation',
  settings: {
    title: 'Morning forecast',
    instructions: 'Check the forecast and summarize rain.',
    allowedTools: ['nws_weather_tool'],
    intervalSeconds: 3600,
    dailyTimes: ['08:00'],
    weekdays: [0, 1, 2, 3, 4],
    months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  },
};
it('accepts non-Hue tasks from service capabilities and appends them idempotently', () => {
  const config = defaultConfig();
  config.enabled = false;
  const plan = parseAutomationPlan(custom, config, 'Weather each weekday', [
    'nws_weather_tool',
  ]);
  expect(plan.type).toBe('automation');
  const next = applyAutomationPlan(config, plan);
  expect(next.enabled).toBe(false);
  expect(next.responsibilities.lighting).toEqual(
    config.responsibilities.lighting,
  );
  expect(next.responsibilities.automations.rules[0]).toMatchObject(
    custom.settings,
  );
  expect(applyAutomationPlan(next, plan)).toEqual(next);
  const id = next.responsibilities.automations.rules[0].id;
  const paused = applyAutomationPlan(next, {
    type: 'automation_state',
    id,
    enabled: false,
  });
  expect(paused.responsibilities.automations.rules[0].enabled).toBe(false);
  expect(
    applyAutomationPlan(paused, { type: 'remove_automation', id })
      .responsibilities.automations.rules,
  ).toEqual([]);
});
it('rejects invented, missing and unreviewable custom capabilities and schedules', () => {
  expect(() =>
    parseAutomationPlan(custom, defaultConfig(), 'Weather', []),
  ).toThrow('unavailable');
  for (const patch of [
    { dailyTimes: ['25:00'] },
    { allowedTools: ['shell'] },
    { allowedTools: ['nws_weather_tool', 'nws_weather_tool'] },
  ]) {
    expect(() =>
      parseAutomationPlan(
        { ...custom, settings: { ...custom.settings, ...patch } },
        defaultConfig(),
        'Weather',
        ['nws_weather_tool'],
      ),
    ).toThrow();
  }
  const { dailyTimes: _times, ...settings } = custom.settings;
  expect(() =>
    parseAutomationPlan({ ...custom, settings }, defaultConfig(), '', [
      'nws_weather_tool',
    ]),
  ).toThrow('Incomplete');
});

it('updates only the reviewed rule and rejects stale or incomplete edits', () => {
  const config = defaultConfig();
  const original = {
    ...custom.settings,
    id: 'forecast',
    enabled: false,
    catchUpMinutes: 37,
  };
  const other = { ...original, id: 'other' };
  config.responsibilities.automations.rules = [original, other];
  const change = {
    type: 'update_automation',
    original,
    rule: { ...original, title: 'New name' },
  };
  const updated = applyAutomationPlan(config, change);
  expect(updated.responsibilities.automations.rules).toEqual([
    change.rule,
    other,
  ]);
  expect(config.responsibilities.automations.rules[0].title).toBe(
    original.title,
  );
  expect(() => applyAutomationPlan(updated, change)).toThrow('changed');
  expect(() => applyAutomationPlan(defaultConfig(), change)).toThrow('changed');
  const { dailyTimes: _times, ...incomplete } = change.rule;
  for (const rule of [
    incomplete,
    { ...original, enabled: true },
    { ...original, id: 'other' },
    { ...original, dailyTimes: ['36:70'] },
  ])
    expect(() => applyAutomationPlan(config, { ...change, rule })).toThrow();
});

it('preserves the game trigger and filters when renaming a lighting rule', () => {
  const config = defaultConfig();
  const current = applyAutomationPlan(
    config,
    parseAutomationPlan(draft, config, 'Lights'),
  );
  const original = current.responsibilities.lighting.rules[0];
  const rule = { ...original, title: 'Sunday lights' };
  const updated = applyAutomationPlan(current, {
    type: 'update_rule',
    original,
    rule,
  });
  expect(updated.responsibilities.lighting.rules).toEqual([rule]);
});
