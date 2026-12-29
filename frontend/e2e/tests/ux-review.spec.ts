import { defaultConfig } from '../../server/autonomy/config';
import {
  assertFits,
  chooseAutomationArea,
  chooseConversationAction,
  closeAppSettings,
  openAdvancedSettings,
  navigate,
  openApp,
  openSidebar,
  settleTransitions,
} from '../helpers/design';

import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

test.use({ serviceWorkers: 'block' });

test('Autonomy JSON remains accessible with enlarged text', async ({
  page,
}, testInfo) => {
  await openApp(page);
  await navigate(page, 'Autonomy');
  await page.getByText('Automation JSON', { exact: true }).click();
  await page.getByLabel('Automation JSON file').setInputFiles({
    name: 'automations.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      JSON.stringify({
        responsibilities: {
          calendar: { preferences: 'Family festivals near Saline.' },
        },
      }),
    ),
  });
  await expect(
    page.getByText('Ready to apply: automations.json'),
  ).toBeVisible();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await settleTransitions(page);
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(result.violations).toEqual([]);
  }
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  for (const name of ['Download JSON', 'Upload JSON', 'Apply JSON']) {
    const control = page.getByRole('button', { name, exact: true });
    await control.focus();
    await expect(control).toBeInViewport();
  }
  await assertFits(page);
  await page.screenshot({
    path: testInfo.outputPath('autonomy-json-large-text.png'),
  });
});

test('Autonomy validates JSON and retains a failed import for retry', async ({
  page,
}) => {
  await openApp(page);
  await navigate(page, 'Autonomy');
  await page.getByText('Automation JSON', { exact: true }).click();
  let writes = 0;
  await page.route('**/api/autonomy/config', async (route) => {
    if (route.request().method() !== 'PUT') return route.fallback();
    writes++;
    return route.fulfill({ status: 503, json: {} });
  });
  const upload = page.getByLabel('Automation JSON file');
  await upload.setInputFiles({
    name: 'invalid.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      '{"responsibilities":{"calendar":{"intervalSeconds":0}}}',
    ),
  });
  await expect(
    page.getByRole('alert').filter({ hasText: 'Invalid autonomy setting' }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Apply JSON', exact: true }),
  ).toHaveCount(0);
  expect(writes).toBe(0);
  await upload.setInputFiles({
    name: 'automations.json',
    mimeType: 'application/json',
    buffer: Buffer.from(
      '{"responsibilities":{"calendar":{"preferences":"Family festivals near Saline."}}}',
    ),
  });
  await page.getByRole('button', { name: 'Apply JSON', exact: true }).click();
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: /The request could not be completed/ }),
  ).toBeVisible();
  await expect(page.getByLabel('JSON changes')).toContainText(
    'Family festivals near Saline.',
  );
  await expect(
    page.getByRole('button', { name: 'Apply JSON', exact: true }),
  ).toBeEnabled();
  expect(writes).toBe(1);
});

test('Autonomy shows progress for refresh and queued checks', async ({
  page,
}) => {
  await openApp(page);
  await page.route('**/api/autonomy/config', async (route) => {
    // Use the generated contract rather than production account settings.
    return route.fulfill({ json: { ...defaultConfig(), enabled: true } });
  });
  await navigate(page, 'Autonomy');
  await chooseAutomationArea(page, 'System health');
  await expect(
    page.getByRole('button', { name: 'Check System health now' }),
  ).toBeEnabled();
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requested = false;
  await page.route('**/api/autonomy/state', async (route) => {
    if (route.request().method() === 'POST') {
      requested = true;
      await hold;
      return route.fulfill({ status: 202, json: { id: 'check' } });
    }
    return route.fulfill({
      json: {
        version: 2,
        summaries: [],
        proposals: {},
        actions: requested
          ? {
              check: {
                id: 'check',
                kind: 'cluster_maintenance',
                responsibility: 'cluster',
                status: 'pending',
                dueAt: 0,
                createdAt: 0,
                updatedAt: 0,
                attempts: 0,
                payload: {},
                outcome: null,
              },
            }
          : {},
      },
    });
  });
  const check = page.getByRole('button', { name: 'Check System health now' });
  await check.click();
  await expect(check).toHaveText('Queueing…');
  await expect(check).toBeDisabled();
  release();
  await expect(check).toHaveText('Queued');
  await expect(check).toBeDisabled();
  let finishRefresh!: () => void;
  const refreshWait = new Promise<void>((resolve) => {
    finishRefresh = resolve;
  });
  await page.route('**/api/autonomy/config', async (route) => {
    await refreshWait;
    return route.fulfill({ json: defaultConfig() });
  });
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(
    page.getByRole('button', { name: 'Refreshing…', exact: true }),
  ).toBeDisabled();
  finishRefresh();
  await expect(
    page.getByRole('button', { name: 'Refresh', exact: true }),
  ).toBeEnabled();
  await expect(
    page.getByRole('status').filter({ hasText: 'Up to date.' }),
  ).toBeVisible();
});

