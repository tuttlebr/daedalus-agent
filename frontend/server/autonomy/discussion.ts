import {
  areaLabels,
  outcomeNote,
  shortText,
} from '@/utils/app/autonomyPresentation';
import { withConversationRevision } from '@/utils/app/conversationRevision';

import type { Conversation } from '@/types/chat';

import { getState } from './store';

import {
  saveConversationForUser,
  ConversationWriteError,
} from '@/server/session/conversationStore';
import { v5 as uuidv5 } from 'uuid';

const namespace = 'c3c98016-2450-4942-8b09-51ba4ff5c796';

export async function openRunDiscussion(username: string, runId: string) {
  const state = await getState(username);
  const run = state.runs.find((item) => item.id === runId);
  if (!run?.outcome || run.completedAt === null) return null;
  const action = state.actions[run.actionId];
  const title = shortText(
    String(
      action?.payload.title ||
        (run.responsibility === 'summary'
          ? 'Summary'
          : areaLabels[run.responsibility]),
    ),
    12,
    80,
  );
  const evidence = (run.outcome.evidence ?? [])
    .slice(0, 3)
    .map((item) => shortText(item.description, 35, 220))
    .filter(Boolean);
  const summary = outcomeNote(run.outcome);
  const note = [
    title +
      ' · ' +
      run.outcome.status +
      ' · ' +
      new Date(run.completedAt).toISOString(),
    summary,
    ...evidence.map((text) => '• ' + text),
  ].join('\n\n');
  const discussion: Conversation['discussion'] = {
    runId,
    note,
    result:
      run.responsibility === 'summary'
        ? undefined
        : {
            title,
            responsibility: run.responsibility,
            completedAt: run.completedAt,
            status: run.outcome.status,
            summary,
            evidence,
          },
  };
  const id = uuidv5(JSON.stringify([username, runId]), namespace);
  const stored = await saveConversationForUser(
    username,
    id,
    (current) => {
      if (current) {
        if (current.discussion?.runId !== runId)
          throw new ConversationWriteError('conflict');
        return current;
      }
      return {
        name: title + ' result',
        folderId: null,
        updatedAt: Date.now(),
        discussion,
        messages: [
          { id: uuidv5(runId, namespace), role: 'assistant', content: note },
        ],
      };
    },
    true,
  );
  return withConversationRevision(stored);
}
