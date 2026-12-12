import { omitInlineDataForModel } from '@/utils/app/embeddedHtmlImages';
import {
  MilvusCollectionOwnershipError,
  resolveMilvusCollectionTarget,
} from '@/utils/app/milvusCollections';

import { ApiRouteError, type DocumentIngestJobRequest } from './types';

import {
  DocumentRefAccessError,
  validateDocumentRefsForUser,
} from '@/server/session/documentRefs';

function resolveDocumentCollectionTarget(
  options: Parameters<typeof resolveMilvusCollectionTarget>[0],
) {
  try {
    return resolveMilvusCollectionTarget(options);
  } catch (error) {
    // Cross-tenant collection targeting is an authorization failure (403),
    // distinct from a scope-label mismatch (400). See F-001.
    if (error instanceof MilvusCollectionOwnershipError) {
      throw new ApiRouteError(
        403,
        'You do not have access to the target collection.',
        'collection_forbidden',
      );
    }
    const message =
      error instanceof Error
        ? error.message
        : 'Invalid document collection target.';
    throw new ApiRouteError(400, message, 'collection_scope_mismatch');
  }
}

function collectDocumentRefs(attachments: any[]): any[] {
  const refs: any[] = [];
  for (const attachment of attachments) {
    if (attachment?.type !== 'document' || !attachment.documentRef) continue;
    refs.push({
      ...attachment.documentRef,
      filename: attachment.content || attachment.documentRef.filename,
    });
  }
  return refs;
}

