import type { NextApiRequest, NextApiResponse } from 'next';

import {
  changeProcedure,
  listProcedures,
  ProcedureError,
} from '@/server/procedures';
import { requireAuthenticatedUser } from '@/server/session/_utils';

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  res.setHeader('Cache-Control', 'private, no-store');
  try {
    if (req.method === 'GET' || req.method === 'POST') {
      const procedures =
        req.method === 'GET'
          ? await listProcedures(session.username)
          : await changeProcedure(session.username, req.body);
      return res.status(200).json(procedures);
    }
    res.setHeader('Allow', ['GET', 'POST']);
    return res.status(405).end();
  } catch (error) {
    if (error instanceof ProcedureError)
      return res.status(error.status).json({ error: error.message });
    return res
      .status(503)
      .json({ error: 'Procedures are temporarily unavailable.' });
  }
}
