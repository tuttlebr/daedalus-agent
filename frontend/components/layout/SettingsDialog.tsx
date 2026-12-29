'use client';

import {
  IconChevronDown,
  IconChevronLeft,
  IconChevronRight,
  IconX,
} from '@tabler/icons-react';
import { useState } from 'react';

import { useIsMobile } from '@/hooks/useMediaQuery';

import { ConnectionsView } from '@/components/connections';
import { MemoryCenter } from '@/components/memory';
import { ClearMemory } from '@/components/memory/ClearMemory';
import { IconButton } from '@/components/primitives';
import { ModalSurface } from '@/components/surfaces';

import { AppearanceSettings } from './AppearanceSettings';

import { useUISettingsStore } from '@/state/uiSettingsStore';
import classNames from 'classnames';

const titles = {
  general: 'Settings',
  memory: 'Memory Center',
  connections: 'Connections',
};

export type SettingsPage = keyof typeof titles;

interface SettingsDialogProps {
  page: SettingsPage;
  onChange: (page: SettingsPage | null) => void;
}

export function SettingsDialog({ page, onChange }: SettingsDialogProps) {
  const [clearing, setClearing] = useState(false);
  const isMobile = useIsMobile();
  const fullscreen = page !== 'general' && isMobile;
  const close = () => {
    if (!clearing) onChange(null);
  };
  const goToChat = () => {
    const store = useUISettingsStore.getState();
    store.setActiveView('chat');
    if (isMobile) store.setShowChatbar(false);
    close();
  };

  return (
    <ModalSurface
      key={page}
      open
      onClose={close}
      aria-label={titles[page]}
      position={fullscreen ? 'fullscreen' : 'center'}
      className={classNames(
        'flex w-full flex-col',
        page === 'general' && 'max-w-md',
        page !== 'general' && !fullscreen && 'h-[85dvh] max-w-4xl',
        fullscreen && 'pb-[var(--safe-area-inset-bottom)]',
      )}
    >
      <header className="flex shrink-0 items-center justify-between gap-2 px-[min(1rem,16px)] pt-3 [overflow-wrap:anywhere]">
        {page === 'general' ? (
          <h2 className="pl-1 text-[min(1.125rem,9vw)] font-semibold text-primary">
            Settings
          </h2>
        ) : (
          <button
            type="button"
            aria-label="Back to Settings"
            className="flex min-h-11 min-w-0 items-center gap-1 rounded-lg text-sm font-medium text-primary hover:bg-fill/[0.06] focus-visible:ring-2 focus-visible:ring-focus"
            onClick={() => onChange('general')}
          >
            <IconChevronLeft size={18} aria-hidden="true" />
            Settings
          </button>
        )}
        <IconButton
          icon={<IconX />}
          className="max-h-[44px] max-w-[44px] shrink-0"
          aria-label="Close settings"
          variant="ghost"
          disabled={clearing}
          onClick={close}
        />
      </header>
      {page === 'general' && (
        <div className="min-h-0 divide-y divide-separator/50 overflow-y-auto overscroll-contain px-[min(1.25rem,20px)] pb-3 [overflow-wrap:anywhere]">
          <div className="pb-3 pt-2">
            <AppearanceSettings />
          </div>
          <ClearMemory pending={clearing} onBusy={setClearing} />
          <details className="group pt-1">
            <summary className="flex min-h-11 cursor-pointer list-none items-center justify-between gap-2 rounded-lg text-sm font-medium text-primary focus-visible:ring-2 focus-visible:ring-focus [&::-webkit-details-marker]:hidden">
              Advanced
              <IconChevronDown
                size={16}
                aria-hidden="true"
                className="text-muted group-open:rotate-180"
              />
            </summary>
            {(['memory', 'connections'] as const).map((destination) => (
              <button
                key={destination}
                type="button"
                disabled={clearing}
                onClick={() => onChange(destination)}
                className="flex min-h-11 w-full items-center justify-between gap-2 rounded-lg px-2 text-left text-sm text-primary hover:bg-fill/[0.06] focus-visible:ring-2 focus-visible:ring-focus"
              >
                {titles[destination]}
                <IconChevronRight
                  size={16}
                  aria-hidden="true"
                  className="shrink-0 text-muted"
                />
              </button>
            ))}
          </details>
        </div>
      )}
      {page === 'memory' && <MemoryCenter />}
      {page === 'connections' && <ConnectionsView onChat={goToChat} />}
    </ModalSurface>
  );
}
