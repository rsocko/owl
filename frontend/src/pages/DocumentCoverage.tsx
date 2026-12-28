import { ExternalLink, RefreshCw, Search } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { OccurrenceDrawer, StateIcon } from '../components/CoverageOccurrenceReview';
import { CorrespondentIcon } from '../components/CorrespondentIcon';
import { SeriesIcon } from '../components/SeriesIcon';
import LoadingSkeleton from '../components/LoadingSkeleton';
import { Button, Toast } from '../components/ui';
import { endpoints } from '../lib/api';
import { scheduleLink } from '../lib/correspondentWorkspace';
import { errorMessage, stateLabel } from '../lib/coverageReview';
import {
  formatDate,
  humanize,
  type CoverageOccurrence,
  type CoverageOccurrenceDetail,
  type CoverageState,
  type DocumentSeries,
  type DocumentSource,
  type DocumentKind,
} from '../lib/documentSources';
import { getToastDuration } from '../lib/toast';
import '../styles/document-coverage.css';

const STATE_ORDER: CoverageState[] = [
  'unverified',
  'missing',
  'skipped',
  'due_soon',
  'fulfilled_late',
  'fulfilled',
  'upcoming',
  'unmonitored',
  'cancelled',
];

const KIND_OPTIONS: Array<{ value: DocumentKind | ''; label: string }> = [
  { value: '', label: 'All document kinds' },
  { value: 'statement', label: 'Statements' },
  { value: 'invoice', label: 'Invoices' },
  { value: 'bill', label: 'Bills' },
  { value: 'tax_document', label: 'Tax documents' },
  { value: 'renewal', label: 'Renewals' },
  { value: 'record', label: 'Records' },
  { value: 'receipt', label: 'Receipts' },
  { value: 'other', label: 'Other' },
];

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function horizonStart(): string {
  const value = new Date();
  value.setMonth(value.getMonth() - 12);
  return value.toISOString().slice(0, 10);
}

