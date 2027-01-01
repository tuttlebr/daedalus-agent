import { expectTouchIcon } from '../helpers/branding';
import {
  assertFits,
  closeAppSettings,
  openAdvancedSettings,
  navigate,
  openApp,
  settleTransitions,
} from '../helpers/design';

import { devices, expect, test, type Locator } from '@playwright/test';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

test.use({ serviceWorkers: 'block' });

test.describe('Home Screen icon in the initial document', () => {
  test.use({ javaScriptEnabled: false });

  test('the wing is embedded even when Safari cannot fetch icons', async ({
    page,
  }) => {
    await page.route('**/*.png*', (route) => route.abort());
    for (const path of ['/', '/login']) {
      await page.goto(path);
      await expectTouchIcon(page, 'light');
    }
  });
});

test('Safari can discover the wing without a session, worker or React', async ({
  page,
  request,
}) => {
  for (const path of [
    '/apple-touch-icon.png',
    '/apple-touch-icon-precomposed.png',
  ]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    expect(response.headers()['content-type']).toContain('image/png');
    expect(await response.body()).toEqual(
      readFileSync('public/apple-touch-icon.png'),
    );
  }

  await page.route('**/_next/static/**/*.js*', (route) => route.abort());
  await page.route('**/*.png*', (route) => route.abort());
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.goto('/login');
  await expectTouchIcon(page, 'dark');
  const dimensions = await page
    .locator('link[rel="apple-touch-icon"]')
    .evaluate(async (link: HTMLLinkElement) => {
      const image = new Image();
      image.src = link.href;
      await image.decode();
      return [image.naturalWidth, image.naturalHeight];
    });
  expect(dimensions).toEqual([180, 180]);
  await page.evaluate(() =>
    localStorage.setItem(
      'ui-settings',
      JSON.stringify({ state: { lightMode: 'light' } }),
    ),
  );
  await page.reload();
  await expectTouchIcon(page, 'light');
});

