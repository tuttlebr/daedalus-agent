import { useImagePanelStore, type HistoryEntry } from '@/state/imagePanelStore';
import { beforeEach, describe, expect, it } from 'vitest';

const output = {
  imageId: 'output-1',
  prompt: 'A concise prompt',
  mode: 'generate' as const,
  model: 'gpt-image-2.6-sunburst' as const,
  params: { output_format: 'png' as const },
  createdAt: 1,
};

const entry: HistoryEntry = {
  id: 'history-1',
  mode: 'generate',
  prompt: output.prompt,
  params: output.params,
  inputImages: [],
  maskImage: null,
  outputImageIds: [output.imageId],
  model: output.model,
  createdAt: output.createdAt,
};

describe('image panel history and assets', () => {
  beforeEach(() => {
    useImagePanelStore.getState().clearAll();
    useImagePanelStore.getState().setHistory([]);
  });

  it('keeps the current canvas when history metadata is cleared or a run is removed', () => {
    const store = useImagePanelStore.getState();
    store.setGallery([output]);
    store.setHistory([entry]);

    store.removeFromHistory(entry.id);
    expect(useImagePanelStore.getState().gallery).toEqual([output]);

    store.setHistory([entry]);
    store.clearHistory();
    expect(useImagePanelStore.getState().history).toEqual([]);
    expect(useImagePanelStore.getState().gallery).toEqual([output]);
  });

  it('restores animation settings from history and keeps them for image-to-GIF reuse', () => {
    const store = useImagePanelStore.getState();
    const params = {
      output_format: 'gif' as const,
      frame_count: 3,
      frame_duration_ms: 100,
      size: '256x256' as const,
    };
    store.setHistory([{ ...entry, params }]);
    store.restoreFromHistory(entry.id);
    expect(useImagePanelStore.getState().params).toMatchObject(params);
    store.reuseOutputAsInput({
      imageId: output.imageId,
      sessionId: 'generated',
      mimeType: 'image/gif',
    });
    const state = useImagePanelStore.getState();
    expect(state.mode).toBe('edit');
    expect(state.inputImages[0].mimeType).toBe('image/gif');
    expect(state.params).toMatchObject(params);
    store.setParam('output_format', 'png');
    expect(useImagePanelStore.getState().params).not.toHaveProperty(
      'frame_count',
    );
    expect(useImagePanelStore.getState().params).not.toHaveProperty('size');
  });

  it('fits inherited animation settings to edit limits without changing history or explicit drafts', () => {
    const store = useImagePanelStore.getState();
    const params = { output_format: 'gif' as const, frame_count: 40, n: 4 };
    store.setGallery([{ ...output, params }]);
    store.reuseOutputAsInput({
      imageId: output.imageId,
      sessionId: 'generated',
    });
    expect(useImagePanelStore.getState().params).toMatchObject({
      n: 1,
      frame_count: 16,
    });
    expect(params.frame_count).toBe(40);
    store.setParam('frame_count', 17);
    expect(useImagePanelStore.getState().params.frame_count).toBe(17);
  });

  it('clears a mask if its primary input image is removed', () => {
    const store = useImagePanelStore.getState();
    store.addInputImages([
      { imageId: 'source-png', sessionId: 'session', mimeType: 'image/png' },
      { imageId: 'source-2', sessionId: 'session', mimeType: 'image/png' },
    ]);
    store.setMaskImage({
      imageId: 'mask',
      sessionId: 'session',
      mimeType: 'image/png',
    });

    store.removeInputImage('source-2');
    expect(useImagePanelStore.getState().maskImage?.imageId).toBe('mask');

    store.removeInputImage('source-png');
    expect(useImagePanelStore.getState().maskImage).toBeNull();
  });

  it('drops generate-only moderation when switching to edit mode', () => {
    const store = useImagePanelStore.getState();
    store.setParam('moderation', 'low');
    expect(useImagePanelStore.getState().params.moderation).toBe('low');

    store.setMode('edit');
    expect(useImagePanelStore.getState().params).not.toHaveProperty(
      'moderation',
    );
  });

  it('restores legacy history with the current model and preserves complexity for edits', () => {
    const store = useImagePanelStore.getState();
    store.setHistory([{ ...entry, model: 'gpt-image-2.5-sunburst' }]);
    store.restoreFromHistory(entry.id);
    expect(useImagePanelStore.getState().model).toBe('gpt-image-2.6-sunburst');
    expect(useImagePanelStore.getState().history[0].model).toBe(
      'gpt-image-2.5-sunburst',
    );
    store.setParam('complexity', 'low');
    store.setMode('edit');
    expect(useImagePanelStore.getState().params.complexity).toBe('low');
  });

  it('keeps typed preserve text out of shared browser storage', async () => {
    useImagePanelStore.getState().setPreserveList('Keep my client logo');
    useImagePanelStore.getState().setGuidance('exact');
    const saved = JSON.parse(localStorage.getItem('image-panel-settings')!);
    expect(saved.state.guidance).toBe('exact');
    expect(saved.state).not.toHaveProperty('preserveList');

    // A value saved by an earlier version is not restored for the next user.
    localStorage.setItem(
      'image-panel-settings',
      JSON.stringify({
        state: { ...saved.state, preserveList: 'Previous user text' },
        version: 0,
      }),
    );
    useImagePanelStore.setState({ preserveList: '' });
    await useImagePanelStore.persist.rehydrate();
    expect(useImagePanelStore.getState().preserveList).toBe('');
    expect(useImagePanelStore.getState().guidance).toBe('exact');
  });
});
