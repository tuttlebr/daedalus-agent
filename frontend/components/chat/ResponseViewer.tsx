'use client';

import {
  IconCheck,
  IconCopy,
  IconFileText,
  IconMinimize,
} from '@tabler/icons-react';
import { useState, type ComponentProps } from 'react';

import { ToolbarSlotProvider } from '@/components/layout/ToolbarSlot';
import { IconButton } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces';

import { ResponseDocument } from './ResponseDocument';

import classNames from 'classnames';

type ViewerProps = Pick<
  ComponentProps<typeof ResponseDocument>,
  'document' | 'messageIndex' | 'messageId' | 'className' | 'remarkPlugins'
> & {
  open: boolean;
  onClose: () => void;
  onCopy: () => void;
  copied: boolean;
};

// The HTML preview moves its controls into the same toolbar as the close button.
export function ResponseViewer({
  open,
  onClose,
  onCopy,
  copied,
  document: responseDocument,
  messageIndex,
  messageId,
  className,
  remarkPlugins,
}: ViewerProps) {
  const [viewerToolbar, setViewerToolbar] = useState<HTMLElement | null>(null);
  return (
    <ModalSurface
      open={open}
      onClose={onClose}
      position="fullscreen"
      aria-label="Response document"
      className="flex h-full w-full flex-col bg-dark-bg-primary"
      backdropClassName="bg-dark-bg-primary/95"
    >
      <div
        data-kind={responseDocument.kind}
        className="document-viewer-toolbar relative z-10 flex flex-shrink-0 items-center"
      >
        <div className="flex min-w-0 flex-1 items-center gap-2 pl-2 text-sm font-medium text-dark-text-primary">
          <IconFileText size={16} className="flex-shrink-0 text-nvidia-green" />
          <span className="truncate">
            {responseDocument.kind === 'html'
              ? 'HTML Document'
              : 'Document View'}
          </span>
        </div>
        <div ref={setViewerToolbar} className="contents" />
        {responseDocument.kind !== 'html' && (
          <IconButton
            icon={copied ? <IconCheck /> : <IconCopy />}
            aria-label="Copy content"
            variant="ghost"
            className="app-chrome app-toolbar-button"
            onClick={onCopy}
          />
        )}
        <IconButton
          icon={<IconMinimize />}
          aria-label="Close fullscreen"
          variant="ghost"
          className="app-chrome app-toolbar-button"
          onClick={onClose}
        />
      </div>

      <ToolbarSlotProvider value={viewerToolbar}>
        <div
          className={classNames(
            'min-h-0 flex-1',
            responseDocument.kind === 'html'
              ? 'document-viewer-body'
              : 'safe-bottom overflow-y-auto px-4 py-5 md:px-12 md:py-6 lg:px-24',
          )}
        >
          <div
            className={classNames(
              responseDocument.kind === 'html'
                ? 'h-full min-h-0 w-full'
                : 'mx-auto max-w-4xl',
            )}
          >
            <ResponseDocument
              document={responseDocument}
              messageIndex={messageIndex}
              messageId={messageId}
              className={className}
              remarkPlugins={remarkPlugins}
              fullscreen
            />
          </div>
        </div>
      </ToolbarSlotProvider>
    </ModalSurface>
  );
}
