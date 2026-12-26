import { useMemo, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Button } from '../components/ui';
import { endpoints } from '../lib/api';
import { correspondentTarget } from '../lib/routeTargets';
import { formatDate, humanize, type CoverageOccurrence, type DocumentExpectation, type DocumentSeries } from '../lib/documentSources';
import { isActionable, isActiveSchedule, needsScheduleReview, scheduleLink, scheduleMonitoringEligible, seriesHealth, useCorrespondentData, type CorrespondentData } from '../lib/correspondentWorkspace';
import '../styles/correspondents.css';

export function Status({ data, loading, error, coverageError, retry }: {
  data: CorrespondentData | null; loading: boolean; error: string | null; coverageError: string | null; retry: () => void;
}) {
  if (loading) return <p role="status">Loading correspondents and coverage…</p>;
  if (error || !data) return <div role="alert" className="correspondents-notice"><strong>Correspondents could not load.</strong> {error} <Button onClick={retry}>Retry</Button></div>;
  return coverageError ? <div role="alert" className="correspondents-notice"><strong>Coverage is unavailable.</strong> {coverageError} Series and review information remains available; missing coverage cannot be assessed. <Button onClick={retry}>Retry</Button></div> : null;
}

export default function Correspondents({ attention = false }: { attention?: boolean }) {
  const { data, loading, error, coverageError, retry } = useCorrespondentData();
  const [params] = useSearchParams();
  const [search, setSearch] = useState(() => params.get('q') ?? '');
  const [syncing, setSyncing] = useState(false);
  const [syncStatus, setSyncStatus] = useState<{ message: string; error: boolean } | null>(null);
  const [show, setShow] = useState('');
  const [group, setGroup] = useState('none');
  const [sort, setSort] = useState('activity');
  const [kind, setKind] = useState('');
  const [importance, setImportance] = useState('');
  const [sourceId, setSourceId] = useState('');
  const [activityDate, setActivityDate] = useState('');
  const [category, setCategory] = useState('');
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

  const visibleSources = useMemo(() => {
    if (!data) return [];
    const query = search.trim().toLowerCase();
    return data.sources.filter((source) => {
      const sourceSeries = data.series.filter((item) => item.source_correspondent_id === source.correspondent_id);
      const policies = data.expectations.filter((item) => item.source_correspondent_id === source.correspondent_id);
      if (category === 'uncategorized' && source.category) return false;
      if (category.startsWith('category:') && source.category !== category.slice(9)) return false;
      if (show !== 'not_expected' && source.disposition === 'no_series_expected' && source.review_state !== 'needs_review') return false;
      if (show === 'not_expected' && source.disposition !== 'no_series_expected') return false;
      if (show === 'review' && source.review_state !== 'needs_review') return false;
      if (show === 'monitored' && !policies.some((item) => item.series_id && sourceSeries.some((series) => series.id === item.series_id) && scheduleMonitoringEligible(source, item))) return false;
      const needsSetup = policies.some((item) => needsScheduleReview(item, sourceSeries))
        || sourceSeries.some((item) => !policies.some((policy) => policy.series_id === item.id && isActiveSchedule(policy)));
      if (show === 'attention' && source.review_state !== 'needs_review' && !needsSetup && !data.occurrences.some((item) => item.source_correspondent_id === source.correspondent_id && isActionable(item))) return false;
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
    .filter((item) => show === 'all' || (show ? item.state === show : isActionable(item)))
    .filter((item) => !sourceId || String(item.source_correspondent_id) === sourceId)
    .filter((item) => !kind || item.kind === kind)
    .filter((item) => !importance || item.importance === importance)
    .sort((a, b) => a.source_name.localeCompare(b.source_name) || a.expectation_name.localeCompare(b.expectation_name) || a.due_end.localeCompare(b.due_end)),
  [data, show, sourceId, kind, importance]);
  const reviews = (data?.sources ?? []).filter((source) => source.review_state === 'needs_review' && (!sourceId || String(source.correspondent_id) === sourceId));
  const setupReviews = (data?.expectations ?? []).filter((policy) =>
    needsScheduleReview(policy, (data?.series ?? []).filter((item) => item.source_correspondent_id === policy.source_correspondent_id))
    && (!sourceId || String(policy.source_correspondent_id) === sourceId)
    && (!kind || policy.kind === kind)
    && (!importance || policy.importance === importance));
  const attentionGroups = useMemo(() => {
    const groups = new Map<string, { name: string; source: string; unscheduled?: DocumentSeries; reviews: DocumentExpectation[]; items: CoverageOccurrence[] }>();
    if (!data) return [];
    const sources = data.sources;
    function getGroup(source: number, series: DocumentSeries | undefined, expectationId: string, fallbackName: string, fallbackSource?: string) {
      const key = series ? `${source}:series:${series.id}` : `${source}:expectation:${expectationId}`;
      const current = groups.get(key) ?? {
        name: series?.name ?? fallbackName,
        source: sources.find((item) => item.correspondent_id === source)?.current_name ?? fallbackSource ?? `Correspondent #${source}`,
        reviews: [], items: [],
      };
      groups.set(key, current);
      return current;
    }
    if (!show) {
      for (const policy of setupReviews) {
        const linked = data.series.find((item) => item.id === policy.series_id && item.source_correspondent_id === policy.source_correspondent_id);
        getGroup(policy.source_correspondent_id, linked, policy.id, policy.name).reviews.push(policy);
      }
      if (!importance) {
        for (const item of data.series) {
          if ((sourceId && String(item.source_correspondent_id) !== sourceId) || (kind && item.kind !== kind)) continue;
          if (data.expectations.some((policy) => policy.source_correspondent_id === item.source_correspondent_id && policy.series_id === item.id && isActiveSchedule(policy))) continue;
          getGroup(item.source_correspondent_id, item, '', item.name).unscheduled = item;
        }
      }
    }
    for (const item of visibleOccurrences) {
      const policy = data.expectations.find((candidate) => candidate.id === item.expectation_id && candidate.source_correspondent_id === item.source_correspondent_id);
      const linked = data.series.find((candidate) => candidate.id === policy?.series_id && candidate.source_correspondent_id === item.source_correspondent_id);
      getGroup(item.source_correspondent_id, linked, item.expectation_id, item.expectation_name, item.source_name).items.push(item);
    }
    return Array.from(groups.entries()).sort(([, a], [, b]) => a.source.localeCompare(b.source) || a.name.localeCompare(b.name));
  }, [data, visibleOccurrences, show, sourceId, kind, importance, setupReviews]);
  const kinds = Array.from(new Set([...(data?.series ?? []), ...(data?.expectations ?? []), ...(data?.occurrences ?? [])].flatMap((item) => item.kind ? [item.kind] : []))).sort();

  return <div className="correspondents-page">
    <header className="correspondents-header">
      <div><h1>{attention ? 'All attention' : 'Correspondents'}</h1>
        <p>{attention ? 'Review source decisions, series setup and actionable coverage.' : 'Find a correspondent to review its document series and schedules.'}</p></div>
      <div className="correspondents-links">
        <Link to={attention ? '/correspondents-home' : '/attention'}>{attention ? 'Browse correspondents' : 'All attention'}</Link>
        {!attention ? <Link to="/tyrion-relationships">Tyrion relationships</Link> : null}
        {!attention ? <Button onClick={() => void syncPaperless()} disabled={syncing}>{syncing ? 'Syncing Paperless…' : 'Sync Paperless'}</Button> : null}
        <Link to="/coverage">Document Coverage</Link>
      </div>
    </header>
    {syncStatus ? <p className="correspondents-notice" role={syncStatus.error ? 'alert' : 'status'}>{syncStatus.message}</p> : null}
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} />
    {!loading && !error && data ? attention ? <>
      <div className="correspondents-toolbar">
        <label>Show<select value={show} onChange={(event) => setShow(event.target.value)}><option value="">Actionable coverage and reviews</option><option value="all">All coverage periods</option>{['unverified', 'missing', 'due_soon', 'fulfilled', 'fulfilled_late', 'upcoming', 'unmonitored', 'skipped', 'cancelled'].map((state) => <option key={state} value={state}>{humanize(state)}</option>)}</select></label>
        <label>Correspondent<select value={sourceId} onChange={(event) => setSourceId(event.target.value)}><option value="">All correspondents</option>{data.sources.map((source) => <option key={source.correspondent_id} value={source.correspondent_id}>{source.current_name}</option>)}</select></label>
        <label>Document kind<select value={kind} onChange={(event) => setKind(event.target.value)}><option value="">All kinds</option>{kinds.map((value) => <option key={value} value={value}>{humanize(value)}</option>)}</select></label>
        <label>Importance<select value={importance} onChange={(event) => setImportance(event.target.value)}><option value="">All importance</option><option value="critical">Critical</option><option value="important">Important</option><option value="routine">Routine</option></select></label>
      </div>
      <p className="correspondents-hint">Coverage uses the last 12 months and the current evaluation. Source decisions are hidden when filtering by kind or importance; unscheduled series have no importance and are hidden by that filter. Coverage-state filters show periods only. Open a correspondent to review its suggested matches.</p>
      {!show && !kind && !importance && reviews.length > 0 ? <section className="correspondents-group"><h2>Correspondent reviews</h2>{reviews.map((source) => <article key={source.correspondent_id} className="correspondents-row"><div><strong>{source.current_name}</strong><p>{source.reopen_reasons.length ? source.reopen_reasons.map(humanize).join(', ') : 'Manual review'}</p></div><Link to={`${correspondentTarget(source.correspondent_id)}?section=decision`}>Review correspondent</Link></article>)}</section> : null}
      {attentionGroups.map(([key, group]) => <section key={key} className="correspondents-group"><h2>{group.name} · {group.source}</h2>
        {group.unscheduled ? <article className="correspondents-row"><div><strong>No active schedule</strong><p>Review the series before configuring monitoring.</p></div><Link to={`/coverage/series/${encodeURIComponent(group.unscheduled.id)}/settings`}>{data.expectations.some((policy) => policy.source_correspondent_id === group.unscheduled?.source_correspondent_id && policy.series_id === group.unscheduled?.id) ? 'Review schedules' : 'Configure schedule'}</Link></article> : null}
        {group.reviews.map((policy) => {
          const linked = data.series.some((item) => item.id === policy.series_id && item.source_correspondent_id === policy.source_correspondent_id);
          const reason = policy.series_id && !linked ? 'Linked series unavailable' : !policy.series_id ? 'Schedule without a reviewed series' : policy.schedule_review_required ? 'Needs schedule review' : 'Suggested schedule';
          return <article className="correspondents-row" key={`review:${policy.id}`}><div><strong>{policy.name}</strong><p>{reason}{policy.schedule_review_required && reason !== 'Needs schedule review' ? ' · Needs schedule review' : ''}{policy.status === 'suggested' && reason !== 'Suggested schedule' ? ' · Suggested schedule' : ''}</p></div><Link to={scheduleLink(policy.source_correspondent_id, policy, linked)}>Review {policy.name}</Link></article>;
        })}
        {group.items.map((item) => {
        const policy = data.expectations.find((candidate) => candidate.id === item.expectation_id);
        const linked = data.series.some((candidate) => candidate.id === policy?.series_id && candidate.source_correspondent_id === item.source_correspondent_id);
        return <article key={item.id} className="correspondents-row">
          <div><strong>{item.expectation_name}</strong><p>{!policy ? 'Schedule details unavailable' : policy.series_id && !linked ? 'Linked series unavailable · Needs review' : !policy.series_id ? 'Schedule without a reviewed series · Needs review' : 'Schedule'}</p>
            <p>{item.period_key} · {formatDate(item.due_start)} – {formatDate(item.due_end)} · {humanize(item.kind)} · {humanize(item.importance)}</p></div>
          <div><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span>{item.confirmed_by_user ? <p>Confirmed by you{item.confirmation_review_required ? ' · Evidence changed; review needed' : ''}</p> : null}{item.pending_document_id && item.state !== 'unverified' ? <p>Unverified proposal: Paperless #{item.pending_document_id}</p> : null}<p><Link to={`/coverage?occurrence=${encodeURIComponent(item.id)}`}>Inspect coverage</Link></p></div>
        </article>;
      })}</section>)}
      {!coverageError && !attentionGroups.length && (show !== '' || kind || importance || !reviews.length) ? <p className="correspondents-empty">No items match these filters.</p> : null}
    </> : <>
      <div className="correspondents-toolbar">
        <label>Search correspondents or series<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name, category, series or account ending" /></label>
        <label>Sort by<select value={sort} onChange={(event) => setSort(event.target.value)}><option value="activity">Latest evidence recorded</option><option value="name">Name</option></select></label>
        <label>Group by<select value={group} onChange={(event) => setGroup(event.target.value)}><option value="none">No grouping</option><option value="category">Category</option><option value="review">Review state</option></select></label>
        <label>Category<select value={category} onChange={(event) => setCategory(event.target.value)}><option value="">All categories</option><option value="uncategorized">Uncategorized</option>{categories.map((value) => <option key={value} value={`category:${value}`}>{value === 'Uncategorized' ? 'Uncategorized (category)' : value}</option>)}</select></label>
        <label>Show correspondents<select value={show} onChange={(event) => setShow(event.target.value)}><option value="">Current and older</option><option value="attention">With warnings or review</option><option value="review">Correspondent review needed</option><option value="monitored">At least one monitored series</option><option value="not_expected">No series expected</option></select></label>
        <label>Evidence recorded on or after<input type="date" value={activityDate} onChange={(event) => setActivityDate(event.target.value)} aria-describedby="directory-evidence-scope" /></label>
      </div>
      <p id="directory-evidence-scope" className="correspondents-hint">Categories are stored in OWL only. Sorting and the date filter use when source evidence was recorded, not the newest document date. Series membership changes, relationship changes and scheduled revisits can also update it; missing counts do not affect the sort. Coverage uses the last 12 months and the current evaluation.</p>
      <p className="correspondents-hint">Latest document and payment events are not available in this directory. Evidence recorded is correspondent-wide, not activity for an individual series. Open a correspondent for its activity evidence.</p>
      {coverageError && show === 'attention' ? <p className="correspondents-hint">Coverage warnings are unavailable; this filter shows source and schedule reviews only.</p> : null}
      {visibleSources.length === 0 ? <p className="correspondents-empty">No correspondents match these filters.</p> : null}
      {sourceGroups.map(([heading, sources]) => {
        return <section className="correspondents-group correspondents-directory" key={heading === null ? 'null' : `value:${heading}`}>{group !== 'none' ? <h2>{heading === null ? 'Uncategorized' : group === 'category' && heading === 'Uncategorized' ? 'Uncategorized (category)' : heading}</h2> : null}
          <div className="correspondents-directory-heading" aria-hidden="true"><span>Correspondent</span><span>Series and status</span><span>Evidence recorded</span></div>
          {sources.map((source) => {
          const sourceSeries = data.series.filter((item) => item.source_correspondent_id === source.correspondent_id);
          const policies = data.expectations.filter((item) => item.source_correspondent_id === source.correspondent_id);
          return <article className="correspondents-row correspondents-directory-row" key={source.correspondent_id} aria-label={source.current_name}>
            <div className="correspondents-identity"><Link className="correspondents-name" to={correspondentTarget(source.correspondent_id)}>{source.current_name}</Link>
              <p>{source.category ?? 'Uncategorized'}</p>
              <p>{source.review_state === 'needs_review' ? <span className="correspondents-status review">Correspondent review needed</span> : humanize(source.disposition ?? 'reviewed')}</p>
            </div>
            <div className="correspondents-directory-series">
              {sourceSeries.map((series) => {
                const schedules = policies.filter((policy) => policy.series_id === series.id);
                const periods = data.occurrences.filter((item) => item.source_correspondent_id === source.correspondent_id && schedules.some((policy) => policy.id === item.expectation_id));
                return <div className="correspondents-series" key={series.id}><Link className="correspondents-series-name" to={`/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</Link>
                  <div className="correspondents-series-health">{seriesHealth(source, schedules, periods, coverageError).map((label) => <span className={`correspondents-status ${label.tone}`} key={label.text}>{label.text}</span>)}</div>
                  {schedules.length ? <ul className="correspondents-schedule-summary" aria-label={`Schedules for ${series.name}`}>{schedules.map((policy) => <li key={policy.id}>{schedules.length > 1 || policy.name !== series.name ? `${policy.name} · ` : ''}{humanize(policy.status)}</li>)}</ul> : null}
                  <Link className="correspondents-schedule-link" aria-label={`${schedules.length ? 'Review schedules' : 'Configure schedule'} for ${series.name}`} to={`/coverage/series/${encodeURIComponent(series.id)}/settings`}>{schedules.length ? 'Review schedules' : 'Configure schedule'}</Link></div>;
              })}
              {policies.some((policy) => !policy.series_id || !sourceSeries.some((item) => item.id === policy.series_id)) ? <p className="correspondents-standalone-label">Standalone schedules / unavailable series</p> : null}
              {policies.filter((policy) => !policy.series_id || !sourceSeries.some((item) => item.id === policy.series_id)).map((policy) => <div className="correspondents-series" key={policy.id}><Link to={scheduleLink(source.correspondent_id, policy, false)}>{policy.name}</Link><span>{policy.series_id ? 'Linked series unavailable' : 'Schedule without a reviewed series'} · {humanize(policy.status)}{isActiveSchedule(policy) ? ' · Needs review' : ''}</span></div>)}
              {!sourceSeries.length && !policies.length ? <p>No reviewed series or schedules</p> : null}
            </div>
            <div className="correspondents-evidence"><span>Evidence recorded</span><p>{source.last_evidence_at ? <time dateTime={source.last_evidence_at}>{formatDate(source.last_evidence_at)}</time> : 'Not recorded'}</p><small>Correspondent-wide review evidence</small></div>
          </article>;
        })}</section>;
      })}
    </> : null}
  </div>;
}
