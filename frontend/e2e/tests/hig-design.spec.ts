import { branding } from '../../generated/branding';
import {
  openApp,
  openAdvancedSettings,
  openAppSettings,
  closeAppSettings,
  navigate,
  openSidebar,
  closeSidebarButton,
  settleTransitions,
  assertFits,
  chooseAutomationArea,
} from '../helpers/design';

import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Locator } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import sharp from 'sharp';

test.use({ serviceWorkers: 'block' });

const IPHONE_17_PRO = { width: 402, height: 874 } as const;

function readMaterial(surface: Locator) {
  return surface.evaluate((element) => {
    const style = getComputedStyle(element);
    const channels = style.backgroundColor.match(/[\d.]+/g)!.map(Number);
    return {
      opacity: channels[3] ?? 1,
      reflection: style.backgroundImage,
      filter:
        style.backdropFilter ||
        style.getPropertyValue('-webkit-backdrop-filter'),
    };
  });
}

async function expectSolid(surface: Locator) {
  await expect(surface).toBeVisible();
  expect(await readMaterial(surface)).toEqual({
    opacity: 1,
    reflection: 'none',
    filter: 'none',
  });
}

async function expectSingleLine(labels: Locator) {
  const wrapped = await labels.evaluateAll((elements) =>
    elements
      .filter(
        (el) =>
          el.getBoundingClientRect().height >
          parseFloat(getComputedStyle(el).lineHeight) + 1,
      )
      .map((el) => el.textContent),
  );
  expect(wrapped).toEqual([]);
}

test('Alaska diagrams and charts follow the selected appearance', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const conversation = {
    id: 'alaska-diagrams',
    name: 'Palette diagrams',
    folderId: null,
    messages: [
      {
        role: 'assistant',
        content: [
          '```mermaid\ngraph LR\n A[Start] --> B[Reply]\n```',
          '<chart>{"Label":"Example","ChartType":"BarChart","Data":[{"day":"Mon","count":2},{"day":"Tue","count":3}],"XAxisKey":"day","YAxisKey":"count"}</chart>',
        ].join('\n\n'),
      },
    ],
  };
  await page.route('**/api/session/conversationHistory', (route) =>
    route.fulfill({ json: [conversation] }),
  );
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.reload();
  await expect(page.locator('.codeblock svg .node').first()).toBeVisible();
  // Short answers are no longer collapsed; expand when this viewport does.
  const expand = page.getByRole('button', { name: 'Show Full Response' });
  if (await expand.isVisible()) await expand.click();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    const color =
      colorScheme === 'light' ? 'rgb(22, 29, 39)' : 'rgb(245, 247, 248)';
    await expect(page.locator('.codeblock .nodeLabel').first()).toHaveCSS(
      'color',
      color,
    );
    await settleTransitions(page);
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(result.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`alaska-diagrams-${colorScheme}.png`),
    });
  }

  // Mount the same diagram in dark mode after Chat has loaded Mermaid.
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
            outcome: {
              status: 'completed',
              reportVersion: 1,
              summary: conversation.messages[0].content,
            },
          },
        },
      },
    }),
  );
  await navigate(page, 'Autonomy');
  await chooseAutomationArea(page, 'System health');
  const note = page.getByTestId('autonomy-note');
  await expect(note.locator('.recharts-surface').first()).toBeVisible();
  await settleTransitions(page);
  await expect(note.locator('.codeblock svg .node')).toHaveCount(2);
  await expect(note.locator('.nodeLabel').first()).toHaveCSS(
    'color',
    'rgb(245, 247, 248)',
  );
});

test('Alaska chat colors keep messages, actions, focus, and errors readable', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const conversation = {
    id: 'alaska-colors',
    name: 'Alaska palette review',
    folderId: null,
    messages: [
      {
        role: 'user',
        content:
          'Check **bold**, *emphasis*, `inline code`, and a [link](https://example.com).',
      },
      {
        role: 'assistant',
        content:
          'A cool field with **readable text**, a [source](https://example.com), and `inline code`.\n\n```python\ndef twilight():\n    return "Alaska"\n```',
      },
      {
        role: 'assistant',
        content: '',
        errorMessages: {
          message: 'The connection was interrupted. Try again.',
          recoverable: true,
          timestamp: 1,
        },
      },
    ],
  };
  await page.route('**/api/session/conversationHistory', (route) =>
    route.fulfill({ json: [conversation] }),
  );
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.reload();
  const user = page.locator('.chat-bubble-user');
  const assistant = page.locator('.chat-bubble-assistant');
  const input = page.getByPlaceholder('Send a message...');
  await input.fill('Check the sunset action');
  const send = page.getByRole('button', { name: 'Send message', exact: true });

  for (const theme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme: theme });
    await expect(page.locator('html')).toHaveAttribute('data-theme', theme);
    await settleTransitions(page);
    await expect(user).toHaveCSS('background-color', 'rgb(76, 109, 139)');
    await expect(user.locator('p')).toHaveCSS('color', 'rgb(245, 247, 248)');
    // Reading surfaces stay opaque beneath the translucent control layer.
    await expectSolid(assistant);
    await expect(assistant.locator('p').first()).toHaveCSS(
      'color',
      theme === 'light' ? 'rgb(22, 29, 39)' : 'rgb(245, 247, 248)',
    );
    await expect(send).toHaveCSS('background-color', 'rgb(245, 163, 95)');
    await expect(send).toHaveCSS('color', 'rgb(22, 29, 39)');
    // Inline code is set in the mono face; Markdown backticks are not shown.
    expect(
      await assistant
        .locator('code', { hasText: 'inline code' })
        .evaluate((code) => [
          getComputedStyle(code, '::before').content,
          getComputedStyle(code, '::after').content,
        ]),
    ).toEqual(['none', 'none']);
    // Scroll indicators follow the platform: no style sheet may restyle them
    // beyond hiding a scroller. Each engine reports the rules it applies.
    expect(
      await page.evaluate(() => {
        const restyled: string[] = [];
        const visit = (rules: CSSRuleList) => {
          for (const rule of Array.from(rules)) {
            if ('cssRules' in rule) visit((rule as CSSGroupingRule).cssRules);
            if (!(rule instanceof CSSStyleRule)) continue;
            if (
              (rule.selectorText.includes('::-webkit-scrollbar') &&
                rule.style.display !== 'none') ||
              rule.style.getPropertyValue('scrollbar-color')
            )
              restyled.push(rule.selectorText);
          }
        };
        for (const sheet of Array.from(document.styleSheets)) {
          try {
            visit(sheet.cssRules);
          } catch {
            // Cross-origin sheets are not readable; the app serves its own.
          }
        }
        return restyled;
      }),
    ).toEqual([]);
    await expect(
      page
        .getByRole('alert')
        .filter({ hasText: 'The connection was interrupted.' }),
    ).toHaveCSS('border-color', 'rgb(182, 155, 166)');
    await expect(
      page
        .getByRole('alert')
        .filter({ hasText: 'The connection was interrupted.' }),
    ).toHaveCSS('background-color', 'rgba(182, 155, 166, 0.1)');
    await send.hover();
    await expect(send).toHaveCSS('background-color', 'rgb(255, 192, 74)');
    await page.mouse.move(0, 0);
    await input.focus();
    await page.keyboard.press('Tab');
    await expect(send).toBeFocused();
    await expect(send).toHaveCSS('outline-color', 'rgb(245, 163, 95)');
    await expect(send).toHaveCSS('outline-width', '2px');

    // Check component boundaries and placeholder text, which axe does not
    // reliably include in its normal visible-text contrast scan.
    const ratios = await input.evaluate((element) => {
      const parse = (color: string) => color.match(/[\d.]+/g)!.map(Number);
      const blend = (foreground: number[], background: number[]) => {
        const alpha = foreground[3] ?? 1;
        return foreground
          .slice(0, 3)
          .map((n, i) => n * alpha + background[i] * (1 - alpha));
      };
      const backgroundBehind = (target: Element) => {
        const ancestors: Element[] = [];
        for (let node: Element | null = target; node; node = node.parentElement)
          ancestors.unshift(node);
        return ancestors.reduce(
          (background, node) =>
            blend(parse(getComputedStyle(node).backgroundColor), background),
          [255, 255, 255],
        );
      };
      const luminance = (rgb: number[]) => {
        const channels = rgb.slice(0, 3).map((n) => {
          const v = n / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return (
          channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
        );
      };
      const contrast = (a: number[], b: number[]) => {
        const first = luminance(a);
        const second = luminance(b);
        return (
          (Math.max(first, second) + 0.05) / (Math.min(first, second) + 0.05)
        );
      };
      const composer = element.closest('.chat-composer-surface')!;
      const fieldBackground = backgroundBehind(element);
      const composerBackground = backgroundBehind(composer);
      return {
        placeholder: contrast(
          blend(
            parse(getComputedStyle(element, '::placeholder').color),
            fieldBackground,
          ),
          fieldBackground,
        ),
        border: contrast(
          blend(
            parse(getComputedStyle(composer).borderColor),
            composerBackground,
          ),
          composerBackground,
        ),
      };
    });
    expect(ratios.placeholder).toBeGreaterThanOrEqual(4.5);
    expect(ratios.border).toBeGreaterThanOrEqual(3);
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(result.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`alaska-chat-${theme}.png`),
    });
  }
});

