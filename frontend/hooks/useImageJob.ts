import { useCallback, useEffect, useRef, useState } from 'react';

import {
  cleanImageParamsForModel,
  resolveImageModel,
  validateImageParamsForSubmit,
} from '@/utils/app/imageModelCapabilities';
import { useInvalidateImageHistory } from '@/utils/app/queries';

import type { ImageContext } from '@/types/imageBrief';

import {
  useImagePanelStore,
  selectMode,
  type GalleryImage,
  type HistoryEntry,
  type ImageRef,
} from '@/state/imagePanelStore';
import { v4 as uuidv4 } from 'uuid';

const ACTIVE_IMAGE_JOBS_KEY = 'daedalus:active-image-jobs';
const IMAGE_JOB_STATUS_ATTEMPTS = 3;

interface ImageOperation {
  controller?: AbortController;
  submissionId?: string;
  jobId?: string;
  cancelRequested: boolean;
  submissionFailed?: boolean;
  /**
   * The poll loop that currently owns this operation. A failed Stop
   * re-attaches the operation and starts a new loop; the interrupted one must
   * then exit instead of resuming beside it.
   */
  poll?: symbol;
}

interface ImageJobStatus {
  imageContext?: ImageContext;
  jobId: string;
  sessionId: string;
  mode: 'generate' | 'edit';
  status: 'queued' | 'running' | 'completed' | 'error' | 'cancelled';
  prompt: string;
  model: string;
  params: Record<string, unknown>;
  inputImages: ImageRef[];
  maskImage: ImageRef | null;
  partialImageIds: string[];
  outputImageIds: string[];
  usage?: Record<string, unknown>;
  error?: string;
  historyEntry?: HistoryEntry;
  historySaved?: boolean;
  createdAt: number;
  completedAt?: number;
}

async function imageApiErrorMessage(res: Response): Promise<string> {
  const fallback =
    res.status === 504
      ? 'Backend timed out. Try again with the same prompt or fewer outputs.'
      : res.status === 502
      ? 'Backend unavailable. Try again when the image service is reachable.'
      : 'Couldn’t start the image. Check your connection and try again.';

  const text = await res.text();
  if (!text) return fallback;
  try {
    const json = JSON.parse(text) as {
      detail?: string;
      error?: string;
      message?: string;
    };
    const message = json.detail ?? json.error ?? json.message;
    return typeof message === 'string' && message.trim() ? message : fallback;
  } catch {
    return fallback;
  }
}

function rememberActiveImageJob(jobId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = JSON.parse(
      window.localStorage.getItem(ACTIVE_IMAGE_JOBS_KEY) || '[]',
    );
    const ids = Array.isArray(existing)
      ? existing.filter((id): id is string => typeof id === 'string')
      : [];
    window.localStorage.setItem(
      ACTIVE_IMAGE_JOBS_KEY,
      JSON.stringify([jobId, ...ids.filter((id) => id !== jobId)].slice(0, 5)),
    );
  } catch {
    // localStorage can be disabled; server-side job tracking still works.
  }
}

function forgetActiveImageJob(jobId: string): void {
  if (typeof window === 'undefined') return;
  try {
    const existing = JSON.parse(
      window.localStorage.getItem(ACTIVE_IMAGE_JOBS_KEY) || '[]',
    );
    const ids = Array.isArray(existing)
      ? existing.filter((id): id is string => typeof id === 'string')
      : [];
    window.localStorage.setItem(
      ACTIVE_IMAGE_JOBS_KEY,
      JSON.stringify(ids.filter((id) => id !== jobId)),
    );
  } catch {
    // localStorage can be disabled; nothing to clean up.
  }
}

function rememberedImageJobIds(): string[] {
  if (typeof window === 'undefined') return [];
  try {
    const existing = JSON.parse(
      window.localStorage.getItem(ACTIVE_IMAGE_JOBS_KEY) || '[]',
    );
    return Array.isArray(existing)
      ? existing.filter((id): id is string => typeof id === 'string')
      : [];
  } catch {
    return [];
  }
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

class SubmissionRejected extends Error {}

async function startImageJob(
  body: Record<string, unknown>,
  controller: AbortController,
): Promise<string> {
  const timeout = window.setTimeout(() => controller.abort(), 30000);
  try {
    const res = await fetch('/api/images/jobs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      credentials: 'include',
      signal: controller.signal,
    });
    if (!res.ok) {
      if (res.status >= 500) throw new Error('Submission not confirmed');
      throw new SubmissionRejected(await imageApiErrorMessage(res));
    }
    const data = (await res.json()) as { jobId?: string };
    if (!data.jobId)
      throw new Error('Image job response did not include jobId.');
    return data.jobId;
  } finally {
    window.clearTimeout(timeout);
  }
}

