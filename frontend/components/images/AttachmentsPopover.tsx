'use client';

import { IconPaperclip, IconX } from '@tabler/icons-react';
import React, { memo, useCallback, useRef } from 'react';

import { readFileAsBase64 } from '@/utils/app/fileBase64';
import { uploadImage } from '@/utils/app/imageHandler';

import { OptimizedImage } from '@/components/chat/OptimizedImage';
import { Popover } from '@/components/primitives';

import { DockIconTrigger } from './PresetsPopover';

import { validateFileSize } from '@/constants/uploadLimits';
import { useImagePanelStore, type ImageRef } from '@/state/imagePanelStore';
import classNames from 'classnames';

const MAX_INPUTS = 16;

interface LocalImageMetadata {
  width?: number;
  height?: number;
  hasAlpha?: boolean;
}

async function readMaskMetadata(file: File): Promise<LocalImageMetadata> {
  if (typeof window === 'undefined') return {};

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error('Unable to read image'));
      image.src = url;
    });

    const width = img.naturalWidth;
    const height = img.naturalHeight;
    // Use a short strip even for large masks. A full-size second canvas
    // and RGBA copy can exhaust a phone's memory. Inspect every alpha byte.
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = Math.min(height, 128);
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx || !width || !height) throw new Error('Unable to read mask.');
    for (let y = 0; y < height; y += canvas.height) {
      const rows = Math.min(canvas.height, height - y);
      ctx.clearRect(0, 0, width, rows);
      ctx.drawImage(img, 0, y, width, rows, 0, 0, width, rows);
      const pixels = ctx.getImageData(0, 0, width, rows).data;
      for (let alpha = 3; alpha < pixels.length; alpha += 4) {
        if (pixels[alpha] < 255) return { width, height, hasAlpha: true };
      }
    }
    return { width, height, hasAlpha: false };
  } finally {
    URL.revokeObjectURL(url);
  }
}

// Limit simultaneous FileReader/base64 buffers and server transcodes. A
// selected batch can contain sixteen full-resolution 30 MiB photos.
const UPLOAD_CONCURRENCY = 2;

function beginUpload(kind: 'images' | 'mask') {
  const state = useImagePanelStore.getState();
  if (state.assetUpload || state.loading) return null;
  const upload = { kind };
  useImagePanelStore.setState({ assetUpload: upload, assetError: null });
  const current = () => useImagePanelStore.getState().assetUpload === upload;
  return {
    current,
    finish(error: string | null) {
      if (current())
        useImagePanelStore.setState({ assetUpload: null, assetError: error });
    },
  };
}

async function ingest(
  file: File,
  metadata: LocalImageMetadata = {},
): Promise<ImageRef> {
  const base64 = await readFileAsBase64(file);
  const r = await uploadImage(base64, file.type || 'image/png');
  return {
    imageId: r.imageId,
    sessionId: r.sessionId ?? '',
    userId: r.userId,
    mimeType: r.mimeType,
    width: r.width ?? metadata.width,
    height: r.height ?? metadata.height,
    hasAlpha: metadata.hasAlpha,
  };
}

interface AttachmentsPopoverProps {
  disabled?: boolean;
  triggerClassName?: string;
  /** Keep the essential edit action understandable on narrow touch screens. */
  showLabel?: boolean;
}

export const AttachmentsPopover = memo(function AttachmentsPopover({
  disabled,
  triggerClassName,
  showLabel = false,
}: AttachmentsPopoverProps) {
  const inputImages = useImagePanelStore((s) => s.inputImages);
  const maskImage = useImagePanelStore((s) => s.maskImage);

  const attachedCount = inputImages.length + (maskImage ? 1 : 0);
  const triggerLabel =
    attachedCount > 0 ? `Assets ${attachedCount}` : 'Add image';

  return (
    <Popover
      position="top"
      align="start"
      sheetOnMobile
      title="Edit assets"
      trigger={
        <DockIconTrigger
          disabled={disabled}
          aria-label="Edit assets"
          className={triggerClassName}
          labeled={showLabel}
        >
          <div className="relative">
            <IconPaperclip size={16} />
            {attachedCount > 0 && (
              <span className="absolute -top-1 -right-2 min-w-[14px] h-[14px] px-1 rounded-full bg-action text-on-action text-[9px] font-bold flex items-center justify-center">
                {attachedCount}
              </span>
            )}
          </div>
          {showLabel && (
            <span className="md:hidden whitespace-nowrap">{triggerLabel}</span>
          )}
        </DockIconTrigger>
      }
    >
      <div className="w-full md:w-96">
        <EditAssetsPanel layout="popover" disabled={disabled} />
      </div>
    </Popover>
  );
});

