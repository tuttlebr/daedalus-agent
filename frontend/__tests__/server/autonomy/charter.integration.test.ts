// @vitest-environment node
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

describe.skipIf(process.env.RUN_REDIS_STREAM_INTEGRATION !== '1')(
  'charter concurrency against real Redis',
  () => {
    let redis: typeof import('@/server/session/redis');
    let store: typeof import('@/server/autonomy/store');
    const users: string[] = [];
    beforeAll(async () => {
      if (!process.env.REDIS_URL)
        throw new Error('Disposable REDIS_URL required');
      redis = await import('@/server/session/redis');
      store = await import('@/server/autonomy/store');
      await redis.getRedis().ping();
    });
    afterAll(async () => {
      if (redis) {
        for (const user of users) {
          const keys = await redis
            .getRedis()
            .keys(`autonomy:${user}:charter:*`);
          if (keys.length) await redis.getRedis().del(...keys);
        }
        redis.getRedis().disconnect();
      }
    });
    it('keeps activation and chat notices separate from config imports and other users', async () => {
      const { setPersonalScheduling, workerStatus } = await import(
        '@/server/autonomy/worker'
      );
      const user = 'guest-' + crypto.randomUUID(),
        other = 'other-' + crypto.randomUUID();
      users.push(user, other);
      const policy = {
        scope: 'personal' as const,
        allowedTools: ['nws_weather_tool'],
        suspended: false,
      };
      const config = await store.saveConfig(user, {
        responsibilities: {
          automations: {
            rules: [
              {
                id: 'rain',
                title: 'Forecast',
                instructions: 'Forecast',
                allowedTools: policy.allowedTools,
              },
            ],
          },
        },
      });
      expect(await workerStatus(user, policy)).toMatchObject({ active: false });
      const optIn = {
        enabled: true,
        allowedTools: policy.allowedTools,
        automations: config.responsibilities.automations,
      };
      expect(await setPersonalScheduling(user, policy, optIn)).toBe(true);
      expect(await workerStatus(user, policy)).toMatchObject({ active: true });
      expect(await workerStatus(other, policy)).toMatchObject({
        active: false,
      });
      expect(await store.setResultAlert(user, 'rain', 'watch')).toBe(true);
      expect((await store.getState(user)).chatAlerts).toEqual([
        { ruleId: 'rain' },
      ]);
      expect((await store.getState(other)).chatAlerts).toBeUndefined();
      expect(await store.getConfig(user)).toEqual(config);
      expect(
        await setPersonalScheduling(user, policy, { enabled: false }),
      ).toBe(true);
      expect(await workerStatus(user, policy)).toMatchObject({ active: false });
    });
    it('stores feedback across simultaneous acknowledgements and clears the hold once', async () => {
      const user = 'charter-' + crypto.randomUUID();
      users.push(user);
      const state = store.emptyState();
      state.actions.item = {
        id: 'item',
        runId: 'current',
        kind: 'automation',
        responsibility: 'automations',
        dueAt: 1,
        createdAt: 1,
        updatedAt: 2,
        attempts: 1,
        status: 'uncertain',
        payload: { ruleId: 'custom' },
        outcome: { status: 'uncertain', summary: 'Check the service.' },
      };
      const feedback = {
        rating: 'needs_work',
        comment: 'Check first.',
      } as const;
      state.runs.push({
        id: 'current',
        actionId: 'item',
        kind: 'automation',
        responsibility: 'automations',
        status: 'uncertain',
        startedAt: 1,
        completedAt: 2,
        outcome: state.actions.item.outcome,
      });
      await redis
        .getRedis()
        .set(store.autonomyKey(user, 'state'), JSON.stringify(state));
      const [saved, ...results] = await Promise.all([
        store.setRunFeedback(user, 'current', feedback),
        ...Array.from({ length: 3 }, () =>
          store.verifyAutomation(user, 'item', 'current'),
        ),
      ]);
      expect(saved).toBe(true);
      expect(results.filter(Boolean)).toHaveLength(1);
      const updated = await store.getState(user);
      expect(updated.runs[0].feedback).toEqual(feedback);
      expect(updated.actions.item.verifiedRunId).toBe('current');
      expect(updated.actions.item.outcome).toEqual(state.actions.item.outcome);
      expect(updated.schedules['automation:custom']).toBeGreaterThan(0);
    });
    it('concurrent settings patches preserve independent responsibility changes', async () => {
      const user = `charter-${process.pid}-${Date.now()}`;
      users.push(user);
      await Promise.all([
        store.saveConfig(user, {
          responsibilities: { calendar: { calendarId: 'selected' } },
        }),
        store.saveConfig(user, {
          responsibilities: { lighting: { enabled: false } },
        }),
      ]);
      const config = await store.getConfig(user);
      expect(config.responsibilities.calendar.calendarId).toBe('selected');
      expect(config.responsibilities.lighting.enabled).toBe(false);
    });
    it('concurrent natural-language saves append distinct rules without duplicates', async () => {
      const { parseAutomationPlan } = await import(
        '@/server/autonomy/planning'
      );
      const user = `charter-rules-${process.pid}-${Date.now()}`;
      users.push(user);
      const config = await store.getConfig(user);
      const draft = {
        type: 'lighting_rule',
        settings: {
          title: 'Steelers kickoff',
          team: 'Pittsburgh Steelers',
          sports: ['football'],
          scene: 'Go Steelers!',
          weekdays: [6, 0, 3],
          months: [9, 10, 11, 12, 1, 2],
        },
      };
      const first = parseAutomationPlan(draft, config, 'First rule');
      const second = parseAutomationPlan(draft, config, 'Second rule');
      await Promise.all([
        store.saveAutomationPlan(user, first),
        store.saveAutomationPlan(user, second),
        store.saveAutomationPlan(user, first),
      ]);
      const saved = await store.getConfig(user);
      expect(saved.responsibilities.lighting.rules).toHaveLength(2);
      expect(saved.responsibilities.lighting.scene).toBe('Go Green!');
    });
    it('concurrent custom saves preserve each independent task and retry once', async () => {
      const { parseAutomationPlan } = await import(
        '@/server/autonomy/planning'
      );
      const user = `charter-custom-${process.pid}-${Date.now()}`;
      users.push(user);
      const config = await store.getConfig(user);
      const draft = {
        type: 'automation',
        settings: {
          title: 'Forecast',
          instructions: 'Summarize the weather.',
          allowedTools: ['nws_weather_tool'],
          intervalSeconds: 3600,
          dailyTimes: [],
          weekdays: [0, 1, 2, 3, 4, 5, 6],
          months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
        },
      };
      const first = parseAutomationPlan(draft, config, 'First', [
        'nws_weather_tool',
      ]);
      const second = parseAutomationPlan(draft, config, 'Second', [
        'nws_weather_tool',
      ]);
      await Promise.all([
        store.saveAutomationPlan(user, first),
        store.saveAutomationPlan(user, second),
        store.saveAutomationPlan(user, first),
      ]);
      const saved = await store.getConfig(user);
      expect(saved.responsibilities.automations.rules).toHaveLength(2);
      expect(saved.responsibilities.lighting).toEqual(
        config.responsibilities.lighting,
      );
    });
    it('concurrent check-now requests schedule only one action', async () => {
      const user = `charter-queue-${process.pid}-${Date.now()}`;
      users.push(user);
      const ids = await Promise.all(
        Array.from({ length: 10 }, () =>
          store.requestResponsibility(user, 'cluster'),
        ),
      );
      expect(new Set(ids).size).toBe(1);
      expect(Object.keys((await store.getState(user)).actions)).toHaveLength(1);
    });
    it('deduplicates simultaneous Run Now requests without moving the interval', async () => {
      const user = 'manual-' + crypto.randomUUID();
      users.push(user);
      await store.saveConfig(user, {
        responsibilities: {
          automations: {
            rules: [
              {
                id: 'weather',
                title: 'Weather',
                instructions: 'Check the forecast.',
                allowedTools: ['weather'],
              },
            ],
          },
        },
      });
      const state = store.emptyState();
      state.schedules['automation:weather'] = Date.now() - 300000;
      await redis
        .getRedis()
        .set(store.autonomyKey(user, 'state'), JSON.stringify(state));
      const ids = await Promise.all(
        Array.from({ length: 10 }, () =>
          store.requestAutomation(user, 'weather'),
        ),
      );
      expect(new Set(ids).size).toBe(1);
      const updated = await store.getState(user);
      expect(Object.keys(updated.actions)).toEqual([ids[0]]);
      expect(updated.schedules).toEqual(state.schedules);
    });
  },
);