test('Memory search rejects stale results and offers a clear path back to all facts', async ({
  page,
}) => {
  await openApp(page);
  let releaseSlow!: () => void;
  const slow = new Promise<void>((resolve) => {
    releaseSlow = resolve;
  });
  let slowStarted = false;
  let slowFinished = false;
  await page.route('**/api/memory/memories*', async (route) => {
    const query = new URL(route.request().url()).searchParams.get('q');
    if (query === 'slow') {
      slowStarted = true;
      await slow;
    }
    await route.fulfill({
      json: {
        items:
          query === 'none'
            ? []
            : [
                {
                  id: query || 'all',
                  text: query ? `Result for ${query}` : 'All saved facts',
                },
              ],
        total: query === 'none' ? 0 : 1,
        limit: 25,
        offset: 0,
      },
    });
    if (query === 'slow') slowFinished = true;
  });
  const memory = await openAdvancedSettings(page, 'Memory Center');
  await page.getByRole('tab', { name: 'Advanced facts' }).click();
  const search = page.getByRole('searchbox', { name: 'Search memories' });
  await search.fill('slow');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect.poll(() => slowStarted).toBe(true);
  await expect(memory.getByRole('status')).toContainText(
    'Loading remembered facts',
  );
  await search.fill('fast');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(
    page.getByText('Result for fast', { exact: true }),
  ).toBeVisible();
  releaseSlow();
  await expect.poll(() => slowFinished).toBe(true);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(
    page.getByText('Result for fast', { exact: true }),
  ).toBeVisible();
  await expect(page.getByText('Result for slow', { exact: true })).toHaveCount(
    0,
  );
  await search.fill('none');
  await page.getByRole('button', { name: 'Search', exact: true }).click();
  await expect(
    page.getByText('No results. Try another search or clear the filters.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Clear search' }).click();
  await expect(search).toHaveValue('');
  await expect(
    page.getByText('All saved facts', { exact: true }),
  ).toBeVisible();
});

test('Knowledge Pages and sources open readable dialogs and return keyboard focus', async ({
  page,
}, testInfo) => {
  await openApp(page);
  await page.route('**/api/memory/pages', (route) =>
    route.fulfill({
      json: {
        items: [
          {
            id: 'page',
            name: 'Project decisions',
            description: 'A useful summary',
          },
        ],
        total: 1,
      },
    }),
  );
  await page.route('**/api/memory/pages/page', (route) =>
    route.fulfill({
      json: {
        id: 'page',
        name: 'Project decisions',
        body:
          '## Working preferences\n\nUse **concise answers**.\n\n' +
          'Keep useful context.\n\n'.repeat(30),
      },
    }),
  );
  await page.route('**/api/memory/sources?*', (route) =>
    route.fulfill({
      json: { items: [{ id: 'source-1' }], total: 1, limit: 25, offset: 0 },
    }),
  );
  await page.route('**/api/memory/sources/source-1', (route) =>
    route.fulfill({
      json: {
        id: 'source-1',
        original_text: 'Original conversation with a useful preference.',
      },
    }),
  );
  await openAdvancedSettings(page, 'Memory Center');
  const trigger = page.getByRole('button', { name: /Project decisions/ });
  await trigger.focus();
  await page.keyboard.press('Enter');
  const detail = page.getByRole('dialog', {
    name: 'Knowledge Page',
    exact: true,
  });
  await expect(
    detail.getByRole('heading', { name: 'Working preferences' }),
  ).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await assertFits(page);
  await settleTransitions(page);
  expect(
    await detail
      .locator('.prose')
      .evaluate((el) => el.scrollWidth - el.clientWidth),
  ).toBeLessThanOrEqual(1);
  expect(
    (
      await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
        .analyze()
    ).violations,
  ).toEqual([]);
  await page.screenshot({
    path: testInfo.outputPath('knowledge-page-large-text.png'),
  });
  await page.keyboard.press('Escape');
  await expect(trigger).toBeFocused();
  await page.getByRole('tab', { name: 'Sources', exact: true }).click();
  const source = page.getByRole('button', { name: /source-1/ });
  await source.click();
  await expect(
    page.getByRole('dialog', { name: 'Memory source' }),
  ).toContainText('Original conversation');
  await page.keyboard.press('Escape');
  await expect(source).toBeFocused();
});

const conversations = [1, 2].map((id) => ({
  id: `review-${id}`,
  name: `Review conversation ${id}`,
  messages: [],
  folderId: null,
  updatedAt: id,
}));

