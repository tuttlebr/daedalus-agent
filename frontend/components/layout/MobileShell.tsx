'use client';

import React, { memo } from 'react';

import { useIsMobile } from '@/hooks/useMediaQuery';

import { OfflineIndicator } from '@/components/pwa/OfflineIndicator';
import { GlassOverlay } from '@/components/surfaces';
import { MaterialDither } from '@/components/surfaces/MaterialDither';

import { useUISettingsStore } from '@/state';
import classNames from 'classnames';

export interface MobileShellProps {
  sidebar: React.ReactNode;
  bottomNav: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}

/**
 * Mobile layout: main content + bottom nav + overlay sidebar.
 * Sidebar slides in from left when showChatbar is true.
 */
export const MobileShell = memo(
  ({ sidebar, bottomNav, children, className = '' }: MobileShellProps) => {
    const isMobile = useIsMobile();
    const showChatbar = useUISettingsStore((s) => s.showChatbar);
    const setShowChatbar = useUISettingsStore((s) => s.setShowChatbar);

    return (
      <div
        className={classNames(
          'app-shell relative flex h-full min-h-0 flex-col',
          className,
        )}
      >
        <MaterialDither kind="wash" />
        {/* Main content */}
        <div className="app-shell-content app-safe-x flex min-h-0 flex-1 flex-col overflow-hidden">
          <OfflineIndicator />
          {children}
        </div>

        {/* Bottom navigation */}
        {bottomNav}

        {/* Sidebar overlay */}
        <GlassOverlay
          open={isMobile && showChatbar}
          onClose={() => setShowChatbar(false)}
          position="left"
          className="app-sidebar-wrapper"
          aria-label="Navigation menu"
        >
          <div className="h-full min-h-0 w-[min(22rem,calc(100vw-2rem))]">
            {sidebar}
          </div>
        </GlassOverlay>
      </div>
    );
  },
);

MobileShell.displayName = 'MobileShell';
