import { ArrowRight, CalendarDays, Landmark, ReceiptText, Settings2 } from 'lucide-react';
import { useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { SourceDocumentInspector, SourceDocumentList } from '../components/SourceDocumentEvidence';
import CorrespondentAnalysis from '../components/CorrespondentAnalysis';
import CorrespondentLifecycle from '../components/CorrespondentLifecycle';
import CorrespondentActivity from '../components/CorrespondentActivity';
import UnassignedDocuments from '../components/UnassignedDocuments';
import CorrespondentSettings, { CorrespondentIcon } from '../components/CorrespondentSettings';
import CorrespondentPayeeSuggestions from '../components/CorrespondentPayeeSuggestions';
import CorrespondentAttentionList, { type AttentionItem } from '../components/CorrespondentAttentionList';
import AsyncKpiValue from '../components/AsyncKpiValue';
import { Button } from '../components/ui';
import { endpoints } from '../lib/api';
import { formatDate, humanize, matchingAlgorithms, type CorrespondentActivity as Activity, type CoverageOccurrence, type DocumentExpectation, type DocumentSeries, type DocumentSource, type ExternalSignal, type PaperlessCorrespondentSettings, type SeriesAnalysisResult, type SourceDocument } from '../lib/documentSources';
import { isActionable, isActiveSchedule, needsScheduleReview, scheduleLink, scheduleMonitoringEligible, seriesHealth, useCorrespondentData } from '../lib/correspondentWorkspace';
import { accountSeriesSetupTarget, relationshipContext, relationshipLabel, relationshipTarget } from '../lib/tyrionRelationships';
import { Status } from './Correspondents';
import '../styles/correspondents.css';

function occurrenceLink(item: CoverageOccurrence) {
  return `/coverage?occurrence=${encodeURIComponent(item.id)}`;
}

function SeriesBlock({ source, series, policies, occurrences, coverageError, documents, onPreview }: {
  source: DocumentSource;
  series: DocumentSeries;
  policies: DocumentExpectation[];
  occurrences: CoverageOccurrence[];
  coverageError: string | null;
  documents: SourceDocument[];
  onPreview: (document: SourceDocument) => void;
}) {
  const latest = documents.find((document) => series.document_ids.includes(document.id));
  return <article className="correspondent-series-block">
    <div className="correspondent-series-heading">
      <div><h3><Link to={`/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</Link></h3><p>{humanize(series.kind)} · {series.document_ids.length} reviewed members{series.discriminator ? ` · ${series.discriminator}` : ''}</p></div>
    </div>
    <div className="correspondents-series-health">{seriesHealth(source, policies, occurrences, coverageError).map((label) => <span key={label.text} className={`correspondents-status ${label.tone}`}>{label.text}</span>)}</div>
    {latest ? <p>Latest: <button type="button" className="activity-document-link" aria-label={`Preview ${latest.title}, ${formatDate(latest.created)}`} onClick={() => onPreview(latest)}>{formatDate(latest.created)}</button></p> : null}
    <p><Link to={`/coverage/series/${encodeURIComponent(series.id)}`}>Coverage periods</Link> · <Link to={`/coverage/series/${encodeURIComponent(series.id)}/settings`}>{policies.length ? 'Review schedules' : 'Configure schedule'}</Link></p>
  </article>;
}

function RecentDocumentTiles({ documents, series, activity, onPreview }: {
  documents: SourceDocument[];
  series: DocumentSeries[];
  activity: Activity | null;
  onPreview: (document: SourceDocument) => void;
}) {
  return <div className="correspondent-recent-tiles">{documents.map((document) => {
    const memberships = series.filter((item) => item.document_ids.includes(document.id));
    const possible = activity?.payment_reviews?.find((item) => item.document_id === document.id)
      ?? (activity?.possible_payment?.document_id === document.id ? activity.possible_payment : null);
    const recorded = activity?.recorded_payment?.document_id === document.id ? activity.recorded_payment : null;
    return <article className="correspondent-recent-tile" key={document.id}>
      <button type="button" className="correspondent-recent-preview" aria-label={`View ${document.title}`} onClick={() => onPreview(document)}>
        <img src={endpoints.statements.documentThumb(String(document.id))} alt="" loading="lazy" />
        <strong>{document.title}</strong>
      </button>
      <div className="correspondent-recent-meta">
        <span>{formatDate(document.created)} · {document.document_type ?? 'Unknown document type'}</span>
        {memberships.map((item) => <Link key={item.id} to={`/coverage/series/${encodeURIComponent(item.id)}`}>{item.name}</Link>)}
        {possible ? <Link to={possible.action_id != null ? `/actions/${possible.action_id}` : `/document-views/${document.id}?reviewPayment=1`}>Possible payment · unconfirmed</Link> : null}
        {recorded ? <Link to={recorded.action_id != null ? `/actions/${recorded.action_id}` : `/document-views/${document.id}?reviewPayment=1`}>Recorded payment match</Link> : null}
      </div>
    </article>;
  })}</div>;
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

function scrollToSection(id: string, behavior: ScrollBehavior) {
  const target = document.getElementById(id);
  if (!target) return;
  const navHeight = document.querySelector('.topnav')?.getBoundingClientRect().height ?? 0;
  window.scrollTo({ top: window.scrollY + target.getBoundingClientRect().top - navHeight - 16, behavior });
}

function SettingsDialog({ source, onSaved, onReload, onClose }: {
  source: DocumentSource;
  onSaved: (source: DocumentSource) => void;
  onReload: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    if (element && typeof element.showModal === 'function') element.showModal();
    else if (element) element.open = true;
    closeButton.current?.focus();
    return () => {
      if (element?.open && typeof element.close === 'function') element.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  return <dialog ref={dialog} className="correspondent-settings-dialog" aria-labelledby="correspondent-settings-title"
    onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}>
    <header className="correspondent-settings-dialog-header">
      <h2 id="correspondent-settings-title">Correspondent settings</h2>
      <Button ref={closeButton} disabled={busy} onClick={onClose}>Close</Button>
    </header>
    <p className="correspondent-settings-dialog-hint">Closing discards unsaved changes. Uploaded icons and website lookup changes are saved immediately.</p>
    <CorrespondentSettings source={source} onSaved={onSaved} onReload={onReload} onBusyChange={setBusy} initialEditing />
  </dialog>;
}

export default function CorrespondentWorkspace() {
  const { correspondentId } = useParams();
  const [params] = useSearchParams();
  const sourceId = Number(correspondentId);
  const { data, error, coverageError, loading, retry, replaceSource } = useCorrespondentData();
  const [documents, setDocuments] = useState<SourceDocument[]>([]);
  const [documentsSourceId, setDocumentsSourceId] = useState<number | null>(null);
  const [documentsLoading, setDocumentsLoading] = useState(true);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [documentRevision, setDocumentRevision] = useState(0);
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const [analysisMessage, setAnalysisMessage] = useState<string | null>(null);
  const [periodHandoff, setPeriodHandoff] = useState<{ sourceId: number; documentIds: number[]; seriesId: string } | null>(null);
  const [titleHandoff, setTitleHandoff] = useState<{ sourceId: number; seriesId: string } | null>(null);
  const [unassignedOpen, setUnassignedOpen] = useState(false);
  const [lifecycleMessage, setLifecycleMessage] = useState<string | null>(null);
  const [activityState, setActivityState] = useState<{ sourceId: number; activity: Activity | null; error: string | null } | null>(null);
  const [signalsState, setSignalsState] = useState<{ sourceId: number; signals: ExternalSignal[] | null; error: string | null } | null>(null);
  const [signalsRevision, setSignalsRevision] = useState(0);
  const [analysisState, setAnalysisState] = useState<{ sourceId: number; result: SeriesAnalysisResult | null; error: string | null } | null>(null);
  const [analysisRevision, setAnalysisRevision] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [matchingRevision, setMatchingRevision] = useState(0);
  const [matchingState, setMatchingState] = useState<{ sourceId: number; settings: PaperlessCorrespondentSettings | null; error: boolean } | null>(null);
  const analysisRef = useRef<HTMLDetailsElement>(null);
  const [suggestionRequest, setSuggestionRequest] = useState<{ sourceId: number; suggestion: SeriesAnalysisResult['suggestions'][number] } | null>(null);
  const source = data?.sources.find((item) => item.correspondent_id === sourceId);
  const loadedSourceId = source?.correspondent_id;
  const jumpTo = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
    event.preventDefault();
    window.requestAnimationFrame(() => scrollToSection(id, 'smooth'));
  };
  const section = params.get('section');
  useEffect(() => {
    if (loading || error || !loadedSourceId || (section !== 'decision' && section !== 'relationships')) return;
    const frame = window.requestAnimationFrame(() => scrollToSection(`correspondent-${section}`, 'auto'));
    return () => window.cancelAnimationFrame(frame);
  }, [error, loadedSourceId, loading, section]);

  function openAnalysis(suggestion?: SeriesAnalysisResult['suggestions'][number]) {
    if (suggestion) setSuggestionRequest({ sourceId, suggestion });
    if (analysisRef.current) {
      analysisRef.current.open = true;
      if (!suggestion) analysisRef.current.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
    }
  }

  useEffect(() => {
    setAnalysisMessage(null);
    setPeriodHandoff(null);
    setTitleHandoff(null);
    setSettingsOpen(false);
  }, [sourceId]);

  useEffect(() => {
    if (!loadedSourceId) return undefined;
    let active = true;
    setMatchingState(null);
    void endpoints.documentSources.paperlessSettings(loadedSourceId).then((settings) => {
      if (active) setMatchingState({ sourceId: loadedSourceId, settings, error: false });
    }).catch(() => {
      if (active) setMatchingState({ sourceId: loadedSourceId, settings: null, error: true });
    });
    return () => { active = false; };
  }, [loadedSourceId, matchingRevision]);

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
      if (active) setSignalsState({ sourceId: loadedSourceId, signals: (response as ExternalSignal[]).filter((signal) => signal.relationship?.source_correspondent_id === loadedSourceId && signal.relationship.signal_id === signal.id), error: null });
    }).catch((reason: unknown) => {
      if (active) setSignalsState({ sourceId: loadedSourceId, signals: null, error: reason instanceof Error ? reason.message : 'Relationships could not be loaded.' });
    });
    return () => { active = false; };
  }, [loadedSourceId, signalsRevision]);

  useEffect(() => {
    if (!loadedSourceId) return undefined;
    let active = true;
    setAnalysisState(null);
    void endpoints.documentSources.getSeriesAnalysis(loadedSourceId).then((result) => {
      if (active) setAnalysisState({ sourceId: loadedSourceId, result: result as SeriesAnalysisResult | null, error: null });
    }).catch((reason: unknown) => {
      if (active) setAnalysisState({ sourceId: loadedSourceId, result: null, error: reason instanceof Error ? reason.message : 'Analysis unavailable.' });
    });
    return () => { active = false; };
  }, [loadedSourceId, documentRevision, analysisRevision]);

  const orderedDocuments = useMemo(() => [...documents].sort((a, b) => (b.created ?? '').localeCompare(a.created ?? '') || b.id - a.id), [documents]);
  const series = data?.series.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const policies = data?.expectations.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const occurrences = data?.occurrences.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const standalone = policies.filter((policy) => !policy.series_id || !series.some((item) => item.id === policy.series_id));
  const actionItems = [...new Map(occurrences.filter(isActionable).map((item) => [item.id, item])).values()];
  const urgentItems = actionItems.filter((item) => item.state === 'missing' || item.state === 'due_soon')
    .sort((a, b) => a.due_end.localeCompare(b.due_end) || a.id.localeCompare(b.id));
  const otherCoverageItems = actionItems.filter((item) => item.state !== 'missing' && item.state !== 'due_soon');
  const reviewSchedules = policies.filter((policy) => needsScheduleReview(policy, series));
  const unscheduledSeries = series.filter((item) => !policies.some((policy) => policy.series_id === item.id && isActiveSchedule(policy)));
  const monitoredSeries = source ? series.filter((item) => policies.some((policy) => policy.series_id === item.id && scheduleMonitoringEligible(source, policy))).length : 0;
  const currentDocuments = documentsSourceId === sourceId ? orderedDocuments : [];
  const dateRange = documentDateRange(currentDocuments);
  const possiblePayment = activityState?.sourceId === sourceId ? activityState.activity?.possible_payment : null;
  const latestAction = activityState?.sourceId === sourceId ? activityState.activity?.action : null;
  const activity = activityState?.sourceId === sourceId ? activityState.activity : null;
  const payments = activity?.payment_reviews ?? (possiblePayment ? [{ action_id: possiblePayment.action_id, document_id: possiblePayment.document_id, candidate_count: 1 }] : []);
  const actions = activity?.pending_actions ?? (latestAction?.status === 'pending' ? [{ ...latestAction, urgency: null, due_date: null }] : []);
  const paymentActionIds = new Set(payments.map((item) => item.action_id).filter((id): id is number => id !== null));
  const standaloneActions = actions.filter((item) => !paymentActionIds.has(item.action_id));
  const today = new Date();
  const dateKey = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const isUrgent = (item: typeof actions[number]) => ['CRITICAL', 'HIGH'].includes(item.urgency ?? '') || Boolean(item.due_date && item.due_date <= dateKey);
  const urgentActions = standaloneActions.filter(isUrgent);
  const reviewActions = standaloneActions.filter((item) => !isUrgent(item));
  const urgentPayments = payments.filter((payment) => {
    const action = actions.find((item) => item.action_id === payment.action_id);
    return action ? isUrgent(action) : false;
  });
  const reviewPayments = payments.filter((payment) => !urgentPayments.includes(payment));
  const currentSignals = signalsState?.sourceId === sourceId ? signalsState : null;
  const unresolvedSignals = currentSignals?.signals?.filter((signal) => signal.active && signal.relationship?.resolution === 'unresolved') ?? [];
  const currentAnalysis = analysisState?.sourceId === sourceId ? analysisState : null;
  const seriesSuggestions = currentAnalysis?.result?.suggestions ?? [];
  const renderEvidence = (samples: SourceDocument[], status: string) => samples.length ? <details className="correspondent-attention-evidence">
    <summary>Preview evidence ({samples.length})</summary>
    <SourceDocumentList documents={samples} onPreview={setPreview} getStatus={() => status} />
  </details> : null;
  const renderOccurrence = (item: CoverageOccurrence) => {
    const policy = policies.find((candidate) => candidate.id === item.expectation_id);
    const linked = series.find((candidate) => candidate.id === policy?.series_id);
    const proposedDocument = currentDocuments.find((document) => document.id === item.pending_document_id);
    const title = linked?.name ?? item.expectation_name;
    const context = [linked && linked.name !== item.expectation_name ? item.expectation_name : null, item.period_key, item.pending_document_id != null ? `Pending proposal: Paperless #${item.pending_document_id}` : null].filter(Boolean).join(' · ');
    return <div key={item.id}><div className="correspondent-attention-line correspondent-attention-compact">
      <div className="correspondent-attention-copy"><strong>{title}</strong><small>{context}</small></div>
      <div className="correspondent-attention-end"><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span><Link to={occurrenceLink(item)} aria-label={`Inspect coverage: ${title} · ${context}`}>Inspect coverage</Link></div>
    </div>
      {proposedDocument ? renderEvidence([proposedDocument], 'Proposed evidence · not confirmed for this period') : null}
    </div>;
  };
  const renderAction = (action: typeof actions[number]) => <div className="correspondent-attention-line" key={`action:${action.action_id}`}>
    <span><span className="correspondents-status review">Pending action</span> {action.title} · document #{action.document_id}{action.due_date ? ` · Due ${formatDate(action.due_date)}` : ''}</span>
    <Link to={`/actions/${action.action_id}`}>Review action</Link>
  </div>;
  const renderPayment = (payment: typeof payments[number]) => {
    const paymentDocument = currentDocuments.find((document) => document.id === payment.document_id);
    const paymentAction = actions.find((action) => action.action_id === payment.action_id);
    return <div key={`payment:${payment.action_id ?? `document:${payment.document_id}`}`}>
      <div className="correspondent-attention-line"><span><span className="correspondents-status review">Possible payment</span> Unconfirmed · {paymentAction ? `${paymentAction.title} · ` : ''}document #{payment.document_id}{paymentAction?.due_date ? ` · Due ${formatDate(paymentAction.due_date)}` : ''} · {payment.candidate_count} {payment.candidate_count === 1 ? 'match' : 'matches'}</span>
        {payment.action_id ? <Link to={`/actions/${payment.action_id}`}>Review payment action</Link> : <Link to={`/document-views/${payment.document_id}?reviewPayment=1`}>Review payment</Link>}</div>
      {paymentDocument ? renderEvidence([paymentDocument], 'Possible payment · unconfirmed') : null}
    </div>;
  };
  const coverageItem = (item: CoverageOccurrence, urgent: boolean): AttentionItem => ({
    id: `coverage:${item.id}`, type: 'Coverage', dueDate: item.due_end, urgent, content: renderOccurrence(item),
  });
  const actionItem = (item: typeof actions[number], urgent: boolean): AttentionItem => ({
    id: `action:${item.action_id}`, type: 'Action', dueDate: item.due_date, urgent, content: renderAction(item),
  });
  const paymentItem = (item: typeof payments[number], urgent: boolean): AttentionItem => ({
    id: `payment:${item.action_id ?? `document:${item.document_id}`}`, type: 'Payment',
    dueDate: actions.find((action) => action.action_id === item.action_id)?.due_date,
    urgent, content: renderPayment(item),
  });
  const attentionItems: AttentionItem[] = [
    ...urgentItems.map((item) => coverageItem(item, true)),
    ...urgentActions.map((item) => actionItem(item, true)),
    ...urgentPayments.map((item) => paymentItem(item, true)),
    ...(source?.review_state === 'needs_review' ? [{
      id: 'correspondent', type: 'Correspondent',
      content: <div className="correspondent-attention-line"><span>Correspondent review · {source.reopen_reasons.length ? source.reopen_reasons.map(humanize).join(', ') : 'Manual review'}</span><a href="#correspondent-decision" onClick={(event) => jumpTo(event, 'correspondent-decision')}>Review correspondent</a></div>,
    }] : []),
    ...reviewSchedules.map((policy): AttentionItem => {
      const linked = series.find((item) => item.id === policy.series_id);
      const title = linked?.name ?? policy.name;
      const context = [linked && linked.name !== policy.name ? policy.name : null, !linked ? (policy.series_id ? 'Linked series unavailable' : 'No reviewed series') : null, policy.schedule_review_required ? 'Needs schedule review' : policy.status === 'suggested' ? 'Suggested schedule' : 'Needs reviewed series'].filter(Boolean).join(' · ');
      return {
        id: `schedule:${policy.id}`, type: 'Schedule',
        content: <div className="correspondent-attention-line correspondent-attention-compact">
          <div className="correspondent-attention-copy"><strong>{title}</strong><small>{context}</small></div>
          <div className="correspondent-attention-end"><span className="correspondents-status review">Needs review</span><Link to={scheduleLink(sourceId, policy, Boolean(linked))} aria-label={`Review schedule: ${title}${linked && linked.name !== policy.name ? ` · ${policy.name}` : ''}`}>Review schedule</Link></div>
        </div>,
      };
    }),
    ...unscheduledSeries.map((item): AttentionItem => ({
      id: `series:${item.id}`, type: 'Schedule',
      content: <div className="correspondent-attention-line correspondent-attention-compact">
        <div className="correspondent-attention-copy"><strong>{item.name}</strong></div>
        <div className="correspondent-attention-end"><span className="correspondents-status review">No active schedule</span><Link to={`/coverage/series/${encodeURIComponent(item.id)}/settings`} aria-label={`${policies.some((policy) => policy.series_id === item.id) ? 'Review schedules' : 'Configure schedule'}: ${item.name}`}>{policies.some((policy) => policy.series_id === item.id) ? 'Review schedules' : 'Configure schedule'}</Link></div>
      </div>,
    })),
    ...otherCoverageItems.map((item) => coverageItem(item, false)),
    ...reviewActions.map((item) => actionItem(item, false)),
    ...reviewPayments.map((item) => paymentItem(item, false)),
    ...unresolvedSignals.map((signal): AttentionItem => ({
      id: `signal:${signal.id}`, type: 'Relationship',
      content: <div className="correspondent-attention-line"><span><span className="correspondents-status review">Relationship review</span> {relationshipLabel(signal)} · unresolved</span><Link to={relationshipTarget(sourceId, signal.id)}>Review relationship</Link></div>,
    })),
    ...seriesSuggestions.map((suggestion): AttentionItem => {
      const samples = suggestion.sample_document_ids.map((id) => currentDocuments.find((document) => document.id === id) ?? currentAnalysis?.result?.documents.find((document) => document.id === id)).filter((document): document is SourceDocument => Boolean(document));
      return {
        id: `series-suggestion:${suggestion.suggestion_key}`, type: 'Series suggestion',
        content: <><div className="correspondent-attention-line"><span><span className="correspondents-status review">Possible series</span> {humanize(suggestion.kind)} · {suggestion.document_ids.length} documents · {suggestion.evidence.reason_codes.map(humanize).join(', ') || 'Shared document evidence'} · last analyzed {formatDate(currentAnalysis?.result?.analyzed_at)}</span>
          <Button onClick={() => openAnalysis(suggestion)}>Review possible series</Button></div>
          {renderEvidence(samples.slice(0, 2), 'Suggested evidence · not confirmed')}</>,
      };
    }),
  ];

  return <div className="correspondents-page correspondent-detail">
    <Link to="/correspondents-home">Back to correspondents</Link>
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} />
    {!loading && !error && data && !source ? <p role="alert" className="correspondents-notice">This correspondent was not found. Return to the directory to sync Paperless.</p> : null}
    {!loading && !error && source ? <>
      <header className="correspondents-header correspondent-detail-header">
        <div><h1 className="correspondent-title"><CorrespondentIcon value={source.icon} correspondentId={sourceId} revision={source.updated_at} /> {source.current_name}</h1><p>{source.review_state === 'needs_review' ? 'Correspondent review needed' : humanize(source.disposition ?? 'Reviewed')} · {monitoredSeries} of {series.length} series monitored · <button type="button" className="activity-document-link" onClick={() => setSettingsOpen(true)}>Settings</button></p></div>
        <div className="correspondents-links"><Link to={`/sources/${sourceId}/series/new`}>Set up a series</Link><Button variant="primary" onClick={() => openAnalysis()}>Analyze documents</Button></div>
      </header>
      <nav className="correspondent-overview" aria-label="Correspondent overview">
        <Link to={`/document-views?correspondent=${sourceId}`}><AsyncKpiValue key={sourceId} value={documentsLoading || documentsSourceId !== sourceId || documentsError ? null : currentDocuments.length} fallback={documentsError && !documentsLoading && documentsSourceId === sourceId ? 'Unavailable' : '—'} fallbackLabel={documentsError && !documentsLoading && documentsSourceId === sourceId ? 'Unavailable' : 'Loading'} />{' '}<span>Documents</span>{dateRange && !documentsError ? <small><CalendarDays size={14} aria-hidden="true" /> {dateRange}</small> : null}</Link>
        <a href="#correspondent-series" onClick={(event) => jumpTo(event, 'correspondent-series')}><strong>{series.length}</strong><span>Reviewed series</span>{series.length === 0 && source.disposition === 'no_series_expected' ? <small>No series expected</small> : null}</a>
        <a href="#correspondent-attention" onClick={(event) => jumpTo(event, 'correspondent-attention')}><strong>{attentionItems.length}</strong><span>Needs attention</span><small>{coverageError ? 'Partial · coverage unavailable' : 'Partial count · see details'}</small></a>
        <a href="#correspondent-relationships" onClick={(event) => jumpTo(event, 'correspondent-relationships')}><AsyncKpiValue key={sourceId} value={currentSignals?.signals ? currentSignals.signals.length : null} fallback="—" fallbackLabel="" />{' '}<span>Tyrion relationships</span>{' '}<small>{currentSignals?.error ? 'Unavailable' : currentSignals?.signals ? 'Associated signals' : 'Loading…'}</small></a>
      </nav>
      <div className="correspondent-workspace">
        <div className="correspondent-workspace-primary">
          <section className="correspondent-attention" aria-label="Items needing attention" id="correspondent-attention">
            <h2>Needs attention</h2>
            <CorrespondentAttentionList key={sourceId} items={attentionItems} />
            {currentSignals?.error ? <p>Relationship attention is unavailable.</p> : null}
            {activityState?.sourceId === sourceId && activityState.error ? <p>Action and payment attention is unavailable; retry in Recent activity.</p> : null}
            {currentAnalysis?.error ? <p>Saved series suggestions unavailable: {currentAnalysis.error} <Button onClick={() => setDocumentRevision((value) => value + 1)}>Retry suggestions</Button></p> : null}
            {!coverageError && !attentionItems.length && currentSignals?.signals && activity && currentAnalysis && !currentAnalysis.error ? <p>No actionable items shown from the loaded sources. Other activity may exist.</p> : null}
            <details className="activity-details"><summary>About attention items</summary>
              <p>Pending actions and unconfirmed payment matches are grouped with coverage and linked relationship reviews. Evidence may be stale. Membership does not fulfill a period.</p>
            </details>
          </section>
          <div className="correspondent-detail-grid">
          <section className="correspondent-series-panel" id="correspondent-series" aria-label="Series">
            <div className="correspondent-recent-heading"><div><h2>Series <span className="correspondent-subcount">{series.length}</span></h2><p>Coverage and recent evidence</p></div><Link to={`/sources/${sourceId}/series/new`}>Set up a series</Link></div>
            {series.length ? series.map((item) => {
              const itemPolicies = policies.filter((policy) => policy.series_id === item.id);
              return <SeriesBlock key={item.id} source={source} series={item} policies={itemPolicies} coverageError={coverageError} documents={currentDocuments} onPreview={setPreview} occurrences={occurrences.filter((occurrence) => itemPolicies.some((policy) => policy.id === occurrence.expectation_id))} />;
            }) : <p className="correspondents-empty">No reviewed series yet. Analyze documents or set up a series to get started.</p>}
            {standalone.length ? <section className="correspondents-group"><h2>Series needing review</h2>{standalone.map((policy) => <article className="correspondents-row" key={policy.id}><div><strong>{policy.name}</strong><p>{policy.series_id ? 'Linked series unavailable' : 'Schedule without a reviewed series'} · {humanize(policy.status)}</p></div><Link to={scheduleLink(sourceId, policy, false)}>Review schedule</Link></article>)}</section> : null}
            <details className="correspondent-assignment" open={unassignedOpen} onToggle={(event) => setUnassignedOpen(event.currentTarget.open)}>
              <summary>Documents not assigned to a series</summary>
              {unassignedOpen ? documentsLoading || documentsSourceId !== sourceId ? <p role="status">Loading documents…</p> : documentsError ? <p>Documents are unavailable; retry in Recent documents.</p> :
                <UnassignedDocuments key={sourceId} correspondentId={sourceId} documents={currentDocuments} series={series} onPreview={setPreview}
                  onChanged={(saved, documentIds, seriesId, titleMessage) => { setUnassignedOpen(false); setAnalysisMessage(saved ? `Documents assigned to the series. Membership does not confirm a period. ${titleMessage ?? 'Titles were not changed.'}` : null); setPeriodHandoff(saved && documentIds && seriesId ? { sourceId, documentIds, seriesId } : null); setTitleHandoff(saved && seriesId ? { sourceId, seriesId } : null); retry(); }} /> : null}
            </details>
          </section>
          <section className="correspondent-recent" aria-label="Recent documents">
            <div className="correspondent-recent-heading"><div><h2>Recent documents <span className="correspondent-subcount">{!documentsLoading && !documentsError && documentsSourceId === sourceId ? `${currentDocuments.length} total` : ''}</span></h2><p>Browse and preview by document date.</p></div><Link to={`/document-views?correspondent=${sourceId}`}>View all documents</Link></div>
            {documentsLoading || documentsSourceId !== sourceId ? <p role="status">Loading recent documents…</p> : documentsError ? <p role="alert">Documents unavailable: {documentsError} <Button onClick={() => setDocumentRevision((value) => value + 1)}>Retry documents</Button></p> : currentDocuments.length ? <RecentDocumentTiles documents={currentDocuments.slice(0, 3)} series={series} activity={activity} onPreview={setPreview} /> : <p>No documents returned.</p>}
          </section>
          </div>
          <details ref={analysisRef} className="correspondent-analysis">
            <summary><strong>Analyze documents</strong> <span>Evidence-based or optional AI analysis</span></summary>
            <p>Every suggestion requires review.</p>
            {documentsLoading ? <p role="status">Loading documents for analysis…</p> : documentsError ? <p>Documents are unavailable; retry in Recent documents.</p> :
              <CorrespondentAnalysis key={sourceId} correspondentId={sourceId} documents={orderedDocuments} series={series} onPreview={setPreview}
                suggestionRequest={suggestionRequest?.sourceId === sourceId ? suggestionRequest : null}
                onAnalysisUpdated={() => setAnalysisRevision((value) => value + 1)}
                onSaved={(message, seriesId) => { setPeriodHandoff(null); setTitleHandoff(seriesId ? { sourceId, seriesId } : null); setAnalysisMessage(message); setAnalysisRevision((value) => value + 1); retry(); }} />}
          </details>
          {analysisMessage ? <div className="correspondents-notice" role="status">{analysisMessage}
            {periodHandoff?.sourceId === sourceId ? <ul>{periodHandoff.documentIds.map((id) => <li key={id}><Link to={`/document-views/${id}?tab=related`}>Review period for {currentDocuments.find((item) => item.id === id)?.title ?? `document #${id}`}</Link></li>)}</ul> : null}
            {titleHandoff?.sourceId === sourceId ? <Link to={`/coverage/series/${encodeURIComponent(titleHandoff.seriesId)}`}>Review titles in this series</Link> : null}
          </div> : null}
        </div>
        <aside className="correspondent-workspace-context" aria-label="Correspondent context">
          <section className="correspondent-activity correspondent-settings-summary" aria-label="Correspondent settings">
            <div className="correspondent-settings-summary-heading">
              <div><h2>Correspondent settings</h2><p>Filing and review</p></div>
              <button type="button" className="activity-document-link correspondent-settings-edit" onClick={() => setSettingsOpen(true)}><Settings2 size={15} aria-hidden="true" /> Edit</button>
            </div>
            <dl>
              <div><dt>Document matching</dt><dd>{matchingState?.sourceId !== sourceId ? 'Loading…' : matchingState.error ? 'Unavailable' : matchingAlgorithms[matchingState.settings?.matching_algorithm ?? -1] ?? 'Unknown'}</dd></div>
              <div><dt className="correspondent-decision-label"><span>Series decision</span><a href="#correspondent-decision" onClick={(event) => jumpTo(event, 'correspondent-decision')}>Review series decision</a><a href="#correspondent-series" onClick={(event) => jumpTo(event, 'correspondent-series')}>View series</a></dt><dd>{source.disposition ? humanize(source.disposition) : 'No disposition recorded'}{source.review_state === 'needs_review' ? ' · Review needed' : ''}</dd></div>
              <div><dt>Category</dt><dd>{source.category || 'Uncategorized'}</dd></div>
            </dl>
          </section>
          <section className="correspondent-activity" aria-label="Tyrion relationships" id="correspondent-relationships">
            <h2>Tyrion relationships</h2>
            <p className="correspondent-relationship-context">Reviewed links and possible matches</p>
            {currentSignals?.error ? <p role="alert">Relationships unavailable: {currentSignals.error} <Button onClick={() => setSignalsRevision((value) => value + 1)}>Retry relationships</Button></p> : !currentSignals?.signals ? <p role="status">Loading associated relationships…</p> : currentSignals.signals.length ? <ul className="correspondent-relationships" role="list">
              {currentSignals.signals.map((signal) => {
                const { status, tone, context, linkedSeries, standalone, canStart } = relationshipContext(signal, source, series, policies);
                const label = relationshipLabel(signal);
                const Icon = signal.kind === 'accountStatementCandidate' ? Landmark : ReceiptText;
                return <li key={signal.id}>
                  <span className="correspondent-relationship-icon"><Icon size={16} aria-hidden="true" /></span>
                  <div className="correspondent-relationship-copy">
                    <div className="correspondent-relationship-heading">
                      <Link to={relationshipTarget(sourceId, signal.id)}>{label}</Link>
                      <span className={`correspondents-status ${tone}`}>{status}</span>
                    </div>
                    <small className="correspondent-relationship-context">{context}</small>
                    {linkedSeries.length || standalone.length || canStart ? <div className="correspondent-relationship-actions">
                      {linkedSeries.map((item) => <Link key={item.id} to={`/coverage/series/${encodeURIComponent(item.id)}`}>{item.name}</Link>)}
                      {standalone.map((item) => <Link key={item.id} to={`/sources/${sourceId}/series/review/${encodeURIComponent(item.id)}`}>Review schedule: {item.name}</Link>)}
                      {canStart ? <Link to={accountSeriesSetupTarget(sourceId, signal.id)} aria-label={`Start series: ${label}`}>Start series</Link> : null}
                    </div> : null}
                  </div>
                </li>;
              })}
            </ul> : <p>No associated Tyrion account or obligation was returned for this correspondent.</p>}
            {currentSignals?.signals?.length ? <p><Link className="correspondent-relationship-review-link" to={relationshipTarget(sourceId)}>Review relationships <ArrowRight size={14} aria-hidden="true" /></Link></p> : null}
            <CorrespondentPayeeSuggestions key={sourceId} correspondentId={sourceId} />
          </section>
          <section className="correspondent-activity" aria-label="Latest activity">
            <CorrespondentActivity key={sourceId} correspondentId={sourceId} sourceEvidenceAt={source.last_evidence_at}
              documents={currentDocuments} onPreview={setPreview}
              onActivity={(activity, activityError) => setActivityState({ sourceId, activity, error: activityError ?? null })} />
          </section>
        </aside>
      </div>
      <section>
        {lifecycleMessage ? <p role="status" className="correspondents-notice">{lifecycleMessage}</p> : null}
        <CorrespondentLifecycle key={`lifecycle:${source.correspondent_id}`} source={source} onChanged={(updated, message) => { replaceSource(updated); setLifecycleMessage(message); retry(); }} />
      </section>
      {settingsOpen ? <SettingsDialog key={sourceId} source={source} onSaved={replaceSource} onReload={retry} onClose={() => { setSettingsOpen(false); setMatchingRevision((value) => value + 1); }} /> : null}
      {preview ? <SourceDocumentInspector document={preview} documents={orderedDocuments.some((document) => document.id === preview.id) ? orderedDocuments : [...orderedDocuments, preview]} onChange={setPreview} onClose={() => setPreview(null)} /> : null}
    </> : null}
  </div>;
}
