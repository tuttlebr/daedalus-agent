import { createHash } from 'node:crypto';
import http from 'node:http';

const port = Number(process.env.E2E_MOCK_BACKEND_PORT || 18000);
const internalToken =
  process.env.DAEDALUS_INTERNAL_API_TOKEN || 'e2e-internal-token';
const trustedUser = process.env.AUTH_USERNAME || 'e2e-user';

function json(res, status, value) {
  const body = JSON.stringify(value);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function hasTrustedContext(req, res) {
  if (
    req.headers['x-daedalus-internal-token'] !== internalToken ||
    req.headers['x-user-id'] !== trustedUser
  ) {
    json(res, 401, { error: 'trusted request context required' });
    return false;
  }
  return true;
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
}

function lastPrompt(body) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (
      message?.role === 'user' &&
      typeof message.content === 'string' &&
      !message.content.startsWith('[IDENTITY]') &&
      !message.content.startsWith('[SOURCE_POLICY]')
    ) {
      return message.content;
    }
  }
  return '';
}

// Every chat request the frontend worker sent, for compatibility API tests
// that must prove what reached (or never reached) the backend.
const chatRequests = [];
const websiteReviews = new Map();
const githubWrites = ['fork_repository', 'create_branch', 'push_files'];

function recordChatRequest(req, body, res) {
  const entry = {
    prompt: lastPrompt(body),
    userId: req.headers['x-user-id'],
    conversationId: req.headers['x-conversation-id'] || null,
    executionScope: req.headers['x-daedalus-execution-scope'] || null,
    responseMode: body.response_mode ?? null,
    roles: (Array.isArray(body.messages) ? body.messages : []).map(
      (message) => message?.role,
    ),
    tags: (Array.isArray(body.messages) ? body.messages : [])
      .map((message) =>
        typeof message?.content === 'string'
          ? message.content.match(/^\[[A-Z_]+\]/)?.[0]
          : undefined,
      )
      .filter(Boolean),
    closed: false,
  };
  chatRequests.push(entry);
  res.once('close', () => {
    entry.closed = true;
  });
}

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sendToken(res, content) {
  res.write(
    `data: ${JSON.stringify({
      choices: [{ delta: { content } }],
    })}\n\n`,
  );
}

