import React from 'react';
import { createRoot } from 'react-dom/client';
import { act } from 'react-dom/test-utils';

import { ImagesDock } from '@/components/images/ImagesDock';

import { useImagePanelStore } from '@/state/imagePanelStore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useMediaQuery', () => ({
  useIsMobile: () => true,
}));

vi.mock('@/components/chat/OptimizedImage', () => ({
  OptimizedImage: () => <div data-testid="edit-thumbnail" />,
}));

describe('mobile Create dock', () => {
  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    useImagePanelStore.setState({
      mode: 'edit',
      prompt: '',
      inputImages: [],
      maskImage: null,
      loading: false,
      assetUpload: null,
    });
  });

  afterEach(() => {
    document.body.innerHTML = '';
    vi.clearAllMocks();
  });

  it.each(['images', 'mask'] as const)(
    'waits for %s before allowing an edit',
    (kind) => {
      useImagePanelStore.setState({
        prompt: 'fixture',
        inputImages: [{ imageId: 'source', sessionId: 's' }],
        assetUpload: { kind },
      });
      const container = document.createElement('div');
      const root = createRoot(container);
      const submit = vi.fn();
      act(() => root.render(<ImagesDock onSubmit={submit} />));
      try {
        const button = container.querySelector<HTMLButtonElement>(
          '[aria-label="Apply edit"]',
        )!;
        expect(button.disabled).toBe(true);
        expect(
          container.querySelector('[role="status"]')?.textContent,
        ).toContain('Uploading');
        act(() => button.click());
        expect(submit).not.toHaveBeenCalled();
        act(() => useImagePanelStore.setState({ assetUpload: null }));
        expect(button.disabled).toBe(false);
      } finally {
        act(() => root.unmount());
      }
    },
  );

  it('keeps Stop enabled even when the draft is not valid for submission', () => {
    useImagePanelStore.setState({ loading: true, prompt: '', inputImages: [] });
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);
    const onStop = vi.fn();
    act(() => root.render(<ImagesDock onSubmit={vi.fn()} onStop={onStop} />));
    const stop = container.querySelector<HTMLButtonElement>(
      '[aria-label="Stop image generation"]',
    );
    expect(stop?.disabled).toBe(false);
    act(() => stop!.click());
    expect(onStop).toHaveBeenCalledTimes(1);
    act(() => root.unmount());
  });

  it('keeps edit assets in a dedicated row and consolidates adjustments', () => {
    const container = document.createElement('div');
    document.body.appendChild(container);
    const root = createRoot(container);

    act(() => root.render(<ImagesDock onSubmit={vi.fn()} />));

    const assetsRow = container.querySelector('[data-mobile-edit-assets]');
    const actionsRow = container.querySelector('[data-create-actions]');
    expect(assetsRow).not.toBeNull();
    expect(actionsRow).not.toBeNull();
    expect(assetsRow?.textContent).toContain('Add image');
    expect(assetsRow?.textContent).toContain(
      'Required before applying an edit',
    );
    expect(actionsRow?.textContent).toContain('Adjust');
    expect(actionsRow?.textContent).toContain('Apply edit');
    expect(actionsRow?.textContent).not.toContain('Add image');

    act(() => root.unmount());
  });
});
