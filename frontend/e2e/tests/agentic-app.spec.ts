import { assertAuthenticatedSession } from '../helpers/auth';
import {
  chooseAutomationArea,
  chooseConversationAction,
  navigate,
} from '../helpers/design';

import { expect, test, type Page, type Response } from '@playwright/test';
import Redis from 'ioredis';
import { createHash } from 'node:crypto';

const controlUrl = 'http://127.0.0.1:15099';
const redisUrl =
  process.env.E2E_REDIS_URL ||
  'redis://default:e2e-redis-password@127.0.0.1:16379';

async function setWebsocketState(state: 'start' | 'stop') {
  const response = await fetch(`${controlUrl}/ws/${state}`, { method: 'POST' });
  if (!response.ok) {
    throw new Error(`Unable to ${state} E2E WebSocket sidecar`);
  }
}

async function login(page: Page) {
  await page.goto('/login');
  await page.waitForLoadState('networkidle');
  const username = page.getByLabel('Username');
  const password = page.getByLabel('Password');
  await username.fill('e2e-user');
  await password.fill('e2e-password');
  await expect(username).toHaveValue('e2e-user');
  await expect(password).toHaveValue('e2e-password');
  await page.getByRole('button', { name: 'Sign In' }).click();
  await expect(page).toHaveURL('/');
  await expect(page.getByPlaceholder('Send a message...')).toBeVisible();
  await assertAuthenticatedSession(page);
}

async function sendMessage(
  page: Page,
  message: string,
  { expectActive = true }: { expectActive?: boolean } = {},
) {
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/api/chat/async'),
  );
  await page.getByPlaceholder('Send a message...').fill(message);
  await page.getByRole('button', { name: 'Send message' }).click();
  const response = await submitted;
  expect(response.status(), await response.text()).toBe(200);
  expect(await response.json()).toMatchObject({ jobId: expect.any(String) });
  if (expectActive) {
    await expect(
      page.getByRole('button', { name: 'Stop generating' }),
    ).toBeVisible();
  }
}

test('runs five independent chats and reports the limit only on the sixth submission', async ({
  page,
}) => {
  await login(page);
  const jobs: string[] = [];
  try {
    for (let index = 0; index < 5; index += 1) {
      await page.getByRole('button', { name: 'New chat', exact: true }).click();
      await expect(
        page.getByText('five chats running', { exact: false }),
      ).toHaveCount(0);
      const submission = page.waitForResponse(
        (response) =>
          response.request().method() === 'POST' &&
          response.url().endsWith('/api/chat/async'),
      );
      await sendMessage(page, `E2E_CANCEL concurrent chat ${index}`);
      jobs.push((await (await submission).json()).jobId);
      await expect(
        page.getByText('E2E cancellation pending', { exact: true }).last(),
      ).toBeVisible();
    }
    await expect
      .poll(async () => {
        const statuses = await Promise.all(
          jobs.map((jobId) =>
            browserGet(page, `/api/chat/async?jobId=${jobId}`),
          ),
        );
        return statuses.filter((response) => {
          const status = JSON.parse(response.body);
          return (
            status.status === 'streaming' &&
            status.partialResponse?.includes('E2E cancellation pending')
          );
        }).length;
      })
      .toBe(5);

    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    await expect(
      page.getByText('five chats running', { exact: false }),
    ).toHaveCount(0);
    const sixth = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/chat/async'),
    );
    await page
      .getByPlaceholder('Send a message...')
      .fill('E2E_CANCEL sixth concurrent chat');
    await page.getByRole('button', { name: 'Send message' }).click();
    expect((await sixth).status()).toBe(429);
    await expect(
      page.getByText('five chats running', { exact: false }),
    ).toBeVisible();

    const cancel = await page.request.delete(
      `/api/chat/async?jobId=${jobs[0]}`,
    );
    expect(cancel.ok()).toBeTruthy();
    // Stop is acknowledged before the worker flushes and finalizes its output.
    await expect
      .poll(async () => {
        const response = await browserGet(
          page,
          `/api/chat/async?jobId=${jobs[0]}`,
        );
        return JSON.parse(response.body).status;
      })
      .toBe('error');
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    const replacement = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/chat/async'),
    );
    await sendMessage(page, 'E2E_CANCEL replacement concurrent chat');
    jobs.push((await (await replacement).json()).jobId);
    await expect(
      page.getByText('E2E cancellation pending', { exact: true }).last(),
    ).toBeVisible();
    for (const jobId of jobs.slice(1, 5)) {
      const response = await browserGet(page, `/api/chat/async?jobId=${jobId}`);
      expect(JSON.parse(response.body).status).toBe('streaming');
    }
  } finally {
    for (const jobId of jobs)
      await page.request.delete(`/api/chat/async?jobId=${jobId}`);
  }
});

function isJobStatusGet(response: Response) {
  return (
    response.request().method() === 'GET' &&
    response.url().includes('/api/chat/async?jobId=')
  );
}

async function browserGet(page: Page, url: string) {
  return page.evaluate(async (target) => {
    const response = await fetch(target, { credentials: 'include' });
    return {
      ok: response.ok,
      status: response.status,
      body: await response.text(),
    };
  }, url);
}