function stripClientDocumentRefHints(content: string): string {
  if (!content) return '';

  // Advance once per block. A new heading or blank line belongs to the
  // user's message, even when several document hints appear back to back.
  const header =
    /\n?\*\*Document References? for Tools:\*\*\nUse this documentRefs? parameter: documentRefs?=/gi;
  const boundary = /\n(?:\n|\*\*)/g;
  const parts: string[] = [];
  let cursor = 0;
  for (let match; (match = header.exec(content)); ) {
    parts.push(content.slice(cursor, match.index));
    boundary.lastIndex = header.lastIndex;
    cursor = boundary.exec(content)?.index ?? content.length;
    header.lastIndex = cursor;
  }
  parts.push(content.slice(cursor));
  return (
    parts
      .join('')
      // Consume the rest of the line once, even for an incomplete marker.
      // Keep anything after the last brace, as well as malformed user text.
      .replace(
        /\n?(?:\[DOCUMENT_REFERENCE_\d+\]|Document \d+):\s*\{[^\n]*/gi,
        (line) => line.slice(line.lastIndexOf('}') + 1),
      )
      .trimEnd()
  );
}

async function validateDocumentAttachmentsForMessage(
  message: any,
  currentSessionId: string,
  verifiedUsername: string,
  // The turn being submitted must fail loudly when its own attachment is gone.
  // Replayed history must not: documents carry their own upload-time TTL while
  // a conversation's TTL is refreshed every turn, so an older attachment can
  // expire while its conversation is still active. Failing the request there
  // would make every later message in that conversation return 404 forever.
  { isCurrentTurn }: { isCurrentTurn: boolean },
): Promise<any> {
  if (!message.attachments || !Array.isArray(message.attachments)) {
    return message;
  }

  const validatedAttachments = [];
  for (const attachment of message.attachments) {
    if (attachment?.type !== 'document' || !attachment.documentRef) {
      validatedAttachments.push(attachment);
      continue;
    }

    try {
      const [validatedRef] = await validateDocumentRefsForUser(
        [
          {
            ...attachment.documentRef,
            filename: attachment.content || attachment.documentRef.filename,
          },
        ],
        currentSessionId,
        verifiedUsername,
      );
      validatedAttachments.push({
        ...attachment,
        documentRef: validatedRef,
      });
    } catch (error) {
      if (error instanceof DocumentRefAccessError) {
        // Ownership and shape violations stay fatal on every message; only an
        // expired reference on replayed history is dropped.
        if (!isCurrentTurn && error.reason === 'document_ref_not_found') {
          continue;
        }
        throw new ApiRouteError(error.status, error.message, error.reason);
      }
      throw error;
    }
  }

  return {
    ...message,
    attachments: validatedAttachments,
  };
}

// Inline mode: the client extracted the doc to markdown and embedded it
// directly in a legacy tag or collision-safe JSON data tag. We must NOT
// route these messages through the ingest tool — they're regular streaming
// chat with the doc text already in the prompt.
const INLINE_DOCUMENT_MARKER = /<attached_document(?:_data)?\b/i;

function hasInlineDocumentMarker(message: any): boolean {
  const content = typeof message?.content === 'string' ? message.content : '';
  return INLINE_DOCUMENT_MARKER.test(content);
}

export function appendDocumentAttachmentContext(
  message: any,
  verifiedUsername: string,
  privateCollectionName?: string,
  databaseName?: string,
  {
    resolveCollectionTarget = true,
  }: { resolveCollectionTarget?: boolean } = {},
): any {
  if (!message.attachments || !Array.isArray(message.attachments)) {
    return message;
  }

  // Inline mode embeds the doc markdown directly — don't add a routing hint
  // that would make the agent try to ingest the (already-handled) document.
  if (hasInlineDocumentMarker(message)) {
    return message;
  }

  const documentRefs = collectDocumentRefs(message.attachments);
  if (documentRefs.length === 0) {
    return message;
  }

  const content = stripClientDocumentRefHints(
    typeof message.content === 'string' ? message.content : '',
  );

  const targetCollection =
    typeof message.metadata?.targetCollection === 'string' &&
    message.metadata.targetCollection.trim()
      ? message.metadata.targetCollection.trim()
      : undefined;
  // A collection target always makes the message an ingestion message, whose
  // content is compacted afterwards. Replayed history therefore needs no
  // target: resolving it would require collection metadata on every later
  // turn and reject unrelated follow-ups when that metadata is unavailable.
  const collectionTarget =
    targetCollection && resolveCollectionTarget
      ? resolveDocumentCollectionTarget({
          targetCollection,
          username: verifiedUsername,
          privateCollectionName,
          databaseName,
          requestedScope: message.metadata?.collectionScope,
          source: 'chat.attachment_context',
        })
      : undefined;

  const refArg =
    documentRefs.length === 1
      ? `documentRef=${JSON.stringify(documentRefs[0])}`
      : `documentRefs=${JSON.stringify(documentRefs)}`;
  const collectionArg = collectionTarget
    ? `, collection_name="${collectionTarget.collectionName}", ` +
      `collection_scope="${collectionTarget.collectionScope}"`
    : '';
  const noun = documentRefs.length === 1 ? 'document' : 'documents';

  const documentContext =
    `\n\n[User has attached ${documentRefs.length} ${noun}. ` +
    `For ingestion, call user_document_tool with operation="ingest", ` +
    `${refArg}${collectionArg}. Identity comes only from the trusted request ` +
    `context; do not pass username.]`;

  return {
    ...message,
    content: `${content}${documentContext}`,
  };
}

function isDocumentIngestionMessage(message: any): boolean {
  // Inline mode is the opposite of ingestion: the doc is already in the
  // message body, no Milvus write should happen.
  if (hasInlineDocumentMarker(message)) return false;

  const documentRefs = collectDocumentRefs(message.attachments || []);
  if (documentRefs.length === 0) return false;

  const content = typeof message.content === 'string' ? message.content : '';
  const hasTargetCollection =
    typeof message.metadata?.targetCollection === 'string' &&
    message.metadata.targetCollection.trim();

  return Boolean(
    hasTargetCollection ||
      /\b(ingest|index|knowledge base|collection)\b/i.test(content),
  );
}

// The user's just-submitted message is always the last user-role entry in the
// payload. Earlier user messages can still carry document attachments + ingest
// metadata from prior turns, so scanning the full history would re-route plain
// follow-up questions through the ingestion path.
function getLastUserMessage(messages: any[]): any | null {
  if (!Array.isArray(messages)) return null;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') return messages[i];
  }
  return null;
}

/**
 * Only an ingestion turn writes to a collection, and only it needs the
 * authoritative private collection name from backend metadata. Attachments in
 * replayed history and attachments the model merely reads do not.
 */
export function requiresCollectionMetadata(messages: any[]): boolean {
  const currentTurn = getLastUserMessage(messages);
  return Boolean(currentTurn && isDocumentIngestionMessage(currentTurn));
}

export function compactDocumentIngestionMessage(
  message: any,
  _verifiedUsername: string,
): any {
  if (!isDocumentIngestionMessage(message)) {
    return message;
  }

  const documentRefs = collectDocumentRefs(message.attachments || []);
  const targetCollection =
    typeof message.metadata?.targetCollection === 'string' &&
    message.metadata.targetCollection.trim()
      ? message.metadata.targetCollection.trim()
      : undefined;
  const noun = documentRefs.length === 1 ? 'document' : 'documents';
  const targetText = targetCollection
    ? ` into the "${targetCollection}" collection`
    : '';

  return {
    ...message,
    content: `Ingest ${documentRefs.length} uploaded ${noun}${targetText}.`,
  };
}

