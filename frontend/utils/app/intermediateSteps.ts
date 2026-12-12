import {
  IntermediateStep,
  IntermediateStepCategory,
  IntermediateStepType,
  IntermediateStepState,
  getEventCategory,
  getEventState,
} from '@/types/intermediateSteps';

import { v4 as uuidv4 } from 'uuid';

/**
 * Format duration in human-readable format
 */
export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60000) return `${(ms / 1000).toFixed(1)}s`;

  const minutes = Math.floor(ms / 60000);
  const seconds = ((ms % 60000) / 1000).toFixed(0);
  return `${minutes}m ${seconds}s`;
}

// ─── User-Friendly Consolidated Steps ────────────────────────────────────────

export type OperationStatus =
  | 'active'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'queued'
  | 'waiting'
  | 'retrying';

export const OPERATION_LABELS: Record<OperationStatus, string> = {
  active: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  interrupted: 'Interrupted',
  queued: 'Queued',
  waiting: 'Waiting for input',
  retrying: 'Retrying',
};

export interface ConsolidatedStep {
  id: string;
  friendlyName: string;
  category: IntermediateStepCategory;
  status: OperationStatus;
  duration?: number;
  context?: string;
  input?: any;
  output?: any;
  startStep: IntermediateStep;
  endStep?: IntermediateStep;
  children: ConsolidatedStep[];
  depth: number;
}

const FRIENDLY_NAMES: Record<string, string> = {
  webscrape: 'Reading a website',
  serpapi_search: 'Searching the web',
  smart_milvus: 'Searching knowledge base',
  llm_sandbox: 'Running code',
  visual_media: 'Working with image',
  rss_feed: 'Reading RSS feeds',
  nat_nv_ingest: 'Processing document',
  agent_skills: 'Using agent skills',
  llm_diagnostics: 'Running diagnostics',
};

const CATEGORY_LABELS: Record<IntermediateStepCategory, string> = {
  [IntermediateStepCategory.LLM]: 'Thinking',
  [IntermediateStepCategory.TOOL]: 'Using tool',
  [IntermediateStepCategory.WORKFLOW]: 'Running workflow',
  [IntermediateStepCategory.TASK]: 'Processing',
  [IntermediateStepCategory.TTC]: 'Evaluating candidates',
  [IntermediateStepCategory.FUNCTION]: 'Running function',
  [IntermediateStepCategory.CUSTOM]: 'Processing',
  [IntermediateStepCategory.SPAN]: 'Processing',
};

function cleanupName(raw: string): string {
  return raw
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/\b\w/g, (c) => c.toUpperCase())
    .trim();
}

export function getFriendlyName(step: IntermediateStep): string {
  const category = getEventCategory(step.payload.event_type);
  const rawName = (
    step.payload.name ||
    step.function_ancestry?.function_name ||
    ''
  ).toLowerCase();

  // Check exact match first
  for (const [key, label] of Object.entries(FRIENDLY_NAMES)) {
    if (rawName === key || rawName.includes(key)) return label;
  }

  // Category-based fallback
  if (category === IntermediateStepCategory.LLM) return 'Thinking';

  // Clean up the raw name if we have one
  if (step.payload.name) return cleanupName(step.payload.name);
  if (step.function_ancestry?.function_name)
    return cleanupName(step.function_ancestry.function_name);

  return CATEGORY_LABELS[category] || 'Processing';
}

function extractContext(step: IntermediateStep): string | undefined {
  const category = getEventCategory(step.payload.event_type);

  // Don't show context for LLM steps (it's just the full prompt)
  if (category === IntermediateStepCategory.LLM) return undefined;

  // Try tool_inputs from metadata
  const meta = step.payload.metadata;
  if (meta) {
    const toolInputs = (meta as any).tool_inputs;
    if (toolInputs != null) {
      if (typeof toolInputs === 'string') return truncate(toolInputs, 120);
      // Try to extract a query/url/input field from tool inputs
      const queryField =
        toolInputs.query ||
        toolInputs.url ||
        toolInputs.input ||
        toolInputs.question ||
        toolInputs.search_query ||
        toolInputs.prompt;
      if (queryField && typeof queryField === 'string')
        return truncate(queryField, 120);
    }
  }

  // Try data.input
  const dataInput = step.payload.data?.input;
  if (dataInput) {
    if (typeof dataInput === 'string') return truncate(dataInput, 120);
    const queryField =
      dataInput.query || dataInput.url || dataInput.input || dataInput.question;
    if (queryField && typeof queryField === 'string')
      return truncate(queryField, 120);
  }

  return undefined;
}