// These sizes also cover newer models sharing the same CSS screen dimensions.
const phones = [
  { name: 'iPhone 16e', screen: { width: 390, height: 844 } },
  { name: 'iPhone 16', screen: { width: 393, height: 852 } },
  { name: 'iPhone 16 Plus', screen: { width: 430, height: 932 } },
  { name: 'iPhone 16 Pro', screen: { width: 402, height: 874 } },
  { name: 'iPhone 16 Pro Max', screen: { width: 440, height: 956 } },
  { name: 'iPhone Air', screen: { width: 420, height: 912 } },
];
for (const { name: phone, screen } of phones) {
  for (const standalone of [false, true]) {
    for (const landscape of [false, true]) {
      test(`${phone} ${standalone ? 'Home Screen' : 'Safari'} ${
        landscape ? 'landscape' : 'portrait'
      } keeps navigation and typing usable`, async ({ page }, testInfo) => {
        const viewport = standalone
          ? landscape
            ? { width: screen.height, height: screen.width }
            : screen
          : devices[`${phone}${landscape ? ' landscape' : ''}`].viewport;
        await page.setViewportSize(viewport);
        await page.addInitScript((installed) => {
          Object.defineProperty(navigator, 'standalone', {
            configurable: true,
            value: installed,
          });
          localStorage.setItem('pwa-install-blocked', '1');
        }, standalone);
        await openApp(page);
        // Realistic lists make both destination pages scroll in every phone
        // orientation, so safe-area checks also cover content passing the top.
        await page.route('**/api/memory/pages', (route) =>
          route.fulfill({
            json: {
              items: Array.from({ length: 8 }, (_, index) => ({
                id: `page-${index}`,
                name: `Knowledge page ${index + 1}`,
                description:
                  'Useful details saved from previous conversations.',
                is_stale: false,
              })),
              total: 8,
            },
          }),
        );
        await page.route('**/api/google-workspace/connections', (route) =>
          route.fulfill({
            json: {
              connections: [
                'Gmail',
                'Calendar',
                'Drive',
                'Docs',
                'Sheets',
                'Tasks',
              ].map((label) => ({
                id: label.toLowerCase(),
                label,
                description: `Use ${label} from your conversations.`,
                authorizationSaved: false,
              })),
            },
          }),
        );
        const left = landscape ? 59 : 0;
        const top = standalone && !landscape ? 62 : 0;
        await page.evaluate(
          ({ left, standalone, landscape }) => {
            const style = document.documentElement.style;
            style.setProperty('--safe-area-inset-left', `${left}px`);
            style.setProperty('--safe-area-inset-right', `${left}px`);
            style.setProperty(
              '--safe-area-inset-top',
              standalone && !landscape ? '62px' : '0px',
            );
            style.setProperty(
              '--safe-area-inset-bottom',
              landscape ? '21px' : '34px',
            );
          },
          { left, standalone, landscape },
        );
        await expect
          .poll(
            async () =>
              (
                await page.locator('#main-content').boundingBox()
              )?.height,
          )
          .toBeCloseTo(viewport.height, 0);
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
          await assertFits(page);
          if (advanced) {
            await settleTransitions(page);
            const scrollport = panel.locator('.app-page');
            const title = panel.getByRole('heading', { level: 1 });
            const initial = (await scrollport.boundingBox())!;
            const titleBox = (await title.boundingBox())!;
            expect(initial.y).toBeGreaterThanOrEqual(top);
            // Normal page spacing belongs below the safe region, rather than
            // being consumed by the status-bar inset.
            expect(titleBox.y - initial.y).toBeGreaterThanOrEqual(16);
            await expect
              .poll(() =>
                scrollport.evaluate((el) => el.scrollHeight - el.clientHeight),
              )
              .toBeGreaterThan(40);
            await scrollport.evaluate((el) => {
              el.scrollTop = 40;
            });
            await expect
              .poll(() => scrollport.evaluate((el) => el.scrollTop))
              .toBe(40);
            const scrolled = (await scrollport.boundingBox())!;
            expect(scrolled.y).toBeCloseTo(initial.y, 1);
            expect((await title.boundingBox())!.y).toBeLessThan(titleBox.y);
            if (top > 0) {
              // The system region must be outside the scrollport even after
              // its internal padding and heading have scrolled away.
              expect(
                await scrollport.evaluate(
                  (el, safeTop) =>
                    el.contains(
                      document.elementFromPoint(
                        window.innerWidth / 2,
                        safeTop - 1,
                      ),
                    ),
                  top,
                ),
              ).toBe(false);
            }
            await page.screenshot({
              path: testInfo.outputPath(`${view}-scrolled-safe-top.png`),
            });
            if (view === 'Memory Center' && !landscape) {
              const search = page.getByPlaceholder('Search Knowledge Pages');
              await search.focus();
              // iOS shrinks the visual viewport while retaining the layout
              // viewport. Model that resize, then the browser revealing input.
              await page.evaluate(() => {
                const viewport = window.visualViewport!;
                Object.defineProperty(viewport, 'height', {
                  configurable: true,
                  value: 500,
                });
                viewport.dispatchEvent(new Event('resize'));
              });
              await expect(page.locator('#main-content')).toHaveAttribute(
                'data-keyboard-open',
                'true',
              );
              await search.evaluate((el) =>
                el.scrollIntoView({ block: 'start' }),
              );
              const input = (await search.boundingBox())!;
              expect(input.y).toBeGreaterThanOrEqual(top);
              expect(input.y + input.height).toBeLessThanOrEqual(500);
              await search.blur();
              await page.evaluate(() => {
                const viewport = window.visualViewport!;
                Reflect.deleteProperty(viewport, 'height');
                viewport.dispatchEvent(new Event('resize'));
              });
              await expect(page.locator('#main-content')).toHaveAttribute(
                'data-keyboard-open',
                'false',
              );
            }
            await closeAppSettings(page);
          }
        }
        await navigate(page, 'Chat');
        const input = page.getByPlaceholder('Send a message...');
        await input.fill('Keep this draft');
        await input.press('Enter');
        await expect(input).toHaveValue('Keep this draft\n');
        const box = (await input.boundingBox())!;
        expect(box.x).toBeGreaterThanOrEqual(left);
        expect(box.x + box.width).toBeLessThanOrEqual(viewport.width - left);
        if (landscape && viewport.width >= 768) {
          expect(box.y + box.height).toBeLessThanOrEqual(viewport.height - 21);
        }
        await expect(input).toBeInViewport({ ratio: 1 });
        await expect(
          page.getByRole('button', { name: 'Send message' }),
        ).toBeInViewport({ ratio: 1 });
        await page.screenshot({ path: testInfo.outputPath('iphone-chat.png') });
      });
    }
  }
}

