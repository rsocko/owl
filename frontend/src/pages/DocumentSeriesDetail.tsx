import { ArrowLeft, Merge, Scissors, Trash2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useParams } from 'react-router-dom';
import { Button, Toast } from '../components/ui';
import { SourceDocumentInspector, SourceDocumentList } from '../components/SourceDocumentEvidence';
import SeriesTitlePreview from '../components/SeriesTitlePreview';
import { endpoints } from '../lib/api';
import { humanize, type CoveragePeriodReview, type DocumentExpectation, type DocumentSeries, type SourceDocument } from '../lib/documentSources';
import '../styles/document-coverage.css';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The series membership change could not be saved.';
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
  expectations: { id: string; series_id: string; name: string; status: string }[];
  affected_matches: { document_id: number; document_date: string | null; period_key: string }[];
  affected_schedule_matches: { expectation_id: string; expectation_name: string; expectation_status: string; document_id: number; document_date: string | null; period_key: string }[];
  can_apply: boolean;
};

export default function DocumentSeriesDetail() {
  const { seriesId = '' } = useParams();
  const { search: locationSearch } = useLocation();
  const titleSchedule = new URLSearchParams(locationSearch).get('titleSchedule');
  const [series, setSeries] = useState<DocumentSeries | null>(null);
  const [allSeries, setAllSeries] = useState<DocumentSeries[]>([]);
  const [expectations, setExpectations] = useState<DocumentExpectation[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [newName, setNewName] = useState('');
  const [targetId, setTargetId] = useState('');
  const [documents, setDocuments] = useState<SourceDocument[]>([]);
  const [adding, setAdding] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(20);
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const [correctionPreview, setCorrectionPreview] = useState<CorrectionPreview | null>(null);
  const correctionPreviewRef = useRef<HTMLElement>(null);
  const titleReviewRef = useRef<HTMLElement>(null);
  const [offerTitleReview, setOfferTitleReview] = useState(false);
  const [resolutions, setResolutions] = useState<Record<string, 'unmatch' | 'move'>>({});
  const [documentsLoading, setDocumentsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [periods, setPeriods] = useState<CoveragePeriodReview[] | null>(null);
  const [periodError, setPeriodError] = useState<string | null>(null);
  const [periodRevision, setPeriodRevision] = useState(0);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [seriesResponse, expectationResponse] = await Promise.all([
        endpoints.documentSources.series(),
        endpoints.documentSources.expectations(),
      ]) as [DocumentSeries[], DocumentExpectation[]];
      setAllSeries(seriesResponse);
      const current = seriesResponse.find((item) => item.id === seriesId) ?? null;
      setSeries(current);
      setExpectations(expectationResponse);
      if (current) {
        setDocumentsLoading(true);
        const evidence = await endpoints.documentSources.documents(current.source_correspondent_id) as SourceDocument[];
        setDocuments(evidence);
      } else {
        setError('This reviewed series no longer exists. Return to Document Sources and refresh.');
      }
    } catch (requestError) {
      setError(message(requestError));
    } finally {
      setDocumentsLoading(false);
    }
  }, [seriesId]);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (series && titleSchedule) {
      titleReviewRef.current?.scrollIntoView?.({ block: 'start' });
      titleReviewRef.current?.focus();
    }
  }, [series, titleSchedule]);
  useEffect(() => { setOfferTitleReview(false); }, [seriesId]);
  useEffect(() => { if (correctionPreview) correctionPreviewRef.current?.focus(); }, [correctionPreview]);
  useEffect(() => {
    let active = true;
    const now = new Date();
    const today = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
    const start = `${now.getFullYear() - 1}-${String(now.getMonth() + 1).padStart(2, '0')}-01`;
    setPeriods(null);
    setPeriodError(null);
    void endpoints.coverage.seriesPeriods(seriesId, today, start, today).then((result) => {
      if (active) setPeriods(result);
    }).catch((reason: unknown) => {
      if (active) setPeriodError(reason instanceof Error ? reason.message : 'Coverage periods could not be loaded.');
    });
    return () => { active = false; };
  }, [seriesId, periodRevision]);

  const attached = useMemo(() => expectations.filter((item) => item.series_id === seriesId), [expectations, seriesId]);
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

  const addDocuments = async () => {
    if (!adding.length) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await endpoints.documentSources.addSeriesMembers(seriesId, adding);
      setAdding([]);
      setOfferTitleReview(true);
      setToast(`Selected documents added. ${updated?.title_addition?.message ?? 'Titles were not changed.'}`);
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
          document_id: item.document_id, expectation_id: item.expectation_id,
          period_key: item.period_key, action: resolutions[JSON.stringify([item.expectation_id, item.period_key, item.document_id])],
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
      <Link to="/coverage" className="coverage-text-link"><ArrowLeft /> Back to Document Coverage</Link>
      <header>
        <div><h1>{series.name}</h1><p>{humanize(series.kind)} series · membership revision {series.membership_revision}</p></div>
        <Link className="coverage-primary-link" to={`/coverage/series/${series.id}/settings`}>Series settings</Link>
      </header>
      <section className="series-policy-boundary">
        <strong>Membership and policy are separate</strong>
        <p>Preview membership changes before applying them. Period assignments and monitoring policy are separate from membership.</p>
        <span>{attached.length ? `${attached.length} expectation${attached.length === 1 ? '' : 's'} reference this series` : 'No expectation currently references this series'}</span>
      </section>
      <section ref={titleReviewRef} tabIndex={-1} className="series-policy-boundary" aria-label="Document title conventions">
        <h2>Document titles</h2>
        <p>Title conventions belong to individual confirmed schedules. Saving a convention does not rename existing documents.</p>
        {titleSchedule && !attached.some((schedule) => schedule.id === titleSchedule && schedule.status === 'confirmed' && schedule.expectation_mode !== 'not_expected' && schedule.title_convention) &&
          <p role="alert">This title convention is no longer available. Refresh Needs Review.</p>}
        {attached.filter((schedule) => schedule.status === 'confirmed' && schedule.expectation_mode !== 'not_expected' && schedule.title_convention).length > 1 &&
          <p role="alert">Multiple schedules have title conventions. Resolve the conflict in <Link to={`/coverage/series/${encodeURIComponent(series.id)}/settings`}>Series settings</Link> before applying titles.</p>}
        {attached.filter((schedule) => schedule.status === 'confirmed' && schedule.expectation_mode !== 'not_expected' && schedule.title_convention).map((schedule) =>
          <SeriesTitlePreview key={`${schedule.id}:${schedule.updated_at}:${schedule.title_convention?.template}:${series.membership_revision}`}
            schedule={schedule} documents={documents} memberCount={series.document_ids.length} onPreview={setPreview} autoOpen={titleSchedule === schedule.id} />)}
        {!attached.some((schedule) => schedule.status === 'confirmed' && schedule.expectation_mode !== 'not_expected' && schedule.title_convention) ?
          <p>No confirmed schedule has a title convention. Review Series settings to configure one.</p> : null}
      </section>
      <section className="series-coverage-periods" aria-label="Series coverage periods">
        <h2>Coverage periods</h2>
        <p>Past year through today. Open a period to inspect its evidence; series membership does not confirm coverage.</p>
        <Link to={`/document-views?correspondent=${series.source_correspondent_id}&series=${encodeURIComponent(series.id)}`}>View all documents in this series</Link>
        {periodError ? <p role="alert">Coverage unavailable: {periodError} <Button onClick={() => setPeriodRevision((value) => value + 1)}>Retry coverage</Button></p> : periods === null ? <p role="status">Loading coverage periods…</p> : periods.length === 0 ? <p>No evaluated periods in this window. Check the series schedule or monitoring settings.</p> :
          <ul>{[...periods].sort((a, b) => b.due_start.localeCompare(a.due_start) || a.expectation_name.localeCompare(b.expectation_name)).map((period) =>
            <li key={period.id}><Link to={`/coverage?occurrence=${encodeURIComponent(period.id)}`}>
              <strong>{period.period_key}</strong><span>{period.expectation_name}</span><span>{humanize(period.state)}</span><span>{period.period_document_ids.length} associated document{period.period_document_ids.length === 1 ? '' : 's'}</span>
            </Link></li>)}</ul>}
      </section>
      {error ? <div className="coverage-inline-error" role="alert">{error}</div> : null}
      {correctionPreview ? (
        <section ref={correctionPreviewRef} tabIndex={-1} className="series-policy-boundary series-correction-preview" aria-label="Membership correction preview">
          <h2>Review membership change</h2>
          <p>{humanize(correctionPreview.correction.operation)} {correctionPreview.correction.document_ids.length} document{correctionPreview.correction.document_ids.length === 1 ? '' : 's'}
            {correctionPreview.target ? ` to ${correctionPreview.target.name}` : correctionPreview.correction.new_series_name ? ` to new series ${correctionPreview.correction.new_series_name}` : ''}.
            {' '}{correctionPreview.source_members.length - correctionPreview.correction.document_ids.length} {correctionPreview.source_members.length - correctionPreview.correction.document_ids.length === 1 ? 'member remains' : 'members remain'} in {correctionPreview.source.name}.</p>
          <ul>{correctionPreview.correction.document_ids.map((id) => <li key={id}>{documents.find((document) => document.id === id)?.title ?? `Document #${id}`}</li>)}</ul>
          {correctionPreview.expectations.length ? <div><p>Monitoring policies stay attached to their current series. Coverage may change when a match is cleared.</p>
            <ul>{correctionPreview.expectations.map((item) => <li key={item.id}>{item.name} ({item.status}) — {item.series_id === correctionPreview.source.id ? correctionPreview.source.name : correctionPreview.target?.name}</li>)}</ul>
          </div> : null}
          {correctionPreview.affected_schedule_matches.length ? (
            <div><strong>Resolve each affected schedule match</strong>
              <p>Matches cannot transfer between schedules. Clear each one here; confirm a new match separately in coverage if needed. Other matches remain unchanged.</p>
              {correctionPreview.affected_schedule_matches.map((item) => {
                const key = JSON.stringify([item.expectation_id, item.period_key, item.document_id]);
                const title = documents.find((document) => document.id === item.document_id)?.title ?? `Document #${item.document_id}`;
                return <label key={key}>{title} · {item.expectation_name} ({item.expectation_status}) · {item.period_key}{item.document_date ? ` · ${item.document_date}` : ''}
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
          <div className="series-correction-actions"><Button variant="primary" disabled={busy || !correctionPreview.can_apply || correctionPreview.affected_matches.some((item) => !resolutions[`legacy:${item.document_id}`]) || correctionPreview.affected_schedule_matches.some((item) => !resolutions[JSON.stringify([item.expectation_id, item.period_key, item.document_id])])} onClick={() => void applyCorrection()}>Apply reviewed change</Button>
            <Button disabled={busy} onClick={() => setCorrectionPreview(null)}>Cancel preview</Button></div>
        </section>
      ) : null}
      <div className="series-editor-grid">
        <section>
          <h2>Documents in series</h2>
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
            {offerTitleReview ? <p role="status">
              <button type="button" className="coverage-text-link" onClick={() => {
                titleReviewRef.current?.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
                titleReviewRef.current?.focus();
              }}>Review titles in this series</button>
            </p> : null}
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
    </main>
  );
}
