'use client';

import { IconWifi, IconWifiOff } from '@tabler/icons-react';
import { memo, useState, useEffect } from 'react';

/** Reserve a row above the toolbar so status never obscures a command. */
export const OfflineIndicator = memo(() => {
  const [isOffline, setIsOffline] = useState(false);
  const [showReconnected, setShowReconnected] = useState(false);

  useEffect(() => {
    let timeout: ReturnType<typeof setTimeout>;
    const goOffline = () => setIsOffline(true);
    const goOnline = () => {
      clearTimeout(timeout);
      setIsOffline(false);
      setShowReconnected(true);
      timeout = setTimeout(() => setShowReconnected(false), 3000);
    };

    // Check initial state
    if (!navigator.onLine) setIsOffline(true);

    window.addEventListener('offline', goOffline);
    window.addEventListener('online', goOnline);
    return () => {
      clearTimeout(timeout);
      window.removeEventListener('offline', goOffline);
      window.removeEventListener('online', goOnline);
    };
  }, []);

  if (!isOffline && !showReconnected) return null;

  return (
    <div
      role="status"
      aria-live="polite"
      className="app-network-status flex flex-none items-center justify-center gap-2 bg-panel px-4 py-1.5 text-sm font-medium text-primary"
    >
      {isOffline ? (
        <>
          <IconWifiOff size={16} aria-hidden="true" />
          <span>You are offline</span>
        </>
      ) : (
        <>
          <IconWifi size={16} aria-hidden="true" />
          <span>Back online</span>
        </>
      )}
    </div>
  );
});

OfflineIndicator.displayName = 'OfflineIndicator';