async function browserPost(page: Page, url: string, body: unknown) {
  return page.evaluate(
    async ({ target, payload }) => {
      const response = await fetch(target, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      return {
        ok: response.ok,
        status: response.status,
        body: await response.text(),
      };
    },
    { target: url, payload: body },
  );
}

test.beforeEach(async () => {
  await setWebsocketState('start');
});

test.afterEach(async () => {
  await setWebsocketState('start');
});

test('offers the website check directly in Chat and handles an expired tab', async ({
  page,
}) => {
  await login(page);
  await sendMessage(page, 'E2E_WEBSITE_CHECK', { expectActive: false });
  const button = page.getByRole('button', { name: 'Finish website check' });
  await expect(button).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(button).toBeInViewport();
  const prepare = page.waitForRequest('**/api/chat/website-sign-in');
  await button.click();
  expect((await prepare).postDataJSON().operation).toBe('preparePrivateSignIn');
  const dialog = page.getByRole('dialog', { name: 'Finish website check' });
  await expect(dialog.getByRole('alert')).toContainText('This tab has closed');
  await dialog.getByRole('button', { name: 'Hide' }).click();
  await expect(button).toBeInViewport();
});

test('shows a website action in Chat and reads the result after approval', async ({
  page,
}) => {
  await login(page);
  await sendMessage(page, 'E2E_WEBSITE_REVIEW', { expectActive: false });
  const button = page.getByRole('button', { name: 'Review website action' });
  await expect(button).toBeInViewport();
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(button).toBeInViewport();
  await button.click();
  const review = page.getByRole('dialog', { name: 'Review website action' });
  await expect(review).toContainText('https://forms.example.org');
  await expect(review).toContainText('Send request');
  await expect(review).toContainText('CASE-712');
  const continuation = page.waitForRequest('**/api/chat/async');
  await review.getByRole('button', { name: 'Approve once' }).click();
  const body = (await continuation).postData()!;
  expect(body).toContain('I approved one website click.');
  expect(body).not.toContain('CASE-712');
  expect(body).not.toContain('a'.repeat(32));
  await expect(button).toBeHidden();
  await expect(
    page.getByText('Request received. Pending email confirmation.'),
  ).toBeVisible();
});

test('logs in through the real session boundary', async ({ page }) => {
  await login(page);

  const me = await browserGet(page, '/api/auth/me');
  expect(me.ok).toBeTruthy();
  expect(JSON.parse(me.body)).toMatchObject({
    authenticated: true,
    user: { username: 'e2e-user', name: 'E2E User' },
  });
});

test('leaves Queued after backend acceptance while the response body is silent', async ({
  page,
}) => {
  await login(page);
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const submitted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/api/chat/async'),
  );
  await sendMessage(page, 'E2E_SILENT_PREPARATION');
  const { jobId } = await (await submitted).json();
  await expect(
    page.getByRole('button', {
      name: 'Starting.... View agent activity',
      exact: true,
    }),
  ).toBeVisible({ timeout: 2500 });
  await expect(
    page.getByText('E2E silent preparation complete', { exact: true }),
  ).toHaveCount(0);
  const status = JSON.parse(
    (await browserGet(page, `/api/chat/async?jobId=${jobId}`)).body,
  );
  expect(status.status).toBe('streaming');
  expect(status.partialResponse || '').toBe('');
  await expect(
    page.getByText('E2E silent preparation complete', { exact: true }),
  ).toBeVisible();
});