test('Settings opens without reading account data and clears only confirmed memory', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const navigation =
    page.viewportSize()!.width < 768
      ? page
          .getByRole('navigation', { name: 'Primary navigation' })
          .getByRole('button')
      : page.getByRole('tablist', { name: 'Views' }).getByRole('tab');
  await expect(navigation).toHaveText(['Chat', 'Create', 'Autonomy']);
  const requests: string[] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/api\/(memory|google-workspace|api-keys|conversations)\b/.test(path))
      requests.push(`${request.method()} ${path}`);
  });
  let fail = true;
  let release!: () => void;
  const pending = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route('**/api/memory/memories/clear', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      confirmation: 'DELETE ALL MY MEMORIES',
    });
    await pending;
    return route.fulfill(
      fail
        ? { status: 503, json: { detail: 'Incomplete cleanup' } }
        : { json: { status: 'cleared' } },
    );
  });
  const settings = await openAppSettings(page);
  await expect(settings.getByRole('radio', { name: 'System' })).toBeChecked();
  await expect(
    settings.getByRole('button', { name: 'Connections' }),
  ).toBeHidden();
  await expect(
    settings.getByRole('button', { name: 'Memory Center' }),
  ).toBeHidden();
  await expect(settings.getByText(/chat history stays intact/)).toBeVisible();
  await settleTransitions(page);
  await page.screenshot({ path: testInfo.outputPath('settings.png') });

  const clear = settings.getByRole('button', { name: 'Clear all memory' });
  const confirm = settings.getByRole('button', { name: 'Confirm clear' });
  const field = settings.getByRole('textbox', {
    name: /DELETE ALL MY MEMORIES/,
  });
  await clear.click();
  await expect(field).toBeFocused();
  await field.fill('DELETE ALL');
  await expect(confirm).toBeDisabled();
  await field.fill('DELETE ALL MY MEMORIES');
  await settings.getByRole('button', { name: 'Cancel' }).click();
  await clear.click();
  await expect(field).toHaveValue('');
  await expect(confirm).toBeDisabled();
  expect(requests).toEqual([]);

  await field.fill('DELETE ALL MY MEMORIES');
  await confirm.click();
  await expect(
    settings.getByRole('button', { name: 'Clearing…' }),
  ).toBeDisabled();
  await expect(
    settings.getByRole('button', { name: 'Close settings' }),
  ).toBeDisabled();
  await page.keyboard.press('Escape');
  await expect(settings).toBeVisible();
  release();
  await expect(settings.getByRole('alert')).toContainText('Please try again');
  await expect(settings.getByRole('status')).toHaveCount(0);
  expect(requests).toEqual(['POST /api/memory/memories/clear']);
  fail = false;
  await confirm.click();
  await expect(settings.getByRole('status')).toHaveText(
    'All memories were cleared.',
  );
  await expect(field).toBeHidden();
  expect(requests).toEqual(Array(2).fill('POST /api/memory/memories/clear'));
  await closeAppSettings(page);
  await expect(page.getByRole('tabpanel', { name: 'Chat' })).toBeVisible();
});

test('old Memory and Connections links open Settings over the selected view', async ({
  page,
}) => {
  await openApp(page);
  await navigate(page, 'Autonomy');
  for (const [view, name] of [
    ['memory', 'Memory Center'],
    ['connections', 'Connections'],
  ]) {
    await page.goto(`/?view=${view}`);
    const dialog = page.getByRole('dialog', { name, exact: true });
    await expect(dialog).toBeVisible();
    await expect(page).toHaveURL(/\/$/);
    await dialog.getByRole('button', { name: 'Close settings' }).click();
    await expect(
      page.getByRole('tabpanel', { name: 'Autonomy' }),
    ).toBeVisible();
    await expect(page.getByRole('dialog', { name })).toHaveCount(0);
  }
});

test('appearance follows the system, respects an override, and persists', async ({
  page,
}) => {
  // Browser chrome, including Safari's web-app title bar, is coloured by the
  // first response for each system appearance, before any script runs.
  const firstResponse = await (await page.request.get('/')).text();
  expect(firstResponse).toContain(
    'name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff"',
  );
  expect(firstResponse).toContain(
    'name="theme-color" media="(prefers-color-scheme: dark)" content="#161d27"',
  );
  const themeColors = () =>
    page
      .locator('meta[name="theme-color"]')
      .evaluateAll((metas) =>
        metas.map((meta) => meta.getAttribute('content')),
      );
  await page.emulateMedia({ colorScheme: 'light' });
  await openApp(page);
  const icon = page.locator('link[rel="apple-touch-icon"]');
  const lightIcon = branding.assets['/apple-touch-icon.png'];
  const darkIcon = branding.assets['/apple-touch-icon-dark.png'];
  await expect(icon).toHaveAttribute('href', lightIcon);
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await expect(page.locator('body')).toHaveCSS(
    'background-color',
    'rgb(255, 255, 255)',
  );
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('html')).toHaveClass(/dark/);
  await expect(icon).toHaveAttribute('href', darkIcon);
  await expect(page.locator('body')).toHaveCSS(
    'background-color',
    'rgb(22, 29, 39)',
  );
  await expect.poll(themeColors).toEqual(['rgb(22 29 39)', 'rgb(22 29 39)']);
  await openAppSettings(page);
  await page.getByRole('radio', { name: 'Light', exact: true }).check();
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await expect(icon).toHaveAttribute('href', lightIcon);
  await page.reload();
  await expect(page.locator('html')).not.toHaveClass(/dark/);
  await expect(icon).toHaveAttribute('href', lightIcon);
  // An explicit choice applies to both tags, whatever the system appearance.
  await expect
    .poll(themeColors)
    .toEqual(['rgb(255 255 255)', 'rgb(255 255 255)']);
  await page.emulateMedia({ colorScheme: 'light' });
  await openAppSettings(page);
  await page.getByRole('radio', { name: 'Dark', exact: true }).check();
  await expect(icon).toHaveAttribute('href', darkIcon);
  await page.getByRole('radio', { name: 'System', exact: true }).check();
  await expect(icon).toHaveAttribute('href', lightIcon);
});

async function expectDevicePixels(canvas: Locator) {
  await expect
    .poll(() =>
      canvas.evaluate((el: HTMLCanvasElement) => {
        const bounds = el.getBoundingClientRect();
        return (
          el.hasAttribute('data-ready') &&
          bounds.width > 0 &&
          bounds.height > 0 &&
          el.width === Math.round(bounds.width * devicePixelRatio) &&
          el.height === Math.round(bounds.height * devicePixelRatio)
        );
      }),
    )
    .toBe(true);
}

// Average 16-device-pixel squares along an empty strip. An undithered fade
// across just a few RGB levels produces long plateaus and whole-level jumps.
async function expectSmoothStrip(strip: Buffer, vertical = false) {
  const { data, info } = await (vertical
    ? sharp(strip).rotate(90)
    : sharp(strip)
  )
    .extractChannel('green')
    .raw()
    .toBuffer({ resolveWithObject: true });
  const means = Array<number>(info.width / 16).fill(0);
  for (let i = 0; i < data.length; i++) {
    const block = Math.floor((i % info.width) / 16);
    means[block] += data[i] / (16 * info.height);
  }
  expect(Math.abs(means[0] - means[means.length - 1])).toBeGreaterThan(2);
  const steps = means.slice(1).map((value, i) => Math.abs(value - means[i]));
  expect(Math.max(...steps)).toBeLessThan(vertical ? 0.55 : 0.3);
}

test.describe('4K canvas', () => {
  test.use({
    viewport: { width: 1920, height: 1080 },
    deviceScaleFactor: 2,
    isMobile: false,
    hasTouch: false,
    colorScheme: 'dark',
  });

  test('the wash and glass stay smooth across tabs and resizes', async ({
    page,
    browserName,
  }, testInfo) => {
    test.skip(
      !['chromium', 'tablet-webkit'].includes(testInfo.project.name),
      'One capture per engine',
    );
    await openApp(page);
    await openSidebar(page);
    await settleTransitions(page);
    const wash = page.locator('.app-shell > canvas');
    const sidebar = page.locator('.app-sidebar > canvas');
    await expectDevicePixels(wash);
    await expectDevicePixels(sidebar);
    await expectSmoothStrip(
      await page.screenshot({
        clip: { x: 400, y: 272, width: 384, height: 8 },
        scale: 'device',
      }),
    );
    await expectSmoothStrip(
      await page.screenshot({
        clip: { x: 120, y: 232, width: 8, height: 176 },
        scale: 'device',
      }),
      true,
    );

    const divider = page.getByRole('separator', { name: 'Resize sidebar' });
    const before = await sidebar.getAttribute('width');
    await divider.press('End');
    await settleTransitions(page);
    await expect(sidebar).not.toHaveAttribute('width', before!);
    await expectDevicePixels(sidebar);
    await divider.press('Enter');
    await navigate(page, 'Create');
    await expectDevicePixels(page.locator('.app-inspector > canvas'));
    await expectSmoothStrip(
      await page.screenshot({
        clip: { x: 1824, y: 702, width: 8, height: 176 },
        scale: 'device',
      }),
      true,
    );
    await page
      .getByRole('button', { name: 'Image settings', exact: true })
      .click();

    for (const [width, height, colorScheme] of [
      [1920, 1080, 'dark'],
      [1375, 734, 'dark'],
      [1375, 734, 'light'],
    ] as const) {
      await page.setViewportSize({ width, height });
      await page.emulateMedia({ colorScheme });
      await expect(page.locator('html')).toHaveAttribute(
        'data-theme',
        colorScheme,
      );
      await expectDevicePixels(wash);
      await expectDevicePixels(sidebar);
      let reference: Buffer | undefined;
      for (const view of ['Chat', 'Create', 'Autonomy']) {
        await navigate(page, view);
        await settleTransitions(page);
        // The empty bottom corner used to change with each composer height.
        const strip = await page.screenshot({
          clip: { x: width - 76, y: height - 72, width: 32, height: 40 },
          scale: 'device',
        });
        const raw = await sharp(strip).removeAlpha().raw().toBuffer();
        reference ??= raw;
        expect(raw.equals(reference), view).toBe(true);
      }
    }

    await navigate(page, 'Create');
    await page.getByRole('button', { name: 'History', exact: true }).click();
    await expectDevicePixels(
      page.getByRole('dialog', { name: 'Session history' }).locator('canvas'),
    );
    if (browserName === 'chromium') {
      // Change only the display scale, as when moving a window between monitors.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        ...page.viewportSize()!,
        deviceScaleFactor: 1.25,
        mobile: false,
      });
      // CDP's metrics override alone does not notify resolution media queries.
      await cdp.send('Emulation.setEmulatedMedia', {
        media: 'screen',
        features: [{ name: 'prefers-color-scheme', value: 'light' }],
      });
      await expect(wash).toHaveAttribute(
        'width',
        String(Math.round(1375 * 1.25)),
      );
      await expectDevicePixels(sidebar);
      await cdp.detach();
    }
    await page.getByRole('button', { name: 'Close history' }).click();
    await page.setViewportSize({ width: 1100, height: 230 });
    await expectDevicePixels(sidebar);
    const bounds = await sidebar.boundingBox();
    const scrolled = await page
      .locator('.app-sidebar-header')
      .evaluate((header) => {
        const content = header.parentElement!;
        content.scrollTop = content.scrollHeight;
        return content.scrollTop;
      });
    expect(scrolled).toBeGreaterThan(0);
    expect(await sidebar.boundingBox()).toEqual(bounds);
  });
});