test('profile files stay local through review and a lost response never retries', async ({
  page,
}, testInfo) => {
  await openApp(page, conversations);
  let attempts = 0;
  await page.route('**/api/profile/import', async (route) => {
    attempts++;
    await route.abort();
  });
  await openAdvancedSettings(page, 'Memory Center');
  const choose = async (text: string) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Import profile JSON' }).click();
    await (
      await chooser
    ).setFiles({
      name: 'preferences.json',
      mimeType: 'application/json',
      buffer: Buffer.from(text),
    });
  };
  await choose('{bad file');
  await expect(page.getByText(/Choose a JSON profile/)).toBeVisible();
  const entry = { label: 'Writing style', memory: 'Prefer short paragraphs.' };
  await choose(JSON.stringify({ entries: [entry, entry] }));
  await expect(page.getByText(/unique label/)).toBeVisible();
  const file = JSON.stringify({ mode: 'replace', entries: [entry] });
  await choose(file);
  const preview = page.getByRole('group', { name: 'Review profile' });
  await expect(preview).toContainText(entry.memory);
  const commit = preview.getByRole('button', { name: 'Replace profile' });
  await expect(commit).toBeDisabled();
  await preview.getByRole('checkbox').check();
  await expect(commit).toBeEnabled();
  await commit.scrollIntoViewIfNeeded();
  await assertFits(page);
  await page.screenshot({ path: testInfo.outputPath('profile-review.png') });
  await preview.getByRole('button', { name: 'Cancel' }).click();
  await expect(preview).toBeHidden();
  await choose(file);
  await expect(commit).toBeDisabled();
  expect(attempts).toBe(0);
  await preview.getByRole('checkbox').check();
  await commit.click();
  await expect(page.getByText(/Could not confirm the import/)).toBeVisible();
  await expect(preview).toBeHidden();
  expect(attempts).toBe(1);
});

test('a saved automation result has its own draft and opens the right controls', async ({
  page,
}, testInfo) => {
  await openApp(page, conversations);
  const note =
    'Calendar · deferred · 2026-11-09T14:02:00.000Z\n\nReconnect your calendar.\n\n• Calendar access expired.';
  const runId = 'run_calendar';
  const time = Date.parse('2026-11-09T14:02:00.000Z');
  const outcome = { status: 'deferred', summary: 'Reconnect your calendar.' };
  await page.route('**/api/autonomy/state', (route) =>
    route.fulfill({
      json: {
        version: 2,
        proposals: {},
        actions: {
          check: {
            id: 'check',
            responsibility: 'calendar',
            kind: 'calendar_discovery',
            status: 'failed',
            updatedAt: time,
            runId,
            outcome,
          },
        },
      },
    }),
  );
  await page.route('**/api/autonomy/discuss', (route) =>
    route.fulfill({
      json: {
        id: 'discussion-1',
        name: 'Calendar result',
        folderId: null,
        discussion: {
          runId,
          note,
          result: {
            title: 'Calendar',
            responsibility: 'calendar',
            completedAt: time,
            ...outcome,
            evidence: ['Calendar access expired.'],
          },
        },
        messages: [{ id: 'seed', role: 'assistant', content: note }],
      },
    }),
  );
  let sends = 0;
  page.on('request', (request) => {
    if (
      request.method() === 'POST' &&
      request.url().endsWith('/api/chat/async')
    )
      sends++;
  });
  await openSidebar(page);
  const first = page.getByRole('button', {
    name: 'Review conversation 1',
    exact: true,
  });
  await first.click();
  const composer = page.getByRole('textbox', { name: 'Message', exact: true });
  await composer.fill('Private draft for the first chat');
  await navigate(page, 'Autonomy');
  await chooseAutomationArea(page, 'Calendar');
  await page.getByRole('button', { name: 'Discuss in chat' }).click();
  await expect(page.getByText(/Calendar access expired/)).toBeVisible();
  await expect(composer).toHaveValue('');
  await expect(page.getByText('Saved result · Tools off')).toBeVisible();
  const result = page.getByRole('article', { name: 'Saved automation result' });
  await expect(result.getByText('Blocked', { exact: true })).toBeVisible();
  await expect(result.locator('time')).toHaveAttribute(
    'datetime',
    new Date(time).toISOString(),
  );
  await expect(result.locator('time')).toContainText('Nov 9, 2026');
  await assertFits(page);
  await page.screenshot({ path: testInfo.outputPath('saved-result.png') });
  await composer.fill('What can I check?');
  await navigate(page, 'Autonomy');
  await chooseAutomationArea(page, 'Home');
  await navigate(page, 'Chat');
  await page.getByRole('button', { name: 'Open Autonomy' }).click();
  await expect(page.getByRole('article', { name: 'Calendar' })).toBeVisible();
  await navigate(page, 'Chat');
  await expect(composer).toHaveValue('What can I check?');
  if (!(await first.isVisible())) await openSidebar(page);
  await first.click();
  await expect(composer).toHaveValue('Private draft for the first chat');
  await expect(page.getByText('Saved result · Tools off')).toHaveCount(0);
  expect(sends).toBe(0);
});

