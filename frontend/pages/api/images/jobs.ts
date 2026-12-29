import type { NextApiRequest, NextApiResponse } from 'next';

import { buildBackendUrl, getBackendHost } from '@/utils/app/backendApi';
import {
  cleanImageParamsForModel,
  removeImageParamKeys,
  resolveImageModel,
  validateImageParamsForSubmit,
  type ImageMode,
  type ImageParams,
} from '@/utils/app/imageModelCapabilities';
import {
  resolveTimezoneFromHeaders,
  withInternalBackendAuth,
  withTimezoneHeader,
} from '@/utils/server/backendAuth';

import type { ImageContext } from '@/types/imageBrief';

import { updateJsonAtomically } from '@/server/atomicJson';
import { imageHistoryUpdate } from '@/server/images/historyStore';
import {
  cancelImageJob,
  createRecoverableImageJob,
  heartbeatImageJob,
  IMAGE_JOB_TTL_SECONDS,
  imageJobKey,
  loadRecoverableImageJob,
  updateOwnedImageJob,
  watchImageJobCancellation,
  type RecoverableImageJob,
} from '@/server/images/jobRecovery';
import {
  imageHistoryKey,
  isBackendUnavailable,
  removeUnsafeBrowserKeys,
} from '@/server/images/requestHelpers';
import {
  cancelSubmission,
  registerSubmission,
  submissionCancelled,
  submissionKey,
  validSubmissionId,
} from '@/server/jobSubmission';
import { publicBackendErrorMessage } from '@/server/publicBackendError';
import { enforceRateLimit, ruleFromEnv } from '@/server/rateLimit';
import {
  getStorageSessionId,
  requireAuthenticatedUser,
} from '@/server/session/_utils';
import { jsonDel, jsonGet, sessionKey } from '@/server/session/redis';
import { randomUUID } from 'crypto';

export const config = {
  api: {
    bodyParser: {
      sizeLimit: '5mb',
    },
    responseLimit: false,
  },
};

const MAX_ACTIVE_JOBS_PER_USER = 2;
const IMAGE_TIMEOUT_MS = 330_000;
const STREAM_PARTIAL_IMAGES = 2;
const IMAGE_JOB_RATE_LIMIT = ruleFromEnv(
  'image-job',
  'RATE_LIMIT_IMAGE_JOB',
  5,
  60,
);

type ImageJobState = RecoverableImageJob & {
  imageContext?: ImageContext;
  jobId: string;
  userId: string;
  sessionId: string;
  mode: ImageMode;
  status: 'queued' | 'running' | 'completed' | 'error' | 'cancelled';
  submissionId?: string;
  prompt: string;
  model: string;
  params: ImageParams;
  inputImages: unknown[];
  maskImage: unknown | null;
  partialImageIds: string[];
  outputImageIds: string[];
  usage?: Record<string, unknown>;
  error?: string;
  historyEntry?: ImageHistoryEntry;
  historySaved?: boolean;
  createdAt: number;
  updatedAt: number;
  completedAt?: number;
};

type ImageHistoryEntry = {
  imageContext?: ImageContext;
  id: string;
  mode: ImageMode;
  prompt: string;
  params: ImageParams;
  inputImages: unknown[];
  maskImage: unknown | null;
  outputImageIds: string[];
  model: string;
  createdAt: number;
  usage?: Record<string, unknown>;
};

type ImageGenerationResponse = {
  imageContext?: ImageContext;
  imageIds: string[];
  model?: string;
  prompt?: string;
  usage?: Record<string, unknown>;
};

