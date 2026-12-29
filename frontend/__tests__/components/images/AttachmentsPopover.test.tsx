import React, { act } from 'react';
import { createRoot } from 'react-dom/client';

import { uploadImage } from '@/utils/app/imageHandler';

import { EditAssetsPanel } from '@/components/images/AttachmentsPopover';

import { useImagePanelStore } from '@/state/imagePanelStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/components/chat/OptimizedImage', () => ({
  OptimizedImage: () => <div data-testid="input-preview" />,
}));

vi.mock('@/utils/app/imageHandler', () => ({
  uploadImage: vi.fn(),
}));

describe('Create image attachments', () => {
  beforeEach(() => {
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    useImagePanelStore.setState({
      mode: 'edit',
      assetUpload: null,
      assetError: null,
      inputImages: [],
      maskImage: null,
      params: {},
    });
  });

  it('limits concurrent uploads, skips source pixel reads and preserves selection order', async () => {
    const url = vi.spyOn(URL, 'createObjectURL').mockImplementation(() => {
      throw new Error('unexpected decode');
    });
    const pending: Array<() => void> = [];
    let active = 0;
    let peak = 0;
    vi.mocked(uploadImage).mockImplementation(async (data) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise<void>((resolve) => pending.push(resolve));
      active--;
      return {
        imageId: atob(data),
        mimeType: 'image/png',
        sessionId: 's',
        width: 3,
        height: 4,
      };
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<EditAssetsPanel />));
      const input =
        container.querySelector<HTMLInputElement>('input[multiple]')!;
      Object.defineProperty(input, 'files', {
        value: ['one', 'two', 'three', 'four'].map(
          (id) => new File([id], id + '.png', { type: 'image/png' }),
        ),
      });
      await act(async () =>
        input.dispatchEvent(new Event('change', { bubbles: true })),
      );
      await vi.waitFor(() => expect(pending.length).toBeGreaterThanOrEqual(2));
      expect(useImagePanelStore.getState().assetUpload?.kind).toBe('images');
      await act(async () => {
        pending[1]();
        pending[0]();
      });
      await vi.waitFor(() => expect(pending.length).toBe(4));
      await act(async () => {
        pending[3]();
        pending[2]();
      });
      expect(peak).toBe(2);
      expect(url).not.toHaveBeenCalled();
      const state = useImagePanelStore.getState();
      expect(state.inputImages.map((ref) => ref.imageId)).toEqual([
        'one',
        'two',
        'three',
        'four',
      ]);
      expect(state.inputImages[0]).toMatchObject({ width: 3, height: 4 });
      expect(state.assetUpload).toBeNull();
    } finally {
      await act(async () => {
        pending.forEach((finish) => finish());
        root.unmount();
      });
    }
  });

  it('disables mask attachment for GIF but lets an existing mask be removed', async () => {
    const ref = {
      imageId: 'source',
      sessionId: 'session',
      mimeType: 'image/png',
    };
    useImagePanelStore.setState({
      inputImages: [ref],
      params: { output_format: 'gif' },
      maskImage: { ...ref, imageId: 'mask' },
    });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    try {
      await act(async () => root.render(<EditAssetsPanel />));
      expect(container.textContent).toContain(
        'GIF animation does not support masks',
      );
      const remove = container.querySelector<HTMLButtonElement>(
        'button[aria-label="Remove mask"]',
      )!;
      expect(remove.disabled).toBe(false);
      await act(async () => remove.click());
      expect(useImagePanelStore.getState().maskImage).toBeNull();
      expect(
        container.querySelector<HTMLInputElement>('input[accept="image/png"]')!
          .disabled,
      ).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it.each([1, 1024 * 1024 - 1, null])(
    'checks every pixel when validating a PNG mask (transparent pixel: %s)',
    async (transparentPixel) => {
      let offset = 0;
      const pixels = new Uint8ClampedArray(1024 * 1024 * 4).fill(255);
      if (transparentPixel !== null) pixels[transparentPixel * 4 + 3] = 0;
      vi.stubGlobal(
        'Image',
        class {
          naturalWidth = 1024;
          naturalHeight = 1024;
          onload?: () => void;
          set src(_value: string) {
            queueMicrotask(() => this.onload?.());
          }
        },
      );
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mask');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        getImageData: (_x: number, _y: number, width: number, rows: number) => {
          expect(rows).toBeLessThanOrEqual(128);
          const start = offset;
          offset += width * rows * 4;
          return { data: pixels.subarray(start, offset) };
        },
      } as unknown as CanvasRenderingContext2D);
      vi.mocked(uploadImage).mockResolvedValue({
        imageId: 'mask',
        sessionId: 'session',
        mimeType: 'image/png',
      });
      useImagePanelStore.setState({
        inputImages: [
          {
            imageId: 'source',
            sessionId: 'session',
            mimeType: 'image/png',
            width: 1024,
            height: 1024,
          },
        ],
      });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => root.render(<EditAssetsPanel />));
        const input = container.querySelector<HTMLInputElement>(
          'input[accept="image/png"]',
        )!;
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [
            new File(['synthetic-png'], 'mask.png', { type: 'image/png' }),
          ],
        });
        await act(async () => {
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await vi.waitFor(async () => {
          await act(async () => {});
          if (transparentPixel === null) {
            expect(container.textContent).toContain(
              'Mask must include transparent pixels.',
            );
          } else {
            expect(useImagePanelStore.getState().maskImage).toMatchObject({
              imageId: 'mask',
              hasAlpha: true,
            });
          }
        });
        expect(uploadImage).toHaveBeenCalledTimes(
          transparentPixel === null ? 0 : 1,
        );
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it.each(['removed', 'replaced'])(
    'discards a mask that finishes uploading after Image 1 was %s',
    async (change) => {
      vi.stubGlobal(
        'Image',
        class {
          naturalWidth = 2;
          naturalHeight = 2;
          onload?: () => void;
          set src(_value: string) {
            queueMicrotask(() => this.onload?.());
          }
        },
      );
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mask');
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
      vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue({
        clearRect: vi.fn(),
        drawImage: vi.fn(),
        getImageData: () => ({ data: new Uint8ClampedArray(16) }),
      } as unknown as CanvasRenderingContext2D);
      let finishUpload!: () => void;
      vi.mocked(uploadImage).mockReturnValue(
        new Promise((resolve) => {
          finishUpload = () =>
            resolve({
              imageId: 'mask',
              sessionId: 'session',
              mimeType: 'image/png',
            });
        }),
      );
      const image = (imageId: string) => ({
        imageId,
        sessionId: 'session',
        mimeType: 'image/png',
        width: 2,
        height: 2,
      });
      useImagePanelStore.setState({ inputImages: [image('source')] });
      const container = document.createElement('div');
      document.body.appendChild(container);
      const root = createRoot(container);
      try {
        await act(async () => root.render(<EditAssetsPanel />));
        const input = container.querySelector<HTMLInputElement>(
          'input[accept="image/png"]',
        )!;
        Object.defineProperty(input, 'files', {
          configurable: true,
          value: [new File(['png'], 'mask.png', { type: 'image/png' })],
        });
        await act(async () => {
          input.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await vi.waitFor(() => expect(uploadImage).toHaveBeenCalledTimes(1));

        await act(async () => {
          if (change === 'removed')
            useImagePanelStore.getState().removeInputImage('source');
          else useImagePanelStore.setState({ inputImages: [image('another')] });
        });
        await act(async () => finishUpload());

        expect(useImagePanelStore.getState().maskImage).toBeNull();
        expect(container.textContent).toContain(
          'Image 1 changed while the mask was uploading.',
        );
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it('rejects an image over 30 MiB before reading or uploading it', async () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => {
      root.render(<EditAssetsPanel />);
    });

    const input = container.querySelector<HTMLInputElement>(
      'input[type="file"][multiple]',
    );
    expect(input).not.toBeNull();
    if (!input) throw new Error('Expected the Create image file input');
    const oversized = {
      name: 'oversized.png',
      type: 'image/png',
      size: 31 * 1024 * 1024,
    } as File;
    Object.defineProperty(input, 'files', {
      configurable: true,
      value: [oversized],
    });

    await act(async () => {
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await Promise.resolve();
    });

    expect(uploadImage).not.toHaveBeenCalled();
    expect(container.textContent).toContain(
      'exceeds maximum allowed size (30.0 MB)',
    );
    expect(container.textContent).toContain('Each image can be up to 30 MB.');

    act(() => root.unmount());
  });
});
