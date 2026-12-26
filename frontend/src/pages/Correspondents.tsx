import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui';
import { endpoints } from '../lib/api';
import {
  formatDate, humanize,
  type CoverageOccurrence, type DocumentExpectation, type DocumentSeries, type DocumentSource,
} from '../lib/documentSources';
import '../styles/correspondents.css';

type Data = {
  sources: DocumentSource[];
  series: DocumentSeries[];
  expectations: DocumentExpectation[];
  occurrences: CoverageOccurrence[];
};

function coverageDates() {
  const end = new Date();
  const start = new Date(end);
  start.setMonth(start.getMonth() - 12);
  return [end.toISOString().slice(0, 10), start.toISOString().slice(0, 10)] as const;
}

function useCorrespondentData() {
  const [data, setData] = useState<Data | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [coverageError, setCoverageError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setCoverageError(null);
    const [end, start] = coverageDates();
    void Promise.all([
      endpoints.documentSources.list() as Promise<DocumentSource[]>,
      endpoints.documentSources.series() as Promise<DocumentSeries[]>,
      endpoints.documentSources.expectations() as Promise<DocumentExpectation[]>,
      (endpoints.coverage.list(end, start) as Promise<CoverageOccurrence[]>)
        .then((occurrences) => ({ occurrences, error: null }))
        .catch((reason: unknown) => ({ occurrences: [], error: reason instanceof Error ? reason.message : 'Coverage could not be loaded.' })),
    ]).then(([sources, series, expectations, coverage]) => {
      if (!active) return;
      setData({ sources, series, expectations, occurrences: coverage.occurrences });
      setCoverageError(coverage.error);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Correspondents could not be loaded.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);
  const retry = useCallback(() => setRevision((value) => value + 1), []);
  return { data, error, coverageError, loading, retry };
}

function isActionable(item: CoverageOccurrence) {
  return item.state === 'missing' || item.state === 'due_soon';
}

function scheduleLink(sourceId: number, expectation: DocumentExpectation) {
  const query = new URLSearchParams({ expectation: expectation.id });
  if (expectation.series_id) query.set('series', expectation.series_id);
  return `/sources/${sourceId}/expectations/new?${query}`;
}

function Status({ data, loading, error, coverageError, retry }: {
  data: Data | null; loading: boolean; error: string | null; coverageError: string | null; retry: () => void;
}) {
  if (loading) return <p role="status">Loading correspondents and coverage…</p>;
  if (error || !data) return <div role="alert" className="correspondents-notice"><strong>Correspondents could not load.</strong> {error} <Button onClick={retry}>Retry</Button></div>;
  return coverageError ? <div role="alert" className="correspondents-notice"><strong>Coverage is unavailable.</strong> {coverageError} Series and review information remains available; missing coverage cannot be assessed. <Button onClick={retry}>Retry</Button></div> : null;
}

export default function Correspondents({ attention = false }: { attention?: boolean }) {
  const { data, loading, error, coverageError, retry } = useCorrespondentData();
  const [search, setSearch] = useState('');
  const [show, setShow] = useState('');
  const [group, setGroup] = useState('activity');
  const [kind, setKind] = useState('');
  const [importance, setImportance] = useState('');
  const [sourceId, setSourceId] = useState('');

  const visibleSources = useMemo(() => {
    if (!data) return [];
    const query = search.trim().toLowerCase();
    return data.sources.filter((source) => {
      const sourceSeries = data.series.filter((item) => item.source_correspondent_id === source.correspondent_id);
      const policies = data.expectations.filter((item) => item.source_correspondent_id === source.correspondent_id);
      if (show !== 'not_expected' && source.disposition === 'no_series_expected') return false;
      if (show === 'not_expected' && source.disposition !== 'no_series_expected') return false;
      if (show === 'review' && source.review_state !== 'needs_review') return false;
      if (show === 'monitored' && !policies.some((item) => item.series_id && sourceSeries.some((series) => series.id === item.series_id) && item.status === 'confirmed' && item.monitoring_mode !== 'none')) return false;
      if (show === 'attention' && source.review_state !== 'needs_review' && !data.occurrences.some((item) => item.source_correspondent_id === source.correspondent_id && isActionable(item))) return false;
      return !query || [source.current_name, ...source.aliases, ...sourceSeries.flatMap((item) => [item.name, item.discriminator ?? ''])].some((value) => value.toLowerCase().includes(query));
    }).sort((a, b) => (b.last_evidence_at ?? '').localeCompare(a.last_evidence_at ?? '') || a.current_name.localeCompare(b.current_name));
  }, [data, search, show]);

  const visibleOccurrences = useMemo(() => (data?.occurrences ?? [])
    .filter((item) => show === 'all' || (show ? item.state === show : isActionable(item)))
    .filter((item) => !sourceId || String(item.source_correspondent_id) === sourceId)
    .filter((item) => !kind || item.kind === kind)
    .filter((item) => !importance || item.importance === importance)
    .sort((a, b) => a.source_name.localeCompare(b.source_name) || a.expectation_name.localeCompare(b.expectation_name) || a.due_end.localeCompare(b.due_end)),
  [data, show, sourceId, kind, importance]);
  const reviews = (data?.sources ?? []).filter((source) => source.review_state === 'needs_review' && (!sourceId || String(source.correspondent_id) === sourceId));
  const occurrenceGroups = useMemo(() => {
    const groups = new Map<string, { name: string; source: string; items: CoverageOccurrence[] }>();
    for (const item of visibleOccurrences) {
      const policy = data?.expectations.find((candidate) => candidate.id === item.expectation_id);
      const series = data?.series.find((candidate) => candidate.id === policy?.series_id);
      const key = series ? `series:${series.id}` : `expectation:${item.expectation_id}`;
      const current = groups.get(key) ?? { name: series?.name ?? item.expectation_name, source: item.source_name, items: [] };
      current.items.push(item);
      groups.set(key, current);
    }
    return Array.from(groups.entries());
  }, [data, visibleOccurrences]);

  return <div className="correspondents-page">
    <header className="correspondents-header">
      <div><h1>{attention ? 'All attention' : 'Correspondents'}</h1>
        <p>{attention ? 'Review source decisions and actionable coverage, grouped by schedule.' : 'Find a correspondent to review its document series and schedules.'}</p></div>
      <div className="correspondents-links">
        <Link to={attention ? '/correspondents-home' : '/attention'}>{attention ? 'Browse correspondents' : 'All attention'}</Link>
        <Link to="/sources">Open source review</Link>
        <Link to="/coverage">Document Coverage</Link>
      </div>
    </header>
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} />
    {!loading && !error && data ? attention ? <>
      <div className="correspondents-toolbar">
        <label>Show<select value={show} onChange={(event) => setShow(event.target.value)}><option value="">Actionable coverage and source reviews</option><option value="all">All coverage periods</option>{['missing', 'due_soon', 'fulfilled', 'fulfilled_late', 'upcoming', 'unmonitored', 'cancelled'].map((state) => <option key={state} value={state}>{humanize(state)}</option>)}</select></label>
        <label>Correspondent<select value={sourceId} onChange={(event) => setSourceId(event.target.value)}><option value="">All correspondents</option>{data.sources.map((source) => <option key={source.correspondent_id} value={source.correspondent_id}>{source.current_name}</option>)}</select></label>
        <label>Document kind<select value={kind} onChange={(event) => setKind(event.target.value)}><option value="">All kinds</option>{Array.from(new Set(data.occurrences.map((item) => item.kind))).sort().map((value) => <option key={value} value={value}>{humanize(value)}</option>)}</select></label>
        <label>Importance<select value={importance} onChange={(event) => setImportance(event.target.value)}><option value="">All importance</option><option value="critical">Critical</option><option value="important">Important</option><option value="routine">Routine</option></select></label>
      </div>
      <p className="correspondents-hint">Coverage uses the last 12 months and the current evaluation. Source decisions are hidden when filtering by kind or importance. Suggested matches require review in the source workspace; they are not included here.</p>
      {!show && !kind && !importance && reviews.length > 0 ? <section className="correspondents-group"><h2>Correspondent reviews</h2>{reviews.map((source) => <article key={source.correspondent_id} className="correspondents-row"><div><strong>{source.current_name}</strong><p>{source.reopen_reasons.length ? source.reopen_reasons.map(humanize).join(', ') : 'Manual review'}</p></div><Link to={`/sources/${source.correspondent_id}`}>Review correspondent</Link></article>)}</section> : null}
      {occurrenceGroups.map(([key, group]) => <section key={key} className="correspondents-group"><h2>{group.name} · {group.source}</h2>{group.items.map((item) => {
        const policy = data.expectations.find((candidate) => candidate.id === item.expectation_id);
        return <article key={item.id} className="correspondents-row">
          <div><strong>{item.expectation_name}</strong><p>{!policy?.series_id ? 'Schedule without a reviewed series · Needs review' : 'Schedule'}</p>
            <p>{item.period_key} · {formatDate(item.due_start)} – {formatDate(item.due_end)} · {humanize(item.kind)} · {humanize(item.importance)}</p></div>
          <div><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span><p><Link to={`/coverage?source=${encodeURIComponent(item.source_name)}&state=${item.state}`}>Inspect coverage</Link></p></div>
        </article>;
      })}</section>)}
      {!coverageError && !visibleOccurrences.length && (show !== '' || kind || importance || !reviews.length) ? <p className="correspondents-empty">No items match these filters.</p> : null}
    </> : <>
      <div className="correspondents-toolbar">
        <label>Search correspondents or series<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Name, series or account ending" /></label>
        <label>Group by<select value={group} onChange={(event) => setGroup(event.target.value)}><option value="activity">Latest activity</option><option value="review">Review state</option><option value="none">No grouping</option></select></label>
        <label>Show correspondents<select value={show} onChange={(event) => setShow(event.target.value)}><option value="">Current and older</option><option value="attention" disabled={Boolean(coverageError)}>With warnings or review</option><option value="review">Correspondent review needed</option><option value="monitored">At least one monitored series</option><option value="not_expected">No series expected</option></select></label>
      </div>
      <p className="correspondents-hint">Latest activity is the last recorded source evidence, not a payment or notification history. Coverage uses the last 12 months and the current evaluation. Category and payment activity are not available here.</p>
      {visibleSources.length === 0 ? <p className="correspondents-empty">No correspondents match these filters.</p> : null}
      {(group === 'review' ? ['Needs review', 'Reviewed'] : ['Correspondents']).map((heading) => {
        const sources = visibleSources.filter((source) => group !== 'review' || (source.review_state === 'needs_review') === (heading === 'Needs review'));
        if (!sources.length) return null;
        return <section className="correspondents-group" key={heading}><h2>{heading}</h2>{sources.map((source) => {
          const sourceSeries = data.series.filter((item) => item.source_correspondent_id === source.correspondent_id);
          const policies = data.expectations.filter((item) => item.source_correspondent_id === source.correspondent_id);
          return <article className="correspondents-row" key={source.correspondent_id}>
            <div><Link className="correspondents-name" to={`/sources/${source.correspondent_id}`}>{source.current_name}</Link>
              <p>{source.review_state === 'needs_review' ? 'Correspondent review needed' : humanize(source.disposition ?? 'reviewed')} · Last evidence: {formatDate(source.last_evidence_at)}</p>
              {sourceSeries.map((series) => {
                const schedules = policies.filter((policy) => policy.series_id === series.id);
                const issues = data.occurrences.filter((item) => schedules.some((policy) => policy.id === item.expectation_id) && isActionable(item));
                return <div className="correspondents-series" key={series.id}><Link to={`/coverage/series/${series.id}`}>{series.name}</Link>
                  <span>{schedules.length ? `${schedules.length} ${schedules.length === 1 ? 'schedule' : 'schedules'}` : 'No schedule'}{coverageError ? ' · Coverage unavailable' : issues.length ? ` · ${issues.length} due or missing` : ' · No actionable coverage shown'}</span>
                  {schedules.map((policy) => <Link key={policy.id} to={scheduleLink(source.correspondent_id, policy)}>Review {policy.name} ({humanize(policy.status)})</Link>)}</div>;
              })}
              {policies.filter((policy) => !policy.series_id).map((policy) => <div className="correspondents-series" key={policy.id}><Link to={scheduleLink(source.correspondent_id, policy)}>{policy.name}</Link><span>Schedule without a reviewed series · {humanize(policy.status)} · Needs review</span></div>)}
              {!sourceSeries.length && !policies.length ? <p>No reviewed series or schedules</p> : null}
            </div><Link to={`/sources/${source.correspondent_id}`}>Open workspace</Link>
          </article>;
        })}</section>;
      })}
    </> : null}
  </div>;
}