export function getDocumentIngestJobRequest(
  messages: any[],
  verifiedUsername: string,
  privateCollectionName?: string,
  databaseName?: string,
): DocumentIngestJobRequest | null {
  const message = getLastUserMessage(messages);
  if (!message || !isDocumentIngestionMessage(message)) return null;

  const documentRefs = collectDocumentRefs(message.attachments || []);
  if (documentRefs.length === 0) return null;

  const targetCollection =
    typeof message.metadata?.targetCollection === 'string' &&
    message.metadata.targetCollection.trim()
      ? message.metadata.targetCollection.trim()
      : privateCollectionName || verifiedUsername;
  const collectionTarget = resolveDocumentCollectionTarget({
    targetCollection,
    username: verifiedUsername,
    privateCollectionName,
    databaseName,
    requestedScope: message.metadata?.collectionScope,
    source: 'chat.async_document_ingest',
  });

  return {
    documentRefs,
    collectionName: collectionTarget.collectionName,
    collectionScope: collectionTarget.collectionScope,
    provenance: collectionTarget.provenance,
    username: verifiedUsername,
  };
}

/**
 * Normalize the inbound messages for the agent: validate document attachments
 * against the caller, inject image/video reference hints, and compact
 * ingestion messages.
 */
export async function processMessages(
  messages: any[],
  currentSessionId: string,
  verifiedUsername: string,
  privateCollectionName?: string,
  databaseName?: string,
): Promise<any[]> {
  const currentTurn = getLastUserMessage(messages);

  return Promise.all(
    (messages || []).map(async (message: any) => {
      let cleanedMessage = { ...message };

      if (
        cleanedMessage.attachments &&
        Array.isArray(cleanedMessage.attachments)
      ) {
        cleanedMessage = await validateDocumentAttachmentsForMessage(
          cleanedMessage,
          currentSessionId,
          verifiedUsername,
          { isCurrentTurn: message === currentTurn },
        );

        // Image references
        const imageAttachments = cleanedMessage.attachments.filter(
          (att: any) => att.type === 'image',
        );
        if (imageAttachments.length > 0) {
          // Skip if cleanMessagesForLLM already injected references
          const alreadyHasImageRefs =
            cleanedMessage.content?.includes('[IMAGE_REFERENCE_');
          if (!alreadyHasImageRefs) {
            const allImageRefs: any[] = [];
            imageAttachments.forEach((att: any) => {
              if (att.imageRef) {
                allImageRefs.push(att.imageRef);
              } else if (att.imageRefs && Array.isArray(att.imageRefs)) {
                allImageRefs.push(...att.imageRefs);
              }
            });

            if (allImageRefs.length > 0) {
              let imageRefContext = '\n\n[User has attached ';
              if (allImageRefs.length === 1) {
                imageRefContext += `1 image. To use this image with tools, pass imageRef=${JSON.stringify(
                  allImageRefs[0],
                )}]`;
              } else {
                imageRefContext += `${
                  allImageRefs.length
                } images. To use these images with tools, pass imageRef=${JSON.stringify(
                  allImageRefs,
                )}]`;
              }
              cleanedMessage.content =
                (cleanedMessage.content || '') + imageRefContext;
            }
          }
        }

        // Video references
        const videoAttachments = cleanedMessage.attachments.filter(
          (att: any) => att.type === 'video',
        );
        if (videoAttachments.length > 0) {
          const alreadyHasVideoRefs =
            cleanedMessage.content?.includes('[VIDEO_REFERENCE_');
          if (!alreadyHasVideoRefs) {
            const allVideoRefs: any[] = [];
            videoAttachments.forEach((att: any) => {
              if (att.videoRef) {
                allVideoRefs.push(att.videoRef);
              } else if (att.videoRefs && Array.isArray(att.videoRefs)) {
                allVideoRefs.push(...att.videoRefs);
              }
            });

            if (allVideoRefs.length > 0) {
              let videoRefContext = '\n\n[User has attached ';
              if (allVideoRefs.length === 1) {
                videoRefContext += `1 video. To use this video with tools, pass videoRef=${JSON.stringify(
                  allVideoRefs[0],
                )}]`;
              } else {
                videoRefContext += `${
                  allVideoRefs.length
                } videos. To use these videos with tools, pass videoRef=${JSON.stringify(
                  allVideoRefs,
                )}]`;
              }
              cleanedMessage.content =
                (cleanedMessage.content || '') + videoRefContext;
            }
          }
        }
      }

      cleanedMessage = compactDocumentIngestionMessage(
        appendDocumentAttachmentContext(
          cleanedMessage,
          verifiedUsername,
          privateCollectionName,
          databaseName,
          { resolveCollectionTarget: message === currentTurn },
        ),
        verifiedUsername,
      );

      // Saved HTML keeps its embedded photos for display. Only the provider
      // copy drops the bytes, including when history was reloaded on the server.
      if (
        cleanedMessage.role === 'assistant' &&
        typeof cleanedMessage.content === 'string'
      ) {
        cleanedMessage.content = omitInlineDataForModel(cleanedMessage.content);
      }
      return cleanedMessage;
    }),
  );
}