async function streamChat(req, res) {
  const body = await readJson(req);
  const prompt = lastPrompt(body);
  recordChatRequest(req, body, res);
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.flushHeaders();

  if (prompt.includes('E2E_WEBSITE_CHECK')) {
    res.write(
      `intermediate_data: ${JSON.stringify({
        name: 'Function Complete: browser_tool',
        id: 'verification-tab',
        parent_id: 'root',
        payload: JSON.stringify({
          url: 'https://example.org/',
          websiteCheck: 'human',
        }),
      })}\n\n`,
    );
    sendToken(res, 'The website needs you to complete a check.');
    return res.end('data: [DONE]\n\n');
  }

  if (prompt.includes('E2E_WEBSITE_REVIEW')) {
    websiteReviews.set(req.headers['x-conversation-id'], 'a'.repeat(32));
    sendToken(res, 'Review the website action in Chat. ');
    sendToken(res, 'The final click is waiting for your approval.');
    return res.end('data: [DONE]\n\n');
  }

  if (prompt.startsWith('I approved one website click.')) {
    sendToken(res, 'Request received. Pending email confirmation.');
    return res.end('data: [DONE]\n\n');
  }

  if (prompt.includes('E2E_COMPAT_ANSWER')) {
    // The final answer, the backend's run usage, then its terminal event.
    sendToken(
      res,
      'Compat answer: café ✓ 👋 [artifact](/api/generated-image/e2e-image)',
    );
    res.write(
      `event: usage\ndata: ${JSON.stringify({
        model_calls: 2,
        tool_calls: 1,
        input_tokens: 321,
        output_tokens: 45,
        cached_tokens: 21,
        reported_input_tokens: 321,
        reported_output_tokens: 45,
        reported_cached_tokens: 21,
        reported_usage_calls: 2,
      })}\n\n`,
    );
    res.end(
      `event: message\ndata: ${JSON.stringify({
        choices: [
          {
            index: 0,
            delta: {},
            finish_reason: 'stop',
            daedalus_terminal: true,
          },
        ],
      })}\n\ndata: [DONE]\n\n`,
    );
    return;
  }

  if (prompt.includes('E2E_SILENT_PREPARATION')) {
    // Accepted headers, then preparation/reasoning with no SSE body yet.
    await wait(4000);
    if (res.destroyed) return;
    sendToken(res, 'E2E silent preparation complete');
    res.end('data: [DONE]\n\n');
    return;
  }

  if (body.messages?.some((m) => m.content === 'E2E_GITHUB_PATCH')) {
    const results = body.messages.filter(
      (m) =>
        m.role === 'assistant' &&
        m.content.startsWith(
          'Approved operation completed: github_mcp_server.',
        ),
    );
    if (results.length) {
      if (
        !prompt.startsWith('Continue the original user request') ||
        !results.every((m, i) =>
          m.content.includes('saved-' + githubWrites[i]),
        ) ||
        req.headers['x-daedalus-approval-token']
      ) {
        sendToken(res, 'Invalid continuation');
        return res.end('data: [DONE]\n\n');
      }
      await wait(900);
    }
    const toolName = githubWrites[results.length];
    if (!toolName) {
      sendToken(res, 'Verified the patch on the new branch.');
    } else {
      const marker =
        '<!--daedalus-mcp-approval:' +
        Buffer.from(
          JSON.stringify({
            version: 1,
            requestId: 'e2e_github_' + toolName,
            serverName: 'github_mcp_server',
            toolName,
            target: 'sample/example',
            summary: 'Review ' + toolName,
            argumentsSha256: createHash('sha256')
              .update('{"repo":"example"}')
              .digest('hex'),
          }),
        ).toString('base64url') +
        '-->';
      res.write(
        'event: mcp_approval_required\ndata: ' +
          JSON.stringify({ marker }) +
          '\n\n',
      );
    }
    return res.end('data: [DONE]\n\n');
  }

  if (prompt.includes('E2E_APPROVAL_REQUEST')) {
    const canonicalArguments = '{"document_id":"doc-e2e","text":"hello"}';
    const argumentsSha256 = createHash('sha256')
      .update(canonicalArguments)
      .digest('hex');
    const marker = `<!--daedalus-mcp-approval:${Buffer.from(
      JSON.stringify({
        version: 1,
        requestId: 'e2e_approval_request_123',
        serverName: 'docs_mcp_server',
        toolName: 'update_doc',
        target: 'doc-e2e',
        summary: 'Update Google document doc-e2e (1 KiB payload)',
        argumentsSha256,
      }),
    ).toString('base64url')}-->`;
    // The runtime masks the gated tool's result in tool history and ends the
    // run with its own approval event carrying the marker.
    res.write(
      `intermediate_data: ${JSON.stringify({
        name: 'Function Complete: <docs_mcp_server__update_doc>',
        id: 'approval-tool-1',
        parent_id: 'root',
        payload: 'Waiting at the approval boundary.',
      })}\n\n`,
    );
    res.write(
      `event: mcp_approval_required\ndata: ${JSON.stringify({ marker })}\n\n`,
    );
    // A real backend may begin another model iteration before HTTP
    // cancellation arrives. The stream worker must ignore this frame.
    sendToken(res, 'This model-generated approval prose must not be shown.');
    res.end('data: [DONE]\n\n');
    return;
  }

  if (prompt.includes('E2E_OAUTH_SIBLING')) {
    res.write(
      'event: oauth_required\ndata: {"auth_url":"https://accounts.google.com/auth","oauth_state":"e2e-pending"}\n\n',
    );
    await wait(1000);
    if (res.destroyed) return;
    sendToken(res, 'Accepted output from the sibling tool.');
    res.write(
      `intermediate_data: ${JSON.stringify({
        name: 'Function Complete: <research>',
        id: 'oauth-sibling',
        parent_id: 'root',
        payload: 'Sibling research finished while authorization waits.',
      })}\n\n`,
    );
    const keepAlive = setInterval(() => res.write(': waiting\n\n'), 5_000);
    res.once('close', () => clearInterval(keepAlive));
    return;
  }

  if (prompt.includes('E2E_CANCEL')) {
    sendToken(res, 'E2E cancellation pending');
    const keepAlive = setInterval(() => res.write(': waiting\n\n'), 5_000);
    res.once('close', () => clearInterval(keepAlive));
    return;
  }

  if (prompt.includes('E2E_LATE_ERROR')) {
    const hasText = !prompt.includes('WITHOUT_TEXT');
    if (hasText) sendToken(res, 'Research finding preserved before failure.');
    res.write(
      `intermediate_data: ${JSON.stringify({
        name: 'Function Complete: <research>',
        id: 'research-preserved',
        parent_id: 'root',
        payload: 'Full research evidence survives the late error.',
      })}\n\n`,
    );
    await wait(1000);
    if (hasText) sendToken(res, ' Additional accepted finding.');
    res.end(
      `event: error\ndata: ${JSON.stringify({
        error: {
          message:
            'Agent execution failed; completed output has been preserved',
        },
      })}\n\n`,
    );
    return;
  }

  if (prompt.includes('E2E_EXACT_WHITESPACE')) {
    sendToken(res, '    preserved_indentation()\n    café_😀\n\n');
    await wait(1000);
    res.end(prompt.includes('TRUNCATED') ? '' : 'data: [DONE]\n\n');
    return;
  }

  if (prompt.includes('E2E_DISCONNECT')) {
    sendToken(res, 'E2E before disconnect');
    await wait(2_500);
    if (res.destroyed) return;
    sendToken(res, ' recovered by polling');
    res.end('data: [DONE]\n\n');
    return;
  }

  if (prompt.includes('E2E_UNAVAILABLE')) {
    await wait(300);
    sendToken(res, 'E2E polling fallback reply');
    res.end('data: [DONE]\n\n');
    return;
  }

  if (prompt.includes('E2E_HTML')) {
    const photo =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR4' +
      'nGNUzlvKwMDAxMDAwMDAAAAOMAE6oWWQPwAAAABJRU5ErkJggg==';
    sendToken(
      res,
      `<!doctype html><html><head><style>body{font-family:system-ui;padding:24px}h1{color:rgb(255,0,0)}</style></head><body><h1>Formatted HTML</h1><figure><img alt="Embedded source photo" src="${photo}"><figcaption>Source photo caption</figcaption></figure><p>${'Preview parity. '.repeat(
        100,
      )}</p></body></html>`,
    );
    res.end('data: [DONE]\n\n');
    return;
  }

  if (prompt.includes('E2E_LONG_MARKDOWN')) {
    const paragraphs = Array.from(
      { length: 40 },
      (_, index) =>
        `Paragraph ${index + 1} keeps the document tall and readable.`,
    ).join('\n\n');
    sendToken(
      res,
      `# Formatted Markdown\n\n| Column A | Column B |\n| --- | --- |\n| One | Two |\n\n${paragraphs}`,
    );
    res.end('data: [DONE]\n\n');
    return;
  }

  const tokens = ['E2E ', 'streamed ', 'reply'];
  for (const token of tokens) {
    await wait(300);
    if (res.destroyed) return;
    sendToken(res, token);
  }
  res.end('data: [DONE]\n\n');
}

