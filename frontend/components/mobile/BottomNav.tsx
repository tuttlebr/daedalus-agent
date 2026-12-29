'use client';

import React, { memo } from 'react';

import { viewOptions } from '@/components/layout/viewOptions';

import { APP_VIEWS, useUISettingsStore } from '@/state/uiSettingsStore';
import classNames from 'classnames';

/**
 * Mobile bottom navigation bar.
 * Peer top-level mobile destinations. Commands such as Menu and New Chat live
 * in the Chat toolbar instead of competing with navigation.
 * Frosted glass backdrop with safe area inset.
 */
export const BottomNav = memo(
  ({ keyboardOpen = false }: { keyboardOpen?: boolean }) => {
    const setShowChatbar = useUISettingsStore((s) => s.setShowChatbar);
    const activeView = useUISettingsStore((s) => s.activeView);
    const setActiveView = useUISettingsStore((s) => s.setActiveView);

    if (keyboardOpen) return null;

    return (
      <nav
        className="app-tab-bar relative z-40 flex-shrink-0 md:hidden"
        role="navigation"
        aria-label="Primary navigation"
      >
        <div className="app-bottom-nav app-chrome">
          {APP_VIEWS.map((view) => {
            const { Icon, label } = viewOptions[view];
            const active = activeView === view;
            return (
              <button
                key={view}
                type="button"
                onClick={() => {
                  setShowChatbar(false);
                  setActiveView(view);
                }}
                aria-label={label}
                aria-current={active ? 'page' : undefined}
                className={classNames(
                  'app-nav-item flex flex-col items-center justify-center gap-1',
                  'touch-manipulation transition-colors duration-150 motion-reduce:transition-none',
                  'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus',
                  !active && 'text-muted',
                )}
              >
                <Icon className="app-nav-icon" size={22} aria-hidden="true" />
                <span className="app-nav-label font-medium">{label}</span>
              </button>
            );
          })}
        </div>
      </nav>
    );
  },
);

BottomNav.displayName = 'BottomNav';
