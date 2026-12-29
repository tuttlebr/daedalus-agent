'use client';

import { IconTrash } from '@tabler/icons-react';
import { useState } from 'react';

import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import { Button } from '@/components/primitives';

const CLEAR_CONFIRMATION = 'DELETE ALL MY MEMORIES';

export function ClearMemory({
  pending,
  onBusy,
}: {
  pending: boolean;
  onBusy: (busy: boolean) => void;
}) {
  const [confirmation, setConfirmation] = useState<string | null>(null);
  const [status, setStatus] = useState<'idle' | 'cleared' | 'error'>('idle');

  const clearAll = async () => {
    if (confirmation !== CLEAR_CONFIRMATION || pending) return;
    onBusy(true);
    setStatus('idle');
    try {
      const response = await fetchWithTimeout(
        '/api/memory/memories/clear',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ confirmation }),
        },
        // Allow the authenticated proxy to report its own 30-second timeout.
        35_000,
      );
      const result = await response.json();
      if (!response.ok || result?.status !== 'cleared') {
        setStatus('error');
        return;
      }
      setConfirmation(null);
      setStatus('cleared');
    } catch {
      setStatus('error');
    } finally {
      onBusy(false);
    }
  };

  return (
    <section aria-labelledby="memory-settings" className="space-y-3 py-4">
      <div className="space-y-1">
        <h3 id="memory-settings" className="text-xs font-medium text-muted">
          Memory
        </h3>
        <p className="text-sm text-secondary">
          Clearing memory permanently deletes your saved facts and sources. Your
          chat history stays intact.
        </p>
      </div>
      {confirmation === null ? (
        <Button
          variant="danger"
          size="sm"
          leftIcon={<IconTrash size={16} aria-hidden="true" />}
          onClick={() => {
            setStatus('idle');
            setConfirmation('');
          }}
        >
          Clear all memory
        </Button>
      ) : (
        <div className="space-y-2">
          <label
            htmlFor="clear-memory-confirmation"
            className="block text-sm text-secondary"
          >
            Type{' '}
            <span className="select-all font-mono text-primary">
              {CLEAR_CONFIRMATION}
            </span>{' '}
            to continue.
          </label>
          <input
            autoFocus
            id="clear-memory-confirmation"
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="characters"
            spellCheck={false}
            value={confirmation}
            disabled={pending}
            onChange={(event) => setConfirmation(event.target.value)}
            className="min-h-touch-min w-full min-w-0 rounded-lg border border-destructive bg-fill/5 px-3 text-primary focus-visible:ring-2 focus-visible:ring-focus"
          />
          <div className="flex flex-wrap gap-2">
            <Button
              variant="danger"
              size="sm"
              disabled={confirmation !== CLEAR_CONFIRMATION}
              isLoading={pending}
              onClick={() => void clearAll()}
            >
              {pending ? 'Clearing…' : 'Confirm clear'}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => {
                setConfirmation(null);
                setStatus('idle');
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
      {status === 'error' && (
        <p role="alert" className="text-sm text-primary">
          Could not confirm that your memory was cleared. Please try again.
        </p>
      )}
      {status === 'cleared' && (
        <p role="status" className="text-sm text-primary">
          All memories were cleared.
        </p>
      )}
    </section>
  );
}
