import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button } from '../components/ui';
import { CorrespondentIcon } from '../components/CorrespondentIcon';
import { SeriesIcon } from '../components/SeriesIcon';
import { Status } from './Correspondents';
import { humanize, type AcquisitionSource } from '../lib/documentSources';
import { needsScheduleReview, seriesHealth, useCorrespondentData } from '../lib/correspondentWorkspace';
import { buildContextReviews, incompleteAssignmentHistory } from '../lib/contextReviews';
import { useSeriesAssignmentHistory } from '../lib/useSeriesAssignmentHistory';
import { endpoints } from '../lib/api';
import '../styles/correspondents.css';

type DocumentLookup = { documents: Array<{ id: number; created: string | null }> } | { error: true };

function documentDateRange(ids: number[], lookup: DocumentLookup | undefined): string {
  if (!ids.length) return 'No documents';
  if (!lookup) return 'Loading document dates…';
  if ('error' in lookup) return 'Document dates unavailable';
  const documents = new Map(lookup.documents.map((document) => [document.id, document]));
  const dates = ids.flatMap((id) => {
    const date = documents.get(id)?.created?.slice(0, 10);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const parsed = new Date(`${date}T00:00:00Z`);
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date ? [date] : [];
  }).sort();
  if (!dates.length) return 'Document dates unavailable';
  const format = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'short', year: 'numeric', timeZone: 'UTC',
  });
  const first = format(dates[0]);
  const last = format(dates[dates.length - 1]);
  return `Document dates: ${first === last ? first : `${first} – ${last}`}${dates.length < ids.length ? ' (incomplete)' : ''}`;
}

