'use client';

import { useRef, useState } from 'react';

import { Button } from '@/components/primitives';
import { GlassCard } from '@/components/surfaces';

interface Profile {
  mode: 'append' | 'replace';
  profile_version?: string;
  entries: { label: string; memory: string }[];
}

// Only prepare a local preview. The runtime owns validation, retention and identity.
function preview(text: string): Profile | null {
  const data = JSON.parse(text);
  if (!Array.isArray(data?.entries) || !data.entries.length) return null;
  const { mode = 'append', profile_version, entries } = data;
  if (mode !== 'append' && mode !== 'replace') return null;
  const labels = new Set<string>();
  for (const entry of entries) {
    if (
      typeof entry?.label !== 'string' ||
      !entry.label.trim() ||
      typeof entry.memory !== 'string' ||
      !entry.memory.trim() ||
      labels.has(entry.label.trim())
    )
      return null;
    labels.add(entry.label.trim());
  }
  return { mode, profile_version, entries };
}

export function ProfileImport({
  disabled,
  importing,
  onBusy,
  onImported,
}: {
  disabled: boolean;
  importing: boolean;
  onBusy: (value: boolean) => void;
  onImported: () => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const pending = useRef(false);
  const [reading, setReading] = useState(false);
  const [profile, setProfile] = useState<Profile | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const replace = profile?.mode === 'replace';

  async function read(file: File) {
    setError('');
    setNotice('');
    setConfirmed(false);
    if (file.size > 1024 * 1024) {
      setError('Choose a profile file of 1 MB or less.');
      return;
    }
    setReading(true);
    try {
      const value = preview(await file.text());
      if (!value) throw new Error();
      setProfile(value);
    } catch {
      setError(
        'Choose a JSON profile with an entries list. Each entry needs a unique label and memory text.',
      );
    } finally {
      setReading(false);
    }
  }

  async function submit() {
    if (!profile || disabled || pending.current || (replace && !confirmed))
      return;
    pending.current = true;
    onBusy(true);
    try {
      const response = await fetch('/api/profile/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(profile),
      });
      if (response.status === 422 || response.status === 413) {
        setError(
          'The profile was rejected. Check the entry format and file size, then choose the corrected file.',
        );
        return;
      }
      const result = await response.json();
      const count = profile.entries.length;
      if (
        response.status !== (replace ? 200 : 202) ||
        result?.status !== (replace ? 'success' : 'accepted') ||
        result.imported !== count ||
        result.queued !== (replace ? 0 : count)
      )
        throw new Error();
      setNotice(
        replace
          ? 'Profile import completed.'
          : count === 1
          ? '1 profile entry queued for processing.'
          : `${count} profile entries queued for processing.`,
      );
      onImported();
    } catch {
      // The server may have saved the entries before the connection failed.
      setError(
        'Could not confirm the import. Check Memory before trying again.',
      );
    } finally {
      setProfile(null);
      onBusy(false);
      pending.current = false;
    }
  }

  return (
    <GlassCard variant="subtle" className="space-y-3 text-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="font-medium text-primary">Profile preferences</h2>
        <input
          type="file"
          hidden
          ref={picker}
          accept=".json,application/json"
          aria-label="Profile file"
          onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = '';
            if (file) void read(file);
          }}
        />
        {!profile && (
          <Button
            variant="secondary"
            size="sm"
            disabled={disabled || reading}
            onClick={() => picker.current?.click()}
          >
            {reading ? 'Reading file…' : 'Import profile JSON'}
          </Button>
        )}
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {notice && <p role="status">{notice}</p>}
      {profile && (
        <div role="group" aria-label="Review profile" className="space-y-3">
          <p className="text-secondary" role="status">
            {profile.entries.length === 1
              ? '1 entry'
              : `${profile.entries.length} entries`}
            {replace
              ? ' will replace your previous profile imports.'
              : ' will be added to memory. Matching labels may update existing entries.'}
          </p>
          <ul
            tabIndex={0}
            aria-label="Profile entries"
            className="max-h-48 space-y-2 overflow-y-auto break-words rounded-xl bg-control p-3"
          >
            {profile.entries.map((entry) => (
              <li key={entry.label}>
                <strong>{entry.label}</strong>
                <p className="whitespace-pre-wrap text-secondary">
                  {entry.memory}
                </p>
              </li>
            ))}
          </ul>
          {replace && (
            <label className="flex items-start gap-2">
              <input
                type="checkbox"
                className="mt-1"
                checked={confirmed}
                disabled={importing}
                onChange={(event) => setConfirmed(event.target.checked)}
              />
              Remove previous profile imports, including entries missing from
              this file.
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            <Button
              size="sm"
              variant={replace ? 'danger' : 'primary'}
              disabled={disabled || importing || (replace && !confirmed)}
              onClick={() => void submit()}
            >
              {importing
                ? 'Importing…'
                : replace
                ? 'Replace profile'
                : 'Add to memory'}
            </Button>
            <Button
              variant="secondary"
              size="sm"
              disabled={importing}
              onClick={() => setProfile(null)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </GlassCard>
  );
}
