import { CalendarDays, Landmark, ReceiptText, Settings2 } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { SourceDocumentInspector, SourceDocumentList } from '../components/SourceDocumentEvidence';
import CorrespondentAnalysis from '../components/CorrespondentAnalysis';
import CorrespondentActivity from '../components/CorrespondentActivity';
import UnassignedDocuments from '../components/UnassignedDocuments';
import CorrespondentSettings from '../components/CorrespondentSettings';
import CorrespondentGroups from '../components/CorrespondentGroups';
import { CorrespondentIcon } from '../components/CorrespondentIcon';
import { useCurrencySettings } from '../components/CurrencySettings';
import MetadataOnlyBatchExtraction from '../components/MetadataOnlyBatchExtraction';
import AmountsView from '../components/correspondent-desk/AmountsView';
import LoosePanel, { type LooseFilter } from '../components/correspondent-desk/LoosePanel';
import SeriesDesk from '../components/correspondent-desk/SeriesDesk';
import type { DeskContext } from '../components/correspondent-desk/DocumentMarks';
import { Paper } from '../components/correspondent-desk/DocumentMarks';
import { isOpenBill, isReceipt, money, statementDirective } from '../components/correspondent-desk/model';
import CorrespondentPayeeSuggestions from '../components/CorrespondentPayeeSuggestions';
import CorrespondentAccountPicker from '../components/CorrespondentAccountPicker';
import tyrionMark from '../assets/tyrion-mark.svg';
import CorrespondentAttentionList, { type AttentionItem } from '../components/CorrespondentAttentionList';
import AsyncKpiValue from '../components/AsyncKpiValue';
import LoadingSkeleton from '../components/LoadingSkeleton';
import { Button } from '../components/ui';
import { endpoints } from '../lib/api';
import { stateLabel } from '../lib/coverageReview';
import { formatDate, humanize, matchingAlgorithms, type ActivityBill, type CorrespondentActivity as Activity, type CorrespondentDesk, type CoverageOccurrence, type DocumentSource, type ExternalSignal, type PaperlessCorrespondentSettings, type SeriesAnalysisResult, type SourceDocument } from '../lib/documentSources';
import { isActionable, needsScheduleReview, scheduleLink, scheduleMonitoringEligible, useCorrespondentData } from '../lib/correspondentWorkspace';
import { accountSeriesSetupTarget, relationshipContext, relationshipLabel, relationshipTarget } from '../lib/tyrionRelationships';
import { Status } from './Correspondents';
import '../styles/correspondents.css';
import '../styles/correspondent-desk.css';

const viewLabels = { desk: 'Desk', ledger: 'Ledger', amounts: 'Amounts' } as const;