test('reduced transparency makes materials opaque and persists before hydration', async ({
  page,
}) => {
  await page.emulateMedia({ colorScheme: 'dark' });
  await openApp(page);
  await openSidebar(page);
  const sidebar = page.locator('.app-sidebar');
  await expectDevicePixels(sidebar.locator('canvas'));
  const opaque = () =>
    sidebar.evaluate((element) => {
      const channels = getComputedStyle(element)
        .backgroundColor.match(/[\d.]+/g)!
        .map(Number);
      return channels.length === 3 || channels[3] === 1;
    });
  await expect.poll(opaque).toBe(false);
  await openAppSettings(page);
  await page
    .getByRole('switch', { name: 'Reduce transparency', exact: true })
    .check();
  await expect(page.locator('html')).toHaveAttribute(
    'data-transparency',
    'reduced',
  );
  await expect.poll(opaque).toBe(true);
  await expect(page.locator('.material-dither:visible')).toHaveCount(0);
  await expect(page.locator('.app-shell')).toHaveCSS('content', 'none', {
    pseudo: 'before',
  });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute(
    'data-transparency',
    'reduced',
  );
  await openAppSettings(page);
  const toggle = page.getByRole('switch', {
    name: 'Reduce transparency',
    exact: true,
  });
  await expect(toggle).toBeChecked();
  await toggle.uncheck();
  await expectDevicePixels(sidebar.locator('canvas'));
  await expectDevicePixels(page.locator('.app-shell > canvas'));
});

test('destinations reflow in both appearances and at twice the text size', async ({
  page,
}, testInfo) => {
  await openApp(page);
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveClass(
      colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/,
    );
    for (const view of [
      'Chat',
      'Create',
      'Autonomy',
      'Memory Center',
      'Connections',
    ]) {
      const advanced = view === 'Memory Center' || view === 'Connections';
      if (!advanced) await navigate(page, view);
      const panel = advanced
        ? await openAdvancedSettings(page, view)
        : page.getByRole('tabpanel', { name: view, exact: true });
      await expect(panel).toBeVisible();
      await expect(panel.getByRole('heading', { level: 1 })).toBeVisible();
      await settleTransitions(page);
      await assertFits(page);
      if (page.viewportSize()!.width < 768) {
        await expectSingleLine(page.locator('.app-bottom-nav .app-nav-label'));
      }
      if (view === 'Memory Center') {
        const rows = await panel
          .getByRole('tablist', { name: 'Memory categories' })
          .getByRole('tab')
          .evaluateAll((tabs) =>
            tabs.map((tab) => tab.getBoundingClientRect().top),
          );
        expect(new Set(rows).size).toBe(1);
      }
      const accessibility = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
        .analyze();
      expect(
        accessibility.violations.map((v) => ({
          id: v.id,
          nodes: v.nodes.map((n) => ({
            target: n.target,
            summary: n.failureSummary,
          })),
        })),
      ).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`${view}-${colorScheme}.png`),
      });
      if (advanced) await closeAppSettings(page);
    }
  }
  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  await page.emulateMedia({ reducedMotion: 'reduce', contrast: 'more' });
  for (const view of [
    'Chat',
    'Create',
    'Autonomy',
    'Memory Center',
    'Connections',
    'Settings',
  ]) {
    const advanced = view === 'Memory Center' || view === 'Connections';
    if (advanced) await openAdvancedSettings(page, view);
    else if (view === 'Settings') await openAppSettings(page);
    else await navigate(page, view);
    await assertFits(page);
    if (page.viewportSize()!.width < 768) {
      await expectSingleLine(page.locator('.app-bottom-nav .app-nav-label'));
    }
    if (view === 'Create' && (page.viewportSize()?.width || 0) < 768) {
      const modes = page.getByRole('radiogroup', {
        name: 'Image creation mode',
      });
      expect(
        await modes
          .locator('.app-segment')
          .evaluateAll((items) =>
            items.every((item) => item.scrollWidth <= item.clientWidth + 1),
          ),
      ).toBe(true);
      const adjust = await page
        .getByRole('button', { name: 'Adjust image' })
        .boundingBox();
      const submit = await page
        .locator('[data-create-actions]')
        .getByRole('button', { name: 'Create', exact: true })
        .boundingBox();
      expect(adjust).not.toBeNull();
      expect(submit).not.toBeNull();
      expect(
        adjust!.x + adjust!.width <= submit!.x ||
          adjust!.y + adjust!.height <= submit!.y,
      ).toBe(true);
      const navigation = await page
        .getByRole('navigation', { name: 'Primary navigation' })
        .boundingBox();
      expect(navigation).not.toBeNull();
      expect(submit!.y + submit!.height).toBeLessThanOrEqual(navigation!.y);
      // An attachment row can push Apply edit past the bottom of a short
      // screen. Users must be able to scroll it clear of the tab bar.
      await modes.getByRole('radio', { name: 'Edit' }).check();
      const column = page.locator('.image-canvas-column');
      await expect(column).toHaveCSS('overflow-y', 'auto');
      const apply = column.getByRole('button', { name: 'Apply edit' });
      await apply.scrollIntoViewIfNeeded();
      await expect(apply).toBeInViewport({ ratio: 1 });
      const bounds = (await apply.boundingBox())!;
      expect(bounds.y + bounds.height).toBeLessThanOrEqual(navigation!.y);
      await modes.getByRole('radio', { name: 'Generate' }).check();
    }
    if (view === 'Memory Center') {
      const content = page.locator('.memory-content').locator('..');
      expect(
        await content.evaluate((el) => el.scrollWidth - el.clientWidth),
      ).toBeLessThanOrEqual(1);
      const categories = page.getByRole('tablist', {
        name: 'Memory categories',
      });
      const tabs = categories.getByRole('tab');
      const stacked = await tabs.evaluateAll(
        ([first, second]) =>
          first.getBoundingClientRect().top !==
          second.getBoundingClientRect().top,
      );
      await expect(categories).toHaveAttribute(
        'aria-orientation',
        stacked ? 'vertical' : 'horizontal',
      );
      await tabs.first().press(stacked ? 'ArrowDown' : 'ArrowRight');
      await expect(tabs.nth(1)).toBeFocused();
      await tabs.nth(1).press(stacked ? 'ArrowUp' : 'ArrowLeft');
      await expect(tabs.first()).toBeFocused();
    }
    if (view === 'Settings') {
      await page
        .getByRole('button', { name: 'Clear all memory', exact: true })
        .click();
      await assertFits(page);
      await expect(
        page.getByRole('textbox', { name: /Type.*to continue/ }),
      ).toBeVisible();
      await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    }
    for (const input of await page.locator('textarea:visible').all()) {
      const geometry = await input.evaluate((el) => ({
        height: el.clientHeight,
        line: parseFloat(getComputedStyle(el).lineHeight),
      }));
      expect(geometry.height).toBeGreaterThanOrEqual(geometry.line);
    }
    await page.screenshot({
      path: testInfo.outputPath(`${view}-large-text.png`),
    });
    if (advanced || view === 'Settings') await closeAppSettings(page);
  }
});

