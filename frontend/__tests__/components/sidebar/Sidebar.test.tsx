import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import { Sidebar } from '@/components/sidebar/Sidebar';

import { useConversationStore, useUISettingsStore } from '@/state';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  apiPut: vi.fn(),
  apiPost: vi.fn(),
  openSettings: vi.fn(),
  apiDelete: vi.fn(),
}));

vi.mock('@/components/auth', () => ({
  useAuth: () => ({ logout: vi.fn() }),
}));
vi.mock('@/utils/app/api', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/utils/app/api')>()),
  apiPut: mocks.apiPut,
  apiPost: mocks.apiPost,
  apiDelete: mocks.apiDelete,
}));

let root: Root;

const selectionWrites = () =>
  mocks.apiPut.mock.calls
    .filter(([path]) => path === '/api/session/selectedConversation')
    .map(([, body]) => body);

function button(name: string): HTMLButtonElement {
  const match = Array.from(document.querySelectorAll('button')).find(
    (candidate) =>
      candidate.getAttribute('aria-label') === name ||
      candidate.textContent?.trim() === name,
  );
  if (!match) throw new Error(`No button named ${name}`);
  return match as HTMLButtonElement;
}

describe('Sidebar conversation selection and rename', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useUISettingsStore.getState().setSearchTerm('');
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    sessionStorage.clear();
    mocks.apiPut.mockResolvedValue({ success: true, revision: 'saved' });
    mocks.apiPost.mockResolvedValue({ success: true });
    mocks.apiDelete.mockResolvedValue({ success: true });
    useConversationStore.setState({
      conversations: [
        {
          id: 'conv-a',
          name: 'First chat',
          folderId: null,
          messages: [],
          updatedAt: 2,
        },
        {
          id: 'conv-b',
          name: 'Second chat',
          folderId: null,
          messages: [],
          updatedAt: 1,
          revision: 'rev-b',
        } as any,
      ],
      selectedConversationId: 'conv-a',
      streamingConversationIds: new Set(),
    });
    root = createRoot(document.body.appendChild(document.createElement('div')));
    act(() => root.render(<Sidebar onOpenSettings={mocks.openSettings} />));
  });

  afterEach(() => {
    act(() => root.unmount());
    document.body.innerHTML = '';
  });

  it('finds titles and message excerpts and selects the matching legacy message', async () => {
    const chats = [
      ['Picnic checklist', 'Bring the saffron thermos after lunch.'],
      ['Garage inventory', 'The spare part is labeled kestrel.'],
      ['Winter garden', 'Put the bulbs in the cobalt planter.'],
      ['Amber calendar', 'We marked the amber date together.'],
    ].map(([name, content], index) => ({
      id: 'fixture-' + index,
      name,
      folderId: null,
      messages: [{ role: 'user' as const, content }],
    }));
    act(() =>
      useConversationStore.setState({
        conversations: chats,
        selectedConversationId: null,
      }),
    );
    const input = document.querySelector<HTMLInputElement>(
      '[aria-label="Search conversations"]',
    )!;
    const type = async (term: string) =>
      act(async () => {
        Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          'value',
        )!.set!.call(input, term);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
    const terms = [
      'Picnic',
      'Garage',
      'Winter',
      'saffron',
      'kestrel',
      'cobalt',
      'Amber',
      'marzipan',
    ];
    for (const [index, term] of terms.entries()) {
      await type(term);
      const ids = chats
        .filter((c) => document.getElementById('conversation-actions-' + c.id))
        .map((c) => c.id);
      expect(ids).toEqual(
        index === 7 ? [] : [chats[[0, 1, 2, 0, 1, 2, 3][index]].id],
      );
    }
    await type('KESTREL');
    const row = Array.from(document.querySelectorAll('button')).find((b) =>
      b.textContent?.includes('spare part is labeled kestrel'),
    );
    expect(row).toBeDefined();
    act(() => row!.click());
    expect(useConversationStore.getState().searchTarget).toMatchObject({
      conversationId: 'fixture-1',
      index: 0,
    });
    act(() => useConversationStore.getState().deleteConversation('fixture-1'));
    expect(
      document.getElementById('conversation-actions-fixture-1'),
    ).toBeNull();
    expect(useConversationStore.getState().searchTarget).toBeNull();
  });

  it('saves the conversation the user picks as the selection, by id', async () => {
    await act(async () => {
      button('Second chat').click();
    });

    expect(useConversationStore.getState().selectedConversationId).toBe(
      'conv-b',
    );
    expect(selectionWrites()).toEqual([{ id: 'conv-b' }]);
    expect(
      JSON.parse(sessionStorage.getItem('user:anon:selectedConversation')!),
    ).toEqual({ id: 'conv-b' });
  });

  it('selects a new chat and saves both the chat and the selection', async () => {
    await act(async () => {
      button('New Chat').click();
    });

    const { selectedConversationId } = useConversationStore.getState();
    expect(selectedConversationId).not.toMatch(/^conv-/);
    expect(selectionWrites()).toEqual([{ id: selectedConversationId }]);
    expect(mocks.apiPut).toHaveBeenCalledWith(
      `/api/conversations/${selectedConversationId}`,
      expect.objectContaining({ baseRevision: null }),
    );
  });

  it('does not save a reselection made because the selected chat was deleted', async () => {
    await act(async () => {
      document
        .getElementById('delete-conversation-conv-a')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      button('Confirm delete').click();
    });

    expect(mocks.apiDelete).toHaveBeenCalledWith('/api/conversations/conv-a');
    expect(useConversationStore.getState().selectedConversationId).toBe(
      'conv-b',
    );
    // Deletion removed the server pointer; it stays absent until the user
    // chooses a conversation.
    expect(selectionWrites()).toEqual([]);
  });

  it('opens the most recently updated chat after deleting the selected one', async () => {
    // Store order is the server's (unordered) order, not what the list shows.
    act(() =>
      useConversationStore.setState({
        conversations: [
          {
            id: 'conv-new',
            name: 'New',
            folderId: null,
            messages: [],
            updatedAt: 30,
          },
          {
            id: 'conv-mid',
            name: 'Mid',
            folderId: null,
            messages: [],
            updatedAt: 20,
          },
          {
            id: 'conv-old',
            name: 'Old',
            folderId: null,
            messages: [],
            updatedAt: 1,
          },
        ],
        selectedConversationId: 'conv-new',
      }),
    );
    await act(async () => {
      document
        .getElementById('delete-conversation-conv-new')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await act(async () => {
      button('Confirm delete').click();
    });
    expect(useConversationStore.getState().selectedConversationId).toBe(
      'conv-mid',
    );
  });

  it('opens a new chat rather than the read-only agent log after clearing', async () => {
    act(() =>
      useConversationStore.setState({
        conversations: [
          {
            id: 'autonomous-agent-thoughts',
            name: 'Agent log',
            folderId: null,
            messages: [],
            updatedAt: 50,
          },
          {
            id: 'conv-a',
            name: 'A',
            folderId: null,
            messages: [],
            updatedAt: 2,
          },
        ],
        selectedConversationId: 'conv-a',
      }),
    );
    await act(async () => {
      button('Clear Conversations').click();
    });
    await act(async () => {
      button('Confirm clear').click();
    });
    const { selectedConversationId, conversations } =
      useConversationStore.getState();
    expect(selectedConversationId).not.toBe('autonomous-agent-thoughts');
    expect(conversations.some(({ id }) => id === selectedConversationId)).toBe(
      true,
    );
  });

  it('offers the actions for each conversation from one menu button', () => {
    const more = document.getElementById('conversation-actions-conv-b')!;
    expect(more.getAttribute('aria-label')).toBe('Actions for Second chat');
    expect(more.getAttribute('aria-haspopup')).toBe('menu');
    expect(more.getAttribute('aria-expanded')).toBe('false');
    const menu = document.getElementById(more.getAttribute('aria-controls')!)!;
    expect(menu.getAttribute('role')).toBe('menu');
    expect(menu.getAttribute('popover')).toBe('auto');
    expect(more.getAttribute('popovertarget')).toBe(menu.id);
    expect(
      Array.from(menu.querySelectorAll('[role="menuitem"]')).map((item) =>
        item.textContent?.trim(),
      ),
    ).toEqual(['Rename', 'Download Activity', 'Delete…']);
  });

  it('opens settings from a single footer command', () => {
    expect(button('Settings').getAttribute('aria-haspopup')).toBe('dialog');
    act(() => button('Settings').click());
    expect(mocks.openSettings).toHaveBeenCalledOnce();
    expect(document.querySelector('input[name="appearance"]')).toBeNull();
    expect(
      Array.from(document.querySelectorAll('button')).map((b) =>
        b.textContent?.trim(),
      ),
    ).not.toEqual(expect.arrayContaining(['Memory Center', 'Connections']));
  });

  it.each([
    ['delete', 'delete-conversation-conv-b', 'Cancel delete'],
    ['rename', 'rename-conversation-conv-b', 'Cancel rename'],
  ])(
    'returns focus to the More button when a %s is canceled',
    async (_action, itemId, cancel) => {
      await act(async () => {
        document
          .getElementById(itemId)!
          .dispatchEvent(new MouseEvent('click', { bubbles: true }));
      });
      await act(async () => {
        button(cancel).click();
      });
      // The More button returns with the row; focus moves on the next frame.
      await new Promise((resolve) => requestAnimationFrame(resolve));
      expect(document.activeElement?.id).toBe('conversation-actions-conv-b');
      expect(mocks.apiDelete).not.toHaveBeenCalled();
    },
  );

  it('saves a rename as a change to the name only', async () => {
    await act(async () => {
      document
        .getElementById('rename-conversation-conv-b')!
        .dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const input = document.querySelector<HTMLInputElement>(
      'input[aria-label="Conversation name"]',
    )!;
    await act(async () => {
      const setValue = Object.getOwnPropertyDescriptor(
        HTMLInputElement.prototype,
        'value',
      )!.set!;
      setValue.call(input, 'Renamed chat');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(async () => {
      button('Save name').click();
    });

    const [[, saved]] = mocks.apiPut.mock.calls.filter(
      ([path]) => path === '/api/conversations/conv-b',
    );
    // The server compares revisions; the copy's own clock is not consulted.
    expect(saved).toMatchObject({
      name: 'Renamed chat',
      baseRevision: 'rev-b',
    });
    expect(
      useConversationStore
        .getState()
        .conversations.find(({ id }) => id === 'conv-b')!.name,
    ).toBe('Renamed chat');
  });
});
