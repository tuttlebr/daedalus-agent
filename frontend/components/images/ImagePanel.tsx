'use client';

import {
  IconDownload,
  IconEdit,
  IconExternalLink,
  IconMessage,
  IconLayoutSidebarRightCollapse,
  IconLayoutSidebarRightExpand,
  IconTrash,
} from '@tabler/icons-react';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

import { useImageJob } from '@/hooks/useImageJob';
import { useIsDesktop } from '@/hooks/useMediaQuery';

import { getImageUrl } from '@/utils/app/imageHandler';
import { useImageHistory } from '@/utils/app/queries';

import { OptimizedImage } from '@/components/chat/OptimizedImage';
import {
  ToolbarGroup,
  ToolbarItems,
  useToolbarShown,
} from '@/components/layout/ToolbarSlot';
import { MaterialDither } from '@/components/surfaces/MaterialDither';

import { EditAssetsPanel } from './AttachmentsPopover';
import { HistoryDrawer, HistoryToggleButton } from './HistoryDrawer';
import { ImageDownloadAction } from './ImageDownloadAction';
import { ImagePromptDetail } from './ImagePromptDetail';
import { ImageSettingsPanel } from './ImageSettingsPanel';
import { ImagesCanvas } from './ImagesCanvas';
import { ImagesDock } from './ImagesDock';
import { ModeSegmentedControl } from './ModeSegmentedControl';
import { OutputActionSheet } from './OutputActionSheet';

import {
  generatedRef,
  useImagePanelStore,
  selectMode,
  type GalleryImage,
  type ImageRef,
} from '@/state/imagePanelStore';
import classNames from 'classnames';

interface ImagePanelProps {
  onSendToChat?: (imageId: string) => void;
}