export default function DocumentCoverage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [occurrences, setOccurrences] = useState<CoverageOccurrence[]>([]);
  const [series, setSeries] = useState<DocumentSeries[]>([]);
  const [sources, setSources] = useState<DocumentSource[]>([]);
  const [loading, setLoading] = useState(true);
  const [scheduleReviewLoading, setScheduleReviewLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scheduleReviewError, setScheduleReviewError] = useState<string | null>(null);
  const [sourceMetadataError, setSourceMetadataError] = useState<string | null>(null);
  const [selected, setSelected] = useState<CoverageOccurrence | null>(null);
  const [linkedOccurrenceLoading, setLinkedOccurrenceLoading] = useState(false);
  const [linkedOccurrenceError, setLinkedOccurrenceError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);
  const [search, setSearch] = useState('');
  const stateFilter = searchParams.get('state') ?? '';
  const kindFilter = searchParams.get('kind') ?? '';
  const importanceFilter = searchParams.get('importance') ?? '';
  const sourceFilter = searchParams.get('source') ?? '';
  const occurrenceId = searchParams.get('occurrence');

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    setScheduleReviewError(null);
    setSourceMetadataError(null);
    setScheduleReviewLoading(true);
    try {
      const [coverageResult, seriesResult, sourceResult] = await Promise.allSettled([
        endpoints.coverage.list(today(), horizonStart()) as Promise<CoverageOccurrence[]>,
        endpoints.documentSources.series() as Promise<DocumentSeries[]>,
        endpoints.documentSources.list() as Promise<DocumentSource[]>,
      ]);
      if (coverageResult.status === 'fulfilled') {
        setOccurrences(coverageResult.value);
      } else {
        setError(errorMessage(coverageResult.reason));
      }
      if (seriesResult.status === 'fulfilled') {
        setSeries(seriesResult.value);
      } else {
        setScheduleReviewError(errorMessage(seriesResult.reason));
      }
      if (sourceResult.status === 'fulfilled') setSources(sourceResult.value);
      else {
        setSources([]);
        setSourceMetadataError(errorMessage(sourceResult.reason));
      }
    } catch (requestError) {
      setError(errorMessage(requestError));
      setScheduleReviewError(errorMessage(requestError));
    } finally {
      setLoading(false);
      setScheduleReviewLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let active = true;
    if (loading || !occurrenceId) return () => { active = false; };
    const occurrence = error ? undefined : occurrences.find((item) => item.id === occurrenceId);
    setLinkedOccurrenceError(null);
    if (occurrence) {
      setLinkedOccurrenceLoading(false);
      setSelected(occurrence);
    } else {
      setSelected(null);
      setLinkedOccurrenceLoading(true);
      void (endpoints.coverage.detail(occurrenceId) as Promise<CoverageOccurrenceDetail>).then((detail) => {
        if (active) setSelected(detail.occurrence);
      }).catch((reason: unknown) => {
        if (active) setLinkedOccurrenceError(errorMessage(reason));
      }).finally(() => {
        if (active) setLinkedOccurrenceLoading(false);
      });
    }
    return () => { active = false; };
  }, [loading, error, occurrenceId, occurrences]);
  useEffect(() => {
    if (!toast) return undefined;
    const timeout = window.setTimeout(() => setToast(null), getToastDuration(toast.tone));
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearchParams(next, { replace: true });
  };

  const sourceNames = useMemo(() => Array.from(new Set(occurrences.map((item) => item.source_name))).sort(), [occurrences]);
  const visible = useMemo(() => occurrences
    .filter((item) => !stateFilter || item.state === stateFilter)
    .filter((item) => !kindFilter || item.kind === kindFilter)
    .filter((item) => !importanceFilter || item.importance === importanceFilter)
    .filter((item) => !sourceFilter || item.source_name === sourceFilter)
    .filter((item) => !search.trim() || [item.source_name, item.series_name, item.kind, item.period_key].some((value) => value.toLowerCase().includes(search.trim().toLowerCase())))
    .sort((left, right) => {
      const state = STATE_ORDER.indexOf(left.state) - STATE_ORDER.indexOf(right.state);
      return state || left.due_end.localeCompare(right.due_end);
    }), [importanceFilter, kindFilter, occurrences, search, sourceFilter, stateFilter]);
  const counts = useMemo(() => Object.fromEntries(STATE_ORDER.map((state) => [state, occurrences.filter((item) => item.state === state).length])), [occurrences]);
  const schedulesNeedingReview = useMemo(
    () => series
      .filter((item) => item.migration_review_required || item.schedule_review_required || item.schedule?.status === 'suggested')
      .sort((left, right) => left.name.localeCompare(right.name)),
    [series],
  );
  const seriesById = useMemo(() => new Map(series.map((item) => [item.id, item])), [series]);
  const sourcesById = useMemo(() => new Map(sources.map((source) => [source.correspondent_id, source])), [sources]);

  const changed = async (message: string) => {
    setToast({ message, tone: 'success' });
    closeDetail();
    await load(true);
  };

  const closeDetail = () => {
    setSelected(null);
    if (occurrenceId) {
      const next = new URLSearchParams(searchParams);
      next.delete('occurrence');
      setSearchParams(next, { replace: true });
    }
  };

  return (
    <div className="coverage-workspace">
      <header className="coverage-page-header">
        <div>
          <h1>Document Coverage</h1>
          <p>See what should exist now across statements, invoices, tax documents, renewals, records, and other recurring evidence.</p>
        </div>
        <div>
          <Button onClick={() => void load(true)} disabled={refreshing}><RefreshCw className={refreshing ? 'spin' : ''} /> {refreshing ? 'Refreshing…' : 'Refresh coverage'}</Button>
          <Link className="coverage-primary-link" to="/correspondents-home">Manage correspondents</Link>
        </div>
      </header>
      <section className="coverage-summary" aria-label="Coverage summary">
        {(['missing', 'skipped', 'due_soon', 'fulfilled', 'unmonitored'] as CoverageState[]).map((state) => (
          <button key={state} type="button" className={stateFilter === state ? 'active' : ''} onClick={() => setFilter('state', stateFilter === state ? '' : state)}>
            <StateIcon state={state} /><span>{stateLabel(state)}</span><strong>{counts[state]}</strong>
          </button>
        ))}
      </section>
      {scheduleReviewLoading ? (
        <div className="coverage-review-state" role="status">Checking schedules that need review…</div>
      ) : null}
      {scheduleReviewError ? (
        <div className="coverage-state-panel error coverage-review-error" role="alert">
          <strong>Schedule review status is unavailable</strong>
          <span>{scheduleReviewError}</span>
          <Button onClick={() => void load()}>Retry</Button>
        </div>
      ) : null}
      {sourceMetadataError ? <div className="coverage-state-panel coverage-source-metadata-error" role="status">
        Correspondent icons are unavailable: {sourceMetadataError}
      </div> : null}
      {!scheduleReviewLoading && !scheduleReviewError && schedulesNeedingReview.length > 0 ? (
        <section className="coverage-review-panel" aria-labelledby="coverage-review-heading">
          <header>
            <div>
              <h2 id="coverage-review-heading">Schedules needing review</h2>
              <p>Confirm these schedule anchors. Existing coverage dates remain unchanged until reviewed.</p>
            </div>
            <strong>{schedulesNeedingReview.length}</strong>
          </header>
          <ul>
            {schedulesNeedingReview.map((item) => (
              <li key={item.id}>
                <div>
                  <strong className="coverage-review-series"><SeriesIcon series={item} />{item.name}</strong>
                  <span>{humanize(item.kind)} · Source #{item.source_correspondent_id}{item.migration_review_required ? ' · Migration review required' : ''}</span>
                </div>
                <Link
                  aria-label={`Review schedule for ${item.name}`}
                  className="coverage-text-link"
                  to={scheduleLink(item.id)}
                >
                  Review schedule <ExternalLink />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="coverage-toolbar" aria-label="Coverage filters">
        <label className="coverage-search"><Search /><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find source, schedule, period, or kind" /></label>
        <select aria-label="Coverage state" value={stateFilter} onChange={(event) => setFilter('state', event.target.value)}>
          <option value="">All coverage states</option>
          {STATE_ORDER.map((state) => <option key={state} value={state}>{stateLabel(state)}</option>)}
        </select>
        <select aria-label="Importance" value={importanceFilter} onChange={(event) => setFilter('importance', event.target.value)}>
          <option value="">All importance</option><option value="critical">Critical</option><option value="important">Important</option><option value="routine">Routine</option>
        </select>
        <select aria-label="Source" value={sourceFilter} onChange={(event) => setFilter('source', event.target.value)}>
          <option value="">All sources</option>{sourceNames.map((source) => <option key={source} value={source}>{source}</option>)}
        </select>
        <select aria-label="Document kind" value={kindFilter} onChange={(event) => setFilter('kind', event.target.value)}>
          {KIND_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </section>
      <main className="coverage-ledger">
        {occurrenceId && linkedOccurrenceLoading ? <LoadingSkeleton label="Loading linked period…" rows={1} /> : null}
        {occurrenceId && linkedOccurrenceError ? <div className="coverage-state-panel" role="alert">This linked period could not be loaded: {linkedOccurrenceError}</div> : null}
        <p>Expected windows exclude schedule grace days, which delay missing-document alerts after the window.</p>
        <div className="coverage-ledger-heading"><span>Source and schedule</span><span>Expected window</span><span>Coverage</span><span>Evidence</span></div>
        {loading ? <LoadingSkeleton label="Evaluating confirmed schedules…" /> : null}
        {!loading && error ? <div className="coverage-state-panel error" role="alert"><strong>Coverage is unavailable</strong><span>{error}</span><Button onClick={() => void load()}>Retry</Button></div> : null}
        {!loading && !error && visible.length === 0 ? <div className="coverage-state-panel"><strong>No occurrences match these filters</strong><span>Clear a filter or manage source expectations to change what Coverage evaluates.</span></div> : null}
        {!loading && !error ? visible.map((item) => (
          <button type="button" className="coverage-row" key={item.id} onClick={() => setSelected(item)}>
            <span className="coverage-row-title">
              <span className="coverage-row-correspondent">
                {sourcesById.get(item.source_correspondent_id) ? <CorrespondentIcon
                  value={sourcesById.get(item.source_correspondent_id)?.icon}
                  correspondentId={item.source_correspondent_id}
                  revision={sourcesById.get(item.source_correspondent_id)?.updated_at}
                /> : null}
                <strong>{item.source_name}</strong>
              </span>
              <span className="coverage-row-series">
                {seriesById.get(item.series_id) ? <SeriesIcon series={seriesById.get(item.series_id)!} /> : null}
                <span>{item.series_name} · {humanize(item.kind)} · {humanize(item.importance)}</span>
              </span>
            </span>
            <span><strong>{formatDate(item.due_start)} – {formatDate(item.due_end)}</strong><small>{item.period_key}{item.grace_extended_until ? ` · extended to ${formatDate(item.grace_extended_until)}` : ''}</small></span>
            <span className={`coverage-status ${item.state}`}><StateIcon state={item.state} />{stateLabel(item.state)}</span>
            <span><strong>{item.fulfilled_document_id ? `Paperless #${item.fulfilled_document_id}` : item.pending_document_id ? `Unverified: Paperless #${item.pending_document_id}` : 'No qualifying document'}</strong><small>{item.confirmed_by_user ? `Confirmed by you${item.confirmation_review_required ? ' · Evidence changed; review needed' : ''}` : item.fulfilled_document_id && item.pending_document_id ? `Unverified proposal: Paperless #${item.pending_document_id}` : item.fulfilled_at ? formatDate(item.fulfilled_at) : 'Inspect evidence and recovery options'}</small>{item.confirmed_by_user && item.pending_document_id ? <small>Unverified proposal: Paperless #{item.pending_document_id}</small> : null}</span>
          </button>
        )) : null}
      </main>
      {selected ? <OccurrenceDrawer occurrence={selected} onClose={closeDetail} onChanged={(message) => void changed(message)} /> : null}
      {selected ? <button className="coverage-scrim" aria-label="Close coverage detail" onClick={closeDetail} /> : null}
      {toast ? <Toast message={toast.message} tone={toast.tone} onDismiss={() => setToast(null)} /> : null}
    </div>
  );
}