export default function SeriesList() {
  const { data, loading, error, coverageError, retry } = useCorrespondentData();
  const assignments = useSeriesAssignmentHistory();
  const [search, setSearch] = useState('');
  const [show, setShow] = useState('all');
  const [obligations, setObligations] = useState<Record<string, Record<string, string>> | null>(null);
  const [obligationError, setObligationError] = useState(false);
  const [obligationRevision, setObligationRevision] = useState(0);
  const [documentLookups, setDocumentLookups] = useState<Record<number, DocumentLookup>>({});
  const [inventoryRevision, setInventoryRevision] = useState(0);
  const [acquisitionSources, setAcquisitionSources] = useState<AcquisitionSource[] | null>(null);
  const [acquisitionError, setAcquisitionError] = useState(false);
  const seriesInventory = data?.series;
  useEffect(() => {
    if (!seriesInventory) return;
    let active = true;
    setDocumentLookups({});
    setAcquisitionSources(null);
    setAcquisitionError(false);
    const sourceIds = [...new Set(seriesInventory.filter((series) => series.document_ids.length).map((series) => series.source_correspondent_id))];
    async function loadDocuments() {
      for (let index = 0; index < sourceIds.length && active; index += 4) {
        await Promise.all(sourceIds.slice(index, index + 4).map(async (id) => {
          let result: DocumentLookup;
          try {
            result = { documents: await endpoints.documentSources.documentDates(id) };
          } catch {
            result = { error: true };
          }
          if (active) setDocumentLookups((current) => ({ ...current, [id]: result }));
        }));
      }
    }
    void loadDocuments();
    if (seriesInventory.some((series) => series.schedule?.acquisition_source_id)) {
      void (endpoints.documentSources.acquisitionSources() as Promise<AcquisitionSource[]>)
        .then((sources) => { if (active) setAcquisitionSources(sources); })
        .catch(() => { if (active) setAcquisitionError(true); });
    }
    return () => { active = false; };
  }, [seriesInventory, inventoryRevision]);
  useEffect(() => {
    if (!seriesInventory) return;
    let active = true;
    setObligations(null);
    setObligationError(false);
    const ids = [...new Set(seriesInventory.flatMap((series) => series.document_ids))];
    const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) => ids.slice(index * 100, (index + 1) * 100));
    void Promise.all(batches.map((batch) => endpoints.documentViews.browseObligations(batch)))
      .then((responses) => {
        if (active) setObligations(Object.assign({}, ...responses.map((response) => response.obligations)));
      })
      .catch(() => { if (active) setObligationError(true); });
    return () => { active = false; };
  }, [seriesInventory, obligationRevision]);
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
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} loadingLabel="Loading series and coverage…" />
    {!loading && assignments.loading ? <p role="status">Loading member assignment history…</p> : null}
    {assignments.error || incompleteAssignments ? <div className="correspondents-notice" role="alert">
      Member period reviews are incomplete: {assignments.error ?? 'Some series or members were missing from assignment history.'}
      {' '}<Button size="sm" onClick={assignments.retry}>Retry assignment history</Button>
    </div> : null}
    {obligationError ? <div className="correspondents-notice" role="alert">
      Obligation statuses are unavailable. <Button size="sm" onClick={() => setObligationRevision((value) => value + 1)}>Retry obligation statuses</Button>
    </div> : null}
    {acquisitionError || Object.values(documentLookups).some((lookup) => 'error' in lookup) ? <div className="correspondents-notice" role="alert">
      Some series inventory details are unavailable. <Button size="sm" onClick={() => setInventoryRevision((value) => value + 1)}>Retry inventory details</Button>
    </div> : null}
    {!loading && !error && data ? <>
      <div className="correspondents-toolbar">
        <label>Search series<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Series or correspondent" /></label>
        <label>Show<select value={show} onChange={(event) => setShow(event.target.value)}><option value="all">All series</option><option value="attention">Needs attention</option></select></label>
      </div>
      <p className="correspondents-hint">Document dates show the range of stored members, not continuous coverage. Coverage indicators use the past 12 months. A series without a schedule is valid; coverage cannot be assessed when it is unavailable.</p>
      {!rows.length ? <p className="correspondents-empty">{show === 'attention' && (data.coverageLoading || coverageError || assignments.loading || assignments.error || incompleteAssignments)
        ? 'No known series match. Coverage or member review data is incomplete.' : 'No series match these filters.'}</p> : null}
      <section className="correspondents-group" aria-label="Series list">
        {rows.map(({ series, source, sourceName, periods }) => {
          const memberReview = memberReviews.get(series.id);
          const statuses = Object.values(Object.assign({}, ...series.document_ids.map((id) => obligations?.[id] ?? {}))) as string[];
          const obligationLabels = ([
            ['settled', 'settled'], ['payment_detected', 'payment detected'], ['open', 'open'],
          ] as const).map(([status, label]) => {
            const count = statuses.filter((value) => value === status).length;
            return count ? `${count} ${label}` : null;
          }).filter(Boolean);
          const otherCount = statuses.filter((value) => !['settled', 'payment_detected', 'open'].includes(value)).length;
          if (otherCount) obligationLabels.push(`${otherCount} other status`);
          const acquisitionId = series.schedule?.acquisition_source_id;
          const acquisition = acquisitionSources?.find((item) => item.id === acquisitionId);
          const acquisitionLabel = !acquisitionId ? 'Source not configured'
            : acquisition ? `${humanize(acquisition.channel)} · ${humanize(acquisition.delivery_mode)}`
              : acquisitionError || acquisitionSources ? 'Source unavailable' : 'Loading source…';
          return <article className="correspondents-row" key={series.id}>
          <div><div className="correspondents-icon-line series-list-heading"><SeriesIcon series={series} /><Link className="correspondents-name" to={`/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</Link>
              <span className="series-list-correspondent">
              {source ? <CorrespondentIcon value={source.icon} correspondentId={source.correspondent_id} revision={source.updated_at} /> : null}
              <Link to={`/correspondents-home/${series.source_correspondent_id}`}>{sourceName}</Link>
              </span>
            </div>
            <p className="series-list-summary">
              {humanize(series.kind)} · {series.schedule?.cadence ? humanize(series.schedule.cadence.frequency) : 'No cadence'} · {acquisitionLabel} · {documentDateRange(series.document_ids, documentLookups[series.source_correspondent_id])} · {series.document_ids.length} member{series.document_ids.length === 1 ? '' : 's'}
            </p>
            <div className="correspondents-series-health">{source ? seriesHealth(source, series, periods, coverageError, data.coverageLoading).map((label) => <span className={`correspondents-status ${label.tone}`} key={label.text}>{label.text}</span>) : <span>Correspondent unavailable</span>}</div>
            {obligations && statuses.length ? <p>Linked obligations: {obligationLabels.join(' · ')}</p> : null}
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