test('deletes a history-only conversation through the real API and keeps it deleted after reload', async ({
  page,
}) => {
  await login(page);
  const target = {
    // Fixed IDs make a retry replace an interrupted attempt's fixtures instead
    // of merging duplicate rows into the durable per-user history.
    id: 'e2e-delete-history-target',
    name: 'History-only deletion regression',
    messages: [],
    folderId: null,
    updatedAt: Date.now(),
  };
  const survivor = {
    ...target,
    id: 'e2e-delete-history-survivor',
    name: 'Keep this conversation',
  };
  const saved = await page.evaluate(
    async ({ target, survivor }) => {
      const statuses = [];
      for (const [path, body] of [
        ['/api/session/conversationHistory', [target, survivor]],
        ['/api/session/selectedConversation', target],
      ] as const) {
        const response = await fetch(path, {
          method: 'PUT',
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        });
        statuses.push(response.status);
      }
      return statuses;
    },
    { target, survivor },
  );
  expect(saved).toEqual([204, 204]);

  const redis = new Redis(redisUrl);
  try {
    await page.reload();
    await expect(page.getByPlaceholder('Send a message...')).toBeVisible();
    await page
      .getByRole('button', { name: 'Toggle sidebar', exact: true })
      .click();
    await page
      .getByRole('navigation', { name: 'Conversation history' })
      .evaluate(async (history) => {
        const sidebar = history.closest('[aria-hidden="false"]');
        if (!sidebar) throw new Error('Open desktop sidebar was not found');
        // The row actions wrap while the sidebar animates from zero width. Wait
        // for that actual transition so the delete control cannot move mid-click.
        await Promise.allSettled(
          sidebar.getAnimations().map((animation) => animation.finished),
        );
      });
    const targetButton = page.getByRole('button', {
      name: target.name,
      exact: true,
    });
    await expect(targetButton).toBeVisible();
    expect(await redis.exists(`conversation:${target.id}`)).toBe(0);
    expect(
      await redis.sismember('user:e2e-user:conversations', target.id),
    ).toBe(0);

    await chooseConversationAction(page, target.name, 'Delete…');
    const [deletion] = await Promise.all([
      page.waitForResponse(
        (response) =>
          response.request().method() === 'DELETE' &&
          response.url().endsWith(`/api/conversations/${target.id}`),
      ),
      page.getByRole('button', { name: 'Confirm delete', exact: true }).click(),
    ]);
    expect(deletion.status()).toBe(200);
    await expect(targetButton).toHaveCount(0);
    await expect(
      page.getByRole('button', { name: survivor.name, exact: true }),
    ).toBeVisible();
    const history = await browserGet(page, '/api/session/conversationHistory');
    expect(
      JSON.parse(history.body).map(
        (conversation: { id: string }) => conversation.id,
      ),
    ).not.toContain(target.id);
    expect(await redis.exists('user:e2e-user:selectedConversation')).toBe(0);

    await page.reload();
    await expect(page.getByPlaceholder('Send a message...')).toBeVisible();
    await expect(targetButton).toHaveCount(0);
    const afterReload = await browserGet(
      page,
      '/api/session/conversationHistory',
    );
    expect(
      JSON.parse(afterReload.body).map(
        (conversation: { id: string }) => conversation.id,
      ),
    ).not.toContain(target.id);
  } finally {
    redis.disconnect();
  }
});

test('recovers owned chat history after index loss without replacing it with a stale selection', async ({
  page,
}) => {
  await login(page);
  const redis = new Redis(redisUrl);
  const id = 'e2e-recover-owned-history';
  const saved = {
    id,
    name: 'Recovered saved conversation',
    ownerId: 'e2e-user',
    folderId: null,
    updatedAt: Date.now(),
    messages: [
      { role: 'user', content: 'Recovered earlier question' },
      { role: 'assistant', content: 'Recovered complete answer' },
    ],
  };
  try {
    await redis.set(`conversation:${id}`, JSON.stringify(saved), 'EX', 120);
    await redis.sadd('user:e2e-user:conversations', id);
    await redis.del('user:e2e-user:conversationHistory');
    await redis.set(
      'user:e2e-user:selectedConversation',
      JSON.stringify({
        ...saved,
        messages: saved.messages.slice(-1),
      }),
      'EX',
      120,
    );

    await page.reload();
    await expect(
      page.getByText('Recovered earlier question', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByText('Recovered complete answer', { exact: true }),
    ).toBeVisible();
    const response = await browserGet(page, '/api/session/conversationHistory');
    expect(response.status).toBe(200);
    expect(
      JSON.parse(response.body).find((c: { id: string }) => c.id === id)
        ?.messages,
    ).toEqual(saved.messages);
    expect(await redis.ttl(`conversation:${id}`)).toBe(-1);

    const target = page.getByRole('button', { name: saved.name, exact: true });
    if (!(await target.isVisible())) {
      await page
        .getByRole('button', { name: 'Toggle sidebar', exact: true })
        .click();
    }
    await expect(target).toBeVisible();
    await page.reload();
    await expect(
      page.getByText('Recovered earlier question', { exact: true }),
    ).toBeVisible();

    const deleted = await page.evaluate(async (conversationId) => {
      const response = await fetch(`/api/conversations/${conversationId}`, {
        method: 'DELETE',
        credentials: 'include',
      });
      return response.status;
    }, id);
    expect(deleted).toBe(200);
    await page.reload();
    const after = await browserGet(page, '/api/session/conversationHistory');
    expect(
      JSON.parse(after.body).map((c: { id: string }) => c.id),
    ).not.toContain(id);
    await expect(target).toHaveCount(0);
  } finally {
    await redis.del(`conversation:${id}`);
    await redis.srem('user:e2e-user:conversations', id);
    redis.disconnect();
  }
});

test('streams a chat completion over the WebSocket path', async ({ page }) => {
  let websocketConnected = false;
  let chatTokenReceived = false;
  page.on('websocket', (socket) => {
    const url = new URL(socket.url());
    if (url.protocol !== 'wss:' || url.host !== new URL(page.url()).host)
      return;
    socket.on('framereceived', ({ payload }) => {
      const text = typeof payload === 'string' ? payload : payload.toString();
      if (text.includes('"type":"connected"')) websocketConnected = true;
      if (text.includes('"type":"chat_token"')) chatTokenReceived = true;
    });
  });

  await login(page);
  await expect.poll(() => websocketConnected).toBeTruthy();

  await sendMessage(page, 'E2E_STREAM');
  await expect(
    page.getByText('E2E streamed reply', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Stop generating' }),
  ).toBeHidden();

  expect(chatTokenReceived).toBeTruthy();
});

test('cancels active backend work through the durable job endpoint', async ({
  page,
}) => {
  await login(page);
  const jobCreated = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/api/chat/async'),
  );
  await sendMessage(page, 'E2E_CANCEL');
  const createdResponse = await jobCreated;
  expect(createdResponse.ok()).toBeTruthy();
  const { jobId } = await createdResponse.json();
  await expect(
    page.getByText('E2E cancellation pending', { exact: true }),
  ).toBeVisible();

  const activity = page
    .getByRole('button', { name: /View agent activity/ })
    .last();
  await expect(activity).toBeVisible();

  const cancelResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'DELETE' &&
      response.url().includes('/api/chat/async?jobId='),
  );
  await page.getByRole('button', { name: 'Stop generating' }).click();
  const canceled = await cancelResponse;
  expect(canceled.ok()).toBeTruthy();
  expect(await canceled.json()).toMatchObject({
    success: true,
    canceled: true,
  });
  await expect(
    page.getByRole('button', { name: 'Stop generating' }),
  ).toBeHidden();
  await expect
    .poll(async () => {
      const status = await browserGet(page, `/api/chat/async?jobId=${jobId}`);
      return JSON.parse(status.body).status;
    })
    .toBe('error');
  const status = JSON.parse(
    (await browserGet(page, `/api/chat/async?jobId=${jobId}`)).body,
  );
  expect(status.partialResponse).toBe('E2E cancellation pending');
  await page.reload();
  await expect(
    page.getByText('E2E cancellation pending', { exact: true }),
  ).toBeVisible();
});

