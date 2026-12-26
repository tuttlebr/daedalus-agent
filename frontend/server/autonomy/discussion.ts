import { areaLabels, shortText } from '@/utils/app/autonomyPresentation';
import { withConversationRevision } from '@/utils/app/conversationRevision';

import type { Conversation } from '@/types/chat';

import { publicResult } from './results';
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
  const result = publicResult(run.outcome, action, run);
  const { summary, evidence } = result;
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
            ...result,
            title,
            responsibility: run.responsibility,
            completedAt: run.completedAt,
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