/** An image job failure whose message was written for users. */
class ImageBackendError extends Error {
  statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

const IMAGE_FAILURE_MESSAGE = 'Image generation failed. Please try again.';
const ACTIVE_JOB_RETRY_AFTER_SECONDS = '15';
// The image API's request limits (builder/image_api.py ImageRef and
// nat_helpers image_input_budget.MAX_IMAGE_INPUTS).
const MAX_IMAGE_INPUTS = 16;
const IMAGE_REF_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * The saved and returned message for a failure: user-written text from an
 * ImageBackendError, otherwise a fixed message. Other errors (Redis, network,
 * programming errors) can name internal hosts; they are logged instead.
 */
function publicImageErrorMessage(error: unknown): string {
  if (error instanceof ImageBackendError) return error.message;
  console.error('images/jobs internal error:', error);
  return IMAGE_FAILURE_MESSAGE;
}

const IMAGE_REF_FIELDS: Record<string, 'string' | 'number' | 'boolean'> = {
  sessionId: 'string',
  userId: 'string',
  mimeType: 'string',
  width: 'number',
  height: 'number',
  hasAlpha: 'boolean',
};

/** An image reference the image API accepts, keeping only its known fields. */
function parseImageRef(value: unknown, label: string): Record<string, unknown> {
  if (
    !isObject(value) ||
    typeof value.imageId !== 'string' ||
    !IMAGE_REF_ID_PATTERN.test(value.imageId)
  ) {
    throw new ImageBackendError(400, `Invalid ${label} reference.`);
  }
  const ref: Record<string, unknown> = { imageId: value.imageId };
  for (const [field, kind] of Object.entries(IMAGE_REF_FIELDS)) {
    if (value[field] === undefined || value[field] === null) continue;
    if (typeof value[field] !== kind) {
      throw new ImageBackendError(400, `Invalid ${label} reference.`);
    }
    ref[field] = value[field];
  }
  return ref;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function jobKey(jobId: string): string {
  return imageJobKey(jobId);
}

function userJobsKey(userId: string): string {
  return sessionKey(['user', userId, 'imageJobs']);
}

function publicJobState(
  status: ImageJobState,
): Omit<ImageJobState, 'userId' | 'executionOwner' | 'leaseExpiresAt'> {
  const {
    userId: _userId,
    executionOwner: _owner,
    leaseExpiresAt: _lease,
    ...publicStatus
  } = status;
  return publicStatus;
}

function statusCodeForError(error: unknown): number {
  if (error instanceof ImageBackendError) return error.statusCode;
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('timed out') || message.includes('ETIMEDOUT')) {
    return 504;
  }
  if (isBackendUnavailable(message)) return 502;
  return 500;
}

async function saveJobStatus(status: ImageJobState): Promise<void> {
  await createRecoverableImageJob(status);
}

async function updateJobStatus(
  jobId: string,
  updates: Partial<ImageJobState>,
): Promise<ImageJobState | null> {
  return updateOwnedImageJob<ImageJobState>(jobId, updates);
}

async function rememberUserJob(userId: string, jobId: string): Promise<void> {
  const key = userJobsKey(userId);
  await updateJsonAtomically<string[]>(
    key,
    async (existing) => {
      const ids = Array.isArray(existing)
        ? existing.filter((id) => typeof id === 'string' && id !== jobId)
        : [];
      const jobs = await Promise.all(ids.map((id) => loadOwnedJob(id, userId)));
      const activeIds = ids.filter((_, index) => isInProgress(jobs[index]));
      if (activeIds.length >= MAX_ACTIVE_JOBS_PER_USER) {
        throw new ImageBackendError(
          429,
          'You already have two image jobs in progress. Wait for one to finish before starting another.',
        );
      }
      // Receipt and job ID lookups read the individual records directly.
      // Drop finished IDs here to avoid loading their full prompts and
      // history entries on every later admission or workspace visit.
      return [jobId, ...activeIds];
    },
    IMAGE_JOB_TTL_SECONDS,
  );
}

async function loadOwnedJob(
  jobId: string,
  userId: string,
): Promise<ImageJobState | null> {
  return loadRecoverableImageJob<ImageJobState>(jobId, userId);
}

function isInProgress(job: ImageJobState | null): job is ImageJobState {
  return job?.status === 'queued' || job?.status === 'running';
}

/** A job can finish between admissions. Recheck its status on recovery. */
async function loadActiveJobs(userId: string): Promise<ImageJobState[]> {
  const ids = await jsonGet(userJobsKey(userId));
  if (!Array.isArray(ids)) return [];

  const jobs = await Promise.all(
    ids
      .filter((id): id is string => typeof id === 'string')
      .map((id) => loadOwnedJob(id, userId)),
  );
  return jobs.filter(isInProgress);
}

async function appendPartialImageIds(
  jobId: string,
  imageIds: string[],
): Promise<void> {
  await updateOwnedImageJob<ImageJobState>(jobId, (current) => ({
    partialImageIds: Array.from(
      new Set([...current.partialImageIds, ...imageIds]),
    ),
  }));
}

function createHistoryEntry(job: ImageJobState): ImageHistoryEntry {
  return {
    id: `hist_${job.completedAt ?? Date.now()}_${job.jobId.slice(0, 8)}`,
    mode: job.mode,
    prompt: job.prompt,
    imageContext: job.imageContext,
    params: job.params,
    inputImages: job.inputImages,
    maskImage: job.maskImage,
    outputImageIds: job.outputImageIds,
    model: job.model,
    createdAt: job.completedAt ?? Date.now(),
    ...(job.usage && { usage: job.usage }),
  };
}

async function imageErrorMessage(res: Response): Promise<string> {
  const fallback =
    res.status === 504
      ? 'Backend timed out'
      : res.status === 502 || res.status === 503
      ? 'Backend unavailable'
      : IMAGE_FAILURE_MESSAGE;
  // The image API writes its JSON `detail` for users; any other body (a
  // proxy page, plain text) is logged and replaced by a fixed message.
  return publicBackendErrorMessage(
    'images/jobs',
    res.status,
    await res.text().catch(() => ''),
    fallback,
  );
}

type ImageStreamEvent = Partial<ImageGenerationResponse> & {
  type?: string;
  event?: string;
  imageId?: string;
  error?: string;
};

function parseImageStreamEvent(
  raw: string,
  ndjson: boolean,
): ImageStreamEvent | null {
  // The Python API names its final event in the SSE envelope only. Other
  // producers repeat the name in JSON. A preview ID is never proof of success.
  const lines = raw.split(/\r?\n/);
  const name = lines
    .find((line) => line.startsWith('event:'))
    ?.slice(6)
    .trim();
  const payload = ndjson
    ? raw.trim()
    : lines
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
        .trim();
  if (!payload || payload === '[DONE]') return null;

  let event: ImageStreamEvent;
  try {
    const data: unknown = JSON.parse(payload);
    if (!isObject(data)) throw new Error();
    event = data;
    const type = event.type ?? event.event;
    if (name && type && name !== type) throw new Error();
    event.type = name || type;
  } catch {
    throw new ImageBackendError(
      502,
      'Image generation stream returned an invalid event.',
    );
  }
  if (event.type === 'error') {
    throw new ImageBackendError(
      502,
      typeof event.error === 'string'
        ? event.error
        : 'Image generation stream failed.',
    );
  }
  return event;
}

async function readImageBackendResponse(
  res: Response,
  onPartial: (imageIds: string[]) => Promise<void>,
): Promise<ImageGenerationResponse> {
  const contentType = res.headers.get('content-type') ?? '';
  if (
    !res.body ||
    (!contentType.includes('text/event-stream') &&
      !contentType.includes('application/x-ndjson'))
  ) {
    const text = await res.text();
    try {
      return JSON.parse(text) as ImageGenerationResponse;
    } catch {
      console.warn('images/jobs: backend returned a non-JSON response', {
        status: res.status,
        contentType,
      });
      throw new ImageBackendError(
        502,
        'The image service returned an unreadable response.',
      );
    }
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const ndjson = contentType.includes('application/x-ndjson');
  const boundaryPattern = ndjson ? /\r?\n/ : /\r?\n\r?\n/;
  let buffer = '';
  let completed: ImageGenerationResponse | null = null;

  const handleEvent = async (raw: string) => {
    const event = parseImageStreamEvent(raw, ndjson);
    if (!event) return;
    const imageIds = event.imageIds ?? (event.imageId ? [event.imageId] : []);
    if (event.type === 'partial' && imageIds.length > 0) {
      await onPartial(imageIds);
    } else if (
      event.type === 'completed' ||
      (ndjson && !event.type && imageIds.length)
    ) {
      completed = { ...event, imageIds };
    }
  };

  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });

