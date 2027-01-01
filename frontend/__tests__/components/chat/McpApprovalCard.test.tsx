import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import { McpApprovalCard } from '@/components/chat/McpApprovalCard';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const approval = {
  version: 1 as const,
  requestId: 'approval-request-1',
  serverName: 'docs_mcp_server',
  toolName: 'update_document',
  target: 'Quarterly plan',
  summary: 'Update the quarterly plan',
  argumentsSha256: 'a'.repeat(64),
};

function pending(marker = approval) {
  return json({
    status: 'pending',
    approval: { ...marker, action: marker.summary, arguments: {} },
  });
}

function json(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: vi.fn().mockResolvedValue(body),
  } as any;
}

describe('McpApprovalCard', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
    document.body.innerHTML = '';
  });

  it('shows a GitHub token denial without offering to replay the approval', async () => {
    const fork = {
      ...approval,
      serverName: 'github_mcp_server',
      toolName: 'fork_repository',
      target: 'sample/example',
      summary: 'Fork sample/example',
    };
    const error = 'GitHub denied the fork (403). Check the configured token.';
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(pending(fork))
      .mockResolvedValueOnce(json({ status: 'failed', error }, 422));
    vi.stubGlobal('fetch', fetchMock);
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<McpApprovalCard approval={fork} jobId="job-1" />);
      });
      await act(async () => {
        container.querySelector('button')!.click();
      });
      await act(async () => vi.advanceTimersByTimeAsync(3000));
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        error,
      );
      expect(container.querySelector('button')).toBeNull();
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      act(() => root.unmount());
    }
  });

  it.each([
    undefined,
    { ...approval, target: 'another target' },
    { ...approval, serverName: 'k8s_mcp_server' },
    { ...approval, toolName: 'delete_document' },
    { ...approval, argumentsSha256: 'b'.repeat(64) },
  ])(
    'never offers decisions for a missing or mismatched preview',
    async (preview) => {
      const fetch = vi
        .fn()
        .mockResolvedValue(json({ status: 'pending', approval: preview }));
      vi.stubGlobal('fetch', fetch);
      const container = document.createElement('div');
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <McpApprovalCard approval={approval} conversationId="chat1" />,
          ),
        );
        expect(fetch.mock.calls[0][0]).toContain('?conversationId=chat1');
        expect(container.querySelector('button')).toBeNull();
        expect(container.textContent).not.toContain(approval.summary);
        expect(container.textContent).toContain('no longer matches');
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it('recovers when the first status read fails', async () => {
    const fetchMock = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValue(pending());
    vi.stubGlobal('fetch', fetchMock);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    await act(async () => {
      root.render(<McpApprovalCard approval={approval} jobId="job-1" />);
    });
    expect(container.textContent).toContain('Loading approval');

    // A transient failure must not leave the decision unreachable.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_500);
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(container.textContent).not.toContain('Loading approval');
    expect(
      Array.from(container.querySelectorAll('button')).map(
        (button) => button.textContent,
      ),
    ).toEqual(['Approve', 'Deny']);
    act(() => root.unmount());
  });

  it('accepts slow status responses while the next poll is still pending', async () => {
    const fetchMock = vi.fn(
      () =>
        new Promise((resolve) => {
          setTimeout(() => resolve(pending()), 2000);
        }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<McpApprovalCard approval={approval} jobId="job-1" />);
      });
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(container.textContent).not.toContain('Loading approval');
      expect(
        Array.from(container.querySelectorAll('button')).map(
          (button) => button.textContent,
        ),
      ).toEqual(['Approve', 'Deny']);
    } finally {
      act(() => root.unmount());
    }
  });

  it.each(['pending', 'error'])(
    'keeps a completed decision when an older status read returns %s',
    async (outcome) => {
      let finish!: () => void;
      const initial = new Promise<any>((resolve, reject) => {
        finish = () =>
          outcome === 'pending'
            ? resolve(pending())
            : reject(new Error('Old status failed'));
      });
      const fetchMock = vi
        .fn()
        .mockReturnValueOnce(initial)
        .mockResolvedValueOnce(pending())
        .mockResolvedValueOnce(json({ status: 'completed' }));
      vi.stubGlobal('fetch', fetchMock);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(<McpApprovalCard approval={approval} jobId="job-1" />);
          await vi.advanceTimersByTimeAsync(0);
        });
        await act(async () => vi.advanceTimersByTimeAsync(1500));
        const approve = Array.from(container.querySelectorAll('button')).find(
          (button) => button.textContent === 'Approve',
        )!;
        await act(async () => approve.click());
        expect(container.textContent).toContain('Operation completed');
        await act(async () => {
          finish();
          await initial.catch(() => {});
        });
        expect(container.textContent).toContain('Operation completed');
        expect(container.querySelectorAll('button')).toHaveLength(0);
        expect(container.textContent).not.toContain('Old status failed');
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it.each([
    'immediate',
    'polled',
    'delivery-retry',
    'reload',
    'denied',
    'failed',
    'cancelled',
    'other-chat',
    'non-github',
  ])(
    'hands off a saved GitHub action exactly once from the approving tab (%s)',
    async (mode) => {
      const fork = {
        ...approval,
        serverName:
          mode === 'non-github' ? approval.serverName : 'github_mcp_server',
        toolName: 'fork_repository',
        target: 'sample/example',
      };
      const saved = {
        status: 'completed',
        approval: fork,
        savedConversationId: mode === 'other-chat' ? 'other' : 'chat',
        result: { content: 'fork-result' },
      };
      const fetchMock = vi.fn();
      if (mode !== 'reload') fetchMock.mockResolvedValueOnce(pending(fork));
      if (mode === 'polled')
        fetchMock.mockResolvedValueOnce(json({ status: 'running' }));
      if (mode === 'delivery-retry')
        fetchMock.mockResolvedValueOnce(
          json({ status: 'completed', conversationPending: true }),
        );
      if (['denied', 'cancelled', 'failed'].includes(mode))
        fetchMock.mockResolvedValueOnce(json({ status: mode }));
      fetchMock.mockResolvedValue(json(saved));
      vi.stubGlobal('fetch', fetchMock);
      const next = vi.fn();
      const container = document.createElement('div');
      const root = createRoot(container);
      try {
        await act(async () =>
          root.render(
            <McpApprovalCard
              approval={fork}
              conversationId="chat"
              onContinueGithub={next}
            />,
          ),
        );
        if (mode !== 'reload')
          await act(async () =>
            container
              .querySelectorAll('button')
              [mode === 'denied' ? 1 : 0].click(),
          );
        if (mode === 'delivery-retry' || mode === 'polled')
          expect(next).not.toHaveBeenCalled();
        await act(async () => vi.advanceTimersByTimeAsync(4500));
        if (['immediate', 'polled', 'delivery-retry'].includes(mode)) {
          expect(next).toHaveBeenCalledTimes(1);
          expect(next).toHaveBeenCalledWith({
            requestId: fork.requestId,
            content: expect.stringContaining('fork-result'),
          });
        } else expect(next).not.toHaveBeenCalled();
        expect(
          fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
        ).toHaveLength(mode === 'reload' ? 0 : 1);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it.each(['immediate', 'polled', 'reload'])(
    'shows the approved output after %s completion',
    async (mode) => {
      const result = { content: 'pod-a Running\npod-b Running' };
      const completed = json({ status: 'completed', result });
      const kubernetesApproval = {
        ...approval,
        serverName: 'k8s_mcp_server',
        toolName: 'getNamespaceResources',
      };
      const fetchMock = vi.fn();
      if (mode === 'reload') fetchMock.mockResolvedValueOnce(completed);
      else {
        fetchMock.mockResolvedValueOnce(pending(kubernetesApproval));
        if (mode === 'polled')
          fetchMock.mockResolvedValueOnce(json({ status: 'running' }));
        fetchMock.mockResolvedValueOnce(completed);
      }
      vi.stubGlobal('fetch', fetchMock);
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => {
          root.render(
            <McpApprovalCard approval={kubernetesApproval} jobId="job-1" />,
          );
        });
        if (mode !== 'reload') {
          await act(async () => {
            (container.querySelector('button') as HTMLButtonElement).click();
          });
          expect(container.textContent).toContain('Confirm approval');
          expect(
            fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
          ).toHaveLength(0);
          await act(async () => {
            (container.querySelector('button') as HTMLButtonElement).click();
          });
          if (mode === 'polled')
            await act(async () => vi.advanceTimersByTimeAsync(1500));
        }
        expect(container.textContent).toContain(result.content);
        expect(container.textContent).toContain('Operation completed');
        expect(container.querySelectorAll('button')).toHaveLength(0);
        expect(
          fetchMock.mock.calls.filter(([, init]) => init?.method === 'POST'),
        ).toHaveLength(mode === 'reload' ? 0 : 1);
      } finally {
        act(() => root.unmount());
      }
    },
  );
});