test('conversation selection reaches Chat and failed deletion preserves history', async ({
  page,
}) => {
  await openApp(page, conversations);
  if (page.viewportSize()!.width >= 768) await navigate(page, 'Autonomy');
  await openSidebar(page);
  await page
    .getByRole('button', { name: 'Review conversation 1', exact: true })
    .click();
  await expect(
    page.getByRole('tabpanel', { name: 'Chat', exact: true }),
  ).toBeVisible();
  if (page.viewportSize()!.width < 768) await openSidebar(page);
  let fail = true;
  await page.route('**/api/conversations/review-1', (route) =>
    route.fulfill({ status: fail ? 503 : 200, json: {} }),
  );
  await chooseConversationAction(page, 'Review conversation 1', 'Delete…');
  await page
    .getByRole('button', { name: 'Confirm delete', exact: true })
    .click();
  await expect(page.locator('.app-sidebar [role="alert"]')).toContainText(
    'It is still in your history',
  );
  await expect(
    page.getByRole('button', { name: 'Confirm delete', exact: true }),
  ).toBeEnabled();
  await page.getByRole('button', { name: 'Cancel delete' }).click();
  await expect(
    page.getByRole('button', { name: 'Review conversation 1', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', {
      name: 'Actions for Review conversation 1',
      exact: true,
    }),
  ).toBeFocused();
  fail = false;
  await chooseConversationAction(page, 'Review conversation 1', 'Delete…');
  await page
    .getByRole('button', { name: 'Confirm delete', exact: true })
    .click();
  await expect(
    page.getByRole('button', { name: 'Review conversation 1', exact: true }),
  ).toHaveCount(0);
});

test('failed rename retains the edit and a partial clear keeps failed conversations', async ({
  page,
}) => {
  await openApp(page, conversations);
  await openSidebar(page);
  let fail = true;
  await page.route('**/api/conversations/review-*', (route) =>
    route.fulfill({
      status: fail && route.request().url().endsWith('review-1') ? 503 : 200,
      json: {},
    }),
  );
  await chooseConversationAction(page, 'Review conversation 1', 'Rename');
  const name = page.getByRole('textbox', { name: 'Conversation name' });
  await name.fill('Renamed conversation');
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(page.locator('.app-sidebar [role="alert"]')).toContainText(
    'Could not save the name',
  );
  await expect(name).toHaveValue('Renamed conversation');
  fail = false;
  await page.getByRole('button', { name: 'Save name' }).click();
  await expect(
    page.getByRole('button', { name: 'Renamed conversation', exact: true }),
  ).toBeVisible();
  fail = true;
  await page
    .getByRole('button', { name: 'Clear Conversations', exact: true })
    .click();
  await page.getByRole('button', { name: 'Confirm clear' }).click();
  await expect(page.locator('.app-sidebar [role="alert"]')).toContainText(
    'Could not delete 1 conversation',
  );
  await expect(
    page.getByRole('button', { name: 'Renamed conversation', exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Review conversation 2', exact: true }),
  ).toHaveCount(0);
});

test('an app update preserves the current draft until Reload is chosen', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const worker = Object.assign(new EventTarget(), {
      state: 'installing',
      postMessage() {},
    });
    const registration = Object.assign(new EventTarget(), {
      installing: worker,
      update() {},
    });
    Object.defineProperty(navigator, 'serviceWorker', {
      configurable: true,
      value: {
        controller: worker,
        register: async () => registration,
      },
    });
    (window as any).simulateUpdate = () => {
      registration.dispatchEvent(new Event('updatefound'));
      worker.state = 'activated';
      worker.dispatchEvent(new Event('statechange'));
    };
  });
  await openApp(page);
  const composer = page.getByPlaceholder('Send a message...');
  await composer.fill('Keep my unfinished message');
  await page.evaluate(() => (window as any).simulateUpdate());
  const update = page.getByRole('complementary', { name: 'App update' });
  await expect(update).toBeVisible();
  await assertFits(page);
  await expect(composer).toHaveValue('Keep my unfinished message');
  await update.getByRole('button', { name: 'Later' }).click();
  await expect(update).toBeHidden();
  await expect(composer).toHaveValue('Keep my unfinished message');
  await page.reload();
  await composer.fill('Reload deliberately');
  await page.evaluate(() => (window as any).simulateUpdate());
  await Promise.all([
    page.waitForEvent('load'),
    update.getByRole('button', { name: 'Reload' }).click(),
  ]);
  await expect(composer).toHaveValue('');
});

test('Connections reflows populated services and recovers a failed refresh', async ({
  page,
}, testInfo) => {
  await openApp(page);
  await openAdvancedSettings(page, 'Connections');
  await expect(
    page.getByRole('heading', { name: 'Gmail', exact: true }),
  ).toBeVisible();
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await page.emulateMedia({ contrast: 'more', reducedMotion: 'reduce' });
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await settleTransitions(page);
    await assertFits(page);
    expect(
      await page
        .getByRole('dialog', { name: 'Connections', exact: true })
        .locator('.app-page')
        .evaluate((el) => el.scrollWidth - el.clientWidth),
    ).toBeLessThanOrEqual(1);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze()
      ).violations,
    ).toEqual([]);
  }
  await page.screenshot({
    path: testInfo.outputPath('connections-large-text.png'),
  });
  let fail = true;
  await page.route('**/api/google-workspace/connections', (route) =>
    route.fulfill({ status: fail ? 503 : 200, json: { connections: [] } }),
  );
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: 'Connection status is temporarily unavailable' }),
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Gmail', exact: true }),
  ).toBeVisible();
  fail = false;
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(
    page.getByText(
      'No Google services are available yet. Use Refresh to check again.',
    ),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Go to Chat', exact: true }).click();
  await expect(
    page.getByRole('tabpanel', { name: 'Chat', exact: true }),
  ).toBeVisible();
});

