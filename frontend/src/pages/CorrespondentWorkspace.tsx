import { CalendarDays } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { SourceDocumentInspector, SourceDocumentList } from '../components/SourceDocumentEvidence';
import CorrespondentAnalysis from '../components/CorrespondentAnalysis';
import CorrespondentLifecycle from '../components/CorrespondentLifecycle';
import CorrespondentActivity from '../components/CorrespondentActivity';
import UnassignedDocuments from '../components/UnassignedDocuments';
import CorrespondentSettings, { CorrespondentIcon } from '../components/CorrespondentSettings';
import { Button } from '../components/ui';
import { endpoints } from '../lib/api';
import { formatDate, humanize, type CorrespondentActivity as Activity, type CoverageOccurrence, type DocumentExpectation, type DocumentSeries, type DocumentSource, type ExternalSignal, type SourceDocument } from '../lib/documentSources';
import { isActionable, isActiveSchedule, needsScheduleReview, scheduleLink, scheduleMonitoringEligible, seriesHealth, useCorrespondentData } from '../lib/correspondentWorkspace';
import { Status } from './Correspondents';
import '../styles/correspondents.css';

function occurrenceLink(item: CoverageOccurrence) {
  return `/coverage?occurrence=${encodeURIComponent(item.id)}`;
}

