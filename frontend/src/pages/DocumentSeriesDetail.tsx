import { ArrowLeft, Merge, Scissors, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, Toast } from '../components/ui';
import { SourceDocumentInspector, SourceDocumentList } from '../components/SourceDocumentEvidence';
import DocumentComparisonDialog from '../components/document-workspace/DocumentComparisonDialog';
import { endpoints } from '../lib/api';
import { humanize, type CoveragePeriodReview, type DocumentSeries, type SeriesDocumentAssignment, type SourceDocument } from '../lib/documentSources';
import '../styles/document-coverage.css';
import '../styles/document-workspace-inbox.css';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The series membership change could not be saved.';
}

function coverageWindow(offset: number) {
  const now = new Date();
  const first = new Date(now.getFullYear() - 1, now.getMonth() + offset * 12, 1);
  const last = offset === 0
    ? new Date(now.getFullYear(), now.getMonth() + 4, 0)
    : new Date(first.getFullYear() + 1, first.getMonth(), 0);
  const formatLocalDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return { today: formatLocalDate(now), start: formatLocalDate(first), end: formatLocalDate(last) };
}

type Correction = {
  operation: 'remove' | 'move' | 'split' | 'merge';
  document_ids: number[];
  target_series_id?: string | null;
  new_series_name?: string | null;
};
type CorrectionPreview = {
  correction: Correction;
  source: DocumentSeries;
  target: DocumentSeries | null;
  source_members: { document_id: number; period_key: string | null }[];
  target_members: { document_id: number; period_key: string | null }[];
  schedules: { series_id: string; name: string; status: string; updated_at: string }[];
  affected_matches: { document_id: number; document_date: string | null; period_key: string }[];
  affected_schedule_matches: { series_id: string; schedule_name: string; schedule_status: string; document_id: number; document_date: string | null; period_key: string }[];
  can_apply: boolean;
};