test('installed destinations and drawers preserve spacing below the status region', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 402, height: 874 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', {
      configurable: true,
      value: true,
    });
  });
  await page.routeWebSocket('**/*', (socket) => socket.close());
  await openApp(page);
  await page.evaluate(() => {
    document.documentElement.style.setProperty(
      '--safe-area-inset-bottom',
      '34px',
    );
  });

  const setInset = (top: number) =>
    page.evaluate((inset) => {
      document.documentElement.style.setProperty(
        '--safe-area-inset-top',
        `${inset}px`,
      );
    }, top);
  const measurements: Array<{
    surface: string;
    inset: number;
    surfaceTop: number;
    anchorTop: number;
  }> = [];

  async function checkSpacing(
    surface: Locator,
    anchor: Locator,
    name: string,
    minimumGap: number,
  ) {
    await setInset(0);
    await expect(anchor).toBeVisible();
    await settleTransitions(page);
    const ordinarySurface = (await surface.boundingBox())!;
    const ordinaryAnchor = (await anchor.boundingBox())!;
    measurements.push({
      surface: name,
      inset: 0,
      surfaceTop: ordinarySurface.y,
      anchorTop: ordinaryAnchor.y,
    });
    expect(ordinaryAnchor.y - ordinarySurface.y).toBeGreaterThanOrEqual(
      minimumGap,
    );
    for (const top of [59, 62]) {
      await setInset(top);
      await settleTransitions(page);
      const surfaceBox = (await surface.boundingBox())!;
      const anchorBox = (await anchor.boundingBox())!;
      measurements.push({
        surface: name,
        inset: top,
        surfaceTop: surfaceBox.y,
        anchorTop: anchorBox.y,
      });
      // An inset moves the complete content region. It must not replace the
      // ordinary space above a heading or the first control in a drawer.
      expect(surfaceBox.y - ordinarySurface.y).toBeCloseTo(top, 1);
      expect(anchorBox.y - ordinaryAnchor.y).toBeCloseTo(top, 1);
      expect(anchorBox.y - surfaceBox.y).toBeGreaterThanOrEqual(minimumGap);
      expect(
        await surface.evaluate(
          (el, inset) =>
            el.contains(
              document.elementFromPoint(window.innerWidth / 2, inset - 1),
            ),
          top,
        ),
      ).toBe(false);
      if (top === 62) {
        await settleTransitions(page);
        await page.screenshot({
          path: testInfo.outputPath(`${name}-safe-top.png`),
        });
      }
    }
    await setInset(0);
  }

  for (const view of ['Chat', 'Create', 'Autonomy']) {
    await navigate(page, view);
    const panel = page.getByRole('tabpanel', { name: view, exact: true });
    await checkSpacing(
      panel,
      panel.getByRole('heading', { level: 1 }),
      view,
      20,
    );
    if (view === 'Autonomy') {
      // Autonomy's controls now live in the page header.
      await checkSpacing(
        panel,
        panel.getByRole('button', { name: 'Refresh', exact: true }),
        'Autonomy controls',
        20,
      );
    }
  }

  for (const drawer of [
    {
      view: 'Chat',
      trigger: 'Open conversation history',
      name: 'Navigation menu',
      close: 'Close sidebar',
    },
    {
      view: 'Create',
      trigger: 'History',
      name: 'Session history',
      close: 'Close history',
    },
  ]) {
    await navigate(page, drawer.view);
    await page
      .getByRole('button', { name: drawer.trigger, exact: true })
      .click();
    const dialog = page.getByRole('dialog', { name: drawer.name, exact: true });
    const close = dialog.getByRole('button', {
      name: drawer.close,
      exact: true,
    });
    await checkSpacing(
      dialog.locator('.app-dialog-panel'),
      close,
      drawer.name,
      10,
    );
    await close.click();
  }

  const conversation = {
    id: 'safe-area-document',
    name: 'Document spacing',
    folderId: null,
    messages: [
      {
        role: 'assistant',
        content:
          '<!doctype html><html><body><h1>Example document</h1><p>Readable content below the status area.</p></body></html>',
      },
    ],
  };
  await page.route('**/api/session/conversationHistory', (route) =>
    route.fulfill({ json: [conversation] }),
  );
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await navigate(page, 'Chat');
  await page.reload();
  await page
    .getByRole('button', { name: 'View fullscreen', exact: true })
    .click();
  const documentDialog = page.getByRole('dialog', {
    name: 'Response document',
  });
  await checkSpacing(
    documentDialog.locator('.app-dialog-panel'),
    documentDialog.getByRole('button', { name: 'Close fullscreen' }),
    'Fullscreen document',
    10,
  );
  await documentDialog
    .getByRole('button', { name: 'Close fullscreen' })
    .click();
  writeFileSync(
    testInfo.outputPath('safe-area-geometry.json'),
    JSON.stringify(measurements, null, 2),
  );
});

