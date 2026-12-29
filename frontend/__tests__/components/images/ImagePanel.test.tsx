import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import { ImagePanel } from '@/components/images/ImagePanel';

import { useImagePanelStore } from '@/state/imagePanelStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  dock: {} as any,
  fetch: vi.fn(),
  invalidate: vi.fn(),
}));
vi.mock('@/hooks/useMediaQuery', () => ({ useIsDesktop: () => true }));
vi.mock('@/utils/app/queries', () => ({
  useImageHistory: () => ({}),
  useInvalidateImageHistory: () => mocks.invalidate,
}));
vi.mock('@/components/images/ImagesDock', () => ({
  ImagesDock: (props: any) => {
    mocks.dock = props;
    return null;
  },
}));
vi.mock('@/components/images/ImagesCanvas', () => ({
  ImagesCanvas: () => null,
}));
vi.mock('@/components/chat/OptimizedImage', () => ({
  OptimizedImage: ({ useThumbnail }: { useThumbnail: boolean }) => (
    <span>{useThumbnail ? 'Thumbnail' : 'Original'}</span>
  ),
}));
vi.mock('@/components/images/HistoryDrawer', () => ({
  HistoryDrawer: () => null,
  HistoryToggleButton: () => null,
}));
vi.mock('@/components/images/AttachmentsPopover', () => ({
  EditAssetsPanel: () => null,
}));
vi.mock('@/components/images/ImageSettingsPanel', () => ({
  ImageSettingsPanel: () => null,
}));
vi.mock('@/components/images/ModeSegmentedControl', () => ({
  ModeSegmentedControl: () => null,
}));
vi.mock('@/components/images/OutputActionSheet', () => ({
  OutputActionSheet: () => null,
}));
vi.mock('@/components/images/ImageDownloadAction', () => ({
  ImageDownloadAction: () => null,
}));
vi.mock('@/components/images/ImagePromptDetail', () => ({
  ImagePromptDetail: () => null,
}));

const response = (body: any, ok = true) =>
  ({ ok, json: async () => body } as Response);
const running = {
  jobId: 'job-1',
  status: 'running',
  partialImageIds: [],
  outputImageIds: [],
  createdAt: 1,
};