test('Autonomy reports failed cancellation and retains action evidence after refresh failure', async ({
  page,
}) => {
  await openApp(page);
  await page.route('**/api/autonomy/state', (route) => {
    if (route.request().method() === 'POST')
      return route.fulfill({ status: 503, json: {} });
    return route.fulfill({
      json: {
        version: 2,
        actions: {
          active: {
            id: 'active',
            kind: 'cluster_maintenance',
            responsibility: 'cluster',
            status: 'running',
            dueAt: Date.now(),
            createdAt: Date.now(),
            updatedAt: Date.now(),
            attempts: 1,
            payload: {},
            outcome: null,
          },
        },
        summaries: [],
        proposals: {},
      },
    });
  });
  await navigate(page, 'Autonomy');
  await chooseAutomationArea(page, 'System health');
  await expect(
    page.getByText('Check in progress', { exact: true }),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Stop action', exact: true }).click();
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: /The request could not be completed/ }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Stop action', exact: true }),
  ).toBeEnabled();
  await page.route('**/api/autonomy/state', (route) =>
    route.fulfill({ status: 503, json: {} }),
  );
  await page.getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect(
    page.getByRole('alert').filter({ hasText: /last saved activity/ }),
  ).toBeVisible();
  await expect(
    page.getByText('Check in progress', { exact: true }),
  ).toBeVisible();
});

test('desktop image presets dismiss when keyboard focus leaves the popover', async ({
  page,
}) => {
  test.skip(
    page.viewportSize()!.width < 768,
    'Compact layouts use modal sheets.',
  );
  await openApp(page);
  await navigate(page, 'Create');
  await page.getByRole('button', { name: 'Presets' }).click();
  const panel = page.getByRole('dialog');
  await expect(panel).toBeVisible();
  const controls = panel.locator(
    'button:visible, select:visible, input:visible, textarea:visible',
  );
  await controls.last().focus();
  await page.keyboard.press('Tab');
  await expect(panel).toBeHidden();
});

test('saved image history survives failed deletion and clearing', async ({
  page,
}) => {
  await openApp(page);
  let fail = true;
  let deletions = 0;
  let exists = true;
  const entry = {
    id: 'saved-creation',
    mode: 'generate',
    prompt: 'A quiet mountain lake',
    model: 'gpt-image-2.6-sunburst',
    params: {},
    inputImages: [],
    maskImage: null,
    outputImageIds: ['abcdef01-1234-5678-9012-abcdef012345'],
    createdAt: Date.now(),
  };
  await page.route('**/api/generated-image/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: readFileSync(resolve(__dirname, '../../public/favicon.png')),
    }),
  );
  await page.route('**/api/images/history*', (route) => {
    if (route.request().method() === 'GET')
      return route.fulfill({ json: { history: exists ? [entry] : [] } });
    deletions++;
    if (!fail) exists = false;
    return route.fulfill({ status: fail ? 503 : 200, json: {} });
  });
  await navigate(page, 'Create');
  await page.getByRole('button', { name: 'History', exact: true }).click();
  const history = page.getByRole('dialog', { name: 'Session history' });
  const saved = history.getByRole('button', {
    name: 'Restore saved generate creation',
  });
  await expect(saved).toBeVisible();
  page.once('dialog', (dialog) => dialog.dismiss());
  await history.getByRole('button', { name: 'Delete entry' }).click();
  expect(deletions).toBe(0);
  page.once('dialog', (dialog) => dialog.accept());
  await history.getByRole('button', { name: 'Delete entry' }).click();
  await expect(history.getByRole('alert')).toContainText(
    'Your history is unchanged',
  );
  await expect(saved).toBeVisible();
  await history.getByRole('button', { name: 'Clear all history' }).click();
  await history
    .getByRole('button', { name: 'Clear history', exact: true })
    .click();
  await expect(history.getByRole('alert')).toContainText('Could not clear');
  await expect(saved).toBeVisible();
  fail = false;
  page.once('dialog', (dialog) => dialog.accept());
  await history.getByRole('button', { name: 'Delete entry' }).click();
  await expect(saved).toHaveCount(0);
});

test('a delayed Memory detail never interrupts another destination', async ({
  page,
}) => {
  await openApp(page);
  let release!: () => void;
  let started = false;
  let completed = false;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/memory/pages', (route) =>
    route.fulfill({
      json: { items: [{ id: 'slow-page', name: 'Slow page' }], total: 1 },
    }),
  );
  await page.route('**/api/memory/pages/slow-page', async (route) => {
    started = true;
    await pending;
    await route.fulfill({
      json: { id: 'slow-page', name: 'Slow page', body: 'A delayed result' },
    });
    completed = true;
  });
  await openAdvancedSettings(page, 'Memory Center');
  await page.getByRole('button', { name: /Slow page/ }).click();
  await expect.poll(() => started).toBe(true);
  await closeAppSettings(page);
  await navigate(page, 'Create');
  release();
  await expect.poll(() => completed).toBe(true);
  await page.evaluate(() => new Promise(requestAnimationFrame));
  await expect(
    page.getByRole('dialog', { name: 'Knowledge Page', exact: true }),
  ).toHaveCount(0);
  await expect(
    page.getByRole('tabpanel', { name: 'Create', exact: true }),
  ).toBeVisible();
});