      let boundary = boundaryPattern.exec(buffer);
      while (boundary) {
        await handleEvent(buffer.slice(0, boundary.index));
        buffer = buffer.slice(boundary.index + boundary[0].length);
        boundary = boundaryPattern.exec(buffer);
      }

      if (done) break;
    }

    if (buffer.trim()) await handleEvent(buffer);
  } finally {
    await reader.cancel().catch(() => {});
  }
  if (completed) return completed;
  throw new ImageBackendError(
    502,
    'Image generation stream ended without a completed event.',
  );
}

async function callImageBackend(
  url: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
  onPartial: (imageIds: string[]) => Promise<void>,
  signal: AbortSignal,
): Promise<ImageGenerationResponse> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener('abort', onAbort, { once: true });
  const timeout = setTimeout(() => controller.abort(), IMAGE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new ImageBackendError(res.status, await imageErrorMessage(res));
    }
    return await readImageBackendResponse(res, onPartial);
  } catch (error) {
    if ((error as Error).name === 'AbortError') {
      throw new ImageBackendError(504, 'Backend timed out');
    }
    throw error;
  } finally {
    clearTimeout(timeout);
    signal.removeEventListener('abort', onAbort);
  }
}

async function runImageJob(
  jobId: string,
  backendUrl: string,
  payload: Record<string, unknown>,
  headers: Record<string, string>,
): Promise<void> {
  const controller = new AbortController();
  let stopHeartbeat = () => {};
  let stopCancellationWatch = () => {};
  try {
    const queued = (await jsonGet(jobKey(jobId))) as ImageJobState | null;
    if (!queued) return;
    if (
      await submissionCancelled('image', queued.userId, queued.submissionId)
    ) {
      await cancelImageJob(jobId, queued.userId);
      return;
    }
    const started = await updateJobStatus(jobId, { status: 'running' });
    if (!started) return;
    stopCancellationWatch = watchImageJobCancellation(jobId, () =>
      controller.abort(),
    );
    stopHeartbeat = heartbeatImageJob(jobId, (error) =>
      controller.abort(error),
    );

    const data = await callImageBackend(
      backendUrl,
      payload,
      headers,
      async (imageIds) => {
        await appendPartialImageIds(jobId, imageIds).catch((error) => {
          console.warn('images/jobs partial status save failed:', error);
        });
      },
      controller.signal,
    );

    if (
      !Array.isArray(data.imageIds) ||
      data.imageIds.length === 0 ||
      data.imageIds.length > 8 ||
      !data.imageIds.every(
        (id) => typeof id === 'string' && IMAGE_REF_ID_PATTERN.test(id),
      )
    ) {
      throw new ImageBackendError(
        502,
        'Image response did not include generated image IDs.',
      );
    }

    const completedAt = Date.now();
    const result = {
      model: data.model ?? started.model,
      prompt: data.prompt ?? started.prompt,
      params: data.imageContext?.params ?? started.params,
      imageContext: data.imageContext,
      outputImageIds: data.imageIds,
      usage: data.usage,
      completedAt,
    };
    const historyEntry = createHistoryEntry({ ...started, ...result });
    const completion = {
      ...result,
      status: 'completed' as const,
      historyEntry,
    };
    try {
      await updateOwnedImageJob<ImageJobState>(
        jobId,
        completion,
        imageHistoryUpdate(
          imageHistoryKey(started.userId, started.sessionId),
          historyEntry,
        ),
      );
    } catch (error) {
      // A damaged or busy history must not strand an already generated
      // image. The lease still fences this fallback against a racing Stop.
      console.warn('images/jobs history save failed:', error);
      await updateJobStatus(jobId, { ...completion, historySaved: false });
    }
  } catch (error) {
    const current = (await jsonGet(jobKey(jobId)).catch(
      () => null,
    )) as ImageJobState | null;
    if (current?.status === 'cancelled') return;
    console.error('images/jobs background error:', error);
    try {
      await updateJobStatus(jobId, {
        status: 'error',
        error: publicImageErrorMessage(error),
        completedAt: Date.now(),
      });
    } catch (statusError) {
      console.error(
        'images/jobs failed to persist background error:',
        statusError,
      );
    }
  } finally {
    stopHeartbeat();
    stopCancellationWatch();
  }
}

