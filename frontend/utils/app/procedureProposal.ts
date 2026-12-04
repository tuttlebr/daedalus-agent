import type { PersonalProcedure } from '@/types/procedure';

/** Observation input accepted by tools/skill-capture/capture.py add --kind learning. */
export function procedureProposal(p: PersonalProcedure) {
  const slug = p.trigger
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  const source = p.source;
  const message = source.messageId
    ? 'id/' + encodeURIComponent(source.messageId)
    : 'index/' + source.messageIndex;
  return {
    date: new Date(p.createdAt).toISOString().slice(0, 10),
    'pattern-key': 'procedure.' + (slug || p.id),
    trigger: p.trigger,
    symptom: 'The user corrected how this request was handled.',
    'root-cause-class': 'decision',
    'proposed-rule': p.instruction,
    source:
      'session://conversation/' +
      encodeURIComponent(source.conversationId) +
      '/' +
      message,
  };
}
