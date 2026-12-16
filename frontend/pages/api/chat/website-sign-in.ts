import type { NextApiRequest, NextApiResponse } from 'next';

import {
  buildBackendBaseUrlForMode,
  buildBackendUrlFromBase,
} from '@/utils/app/backendApi';
import { signInPage } from '@/utils/app/signInPage';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import { isValidConversationId } from '@/server/chat/conversationId';
import { buildNatRequestHeaders } from '@/server/chat/natMessages';
import { requireAuthenticatedUser } from '@/server/session/_utils';
import {
  ConversationWriteError,
  readConversationForUser,
} from '@/server/session/conversationStore';

export const config = { api: { bodyParser: { sizeLimit: '1kb' } } };

function isHttpsOrigin(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.startsWith('https://') &&
    new URL(value).origin === value
  );
}

// This route never creates a chat job or accepts credentials in clear text.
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

  const { conversationId, operation, ciphertext, url } = req.body ?? {};
  const opening = operation === 'openPrivateSignIn';
  const prepare =
    opening ||
    operation === 'prepareSignIn' ||
    operation === 'preparePrivateSignIn';
  const control = operation === 'privateSignIn';
  if (
    !isValidConversationId(conversationId) ||
    conversationId === 'autonomous-agent-thoughts' ||
    Object.keys(req.body).length !== (prepare && !opening ? 2 : 3) ||
    (opening && (typeof url !== 'string' || signInPage(url) !== url)) ||
    (!prepare &&
      ((operation !== 'submitSignIn' && !control) ||
        typeof ciphertext !== 'string' ||
        !/^[A-Za-z0-9+/]{512}$/.test(ciphertext)))
  )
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
        '/v1/browser/sign-in',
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
        body: JSON.stringify(
          opening
            ? { operation, url }
            : prepare
            ? { operation }
            : { operation, ciphertext },
        ),
        redirect: 'error',
      },
      35000,
    );
    if (!control && response.status === 422) {
      const { reason, origin } = await response.json();
      if (
        (prepare
          ? [
              'no-tab',
              'open-failed',
              'busy',
              'insecure',
              'no-form',
              'unsupported',
              'private-active',
            ]
          : ['private-password', 'private-verification', 'private-pending']
        ).includes(reason)
      )
        return res.status(422).json({
          reason,
          ...(isHttpsOrigin(origin) ? { origin } : {}),
        });
      return res.status(422).end();
    }
    if (!response.ok) {
      await response.body?.cancel();
      return res.status(response.status === 422 ? 422 : 502).end();
    }
    const result = await response.json();
    if (prepare) {
      const { origin, publicKey, mode } = result;
      if (
        isHttpsOrigin(origin) &&
        (mode === undefined ||
          (operation === 'prepareSignIn' && mode === 'site')) &&
        typeof publicKey === 'string' &&
        /^[a-zA-Z0-9+/=]{500,600}$/.test(publicKey)
      )
        return res
          .status(200)
          .json({ origin, publicKey, ...(mode ? { mode } : {}) });
    } else if (control && result.discarded === true) {
      return res.status(200).json({ discarded: true });
    } else if (
      control &&
      typeof result.sealed === 'string' &&
      result.sealed.length >= 40 &&
      result.sealed.length <= 2_000_000 &&
      /^[a-zA-Z0-9+/]+={0,2}$/.test(result.sealed)
    ) {
      return res.status(200).json({ sealed: result.sealed });
    } else if (result.submitted === true) {
      return res.status(200).json({ submitted: true });
    }
    return res.status(502).end();
  } catch (error) {
    return res
      .status(error instanceof ConversationWriteError ? 403 : 502)
      .end();
  }
}