test('keeps pending OAuth visible through sibling output and preserves that output on Stop', async ({
  page,
}) => {
  let siblingFinished = false;
  page.on('websocket', (socket) => {
    socket.on('framereceived', ({ payload }) => {
      const text = typeof payload === 'string' ? payload : payload.toString();
      if (
        text.includes('chat_intermediate_step') &&
        text.includes('oauth-sibling')
      )
        siblingFinished = true;
    });
  });
  await login(page);
  const created = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/api/chat/async'),
  );
  await sendMessage(page, 'E2E_OAUTH_SIBLING');
  const submission = await created;
  const { jobId } = await submission.json();
  const { conversationId } = submission.request().postDataJSON();
  const connect = page.getByRole('button', {
    name: 'Connect Google Workspace',
    exact: true,
  });
  await expect(connect).toBeVisible();
  await expect.poll(() => siblingFinished).toBe(true);
  const answer = 'Accepted output from the sibling tool.';
  await expect(page.getByText(answer, { exact: true })).toBeVisible();
  await expect(connect).toBeVisible();
  const waiting = JSON.parse(
    (await browserGet(page, `/api/chat/async?jobId=${jobId}`)).body,
  );
  expect(waiting).toMatchObject({
    status: 'oauth_required',
    oauthState: 'e2e-pending',
  });
  expect(waiting.intermediateSteps).toHaveLength(1);
  expect(JSON.stringify(waiting.intermediateSteps)).toContain(
    'Sibling research finished while authorization waits.',
  );
  // Lose the disposable live checkpoint while its stream reader still owns
  // this run. Neither Stop nor a later reload should discard completed work.
  const redis = new Redis(redisUrl);
  try {
    expect(await redis.del(`async-job-steps-v2:${jobId}`)).toBe(1);
  } finally {
    await redis.quit();
  }
  await page.getByRole('button', { name: 'Stop generating' }).click();
  await expect
    .poll(
      async () =>
        JSON.parse(
          (
            await browserGet(page, `/api/chat/async?jobId=${jobId}`)
          ).body,
        ).status,
    )
    .toBe('error');
  const stopped = JSON.parse(
    (await browserGet(page, `/api/chat/async?jobId=${jobId}`)).body,
  );
  expect(stopped.partialResponse).toBe(answer);
  expect(stopped.intermediateSteps).toEqual(waiting.intermediateSteps);
  await expect(connect).toBeHidden();
  await page.reload();
  await expect(page.getByText(answer, { exact: true })).toBeVisible();
  const saved = JSON.parse(
    (await browserGet(page, `/api/conversations/${conversationId}`)).body,
  );
  expect(saved.messages.at(-1).intermediateSteps).toEqual(
    waiting.intermediateSteps,
  );
});