function occurrenceLink(item: CoverageOccurrence) {
  return `/coverage?occurrence=${encodeURIComponent(item.id)}`;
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

function SettingsDialog({ source, onSaved, onReload, onClose, onDecisionChanged, lifecycleMessage }: {
  source: DocumentSource;
  onSaved: (source: DocumentSource) => void;
  onReload: () => void;
  onClose: () => void;
  onDecisionChanged: (source: DocumentSource, message: string) => void;
  lifecycleMessage: string | null;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  function requestClose() {
    if (busy) return;
    if (dirty && !window.confirm('Discard unsaved correspondent settings? Uploaded icons and other immediate changes will remain saved.')) return;
    onClose();
  }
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
  return <dialog id="correspondent-settings-dialog" ref={dialog} className="correspondent-settings-dialog" aria-labelledby="correspondent-settings-title"
    onCancel={(event) => { event.preventDefault(); requestClose(); }}>
    <header className="correspondent-settings-dialog-header">
      <h2 id="correspondent-settings-title">Correspondent settings</h2>
      <Button ref={closeButton} disabled={busy} onClick={requestClose}>Close</Button>
    </header>
    {lifecycleMessage ? <p role="status" className="correspondents-notice">{lifecycleMessage}</p> : null}
    <CorrespondentSettings source={source} onSaved={onSaved} onReload={onReload} onBusyChange={setBusy} onDirtyChange={setDirty} onCancel={requestClose} onComplete={onClose} onDecisionChanged={onDecisionChanged} initialEditing />
  </dialog>;
}

export default function CorrespondentWorkspace() {
  const { correspondentId } = useParams();
  const [params] = useSearchParams();
  const sourceId = Number(correspondentId);
  const { data, error, coverageError, coverageLoading, loading, retry, replaceSource } = useCorrespondentData();
  const attemptedSourceSyncs = useRef(new Set<number>());
  const [sourceSyncState, setSourceSyncState] = useState<{ sourceId: number; status: 'syncing' | 'synced' | 'failed'; error?: string } | null>(null);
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
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [accountPickerVisited, setAccountPickerVisited] = useState(false);
  const [analysisState, setAnalysisState] = useState<{ sourceId: number; result: SeriesAnalysisResult | null; error: string | null } | null>(null);
  const [analysisRevision, setAnalysisRevision] = useState(0);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const decisionChanged = useRef(false);
  const [matchingRevision, setMatchingRevision] = useState(0);
  const [matchingState, setMatchingState] = useState<{ sourceId: number; settings: PaperlessCorrespondentSettings | null; error: boolean } | null>(null);
  const analysisRef = useRef<HTMLDetailsElement>(null);
  const [suggestionRequest, setSuggestionRequest] = useState<{ sourceId: number; suggestion: SeriesAnalysisResult['suggestions'][number] } | null>(null);
  const source = data?.sources.find((item) => item.correspondent_id === sourceId);
  const loadedSourceId = source?.correspondent_id;
  const syncMissingSource = useCallback(async (id: number) => {
    attemptedSourceSyncs.current.add(id);
    setSourceSyncState({ sourceId: id, status: 'syncing' });
    try {
      await endpoints.documentSources.sync();
      setSourceSyncState({ sourceId: id, status: 'synced' });
      retry();
    } catch (reason) {
      setSourceSyncState({
        sourceId: id,
        status: 'failed',
        error: reason instanceof Error ? reason.message : 'Unknown error.',
      });
    }
  }, [retry]);
  useEffect(() => {
    if (loading || error || !data || source || !Number.isInteger(sourceId) || sourceId <= 0
      || attemptedSourceSyncs.current.has(sourceId)) return;
    void syncMissingSource(sourceId);
  }, [data, error, loading, source, sourceId, syncMissingSource]);
  const { defaultCurrency } = useCurrencySettings();
  const [view, setView] = useState<keyof typeof viewLabels>('desk');
  const [showAmounts, setShowAmounts] = useState(true);
  const [deskState, setDeskState] = useState<{ sourceId: number; desk: CorrespondentDesk | null; excluded: number[]; error: boolean } | null>(null);
  const [deskRevision, setDeskRevision] = useState(0);
  const [activityRefresh, setActivityRefresh] = useState(0);
  const [looseFilter, setLooseFilter] = useState<LooseFilter>('all');
  const [focus, setFocus] = useState<{ id: string; nonce: number } | null>(null);
  const [readIds, setReadIds] = useState<number[] | null>(null);
  const [readNotice, setReadNotice] = useState<string | null>(null);
  const readPanel = useRef<HTMLElement>(null);
  const [notice, setNotice] = useState<{ text: string; undo?: () => Promise<unknown> } | null>(null);
  const [busy, setBusy] = useState(false);
  const [justPaid, setJustPaid] = useState<number | null>(null);

  useEffect(() => {
    setLooseFilter('all');
    setAccountPickerOpen(false);
    setAccountPickerVisited(false);
    setFocus(null);
    setReadIds(null);
    setReadNotice(null);
    setNotice(null);
    setJustPaid(null);
  }, [sourceId]);

  function focusReadPanel() {
    readPanel.current?.scrollIntoView?.({ block: 'start' });
    readPanel.current?.focus({ preventScroll: true });
  }

  useEffect(() => {
    if (readIds) focusReadPanel();
  }, [readIds]);

  function openAmountReview(ids: number[]) {
    const selected = ids.slice(0, 50);
    if (readIds) {
      if (readIds.length !== selected.length || readIds.some((id, index) => id !== selected[index])) {
        setReadNotice('Close the current extraction review before opening another. Unapplied suggestions will be discarded.');
      }
      focusReadPanel();
      return;
    }
    setReadNotice(null);
    setReadIds(selected);
  }

  useEffect(() => {
    if (!loadedSourceId) return undefined;
    let active = true;
    void Promise.allSettled([
      endpoints.correspondentDesk.get(loadedSourceId),
      endpoints.correspondentDesk.exclusions(loadedSourceId),
    ]).then(([desk, exclusions]) => {
      if (!active) return;
      setDeskState({
        sourceId: loadedSourceId,
        desk: desk.status === 'fulfilled' ? desk.value ?? null : null,
        excluded: exclusions.status === 'fulfilled' ? (exclusions.value ?? []).map((item) => item.document_id) : [],
        error: desk.status === 'rejected',
      });
    });
    return () => { active = false; };
  }, [loadedSourceId, deskRevision]);

  async function change(run: () => Promise<unknown>, success: { text: string; undo?: () => Promise<unknown> }, failure: string) {
    setBusy(true);
    try {
      await run();
      setNotice(success);
      return true;
    } catch (reason) {
      setNotice({ text: `${failure} ${reason instanceof Error ? reason.message : ''}`.trim() });
      return false;
    } finally {
      setActivityRefresh((value) => value + 1);
      setDeskRevision((value) => value + 1);
      setBusy(false);
    }
  }

  async function complete(actionId: number, title: string, previousStatus: string, paid: boolean) {
    const done = await change(() => endpoints.actionQueue.updateAction(String(actionId), { status: 'completed' }), {
      text: `Marked ${paid ? 'paid' : 'done'}: ${title}.`,
      undo: () => endpoints.actionQueue.updateAction(String(actionId), { status: previousStatus }),
    }, `Could not mark ${title} ${paid ? 'paid' : 'done'}.`);
    if (done && paid) setJustPaid(actionId);
  }

  function undo() {
    const run = notice?.undo;
    if (!run) return;
    setJustPaid(null);
    void change(run, { text: 'Undone.' }, 'Could not undo.');
  }

  function linkReceipt(bill: ActivityBill, receipt: SourceDocument, distinct = false) {
    void change(() => distinct
      ? endpoints.actionQueue.linkDocument(String(bill.action_id), receipt.id, true)
      : endpoints.actionQueue.linkDocument(String(bill.action_id), receipt.id), {
      text: `Linked ${receipt.title} to ${bill.title}. The bill's status did not change.`,
      undo: () => endpoints.actionQueue.unlinkDocument(String(bill.action_id), receipt.id),
    }, 'Could not link the receipt. If this is a separate payment, confirm it in Loose documents.');
  }

  function setStandalone(document: SourceDocument, value: boolean) {
    const mark = () => endpoints.correspondentDesk.markStandalone(sourceId, document.id);
    const unmark = () => endpoints.correspondentDesk.unmarkStandalone(sourceId, document.id);
    void change(value ? mark : unmark, value
      ? { text: `${document.title} marked standalone.`, undo: unmark }
      : { text: `${document.title} is back in receipts to match.`, undo: mark }, 'Could not update this document.');
  }
  const jumpTo = (event: MouseEvent<HTMLAnchorElement>, id: string) => {
    event.preventDefault();
    window.requestAnimationFrame(() => scrollToSection(id, 'smooth'));
  };
  const section = params.get('section');
  const directoryParams = new URLSearchParams(params);
  directoryParams.delete('section');
  const directoryQuery = directoryParams.toString();
  useEffect(() => {
    if (loading || error || !loadedSourceId) return;
    if (section === 'decision') {
      setSettingsOpen(true);
      return;
    }
    if (section !== 'relationships') return;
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
  const occurrences = (data?.occurrences.filter((item) => item.source_correspondent_id === sourceId) ?? [])
    .map((item) => series.some((candidate) => candidate.id === item.series_id && candidate.migration_review_required)
      ? { ...item, state: 'unmonitored' as const } : item);
  const actionItems = [...new Map(occurrences.filter(isActionable).map((item) => [item.id, item])).values()];
  const urgentItems = actionItems.filter((item) => item.state === 'missing' || item.state === 'due_soon')
    .sort((a, b) => a.due_end.localeCompare(b.due_end) || a.id.localeCompare(b.id));
  const otherCoverageItems = actionItems.filter((item) => item.state !== 'missing' && item.state !== 'due_soon');
  const reviewSchedules = series.filter(needsScheduleReview);
  const monitoredSeries = source ? series.filter((item) => scheduleMonitoringEligible(source, item)).length : 0;
  const currentDocuments = documentsSourceId === sourceId ? orderedDocuments : [];
  const dateRange = documentDateRange(currentDocuments);
  const possiblePayment = activityState?.sourceId === sourceId ? activityState.activity?.possible_payment : null;
  const latestAction = activityState?.sourceId === sourceId ? activityState.activity?.action : null;
  const activity = activityState?.sourceId === sourceId ? activityState.activity : null;
  const payments = activity?.payment_reviews ?? (possiblePayment ? [{ action_id: possiblePayment.action_id, document_id: possiblePayment.document_id, candidate_count: 1 }] : []);
  const bills = activity?.bills ?? [];
  const openBills = new Map(bills.filter(isOpenBill).map((bill) => [bill.action_id, bill]));
  const pendingActions = activity?.pending_actions ?? (latestAction?.status === 'pending' ? [{ ...latestAction, urgency: null, due_date: null }] : []);
  const paymentActionIds = new Set(payments.map((item) => item.action_id).filter((id): id is number => id !== null));
  const listedActionIds = new Set(pendingActions.map((item) => item.action_id));
  const actions = [...pendingActions, ...[...openBills.values()].filter((bill) => !listedActionIds.has(bill.action_id))
    .map((bill) => ({ action_id: bill.action_id, document_id: bill.document_id, title: bill.title, action_type: 'PAY', status: bill.status, urgency: null, due_date: bill.due_date, observed_at: null as unknown as string }))];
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
  const currentDesk = deskState?.sourceId === sourceId ? deskState : null;
  const documentMap = new Map(currentDocuments.map((document) => [document.id, document]));
  const memberIds = new Set(series.flatMap((item) => item.document_ids));
  const receiptIds = new Set(bills.flatMap((bill) => bill.receipt_document_ids));
  const looseDocuments = currentDocuments.filter((document) => !memberIds.has(document.id) && !receiptIds.has(document.id));
  const standaloneIds = new Set(currentDesk?.desk?.standalone_document_ids ?? []);
  const excludedIds = new Set(currentDesk?.excluded ?? []);
  const unmatchedReceipts = looseDocuments.filter((document) => isReceipt(document) && !standaloneIds.has(document.id) && !excludedIds.has(document.id));
  const deskContext: DeskContext = {
    documents: documentMap, bills, activity, desk: currentDesk?.desk ?? null, defaultCurrency, showAmounts, justPaid,
    onPreview: setPreview,
    onFocusTodo: (itemId) => {
      const payment = itemId.replace(/^action:/, 'payment:');
      const id = attentionItems.some((item) => item.id === itemId) ? itemId : payment;
      setFocus((current) => ({ id, nonce: (current?.nonce ?? 0) + 1 }));
    },
  };
  const showLoose = (filter: LooseFilter) => {
    setLooseFilter(filter);
    window.requestAnimationFrame(() => scrollToSection('correspondent-loose', 'smooth'));
  };
  const renderEvidence = (samples: SourceDocument[], status: string) => samples.length ? <details className="correspondent-attention-evidence">
    <summary>Preview evidence ({samples.length})</summary>
    <SourceDocumentList documents={samples} onPreview={setPreview} getStatus={() => status} />
  </details> : null;
  const todoPreview = (document: SourceDocument | undefined) => document
    ? <button type="button" className="desk-todo-thumb" onClick={() => setPreview(document)} aria-label={`Preview ${document.title}`}><Paper documentId={document.id} /></button>
    : undefined;
  const renderOccurrence = (item: CoverageOccurrence) => {
    const linked = series.find((candidate) => candidate.id === item.series_id);
    const proposedDocument = currentDocuments.find((document) => document.id === item.pending_document_id);
    const title = linked?.name ?? item.series_name;
    const context = [linked && linked.name !== item.series_name ? item.series_name : null, item.period_key, item.pending_document_id != null ? `Pending proposal: Paperless #${item.pending_document_id}` : null].filter(Boolean).join(' · ');
    const acquisition = item.state === 'due_soon' && item.pending_document_id == null
      ? linked?.schedule?.acquisition : undefined;
    return <div key={item.id}><div className="correspondent-attention-line correspondent-attention-compact">
      <div className="correspondent-attention-copy"><strong>{title}</strong><small>{context}</small></div>
      <div className="correspondent-attention-end"><span className={`correspondents-status ${item.state}`}>{stateLabel(item.state)}</span><Link to={occurrenceLink(item)} aria-label={`Inspect coverage: ${title} · ${context}`}>Inspect coverage</Link></div>
    </div>
      {acquisition ? <details className="desk-get"><summary>{statementDirective(acquisition)}</summary>
        {acquisition.instructions ? <p>{acquisition.instructions}</p> : null}
        {linked?.schedule?.acquisition_notes ? <p>{linked.schedule.acquisition_notes}</p>
          : !acquisition.instructions ? <p>No retrieval instructions are recorded for this series.</p> : null}
        {acquisition.portal_url && /^https?:\/\//i.test(acquisition.portal_url) ? <p><a href={acquisition.portal_url} target="_blank" rel="noreferrer">Open the provider site</a></p> : null}
        <p>OWL does not download it for you. File the statement in Paperless, then review this period.</p>
      </details> : null}
      {proposedDocument ? renderEvidence([proposedDocument], 'Proposed evidence · not confirmed for this period') : null}
    </div>;
  };
  const completeButton = (actionId: number | null) => {
    const action = actions.find((item) => item.action_id === actionId);
    if (!action) return null;
    const bill = openBills.get(action.action_id);
    const paid = Boolean(bill) || action.action_type === 'PAY';
    return <Button size="sm" disabled={busy} aria-label={`Mark ${paid ? 'paid' : 'done'}: ${action.title}`}
      onClick={() => void complete(action.action_id, action.title, bill?.status ?? action.status, paid)}>{paid ? 'Mark paid' : 'Mark done'}</Button>;
  };
  const billAmount = (actionId: number | null) => {
    const bill = actionId != null ? openBills.get(actionId) : undefined;
    return bill?.amount != null ? ` · ${money(bill.amount, bill.currency, defaultCurrency)}` : '';
  };
  const renderAction = (action: typeof actions[number]) => <div className="correspondent-attention-line" key={`action:${action.action_id}`}>
    <span><span className="correspondents-status review">Pending action</span> {action.title} · document #{action.document_id}{action.due_date ? ` · Due ${formatDate(action.due_date)}` : ''}{billAmount(action.action_id)}</span>
    <span className="desk-todo-actions">{completeButton(action.action_id)}<Link to={`/actions/${action.action_id}`}>Review action</Link></span>
  </div>;
  const renderPayment = (payment: typeof payments[number]) => {
    const paymentDocument = currentDocuments.find((document) => document.id === payment.document_id);
    const paymentAction = actions.find((action) => action.action_id === payment.action_id);
    return <div key={`payment:${payment.action_id ?? `document:${payment.document_id}`}`}>
      <div className="correspondent-attention-line"><span><span className="correspondents-status review">Possible payment</span> Unconfirmed · {paymentAction ? `${paymentAction.title} · ` : ''}document #{payment.document_id}{paymentAction?.due_date ? ` · Due ${formatDate(paymentAction.due_date)}` : ''} · {payment.candidate_count} {payment.candidate_count === 1 ? 'match' : 'matches'}</span>
        <span className="desk-todo-actions">{completeButton(payment.action_id)}{payment.action_id ? <Link to={`/actions/${payment.action_id}`}>Review payment action</Link> : <Link to={`/document-views/${payment.document_id}?reviewPayment=1`}>Review payment</Link>}</span></div>
      {paymentDocument ? renderEvidence([paymentDocument], 'Possible payment · unconfirmed') : null}
    </div>;
  };
  const coverageItem = (item: CoverageOccurrence, urgent: boolean): AttentionItem => ({
    id: `coverage:${item.id}`, type: 'Coverage', dueDate: item.due_end, urgent,
    tone: item.state === 'missing' ? 'missing' : item.state === 'due_soon' || item.state === 'unverified' ? 'due' : undefined,
    preview: todoPreview(item.pending_document_id != null ? documentMap.get(item.pending_document_id) : undefined), content: renderOccurrence(item),
  });
  const actionItem = (item: typeof actions[number], urgent: boolean): AttentionItem => ({
    id: `action:${item.action_id}`, type: 'Action', dueDate: item.due_date, urgent, tone: urgent ? 'due' : undefined,
    preview: todoPreview(documentMap.get(item.document_id)), content: renderAction(item),
  });
  const paymentItem = (item: typeof payments[number], urgent: boolean): AttentionItem => ({
    id: `payment:${item.action_id ?? `document:${item.document_id}`}`, type: 'Payment',
    dueDate: actions.find((action) => action.action_id === item.action_id)?.due_date,
    urgent, tone: urgent ? 'due' : undefined, preview: todoPreview(documentMap.get(item.document_id)), content: renderPayment(item),
  });
  const attentionItems: AttentionItem[] = [
    ...urgentItems.map((item) => coverageItem(item, true)),
    ...urgentActions.map((item) => actionItem(item, true)),
    ...urgentPayments.map((item) => paymentItem(item, true)),
    ...(source?.review_state === 'needs_review' ? [{
      id: 'correspondent', type: 'Correspondent',
      content: <div className="correspondent-attention-line"><span>Correspondent review · {source.reopen_reasons.length ? source.reopen_reasons.map(humanize).join(', ') : 'Manual review'}</span><a href="#correspondent-settings-dialog" onClick={(event) => { event.preventDefault(); setSettingsOpen(true); }}>Review correspondent</a></div>,
    }] : []),
    ...reviewSchedules.map((item): AttentionItem => {
      const context = [item.migration_review_required ? 'Migration needs review' : null, item.schedule_review_required ? 'Needs schedule review' : null, item.schedule?.status === 'suggested' ? 'Suggested schedule' : null].filter(Boolean).join(' · ');
      return {
        id: `schedule:${item.id}`, type: 'Schedule',
        content: <div className="correspondent-attention-line correspondent-attention-compact">
          <div className="correspondent-attention-copy"><strong>{item.name}</strong><small>{context}</small></div>
          <div className="correspondent-attention-end"><span className="correspondents-status review">Needs review</span><Link to={scheduleLink(item.id)} aria-label={`Review series settings: ${item.name}`}>Review series settings</Link></div>
        </div>,
      };
    }),
    ...otherCoverageItems.map((item) => coverageItem(item, false)),
    ...reviewActions.map((item) => actionItem(item, false)),
    ...reviewPayments.map((item) => paymentItem(item, false)),
    ...(currentDesk?.desk && activity && unmatchedReceipts.length ? [{
      id: 'receipts', type: 'Receipt',
      preview: todoPreview(unmatchedReceipts[0]),
      content: <div className="correspondent-attention-line"><span><span className="correspondents-status review">Receipts</span> {unmatchedReceipts.length} {unmatchedReceipts.length === 1 ? 'receipt is' : 'receipts are'} not linked to a bill</span>
        <Button size="sm" onClick={() => showLoose('receipts')}>Match receipts</Button></div>,
    }] : []),
    ...unresolvedSignals.map((signal): AttentionItem => ({
      id: `signal:${signal.id}`, type: 'Relationship',
      content: <div className="correspondent-attention-line"><span><span className="correspondents-status review">Relationship review</span> {relationshipLabel(signal)} · unresolved</span><Link to={relationshipTarget(sourceId, signal.id)}>Review relationship</Link></div>,
    })),
    ...seriesSuggestions.map((suggestion): AttentionItem => {
      const samples = suggestion.sample_document_ids.map((id) => currentDocuments.find((document) => document.id === id) ?? currentAnalysis?.result?.documents.find((document) => document.id === id)).filter((document): document is SourceDocument => Boolean(document));
      return {
        id: `series-suggestion:${suggestion.suggestion_key}`, type: 'Series suggestion',
        preview: todoPreview(samples[0]),
        content: <><div className="correspondent-attention-line"><span><span className="correspondents-status review">Possible series</span> {humanize(suggestion.kind)} · {suggestion.document_ids.length} documents · {suggestion.evidence.reason_codes.map(humanize).join(', ') || 'Shared document evidence'} · last analyzed {formatDate(currentAnalysis?.result?.analyzed_at)}</span>
          <Button onClick={() => openAnalysis(suggestion)}>Review possible series</Button></div>
          {renderEvidence(samples.slice(0, 2), 'Suggested evidence · not confirmed')}</>,
      };
    }),
  ];

  return <div className="correspondents-page correspondent-detail">
    <Link to={`/correspondents-home${directoryQuery ? `?${directoryQuery}` : ''}`}>Back to correspondents</Link>
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} variant="detail" />
    {!loading && !error && data && !source ? <div role="alert" className="correspondents-notice">
      {sourceSyncState?.sourceId === sourceId && sourceSyncState.status === 'syncing'
        ? <p>Syncing Paperless to load this correspondent…</p>
        : sourceSyncState?.sourceId === sourceId && sourceSyncState.status === 'failed'
          ? <p>Could not sync Paperless: {sourceSyncState.error}</p>
          : sourceSyncState?.sourceId === sourceId && sourceSyncState.status === 'synced'
            ? <p>This correspondent is still unavailable after syncing Paperless.</p>
            : <p>This correspondent was not found.</p>}
      <Button onClick={() => {
        attemptedSourceSyncs.current.delete(sourceId);
        void syncMissingSource(sourceId);
      }}>Sync Paperless</Button>
    </div> : null}
    {!loading && !error && source ? <>
      <header className="correspondents-header correspondent-detail-header">
        <div><h1 className="correspondent-title"><CorrespondentIcon value={source.icon} correspondentId={sourceId} revision={source.updated_at} /> {source.current_name}</h1><p>{source.review_state === 'needs_review' ? 'Correspondent review needed' : humanize(source.disposition ?? 'Reviewed')} · {monitoredSeries} of {series.length} series monitored · <button type="button" className="activity-document-link" onClick={() => setSettingsOpen(true)}>Settings</button></p></div>
        <div className="correspondents-links"><Link to={`/sources/${sourceId}/series/new`}>Set up a series</Link><Button variant="primary" onClick={() => openAnalysis()}>Analyze documents</Button></div>
      </header>
      <nav className="correspondent-overview" aria-label="Correspondent overview">
        <Link to={`/document-views?correspondent=${sourceId}`}><AsyncKpiValue key={sourceId} value={documentsLoading || documentsSourceId !== sourceId || documentsError ? null : currentDocuments.length} fallback={documentsError && !documentsLoading && documentsSourceId === sourceId ? 'Unavailable' : '—'} fallbackLabel={documentsError && !documentsLoading && documentsSourceId === sourceId ? 'Unavailable' : 'Loading'} />{' '}<span>Documents</span>{dateRange && !documentsError ? <small><CalendarDays size={14} aria-hidden="true" /> {dateRange}</small> : null}</Link>
        <a href="#correspondent-series" onClick={(event) => jumpTo(event, 'correspondent-series')}><strong>{series.length}</strong><span>Reviewed series</span>{series.length === 0 && source.disposition === 'no_series_expected' ? <small>No series expected</small> : series.length === 0 && source.disposition === 'historical_only' ? <small>Historical only</small> : null}</a>
        <a href="#correspondent-relationships" onClick={(event) => jumpTo(event, 'correspondent-relationships')}><AsyncKpiValue key={sourceId} value={currentSignals?.signals ? currentSignals.signals.length : null} fallback="—" fallbackLabel="" />{' '}<span>Tyrion relationships</span>{' '}<small>{currentSignals?.error ? 'Unavailable' : currentSignals?.signals ? 'Associated signals' : 'Loading…'}</small></a>
      </nav>
      <div className="correspondent-workspace">
        <div className="correspondent-workspace-primary">
          <section className="correspondent-attention" aria-label="Items needing attention" id="correspondent-attention">
            <h2>To do <span className="correspondent-subcount">{attentionItems.length} items · partial count{coverageError ? '; coverage unavailable' : ''}</span></h2>
            <CorrespondentAttentionList key={sourceId} items={attentionItems} focus={focus} />
            {currentSignals?.error ? <p>Relationship attention is unavailable.</p> : null}
            {activityState?.sourceId === sourceId && activityState.error ? <p>Action and payment attention is unavailable; retry in Recent activity.</p> : null}
            {currentAnalysis?.error ? <p>Saved series suggestions unavailable: {currentAnalysis.error} <Button onClick={() => setDocumentRevision((value) => value + 1)}>Retry suggestions</Button></p> : null}
            {!coverageLoading && !coverageError && !attentionItems.length && currentSignals?.signals && activity && currentAnalysis && !currentAnalysis.error ? <p>No actionable items shown from the loaded sources. Other activity may exist.</p> : null}
            <details className="activity-details"><summary>About attention items</summary>
              <p>Pending actions and unconfirmed payment matches are grouped with coverage and linked relationship reviews. Evidence may be stale. Membership does not fulfill a period.</p>
            </details>
          </section>
          <div className="desk-viewbar">
            <h2>Filed here</h2>
            <button type="button" className="desk-toggle" aria-pressed={showAmounts} onClick={() => setShowAmounts((value) => !value)}>Show amounts</button>
            <div className="desk-segments" role="group" aria-label="Series view">
              {(Object.keys(viewLabels) as (keyof typeof viewLabels)[]).map((key) => <button type="button" key={key} aria-pressed={view === key} onClick={() => setView(key)}>{viewLabels[key]}</button>)}
            </div>
          </div>
          {currentDesk?.error ? <p role="alert">Amount and standalone status could not be loaded. <Button onClick={() => setDeskRevision((value) => value + 1)}>Retry status</Button></p> : null}
          {readIds ? <section className="desk-read" ref={readPanel} tabIndex={-1} aria-label="Amount extraction review">
            <Button onClick={() => { setReadIds(null); setReadNotice(null); setDocumentRevision((value) => value + 1); setDeskRevision((value) => value + 1); }}>Close extraction review</Button>
            <p>Extraction can suggest other metadata too. Review before applying. Closing discards unapplied suggestions; a request already started may still finish.</p>
            {readNotice ? <p role="alert">{readNotice}</p> : null}
            <MetadataOnlyBatchExtraction key={readIds.join()} correspondentId={sourceId} documents={orderedDocuments} initialDocumentIds={readIds} />
          </section> : null}
          <div className={`desk-grid ${view}`}>
          <section className="correspondent-series-panel" id="correspondent-series" aria-label="Series">
            <div className="correspondent-recent-heading"><div><h2>Series <span className="correspondent-subcount">{series.length}</span></h2><p>Coverage and recent evidence</p></div><Link to={`/sources/${sourceId}/series/new`}>Set up a series</Link></div>
            {view === 'amounts'
              ? <AmountsView series={series} occurrences={occurrences} context={deskContext} receipts={unmatchedReceipts} onRead={openAmountReview} onLink={linkReceipt} busy={busy} />
              : <SeriesDesk source={source} series={series} occurrences={occurrences} coverageError={coverageError} coverageLoading={coverageLoading} documentsLoading={documentsLoading || documentsSourceId !== sourceId} documentsError={Boolean(documentsError) && documentsSourceId === sourceId} view={view} context={deskContext}
                suggestions={seriesSuggestions} onReviewSuggestion={openAnalysis} onRead={openAmountReview} />}
          </section>
          <CorrespondentGroups key={sourceId} correspondentId={sourceId} />
          <section className="correspondent-recent" aria-label="Loose documents" id="correspondent-loose">
            <div className="correspondent-recent-heading"><div><h2>Loose documents <span className="correspondent-subcount">{!documentsLoading && !documentsError && documentsSourceId === sourceId ? looseDocuments.length : ''}</span></h2><p>Filed here, outside every series.</p></div><Link to={`/document-views?correspondent=${sourceId}`}>View all documents</Link></div>
            {documentsLoading || documentsSourceId !== sourceId ? <LoadingSkeleton label="Loading recent documents…" variant="cards" rows={3} />
              : documentsError ? <p role="alert">Documents unavailable: {documentsError} <Button onClick={() => setDocumentRevision((value) => value + 1)}>Retry documents</Button></p>
                : currentDocuments.length ? <LoosePanel key={sourceId} documents={looseDocuments} seriesNames={new Map(series.map((item) => [item.id, item.name]))} context={deskContext}
                  standalone={standaloneIds} excluded={excludedIds} suggestions={seriesSuggestions} filter={looseFilter} onFilter={setLooseFilter}
                  onStandalone={setStandalone} onLink={linkReceipt} onRead={openAmountReview} busy={busy} />
                  : <p>No documents returned.</p>}
            <details className="correspondent-assignment" open={unassignedOpen} onToggle={(event) => setUnassignedOpen(event.currentTarget.open)}>
              <summary>Documents not assigned to a series</summary>
              {unassignedOpen ? documentsLoading || documentsSourceId !== sourceId ? <LoadingSkeleton label="Loading documents…" variant="documents" rows={2} /> : documentsError ? <p>Documents are unavailable; retry in Loose documents.</p> :
                <UnassignedDocuments key={sourceId} correspondentId={sourceId} documents={currentDocuments} series={series} onPreview={setPreview}
                  onChanged={(saved, documentIds, seriesId, titleMessage) => { setUnassignedOpen(false); setAnalysisMessage(saved ? `Documents assigned to the series. Membership does not confirm a period. ${titleMessage ?? 'Titles were not changed.'}` : null); setPeriodHandoff(saved && documentIds && seriesId ? { sourceId, documentIds, seriesId } : null); setTitleHandoff(saved && seriesId ? { sourceId, seriesId } : null); retry(); }} /> : null}
            </details>
          </section>
          </div>
          <details ref={analysisRef} className="correspondent-analysis">
            <summary><strong>Analyze documents</strong> <span>Evidence-based or optional AI analysis</span></summary>
            <p>Every suggestion requires review.</p>
            {documentsLoading ? <LoadingSkeleton label="Loading documents for analysis…" variant="documents" rows={2} /> :             documentsError ? <p>Documents are unavailable; retry in Loose documents.</p> :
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
              <div><dt className="correspondent-decision-label"><span>Correspondent decision</span><a href="#correspondent-settings-dialog" onClick={(event) => { event.preventDefault(); setSettingsOpen(true); }}>Review correspondent decision</a><a href="#correspondent-series" onClick={(event) => jumpTo(event, 'correspondent-series')}>View series</a></dt><dd>{source.disposition ? humanize(source.disposition) : 'No disposition recorded'}{source.review_state === 'needs_review' ? ' · Review needed' : ''}</dd></div>
              <div><dt>Category</dt><dd>{source.category || 'Uncategorized'}</dd></div>
            </dl>
          </section>
          <section className="correspondent-activity" aria-label="Tyrion relationships" id="correspondent-relationships">
            <h2 className="correspondent-tyrion-heading"><img src={tyrionMark} alt="" /> Tyrion relationships</h2>
            <p className="correspondent-relationship-context">Accounts and obligations associated with this correspondent</p>
            {currentSignals?.error ? <p role="alert">Relationships unavailable: {currentSignals.error} <Button onClick={() => setSignalsRevision((value) => value + 1)}>Retry relationships</Button></p> : !currentSignals?.signals ? <LoadingSkeleton label="Loading associated relationships…" rows={2} /> : currentSignals.signals.length ? <ul className="correspondent-relationships" role="list">
              {currentSignals.signals.map((signal) => {
                const { status, tone, context, linkedSeries, canStart } = relationshipContext(signal, source, series);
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
                    {linkedSeries.length || canStart ? <div className="correspondent-relationship-actions">
                      {linkedSeries.map((item) => <Link key={item.id} to={`/coverage/series/${encodeURIComponent(item.id)}`}>{item.name}</Link>)}
                      {canStart ? <Link to={accountSeriesSetupTarget(sourceId, signal.id)} aria-label={`Start series: ${label}`}>Start series</Link> : null}
                    </div> : null}
                  </div>
                </li>;
              })}
            </ul> : <p>No associated Tyrion account or obligation was returned for this correspondent.</p>}
            {currentSignals?.signals || accountPickerVisited ? <details className="correspondent-account-disclosure" open={accountPickerOpen} onToggle={(event) => {
              const open = event.currentTarget.open;
              setAccountPickerOpen(open);
              if (open) setAccountPickerVisited(true);
            }}>
              <summary>Add account relationships</summary>
              {accountPickerVisited ? <CorrespondentAccountPicker key={sourceId} sourceId={sourceId} sources={data?.sources ?? []} onAdded={() => setSignalsRevision((value) => value + 1)} /> : null}
            </details> : null}
            <CorrespondentPayeeSuggestions key={sourceId} correspondentId={sourceId} />
          </section>
          <section className="correspondent-activity" aria-label="Latest activity">
            <CorrespondentActivity key={sourceId} correspondentId={sourceId} sourceEvidenceAt={source.last_evidence_at}
              documents={currentDocuments} onPreview={setPreview} refreshKey={activityRefresh}
              onActivity={(activity, activityError) => setActivityState({ sourceId, activity, error: activityError ?? null })} />
          </section>
        </aside>
      </div>
      {notice ? <div className="desk-toast" role="status"><span>{notice.text}</span>
        {notice.undo ? <Button size="sm" disabled={busy} onClick={undo}>Undo</Button> : null}
        <Button size="sm" onClick={() => setNotice(null)}>Dismiss</Button>
      </div> : null}
      {settingsOpen ? <SettingsDialog key={sourceId} source={source} onSaved={replaceSource} onReload={retry}
        onDecisionChanged={(updated, message) => { replaceSource(updated); setLifecycleMessage(message); decisionChanged.current = true; }}
        lifecycleMessage={lifecycleMessage}
        onClose={() => { setSettingsOpen(false); setLifecycleMessage(null); setMatchingRevision((value) => value + 1); if (decisionChanged.current) { decisionChanged.current = false; retry(); } }} /> : null}
      {preview ? <SourceDocumentInspector document={preview} documents={orderedDocuments.some((document) => document.id === preview.id) ? orderedDocuments : [...orderedDocuments, preview]} onChange={setPreview} onClose={() => setPreview(null)} /> : null}
    </> : null}
  </div>;
}
