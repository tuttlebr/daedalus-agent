import handler from '@/pages/api/images/jobs';

import { imageContext } from '../../../fixtures/imageContext';

import { updateJsonAtomically } from '@/server/atomicJson';
import { jsonGet } from '@/server/session/redis';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  store: new Map<string, any>(),
  buildBackendUrl: vi.fn(),
  getBackendHost: vi.fn(),
  getStorageSessionId: vi.fn(),
  requireAuthenticatedUser: vi.fn(),
  resolveTimezoneFromHeaders: vi.fn(),
  withInternalBackendAuth: vi.fn(),
  withTimezoneHeader: vi.fn(),
  enforceRateLimit: vi.fn(),
  ruleFromEnv: vi.fn(),
  fetch: vi.fn(),
}));

vi.mock('@/utils/app/backendApi', () => ({
  buildBackendUrl: mocks.buildBackendUrl,
  getBackendHost: mocks.getBackendHost,
}));

vi.mock('@/utils/server/backendAuth', () => ({
  resolveTimezoneFromHeaders: mocks.resolveTimezoneFromHeaders,
  withInternalBackendAuth: mocks.withInternalBackendAuth,
  withTimezoneHeader: mocks.withTimezoneHeader,
}));

vi.mock('@/server/session/_utils', () => ({
  getStorageSessionId: mocks.getStorageSessionId,
  requireAuthenticatedUser: mocks.requireAuthenticatedUser,
}));

vi.mock('@/server/session/redis', () => ({
  jsonDel: vi.fn(async (key: string) => mocks.store.delete(key)),
  jsonGet: vi.fn(async (key: string) => mocks.store.get(key) ?? null),
  jsonSetWithExpiry: vi.fn(async (key: string, value: any) => {
    mocks.store.set(key, value);
  }),
  sessionKey: vi.fn((parts: Array<string | undefined | null>) =>
    parts.filter(Boolean).join(':'),
  ),
}));

vi.mock('@/server/rateLimit', () => ({
  enforceRateLimit: mocks.enforceRateLimit,
  ruleFromEnv: mocks.ruleFromEnv,
}));

// Atomic persistence is covered against real Redis in jobRecovery.integration.
// Keep this suite focused on the actual route/provider protocol and ownership.
vi.mock('@/server/atomicJson', () => ({
  updateJsonAtomically: vi.fn(
    async (
      key: string,
      update: (value: any) => any,
      _ttl: number,
      options?: any,
    ) => {
      const next = await update(mocks.store.get(key) ?? null);
      if (next !== null) {
        const related = options?.related;
        if (related)
          mocks.store.set(
            related.key,
            related.update(mocks.store.get(related.key)),
          );
        mocks.store.set(key, next);
      }
      return next;
    },
  ),
}));

function createMockReqRes(
  method: string,
  body: unknown = {},
  query: Record<string, string> = {},
) {
  const req = {
    method,
    body,
    query,
    headers: { timezone: 'America/Detroit' },
  } as any;
  const res = {
    status: vi.fn().mockReturnThis(),
    json: vi.fn().mockReturnThis(),
    setHeader: vi.fn(),
  } as any;
  return { req, res };
}

async function drainUntil(predicate: () => boolean) {
  for (let i = 0; i < 20; i++) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  expect(predicate()).toBe(true);
}

