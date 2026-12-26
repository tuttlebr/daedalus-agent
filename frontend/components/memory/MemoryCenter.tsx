'use client';

import {
  IconAlertTriangle,
  IconCheck,
  IconDatabase,
  IconEdit,
  IconFileText,
  IconRefresh,
  IconSearch,
  IconTrash,
  IconX,
} from '@tabler/icons-react';
import { FormEvent, useCallback, useEffect, useRef, useState } from 'react';

import { PageHeader } from '@/components/layout/PageHeader';
import { ToolbarButton } from '@/components/layout/ToolbarSlot';
import { MarkdownRenderer } from '@/components/markdown/MarkdownRenderer';
import { Badge, Button, Select } from '@/components/primitives';
import { GlassCard, ModalSurface } from '@/components/surfaces';

import { PersonalProcedures } from './PersonalProcedures';
import { ProfileImport } from './ProfileImport';

import { useUISettingsStore } from '@/state/uiSettingsStore';

type MemoryFact = {
  id: string;
  text: string;
  fact_type?: 'world' | 'experience' | 'observation' | string;
  state?: string;
  context?: string;
  date?: string;
  mentioned_at?: string;
  created_at?: string;
  tags?: string[];
};

type MemorySource = {
  id: string;
  created_at?: string;
  updated_at?: string;
  memory_unit_count?: number;
  text_length?: number;
  tags?: string[];
};

type MemorySourceDetail = MemorySource & {
  original_text?: string | null;
  document_metadata?: Record<string, unknown> | null;
};

type KnowledgePage = {
  id: string;
  name: string;
  description?: string;
  timestamp?: string;
  is_stale?: boolean;
  body?: string | null;
  markdown?: string;
};

type Operation = {
  jobId: string;
  operationId: string;
  updatedAt: number;
  status: string;
};

type RetentionStatus = {
  attention?: Operation[];
  recent?: Operation[];
  total: number;
  counts: {
    accepted?: number;
    pending?: number;
    processing?: number;
    completed?: number;
    zero_fact?: number;
    failed?: number;
    timed_out?: number;
  };
};

type Page<T> = { items: T[]; total: number; limit: number; offset: number };

const PAGE_SIZE = 25;
const CLEAR_CONFIRMATION = 'DELETE ALL MY MEMORIES';

async function requestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(
      typeof body?.error === 'string'
        ? body.error
        : typeof body?.detail === 'string'
        ? body.detail
        : 'Memory request failed.',
    );
  }
  return body as T;
}

function when(value?: string) {
  if (!value) return 'Date unavailable';
  const parsed = new Date(value);
  return Number.isNaN(parsed.valueOf())
    ? 'Date unavailable'
    : parsed.toLocaleString();
}

function MemoryAttention({ status }: { status: RetentionStatus }) {
  const count = (status.counts.failed || 0) + (status.counts.timed_out || 0);
  const items = (status.attention ?? status.recent ?? []).filter(
    (item) => item.status === 'failed' || item.status === 'timed_out',
  );
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const target = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (open) target.current?.focus();
  }, [open]);
  if (!count) return null;
  return (
    <>
      <button
        type="button"
        className="min-h-touch-min rounded-lg px-2 font-medium text-primary underline focus-visible:ring-2 focus-visible:ring-focus"
        ref={trigger}
        aria-controls="memory-attention"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        Needs attention {count}
      </button>
      <div
        id="memory-attention"
        ref={target}
        role="region"
        aria-label="Memory operations needing attention"
        hidden={!open}
        tabIndex={-1}
        className="w-full min-w-0 space-y-2 break-words rounded-xl bg-control p-3 text-sm text-primary focus-visible:ring-2 focus-visible:ring-focus"
      >
        <ul className="divide-y divide-separator">
          {items.map((item) => (
            <li key={item.jobId} className="py-2">
              <strong>
                {item.status === 'failed' ? 'Failed' : 'Timed out'}
              </strong>{' '}
              ·{' '}
              {Number.isFinite(item.updatedAt)
                ? new Date(item.updatedAt).toLocaleString()
                : 'Time unavailable'}
              <p>
                Operation · {item.operationId || item.jobId || 'Unavailable'}
              </p>
            </li>
          ))}
        </ul>
        {items.length < count && (
          <p>Details unavailable for {count - items.length} operations.</p>
        )}
        <p>
          Check Advanced Facts for the expected memory. A source link is
          unavailable for these operations.
        </p>
        <button
          type="button"
          className="min-h-touch-min rounded-lg font-medium underline focus-visible:ring-2 focus-visible:ring-focus"
          onClick={() => {
            setOpen(false);
            trigger.current?.focus();
          }}
        >
          Close activity
        </button>
      </div>
    </>
  );
}

