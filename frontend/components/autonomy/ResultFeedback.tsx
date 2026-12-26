'use client';

import { useRef, useState } from 'react';

import { feedbackCommentLimit } from '@/utils/app/autonomyPresentation';

import type { RunFeedback } from '@/types/autonomy';

import { buttonClass } from './AutonomyJson';

export function ResultFeedback({
  feedback,
  busy,
  saving,
  save,
}: {
  feedback?: RunFeedback;
  busy: boolean;
  saving: boolean;
  save: (value: RunFeedback | null) => Promise<boolean>;
}) {
  const toggle = useRef<HTMLButtonElement>(null);
  const [editing, setEditing] = useState(false);
  const [rating, setRating] = useState<RunFeedback['rating']>();
  const [comment, setComment] = useState('');

  function close() {
    setEditing(false);
    toggle.current?.focus();
  }
  async function submit(value: RunFeedback | null) {
    if (await save(value)) close();
  }

  return (
    <>
      <button
        ref={toggle}
        type="button"
        className={buttonClass}
        aria-expanded={editing}
        disabled={busy}
        onClick={() => {
          setRating(feedback?.rating);
          setComment(feedback?.comment ?? '');
          setEditing(!editing);
        }}
      >
        {feedback ? 'Edit feedback' : 'Give feedback'}
      </button>
      {editing && (
        <form
          className="w-full space-y-2 text-sm"
          onSubmit={(event) => {
            event.preventDefault();
            if (rating) void submit({ rating, comment });
          }}
        >
          <fieldset disabled={busy} className="space-y-2">
            <legend className="font-medium">How was this result?</legend>
            <div className="flex flex-wrap gap-4">
              {(['helpful', 'needs_work'] as const).map((option) => (
                <label
                  key={option}
                  className="flex min-h-touch-min items-center gap-2"
                >
                  <input
                    type="radio"
                    name="rating"
                    value={option}
                    required
                    checked={rating === option}
                    onChange={() => setRating(option)}
                  />
                  {option === 'helpful' ? 'Helpful' : 'Needs work'}
                </label>
              ))}
            </div>
            <label className="block">
              Comment (optional)
              <textarea
                className="mt-1 block w-full rounded-xl border border-separator bg-panel p-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
                rows={2}
                maxLength={feedbackCommentLimit}
                value={comment}
                onChange={(event) => setComment(event.target.value)}
              />
            </label>
            <p className="text-dark-text-secondary">
              Future checks of this task send your feedback to the model. Leave
              out secrets. Permissions and holds stay unchanged.
            </p>
            <div className="flex flex-wrap gap-2">
              <button
                type="submit"
                className={buttonClass}
                aria-busy={saving}
                disabled={!rating}
              >
                {saving ? 'Saving…' : 'Save feedback'}
              </button>
              <button type="button" className={buttonClass} onClick={close}>
                Cancel
              </button>
              {feedback && (
                <button
                  type="button"
                  className={buttonClass}
                  onClick={() => void submit(null)}
                >
                  Clear feedback
                </button>
              )}
            </div>
          </fieldset>
        </form>
      )}
    </>
  );
}
