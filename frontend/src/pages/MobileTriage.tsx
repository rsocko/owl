import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  CheckCircle2, Copy, CreditCard, FileQuestion, FileText, HeartPulse, Inbox, LayoutGrid,
  Link2, List, Repeat2, ScanText, SearchCheck, SquareCheckBig, Type, type LucideIcon,
} from 'lucide-react';
import DocumentActionsPanel, { type PaymentDismissalUndo } from '../components/DocumentActionsPanel';
import { PriorityReason } from '../components/document-workspace/workflows/ActionPriorityPanel';
import DocumentViewerModal from '../components/DocumentViewerModal';
import SeriesTitlePreview from '../components/SeriesTitlePreview';
import LoadingSkeleton from '../components/LoadingSkeleton';
import { endpoints } from '../lib/api';
import { actionPriority, comparePriority, hasPastDueNotice, paymentStateOf, PRIORITY_TIERS, type ActionPriority, type PaymentEvidence, type PriorityTier } from '../lib/actionPriority';
import { documentActionMutation, normalizeDocumentActionType, type DocumentAction, type DocumentActionDraft, type DocumentActionStatus } from '../lib/documentActions';
import { seriesScheduleViews, type DocumentSeries } from '../lib/documentSources';
import { triageItems, type InboxTriageDocument, type MobileTriageResponse, type RelationshipSuggestion, type TriageItem, type TriageReviewCandidate } from '../lib/mobileTriage';
import { RELATIONSHIP_OPTIONS, type RelationshipChoice } from '../lib/relationshipChoices';
import '../styles/document-workspace.css';
import '../styles/document-workspace-inbox.css';
import '../styles/mobile-triage.css';

type Filter = 'related' | 'payment' | 'inbox' | 'action' | 'review';
type ReviewType = 'all' | 'action_classification' | 'eob_match_review' | 'ocr_quality_review' | 'naming_review' | 'grouping_anomaly' | 'orphan_document' | 'duplicate_document' | 'source_coverage' | 'paperless_import';
type Sort = 'priority' | 'due' | 'newest';
type CompletionOffer = { action_id: number; action_title: string; action_version: number; reason: string };
type Preview = { id: number; title: string };
type ReviewStats = { pending: number; by_type_status: Record<string, Record<string, number>> };

type Tone = 'blue' | 'teal' | 'violet' | 'slate' | 'rose';
type Look = { label: string; Icon: LucideIcon; tone: Tone };
type Decision = { key: string; kind: TriageItem['kind']; actionType?: string; reviewType?: string; tier?: PriorityTier; paymentActionId?: number };

const CATEGORIES: Record<Filter, Look> = {
  action: { label: 'Actions', Icon: SquareCheckBig, tone: 'blue' },
  payment: { label: 'Payment review', Icon: CreditCard, tone: 'violet' },
  review: { label: 'Needs Review', Icon: SearchCheck, tone: 'violet' },
  related: { label: 'Related documents', Icon: Link2, tone: 'teal' },
  inbox: { label: 'Inbox', Icon: Inbox, tone: 'blue' },
};

const REVIEW_LOOKS: Record<ReviewType, Look> = {
  all: { label: 'All pending reviews', Icon: List, tone: 'slate' },
  action_classification: { label: 'Actions', Icon: SquareCheckBig, tone: 'blue' },
  eob_match_review: { label: 'EOB', Icon: HeartPulse, tone: 'rose' },
  ocr_quality_review: { label: 'OCR', Icon: ScanText, tone: 'blue' },
  naming_review: { label: 'Titles', Icon: Type, tone: 'violet' },
  grouping_anomaly: { label: 'Groups', Icon: LayoutGrid, tone: 'teal' },
  orphan_document: { label: 'Orphans', Icon: FileQuestion, tone: 'slate' },
  duplicate_document: { label: 'Duplicates', Icon: Copy, tone: 'violet' },
  source_coverage: { label: 'Series & coverage', Icon: Repeat2, tone: 'teal' },
  paperless_import: { label: 'Imports', Icon: Inbox, tone: 'blue' },
};
const REVIEW_TYPES = Object.entries(REVIEW_LOOKS) as Array<[ReviewType, Look]>;
const OPEN_ACTION_STATUSES = new Set(['pending', 'acknowledged', 'snoozed']);

function IconTile({ look }: { look: Look }) {
  return <span className="mobile-triage-icon" data-tone={look.tone} aria-hidden="true"><look.Icon size={18} /></span>;
}

function CardLabel({ look, children }: { look: Look; children: string }) {
  return <span className="mobile-triage-card-label" data-tone={look.tone}><look.Icon size={14} aria-hidden="true" />{children}</span>;
}