function extractOutput(step: IntermediateStep): any {
  const meta = step.payload.metadata;
  if (meta) {
    const toolOutputs = (meta as any).tool_outputs;
    if (toolOutputs !== undefined) return toolOutputs;
    const chatResponses = (meta as any).chat_responses;
    if (chatResponses) return chatResponses;
    const spanOutputs = (meta as any).span_outputs;
    if (spanOutputs) return spanOutputs;
  }
  return (
    step.payload.data?.output ??
    step.payload.data?.result ??
    step.payload.data?.response
  );
}

/**
 * Identity of one delivered step event. A call can use one UUID for both START
 * and END, so the phase is part of the identity (as in normalizeSteps). Steps
 * without a UUID compare by content.
 */
function stepEventKey(step: any): string {
  const uuid = step?.payload?.UUID;
  return uuid
    ? JSON.stringify([uuid, step.payload.event_type])
    : JSON.stringify(step);
}

function redeliveredStep<T>(previous: T, incoming: T): T {
  const older = previous as any;
  const newer = incoming as any;
  return {
    ...older,
    ...newer,
    payload: { ...older?.payload, ...newer?.payload },
  };
}

/**
 * Add one live step. A redelivery of the same event replaces its earlier copy
 * in place, so a tool call keeps its position, input and start time.
 */
export function appendIntermediateStep<T>(steps: T[] = [], step?: T): T[] {
  if (!step) return steps;
  const key = stepEventKey(step);
  const index = steps.findIndex((existing) => stepEventKey(existing) === key);
  if (index === -1) return [...steps, step];
  const next = [...steps];
  next[index] = redeliveredStep(steps[index], step);
  return next;
}

/**
 * Reconcile known steps with a snapshot of the same run.
 *
 * A snapshot without a step list (for example a pushed OAuth status record)
 * says nothing about the steps and keeps the known list. Otherwise the result
 * follows the snapshot's order, then adds known steps it does not contain:
 * live events that are newer than the snapshot, or events it omitted. No
 * event is duplicated and none is dropped.
 */
export function mergeIntermediateStepSnapshot<T>(
  known: T[] | undefined,
  snapshot: T[] | undefined,
): T[] | undefined {
  if (!Array.isArray(snapshot)) return known;
  if (!known?.length) return snapshot;
  const knownByKey = new Map<string, T>();
  for (const step of known) knownByKey.set(stepEventKey(step), step);
  const merged: T[] = [];
  const included = new Set<string>();
  for (const step of snapshot) {
    const key = stepEventKey(step);
    if (included.has(key)) continue;
    included.add(key);
    const previous = knownByKey.get(key);
    merged.push(previous ? redeliveredStep(previous, step) : step);
  }
  for (const step of known) {
    const key = stepEventKey(step);
    if (included.has(key)) continue;
    included.add(key);
    merged.push(step);
  }
  return merged;
}

/** Normalize once at the UI boundary; messages remain the source of truth per turn. */
export function normalizeSteps(steps: any[]): IntermediateStep[] {
  const byEvent = new Map<string, IntermediateStep>();
  for (const raw of steps) {
    const step = raw?.payload?.event_type ? raw : migrateOldStepFormat(raw);
    if (!step?.payload?.UUID) continue;
    // A call can use one UUID for both START and END. Deduplicate deliveries
    // within a phase without dropping the other half of the operation.
    const key = JSON.stringify([step.payload.UUID, step.payload.event_type]);
    const previous = byEvent.get(key);
    if (
      previous &&
      previous.payload.event_timestamp > step.payload.event_timestamp
    )
      continue;
    byEvent.set(key, {
      ...step,
      parent_id: step.parent_id || 'root',
      function_ancestry: step.function_ancestry || {
        node_id: step.payload.UUID,
        parent_id: step.parent_id || null,
        function_name: step.payload.name || '',
        depth: 0,
      },
    });
  }
  return [...byEvent.values()];
}

export function flattenSteps(steps: ConsolidatedStep[]): ConsolidatedStep[] {
  return steps.flatMap((step) => [step, ...flattenSteps(step.children)]);
}

export function parseStepOutput(output: any): any {
  if (typeof output !== 'string') return output;
  try {
    return JSON.parse(output);
  } catch {
    return output;
  }
}