for (const hasText of [true, false]) {
  test(`shows the saved result of a late error ${
    hasText ? 'with' : 'without'
  } partial text`, async ({ page }) => {
    await login(page);
    // The shared account reopens its last chat, including earlier errors.
    await page.getByRole('button', { name: 'New chat', exact: true }).click();
    const jobCreated = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/chat/async'),
    );
    await sendMessage(
      page,
      hasText ? 'E2E_LATE_ERROR' : 'E2E_LATE_ERROR_WITHOUT_TEXT',
    );
    const created = await jobCreated;
    const { jobId } = await created.json();
    const { conversationId } = created.request().postDataJSON();
    await expect
      .poll(async () => {
        return JSON.parse(
          (await browserGet(page, `/api/chat/async?jobId=${jobId}`)).body,
        ).status;
      })
      .toBe('error');

    const answer =
      'Research finding preserved before failure. Additional accepted finding.';
    const alert = page
      .getByRole('alert')
      .filter({ hasText: 'The response ended before it was complete.' });
    const responseLabel = hasText
      ? 'Partial response below.'
      : 'No response text to show.';
    const renderedAnswer = page.getByText(answer, { exact: true });
    const status = JSON.parse(
      (await browserGet(page, `/api/chat/async?jobId=${jobId}`)).body,
    );
    expect(status.partialResponse).toBe(hasText ? answer : '');
    const stored = JSON.parse(
      (await browserGet(page, `/api/conversations/${conversationId}`)).body,
    );
    const assistant = stored.messages.at(-1);
    expect(assistant.content).toBe(
      hasText ? answer : '[Error occurred before response was generated]',
    );
    expect(JSON.stringify(assistant.intermediateSteps)).toContain(
      'Full research evidence survives the late error.',
    );
    expect(assistant.errorMessages?.message).toBe(status.error);
    await expect(alert).toContainText(responseLabel);
    if (hasText) await expect(renderedAnswer).toBeVisible();
    else await expect(renderedAnswer).toHaveCount(0);

    await page.reload();
    await expect(alert).toContainText(responseLabel);
    await expect(
      page.getByText('[Error occurred before response was generated]', {
        exact: true,
      }),
    ).toHaveCount(0);
    if (hasText) await expect(renderedAnswer).toBeVisible();
    await expect(
      page.getByRole('button', { name: /View agent activity/ }).last(),
    ).toBeVisible();
  });
}

test('recovers a saved partial turn when its status expired during a history outage', async ({
  page,
}) => {
  await login(page);
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const accepted = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/api/chat/async'),
  );
  await sendMessage(page, 'E2E_LATE_ERROR');
  const submission = await accepted;
  const { jobId } = await submission.json();
  const { conversationId, turnId, assistantMessageId } = submission
    .request()
    .postDataJSON();
  const historyPath = `/api/conversations/${conversationId}`;
  const alert = page.getByRole('alert').filter({
    hasText: 'The response ended before it was complete.',
  });
  await expect(alert).toBeVisible();
  await page.reload();
  await expect(alert).toBeVisible();
  const saved = JSON.parse((await browserGet(page, historyPath)).body);
  const redis = new Redis(redisUrl);
  try {
    expect(await redis.del(`async-job-status:${jobId}`)).toBe(1);
  } finally {
    await redis.quit();
  }

  // Resume a tab that missed completion. Its first history read receives a
  // transient 503. Later requests go through the real authenticated routes.
  const counts = await page.evaluateHandle(
    ({ historyPath, jobId, conversationId, turnId, assistantMessageId }) => {
      const counts = { reads: 0, writes: 0 };
      const originalFetch = window.fetch.bind(window);
      window.fetch = (url, init) => {
        const path = new URL(
          url instanceof Request ? url.url : String(url),
          location.href,
        ).pathname;
        if (path === historyPath && (!init?.method || init.method === 'GET')) {
          if (++counts.reads === 1) {
            return Promise.resolve(new Response(null, { status: 503 }));
          }
        }
        if (
          (path === historyPath && init?.method === 'PUT') ||
          (path === '/api/chat/async' && init?.method === 'POST')
        )
          counts.writes++;
        return originalFetch(url, init);
      };
      localStorage.setItem(
        'asyncJobs_e2e-user',
        JSON.stringify([
          {
            jobId,
            conversationId,
            turnId,
            assistantMessageId,
            userId: 'e2e-user',
            timestamp: Date.now(),
          },
        ]),
      );
      document.dispatchEvent(new Event('visibilitychange'));
      return counts;
    },
    { historyPath, jobId, conversationId, turnId, assistantMessageId },
  );
  await expect
    .poll(() => counts.evaluate((v) => v.reads))
    .toBeGreaterThanOrEqual(2);
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('asyncJobs_e2e-user')))
    .toBe('[]');
  await expect(alert).toBeVisible();
  await expect(
    page.getByText('Response interrupted', { exact: true }),
  ).toBeAttached();
  await expect(
    page.getByText(saved.messages.at(-1).content, { exact: true }),
  ).toBeVisible();
  const recovered = JSON.parse((await browserGet(page, historyPath)).body);
  expect(recovered.messages.at(-1)).toEqual(saved.messages.at(-1));
  expect(await counts.evaluate((v) => v.writes)).toBe(0);
});

