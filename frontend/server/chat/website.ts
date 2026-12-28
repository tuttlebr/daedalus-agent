import type { NextApiRequest, NextApiResponse } from 'next';

import {
  buildBackendBaseUrlForMode,
  buildBackendUrlFromBase,
} from '@/utils/app/backendApi';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';

import { automationRevision, getConfig } from '@/server/autonomy/store';
import { workerPolicy, workerStatus } from '@/server/autonomy/worker';
import { isValidConversationId } from '@/server/chat/conversationId';
import { buildNatRequestHeaders } from '@/server/chat/natMessages';
import { requireAuthenticatedUser } from '@/server/session/_utils';
import {
  ConversationWriteError,
  readConversationForUser,
} from '@/server/session/conversationStore';

// Owner-only browser actions never go through the chat queue. Recheck ownership
// on every request, including a decision opened before a conversation deletion.
export async function websiteOwner(
  req: NextApiRequest,
  res: NextApiResponse,
  allowAutomationSignIn = false,
) {
  res.setHeader('Cache-Control', 'no-store');
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  const { conversationId, automationId } = req.body ?? {};
  if (req.method !== 'POST') return void res.status(405).end();
  if (
    req.headers['sec-fetch-site'] !== 'same-origin' ||
    req.headers['content-type'] !== 'application/json'
  )
    return void res.status(403).end();
  const extra: Record<string, string> = {};
  try {
    if (
      allowAutomationSignIn &&
      typeof automationId === 'string' &&
      conversationId === undefined
    ) {
      // Re-read the saved task and account grant for every private command.
      // Never accept a workspace or a rule revision from the browser.
      const [config, worker] = await Promise.all([
        getConfig(session.username),
        workerStatus(session.username, workerPolicy(session.username)),
      ]);
      const area = config.responsibilities.automations;
      const rule = area.rules.find((item) => item.id === automationId);
      if (
        !config.enabled ||
        !area.enabled ||
        !rule?.enabled ||
        !rule.allowedTools.includes('browser_tool') ||
        worker?.suspended ||
        worker?.scope === 'unassigned' ||
        (worker?.scope === 'personal' &&
          (!worker.active ||
            rule.allowedTools.some(
              (tool) => !worker.allowedTools.includes(tool),
            )))
      )
        return void res.status(403).end();
      extra['x-daedalus-execution-scope'] = 'automation-owner';
      extra['x-daedalus-browser-rule'] = automationRevision(rule);
    } else {
      if (
        automationId !== undefined ||
        !isValidConversationId(conversationId) ||
        conversationId === 'autonomous-agent-thoughts'
      )
        return void res.status(400).end();
      const conversation = await readConversationForUser(
        session.username,
        conversationId,
      );
      if (!conversation || conversation.discussion)
        return void res.status(403).end();
    }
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
          { 'Content-Type': 'application/json', ...extra },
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
