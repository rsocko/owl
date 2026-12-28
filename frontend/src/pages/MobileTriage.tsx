import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, FileText } from 'lucide-react';
import DocumentActionsPanel, { type PaymentDismissalUndo } from '../components/DocumentActionsPanel';
import DocumentViewerModal from '../components/DocumentViewerModal';
import SeriesTitlePreview from '../components/SeriesTitlePreview';
import LoadingSkeleton from '../components/LoadingSkeleton';
import { endpoints } from '../lib/api';
import { documentActionMutation, type DocumentAction, type DocumentActionDraft, type DocumentActionStatus } from '../lib/documentActions';
import { seriesScheduleViews, type DocumentSeries } from '../lib/documentSources';
import { triageItems, type InboxTriageDocument, type MobileTriageResponse, type RelationshipSuggestion, type TriageItem, type TriageReviewCandidate } from '../lib/mobileTriage';
import { RELATIONSHIP_OPTIONS, type RelationshipChoice } from '../lib/relationshipChoices';
import '../styles/document-workspace.css';
import '../styles/document-workspace-inbox.css';
import '../styles/mobile-triage.css';

type Filter = 'all' | 'related' | 'payment' | 'inbox' | 'action' | 'review';
type ReviewType = 'all' | 'action_classification' | 'eob_match_review' | 'ocr_quality_review' | 'naming_review' | 'grouping_anomaly' | 'orphan_document' | 'duplicate_document' | 'source_coverage';
type CompletionOffer = { action_id: number; action_title: string; action_version: number; reason: string };
type Preview = { id: number; title: string };