test('glass navigation adapts to contrast and transparency preferences', async ({
  page,
  browserName,
}, testInfo) => {
  await openApp(page);
  const navigation = page.locator(
    page.viewportSize()!.width < 768
      ? '.app-bottom-nav'
      : '.app-navigation-cluster',
  );
  const material = () => readMaterial(navigation);

  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme, contrast: 'no-preference' });
    await settleTransitions(page);
    const glass = await material();
    expect(glass.opacity).toBeGreaterThan(0);
    expect(glass.opacity).toBeLessThan(1);
    expect(glass.filter).toContain('blur(');
    await page.screenshot({
      path: testInfo.outputPath(`glass-navigation-${colorScheme}.png`),
    });

    await page.emulateMedia({ contrast: 'more', reducedMotion: 'reduce' });
    await settleTransitions(page);
    const solid = await material();
    expect(solid.opacity).toBe(1);
    expect(solid.filter).toBe('none');
    expect(solid.reflection).toBe('none');
    await expect(navigation).toHaveCSS('box-shadow', 'none');
    await expect(navigation).toHaveCSS(
      'border-color',
      colorScheme === 'dark' ? 'rgb(157, 181, 181)' : 'rgb(76, 109, 139)',
    );
    await expect(page.locator('.material-dither:visible')).toHaveCount(0);
    await expect(page.locator('.app-shell')).toHaveCSS('content', 'none', {
      pseudo: 'before',
    });
    await openAppSettings(page);
    await assertFits(page);
    expect(
      (
        await new AxeBuilder({ page })
          .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
          .analyze()
      ).violations,
    ).toEqual([]);
    await closeAppSettings(page);
    await navigate(page, 'Chat');
  }

  // Playwright's shared media API has no reduced-transparency setting. CDP
  // lets Chromium exercise the real preference independently of contrast.
  if (browserName === 'chromium') {
    const session = await page.context().newCDPSession(page);
    for (const colorScheme of ['light', 'dark'] as const) {
      await session.send('Emulation.setEmulatedMedia', {
        features: [
          { name: 'prefers-color-scheme', value: colorScheme },
          { name: 'prefers-contrast', value: 'no-preference' },
          { name: 'prefers-reduced-transparency', value: 'reduce' },
        ],
      });
      expect(
        await page.evaluate(
          () => matchMedia('(prefers-reduced-transparency: reduce)').matches,
        ),
      ).toBe(true);
      await settleTransitions(page);
      const solid = await material();
      expect(solid.opacity).toBe(1);
      expect(solid.filter).toBe('none');
      expect(solid.reflection).toBe('none');
      await expect(page.locator('.material-dither:visible')).toHaveCount(0);
      await expect(page.locator('.app-shell')).toHaveCSS('content', 'none', {
        pseudo: 'before',
      });
      await page.screenshot({
        path: testInfo.outputPath(`reduced-transparency-${colorScheme}.png`),
      });
    }
    await session.detach();
  }
});

test('Create settings have a solid backing over the floating composer', async ({
  page,
}) => {
  await openApp(page);
  await navigate(page, 'Create');
  const width = page.viewportSize()!.width;
  const name =
    width < 768 ? 'Adjust image' : width < 1024 ? 'Image settings' : 'Presets';
  await page.getByRole('button', { name, exact: true }).click();
  const surface = page.locator(
    '.app-popover:visible, .app-popover-sheet:visible',
  );
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute(
      'data-theme',
      colorScheme,
    );
    await expectSolid(surface);
    expect(
      (await readMaterial(page.locator('.image-composer'))).filter,
    ).toContain('blur(');
  }
});

test('a growing composer keeps the latest reply or the selected search result in view', async ({
  page,
}) => {
  const conversation = {
    id: 'coast',
    name: 'Coast survey',
    folderId: null,
    messages: Array.from({ length: 24 }, (_, day) => ({
      role: 'assistant' as const,
      content:
        day === 4
          ? 'Visibility improved at noon.'
          : `Report for day ${day + 1}.`,
    })),
  };
  await openApp(page, [conversation]);
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.reload();
  await expect(page.getByText('Report for day 24.')).toBeVisible();
  const pane = page.locator('.chat-scroll-container');
  const gap = () =>
    pane.evaluate((el) => el.scrollHeight - el.clientHeight - el.scrollTop);
  const draft = page.getByRole('textbox', { name: 'Message', exact: true });
  const lines = 'First day\nSecond day\nThird day\nFourth day';
  await expect.poll(gap).toBeLessThanOrEqual(2);
  const height = (await draft.boundingBox())!.height;
  await draft.fill(lines);
  await expect
    .poll(async () => (await draft.boundingBox())!.height)
    .toBeGreaterThan(height + 32);
  await expect.poll(gap).toBeLessThanOrEqual(2);
  await draft.clear();
  await openSidebar(page);
  await page
    .getByRole('searchbox', { name: 'Search conversations' })
    .fill('Visibility');
  await page.getByRole('button', { name: /Coast survey.*Visibility/ }).click();
  const result = pane.locator('[data-message-index="4"]');
  await expect(result).toBeFocused();
  await settleTransitions(page);
  const toolbar = page.locator('.app-view-tabs:visible, .chat-header:visible');
  const header = (await toolbar.boundingBox())!;
  const top = (await result.boundingBox())!.y;
  expect(top).toBeGreaterThan(header.y + header.height);
  await draft.fill(lines);
  await settleTransitions(page);
  expect((await result.boundingBox())!.y).toBeCloseTo(top, 0);
});

test('network status leaves the Chat toolbar and composer usable', async ({
  page,
}) => {
  await openApp(page);
  const toolbar = page.getByRole('button', {
    name:
      page.viewportSize()!.width < 768
        ? 'Open conversation history'
        : 'Toggle sidebar',
  });
  const draft = page.getByRole('textbox', { name: 'Message', exact: true });
  await draft.fill('Keep my draft');
  for (const offline of [true, false]) {
    await page.context().setOffline(offline);
    const notice = page.getByText(offline ? 'You are offline' : 'Back online', {
      exact: true,
    });
    const row = page.getByRole('status').filter({ has: notice });
    await expectSolid(row);
    const bounds = (await row.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThanOrEqual(
      (await toolbar.boundingBox())!.y,
    );
    await expect(draft).toBeInViewport({ ratio: 1 });
    await expect(draft).toHaveValue('Keep my draft');
  }
});

test('forced colors keep navigation and toolbar groups opaque', async ({
  page,
}) => {
  await openApp(page);
  await navigate(page, 'Create');
  await page.emulateMedia({ forcedColors: 'active' });
  await expect(page.locator('.material-dither:visible')).toHaveCount(0);
  await expect(page.locator('.app-shell')).toHaveCSS('content', 'none', {
    pseudo: 'before',
  });
  const materials = await page
    .locator(
      '.app-navigation-cluster, .app-bottom-nav, .app-toolbar-group, .app-view-tabs .app-segmented, .app-panel-material',
    )
    .evaluateAll((elements) =>
      elements
        .filter((element) => element.getClientRects().length)
        .map((element) => {
          const style = getComputedStyle(element);
          const channels = style.backgroundColor.match(/[\d.]+/g)!.map(Number);
          return {
            opacity: channels[3] ?? 1,
            reflection: style.backgroundImage,
            shadow: style.boxShadow,
            filter:
              style.backdropFilter ||
              style.getPropertyValue('-webkit-backdrop-filter'),
          };
        }),
    );
  expect(materials.length).toBeGreaterThan(0);
  for (const material of materials) {
    expect(material).toEqual({
      opacity: 1,
      reflection: 'none',
      shadow: 'none',
      filter: 'none',
    });
  }
});

test('navigation and composer controls stay readable while appearance changes', async ({
  page,
}) => {
  await openApp(page);
  const draft = page.getByRole('textbox', { name: 'Message', exact: true });
  await draft.fill('Keep the draft visible');
  await draft.blur();
  for (const colorScheme of ['dark', 'light'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveAttribute(
      'data-theme',
      colorScheme,
    );
    // Sample the actual frames, not just the settled theme. Interpolating a
    // button's foreground while its glass fill changes immediately can make
    // labels disappear even when both final appearances pass contrast checks.
    const failures = await page.evaluate(async () => {
      const parse = (color: string) => color.match(/[\d.]+/g)!.map(Number);
      const blend = (foreground: number[], background: number[]) => {
        const alpha = foreground[3] ?? 1;
        return foreground
          .slice(0, 3)
          .map((channel, i) => channel * alpha + background[i] * (1 - alpha));
      };
      const luminance = (color: number[]) => {
        const channels = color.slice(0, 3).map((channel) => {
          const v = channel / 255;
          return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
        });
        return (
          channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
        );
      };
      const controls = Array.from(
        document.querySelectorAll<HTMLElement>(
          '.app-nav-item, .app-toolbar-button, .chat-header-action, .chat-input-action, .chat-composer-textarea',
        ),
      ).filter((element) => element.getClientRects().length);
      const failures: { label: string; contrast: number }[] = [];
      for (let frame = 0; frame < 20; frame++) {
        for (const control of controls) {
          const ancestors: Element[] = [];
          for (
            let node: Element | null = control;
            node;
            node = node.parentElement
          )
            ancestors.unshift(node);
          // This flow has the app canvas behind its chrome. Moving-content
          // and optical-layer checks remain part of the screenshot review.
          const background = ancestors.reduce(
            (color, node) =>
              blend(parse(getComputedStyle(node).backgroundColor), color),
            [255, 255, 255],
          );
          const foreground = blend(
            parse(getComputedStyle(control).color),
            background,
          );
          const a = luminance(foreground);
          const b = luminance(background);
          const contrast = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
          const minimum =
            control instanceof HTMLTextAreaElement ||
            control.textContent?.trim()
              ? 4.5
              : 3;
          if (contrast < minimum) {
            failures.push({
              label:
                control.getAttribute('aria-label') || control.textContent || '',
              contrast,
            });
          }
        }
        await new Promise<void>((resolve) =>
          requestAnimationFrame(() => resolve()),
        );
      }
      return failures;
    });
    expect(failures).toEqual([]);
  }
});

test('wide Markdown tables keep words whole and scroll inside the response', async ({
  page,
}) => {
  const conversation = {
    id: 'table-review',
    name: 'Table review',
    folderId: null,
    messages: [
      {
        role: 'assistant' as const,
        content: [
          '| Configuration | Tokens/s | Latency | Accelerators | Cost |',
          '| --- | ---: | ---: | ---: | --- |',
          '| Disaggregated | 18,900 | 395 ms | 16 | Moderate |',
        ].join('\n'),
      },
    ],
  };
  await openApp(page, [conversation]);
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.reload();
  const table = page.locator('.chat-bubble-assistant table');
  await expect(table).toBeVisible();
  // Each cell holds a single word; a word broken across lines spans two.
  const lines = await table.locator('th, td').evaluateAll((cells) =>
    cells.map((cell) => {
      const range = document.createRange();
      range.selectNodeContents(cell);
      return new Set(
        Array.from(range.getClientRects()).map((rect) => Math.round(rect.top)),
      ).size;
    }),
  );
  expect(lines.every((count) => count === 1)).toBe(true);
  // A table wider than the column scrolls inside the response, not the page.
  await assertFits(page);
  const wrapper = await table.evaluate((element) => {
    const scroller = element.parentElement!;
    return {
      overflowX: getComputedStyle(scroller).overflowX,
      fits: scroller.getBoundingClientRect().right <= window.innerWidth + 1,
    };
  });
  expect(wrapper).toEqual({ overflowX: 'auto', fits: true });
});

test('wide windows use one toolbar; phones keep the Chat header', async ({
  page,
}) => {
  const conversation = {
    id: 'toolbar-review',
    name: 'Quarterly planning',
    folderId: null,
    messages: [],
  };
  await openApp(page, [conversation]);
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.reload();
  const panel = page.getByRole('tabpanel', { name: 'Chat', exact: true });
  await expect(
    panel.getByRole('heading', { level: 1, name: 'Quarterly planning' }),
  ).toBeAttached();
  const toolbar = page.locator('.app-view-tabs');
  const header = page.locator('.chat-header');
  if (page.viewportSize()!.width >= 768) {
    await expect(header).toBeHidden();
    await expect(toolbar.getByText('Quarterly planning')).toBeVisible();
    // Tabs keep an even margin from the top edge of the window.
    const tab = (await page.getByRole('tab', { name: 'Chat' }).boundingBox())!;
    const bar = (await toolbar.boundingBox())!;
    expect(tab.y - bar.y).toBeGreaterThanOrEqual(4);
    // The bottom margin also includes the toolbar's 1px separator.
    const bottom = bar.y + bar.height - (tab.y + tab.height);
    expect(Math.abs(bottom - (tab.y - bar.y))).toBeLessThanOrEqual(1);
  } else {
    await expect(toolbar).toBeHidden();
    await expect(
      header.getByRole('heading', { name: 'Quarterly planning' }),
    ).toBeVisible();
  }
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: 'How can I help?' }),
  ).toBeVisible();
});

