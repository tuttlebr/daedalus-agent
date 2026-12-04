'use client';

import { useEffect, useState } from 'react';

import { useFileSave } from '@/hooks/useFileSave';

import { apiGet, apiPost, ApiError } from '@/utils/app/api';
import { procedureProposal } from '@/utils/app/procedureProposal';

import type { PersonalProcedure, ProcedureSource } from '@/types/procedure';

import { ModalSurface } from '@/components/surfaces/ModalSurface';

const action =
  'min-h-touch-min rounded-lg px-3 py-1 text-sm font-medium text-primary hover:bg-fill/[0.08] focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50';
const field =
  'mt-1 block w-full rounded-lg border border-separator bg-control p-2 text-sm';
const modal =
  'w-full max-w-lg overflow-y-auto rounded-2xl border border-separator bg-panel p-5 text-primary';
function errorText(error: unknown) {
  const detail =
    error instanceof ApiError
      ? (error.body as { error?: string })?.error
      : null;
  return detail || 'Could not save the change. Try again.';
}

export function ProcedureEditor({
  source,
  sourceLabel,
  correction,
  existing,
  onClose,
  onSaved,
}: {
  source: ProcedureSource;
  sourceLabel: string;
  correction: string;
  existing?: PersonalProcedure;
  onClose: () => void;
  onSaved: (rows: PersonalProcedure[]) => void;
}) {
  const [trigger, setTrigger] = useState(existing?.trigger ?? '');
  const [instruction, setInstruction] = useState(
    existing?.instruction ?? correction.slice(0, 1600),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const rows = await apiPost<object, PersonalProcedure[]>(
        '/api/procedures',
        {
          ...(existing
            ? {
                operation: 'edit',
                id: existing.id,
                revision: existing.revision,
              }
            : { operation: 'save', source }),
          trigger,
          instruction,
        },
      );
      onSaved(rows);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }
  return (
    <ModalSurface
      open
      aria-label={existing ? 'Edit procedure' : 'Save as procedure'}
      onClose={onClose}
      className={modal}
    >
      <form className="space-y-4" onSubmit={submit}>
        <h2 className="text-lg font-semibold">
          {existing ? 'Edit personal procedure' : 'Save as personal procedure'}
        </h2>
        <p className="text-sm text-muted">
          Only you · {sourceLabel} · Message {source.messageIndex + 1}
        </p>
        <label className="block text-sm">
          Use when my request contains
          <input
            className={field}
            required
            maxLength={120}
            placeholder="morning briefing"
            value={trigger}
            onChange={(e) => setTrigger(e.target.value)}
          />
          <span className="text-xs text-muted">
            Separate alternative phrases with commas.
          </span>
        </label>
        <label className="block text-sm">
          Instruction
          <textarea
            className={field}
            rows={4}
            required
            maxLength={1600}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
          />
        </label>
        {error && <p role="alert">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className={action} onClick={onClose}>
            Cancel
          </button>
          <button className={action} disabled={pending}>
            {pending ? 'Saving…' : 'Save procedure'}
          </button>
        </div>
      </form>
    </ModalSurface>
  );
}

function ProcedureList() {
  const [rows, setRows] = useState<PersonalProcedure[]>([]);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [editing, setEditing] = useState<PersonalProcedure | null>(null);
  const [proposal, setProposal] = useState<PersonalProcedure | null>(null);
  const [refresh, setRefresh] = useState(0);
  const { saveFile, fileSaveDialog } = useFileSave();
  useEffect(() => {
    let active = true;
    setLoading(true);
    apiGet<PersonalProcedure[]>('/api/procedures')
      .then((result) => {
        if (active) {
          setRows(result);
          setError('');
        }
      })
      .catch(() => {
        if (active) setError('Could not load personal procedures.');
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [refresh]);
  async function change(p: PersonalProcedure, operation: 'undo' | 'remove') {
    setPending(true);
    setError('');
    try {
      setRows(
        await apiPost<object, PersonalProcedure[]>('/api/procedures', {
          operation,
          id: p.id,
          revision: p.revision,
        }),
      );
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setPending(false);
    }
  }
  const observation = proposal ? procedureProposal(proposal) : null;
  return (
    <div className="space-y-2 pt-2">
      {error && (
        <p role="alert">
          {error}{' '}
          <button className={action} onClick={() => setRefresh((n) => n + 1)}>
            Refresh
          </button>
        </p>
      )}
      {loading ? (
        <p role="status">Loading…</p>
      ) : !rows.length && !error ? (
        <p className="text-sm text-muted">
          Choose “Save as procedure” on one of your chat messages.
        </p>
      ) : null}
      {rows.map((p) => (
        <article key={p.id} className="rounded-xl border border-separator p-3">
          <h3 className="font-medium">{p.trigger}</h3>
          <p className="whitespace-pre-wrap text-sm">{p.instruction}</p>
          <div className="flex flex-wrap gap-1">
            <button
              disabled={pending}
              className={action}
              onClick={() => setEditing(p)}
            >
              Edit
            </button>
            <button
              disabled={pending || (p.historyTruncated && !p.history.length)}
              className={action}
              onClick={() => void change(p, 'undo')}
            >
              {p.history.length || p.historyTruncated
                ? 'Undo edit'
                : 'Undo save'}
            </button>
            {(p.history.length > 0 || p.historyTruncated) && (
              <button
                disabled={pending}
                className={action}
                onClick={() => void change(p, 'remove')}
              >
                Remove
              </button>
            )}
            <button className={action} onClick={() => setProposal(p)}>
              Prepare shared proposal
            </button>
          </div>
        </article>
      ))}
      {editing && (
        <ProcedureEditor
          existing={editing}
          source={editing.source}
          sourceLabel={editing.sourceTitle}
          correction={editing.instruction}
          onClose={() => setEditing(null)}
          onSaved={(result) => {
            setRows(result);
            setEditing(null);
          }}
        />
      )}
      {proposal && observation && (
        <ModalSurface
          open
          aria-label="Shared skill proposal"
          className={modal}
          onClose={() => setProposal(null)}
        >
          <h2 className="text-lg font-semibold">Shared skill proposal</h2>
          <p className="my-2 text-sm">
            Review what the repository maintainer will receive. The downloaded
            file goes through skill capture, evaluation and review before a
            shared skill changes.
          </p>
          <pre className="max-h-60 overflow-auto whitespace-pre-wrap rounded-lg bg-control p-2 text-xs">
            {JSON.stringify(observation, null, 2)}
          </pre>
          <div className="mt-2 flex justify-end">
            <button className={action} onClick={() => setProposal(null)}>
              Close
            </button>
            <button
              className={action}
              onClick={() =>
                saveFile(
                  new Blob([JSON.stringify(observation, null, 2) + '\n'], {
                    type: 'application/json',
                  }),
                  'procedure-observation.json',
                )
              }
            >
              Download proposal
            </button>
          </div>
        </ModalSurface>
      )}
      {fileSaveDialog}
    </div>
  );
}

export function PersonalProcedures() {
  const [open, setOpen] = useState(false);
  return (
    <details
      className="rounded-xl border border-separator bg-panel p-4"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="cursor-pointer font-medium">
        Personal procedures
      </summary>
      {open && <ProcedureList />}
    </details>
  );
}
