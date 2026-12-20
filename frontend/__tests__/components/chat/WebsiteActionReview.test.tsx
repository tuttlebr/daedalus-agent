import { act } from 'react';
import { createRoot } from 'react-dom/client';

import {
  needsWebsiteReview,
  WEBSITE_REVIEW_NOTICE,
} from '@/utils/app/websiteReview';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import { WebsiteActionReview } from '@/components/chat/WebsiteActionReview';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@/utils/fetchWithTimeout', () => ({ fetchWithTimeout: vi.fn() }));

const preview = {
  reviewId: 'a'.repeat(32),
  origin: 'https://widget.example.org',
  site: 'https://example.org',
  destination: 'https://requests.example.net',
  label: 'Save <b>details</b>',
  fields: [
    { label: 'Name', value: 'Disposable name' },
    { label: 'Updates', value: 'Unchecked' },
  ],
};
const mock = vi.mocked(fetchWithTimeout);
const onSend = vi.fn();
let root: ReturnType<typeof createRoot>;

function button(name: string) {
  const found = Array.from(document.querySelectorAll('button')).find(
    (b) => b.textContent === name,
  );
  expect(found).toBeDefined();
  return found!;
}

async function click(label: string) {
  await act(async () => button(label).click());
}

beforeEach(async () => {
  vi.resetAllMocks();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <WebsiteActionReview conversationId="chat-one" onSend={onSend} />,
    ),
  );
});

afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = '';
  vi.unstubAllGlobals();
});

it('shows a visible review prompt only for the assistant handoff, including after progress', () => {
  expect(
    needsWebsiteReview({
      role: 'assistant',
      content: 'I found the page.\n' + WEBSITE_REVIEW_NOTICE,
    }),
  ).toBe(true);
  expect(
    needsWebsiteReview({ role: 'user', content: WEBSITE_REVIEW_NOTICE }),
  ).toBe(false);
  expect(needsWebsiteReview({ role: 'assistant', content: 'Done' })).toBe(
    false,
  );
  expect(button('Review website action').disabled).toBe(false);
  expect(mock).not.toHaveBeenCalled();
});

it('shows the real origins, fields and control as plain text and approves once', async () => {
  mock
    .mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(Response.json({ clicked: true }));
  await click('Review website action');
  const dialog = document.querySelector('dialog')!;
  for (const text of [
    preview.origin,
    preview.site,
    preview.destination,
    preview.label,
    'Disposable name',
    'Unchecked',
  ])
    expect(dialog.textContent).toContain(text);
  expect(dialog.querySelector('b')).toBeNull();
  expect(dialog.textContent).not.toContain(preview.reviewId);
  const approve = button('Approve once');
  await act(async () => {
    approve.click();
    approve.click();
  });
  expect(mock).toHaveBeenCalledTimes(2);
  expect(JSON.parse(String(mock.mock.calls[1][1]?.body))).toEqual({
    operation: 'approveAction',
    reviewId: preview.reviewId,
    conversationId: 'chat-one',
  });
  expect(onSend).toHaveBeenCalledTimes(1);
  expect(onSend.mock.calls[0][0].content).toContain('Do not repeat');
  expect(JSON.stringify(onSend.mock.calls)).not.toMatch(
    /Disposable|Save|example|aaaaa/,
  );
  expect(document.querySelector('dialog')).toBeNull();
});

it('hides without a decision, refreshes the review and cancels without submitting a chat turn', async () => {
  const fresh = 'b'.repeat(32);
  mock
    .mockResolvedValueOnce(Response.json(preview))
    .mockResolvedValueOnce(Response.json({ ...preview, reviewId: fresh }))
    .mockResolvedValueOnce(Response.json({ cancelled: true }));
  await click('Review website action');
  await click('Hide');
  expect(mock).toHaveBeenCalledTimes(1);
  expect(document.body.textContent).not.toContain('Disposable');
  await click('Review website action');
  await click('Cancel action');
  expect(JSON.parse(String(mock.mock.calls[2][1]?.body))).toEqual({
    operation: 'cancelAction',
    reviewId: fresh,
    conversationId: 'chat-one',
  });
  expect(onSend).not.toHaveBeenCalled();
  expect(document.body.textContent).toContain('Cancelled');
});

it.each(['changed', 'lost'])(
  'does not retry or claim success after a %s decision',
  async (kind) => {
    mock.mockResolvedValueOnce(Response.json(preview));
    if (kind === 'lost')
      mock.mockRejectedValueOnce(new Error('private diagnostic'));
    else
      mock.mockResolvedValueOnce(
        Response.json({ reason: 'changed' }, { status: 422 }),
      );
    await click('Review website action');
    await click('Approve once');
    expect(mock).toHaveBeenCalledTimes(2);
    expect(onSend).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain(
      kind === 'changed' ? 'page changed' : 'result is unclear',
    );
    expect(document.body.textContent).not.toMatch(
      /Approve once|diagnostic|Disposable/,
    );
  },
);

it('never sends a continuation to a newly selected conversation', async () => {
  mock.mockResolvedValueOnce(Response.json(preview));
  await click('Review website action');
  let finish!: (data: Response) => void;
  mock.mockReturnValueOnce(
    new Promise<Response>((resolve) => {
      finish = resolve;
    }),
  );
  await click('Approve once');
  await act(async () => root.render(null));
  await act(async () => finish(Response.json({ clicked: true })));
  expect(onSend).not.toHaveBeenCalled();
});
