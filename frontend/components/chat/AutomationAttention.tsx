'use client';

import { IconAlertCircle, IconArrowUpRight } from '@tabler/icons-react';
import { memo, useEffect, useState } from 'react';

import { getWebSocketManager } from '@/services/websocket';

import { useUISettingsStore } from '@/state';

export const AutomationAttention = memo(function AutomationAttention() {
  const [{ count, changes }, setCounts] = useState({ count: 0, changes: 0 });

  useEffect(() => {
    let current: AbortController | undefined;
    let timer: number | undefined;
    async function refresh() {
      window.clearTimeout(timer);
      current?.abort();
      if (document.visibilityState !== 'visible') {
        setCounts({ count: 0, changes: 0 });
        return;
      }
      current = new AbortController();
      const { signal } = current;
      try {
        const response = await fetch('/api/autonomy/attention', {
          cache: 'no-store',
          signal,
        });
        const value = response.ok ? await response.json() : {};
        const validCount = (n: number) =>
          Number.isSafeInteger(n) && n > 0 ? n : 0;
        if (!signal.aborted)
          setCounts({
            count: validCount(value.count),
            changes: validCount(value.changes),
          });
      } catch {
        if (!signal.aborted) setCounts({ count: 0, changes: 0 });
      }
    }

    // Socket events only invalidate the count. Read it under the current session.
    const socket = getWebSocketManager();
    const invalidate = () => {
      if (document.visibilityState !== 'visible') return;
      window.clearTimeout(timer);
      timer = window.setTimeout(refresh, 250);
    };
    const unsubscribe = socket.on('autonomy_status', invalidate);
    const unsubscribeConnect = socket.on('connected', invalidate);
    void refresh();
    document.addEventListener('visibilitychange', refresh);
    return () => {
      unsubscribe();
      unsubscribeConnect();
      document.removeEventListener('visibilitychange', refresh);
      window.clearTimeout(timer);
      current?.abort();
    };
  }, []);

  if (!count && !changes) return null;
  const notices = [];
  if (count)
    notices.push(
      count === 1
        ? '1 automation needs verification'
        : `${count} automations need verification`,
    );
  if (changes)
    notices.push(
      changes === 1
        ? '1 automation result changed'
        : `${changes} automation results changed`,
    );
  return (
    <div className="chat-content-rail pt-2">
      <div className="flex flex-wrap items-center justify-between gap-x-2 rounded-xl border border-separator bg-panel px-3 text-sm text-primary">
        <span role="status" className="inline-flex items-center gap-2 py-1">
          <IconAlertCircle size={16} aria-hidden className="shrink-0" />
          {notices.join(' · ')}
        </span>
        <button
          type="button"
          className="inline-flex min-h-touch-min items-center gap-1 rounded-lg text-xs font-medium hover:underline focus-visible:ring-2 focus-visible:ring-focus"
          onClick={() => {
            const settings = useUISettingsStore.getState();
            settings.setAutonomyArea('automations');
            settings.setActiveView('autonomy');
          }}
        >
          Review in Autonomy <IconArrowUpRight size={14} aria-hidden />
        </button>
      </div>
    </div>
  );
});
