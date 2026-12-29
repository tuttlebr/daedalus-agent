/**
 * Image Panel Store — Zustand-based state for the /v1/images/* dedicated panel.
 *
 * Holds the current prompt, parameters, input images (edit mode), mask,
 * preserve-list, gallery of returned images, and an in-session history
 * strip. The live UI state is local; ImagePanel hydrates and persists history
 * through the image history API.
 *
 * Mode and model are explicit so users can choose Generate or Edit before
 * attaching reference images, and so controls can follow model capabilities.
 */
import {
  DEFAULT_IMAGE_MODEL,
  cleanImageParamsForModel,
  getImageOutputMimeType,
  resolveImageModel,
  type ImageMode,
  type ImageModel,
  type ImageParams,
} from '@/utils/app/imageModelCapabilities';

import type { ImageContext } from '@/types/imageBrief';

import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { subscribeWithSelector } from 'zustand/middleware';

export type {
  ImageBackground,
  ImageInputFidelity,
  ImageMode,
  ImageModel,
  ImageModeration,
  ImageOutputFormat,
  ImageParams,
  ImageQuality,
  ImageSize,
} from '@/utils/app/imageModelCapabilities';

export type GenerationStatus =
  | 'idle'
  | 'queued'
  | 'submitting'
  | 'generating'
  | 'finalizing'
  | 'stopping';

export interface ImageRef {
  imageId: string;
  sessionId: string;
  userId?: string;
  mimeType?: string;
  width?: number;
  height?: number;
  hasAlpha?: boolean;
}

export interface GalleryImage {
  imageContext?: ImageContext;
  imageId: string;
  prompt: string;
  mode: ImageMode;
  model: ImageModel;
  params: ImageParams;
  createdAt: number;
  partial?: boolean;
}

export function generatedRef(
  image: Pick<GalleryImage, 'imageId' | 'params'>,
): ImageRef {
  return {
    imageId: image.imageId,
    sessionId: 'generated',
    mimeType: getImageOutputMimeType(image.params),
  };
}

export interface HistoryEntry {
  imageContext?: ImageContext;
  id: string;
  mode: ImageMode;
  prompt: string;
  params: ImageParams;
  inputImages: ImageRef[];
  maskImage: ImageRef | null;
  outputImageIds: string[];
  model: string;
  createdAt: number;
  usage?: Record<string, unknown>;
}

export interface ImagePanelState {
  // The mobile asset sheet can close before the upload finishes. Keep the
  // operation in the draft so both the sheet and the composer see it.
  assetUpload: { kind: 'images' | 'mask' } | null;
  assetError: string | null;
  mode: ImageMode;
  model: ImageModel;
  prompt: string;
  params: ImageParams;
  inputImages: ImageRef[];
  maskImage: ImageRef | null;
  preserveList: string;
  guidance: 'auto' | 'exact';
  gallery: GalleryImage[];
  partialGallery: GalleryImage[];
  selectedImageId: string | null;
  history: HistoryEntry[];
  loading: boolean;
  generationStatus: GenerationStatus;
  generationStartedAt: number | null;
  error: string | null;
  historyOpen: boolean;
}

export interface ImagePanelActions {
  setMode: (mode: ImageMode) => void;
  setModel: (model: ImageModel) => void;
  setPrompt: (prompt: string) => void;
  setParam: <K extends keyof ImageParams>(
    key: K,
    value: ImageParams[K],
  ) => void;
  resetParams: () => void;

  addInputImages: (refs: ImageRef[]) => void;
  removeInputImage: (imageId: string) => void;
  clearInputImages: () => void;

  setMaskImage: (ref: ImageRef | null) => void;

  setPreserveList: (text: string) => void;
  setGuidance: (guidance: 'auto' | 'exact') => void;

  reuseOutputAsInput: (ref: ImageRef) => void;

  setGallery: (images: GalleryImage[]) => void;
  setPartialGallery: (images: GalleryImage[]) => void;
  setSelectedImageId: (imageId: string | null) => void;
  removeFromGallery: (imageId: string) => void;
  setHistory: (entries: HistoryEntry[]) => void;
  appendToHistory: (entry: HistoryEntry) => void;
  restoreFromHistory: (entryId: string) => void;
  removeFromHistory: (entryId: string) => void;
  clearHistory: () => void;

