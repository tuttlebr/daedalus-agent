import type { NextApiRequest, NextApiResponse } from 'next';

import { openRunDiscussion } from '@/server/autonomy/discussion';
import { requireAuthenticatedUser } from '@/server/session/_utils';
import { ConversationWriteError } from '@/server/session/conversationStore';

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  const runId = req.body?.runId;
  if (typeof runId !== 'string' || !runId || runId.length > 256)
    return res.status(400).json({ error: 'Invalid run ID.' });
  const conversation = await openRunDiscussion(session.username, runId).catch(
    (error) => {
      if (error instanceof ConversationWriteError) return null;
      throw error;
    },
  );
  if (!conversation)
    return res
      .status(404)
      .json({ error: 'This result is no longer available.' });
  return res.status(200).json(conversation);
}