test('resizing the sidebar keeps narrow desktop navigation and history usable', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'chromium');
  await page.setViewportSize({ width: 768, height: 540 });
  await openApp(page);
  await openSidebar(page);
  const separator = page.getByRole('separator', { name: 'Resize sidebar' });
  await separator.focus();
  await page.keyboard.press('End');
  await expect(separator).toHaveAttribute('aria-valuenow', '500');

  for (const width of [768, 1024]) {
    await page.setViewportSize({ width, height: 540 });
    await settleTransitions(page);
    await assertFits(page);
    const sidebar = (await page.locator('.app-sidebar').boundingBox())!;
    const divider = (await separator.boundingBox())!;
    expect(sidebar.x + sidebar.width).toBeLessThanOrEqual(divider.x);
    expect(sidebar.y + sidebar.height).toBeLessThanOrEqual(540);
    const items = await page
      .locator(
        '.app-view-tabs [role="tab"], .app-sidebar-toggle, .app-toolbar-title',
      )
      .evaluateAll((elements) =>
        elements.map((element) => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        }),
      );
    for (const [index, a] of items.entries()) {
      for (const b of items.slice(index + 1)) {
        const overlap =
          a.x < b.x + b.width &&
          a.x + a.width > b.x &&
          a.y < b.y + b.height &&
          a.y + a.height > b.y;
        expect(overlap).toBe(false);
      }
    }
    const signOut = page.getByRole('button', { name: 'Sign Out' });
    await signOut.scrollIntoViewIfNeeded();
    await expect(signOut).toBeInViewport({ ratio: 1 });
    await expect(closeSidebarButton(page)).toBeInViewport({ ratio: 1 });
    await page.screenshot({
      path: testInfo.outputPath(`sidebar-narrow-${width}.png`),
    });
  }
  await page.getByRole('tab', { name: 'Chat', exact: true }).focus();
  await page.keyboard.press('ArrowRight');
  await expect(
    page.getByRole('tab', { name: 'Create', exact: true }),
  ).toBeFocused();
  await expect(
    page.getByRole('tabpanel', { name: 'Create', exact: true }),
  ).toBeVisible();
});

test('new-chat content uses the top of the mobile pane and centers on desktop', async ({
  page,
}, testInfo) => {
  await openApp(page);
  await settleTransitions(page);
  const mobile = page.viewportSize()!.width < 768;
  const heading = page.getByRole('heading', { name: 'How can I help?' });
  const welcome = heading.locator('../..');
  const messages = page.getByLabel('Conversation messages');
  const contentBox = (await welcome.boundingBox())!;
  const paneBox = (await messages.boundingBox())!;

  if (mobile) {
    const gap = contentBox.y - paneBox.y;
    expect(gap).toBeGreaterThanOrEqual(16);
    expect(gap).toBeLessThanOrEqual(32);
  } else {
    // Messages scroll beneath the floating toolbar and composer, so the pane
    // reserves their heights; the welcome centres in the region between them.
    const padding = await messages.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        top: parseFloat(style.paddingTop),
        bottom: parseFloat(style.paddingBottom),
      };
    });
    expect(padding.top).toBeGreaterThan(0);
    expect(padding.bottom).toBeGreaterThan(0);
    const visibleTop = paneBox.y + padding.top;
    const visibleBottom = paneBox.y + paneBox.height - padding.bottom;
    expect(contentBox.y + contentBox.height / 2).toBeCloseTo(
      (visibleTop + visibleBottom) / 2,
      0,
    );
  }

  await expect(heading).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('new-chat.png') });
});

test('installed iPhone shell covers the screen outside the shortened percentage root', async ({
  page,
}, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile-webkit');

  const statusRegion = 62;
  const shortenedRootHeight = IPHONE_17_PRO.height - statusRegion;
  const homeIndicatorInset = 34;

  await page.setViewportSize(IPHONE_17_PRO);
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', {
      configurable: true,
      get: () => true,
    });
  });
  await openApp(page);
  await expect(page.locator('html')).toHaveAttribute(
    'data-app-display-mode',
    'standalone',
  );

  // Headless WebKit does not reproduce the installed-PWA containing block
  // defect. Model the device's exact 874 - 62 = 812px percentage root.
  // These selectors override the normal percentage rules, while the more
  // specific standalone 100vh rules must still win.
  await page.evaluate(
    ({ bottomInset, topInset }) => {
      document.documentElement.setAttribute(
        'data-test-short-percentage-root',
        '',
      );
      document.documentElement.style.setProperty(
        '--safe-area-inset-bottom',
        `${bottomInset}px`,
      );
      document.documentElement.style.setProperty(
        '--safe-area-inset-top',
        `${topInset}px`,
      );
    },
    { bottomInset: homeIndicatorInset, topInset: statusRegion },
  );
  await page.addStyleTag({
    content: `
      html[data-test-short-percentage-root],
      html[data-test-short-percentage-root] body,
      html[data-test-short-percentage-root] #__next {
        height: ${shortenedRootHeight}px;
      }
      .app-dialog {
        height: ${shortenedRootHeight}px;
      }
    `,
  });
  await settleTransitions(page);

  const geometry = await page.evaluate(() => {
    const rect = (element: Element) => element.getBoundingClientRect();
    const root = document.getElementById('__next')!;
    const shell = document.getElementById('main-content')!;
    const navigation = document.querySelector<HTMLElement>(
      'nav[aria-label="Primary navigation"]',
    )!;
    const lastTab = navigation.querySelector('button:last-of-type')!;
    const header = document.querySelector<HTMLElement>('.chat-header')!;
    const bottomHit = document.elementFromPoint(
      window.innerWidth / 2,
      window.innerHeight - 1,
    );

    return {
      viewport: { width: window.innerWidth, height: window.innerHeight },
      deviceScaleFactor: window.devicePixelRatio,
      rootHeight: rect(root).height,
      shellTop: rect(shell).top,
      shellHeight: rect(shell).height,
      shellBottom: rect(shell).bottom,
      shellInlineHeight: shell.style.height,
      keyboardOpen: shell.dataset.keyboardOpen,
      navigationBottom: rect(navigation).bottom,
      navigationGap: window.innerHeight - rect(navigation).bottom,
      lastTabGap: window.innerHeight - rect(lastTab).bottom,
      headerTop: rect(header).top,
      headingTop: rect(header.querySelector('h1')!).top,
      bottomOwnedByNavigation:
        bottomHit instanceof Element && navigation.contains(bottomHit),
    };
  });

  expect(geometry).toMatchObject({
    viewport: IPHONE_17_PRO,
    deviceScaleFactor: 3,
    shellInlineHeight: '',
    keyboardOpen: 'false',
    bottomOwnedByNavigation: true,
  });
  expect(geometry.headerTop).toBeCloseTo(statusRegion, 0);
  expect(geometry.headingTop).toBeGreaterThanOrEqual(statusRegion + 20);
  expect(geometry.rootHeight).toBeCloseTo(IPHONE_17_PRO.height, 0);
  expect(geometry.shellTop).toBeCloseTo(0, 0);
  expect(geometry.shellHeight).toBeCloseTo(IPHONE_17_PRO.height, 0);
  expect(geometry.shellBottom).toBeCloseTo(IPHONE_17_PRO.height, 0);
  expect(geometry.navigationBottom).toBeCloseTo(IPHONE_17_PRO.height, 0);
  expect(geometry.navigationGap).toBeCloseTo(0, 0);
  // The floating capsule includes a small inner gutter above the safe area.
  expect(geometry.lastTabGap).toBeGreaterThanOrEqual(homeIndicatorInset);
  expect(geometry.lastTabGap).toBeLessThanOrEqual(homeIndicatorInset + 16);

  await openSidebar(page);
  await settleTransitions(page);
  const dialog = page.getByRole('dialog', { name: 'Navigation menu' });
  const history = page.getByRole('navigation', {
    name: 'Conversation history',
  });
  const panel = history.locator('..');
  const [dialogBox, panelBox] = await Promise.all([
    dialog.boundingBox(),
    panel.boundingBox(),
  ]);
  expect(dialogBox).not.toBeNull();
  expect(panelBox).not.toBeNull();
  expect(dialogBox!.y).toBeCloseTo(0, 0);
  expect(dialogBox!.height).toBeCloseTo(IPHONE_17_PRO.height, 0);
  expect(dialogBox!.y + dialogBox!.height).toBeCloseTo(IPHONE_17_PRO.height, 0);
  expect(panelBox!.y + panelBox!.height).toBeLessThanOrEqual(
    IPHONE_17_PRO.height,
  );
  expect(
    IPHONE_17_PRO.height - panelBox!.y - panelBox!.height,
  ).toBeLessThanOrEqual(16);

  await page.screenshot({
    path: testInfo.outputPath('iphone-17-pro-standalone-shell.png'),
  });
});

