import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { ChatView } from '@/components/chat/ChatView';

import { useConversationStore, useUISettingsStore } from '@/state';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const session = vi.hoisted(() => ({
  username: 'alice',
  listeners: new Map<string, () => void>(),
}));
vi.mock('@/components/auth', () => ({
  useAuth: () => ({
    user: session.username ? { username: session.username } : null,
  }),
}));
vi.mock('@/services/websocket', () => ({
  getWebSocketManager: () => ({
    on: (event: string, callback: () => void) => {
      session.listeners.set(event, callback);
      return () => session.listeners.delete(event);
    },
  }),
}));
vi.mock('@/hooks/useAsyncChat', () => ({
  useAsyncChat: () => ({ jobStatusByConversationId: {} }),
}));
vi.mock('@/components/chat/ChatInput', () => ({ ChatInput: () => null }));
vi.mock('@/components/chat/MessageBubble', () => ({
  MessageBubble: () => null,
}));

const read = vi.fn<typeof fetch>();
const count = (value: number) => Response.json({ count: value });
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', read.mockReset());
  session.username = 'alice';
  useUISettingsStore.setState({ activeView: 'chat', autonomyArea: 'cluster' });
  useConversationStore.setState({
    conversations: [],
    selectedConversationId: null,
  });
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

async function update() {
  session.listeners.get('autonomy_status')?.();
  await act(() => vi.advanceTimersByTimeAsync(250));
}

it('opens the saved automations without creating a chat or changing any rules', async () => {
  read.mockResolvedValueOnce(count(1)).mockResolvedValueOnce(count(0));
  await act(() => root.render(<ChatView />));
  expect(container.textContent).toContain('1 automation needs verification');
  const review = Array.from(container.querySelectorAll('button')).find(
    (button) => button.textContent?.includes('Review in Autonomy'),
  );
  expect(review).toBeDefined();
  act(() => review!.click());
  expect(useUISettingsStore.getState()).toMatchObject({
    activeView: 'autonomy',
    autonomyArea: 'automations',
  });
  expect(useConversationStore.getState().conversations).toHaveLength(0);
  expect(session.listeners.has('autonomy_status')).toBe(false);
  expect(session.listeners.has('connected')).toBe(false);
  await act(() => useUISettingsStore.getState().setActiveView('chat'));
  expect(container.textContent).not.toContain('verification');
  expect(read).toHaveBeenCalledTimes(2);
  for (const [url, options] of read.mock.calls) {
    expect(url).toBe('/api/autonomy/attention');
    expect(options?.method ?? 'GET').toBe('GET');
  }
});

it('coalesces status events, skips hidden tabs and refreshes on return without polling', async () => {
  const visibility = vi.spyOn(document, 'visibilityState', 'get');
  visibility.mockReturnValue('visible');
  read
    .mockResolvedValueOnce(count(0))
    .mockResolvedValueOnce(count(2))
    .mockResolvedValueOnce(new Response('', { status: 401 }));
  await act(() => root.render(<ChatView />));
  expect(container.textContent).not.toContain('verification');
  session.listeners.get('autonomy_status')?.();
  await update();
  expect(container.textContent).toContain('2 automations need verification');
  await act(() => vi.advanceTimersByTimeAsync(60000));
  visibility.mockReturnValue('hidden');
  act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await update();
  expect(read).toHaveBeenCalledTimes(2);
  visibility.mockReturnValue('visible');
  await act(() => {
    document.dispatchEvent(new Event('visibilitychange'));
  });
  expect(read).toHaveBeenCalledTimes(3);
  expect(container.textContent).not.toContain('verification');
});

it('discards late reads from a previous account and avoids anonymous requests', async () => {
  let finish!: (response: Response) => void;
  read
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    )
    .mockResolvedValueOnce(count(1));
  await act(() => root.render(<ChatView />));
  session.username = 'bob';
  await act(() =>
    useConversationStore.setState({ selectedConversationId: 'another' }),
  );
  await act(() => finish(count(3)));
  expect(container.textContent).toContain('1 automation needs verification');
  session.username = '';
  await act(() =>
    useConversationStore.setState({ selectedConversationId: null }),
  );
  expect(container.textContent).not.toContain('verification');
  expect(read).toHaveBeenCalledTimes(2);
});

it('shows changed results without requiring a hold and drops the count when read', async () => {
  read
    .mockResolvedValueOnce(Response.json({ count: 0, changes: 1 }))
    .mockResolvedValueOnce(count(0));
  await act(() => root.render(<ChatView />));
  expect(container.textContent).toContain('1 automation result changed');
  expect(container.textContent).not.toContain('needs verification');
  await update();
  expect(container.textContent).not.toContain('result changed');
});

it('refreshes after reconnecting even when a worker update was missed', async () => {
  read.mockResolvedValueOnce(count(0)).mockResolvedValueOnce(count(1));
  await act(() => root.render(<ChatView />));
  expect(container.textContent).not.toContain('verification');
  session.listeners.get('connected')?.();
  await act(() => vi.advanceTimersByTimeAsync(250));
  expect(container.textContent).toContain('1 automation needs verification');
});