export function EditAssetsPanel({
  disabled,
  layout = 'panel',
}: {
  disabled?: boolean;
  layout?: 'panel' | 'popover';
}) {
  const inputImages = useImagePanelStore((s) => s.inputImages);
  const addInputImages = useImagePanelStore((s) => s.addInputImages);
  const removeInputImage = useImagePanelStore((s) => s.removeInputImage);
  const clearInputImages = useImagePanelStore((s) => s.clearInputImages);
  const maskImage = useImagePanelStore((s) => s.maskImage);
  const setMaskImage = useImagePanelStore((s) => s.setMaskImage);
  const assetError = useImagePanelStore((s) => s.assetError);
  const busy = useImagePanelStore((s) => !!s.assetUpload) || disabled;

  return (
    <div
      className={classNames(
        layout === 'panel'
          ? 'grid grid-cols-[repeat(auto-fit,minmax(min(100%,14rem),1fr))] gap-4 border-b border-separator/70 bg-app/80 p-3'
          : 'p-4',
      )}
    >
      <InputsSection
        images={inputImages}
        onAdd={addInputImages}
        onRemove={removeInputImage}
        onClear={clearInputImages}
        disabled={busy}
      />
      <div
        className={classNames(
          layout === 'panel'
            ? 'min-w-0'
            : 'mt-4 border-t border-separator/70 pt-4',
        )}
      >
        <MaskSection
          firstImage={inputImages[0] ?? null}
          mask={maskImage}
          onChange={setMaskImage}
          disabled={busy}
        />
      </div>
      {assetError && (
        <p role="alert" className="col-span-full mt-2 text-sm text-primary">
          {assetError}
        </p>
      )}
    </div>
  );
}

function InputsSection({
  images,
  onAdd,
  onRemove,
  onClear,
  disabled,
}: {
  images: ImageRef[];
  onAdd: (refs: ImageRef[]) => void;
  onRemove: (id: string) => void;
  onClear: () => void;
  disabled?: boolean;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploading = useImagePanelStore((s) => s.assetUpload?.kind === 'images');
  const handleFiles = useCallback(
    async (files: File[]) => {
      if (!files.length) return;
      const upload = beginUpload('images');
      if (!upload) return;
      let error: string | null = null;
      try {
        const remaining = Math.max(0, MAX_INPUTS - images.length);
        const valid = files.filter((file) => {
          const check = validateFileSize(file, 'image');
          if (!check.valid)
            error ??= check.error ?? 'Image exceeds the upload limit.';
          return check.valid;
        });
        const accepted = valid.slice(0, remaining);
        const refs: ImageRef[] = [];
        for (let i = 0; i < accepted.length; i += UPLOAD_CONCURRENCY) {
          if (!upload.current()) return;
          const batch = accepted.slice(i, i + UPLOAD_CONCURRENCY);
          const results = await Promise.allSettled(
            batch.map((file) => ingest(file)),
          );
          for (const result of results) {
            if (result.status === 'fulfilled') refs.push(result.value);
          }
        }
        if (!upload.current()) return;
        if (refs.length) onAdd(refs);
        const failures = accepted.length - refs.length;
        if (failures) {
          error = `${failures} image${
            failures === 1 ? '' : 's'
          } failed to upload. Check the image order before editing.`;
        } else if (valid.length > remaining) {
          error = `Added ${refs.length} images. You can use up to ${MAX_INPUTS}.`;
        }
      } catch {
        error = 'Couldn’t upload images. Try again.';
      } finally {
        upload.finish(error);
      }
    },
    [images.length, onAdd],
  );

  return (
    <div>
      <div className="flex items-center justify-between mb-2">
        <div className="text-xs text-muted md:text-[0.75rem]">
          Input Images {images.length > 0 && `(${images.length})`}
        </div>
        {images.length > 0 && (
          <button
            type="button"
            onClick={onClear}
            disabled={disabled}
            className="min-h-11 rounded-lg px-2 text-xs text-muted transition-colors hover:bg-fill/5 hover:text-primary focus-visible:ring-2 focus-visible:ring-focus"
          >
            Clear
          </button>
        )}
      </div>

      {images.length > 0 && (
        <div className="mb-2 grid grid-cols-[repeat(auto-fill,minmax(min(100%,4.5rem),1fr))] gap-2">
          {images.map((ref, idx) => (
            <Thumb
              key={ref.imageId}
              index={idx + 1}
              imageRef={ref}
              onRemove={() => onRemove(ref.imageId)}
              disabled={disabled}
            />
          ))}
        </div>
      )}

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,.heic,.heif,image/heic,image/heif"
        multiple
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          e.target.value = '';
          void handleFiles(files);
        }}
        disabled={disabled}
        className="hidden"
      />
      <button
        type="button"
        onClick={() => fileInputRef.current?.click()}
        disabled={disabled || uploading || images.length >= MAX_INPUTS}
        className={classNames(
          'min-h-11 w-full rounded-lg py-2 text-sm focus-visible:ring-2 focus-visible:ring-focus',
          'border border-dashed border-separator/70',
          'text-muted hover:text-primary hover:border-separator/70 hover:bg-fill/5',
          'transition-colors',
          (disabled || uploading || images.length >= MAX_INPUTS) &&
            'opacity-40 cursor-not-allowed',
        )}
      >
        {uploading
          ? 'Uploading…'
          : images.length >= MAX_INPUTS
          ? `Maximum ${MAX_INPUTS} images`
          : '+ Add images'}
      </button>
      <p className="mt-2 text-xs leading-relaxed text-muted md:text-[0.75rem]">
        Reference uploaded images in your prompt as Image&nbsp;1, Image&nbsp;2,
        … Each image can be up to 30 MB.
      </p>
    </div>
  );
}

