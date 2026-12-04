import { act } from 'react';
import { createRoot } from 'react-dom/client';

import { UserMessage } from '@/components/chat/UserMessage';

import { useConversationStore } from '@/state/conversationStore';
import { expect, it, vi } from 'vitest';

vi.mock('@/components/surfaces/ModalSurface', () => ({
  ModalSurface: ({ children }: any) => <div role="dialog">{children}</div>,
}));
vi.mock('@/components/markdown/MarkdownRenderer', () => ({
  MarkdownRenderer: ({ content }: any) => <p>{content}</p>,
}));
it('opens an editable personal preview from a correction, saves it, and reopens the saved version', async () => {
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(
    document.body.appendChild(document.createElement('div')),
  );
  const message = {
    id: 'correction',
    role: 'user' as const,
    content: 'Use two paragraphs.',
  };
  const source = {
    conversationId: 'chat-a',
    messageId: 'correction',
    messageIndex: 0,
  };
  const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    return new Response(
      JSON.stringify([
        { ...body, id: 'procedure', revision: 'saved', history: [], source },
      ]),
      { status: 200 },
    );
  });
  vi.stubGlobal('fetch', fetchMock);
  useConversationStore.getState().addConversation({
    id: 'chat-a',
    name: 'Briefing correction',
    folderId: null,
    messages: [message],
  });
  try {
    act(() =>
      root.render(
        <UserMessage
          conversationId="chat-a"
          message={message}
          messageIndex={0}
        />,
      ),
    );
    act(() =>
      document
        .querySelector<HTMLButtonElement>('[aria-label="Save as procedure"]')!
        .click(),
    );
    expect(document.querySelector('[role=dialog]')?.textContent).toContain(
      'Only you · Briefing correction · Message 1',
    );
    const input = document.querySelector('input')!,
      text = document.querySelector('textarea')!;
    expect(text.value).toBe(message.content);
    expect(fetchMock).not.toHaveBeenCalled();
    act(() => {
      for (const [el, value] of [
        [input, 'morning briefing'],
        [text, 'Use one paragraph.'],
      ] as const) {
        Object.getOwnPropertyDescriptor(
          Object.getPrototypeOf(el),
          'value',
        )!.set!.call(el, value);
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await act(async () => {
      document
        .querySelector('form')!
        .dispatchEvent(
          new Event('submit', { bubbles: true, cancelable: true }),
        );
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0][1].body))).toEqual({
      operation: 'save',
      source,
      trigger: 'morning briefing',
      instruction: 'Use one paragraph.',
    });
    act(() =>
      document
        .querySelector<HTMLButtonElement>(
          '[aria-label="Edit saved procedure"]',
        )!
        .click(),
    );
    expect(document.querySelector('textarea')?.value).toBe(
      'Use one paragraph.',
    );
  } finally {
    act(() => root.unmount());
    document.body.replaceChildren();
    vi.unstubAllGlobals();
  }
});