function formatDate(value?: string | null) {
  if (!value) return 'No date';
  const date = new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatAmount(value?: string | number | null) {
  if (value == null || value === '') return 'Not provided';
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString(undefined, { style: 'currency', currency: 'USD' }) : String(value);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

export default function MobileTriage() {
  const [data, setData] = useState<MobileTriageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [scope, setScope] = useState<'ready' | 'all'>('ready');
  const [filter, setFilter] = useState<Filter>('all');
  const [reviewType, setReviewType] = useState<ReviewType>('all');
  const [inbox, setInbox] = useState<InboxTriageDocument[]>([]);
  const [inboxLoaded, setInboxLoaded] = useState(false);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxCursor, setInboxCursor] = useState<string | null>(null);
  const [inboxError, setInboxError] = useState('');
  const [reviews, setReviews] = useState<TriageReviewCandidate[]>([]);
  const [reviewsLoaded, setReviewsLoaded] = useState(false);
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [reviewsError, setReviewsError] = useState('');
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [decided, setDecided] = useState<Set<string>>(new Set());
  const [paymentDecisions, setPaymentDecisions] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [childBusy, setChildBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const locked = busy || childBusy;
  const [notice, setNotice] = useState('');
  const [titleReviewSeriesId, setTitleReviewSeriesId] = useState<string | null>(null);
  const [undoDismissal, setUndoDismissal] = useState<{ key: string; documentId: number; otherId: number } | null>(null);
  const [paymentUndo, setPaymentUndo] = useState<PaymentDismissalUndo | null>(null);
  const request = useRef(0);

  const loadQueue = useCallback(async () => {
    const generation = ++request.current;
    setError('');
    try {
      const result = await endpoints.intake.mobileTriage();
      if (request.current === generation) setData(result);
    } catch (reason) {
      if (request.current === generation) setError(`Could not load the review queue: ${message(reason)}`);
    } finally {
      if (request.current === generation) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const activeRequest = request;
    void loadQueue();
    return () => { activeRequest.current++; };
  }, [loadQueue]);

  const loadInbox = useCallback(async (cursor: string | null = null) => {
    setInboxLoading(true);
    setInboxError('');
    try {
      const result = await endpoints.intake.documents({ pageSize: 50, cursor }) as {
        documents: InboxTriageDocument[];
        next_cursor: string | null;
      };
      setInbox((current) => cursor ? [...current, ...result.documents.filter((item) => !current.some((existing) => existing.id === item.id))] : result.documents);
      setInboxCursor(result.next_cursor);
      setInboxLoaded(true);
    } catch (reason) {
      setInboxError(`Could not load Inbox: ${message(reason)}`);
    } finally {
      setInboxLoading(false);
    }
  }, []);

  const loadReviews = useCallback(async () => {
    setReviewsLoading(true);
    setReviewsError('');
    try {
      const result = await endpoints.triage.queue('status=pending&limit=200') as { items: TriageReviewCandidate[] };
      setReviews(result.items);
      setReviewsLoaded(true);
    } catch (reason) {
      setReviewsError(`Could not load Needs Review items: ${message(reason)}`);
    } finally {
      setReviewsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (scope === 'all' && !inboxLoaded && !inboxLoading && !inboxError) void loadInbox();
  }, [scope, inboxLoaded, inboxLoading, inboxError, loadInbox]);
  useEffect(() => {
    if (scope === 'all' && !reviewsLoaded && !reviewsLoading && !reviewsError) void loadReviews();
  }, [scope, reviewsLoaded, reviewsLoading, reviewsError, loadReviews]);

  const available = useMemo(() => data
    ? triageItems(data, inbox, scope === 'all', reviews).filter((item) => (
      (filter === 'all' || item.kind === filter)
      && (filter !== 'review' || reviewType === 'all' || (item.kind === 'review' && item.review.item_type === reviewType))
      && !skipped.has(item.key) && !decided.has(item.key)
    ))
    : [], [data, inbox, reviews, scope, filter, reviewType, skipped, decided]);
  const item = available[0];
  const handled = (key: string, text: string, dismissal?: { documentId: number; otherId: number }, seriesId?: string) => {
    setDecided((current) => new Set(current).add(key));
    setUndoDismissal(dismissal ? { key, ...dismissal } : null);
    setNotice(text);
    setTitleReviewSeriesId(seriesId ?? null);
    void loadQueue();
  };
  const undo = async () => {
    if (!undoDismissal) return;
    setBusy(true);
    setError('');
    try {
      await endpoints.intake.restoreRelationship(undoDismissal.documentId, undoDismissal.otherId);
      setDecided((current) => {
        const next = new Set(current);
        next.delete(undoDismissal.key);
        return next;
      });
      setUndoDismissal(null);
      setTitleReviewSeriesId(null);
      setNotice('Suggestion restored.');
      await loadQueue();
    } catch (reason) { setError(`Suggestion could not be restored: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const undoPayment = async () => {
    if (!paymentUndo) return;
    setBusy(true);
    setError('');
    try {
      await endpoints.actionQueue.reviewPaymentCandidate(String(paymentUndo.actionId), {
        action: 'undo_reject',
        revision: paymentUndo.revision,
        idempotency_key: `owl-review-payment:undo_reject:${paymentUndo.actionId}:${paymentUndo.revision}:all`,
        rejection_key: paymentUndo.rejectionKey,
      });
      setPaymentUndo(null);
      setPaymentDecisions((current) => Math.max(0, current - 1));
      setTitleReviewSeriesId(null);
      setNotice('Transaction suggestion restored.');
      await loadQueue();
    } catch (reason) { setError(`Transaction dismissal could not be undone: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const saveAction = async (action: DocumentAction, draft: DocumentActionDraft) => {
    if (action.version == null) { setError('Action version is unavailable. Reload before saving.'); return; }
    setBusy(true);
    setError('');
    try {
      await endpoints.actionQueue.updateAction(String(action.id), { version: action.version, ...documentActionMutation(draft, action) });
      setTitleReviewSeriesId(null);
      setNotice('Action details saved.');
      await loadQueue();
    } catch (reason) { setError(`Action could not be saved: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const setActionStatus = async (action: DocumentAction, status: DocumentActionStatus, snoozedUntil?: string) => {
    if (!item || action.version == null) { setError('Action version is unavailable. Reload before saving.'); return; }
    setBusy(true);
    setError('');
    try {
      await endpoints.actionQueue.updateAction(String(action.id), {
        version: action.version, status, ...(snoozedUntil ? { snoozed_until: snoozedUntil } : {}),
      });
      handled(item.key, 'Action marked done.');
    } catch (reason) { setError(`Action could not be updated: ${message(reason)}`); }
    finally { setBusy(false); }
  };

  return (
    <div className="mobile-triage">
      <header className="mobile-triage-header">
        <div><h1>Triage</h1><p>One decision at a time.</p></div>
        <div className="mobile-triage-progress"><CheckCircle2 size={17} /> {decided.size + paymentDecisions} {decided.size + paymentDecisions === 1 ? 'decision' : 'decisions'} this session</div>
      </header>
      <div className="mobile-triage-body">
        <div className="mobile-triage-scopes" role="group" aria-label="Queue scope">
          <button type="button" disabled={locked || dirty} aria-pressed={scope === 'ready'} onClick={() => { setScope('ready'); if (filter === 'inbox' || filter === 'action' || filter === 'review') setFilter('all'); }}>Ready to review</button>
          <button type="button" disabled={locked || dirty} aria-pressed={scope === 'all'} onClick={() => setScope('all')}>View all items</button>
        </div>
        <p className="mobile-triage-hint">{scope === 'ready' ? 'Suggestions and payment indicators already found by OWL. Opening this queue does not run checks.' : 'Review Needs Review items, Inbox documents, or actions.'}</p>
        <div className="mobile-triage-filters" role="group" aria-label="Review type">
          {(['all', 'related', 'payment', ...(scope === 'all' ? ['inbox', 'action', 'review'] as const : [])] as Filter[]).map((value) => (
            <button type="button" disabled={locked || dirty} key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {({ all: 'All', related: 'Related', payment: 'Payment', inbox: 'Inbox', action: 'Actions', review: 'Needs Review' })[value]}
            </button>
          ))}
        </div>
        {scope === 'all' && filter === 'review' ? (
          <label className="mobile-triage-subtype">
            <span>Needs Review subtype</span>
            <select value={reviewType} onChange={(event) => setReviewType(event.target.value as ReviewType)}>
              {([
                ['all', 'All subtypes'],
                ['action_classification', 'Actions'],
                ['eob_match_review', 'EOB'],
                ['ocr_quality_review', 'OCR'],
                ['naming_review', 'Titles'],
                ['grouping_anomaly', 'Groups'],
                ['orphan_document', 'Orphans'],
                ['duplicate_document', 'Duplicates'],
                ['source_coverage', 'Series & coverage'],
              ] as const).map(([value, label]) => {
                const count = value === 'all'
                  ? reviews.length
                  : reviews.filter((review) => review.item_type === value).length;
                return <option key={value} value={value}>{label} ({count})</option>;
              })}
            </select>
          </label>
        ) : null}
        {error ? <div className="mobile-triage-alert" role="alert">{error} <button type="button" onClick={() => void loadQueue()}>Retry</button></div> : null}
        {inboxError && scope === 'all' ? <div className="mobile-triage-alert" role="alert">{inboxError} <button type="button" onClick={() => void loadInbox(inboxLoaded ? inboxCursor : null)}>Retry</button></div> : null}
        {reviewsError && scope === 'all' ? <div className="mobile-triage-alert" role="alert">{reviewsError} <button type="button" onClick={() => void loadReviews()}>Retry</button></div> : null}
        {notice ? <div className="mobile-triage-notice" role="status">{notice} {undoDismissal ? <button type="button" disabled={locked || dirty} onClick={() => void undo()}>Undo dismissal</button> : null}{titleReviewSeriesId ? <> <Link to={`/coverage/series/${encodeURIComponent(titleReviewSeriesId)}`}>Review titles in this series</Link></> : null}</div> : null}
        {titleReviewSeriesId ? <InlineSeriesTitleReview seriesId={titleReviewSeriesId} onApplied={() => {
          setNotice('Series document titles reviewed.');
          setTitleReviewSeriesId(null);
        }} onPreview={setPreview} /> : null}
        {paymentUndo ? <div className="mobile-triage-notice" role="status">{paymentUndo.all ? 'Transaction suggestions dismissed.' : 'Transaction dismissed.'} <button type="button" disabled={locked || dirty} onClick={() => void undoPayment()}>Undo</button></div> : null}
        {dirty ? <p className="mobile-triage-hint">Save action changes before moving to another card.</p> : null}
        {data?.prefetch_failures || data?.inbox_prefetch_failed ? <p className="mobile-triage-hint">Some background relationship or duplicate checks failed. Existing suggestions may be out of date.</p> : null}
        {data?.prefetch_attempts === 0 && !data.inbox_prefetch_failed ? <p className="mobile-triage-hint">Background discovery has not run yet. Suggestions can appear after the scheduled job runs.</p> : null}
        <div className="mobile-triage-count">{loading ? 'Loading review queue…' : `${available.length} ${available.length === 1 ? 'card' : 'cards'} available`}{scope === 'all' && inboxCursor ? ' · more Inbox items available' : ''}</div>
        {item?.kind === 'related' ? (
          <RelatedCard key={item.key} suggestion={item.suggestion} busy={busy} setBusy={setBusy} onPreview={setPreview} onHandled={(text, dismissal, seriesId) => handled(item.key, text, dismissal, seriesId)} />
        ) : item?.kind === 'payment' || item?.kind === 'action' ? (
          <ActionCard key={item.key} item={item} busy={locked} dirty={dirty} allowChecks={scope === 'all'} onBusyChange={setChildBusy} onPaymentDecision={() => setPaymentDecisions((current) => current + 1)} onPaymentDismissal={setPaymentUndo} onDirtyChange={setDirty} onPreview={setPreview} onSave={saveAction} onStatus={setActionStatus} onRefresh={loadQueue} />
        ) : item?.kind === 'inbox' ? (
          <section className="mobile-triage-card">
            <div className="mobile-triage-card-heading"><span>Inbox review</span><h2>{item.document.correspondent_name || 'Unknown correspondent'}</h2><p>{item.document.title}</p></div>
            <div className="mobile-triage-card-content">
              <DocumentButton document={item.document} onPreview={setPreview} />
              <p>{item.document.document_type_name || 'Document type not set'} · {formatDate(item.document.created)}</p>
              <p>Review suggested fields, make corrections, and choose how to file in Inbox.</p>
              <Link className="mobile-triage-primary" to={`/inbox?document=${item.document.id}`}>Review and file</Link>
            </div>
          </section>
        ) : item?.kind === 'review' ? (
          <ReviewCard item={item.review} onPreview={setPreview} onHandled={(text) => handled(item.key, text)} />
        ) : loading || (scope === 'all' && (inboxLoading || reviewsLoading)) ? <LoadingSkeleton label={loading ? 'Loading review queue…' : 'Loading review items…'} variant="detail" rows={2} /> : data ? (
          <section className="mobile-triage-empty"><CheckCircle2 size={28} /><h2>Nothing ready</h2><p>{skipped.size ? 'Skipped cards are set aside for this session.' : scope === 'ready' ? 'No stored evidence is available for review right now.' : 'No cards are available in this view.'}</p>{scope === 'ready' ? <button type="button" onClick={() => setScope('all')}>View all items</button> : null}</section>
        ) : null}
        {item ? <button className="mobile-triage-skip" type="button" disabled={locked || dirty} onClick={() => { setSkipped((current) => new Set(current).add(item.key)); setTitleReviewSeriesId(null); setNotice('Skipped for this session.'); }}>Skip for now</button> : null}
        {scope === 'all' && inboxCursor ? <button className="mobile-triage-load-more" type="button" disabled={inboxLoading || locked || dirty} onClick={() => void loadInbox(inboxCursor)}>{inboxLoading ? 'Loading Inbox…' : 'Load more Inbox items'}</button> : null}
        {skipped.size ? <button className="mobile-triage-restore" type="button" disabled={locked || dirty} onClick={() => setSkipped(new Set())}>Show skipped cards</button> : null}
      </div>
      {preview ? <DocumentViewerModal documentId={preview.id} title={preview.title} onClose={() => setPreview(null)} /> : null}
    </div>
  );
}

function DocumentButton({ document, onPreview }: { document: Preview; onPreview: (document: Preview) => void }) {
  return <button type="button" className="mobile-triage-document" onClick={() => onPreview(document)}><FileText size={19} /><span>{document.title}</span><strong>View</strong></button>;
}

function reviewTitle(item: TriageReviewCandidate) {
  const metadata = item.metadata ?? {};
  if (item.item_type === 'naming_review') return `Titles: ${String(metadata.name ?? item.target_id)}`;
  if (item.item_type === 'action_classification') return String(metadata.title ?? metadata.document_title ?? `Action #${metadata.action_id ?? item.target_id}`);
  return item.reason || `${item.item_type.replaceAll('_', ' ')} · ${item.target_id}`;
}

function ReviewCard({ item, onPreview, onHandled }: {
  item: TriageReviewCandidate;
  onPreview: (document: Preview) => void;
  onHandled: (text: string) => void;
}) {
  const titleReview = item.item_type === 'naming_review' && item.target_type === 'series';
  const href = item.item_type === 'naming_review' && item.target_type === 'rule'
    ? `/settings?titleRule=${encodeURIComponent(item.target_id)}#naming-rules`
    : `/needs-review?type=${encodeURIComponent(item.item_type)}&item=${encodeURIComponent(item.id)}`;
  return (
    <section className="mobile-triage-card">
      <div className="mobile-triage-card-heading"><span>{titleReview ? 'Title review' : 'Needs Review'}</span><h2>{reviewTitle(item)}</h2><p>{item.reason || 'This item needs a decision.'}</p></div>
      <div className="mobile-triage-card-content">
        {titleReview
          ? <InlineSeriesTitleReview seriesId={item.target_id} onApplied={() => onHandled('Document titles reviewed.')} onPreview={onPreview} />
          : <Link className="mobile-triage-primary" to={href}>Open review</Link>}
        <p>Review details and evidence before making a change.</p>
      </div>
    </section>
  );
}

function InlineSeriesTitleReview({ seriesId, onApplied, onPreview }: {
  seriesId: string;
  onApplied: () => void;
  onPreview: (document: Preview) => void;
}) {
  const [series, setSeries] = useState<DocumentSeries | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let active = true;
    setSeries(null);
    setError('');
    void endpoints.documentSources.series().then((result) => {
      const match = (result as DocumentSeries[]).find((item) => item.id === seriesId);
      if (active) setSeries(match ?? null);
    }).catch((reason: unknown) => {
      if (active) setError(message(reason));
    });
    return () => { active = false; };
  }, [seriesId]);
  if (error) return <p role="alert">Series title review unavailable: {error}</p>;
  if (!series) return <p role="status">Loading series title review…</p>;
  const schedule = seriesScheduleViews([series])[0];
  if (!schedule?.title_convention) {
    return <p>Title review is no longer available. <Link to={`/coverage/series/${encodeURIComponent(seriesId)}`}>Open series</Link></p>;
  }
  return <SeriesTitlePreview
    schedule={schedule}
    seriesName={series.name}
    documents={[]}
    memberCount={series.document_ids.length}
    onPreview={onPreview}
    onApplied={onApplied}
    autoOpen
  />;
}

function RelatedCard({ suggestion, busy, setBusy, onPreview, onHandled }: {
  suggestion: RelationshipSuggestion;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onPreview: (document: Preview) => void;
  onHandled: (text: string, dismissal?: { documentId: number; otherId: number }, seriesId?: string) => void;
}) {
  const { document, candidate } = suggestion;
  const recommendation = candidate.recommendation;
  const initialType: RelationshipChoice = recommendation.relationship_type === 'supports'
    && recommendation.reason_codes.some((reason) => ['possible_payment_receipt', 'possible_paid_check', 'payment_evidence', 'check_number_match'].includes(reason))
    ? 'payment_evidence'
    : recommendation.relationship_type === 'same_sequence' ? ''
      : recommendation.relationship_type === 'follows' || recommendation.relationship_type === 'supersedes' || recommendation.relationship_type === 'supports' ? 'related'
        : recommendation.relationship_type === 'possible_duplicate' || recommendation.relationship_type === 'related'
          ? recommendation.relationship_type : '';
  const [selectedType, setSelectedType] = useState<RelationshipChoice | null>(null);
  const [series, setSeries] = useState<DocumentSeries[] | null>(null);
  const [seriesError, setSeriesError] = useState('');
  const [seriesReload, setSeriesReload] = useState(0);
  const [selectedSeries, setSelectedSeries] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setSeriesError('');
    void endpoints.documentSources.seriesContext(document.id, controller.signal).then((result) => {
      if (!controller.signal.aborted) setSeries((result as { series: DocumentSeries[] }).series);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setSeriesError(message(reason));
    });
    return () => controller.abort();
  }, [document.id, seriesReload]);
  const matchingSeries = (series || []).filter((entry) => entry.document_ids.includes(document.id) || entry.document_ids.includes(candidate.document.id));
  const suggestedSeries = matchingSeries.length === 1 ? matchingSeries[0] : undefined;
  const differentPeriod = document.created && candidate.document.created && document.created.slice(0, 7) !== candidate.document.created.slice(0, 7);
  const relationshipType = selectedType ?? (recommendation.relationship_type === 'same_sequence' && suggestedSeries && differentPeriod && !recommendation.reason_codes.includes('invoice_number_match') ? 'series_membership' : initialType);
  const seriesId = selectedSeries ?? suggestedSeries?.id ?? '';
  const alreadyInSeries = series?.some((entry) => entry.id === seriesId && entry.document_ids.includes(document.id) && entry.document_ids.includes(candidate.document.id));
  const [reverse, setReverse] = useState(false);
  const [error, setError] = useState('');
  const [offer, setOffer] = useState<CompletionOffer | null>(null);
  const [linked, setLinked] = useState(false);
  const [projectionWarning, setProjectionWarning] = useState('');

  const dismiss = async () => {
    setBusy(true); setError('');
    try {
      await endpoints.intake.dismissRelationship(document.id, candidate.document.id);
      onHandled('Suggestion dismissed.', { documentId: document.id, otherId: candidate.document.id });
    } catch (reason) { setError(`Suggestion could not be dismissed: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const link = async () => {
    if (!relationshipType) return;
    setBusy(true); setError('');
    try {
      if (relationshipType === 'series_membership') {
        if (!seriesId || alreadyInSeries) return;
        const updated = await endpoints.documentSources.addSeriesMembers(seriesId, [document.id, candidate.document.id]) as DocumentSeries;
        onHandled(`Added both documents to ${updated.name}. ${updated.title_addition?.message ?? 'Titles were not changed.'}`, undefined, updated.id);
        return;
      }
      const inferredType = selectedType === null && relationshipType === 'related'
        ? recommendation.relationship_type : relationshipType;
      const storedType = relationshipType === 'payment_evidence' ? 'supports' : inferredType;
      const directional = storedType === 'follows' || storedType === 'supersedes';
      const source = directional ? recommendation.source_document_id : document.id;
      const target = directional ? recommendation.target_document_id : candidate.document.id;
      const response = (relationshipType === 'payment_evidence'
        ? await endpoints.relationships.createPaymentEvidence({ left_document_id: document.id, right_document_id: candidate.document.id })
        : await endpoints.relationships.create({
          source_document_id: reverse && directional ? target : source,
          target_document_id: reverse && directional ? source : target,
          relationship_type: storedType,
          provenance: 'user',
          confidence: recommendation.confidence,
          reason_codes: recommendation.reason_codes,
          priority_adjustment: recommendation.priority_adjustment,
          priority_explanation: recommendation.priority_explanation,
        })) as { completion_offer?: CompletionOffer | null; projection?: { synced?: boolean; error?: string | null } | null };
      setLinked(true);
      if (response.projection?.synced === false) setProjectionWarning(`Saved in OWL, but Paperless sync failed: ${response.projection.error || 'Retry relationship sync.'}`);
      if (response.completion_offer) setOffer(response.completion_offer);
      if (!response.completion_offer && response.projection?.synced !== false) onHandled('Documents linked.');
    } catch (reason) { setError(`Documents could not be linked: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const finishOffer = async (complete: boolean) => {
    if (!offer) return;
    setBusy(true); setError('');
    try {
      if (complete) await endpoints.actionQueue.updateAction(String(offer.action_id), { version: offer.action_version, status: 'completed' });
      onHandled(`${complete ? 'Documents linked and action marked done.' : 'Documents linked; action remains open.'}${projectionWarning ? ' Paperless sync needs attention.' : ''}`);
    } catch (reason) { setError(`Action could not be completed: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const nameFor = (id: number) => id === document.id ? document.title : candidate.document.title;
  const first = reverse ? recommendation.target_document_id : recommendation.source_document_id;
  const second = reverse ? recommendation.source_document_id : recommendation.target_document_id;
  return (
    <section className="mobile-triage-card">
      <div className="mobile-triage-card-heading"><span>Related review</span><h2>{document.correspondent_name || candidate.document.correspondent_name || 'Unknown correspondent'}</h2><p>{document.title}</p></div>
      <div className="mobile-triage-card-content">
        <h3>Do these documents belong together?</h3>
        <DocumentButton document={document} onPreview={onPreview} />
        <DocumentButton document={candidate.document} onPreview={onPreview} />
        <div className="mobile-triage-evidence"><strong>Why OWL suggested this</strong><p>{[...recommendation.reason_codes.map((reason) => reason.replaceAll('_', ' ')), ...(candidate.duplicate_reasons || [])].join(' · ') || 'Similar document details'}</p>{candidate.duplicate_reasons?.length ? <p>Possible duplicate — review both documents before linking.</p> : null}<small>Found {formatDate(suggestion.fetched_at)}{suggestion.stale ? ' · May be out of date' : ''}{suggestion.limited ? ' · Search was limited' : ''}</small></div>
        {suggestion.due_date ? <p><strong>Due:</strong> {formatDate(suggestion.due_date)}</p> : null}
        {!linked ? <>
          <label className="mobile-triage-field">Relationship type
            <select value={relationshipType} onChange={(event) => setSelectedType(event.target.value as RelationshipChoice)}>
              <option value="">Choose a relationship</option>
              {RELATIONSHIP_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
            </select>
          </label>
          {relationshipType === 'series_membership' ? <>
            <label className="mobile-triage-field">Recurring series
              <select value={seriesId} onChange={(event) => setSelectedSeries(event.target.value)}>
                <option value="">Choose a series</option>
                {(series || []).map((entry) => <option key={entry.id} value={entry.id}>{entry.name}{entry.id === suggestedSeries?.id ? ' (suggested)' : ''}</option>)}
              </select>
            </label>
            {seriesError ? <p role="alert">Series unavailable: {seriesError} <button type="button" onClick={() => setSeriesReload((value) => value + 1)}>Retry</button></p>
              : !series ? <p role="status">Loading series…</p> : !series.length ? <p>Create a series in Sources first.</p> : alreadyInSeries ? <p>Both documents are already in this series.</p> : <p>Adds both documents to the selected reviewed series.</p>}
          </> : null}
          {(selectedType === null && ['follows', 'supersedes'].includes(recommendation.relationship_type) && relationshipType === 'related') ? <p>{nameFor(first)} → {nameFor(second)} <button type="button" onClick={() => setReverse(!reverse)}>Reverse direction</button></p> : null}
          <p>Linking preserves both documents and does not complete an action.</p>
          <div className="mobile-triage-actions"><button type="button" disabled={busy} onClick={() => void dismiss()}>Not related</button><button type="button" className="mobile-triage-primary" disabled={busy || !relationshipType || (relationshipType === 'series_membership' && (!seriesId || alreadyInSeries))} onClick={() => void link()}>{relationshipType === 'series_membership' ? 'Add to series' : 'Link documents'}</button></div>
        </> : null}
        {projectionWarning ? <p className="mobile-triage-alert" role="alert">{projectionWarning}</p> : null}
        {offer ? <div><p>{offer.reason} <strong>{offer.action_title}</strong></p><div className="mobile-triage-actions"><button type="button" disabled={busy} onClick={() => void finishOffer(false)}>Leave open</button><button type="button" className="mobile-triage-primary" disabled={busy} onClick={() => void finishOffer(true)}>Mark action done</button></div></div> : null}
        {linked && !offer ? <button type="button" onClick={() => onHandled('Documents linked. Paperless sync needs attention.')}>Continue</button> : null}
        {error ? <p className="mobile-triage-alert" role="alert">{error}</p> : null}
      </div>
    </section>
  );
}

function ActionCard({ item, busy, dirty, allowChecks, onBusyChange, onPaymentDecision, onPaymentDismissal, onDirtyChange, onPreview, onSave, onStatus, onRefresh }: {
  item: Extract<TriageItem, { kind: 'payment' | 'action' }>;
  busy: boolean;
  dirty: boolean;
  allowChecks: boolean;
  onBusyChange: (busy: boolean) => void;
  onPaymentDecision: () => void;
  onPaymentDismissal: (undo: PaymentDismissalUndo | null) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPreview: (document: Preview) => void;
  onSave: (action: DocumentAction, draft: DocumentActionDraft) => Promise<void>;
  onStatus: (action: DocumentAction, status: DocumentActionStatus, snoozedUntil?: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const { action } = item;
  return (
    <section className="mobile-triage-card">
      <div className="mobile-triage-card-heading"><span>{item.kind === 'payment' ? 'Payment review' : 'Action review'}</span><h2>{action.correspondent || action.payee_or_owner || 'Unknown correspondent'}</h2><p>{action.title || action.document_title}</p></div>
      <div className="mobile-triage-card-content">
        {action.document_id ? <DocumentButton document={{ id: action.document_id, title: action.document_title || `Document #${action.document_id}` }} onPreview={onPreview} /> : <p>Source document unavailable.</p>}
        {action.linked_documents?.filter((document) => document.document_id !== action.document_id).map((document) => (
          <DocumentButton key={document.document_id} document={{ id: document.document_id, title: document.title || `Document #${document.document_id}` }} onPreview={onPreview} />
        ))}
        <dl className="mobile-triage-details"><div><dt>Amount</dt><dd>{formatAmount(action.amount)}</dd></div><div><dt>Due</dt><dd>{formatDate(action.due_date)}</dd></div><div><dt>Document date</dt><dd>{formatDate(action.document_date)}</dd></div><div><dt>Reference</dt><dd>{action.reference || 'Not provided'}</dd></div></dl>
        <details open={item.kind === 'payment'} className="mobile-triage-edit"><summary>{item.kind === 'payment' ? 'Review payment and action' : 'Review or correct action'}</summary>
          <DocumentActionsPanel actions={[action]} selectedActionId={action.id} onSelectAction={() => {}} onSave={onSave} onCreate={async () => { throw new Error('Add actions in the Actions workspace.'); }} onStatus={onStatus} onRefresh={onRefresh} onBusyChange={onBusyChange} onPaymentDecision={onPaymentDecision} onPaymentDismissal={onPaymentDismissal} onDirtyChange={onDirtyChange} busy={busy} triageMode allowChecks={allowChecks} />
        </details>
        {!dirty && !busy ? <div className="mobile-triage-more-links">
          {action.document_id ? <Link to={`/inbox?document=${action.document_id}&tab=metadata`}>Correct document fields</Link> : null}
          <Link to={`/actions/${action.id}`}>Open action workspace</Link>
        </div> : null}
      </div>
    </section>
  );
}