describe('Create Stop lifecycle', () => {
  let root: Root;
  beforeEach(async () => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    vi.clearAllMocks();
    localStorage.clear();
    useImagePanelStore.setState({
      loading: false,
      prompt: 'fixture',
      mode: 'generate',
      inputImages: [],
      gallery: [],
      partialGallery: [],
      error: null,
      params: {},
      generationStatus: 'idle',
    });
    mocks.fetch.mockResolvedValue(response({ jobs: [] }));
    vi.stubGlobal('fetch', mocks.fetch);
    const container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
      root.render(<ImagePanel />);
    });
  });
  afterEach(() => {
    act(() => root.unmount());
    vi.useRealTimers();
    vi.unstubAllGlobals();
    document.body.innerHTML = '';
  });

  it.each(['completed', 'error'])(
    'honors a %s result that beat Stop',
    async (status) => {
      let finish!: (value: Response) => void;
      mocks.fetch.mockImplementation((_url, options) => {
        if (options?.method === 'POST')
          return Promise.resolve(response({ jobId: running.jobId }));
        if (options?.method === 'DELETE')
          return Promise.resolve(
            response({
              ...running,
              status,
              cancelled: false,
              outputImageIds: status === 'completed' ? ['ready'] : [],
              error: 'Edit failed',
              prompt: 'fixture',
              params: {},
              inputImages: [],
              completedAt: 2,
            }),
          );
        return new Promise((resolve) => {
          finish = resolve;
        });
      });
      let pending!: Promise<void>;
      await act(async () => {
        pending = mocks.dock.onSubmit();
      });
      await act(async () => {
        await mocks.dock.onStop();
        finish(response(running));
        await pending;
      });
      const state = useImagePanelStore.getState();
      expect(state.loading).toBe(false);
      if (status === 'completed') {
        expect(state.gallery[0]?.imageId).toBe('ready');
        expect(mocks.invalidate).toHaveBeenCalledTimes(1);
      } else {
        expect(state.error).toBe('Edit failed');
      }
    },
  );

  it.each(['error', 'expired'])(
    'removes the unfinished preview on %s',
    async (status) => {
      vi.useFakeTimers();
      mocks.fetch
        .mockResolvedValueOnce(response({ jobId: running.jobId }))
        .mockResolvedValueOnce(
          response({ ...running, partialImageIds: ['draft'] }),
        )
        .mockResolvedValueOnce(
          status === 'error'
            ? response({ ...running, status, partialImageIds: ['draft'] })
            : { status: 404 },
        );
      await act(async () => {
        void mocks.dock.onSubmit();
      });
      expect(useImagePanelStore.getState().partialGallery).toHaveLength(1);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(2000);
      });
      expect(useImagePanelStore.getState().partialGallery).toEqual([]);
      expect(useImagePanelStore.getState().error).toBeTruthy();
    },
  );

  it.each(['manual', 'online'])(
    'checks the same job after a disconnect with storage disabled (%s)',
    async (resume) => {
      vi.useFakeTimers();
      const disabled = vi
        .spyOn(Storage.prototype, 'getItem')
        .mockImplementation(() => {
          throw new Error('disabled');
        });
      try {
        mocks.fetch
          .mockClear()
          .mockResolvedValueOnce(response({ jobId: running.jobId }))
          .mockRejectedValueOnce(new TypeError('offline'))
          .mockRejectedValueOnce(new TypeError('offline'))
          .mockRejectedValueOnce(new TypeError('offline'));
        await act(async () => {
          void mocks.dock.onSubmit();
          await vi.advanceTimersByTimeAsync(3100);
        });
        expect(mocks.dock.reconnecting).toBe(true);
        expect(mocks.fetch).toHaveBeenCalledTimes(4);
        mocks.fetch.mockResolvedValueOnce(
          response({
            ...running,
            status: 'completed',
            outputImageIds: ['recovered'],
          }),
        );
        await act(async () => {
          if (resume === 'manual') await mocks.dock.onSubmit();
          else window.dispatchEvent(new Event('online'));
        });
        expect(mocks.fetch.mock.calls.at(-1)?.[0]).toBe(
          '/api/images/jobs?jobId=job-1',
        );
        expect(mocks.dock.reconnecting).toBe(false);
        expect(useImagePanelStore.getState().gallery[0].imageId).toBe(
          'recovered',
        );
      } finally {
        disabled.mockRestore();
      }
    },
  );

  it('recovers a lost acknowledgment through its submission ID without another POST', async () => {
    mocks.fetch
      .mockClear()
      .mockRejectedValueOnce(new TypeError('connection lost'))
      .mockResolvedValueOnce(
        response({
          ...running,
          status: 'completed',
          outputImageIds: ['saved'],
          historySaved: false,
        }),
      );
    await act(async () => {
      await mocks.dock.onSubmit();
    });
    const { submissionId } = JSON.parse(mocks.fetch.mock.calls[0][1].body);
    expect(mocks.fetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/images/jobs',
      `/api/images/jobs?submissionId=${submissionId}`,
    ]);
    expect(useImagePanelStore.getState().gallery[0].imageId).toBe('saved');
    expect(document.body.textContent).toContain('Thumbnail');
    expect(document.body.textContent).toContain('Download your image');
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });

  it('releases the draft when the submission and Stop both fail', async () => {
    let rejectPost!: (reason: Error) => void;
    let finishStop!: (value: Response) => void;
    mocks.fetch.mockImplementation((_url, options) =>
      options?.method === 'POST'
        ? new Promise((_resolve, reject) => {
            rejectPost = reject;
          })
        : new Promise((resolve) => {
            finishStop = resolve;
          }),
    );
    let pending!: Promise<void>;
    let stopping!: Promise<void>;
    await act(async () => {
      pending = mocks.dock.onSubmit();
    });
    await act(async () => {
      stopping = mocks.dock.onStop();
    });
    await act(async () => {
      rejectPost(new Error('offline'));
      await pending;
      finishStop(response({}, false));
      await stopping;
    });
    expect(useImagePanelStore.getState().loading).toBe(false);
    expect(useImagePanelStore.getState().error).toContain('History');
  });

  it('cancels a pending submission and ignores its late response while a newer request runs', async () => {
    const posts: Array<(value: Response) => void> = [];
    mocks.fetch.mockImplementation((_url, options) => {
      if (options?.method === 'DELETE')
        return Promise.resolve(response({ cancelled: true }));
      return new Promise((resolve) => posts.push(resolve));
    });
    let first!: Promise<void>;
    await act(async () => {
      first = mocks.dock.onSubmit();
    });
    const body = JSON.parse(mocks.fetch.mock.calls.at(-1)![1].body);
    await act(async () => {
      await mocks.dock.onStop();
    });
    expect(mocks.fetch.mock.calls.at(-1)![0]).toBe(
      `/api/images/jobs?submissionId=${body.submissionId}`,
    );
    expect(useImagePanelStore.getState().loading).toBe(false);
    let second!: Promise<void>;
    await act(async () => {
      second = mocks.dock.onSubmit();
    });
    await act(async () => {
      posts[0](response({ jobId: 'old' }));
      await first;
    });
    expect(useImagePanelStore.getState().loading).toBe(true);
    expect(useImagePanelStore.getState().gallery).toEqual([]);
    await act(async () => {
      await mocks.dock.onStop();
      posts[1](response({ jobId: 'new' }));
      await second;
    });
  });

  it('does not publish late completion from an outstanding poll after Stop', async () => {
    let finish!: (value: Response) => void;
    mocks.fetch.mockImplementation((_url, options) => {
      if (options?.method === 'POST')
        return Promise.resolve(response({ jobId: 'job-1' }));
      if (options?.method === 'DELETE')
        return Promise.resolve(response({ cancelled: true }));
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = mocks.dock.onSubmit();
    });
    await act(async () => {
      await mocks.dock.onStop();
    });
    await act(async () => {
      finish(
        response({ ...running, status: 'completed', outputImageIds: ['late'] }),
      );
      await pending;
    });
    expect(useImagePanelStore.getState().gallery).toEqual([]);
    expect(useImagePanelStore.getState().loading).toBe(false);
    expect(mocks.invalidate).not.toHaveBeenCalled();
  });

  it('keeps Stop available after cancellation fails and permits retry', async () => {
    let finish!: (value: Response) => void;
    let failed = false;
    mocks.fetch.mockImplementation((_url, options) => {
      if (options?.method === 'DELETE') {
        if (!failed) {
          failed = true;
          return Promise.resolve(response({}, false));
        }
        return Promise.resolve(response({ cancelled: true }));
      }
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    let pending!: Promise<void>;
    await act(async () => {
      pending = mocks.dock.onSubmit();
    });
    await act(async () => {
      await mocks.dock.onStop();
    });
    expect(useImagePanelStore.getState().loading).toBe(true);
    expect(useImagePanelStore.getState().error).toContain('try Stop again');
    await act(async () => {
      await mocks.dock.onStop();
      finish(response({ jobId: 'job-1' }));
      await pending;
    });
    expect(useImagePanelStore.getState().loading).toBe(false);
  });

  it.each(['failed', 'confirmed'])(
    'ignores a %s Stop response after the panel unmounts',
    async (outcome) => {
      const polls: Array<(value: Response) => void> = [];
      let finishStop!: () => void;
      mocks.fetch.mockImplementation((_url, options) => {
        if (options?.method === 'POST')
          return Promise.resolve(response({ jobId: 'job-1' }));
        if (options?.method === 'DELETE')
          return new Promise((resolve, reject) => {
            finishStop = () =>
              outcome === 'failed'
                ? reject(new Error('Network unavailable'))
                : resolve(response({ cancelled: true }));
          });
        return new Promise((resolve) => polls.push(resolve));
      });
      let pending!: Promise<void>;
      let stopping!: Promise<void>;
      await act(async () => {
        pending = mocks.dock.onSubmit();
      });
      await act(async () => {
        stopping = mocks.dock.onStop();
      });
      act(() => root.render(null));
      // Authentication teardown clears the shared workspace after unmount.
      useImagePanelStore.getState().clearAll();
      useImagePanelStore.setState({ loading: true, error: 'New workspace' });
      try {
        await act(async () => {
          finishStop();
          await stopping;
        });
        expect(polls).toHaveLength(1);
        expect(useImagePanelStore.getState().loading).toBe(true);
        expect(useImagePanelStore.getState().error).toBe('New workspace');
      } finally {
        await act(async () => {
          for (const finish of polls)
            finish(response({ ...running, status: 'cancelled' }));
          await pending;
        });
      }
    },
  );

  it('keeps a single status poller after a failed Stop', async () => {
    vi.useFakeTimers();
    try {
      let reads = 0;
      mocks.fetch.mockImplementation(async (url: string, options) => {
        if (options?.method === 'POST') return response({ jobId: 'job-1' });
        if (options?.method === 'DELETE') return response({}, false);
        if (String(url).includes('active=1')) return response({ jobs: [] });
        reads += 1;
        return response(running);
      });
      await act(async () => {
        void mocks.dock.onSubmit();
        await vi.advanceTimersByTimeAsync(200);
      });
      expect(reads).toBe(1);
      // Stop fails while the first poll waits for its next read.
      await act(async () => {
        await mocks.dock.onStop();
      });
      expect(useImagePanelStore.getState().error).toContain('try Stop again');
      expect(reads).toBe(2);
      // One poller reads every 2s. The interrupted loop must not wake up
      // beside the restarted one when its delay ends.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(4_100);
      });
      expect(reads).toBe(4);
    } finally {
      await act(async () => {
        mocks.fetch.mockImplementation(async (_url, options) =>
          options?.method === 'DELETE'
            ? response({ cancelled: true })
            : response({ ...running, status: 'cancelled' }),
        );
        await mocks.dock.onStop();
        await vi.advanceTimersByTimeAsync(5_000);
      });
      vi.useRealTimers();
    }
  });
});