async function fetchImageJob(
  id: string,
  field: 'jobId' | 'submissionId' = 'jobId',
): Promise<ImageJobStatus | null> {
  const res = await fetch(
    `/api/images/jobs?${field}=${encodeURIComponent(id)}`,
    {
      credentials: 'include',
      signal: AbortSignal.timeout(10000),
    },
  );
  if (res.status === 404) return null;
  if (!res.ok) throw new Error(await imageApiErrorMessage(res));
  const job = (await res.json()) as ImageJobStatus;
  if (
    !job.jobId ||
    !['queued', 'running', 'completed', 'error', 'cancelled'].includes(
      job.status,
    )
  )
    throw new Error('Invalid image job status');
  return job;
}

/**
 * A mobile radio handoff can interrupt one status request even though the
 * background job is still healthy. Retry before surfacing that connection
 * problem, while keeping a 404 distinct so expired jobs do not spin forever.
 */
async function fetchImageJobWithRetry(
  jobId: string,
  current: () => boolean,
): Promise<ImageJobStatus | null> {
  let lastError: Error | null = null;

  for (let attempt = 0; attempt < IMAGE_JOB_STATUS_ATTEMPTS; attempt += 1) {
    if (!current()) return null;
    try {
      return await fetchImageJob(jobId);
    } catch (error) {
      lastError =
        error instanceof Error ? error : new Error('Unable to check image job');
      if (attempt < IMAGE_JOB_STATUS_ATTEMPTS - 1) {
        await delay(1_000 * (attempt + 1));
      }
    }
  }

  throw lastError ?? new Error('Unable to check image job');
}

