import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '../components/ui';
import { CorrespondentIcon } from '../components/CorrespondentIcon';
import { CorrespondentsSkeleton } from '../components/CorrespondentsSkeleton';
import { SeriesIcon } from '../components/SeriesIcon';
import { endpoints } from '../lib/api';
import { operations } from '../lib/operations';
import { correspondentTarget } from '../lib/routeTargets';
import { stateLabel } from '../lib/coverageReview';
import { formatDate, humanize, type CoverageOccurrence, type CoverageState, type DocumentSeries } from '../lib/documentSources';
import { isActionable, needsScheduleReview, scheduleLink, scheduleMonitoringEligible, seriesHealth, useCorrespondentData, type CorrespondentData } from '../lib/correspondentWorkspace';
import '../styles/correspondents.css';

export function Status({ data, loading, error, coverageError, retry, variant = 'list', loadingLabel = 'Loading correspondents and coverage…' }: {
  data: CorrespondentData | null; loading: boolean; error: string | null; coverageError: string | null; retry: () => void;
  variant?: 'directory' | 'list' | 'detail';
  loadingLabel?: string;
}) {
  if (loading) return <CorrespondentsSkeleton label={loadingLabel} variant={variant} />;
  if (error || !data) return <div role="alert" className="correspondents-notice"><strong>Correspondents could not load.</strong> {error} <Button onClick={retry}>Retry</Button></div>;
  if (data.coverageLoading) return <p role="status">Loading coverage… Correspondents and series are available.</p>;
  return coverageError ? <div role="alert" className="correspondents-notice"><strong>Coverage is unavailable.</strong> {coverageError} Series and review information remains available; missing coverage cannot be assessed. <Button onClick={retry}>Retry</Button></div> : null;
}