test('installation guidance leaves the sign-in controls uncovered', async ({
  page,
}) => {
  await page.clock.install();
  await page.route('**/api/auth/me', (route) =>
    route.fulfill({ status: 401, json: {} }),
  );
  await page.goto('/login');
  const toggle = page.getByRole('switch', { name: 'Reduce transparency' });
  await expect(toggle).toBeVisible();
  // Let the delayed Safari installation prompt arrive before testing the hit.
  await page.clock.fastForward(3000);
  await expect(
    page.getByRole('complementary', { name: 'Install Daedalus' }),
  ).toBeHidden();
  await toggle.click({ trial: true });
});

test('Safari explains installation while Home Screen launch suppresses it', async ({
  page,
}) => {
  await openApp(page);
  const prompt = page.getByRole('complementary', { name: 'Install Daedalus' });
  await expect(prompt).toBeVisible();
  await expect(prompt).toContainText('Add to Home Screen');
  await page.getByPlaceholder('Send a message...').focus();
  await expect(prompt).toBeHidden();
  await page.getByPlaceholder('Send a message...').blur();
  await expect(prompt).toBeVisible();
  await prompt
    .getByRole('button', { name: 'Dismiss install instructions' })
    .click();
  await page.reload();
  await expect(prompt).toBeHidden();
  await page.addInitScript(() => {
    localStorage.removeItem('pwa-install-dismissed');
    Object.defineProperty(navigator, 'standalone', {
      configurable: true,
      value: true,
    });
  });
  await page.reload();
  await expect(page.locator('html')).toHaveAttribute(
    'data-app-display-mode',
    'standalone',
  );
  await expect(prompt).toBeHidden();
});

