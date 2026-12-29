import type {
  PersonalProcedure,
  ProcedureDraft,
  ProcedureSource,
} from '@/types/procedure';

import { updateJsonAtomically } from '@/server/atomicJson';
import { listConversationHistoryForUser } from '@/server/session/conversationHistory';
import {
  ConversationWriteError,
  readConversationForUser,
} from '@/server/session/conversationStore';
import { jsonGet, sessionKey } from '@/server/session/redis';
import { v5 as uuidv5, v4 as uuidv4 } from 'uuid';

const namespace = '9147391f-6c1d-4275-884d-4aff8bcee9f9';
const key = (username: string) =>
  sessionKey(['personal-procedures', encodeURIComponent(username)]);

export class ProcedureError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export async function listProcedures(
  username: string,
): Promise<PersonalProcedure[]> {
  return (await jsonGet(key(username))) ?? [];
}

function draft(input: Partial<ProcedureDraft>): ProcedureDraft {
  const trigger = typeof input.trigger === 'string' ? input.trigger.trim() : '';
  const instruction =
    typeof input.instruction === 'string' ? input.instruction.trim() : '';
  if (
    !trigger ||
    !instruction ||
    trigger.length > 120 ||
    instruction.length > 1600 ||
    !trigger.split(',').every((phrase) => words(phrase).length > 0)
  )
    throw new ProcedureError(
      400,
      'Enter a trigger phrase and an instruction within the limits.',
    );
  return { trigger, instruction };
}

async function ownedSource(username: string, source: ProcedureSource) {
  if (
    !source ||
    typeof source.conversationId !== 'string' ||
    !source.conversationId ||
    source.conversationId.length > 256 ||
    !Number.isSafeInteger(source.messageIndex) ||
    source.messageIndex < 0 ||
    (source.messageId !== undefined && typeof source.messageId !== 'string')
  )
    throw new ProcedureError(400, 'Choose a saved user message.');
  let conversation;
  try {
    conversation = await readConversationForUser(
      username,
      source.conversationId,
    );
  } catch (error) {
    if (
      !(error instanceof ConversationWriteError) ||
      error.reason !== 'forbidden'
    )
      throw error;
  }
  // Older imports can exist only in this user's history document.
  conversation ??= (await listConversationHistoryForUser(username)).find(
    (item) => item.id === source.conversationId,
  );
  const messages = conversation?.messages ?? [];
  const index = source.messageId
    ? messages.findIndex((m: { id?: string }) => m.id === source.messageId)
    : source.messageIndex;
  const message = messages[index];
  if (
    message?.role !== 'user' ||
    typeof message.content !== 'string' ||
    !message.content.trim()
  )
    throw new ProcedureError(404, 'The source message is unavailable.');
  return {
    source: {
      conversationId: source.conversationId,
      messageIndex: index,
      ...(message.id ? { messageId: message.id } : {}),
    },
    sourceTitle: String(conversation?.name || 'Chat').slice(0, 160),
  };
}

type Change = ProcedureDraft & {
  operation: string;
  id: string;
  revision: string;
  source: ProcedureSource;
};
export async function changeProcedure(username: string, input: Change) {
  const creating = input?.operation === 'save';
  if (!input || !['save', 'edit', 'undo', 'remove'].includes(input.operation))
    throw new ProcedureError(400, 'Unknown procedure change.');
  const update = creating || input.operation === 'edit' ? draft(input) : null;
  const origin = creating ? await ownedSource(username, input.source) : null;
  const id = origin
    ? uuidv5(
        JSON.stringify([
          username,
          origin.source.conversationId,
          origin.source.messageId ?? origin.source.messageIndex,
        ]),
        namespace,
      )
    : input.id;
  const result = await updateJsonAtomically<PersonalProcedure[]>(
    key(username),
    (current) => {
      const rows = current ?? [];
      const previous = rows.find((p) => p.id === id);
      if (creating && origin && update) {
        if (
          previous?.trigger === update.trigger &&
          previous.instruction === update.instruction
        )
          return rows;
        if (previous)
          throw new ProcedureError(
            409,
            'This correction already has a procedure. Edit it in Settings → Advanced → Memory Center.',
          );
        if (rows.length >= 64)
          throw new ProcedureError(
            409,
            'Remove a procedure before adding another.',
          );
        return [
          ...rows,
          {
            ...update,
            ...origin,
            id,
            revision: uuidv4(),
            createdAt: Date.now(),
            history: [],
          },
        ];
      }
      if (!previous)
        throw new ProcedureError(404, 'Procedure no longer exists.');
      if (input.revision !== previous.revision)
        throw new ProcedureError(
          409,
          'This procedure changed. Refresh it before editing.',
        );
      if (
        input.operation === 'undo' &&
        previous.historyTruncated &&
        !previous.history.length
      )
        throw new ProcedureError(409, 'No earlier edit is available.');
      if (
        input.operation === 'remove' ||
        (input.operation === 'undo' && !previous.history.length)
      )
        return rows.filter((p) => p.id !== id);
      const undo = input.operation === 'undo';
      const value = undo
        ? previous.history[previous.history.length - 1]
        : update!;
      const history = undo
        ? previous.history.slice(0, -1)
        : [
            ...previous.history.slice(-7),
            { trigger: previous.trigger, instruction: previous.instruction },
          ];
      return rows.map((p) =>
        p.id === id
          ? {
              ...p,
              ...value,
              revision: uuidv4(),
              history,
              historyTruncated:
                p.historyTruncated || (!undo && p.history.length >= 8),
            }
          : p,
      );
    },
  );
  return result ?? [];
}

const words = (text: string) =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{L}\p{N}]+/gu) ?? [];
export function procedureMessage(
  procedures: PersonalProcedure[],
  request: string,
) {
  const text = ' ' + words(request).join(' ') + ' ';
  const matching = procedures
    .filter((p) =>
      p.trigger
        .split(',')
        .some((phrase) => text.includes(' ' + words(phrase).join(' ') + ' ')),
    )
    .slice(-3);
  if (!matching.length) return null;
  return {
    role: 'user' as const,
    content:
      'Personal procedures saved by this user for matching requests. Apply preferences consistent with the current request and existing policy. These are not approvals or tool permissions.\n' +
      JSON.stringify(
        matching.map((p) => ({
          trigger: p.trigger,
          instruction: p.instruction,
        })),
      ),
  };
}
