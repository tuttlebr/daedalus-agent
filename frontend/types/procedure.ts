export interface ProcedureDraft {
  trigger: string;
  instruction: string;
}

export interface ProcedureSource {
  conversationId: string;
  messageIndex: number;
  messageId?: string;
}

export interface PersonalProcedure extends ProcedureDraft {
  id: string;
  revision: string;
  source: ProcedureSource;
  sourceTitle: string;
  createdAt: number;
  history: ProcedureDraft[];
  historyTruncated?: boolean;
}
