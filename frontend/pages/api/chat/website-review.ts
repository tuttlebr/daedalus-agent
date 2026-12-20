import type { NextApiRequest, NextApiResponse } from 'next';

import { parseWebsiteReview } from '@/utils/app/websiteReview';

import { websiteOwner } from '@/server/chat/website';

export const config = { api: { bodyParser: { sizeLimit: '1kb' } } };

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const relay = await websiteOwner(req, res);
  if (!relay) return;
  const { operation, reviewId } = req.body;
  const preview = operation === 'reviewAction';
  if (
    Object.keys(req.body).length !== (preview ? 2 : 3) ||
    (!preview &&
      ((operation !== 'approveAction' && operation !== 'cancelAction') ||
        typeof reviewId !== 'string' ||
        !/^[a-f0-9]{32}$/.test(reviewId)))
  )
    return res.status(400).end();

  try {
    const response = await relay(
      'review',
      preview ? { operation } : { operation, reviewId },
    );
    if (response.status === 422) {
      const { reason } = await response.json();
      if (['changed', 'no-tab', 'no-review', 'busy'].includes(reason))
        return res.status(422).json({ reason });
    } else if (response.ok) {
      const data = await response.json();
      if (preview) {
        const result = parseWebsiteReview(data);
        if (result) return res.status(200).json(result);
      } else {
        const key = operation === 'approveAction' ? 'clicked' : 'cancelled';
        if (data?.[key] === true) return res.status(200).json({ [key]: true });
      }
    } else await response.body?.cancel();
  } catch {
    // The click may have happened. Never retry or reflect upstream details.
  }
  return res.status(502).end();
}
