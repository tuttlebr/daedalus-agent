import type { NextApiRequest, NextApiResponse } from 'next';

import {
  dashboardState,
  needsVerification,
} from '@/server/autonomy/presentation';
import { getConfig, getState } from '@/server/autonomy/store';
import { requireAuthenticatedUser } from '@/server/session/_utils';

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  res.setHeader('Cache-Control', 'private, no-store');
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const config = await getConfig(session.username);
    const { rules } = config.responsibilities.automations;
    if (!rules.length) return res.status(200).json({ count: 0 });

    // A pause leaves the hold in place. Removed rules have no review control.
    const state = await getState(session.username);
    const held = new Set(
      Object.values(state.actions)
        .filter(needsVerification)
        .map((item) => item.payload.ruleId),
    );
    const count = rules.filter((rule) => held.has(rule.id)).length;
    const changes = state.chatAlerts?.length
      ? dashboardState(
          state,
          Date.now(),
          new Set(rules.map((rule) => rule.id)),
        ).alerts?.filter((alert) => alert.changed && !held.has(alert.ruleId))
          .length
      : 0;
    return res.status(200).json({ count, ...(changes ? { changes } : {}) });
  } catch {
    return res.status(503).json({ error: 'Could not check automation holds.' });
  }
}