describe('/api/images/jobs', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.store.clear();
    mocks.buildBackendUrl.mockImplementation(
      ({ pathOverride }: { pathOverride: string }) =>
        `http://backend.test${pathOverride}`,
    );
    mocks.getBackendHost.mockReturnValue('http://backend.test');
    mocks.getStorageSessionId.mockReturnValue('session-1');
    mocks.requireAuthenticatedUser.mockResolvedValue({ username: 'alice' });
    mocks.resolveTimezoneFromHeaders.mockReturnValue('America/Detroit');
    mocks.withTimezoneHeader.mockImplementation(
      (headers: Record<string, string>, timezone: string) => ({
        ...headers,
        'x-timezone': timezone,
      }),
    );
    mocks.withInternalBackendAuth.mockImplementation(
      (headers: Record<string, string>) => headers,
    );
    mocks.ruleFromEnv.mockReturnValue({
      name: 'image-job',
      limit: 5,
      windowSeconds: 60,
    });
    mocks.enforceRateLimit.mockResolvedValue(true);
    vi.stubGlobal('fetch', mocks.fetch);
  });

  it('recovers an acknowledged submission only within the owning session', async () => {
    const submissionId = '00000000-0000-4000-8000-000000000002';
    mocks.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ imageIds: ['result'] }), {
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const start = createMockReqRes('POST', { prompt: 'fixture', submissionId });
    await handler(start.req, start.res);
    const { jobId } = start.res.json.mock.calls[0][0];
    await drainUntil(
      () => mocks.store.get('image-job:' + jobId)?.status === 'completed',
    );
    const own = createMockReqRes('GET', {}, { submissionId });
    await handler(own.req, own.res);
    expect(own.res.json).toHaveBeenCalledWith(
      expect.objectContaining({ jobId, status: 'completed' }),
    );
    mocks.requireAuthenticatedUser.mockResolvedValueOnce({ username: 'bob' });
    const foreign = createMockReqRes('GET', {}, { submissionId });
    await handler(foreign.req, foreign.res);
    expect(foreign.res.status).toHaveBeenCalledWith(404);
    const invalid = createMockReqRes('GET', {}, { submissionId: 'invalid' });
    await handler(invalid.req, invalid.res);
    expect(invalid.res.status).toHaveBeenCalledWith(400);
  });

  it('honors Stop before POST and scopes the submission to its owner', async () => {
    const submissionId = '00000000-0000-4000-8000-000000000001';
    const stop = createMockReqRes('DELETE', {}, { submissionId });
    await handler(stop.req, stop.res);
    expect(stop.res.json).toHaveBeenCalledWith({
      cancelled: true,
      status: 'cancelled',
    });
    const start = createMockReqRes('POST', { prompt: 'fixture', submissionId });
    await handler(start.req, start.res);
    expect(start.res.json.mock.calls[0][0].status).toBe('cancelled');
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(
      [...mocks.store.keys()].some((key) => key.startsWith('image-job:')),
    ).toBe(false);
  });

  it.each(['generate', 'edit'])(
    'stops a running %s job, aborts HTTP, and rejects late completion',
    async (mode) => {
      let signal: AbortSignal;
      let finish!: (response: Response) => void;
      mocks.fetch.mockImplementation((_url, options) => {
        signal = options.signal;
        return new Promise<Response>((resolve) => {
          finish = resolve;
        });
      });
      const start = createMockReqRes('POST', {
        prompt: 'fixture',
        mode,
        imageRefs: [{ imageId: 'input', sessionId: 'session-1' }],
      });
      await handler(start.req, start.res);
      const jobId = start.res.json.mock.calls[0][0].jobId;
      await drainUntil(() => Boolean(finish));
      mocks.requireAuthenticatedUser.mockResolvedValueOnce({ username: 'bob' });
      const foreign = createMockReqRes('DELETE', {}, { jobId });
      await handler(foreign.req, foreign.res);
      expect(foreign.res.status).toHaveBeenCalledWith(404);
      expect(signal!.aborted).toBe(false);
      const stop = createMockReqRes('DELETE', {}, { jobId });
      await handler(stop.req, stop.res);
      expect(stop.res.json.mock.calls[0][0].cancelled).toBe(true);
      await vi.waitFor(() => expect(signal!.aborted).toBe(true), {
        timeout: 1500,
      });
      finish(
        new Response(JSON.stringify({ imageIds: ['late'] }), { status: 200 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(mocks.store.get(`image-job:${jobId}`).status).toBe('cancelled');
      expect(mocks.store.has('user:alice:imagePanelHistory')).toBe(false);
      const retry = createMockReqRes('DELETE', {}, { jobId });
      await handler(retry.req, retry.res);
      expect(retry.res.json.mock.calls[0][0].cancelled).toBe(true);
    },
  );

  it('releases admission capacity when legacy jobs are interrupted', async () => {
    for (const id of ['stale-one', 'stale-two']) {
      mocks.store.set(`image-job:${id}`, {
        jobId: id,
        userId: 'alice',
        status: 'running',
        updatedAt: Date.now() - 400_000,
      });
    }
    mocks.store.set('user:alice:imageJobs', ['stale-one', 'stale-two']);
    mocks.fetch.mockResolvedValue(
      new Response(JSON.stringify({ imageIds: ['new-image'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    const { req, res } = createMockReqRes('POST', {
      prompt: 'New request',
      mode: 'generate',
    });
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(202);
    expect(mocks.store.get('image-job:stale-one').status).toBe('error');
    expect(mocks.store.get('image-job:stale-two').status).toBe('error');
    await drainUntil(() => mocks.fetch.mock.calls.length === 1);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
    );
    expect(mocks.fetch).toHaveBeenCalledTimes(1);
  });

  it('persists the actual prepared prompt and options from an SSE completion', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(
        `event: completed\ndata: ${JSON.stringify({
          imageIds: ['final-brief'],
          prompt: imageContext.prompt,
          imageContext,
        })}\n\n`,
        { status: 200, headers: { 'content-type': 'text/event-stream' } },
      ),
    );
    const { req, res } = createMockReqRes('POST', {
      prompt: imageContext.originalPrompt,
      guidance: 'auto',
      preserve: 'palette',
    });
    await handler(req, res);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
    );
    const status = mocks.store.get(`image-job:${jobId}`);
    expect(status.imageContext).toEqual(imageContext);
    expect(status.params).toEqual(imageContext.params);
    expect(status.historyEntry.prompt).toBe(imageContext.prompt);
    expect(
      mocks.store.get('user:alice:imagePanelHistory')[0].imageContext,
    ).toEqual(imageContext);
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toMatchObject({
      guidance: 'auto',
      preserve: 'palette',
    });
  });

  it('publishes history before a completed status can trigger a refresh', async () => {
    const update = vi.mocked(updateJsonAtomically).getMockImplementation()!;
    const snapshots: unknown[] = [];
    vi.mocked(updateJsonAtomically).mockImplementation((async (
      ...args: any[]
    ) => {
      const result = await (update as any)(...args);
      if (args[0].startsWith('image-job:') && result?.status === 'completed') {
        snapshots.push(
          mocks.store.get('user:alice:imagePanelHistory')?.[0]?.id,
        );
      }
      return result;
    }) as any);
    try {
      mocks.fetch.mockResolvedValue(new Response('{"imageIds":["final"]}'));
      const { req, res } = createMockReqRes('POST', { prompt: 'a cat' });
      await handler(req, res);
      await drainUntil(() => snapshots.length === 1);
      const key = 'image-job:' + res.json.mock.calls[0][0].jobId;
      expect(snapshots).toEqual([mocks.store.get(key).historyEntry.id]);
    } finally {
      vi.mocked(updateJsonAtomically).mockImplementation(update);
    }
  });

  it('preserves whitespace and lettering for an exact prompt', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(JSON.stringify({ imageIds: ['exact'] }), { status: 200 }),
    );
    const prompt = '  Render "ACME" exactly.\n';
    const { req, res } = createMockReqRes('POST', {
      prompt,
      guidance: 'exact',
    });
    await handler(req, res);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
    );
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).prompt).toBe(prompt);
  });

  it('returns a job id immediately and completes generate work in the background', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          imageIds: ['final-1'],
          model: 'gpt-image-2.6-sunburst',
          prompt: 'a product photo',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const { req, res } = createMockReqRes('POST', {
      mode: 'generate',
      prompt: '  a product photo  ',
      model: 'gpt-image-2.6-sunburst',
      quality: 'max',
      complexity: 'medium',
      output_format: 'jpeg',
      output_compression: 50,
      background: 'transparent',
    });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(202);
    expect(res.json).toHaveBeenCalledWith({
      jobId: expect.any(String),
      status: 'queued',
    });
    const jobId = res.json.mock.calls[0][0].jobId;

    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
    );

    const [, init] = mocks.fetch.mock.calls[0];
    expect(mocks.fetch.mock.calls[0][0]).toBe(
      'http://backend.test/v1/images/generate',
    );
    expect(JSON.parse(init.body)).toMatchObject({
      prompt: 'a product photo',
      model: 'gpt-image-2.6-sunburst',
      quality: 'max',
      complexity: 'medium',
      output_format: 'png',
      background: 'transparent',
      sessionId: 'session-1',
      user: 'alice',
      stream: true,
      partial_images: 2,
    });
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'x-session-id': 'session-1',
      'x-user-id': 'alice',
      'x-timezone': 'America/Detroit',
    });
    expect(JSON.parse(init.body)).not.toHaveProperty('output_compression');

    const status = mocks.store.get(`image-job:${jobId}`);
    expect(status.outputImageIds).toEqual(['final-1']);
    expect(status.historyEntry.outputImageIds).toEqual(['final-1']);
    expect(status.historyEntry.id).toBe(
      mocks.store.get('user:alice:imagePanelHistory')[0].id,
    );
    expect(mocks.store.get('user:alice:imagePanelHistory')[0]).toMatchObject({
      prompt: 'a product photo',
      params: {
        quality: 'max',
        complexity: 'medium',
        output_format: 'png',
        background: 'transparent',
      },
      outputImageIds: ['final-1'],
    });
  });

  it.each(['generate', 'edit'])(
    'sends %s GIF settings and source references without streaming and retains them in history',
    async (mode) => {
      mocks.fetch.mockResolvedValue(
        new Response(
          JSON.stringify({
            imageIds: ['animation'],
            model: 'gpt-image-2.6-sunburst',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
      );
      const params = {
        output_format: 'gif',
        frame_count: 3,
        frame_duration_ms: 100,
        size: '256x256',
      };
      const { req, res } = createMockReqRes('POST', {
        mode,
        ...(mode === 'edit'
          ? { imageRefs: [{ imageId: 'source', sessionId: 'session-1' }] }
          : {}),
        prompt: 'A looping bird',
        ...params,
        stream: true,
        partial_images: 2,
        output_compression: 80,
        prompt_rewriter: true,
      });
      await handler(req, res);
      expect(res.status).toHaveBeenCalledWith(202);
      const jobId = res.json.mock.calls[0][0].jobId;
      await drainUntil(
        () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
      );
      const payload = JSON.parse(mocks.fetch.mock.calls[0][1].body);
      expect(payload).toMatchObject(params);
      expect(mocks.fetch.mock.calls[0][0]).toBe(
        `http://backend.test/v1/images/${mode}`,
      );
      if (mode === 'edit') {
        expect(payload.imageRefs).toEqual([
          { imageId: 'source', sessionId: 'session-1' },
        ]);
        expect(
          mocks.store.get('user:alice:imagePanelHistory')[0].inputImages,
        ).toEqual(payload.imageRefs);
      }
      for (const key of [
        'stream',
        'partial_images',
        'output_compression',
        'prompt_rewriter',
      ])
        expect(payload).not.toHaveProperty(key);
      expect(
        mocks.store.get('user:alice:imagePanelHistory')[0].params,
      ).toMatchObject(params);
    },
  );

  it('rejects GIF edit masks before starting a job', async () => {
    const { req, res } = createMockReqRes('POST', {
      mode: 'edit',
      prompt: 'Make it blue',
      imageRefs: [{ imageId: 'source' }],
      maskRef: { imageId: 'mask' },
      output_format: 'gif',
    });
    await handler(req, res);
    expect(res.status).toHaveBeenCalledWith(400);
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it.each([
    'event: partial\ndata: {"imageIds":["preview"]}\n\n',
    'event: progress\ndata: {"imageIds":["preview"]}\n\n',
    'data: {"imageIds":["preview"]}\n\n',
  ])('keeps incomplete SSE out of history (%s)', async (stream) => {
    const error = await failedJobError(
      new Response(stream + 'data: [DONE]\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    expect(error).toContain('without a completed event');
    expect(mocks.store.has('user:alice:imagePanelHistory')).toBe(false);
  });

  it('reads named SSE events with comments and no duplicated JSON type', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(
        [
          ': heartbeat',
          '',
          'event: partial',
          'data: {"imageId":"preview"}',
          '',
          'id: 2',
          'event: completed',
          'data: {"imageIds":',
          'data: ["final"]}',
          '',
          '',
        ].join('\r\n'),
        { headers: { 'content-type': 'text/event-stream' } },
      ),
    );
    const { req, res } = createMockReqRes('POST', { prompt: 'a cat' });
    await handler(req, res);
    const key = 'image-job:' + res.json.mock.calls[0][0].jobId;
    await drainUntil(() => mocks.store.get(key)?.status === 'completed');
    expect(mocks.store.get(key)).toMatchObject({
      partialImageIds: ['preview'],
      outputImageIds: ['final'],
    });
  });

  it('checks the existing job index just once on uncontended admission', async () => {
    mocks.store.set('user:alice:imageJobs', ['previous']);
    mocks.store.set('image-job:previous', {
      userId: 'alice',
      status: 'completed',
    });
    mocks.fetch.mockResolvedValue(new Response('{"imageIds":["next"]}'));
    const { req, res } = createMockReqRes('POST', { prompt: 'a cat' });
    await handler(req, res);
    const key = 'image-job:' + res.json.mock.calls[0][0].jobId;
    await drainUntil(() => mocks.store.get(key)?.status === 'completed');
    expect(
      vi
        .mocked(jsonGet)
        .mock.calls.filter(([key]) => key === 'image-job:previous'),
    ).toHaveLength(1);
    // The active list should stop re-reading old payloads. Their receipts
    // must remain readable for a client reconnecting by job ID.
    expect(mocks.store.get('user:alice:imageJobs')).toEqual([
      res.json.mock.calls[0][0].jobId,
    ]);
    const previous = createMockReqRes('GET', {}, { jobId: 'previous' });
    await handler(previous.req, previous.res);
    expect(previous.res.status).toHaveBeenCalledWith(200);
  });

  it('records streaming partials before the completed image ids', async () => {
    const stream = [
      'event: partial',
      'data: {"type":"partial","imageId":"partial-1","imageIds":["partial-1"]}',
      '',
      'event: completed',
      'data: {"type":"completed","imageIds":["final-1"],"model":"gpt-image-2.6-sunburst","prompt":"a cat"}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    mocks.fetch.mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    const { req, res } = createMockReqRes('POST', {
      mode: 'generate',
      prompt: 'a cat',
      model: 'gpt-image-2.6-sunburst',
    });

    await handler(req, res);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
    );

    const status = mocks.store.get(`image-job:${jobId}`);
    expect(status.partialImageIds).toEqual(['partial-1']);
    expect(status.outputImageIds).toEqual(['final-1']);
  });

  it('keeps every partial image emitted by the backend stream', async () => {
    const stream = [
      'event: partial',
      'data: {"type":"partial","imageId":"partial-1"}',
      '',
      'event: partial',
      'data: {"type":"partial","imageId":"partial-2"}',
      '',
      'event: completed',
      'data: {"type":"completed","imageIds":["final-1"]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n');
    mocks.fetch.mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      }),
    );
    const { req, res } = createMockReqRes('POST', {
      mode: 'generate',
      prompt: 'a cat',
      model: 'gpt-image-2.6-sunburst',
    });

    await handler(req, res);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
    );

    expect(mocks.store.get(`image-job:${jobId}`).partialImageIds).toEqual([
      'partial-1',
      'partial-2',
    ]);
  });

  it('parses CRLF-delimited SSE events from an upstream proxy', async () => {
    const stream = [
      'event: partial',
      'data: {"type":"partial","imageId":"partial-1"}',
      '',
      'event: completed',
      'data: {"type":"completed","imageIds":["final-1"]}',
      '',
      'data: [DONE]',
      '',
    ].join('\r\n');
    mocks.fetch.mockResolvedValue(
      new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      }),
    );
    const { req, res } = createMockReqRes('POST', {
      mode: 'generate',
      prompt: 'a cat',
      model: 'gpt-image-2.6-sunburst',
    });

    await handler(req, res);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
    );

    expect(mocks.store.get(`image-job:${jobId}`)).toMatchObject({
      partialImageIds: ['partial-1'],
      outputImageIds: ['final-1'],
    });
  });

  it('runs edit jobs against the edit backend with input and mask refs', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(
        JSON.stringify({
          imageIds: ['edited-1'],
          model: 'gpt-image-2.6-sunburst',
          prompt: 'change the label color',
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    );
    const imageRefs = [
      { imageId: 'input-1', sessionId: 'session-1', mimeType: 'image/png' },
    ];
    const maskRef = {
      imageId: 'mask-1',
      sessionId: 'session-1',
      mimeType: 'image/png',
    };
    const { req, res } = createMockReqRes('POST', {
      mode: 'edit',
      prompt: 'change the label color',
      model: 'gpt-image-2.6-sunburst',
      moderation: 'low',
      complexity: 'low',
      imageRefs,
      maskRef,
    });

    await handler(req, res);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'completed',
    );

    const [, init] = mocks.fetch.mock.calls[0];
    expect(mocks.fetch.mock.calls[0][0]).toBe(
      'http://backend.test/v1/images/edit',
    );
    expect(JSON.parse(init.body)).toMatchObject({
      imageRefs,
      maskRef,
      complexity: 'low',
      stream: true,
      partial_images: 2,
    });
    expect(JSON.parse(init.body)).not.toHaveProperty('moderation');
    expect(mocks.store.get(`image-job:${jobId}`).outputImageIds).toEqual([
      'edited-1',
    ]);
  });

  it('rejects edit jobs without input images before calling the backend', async () => {
    const { req, res } = createMockReqRes('POST', {
      mode: 'edit',
      prompt: 'change the label color',
      model: 'gpt-image-2.6-sunburst',
      imageRefs: [],
    });

    await handler(req, res);

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Add at least one input image or switch to Generate.',
    });
  });

  it('rejects unsupported complexity before creating a job', async () => {
    const { req, res } = createMockReqRes('POST', {
      prompt: 'fixture',
      complexity: 'auto',
    });
    await handler(req, res);
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: 'Complexity must be low, medium, or high.',
    });
  });

  it('returns only active jobs owned by the current user', async () => {
    mocks.store.set('user:alice:imageJobs', ['running', 'done', 'other-user']);
    mocks.store.set('image-job:running', {
      jobId: 'running',
      userId: 'alice',
      status: 'running',
    });
    mocks.store.set('image-job:done', {
      jobId: 'done',
      userId: 'alice',
      status: 'completed',
    });
    mocks.store.set('image-job:other-user', {
      jobId: 'other-user',
      userId: 'bob',
      status: 'running',
    });
    const { req, res } = createMockReqRes('GET', {}, { active: '1' });

    await handler(req, res);

    expect(res.status).toHaveBeenCalledWith(200);
    expect(res.json).toHaveBeenCalledWith({
      jobs: [expect.objectContaining({ jobId: 'running' })],
    });
  });

  it('does not count stopped jobs as in progress for admission or recovery', async () => {
    // Each submission stays in flight until the user presses Stop.
    mocks.fetch.mockImplementation(
      (_url, options) =>
        new Promise<Response>((_resolve, reject) => {
          options.signal.addEventListener('abort', () =>
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' })),
          );
        }),
    );
    for (let index = 0; index < 2; index++) {
      const start = createMockReqRes('POST', { prompt: `fixture ${index}` });
      await handler(start.req, start.res);
      expect(start.res.status).toHaveBeenCalledWith(202);
      const jobId = start.res.json.mock.calls[0][0].jobId;
      await drainUntil(
        () => mocks.store.get(`image-job:${jobId}`)?.status === 'running',
      );
      const stop = createMockReqRes('DELETE', {}, { jobId });
      await handler(stop.req, stop.res);
      expect(stop.res.json.mock.calls[0][0].cancelled).toBe(true);
    }

    const next = createMockReqRes('POST', { prompt: 'after two stops' });
    await handler(next.req, next.res);
    expect(next.res.json).toHaveBeenCalledWith({
      jobId: expect.any(String),
      status: 'queued',
    });
    expect(next.res.status).toHaveBeenCalledWith(202);

    const active = createMockReqRes('GET', {}, { active: '1' });
    await handler(active.req, active.res);
    expect(
      active.res.json.mock.calls[0][0].jobs.map((job: any) => job.jobId),
    ).toEqual([next.res.json.mock.calls[0][0].jobId]);
  });

  it('never forwards browser-supplied credentials to the image backend', async () => {
    mocks.fetch.mockResolvedValue(
      new Response(JSON.stringify({ imageIds: ['safe'] }), { status: 200 }),
    );
    const { req, res } = createMockReqRes('POST', {
      prompt: 'fixture',
      apiKey: 'browser-secret',
      openaiApiKey: 'browser-secret',
      openai_api_key: 'browser-secret',
      OPENAI_API_KEY: 'browser-secret',
      authorization: 'Bearer browser-secret',
      Authorization: 'Bearer browser-secret',
      user: 'mallory',
      sessionId: 'forged-session',
    });

    await handler(req, res);
    await drainUntil(() => mocks.fetch.mock.calls.length === 1);

    const [, init] = mocks.fetch.mock.calls[0];
    expect(init.body).not.toContain('browser-secret');
    expect(JSON.parse(init.body)).toMatchObject({
      user: 'alice',
      sessionId: 'session-1',
    });
    expect(init.headers).toMatchObject({
      'x-user-id': 'alice',
      'x-session-id': 'session-1',
    });
  });

  it.each([
    [{ prompt: '   ' }, 'Prompt is required'],
    [
      { prompt: 'a product photo', size: '1000x1000' },
      'Width and height must be multiples of 16.',
    ],
  ])(
    'rejects invalid submissions before creating a job: %o',
    async (body, error) => {
      const { req, res } = createMockReqRes('POST', {
        model: 'gpt-image-2.6-sunburst',
        ...body,
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error });
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(mocks.store.size).toBe(0);
    },
  );

  it('limits a user to two in-progress image jobs', async () => {
    mocks.store.set('user:alice:imageJobs', ['one', 'two']);
    mocks.store.set('image-job:one', {
      jobId: 'one',
      userId: 'alice',
      status: 'running',
    });
    mocks.store.set('image-job:two', {
      jobId: 'two',
      userId: 'alice',
      status: 'queued',
    });
    const { req, res } = createMockReqRes('POST', {
      mode: 'generate',
      prompt: 'a cat',
      model: 'gpt-image-2.6-sunburst',
    });

    await handler(req, res);

    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.setHeader).toHaveBeenCalledWith('Retry-After', '15');
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.stringContaining('two image jobs'),
      }),
    );
  });

  it('admits only one of two concurrent submissions for the last free slot', async () => {
    mocks.store.set('user:alice:imageJobs', ['one']);
    mocks.store.set('image-job:one', {
      jobId: 'one',
      userId: 'alice',
      status: 'running',
      updatedAt: Date.now(),
      leaseExpiresAt: Date.now() + 60_000,
    });
    mocks.fetch.mockResolvedValue(
      new Response(JSON.stringify({ imageIds: ['img-1'] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    );
    // Real Redis commits each index update atomically; serialize per key.
    const update = vi.mocked(updateJsonAtomically).getMockImplementation()!;
    let queue = Promise.resolve<unknown>(undefined);
    vi.mocked(updateJsonAtomically).mockImplementation(((...args: any[]) => {
      const next = queue.then(() => (update as any)(...args));
      queue = next.catch(() => undefined);
      return next;
    }) as any);

    try {
      const first = createMockReqRes('POST', { prompt: 'first' });
      const second = createMockReqRes('POST', { prompt: 'second' });
      await Promise.all([
        handler(first.req, first.res),
        handler(second.req, second.res),
      ]);

      const statuses = [first.res, second.res].map(
        (res) => res.status.mock.calls[0][0],
      );
      expect(statuses.sort()).toEqual([202, 429]);
      const rejected = [first.res, second.res].find(
        (res) => res.status.mock.calls[0][0] === 429,
      )!;
      expect(rejected.setHeader).toHaveBeenCalledWith('Retry-After', '15');
      const index = mocks.store.get('user:alice:imageJobs') as string[];
      expect(index).toHaveLength(2);
      // The rejected submission leaves no orphaned job record behind.
      expect(
        [...mocks.store.keys()].filter((key) => key.startsWith('image-job:')),
      ).toHaveLength(2);
      await drainUntil(() => mocks.fetch.mock.calls.length === 1);
    } finally {
      vi.mocked(updateJsonAtomically).mockImplementation(update);
    }
  });
  async function failedJobError(response: Response): Promise<string> {
    mocks.fetch.mockResolvedValueOnce(response);
    const { req, res } = createMockReqRes('POST', {
      mode: 'generate',
      prompt: 'a cat',
      model: 'gpt-image-2.6-sunburst',
    });
    await handler(req, res);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'error',
    );
    return mocks.store.get(`image-job:${jobId}`).error;
  }

  it.each([
    [
      'a proxy error page',
      new Response('<html>502 Bad Gateway upstream 10.42.0.17:8000</html>', {
        status: 502,
        headers: { 'content-type': 'text/html' },
      }),
      'Backend unavailable',
    ],
    [
      'a plain-text error',
      new Response('Traceback: KeyError at /srv/app/image_api.py', {
        status: 500,
      }),
      'Image generation failed. Please try again.',
    ],
    [
      'an unreadable success body',
      new Response('<html>internal proxy page secret-host.internal</html>', {
        status: 200,
        headers: { 'content-type': 'text/html' },
      }),
      'The image service returned an unreadable response.',
    ],
  ])(
    'saves a fixed message instead of %s',
    async (_label, response, expected) => {
      const error = await failedJobError(response);
      expect(error).toBe(expected);
      expect(error).not.toMatch(
        /10\.42|secret-host|Traceback|Unexpected token/,
      );
    },
  );

  it('keeps the detail the image API writes for users', async () => {
    const error = await failedJobError(
      new Response(
        JSON.stringify({ detail: 'image 1: unsupported image format' }),
        { status: 400, headers: { 'content-type': 'application/json' } },
      ),
    );
    expect(error).toBe('image 1: unsupported image format');
  });

  it('saves a fixed message for an internal failure', async () => {
    mocks.fetch.mockRejectedValueOnce(
      new Error('connect ECONNREFUSED 10.42.0.17:8000'),
    );
    const { req, res } = createMockReqRes('POST', {
      mode: 'generate',
      prompt: 'a cat',
      model: 'gpt-image-2.6-sunburst',
    });
    await handler(req, res);
    const jobId = res.json.mock.calls[0][0].jobId;
    await drainUntil(
      () => mocks.store.get(`image-job:${jobId}`)?.status === 'error',
    );
    expect(mocks.store.get(`image-job:${jobId}`).error).toBe(
      'Image generation failed. Please try again.',
    );
  });

  it.each([
    [
      'more input images than the image API accepts',
      {
        imageRefs: Array.from({ length: 17 }, (_, index) => ({
          imageId: `input-${index}`,
        })),
      },
      'Use at most 16 input images.',
    ],
    [
      'an input reference without an image ID',
      { imageRefs: [{ sessionId: 'session-1' }] },
      'Invalid input image reference.',
    ],
    [
      'an input reference with an unsafe image ID',
      { imageRefs: [{ imageId: '../../etc/passwd' }] },
      'Invalid input image reference.',
    ],
    [
      'an input reference with a mistyped field',
      { imageRefs: [{ imageId: 'input-1', sessionId: 7 }] },
      'Invalid input image reference.',
    ],
    [
      'a malformed mask',
      { imageRefs: [{ imageId: 'input-1' }], maskRef: 'mask-1' },
      'Invalid mask reference.',
    ],
  ])(
    'rejects an edit with %s before creating a job',
    async (_label, refs, error) => {
      const { req, res } = createMockReqRes('POST', {
        mode: 'edit',
        prompt: 'change the label color',
        model: 'gpt-image-2.6-sunburst',
        ...refs,
      });

      await handler(req, res);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({ error });
      expect(mocks.fetch).not.toHaveBeenCalled();
      expect(mocks.store.size).toBe(0);
    },
  );

  it('sends the image API only the known fields of each reference', async () => {
    mocks.fetch.mockResolvedValueOnce(
      new Response(JSON.stringify({ imageIds: ['edited-1'] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const { req, res } = createMockReqRes('POST', {
      mode: 'edit',
      prompt: 'change the label color',
      model: 'gpt-image-2.6-sunburst',
      imageRefs: [
        {
          imageId: 'input-1',
          sessionId: 'session-1',
          width: 512,
          internalPath: '/srv/images/input-1.png',
        },
      ],
    });

    await handler(req, res);
    await drainUntil(() => mocks.fetch.mock.calls.length === 1);

    const sent = JSON.parse(mocks.fetch.mock.calls[0][1].body);
    expect(sent.imageRefs).toEqual([
      { imageId: 'input-1', sessionId: 'session-1', width: 512 },
    ]);
  });
});