function MaskSection({
  firstImage,
  mask,
  onChange,
  disabled,
}: {
  firstImage: ImageRef | null;
  mask: ImageRef | null;
  onChange: (ref: ImageRef | null) => void;
  disabled?: boolean;
}) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const uploading = useImagePanelStore((s) => s.assetUpload?.kind === 'mask');
  const gifOutput = useImagePanelStore((s) => s.params.output_format === 'gif');
  const primaryImageIsPng = firstImage?.mimeType?.toLowerCase() === 'image/png';
  const canAttachMask = Boolean(firstImage && primaryImageIsPng && !gifOutput);

  const handleFiles = useCallback(
    async (file?: File) => {
      if (!file) return;
      const upload = beginUpload('mask');
      if (!upload) return;
      let error: string | null = null;
      try {
        if (useImagePanelStore.getState().params.output_format === 'gif') {
          throw new Error('GIF animation does not support masks.');
        }
        const validation = validateFileSize(file, 'image');
        if (!validation.valid) {
          throw new Error(
            validation.error ?? 'Image exceeds the upload limit.',
          );
        }
        if (file.type !== 'image/png') {
          throw new Error('Use a PNG mask with transparent pixels.');
        }
        const metadata = await readMaskMetadata(file);
        if (!upload.current()) return;
        if (metadata.hasAlpha === false) {
          throw new Error('Mask must include transparent pixels.');
        }
        if (
          firstImage?.width &&
          firstImage.height &&
          metadata.width &&
          metadata.height &&
          (firstImage.width !== metadata.width ||
            firstImage.height !== metadata.height)
        ) {
          throw new Error(
            `Mask must match Image 1 dimensions (${firstImage.width}x${firstImage.height}).`,
          );
        }
        const ref = await ingest(file, metadata);
        if (!upload.current()) return;
        if (useImagePanelStore.getState().params.output_format === 'gif') {
          throw new Error('GIF animation does not support masks.');
        }
        // Image 1 can be removed or replaced during the upload. The mask was
        // validated against the earlier image and must not pair with another.
        if (
          useImagePanelStore.getState().inputImages[0]?.imageId !==
          firstImage?.imageId
        ) {
          throw new Error(
            'Image 1 changed while the mask was uploading. Add the mask again.',
          );
        }
        onChange(ref);
      } catch (e) {
        error = e instanceof Error ? e.message : 'Upload failed';
      } finally {
        upload.finish(error);
      }
    },
    [firstImage, onChange],
  );

  return (
    <div>
      <div className="mb-2 text-xs text-muted md:text-[0.75rem]">
        Mask for Image 1 (Optional)
      </div>
      {gifOutput && (
        <p className="mb-2 text-xs text-muted">
          GIF animation does not support masks. Remove any mask or choose PNG,
          JPEG, or WebP output.
        </p>
      )}
      {mask ? (
        <div className="flex flex-wrap gap-3">
          <div className="relative group w-24 h-24 rounded-md overflow-hidden bg-panel ring-1 ring-separator/70">
            <OptimizedImage
              imageRef={{
                imageId: mask.imageId,
                sessionId: mask.sessionId,
                mimeType: mask.mimeType ?? 'image/png',
              }}
              alt="Mask for Image 1"
              useThumbnail
              className="h-full w-full"
              imageClassName="h-full w-full object-contain"
              showControls={false}
              enableFullscreen={false}
            />
            <RemoveAsset
              label="Remove mask"
              onRemove={() => onChange(null)}
              disabled={disabled}
            />
          </div>
          {firstImage && <MaskOverlayPreview image={firstImage} mask={mask} />}
        </div>
      ) : (
        <>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/png"
            onChange={(e) => {
              const file = e.target.files?.[0];
              e.target.value = '';
              void handleFiles(file);
            }}
            disabled={disabled || !canAttachMask}
            className="hidden"
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            disabled={disabled || uploading || !canAttachMask}
            className={classNames(
              'min-h-11 w-full rounded-lg py-2 text-sm focus-visible:ring-2 focus-visible:ring-focus',
              'border border-dashed border-separator/70',
              'text-muted hover:text-primary hover:border-separator/70 hover:bg-fill/5',
              'transition-colors',
              (disabled || uploading || !canAttachMask) &&
                'opacity-40 cursor-not-allowed',
            )}
          >
            {gifOutput
              ? 'Masks unavailable for GIF'
              : !firstImage
              ? 'Add Image 1 first'
              : !primaryImageIsPng
              ? 'Image 1 must be PNG'
              : uploading
              ? 'Uploading…'
              : '+ Add mask'}
          </button>
          <p className="mt-2 text-xs leading-relaxed text-muted md:text-[0.75rem]">
            {!firstImage
              ? 'Add a PNG source image first. Masks use transparent PNGs.'
              : !primaryImageIsPng
              ? 'Masks use transparent PNGs, so Image 1 must also be PNG. Replace Image 1 first.'
              : 'Transparent PNG, same dimensions as Image 1. Transparent areas guide the edit.'}
          </p>
        </>
      )}
    </div>
  );
}

