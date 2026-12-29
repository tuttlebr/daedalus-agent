'use client';

import { IconPhoto } from '@tabler/icons-react';
import React, { memo, useMemo, useRef, useState } from 'react';

import { useMediaQuery } from '@/hooks/useMediaQuery';

import { OptimizedImage } from '@/components/chat/OptimizedImage';

import { generatedRef, type GalleryImage } from '@/state/imagePanelStore';
import classNames from 'classnames';

interface ImagesCanvasProps {
  images: GalleryImage[];
  loading: boolean;
  expectedCount: number;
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
  selectedImageId,
  onSelectImage,
  onOpenSelectedImage,
  openActionsOnSelect,
  emptyState,
}: ImagesCanvasProps) {
  const isLarge = useMediaQuery('(min-width: 1024px)');

  // Keep the previous batch available until a new preview or result arrives.
  // One progress indicator in the dock covers the entire request.
  const totalCells =
    images.length || (loading ? Math.max(1, expectedCount) : 0);

  const cells = useMemo(
    () => Array.from({ length: totalCells }, (_, i) => i),
    [totalCells],
  );

  return (
    <div className="relative w-full h-full">
      <div
        data-single={totalCells === 1}
        className="image-canvas-scroll grid h-full grid-cols-2 content-start gap-4 overflow-y-auto p-4 md:grid-cols-3 lg:grid-cols-4"
      >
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
              ) : (
                <div
                  aria-hidden="true"
                  className="absolute inset-0 grid place-items-center text-muted"
                >
                  <IconPhoto size={32} stroke={1.5} />
                </div>
              )}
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
  const [failedId, setFailedId] = useState<string | null>(null);
  const requestedId = useRef(image.imageId);
  requestedId.current = image.imageId;
  const ready = loadedImage?.imageId === image.imageId;
  const unavailable = failedId === image.imageId;
  const pending = !ready && !unavailable;
  const previous = pending && loadedImage?.partial ? loadedImage : null;
  const visibleImage = previous ?? image;
  const layers = previous ? [previous, image] : [image];

  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={pending || image.partial}
      aria-busy={pending}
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
            alt={layer.imageContext?.originalPrompt ?? layer.prompt}
            useThumbnail
            showControls={false}
            enableFullscreen={false}
            showLoadingPlaceholder={!previous}
            className="h-full w-full"
            imageClassName="h-full w-full object-contain"
            onError={() => {
              if (requestedId.current === layer.imageId) {
                setLoadedImage(null);
                setFailedId(layer.imageId);
              }
            }}
            onLoad={() => {
              if (requestedId.current === layer.imageId) {
                setFailedId(null);
                setLoadedImage(layer);
              }
            }}
          />
        </div>
      ))}
      {visibleImage.partial && (
        <div className="image-status absolute left-2 top-2 rounded-full px-2 py-1 text-xs font-medium">
          Preview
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
      {!pending && !image.partial && (
        <span className="image-caption pointer-events-none absolute inset-x-0 bottom-0 px-2 pb-2 text-left text-xs font-medium opacity-100 transition-opacity touch-action-controls md:opacity-0 md:group-hover:opacity-100 md:group-focus-within:opacity-100">
          {selected ? 'Selected · view actions' : 'Tap to view actions'}
        </span>
      )}
    </button>
  );
});