export default function Correspondents({ attention = false }: { attention?: boolean }) {
  const { data, loading, error, coverageError, retry } = useCorrespondentData();
  const [params, setParams] = useSearchParams();
  const search = params.get('q') ?? '';
  const [syncing, setSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState<{ message: string; error: boolean } | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const [bulkCategory, setBulkCategory] = useState('');
  const [bulkExpectation, setBulkExpectation] = useState('');
  const [bulkRevisit, setBulkRevisit] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkStatus, setBulkStatus] = useState<{ message: string; error: boolean } | null>(null);
  const show = params.get('show') ?? '';
  const group = params.get('group') ?? 'none';
  const sort = params.get('sort') ?? 'activity';
  const kind = params.get('kind') ?? '';
  const importance = params.get('importance') ?? '';
  const sourceId = params.get('source') ?? '';
  const activityDate = params.get('activityDate') ?? '';
  const category = params.get('category') ?? '';
  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(params);
    if (value) next.set(key, value);
    else next.delete(key);
    setParams(next, { replace: true });
  };
  const correspondentLink = (id: number, section?: string) => {
    const next = new URLSearchParams(params);
    if (section) next.set('section', section);
    const query = next.toString();
    return `${correspondentTarget(id)}${query ? `?${query}` : ''}`;
  };
  const categories = useMemo(() => Array.from(new Set((data?.sources ?? []).flatMap((source) => source.category ? [source.category] : []))).sort((a, b) => a.localeCompare(b)), [data]);

  async function syncPaperless() {
    setSyncing(true);
    setSyncStatus(null);
    try {
      await endpoints.documentSources.sync();
      retry();
      setSyncStatus({ message: 'Paperless sync finished.', error: false });
    } catch (reason) {
      setSyncStatus({ message: `Paperless sync failed: ${reason instanceof Error ? reason.message : 'Unknown error.'}`, error: true });
    } finally {
      setSyncing(false);
    }
  }

  async function applyBulkEdit() {
    if (!selectedIds.size || bulkBusy) return;
    if (bulkExpectation === 'waiting_for_history' && !bulkRevisit) {
      setBulkStatus({ message: 'Choose a revisit date for waiting-for-history correspondents.', error: true });
      return;
    }
    if (!bulkCategory && !bulkExpectation) {
      setBulkStatus({ message: 'Choose a category or expectation change.', error: true });
      return;
    }

    const ids = Array.from(selectedIds);
    const categoryName = bulkCategory.trim();
    const category = categoryName.toLowerCase() === 'uncategorized'
      ? null
      : categoryName || undefined;
    setBulkBusy(true);
    setBulkStatus(null);
    const operationId = operations.start({
      title: 'Edit correspondents', message: `0 of ${ids.length} correspondents processed. Keep this tab open.`,
      state: 'running', detailsPath: '/correspondents-home', progress: { current: 0, total: ids.length },
    });
    const failures: number[] = [];
    let processed = 0;
    await Promise.all(ids.map(async (correspondentId) => {
      try {
        if (category !== undefined) {
          await endpoints.documentSources.setCategory(correspondentId, category);
        }
        if (bulkExpectation) {
          await endpoints.documentSources.setDisposition(correspondentId, {
            disposition: bulkExpectation,
            waiting_revisit_date: bulkExpectation === 'waiting_for_history' ? bulkRevisit : null,
            notes: null,
          });
        }
      } catch {
        failures.push(correspondentId);
      } finally {
        processed += 1;
        operations.update(operationId, {
          message: `${processed} of ${ids.length} correspondents processed. Keep this tab open.`,
          progress: { current: processed, total: ids.length },
        });
      }
    }));
    setBulkBusy(false);
    retry();
    setSelectedIds(new Set());
    setBulkCategory('');
    setBulkExpectation('');
    setBulkRevisit('');
    setBulkStatus(failures.length
      ? { message: `Bulk edit saved for ${ids.length - failures.length} correspondents; ${failures.length} failed.`, error: true }
      : { message: `Bulk edit applied to ${ids.length} correspondent${ids.length === 1 ? '' : 's'}.`, error: false });
    operations.update(operationId, {
      state: failures.length ? 'attention' : 'success',
      message: failures.length
        ? `Edit completed for ${ids.length - failures.length} of ${ids.length} correspondents. Check correspondents ${failures.map((id) => `#${id}`).join(', ')}; some changes may have been saved.`
        : `Bulk edit applied to ${ids.length} correspondent${ids.length === 1 ? '' : 's'}.`,
    });
  }

  const visibleSources = useMemo(() => {
    if (!data) return [];
    const query = search.trim().toLowerCase();
    return data.sources.filter((source) => {
      const sourceSeries = data.series.filter((item) => item.source_correspondent_id === source.correspondent_id);
      if (category === 'uncategorized' && source.category) return false;
      if (category.startsWith('category:') && source.category !== category.slice(9)) return false;
      if (show !== 'not_expected' && source.disposition === 'no_series_expected' && source.review_state !== 'needs_review') return false;
      if (show !== 'historical_only' && source.disposition === 'historical_only' && source.review_state !== 'needs_review') return false;
      if (show === 'not_expected' && source.disposition !== 'no_series_expected') return false;
      if (show === 'historical_only' && source.disposition !== 'historical_only') return false;
      if (show === 'unresolved' && source.disposition !== null) return false;
      if (show === 'review' && source.review_state !== 'needs_review') return false;
      if (show === 'monitored' && !sourceSeries.some((item) => scheduleMonitoringEligible(source, item))) return false;
      const needsSetup = sourceSeries.some(needsScheduleReview);
      if (show === 'attention' && source.review_state !== 'needs_review' && !needsSetup && !data.occurrences.some((item) => item.source_correspondent_id === source.correspondent_id && isActionable(sourceSeries.some((series) => series.id === item.series_id && series.migration_review_required) ? { ...item, state: 'unmonitored' } : item))) return false;
      if (activityDate && (!source.last_evidence_at || source.last_evidence_at.slice(0, 10) < activityDate)) return false;
      return !query || [source.current_name, source.category ?? '', ...source.aliases, ...sourceSeries.flatMap((item) => [item.name, item.discriminator ?? ''])].some((value) => value.toLowerCase().includes(query));
    }).sort((a, b) => sort === 'name'
      ? a.current_name.localeCompare(b.current_name)
      : (b.last_evidence_at ?? '').localeCompare(a.last_evidence_at ?? '') || a.current_name.localeCompare(b.current_name));
  }, [activityDate, category, data, search, show, sort]);

  const sourceGroups = useMemo(() => {
    const groups = new Map<string | null, typeof visibleSources>();
    for (const source of visibleSources) {
      const key = group === 'category' ? source.category ?? null
        : group === 'review' ? (source.review_state === 'needs_review' ? 'Needs review' : 'Reviewed')
          : 'Correspondents';
      groups.set(key, [...(groups.get(key) ?? []), source]);
    }
    return Array.from(groups.entries()).sort(([a], [b]) => {
      if (a === null) return 1;
      if (b === null) return -1;
      return group === 'review' ? (a === 'Needs review' ? -1 : 1) : a.localeCompare(b);
    });
  }, [group, visibleSources]);

  const visibleOccurrences = useMemo(() => (data?.occurrences ?? [])
    .map((item) => data?.series.some((series) => series.id === item.series_id && series.migration_review_required)
      ? { ...item, state: 'unmonitored' as const } : item)
    .filter((item) => show === 'all' || (show ? item.state === show : isActionable(item)))
    .filter((item) => !sourceId || String(item.source_correspondent_id) === sourceId)
    .filter((item) => !kind || item.kind === kind)
    .filter((item) => !importance || item.importance === importance)
    .sort((a, b) => a.source_name.localeCompare(b.source_name) || a.series_name.localeCompare(b.series_name) || a.due_end.localeCompare(b.due_end)),
  [data, show, sourceId, kind, importance]);
  const reviews = (data?.sources ?? []).filter((source) => source.review_state === 'needs_review' && (!sourceId || String(source.correspondent_id) === sourceId));
  const setupReviews = (data?.series ?? []).filter((series) =>
    needsScheduleReview(series)
    && (!sourceId || String(series.source_correspondent_id) === sourceId)
    && (!kind || series.kind === kind)
    && (!importance || series.schedule?.importance === importance));
  const attentionGroups = useMemo(() => {
    const groups = new Map<string, { name: string; source: string; correspondent?: CorrespondentData['sources'][number]; reviews: DocumentSeries[]; items: CoverageOccurrence[] }>();
    if (!data) return [];
    const sources = data.sources;
    function getGroup(source: number, series: DocumentSeries | undefined, seriesId: string, fallbackName: string, fallbackSource?: string) {
      const key = `${source}:series:${seriesId}`;
      const current = groups.get(key) ?? {
        name: series?.name ?? fallbackName,
        correspondent: sources.find((item) => item.correspondent_id === source),
        source: sources.find((item) => item.correspondent_id === source)?.current_name ?? fallbackSource ?? `Correspondent #${source}`,
        reviews: [], items: [],
      };
      groups.set(key, current);
      return current;
    }
    if (!show) {
      for (const item of setupReviews) getGroup(item.source_correspondent_id, item, item.id, item.name).reviews.push(item);
    }
    for (const item of visibleOccurrences) {
      const linked = data.series.find((candidate) => candidate.id === item.series_id && candidate.source_correspondent_id === item.source_correspondent_id);
      getGroup(item.source_correspondent_id, linked, item.series_id, item.series_name, item.source_name).items.push(item);
    }
    return Array.from(groups.entries()).sort(([, a], [, b]) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
  }, [data, visibleOccurrences, show, setupReviews]);
  const kinds = Array.from(new Set([...(data?.series ?? []), ...(data?.occurrences ?? [])].flatMap((item) => item.kind ? [item.kind] : []))).sort();

  return <div className="correspondents-page">
    <header className="correspondents-header">
      <div><h1>{attention ? 'All attention' : 'Correspondents'}</h1>
        <p>{attention ? 'Review source decisions, series setup and actionable coverage.' : 'Find a correspondent to review its document series and schedules.'}</p></div>
      <div className="correspondents-links">
        <Link to="/series">Series</Link>
        <Link to={attention ? '/correspondents-home' : '/attention'}>{attention ? 'Browse correspondents' : 'All attention'}</Link>
        {!attention ? <Link to="/tyrion-relationships">Tyrion relationships</Link> : null}
        {!attention ? <Button onClick={() => void syncPaperless()} disabled={syncing}>{syncing ? 'Syncing Paperless…' : 'Sync Paperless'}</Button> : null}
        <Link to="/coverage">Document Coverage</Link>
      </div>
    </header>
    {syncStatus ? <p className="correspondents-notice" role={syncStatus.error ? 'alert' : 'status'}>{syncStatus.message}</p> : null}
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} variant={attention ? 'list' : 'directory'} />
    {!loading && !error && data ? attention ? <>
      <div className="correspondents-toolbar">
        <label>Show<select value={show} onChange={(event) => setFilter('show', event.target.value)}><option value="">Actionable coverage and reviews</option><option value="all">All coverage periods</option>{(['unverified', 'missing', 'due_soon', 'fulfilled', 'fulfilled_late', 'upcoming', 'unmonitored', 'skipped', 'cancelled'] as CoverageState[]).map((state) => <option key={state} value={state}>{stateLabel(state)}</option>)}</select></label>
        <label>Correspondent<select value={sourceId} onChange={(event) => setFilter('source', event.target.value)}><option value="">All correspondents</option>{data.sources.map((source) => <option key={source.correspondent_id} value={source.correspondent_id}>{source.current_name}</option>)}</select></label>
        <label>Document kind<select value={kind} onChange={(event) => setFilter('kind', event.target.value)}><option value="">All kinds</option>{kinds.map((value) => <option key={value} value={value}>{humanize(value)}</option>)}</select></label>
        <label>Importance<select value={importance} onChange={(event) => setFilter('importance', event.target.value)}><option value="">All importance</option><option value="critical">Critical</option><option value="important">Important</option><option value="routine">Routine</option></select></label>
      </div>
      <p className="correspondents-hint">Coverage uses the last 12 months and the current evaluation. Source decisions are hidden when filtering by kind or importance. Coverage-state filters show periods only. A series without a schedule is valid. Open a correspondent to review its suggested matches.</p>
      {!show && !kind && !importance && reviews.length > 0 ? <section className="correspondents-group"><h2>Correspondent reviews</h2>{reviews.map((source) => <article key={source.correspondent_id} className="correspondents-row"><div><div className="correspondents-icon-line"><CorrespondentIcon value={source.icon} correspondentId={source.correspondent_id} revision={source.updated_at} /><strong>{source.current_name}</strong></div><p>{source.reopen_reasons.length ? source.reopen_reasons.map(humanize).join(', ') : 'Manual review'}</p></div><Link to={correspondentLink(source.correspondent_id, 'decision')}>Review correspondent</Link></article>)}</section> : null}
      {attentionGroups.map(([key, group]) => <section key={key} className="correspondents-group"><h2 className="correspondents-attention-heading"><CorrespondentIcon value={group.correspondent?.icon} correspondentId={group.correspondent?.correspondent_id} revision={group.correspondent?.updated_at} /><span>{group.name} · {group.source}</span></h2>
        {group.reviews.map((series) => {
          const reason = [series.migration_review_required ? 'Migration needs review' : '', series.schedule_review_required ? 'Needs schedule review' : '', series.schedule?.status === 'suggested' ? 'Suggested schedule' : ''].filter(Boolean).join(' · ');
          return <article className="correspondents-row" key={`review:${series.id}`}><div><strong>{series.name}</strong><p>{reason}</p></div><Link to={scheduleLink(series.id)}>Review {series.name}</Link></article>;
        })}
        {group.items.map((item) => {
        const linked = data.series.find((candidate) => candidate.id === item.series_id && candidate.source_correspondent_id === item.source_correspondent_id);
        return <article key={item.id} className="correspondents-row">
          <div><strong>{linked?.name ?? item.series_name}</strong><p>{linked ? 'Series' : 'Linked series unavailable'}</p>
            <p>{item.period_key} · {formatDate(item.due_start)} – {formatDate(item.due_end)} · {humanize(item.kind)} · {humanize(item.importance)}</p></div>
          <div><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span>{item.confirmed_by_user ? <p>Confirmed by you{item.confirmation_review_required ? ' · Evidence changed; review needed' : ''}</p> : null}{item.pending_document_id && item.state !== 'unverified' ? <p>Unverified proposal: Paperless #{item.pending_document_id}</p> : null}<p><Link to={`/coverage?occurrence=${encodeURIComponent(item.id)}`}>Inspect coverage</Link></p></div>
        </article>;
      })}</section>)}
      {!data.coverageLoading && !coverageError && !attentionGroups.length && (show !== '' || kind || importance || !reviews.length) ? <p className="correspondents-empty">No items match these filters.</p> : null}
    </> : <>
      <div className="correspondents-toolbar">
        <label>Search correspondents or series<input type="search" value={search} onChange={(event) => setFilter('q', event.target.value)} placeholder="Name, category, series or account ending" /></label>
        <label>Sort by<select value={sort} onChange={(event) => setFilter('sort', event.target.value)}><option value="activity">Latest evidence recorded</option><option value="name">Name</option></select></label>
        <label>Group by<select value={group} onChange={(event) => setFilter('group', event.target.value)}><option value="none">No grouping</option><option value="category">Category</option><option value="review">Review state</option></select></label>
        <label>Category<select value={category} onChange={(event) => setFilter('category', event.target.value)}><option value="">All categories</option><option value="uncategorized">Uncategorized</option>{categories.map((value) => <option key={value} value={`category:${value}`}>{value === 'Uncategorized' ? 'Uncategorized (category)' : value}</option>)}</select></label>
        <label>Show correspondents<select value={show} onChange={(event) => setFilter('show', event.target.value)}><option value="">Current and older</option><option value="attention">With warnings or review</option><option value="review">Correspondent review needed</option><option value="unresolved">Correspondent decision not set</option><option value="monitored">At least one monitored series</option><option value="not_expected">No series expected</option><option value="historical_only">Historical only</option></select></label>
        <label>Evidence recorded on or after<input type="date" value={activityDate} onChange={(event) => setFilter('activityDate', event.target.value)} aria-describedby="directory-evidence-scope" /></label>
      </div>
      <p id="directory-evidence-scope" className="correspondents-hint">Categories are stored in OWL only. Sorting and the date filter use when source evidence was recorded, not the newest document date. Series membership changes, relationship changes and scheduled revisits can also update it; missing counts do not affect the sort. Coverage uses the last 12 months and the current evaluation.</p>
      {show === 'unresolved' ? <p className="correspondents-hint">This filter checks the correspondent-wide decision, which is separate from individual series and their schedules. Correspondents with confirmed series can still appear here.</p> : null}
      <p className="correspondents-hint">Latest document and payment events are not available in this directory. Evidence recorded is correspondent-wide, not activity for an individual series. Open a correspondent for its activity evidence.</p>
      {visibleSources.length > 0 ? <section className="correspondents-bulk" aria-label="Bulk edit correspondents">
        <div className="correspondents-bulk-selection">
          <label><input type="checkbox"
            aria-label="Select all visible correspondents"
            checked={selectedIds.size > 0 && visibleSources.every((source) => selectedIds.has(source.correspondent_id))}
            onChange={(event) => setSelectedIds(event.target.checked
              ? new Set([...selectedIds, ...visibleSources.map((source) => source.correspondent_id)])
              : new Set([...selectedIds].filter((id) => !visibleSources.some((source) => source.correspondent_id === id))))} />
            Select all visible</label>
          <strong>{selectedIds.size} selected</strong>
          {selectedIds.size ? <Button size="sm" variant="ghost" disabled={bulkBusy} onClick={() => setSelectedIds(new Set())}>Clear selection</Button> : null}
        </div>
        <div className="correspondents-bulk-fields">
          <label>Assign category<input list="bulk-correspondent-categories" value={bulkCategory} disabled={bulkBusy} maxLength={80} placeholder="Keep unchanged; enter or choose a category" onChange={(event) => setBulkCategory(event.target.value)} /></label>
          <datalist id="bulk-correspondent-categories">{categories.filter((value) => value !== 'Uncategorized').map((value) => <option key={value} value={value} />)}<option value="Uncategorized" /></datalist>
          <label>Change expectations<select value={bulkExpectation} disabled={bulkBusy} onChange={(event) => setBulkExpectation(event.target.value)}>
            <option value="">Keep expectations unchanged</option>
            <option value="no_series_expected">No series expected</option>
            <option value="historical_only">Historical only — no future series expected</option>
            <option value="waiting_for_history">Waiting for more history</option>
            <option value="expectations_configured">Expectations configured</option>
          </select></label>
          {bulkExpectation === 'waiting_for_history' ? <label>Revisit date<input type="date" value={bulkRevisit} disabled={bulkBusy} onChange={(event) => setBulkRevisit(event.target.value)} /></label> : null}
          <Button variant="primary" disabled={bulkBusy || selectedIds.size === 0 || (!bulkCategory && !bulkExpectation)} onClick={() => void applyBulkEdit()}>{bulkBusy ? 'Applying…' : 'Apply bulk edit'}</Button>
        </div>
        {bulkStatus ? <p className="correspondents-bulk-status" role={bulkStatus.error ? 'alert' : 'status'}>{bulkStatus.message}</p> : null}
      </section> : null}
      {coverageError && show === 'attention' ? <p className="correspondents-hint">Coverage warnings are unavailable; this filter shows source and schedule reviews only.</p> : null}
      {visibleSources.length === 0 ? <p className="correspondents-empty">No correspondents match these filters.</p> : null}
      {sourceGroups.map(([heading, sources]) => {
        return <section className="correspondents-group correspondents-directory" key={heading === null ? 'null' : `value:${heading}`}>{group !== 'none' ? <h2>{heading === null ? 'Uncategorized' : group === 'category' && heading === 'Uncategorized' ? 'Uncategorized (category)' : heading}</h2> : null}
          <div className="correspondents-directory-heading"><span><input type="checkbox"
            aria-label={`Select all in ${heading === null ? 'Uncategorized' : heading}`}
            checked={sources.length > 0 && sources.every((source) => selectedIds.has(source.correspondent_id))}
            onChange={(event) => setSelectedIds((current) => {
              const next = new Set(current);
              for (const source of sources) {
                if (event.target.checked) next.add(source.correspondent_id);
                else next.delete(source.correspondent_id);
              }
              return next;
            })} /> Correspondent</span><span>Series and status</span><span>Evidence recorded</span></div>
          {sources.map((source) => {
          const sourceSeries = data.series.filter((item) => item.source_correspondent_id === source.correspondent_id);
          return <article className="correspondents-row correspondents-directory-row" key={source.correspondent_id} aria-label={source.current_name}>
            <div className="correspondents-identity"><div className="correspondents-icon-line">
              <input type="checkbox"
                aria-label={`Select ${source.current_name}`}
                checked={selectedIds.has(source.correspondent_id)}
                onChange={(event) => setSelectedIds((current) => {
                  const next = new Set(current);
                  if (event.target.checked) next.add(source.correspondent_id);
                  else next.delete(source.correspondent_id);
                  return next;
                })} />
              <CorrespondentIcon value={source.icon} correspondentId={source.correspondent_id} revision={source.updated_at} /><Link className="correspondents-name" to={correspondentLink(source.correspondent_id)}>{source.current_name}</Link></div>
              <p>{source.category ?? 'Uncategorized'}</p>
              {source.review_state === 'needs_review' ? <p><span className="correspondents-status review">Correspondent review needed</span></p> : null}
              {source.disposition === null ? <p>Correspondent decision not set</p> : source.review_state !== 'needs_review' ? <p>{humanize(source.disposition)}</p> : null}
            </div>
            <div className="correspondents-directory-series">
              {sourceSeries.map((series) => {
                const periods = data.occurrences.filter((item) => item.series_id === series.id);
                return <div className="correspondents-series" key={series.id}><div className="correspondents-icon-line"><SeriesIcon series={series} /><Link className="correspondents-series-name" to={`/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</Link></div>
                  <div className="correspondents-series-health">{seriesHealth(source, series, periods, coverageError, data.coverageLoading).map((label) => <span className={`correspondents-status ${label.tone}`} key={label.text}>{label.text}</span>)}</div>
                  {series.schedule ? <p className="correspondents-schedule-summary">{humanize(series.schedule.status)}</p> : null}
                  <Link className="correspondents-schedule-link" aria-label={`${series.schedule ? 'Review series settings' : 'Configure schedule'} for ${series.name}`} to={scheduleLink(series.id)}>{series.schedule ? 'Review series settings' : 'Configure schedule'}</Link></div>;
              })}
              {!sourceSeries.length ? <p>No reviewed series</p> : null}
            </div>
            <div className="correspondents-evidence"><span>Evidence recorded</span><p>{source.last_evidence_at ? <time dateTime={source.last_evidence_at}>{formatDate(source.last_evidence_at)}</time> : 'Not recorded'}</p><small>Correspondent-wide review evidence</small></div>
          </article>;
        })}</section>;
      })}
    </> : null}
  </div>;
}