test('navigation fits the screen and the drawer uses a single safe inset', async ({
  page,
}, testInfo) => {
  const conversations = Array.from({ length: 20 }, (_, index) => ({
    id: `layout-${index}`,
    name: `Conversation ${index + 1}`,
    messages: [],
    folderId: null,
    updatedAt: 20 - index,
  }));
  await openApp(page, conversations);
  const mobile = (page.viewportSize()?.width || 0) < 768;
  const navigation = page.getByRole('navigation', {
    name: 'Primary navigation',
  });
  if (mobile) {
    const viewport = page.viewportSize()!;
    for (const width of [375, viewport.width]) {
      await page.setViewportSize({ ...viewport, width });
      await settleTransitions(page);
      await expectSingleLine(navigation.locator('.app-nav-label'));
    }
    const widths: number[] = [];
    for (const button of await navigation.getByRole('button').all()) {
      const box = (await button.boundingBox())!;
      expect(box.width).toBeGreaterThanOrEqual(44);
      expect(box.height).toBeGreaterThanOrEqual(44);
      widths.push(box.width);
    }
    // Tab bar items share the width once every label fits on one line.
    if (page.viewportSize()!.width >= 390)
      expect(Math.max(...widths) - Math.min(...widths)).toBeLessThanOrEqual(1);
  }

  // Browser emulation has no home indicator. Exercise the same safe-area
  // token with and without an inset; it must consume space exactly once.
  for (const inset of [0, 34]) {
    await page.evaluate((value) => {
      document.documentElement.style.setProperty(
        '--safe-area-inset-bottom',
        `${value}px`,
      );
    }, inset);
    if (mobile) {
      const box = (await navigation.boundingBox())!;
      expect(box.y + box.height).toBeCloseTo(page.viewportSize()!.height, 0);
      const lastTab = (await navigation
        .getByRole('button')
        .last()
        .boundingBox())!;
      const gap = box.y + box.height - lastTab.y - lastTab.height;
      expect(gap).toBeGreaterThanOrEqual(Math.max(6, inset));
      expect(gap).toBeLessThanOrEqual(Math.max(6, inset) + 16);
    }
    await openSidebar(page);
    await settleTransitions(page);
    const history = page.getByRole('navigation', {
      name: 'Conversation history',
    });
    const panel = history.locator('..');
    const settings = await openAppSettings(page);
    const labelLines = await settings
      .locator('.app-appearance .app-segment')
      .evaluateAll((labels) =>
        labels.map((label) => {
          const range = document.createRange();
          range.selectNodeContents(label.lastChild!);
          return range.getClientRects().length;
        }),
      );
    expect(labelLines).toEqual([1, 1, 1]);
    await settings.getByRole('button', { name: 'Close settings' }).click();
    const panelBox = (await panel.boundingBox())!;
    const panelBottom = panelBox.y + panelBox.height;
    expect(panelBottom).toBeLessThanOrEqual(page.viewportSize()!.height);
    expect(page.viewportSize()!.height - panelBottom).toBeLessThanOrEqual(16);
    const lastConversation = history.getByRole('button', {
      name: 'Conversation 20',
      exact: true,
    });
    await lastConversation.scrollIntoViewIfNeeded();
    await expect(lastConversation).toBeInViewport({ ratio: 1 });
    const signOut = page.getByRole('button', { name: 'Sign Out' });
    await signOut.scrollIntoViewIfNeeded();
    const buttonBox = (await signOut.boundingBox())!;
    await testInfo.attach(`menu-geometry-${inset}`, {
      body: JSON.stringify(
        await signOut.evaluate((element) => {
          const footer = element.closest('.app-sidebar-footer') as HTMLElement;
          const scroll = footer.firstElementChild as HTMLElement;
          return {
            footer: footer.getBoundingClientRect().toJSON(),
            padding: getComputedStyle(footer).paddingBottom,
            scroll: scroll.getBoundingClientRect().toJSON(),
            scrollTop: scroll.scrollTop,
            scrollHeight: scroll.scrollHeight,
            clientHeight: scroll.clientHeight,
            scrollWidth: scroll.scrollWidth,
            clientWidth: scroll.clientWidth,
          };
        }),
      ),
      contentType: 'application/json',
    });
    const panelBorder = await panel.evaluate((element) =>
      parseFloat(getComputedStyle(element).borderBottomWidth),
    );
    expect(
      panelBox.y +
        panelBox.height -
        buttonBox.y -
        buttonBox.height -
        panelBorder,
    ).toBeCloseTo(Math.max(12, inset), 0);
    await expect(closeSidebarButton(page)).toBeInViewport({ ratio: 1 });
    await assertFits(page);
    await page.screenshot({
      path: testInfo.outputPath(`menu-inset-${inset}.png`),
    });
    await closeSidebarButton(page).click();
    await settleTransitions(page);
  }

  if (mobile) {
    const lastTab = navigation.getByRole('button').last();
    const before = (await lastTab.boundingBox())!;
    await page.evaluate(() =>
      document.documentElement.style.setProperty(
        '--safe-area-inset-bottom',
        '68px',
      ),
    );
    const after = (await lastTab.boundingBox())!;
    // An additional 34px safe area moves the control once, independently of
    // the capsule's decorative inset and inner padding.
    expect(before.y - after.y).toBeCloseTo(34, 0);
    await page.evaluate(() =>
      document.documentElement.style.setProperty(
        '--safe-area-inset-bottom',
        '34px',
      ),
    );
  }

  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  await openSidebar(page);
  await settleTransitions(page);
  await assertFits(page);
  const lastConversation = page.getByRole('button', {
    name: 'Conversation 20',
    exact: true,
  });
  await lastConversation.scrollIntoViewIfNeeded();
  await expect(lastConversation).toBeInViewport({ ratio: 1 });
  const signOut = page.getByRole('button', { name: 'Sign Out' });
  await signOut.scrollIntoViewIfNeeded();
  await expect(signOut).toBeInViewport({ ratio: 1 });
  const signOutBox = (await signOut.boundingBox())!;
  expect(signOutBox.y + signOutBox.height).toBeLessThanOrEqual(
    page.viewportSize()!.height - 34,
  );
  await expect(closeSidebarButton(page)).toBeInViewport({ ratio: 1 });
  await page.screenshot({ path: testInfo.outputPath('menu-large-text.png') });
  const accessibility = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(accessibility.violations.map((violation) => violation.id)).toEqual([]);
});