  setLoading: (loading: boolean) => void;
  setGenerationStatus: (
    status: GenerationStatus,
    startedAt?: number | null,
  ) => void;
  setError: (error: string | null) => void;

  setHistoryOpen: (open: boolean) => void;
  toggleHistory: () => void;

  clearAll: () => void;
}

export type ImagePanelStore = ImagePanelState & ImagePanelActions;

const DEFAULT_PARAMS: ImageParams = {};

const INITIAL_STATE: ImagePanelState = {
  assetUpload: null,
  assetError: null,
  mode: 'generate',
  model: DEFAULT_IMAGE_MODEL,
  prompt: '',
  params: { ...DEFAULT_PARAMS },
  inputImages: [],
  maskImage: null,
  preserveList: '',
  guidance: 'auto',
  gallery: [],
  partialGallery: [],
  selectedImageId: null,
  history: [],
  loading: false,
  generationStatus: 'idle',
  generationStartedAt: null,
  error: null,
  historyOpen: false,
};

export const useImagePanelStore = create<ImagePanelStore>()(
  subscribeWithSelector(
    persist(
      (set, get) => ({
        ...INITIAL_STATE,

        setMode: (mode) =>
          set((s) => ({
            assetUpload: null,
            assetError: null,
            mode,
            params: cleanImageParamsForModel(s.params, s.model, mode),
            error: null,
          })),
        setModel: (model) =>
          set((s) => ({
            model,
            params: cleanImageParamsForModel(s.params, model, s.mode),
          })),
        setPrompt: (prompt) => set({ prompt }),
        setParam: (key, value) =>
          set((s) => ({
            params: cleanImageParamsForModel(
              value === undefined
                ? omit(s.params, key)
                : { ...s.params, [key]: value },
              s.model,
              s.mode,
            ),
          })),
        resetParams: () =>
          set((s) => ({
            params: cleanImageParamsForModel(DEFAULT_PARAMS, s.model, s.mode),
          })),

        addInputImages: (refs) =>
          set((s) => {
            const byId = new Map(s.inputImages.map((r) => [r.imageId, r]));
            for (const r of refs) byId.set(r.imageId, r);
            return {
              inputImages: Array.from(byId.values()),
              mode: 'edit',
              params: cleanImageParamsForModel(s.params, s.model, 'edit'),
            };
          }),
        removeInputImage: (imageId) =>
          set((s) => {
            const removedPrimary = s.inputImages[0]?.imageId === imageId;
            return {
              inputImages: s.inputImages.filter((r) => r.imageId !== imageId),
              // A mask is always tied to Image 1. If it changes, discard the
              // invalid pairing instead of letting users submit a broken edit.
              maskImage: removedPrimary ? null : s.maskImage,
            };
          }),
        clearInputImages: () =>
          set({ inputImages: [], maskImage: null, assetError: null }),

        setMaskImage: (ref) => set({ maskImage: ref }),

        setPreserveList: (preserveList) => set({ preserveList }),
        setGuidance: (guidance) => set({ guidance }),

        reuseOutputAsInput: (ref) =>
          set((s) => {
            const image = s.gallery.find(
              (item) => item.imageId === ref.imageId,
            );
            const params = cleanImageParamsForModel(
              { ...(image?.params ?? s.params), n: 1 },
              s.model,
              'edit',
            );
            // Only inherited generation settings can exceed the edit limit.
            // Keep explicit drafts intact for validation at submission.
            if (params.frame_count && params.frame_count > 16) {
              params.frame_count = 16;
            }
            return {
              inputImages: [ref],
              assetUpload: null,
              assetError: null,
              maskImage: null,
              prompt: '',
              preserveList: '',
              guidance: 'auto',
              mode: 'edit',
              params,
              error: null,
            };
          }),

        setGallery: (gallery) =>
          set((s) => ({
            gallery,
            partialGallery: [],
            selectedImageId:
              gallery[0]?.imageId ??
              (gallery.some((img) => img.imageId === s.selectedImageId)
                ? s.selectedImageId
                : null),
          })),
        setPartialGallery: (partialGallery) => set({ partialGallery }),
        setSelectedImageId: (selectedImageId) => set({ selectedImageId }),
        removeFromGallery: (imageId) =>
          set((s) => {
            const gallery = s.gallery.filter((g) => g.imageId !== imageId);
            return {
              gallery,
              selectedImageId:
                s.selectedImageId === imageId
                  ? gallery[0]?.imageId ?? null
                  : s.selectedImageId,
            };
          }),
        setHistory: (history) =>
          set((s) => {
            const nextHistory = history.slice(0, 50);
            const latest = nextHistory[0];
            const gallery =
              s.gallery.length === 0 && latest
                ? galleryFromHistoryEntry(latest)
                : s.gallery;
            return {
              history: nextHistory,
              gallery,
              selectedImageId: s.selectedImageId ?? gallery[0]?.imageId ?? null,
            };
          }),
        appendToHistory: (entry) =>
          set((s) => ({
            history: [
              entry,
              ...s.history.filter((item) => item.id !== entry.id),
            ].slice(0, 50),
          })),
        restoreFromHistory: (entryId) => {
          const entry = get().history.find((e) => e.id === entryId);
          if (!entry) return;
          set({
            mode: entry.mode,
            assetUpload: null,
            assetError: null,
            model: resolveEntryModel(entry.model),
            prompt: entry.imageContext?.originalPrompt ?? entry.prompt,
            preserveList: entry.imageContext?.brief.preserve.join('; ') ?? '',
            guidance:
              entry.imageContext?.guidance === 'exact' ? 'exact' : 'auto',
            params: cleanImageParamsForModel(
              entry.params,
              entry.model,
              entry.mode,
            ),
            inputImages: [...entry.inputImages],
            maskImage: entry.maskImage,
            gallery: galleryFromHistoryEntry(entry),
            partialGallery: [],
            selectedImageId: entry.outputImageIds[0] ?? null,
            error: null,
          });
        },
        removeFromHistory: (entryId) =>
          set((s) => ({ history: s.history.filter((e) => e.id !== entryId) })),
        clearHistory: () =>
          set({
            history: [],
          }),

        setLoading: (loading) => set({ loading }),
        setGenerationStatus: (generationStatus, generationStartedAt) =>
          set((s) => ({
            generationStatus,
            generationStartedAt:
              generationStartedAt === undefined
                ? s.generationStartedAt
                : generationStartedAt,
          })),
        setError: (error) => set({ error }),

        setHistoryOpen: (open) => set({ historyOpen: open }),
        toggleHistory: () => set((s) => ({ historyOpen: !s.historyOpen })),

        clearAll: () => set({ ...INITIAL_STATE, history: get().history }),
      }),
      {
        name: 'image-panel-settings',
        storage: createJSONStorage(() => localStorage),
        // Persist only device preferences — never transient job/gallery
        // state or text the user typed. This bucket is shared by everyone
        // who signs in on the browser and is not cleared on logout; the
        // preserve list, like the prompt, is per-user content.
        partialize: (state) => ({
          model: state.model,
          params: state.params,
          guidance: state.guidance,
        }),
        merge: (persisted, current) => {
          const saved = (persisted ?? {}) as Partial<ImagePanelState>;
          const model = saved.model
            ? resolveImageModel(saved.model)
            : current.model;
          return {
            ...current,
            model,
            guidance: saved.guidance === 'exact' ? 'exact' : 'auto',
            // Re-validate saved params against the (possibly updated)
            // model capabilities instead of trusting stale localStorage.
            params: cleanImageParamsForModel(
              saved.params ?? current.params,
              model,
              current.mode,
            ),
          };
        },
      },
    ),
  ),
);

/** Select the explicit image workflow mode. */
export function selectMode(s: ImagePanelState): ImageMode {
  return s.mode;
}

function omit<T extends object, K extends keyof T>(obj: T, key: K): Omit<T, K> {
  const { [key]: _omitted, ...rest } = obj;
  return rest;
}

function galleryFromHistoryEntry(entry: HistoryEntry): GalleryImage[] {
  return entry.outputImageIds.map((imageId) => ({
    imageId,
    prompt: entry.prompt,
    imageContext: entry.imageContext,
    mode: entry.mode,
    model: resolveEntryModel(entry.model),
    params: cleanImageParamsForModel(entry.params, entry.model, entry.mode),
    createdAt: entry.createdAt,
  }));
}

function resolveEntryModel(model: string): ImageModel {
  return resolveImageModel(model);
}