export default function DocumentSeriesDetail() {
  const { seriesId = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams] = useSearchParams();
  const [series, setSeries] = useState<DocumentSeries | null>(null);
  const [allSeries, setAllSeries] = useState<DocumentSeries[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [newName, setNewName] = useState('');
  const [targetId, setTargetId] = useState('');
  const [documents, setDocuments] = useState<SourceDocument[]>([]);
  const [adding, setAdding] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(20);
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const [comparison, setComparison] = useState<{ current: number; other: number; currentLabel?: string } | null>(null);
  const [correctionPreview, setCorrectionPreview] = useState<CorrectionPreview | null>(null);
  const correctionPreviewRef = useRef<HTMLElement>(null);
  const [resolutions, setResolutions] = useState<Record<string, 'unmatch' | 'move'>>({});
  const [documentsLoading, setDocumentsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [periods, setPeriods] = useState<CoveragePeriodReview[] | null>(null);
  const [periodError, setPeriodError] = useState<string | null>(null);
  const [periodRevision, setPeriodRevision] = useState(0);
  const [assignments, setAssignments] = useState<SeriesDocumentAssignment[] | null>(null);
  const [assignmentError, setAssignmentError] = useState<string | null>(null);
  const [periodFilter, setPeriodFilter] = useState('all');
  const [windowOffset, setWindowOffset] = useState(0);
  const loadRevision = useRef(0);

  const load = useCallback(async () => {
    const revision = ++loadRevision.current;
    setError(null);
    try {
      const seriesResponse = await endpoints.documentSources.series() as DocumentSeries[];
      if (revision !== loadRevision.current) return;
      setAllSeries(seriesResponse);
      const current = seriesResponse.find((item) => item.id === seriesId) ?? null;
      setSeries(current);
      if (current) {
        setDocumentsLoading(true);
        const evidence = await endpoints.documentSources.documents(current.source_correspondent_id) as SourceDocument[];
        if (revision !== loadRevision.current) return;
        setDocuments(evidence);
      } else {
        setError('This reviewed series no longer exists. Return to Document Sources and refresh.');
      }
    } catch (requestError) {
      if (revision === loadRevision.current) setError(message(requestError));
    } finally {
      if (revision === loadRevision.current) setDocumentsLoading(false);
    }
  }, [seriesId]);
  useEffect(() => {
    setSeries(null);
    setDocuments([]);
    setSelected([]);
    setAdding([]);
    setPreview(null);
    setComparison(null);
    setWindowOffset(0);
    setCorrectionPreview(null);
    void load();
    return () => { loadRevision.current += 1; };
  }, [load]);
  useLayoutEffect(() => { if (correctionPreview) correctionPreviewRef.current?.focus(); }, [correctionPreview]);
  useEffect(() => {
    if (!series || searchParams.get('section') !== 'member-period-review') return;
    const target = document.getElementById('members-period-review');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.();
  }, [searchParams, series]);
  useEffect(() => {
    let active = true;
    const { today, start, end } = coverageWindow(windowOffset);
    setPeriods(null);
    setPeriodError(null);
    void endpoints.coverage.seriesPeriods(seriesId, end, start, today).then((result) => {
      if (active) setPeriods(result);
    }).catch((reason: unknown) => {
      if (active) setPeriodError(reason instanceof Error ? reason.message : 'Coverage periods could not be loaded.');
    });
    return () => { active = false; };
  }, [seriesId, periodRevision, windowOffset]);
  useEffect(() => {
    let active = true;
    setAssignments(null);
    setAssignmentError(null);
    void endpoints.documentSources.seriesAssignments(seriesId).then((result) => {
      if (active) setAssignments(result);
    }).catch((reason: unknown) => {
      if (active) setAssignmentError(reason instanceof Error ? reason.message : 'Assignment history could not be loaded.');
    });
    return () => { active = false; };
  }, [seriesId, periodRevision]);

  const otherSeries = useMemo(() => allSeries.filter((item) => item.id !== seriesId && item.source_correspondent_id === series?.source_correspondent_id), [allSeries, series, seriesId]);
  const memberDocuments = documents.filter((document) => series?.document_ids.includes(document.id));
  const unavailableIds = series?.document_ids.filter((id) => !documents.some((document) => document.id === id)) ?? [];
  const assignedIds = new Set(allSeries.filter((item) => item.source_correspondent_id === series?.source_correspondent_id).flatMap((item) => item.document_ids));
  const availableDocuments = documents.filter((document) => !assignedIds.has(document.id));
  const matches = availableDocuments.filter((document) => [
    document.title, document.document_type, document.created, document.account_identifier_display,
    ...document.tags, String(document.id),
  ].filter(Boolean).join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const visibleDocuments = matches.slice(0, visibleLimit);
  const hasActivePolicy = series?.schedule?.status === 'confirmed';
  const assignmentByDocument = new Map((assignments ?? []).filter((item) => item.is_member).map((item) => [item.document_id, item]));
  const unknownAssignmentIds = assignments && series ? series.document_ids.filter((id) => !assignmentByDocument.has(id)) : [];
  const membersNeedingPeriodReview = (series?.document_ids ?? []).flatMap((id) => {
    const assignment = assignmentByDocument.get(id);
    if (!assignment) return [];
    const needsReview = assignment.pending.length > 0 || assignment.candidates.length > 0
      || assignment.confirmed.some((match) => match.review_required)
      || (assignment.confirmed.length === 0 && (hasActivePolicy || assignment.legacy_period !== null));
    return needsReview ? [assignment] : [];
  });
  const { start: windowStart, end: windowEnd } = coverageWindow(windowOffset);
  const sortedPeriods = (periods ?? []).map((period) => series?.migration_review_required ? { ...period, state: 'unmonitored' as const } : period)
    .sort((a, b) => b.due_start.localeCompare(a.due_start) || a.schedule_name.localeCompare(b.schedule_name));
  const matchesPeriodFilter = (period: CoveragePeriodReview) => periodFilter === 'all'
    || (periodFilter === 'received' && (period.state === 'fulfilled' || period.state === 'fulfilled_late'))
    || (periodFilter === 'attention' && (period.state === 'missing' || period.state === 'due_soon' || period.state === 'unverified' || period.pending_document_id != null || period.confirmation_review_required))
    || period.state === periodFilter;

  const addDocuments = async () => {
    if (!adding.length) return;
    setBusy(true);
    setError(null);
    try {
      await endpoints.documentSources.addSeriesMembers(seriesId, adding);
      setAdding([]);
      setToast('Selected documents added. Existing members and expectation policy were preserved.');
      await load();
      setPeriodRevision((value) => value + 1);
    } catch (requestError) {
      setError(message(requestError));
    } finally {
      setBusy(false);
    }
  };

  const prepareCorrection = async (correction: Correction) => {
    setBusy(true);
    setError(null);
    setCorrectionPreview(null);
    try {
      const result = await endpoints.documentSources.previewSeriesCorrection(seriesId, correction) as CorrectionPreview;
      setCorrectionPreview(result);
      setResolutions({});
    } catch (requestError) {
      setError(message(requestError));
    } finally {
      setBusy(false);
    }
  };

  const applyCorrection = async () => {
    if (!correctionPreview) return;
    setBusy(true);
    setError(null);
    try {
      await endpoints.documentSources.applySeriesCorrection(seriesId, {
        correction: correctionPreview.correction,
        preview: correctionPreview,
        resolutions: [...correctionPreview.affected_matches.map((item) => ({
          document_id: item.document_id, action: resolutions[`legacy:${item.document_id}`],
        })), ...correctionPreview.affected_schedule_matches.map((item) => ({
          document_id: item.document_id, series_id: item.series_id,
          period_key: item.period_key, action: resolutions[JSON.stringify([item.series_id, item.period_key, item.document_id])],
        }))],
      });
      setCorrectionPreview(null);
      setNewName('');
      setSelected([]);
      setToast('Membership updated. Unaffected period matches and monitoring policies were preserved.');
      await load();
      setPeriodRevision((value) => value + 1);
    } catch (requestError) {
      setError(message(requestError));
    } finally {
      setBusy(false);
    }
  };

  if (error && !series) return <div className="coverage-state-panel error" role="alert">{error}</div>;
  if (!series) return <div className="coverage-state-panel" role="status">Loading reviewed series…</div>;

  return (
    <main className="series-editor">
      <nav className="series-detail-navigation" aria-label="Series navigation">
        <Link to="/series" className="coverage-text-link"><ArrowLeft /> All series</Link>
        <Link to={`/correspondents-home/${series.source_correspondent_id}`}>Correspondent workspace</Link>
        {otherSeries.length ? <label>Other series from this correspondent
          <select value="" onChange={(event) => { if (event.target.value) navigate(`/coverage/series/${encodeURIComponent(event.target.value)}`); }}>
            <option value="">Choose a series</option>
            {otherSeries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label> : null}
      </nav>
      <header>
        <div><h1>{series.name}</h1><p>{humanize(series.kind)} series · membership revision {series.membership_revision}</p></div>
        <Link className="coverage-primary-link" to={`/coverage/series/${series.id}/settings`}>Series settings</Link>
      </header>
      <section className="series-policy-boundary">
        <strong>Membership and policy are separate</strong>
        <p>Preview membership changes before applying them. Period assignments and monitoring policy are separate from membership.</p>
        <span>{series.schedule ? 'Schedule configured in series settings' : 'No schedule configured; schedules are optional'}</span>
        {series.migration_review_required ? <p>Series migration needs review before coverage monitoring can resume.</p> : null}
        <p><a href="#members-period-review" onClick={(event) => {
          event.preventDefault();
          const target = document.getElementById('members-period-review');
          target?.focus({ preventScroll: true });
          target?.scrollIntoView();
        }}>{assignmentError || assignments === null ? 'Member period review'
          : `${membersNeedingPeriodReview.length} series member${membersNeedingPeriodReview.length === 1 ? ' needs' : 's need'} period review${unknownAssignmentIds.length ? ` · ${unknownAssignmentIds.length} assignment${unknownAssignmentIds.length === 1 ? '' : 's'} unknown` : ''}`}</a></p>
      </section>
      <section className="series-coverage-periods" aria-label="Series coverage periods">
        <h2>Coverage timeline</h2>
        <p>Showing {windowStart} through {windowEnd}. Open period details to review evidence and decisions; series membership does not confirm coverage.</p>
        <Link to={`/document-views?correspondent=${series.source_correspondent_id}&series=${encodeURIComponent(series.id)}`}>View all documents in this series</Link>
        <div className="series-timeline-toolbar">
          <label className="series-timeline-filter">Show periods
            <select value={periodFilter} onChange={(event) => setPeriodFilter(event.target.value)}>
              <option value="all">All periods</option><option value="attention">Needs attention</option><option value="missing">Missing</option><option value="upcoming">Upcoming</option><option value="received">Received</option><option value="skipped">Skipped</option>
            </select>
          </label>
          <div className="series-timeline-window"><Button onClick={() => setWindowOffset((value) => value - 1)}>Earlier periods</Button>
            <Button disabled={windowOffset === 0} onClick={() => setWindowOffset((value) => value + 1)}>Later periods</Button></div>
        </div>
        {periodError ? <p role="alert">Coverage unavailable: {periodError} <Button onClick={() => setPeriodRevision((value) => value + 1)}>Retry coverage</Button></p> : periods === null ? <p role="status">Loading coverage periods…</p> : periods.length === 0 ? <p>No evaluated periods in this window. A series without a schedule is valid.</p> :
          <ol className="series-timeline">{sortedPeriods.map((period, index) => {
            if (!matchesPeriodFilter(period)) {
              if (index > 0 && !matchesPeriodFilter(sortedPeriods[index - 1])) return null;
              let hidden = 1;
              while (index + hidden < sortedPeriods.length && !matchesPeriodFilter(sortedPeriods[index + hidden])) hidden += 1;
              return <li className="series-timeline-gap" key={`gap:${period.id}`}>{hidden} filtered period{hidden === 1 ? '' : 's'} hidden <button type="button" onClick={() => setPeriodFilter('all')}>Show all periods</button></li>;
            }
            const ids = Array.from(new Set([...period.period_document_ids, ...(period.fulfilled_document_id ? [period.fulfilled_document_id] : [])]));
            const primary = period.fulfilled_document_id;
            const potential = period.pending_document_id;
            const comparisonBase = primary ?? ids[0];
            return <li key={period.id}>
              <Link to={`/coverage?occurrence=${encodeURIComponent(period.id)}`}>
                <strong>{period.period_key}</strong><span>{period.schedule_name}</span><span className={`coverage-status ${period.state}`}>{humanize(period.state)}</span><span>{period.period_document_ids.length} associated document{period.period_document_ids.length === 1 ? '' : 's'}</span>
              </Link>
              {ids.map((id) => {
                const document = documents.find((item) => item.id === id);
                return <div className="series-timeline-document" key={id}>
                  <span>{id === period.fulfilled_document_id ? 'Current' : 'Associated'} · {document?.title ?? `Document #${id} unavailable`}</span>
                  {document ? <button type="button" onClick={() => setPreview(document)}>Preview {document.title}</button> : null}
                  {comparisonBase != null && id !== comparisonBase ? <button type="button" onClick={() => setComparison({ current: comparisonBase, other: id, currentLabel: primary == null ? 'Associated' : undefined })}>{primary == null ? 'Compare documents' : 'Compare with current'}</button> : null}
                </div>;
              })}
              {period.pending_document_id != null ? <div className="series-timeline-document">
                <span>Potential · {documents.find((item) => item.id === period.pending_document_id)?.title ?? `Document #${period.pending_document_id}`}. This proposal is not confirmed.</span>
                {documents.find((item) => item.id === period.pending_document_id) ? <button type="button" onClick={() => {
                  const document = documents.find((item) => item.id === period.pending_document_id);
                  if (document) setPreview(document);
                }}>Preview potential document</button> : null}
                {primary != null && potential != null && potential !== primary ? <button type="button" onClick={() => setComparison({ current: primary, other: potential })}>Compare potential with current</button> : null}
              </div> : null}
              {period.confirmed_by_user ? <p className="series-timeline-document">Receipt confirmed by you.</p> : null}
              {period.confirmation_review_required ? <p className="series-timeline-document">Confirmation evidence needs review.</p> : null}
              <Link className="series-period-details" to={`/coverage?occurrence=${encodeURIComponent(period.id)}`}>Period details</Link>
            </li>;
          })}</ol>}
      </section>
      <section id="members-period-review" tabIndex={-1} className="series-member-review" aria-labelledby="members-period-review-heading">
        <h2 id="members-period-review-heading">Members needing period review</h2>
        <p>Only confirmed members of this series are listed. Hints and proposed matches do not confirm a period.</p>
        {assignmentError ? <p role="alert">Assignment history is unavailable: {assignmentError} <Button onClick={() => setPeriodRevision((value) => value + 1)}>Retry assignment history</Button></p>
          : assignments === null ? <p role="status">Loading complete assignment history…</p>
            : <>
              {unknownAssignmentIds.length ? <p role="alert">Assignment status is unknown for {unknownAssignmentIds.length} member{unknownAssignmentIds.length === 1 ? '' : 's'}. Refresh the series before relying on this list.</p> : null}
              {!membersNeedingPeriodReview.length && !unknownAssignmentIds.length ? <p>No members currently need period review.</p> : null}
              {membersNeedingPeriodReview.map((assignment) => {
                const document = documents.find((item) => item.id === assignment.document_id);
                return <article className="series-review-member" key={assignment.document_id}>
                  <div><strong>{document?.title ?? `Document #${assignment.document_id}`}</strong>
                    {!document && !documentsLoading ? <p>Document details are unavailable in this source.</p> : null}
                    {!assignment.confirmed.length ? <p>No confirmed period assignment{hasActivePolicy ? '.' : ' (a schedule is optional).'}</p> : null}
                    {assignment.legacy_period ? <p>Legacy period hint: {assignment.legacy_period.period_key}; not confirmation.</p> : null}
                    {assignment.candidates.map((item, index) => <p key={`candidate:${item.period_key}:${index}`}>
                      Unconfirmed association: {item.period_key} (schedule: {humanize(item.schedule_status)}).
                      {item.occurrence_id ? <> <Link to={`/coverage?occurrence=${encodeURIComponent(item.occurrence_id)}`}>Review period {item.period_key}</Link></> : null}
                    </p>)}
                    {assignment.pending.map((item, index) => <p key={`pending:${item.period_key}:${index}`}>
                      Potential match: {item.period_key} (schedule: {humanize(item.schedule_status)}); not confirmed.
                      {' '}<Link to={`/coverage?occurrence=${encodeURIComponent(item.occurrence_id)}`}>Review period {item.period_key}</Link>
                    </p>)}
                    {assignment.confirmed.filter((item) => item.review_required).map((item, index) => <p key={`confirmed:${item.period_key}:${index}`}>
                      Confirmation for {item.period_key} needs evidence review (schedule: {humanize(item.schedule_status)}).
                      {item.occurrence_id ? <> <Link to={`/coverage?occurrence=${encodeURIComponent(item.occurrence_id)}`}>Review period {item.period_key}</Link></> : null}
                    </p>)}
                  </div>
                  {document ? <Button size="sm" onClick={() => setPreview(document)}>Preview document</Button> : null}
                </article>;
              })}
              {membersNeedingPeriodReview.length ? <p>Use the timeline or Document Coverage to inspect the relevant period before making a decision.</p> : null}
            </>}
        <a href="#series-members" onClick={(event) => {
          event.preventDefault();
          const target = document.getElementById('series-members');
          target?.focus({ preventScroll: true });
          target?.scrollIntoView();
        }}>Manage all series members</a>
      </section>
      {error ? <div className="coverage-inline-error" role="alert">{error}</div> : null}
      {correctionPreview ? (
        <section ref={correctionPreviewRef} tabIndex={-1} className="series-policy-boundary series-correction-preview" aria-label="Membership correction preview">
          <h2>Review membership change</h2>
          <p>{humanize(correctionPreview.correction.operation)} {correctionPreview.correction.document_ids.length} document{correctionPreview.correction.document_ids.length === 1 ? '' : 's'}
            {correctionPreview.target ? ` to ${correctionPreview.target.name}` : correctionPreview.correction.new_series_name ? ` to new series ${correctionPreview.correction.new_series_name}` : ''}.
            {' '}{correctionPreview.source_members.length - correctionPreview.correction.document_ids.length} {correctionPreview.source_members.length - correctionPreview.correction.document_ids.length === 1 ? 'member remains' : 'members remain'} in {correctionPreview.source.name}.</p>
          <ul>{correctionPreview.correction.document_ids.map((id) => <li key={id}>{documents.find((document) => document.id === id)?.title ?? `Document #${id}`}</li>)}</ul>
          {correctionPreview.schedules.length ? <div><p>Monitoring policies stay attached to their current series. Coverage may change when a match is cleared.</p>
            <ul>{correctionPreview.schedules.map((item) => <li key={item.series_id}>{item.name} ({item.status}) — {item.series_id === correctionPreview.source.id ? correctionPreview.source.name : correctionPreview.target?.name}</li>)}</ul>
          </div> : null}
          {correctionPreview.affected_schedule_matches.length ? (
            <div><strong>Resolve each affected schedule match</strong>
              <p>Matches cannot transfer between schedules. Clear each one here; confirm a new match separately in coverage if needed. Other matches remain unchanged.</p>
              {correctionPreview.affected_schedule_matches.map((item) => {
                const key = JSON.stringify([item.series_id, item.period_key, item.document_id]);
                const title = documents.find((document) => document.id === item.document_id)?.title ?? `Document #${item.document_id}`;
                return <label key={key}>{title} · {item.schedule_name} ({item.schedule_status}) · {item.period_key}{item.document_date ? ` · ${item.document_date}` : ''}
                  <select value={resolutions[key] ?? ''} onChange={(event) => setResolutions((current) => ({ ...current, [key]: event.target.value as 'unmatch' }))}>
                    <option value="">Choose a resolution</option>
                    <option value="unmatch">Clear this schedule match</option>
                  </select>
                </label>;
              })}
            </div>
          ) : null}
          {correctionPreview.affected_matches.length ? (
            <div><strong>Resolve legacy member period data</strong>
              <p>This older membership metadata is separate from schedule matches. Choose whether to clear or retain it with the document.</p>
              {correctionPreview.affected_matches.map((item) => {
                const title = documents.find((document) => document.id === item.document_id)?.title ?? `Document #${item.document_id}`;
                const occupied = correctionPreview.target_members.some((member) => member.period_key === item.period_key)
                  || correctionPreview.affected_matches.some((other) => other.document_id !== item.document_id
                    && other.period_key === item.period_key && resolutions[`legacy:${other.document_id}`] === 'move');
                return <label key={item.document_id}>{title} · {item.period_key}{item.document_date ? ` · ${item.document_date}` : ''}
                  <select value={resolutions[`legacy:${item.document_id}`] ?? ''} onChange={(event) => {
                    const value = event.target.value as 'unmatch' | 'move';
                    setResolutions((current) => ({ ...current, [`legacy:${item.document_id}`]: value }));
                  }}>
                    <option value="">Choose a resolution</option>
                    <option value="unmatch">Clear legacy period data</option>
                    {correctionPreview.correction.operation !== 'remove' ? <option value="move" disabled={occupied}>Move legacy period data with the document{occupied ? ' (destination period occupied)' : ''}</option> : null}
                  </select>
                </label>;
              })}
            </div>
          ) : null}
          {!correctionPreview.affected_matches.length && !correctionPreview.affected_schedule_matches.length ? <p>No selected document has a period match. All other matches remain unchanged.</p> : null}
          <div className="series-correction-actions"><Button variant="primary" disabled={busy || !correctionPreview.can_apply || correctionPreview.affected_matches.some((item) => !resolutions[`legacy:${item.document_id}`]) || correctionPreview.affected_schedule_matches.some((item) => !resolutions[JSON.stringify([item.series_id, item.period_key, item.document_id])])} onClick={() => void applyCorrection()}>Apply reviewed change</Button>
            <Button disabled={busy} onClick={() => setCorrectionPreview(null)}>Cancel preview</Button></div>
        </section>
      ) : null}
      <div className="series-editor-grid">
        <section id="series-members" tabIndex={-1}>
          <h2>Documents in series</h2>
          <p>Only confirmed members of this series appear here. Period assignment across all history cannot be determined from the displayed timeline alone.</p>
          <div className="series-member-list">
            {documentsLoading ? <p role="status">Loading document titles and evidence…</p> : null}
            {series.document_ids.length === 0 ? <p>No documents are assigned to this series.</p> : null}
            {memberDocuments.map((document) => (
              <div key={document.id}>
                <SourceDocumentList documents={[document]} selected={selected}
                  onToggle={(id) => setSelected((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])}
                  onPreview={setPreview} />
                <Button size="sm" disabled={busy} onClick={() => void prepareCorrection({ operation: 'remove', document_ids: [document.id] })}><Trash2 /> Preview removal</Button>
              </div>
            ))}
            {!documentsLoading && unavailableIds.map((id) => (
              <div key={id}><p>Document #{id} is unavailable in this source. Refresh or check Paperless.</p>
                <Button size="sm" disabled={busy} onClick={() => void prepareCorrection({ operation: 'remove', document_ids: [id] })}><Trash2 /> Preview removal</Button>
              </div>
            ))}
          </div>
          <section className="series-evidence-picker">
            <h2>Add documents from this source</h2>
            <p>Review titles, dates, tags, account evidence, and previews before adding. Documents already in a reviewed series are excluded.</p>
            <label>Find documents<input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setVisibleLimit(20); }}
              placeholder="Search title, date, type, tag, or account suffix" /></label>
            <p>{matches.length} matching documents · showing {visibleDocuments.length}. {adding.length} selected.</p>
            <SourceDocumentList documents={visibleDocuments} selected={adding}
              onToggle={(id) => setAdding((current) => current.includes(id) ? current.filter((item) => item !== id) : [...current, id])}
              onPreview={setPreview} />
            {visibleDocuments.length < matches.length ? <Button onClick={() => setVisibleLimit((current) => current + 20)}>Show more documents</Button> : null}
            {!documentsLoading && !matches.length ? <p>No unassigned documents match. Change the search or review another series to move its members.</p> : null}
            <Button variant="primary" disabled={busy || documentsLoading || !adding.length}
              onClick={() => void addDocuments()}>Add {adding.length || ''} selected documents</Button>
          </section>
        </section>
        <aside>
          <section>
            <h2><Scissors /> Split selected documents</h2>
            <p>Create a second reviewed series from the selected members.</p>
            <label>New series name<input value={newName} onChange={(event) => setNewName(event.target.value)} /></label>
            <Button variant="primary" disabled={busy || !newName.trim() || selected.length === 0} onClick={() => void prepareCorrection({ operation: 'split', document_ids: selected, new_series_name: newName.trim() })}>Preview split of {selected.length || ''} document{selected.length === 1 ? '' : 's'}</Button>
          </section>
          <section>
            <h2><Merge /> Merge membership</h2>
            <p>Move selected or all members to another series from this source. The original series and its monitoring policy remain.</p>
            <label>Target series<select value={targetId} onChange={(event) => setTargetId(event.target.value)}><option value="">Choose a series</option>{otherSeries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
            <Button disabled={busy || !targetId || !selected.length} onClick={() => void prepareCorrection({ operation: 'move', document_ids: selected, target_series_id: targetId })}>Preview move of selected documents</Button>
            <Button disabled={busy || !targetId || !series.document_ids.length} onClick={() => void prepareCorrection({ operation: 'merge', document_ids: series.document_ids, target_series_id: targetId })}>Preview merge into target</Button>
          </section>
        </aside>
      </div>
      {toast ? <Toast message={toast} tone="success" onDismiss={() => setToast(null)} /> : null}
      {preview ? <SourceDocumentInspector document={preview} documents={documents}
        onChange={setPreview} onClose={() => setPreview(null)} /> : null}
      {comparison ? <DocumentComparisonDialog documentId={comparison.current} otherId={comparison.other} currentLabel={comparison.currentLabel} onClose={() => setComparison(null)} /> : null}
    </main>
  );
}