test('Autonomy turns instructions into a reviewable rule and retains failed saves', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const config = defaultConfig();
  config.enabled = false;
  await page.route('**/api/autonomy/config', (route) =>
    route.fulfill({ json: config }),
  );
  let reads = 0;
  let writes = 0;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  const { rules: _rules, ...base } = config.responsibilities.lighting;
  const plan = {
    type: 'lighting_rule',
    rule: {
      ...base,
      id: 'steelers',
      title: 'Steelers kickoff',
      team: 'Pittsburgh Steelers',
      sports: ['football'],
      scene: 'Go Steelers!',
      weekdays: [6, 0, 3],
      months: [9, 10, 11, 12, 1, 2],
      intervalSeconds: 3600,
    },
  };
  await page.route('**/api/autonomy/plan', async (route) => {
    if (route.request().method() === 'PUT') {
      writes++;
      if (writes === 1) return route.fulfill({ status: 503, json: {} });
      config.responsibilities.lighting.rules = [plan.rule as any];
      return route.fulfill({ json: config });
    }
    reads++;
    if (reads === 1) {
      await pending;
      return route.fulfill({
        json: {
          type: 'clarify',
          message: 'Should the lights change at kickoff?',
        },
      });
    }
    expect(route.request().postDataJSON().instructions).toContain('At kickoff');
    return route.fulfill({ json: plan });
  });
  await navigate(page, 'Autonomy');
  await page.getByText('Add automation', { exact: true }).click();
  await page
    .getByLabel('What should Daedalus do?')
    .fill(
      'Set Go Steelers! lights on Sundays, Mondays and Thursdays, September through February.',
    );
  await page.getByRole('button', { name: 'Preview automation' }).click();
  await expect(
    page.getByRole('button', { name: 'Reading instructions…' }),
  ).toBeDisabled();
  release();
  await page.getByLabel('Your answer').fill('At kickoff');
  await page.getByRole('button', { name: 'Preview automation' }).click();
  await expect(
    page.getByText('Sun, Mon, Thu · Sep, Oct, Nov, Dec, Jan, Feb (Eastern)', {
      exact: true,
    }),
  ).toBeVisible();
  expect(writes).toBe(0);
  const save = page.getByRole('button', {
    name: 'Save automation',
    exact: true,
  });
  await save.click();
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: 'Your changes have not been confirmed' }),
  ).toBeVisible();
  await expect(save).toBeEnabled();
  await expect(page.getByLabel('What should Daedalus do?')).toHaveValue(
    /Go Steelers!/,
  );
  await expect(
    page
      .getByRole('alert')
      .filter({ hasText: 'Could not save. Your draft is still here' }),
  ).toBeVisible();
  const accessibility = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(accessibility.violations).toEqual([]);
  await page
    .getByRole('region', { name: 'Describe an automation' })
    .screenshot({ path: testInfo.outputPath('autonomy-instructions.png') });

  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await assertFits(page);
  await page.screenshot({
    path: testInfo.outputPath('autonomy-instructions-preview.png'),
  });
  await save.click();
  await expect(page.getByLabel('What should Daedalus do?')).toHaveValue('');
  expect(writes).toBe(2);
});

test('Autonomy explains preview failures and intentional blocks while retaining the draft', async ({
  page,
}) => {
  await openApp(page);
  await page.route('**/api/autonomy/config', (route) =>
    route.fulfill({ json: defaultConfig() }),
  );
  const errors = [
    {
      status: 502,
      json: {
        code: 'service_authentication',
        error:
          'The backend rejected access to automation planning. Check the internal service authentication settings, then preview again.',
      },
    },
    {
      status: 422,
      json: {
        code: 'operation_unavailable',
        error:
          'This automation is blocked because pod deletion requires approval. Review the Kubernetes service permissions, then preview again.',
      },
    },
    {
      status: 200,
      json: {
        type: 'unsupported',
        message:
          'Pod deletion requires interactive approval. Review the Kubernetes service permissions, then preview again.',
      },
    },
  ];
  let attempts = 0;
  await page.route('**/api/autonomy/plan', (route) => {
    expect(route.request().method()).toBe('POST');
    return route.fulfill(errors[attempts++]);
  });
  await navigate(page, 'Autonomy');
  await page.getByText('Add automation', { exact: true }).click();
  const composer = page.getByRole('region', { name: 'Describe an automation' });
  const instructions =
    'Clean up pods across all Kubernetes namespaces where their status is "Completed"';
  const input = composer.getByLabel('What should Daedalus do?');
  await input.fill(instructions);
  for (const outcome of errors) {
    await composer.getByRole('button', { name: 'Preview automation' }).click();
    const message =
      outcome.status === 200
        ? `Automation blocked: ${outcome.json.message}`
        : outcome.json.error!;
    await expect(
      composer.getByRole(outcome.status === 200 ? 'status' : 'alert'),
    ).toHaveText(message);
    await expect(input).toHaveValue(instructions);
    await expect(
      composer.getByRole('button', { name: 'Save automation', exact: true }),
    ).toHaveCount(0);
  }
});