for (const truncated of [false, true]) {
  test(`preserves formatted output after ${
    truncated ? 'unexpected EOF' : 'completion'
  } and reload`, async ({ page }) => {
    await login(page);
    const jobCreated = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' &&
        response.url().endsWith('/api/chat/async'),
    );
    await sendMessage(
      page,
      `E2E_EXACT_WHITESPACE${truncated ? ' TRUNCATED' : ''}`,
    );
    const created = await jobCreated;
    const { jobId } = await created.json();
    const { conversationId } = created.request().postDataJSON();
    await expect
      .poll(
        async () =>
          JSON.parse(
            (
              await browserGet(page, `/api/chat/async?jobId=${jobId}`)
            ).body,
          ).status,
      )
      .toBe(truncated ? 'error' : 'completed');

    const answer = '    preserved_indentation()\n    café_😀\n\n';
    const status = JSON.parse(
      (await browserGet(page, `/api/chat/async?jobId=${jobId}`)).body,
    );
    expect(truncated ? status.partialResponse : status.fullResponse).toBe(
      answer,
    );
    if (truncated)
      expect(status.error).toBe(
        'Backend response stream ended before completion',
      );
    const stored = JSON.parse(
      (await browserGet(page, `/api/conversations/${conversationId}`)).body,
    );
    expect(stored.messages.at(-1).content).toBe(answer);
    expect(Boolean(stored.messages.at(-1).errorMessages)).toBe(truncated);
    await expect(
      page.locator('pre').filter({ hasText: 'preserved_indentation()' }).last(),
    ).toBeVisible();
    await page.reload();
    await expect(
      page.locator('pre').filter({ hasText: 'preserved_indentation()' }).last(),
    ).toBeVisible();
  });
}

test('rejects a second active job for the same conversation', async ({
  page,
}) => {
  await login(page);
  const jobCreated = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/api/chat/async'),
  );
  await sendMessage(page, 'E2E_CANCEL');
  const createdResponse = await jobCreated;
  expect(createdResponse.ok()).toBeTruthy();

  const submitted = createdResponse.request().postDataJSON() as {
    conversationId?: string;
  };
  expect(submitted.conversationId).toBeTruthy();
  const duplicate = await browserPost(page, '/api/chat/async', {
    conversationId: submitted.conversationId,
    conversationName: 'Concurrent submission check',
    messages: [{ role: 'user', content: 'This turn must be rejected' }],
  });
  expect(duplicate.status).toBe(409);
  expect(JSON.parse(duplicate.body)).toMatchObject({
    reason: 'conversation_job_active',
  });

  const cancelResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'DELETE' &&
      response.url().includes('/api/chat/async?jobId='),
  );
  await page.getByRole('button', { name: 'Stop generating' }).click();
  expect((await cancelResponse).ok()).toBeTruthy();
});

test('streams a Unicode multipart document to S3 storage and reads the stored bytes', async ({
  page,
}) => {
  await login(page);
  const filename = 'e2e-文档🙂.txt';
  const contents = 'a'.repeat(1023) + '文档🙂\n';
  const uploadResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' &&
      response.url().endsWith('/api/session/documentStorage'),
  );

  await page.locator('input[type="file"]').setInputFiles({
    name: filename,
    mimeType: 'text/plain',
    buffer: Buffer.from(contents),
  });

  const uploaded = await uploadResponse;
  expect(uploaded.ok()).toBeTruthy();
  const reference = (await uploaded.json()) as {
    documentId: string;
    sessionId: string;
    userId: string;
  };
  expect(reference.userId).toBe('e2e-user');
  await expect(page.getByText(filename, { exact: true }).last()).toBeVisible();
  await expect(
    page.locator('select option[value="e2e_user_private"]'),
  ).toHaveText('E2E private knowledge base');

  const stored = await browserGet(
    page,
    `/api/session/documentStorage?documentId=${encodeURIComponent(
      reference.documentId,
    )}&sessionId=${encodeURIComponent(reference.sessionId)}`,
  );
  expect(stored.ok).toBeTruthy();
  expect(stored.body).toBe(contents);
});

