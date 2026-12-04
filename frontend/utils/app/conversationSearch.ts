import type { Conversation } from '@/types/chat';

export interface MessageMatch {
  index: number;
  messageId?: string;
  excerpt: string;
}

/** Search only the signed-in user's loaded history. Keep at most one row per chat. */
export function searchConversations(
  conversations: Conversation[],
  term: string,
) {
  const query = term.trim();
  const literal = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = query ? new RegExp(literal, 'iu') : null;
  const rows: { conversation: Conversation; match?: MessageMatch }[] = [];
  for (const conversation of conversations) {
    let match: MessageMatch | undefined;
    if (pattern) {
      const messages = conversation.messages ?? [];
      for (let i = messages.length - 1; i >= 0; i--) {
        const message = messages[i];
        if (!message) continue;
        const { content, id } = message;
        if (typeof content !== 'string') continue;
        const hit = pattern.exec(content);
        if (!hit) continue;
        const start = Math.max(0, hit.index - 36);
        const end = Math.min(
          content.length,
          Math.max(start + 110, hit.index + Math.min(query.length, 110)),
        );
        match = {
          index: i,
          messageId: id,
          excerpt:
            (start ? '…' : '') +
            content.slice(start, end).trim() +
            (end < content.length ? '…' : ''),
        };
        break;
      }
      if (!match && !pattern.test(conversation.name)) continue;
    }
    rows.push({ conversation, match });
  }
  return rows.sort(
    (a, b) => (b.conversation.updatedAt ?? 0) - (a.conversation.updatedAt ?? 0),
  );
}