test('Autonomy shows the owner handoff without briefing or audit dumps', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const note =
    'Document search is blocked because its collection cannot load into memory. Raise the querynode memory limit to 32Gi in your deployment chart; I cannot deploy that chart from here. After deployment, rerun ingestion and check that a document search answers.';
  const dump = 'DIAGNOSTIC_DUMP '.repeat(500);
  await page.route('**/api/autonomy/state', (route) =>
    route.fulfill({
      json: {
        version: 2,
        actions: {
          issue: {
            id: 'issue',
            kind: 'cluster_maintenance',
            responsibility: 'cluster',
            status: 'failed',
            dueAt: 0,
            createdAt: 0,
            updatedAt: 1,
            attempts: 1,
            payload: {},
            outcome: {
              reportVersion: 1,
              status: 'deferred',
              summary: note,
              evidence: [{ description: dump }],
              skipped: [dump],
              recommendations: [dump],
            },
          },
        },
        summaries: Array.from({ length: 100 }, (_, n) => ({
          id: String(n),
          date: '2026-11-09',
          createdAt: n,
          title: 'Daily summary',
          message: dump,
          items: [
            { responsibility: 'cluster', status: 'partial', summary: dump },
          ],
        })),
        proposals: {
          idea: {
            id: 'idea',
            title: 'Check ingestion after deployment',
            benefit:
              'Confirm that document search recovers after the deployment.',
            trigger: dump,
            actions: dump,
            requiredAccess: dump,
            limits: dump,
            status: 'proposed',
            updatedAt: 0,
          },
        },
      },
    }),
  );
  await navigate(page, 'Autonomy');
  await chooseAutomationArea(page, 'System health');
  await expect(page.getByTestId('autonomy-note')).toHaveText(note);
  await expect(page.getByText('Latest briefing', { exact: true })).toHaveCount(
    0,
  );
  expect(await page.locator('body').textContent()).not.toContain(
    'DIAGNOSTIC_DUMP',
  );
  await expect(page.getByLabel('What should Daedalus do?')).toBeHidden();
  await expect(page.getByText('Blocked', { exact: true })).toBeVisible();
  await expect(
    page.getByText('Check ingestion after deployment', { exact: true }),
  ).toBeHidden();
  const ideas = page.locator('summary').filter({ hasText: 'Ideas' });
  await ideas.focus();
  await ideas.press('Enter');
  await expect(
    page.getByText('Check ingestion after deployment', { exact: true }),
  ).toBeVisible();
  expect(await page.locator('body').textContent()).not.toContain(
    'DIAGNOSTIC_DUMP',
  );
  await ideas.press('Enter');
  await assertFits(page);
  await page.screenshot({ path: testInfo.outputPath('autonomy-handoff.png') });
});

test('Autonomy previews HTML reports and renders only open history entries', async ({
  page,
}) => {
  await openApp(page);
  const html = '<!doctype html><html><body><h1>Daily checks</h1></body></html>';
  const outcome = { status: 'completed', reportVersion: 1, summary: html };
  await page.route('**/api/autonomy/state', (route) =>
    route.fulfill({
      json: {
        version: 2,
        proposals: {},
        actions: {
          check: {
            id: 'check',
            responsibility: 'cluster',
            status: 'completed',
            updatedAt: 1,
            outcome,
          },
        },
      },
    }),
  );
  await page.route('**/api/autonomy/state?history=cluster', (route) =>
    route.fulfill({
      json: {
        results: [
          { ...outcome, runId: 'current', evidence: [] },
          {
            ...outcome,
            runId: 'previous',
            summary: `\`\`\`html\n${html}\n\`\`\``,
            evidence: [],
          },
        ],
      },
    }),
  );
  await navigate(page, 'Autonomy');
  await chooseAutomationArea(page, 'System health');
  const note = page.getByTestId('autonomy-note');
  const preview = 'iframe[title="HTML Preview"]';
  await expect(note.locator(preview)).toHaveAttribute(
    'sandbox',
    'allow-scripts',
  );
  await expect(note.frameLocator(preview).getByRole('heading')).toHaveText(
    'Daily checks',
  );
  await note.getByRole('button', { name: 'View fullscreen' }).click();
  const viewer = page.getByRole('dialog', { name: 'Response document' });
  await expect(viewer.locator(preview)).toHaveAttribute('srcdoc', html);
  await viewer.getByRole('button', { name: 'Close fullscreen' }).click();
  await note.getByRole('button', { name: 'Code', exact: true }).click();
  await expect(note.locator('pre code')).toHaveText(html);
  await page.getByText('Run history and evidence', { exact: true }).click();
  const entries = page
    .getByRole('article', { name: 'System health' })
    .locator('ol > li > details');
  await expect(entries.first().locator(preview)).toHaveAttribute(
    'srcdoc',
    html,
  );
  await expect(entries.last().locator(preview)).toHaveCount(0);
  await entries.last().locator('summary').click();
  await expect(entries.last().locator(preview)).toHaveAttribute('srcdoc', html);
  await assertFits(page);
});

