import type { NextApiRequest, NextApiResponse } from 'next';

import { areaLabels, isRunFeedback } from '@/utils/app/autonomyPresentation';

import type { Responsibility } from '@/types/autonomy';

import { dashboardState } from '@/server/autonomy/presentation';
import { runHistory } from '@/server/autonomy/results';
import {
  cancelAction,
  reviewProposal,
  setResultAlert,
  setRunFeedback,
  verifyAutomation,
  getConfig,
  getState,
  getRunDocument,
  requestAutomation,
  requestResponsibility,
} from '@/server/autonomy/store';
import {
  workerPolicy,
  workerStatus,
  setPersonalScheduling,
} from '@/server/autonomy/worker';
import { enforceRateLimit, ruleFromEnv } from '@/server/rateLimit';
import { requireAuthenticatedUser } from '@/server/session/_utils';

const limit = ruleFromEnv('autonomy-action', 'RATE_LIMIT_AUTONOMY_RUN', 30, 60);
export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  res.setHeader('Cache-Control', 'no-store');
  const policy = workerPolicy(session.username);
  if (req.method === 'GET') {
    if (req.query.document !== undefined) {
      const id = req.query.document;
      if (typeof id !== 'string' || !/^run_[a-f0-9]{32}$/.test(id))
        return res.status(400).json({ error: 'Invalid run.' });
      const content = await getRunDocument(session.username, id);
      return content
        ? res.status(200).json({ content })
        : res.status(404).json({ error: 'Document unavailable.' });
    }
    if (req.query.history !== undefined) {
      const { history, ruleId } = req.query;
      if (
        typeof history !== 'string' ||
        !Object.hasOwn(areaLabels, history) ||
        (history === 'automations' && !ruleId) ||
        (ruleId !== undefined &&
          (typeof ruleId !== 'string' ||
            !ruleId ||
            !['automations', 'lighting'].includes(history)))
      )
        return res
          .status(400)
          .json({ error: 'Choose a valid automation or area.' });
      const state = await getState(session.username);
      return res.status(200).json({
        results: runHistory(state, history as Responsibility, ruleId),
      });
    }
    const [state, worker] = await Promise.all([
      getState(session.username),
      workerStatus(session.username, policy),
    ]);
    const areas =
      state.chatAlerts?.length ||
      Object.values(state.actions).some(
        (action) =>
          action.kind === 'automation' ||
          (action.responsibility === 'lighting' && action.payload.ruleId),
      )
        ? (await getConfig(session.username)).responsibilities
        : undefined;
    return res.status(200).json({
      ...dashboardState(
        state,
        Date.now(),
        new Set(areas?.automations.rules.map((rule) => rule.id)),
        new Set(areas?.lighting.rules.map((rule) => rule.id)),
      ),
      ...(worker ? { worker } : {}),
    });
  }
  if (req.method === 'POST') {
    if (!(await enforceRateLimit(res, limit, session.username))) return;
    try {
      if (req.body?.operation === 'feedback') {
        const { runId, feedback } = req.body;
        if (
          typeof runId !== 'string' ||
          !runId.trim() ||
          runId.length > 256 ||
          (feedback !== null && !isRunFeedback(feedback))
        )
          return res.status(400).json({ error: 'Invalid result feedback.' });
        if (!(await setRunFeedback(session.username, runId, feedback)))
          return res.status(409).json({
            error:
              'This result is unavailable. Refresh to see the latest check.',
          });
        return res.status(200).json({});
      }
      if (
        ['watch', 'unwatch', 'seen'].includes(req.body?.operation) &&
        typeof req.body.id === 'string'
      ) {
        if (
          !(await setResultAlert(
            session.username,
            req.body.id,
            req.body.operation,
            req.body.revision,
          ))
        )
          return res.status(409).json({
            error:
              'This automation changed. Refresh and check the current result.',
          });
        return res.status(200).json({});
      }
      if (req.body?.operation === 'personal') {
        if (req.body.enabled !== false && policy?.scope !== 'personal')
          return res.status(403).json({
            error: 'Personal scheduling is unavailable for this account.',
          });
        if (!(await setPersonalScheduling(session.username, policy, req.body)))
          return res.status(409).json({
            error:
              'Scheduling settings changed. Refresh Autonomy and review your tasks again.',
          });
        return res.status(200).json({});
      }
      if (req.body?.operation === 'run') {
        const { responsibility, ruleId } = req.body;
        const custom = responsibility === 'automations';
        const worker = await workerStatus(session.username, policy);
        if (
          worker?.suspended ||
          worker?.scope === 'unassigned' ||
          (worker?.scope === 'personal' && (!custom || !worker.active))
        )
          return res
            .status(403)
            .json({ error: 'No worker is available for this check.' });
        if (custom) {
          if (typeof ruleId !== 'string' || !ruleId.trim())
            return res
              .status(400)
              .json({ error: 'Choose a saved automation.' });
          const id = await requestAutomation(
            session.username,
            ruleId,
            worker?.scope === 'personal' ? worker.allowedTools : undefined,
          );
          if (!id)
            return res.status(409).json({
              error:
                'Refresh Autonomy and check this task for pauses, unavailable tools or a verification hold.',
            });
          return res.status(202).json({ id });
        }
        return res.status(202).json({
          id: await requestResponsibility(session.username, responsibility),
        });
      }
      if (
        req.body?.operation === 'verify' &&
        req.body.confirmed === true &&
        typeof req.body.id === 'string' &&
        typeof req.body.runId === 'string'
      ) {
        if (
          !(await verifyAutomation(
            session.username,
            req.body.id,
            req.body.runId,
          ))
        )
          return res.status(409).json({
            error: 'This result changed. Refresh and check the latest attempt.',
          });
        return res.status(200).json({});
      }
      if (req.body?.operation === 'cancel' && typeof req.body.id === 'string')
        return res
          .status(
            (await cancelAction(session.username, req.body.id)) ? 200 : 404,
          )
          .json({});
      if (
        ['dismiss', 'accept'].includes(req.body?.operation) &&
        typeof req.body.id === 'string'
      )
        return res
          .status(
            (await reviewProposal(
              session.username,
              req.body.id,
              req.body.operation === 'accept' ? 'accepted' : 'dismissed',
            ))
              ? 200
              : 404,
          )
          .json({});
      return res.status(400).json({ error: 'Unknown charter operation' });
    } catch {
      return res.status(400).json({
        error:
          'Unable to apply this charter action. Refresh and check its current state.',
      });
    }
  }
  res.setHeader('Allow', ['GET', 'POST']);
  return res.status(405).json({ error: 'Method not allowed' });
}
