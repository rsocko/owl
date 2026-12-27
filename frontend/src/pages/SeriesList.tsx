import { useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui';
import { SeriesIcon } from '../components/SeriesIcon';
import { Status } from './Correspondents';
import { humanize } from '../lib/documentSources';
import { needsScheduleReview, seriesHealth, useCorrespondentData } from '../lib/correspondentWorkspace';
import { buildContextReviews, incompleteAssignmentHistory } from '../lib/contextReviews';
import { useSeriesAssignmentHistory } from '../lib/useSeriesAssignmentHistory';
import '../styles/correspondents.css';

export default function SeriesList() {
  const { data, loading, error, coverageError, retry } = useCorrespondentData();
  const assignments = useSeriesAssignmentHistory();
  const [search, setSearch] = useState('');
  const [show, setShow] = useState('all');
  const memberReviews = useMemo(() => new Map(
    (data && assignments.data ? buildContextReviews(data, assignments.data) : [])
      .filter((item) => item.target_type === 'member_review')
      .map((item) => [item.target_id, item]),
  ), [assignments.data, data]);
  const incompleteAssignments = Boolean(data && assignments.data && incompleteAssignmentHistory(data, assignments.data));
  const rows = useMemo(() => {
    if (!data) return [];
    const query = search.trim().toLowerCase();
    return data.series.flatMap((series) => {
      const source = data.sources.find((item) => item.correspondent_id === series.source_correspondent_id);
      const periods = data.occurrences.filter((item) => item.series_id === series.id);
      const attention = needsScheduleReview(series) || memberReviews.has(series.id)
        || periods.some((item) => (!series.migration_review_required && (item.state === 'missing' || item.state === 'due_soon' || item.state === 'unverified')) || item.pending_document_id != null || item.confirmation_review_required);
      const sourceName = source?.current_name ?? `Correspondent #${series.source_correspondent_id}`;
      if (query && ![series.name, series.discriminator ?? '', sourceName].some((value) => value.toLowerCase().includes(query))) return [];
      if (show === 'attention' && !attention) return [];
      return [{ series, source, sourceName, periods }];
    }).sort((a, b) => a.sourceName.localeCompare(b.sourceName) || a.series.name.localeCompare(b.series.name));
  }, [data, memberReviews, search, show]);

  return <main className="correspondents-page">
    <header className="correspondents-header">
      <div><h1>Series</h1><p>Browse series and their coverage. A series may have no schedule.</p></div>
      <div className="correspondents-links"><Link to="/needs-review">Needs Review</Link><Link to="/correspondents-home">Correspondents</Link><Link to="/coverage">Document Coverage</Link></div>
    </header>
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} />
    {assignments.loading ? <p role="status">Loading member assignment history…</p> : null}
    {assignments.error || incompleteAssignments ? <div className="correspondents-notice" role="alert">
      Member period reviews are incomplete: {assignments.error ?? 'Some series or members were missing from assignment history.'}
      {' '}<Button size="sm" onClick={assignments.retry}>Retry assignment history</Button>
    </div> : null}
    {!loading && !error && data ? <>
      <div className="correspondents-toolbar">
        <label>Search series<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Series or correspondent" /></label>
        <label>Show<select value={show} onChange={(event) => setShow(event.target.value)}><option value="all">All series</option><option value="attention">Needs attention</option></select></label>
      </div>
      <p className="correspondents-hint">Coverage indicators use the past 12 months. A series without a schedule is valid; coverage cannot be assessed when it is unavailable.</p>
      {!rows.length ? <p className="correspondents-empty">{show === 'attention' && (assignments.loading || assignments.error || incompleteAssignments)
        ? 'No known series match. Member review data is incomplete.' : 'No series match these filters.'}</p> : null}
      <section className="correspondents-group" aria-label="Series list">
        {rows.map(({ series, source, sourceName, periods }) => {
          const memberReview = memberReviews.get(series.id);
          return <article className="correspondents-row" key={series.id}>
          <div><SeriesIcon series={series} />{' '}<Link className="correspondents-name" to={`/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</Link>
            <p><Link to={`/correspondents-home/${series.source_correspondent_id}`}>{sourceName}</Link> · {humanize(series.kind)} · {series.document_ids.length} member{series.document_ids.length === 1 ? '' : 's'}</p>
            <div className="correspondents-series-health">{source ? seriesHealth(source, series, periods, coverageError).map((label) => <span className={`correspondents-status ${label.tone}`} key={label.text}>{label.text}</span>) : <span>Correspondent unavailable</span>}</div>
            {series.migration_review_required ? <p>Series migration needs review before coverage monitoring can resume.</p> : null}
            {series.schedule_review_required ? <p>Schedule needs review.</p> : null}
            {memberReview ? <p><Link to={memberReview.contextReview.href}>{memberReview.reason}</Link></p> : null}
          </div>
          <Link to={`/coverage/series/${encodeURIComponent(series.id)}`}>Open series</Link>
        </article>;
        })}
      </section>
    </> : null}
  </main>;
}