test('sheets contain keyboard focus, isolate the page, and return focus', async ({
  page,
}) => {
  await page.setViewportSize(IPHONE_17_PRO);
  await openApp(page);
  await navigate(page, 'Create');
  const trigger = page.getByRole('button', { name: 'Adjust image' });
  await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Adjust image' });
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveJSProperty('open', true);
  expect(await dialog.evaluate((el) => el.matches(':modal'))).toBe(true);
  await page
    .getByRole('button', { name: 'Chat', exact: true })
    .evaluate((el: HTMLElement) => el.focus());
  expect(
    await dialog.evaluate((el) => el.contains(document.activeElement)),
  ).toBe(true);
  for (let i = 0; i < 22; i++) {
    await page.keyboard.press('Tab');
    expect(
      await dialog.evaluate((el) => el.contains(document.activeElement)),
    ).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await trigger.click();
  await dialog.getByRole('button', { name: 'Done', exact: true }).click();
  await expect(trigger).toBeFocused();
});

test('Settings and memory editing preserve the Chat draft', async ({
  page,
}) => {
  await openApp(page);
  const draft = page.getByPlaceholder('Send a message...');
  await draft.fill('A draft to return to');
  await draft.blur();
  await openAdvancedSettings(page, 'Memory Center');
  await page.getByRole('tab', { name: 'Advanced facts' }).click();
  await expect(page.getByText('I prefer concise answers.')).toBeVisible();
  await page.getByRole('button', { name: 'Edit memory' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit memory' });
  await expectSolid(editor.locator('.app-dialog-panel'));
  await expect(
    editor.getByRole('textbox', { name: 'Memory text' }),
  ).toHaveValue('I prefer concise answers.');
  await page.keyboard.press('Escape');
  await expect(editor).toBeHidden();
  await closeAppSettings(page);
  await expect(draft).toHaveValue('A draft to return to');
  await page.setViewportSize({ width: 834, height: 1194 });
  await expect(draft).toHaveValue('A draft to return to');
  await page.setViewportSize(IPHONE_17_PRO);
  await expect(draft).toHaveValue('A draft to return to');
});

test('sign-in and offline recovery use readable appearance and named controls', async ({
  page,
}, testInfo) => {
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ status: 401, json: {} }),
  );
  for (const url of ['/login', '/offline.html']) {
    await page.goto(url);
    await page.addStyleTag({ content: 'nextjs-portal { display: none; }' });
    for (const colorScheme of ['light', 'dark'] as const) {
      await page.emulateMedia({ colorScheme });
      await expect(page.locator('html')).toHaveClass(
        colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/,
      );
      await settleTransitions(page);
      const result = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
        .analyze();
      expect(
        result.violations.map((v) => ({
          id: v.id,
          nodes: v.nodes.map((n) => n.failureSummary),
        })),
      ).toEqual([]);
      await page.screenshot({
        path: testInfo.outputPath(`${url.slice(1)}-${colorScheme}.png`),
      });
    }
  }
});

test('the Create prompt fits above a phone keyboard at large text sizes', async ({
  page,
}) => {
  test.skip(page.viewportSize()!.width >= 768);
  await page.setViewportSize({ width: 320, height: 568 });
  await openApp(page);
  await page.emulateMedia({ contrast: 'more', reducedMotion: 'reduce' });
  await page.evaluate(() => (document.documentElement.style.fontSize = '250%'));
  await navigate(page, 'Create');
  const prompt = page.getByRole('textbox', {
    name: 'Describe an image to create',
  });
  await prompt.fill('A coastal path at sunset, framed by cliffs');
  const keyboardTop = 308;
  await page.evaluate((height) => {
    const viewport = window.visualViewport!;
    Object.defineProperty(viewport, 'height', {
      configurable: true,
      value: height,
    });
    viewport.dispatchEvent(new Event('resize'));
  }, keyboardTop);
  await expect(page.locator('#main-content')).toHaveAttribute(
    'data-keyboard-open',
    'true',
  );
  await page.keyboard.type(' at dusk');
  await expect(prompt).toHaveValue(/at dusk/);
  await settleTransitions(page);
  const field = (await prompt.boundingBox())!;
  const column = (await page.locator('.image-canvas-column').boundingBox())!;
  expect(field.y).toBeGreaterThanOrEqual(column.y - 1);
  expect(field.y + field.height).toBeLessThanOrEqual(keyboardTop + 1);
});

test('saved images remain visible and can continue into editing', async ({
  page,
}, testInfo) => {
  await page.setViewportSize(IPHONE_17_PRO);
  await openApp(page);
  await page.route('**/api/images/history', (route) =>
    route.fulfill({
      json: {
        history: [
          {
            id: 'creation-1',
            mode: 'generate',
            prompt: 'A mountain lake at sunrise.',
            model: 'gpt-image-2.6-sunburst',
            params: { output_format: 'png' },
            inputImages: [],
            maskImage: null,
            outputImageIds: ['fixture-image'],
            createdAt: 1788810000000,
          },
        ],
      },
    }),
  );
  await page.route('**/api/generated-image/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: readFileSync(resolve(__dirname, '../../public/favicon.png')),
    }),
  );
  await navigate(page, 'Create');
  const image = page.getByRole('button', {
    name: 'Open generated image actions',
  });
  await expect(image).toBeVisible();
  await expect
    .poll(() =>
      image.locator('img').evaluate((el: HTMLImageElement) => el.naturalWidth),
    )
    .toBeGreaterThan(0);
  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  const caption = image.locator('.image-caption');
  await expect(caption).toBeVisible();
  const tile = (await image.boundingBox())!;
  const text = (await caption.boundingBox())!;
  expect(text.y).toBeGreaterThanOrEqual(tile.y);
  expect(text.y + text.height).toBeLessThanOrEqual(tile.y + tile.height);
  await page.emulateMedia({ contrast: 'more' });
  await expectSolid(caption);
  await page.emulateMedia({ contrast: 'no-preference' });
  await page.evaluate(() =>
    document.documentElement.style.removeProperty('font-size'),
  );
  await image.click();
  const sheet = page.getByRole('dialog', { name: 'Selected image actions' });
  await expect(sheet).toBeVisible();
  await settleTransitions(page);
  const result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(
    result.violations.map((v) => ({
      id: v.id,
      nodes: v.nodes.map((n) => n.failureSummary),
    })),
  ).toEqual([]);
  await page.screenshot({ path: testInfo.outputPath('image-actions.png') });
  await sheet.getByRole('button', { name: 'Continue editing' }).click();
  await expect(sheet).toBeHidden();
  await expect(
    page.getByRole('radio', { name: 'Edit', exact: true }),
  ).toBeChecked();
  await expect(page.getByRole('button', { name: 'Apply edit' })).toBeVisible();
  await page.getByRole('button', { name: 'Adjust image' }).click();
  await expect(
    page.getByRole('textbox', { name: 'Preserve list' }),
  ).toBeVisible();
});

test('chat photo preview supports keyboard entry, focus containment, and dismissal', async ({
  page,
}) => {
  await openApp(page);
  const conversation = {
    id: 'image-chat',
    name: 'Image review',
    folderId: null,
    messages: [
      {
        role: 'assistant',
        content:
          '![A mountain lake](/api/generated-image/abcdef01-1234-5678-9012-abcdef012345)',
      },
    ],
  };
  await page.route('**/api/session/conversationHistory', (route) =>
    route.fulfill({ json: [conversation] }),
  );
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.route('**/api/generated-image/**', (route) =>
    route.fulfill({
      contentType: 'image/png',
      body: readFileSync(
        resolve(__dirname, '../../public/icons/icon-192x192.png'),
      ),
    }),
  );
  await page.reload();
  const thumbnail = page.getByRole('button', {
    name: 'A mountain lake',
    exact: true,
  });
  await expect(thumbnail).toBeVisible();
  await thumbnail.focus();
  await page.keyboard.press('Enter');
  const preview = page.getByRole('dialog', { name: 'Image preview' });
  await expect(preview).toBeVisible();
  await expect(
    preview.getByRole('img', { name: 'A mountain lake' }),
  ).toBeVisible();
  for (let i = 0; i < 4; i++) {
    await page.keyboard.press('Tab');
    expect(
      await preview.evaluate((el) => el.contains(document.activeElement)),
    ).toBe(true);
  }
  await page.keyboard.press('Escape');
  await expect(preview).toBeHidden();
  await expect(thumbnail).toBeFocused();
  await thumbnail.press('Space');
  await preview.getByRole('button', { name: 'Close fullscreen' }).click();
  await expect(thumbnail).toBeFocused();
});