test('approves one exact MCP action without another model turn', async ({
  page,
}) => {
  await login(page);
  // Serial retries replay earlier tests against the same durable E2E user.
  // Isolate this fixture so prior attempts cannot duplicate approval cards.
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const redis = new Redis(redisUrl);
  const requestId = 'e2e_approval_request_123';
  const canonicalArguments = '{"document_id":"doc-e2e","text":"hello"}';
  const safeUser = createHash('sha256')
    .update('e2e-user')
    .digest('hex')
    .slice(0, 16);
  const pendingKey = `approval-pending:${safeUser}:${requestId}`;
  const statusKey = `mcp-approval-status:${safeUser}:${requestId}`;
  const approval = {
    request_id: requestId,
    user_id: 'e2e-user',
    action_type: 'mcp_mutation',
    action: 'Update Google document doc-e2e (1 KiB payload)',
    reason: 'This document mutation needs an explicit human decision.',
    target: 'doc-e2e',
    server_name: 'docs_mcp_server',
    tool_name: 'update_doc',
    canonical_arguments: canonicalArguments,
    arguments_sha256: createHash('sha256')
      .update(canonicalArguments)
      .digest('hex'),
    created_at: Math.floor(Date.now() / 1000),
  };
  const staleTokenKeys = await redis.keys(`approval:${safeUser}:*`);
  if (staleTokenKeys.length > 0) await redis.del(...staleTokenKeys);
  await redis.del(pendingKey, statusKey);
  await redis.setex(pendingKey, 300, JSON.stringify(approval));

  await sendMessage(page, 'E2E_APPROVAL_REQUEST', { expectActive: false });
  await expect(
    page.getByText('Update Google document doc-e2e (1 KiB payload)', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Stop generating' }),
  ).toBeHidden();

  await page.getByRole('button', { name: 'Approve' }).click();
  // The executed call's output replaces the prompt in the conversation.
  await expect(
    page.getByText('Updated document doc-e2e (revision 2).').first(),
  ).toBeVisible();
  await expect(
    page.getByText('The operation completed, but its output is unavailable.'),
  ).toHaveCount(0);
  await expect(
    page.getByText('This model-generated approval prose must not be shown.'),
  ).toBeHidden();
  await expect(
    page.getByRole('button', { name: 'Stop generating' }),
  ).toBeHidden();

  expect(await redis.exists(pendingKey)).toBe(0);
  const tokenKeys = await redis.keys(`approval:${safeUser}:*`);
  expect(tokenKeys).toHaveLength(1);
  await redis.del(...tokenKeys);
  await redis.quit();
});

test('falls back to polling when WebSocket is unavailable', async ({
  page,
}) => {
  await setWebsocketState('stop');
  await login(page);

  const polled = page.waitForResponse(isJobStatusGet);
  await sendMessage(page, 'E2E_UNAVAILABLE');
  expect((await polled).ok()).toBeTruthy();
  await expect(
    page.getByText('E2E polling fallback reply', { exact: true }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Stop generating' }),
  ).toBeHidden();
});

test('recovers a completion by polling after a live WebSocket disconnect', async ({
  page,
}) => {
  await login(page);
  await sendMessage(page, 'E2E_DISCONNECT');
  await expect(
    page.getByText('E2E before disconnect', { exact: true }),
  ).toBeVisible();

  const polled = page.waitForResponse(isJobStatusGet);
  await setWebsocketState('stop');
  expect((await polled).ok()).toBeTruthy();
  await expect(
    page.getByText('E2E before disconnect recovered by polling', {
      exact: true,
    }),
  ).toBeVisible();
  await expect(
    page.getByRole('button', { name: 'Stop generating' }),
  ).toBeHidden();
});

test('loads a saved automation edition on demand and expands the original page', async ({
  page,
}) => {
  await login(page);
  const redis = new Redis(redisUrl);
  const prefix = 'autonomy:e2e-user:charter:';
  const id = 'run_' + crypto.randomUUID().replaceAll('-', '');
  const keys = [prefix + 'state', prefix + 'config', prefix + 'document:' + id];
  const previous = await redis.mget(...keys);
  const now = Date.now();
  const html =
    '<!doctype html><html><body><h1>Morning edition</h1>' +
    'Weather. '.repeat(2500) +
    '<p>End of edition</p></body></html>';
  const content = '```html\n' + html + '\n```';
  const task = {
    id: 'latest',
    kind: 'automation',
    responsibility: 'automations',
    status: 'completed',
    runId: id,
    payload: { ruleId: 'news' },
    dueAt: now,
    updatedAt: now,
    createdAt: now,
    attempts: 1,
    outcome: {
      status: 'completed',
      summary: 'Your newspaper.',
      reportVersion: 1,
    },
  };
  const state = {
    version: 2,
    actions: { latest: task },
    proposals: {},
    notes: {},
    schedules: {},
    summaries: [],
    records: {},
    reported: {},
    runs: [
      {
        ...task,
        actionId: task.id,
        id,
        startedAt: now,
        completedAt: now,
        documentDigest: createHash('sha256').update(content).digest('hex'),
      },
    ],
  };
  const config = {
    responsibilities: {
      automations: {
        rules: [
          {
            id: 'news',
            title: 'Daily summary',
            instructions: 'Render my newspaper.',
            allowedTools: ['briefing_renderer_tool'],
          },
        ],
      },
    },
  };
  try {
    await redis.mset(
      keys[0],
      JSON.stringify(state),
      keys[1],
      JSON.stringify(config),
      keys[2],
      content,
    );
    await navigate(page, 'Autonomy');
    const result = page.getByRole('group', { name: 'Daily summary' });
    const preview = 'iframe[title="HTML Preview"]';
    await expect(result.locator(preview)).toHaveAttribute('srcdoc', html);
    await result.getByRole('button', { name: 'View fullscreen' }).click();
    const viewer = page.getByRole('dialog', { name: 'Response document' });
    await expect(
      viewer.frameLocator(preview).getByText('End of edition'),
    ).toBeVisible();
    await viewer.getByRole('button', { name: 'Close fullscreen' }).click();
    await expect(result.getByText('Your newspaper.')).toBeVisible();
    await redis.del(keys[2]);
    await result.getByText('Run history and evidence').click();
    await expect(
      result.getByText('Document unavailable.', { exact: false }),
    ).toBeVisible();
    await expect(result.getByText('Your newspaper.')).toHaveCount(2);
  } finally {
    for (const [i, key] of keys.entries()) {
      const value = previous[i];
      if (value === null) await redis.del(key);
      else await redis.set(key, value);
    }
    redis.disconnect();
  }
});

test('reopens a saved automation discussion after a streamed follow-up and reload', async ({
  page,
}) => {
  await login(page);
  const redis = new Redis(redisUrl);
  const key = 'autonomy:e2e-user:charter:state';
  const previous = await redis.get(key);
  let conversationId: string | undefined;
  const time = Date.now();
  const outcome = {
    status: 'completed',
    summary: 'Document search answered the health check.',
    evidence: [
      {
        description: 'One test lookup succeeded.',
        reference: 'private-reference',
      },
    ],
  };
  const action = {
    id: 'check',
    kind: 'cluster_maintenance',
    responsibility: 'cluster',
    status: 'completed',
    outcome,
    dueAt: time,
    createdAt: time,
    updatedAt: time,
    attempts: 1,
    payload: {},
  };
  const saved = JSON.stringify({
    version: 2,
    actions: { check: action },
    schedules: {},
    records: {},
    proposals: {},
    notes: {},
    summaries: [],
    reported: {},
    runs: [
      {
        ...action,
        id: 'e2e-health',
        actionId: action.id,
        startedAt: time,
        completedAt: time,
      },
    ],
  });
  try {
    await redis.set(key, saved);
    await navigate(page, 'Autonomy');
    await chooseAutomationArea(page, 'System health');
    const opened = page.waitForResponse((response) =>
      response.url().endsWith('/api/autonomy/discuss'),
    );
    await page.getByRole('button', { name: 'Discuss in chat' }).click();
    const discussion = await (await opened).json();
    conversationId = discussion.id;
    expect(JSON.stringify(discussion)).not.toContain('private-reference');
    const result = page.getByRole('article', {
      name: 'Saved automation result',
    });
    await expect(result).toContainText(outcome.summary);
    await expect(result).toContainText('One test lookup succeeded.');
    await page
      .getByRole('textbox', { name: 'Message', exact: true })
      .fill('E2E_STREAM');
    await page.getByRole('button', { name: 'Send message' }).click();
    const reply = page.getByText('E2E streamed reply', { exact: true });
    await expect(reply).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Stop generating' }),
    ).toBeHidden();
    await page.reload();
    await expect(result).toContainText(outcome.summary);
    await expect(page.getByText('Saved result · Tools off')).toBeVisible();
    await expect(reply).toBeVisible();
    expect(await redis.get(key)).toBe(saved);
  } finally {
    if (previous === null) await redis.del(key);
    else await redis.set(key, previous);
    if (conversationId) {
      await redis.del(`conversation:${conversationId}`);
      await redis.srem('user:e2e-user:conversations', conversationId);
    }
    redis.disconnect();
  }
});

test('resumes the GitHub patch after each approval and stops at the next write', async ({
  page,
}) => {
  await login(page);
  await page.getByRole('button', { name: 'New chat', exact: true }).click();
  const redis = new Redis(redisUrl);
  const user = 'e2e-user';
  const prefix = createHash('sha256').update(user).digest('hex').slice(0, 16);
  const args = '{"repo":"example"}';
  const tools = ['fork_repository', 'create_branch', 'push_files'];
  const calls: string[] = [];
  const resumes: string[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    if (request.url().includes('/api/mcp-approvals/'))
      calls.push(request.url().split('/').at(-1)!);
    if (
      request.url().endsWith('/api/chat/async') &&
      request.postDataJSON().resumeApprovalId
    )
      resumes.push(request.postDataJSON().resumeApprovalId);
  });
  try {
    for (const tool of tools) {
      const id = 'e2e_github_' + tool;
      await redis.del('mcp-approval-status:' + prefix + ':' + id);
      await redis.setex(
        'approval-pending:' + prefix + ':' + id,
        300,
        JSON.stringify({
          request_id: id,
          user_id: user,
          action_type: 'mcp_mutation',
          action: 'Review ' + tool,
          reason: 'Approve this exact action.',
          target: 'sample/example',
          server_name: 'github_mcp_server',
          tool_name: tool,
          canonical_arguments: args,
          arguments_sha256: createHash('sha256').update(args).digest('hex'),
          created_at: Math.floor(Date.now() / 1000),
        }),
      );
    }
    await sendMessage(page, 'E2E_GITHUB_PATCH', { expectActive: false });
    for (const [index, tool] of tools.entries()) {
      await expect(
        page.getByText('Review ' + tool, { exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Stop generating' }),
      ).toBeHidden();
      expect(calls).toHaveLength(index);
      await page.getByRole('button', { name: 'Approve', exact: true }).click();
      await expect(
        page.getByText(
          ['Fork created', 'Branch created', 'Changes committed'][index],
          { exact: true },
        ),
      ).toBeVisible();
      await expect(
        page.getByRole('button', { name: 'Stop generating' }),
      ).toBeVisible();
    }
    await expect(
      page.getByText('Verified the patch on the new branch.', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Stop generating' }),
    ).toBeHidden();
    await page.reload();
    await expect(
      page.getByText('Verified the patch on the new branch.', { exact: true }),
    ).toBeVisible();
    await expect(
      page.getByRole('button', { name: 'Continue task' }),
    ).toBeHidden();
    expect(calls).toEqual(tools.map((tool) => 'e2e_github_' + tool));
    expect(resumes).toEqual(calls);
  } finally {
    await redis.quit();
  }
});
