import { expect, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';

export async function expectTouchIcon(page: Page, theme: 'light' | 'dark') {
  const icon = page.locator('head link[rel="apple-touch-icon"]');
  await expect(icon).toHaveCount(1);
  await expect(icon).toHaveAttribute('sizes', '180x180');
  const file = theme === 'dark' ? 'apple-touch-icon-dark' : 'apple-touch-icon';
  const png = readFileSync(`public/${file}.png`, 'base64');
  await expect(icon).toHaveAttribute('href', `data:image/png;base64,${png}`);
}