async function fetchActiveImageJobs(): Promise<ImageJobStatus[]> {
  const res = await fetch('/api/images/jobs?active=1', {
    credentials: 'include',
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return [];
  const data = (await res.json()) as { jobs?: ImageJobStatus[] };
  return Array.isArray(data.jobs) ? data.jobs : [];
}

function galleryFromJob(
  job: ImageJobStatus,
  imageIds: string[],
  partial = false,
): GalleryImage[] {
  const model = resolveImageModel(job.model);
  const createdAt = job.completedAt ?? Date.now();
  return imageIds.map((imageId) => ({
    imageId,
    prompt: job.prompt,
    imageContext: job.imageContext,
    mode: job.mode,
    model,
    params: cleanImageParamsForModel(job.params, model, job.mode),
    createdAt,
    ...(partial && { partial: true }),
  }));
}

function historyEntryFromJob(job: ImageJobStatus): HistoryEntry {
  return {
    id: `hist_${job.completedAt ?? Date.now()}_${job.jobId.slice(0, 8)}`,
    mode: job.mode,
    prompt: job.prompt,
    imageContext: job.imageContext,
    params: cleanImageParamsForModel(job.params, job.model, job.mode),
    inputImages: job.inputImages,
    maskImage: job.maskImage,
    outputImageIds: job.outputImageIds,
    model: job.model,
    createdAt: job.completedAt ?? Date.now(),
    usage: job.usage,
  };
}

/** Own one browser operation from submission to delivery. Redis remains
 * authoritative if a reload, offline interval or Stop interrupts a poll. */
export function useImageJob() {
  const invalidateImageHistory = useInvalidateImageHistory();
  const resumeVersion = useRef(0);
  const [deliveryWarning, setDeliveryWarning] = useState<string | null>(null);
  const [submissionUncertain, setSubmissionUncertain] = useState(false);
  const operationRef = useRef<ImageOperation | null>(null);
  const mountedRef = useRef(false);
  const stoppingRef = useRef(false);
  const [recoverableJobId, setRecoverableJobId] = useState<string | null>(null);
  // The online listener must survive a failed poll without triggering an
  // immediate retry as a side effect of changing the button label.
  const reconnectId = useRef<string | null>(null);
  reconnectId.current = recoverableJobId;
  const applyTerminalJob = useCallback(
    (job: ImageJobStatus) => {
      const state = useImagePanelStore.getState();
      state.setPartialGallery([]);
      state.setError(null);
      if (job.status === 'cancelled') return;
      if (job.status === 'error') {
        state.setError(job.error ?? 'Image generation failed.');
        return;
      }
      if (!job.outputImageIds?.length) {
        throw new Error('Image response did not include generated image IDs.');
      }
      const entry = job.historyEntry ?? historyEntryFromJob(job);
      state.setGallery(galleryFromJob(job, job.outputImageIds));
      if (job.historySaved === false) {
        setDeliveryWarning(
          'Couldn’t save to History. Download your image to keep it.',
        );
      } else {
        state.appendToHistory(entry);
        void invalidateImageHistory();
      }
    },
    [invalidateImageHistory],
  );

  const pollImageJob = useCallback(
    async (
      jobId: string,
      initialStatus?: ImageJobStatus | null,
      operation: ImageOperation = { jobId, cancelRequested: false },
    ) => {
      resumeVersion.current++;
      operation.jobId = jobId;
      operationRef.current = operation;
      const poll = Symbol('image-job-poll');
      operation.poll = poll;
      const current = () =>
        operationRef.current === operation && operation.poll === poll;
      rememberActiveImageJob(jobId);
      const { setError, setLoading, setGenerationStatus, setPartialGallery } =
        useImagePanelStore.getState();
      setError(null);
      setDeliveryWarning(null);
      setSubmissionUncertain(false);
      setLoading(true);
      setRecoverableJobId(null);

      let status = initialStatus ?? null;
      let shouldForgetJob = false;
      try {
        while (current()) {
          status = status ?? (await fetchImageJobWithRetry(jobId, current));
          if (!current()) return;
          if (!status) {
            shouldForgetJob = true;
            setPartialGallery([]);
            setError(
              'This image job is no longer available. Start a new image.',
            );
            return;
          }

          if (status.status !== 'queued' && status.status !== 'running') {
            applyTerminalJob(status);
            shouldForgetJob = true;
            return;
          }

          const state = useImagePanelStore.getState();
          const latest = status.partialImageIds?.at(-1);
          // Streamed IDs replace one preview. Repeated polls of that same
          // revision need no new gallery objects or persisted store writes.
          if (latest !== state.partialGallery[0]?.imageId) {
            setPartialGallery(
              latest ? galleryFromJob(status, [latest], true) : [],
            );
          }
          const phase = status.status === 'queued' ? 'queued' : 'generating';
          if (
            phase !== state.generationStatus ||
            status.createdAt !== state.generationStartedAt
          ) {
            setGenerationStatus(phase, status.createdAt);
          }

          await delay(status.status === 'queued' ? 1000 : 2000);
          status = null;
        }
      } catch (e) {
        if (!current()) return;
        console.error(e);
        setRecoverableJobId(jobId);
        setError(
          'Unable to refresh image progress. Your job is saved and will reconnect when you are online.',
        );
      } finally {
        if (current()) {
          operationRef.current = null;
          setLoading(false);
          setGenerationStatus('idle', null);
          if (shouldForgetJob) {
            forgetActiveImageJob(jobId);
            setRecoverableJobId(null);
          }
        }
      }
    },
    [applyTerminalJob],
  );

  useEffect(() => {
    let cancelled = false;
    mountedRef.current = true;

    const resume = async () => {
      if (operationRef.current || stoppingRef.current) return;
      if (reconnectId.current) {
        void pollImageJob(reconnectId.current);
        return;
      }
      const version = ++resumeVersion.current;
      const jobs = await fetchActiveImageJobs().catch(() => []);
      if (cancelled || version !== resumeVersion.current) return;
      const byId = new Map(jobs.map((job) => [job.jobId, job]));

      await Promise.all(
        rememberedImageJobIds().map(async (jobId) => {
          if (byId.has(jobId)) return;
          try {
            const job = await fetchImageJob(jobId);
            if (job) {
              byId.set(jobId, job);
            } else {
              forgetActiveImageJob(jobId);
            }
          } catch {
            // Preserve the saved id after a transient network failure so the
            // browser can resume it on the next online event or reload.
          }
        }),
      );

      if (
        cancelled ||
        version !== resumeVersion.current ||
        operationRef.current ||
        stoppingRef.current
      )
        return;
      const saved = Array.from(byId.values()).sort(
        (a, b) => b.createdAt - a.createdAt,
      );
      const latest =
        saved.find(
          (job) => job.status === 'running' || job.status === 'queued',
        ) ?? saved[0];
      if (latest) void pollImageJob(latest.jobId, latest);
    };

    void resume();
    const resumeWhenOnline = () => {
      void resume();
    };
    window.addEventListener('online', resumeWhenOnline);
    return () => {
      cancelled = true;
      mountedRef.current = false;
      operationRef.current = null;
      window.removeEventListener('online', resumeWhenOnline);
    };
  }, [pollImageJob]);

  const submit = useCallback(async () => {
    const state = useImagePanelStore.getState();
    if (state.loading || state.assetUpload) return;
    if (recoverableJobId) {
      void pollImageJob(recoverableJobId);
      return;
    }

    const {
      prompt,
      preserveList,
      guidance,
      params,
      inputImages,
      maskImage,
      model,
      setError,
      setLoading,
      setGenerationStatus,
      setPartialGallery,
    } = state;
    const mode = selectMode(state);

    if (!prompt.trim()) {
      setError('Prompt is required');
      return;
    }
    if (mode === 'edit' && inputImages.length === 0) {
      setError('Add at least one input image or switch to Generate.');
      return;
    }
    const paramsValidation = validateImageParamsForSubmit(
      params,
      model,
      mode,
      mode === 'edit' && Boolean(maskImage),
    );
    if (!paramsValidation.valid) {
      setError(paramsValidation.reason ?? 'Invalid image size');
      return;
    }

    resumeVersion.current++;
    const submissionId = uuidv4();
    const controller = new AbortController();
    const operation: ImageOperation = {
      submissionId,
      controller,
      cancelRequested: false,
    };
    operationRef.current = operation;
    setDeliveryWarning(null);
    setSubmissionUncertain(false);
    setError(null);
    setLoading(true);
    setPartialGallery([]);
    setGenerationStatus('queued', Date.now());
    try {
      const cleanedParams = cleanImageParamsForModel(params, model, mode);

      const body: Record<string, unknown> = {
        submissionId: operation.submissionId,
        mode,
        prompt,
        guidance,
        model,
        ...cleanedParams,
      };
      if (mode === 'edit') {
        body.imageRefs = inputImages;
        if (guidance !== 'exact') body.preserve = preserveList;
        if (maskImage) body.maskRef = maskImage;
      }

      setGenerationStatus('submitting');
      const jobId = await startImageJob(body, controller);
      operation.jobId = jobId;
      if (operation.cancelRequested || operationRef.current !== operation)
        return;
      await pollImageJob(jobId, null, operation);
    } catch (e) {
      // Never repeat a possibly billable POST to recover its receipt.
      if (
        !(e instanceof SubmissionRejected) &&
        operationRef.current === operation
      ) {
        const job = await fetchImageJob(submissionId, 'submissionId').catch(
          () => null,
        );
        if (job) {
          operation.jobId = job.jobId;
          if (operationRef.current === operation)
            await pollImageJob(job.jobId, job, operation);
          return;
        }
      }
      operation.submissionFailed = true;
      if (operationRef.current !== operation) return;
      setSubmissionUncertain(!(e instanceof SubmissionRejected));
      setError(
        e instanceof SubmissionRejected
          ? e.message
          : 'Couldn’t confirm the submission. Check History before trying again.',
      );
    } finally {
      // Once polling starts, its loop owns the operation's cleanup. A poll
      // that a failed Stop replaced returns here while its successor runs.
      if (operationRef.current === operation && !operation.poll) {
        operationRef.current = null;
        setLoading(false);
        setGenerationStatus('idle', null);
      }
    }
  }, [pollImageJob, recoverableJobId]);

  const stopGeneration = useCallback(async () => {
    const operation = operationRef.current;
    if (!operation || operation.cancelRequested) return;
    operation.cancelRequested = true;
    stoppingRef.current = true;
    // Detach the old poll before awaiting cancellation, so late responses
    // cannot publish output or clear the loading state of a later request.
    operationRef.current = null;
    const { setLoading, setGenerationStatus, setPartialGallery, setError } =
      useImagePanelStore.getState();
    setGenerationStatus('stopping');
    setError(null);
    try {
      const query = operation.submissionId
        ? `submissionId=${encodeURIComponent(operation.submissionId)}`
        : `jobId=${encodeURIComponent(operation.jobId!)}`;
      const response = await fetch(`/api/images/jobs?${query}`, {
        method: 'DELETE',
        credentials: 'include',
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok)
        throw new Error('Could not stop image generation. Please try again.');
      const status = await response.json();
      if (!mountedRef.current) return;
      if (
        !status.cancelled &&
        !['completed', 'error', 'cancelled'].includes(status.status)
      ) {
        throw new Error('Cancellation was not confirmed. Please try again.');
      }
      if (!status.cancelled) applyTerminalJob(status);
      operation.controller?.abort();
      if (operation.jobId) forgetActiveImageJob(operation.jobId);
      setRecoverableJobId(null);
      setLoading(false);
      setGenerationStatus('idle', null);
      setPartialGallery([]);
    } catch {
      if (!mountedRef.current) return;
      if (operation.submissionFailed) {
        setLoading(false);
        setGenerationStatus('idle', null);
        setSubmissionUncertain(true);
        setError(
          'Couldn’t confirm the submission. Check History before trying again.',
        );
        return;
      }
      operation.cancelRequested = false;
      operationRef.current = operation;
      setGenerationStatus(operation.jobId ? 'generating' : 'submitting');
      if (operation.jobId) void pollImageJob(operation.jobId, null, operation);
      setError('Could not stop image generation. Please try Stop again.');
    } finally {
      stoppingRef.current = false;
    }
  }, [applyTerminalJob, pollImageJob]);

  return {
    submit,
    stopGeneration,
    recoverableJobId,
    deliveryWarning,
    submissionUncertain,
  };
}
