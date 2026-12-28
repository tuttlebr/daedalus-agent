import type { NextApiRequest, NextApiResponse } from 'next';

import { signInPage } from '@/utils/app/signInPage';

import { websiteOwner } from '@/server/chat/website';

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
  const relay = await websiteOwner(req, res, true);
  if (!relay) return;
  const { operation, ciphertext, url } = req.body;
  const opening = operation === 'openPrivateSignIn';
  const prepare =
    opening ||
    operation === 'prepareSignIn' ||
    operation === 'preparePrivateSignIn';
  const control = operation === 'privateSignIn';
  if (
    Object.keys(req.body).length !== (prepare && !opening ? 2 : 3) ||
    (opening && (typeof url !== 'string' || signInPage(url) !== url)) ||
    (!prepare &&
      ((operation !== 'submitSignIn' && !control) ||
        typeof ciphertext !== 'string' ||
        !/^[A-Za-z0-9+/]{512}$/.test(ciphertext)))
  )
    return res.status(400).end();

  try {
    const response = await relay(
      'sign-in',
      opening
        ? { operation, url }
        : prepare
        ? { operation }
        : { operation, ciphertext },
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
  } catch {
    return res.status(502).end();
  }
}