test('populated activity stays readable and supports keyboard search and details', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const step = (id: string, parent: string, name: string, type: string) => ({
    parent_id: parent,
    function_ancestry: {
      node_id: id,
      parent_id: parent,
      function_name: name,
      depth: parent === 'root' ? 0 : 1,
    },
    payload: {
      UUID: id,
      event_type: type,
      event_timestamp: 1788810000 + (parent === 'root' ? 0 : 1),
      span_event_timestamp: 1788809999,
      name,
      metadata: {
        tool_inputs: { query: 'Apple accessibility guidance' },
        tool_outputs: 'Readable text and keyboard controls.',
      },
    },
  });
  const conversation = {
    id: 'activity-review',
    name: 'Design review',
    folderId: null,
    messages: [
      {
        role: 'assistant',
        content: 'Here is the completed review.',
        intermediateSteps: [
          step('workflow', 'root', 'design_review', 'WORKFLOW_END'),
          step('search', 'workflow', 'webscrape', 'TOOL_END'),
        ],
      },
    ],
  };
  await page.route('**/api/session/conversationHistory', (route) =>
    route.fulfill({ json: [conversation] }),
  );
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.reload();
  const activity = page.getByRole('button', {
    name: /View agent activity/,
    includeHidden: true,
  });
  await activity.click();
  await expect(activity).toHaveAttribute('aria-expanded', 'true');
  const activityPanel = page.getByRole('dialog', {
    name: 'Agent activity',
    exact: true,
  });
  await expect(activityPanel).toBeVisible();
  const expand = activityPanel.getByRole('button', {
    name: 'Show Design Review steps',
  });
  await expand.focus();
  await expand.press('Space');
  await expect(
    page.getByRole('button', { name: 'Hide Design Review steps' }),
  ).toHaveAttribute('aria-expanded', 'true');
  await expect(page.getByRole('dialog')).toHaveCount(1);
  const detailTrigger = activityPanel.getByRole('button', {
    name: 'View Reading a website details',
  });
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await expect(page.locator('html')).toHaveClass(
      colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/,
    );
    await settleTransitions(page);
    await assertFits(page);
    let result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(result.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`activity-${colorScheme}.png`),
    });
    await detailTrigger.focus();
    await detailTrigger.press('Enter');
    const detail = page.getByRole('dialog', {
      name: 'Reading a website details',
    });
    await expect(detail).toBeVisible();
    await expect(
      detail.getByText('Readable text and keyboard controls.', { exact: true }),
    ).toBeVisible();
    await detail.getByRole('button', { name: 'Technical details' }).click();
    await expect(
      detail.getByRole('button', { name: 'Technical details' }),
    ).toHaveAttribute('aria-expanded', 'true');
    await page.evaluate(
      () => (document.documentElement.style.fontSize = '200%'),
    );
    await assertFits(page);
    await settleTransitions(page);
    result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(result.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`activity-details-${colorScheme}.png`),
    });
    await page.keyboard.press('Escape');
    await expect(detail).toBeHidden();
    await expect(detailTrigger).toBeFocused();
    await page.evaluate(() => (document.documentElement.style.fontSize = ''));
  }
  const search = activityPanel.getByRole('textbox', {
    name: 'Search activity',
  });
  await search.fill('no matching activity');
  await expect(
    page.getByText('No activity matches your search.'),
  ).toBeVisible();
  await page.getByRole('button', { name: 'Clear activity search' }).click();
  await expect(search).toBeFocused();
  await expect(detailTrigger).toBeVisible();
  await search.blur();
  await activityPanel
    .getByRole('button', { name: 'Close agent activity' })
    .click();
  await expect(activityPanel).toBeHidden();
  await expect(activity).toHaveAttribute('aria-expanded', 'false');
  await expect(activity).toBeFocused();
  await openSidebar(page);
  const history = page.getByRole('navigation', {
    name: 'Conversation history',
  });
  await expect(
    history.getByRole('button', { name: 'Design review', exact: true }),
  ).toHaveAttribute('aria-current', 'true');
  const more = history.getByRole('button', {
    name: 'Actions for Design review',
  });
  await more.focus();
  await settleTransitions(page);
  let result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(result.violations).toEqual([]);
  await more.press('Enter');
  const menu = page.getByRole('menu', { name: 'Actions for Design review' });
  await expectSolid(menu);
  const rename = menu.getByRole('menuitem', { name: 'Rename' });
  await expect(rename).toBeFocused();
  await expect(more).toHaveAttribute('aria-expanded', 'true');
  result = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
    .analyze();
  expect(result.violations).toEqual([]);
  // Menus move between items with the arrow keys and close with Escape.
  await page.keyboard.press('ArrowDown');
  await expect(
    menu.getByRole('menuitem', { name: 'Download Activity' }),
  ).toBeFocused();
  await page.keyboard.press('Escape');
  await expect(menu).toBeHidden();
  await expect(more).toBeFocused();
  await more.press('Enter');
  await expect(rename).toBeFocused();
  await rename.press('Enter');
  await expect(
    page.getByRole('textbox', { name: 'Conversation name' }),
  ).toBeVisible();
  await page
    .getByRole('textbox', { name: 'Conversation name' })
    .press('Escape');
  await expect(
    history.getByRole('button', { name: 'Design review', exact: true }),
  ).toBeVisible();
  await expect(more).toBeFocused();
});

test('Autonomy handoffs support appearance and text scaling', async ({
  page,
}, testInfo) => {
  await openApp(page);
  const note =
    'The game scene is on in the living room. The office lamp is offline; check its power and connection before trying it again.';
  await page.route('**/api/autonomy/state', (route) =>
    route.fulfill({
      json: {
        version: 2,
        proposals: {},
        actions: {
          lights: {
            id: 'lights',
            kind: 'game_lighting',
            responsibility: 'lighting',
            status: 'completed',
            dueAt: 0,
            createdAt: 0,
            updatedAt: 1,
            attempts: 1,
            payload: {},
            outcome: { status: 'partial', summary: note, reportVersion: 1 },
          },
        },
      },
    }),
  );
  await navigate(page, 'Autonomy');
  await chooseAutomationArea(page, 'Home');
  await expect(page.getByTestId('autonomy-note')).toHaveText(note);
  await expect(
    page.getByText('Partly completed', { exact: true }),
  ).toBeVisible();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await settleTransitions(page);
    const result = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(result.violations).toEqual([]);
    await page.screenshot({
      path: testInfo.outputPath(`autonomy-summary-${colorScheme}.png`),
    });
  }
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '200%';
  });
  await assertFits(page);
  await page.screenshot({
    path: testInfo.outputPath('autonomy-summary-large-text.png'),
  });
});

test('memory save errors remain in the editor with the draft available to retry', async ({
  page,
}) => {
  await openApp(page);
  await openAdvancedSettings(page, 'Memory Center');
  await page.getByRole('tab', { name: 'Advanced facts' }).click();
  await page.getByRole('button', { name: 'Edit memory' }).click();
  const editor = page.getByRole('dialog', { name: 'Edit memory' });
  const text = editor.getByRole('textbox', { name: 'Memory text' });
  await text.fill('Keep my revised memory.');
  await page.route('**/api/memory/memories/fact-1', (route) =>
    route.fulfill({
      status: 503,
      json: { error: 'Memory is temporarily unavailable. Please retry.' },
    }),
  );
  await editor.getByRole('button', { name: 'Save memory' }).click();
  await expect(editor.getByRole('alert')).toHaveText(
    'Memory is temporarily unavailable. Please retry.',
  );
  await expect(text).toHaveValue('Keep my revised memory.');
  await expect(text).toHaveAccessibleDescription(
    'Memory is temporarily unavailable. Please retry.',
  );
  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  await assertFits(page);
  await page.route('**/api/memory/memories/fact-1', async (route) => {
    expect(route.request().postDataJSON()).toEqual({
      text: 'Keep my revised memory.',
    });
    await route.fulfill({ json: {} });
  });
  await editor.getByRole('button', { name: 'Save memory' }).click();
  await expect(editor).toBeHidden();
  await expect(
    page.getByRole('status').filter({ hasText: 'Memory updated.' }),
  ).toBeVisible();
});

test('custom image dimensions have persistent labels and recoverable validation', async ({
  page,
}, testInfo) => {
  await openApp(page);
  await navigate(page, 'Create');
  const width = page.viewportSize()!.width;
  if (width < 768)
    await page.getByRole('button', { name: 'Adjust image' }).click();
  else if (width < 1024)
    await page
      .getByRole('button', { name: 'Image settings', exact: true })
      .click();
  await page
    .getByRole('combobox', { name: 'Size', exact: true })
    .selectOption('custom');
  const imageWidth = page.getByRole('spinbutton', { name: 'Image width' });
  const imageHeight = page.getByRole('spinbutton', { name: 'Image height' });
  await imageWidth.fill('17');
  await imageHeight.fill('2048');
  const apply = page.getByRole('button', { name: 'Apply', exact: true });
  await apply.click();
  await expect(imageWidth).toHaveAttribute('aria-invalid', 'true');
  await expect(imageWidth).toHaveValue('17');
  const validation = page
    .getByRole('alert')
    .filter({ hasText: /Width and height/ });
  await expect(validation).toBeVisible();
  await imageWidth.fill('2048');
  await apply.click();
  await expect(imageWidth).toHaveAttribute('aria-invalid', 'false');
  await expect(validation).toHaveCount(0);
  await settleTransitions(page);
  await page.screenshot({ path: testInfo.outputPath('create-settings.png') });
  await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
  await settleTransitions(page);
  await assertFits(page);
  if (width >= 768 && width < 1024) {
    await page.setViewportSize({ width: 780, height: 1194 });
    await settleTransitions(page);
    await assertFits(page);
  }
  await apply.scrollIntoViewIfNeeded();
  await settleTransitions(page);
  await page.screenshot({
    path: testInfo.outputPath('custom-size-large-text.png'),
  });
});

test('LaTeX renders alongside unchanged code and JSON exports', async ({
  page,
}) => {
  const code = '\\(x^2\\)';
  const json = JSON.stringify({
    message: "It's ready",
    command: "echo 'hello'",
  });
  const conversation = {
    id: 'math-and-code',
    name: 'Math and code',
    folderId: null,
    messages: [
      {
        role: 'assistant' as const,
        content: [
          'Price: $5 to $10. Formula: \\(x^2\\).',
          '\\[y^2\\]',
          `\`\`\`latex\n${code}\n\`\`\``,
          `\`\`\`json\n${json}\n\`\`\``,
        ].join('\n\n'),
      },
    ],
  };
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (value: string) => {
          (window as any).__copiedCode = value;
        },
      },
    });
  });
  await openApp(page, [conversation]);
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.reload();
  const response = page.locator('.chat-bubble-assistant');
  await expect(response.locator('.katex')).toHaveCount(2);
  await expect(response.locator('.katex-display')).toHaveCount(1);
  await expect(response).toContainText('Price: $5 to $10.');
  const blocks = response.locator('.codeblock');
  await expect(blocks).toHaveCount(2);
  await expect(blocks.nth(0).locator('pre code')).toHaveText(code);
  await expect(blocks.nth(1).locator('pre code')).toHaveText(
    JSON.stringify(JSON.parse(json), null, 2),
  );
  const expand = page.getByRole('button', {
    name: 'Show Full Response',
    exact: true,
  });
  if (await expand.isVisible()) await expand.click();
  await blocks
    .nth(1)
    .getByRole('button', { name: 'Copy code', exact: true })
    .click();
  await expect
    .poll(() => page.evaluate(() => (window as any).__copiedCode))
    .toBe(JSON.stringify(JSON.parse(json), null, 2));
});