async function streamDocumentIngest(req, res) {
  const body = await readJson(req);
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  res.write(
    `event: progress\ndata: ${JSON.stringify({
      completed: 0,
      total: Array.isArray(body.documentRefs) ? body.documentRefs.length : 1,
      current: 'e2e-document.txt',
      currentIndex: 1,
      percent: 50,
      phase: 'indexing',
      message: 'Indexing deterministic document',
    })}\n\n`,
  );
  await wait(200);
  res.end(
    `event: complete\ndata: ${JSON.stringify({
      output: `E2E ingestion completed for ${
        body.collection_name || 'unknown'
      }`,
    })}\n\n`,
  );
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', `http://${req.headers.host}`);

  if (url.pathname === '/health') {
    return json(res, 200, { status: 'ok' });
  }

  if (url.pathname === '/v1/browser/sign-in' && req.method === 'POST') {
    if (!hasTrustedContext(req, res)) return;
    const body = await readJson(req);
    if (body.operation !== 'preparePrivateSignIn') return json(res, 400, {});
    return json(res, 422, { reason: 'no-tab' });
  }

  if (url.pathname === '/v1/browser/review' && req.method === 'POST') {
    if (!hasTrustedContext(req, res)) return;
    const chat = req.headers['x-conversation-id'];
    const reviewId = websiteReviews.get(chat);
    if (!chat || !reviewId) return json(res, 422, { reason: 'no-review' });
    const body = await readJson(req);
    if (body.operation === 'reviewAction')
      return json(res, 200, {
        reviewId,
        site: 'https://forms.example.org',
        origin: 'https://forms.example.org',
        destination: 'https://forms.example.org',
        label: 'Send request',
        fields: [{ label: 'Ticket', value: 'CASE-712' }],
      });
    if (body.reviewId !== reviewId || body.operation !== 'approveAction')
      return json(res, 400, {});
    websiteReviews.delete(chat);
    return json(res, 200, { clicked: true });
  }

  // Test-only ledger on the loopback mock; the real backend has no such route.
  if (url.pathname === '/__e2e/chat-requests' && req.method === 'GET') {
    const marker = url.searchParams.get('marker') || '';
    return json(
      res,
      200,
      chatRequests.filter((entry) => entry.prompt.includes(marker)),
    );
  }

  if (url.pathname === '/docs' && req.method === 'HEAD') {
    if (!hasTrustedContext(req, res)) return;
    res.writeHead(200);
    return res.end();
  }

  if (url.pathname === '/v1/metadata/collections' && req.method === 'GET') {
    if (!hasTrustedContext(req, res)) return;
    return json(res, 200, {
      databaseName: 'daedalus_e2e',
      userCollection: {
        name: 'e2e_user_private',
        displayName: 'E2E private knowledge base',
        scope: 'user',
        exists: true,
        readable: true,
        writable: true,
      },
      sharedCollections: [],
      writableCollections: [
        {
          name: 'e2e_user_private',
          displayName: 'E2E private knowledge base',
          scope: 'user',
          exists: true,
          readable: true,
          writable: true,
        },
      ],
    });
  }

  if (url.pathname === '/v1/chat/completions' && req.method === 'POST') {
    if (!hasTrustedContext(req, res)) return;
    try {
      return await streamChat(req, res);
    } catch (error) {
      if (!res.headersSent)
        return json(res, 500, { error: 'Mock backend request failed' });
      return res.destroy(error instanceof Error ? error : undefined);
    }
  }

  if (
    req.method === 'POST' &&
    url.pathname.startsWith('/v1/mcp-approvals/e2e_github_')
  ) {
    if (!hasTrustedContext(req, res)) return;
    const body = await readJson(req);
    if (
      !req.headers['x-daedalus-approval-token'] ||
      body.server_name !== 'github_mcp_server' ||
      !githubWrites.includes(body.tool_name) ||
      url.pathname !==
        '/v1/mcp-approvals/e2e_github_' + body.tool_name + '/execute'
    ) {
      return json(res, 409, { error: 'Missing GitHub approval' });
    }
    return json(res, 200, {
      status: 'completed',
      result: { content: 'saved-' + body.tool_name },
    });
  }

  if (
    url.pathname === '/v1/mcp-approvals/e2e_approval_request_123/execute' &&
    req.method === 'POST'
  ) {
    if (!hasTrustedContext(req, res)) return;
    const body = await readJson(req);
    if (
      !req.headers['x-daedalus-approval-token'] ||
      body.server_name !== 'docs_mcp_server' ||
      body.tool_name !== 'update_doc'
    ) {
      return json(res, 409, { error: 'exact approval binding missing' });
    }
    // Same shape as the Rust execute route: the tool output travels as
    // `content` beside the exact call binding.
    return json(res, 200, {
      executionId: 'e2e-execution-1',
      status: 'completed',
      result: {
        status: 'completed',
        serverName: body.server_name,
        toolName: body.tool_name,
        argumentsSha256: body.arguments_sha256,
        content: 'Updated document doc-e2e (revision 2).',
      },
    });
  }

  if (url.pathname === '/v1/documents/ingest/stream' && req.method === 'POST') {
    if (!hasTrustedContext(req, res)) return;
    try {
      return await streamDocumentIngest(req, res);
    } catch (error) {
      if (!res.headersSent)
        return json(res, 500, { error: 'Mock backend request failed' });
      return res.destroy(error instanceof Error ? error : undefined);
    }
  }

  return json(res, 404, { error: 'not found' });
});

server.listen(port, '127.0.0.1', () => {
  console.log(`[e2e-backend] listening on http://127.0.0.1:${port}`);
});

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => server.close(() => process.exit(0)));
}