function SeriesBlock({ source, series, policies, occurrences, coverageError, documents, activity, onPreview }: {
  source: DocumentSource;
  series: DocumentSeries;
  policies: DocumentExpectation[];
  occurrences: CoverageOccurrence[];
  coverageError: string | null;
  documents: SourceDocument[];
  activity: Activity | null;
  onPreview: (document: SourceDocument) => void;
}) {
  const issues = occurrences.filter(isActionable);
  const latest = documents.find((document) => series.document_ids.includes(document.id));
  const paymentEvidence = [
    { label: 'Possible payment (unconfirmed)', payment: activity?.possible_payment },
    { label: 'Recorded payment match', payment: activity?.recorded_payment },
  ].filter((item) => item.payment && series.document_ids.includes(item.payment.document_id));
  return <article className="correspondent-series-block">
    <div className="correspondent-series-heading">
      <div><h3><Link to={`/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</Link></h3><p>{humanize(series.kind)} · {series.document_ids.length} reviewed members{series.discriminator ? ` · ${series.discriminator}` : ''}</p></div>
      <Link to={`/coverage/series/${encodeURIComponent(series.id)}`}>View series</Link>
    </div>
    <Link to={`/document-views?correspondent=${series.source_correspondent_id}&series=${encodeURIComponent(series.id)}`}>View all documents in this series</Link>
    <div className="correspondents-series-health">{seriesHealth(source, policies, occurrences, coverageError).map((label) => <span key={label.text} className={`correspondents-status ${label.tone}`}>{label.text}</span>)}</div>
    {latest ? <p>Latest by document date: <button type="button" className="activity-document-link" onClick={() => onPreview(latest)}>{formatDate(latest.created)} · {latest.title}</button></p> : null}
    {paymentEvidence.map(({ label, payment }) => payment ? <p key={label}>{label} · document #{payment.document_id} · observed {formatDate(payment.observed_at)} {payment.action_id ? <Link to={`/actions/${payment.action_id}`}>Review action</Link> : documents.some((document) => document.id === payment.document_id) ? <button type="button" className="activity-document-link" onClick={() => { const document = documents.find((item) => item.id === payment.document_id); if (document) onPreview(document); }}>View document</button> : null}</p> : null)}
    <details><summary>Schedules and coverage</summary>
    {policies.length ? <ul className="correspondent-schedules">{policies.map((policy) => <li key={policy.id}>
      <div><strong>{policy.name}</strong><span>{humanize(policy.status)} · {policy.cadence ? humanize(policy.cadence.frequency) : humanize(policy.expectation_mode)} · {policy.monitoring_mode === 'none' ? 'Monitoring off' : `${humanize(policy.monitoring_mode)} monitoring`}</span></div>
      <Link to={scheduleLink(series.source_correspondent_id, policy)}>Review schedule</Link>
    </li>)}</ul> : <p>No schedule configured. <Link to={`/coverage/series/${encodeURIComponent(series.id)}/settings`}>Configure schedule</Link></p>}
    {coverageError ? <p>Coverage unavailable.</p> : issues.length ? <ul className="correspondent-issues">{issues.map((item) => <li key={item.id}>
      <span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span>
      <span>{item.expectation_name} · {item.period_key}</span><Link to={occurrenceLink(item)}>Inspect</Link>
    </li>)}</ul> : <p>{occurrences.length ? 'No actionable coverage shown in the current evaluation.' : 'No evaluated periods returned for this series.'}</p>}
    {!coverageError && occurrences.length ? <div className="series-periods">
      <h4>Evaluated periods</h4>
      <p>Past 12 months. Open a period to review evidence and confirm coverage; membership alone does not fulfill it.</p>
      {policies.map((policy) => {
        const periods = occurrences.filter((item) => item.expectation_id === policy.id).sort((a, b) => a.due_start.localeCompare(b.due_start) || a.id.localeCompare(b.id));
        return periods.length ? <div className="timeline-schedule" key={policy.id}><h5>{policy.name}</h5>
          <ol>{periods.map((item) => <li key={item.id}><Link to={occurrenceLink(item)}><strong>{item.period_key}</strong><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span>{item.pending_document_id != null ? <small>Proposed #{item.pending_document_id}</small> : null}</Link></li>)}</ol>
        </div> : null;
      })}
    </div> : null}
    </details>
  </article>;
}

function documentDateRange(documents: SourceDocument[]) {
  const dates = documents.map((document) => document.created?.slice(0, 7))
    .filter((value): value is string => Boolean(value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value))).sort();
  if (!dates.length) return null;
  const month = (value: string) => {
    const [year, part] = value.split('-').map(Number);
    return new Intl.DateTimeFormat(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(year, part - 1)));
  };
  return dates[0] === dates[dates.length - 1] ? month(dates[0]) : `${month(dates[0])} – ${month(dates[dates.length - 1])}`;
}

export default function CorrespondentWorkspace() {
  const { correspondentId } = useParams();
  const sourceId = Number(correspondentId);
  const { data, error, coverageError, loading, retry, replaceSource } = useCorrespondentData();
  const [documents, setDocuments] = useState<SourceDocument[]>([]);
  const [documentsSourceId, setDocumentsSourceId] = useState<number | null>(null);
  const [documentsLoading, setDocumentsLoading] = useState(true);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [documentRevision, setDocumentRevision] = useState(0);
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const [view, setView] = useState<'series' | 'timeline' | 'documents'>('series');
  const [search, setSearch] = useState('');
  const [analysisMessage, setAnalysisMessage] = useState<string | null>(null);
  const [unassignedOpen, setUnassignedOpen] = useState(false);
  const [lifecycleMessage, setLifecycleMessage] = useState<string | null>(null);
  const [activityState, setActivityState] = useState<{ sourceId: number; activity: Activity | null } | null>(null);
  const [signalsState, setSignalsState] = useState<{ sourceId: number; signals: ExternalSignal[] | null; error: string | null } | null>(null);
  const [signalsRevision, setSignalsRevision] = useState(0);
  const analysisRef = useRef<HTMLDetailsElement>(null);
  const source = data?.sources.find((item) => item.correspondent_id === sourceId);
  const loadedSourceId = source?.correspondent_id;

  useEffect(() => {
    if (!loadedSourceId) return undefined;
    let active = true;
    setDocuments([]);
    setPreview(null);
    setUnassignedOpen(false);
    setDocumentsLoading(true);
    setDocumentsError(null);
    void endpoints.documentSources.documents(loadedSourceId).then((response) => {
      if (active) {
        setDocuments(response as SourceDocument[]);
        setDocumentsSourceId(loadedSourceId);
      }
    }).catch((reason: unknown) => {
      if (active) {
        setDocumentsSourceId(loadedSourceId);
        setDocumentsError(reason instanceof Error ? reason.message : 'Documents could not be loaded.');
      }
    }).finally(() => { if (active) setDocumentsLoading(false); });
    return () => { active = false; };
  }, [loadedSourceId, documentRevision]);

  useEffect(() => {
    if (!loadedSourceId) return undefined;
    let active = true;
    setSignalsState({ sourceId: loadedSourceId, signals: null, error: null });
    void endpoints.documentSources.externalSignals(false).then((response) => {
      if (active) setSignalsState({ sourceId: loadedSourceId, signals: (response as ExternalSignal[]).filter((signal) => signal.relationship?.source_correspondent_id === loadedSourceId), error: null });
    }).catch((reason: unknown) => {
      if (active) setSignalsState({ sourceId: loadedSourceId, signals: null, error: reason instanceof Error ? reason.message : 'Relationships could not be loaded.' });
    });
    return () => { active = false; };
  }, [loadedSourceId, signalsRevision]);

  const orderedDocuments = useMemo(() => [...documents].sort((a, b) => (b.created ?? '').localeCompare(a.created ?? '') || b.id - a.id), [documents]);
  const visibleDocuments = orderedDocuments.filter((document) => [document.title, String(document.id), document.document_type ?? '', document.account_identifier_display ?? ''].some((value) => value.toLowerCase().includes(search.trim().toLowerCase())));
  const series = data?.series.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const policies = data?.expectations.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const occurrences = data?.occurrences.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const standalone = policies.filter((policy) => !policy.series_id || !series.some((item) => item.id === policy.series_id));
  const actionItems = occurrences.filter(isActionable);
  const reviewSchedules = policies.filter((policy) => needsScheduleReview(policy, series));
  const unscheduledSeries = series.filter((item) => !policies.some((policy) => policy.series_id === item.id && isActiveSchedule(policy)));
  const monitoredSeries = source ? series.filter((item) => policies.some((policy) => policy.series_id === item.id && scheduleMonitoringEligible(source, policy))).length : 0;
  const currentDocuments = documentsSourceId === sourceId ? orderedDocuments : [];
  const dateRange = documentDateRange(currentDocuments);
  const possiblePayment = activityState?.sourceId === sourceId ? activityState.activity?.possible_payment : null;
  const possiblePaymentDocument = currentDocuments.find((document) => document.id === possiblePayment?.document_id);
  const currentSignals = signalsState?.sourceId === sourceId ? signalsState : null;
  const attentionCount = (source?.review_state === 'needs_review' ? 1 : 0) + reviewSchedules.length + unscheduledSeries.length + actionItems.length + (possiblePayment ? 1 : 0);

  return <div className="correspondents-page correspondent-detail">
    <Link to="/correspondents-home">Back to correspondents</Link>
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} />
    {!loading && !error && data && !source ? <p role="alert" className="correspondents-notice">This correspondent was not found. Return to the directory or sync Paperless in source review.</p> : null}
    {!loading && !error && source ? <>
      <header className="correspondents-header correspondent-detail-header">
        <div><h1 className="correspondent-title"><CorrespondentIcon value={source.icon} /> {source.current_name}</h1><p>{source.review_state === 'needs_review' ? 'Correspondent review needed' : humanize(source.disposition ?? 'Reviewed')} · Paperless #{source.correspondent_id} · {monitoredSeries} of {series.length} series monitored · <a href="#correspondent-settings">Settings</a></p></div>
        <div className="correspondents-links"><Link to={`/sources/${sourceId}/series/new`}>Set up a series</Link><Button variant="primary" onClick={() => { if (analysisRef.current) { analysisRef.current.open = true; analysisRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'start' }); } }}>Analyze documents</Button></div>
      </header>
      <nav className="correspondent-overview" aria-label="Correspondent overview">
        <Link to={`/document-views?correspondent=${sourceId}`}><strong>{documentsLoading || documentsSourceId !== sourceId ? '—' : documentsError ? 'Unavailable' : currentDocuments.length}</strong><span>Documents</span>{dateRange && !documentsError ? <small><CalendarDays size={14} aria-hidden="true" /> {dateRange}</small> : null}</Link>
        <a href="#correspondent-series" onClick={() => setView('series')}><strong>{series.length}</strong><span>Reviewed series</span></a>
        <a href="#correspondent-attention"><strong>{attentionCount}</strong><span>Needs attention</span>{coverageError ? <small>Coverage unavailable</small> : null}</a>
        <a href="#correspondent-relationships"><strong>{currentSignals?.signals ? currentSignals.signals.length : '—'}</strong><span>Tyrion relationships</span><small>{currentSignals?.error ? 'Unavailable' : currentSignals?.signals ? 'Associated signals' : 'Loading…'}</small></a>
      </nav>
      <section className="correspondent-attention" aria-label="Items needing attention" id="correspondent-attention">
        <h2>Needs attention</h2>
        {source.review_state === 'needs_review' ? <div className="correspondent-attention-line"><span>Correspondent review · {source.reopen_reasons.length ? source.reopen_reasons.map(humanize).join(', ') : 'Manual review'}</span><Link to={`/sources/${sourceId}`}>Review source</Link></div> : null}
        {reviewSchedules.map((policy) => <div className="correspondent-attention-line" key={`schedule:${policy.id}`}><span><span className="correspondents-status review">Review schedule</span> {series.find((item) => item.id === policy.series_id)?.name ?? (policy.series_id ? 'Linked series unavailable' : 'No reviewed series')} · {policy.name} · {policy.schedule_review_required ? 'Needs schedule review' : policy.status === 'suggested' ? 'Suggested schedule' : 'Needs reviewed series'}</span><Link to={policy.series_id && !series.some((item) => item.id === policy.series_id) ? `/sources/${sourceId}` : scheduleLink(sourceId, policy)}>Review {policy.name}</Link></div>)}
        {unscheduledSeries.map((item) => <div className="correspondent-attention-line" key={`series:${item.id}`}><span><span className="correspondents-status review">No active schedule</span> {item.name}</span><Link to={`/coverage/series/${encodeURIComponent(item.id)}/settings`}>{policies.some((policy) => policy.series_id === item.id) ? 'Review schedules for' : 'Configure'} {item.name}</Link></div>)}
        {actionItems.map((item) => {
          const policy = policies.find((candidate) => candidate.id === item.expectation_id);
          const linked = series.find((candidate) => candidate.id === policy?.series_id);
          const proposedDocument = currentDocuments.find((document) => document.id === item.pending_document_id);
          return <div key={item.id}><div className="correspondent-attention-line"><span><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span> {linked ? `${linked.name} · ` : ''}{item.expectation_name} · {item.period_key}{item.pending_document_id != null ? ` · Pending proposal: Paperless #${item.pending_document_id}` : ''}</span><Link to={occurrenceLink(item)}>Inspect {item.expectation_name} · {item.period_key}</Link></div>
            {proposedDocument ? <SourceDocumentList documents={[proposedDocument]} onPreview={setPreview} getStatus={() => 'Proposed evidence · not confirmed for this period'} /> : null}
          </div>;
        })}
        {possiblePayment ? <div className="correspondent-attention-line"><span><span className="correspondents-status review">Possible payment</span> Unconfirmed · document #{possiblePayment.document_id} · observed {formatDate(possiblePayment.observed_at)}</span><span>{possiblePayment.action_id ? <Link to={`/actions/${possiblePayment.action_id}`}>Review payment action</Link> : possiblePaymentDocument ? <button className="activity-document-link" type="button" onClick={() => setPreview(possiblePaymentDocument)}>Review document</button> : 'Document unavailable'}</span></div> : null}
        {possiblePaymentDocument ? <SourceDocumentList documents={[possiblePaymentDocument]} onPreview={setPreview} getStatus={() => 'Possible payment · unconfirmed'} /> : null}
        {!coverageError && !actionItems.length && !reviewSchedules.length && !unscheduledSeries.length && source.review_state !== 'needs_review' && !possiblePayment ? <p>No actionable coverage or correspondent review shown. Other activity may exist.</p> : null}
        <p>Period proposals returned by Coverage appear here; other suggested matches and overlaps are not included. Use source review for suggestions and Coverage to inspect evidence. Membership does not fulfill a period.</p>
      </section>
      <section className="correspondent-recent" aria-label="Recent documents">
        <div className="correspondent-recent-heading"><div><h2>Recent documents</h2><p>Browse and preview by document date.</p></div><Link to={`/document-views?correspondent=${sourceId}`}>View all documents</Link></div>
        {documentsLoading || documentsSourceId !== sourceId ? <p role="status">Loading recent documents…</p> : documentsError ? <p role="alert">Documents unavailable: {documentsError} <Button onClick={() => setDocumentRevision((value) => value + 1)}>Retry documents</Button></p> : currentDocuments.length ? <SourceDocumentList documents={currentDocuments.slice(0, 3)} onPreview={setPreview} /> : <p>No documents returned.</p>}
      </section>
      <details className="correspondent-analysis" onToggle={(event) => setUnassignedOpen(event.currentTarget.open)}>
        <summary><strong>Documents not assigned to a series</strong> <span>Review, assign, or undo not recurring</span></summary>
        {unassignedOpen ? documentsLoading || documentsSourceId !== sourceId ? <p role="status">Loading documents…</p> : documentsError ? <p>Documents are unavailable; retry in Recent documents.</p> :
          <UnassignedDocuments key={sourceId} correspondentId={sourceId} documents={currentDocuments} series={series} onPreview={setPreview}
            onChanged={(saved) => { setUnassignedOpen(false); setAnalysisMessage(saved ? 'Documents assigned to the series. Review coverage separately; membership does not confirm a period.' : null); retry(); }} /> : null}
      </details>
      <details ref={analysisRef} className="correspondent-analysis">
        <summary><strong>Analyze documents</strong> <span>Evidence-based or optional AI analysis</span></summary>
        <p>Every suggestion requires review. <Link to={`/sources/${sourceId}`}>Open existing source review</Link></p>
        {documentsLoading ? <p role="status">Loading documents for analysis…</p> : documentsError ? <p>Documents are unavailable; retry in Recent documents.</p> :
          <CorrespondentAnalysis key={sourceId} correspondentId={sourceId} documents={orderedDocuments} series={series} onPreview={setPreview}
            onSaved={(message) => { setAnalysisMessage(message); retry(); }} />}
      </details>
      {analysisMessage ? <p className="correspondents-notice" role="status">{analysisMessage}</p> : null}
      <div className="correspondent-tabs" role="group" aria-label="Correspondent workspace">
        {(['series', 'timeline', 'documents'] as const).map((tab) => <button key={tab} type="button" aria-pressed={view === tab} onClick={() => setView(tab)}>{tab === 'documents' ? 'All documents' : humanize(tab)}</button>)}
      </div>
      {view === 'series' ? <section aria-label="Series" id="correspondent-series">
        {series.length ? series.map((item) => {
          const itemPolicies = policies.filter((policy) => policy.series_id === item.id);
          return <SeriesBlock key={item.id} source={source} series={item} policies={itemPolicies} coverageError={coverageError} documents={currentDocuments} activity={activityState?.sourceId === sourceId ? activityState.activity : null} onPreview={setPreview} occurrences={occurrences.filter((occurrence) => itemPolicies.some((policy) => policy.id === occurrence.expectation_id))} />;
        }) : <p className="correspondents-empty">No reviewed series yet. Use source review to analyze evidence or set up a schedule.</p>}
        {standalone.length ? <section className="correspondents-group"><h2>Series needing review</h2>{standalone.map((policy) => <article className="correspondents-row" key={policy.id}><div><strong>{policy.name}</strong><p>{policy.series_id ? 'Linked series unavailable' : 'Schedule without a reviewed series'} · {humanize(policy.status)}</p></div><Link to={policy.series_id ? `/sources/${sourceId}` : scheduleLink(sourceId, policy)}>Review schedule</Link></article>)}</section> : null}
      </section> : null}
      {view === 'timeline' ? <section className="correspondent-timeline" aria-label="Coverage timeline">
        <h2>Coverage timeline</h2><p>Only evaluated periods are shown for the past 12 months. A missing cell is not a missing-document finding; membership and period fulfillment are separate.</p>
        {coverageError ? <p>Coverage timeline unavailable.</p> : policies.length ? policies.map((policy) => {
          const periods = occurrences.filter((item) => item.expectation_id === policy.id).sort((a, b) => a.due_start.localeCompare(b.due_start) || a.id.localeCompare(b.id));
          const linked = series.find((item) => item.id === policy.series_id);
          return <section className="timeline-schedule" key={policy.id}><h3>{linked?.name ?? 'No reviewed series'} · {policy.name}</h3>
            <p>{policy.cadence ? humanize(policy.cadence.frequency) : humanize(policy.expectation_mode)} · {humanize(policy.status)}</p>
            {periods.length ? <ol>{periods.map((item) => <li key={item.id}><Link to={occurrenceLink(item)}><strong>{item.period_key}</strong><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span><small>{formatDate(item.due_end)}</small></Link></li>)}</ol> : <p>No evaluated periods returned for this schedule.</p>}
          </section>;
        }) : <p>No schedules available for a coverage timeline.</p>}
      </section> : null}
      {view === 'documents' ? <section className="correspondent-documents" aria-label="All documents">
        <h2>All documents</h2><p>These are Paperless documents, not necessarily reviewed series members.</p>
        <label>Find documents<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Title, ID, type or account" /></label>
        {documentsLoading ? <p role="status">Loading documents…</p> : documentsError ? <p>Documents are unavailable; retry in Recent documents.</p> : visibleDocuments.length ? <SourceDocumentList documents={visibleDocuments} onPreview={setPreview} /> : <p>No documents match.</p>}
      </section> : null}
      <section className="correspondent-activity" aria-label="Latest activity">
        <CorrespondentActivity key={sourceId} correspondentId={sourceId} sourceEvidenceAt={source.last_evidence_at}
          documents={currentDocuments} onPreview={setPreview}
          onActivity={(activity) => setActivityState({ sourceId, activity })} />
      </section>
      <section className="correspondent-activity" aria-label="Tyrion relationships" id="correspondent-relationships">
        <h2>Tyrion relationships</h2>
        {currentSignals?.error ? <p role="alert">Relationships unavailable: {currentSignals.error} <Button onClick={() => setSignalsRevision((value) => value + 1)}>Retry relationships</Button></p> : !currentSignals?.signals ? <p role="status">Loading associated relationships…</p> : currentSignals.signals.length ? <ul>
          {currentSignals.signals.map((signal) => <li key={signal.id}>{signal.relationship?.safe_label || signal.display_hint} · {signal.kind === 'accountStatementCandidate' ? 'Account' : 'Obligation'} · {humanize(signal.relationship?.resolution ?? 'unresolved')} · {signal.active ? 'Active evidence' : 'Inactive evidence'}{signal.relationship?.expectation_ids.length ? ` · ${signal.relationship.expectation_ids.length} linked schedules` : ' · Correspondent context'}</li>)}
        </ul> : <p>No associated Tyrion account or obligation was returned for this correspondent.</p>}
        <p>Relationship records are context, not payment confirmation. <Link to={`/sources/${sourceId}`}>Review this correspondent's relationships</Link> · <Link to="/tyrion-relationships">Browse all Tyrion signals</Link></p>
      </section>
      <section id="correspondent-settings" aria-label="Correspondent settings">
        <CorrespondentSettings key={`settings:${source.correspondent_id}`} source={source} onSaved={replaceSource} onReload={retry} />
        {lifecycleMessage ? <p role="status" className="correspondents-notice">{lifecycleMessage}</p> : null}
        <CorrespondentLifecycle key={`lifecycle:${source.correspondent_id}`} source={source} onChanged={(updated, message) => { replaceSource(updated); setLifecycleMessage(message); retry(); }} />
      </section>
      <p className="correspondent-context-links"><Link to="/tyrion-relationships">Tyrion relationships</Link> · <Link to={`/sources/${sourceId}`}>Open source review</Link></p>
      {preview ? <SourceDocumentInspector document={preview} documents={orderedDocuments.some((document) => document.id === preview.id) ? orderedDocuments : [...orderedDocuments, preview]} onChange={setPreview} onClose={() => setPreview(null)} /> : null}
    </> : null}
  </div>;
}
