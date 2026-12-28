import { act, type ComponentProps } from 'react';
import { createRoot } from 'react-dom/client';

import { parseIntermediateDataLine } from '@/utils/app/asyncStepParser';
import {
  needsWebsiteCheck,
  WEBSITE_CHECK_NOTICE,
  WEBSITE_REVIEW_NOTICE,
} from '@/utils/app/websiteReview';

import type { PrivateBrowserView } from '@/components/chat/PrivateBrowserView';
import { WebsiteCheck } from '@/components/chat/WebsiteCheck';

import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/components/chat/PrivateBrowserView', () => ({
  PrivateBrowserView: ({
    conversationId,
    onFinish,
    onDiscard,
    onClose,
  }: ComponentProps<typeof PrivateBrowserView>) => (
    <div>
      Private tab for{' '}
      {typeof conversationId === 'string'
        ? conversationId
        : conversationId.automationId}
      <button onClick={onClose}>Hide</button>
      <button onClick={onDiscard}>Discard tab</button>
      <button onClick={onFinish}>Return to agent</button>
    </div>
  ),
}));

const onSend = vi.fn();
let root: ReturnType<typeof createRoot>;

function click(label: string) {
  const button = Array.from(document.querySelectorAll('button')).find(
    (item) => item.textContent === label,
  );
  expect(button).toBeDefined();
  act(() => button!.click());
}

beforeEach(() => {
  onSend.mockReset();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('crypto', webcrypto);
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  act(() =>
    root.render(<WebsiteCheck conversationId="chat-one" onSend={onSend} />),
  );
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('shows the check only for an assistant handoff and opens the current tab on demand', () => {
  expect(
    needsWebsiteCheck({
      role: 'assistant',
      content: 'Progress\n' + WEBSITE_CHECK_NOTICE,
    }),
  ).toBe(true);
  expect(
    needsWebsiteCheck({ role: 'user', content: WEBSITE_CHECK_NOTICE }),
  ).toBe(false);
  expect(
    needsWebsiteCheck({ role: 'assistant', content: WEBSITE_REVIEW_NOTICE }),
  ).toBe(false);
  expect(document.body.textContent).not.toContain('chat-one');
  click('Finish website check');
  expect(document.body.textContent).toContain('Private tab for chat-one');
  click('Hide');
  expect(onSend).not.toHaveBeenCalled();
  click('Finish website check');
  click('Return to agent');
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend.mock.calls[0][0]).toEqual({
    role: 'user',
    content: expect.stringContaining('Read the open tab'),
  });
  expect(onSend.mock.calls[0][0].content).toContain('Do not repeat');
  expect(JSON.stringify(onSend.mock.calls)).not.toMatch(/chat-one|signed in/);
});

it('offers an unresolved check from the latest browser result even without a handoff message', () => {
  const step = (output: unknown, tool = 'browser_tool') =>
    parseIntermediateDataLine(
      JSON.stringify({
        name: 'Function Complete: ' + tool,
        payload: JSON.stringify(output),
      }),
    );
  const page = { url: 'https://example.org/', websiteCheck: 'human' };
  const assistant = {
    role: 'assistant' as const,
    content: 'Other work is complete.',
  };
  expect(
    needsWebsiteCheck({
      ...assistant,
      intermediateSteps: [step(page), step({}, 'other')],
    }),
  ).toBe(true);
  for (const result of [
    step({ closed: true }),
    step({ url: page.url }),
    step('Error'),
    step({ ...page, url: 'http://example.org/' }),
  ]) {
    expect(
      needsWebsiteCheck({
        ...assistant,
        intermediateSteps: [step(page), result],
      }),
    ).toBe(false);
  }
  expect(
    needsWebsiteCheck({
      ...assistant,
      intermediateSteps: [step(page, 'other')],
    }),
  ).toBe(false);
});

it('closes a discarded check without resuming the agent', () => {
  click('Finish website check');
  click('Discard tab');
  expect(document.body.textContent).toContain('Website tab closed.');
  expect(document.body.textContent).not.toContain('Finish website check');
  expect(onSend).not.toHaveBeenCalled();
});

it('explains how to use a secure connection before opening a private view', () => {
  vi.stubGlobal('crypto', {});
  click('Finish website check');
  expect(document.body.textContent).toContain('HTTPS');
  expect(document.body.textContent).not.toContain('chat-one');
  click('Close');
  expect(onSend).not.toHaveBeenCalled();
});
