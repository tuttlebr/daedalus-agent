'use client';

import React, { memo, useMemo, useRef, useState } from 'react';

import { useMediaQuery } from '@/hooks/useMediaQuery';

import { getImageOutputMimeType } from '@/utils/app/imageModelCapabilities';

import { OptimizedImage } from '@/components/chat/OptimizedImage';

import type {
  GalleryImage,
  GenerationStatus,
  ImageRef,
} from '@/state/imagePanelStore';
import classNames from 'classnames';

const GENERATED_SESSION_ID = 'generated';

function generatedRef(
  image: Pick<GalleryImage, 'imageId' | 'params'>,
): ImageRef {
  return {
    imageId: image.imageId,
    sessionId: GENERATED_SESSION_ID,
    mimeType: getImageOutputMimeType(image.params),
  };
}

interface ImagesCanvasProps {
  images: GalleryImage[];
  loading: boolean;
  expectedCount: number;
  generationStatus: GenerationStatus;
  elapsedMs: number;
  selectedImageId: string | null;
  onSelectImage: (imageId: string) => void;
  onOpenSelectedImage?: () => void;
  openActionsOnSelect?: boolean;
  emptyState?: React.ReactNode;
}

/**
 * The gallery fits up to two, three or four columns. Narrow panes and
 * enlarged text reduce that count so captions stay inside their tiles.
 */
export const ImagesCanvas = memo(function ImagesCanvas({
  images,
  loading,
  expectedCount,
  generationStatus,
  elapsedMs,
  selectedImageId,
  onSelectImage,
  onOpenSelectedImage,
  openActionsOnSelect,
  emptyState,
}: ImagesCanvasProps) {
  const isLarge = useMediaQuery('(min-width: 1024px)');

  const loadingSlots = loading ? Math.max(1, expectedCount) : 0;
  const populated = Math.max(images.length, loadingSlots);
  const totalCells = populated;

  const cells = useMemo(
    () => Array.from({ length: totalCells }, (_, i) => i),
    [totalCells],
  );

  return (
    <div className="relative w-full h-full">
      <div className="image-canvas-scroll grid h-full grid-cols-2 content-start gap-4 overflow-y-auto p-4 md:grid-cols-3 lg:grid-cols-4">
        {cells.map((idx) => {
          const img = images[idx];
          return (
            <div
              key={`output-${idx}`}
              className="relative group aspect-square overflow-hidden rounded-2xl border border-separator bg-panel"
            >
              {img ? (
                <CanvasTile
                  image={img}
                  selected={selectedImageId === img.imageId}
                  onSelect={() => {
                    onSelectImage(img.imageId);
                    if (openActionsOnSelect ?? !isLarge)
                      onOpenSelectedImage?.();
                  }}
                />
              ) : loading && idx < loadingSlots ? (
                <LoadingCell
                  index={idx}
                  count={loadingSlots}
                  status={generationStatus}
                  elapsedMs={elapsedMs}
                />
              ) : null}
            </div>
          );
        })}
      </div>
      {!loading && images.length === 0 && emptyState && (
        <div className="image-canvas-empty absolute inset-0 z-10 flex overflow-y-auto p-5">
          <div className="m-auto min-w-0">{emptyState}</div>
        </div>
      )}
    </div>
  );
});

function LoadingCell({
  index,
  count,
  status,
  elapsedMs,
}: {
  index: number;
  count: number;
  status: GenerationStatus;
  elapsedMs: number;
}) {
  const label =
    status === 'queued'
      ? 'Queued'
      : status === 'stopping'
      ? 'Stopping…'
      : status === 'submitting'
      ? 'Submitting'
      : status === 'finalizing'
      ? 'Finalizing'
      : 'Generating';

  return (
    <div className="absolute inset-0 flex items-center justify-center">
      <div className="flex flex-col items-center gap-2 text-center">
        <div className="w-6 h-6 rounded-full border-2 border-separator border-t-nvidia-green animate-spin" />
        <div className="text-xs font-medium text-muted">{label}</div>
        <div className="text-[0.75rem] text-muted">
          {index + 1}/{count} · {Math.floor(elapsedMs / 1000)}s
        </div>
      </div>
    </div>
  );
}

const CanvasTile = memo(function CanvasTile({
  image,
  selected,
  onSelect,
}: {
  image: GalleryImage;
  selected: boolean;
  onSelect: () => void;
}) {
  const [loadedImage, setLoadedImage] = useState<GalleryImage | null>(null);
  const requestedId = useRef(image.imageId);
  requestedId.current = image.imageId;
  const ready = loadedImage?.imageId === image.imageId;
  const previous = !ready ? loadedImage : null;
  const visibleImage = previous ?? image;
  const layers = previous ? [previous, image] : [image];

  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={!ready || image.partial}
      aria-busy={!ready}
      className={classNames(
        'absolute inset-0 block w-full text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
        selected && 'ring-2 ring-inset ring-focus',
      )}
      aria-label="Open generated image actions"
      aria-pressed={selected}
    >
      {layers.map((layer) => (
        <div key={layer.imageId} className="absolute inset-0">
          <OptimizedImage
            imageRef={generatedRef(layer)}
            alt={layer.prompt}
            useThumbnail
            showControls={false}
            enableFullscreen={false}
            showLoadingPlaceholder={!previous}
            className="h-full w-full"
            imageClassName="h-full w-full object-contain"
            onLoad={() => {
              if (requestedId.current === layer.imageId) setLoadedImage(layer);
            }}
          />
        </div>
      ))}
      {visibleImage.partial && (
        <div className="image-status absolute left-2 top-2 rounded-full px-2 py-1 text-xs font-medium">
          Partial
        </div>
      )}
      {previous && (
        <span
          role="status"
          className="image-status absolute bottom-2 inset-x-2 rounded-xl px-2 py-1 text-xs"
        >
          {image.partial ? 'Updating preview' : 'Loading final image'}
        </span>
      )}
      {ready && !image.partial && (
        <span className="image-caption pointer-events-none absolute inset-x-0 bottom-0 px-2 pb-2 text-left text-xs font-medium opacity-100 transition-opacity touch-action-controls md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
          {selected ? 'Selected · view actions' : 'Tap to view actions'}
        </span>
      )}
    </button>
  );
});