test('a fetched Chat file saves with a fresh tap and cancellation keeps the conversation', async ({
  page,
}, testInfo) => {
  await page.addInitScript(() => {
    localStorage.setItem('pwa-install-blocked', '1');
    Object.defineProperty(navigator, 'standalone', {
      configurable: true,
      value: true,
    });
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: () => true,
    });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async ({ files }: ShareData) => {
        (window as any).__savedFile = {
          name: files![0].name,
          text: await files![0].text(),
          type: files![0].type,
          active: navigator.userActivation.isActive,
        };
        throw new DOMException('User cancelled', 'AbortError');
      },
    });
  });
  const conversation = {
    id: 'download-chat',
    name: 'Download review',
    folderId: null,
    messages: [
      {
        role: 'assistant' as const,
        content:
          '[Download report](/api/session/documentStorage?documentId=report&sessionId=sandbox-test)',
      },
    ],
  };
  await openApp(page, [conversation]);
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  await page.route('**/api/session/documentStorage?**', (route) =>
    route.fulfill({
      contentType: 'text/markdown',
      headers: { 'Content-Disposition': 'attachment; filename="report.md"' },
      body: '# Original report\n',
    }),
  );
  await page.reload();
  const originalURL = page.url();
  const downloads: string[] = [];
  page.on('download', (download) =>
    downloads.push(download.suggestedFilename()),
  );
  await page.getByRole('link', { name: 'Download report' }).click();
  const dialog = page.getByRole('dialog', { name: 'Save file' });
  await expect(dialog).toBeVisible();
  await settleTransitions(page);
  await page.screenshot({ path: testInfo.outputPath('save-file.png') });
  expect(
    await page.evaluate(() => (window as any).__savedFile),
  ).toBeUndefined();
  await dialog.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(dialog).toBeHidden();
  expect(await page.evaluate(() => (window as any).__savedFile)).toEqual({
    name: 'report.md',
    text: '# Original report\n',
    type: 'text/markdown',
    active: true,
  });
  expect(downloads).toEqual([]);
  expect(page.url()).toBe(originalURL);
  await expect(
    page.getByRole('link', { name: 'Download report' }),
  ).toBeVisible();
});

test('landscape touch controls stay visible and Chat images save their original bytes', async ({
  page,
}) => {
  await page.setViewportSize({ width: 874, height: 402 });
  await page.addInitScript(() => {
    localStorage.setItem('pwa-install-blocked', '1');
    Object.defineProperty(navigator, 'canShare', {
      configurable: true,
      value: () => true,
    });
    Object.defineProperty(navigator, 'share', {
      configurable: true,
      value: async ({ files }: ShareData) => {
        (window as any).__sharedImage = {
          active: navigator.userActivation.isActive,
          type: files![0].type,
          bytes: Array.from(new Uint8Array(await files![0].arrayBuffer())),
        };
      },
    });
  });
  const imageId = 'abcdef01-1234-5678-9012-abcdef012345';
  const conversation = {
    id: 'image-chat',
    name: 'Image review',
    folderId: null,
    messages: [
      {
        role: 'assistant' as const,
        content: `![Mountain lake](/api/generated-image/${imageId})`,
      },
    ],
  };
  const original = readFileSync(
    resolve(__dirname, '../../public/icons/icon-192x192.png'),
  );
  await openApp(page, [conversation]);
  await page.route('**/api/session/selectedConversation', (route) =>
    route.fulfill({ json: conversation }),
  );
  const requests: string[] = [];
  await page.route('**/api/generated-image/**', (route) => {
    requests.push(route.request().url());
    return route.fulfill({ contentType: 'image/png', body: original });
  });
  await page.reload();
  const download = page.getByRole('button', {
    name: 'Download image',
    exact: true,
  });
  await expect(download).toBeVisible();
  await settleTransitions(page);
  await expect(download.locator('..')).toHaveCSS('opacity', '1');
  const box = (await download.boundingBox())!;
  expect(box.width).toBeGreaterThanOrEqual(44);
  expect(box.height).toBeGreaterThanOrEqual(44);
  requests.length = 0;
  await download.click();
  const save = page.getByRole('dialog', { name: 'Save file' });
  await expect(save).toBeVisible();
  expect(requests.some((url) => new URL(url).search === '')).toBe(true);
  await save.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(save).toBeHidden();
  expect(await page.evaluate(() => (window as any).__sharedImage)).toEqual({
    active: true,
    type: 'image/png',
    bytes: Array.from(original),
  });
  await page.getByRole('button', { name: 'Toggle sidebar' }).click();
  // Touch has no hover: every row's More button stays visible.
  const more = page.getByRole('button', { name: /^Actions for / });
  await expect(more.first()).toBeVisible();
  for (const button of await more.all())
    await expect(button).toHaveCSS('opacity', '1');
});