function Count({ value }: { value: number }) {
  // Keyed so a changed number remounts and plays the entry animation.
  return <span key={value} className="mobile-triage-number">{value.toLocaleString()}</span>;
}

function priorityOf(action: DocumentAction, evidence: PaymentEvidence, today: Date) {
  return actionPriority({
    dueDate: action.due_date,
    amount: action.amount ?? action.document_amount,
    notice: hasPastDueNotice(action),
    payment: paymentStateOf(action, evidence),
  }, today, formatAmount);
}

function decisionFor(item: TriageItem, priorities: Map<number, ActionPriority>): Decision {
  return {
    key: item.key,
    kind: item.kind,
    tier: item.kind === 'action' || item.kind === 'payment' ? priorities.get(item.action.id)?.tier : undefined,
    actionType: item.kind === 'action' || item.kind === 'payment' ? item.action.action_type?.toUpperCase() : undefined,
    reviewType: item.kind === 'review' ? item.review.item_type : undefined,
  };
}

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
  const [filter, setFilter] = useState<Filter | null>(null);
  const [reviewMenu, setReviewMenu] = useState(false);
  const [reviewType, setReviewType] = useState<ReviewType>('all');
  const [reviewStats, setReviewStats] = useState<ReviewStats | null>(null);
  const [reviewStatsError, setReviewStatsError] = useState('');
  const [inboxTotal, setInboxTotal] = useState<number | null>(null);
  const [inboxCountError, setInboxCountError] = useState('');
  const [actionType, setActionType] = useState('all');
  const [sort, setSort] = useState<Sort>('priority');
  const [tierFilter, setTierFilter] = useState<PriorityTier | 'all'>('all');
  const [paymentEvidence, setPaymentEvidence] = useState<PaymentEvidence>({});
  const [inbox, setInbox] = useState<InboxTriageDocument[]>([]);
  const [inboxLoaded, setInboxLoaded] = useState(false);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxCursor, setInboxCursor] = useState<string | null>(null);
  const [inboxError, setInboxError] = useState('');
  const [reviews, setReviews] = useState<TriageReviewCandidate[]>([]);
  const [reviewsLoading, setReviewsLoading] = useState(false);
  const [reviewsError, setReviewsError] = useState('');
  const [reviewTotal, setReviewTotal] = useState(0);
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [decisions, setDecisions] = useState<Decision[]>([]);
  const decided = useMemo(() => new Set(decisions.filter((entry) => entry.paymentActionId === undefined).map((entry) => entry.key)), [decisions]);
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
  const reviewRequest = useRef(0);
  const countsRequest = useRef(0);
  const errorRef = useRef<HTMLDivElement>(null);

  // Decision buttons can be pinned far below the page alert.
  useEffect(() => {
    if (error) errorRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [error]);

  const loadCounts = useCallback(async () => {
    const generation = ++countsRequest.current;
    setReviewStatsError('');
    setInboxCountError('');
    setReviewStats(null);
    setInboxTotal(null);
    await Promise.all([
      (async () => {
        try {
          const stats = await endpoints.triage.stats() as ReviewStats;
          if (!stats || !Number.isInteger(stats.pending) || stats.pending < 0 || !stats.by_type_status || typeof stats.by_type_status !== 'object') throw new Error('The server returned invalid Needs Review counts.');
          if (generation === countsRequest.current) setReviewStats(stats);
        } catch (reason) {
          if (generation === countsRequest.current) setReviewStatsError(`Could not load Needs Review counts: ${message(reason)}`);
        }
      })(),
      (async () => {
        try {
          const result = await endpoints.intake.documents({ pageSize: 1 }) as { total?: number };
          if (!result || typeof result.total !== 'number' || !Number.isInteger(result.total) || result.total < 0) throw new Error('The server returned an invalid Inbox count.');
          if (generation === countsRequest.current) setInboxTotal(result.total);
        } catch (reason) {
          if (generation === countsRequest.current) setInboxCountError(`Could not load the Inbox count: ${message(reason)}`);
        }
      })(),
    ]);
  }, []);

  const loadQueue = useCallback(async () => {
    const generation = ++request.current;
    setError('');
    try {
      const result = await endpoints.intake.mobileTriage();
      if (!Array.isArray(result.related) || !Array.isArray(result.payments) || !Array.isArray(result.actions)) {
        throw new Error('The server returned an invalid triage response.');
      }
      // Loaded before showing cards so late evidence never reorders one being edited.
      const payIds = [...new Set([...result.payments, ...result.actions]
        .filter((action) => normalizeDocumentActionType(action.action_type) === 'PAY')
        .map((action) => action.id))];
      let evidence: PaymentEvidence = {};
      try {
        for (let offset = 0; offset < payIds.length; offset += 200) {
          const page = await endpoints.actionQueue.paymentPriority(payIds.slice(offset, offset + 200));
          evidence = { ...evidence, ...page?.states };
        }
      } catch {
        // Without evidence, payments rank as unconfirmed, so nothing is demoted.
        evidence = {};
      }
      if (request.current === generation) {
        setPaymentEvidence(evidence);
        setData(result);
      }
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

  useEffect(() => {
    if (filter !== null) return;
    void loadCounts();
    return () => { countsRequest.current++; };
  }, [filter, loadCounts]);

  const loadInbox = useCallback(async (cursor: string | null = null) => {
    setInboxLoading(true);
    setInboxError('');
    try {
      const result = await endpoints.intake.documents({ pageSize: 50, cursor }) as {
        documents: InboxTriageDocument[];
        next_cursor: string | null;
        total?: number;
      };
      if (typeof result.total === 'number') setInboxTotal(result.total);
      setInbox((current) => cursor ? [...current, ...result.documents.filter((item) => !current.some((existing) => existing.id === item.id))] : result.documents);
      setInboxCursor(result.next_cursor);
      setInboxLoaded(true);
    } catch (reason) {
      setInboxError(`Could not load Inbox: ${message(reason)}`);
    } finally {
      setInboxLoading(false);
    }
  }, []);

  const loadReviews = useCallback(async (offset = 0) => {
    const generation = ++reviewRequest.current;
    setReviewsLoading(true);
    setReviewsError('');
    try {
      const params = new URLSearchParams({ status: 'pending', limit: '200', offset: String(offset) });
      if (reviewType !== 'all') params.set('type', reviewType);
      const result = await endpoints.triage.queue(params.toString()) as { items: TriageReviewCandidate[]; total: number };
      if (reviewRequest.current === generation) {
        setReviews((current) => offset ? [...current, ...result.items.filter((item) => !current.some((existing) => existing.id === item.id))] : result.items);
        setReviewTotal(result.total);
      }
    } catch (reason) {
      if (reviewRequest.current === generation) setReviewsError(`Could not load Needs Review items: ${message(reason)}`);
    } finally {
      if (reviewRequest.current === generation) setReviewsLoading(false);
    }
  }, [reviewType]);

  useEffect(() => {
    if (filter === 'inbox' && !inboxLoaded && !inboxLoading && !inboxError) void loadInbox();
  }, [filter, inboxLoaded, inboxLoading, inboxError, loadInbox]);
  useEffect(() => {
    if (filter !== 'review') return;
    setReviews([]);
    setReviewTotal(0);
    void loadReviews();
    return () => { reviewRequest.current++; };
  }, [filter, loadReviews]);

  const priorities = useMemo(() => {
    const today = new Date();
    return new Map<number, ActionPriority>(data
      ? [...data.payments, ...data.actions].map((action) => [action.id, priorityOf(action, paymentEvidence, today)])
      : []);
  }, [data, paymentEvidence]);
  const actionQueueView = filter === 'action' || filter === 'payment';

  const inScope = useCallback((entry: Decision) => {
    if (actionQueueView && tierFilter !== 'all' && entry.tier !== tierFilter) return false;
    if (filter === 'action') return (entry.kind === 'action' || entry.kind === 'payment') && (actionType === 'all' || entry.actionType === actionType);
    if (filter === 'review') return entry.kind === 'review' && (reviewType === 'all' || entry.reviewType === reviewType);
    return entry.kind === filter;
  }, [filter, actionType, reviewType, tierFilter, actionQueueView]);

  const scopedItems = useMemo(() => data
    ? triageItems(data, inbox, true, reviews).filter((item) => inScope(decisionFor(item, priorities)))
    : [], [data, inbox, reviews, inScope, priorities]);

  const available = useMemo(() => scopedItems
    .filter((item) => !skipped.has(item.key) && !decided.has(item.key))
    .sort((left, right) => {
      if (sort === 'priority' && (left.kind === 'action' || left.kind === 'payment')
        && (right.kind === 'action' || right.kind === 'payment')) {
        return comparePriority(priorities.get(left.action.id)!, priorities.get(right.action.id)!);
      }
      if (sort !== 'newest') {
        return left.kind === 'review' && right.kind === 'review' ? right.review.priority - left.review.priority : 0;
      }
      const date = (item: TriageItem) => item.kind === 'related' ? item.suggestion.fetched_at
        : item.kind === 'review' ? item.review.created_at
          : item.kind === 'inbox' ? item.document.created
            : item.action.document_date;
      return (date(right) ?? '').localeCompare(date(left) ?? '');
    }), [scopedItems, sort, skipped, decided, priorities]);
  const item = available[0];
  const skippedInScope = scopedItems.filter((entry) => skipped.has(entry.key)).length;
  const decisionCount = filter ? decisions.filter(inScope).length : decisions.length;
  // Inbox and Needs Review are paged, so their remaining work comes from the server total.
  const remaining = !filter ? null
    : filter === 'review'
      ? reviewsError || (reviewsLoading && !reviews.length) ? null
        : Math.max(available.length, (reviewTotal || reviews.length) - (scopedItems.length - available.length))
      : filter === 'inbox'
        ? inboxError || !inboxLoaded ? null : Math.max(available.length, (inboxTotal ?? scopedItems.length) - skippedInScope)
        : loading || error || !data ? null : available.length;
  const quickReviewCount = reviewStats?.by_type_status.quick_triage?.pending ?? 0;
  const mobileReviewCount = reviewStats ? Math.max(0, reviewStats.pending - quickReviewCount) : null;
  const counts: Record<Filter, number | null> = {
    action: error ? null : data?.actions.length ?? null,
    payment: error ? null : data?.payments.length ?? null,
    related: error ? null : data?.related.length ?? null,
    inbox: inboxTotal,
    review: mobileReviewCount,
  };
  const reviewCount = (type: ReviewType) => type === 'all'
    ? mobileReviewCount
    : reviewStats ? reviewStats.by_type_status[type]?.pending ?? 0 : null;
  const countLabel = (count: number | null, failed: boolean, suffix: string) => count === null
    ? failed ? 'Count unavailable' : 'Loading count…'
    : `${count.toLocaleString()} ${suffix}`;
  const handled = (target: TriageItem, text: string, dismissal?: { documentId: number; otherId: number }, seriesId?: string) => {
    setDecisions((current) => [...current, decisionFor(target, priorities)]);
    setUndoDismissal(dismissal ? { key: target.key, ...dismissal } : null);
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
      setDecisions((current) => current.filter((entry) => entry.key !== undoDismissal.key));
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
      setDecisions((current) => {
        const index = current.map((entry) => entry.paymentActionId).lastIndexOf(paymentUndo.actionId);
        return index < 0 ? current : current.filter((_, position) => position !== index);
      });
      setTitleReviewSeriesId(null);
      setNotice('Transaction suggestion restored.');
      await loadQueue();
    } catch (reason) { setError(`Transaction dismissal could not be undone: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const saveAction = async (action: DocumentAction, draft: DocumentActionDraft) => {
    if (action.version == null) throw new Error('Action version is unavailable. Reload before saving.');
    setBusy(true);
    setError('');
    try {
      const updated = await endpoints.actionQueue.updateAction(String(action.id), { version: action.version, ...documentActionMutation(draft, action) });
      setTitleReviewSeriesId(null);
      setNotice('Action details saved.');
      await loadQueue();
      return updated;
    } catch (reason) { setError(`Action could not be saved: ${message(reason)}`); throw reason; }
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
      handled(item, 'Action marked done.');
    } catch (reason) { setError(`Action could not be updated: ${message(reason)}`); }
    finally { setBusy(false); }
  };

  const skip = item ? <button className="mobile-triage-skip" type="button" disabled={locked || dirty} onClick={() => { setSkipped((current) => new Set(current).add(item.key)); setTitleReviewSeriesId(null); setNotice('Skipped for this session.'); }}>Skip for now</button> : null;

  return (
    <div className="mobile-triage">
      <header className="mobile-triage-header">
        <div><h1>Triage</h1><p>One decision at a time.</p></div>
        <div className="mobile-triage-progress">
          <CheckCircle2 size={17} aria-hidden="true" />
          <span><Count value={decisionCount} /> {decisionCount === 1 ? 'decision' : 'decisions'} this session
            {remaining !== null ? <> · <Count value={remaining} /> remaining</> : null}
            {filter && skippedInScope ? <> · <Count value={skippedInScope} /> skipped</> : null}
          </span>
        </div>
      </header>
      <div className="mobile-triage-body">
        {!filter && reviewMenu ? (
          <section aria-labelledby="triage-review-choose">
            <button type="button" onClick={() => setReviewMenu(false)}>Change category</button>
            <h2 id="triage-review-choose">Needs Review</h2>
            <p className="mobile-triage-hint">Choose a review type to focus on those decisions.</p>
            {quickReviewCount > 0 ? <p className="mobile-triage-hint">{quickReviewCount} quick-triage decisions are available in <Link to="/needs-review?type=quick_triage">Needs Review</Link>.</p> : null}
            <div className="mobile-triage-categories">
              {REVIEW_TYPES.map(([type, look]) => {
                const count = reviewCount(type);
                return <button type="button" key={type} data-tone={look.tone} disabled={count === 0} onClick={() => { setReviewType(type); setFilter('review'); }}>
                  <IconTile look={look} /><strong>{look.label}</strong><span className="mobile-triage-category-count">{countLabel(count, !!reviewStatsError, 'pending')}</span>
                </button>;
              })}
            </div>
          </section>
        ) : !filter ? (
          <section aria-labelledby="triage-choose">
            <h2 id="triage-choose">Choose where to start</h2>
            <p className="mobile-triage-hint">Pick a kind of work. You can change categories at any time.</p>
            <div className="mobile-triage-categories">
              {([
                ['action', 'Ready actions, including payments.'],
                ['payment', 'Payments with existing evidence or indicators.'],
                ['review', 'Decisions about actions, documents, OCR, and more.'],
                ['related', 'Stored relationship and duplicate suggestions.'],
                ['inbox', 'Documents waiting to be reviewed and filed.'],
              ] as const).map(([value, description]) => (
                <button type="button" key={value} data-tone={CATEGORIES[value].tone} disabled={counts[value] === 0} onClick={() => value === 'review' ? setReviewMenu(true) : setFilter(value)}>
                  <IconTile look={CATEGORIES[value]} /><strong>{CATEGORIES[value].label}</strong><span className="mobile-triage-category-description">{description}</span>
                  <span className="mobile-triage-category-count">{countLabel(counts[value], value === 'review' ? !!reviewStatsError : value === 'inbox' ? !!inboxCountError : !!error, 'in queue')}</span>
                </button>
              ))}
            </div>
            {quickReviewCount > 0 ? <p className="mobile-triage-hint">{quickReviewCount} quick-triage decisions are available in <Link to="/needs-review?type=quick_triage">Needs Review</Link>.</p> : null}
          </section>
        ) : (
          <div className="mobile-triage-workspace">
            <div className="mobile-triage-workspace-heading">
              <div><button type="button" disabled={locked || dirty} onClick={() => { setReviewMenu(filter === 'review'); setFilter(null); }}>{filter === 'review' ? 'Change review type' : 'Change category'}</button>
                <h2><IconTile look={filter === 'review' && reviewType !== 'all' ? REVIEW_LOOKS[reviewType] : CATEGORIES[filter]} />{CATEGORIES[filter].label}</h2></div>
              <p className="mobile-triage-hint">{filter === 'payment' || filter === 'related' ? 'Showing stored suggestions. Opening this queue does not run checks.' : filter === 'action' ? 'Includes payments and other ready actions.' : filter === 'review' ? 'Filter pending decisions by type.' : 'Review and file documents in Inbox.'}</p>
            </div>
            <div className="mobile-triage-controls">
        {filter === 'review' ? (
          <label className="mobile-triage-subtype">
            <span>Needs Review subtype</span>
            <select disabled={locked || dirty} value={reviewType} onChange={(event) => setReviewType(event.target.value as ReviewType)}>
              {REVIEW_TYPES.map(([value, look]) => <option key={value} value={value}>{look.label}</option>)}
            </select>
          </label>
        ) : null}
        {filter === 'action' ? (
          <label className="mobile-triage-subtype"><span>Action type</span>
            <select disabled={locked || dirty} value={actionType} onChange={(event) => setActionType(event.target.value)}>
              <option value="all">All action types</option>
              {Array.from(new Set(data?.actions.map((action) => action.action_type?.toUpperCase()).filter((value): value is string => !!value))).sort().map((type) => <option key={type} value={type}>{type}</option>)}
            </select>
          </label>
        ) : null}
        {actionQueueView ? (
          <label className="mobile-triage-subtype"><span>Priority level</span>
            <select disabled={locked || dirty} value={tierFilter} onChange={(event) => setTierFilter(event.target.value as PriorityTier | 'all')}>
              <option value="all">All levels</option>
              {PRIORITY_TIERS.map(({ key, label }) => <option key={key} value={key}>{label}</option>)}
            </select>
          </label>
        ) : null}
        <label className="mobile-triage-subtype"><span>Sort loaded cards</span>
          <select disabled={locked || dirty} value={!actionQueueView && sort === 'due' ? 'priority' : sort} onChange={(event) => setSort(event.target.value as Sort)}>
            <option value="priority">{actionQueueView || filter === 'review' ? 'Priority' : 'Due date'}</option>
            {actionQueueView ? <option value="due">Due date</option> : null}
            <option value="newest">Most recent</option>
          </select>
        </label>
            </div>
          </div>
        )}
        {!filter && (reviewStatsError || (!reviewMenu && inboxCountError)) ? <div className="mobile-triage-alert" role="alert">{[reviewStatsError, !reviewMenu && inboxCountError].filter(Boolean).join(' ')} <button type="button" onClick={() => void loadCounts()}>Retry counts</button></div> : null}
        {error ? <div ref={errorRef} className="mobile-triage-alert" role="alert">{error} <button type="button" onClick={() => void loadQueue()}>Retry</button></div> : null}
        {inboxError && filter === 'inbox' ? <div className="mobile-triage-alert" role="alert">{inboxError} <button type="button" onClick={() => void loadInbox(inboxLoaded ? inboxCursor : null)}>Retry</button></div> : null}
        {reviewsError && filter === 'review' ? <div className="mobile-triage-alert" role="alert">{reviewsError} <button type="button" onClick={() => void loadReviews(reviews.length)}>Retry</button></div> : null}
        {notice ? <div className="mobile-triage-notice" role="status">{notice} {undoDismissal ? <button type="button" disabled={locked || dirty} onClick={() => void undo()}>Undo dismissal</button> : null}{titleReviewSeriesId ? <> <Link to={`/coverage/series/${encodeURIComponent(titleReviewSeriesId)}`}>Review titles in this series</Link></> : null}</div> : null}
        {titleReviewSeriesId ? <InlineSeriesTitleReview seriesId={titleReviewSeriesId} onApplied={() => {
          setNotice('Series document titles reviewed.');
          setTitleReviewSeriesId(null);
        }} onPreview={setPreview} /> : null}
        {paymentUndo ? <div className="mobile-triage-notice" role="status">{paymentUndo.all ? 'Transaction suggestions dismissed.' : 'Transaction dismissed.'} <button type="button" disabled={locked || dirty} onClick={() => void undoPayment()}>Undo</button></div> : null}
        {filter === 'related' && (data?.prefetch_failures || data?.inbox_prefetch_failed) ? <p className="mobile-triage-hint">Some background relationship or duplicate checks failed. Existing suggestions may be out of date.</p> : null}
        {filter === 'related' && data?.prefetch_attempts === 0 && !data.inbox_prefetch_failed ? <p className="mobile-triage-hint">Background discovery has not run yet. Suggestions can appear after the scheduled job runs.</p> : null}
        {filter && (loading || data) ? <div className="mobile-triage-count">{loading || (filter === 'review' && reviewsLoading && !reviews.length) || (filter === 'inbox' && inboxLoading && !inbox.length) ? 'Loading review queue…' : `${available.length} ${available.length === 1 ? 'card' : 'cards'} loaded`}{filter === 'review' && reviewTotal > reviews.length ? ` · ${reviewTotal} total` : ''}{filter === 'inbox' && inboxCursor ? ' · more Inbox items available' : ''}</div> : null}
        {item?.kind === 'related' ? (
          <RelatedCard key={item.key} suggestion={item.suggestion} busy={busy} setBusy={setBusy} skip={skip} onPreview={setPreview} onHandled={(text, dismissal, seriesId) => handled(item, text, dismissal, seriesId)} />
        ) : item?.kind === 'payment' || item?.kind === 'action' ? (
          <ActionCard key={item.key} item={item} priority={priorities.get(item.action.id)!} busy={locked} dirty={dirty} skip={skip} allowChecks={filter === 'action'} onBusyChange={setChildBusy} onPaymentDecision={() => setDecisions((current) => [...current, { ...decisionFor(item, priorities), paymentActionId: item.action.id }])}  onPaymentDismissal={setPaymentUndo} onDirtyChange={setDirty} onPreview={setPreview} onSave={saveAction} onStatus={setActionStatus} onRefresh={loadQueue} />
        ) : item?.kind === 'inbox' ? (
          <section className="mobile-triage-card">
            <div className="mobile-triage-card-heading"><CardLabel look={CATEGORIES.inbox}>Inbox review</CardLabel><h2>{item.document.correspondent_name || 'Unknown correspondent'}</h2><p>{item.document.title}</p></div>
            <div className="mobile-triage-card-content">
              <DocumentButton document={item.document} onPreview={setPreview} />
              <p>{item.document.document_type_name || 'Document type not set'} · {formatDate(item.document.created)}</p>
              <p>Review suggested fields, make corrections, and choose how to file in Inbox.</p>
            </div>
            <DecisionBar>
              {skip}
              <Link className="mobile-triage-primary" to={`/inbox?document=${item.document.id}`}>Review and file</Link>
            </DecisionBar>
          </section>
        ) : item?.kind === 'review' ? (
          <ReviewCard key={item.key} item={item.review} skip={skip} onPreview={setPreview} onHandled={(text) => handled(item, text)} />
        ) : filter && (loading || (filter === 'inbox' && inboxLoading) || (filter === 'review' && reviewsLoading)) ? <LoadingSkeleton label="Loading review queue…" variant="detail" rows={2} /> : filter && data && !(filter === 'inbox' && inboxError) && !(filter === 'review' && reviewsError) ? (
          <section className="mobile-triage-empty"><CheckCircle2 size={28} /><h2>No cards in this view</h2><p>{skipped.size ? 'Skipped cards are set aside for this session.' : 'Try another category or filter.'}</p></section>
        ) : null}
        {filter === 'inbox' && inboxCursor ? <button className="mobile-triage-load-more" type="button" disabled={inboxLoading || locked || dirty} onClick={() => void loadInbox(inboxCursor)}>{inboxLoading ? 'Loading Inbox…' : 'Load more Inbox items'}</button> : null}
        {filter === 'review' && reviewTotal > reviews.length ? <button className="mobile-triage-load-more" type="button" disabled={reviewsLoading || locked || dirty} onClick={() => void loadReviews(reviews.length)}>{reviewsLoading ? 'Loading reviews…' : 'Load more reviews'}</button> : null}
        {filter && skipped.size ? <button className="mobile-triage-restore" type="button" disabled={locked || dirty} onClick={() => setSkipped(new Set())}>Show skipped cards</button> : null}
      </div>
      {preview ? <DocumentViewerModal documentId={preview.id} title={preview.title} onClose={() => setPreview(null)} /> : null}
    </div>
  );
}

function DocumentButton({ document, onPreview }: { document: Preview; onPreview: (document: Preview) => void }) {
  return <button type="button" className="mobile-triage-document" onClick={() => onPreview(document)}><FileText size={19} /><span>{document.title}</span><strong>View</strong></button>;
}

// Decision buttons stick to the viewport bottom only once the card's evidence is in view.
function DecisionBar({ children }: { children: ReactNode }) {
  const bar = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(false);
  useEffect(() => {
    const update = () => {
      const content = bar.current?.parentElement?.querySelector('.mobile-triage-card-content');
      // Pin as soon as the bar can do so without covering the card heading.
      setPinned(!!content && window.innerHeight >= 500 && content.getBoundingClientRect().top <= window.innerHeight - (bar.current?.offsetHeight ?? 0));
    };
    update();
    // Cards grow after async evidence loads, without a scroll or resize event.
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(document.body);
    window.addEventListener('scroll', update, { capture: true, passive: true });
    window.addEventListener('resize', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('scroll', update, { capture: true });
      window.removeEventListener('resize', update);
    };
  }, []);
  return <div ref={bar} className={`mobile-triage-bar${pinned ? ' is-pinned' : ''}`} role="group" aria-label="Decision actions">{children}</div>;
}

function reviewTitle(item: TriageReviewCandidate) {
  const metadata = item.metadata ?? {};
  if (item.item_type === 'naming_review') return `Titles: ${String(metadata.name ?? item.target_id)}`;
  if (item.item_type === 'paperless_import') return String(metadata.latest_filename ?? item.reason ?? 'Paperless import');
  if (item.item_type === 'action_classification') return String(metadata.title ?? metadata.document_title ?? `Action #${metadata.action_id ?? item.target_id}`);
  return item.reason || `${item.item_type.replaceAll('_', ' ')} · ${item.target_id}`;
}

function ReviewCard({ item, skip, onPreview, onHandled }: {
  item: TriageReviewCandidate;
  skip: ReactNode;
  onPreview: (document: Preview) => void;
  onHandled: (text: string) => void;
}) {
  const titleReview = item.item_type === 'naming_review' && item.target_type === 'series';
  const href = item.item_type === 'naming_review' && item.target_type === 'rule'
    ? `/settings?titleRule=${encodeURIComponent(item.target_id)}#naming-rules`
    : `/needs-review?type=${encodeURIComponent(item.item_type)}&item=${encodeURIComponent(item.id)}`;
  return (
    <section className="mobile-triage-card">
      <div className="mobile-triage-card-heading"><CardLabel look={REVIEW_LOOKS[item.item_type as ReviewType] ?? CATEGORIES.review}>{titleReview ? 'Title review' : REVIEW_LOOKS[item.item_type as ReviewType]?.label ?? 'Needs Review'}</CardLabel><h2>{reviewTitle(item)}</h2><p>{item.reason || 'This item needs a decision.'}</p></div>
      <div className="mobile-triage-card-content">
        {titleReview
          ? <InlineSeriesTitleReview seriesId={item.target_id} onApplied={() => onHandled('Document titles reviewed.')} onPreview={onPreview} />
          : null}
        <p>Review details and evidence before making a change.</p>
      </div>
      <DecisionBar>
        {skip}
        {titleReview ? null : <Link className="mobile-triage-primary" to={href}>Open review</Link>}
      </DecisionBar>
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
    onApplied={(allSucceeded) => { if (allSucceeded) onApplied(); }}
    autoOpen
  />;
}

function RelatedCard({ suggestion, busy, setBusy, skip, onPreview, onHandled }: {
  suggestion: RelationshipSuggestion;
  skip: ReactNode;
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
      <div className="mobile-triage-card-heading"><CardLabel look={CATEGORIES.related}>Related review</CardLabel><h2>{document.correspondent_name || candidate.document.correspondent_name || 'Unknown correspondent'}</h2><p>{document.title}</p></div>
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
        </> : null}
        {offer ? <p>{offer.reason} <strong>{offer.action_title}</strong></p> : null}
      </div>
      <DecisionBar>
        {projectionWarning ? <p className="mobile-triage-alert" role="alert">{projectionWarning}</p> : null}
        {error ? <p className="mobile-triage-alert" role="alert">{error}</p> : null}
        {!linked ? <>
          <button type="button" disabled={busy} onClick={() => void dismiss()}>Not related</button>
          <button type="button" className="mobile-triage-primary" disabled={busy || !relationshipType || (relationshipType === 'series_membership' && (!seriesId || alreadyInSeries))} onClick={() => void link()}>{relationshipType === 'series_membership' ? 'Add to series' : 'Link documents'}</button>
        </> : null}
        {offer ? <>
          <button type="button" disabled={busy} onClick={() => void finishOffer(false)}>Leave open</button>
          <button type="button" className="mobile-triage-primary" disabled={busy} onClick={() => void finishOffer(true)}>Mark action done</button>
        </> : null}
        {linked && !offer ? <button type="button" onClick={() => onHandled('Documents linked. Paperless sync needs attention.')}>Continue</button> : null}
        {skip}
      </DecisionBar>
    </section>
  );
}

function ActionCard({ item, priority, busy, dirty, skip, allowChecks, onBusyChange, onPaymentDecision, onPaymentDismissal, onDirtyChange, onPreview, onSave, onStatus, onRefresh }: {
  item: Extract<TriageItem, { kind: 'payment' | 'action' }>;
  priority: ActionPriority;
  busy: boolean;
  dirty: boolean;
  skip: ReactNode;
  allowChecks: boolean;
  onBusyChange: (busy: boolean) => void;
  onPaymentDecision: () => void;
  onPaymentDismissal: (undo: PaymentDismissalUndo | null) => void;
  onDirtyChange: (dirty: boolean) => void;
  onPreview: (document: Preview) => void;
  onSave: (action: DocumentAction, draft: DocumentActionDraft) => Promise<DocumentAction | void>;
  onStatus: (action: DocumentAction, status: DocumentActionStatus, snoozedUntil?: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const { action } = item;
  return (
    <section className="mobile-triage-card">
      <div className="mobile-triage-card-heading"><CardLabel look={item.kind === 'payment' ? CATEGORIES.payment : CATEGORIES.action}>{item.kind === 'payment' ? 'Payment review' : 'Action review'}</CardLabel><h2>{action.correspondent || action.payee_or_owner || 'Unknown correspondent'}</h2><p>{action.title || action.document_title}</p></div>
      <div className="mobile-triage-card-content">
              <div className="mobile-triage-priority">
                <strong>{PRIORITY_TIERS.find(({ key }) => key === priority.tier)?.label}</strong>
                <PriorityReason reason={priority.reason} />
              </div>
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
      <DecisionBar>
        {dirty ? <p className="mobile-triage-hint">Save action changes before moving to another card.</p> : null}
        {skip}
        {OPEN_ACTION_STATUSES.has((action.status || 'pending').toLowerCase()) ? (
          <button type="button" className="mobile-triage-primary" disabled={busy || dirty} onClick={() => void onStatus(action, 'completed')}>Mark action done</button>
        ) : null}
      </DecisionBar>
    </section>
  );
}