function buildPayload(
  body: Record<string, unknown>,
  mode: ImageMode,
  userId: string,
  sessionId: string,
): {
  payload: Record<string, unknown>;
  prompt: string;
  model: string;
  params: ImageParams;
  inputImages: unknown[];
  maskImage: unknown | null;
} {
  const safeBody = removeUnsafeBrowserKeys(body);
  delete safeBody.submissionId;
  const model = resolveImageModel(safeBody.model);
  const prompt = safeBody.prompt;
  if (typeof prompt !== 'string' || !prompt.trim()) {
    throw new ImageBackendError(400, 'Prompt is required');
  }
  if (
    mode === 'edit' &&
    (!Array.isArray(safeBody.imageRefs) || safeBody.imageRefs.length === 0)
  ) {
    throw new ImageBackendError(
      400,
      'Add at least one input image or switch to Generate.',
    );
  }
  if (safeBody.imageRefs !== undefined && safeBody.imageRefs !== null) {
    if (!Array.isArray(safeBody.imageRefs)) {
      throw new ImageBackendError(400, 'Invalid input image references.');
    }
    if (safeBody.imageRefs.length > MAX_IMAGE_INPUTS) {
      throw new ImageBackendError(
        400,
        `Use at most ${MAX_IMAGE_INPUTS} input images.`,
      );
    }
    safeBody.imageRefs = safeBody.imageRefs.map((ref) =>
      parseImageRef(ref, 'input image'),
    );
  }
  if (safeBody.maskRef !== undefined && safeBody.maskRef !== null) {
    safeBody.maskRef = parseImageRef(safeBody.maskRef, 'mask');
  }
  const imageRefs = safeBody.imageRefs;

  const paramsValidation = validateImageParamsForSubmit(
    safeBody,
    model,
    mode,
    mode === 'edit' && Boolean(safeBody.maskRef),
  );
  if (!paramsValidation.valid) {
    throw new ImageBackendError(
      400,
      paramsValidation.reason ?? 'Invalid image size',
    );
  }

  const basePayload = removeImageParamKeys(safeBody);
  // Transport settings belong to the server. GIFs return a finished animation.
  delete basePayload.stream;
  delete basePayload.partial_images;
  delete basePayload.prompt_rewriter;
  delete (basePayload as Record<string, unknown>).mode;
  const params = cleanImageParamsForModel(safeBody, model, mode);
  const payload = {
    ...basePayload,
    ...params,
    prompt: safeBody.guidance === 'exact' ? prompt : prompt.trim(),
    model,
    sessionId,
    user: userId,
  };
  if ((payload.n ?? 1) === 1 && payload.output_format !== 'gif') {
    Object.assign(payload, {
      stream: true,
      partial_images: STREAM_PARTIAL_IMAGES,
    });
  }

  return {
    payload,
    prompt: safeBody.guidance === 'exact' ? prompt : prompt.trim(),
    model,
    params,
    inputImages: Array.isArray(imageRefs) ? imageRefs : [],
    maskImage: safeBody.maskRef ?? null,
  };
}

