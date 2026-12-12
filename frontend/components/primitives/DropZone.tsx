'use client';

import { IconUpload } from '@tabler/icons-react';
import React, { memo, useState, useCallback, useRef } from 'react';

import classNames from 'classnames';

export interface DropZoneProps {
  onDrop: (files: File[]) => void;
  disabled?: boolean;
  className?: string;
  children?: React.ReactNode;
}

export const DropZone = memo(
  ({ onDrop, disabled = false, className = '', children }: DropZoneProps) => {
    const [isDragging, setIsDragging] = useState(false);
    const dragCounter = useRef(0);

    const handleDragEnter = useCallback((e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounter.current++;
      if (e.dataTransfer.items?.length) setIsDragging(true);
    }, []);

    const handleDragLeave = useCallback((e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      dragCounter.current--;
      if (dragCounter.current === 0) setIsDragging(false);
    }, []);

    const handleDragOver = useCallback((e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
    }, []);

    const handleDrop = useCallback(
      (e: React.DragEvent) => {
        e.preventDefault();
        e.stopPropagation();
        setIsDragging(false);
        dragCounter.current = 0;
        if (disabled) return;

        const files = Array.from(e.dataTransfer.files);
        if (files.length) onDrop(files);
      },
      [disabled, onDrop],
    );

    return (
      <div
        onDragEnter={handleDragEnter}
        onDragLeave={handleDragLeave}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
        className={classNames('relative', className)}
      >
        {children}

        {/* Drag overlay */}
        {isDragging && !disabled && (
          <div className="pointer-events-none absolute inset-0 z-50 flex items-center justify-center gap-2 rounded-[inherit] border-2 border-dashed border-nvidia-green bg-app text-primary">
            <IconUpload size={20} aria-hidden="true" />
            <span className="text-sm font-medium">Drop files here</span>
          </div>
        )}
      </div>
    );
  },
);

DropZone.displayName = 'DropZone';