function MaskOverlayPreview({
  image,
  mask,
}: {
  image: ImageRef;
  mask: ImageRef;
}) {
  return (
    <div className="w-24">
      <div className="relative h-24 w-24 overflow-hidden rounded-md bg-panel ring-1 ring-separator/70">
        <OptimizedImage
          imageRef={{
            imageId: image.imageId,
            sessionId: image.sessionId,
            mimeType: image.mimeType ?? 'image/png',
          }}
          alt="Image 1 mask preview"
          useThumbnail
          className="h-full w-full"
          imageClassName="h-full w-full object-contain"
          showControls={false}
          enableFullscreen={false}
        />
        <div className="absolute inset-0 opacity-50 mix-blend-screen">
          <OptimizedImage
            imageRef={{
              imageId: mask.imageId,
              sessionId: mask.sessionId,
              mimeType: mask.mimeType ?? 'image/png',
            }}
            alt=""
            useThumbnail
            className="h-full w-full"
            imageClassName="h-full w-full object-contain"
            showControls={false}
            enableFullscreen={false}
          />
        </div>
      </div>
      <p className="mt-1 text-xs leading-snug text-muted md:text-[0.75rem]">
        Mask applies to Image 1.
      </p>
    </div>
  );
}

function Thumb({
  index,
  imageRef,
  onRemove,
  disabled,
}: {
  disabled?: boolean;
  index: number;
  imageRef: ImageRef;
  onRemove: () => void;
}) {
  return (
    <div className="relative group aspect-square rounded-md overflow-hidden bg-panel ring-1 ring-separator/70">
      <OptimizedImage
        imageRef={{
          imageId: imageRef.imageId,
          sessionId: imageRef.sessionId,
          mimeType: imageRef.mimeType ?? 'image/png',
        }}
        alt={`Image ${index}`}
        useThumbnail
        className="h-full w-full"
        imageClassName="h-full w-full object-contain"
        showControls={false}
        enableFullscreen={false}
      />
      <span className="image-status absolute bottom-1 left-1 rounded-md px-1.5 py-0.5 text-xs font-medium">
        {index}
      </span>
      <RemoveAsset
        label={`Remove image ${index}`}
        onRemove={onRemove}
        disabled={disabled}
      />
    </div>
  );
}

function RemoveAsset({
  label,
  onRemove,
  disabled,
}: {
  label: string;
  onRemove: () => void;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      onClick={onRemove}
      aria-label={label}
      disabled={disabled}
      className="absolute right-0 top-0 grid h-11 w-11 place-items-center rounded-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus disabled:opacity-50"
    >
      <span className="image-status grid h-6 w-6 place-items-center rounded-full">
        <IconX size={16} aria-hidden="true" />
      </span>
    </button>
  );
}