async function handlePost(req: NextApiRequest, res: NextApiResponse) {
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;

  const body = isObject(req.body) ? req.body : {};
  const rawMode = body.mode;
  const mode: ImageMode = rawMode === 'edit' ? 'edit' : 'generate';
  if (rawMode !== undefined && rawMode !== 'generate' && rawMode !== 'edit') {
    return res.status(400).json({ error: 'Invalid image mode' });
  }

  const sessionId = getStorageSessionId(req, res);
  const userId = session.username;
  const submissionId = body.submissionId;
  if (submissionId !== undefined && !validSubmissionId(submissionId)) {
    return res.status(400).json({ error: 'Invalid submission ID' });
  }
  const backendUrl = buildBackendUrl({
    backendHost: getBackendHost(),
    pathOverride:
      mode === 'generate' ? '/v1/images/generate' : '/v1/images/edit',
  });

  try {
    const built = buildPayload(body, mode, userId, sessionId);
    if (!(await enforceRateLimit(res, IMAGE_JOB_RATE_LIMIT, userId))) return;

    const jobId = randomUUID();
    const now = Date.now();
    const status: ImageJobState = {
      jobId,
      userId,
      sessionId,
      ...(submissionId ? { submissionId } : {}),
      mode,
      status: 'queued',
      prompt: built.prompt,
      model: built.model,
      params: built.params,
      inputImages: built.inputImages,
      maskImage: built.maskImage,
      partialImageIds: [],
      outputImageIds: [],
      createdAt: now,
      updatedAt: now,
    };

    await saveJobStatus(status);
    try {
      // Admit once, inside the atomic index update. Register only admitted
      // submissions so a 429 does not consume a browser's submission ID.
      await rememberUserJob(userId, jobId);
      if (submissionId) {
        const submission = await registerSubmission(
          'image',
          userId,
          submissionId,
          jobId,
        );
        if (submission.cancelled) {
          await jsonDel(jobKey(jobId));
          return res.status(200).json({ jobId, status: 'cancelled' });
        }
      }
    } catch (error) {
      await jsonDel(jobKey(jobId)).catch(() => {});
      throw error;
    }

    const headers = withInternalBackendAuth(
      withTimezoneHeader(
        {
          'Content-Type': 'application/json',
          'x-user-id': userId,
          'x-session-id': sessionId,
        },
        resolveTimezoneFromHeaders(req.headers),
      ),
    );

    res.setHeader('Cache-Control', 'no-store');
    res.status(202).json({ jobId, status: 'queued' });
    void runImageJob(jobId, backendUrl, built.payload, headers).catch(
      (error) => {
        // `runImageJob` handles expected failures internally. This final guard
        // avoids an unhandled rejection if an unexpected programming error
        // occurs after the request has already received its job id.
        console.error('images/jobs unhandled background error:', error);
      },
    );
  } catch (error) {
    const statusCode = statusCodeForError(error);
    if (statusCode === 429) {
      res.setHeader('Retry-After', ACTIVE_JOB_RETRY_AFTER_SECONDS);
    }
    return res.status(statusCode).json({
      error: publicImageErrorMessage(error),
    });
  }
}