export function MemoryCenter() {
  const [tab, setTab] = useState<'pages' | 'memories' | 'sources'>('pages');
  const [query, setQuery] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [memoryType, setMemoryType] = useState('');
  const [offset, setOffset] = useState(0);
  const [memories, setMemories] = useState<Page<MemoryFact>>({
    items: [],
    total: 0,
    limit: PAGE_SIZE,
    offset: 0,
  });
  const [sources, setSources] = useState<Page<MemorySource>>({
    items: [],
    total: 0,
    limit: PAGE_SIZE,
    offset: 0,
  });
  const [pages, setPages] = useState<Page<KnowledgePage>>({
    items: [],
    total: 0,
    limit: PAGE_SIZE,
    offset: 0,
  });
  const [retentionStatus, setRetentionStatus] =
    useState<RetentionStatus | null>(null);
  const [selectedPage, setSelectedPage] = useState<KnowledgePage | null>(null);
  const [selectedSource, setSelectedSource] =
    useState<MemorySourceDetail | null>(null);
  const [editing, setEditing] = useState<MemoryFact | null>(null);
  const [editText, setEditText] = useState('');
  const [clearText, setClearText] = useState('');
  const [showClear, setShowClear] = useState(false);
  const [loading, setLoading] = useState(true);
  const [workingItem, setWorkingId] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);
  const workingId = importing ? 'profile-import' : workingItem;
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const refreshSequence = useRef(0);
  const detailSequence = useRef(0);
  const categoriesRef = useRef<HTMLDivElement>(null);
  const [stacked, setStacked] = useState(false);
  // Each editor opening is a session; a save only closes the editor it began in.
  const editSession = useRef(0);

  // Follow the actual layout when text size or sidebar width changes.
  useEffect(() => {
    const categories = categoriesRef.current;
    if (!categories || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      const [first, second] = categories.children;
      setStacked(
        first.getBoundingClientRect().top !==
          second.getBoundingClientRect().top,
      );
    });
    observer.observe(categories);
    return () => observer.disconnect();
  }, []);

  const refresh = useCallback(async () => {
    const sequence = ++refreshSequence.current;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        limit: String(PAGE_SIZE),
        offset: String(offset),
      });
      if (submittedQuery) params.set('q', submittedQuery);
      if (tab === 'memories' && memoryType) {
        params.set('memory_type', memoryType);
      }
      const statusRequest = requestJson<RetentionStatus>('/api/memory/status')
        .then((status) => {
          if (sequence === refreshSequence.current) setRetentionStatus(status);
        })
        .catch(() => {
          if (sequence === refreshSequence.current) setRetentionStatus(null);
        });
      if (tab === 'pages') {
        const response = await requestJson<{
          items: KnowledgePage[];
          total: number;
        }>('/api/memory/pages');
        const normalizedQuery = submittedQuery.toLocaleLowerCase();
        const matching = normalizedQuery
          ? response.items.filter((page) =>
              `${page.name} ${page.description || ''}`
                .toLocaleLowerCase()
                .includes(normalizedQuery),
            )
          : response.items;
        if (sequence !== refreshSequence.current) return;
        setPages({
          items: matching.slice(offset, offset + PAGE_SIZE),
          total: matching.length,
          limit: PAGE_SIZE,
          offset,
        });
      } else if (tab === 'memories') {
        const response = await requestJson<Page<MemoryFact>>(
          `/api/memory/memories?${params.toString()}`,
        );
        if (sequence === refreshSequence.current) setMemories(response);
      } else {
        const response = await requestJson<Page<MemorySource>>(
          `/api/memory/sources?${params.toString()}`,
        );
        if (sequence === refreshSequence.current) setSources(response);
      }
      await statusRequest;
    } catch (requestError) {
      if (sequence !== refreshSequence.current) return;
      setError(
        requestError instanceof Error
          ? requestError.message
          : 'Memory is temporarily unavailable.',
      );
    } finally {
      if (sequence === refreshSequence.current) setLoading(false);
    }
  }, [memoryType, offset, submittedQuery, tab]);
  // Mutations finish after the user may have changed tab, page or search.
  // Reload what is on screen, not the view captured when the request began.
  const refreshCurrent = useRef(refresh);
  refreshCurrent.current = refresh;

  useEffect(() => {
    void refresh();
    const listRequests = refreshSequence;
    const detailRequests = detailSequence;
    return () => {
      listRequests.current++;
      detailRequests.current++;
    };
  }, [refresh]);

  const submitSearch = (event: FormEvent) => {
    event.preventDefault();
    detailSequence.current++;
    setWorkingId(null);
    setSelectedPage(null);
    setSelectedSource(null);
    setOffset(0);
    if (submittedQuery === query.trim() && offset === 0) void refresh();
    else setSubmittedQuery(query.trim());
  };

  const openEditor = (memory: MemoryFact) => {
    editSession.current++;
    setError(null);
    setEditing(memory);
    setEditText(memory.text);
  };

  const editMemory = async () => {
    if (!editing || !editText.trim()) return;
    const session = editSession.current;
    setWorkingId(editing.id);
    setError(null);
    try {
      await requestJson(
        `/api/memory/memories/${encodeURIComponent(editing.id)}`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: editText.trim() }),
        },
      );
      if (session === editSession.current) setEditing(null);
      setNotice(
        'Memory updated. Derived observations will refresh in the background.',
      );
      await refreshCurrent.current();
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : 'Update failed.',
      );
    } finally {
      setWorkingId(null);
    }
  };

  const invalidateMemory = async (memory: MemoryFact) => {
    if (
      !window.confirm(
        'Forget this memory? It will be excluded from future recall.',
      )
    ) {
      return;
    }
    setWorkingId(memory.id);
    setError(null);
    try {
      await requestJson(
        `/api/memory/memories/${encodeURIComponent(memory.id)}/invalidate`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            reason: 'user requested forget in Memory Center',
          }),
        },
      );
      setNotice('Memory forgotten and removed from future recall.');
      await refreshCurrent.current();
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : 'Forget failed.',
      );
    } finally {
      setWorkingId(null);
    }
  };

  const openSource = async (source: MemorySource) => {
    const sequence = ++detailSequence.current;
    setWorkingId(source.id);
    setError(null);
    try {
      const detail = await requestJson<MemorySourceDetail>(
        `/api/memory/sources/${encodeURIComponent(source.id)}`,
      );
      if (
        sequence === detailSequence.current &&
        useUISettingsStore.getState().activeView === 'memory'
      )
        setSelectedSource(detail);
    } catch {
      if (sequence === detailSequence.current)
        setError('Could not open this source. Try again.');
    } finally {
      if (sequence === detailSequence.current) setWorkingId(null);
    }
  };

  const openPage = async (page: KnowledgePage) => {
    const sequence = ++detailSequence.current;
    setWorkingId(page.id);
    setError(null);
    try {
      const detail = await requestJson<KnowledgePage>(
        `/api/memory/pages/${encodeURIComponent(page.id)}`,
      );
      if (
        sequence === detailSequence.current &&
        useUISettingsStore.getState().activeView === 'memory'
      )
        setSelectedPage(detail);
    } catch {
      if (sequence === detailSequence.current)
        setError('Could not open this Knowledge Page. Try again.');
    } finally {
      if (sequence === detailSequence.current) setWorkingId(null);
    }
  };

  const deleteSource = async (sourceId: string) => {
    if (
      !window.confirm('Delete this source and every memory extracted from it?')
    )
      return;
    setWorkingId(sourceId);
    setError(null);
    try {
      await requestJson(`/api/memory/sources/${encodeURIComponent(sourceId)}`, {
        method: 'DELETE',
      });
      setSelectedSource(null);
      setNotice('Source and its extracted memories were deleted.');
      await refreshCurrent.current();
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : 'Delete failed.',
      );
    } finally {
      setWorkingId(null);
    }
  };

  const clearAll = async () => {
    if (clearText !== CLEAR_CONFIRMATION) return;
    setWorkingId('clear-all');
    setError(null);
    try {
      await requestJson('/api/memory/memories/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmation: clearText }),
      });
      setShowClear(false);
      setClearText('');
      setSelectedPage(null);
      setSelectedSource(null);
      setNotice('All memories were cleared.');
      await refreshCurrent.current();
    } catch (requestError) {
      setError(
        requestError instanceof Error ? requestError.message : 'Clear failed.',
      );
    } finally {
      setWorkingId(null);
    }
  };

  const page =
    tab === 'pages' ? pages : tab === 'memories' ? memories : sources;
  const canPrevious = !loading && offset > 0;
  const canNext = !loading && offset + PAGE_SIZE < page.total;
  const categoryLabel =
    tab === 'pages'
      ? 'Knowledge Pages'
      : tab === 'memories'
      ? 'remembered facts'
      : 'sources';

  return (
    <section className="app-page app-workspace h-full overflow-y-auto pb-8">
      <div className="app-content-rail memory-content space-y-6">
        <PageHeader
          title="Memory Center"
          description="Review what Daedalus remembers, where it came from, and what you want to change."
          actions={
            <ToolbarButton
              icon={<IconRefresh />}
              label="Refresh"
              busy={loading}
              onClick={() => void refresh()}
            />
          }
        />

        <GlassCard
          variant="subtle"
          className="flex gap-3 text-sm text-dark-text-secondary"
        >
          <IconDatabase
            className="mt-0.5 flex-shrink-0 text-nvidia-blue"
            size={19}
          />
          <p>
            Daedalus uses memories to personalize your chats and saves useful
            details from your requests and its answers. You can review, edit, or
            delete them here. Tool activity is not saved automatically.
          </p>
        </GlassCard>

        <PersonalProcedures />
        {retentionStatus && (
          <GlassCard variant="subtle" className="space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm font-medium text-dark-text-primary">
                Memory activity
              </p>
              <span className="text-sm text-dark-text-secondary">
                Last {retentionStatus.total} operations
              </span>
            </div>
            <div className="memory-activity-counts flex flex-wrap gap-2 text-sm">
              <Badge size="md" variant="default">
                Completed {retentionStatus.counts.completed || 0}
              </Badge>
              <Badge size="md" variant="default">
                No new memories {retentionStatus.counts.zero_fact || 0}
              </Badge>
              <Badge size="md" variant="default">
                Pending{' '}
                {(retentionStatus.counts.accepted || 0) +
                  (retentionStatus.counts.pending || 0) +
                  (retentionStatus.counts.processing || 0)}
              </Badge>
              <MemoryAttention status={retentionStatus} />
            </div>
          </GlassCard>
        )}

        <div
          ref={categoriesRef}
          className="app-segmented memory-categories"
          role="tablist"
          aria-label="Memory categories"
          aria-orientation={stacked ? 'vertical' : 'horizontal'}
        >
          {(['pages', 'memories', 'sources'] as const).map((item) => (
            <button
              key={item}
              type="button"
              role="tab"
              aria-selected={tab === item}
              tabIndex={tab === item ? 0 : -1}
              onKeyDown={(event) => {
                const tabs = Array.from(
                  event.currentTarget.parentElement!.querySelectorAll<HTMLButtonElement>(
                    '[role="tab"]',
                  ),
                );
                const index = tabs.indexOf(event.currentTarget);
                const next =
                  event.key === 'ArrowRight' ||
                  (stacked && event.key === 'ArrowDown')
                    ? (index + 1) % tabs.length
                    : event.key === 'ArrowLeft' ||
                      (stacked && event.key === 'ArrowUp')
                    ? (index + tabs.length - 1) % tabs.length
                    : event.key === 'Home'
                    ? 0
                    : event.key === 'End'
                    ? tabs.length - 1
                    : -1;
                if (next !== -1) {
                  event.preventDefault();
                  tabs[next].click();
                  tabs[next].focus();
                }
              }}
              onClick={() => {
                setTab(item);
                setOffset(0);
                setSelectedPage(null);
                setSelectedSource(null);
                setWorkingId(null);
                detailSequence.current++;
              }}
              className="app-segment px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
            >
              {item === 'pages'
                ? 'Knowledge Pages'
                : item === 'memories'
                ? 'Advanced Facts'
                : 'Sources'}
            </button>
          ))}
        </div>

        <form
          onSubmit={submitSearch}
          className="flex flex-wrap items-center gap-2"
        >
          <label className="relative min-w-[220px] flex-1">
            <span className="sr-only">Search {tab}</span>
            <IconSearch
              size={17}
              className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-dark-text-secondary"
            />
            <input
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder={
                tab === 'pages'
                  ? 'Search Knowledge Pages'
                  : tab === 'memories'
                  ? 'Search remembered facts'
                  : 'Search source IDs'
              }
              className="min-h-9 w-full rounded-xl border border-separator/70 bg-fill/5 py-1.5 pl-10 pr-3 text-sm text-dark-text-primary focus-visible:ring-2 focus-visible:ring-focus"
            />
          </label>
          {tab === 'memories' && (
            <Select
              value={memoryType}
              onChange={(event) => {
                setMemoryType(event.target.value);
                setOffset(0);
              }}
              aria-label="Memory type"
              containerClassName="w-full sm:w-44"
            >
              <option value="">All types</option>
              <option value="world">Facts</option>
              <option value="experience">Experiences</option>
              <option value="observation">Observations</option>
            </Select>
          )}
          <Button type="submit" variant="secondary" size="sm">
            Search
          </Button>
          {(query || submittedQuery || memoryType) && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                setQuery('');
                setSubmittedQuery('');
                setMemoryType('');
                setOffset(0);
                setSelectedPage(null);
                setSelectedSource(null);
                setWorkingId(null);
                detailSequence.current++;
              }}
            >
              Clear search
            </Button>
          )}
        </form>

        {error && !editing && (
          <p
            role="alert"
            className="rounded-lg border border-error bg-error/10 px-4 py-3 text-sm text-primary"
          >
            {error}
          </p>
        )}
        {notice && (
          <p
            role="status"
            className="flex items-center gap-2 rounded-lg border border-nvidia-green/30 bg-nvidia-green/10 px-4 py-3 text-sm text-nvidia-green"
          >
            <IconCheck size={16} /> {notice}
          </p>
        )}

        <p role="status" className="text-sm text-secondary">
          {loading
            ? `Loading ${categoryLabel}…`
            : workingId && !editing
            ? 'Opening or updating memory…'
            : error
            ? 'Memory could not be updated. Use Refresh to try again.'
            : `${page.total} ${categoryLabel}${
                submittedQuery ? ` matching “${submittedQuery}”` : ''
              }`}
        </p>
        {!loading && page.items.length === 0 && !error && (
          <GlassCard className="py-10 text-center text-sm text-dark-text-secondary">
            {submittedQuery || memoryType
              ? 'No results. Try another search or clear the filters.'
              : `No ${categoryLabel} yet. Useful details from your chats will appear here.`}
          </GlassCard>
        )}

        <div aria-busy={loading}>
          {tab === 'pages' ? (
            <div className="space-y-3">
              {pages.items.map((knowledgePage) => (
                <GlassCard key={knowledgePage.id} className="space-y-2">
                  <button
                    type="button"
                    aria-disabled={loading || workingId !== null}
                    aria-busy={workingId === knowledgePage.id}
                    onClick={(event) => {
                      event.currentTarget.focus();
                      if (!loading && !workingId) void openPage(knowledgePage);
                    }}
                    className="flex w-full items-start justify-between gap-3 text-left"
                  >
                    <span className="flex min-w-0 items-start gap-3">
                      <IconFileText
                        className="mt-0.5 flex-shrink-0 text-nvidia-green"
                        size={19}
                      />
                      <span className="min-w-0">
                        <span className="block font-medium text-dark-text-primary">
                          {knowledgePage.name}
                        </span>
                        <span className="mt-1 line-clamp-3 text-sm leading-relaxed text-dark-text-secondary">
                          {knowledgePage.description}
                        </span>
                      </span>
                    </span>
                    <Badge
                      variant={knowledgePage.is_stale ? 'warning' : 'secondary'}
                    >
                      {knowledgePage.is_stale ? 'Refreshing' : 'Current'}
                    </Badge>
                  </button>
                </GlassCard>
              ))}
            </div>
          ) : tab === 'memories' ? (
            <div className="space-y-3">
              {memories.items.map((memory) => (
                <GlassCard key={memory.id} className="space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="min-w-0 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <Badge size="md" variant="default">
                          {memory.fact_type || 'fact'}
                        </Badge>
                        {memory.state && memory.state !== 'valid' && (
                          <Badge variant="warning">{memory.state}</Badge>
                        )}
                        <span className="text-sm text-dark-text-secondary">
                          {when(
                            memory.mentioned_at ||
                              memory.date ||
                              memory.created_at,
                          )}
                        </span>
                      </div>
                      <p className="whitespace-pre-wrap break-words text-sm text-dark-text-primary">
                        {memory.text}
                      </p>
                      {memory.context && (
                        <p className="text-sm text-dark-text-secondary">
                          {memory.context}
                        </p>
                      )}
                      {memory.fact_type === 'observation' && (
                        <p className="text-sm text-dark-text-secondary">
                          Edit or forget the underlying facts to change this
                          observation.
                        </p>
                      )}
                    </div>
                    {(memory.fact_type === 'world' ||
                      memory.fact_type === 'experience') && (
                      <div className="flex flex-shrink-0 gap-1">
                        <button
                          type="button"
                          aria-label="Edit memory"
                          disabled={importing}
                          className="rounded-lg p-2 text-dark-text-secondary hover:bg-fill/[0.05] hover:text-dark-text-primary"
                          onClick={() => openEditor(memory)}
                        >
                          <IconEdit size={17} />
                        </button>
                        <button
                          type="button"
                          aria-label="Forget memory"
                          disabled={importing || workingId === memory.id}
                          className="rounded-lg p-2 text-dark-text-secondary hover:bg-error/10 hover:text-primary disabled:opacity-50"
                          onClick={() => void invalidateMemory(memory)}
                        >
                          <IconTrash size={17} />
                        </button>
                      </div>
                    )}
                  </div>
                  {memory.tags && memory.tags.length > 0 && (
                    <div className="flex flex-wrap gap-1">
                      {memory.tags.map((tag) => (
                        <span
                          key={tag}
                          className="rounded bg-fill/[0.05] px-2 py-1 text-sm text-dark-text-secondary"
                        >
                          {tag}
                        </span>
                      ))}
                    </div>
                  )}
                </GlassCard>
              ))}
            </div>
          ) : (
            <div className="space-y-3">
              {sources.items.map((source) => (
                <GlassCard
                  key={source.id}
                  className="flex items-center justify-between gap-3"
                >
                  <button
                    type="button"
                    aria-disabled={loading || workingId !== null}
                    aria-busy={workingId === source.id}
                    onClick={(event) => {
                      event.currentTarget.focus();
                      if (!loading && !workingId) void openSource(source);
                    }}
                    className="flex min-w-0 flex-1 items-start gap-3 text-left"
                  >
                    <IconFileText
                      className="mt-0.5 flex-shrink-0 text-nvidia-blue"
                      size={19}
                    />
                    <span className="min-w-0">
                      <span className="block truncate text-sm font-medium text-dark-text-primary">
                        {source.id}
                      </span>
                      <span className="block text-sm text-dark-text-secondary">
                        {source.memory_unit_count || 0} memories ·{' '}
                        {source.text_length || 0} characters ·{' '}
                        {when(source.updated_at)}
                      </span>
                    </span>
                  </button>
                  <IconSearch
                    size={17}
                    className="flex-shrink-0 text-dark-text-secondary"
                  />
                </GlassCard>
              ))}
            </div>
          )}
        </div>

        {/* The status line above reports the count; page controls appear
            only when there is more than one page. */}
        {(page.total > PAGE_SIZE || offset > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-3 text-sm text-dark-text-secondary">
            <span className="tabular-nums">
              Page {Math.floor(offset / PAGE_SIZE) + 1} of{' '}
              {Math.max(1, Math.ceil(page.total / PAGE_SIZE))}
            </span>
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                size="sm"
                disabled={!canPrevious}
                onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}
              >
                Previous
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!canNext}
                onClick={() => setOffset(offset + PAGE_SIZE)}
              >
                Next
              </Button>
            </div>
          </div>
        )}

        <ProfileImport
          disabled={loading || !!workingId || showClear}
          importing={importing}
          onBusy={setImporting}
          onImported={() => void refreshCurrent.current()}
        />

        <GlassCard
          variant="subtle"
          className="space-y-3 border border-destructive/40"
        >
          <div className="flex items-start gap-3">
            <IconAlertTriangle
              size={19}
              aria-hidden="true"
              className="mt-0.5 flex-shrink-0 text-destructive"
            />
            <div className="space-y-1">
              <p className="font-medium text-dark-text-primary">
                Clear all memory
              </p>
              <p className="text-sm text-dark-text-secondary">
                This removes every retained source and fact for your account. It
                does not delete chat history.
              </p>
            </div>
          </div>
          {!showClear ? (
            <Button
              variant="danger"
              size="sm"
              disabled={importing}
              onClick={() => setShowClear(true)}
            >
              Clear all memory
            </Button>
          ) : (
            <div className="space-y-2">
              <label
                htmlFor="clear-memory-confirmation"
                className="block text-sm text-dark-text-secondary"
              >
                Type{' '}
                <span className="font-mono text-dark-text-primary">
                  {CLEAR_CONFIRMATION}
                </span>{' '}
                to continue.
              </label>
              <div className="flex flex-wrap gap-2">
                <input
                  id="clear-memory-confirmation"
                  value={clearText}
                  onChange={(event) => setClearText(event.target.value)}
                  className="min-h-touch-min min-w-0 w-full flex-auto rounded-lg border border-error bg-fill/5 px-3 text-sm text-dark-text-primary focus-visible:ring-2 focus-visible:ring-focus"
                />
                <Button
                  variant="danger"
                  size="sm"
                  disabled={clearText !== CLEAR_CONFIRMATION}
                  isLoading={workingId === 'clear-all'}
                  onClick={() => void clearAll()}
                >
                  Confirm clear
                </Button>
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setShowClear(false);
                    setClearText('');
                  }}
                >
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </GlassCard>
      </div>

      {selectedPage && (
        <ModalSurface
          open
          onClose={() => setSelectedPage(null)}
          aria-label="Knowledge Page"
          className="w-full max-w-3xl max-h-[85dvh] overflow-y-auto rounded-2xl bg-panel"
        >
          <GlassCard className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0 space-y-1">
                <h2 className="break-words font-medium text-dark-text-primary">
                  {selectedPage.name}
                </h2>
                <p className="text-sm text-dark-text-secondary">
                  Updated {when(selectedPage.timestamp)}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close Knowledge Page"
                onClick={() => setSelectedPage(null)}
                className="shrink-0 rounded-lg p-2 text-dark-text-secondary hover:bg-fill/[0.05]"
              >
                <IconX size={18} />
              </button>
            </div>
            {selectedPage.description && (
              <p className="text-sm text-dark-text-secondary">
                {selectedPage.description}
              </p>
            )}
            <MarkdownRenderer
              className="prose dark:prose-invert max-w-none break-words prose-headings:text-primary prose-strong:text-primary"
              allowHtml={false}
              content={
                selectedPage.body ||
                selectedPage.markdown ||
                'This page is still generating.'
              }
            />
          </GlassCard>
        </ModalSurface>
      )}
      {selectedSource && (
        <ModalSurface
          open
          onClose={() => setSelectedSource(null)}
          aria-label="Memory source"
          className="w-full max-w-3xl max-h-[85dvh] overflow-y-auto rounded-2xl bg-panel"
        >
          <GlassCard className="space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="break-all font-medium text-dark-text-primary">
                  {selectedSource.id}
                </p>
                <p className="text-sm text-dark-text-secondary">
                  {selectedSource.memory_unit_count || 0} extracted memories ·
                  updated {when(selectedSource.updated_at)}
                </p>
              </div>
              <button
                type="button"
                aria-label="Close source"
                onClick={() => setSelectedSource(null)}
                className="shrink-0 rounded-lg p-2 text-dark-text-secondary hover:bg-fill/[0.05]"
              >
                <IconX size={18} />
              </button>
            </div>
            <pre className="whitespace-pre-wrap break-words rounded-lg border border-separator/70 bg-fill/5 p-4 font-sans text-sm text-dark-text-secondary">
              {selectedSource.original_text ||
                'Raw source text is unavailable.'}
            </pre>
            {error && (
              <p role="alert" className="text-sm text-primary">
                {error}
              </p>
            )}
            <Button
              variant="danger"
              size="sm"
              leftIcon={<IconTrash size={16} />}
              isLoading={workingId === selectedSource.id}
              onClick={() => void deleteSource(selectedSource.id)}
            >
              Delete source and memories
            </Button>
          </GlassCard>
        </ModalSurface>
      )}

      {editing && (
        <ModalSurface
          open
          onClose={() => setEditing(null)}
          aria-label="Edit memory"
          className="w-full max-w-xl"
        >
          <GlassCard className="w-full max-w-xl space-y-4">
            <div className="flex items-center justify-between gap-3">
              <h2 className="text-lg font-semibold text-dark-text-primary">
                Edit memory
              </h2>
              <button
                type="button"
                aria-label="Close editor"
                onClick={() => setEditing(null)}
                className="shrink-0 rounded-lg p-2 text-dark-text-secondary hover:bg-fill/[0.05]"
              >
                <IconX size={18} />
              </button>
            </div>
            <textarea
              value={editText}
              onChange={(event) => setEditText(event.target.value)}
              rows={6}
              aria-label="Memory text"
              aria-describedby={error ? 'memory-edit-error' : undefined}
              className="w-full rounded-lg border border-separator/70 bg-fill/5 p-3 text-sm text-dark-text-primary focus-visible:ring-2 focus-visible:ring-focus"
            />
            {error && (
              <p
                id="memory-edit-error"
                role="alert"
                className="text-sm text-primary"
              >
                {error}
              </p>
            )}
            <div className="flex flex-wrap justify-end gap-2">
              <Button
                variant="secondary"
                size="sm"
                onClick={() => setEditing(null)}
              >
                Cancel
              </Button>
              <Button
                variant="accent"
                size="sm"
                isLoading={workingId === editing.id}
                disabled={!editText.trim()}
                onClick={() => void editMemory()}
              >
                Save memory
              </Button>
            </div>
          </GlassCard>
        </ModalSurface>
      )}
    </section>
  );
}
