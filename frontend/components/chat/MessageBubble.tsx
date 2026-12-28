'use client';

import { memo } from 'react';

import type { GithubContinuation } from '@/utils/app/mcpApproval';

import { Message } from '@/types/chat';

import type { ActivityProgress } from '@/components/agent/IntermediateSteps';

import { AssistantMessage } from './AssistantMessage';
import { UserMessage } from './UserMessage';

interface MessageBubbleProps {
  conversationId?: string;
  message: Message;
  messageIndex: number;
  isStreaming?: boolean;
  activityProgress?: ActivityProgress;
  onRetry?: () => void;
  onContinueGithub?: (result: GithubContinuation) => void;
}

/**
 * Dispatches to the appropriate message component based on role.
 */
export const MessageBubble = memo(
  ({
    conversationId,
    message,
    messageIndex,
    isStreaming = false,
    activityProgress,
    onRetry,
    onContinueGithub,
  }: MessageBubbleProps) => {
    // Skip empty messages
    const hasContent =
      message.content &&
      typeof message.content === 'string' &&
      message.content.trim();
    const hasSteps =
      message.intermediateSteps && message.intermediateSteps.length > 0;
    const hasAttachments =
      message.attachments && message.attachments.length > 0;

    if (
      !hasContent &&
      !hasSteps &&
      !hasAttachments &&
      !message.errorMessages?.message &&
      !message.metadata?.stopped &&
      !isStreaming
    ) {
      return null;
    }

    // System messages
    if (message.role === 'system') {
      return (
        <div
          data-message-index={messageIndex}
          tabIndex={-1}
          className="flex justify-center py-2"
        >
          <span className="px-3 py-1 text-xs text-dark-text-muted bg-fill/[0.03] rounded-full border border-separator/70">
            {message.content}
          </span>
        </div>
      );
    }

    // User messages
    if (message.role === 'user') {
      return (
        <UserMessage
          conversationId={conversationId}
          message={message}
          messageIndex={messageIndex}
        />
      );
    }

    // Assistant and agent messages
    return (
      <AssistantMessage
        conversationId={conversationId}
        message={message}
        messageIndex={messageIndex}
        isStreaming={isStreaming}
        activityProgress={activityProgress}
        onRetry={onRetry}
        onContinueGithub={onContinueGithub}
      />
    );
  },
);

MessageBubble.displayName = 'MessageBubble';