test('Custom automations show individual last runs and results', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const config = defaultConfig();
  config.responsibilities.automations.rules = [
    ['cleanup', 'Completed pod cleanup'],
    ['weather', 'Morning forecast'],
  ].map(([id, title]) => ({
    id,
    title,
    instructions:
      id === 'cleanup'
        ? 'Remove Completed pods across all namespaces.'
        : 'Check the morning forecast.',
    allowedTools: ['private_tool_name'],
    enabled: true,
    intervalSeconds: 86400,
    dailyTimes: ['02:00'],
    catchUpMinutes: 15,
    weekdays: [0, 1, 2, 3, 4, 5, 6],
    months: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
  }));
  await page.route('**/api/autonomy/config', (route) =>
    route.fulfill({ json: config }),
  );
  const lastRunAt = Date.parse('2026-11-15T07:05:00Z');
  await page.route('**/api/autonomy/state', (route) =>
    route.fulfill({
      json: {
        version: 2,
        actions: Object.fromEntries(
          ['cleanup', 'weather'].map((ruleId) => [
            ruleId,
            {
              id: ruleId,
              kind: 'automation',
              responsibility: 'automations',
              status: ruleId === 'cleanup' ? 'completed' : 'failed',
              dueAt: lastRunAt - 1000,
              createdAt: lastRunAt - 1000,
              updatedAt: lastRunAt,
              lastRunAt,
              attempts: 1,
              payload: { ruleId },
              outcome: {
                status: ruleId === 'cleanup' ? 'completed' : 'failed',
                reportVersion: 1,
                summary:
                  ruleId === 'cleanup'
                    ? 'Removed **12** completed pods.\nNo completed pods remain.'
                    : 'The weather service is unavailable.',
              },
            },
          ]),
        ),
        proposals: {},
        runningCount: 0,
        queuedCount: 0,
      },
    }),
  );
  await navigate(page, 'Autonomy');
  await expect(
    page
      .getByRole('group', { name: 'Morning forecast' })
      .getByText('Failed', { exact: true }),
  ).toBeVisible();
  const tasks = page.getByLabel('Choose a task');
  if (await tasks.isVisible()) await tasks.selectOption('cleanup');
  else
    await page
      .getByRole('button', { name: 'Open Completed pod cleanup' })
      .click();
  await expect(
    page.getByRole('group', { name: 'Morning forecast' }),
  ).toHaveCount(0);
  const cleanup = page.getByRole('group', { name: 'Completed pod cleanup' });
  await expect(cleanup.getByRole('heading')).toHaveCount(1);
  await expect(cleanup.getByText('Succeeded', { exact: true })).toBeVisible();
  await expect(cleanup.locator('time')).toHaveText('Nov 15, 2:05 AM EST');
  const summary = cleanup.getByText('Removed 12 completed pods.');
  await expect(summary.locator('strong')).toHaveText('12');
  await expect(summary).toHaveCSS('white-space', 'pre-wrap');
  await cleanup.getByRole('button', { name: 'View fullscreen' }).click();
  const reader = page.getByRole('dialog', { name: 'Response document' });
  await expect(reader.getByText('Removed 12 completed pods.')).toBeVisible();
  await reader.getByRole('button', { name: 'Close fullscreen' }).click();
  expect(await page.locator('body').textContent()).not.toMatch(
    /Awaiting first check|private_tool_name/,
  );
  await assertFits(page);
  await page.screenshot({
    path: testInfo.outputPath('custom-automation-results.png'),
  });
  await cleanup.getByText('Task settings', { exact: true }).click();
  const edit = cleanup.getByRole('button', {
    name: 'Edit Completed pod cleanup',
  });
  await edit.press('Enter');
  await expect(cleanup.getByLabel('Name', { exact: true })).toBeFocused();
  await expect(
    cleanup.getByRole('textbox', { name: /^Local times/ }),
  ).toHaveValue('02:00');
  await cleanup.getByRole('button', { name: 'Cancel edit' }).press('Space');
  await expect(edit).toBeFocused();
  await page.route(
    '**/api/autonomy/state?history=automations&ruleId=cleanup',
    (route) =>
      route.fulfill({
        json: {
          results: [
            {
              status: 'uncertain',
              summary: 'Execution stopped without a verified result.',
              verified: true,
              completedAt: lastRunAt,
              evidence: [],
            },
          ],
        },
      }),
  );
  await cleanup
    .getByText('Run history and evidence', { exact: true })
    .press('Enter');
  await expect(
    cleanup.getByText('Stopped · unverified', { exact: true }),
  ).toBeVisible();
  await cleanup.getByText('Run details', { exact: true }).click();
  await expect(
    cleanup.getByText('Reviewed by you', { exact: true }),
  ).toBeVisible();
  await expect(cleanup.getByText(/Reconcile remote state/)).toBeVisible();
  await assertFits(page);
  const audit = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(audit.violations).toEqual([]);
});
