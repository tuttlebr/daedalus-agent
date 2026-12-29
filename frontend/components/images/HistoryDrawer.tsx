'use client';

import { IconCheck, IconHistory, IconTrash, IconX } from '@tabler/icons-react';
import React, { useCallback, useEffect, useId, useState } from 'react';

import { getImageOutputMimeType } from '@/utils/app/imageModelCapabilities';
import { useInvalidateImageHistory } from '@/utils/app/queries';

import { OptimizedImage } from '@/components/chat/OptimizedImage';
import { IconButton } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces';
import { MaterialDither } from '@/components/surfaces/MaterialDither';

import { useImagePanelStore } from '@/state/imagePanelStore';
import classNames from 'classnames';

async function deleteImageHistoryEntry(id: string): Promise<void> {
  const res = await fetch(`/api/images/history?id=${encodeURIComponent(id)}`, {
    method: 'DELETE',
    credentials: 'include',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

async function clearImageHistoryRequest(deleteAssets: boolean): Promise<void> {
  const params = new URLSearchParams({ all: '1' });
  if (deleteAssets) params.set('deleteAssets', '1');
  const res = await fetch(`/api/images/history?${params.toString()}`, {
    method: 'DELETE',
    credentials: 'include',
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

export function HistoryToggleButton() {
  const toggleHistory = useImagePanelStore((s) => s.toggleHistory);
  const historyCount = useImagePanelStore((s) => s.history.length);

  return (
    <button
      type="button"
      aria-label="History"
      title="History"
      onClick={toggleHistory}
      className={classNames(
        'inline-flex min-h-11 items-center gap-2 rounded-lg px-3 py-2 md:min-h-0 md:py-1.5',
        'text-sm text-muted hover:text-primary',
        'hover:bg-fill/5 transition-colors',
        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
      )}
    >
      <IconHistory size={16} />
      <span className="image-history-label">History</span>
      {historyCount > 0 && (
        <span className="min-w-5 rounded-full bg-fill/[0.08] px-1.5 text-center text-xs font-medium tabular-nums text-primary">
          {historyCount}
        </span>
      )}
    </button>
  );
}

export function HistoryDrawer({
  pending,
  failed,
  retry,
}: {
  pending?: boolean;
  failed?: boolean;
  retry?: () => void;
}) {
  const promptId = useId();
  const open = useImagePanelStore((s) => s.historyOpen);
  const setHistoryOpen = useImagePanelStore((s) => s.setHistoryOpen);
  const history = useImagePanelStore((s) => s.history);
  const restoreFromHistory = useImagePanelStore((s) => s.restoreFromHistory);
  const removeFromHistory = useImagePanelStore((s) => s.removeFromHistory);
  const clearHistory = useImagePanelStore((s) => s.clearHistory);
  const setGallery = useImagePanelStore((s) => s.setGallery);

  const [isConfirmingClear, setIsConfirmingClear] = useState(false);
  const [isClearing, setIsClearing] = useState(false);
  const [deleteAssetsWithHistory, setDeleteAssetsWithHistory] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pendingDeleteIds, setPendingDeleteIds] = useState<Set<string>>(
    () => new Set(),
  );
  const invalidateImageHistory = useInvalidateImageHistory();

  // Reset confirm state when the drawer closes so it doesn't reopen "armed".
  useEffect(() => {
    if (!open) {
      setIsConfirmingClear(false);
      setDeleteAssetsWithHistory(false);
      setActionError(null);
    }
  }, [open]);

  const handleDelete = useCallback(
    async (id: string) => {
      if (pendingDeleteIds.has(id)) return;
      setActionError(null);
      setPendingDeleteIds((prev) => {
        const next = new Set(prev);
        next.add(id);
        return next;
      });
      try {
        await deleteImageHistoryEntry(id);
        removeFromHistory(id);
        invalidateImageHistory();
      } catch (err) {
        console.error('Failed to delete history entry:', err);
        setActionError(
          'Could not remove that saved run. Your history is unchanged.',
        );
      } finally {
        setPendingDeleteIds((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        });
      }
    },
    [invalidateImageHistory, removeFromHistory, pendingDeleteIds],
  );

  const handleClearAll = useCallback(async () => {
    if (isClearing) return;
    const deleteAssets = deleteAssetsWithHistory;
    setActionError(null);
    setIsClearing(true);
    try {
      await clearImageHistoryRequest(deleteAssets);
      clearHistory();
      if (deleteAssets) setGallery([]);
      invalidateImageHistory();
    } catch (err) {
      console.error('Failed to clear history:', err);
      setActionError(
        deleteAssets
          ? 'Could not clear the saved runs and generated images. Your history is unchanged.'
          : 'Could not clear saved history. Your history is unchanged.',
      );
    } finally {
      setIsClearing(false);
      setIsConfirmingClear(false);
      setDeleteAssetsWithHistory(false);
    }
  }, [
    clearHistory,
    deleteAssetsWithHistory,
    invalidateImageHistory,
    isClearing,
    setGallery,
  ]);

  return (
    <ModalSurface
      open={open}
      onClose={() => setHistoryOpen(false)}
      position="right"
      aria-label="Session history"
      className="app-panel-material app-chrome h-full w-full md:w-[360px]"
    >
      <MaterialDither kind="reflection" />
      <aside className="flex h-full w-full flex-col">
        <div className="flex items-center justify-between px-4 py-3 border-b border-separator/70">
          <div>
            <div className="text-sm font-medium text-primary">History</div>
            <div className="mt-0.5 text-xs text-muted md:text-[0.75rem]">
              {history.length || (!failed && !pending)
                ? `${history.length} saved creation${
                    history.length === 1 ? '' : 's'
                  }`
                : null}
            </div>
          </div>
          <IconButton
            icon={<IconX size={16} />}
            onClick={() => setHistoryOpen(false)}
            variant="ghost"
            size="sm"
            aria-label="Close history"
          />
        </div>

        <div className="flex-1 overflow-y-auto p-3">
          {failed && (
            <div
              role="alert"
              className="mb-3 flex flex-wrap items-center justify-between gap-2 text-sm"
            >
              <span>Couldn’t refresh History.</span>
              <button
                type="button"
                className="min-h-11 rounded-lg px-3 font-medium hover:bg-fill/5 focus-visible:ring-2 focus-visible:ring-focus"
                onClick={retry}
              >
                Try again
              </button>
            </div>
          )}
          {history.length === 0 ? (
            failed ? null : pending ? (
              <p
                role="status"
                className="p-4 text-center text-sm text-secondary"
              >
                Loading History…
              </p>
            ) : (
              <div className="flex items-center justify-center h-full text-xs text-muted">
                No saved creations yet.
              </div>
            )
          ) : (
            <div className="flex flex-col gap-2">
              {history.map((entry, index) => {
                const restore = () => {
                  restoreFromHistory(entry.id);
                  setHistoryOpen(false);
                };
                const isDeletingThis = pendingDeleteIds.has(entry.id);
                return (
                  <div
                    key={entry.id}
                    className={classNames(
                      'group relative flex gap-3 p-2 rounded-lg cursor-pointer',
                      'bg-fill/5 hover:bg-fill/10 ring-1 ring-separator/70 hover:ring-separator/70',
                      'transition-all',
                      'focus-visible:outline-none focus-visible:ring-focus',
                    )}
                  >
                    <button
                      type="button"
                      disabled={isDeletingThis || isClearing}
                      onClick={restore}
                      className="flex min-w-0 flex-1 items-start gap-3 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                      aria-label={`Restore saved ${entry.mode} creation`}
                      aria-describedby={promptId + index}
                    >
                      <div className="flex-shrink-0 w-14 h-14 rounded-md overflow-hidden bg-panel">
                        {entry.outputImageIds[0] && (
                          <OptimizedImage
                            imageRef={{
                              imageId: entry.outputImageIds[0],
                              sessionId: 'generated',
                              mimeType: getImageOutputMimeType(entry.params),
                            }}
                            alt=""
                            useThumbnail
                            showControls={false}
                            enableFullscreen={false}
                            className="w-full h-full object-cover"
                          />
                        )}
                      </div>
                      <div className="flex-1 min-w-0 pr-9">
                        <div className="flex flex-wrap items-center gap-x-2 mb-1">
                          <span className="text-xs text-muted">
                            {entry.mode === 'edit' ? 'Edit' : 'Generate'}
                          </span>
                          <span className="text-xs text-muted">
                            · {entry.outputImageIds.length} image
                            {entry.outputImageIds.length !== 1 ? 's' : ''}
                          </span>
                        </div>
                        <div
                          id={promptId + index}
                          className="text-xs text-secondary line-clamp-2 leading-snug"
                        >
                          {(entry.imageContext?.originalPrompt ??
                            entry.prompt) ||
                            '(no prompt)'}
                        </div>
                      </div>
                    </button>
                    <button
                      type="button"
                      aria-label="Delete entry"
                      title="Delete saved creation"
                      onClick={() => {
                        if (
                          window.confirm(
                            'Delete this saved creation from history? Generated images are kept.',
                          )
                        )
                          void handleDelete(entry.id);
                      }}
                      disabled={isDeletingThis || isClearing}
                      className={classNames(
                        'absolute top-1 right-1 grid h-11 w-11 place-items-center rounded-md touch-manipulation',
                        'text-muted hover:text-primary hover:bg-error/10 opacity-100 touch-action-controls md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100',
                        'transition-all disabled:opacity-50',
                        'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
                      )}
                    >
                      <IconTrash size={14} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {history.length > 0 && (
          <div className="flex-shrink-0 border-t border-separator/70 px-3 py-2 pb-safe-bottom">
            {actionError && (
              <p
                role="alert"
                className="mb-2 rounded-md bg-error/10 px-2 py-2 text-xs text-primary"
              >
                {actionError}
              </p>
            )}
            {isConfirmingClear ? (
              <div className="rounded-lg bg-error/5 px-2 py-2 text-xs">
                <div className="font-medium text-primary">
                  Clear saved history?
                </div>
                <p className="mt-1 leading-relaxed text-muted">
                  Your current canvas stays unless you also choose to delete
                  generated images.
                </p>
                <label className="mt-2 flex min-h-11 cursor-pointer items-start gap-2 rounded-md px-1 py-1 text-secondary hover:bg-fill/5">
                  <input
                    type="checkbox"
                    checked={deleteAssetsWithHistory}
                    onChange={(event) =>
                      setDeleteAssetsWithHistory(event.target.checked)
                    }
                    className="mt-0.5 h-4 w-4 rounded border-separator/70 bg-control text-nvidia-green focus:ring-focus"
                  />
                  <span>
                    <span className="block font-medium">
                      Also delete generated images
                    </span>
                    <span className="block text-[0.75rem] text-muted">
                      This removes saved output assets, not downloaded copies.
                    </span>
                  </span>
                </label>
                <div className="mt-2 flex justify-end gap-2">
                  <button
                    type="button"
                    onClick={() => setIsConfirmingClear(false)}
                    disabled={isClearing}
                    className="min-h-11 rounded-lg px-3 text-xs font-medium text-secondary hover:bg-fill/5 disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={handleClearAll}
                    disabled={isClearing}
                    className="inline-flex min-h-11 items-center gap-1.5 rounded-lg bg-error/15 px-3 text-xs font-medium text-primary hover:bg-error/25 disabled:opacity-50"
                  >
                    <IconCheck size={15} />
                    {isClearing
                      ? 'Clearing…'
                      : deleteAssetsWithHistory
                      ? 'Clear and delete assets'
                      : 'Clear history'}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setIsConfirmingClear(true)}
                className={classNames(
                  'flex items-center gap-2 w-full px-2 py-2 text-xs',
                  'min-h-11',
                  'text-muted hover:text-primary rounded-md',
                  'hover:bg-error/5 transition-colors',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus',
                )}
              >
                <IconTrash size={14} />
                <span>Clear all history</span>
              </button>
            )}
          </div>
        )}
      </aside>
    </ModalSurface>
  );
}