async function handleDelete(req: NextApiRequest, res: NextApiResponse) {
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;
  try {
    const { submissionId } = req.query;
    let jobId = req.query.jobId;
    if (submissionId !== undefined) {
      if (!validSubmissionId(submissionId))
        return res.status(400).json({ error: 'Invalid submission ID' });
      const submission = await cancelSubmission(
        'image',
        session.username,
        submissionId,
      );
      jobId = submission.jobId;
      if (!jobId)
        return res.status(200).json({ cancelled: true, status: 'cancelled' });
    }
    if (typeof jobId !== 'string' || !jobId || jobId.length > 128)
      return res.status(400).json({ error: 'Invalid job ID' });
    const job = await cancelImageJob<ImageJobState>(jobId, session.username);
    // POST may still be preparing this user's registered submission.
    if (!job && submissionId)
      return res.status(200).json({ cancelled: true, status: 'cancelled' });
    if (!job) return res.status(404).json({ error: 'Job not found' });
    return res
      .status(200)
      .json({ cancelled: job.status === 'cancelled', ...publicJobState(job) });
  } catch {
    return res
      .status(503)
      .json({ error: 'Could not stop image generation. Please try again.' });
  }
}

async function handleGet(req: NextApiRequest, res: NextApiResponse) {
  const session = await requireAuthenticatedUser(req, res);
  if (!session) return;

  const userId = session.username;
  const { submissionId, active } = req.query;
  let { jobId } = req.query;
  // An interrupted POST can have reached the provider already. Resolve its
  // receipt within the signed-in user's namespace, even after completion.
  if (submissionId !== undefined) {
    if (!validSubmissionId(submissionId))
      return res.status(400).json({ error: 'Invalid submission ID' });
    const receipt = await jsonGet(submissionKey('image', userId, submissionId));
    if (!receipt?.jobId)
      return res.status(404).json({ error: 'Job not found' });
    jobId = receipt.jobId;
  }
  if (typeof jobId === 'string' && jobId) {
    const status = await loadOwnedJob(jobId, userId);
    if (!status) return res.status(404).json({ error: 'Job not found' });
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json(publicJobState(status));
  }

  if (active === '1' || active === 'true') {
    const jobs = await loadActiveJobs(userId);
    res.setHeader('Cache-Control', 'no-store');
    return res.status(200).json({ jobs: jobs.map(publicJobState) });
  }

  return res.status(400).json({ error: 'Missing jobId or active=1' });
}

export default async function handler(
  req: NextApiRequest,
  res: NextApiResponse,
) {
  if (req.method === 'POST') return handlePost(req, res);
  if (req.method === 'GET') return handleGet(req, res);
  if (req.method === 'DELETE') return handleDelete(req, res);
  res.setHeader('Allow', ['POST', 'GET', 'DELETE']);
  return res.status(405).json({ error: 'Method not allowed' });
}