function operationStatus(
  step: IntermediateStep,
  fallback: OperationStatus,
): OperationStatus {
  const output =
    getEventCategory(step.payload.event_type) === IntermediateStepCategory.TOOL
      ? parseStepOutput(extractOutput(step))
      : undefined;
  const sources = [
    step.payload,
    step.payload.metadata,
    step.payload.data,
    output,
  ];
  for (const source of sources) {
    if (!source || typeof source !== 'object') continue;
    if (source.isError === true || source.is_error === true || source.error)
      return 'failed';
    switch (source.status) {
      case 'error':
      case 'failed':
      case 'failure':
        return 'failed';
      case 'cancelled':
      case 'canceled':
      case 'interrupted':
        return 'interrupted';
      case 'queued':
      case 'pending':
        return 'queued';
      case 'waiting':
      case 'oauth_required':
      case 'approval_required':
        return 'waiting';
      case 'retrying':
        return 'retrying';
    }
  }
  if (typeof output === 'string' && /^(Error:|Tool failed \()/.test(output))
    return 'failed';
  return fallback;
}

/** Brief, factual tool outcomes; never turn model prompts into activity summaries. */
export function getOutcomeSummary(step: ConsolidatedStep): string {
  if (step.category !== IntermediateStepCategory.TOOL)
    return OPERATION_LABELS[step.status];
  const output = parseStepOutput(step.output);
  if (step.status === 'completed') {
    for (const key of ['matches', 'results', 'documents', 'items']) {
      if (Array.isArray(output?.[key])) return `${output[key].length} ${key}`;
    }
    if (Array.isArray(output))
      return `${output.length} result${output.length === 1 ? '' : 's'}`;
  }
  const summary =
    typeof output === 'string'
      ? output
      : output?.summary ?? output?.message ?? output?.error ?? output?.content;
  if (typeof summary === 'string' && summary.trim())
    return `${OPERATION_LABELS[step.status]} · ${truncate(
      summary.replace(/\s+/g, ' ').trim(),
      120,
    )}`;
  return OPERATION_LABELS[step.status];
}

function truncate(str: string, maxLen: number): string {
  if (str.length <= maxLen) return str;
  return str.substring(0, maxLen).trimEnd() + '...';
}

/**
 * Consolidate START/END pairs into single user-friendly entries.
 * Active steps (START without matching END) show as in-progress.
 *
 * Pairing uses a queue per name+parent_id key so repeated operations
 * (e.g. multiple LLM calls) each get their own pair.
 * END events can also match via span_event_timestamp ≈ START timestamp.
 */
export function consolidateSteps(
  steps: IntermediateStep[],
  isComplete?: boolean,
): ConsolidatedStep[] {
  const sorted = normalizeSteps(steps).sort(
    (a, b) => a.payload.event_timestamp - b.payload.event_timestamp,
  );

  // Queue of unpaired STARTs per name+parent key
  const startQueues = new Map<string, IntermediateStep[]>();
  // Completed pairs
  const pairs: { start: IntermediateStep; end: IntermediateStep }[] = [];
  // Orphaned ENDs (no matching START found)
  const orphanedEnds: IntermediateStep[] = [];

  sorted.forEach((step) => {
    const state = getEventState(step.payload.event_type);
    if (state === IntermediateStepState.CHUNK) return;

    const key = `${getEventCategory(step.payload.event_type)}::${
      step.payload.name || step.function_ancestry.function_name
    }::${step.parent_id}`;

    if (state === IntermediateStepState.START) {
      const queue = startQueues.get(key) || [];
      queue.push(step);
      startQueues.set(key, queue);
    } else if (state === IntermediateStepState.END) {
      const queue = startQueues.get(key);

      if (queue && queue.length > 0) {
        // Shared call UUIDs identify concurrent operations even if they finish
        // out of order. Backends with separate event UUIDs use the span time,
        // then the earliest unpaired START when neither identity is available.
        let matchIdx = queue.findIndex(
          (start) => start.payload.UUID === step.payload.UUID,
        );
        if (
          matchIdx < 0 &&
          step.payload.span_event_timestamp &&
          queue.length > 1
        ) {
          const spanTs = step.payload.span_event_timestamp;
          const bestIdx = queue.findIndex(
            (s) => Math.abs(s.payload.event_timestamp - spanTs) < 0.01,
          );
          if (bestIdx >= 0) matchIdx = bestIdx;
        }
        if (matchIdx < 0) matchIdx = 0;
        const matchedStart = queue.splice(matchIdx, 1)[0];
        pairs.push({ start: matchedStart, end: step });
      } else {
        orphanedEnds.push(step);
      }
    }
  });

  // Build consolidated steps from pairs + remaining unpaired STARTs + orphaned ENDs
  const consolidated: ConsolidatedStep[] = [];

  // Paired steps (completed)
  pairs.forEach(({ start, end }) => {
    let duration: number | undefined;
    if (end.payload.span_event_timestamp) {
      duration =
        (end.payload.event_timestamp - end.payload.span_event_timestamp) * 1000;
    } else {
      duration =
        (end.payload.event_timestamp - start.payload.event_timestamp) * 1000;
    }

    consolidated.push({
      id: start.payload.UUID,
      friendlyName: getFriendlyName(end),
      category: getEventCategory(end.payload.event_type),
      status: operationStatus(end, 'completed'),
      duration,
      context: extractContext(start) || extractContext(end),
      input:
        start.payload.data?.input ??
        (start.payload.metadata as any)?.tool_inputs,
      output: extractOutput(end),
      startStep: start,
      endStep: end,
      children: [],
      depth: start.function_ancestry.depth || 0,
    });
  });

  // A missing END is not evidence of success, even after a turn finishes.
  startQueues.forEach((queue) => {
    queue.forEach((start) => {
      const status = operationStatus(start, 'active');
      consolidated.push({
        id: start.payload.UUID,
        friendlyName: getFriendlyName(start),
        category: getEventCategory(start.payload.event_type),
        status:
          isComplete && status !== 'failed' && status !== 'interrupted'
            ? 'interrupted'
            : status,
        context: extractContext(start),
        input:
          start.payload.data?.input ??
          (start.payload.metadata as any)?.tool_inputs,
        startStep: start,
        children: [],
        depth: start.function_ancestry.depth || 0,
      });
    });
  });

  // Orphaned ENDs (completed but no START found — use span_event_timestamp for duration)
  orphanedEnds.forEach((end) => {
    let duration: number | undefined;
    if (end.payload.span_event_timestamp) {
      duration =
        (end.payload.event_timestamp - end.payload.span_event_timestamp) * 1000;
    }

    consolidated.push({
      id: end.payload.UUID,
      friendlyName: getFriendlyName(end),
      category: getEventCategory(end.payload.event_type),
      status: operationStatus(end, 'completed'),
      duration,
      context: extractContext(end),
      output: extractOutput(end),
      startStep: end,
      endStep: end,
      children: [],
      depth: end.function_ancestry.depth || 0,
    });
  });

  // Sort by start time
  consolidated.sort(
    (a, b) =>
      a.startStep.payload.event_timestamp - b.startStep.payload.event_timestamp,
  );

  // Build hierarchy from depth/parent relationships
  return buildConsolidatedHierarchy(consolidated);
}

function buildConsolidatedHierarchy(
  steps: ConsolidatedStep[],
): ConsolidatedStep[] {
  if (steps.length === 0) return [];

  const rootSteps: ConsolidatedStep[] = [];

  steps.forEach((step) => {
    // Find the right parent based on parent_id
    const parentId = step.startStep.parent_id;

    if (parentId === 'root' || !parentId) {
      rootSteps.push(step);
    } else {
      // Look for a matching parent in existing consolidated steps
      const parent = findParent(rootSteps, parentId);
      if (parent) {
        parent.children.push(step);
      } else {
        rootSteps.push(step);
      }
    }
  });

  return rootSteps;
}

function findParent(
  steps: ConsolidatedStep[],
  parentId: string,
): ConsolidatedStep | null {
  for (const step of steps) {
    if (
      step.startStep.payload.UUID === parentId ||
      step.endStep?.payload.UUID === parentId
    ) {
      return step;
    }
    const found = findParent(step.children, parentId);
    if (found) return found;
  }
  return null;
}

/**
 * Convert old intermediate step format to new format (for migration)
 */
export function migrateOldStepFormat(oldStep: any): IntermediateStep | null {
  try {
    // Basic validation
    if (!oldStep || typeof oldStep !== 'object') return null;

    // Map old type to new event type
    let eventType: IntermediateStepType = IntermediateStepType.CUSTOM_START;
    if (oldStep.type === 'system_intermediate') {
      if (oldStep.status === 'completed') {
        eventType = IntermediateStepType.CUSTOM_END;
      }
    }

    // Create new format step
    const newStep: IntermediateStep = {
      parent_id: oldStep.parent_id || 'root',
      function_ancestry: {
        node_id: oldStep.id || 'unknown',
        parent_id: oldStep.parent_id || null,
        function_name: oldStep.content?.name || 'Unknown Function',
        depth: 0,
      },
      payload: {
        event_type: eventType,
        event_timestamp: oldStep.time_stamp || Date.now() / 1000,
        name: oldStep.content?.name || oldStep.name || 'Migrated Step',
        metadata: {
          migrated: true,
          original_data: oldStep,
        },
        data: {
          output: oldStep.content?.payload || oldStep.content,
        },
        UUID: oldStep.id || `migrated-${uuidv4()}`,
      },
    };

    return newStep;
  } catch (error) {
    console.error('Error migrating old step format:', error);
    return null;
  }
}
