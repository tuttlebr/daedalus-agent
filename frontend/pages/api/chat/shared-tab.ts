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

export const config = { api: { bodyParser: { sizeLimit: '64kb' } } };

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  res.setHeader('Cache-Control', 'no-store');
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  if (req.method !== 'POST') return res.status(405).end();
  if (
    req.headers['sec-fetch-site'] !== 'same-origin' ||
    req.headers['content-type'] !== 'application/json'
  )
    return res.status(403).end();

  const { conversationId, operation, token, origin, id, snapshot, denied } =
    req.body ?? {};
  if (
    !isValidConversationId(conversationId) ||
    conversationId === 'autonomous-agent-thoughts' ||
    typeof token !== 'string' ||
    !/^[a-f0-9]{64}$/.test(token)
  )
    return res.status(400).end();

  const payload: Record<string, unknown> = { operation, token };
  if (
    operation === 'start' &&
    typeof origin === 'string' &&
    /^https:\/\/[a-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(origin)
  ) {
    payload.origin = origin;
  } else if (
    operation === 'reply' &&
    typeof id === 'string' &&
    /^[a-f0-9]{32}$/.test(id)
  ) {
    payload.id = id;
    if (denied === true) payload.denied = true;
    else if (
      snapshot &&
      typeof snapshot.text === 'string' &&
      Array.isArray(snapshot.controls)
    )
      payload.snapshot = snapshot;
    else return res.status(400).end();
  } else if (operation !== 'poll' && operation !== 'stop')
    return res.status(400).end();
  if (Object.keys(req.body).length !== Object.keys(payload).length + 1)
    return res.status(400).end();
  try {
    const conversation = await readConversationForUser(
      session.username,
      conversationId,
    );
    if (!conversation || conversation.discussion) return res.status(403).end();
    const response = await fetchWithTimeout(
      buildBackendUrlFromBase(
        buildBackendBaseUrlForMode(),
        '/v1/browser/shared-tab',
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

        body: JSON.stringify(payload),
        redirect: 'error',
      },
      12000,
    );
    if (!response.ok) {
      await response.body?.cancel();
      return res.status(response.status === 422 ? 422 : 502).end();
    }
    const { active, command } = await response.json();
    if (typeof active !== 'boolean') return res.status(502).end();
    return res.status(200).json({
      active,
      ...(active && operation === 'poll' && command ? { command } : {}),
    });
  } catch (error) {
    return res
      .status(error instanceof ConversationWriteError ? 403 : 502)
      .end();
  }
}
