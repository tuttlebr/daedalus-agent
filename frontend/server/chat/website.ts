import type { NextApiRequest, NextApiResponse } from 'next';

import {
  buildBackendBaseUrlForMode,
  buildBackendUrlFromBase,
} from '@/utils/app/backendApi';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import { isValidConversationId } from '@/server/chat/conversationId';
import { buildNatRequestHeaders } from '@/server/chat/natMessages';
import { requireAuthenticatedUser } from '@/server/session/_utils';
import {
  ConversationWriteError,
  readConversationForUser,
} from '@/server/session/conversationStore';

// Owner-only browser actions never go through the chat queue. Recheck ownership
// on every request, including a decision opened before a conversation deletion.
export async function websiteOwner(req: NextApiRequest, res: NextApiResponse) {
  res.setHeader('Cache-Control', 'no-store');
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  const { conversationId } = req.body ?? {};
  if (req.method !== 'POST') return void res.status(405).end();
  if (
    req.headers['sec-fetch-site'] !== 'same-origin' ||
    req.headers['content-type'] !== 'application/json'
  )
    return void res.status(403).end();
  if (
    !isValidConversationId(conversationId) ||
    conversationId === 'autonomous-agent-thoughts'
  )
    return void res.status(400).end();

  try {
    const conversation = await readConversationForUser(
      session.username,
      conversationId,
    );
    if (!conversation || conversation.discussion)
      return void res.status(403).end();
  } catch (error) {
    return void res
      .status(error instanceof ConversationWriteError ? 403 : 502)
      .end();
  }

  return (path: 'sign-in' | 'review', body: object) =>
    fetchWithTimeout(
      buildBackendUrlFromBase(
        buildBackendBaseUrlForMode(),
        '/v1/browser/' + path,
      ),
      {
        method: 'POST',
        headers: buildNatRequestHeaders(
          session.username,
          { 'Content-Type': 'application/json' },
          undefined,
          undefined,
          conversationId,
        ),
        body: JSON.stringify(body),
        redirect: 'error',
      },
      35000,
    );
}