export function ImagePanel({ onSendToChat }: ImagePanelProps) {
  // Subscribe only to state that drives rendering of THIS component. Volatile
  // values like prompt/params/inputImages are read via getState() at submit
  // time so prompt keystrokes don't re-render the panel or invalidate onSubmit.
  const gallery = useImagePanelStore((s) => s.gallery);
  const partialGallery = useImagePanelStore((s) => s.partialGallery);
  const loading = useImagePanelStore((s) => s.loading);
  const error = useImagePanelStore((s) => s.error);
  const expectedCount = useImagePanelStore((s) => s.params.n ?? 1);
  const mode = useImagePanelStore(selectMode);
  const selectedImageId = useImagePanelStore((s) => s.selectedImageId);
  const inputCount = useImagePanelStore((s) => s.inputImages.length);
  const reuseOutputAsInput = useImagePanelStore((s) => s.reuseOutputAsInput);
  const removeFromGallery = useImagePanelStore((s) => s.removeFromGallery);
  const setSelectedImageId = useImagePanelStore((s) => s.setSelectedImageId);
  const setHistory = useImagePanelStore((s) => s.setHistory);
  const { data: historyData, isPending, isError, refetch } = useImageHistory();
  const {
    submit,
    stopGeneration,
    recoverableJobId,
    deliveryWarning,
    submissionUncertain,
  } = useImageJob();
  const isDesktop = useIsDesktop();
  const toolbarShown = useToolbarShown();
  const [settingsOpen, setSettingsOpen] = useState(true);
  const [outputActionsOpen, setOutputActionsOpen] = useState(false);
  const canvasColumnRef = useRef<HTMLDivElement>(null);
  const bottomBarRef = useRef<HTMLDivElement>(null);

  // On wide windows the prompt bar floats over the gallery; reserve its height
  // so the last row of images can scroll clear of it.
  useLayoutEffect(() => {
    const column = canvasColumnRef.current;
    const bar = bottomBarRef.current;
    if (!column || !bar || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      column.style.setProperty(
        '--bottom-bar-inset',
        `${Math.round(bar.getBoundingClientRect().height)}px`,
      );

      // A phone can scroll to the prompt before the keyboard resizes the
      // column. Reveal the field and its focus ring without panning the page.
      const prompt = bar.querySelector('textarea:focus');
      if (!prompt || column.scrollHeight <= column.clientHeight) return;
      const field = prompt.getBoundingClientRect();
      const bounds = column.getBoundingClientRect();
      if (field.height > bounds.height) return;
      const gap = Math.min(4, (bounds.height - field.height) / 2);
      if (field.top < bounds.top + gap) {
        column.scrollTop += field.top - bounds.top - gap;
      } else if (field.bottom > bounds.bottom - gap) {
        column.scrollTop += field.bottom - bounds.bottom + gap;
      }
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(bar);
    observer.observe(column);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (historyData) setHistory(historyData);
  }, [historyData, setHistory]);

  const displayImages = partialGallery.length > 0 ? partialGallery : gallery;
  const selectedImage = useMemo(
    () => gallery.find((image) => image.imageId === selectedImageId) ?? null,
    [gallery, selectedImageId],
  );

  useEffect(() => {
    if (!selectedImage) setOutputActionsOpen(false);
  }, [selectedImage]);

  const reuseRef = useCallback(
    (ref: ImageRef) => reuseOutputAsInput(ref),
    [reuseOutputAsInput],
  );

  return (
    <div className="image-workspace relative flex h-full w-full flex-col overflow-hidden text-primary">
      {/* While the toolbar is shown it holds the mode and panel controls, and
          the selected tab already names the destination. */}
      <header
        className={classNames(
          'z-10 flex flex-none flex-wrap items-center gap-x-3 gap-y-2 px-3 pb-2 pt-3 md:px-5 md:py-3',
          toolbarShown && 'sr-only',
        )}
      >
        <h1 className="min-w-fit flex-1 text-base font-semibold tracking-tight text-primary">
          Create
        </h1>
        <ToolbarItems>
          <div className="order-3 min-w-0 w-full md:order-none md:w-auto">
            <ModeSegmentedControl fullWidth />
          </div>
          <div className="ml-auto flex items-center justify-end md:flex-1">
            <ToolbarGroup label="Create panels">
              <button
                type="button"
                aria-label="Image settings"
                title="Image settings"
                aria-expanded={settingsOpen}
                aria-controls="create-settings-sidebar"
                onClick={() => setSettingsOpen((open) => !open)}
                className="image-panel-toggle hidden min-h-11 items-center gap-2 rounded-lg px-3 text-sm text-secondary transition-colors hover:bg-fill/5 hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus lg:inline-flex"
              >
                {settingsOpen ? (
                  <IconLayoutSidebarRightCollapse
                    size={18}
                    aria-hidden="true"
                  />
                ) : (
                  <IconLayoutSidebarRightExpand size={18} aria-hidden="true" />
                )}
                <span className="image-toolbar-label">Image settings</span>
              </button>
              <HistoryToggleButton />
            </ToolbarGroup>
          </div>
        </ToolbarItems>
      </header>

      <div className="relative flex min-h-0 flex-1">
        <div
          ref={canvasColumnRef}
          className="image-canvas-column flex min-w-0 flex-1 flex-col"
        >
          {mode === 'edit' && (
            <div className="hidden max-h-[36dvh] flex-none overflow-y-auto md:block">
              <EditAssetsPanel disabled={loading} />
            </div>
          )}

          <div className="image-gallery relative min-h-0 flex-1">
            <ImagesCanvas
              images={displayImages}
              loading={loading}
              expectedCount={expectedCount}
              selectedImageId={selectedImageId}
              onSelectImage={setSelectedImageId}
              onOpenSelectedImage={() => setOutputActionsOpen(true)}
              openActionsOnSelect={!isDesktop || !settingsOpen}
              emptyState={
                <CreateEmptyState mode={mode} inputCount={inputCount} />
              }
            />
          </div>

          {/* The error and prompt bar travel together; wide windows float
              them over the gallery. */}
          <div ref={bottomBarRef} className="image-bottom-bar flex-none">
            {deliveryWarning && (
              <p
                role="status"
                className="mx-auto max-w-3xl rounded-xl bg-panel px-4 py-3 text-sm text-primary"
              >
                {deliveryWarning}
              </p>
            )}
            {error && (
              <div className="flex-none px-4 pb-1 pt-2">
                <div
                  role="alert"
                  className="mx-auto flex max-w-3xl flex-wrap items-center justify-between gap-x-3 rounded-xl border border-error bg-panel px-3 py-2 text-sm text-primary"
                >
                  <span className="min-w-0 [overflow-wrap:anywhere]">
                    {error}
                  </span>
                  {!loading && !recoverableJobId && !submissionUncertain && (
                    <button
                      type="button"
                      onClick={submit}
                      className="min-h-11 shrink-0 rounded-lg px-3 font-medium text-primary transition-colors hover:bg-fill/5 active:bg-fill/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                    >
                      Try again
                    </button>
                  )}
                </div>
              </div>
            )}

            <ImagesDock
              onSubmit={submit}
              onStop={stopGeneration}
              reconnecting={!!recoverableJobId}
            />
          </div>
        </div>

        {/* The inspector floats like the sidebar, one inset from the window
            and concentric with its corner. */}
        <aside
          id="create-settings-sidebar"
          aria-label="Create settings and output details"
          className={classNames(
            'app-inspector app-panel-material app-chrome w-[360px] flex-none flex-col',
            settingsOpen ? 'hidden lg:flex' : 'hidden',
          )}
        >
          <MaterialDither kind="reflection" />
          <div className="min-h-0 flex-1">
            <ImageSettingsPanel />
          </div>
          {isDesktop && settingsOpen && (
            <OutputDetailPanel
              image={selectedImage}
              onReuseAsInput={reuseRef}
              onSendToChat={onSendToChat}
              onDelete={removeFromGallery}
            />
          )}
        </aside>
      </div>

      <HistoryDrawer
        pending={isPending}
        failed={isError}
        retry={() => void refetch()}
      />
      <OutputActionSheet
        open={outputActionsOpen && (!isDesktop || !settingsOpen)}
        image={selectedImage}
        onClose={() => setOutputActionsOpen(false)}
        onReuseAsInput={reuseRef}
        onSendToChat={onSendToChat}
        onDelete={removeFromGallery}
      />
    </div>
  );
}

function CreateEmptyState({
  mode,
  inputCount,
}: {
  mode: 'generate' | 'edit';
  inputCount: number;
}) {
  const editingWithInput = mode === 'edit' && inputCount > 0;
  const title =
    mode === 'generate'
      ? 'Start with an idea'
      : editingWithInput
      ? 'Your image is ready to edit'
      : 'Add an image to begin editing';
  const description =
    mode === 'generate'
      ? 'Describe the image you want, then tap Create.'
      : editingWithInput
      ? 'Describe the change in the prompt below, then tap Apply edit.'
      : 'Choose an image, then describe what you want to change.';
  return (
    <div className="w-full max-w-md space-y-3 p-4 text-center">
      <h2 className="text-2xl font-semibold tracking-tight text-primary">
        {title}
      </h2>
      <p className="mx-auto max-w-sm text-base leading-relaxed text-secondary">
        {description}
      </p>
    </div>
  );
}

function OutputDetailPanel({
  image,
  onReuseAsInput,
  onSendToChat,
  onDelete,
}: {
  image: GalleryImage | null;
  onReuseAsInput: (ref: ImageRef) => void;
  onSendToChat?: (imageId: string) => void;
  onDelete: (imageId: string) => void;
}) {
  if (!image) {
    return (
      <div className="border-t border-separator/70 p-4 text-xs text-muted">
        Select an output to view its prompt, settings, and actions.
      </div>
    );
  }

  const ref = generatedRef(image);
  const fullUrl = getImageUrl(ref, false);

  return (
    <div className="max-h-[44vh] overflow-y-auto border-t border-separator/70 p-4">
      <h2 className="mb-3 text-sm font-semibold text-primary">
        Selected image
      </h2>
      <div className="mb-3 overflow-hidden rounded-lg bg-panel ring-1 ring-separator/70">
        <OptimizedImage
          imageRef={ref}
          alt={image.imageContext?.originalPrompt ?? image.prompt}
          useThumbnail
          showControls={false}
          enableFullscreen={false}
          className="h-40 w-full"
          imageClassName="h-full w-full object-contain"
        />
      </div>
      <div className="mb-3 flex flex-wrap gap-1">
        <OutputAction
          icon={<IconEdit size={16} />}
          onClick={() => onReuseAsInput(ref)}
        >
          {ref.mimeType === 'image/gif'
            ? 'Edit first frame'
            : 'Continue editing'}
        </OutputAction>
        {onSendToChat && (
          <OutputAction
            icon={<IconMessage size={16} />}
            onClick={() => onSendToChat(image.imageId)}
          >
            Send to chat
          </OutputAction>
        )}
        <ImageDownloadAction
          imageId={image.imageId}
          icon={<IconDownload size={16} />}
          className={outputActionClasses()}
        />
        <OutputAction
          icon={<IconExternalLink size={16} />}
          href={fullUrl}
          target="_blank"
        >
          Open full size
        </OutputAction>
        <OutputAction
          icon={<IconTrash size={16} />}
          danger
          onClick={() => onDelete(image.imageId)}
        >
          Remove from workspace
        </OutputAction>
      </div>
      <ImagePromptDetail image={image} />
    </div>
  );
}

function OutputAction({
  icon,
  children,
  onClick,
  href,
  target,
  danger,
}: {
  icon: React.ReactNode;
  children: React.ReactNode;
  onClick?: () => void;
  href?: string;
  target?: string;
  danger?: boolean;
}) {
  const className = outputActionClasses(danger);
  if (href) {
    return (
      <a
        href={href}
        target={target}
        rel={target === '_blank' ? 'noopener noreferrer' : undefined}
        className={className}
      >
        {icon}
        {children}
      </a>
    );
  }
  return (
    <button type="button" onClick={onClick} className={className}>
      {icon}
      {children}
    </button>
  );
}

function outputActionClasses(danger = false) {
  return classNames(
    'inline-flex min-h-11 items-center gap-1.5 rounded-lg border px-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus active:bg-fill/10 motion-reduce:transition-none',
    danger
      ? 'border-destructive/50 text-destructive hover:bg-destructive/10'
      : 'border-separator/70 text-secondary hover:bg-fill/5 hover:text-primary',
  );
}
