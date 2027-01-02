import { formatApiDateTime, formatTransactionDate, parseApiDate } from '../lib/dateTime';
import * as Popover from '@radix-ui/react-popover';
import { Check, ChevronDown, CircleDollarSign, ExternalLink, History, Icon, Link2, MoreHorizontal, Plus, ReceiptText, RefreshCw, Tag, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { ApiError, endpoints } from '../lib/api';
import {
  DOCUMENT_ACTION_TYPES,
  documentActionFieldSchema,
  documentActionDraft,
  formatActionPhone,
  normalizeDocumentActionType,
  sortDocumentActionsByUrgency,
  type DocumentAction,
  type DocumentActionDraft,
  type DocumentActionStatus,
  type ActionFieldSuggestion,
  type PaymentTagEvidence,
  type RelatedDuplicateEvidence,
  type RelatedPaymentEvidence,
} from '../lib/documentActions';
import CurrencyInput from './CurrencyInput';
import CheckWritebackPanel from './CheckWritebackPanel';
import ActionTypeBadge from './ActionTypeBadge';
import DocumentPaymentEvidencePanel, { type DocumentPaymentSeed } from './DocumentPaymentEvidencePanel';
import PaymentTransactionDate from './PaymentTransactionDate';
import DocumentRelationshipsPanel, { type PaymentInboxDocument, type PaymentReceiptSummary } from './DocumentRelationshipsPanel';
import DocumentNotesHistory from './DocumentNotesHistory';
import DocumentViewerModal from './DocumentViewerModal';
import type { RelatedDocument } from './document-workspace/tabs/DocumentRelatedTab';
import type { IntakeCore } from './document-workspace/documentDetailsModel';
import { notifyPaymentReviewChanged } from './document-workspace/paymentReview';
import { Badge, Button, EmptyState, ErrorState } from './ui';
import CurrentDocumentAmount from './CurrentDocumentAmount';
import { useCurrencySettings } from './CurrencySettings';
import { formatDocumentCurrency } from '../lib/currency';
import { useSeriesPaymentPriority } from './useSeriesPaymentPriority';

interface PaymentCandidate {
  id: string;
  payee?: string | null;
  check_number_indicator?: string | null;
  payee_ref?: string | null;
  reviewed_payee_match?: boolean;
  advisory?: boolean;
  amount?: number | null;
  currency?: string | null;
  transaction_date?: string | null;
  status?: 'posted' | 'pending' | null;
  account_display_name?: string | null;
  account_last_four?: string | null;
  category_name?: string | null;
  confidence?: string | null;
  score?: number | null;
  rank?: number | null;
  score_gap_basis_points?: number | null;
  match_reasons?: string[];
  can_reject?: boolean;
  can_confirm_conflict?: boolean;
  can_confirm?: boolean;
  covers_total?: boolean;
  recorded?: boolean;
  confirm_warning?: string | null;
  confirm_block_reason?: string | null;
  allocated_actions?: { action_id: number; document_id: number; document_title?: string | null; action_title?: string | null; edge_state?: 'active' | 'proposed' }[];
}

function checkNumberFromText(value: string | null | undefined): string | null {
  const numbers = new Set(
    [...(value || '').matchAll(/\b(?:check|cheque)\s*(?:number|no\.?|#)?\s*(\d{1,12})(?![a-z0-9])/gi)]
      .map((match) => match[1]),
  );
  return numbers.size === 1 ? [...numbers][0] : null;
}

function transactionCheckNumber(candidate: PaymentCandidate): string | null {
  return candidate.check_number_indicator || checkNumberFromText(candidate.payee);
}

interface LinkedPaymentEvidence {
  id: string;
  kind: 'receipt' | 'transaction' | 'other';
  payee: string | null;
  amount: number | null;
  allocated_amount: number | null;
  currency: string | null;
  date: string | null;
  status: string | null;
  account_display_name: string | null;
  account_last_four: string | null;
  link_origin: 'user' | 'automatic' | 'imported';
  document_id: number | null;
  document_title: string | null;
}

interface PaymentSearchContext {
  anchor_date?: string | null;
  due_date?: string | null;
  bill_date?: string | null;
  window_start?: string | null;
  window_end?: string | null;
  amount_tolerance?: number | null;
  date_tolerance_days?: number | null;
  eligible_account_count?: number | null;
  candidate_pool_size?: number | null;
  mode?: 'check' | 'discovery' | null;
  search_amount?: number | null;
  search_amount_tolerance?: number | null;
  scoring_amount?: number | null;
  result_limit?: number | null;
  results_truncated?: boolean | null;
}

type PaymentCheckState =
  | 'unchecked'
  | 'checking'
  | 'posted_match'
  | 'pending_match'
  | 'multiple_matches'
  | 'no_match'
  | 'partial_payment'
  | 'source_unavailable'
  | 'stale'
  | 'conflict'
  | 'possible_double_payment'
  | 'confirmed';

interface PaymentCheck {
  state: PaymentCheckState;
  message?: string | null;
  revision: string;
  candidates: PaymentCandidate[];
  linked_evidence?: LinkedPaymentEvidence[];
  coverage?: { recorded_amount: number; expected_amount: number; currency: string; covers_total: boolean } | null;
  checked_at?: string | null;
  search_context?: PaymentSearchContext | null;
  discovery_available?: boolean;
  search_error_code?: string | null;
  mapping_notice?: string | null;
  dismissed_edits_notice?: string | null;
  last_search?: PaymentDiscoverySearch | null;
}

type PaymentCandidateDecision = 'confirm' | 'reject' | 'reject_all' | 'undo_reject';

type PaymentDiscoverySearch = {
  mode: 'discovery';
  start_date?: string;
  end_date?: string;
  amount_minor?: number;
  amount_tolerance_minor?: number;
  candidate_limit?: number;
};

interface PendingPaymentDecision {
  action: PaymentCandidateDecision;
  candidate?: PaymentCandidate;
  rejectionKey?: string;
}

export type PaymentDismissalUndo = { actionId: number; rejectionKey: string; revision: string; all: boolean };

const RESOLVED_STATUSES = new Set(['completed', 'dismissed', 'not_an_action']);
const OPEN_STATUSES = new Set(['pending', 'acknowledged', 'snoozed']);

type EvidenceBadge = { text: string; tone: 'neutral' | 'present' | 'review' | 'unavailable'; title?: string };

function tagBadge(tag: PaymentTagEvidence | null, loading: boolean, error: string): EvidenceBadge {
  if (loading) return { text: 'Checking', tone: 'neutral' };
  if (tag?.state === 'unavailable' || (error && !tag)) return { text: 'Unavailable', tone: 'unavailable' };
  const found = tag?.suggested || tag?.dismissed;
  if (tag?.state === 'stale') return { text: found ? 'PAID tag · stale' : 'No PAID tag · stale', tone: 'review' };
  if (tag?.state !== 'fresh') return { text: 'Not checked', tone: 'neutral' };
  return found ? { text: 'PAID tag', tone: 'present' } : { text: 'No PAID tag', tone: 'neutral' };
}

function receiptBadge(summary: PaymentReceiptSummary | null): EvidenceBadge {
  if (!summary) return { text: 'Not available', tone: 'neutral' };
  if (summary.status === 'loading') return { text: 'Checking', tone: 'neutral' };
  if (summary.status === 'unavailable') return { text: 'Unavailable', tone: 'unavailable' };
  const counts = [
    summary.linked ? `${summary.linked} linked` : '',
    summary.possible ? `${summary.possible} possible` : '',
  ].filter(Boolean);
  if (summary.linked) return { text: counts.join(' · '), tone: 'present' };
  if (summary.possible) return { text: counts.join(' · '), tone: 'review' };
  if (summary.status === 'limited') return { text: '0 linked · 0 possible', tone: 'neutral' };
  return { text: 'None found', tone: 'neutral' };
}

function hasRecordedPartialPayment(check: PaymentCheck): boolean {
  return Boolean(check.coverage && check.coverage.recorded_amount > 0 && !check.coverage.covers_total);
}

function transactionBadge(check: PaymentCheck | null, loading: boolean, error: string, linked: boolean): EvidenceBadge {
  if (!linked) return { text: 'No obligation', tone: 'neutral' };
  if (loading || check?.state === 'checking') return { text: 'Checking', tone: 'neutral' };
  if (check?.state === 'source_unavailable' || (!check && error)) return { text: 'Unavailable', tone: 'unavailable' };
  if (error) return { text: 'Review needed', tone: 'review' };
  if (!check || check.state === 'unchecked') return { text: 'Not checked', tone: 'neutral' };
  const recorded = check.candidates.filter((candidate) => candidate.recorded).length;
  const possible = check.candidates.filter((candidate) => !candidate.recorded).length;
  const counts = [
    recorded ? `${recorded} matched` : '',
    possible ? `${possible} possible` : '',
  ].filter(Boolean);
  if (check.state === 'stale') return { text: [...counts, 'Stale'].join(' · '), tone: 'review' };
  if (check.state === 'conflict') return { text: [...counts, 'Conflict'].join(' · '), tone: 'review' };
  if (check.state === 'possible_double_payment') return { text: [...counts, 'Possible double payment'].join(' · '), tone: 'review' };
  if (check.state === 'partial_payment' && hasRecordedPartialPayment(check)) return {
    text: [...counts, 'Partial'].join(' · '),
    tone: 'review',
    title: `Recorded posted payments: ${formatCurrency(check.coverage!.recorded_amount, check.coverage!.currency)} of ${formatCurrency(check.coverage!.expected_amount, check.coverage!.currency)}.`,
  };
  if (check.coverage?.covers_total && check.coverage.recorded_amount > 0) return {
    text: 'Coverage',
    tone: 'present',
    title: `Recorded posted payments: ${formatCurrency(check.coverage.recorded_amount, check.coverage.currency)} of ${formatCurrency(check.coverage.expected_amount, check.coverage.currency)}.`,
  };
  if (possible) return { text: counts.join(' · '), tone: 'review' };
  if (check.state === 'no_match') return { text: recorded ? `${recorded} matched · no new matches` : 'No matches', tone: recorded ? 'present' : 'neutral' };
  if (check.state === 'confirmed') return { text: recorded ? `${recorded} matched` : 'Confirmed', tone: 'present' };
  if (recorded) return { text: counts.join(' · '), tone: 'present' };
  return { text: 'Review results', tone: 'review' };
}

function PaymentEvidenceBadge({ label, badge, icon, hideLabel = false }: { label: string; badge: EvidenceBadge; icon: ReactNode; hideLabel?: boolean }) {
  return <span className={`payment-evidence-badge ${badge.tone}`} aria-label={`${label}${badge.text ? `: ${badge.text}` : ''}`} title={badge.title}>{icon}<span>{hideLabel ? badge.text : `${label}${badge.text ? `: ${badge.text}` : ''}`}</span></span>;
}

function isPaymentRevisionConflict(error: unknown): boolean {
  if (!(error instanceof ApiError) || error.status !== 409 || !error.details || typeof error.details !== 'object') return false;
  const details = error.details as { error?: { code?: string }; detail?: { code?: string } };
  const code = details.error?.code ?? details.detail?.code;
  return code === 'payment_check_revision_conflict' || code === 'payment_reconciliation_revision_conflict';
}

function formatDate(value?: string | null) {
  if (!value) return 'No due date';
  const parsed = parseApiDate(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatCurrency(value?: number | null, currency = 'USD') {
  return value == null ? '—' : value.toLocaleString(undefined, { style: 'currency', currency });
}

function formatUrgency(urgency?: string | null) {
  switch (urgency?.toUpperCase()) {
    case 'CRITICAL': return 'Critical';
    case 'HIGH': return 'High';
    case 'MEDIUM': return 'Medium';
    case 'LOW': return 'Low';
    default: return 'Not set';
  }
}

function urgencyTone(urgency?: string | null): 'err' | 'warn' | 'muted' {
  switch (urgency?.toUpperCase()) {
    case 'CRITICAL': return 'err';
    case 'HIGH':
    case 'MEDIUM': return 'warn';
    default: return 'muted';
  }
}

function formatMatchReason(reason: string) {
  if (reason === 'correspondent_payee_mapping') {
    return 'Correspondent: confirmed payee mapping';
  }
  if (reason === 'reviewed_payee_match') return 'Reviewed payee mapping matched';
  const [kind, ...strengthParts] = reason.split('_');
  const labels: Record<string, string> = {
    amount: 'Amount',
    date: 'Date',
    payee: 'Vendor',
    account: 'Account',
  };
  const strengths: Record<string, string> = {
    exact: 'exact',
    strong: 'strong',
    partial: 'partial',
    none: 'no match',
    notprovided: 'not used',
  };
  const strength = strengthParts.join('');
  if (kind === 'payee' && (strength === 'strong' || strength === 'partial')) {
    return `${labels[kind]}: similar (${strength})`;
  }
  return `${labels[kind] || kind}: ${strengths[strength] || strengthParts.join(' ')}`;
}

function nextMondayAtNine() {
  const date = new Date();
  const days = ((8 - date.getDay()) % 7) || 7;
  date.setDate(date.getDate() + days);
  date.setHours(9, 0, 0, 0);
  return date.toISOString();
}

function validActionDraft(draft: DocumentActionDraft) {
  const amount = draft.amount.trim();
  return Boolean(
    draft.title.trim()
    && (draft.action_type !== 'PAY' || amount)
    && (!documentActionFieldSchema(draft.action_type).amount || !amount || (Number.isFinite(Number(amount)) && Number(amount) >= 0)),
  );
}

export default function DocumentActionsPanel({
  actions,
  selectedActionId,
  onSelectAction,
  onSave,
  onConfirm,
  onCreate,
  onStatus,
  onRefresh,
  onActionUpdate,
  busy = false,
  error = '',
  loading = false,
  primaryAction,
  onDirtyChange,
  documentId,
  relatedDocuments,
  triageMode = false,
  inlineActionEditor = false,
  allowChecks = true,
  onBusyChange,
  onPaymentDecision,
  onPaymentDismissal,
  documentTitle,
  onOpenNotes,
  showDocumentPayment = false,
  hideDocumentPayment = false,
}: {
  actions: DocumentAction[];
  selectedActionId: number | null;
  onSelectAction: (actionId: number) => void;
  onSave: (action: DocumentAction, draft: DocumentActionDraft) => Promise<DocumentAction | void>;
  onConfirm?: (action: DocumentAction, draft: DocumentActionDraft, markDone: boolean) => Promise<DocumentAction | void>;
  onCreate: (draft: DocumentActionDraft) => Promise<void>;
  onStatus: (action: DocumentAction, status: DocumentActionStatus, snoozedUntil?: string) => Promise<void>;
  onRefresh: () => Promise<void>;
  onActionUpdate?: (action: DocumentAction) => void;
  busy?: boolean;
  error?: string;
  loading?: boolean;
  primaryAction?: ReactNode;
  onDirtyChange?: (dirty: boolean) => void;
  documentId?: number;
  documentTitle?: string | null;
  relatedDocuments?: RelatedDocument[];
  triageMode?: boolean;
  inlineActionEditor?: boolean;
  allowChecks?: boolean;
  onBusyChange?: (busy: boolean) => void;
  onPaymentDecision?: () => void;
  onPaymentDismissal?: (undo: PaymentDismissalUndo | null) => void;
  onOpenNotes?: () => void;
  showDocumentPayment?: boolean;
  hideDocumentPayment?: boolean;
}) {
  const [sortByUrgency, setSortByUrgency] = useState(false);
  const [editingActionId, setEditingActionId] = useState<number | null>(null);
  const [historyActionId, setHistoryActionId] = useState<number | null>(null);
  const attemptedPaymentSearches = useRef(new Map<number, PaymentDiscoverySearch | undefined>());
  const orderedActions = useMemo(
    () => sortByUrgency ? sortDocumentActionsByUrgency(actions) : actions,
    [actions, sortByUrgency],
  );
  const selectedAction = useMemo(
    () => orderedActions.find((action) => action.id === selectedActionId) ?? orderedActions[0] ?? null,
    [orderedActions, selectedActionId],
  );
  const [draft, setDraft] = useState<DocumentActionDraft>(() => documentActionDraft(selectedAction));
  const draftBase = useRef(selectedAction);
  const [newActionOpen, setNewActionOpen] = useState(false);
  const [newAction, setNewAction] = useState<DocumentActionDraft>(() => documentActionDraft());
  const newActionEditedFields = useRef(new Set<keyof DocumentActionDraft>());
  const newActionDefaults = useRef<Partial<DocumentActionDraft>>({});
  const [defaultsLoading, setDefaultsLoading] = useState(false);
  const [defaultsError, setDefaultsError] = useState('');
  const [suggestionBusy, setSuggestionBusy] = useState(false);
  const [noteDirty, setNoteDirty] = useState(false);
  const [createError, setCreateError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [confirmNotAction, setConfirmNotAction] = useState<DocumentAction | null>(null);
  const [paymentCheck, setPaymentCheck] = useState<PaymentCheck | null>(null);
  const [paymentLoading, setPaymentLoading] = useState(false);
  const [paymentError, setPaymentError] = useState('');
  const [paymentBusy, setPaymentBusy] = useState(false);
  const [paymentUndo, setPaymentUndo] = useState<{ actionId: number; rejectionKey: string; all: boolean } | null>(null);
  const paymentDocumentId = documentId ?? selectedAction?.document_id;
  const [selectionWarning, setSelectionWarning] = useState('');
  const [paymentTag, setPaymentTag] = useState<PaymentTagEvidence | null>(null);
  const [duplicateEvidence, setDuplicateEvidence] = useState<RelatedDuplicateEvidence[]>([]);
  const [relatedPaymentEvidence, setRelatedPaymentEvidence] = useState<RelatedPaymentEvidence[]>([]);
  const [relatedPreview, setRelatedPreview] = useState<{ documentId: number; title: string } | null>(null);
  const [tagLoading, setTagLoading] = useState(false);
  const [tagError, setTagError] = useState('');
  const [receiptMessage, setReceiptMessage] = useState<{ text: string; error: boolean } | null>(null);
  const [receiptSummary, setReceiptSummary] = useState<PaymentReceiptSummary | null>(null);
  const handleReceiptSummary = useCallback((summary: PaymentReceiptSummary) => setReceiptSummary(summary), []);
  const inboxDocuments = allowChecks && receiptSummary && receiptSummary.documentId === (documentId ?? selectedAction?.document_id)
    ? receiptSummary.inboxDocuments : [];
  const inboxOnlyDocuments = inboxDocuments.filter((document) => !document.isReceipt
    && !relatedPaymentEvidence.some((item) => item.document_id === document.id));
  const tagRequest = useRef(0);
  const selectedActionIdRef = useRef(selectedAction?.id);
  selectedActionIdRef.current = selectedAction?.id;

  useEffect(() => {
    if (historyActionId == null || selectedAction?.id !== historyActionId || editingActionId !== historyActionId) return;
    const history = document.querySelector<HTMLDetailsElement>('#selected-action-history');
    if (!history) return;
    history.open = true;
    setHistoryActionId(null);
  }, [editingActionId, historyActionId, selectedAction?.id]);

  useEffect(() => {
    if (!newActionOpen || !documentId) return;
    newActionDefaults.current = {};
    let cancelled = false;
    setDefaultsError('');
    setDefaultsLoading(true);
    void endpoints.intake.documentCore(documentId).then((response) => {
      if (cancelled) return;
      const core = response as IntakeCore;
      const fields = core.document.review_fields || [];
      const firstPayment = !actions.some((action) => normalizeDocumentActionType(action.action_type) === 'PAY');
      const amount = fields.find((field) => field.field_key === 'document_amount')?.value;
      const dueDate = fields.find((field) => field.field_key === 'document_due_date')?.value;
      const defaults: Partial<DocumentActionDraft> = {
        payee_or_owner: core.taxonomies.correspondents.find((item) => item.id === core.document.correspondent)?.name || '',
        ...(firstPayment && amount != null ? { amount: String(amount) } : {}),
        ...(firstPayment && typeof dueDate === 'string' ? { due_date: dueDate.slice(0, 10) } : {}),
      };
      newActionDefaults.current = defaults;
      setNewAction((current) => ({
        ...current,
        ...Object.fromEntries(Object.entries(defaults).filter(([field]) =>
          !newActionEditedFields.current.has(field as keyof DocumentActionDraft)
          && (current.action_type === 'PAY' || !['amount', 'due_date'].includes(field)))),
      }));
    }).catch((error: unknown) => {
      if (!cancelled) setDefaultsError(`Document defaults unavailable. Enter the details manually. ${error instanceof Error ? error.message : ''}`);
    }).finally(() => { if (!cancelled) setDefaultsLoading(false); });
    return () => { cancelled = true; };
  }, [newActionOpen, documentId]);

  const dismissSuggestion = async (suggestion: ActionFieldSuggestion) => {
    if (!selectedAction) return;
    setSuggestionBusy(true);
    setSaveError('');
    try {
      const updated = await endpoints.actionQueue.updateAction(String(selectedAction.id), {
        version: selectedAction.version, dismiss_suggestion_id: suggestion.id,
      });
      if (onActionUpdate) onActionUpdate(updated);
      else await onRefresh();
    } catch (error) {
      setSaveError(error instanceof Error ? error.message : 'Could not dismiss this suggestion. Refresh and try again.');
    } finally {
      setSuggestionBusy(false);
    }
  };

  const createNewAction = async (addAnother = false) => {
    setCreateError('');
    try {
      await onCreate(newAction);
      newActionDefaults.current = {};
      newActionEditedFields.current = new Set(addAnother
        ? ['amount', 'due_date', 'payee_or_owner', 'reference', 'item_identifier'] : []);
      setNewAction(addAnother
        ? { ...documentActionDraft(), action_type: 'PAY', payee_or_owner: newAction.payee_or_owner }
        : documentActionDraft());
      setNewActionOpen(addAnother);
    } catch (error) {
      setCreateError(error instanceof Error ? error.message : 'Could not add action.');
    }
  };

  useEffect(() => {
    onBusyChange?.(paymentBusy || tagLoading);
    return () => onBusyChange?.(false);
  }, [onBusyChange, paymentBusy, tagLoading]);

  useEffect(() => {
    const previous = draftBase.current;
    const hasDraft = previous && JSON.stringify(draft) !== JSON.stringify(documentActionDraft(previous));
    if (previous?.id === selectedAction?.id && hasDraft
      && JSON.stringify(draft) !== JSON.stringify(documentActionDraft(selectedAction))) return;
    draftBase.current = selectedAction;
    setDraft(documentActionDraft(selectedAction));
    setReceiptMessage(null);
  }, [selectedAction]);

  useEffect(() => {
    const tracker = tagRequest;
    const requestId = ++tracker.current;
    setPaymentTag(selectedAction?.payment_tag ?? null);
    setDuplicateEvidence(selectedAction?.related_duplicate_evidence ?? []);
    setRelatedPaymentEvidence(selectedAction?.related_payment_evidence ?? []);
    setRelatedPreview(null);
    setTagError('');
    setTagLoading(false);
    if (triageMode) return;
    if (!selectedAction || normalizeDocumentActionType(selectedAction.action_type) !== 'PAY'
      || !OPEN_STATUSES.has((selectedAction.status || 'pending').toLowerCase())) return;
    setTagLoading(true);
    void endpoints.actionQueue.refreshPaymentTag(String(selectedAction.id))
      .then((response) => {
        if (requestId === tracker.current) {
          setPaymentTag(response.payment_tag);
          setDuplicateEvidence(response.related_duplicate_evidence ?? []);
          setRelatedPaymentEvidence(response.related_payment_evidence ?? []);
        }
      })
      .catch(() => {
        if (requestId === tracker.current) {
          setPaymentTag((current) => current ? { ...current, state: 'unavailable' } : null);
          setTagError('Paperless tags are unavailable. Try refreshing.');
        }
      })
      .finally(() => {
        if (requestId === tracker.current) setTagLoading(false);
      });
    return () => { tracker.current++; };
  }, [selectedAction, triageMode]);

  useEffect(() => {
    setPaymentCheck(null);
    setPaymentError('');
    if (!selectedAction || normalizeDocumentActionType(selectedAction.action_type) !== 'PAY' || !selectedAction.obligation_id) return;
    let cancelled = false;
    setPaymentLoading(true);
    void endpoints.actionQueue.paymentCheck(String(selectedAction.id))
      .then((response) => {
        if (!cancelled) setPaymentCheck((response as { payment_check?: PaymentCheck }).payment_check ?? null);
      })
      .catch((requestError) => {
        if (!cancelled) setPaymentError(requestError instanceof Error ? requestError.message : 'Payment status is unavailable.');
      })
      .finally(() => {
        if (!cancelled) setPaymentLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedAction]);

  const dirty = Boolean(selectedAction && JSON.stringify(draft) !== JSON.stringify(documentActionDraft(draftBase.current)));
  const newActionDirty = newActionOpen && JSON.stringify(newAction) !== JSON.stringify(documentActionDraft());
  const valid = validActionDraft(draft);

  const confirmSuggestedAction = (action: DocumentAction, markDone: boolean) => {
    if (!onConfirm) return;
    const currentDraft = selectedAction?.id === action.id ? draft : documentActionDraft(action);
    const base = selectedAction?.id === action.id ? (draftBase.current ?? action) : action;
    setSaveError('');
    void onConfirm(base, currentDraft, markDone).then((updated) => {
      if (updated && updated.id === selectedActionIdRef.current) {
        draftBase.current = updated;
        setDraft((current) => JSON.stringify(current) === JSON.stringify(currentDraft)
          ? documentActionDraft(updated) : current);
      }
    }).catch((error: unknown) => {
      setSaveError(error instanceof Error ? error.message : 'Could not confirm action.');
    });
  };

  useEffect(() => {
    onDirtyChange?.(dirty || newActionDirty || noteDirty);
  }, [dirty, newActionDirty, noteDirty, onDirtyChange]);

  useEffect(() => {
    if (!selectedAction || paymentCheck?.state !== 'checking') return;
    let cancelled = false;
    const poll = window.setInterval(() => {
      void endpoints.actionQueue.paymentCheck(String(selectedAction.id))
        .then((response) => {
          if (!cancelled) {
            setPaymentCheck((response as { payment_check?: PaymentCheck }).payment_check ?? null);
            setPaymentError('');
          }
        })
        .catch((requestError) => {
          if (!cancelled) setPaymentError(requestError instanceof Error ? requestError.message : 'Could not refresh payment status.');
        });
    }, 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(poll);
    };
  }, [paymentCheck?.state, selectedAction]);

  const refreshAfterPaymentConflict = async (actionId: number) => {
    setPaymentCheck(null);
    try {
      const response = await endpoints.actionQueue.paymentCheck(String(actionId)) as { payment_check: PaymentCheck };
      if (selectedActionIdRef.current !== actionId) return;
      setPaymentCheck(response.payment_check);
      setPaymentError('Payment details changed. Review the refreshed results and try again.');
    } catch {
      if (selectedActionIdRef.current !== actionId) return;
      setPaymentError('Payment details changed, but could not be refreshed. Retry the payment check.');
    }
  };

  const checkForPayment = async (search?: PaymentDiscoverySearch) => {
    if (!selectedAction) return;
    const actionId = selectedAction.id;
    attemptedPaymentSearches.current.set(actionId, search);
    void refreshTag(actionId);
    setPaymentBusy(true);
    setPaymentError('');
    try {
      let current = paymentCheck ?? (await endpoints.actionQueue.paymentCheck(String(actionId)) as { payment_check: PaymentCheck }).payment_check;
      const searchKey = search
        ? `:${search.start_date || ''}:${search.end_date || ''}:${search.amount_minor ?? ''}:${search.amount_tolerance_minor ?? ''}:${search.candidate_limit ?? ''}`
        : '';
      for (let attempt = 0; attempt < 2; attempt++) {
        if (selectedActionIdRef.current !== actionId) return;
        if (current.state === 'checking') {
          setPaymentCheck(current);
          return;
        }
        try {
          const response = await endpoints.actionQueue.checkPayment(String(actionId), {
            revision: current.revision,
            idempotency_key: `${search ? 'owl-find-more-payment' : 'owl-check-payment'}:${actionId}:${current.revision}${searchKey}`,
            ...(search ? { search } : {}),
          }) as { payment: PaymentCheck };
          if (selectedActionIdRef.current === actionId) setPaymentCheck(response.payment);
          return;
        } catch (requestError) {
          if (selectedActionIdRef.current !== actionId) return;
          if (!isPaymentRevisionConflict(requestError)) throw requestError;
          if (attempt === 1) {
            await refreshAfterPaymentConflict(actionId);
            return;
          }
          setPaymentCheck(null);
          try {
            current = (await endpoints.actionQueue.paymentCheck(String(actionId)) as { payment_check: PaymentCheck }).payment_check;
          } catch {
            if (selectedActionIdRef.current === actionId) {
              setPaymentError('Payment details changed, but could not be refreshed. Retry the payment check.');
            }
            return;
          }
          if (selectedActionIdRef.current !== actionId) return;
          setPaymentCheck(current);
        }
      }
    } catch (requestError) {
      if (selectedActionIdRef.current === actionId) {
        setPaymentError(requestError instanceof Error ? requestError.message : 'Could not check for payment.');
      }
    } finally {
      setPaymentBusy(false);
      if (documentId) notifyPaymentReviewChanged(documentId);
    }
  };

  const refreshTag = async (actionId: number) => {
    const requestId = ++tagRequest.current;
    setTagLoading(true);
    setTagError('');
    try {
      const response = await endpoints.actionQueue.refreshPaymentTag(String(actionId));
      if (requestId === tagRequest.current) {
        setPaymentTag(response.payment_tag);
        setDuplicateEvidence(response.related_duplicate_evidence ?? []);
        setRelatedPaymentEvidence(response.related_payment_evidence ?? []);
      }
    } catch {
      if (requestId === tagRequest.current) {
        setPaymentTag((current) => current ? { ...current, state: 'unavailable' } : null);
        setTagError('Paperless tags are unavailable. Try refreshing.');
      }
    } finally {
      if (requestId === tagRequest.current) setTagLoading(false);
    }
  };

  const dismissTag = async (actionId: number) => {
    const requestId = ++tagRequest.current;
    setTagLoading(true);
    setTagError('');
    try {
      const response = await endpoints.actionQueue.dismissPaymentTag(String(actionId));
      if (requestId === tagRequest.current) setPaymentTag(response.payment_tag);
      if (triageMode) {
        onPaymentDecision?.();
        await onRefresh();
      }
    } catch {
      if (requestId === tagRequest.current) setTagError('Could not dismiss this suggestion. Try again.');
    } finally {
      if (requestId === tagRequest.current) setTagLoading(false);
    }
  };

  const reviewPaymentCandidate = async (decision: PendingPaymentDecision) => {
    if (!selectedAction || !paymentCheck) return;
    const evidenceId = decision.candidate?.id;
    const actionId = selectedAction.id;
    const idempotencyKey = [
      'owl-review-payment',
      decision.action,
      actionId,
      paymentCheck.revision,
      evidenceId || 'all',
    ].join(':');
    setPaymentBusy(true);
    setPaymentError('');
    try {
      const response = await endpoints.actionQueue.reviewPaymentCandidate(
        String(actionId),
        {
          action: decision.action,
          revision: paymentCheck.revision,
          idempotency_key: idempotencyKey,
          ...(evidenceId ? { evidence_id: evidenceId } : {}),
          ...(decision.rejectionKey ? { rejection_key: decision.rejectionKey } : {}),
        },
      ) as { payment_check: PaymentCheck };
      if (selectedActionIdRef.current !== actionId) return;
      setPaymentCheck(response.payment_check);
      setPaymentUndo(decision.action === 'reject' || decision.action === 'reject_all'
        ? { actionId, rejectionKey: idempotencyKey, all: decision.action === 'reject_all' }
        : null);
      if (triageMode) {
        onPaymentDismissal?.(decision.action === 'reject' || decision.action === 'reject_all'
          ? { actionId, rejectionKey: idempotencyKey, revision: response.payment_check.revision, all: decision.action === 'reject_all' }
          : null);
        onPaymentDecision?.();
      }
      if (triageMode || (decision.action === 'confirm' && decision.candidate?.status === 'posted')) {
        await onRefresh();
      }
    } catch (requestError) {
      if (isPaymentRevisionConflict(requestError)) {
        await refreshAfterPaymentConflict(selectedAction.id);
      } else {
        setPaymentError(requestError instanceof Error ? requestError.message : 'Could not review this payment candidate.');
      }
    } finally {
      setPaymentBusy(false);
      if (documentId) notifyPaymentReviewChanged(documentId);
    }
  };

  const actionEditor = selectedAction ? (
    <ActionForm
      key={selectedAction.id}
      compact
      draft={draft}
      onChange={(next) => {
        if (next.action_type === 'PAY' && draft.action_type !== 'PAY'
          && !next.amount && !selectedAction.human_corrected_fields?.includes('amount')
          && selectedAction.document_amount != null) {
          next = { ...next, amount: String(selectedAction.document_amount) };
        }
        setDraft(next);
      }}
      suggestions={selectedAction.field_suggestions}
      suggestionDisabled={busy || dirty || newActionDirty || suggestionBusy}
      onApplySuggestion={(suggestion) => {
        if (suggestion.field === 'paid_date') return;
        setDraft((current) => ({ ...current, [suggestion.field]: suggestion.value == null ? '' : String(suggestion.value) }));
      }}
      onDismissSuggestion={(suggestion) => void dismissSuggestion(suggestion)}
      footer={(
        <div className="action-save-row">
          <Button
            variant="primary"
            size="sm"
            disabled={!dirty || !valid || busy}
            onClick={() => {
              setSaveError('');
              void onSave(draftBase.current ?? selectedAction, draft).then((updated) => {
                if (updated && updated.id === selectedActionIdRef.current) {
                  draftBase.current = updated;
                  setDraft((current) => JSON.stringify(current) === JSON.stringify(draft)
                    ? documentActionDraft(updated) : current);
                }
              }).catch((error: unknown) => {
                setSaveError(error instanceof Error ? error.message : 'Could not save action.');
              });
            }}
          >
            Save action
          </Button>
          <Button
            size="sm"
            disabled={!dirty || busy}
            onClick={() => {
              draftBase.current = selectedAction;
              setDraft(documentActionDraft(selectedAction));
              setSaveError('');
            }}
          >
            Discard action edits
          </Button>
          <span>{dirty ? 'Unsaved changes' : 'Saved'}</span>
        </div>
      )}
    />
  ) : null;
  const selectedActionContext = selectedAction ? (
    <div className="selected-action-context">
      <div>
        <span>{selectedAction.status === 'not_an_action' ? 'Not an action' : selectedAction.status || 'pending'}</span>
        <span>{selectedAction.origin === 'analysis_proposal' ? 'Suggested · review required' : selectedAction.is_primary === false || selectedAction.origin === 'user' ? 'Manual or split action' : 'Inferred'}</span>
        <span>{formatDate(selectedAction.due_date)}</span>
      </div>
      <strong>{Math.round(selectedAction.confidence ?? 0)}% confidence</strong>
    </div>
  ) : null;

  return (
    <div className="action-workspace-tab">
      <div className="action-set-header">
        <div><strong>Actions on this document</strong><span>Each action has an independent lifecycle.</span></div>
        {!triageMode ? <Button size="sm" onClick={() => {
          newActionEditedFields.current.clear();
          newActionDefaults.current = {};
          if (newActionOpen) {
            setNewAction(documentActionDraft());
            setCreateError('');
          }
          setNewActionOpen((current) => !current);
        }}>
          <Plus size={15} /> {newActionOpen ? 'Cancel' : 'Add action'}
        </Button> : null}
      </div>

      {error ? <ErrorState message={`Actions unavailable: ${error}`} onRetry={() => void onRefresh()} /> : null}
      {loading ? <div className="intake-inline-state"><RefreshCw className="intake-spin" size={15} /> Loading actions…</div> : null}
      {selectionWarning ? <div className="intake-inline-error" role="alert">{selectionWarning}</div> : null}
      {createError ? <div className="intake-inline-error" role="alert">{createError}</div> : null}
      {saveError ? <div className="intake-inline-error" role="alert">{saveError}</div> : null}

      {newActionOpen ? (
        <ActionForm
          draft={newAction}
          onChange={(next) => {
            if (next.action_type === 'PAY' && newAction.action_type !== 'PAY') {
              next = { ...next, ...Object.fromEntries(
                Object.entries(newActionDefaults.current).filter(([field]) =>
                  ['amount', 'due_date'].includes(field)
                  && !newActionEditedFields.current.has(field as keyof DocumentActionDraft)),
              ) };
            }
            for (const field of Object.keys(next) as Array<keyof DocumentActionDraft>) {
              if (next[field] !== newAction[field]) newActionEditedFields.current.add(field);
            }
            setNewAction(next);
          }}
          footer={(
            <div className="action-save-row">
            <Button
              variant="primary"
              size="sm"
              disabled={!validActionDraft(newAction) || busy || dirty}
              onClick={() => void createNewAction()}
            >
              Add action
            </Button>
            {newAction.action_type === 'PAY' ? <Button size="sm"
              disabled={!validActionDraft(newAction) || busy || dirty}
              onClick={() => void createNewAction(true)}>Save and add another payment</Button> : null}
            </div>
          )}
        />
      ) : null}
      {defaultsLoading ? <p role="status">Loading document defaults…</p> : null}
      {newActionOpen && defaultsError ? <p role="alert">{defaultsError}</p> : null}
      {newActionOpen && newAction.action_type === 'PAY' ? <p>Amount and pay-by date are for this payment only. Document details stay unchanged.</p> : null}
      {newActionOpen && dirty ? <p>Save or discard the selected action before adding another.</p> : null}
      {!loading && !error && !actions.length ? (
        <EmptyState title="No action analysis yet" desc="Refresh analysis or add an action manually." />
      ) : null}

      {actions.length ? (
        <div className="action-set-list">
          <div className="action-set-list-header">
            <label className="action-set-sort-control">
              Sort by
              <select
                aria-label="Sort actions"
                value={sortByUrgency ? 'urgency' : 'document'}
                onChange={(event) => setSortByUrgency(event.target.value === 'urgency')}
              >
                <option value="document">Document order</option>
                <option value="urgency">Urgency (highest first)</option>
              </select>
            </label>
          </div>
          {orderedActions.map((action) => (
            <div className={`action-set-row${triageMode || inlineActionEditor ? ' triage-action-row' : ''}`} key={action.id}>
              <button
                type="button"
                className={action.id === selectedAction?.id ? 'active' : ''}
                onClick={() => {
                  if ((dirty || newActionDirty) && action.id !== selectedAction?.id) {
                    setSelectionWarning('Save or discard action edits before switching.');
                    return;
                  }
                  setSelectionWarning('');
                  if (action.id !== selectedAction?.id) setEditingActionId(null);
                  onSelectAction(action.id);
                }}
              >
                <span>
                  <strong><ActionTypeBadge type={action.action_type} /> · {action.title || `Action #${action.id}`}</strong>
                  <span className="action-set-meta">
                    <Badge tone={urgencyTone(action.urgency)}>{formatUrgency(action.urgency)} urgency</Badge>
                    <small>{formatDate(action.due_date)}</small>
                  </span>
                </span>
              </button>
              <span className="action-set-row-status">
                <span>{action.status === 'not_an_action' ? 'Not an action' : action.status || 'pending'}</span>
                {action.confidence != null ? <small>{Math.round(action.confidence)}% confidence</small> : null}
              </span>
              {triageMode || inlineActionEditor ? (
                <Button
                  size="sm"
                  aria-label={`${editingActionId === action.id ? 'Close editor for' : 'Edit'} ${action.title || `action ${action.id}`}`}
                  aria-expanded={editingActionId === action.id}
                  aria-controls={`action-editor-${action.id}`}
                  disabled={busy || newActionDirty || (dirty && editingActionId !== action.id)}
                  onClick={() => {
                    if (editingActionId === action.id) {
                      if (dirty) {
                        setSelectionWarning('Save or discard action edits before closing.');
                        return;
                      }
                      setEditingActionId(null);
                    } else {
                      onSelectAction(action.id);
                      setEditingActionId(action.id);
                    }
                    setSelectionWarning('');
                  }}
                >
                  {editingActionId === action.id ? 'Close editor' : 'Edit'}
                </Button>
              ) : null}
              <div className="action-set-row-outcomes">
              {inlineActionEditor && !RESOLVED_STATUSES.has((action.status || 'pending').toLowerCase()) ? (
                <Button size="sm" disabled={busy || newActionDirty || (dirty && action.id !== selectedAction?.id)}
                  onClick={() => {
                    if (action.action_confirmed === false || (action.action_confirmed == null && action.origin === 'analysis_proposal')) {
                      onSelectAction(action.id);
                      setEditingActionId(action.id);
                    } else if (dirty || newActionDirty) {
                      setSelectionWarning('Save or discard action edits before choosing an outcome.');
                    } else {
                      void onStatus(action, 'completed');
                    }
                  }}>
                  {action.action_confirmed === false || (action.action_confirmed == null && action.origin === 'analysis_proposal') ? 'Review' : 'Mark done'}
                </Button>
              ) : null}
              <ActionOutcomeMenu
                action={action}
                disabled={busy}
                hideMarkDone={Boolean(inlineActionEditor)}
                onStatus={(status, until) => {
                  if (dirty || newActionDirty) {
                    setSelectionWarning('Save or discard action edits before choosing an outcome.');
                    return;
                  }
                  if (status === 'not_an_action') setConfirmNotAction(action);
                  else void onStatus(action, status, until);
                }}
                onHistory={() => {
                  if ((dirty || newActionDirty) && action.id !== selectedAction?.id) {
                    setSelectionWarning('Save or discard the selected action before switching.');
                    return;
                  }
                  onSelectAction(action.id);
                  if (inlineActionEditor) {
                    setEditingActionId(action.id);
                    setHistoryActionId(action.id);
                  } else {
                    document.querySelector<HTMLDetailsElement>('#selected-action-history')?.setAttribute('open', '');
                  }
                }}
              />
              </div>
              {(triageMode || inlineActionEditor) && editingActionId === action.id && selectedAction?.id === action.id ? (
                <div className="action-set-row-editor" id={`action-editor-${action.id}`}>
                  {inlineActionEditor ? selectedActionContext : null}
                  {actionEditor}
                </div>
              ) : null}
              {inlineActionEditor && onConfirm
                && (action.action_confirmed === false || (action.action_confirmed == null && action.origin === 'analysis_proposal')) ? (
                  <div className="action-set-row-confirm">
                    <span>Suggested action</span>
                    <div className="action-confirm-split">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy || newActionDirty || (dirty && selectedAction?.id !== action.id)
                          || !validActionDraft(selectedAction?.id === action.id ? draft : documentActionDraft(action))}
                        onClick={() => confirmSuggestedAction(action, false)}
                      >
                        Confirm action
                      </Button>
                      <Popover.Root>
                        <Popover.Trigger asChild>
                          <Button size="sm" variant="primary" aria-label={`More confirmation options for ${action.title || `action ${action.id}`}`}
                            disabled={busy || newActionDirty || (dirty && selectedAction?.id !== action.id)
                              || !validActionDraft(selectedAction?.id === action.id ? draft : documentActionDraft(action))}>
                            <ChevronDown size={15} aria-hidden="true" />
                          </Button>
                        </Popover.Trigger>
                        <Popover.Portal>
                          <Popover.Content className="workspace-popover" sideOffset={5} align="end">
                            <Popover.Close asChild><button type="button" onClick={() => confirmSuggestedAction(action, true)}>Confirm &amp; mark done</button></Popover.Close>
                          </Popover.Content>
                        </Popover.Portal>
                      </Popover.Root>
                    </div>
                  </div>
                ) : null}
            </div>
          ))}
        </div>
      ) : null}

      {documentId && !hideDocumentPayment && (showDocumentPayment || !selectedAction
        || normalizeDocumentActionType(selectedAction.action_type) !== 'PAY'
        || !selectedAction.obligation_id) ? (
        <DocumentPaymentEvidencePanel
          key={`${documentId}:${selectedAction?.id ?? 'document'}`}
          documentId={documentId}
          compact={inlineActionEditor || triageMode}
          seed={selectedAction ? {
            payee: selectedAction.payee_or_owner || selectedAction.correspondent || '',
            amount: selectedAction.amount == null ? '' : String(selectedAction.amount),
            billDate: selectedAction.document_date || '',
            dueDate: selectedAction.due_date || '',
            reference: selectedAction.reference || '',
          } satisfies DocumentPaymentSeed : undefined}
        />
      ) : null}

      {selectedAction ? (
        <>
          {!inlineActionEditor ? selectedActionContext : null}
          {!triageMode && !inlineActionEditor ? actionEditor : null}
          {normalizeDocumentActionType(selectedAction.action_type) !== 'PAY' && duplicateEvidence.length > 0 && OPEN_STATUSES.has((selectedAction.status || 'pending').toLowerCase()) ? (
            <section className="payment-check-card" aria-label="Possible duplicate evidence">
              <div className="payment-check-heading">
                <div>
                  <span>Possible duplicate evidence</span>
                  <strong>Review related actions before completing</strong>
                </div>
              </div>
              {duplicateEvidence.map((item) => {
                const state = item.tag_state;
                return (
                  <div key={item.document_id}>
                    <p>
                      <a href={endpoints.documents.previewUrl(item.document_id)} target="_blank" rel="noopener noreferrer">
                        Document #{item.document_id} <ExternalLink size={14} />
                      </a>
                      {normalizeDocumentActionType(selectedAction.action_type) === 'PAY'
                        ? ` · ${item.paid ? 'PAID tag found' : state === 'fresh' || state === 'stale' ? 'No PAID tag found' : 'PAID tag not confirmed'}${state === 'unavailable' ? ' (unavailable)' : state === 'stale' ? ' (stale)' : ''}${item.checked_at ? ` · Checked ${formatApiDateTime(item.checked_at)}` : ''}`
                        : ''}
                    </p>
                    {item.completed_actions.map((action) => (
                      <p key={action.id}>Completed: <a href={`/actions/${action.id}`}>{action.title}</a></p>
                    ))}
                  </div>
                );
              })}
              {duplicateEvidence.some((item) => item.paid || item.completed_actions.length > 0) ? (
                <div className="action-save-row">
                  <span>This action might already be complete. Verify the related evidence first.</span>
                  <Button size="sm" variant="primary" disabled={busy || dirty || newActionDirty || tagLoading} onClick={() => void onStatus(selectedAction, 'completed')}>Mark done</Button>
                </div>
              ) : null}
            </section>
          ) : null}
          {normalizeDocumentActionType(selectedAction.action_type) === 'PAY' ? (
              <section className="payment-check-card payment-evidence" aria-label="Payment evidence">
                <div className="payment-evidence-heading">
                  <h3>Payment evidence</h3>
                  <div className="payment-evidence-summary" role="group" aria-label="Evidence summary">
                    <PaymentEvidenceBadge label="Paperless" hideLabel icon={<Tag size={15} aria-hidden="true" />} badge={tagBadge(paymentTag, tagLoading, tagError)} />
                    {!(inlineActionEditor && hideDocumentPayment) ? <PaymentEvidenceBadge label="Receipts" icon={<ReceiptText size={15} aria-hidden="true" />} badge={receiptBadge(
                      allowChecks && receiptSummary?.documentId === (documentId ?? selectedAction.document_id) ? receiptSummary : null,
                    )} /> : null}
                    <PaymentEvidenceBadge label="TRX" icon={<CircleDollarSign size={15} aria-hidden="true" />} badge={transactionBadge(
                      paymentCheck, paymentLoading, paymentError, Boolean(selectedAction.obligation_id),
                    )} />
                    {(relatedPaymentEvidence.length > 0 || inboxOnlyDocuments.length > 0) && OPEN_STATUSES.has((selectedAction.status || 'pending').toLowerCase()) ? (
                      <PaymentEvidenceBadge label="Related" icon={<Link2 size={15} aria-hidden="true" />} badge={{
                        text: '',
                        tone: !inboxOnlyDocuments.length && relatedPaymentEvidence.every((item) => item.completed_actions.length > 0) ? 'present' : 'review',
                      }} />
                    ) : null}
                  </div>
                </div>
                {OPEN_STATUSES.has((selectedAction.status || 'pending').toLowerCase()) ? <>
                <div className="payment-evidence-source">
                  <span className="payment-evidence-label"><Tag size={16} aria-hidden="true" /> Paperless</span>
                  <div className="payment-evidence-status">
                    {paymentTag?.suggested || paymentTag?.dismissed ? <><strong className="payment-paid-tag">PAID</strong><span>{paymentTag.dismissed ? 'Suggestion dismissed' : 'Tagged in Paperless'}</span></> : <span>{paymentTag?.state === 'fresh' || paymentTag?.state === 'stale' ? 'No payment tag' : 'Payment tag not checked'}</span>}
                    {paymentTag?.state === 'stale' ? <small>May be out of date</small> : null}
                    {paymentTag?.checked_at ? <small>Checked {formatApiDateTime(paymentTag.checked_at)}</small> : null}
                  </div>
                  {allowChecks ? <Button size="sm" disabled={tagLoading} onClick={() => void refreshTag(selectedAction.id)}>
                    <RefreshCw size={15} className={tagLoading ? 'spin' : ''} /> {tagLoading ? 'Refreshing…' : 'Refresh tags'}
                  </Button> : null}
                </div>
                {tagError || paymentTag?.state === 'unavailable' ? (
                  <p role="alert">{tagError || 'Paperless tags are unavailable. The last result may be out of date.'}</p>
                ) : null}
                {paymentTag?.suggested ? (
                  <div className="action-save-row">
                    <Button size="sm" variant="primary" disabled={busy || dirty || newActionDirty || tagLoading} onClick={() => void onStatus(selectedAction, 'completed')}>Mark done</Button>
                    <Button size="sm" disabled={tagLoading} onClick={() => void dismissTag(selectedAction.id)}>Dismiss suggestion</Button>
                    {dirty ? <span>Save changes before marking done.</span> : null}
                  </div>
                ) : null}
                </> : null}
                {allowChecks && !(inlineActionEditor && hideDocumentPayment) && (documentId ?? selectedAction.document_id) ? (
                  <div className="payment-evidence-source payment-evidence-documents">
                    <span className="payment-evidence-label"><ReceiptText size={16} /> Receipts</span>
                    {dirty || newActionDirty ? <p>Save or discard action edits before changing receipt links.</p> : null}
                    <fieldset className="payment-evidence-receipts" disabled={dirty || newActionDirty}>
                      <DocumentRelationshipsPanel
                        key={documentId ?? selectedAction.document_id}
                        paymentEvidenceOnly
                        allowAutomaticReceiptLinking={!dirty && !newActionDirty}
                        paymentActionId={selectedAction.id}
                        checkNumbers={(paymentCheck?.candidates || []).flatMap((candidate) => {
                          if (candidate.status !== 'posted' && candidate.status !== 'pending') return [];
                          const number = transactionCheckNumber(candidate);
                          return number ? [number] : [];
                        })}
                        document={{ id: (documentId ?? selectedAction.document_id)!, title: (documentTitle === undefined ? selectedAction.document_title : documentTitle) || 'Document' }}
                        additionalEvidence={relatedDocuments}
                        onPaymentEvidenceSummary={handleReceiptSummary}
                        onToast={(message, tone) => setReceiptMessage({ text: message, error: tone === 'error' })}
                        onChanged={onRefresh}
                      />
                    </fieldset>
                  </div>
                ) : null}
                {receiptMessage ? <p role={receiptMessage.error ? 'alert' : 'status'}>{receiptMessage.text}</p> : null}
                {receiptSummary && receiptSummary.documentId === (documentId ?? selectedAction.document_id) && receiptSummary.status === 'limited' ? (
                  <p role="status">Receipt suggestions may be incomplete. Search Related for more.</p>
                ) : null}
                {selectedAction.obligation_id ? (
            <PaymentCheckPanel
              paymentCheck={paymentCheck}
              documentId={paymentDocumentId ?? undefined}
              error={paymentError}
              loading={paymentLoading}
              busy={paymentBusy || dirty}
              eligible={Boolean(
                selectedAction.amount
                && (selectedAction.payee_or_owner || selectedAction.correspondent)
                && (selectedAction.due_date || selectedAction.document_date),
              )}
              obligationAmount={selectedAction.amount}
              relatedDocuments={relatedDocuments || []}
              allowChecks={allowChecks}
              onCheck={() => void checkForPayment()}
              onRetry={() => {
                if (!selectedAction) return;
                const search = attemptedPaymentSearches.current.has(selectedAction.id)
                  ? attemptedPaymentSearches.current.get(selectedAction.id)
                  : paymentCheck?.last_search ?? undefined;
                void checkForPayment(search);
              }}
              onFindMore={(search) => void checkForPayment(search)}
              onPreviewDocument={(documentId, title) => setRelatedPreview({ documentId, title })}
              onReviewCandidate={(action, candidate) => {
                if (dirty || newActionDirty) {
                  setSelectionWarning('Save or discard action edits before reviewing payment.');
                  return;
                }
                setPaymentError('');
                void reviewPaymentCandidate({ action, candidate });
              }}
            />
                ) : <div className="payment-evidence-source"><span className="payment-evidence-label"><CircleDollarSign size={16} /> Transactions</span><span>No linked payment obligation.</span></div>}
                {selectedAction.obligation_id && allowChecks ? (
                  <CheckWritebackPanel key={selectedAction.id} actionId={selectedAction.id} />
                ) : null}
                {!triageMode && paymentUndo?.actionId === selectedAction.id ? (
                  <div role="status">
                    {paymentUndo.all ? 'Transaction suggestions dismissed.' : 'Transaction dismissed.'}{' '}
                    <Button size="sm" disabled={paymentBusy || dirty} onClick={() => void reviewPaymentCandidate({ action: 'undo_reject', rejectionKey: paymentUndo.rejectionKey })}>Undo</Button>
                  </div>
                ) : null}
                {(relatedPaymentEvidence.length > 0 || inboxOnlyDocuments.length > 0) && OPEN_STATUSES.has((selectedAction.status || 'pending').toLowerCase()) ? (
                  <div className="payment-evidence-source payment-evidence-documents">
                    <span className="payment-evidence-label"><Link2 size={16} aria-hidden="true" /> Related</span>
                    <div className="payment-receipts">
                      {relatedPaymentEvidence.map((item) => {
                        return (
                          <RelatedPaymentDocument key={item.document_id} item={item} documentId={item.document_id} refreshKey={tagRequest.current}
                            inInbox={inboxDocuments.some((document) => document.id === item.document_id)}
                            disabled={busy || dirty || newActionDirty || tagLoading}
                            onPreview={(title) => setRelatedPreview({ documentId: item.document_id, title })}
                            onComplete={() => void onStatus(selectedAction, 'completed')} />
                        );
                      })}
                      {inboxOnlyDocuments.map((document) => (
                        <RelatedPaymentDocument key={document.id} documentId={document.id} inboxDocument={document} inInbox refreshKey={tagRequest.current}
                          disabled={busy || dirty || newActionDirty || tagLoading}
                          onPreview={(title) => setRelatedPreview({ documentId: document.id, title })}
                          onComplete={() => void onStatus(selectedAction, 'completed')} />
                      ))}
                    </div>
                  </div>
                ) : null}
              </section>
            ) : null}
          {relatedPreview ? <DocumentViewerModal documentId={relatedPreview.documentId} title={relatedPreview.title} onClose={() => setRelatedPreview(null)} /> : null}
          <QuickWorkLinks action={selectedAction} />
          {!inlineActionEditor || editingActionId === selectedAction.id ? <>
            <details className="action-disclosure">
              <summary>Why OWL suggested this <ChevronDown size={16} /></summary>
              <p>{selectedAction.ai_reasoning || 'No classifier explanation was recorded.'}</p>
            </details>
            <details className="action-disclosure" id="selected-action-history">
              <summary><span><History size={15} /> Action history</span><ChevronDown size={16} /></summary>
              {selectedAction.history?.length ? (
                <ol>
                  {selectedAction.history.map((event) => (
                    <li key={event.id}>
                      <time>{formatDate(event.created_at)}</time>
                      <span>{event.event_type || `${event.previous_status || 'unknown'} → ${event.new_status || 'unknown'}`}</span>
                      {event.details?.reason ? <span>{event.details.reason}</span> : null}
                      {event.event_type === 'source_replaced' && event.details ? (
                        <span>Source replaced: Paperless #{event.details.previous_document_id} to #{event.details.document_id}</span>
                      ) : null}
                    </li>
                  ))}
                </ol>
              ) : <p>No lifecycle changes have been recorded.</p>}
            </details>
          </> : null}
          {primaryAction}
        </>
      ) : null}

      {documentId ? <DocumentNotesHistory documentId={documentId} onDirtyChange={setNoteDirty}
        mode={onOpenNotes ? 'entry' : 'combined'} onOpenNotes={onOpenNotes} /> : null}

      {confirmNotAction ? (
        <div className="workspace-dialog-backdrop">
          <section role="dialog" aria-modal="true" aria-labelledby="shared-not-action-title" className="workspace-dialog">
            <h2 id="shared-not-action-title">Mark as Not an action?</h2>
            <p>Use this when OWL incorrectly identified work that does not exist. This records classifier feedback without filing or changing the document.</p>
            <div>
              <Button onClick={() => setConfirmNotAction(null)}>Cancel</Button>
              <Button variant="primary" onClick={() => void onStatus(confirmNotAction, 'not_an_action').then(() => setConfirmNotAction(null))}>Save feedback</Button>
            </div>
          </section>
        </div>
      ) : null}

    </div>
  );
}

function RelatedPaymentDocument({
  item,
  documentId,
  inboxDocument,
  inInbox,
  disabled,
  onPreview,
  onComplete,
  refreshKey,
}: {
  item?: RelatedPaymentEvidence;
  documentId: number;
  inboxDocument?: PaymentInboxDocument;
  inInbox: boolean;
  disabled: boolean;
  onPreview: (title: string) => void;
  onComplete: () => void;
  refreshKey?: number;
}) {
  const { defaultCurrency } = useCurrencySettings();
  const [lookup, setLookup] = useState<{ title: string | null; failed: boolean } | null>(null);
  useEffect(() => {
    if (item?.title || inboxDocument?.title) return;
    let cancelled = false;
    setLookup(null);
    void endpoints.documents.metadata(documentId).then(
      (metadata) => {
        if (!cancelled) setLookup({ title: metadata.title || null, failed: !metadata.title });
      },
      () => {
        if (!cancelled) setLookup({ title: null, failed: true });
      },
    );
    return () => { cancelled = true; };
  }, [documentId, item?.title, inboxDocument?.title]);
  const title = item?.title || inboxDocument?.title || lookup?.title || `Document #${documentId}`;
  return (
    <article className="payment-receipt">
      <button type="button" className="payment-receipt-thumb" onClick={() => onPreview(title)} aria-label={`View ${title}`}>
        <img src={endpoints.documents.thumbnailUrl(documentId)} alt="" loading="lazy" />
        <span className="related-thumbnail-label">View</span>
      </button>
      <div>
        <strong>{title}</strong>
        <CurrentDocumentAmount documentId={documentId} prefix=" · " refreshKey={refreshKey} />
        {lookup?.failed && !item?.title && !inboxDocument?.title ? <p role="status">Document title unavailable.</p> : null}
        <div className="payment-related-signals">
          {inInbox ? <span className="payment-evidence-badge review">In Inbox · review metadata</span> : null}
          {item && (item.completed_actions.length ? item.completed_actions.map((completed) => (
            <a className="payment-evidence-badge present" key={completed.id} href={`/actions/${completed.id}`}>
              PAY action done{completed.completed_at ? ` · ${formatDate(completed.completed_at)}` : ''}
              {item.completed_actions.length > 1 && completed.amount != null && defaultCurrency
                ? ` · ${formatDocumentCurrency(completed.amount, null, defaultCurrency)}` : ''}
            </a>
          )) : <>
            {item.open_action ? <span className="payment-evidence-badge neutral">PAY action open</span> : null}
            {item.paid ? <span className="payment-evidence-badge review">PAID tag{item.tag_state === 'stale' ? ' · stale' : item.tag_state === 'unavailable' ? ' · unavailable' : ''}</span> : null}
            {item.obligation_settled ? <span className="payment-evidence-badge review">Obligation settled</span> : null}
            {item.recorded_payments.map((payment, index) => (
              <span className="payment-evidence-badge review" key={`${payment.status}-${payment.date}-${index}`}>
                Payment recorded · {payment.status}{payment.date ? ` · ${formatDate(payment.date)}` : ''}
              </span>
            ))}
          </>)}
        </div>
        <div className="action-save-row">
          <span>{item ? 'May already be paid · Verify first' : 'No known payment evidence · Review in Related'}</span>
          {item ? <Button size="sm" variant="primary" disabled={disabled} onClick={onComplete}>Mark done</Button> : null}
        </div>
      </div>
    </article>
  );
}

function ActionForm({
  draft,
  onChange,
  footer,
  compact = false,
  suggestions = [],
  suggestionDisabled = false,
  onApplySuggestion,
  onDismissSuggestion,
}: {
  draft: DocumentActionDraft;
  onChange: (draft: DocumentActionDraft) => void;
  footer: ReactNode;
  compact?: boolean;
  suggestions?: ActionFieldSuggestion[];
  suggestionDisabled?: boolean;
  onApplySuggestion?: (suggestion: ActionFieldSuggestion) => void;
  onDismissSuggestion?: (suggestion: ActionFieldSuggestion) => void;
}) {
  const { defaultCurrency } = useCurrencySettings();
  const [editing, setEditing] = useState<keyof DocumentActionDraft | null>(null);
  const schema = documentActionFieldSchema(draft.action_type);
  const types: string[] = DOCUMENT_ACTION_TYPES.some((type) => type === draft.action_type)
    ? DOCUMENT_ACTION_TYPES
    : [draft.action_type, ...DOCUMENT_ACTION_TYPES];
  const field = (key: keyof DocumentActionDraft, label: string, input: ReactNode, wide = false) => {
    const matches = suggestions.filter((suggestion) => suggestion.field === key);
    const proposed = matches.length ? <div className="intake-field-suggestions" aria-label={`Suggestions for ${label}`}>
      <span>Suggested:</span>
      {matches.map((suggestion) => <span className="intake-suggestion" key={suggestion.id}>
        <button type="button" disabled={suggestionDisabled} title={suggestion.reason}
          aria-label={`Apply ${suggestion.value ?? 'Not set'} suggestion for ${label}`}
          onClick={() => onApplySuggestion?.(suggestion)}>{suggestion.value ?? 'Not set'}</button>
        <button type="button" className="intake-dismiss-suggestion" disabled={suggestionDisabled}
          aria-label={`Dismiss ${suggestion.value ?? 'Not set'} suggestion for ${label}`}
          onClick={() => onDismissSuggestion?.(suggestion)}><X size={14} aria-hidden="true" /></button>
      </span>)}
      <details><summary>Why suggested?</summary>{matches.map((suggestion) =>
        <p key={suggestion.id}>{suggestion.reason}</p>)}</details>
    </div> : null;
    if (!compact || editing === key) {
      return <div className={wide ? 'wide' : undefined}><label><span>{label}</span>{input}</label>{proposed}</div>;
    }
    return (
      <div className={`action-compact-field${wide ? ' wide' : ''}`}>
        <span>{label}</span>
        <button type="button" aria-label={`Edit ${label}`} onClick={() => setEditing(key)}>
          {key === 'action_type' ? <ActionTypeBadge type={draft.action_type} />
            : key === 'amount' && draft.amount && Number.isFinite(Number(draft.amount))
              ? formatDocumentCurrency(Number(draft.amount), null, defaultCurrency) || draft.amount
              : draft[key] || 'Not set'}
        </button>
        {proposed}
      </div>
    );
  };
  return (
    <div className={`action-workspace-form${compact ? ' action-workspace-form--compact' : ''}`}>
      {field('action_type', 'Type', <select autoFocus={compact && editing === 'action_type'} value={draft.action_type} onChange={(event) => onChange({ ...draft, action_type: event.target.value })}>{types.map((type) => <option key={type}>{type}</option>)}</select>)}
      {compact ? field('urgency', 'Urgency', <select autoFocus={editing === 'urgency'} value={draft.urgency} onChange={(event) => onChange({ ...draft, urgency: event.target.value })}>
        {!draft.urgency ? <option value="" disabled>Not set</option> : null}
        <option value="CRITICAL">Critical</option>
        <option value="HIGH">High</option>
        <option value="MEDIUM">Medium</option>
        <option value="LOW">Low</option>
      </select>) : null}
      {field('title', 'Title', <input autoFocus={compact && editing === 'title'} value={draft.title} onChange={(event) => onChange({ ...draft, title: event.target.value })} />, true)}
      {schema.owner ? field('payee_or_owner', schema.owner, <input autoFocus={compact && editing === 'payee_or_owner'} value={draft.payee_or_owner} onChange={(event) => onChange({ ...draft, payee_or_owner: event.target.value })} />) : null}
      {schema.amount ? (
        field('amount', 'Amount', <CurrencyInput autoFocus={compact && editing === 'amount'} value={draft.amount} onChange={(amount) => onChange({ ...draft, amount })} />)
      ) : null}
      {draft.action_type === 'PAY' && (draft.currency || suggestions.some((suggestion) => suggestion.field === 'currency'))
        ? field('currency', 'Currency', <input maxLength={3} value={draft.currency || ''} onChange={(event) => onChange({ ...draft, currency: event.target.value.toUpperCase() })} />) : null}
      {field('due_date', schema.due, <input autoFocus={compact && editing === 'due_date'} type="date" value={draft.due_date} onChange={(event) => onChange({ ...draft, due_date: event.target.value })} />)}
      {schema.reference ? field('reference', schema.reference, <input autoFocus={compact && editing === 'reference'} value={draft.reference} onChange={(event) => onChange({ ...draft, reference: event.target.value })} />) : null}
      {draft.action_type === 'PAY' ? field('item_identifier', 'Loan/account ID', <input autoFocus={compact && editing === 'item_identifier'} value={draft.item_identifier || ''} onChange={(event) => onChange({ ...draft, item_identifier: event.target.value })} />) : null}
      {field('summary', 'Details', <textarea autoFocus={compact && editing === 'summary'} rows={3} value={draft.summary} onChange={(event) => onChange({ ...draft, summary: event.target.value })} />, true)}
      <div className="wide">{footer}</div>
    </div>
  );
}

function ActionOutcomeMenu({
  action,
  disabled,
  hideMarkDone = false,
  onStatus,
  onHistory,
}: {
  action: DocumentAction;
  disabled: boolean;
  hideMarkDone?: boolean;
  onStatus: (status: DocumentActionStatus, snoozedUntil?: string) => void;
  onHistory: () => void;
}) {
  const resolved = RESOLVED_STATUSES.has((action.status || 'pending').toLowerCase());
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <button type="button" className="action-set-menu-trigger" aria-label={`More outcomes for ${action.title || `action ${action.id}`}`} disabled={disabled}>
          <MoreHorizontal size={18} />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="workspace-popover" sideOffset={5} align="end">
          {resolved ? <button type="button" onClick={() => onStatus('pending')}>Move back to Pending</button> : (
            <>
              {!hideMarkDone ? <button type="button" onClick={() => onStatus('completed')}>Mark done</button> : null}
              <button type="button" onClick={() => onStatus('snoozed', nextMondayAtNine())}>Remind later</button>
              <button type="button" onClick={() => onStatus('not_an_action')}>Not an action</button>
              <button type="button" onClick={() => onStatus('dismissed')}>Won't do</button>
            </>
          )}
          <button type="button" onClick={onHistory}>View history</button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function PaymentCheckPanel({
  paymentCheck,
  documentId,
  error,
  loading,
  busy,
  eligible,
  obligationAmount,
  relatedDocuments,
  allowChecks,
  onCheck,
  onRetry,
  onFindMore,
  onPreviewDocument,
  onReviewCandidate,
}: {
  paymentCheck: PaymentCheck | null;
  documentId?: number;
  error: string;
  loading: boolean;
  busy: boolean;
  eligible: boolean;
  obligationAmount?: number | null;
  relatedDocuments: RelatedDocument[];
  allowChecks: boolean;
  onCheck: () => void;
  onRetry: () => void;
  onFindMore: (search: PaymentDiscoverySearch) => void;
  onPreviewDocument: (documentId: number, title: string) => void;
  onReviewCandidate: (action: PaymentCandidateDecision, candidate?: PaymentCandidate) => void;
}) {
  const { defaultCurrency } = useCurrencySettings();
  const [advancedStartDate, setAdvancedStartDate] = useState('');
  const [advancedEndDate, setAdvancedEndDate] = useState('');
  const [advancedAmount, setAdvancedAmount] = useState('');
  const [advancedTolerance, setAdvancedTolerance] = useState('');
  const [advancedLimit, setAdvancedLimit] = useState('50');
  const [advancedError, setAdvancedError] = useState('');
  const [searchDetailsOpen, setSearchDetailsOpen] = useState(false);
  const { priority, priorityError } = useSeriesPaymentPriority(paymentCheck?.candidates.length ? documentId : undefined);
  const candidates = paymentCheck && !['unchecked', 'checking', 'source_unavailable'].includes(paymentCheck.state)
    ? paymentCheck.candidates
    : [];
  const linkedCheckNumbers = new Set(relatedDocuments.flatMap((document) => {
    if (document.document_type?.trim().toLowerCase() !== 'check - paid'
      || document.payment_evidence_state !== 'active'
      || !document.payment_evidence_manual_precedence) return [];
    const number = checkNumberFromText(document.title || document.document_summary?.title);
    return number ? [number] : [];
  }));
  const hasLinkedPaidCheck = (item: PaymentCandidate) => {
    const number = transactionCheckNumber(item);
    return number !== null && linkedCheckNumbers.has(number);
  };
  const candidate = candidates[0];
  const linkedTransactions = (paymentCheck?.linked_evidence ?? [])
    .filter((item) => item.kind === 'transaction' && !candidates.some((current) => current.id === item.id));
  const otherLinkedEvidence = (paymentCheck?.linked_evidence ?? [])
    .filter((item) => item.kind !== 'transaction');
  const displayCandidates = priority
    ? [...candidates].sort((a, b) => Number(priority(b)) - Number(priority(a)))
    : candidates;
  const prioritized = priority && displayCandidates.some(priority);
  const advisoryCandidate = candidates.find((item) => item.advisory);
  const searchContext = paymentCheck?.search_context;
  const checking = busy || paymentCheck?.state === 'checking';
  const unavailable = !loading && !paymentCheck && Boolean(error);
  const closestResults = paymentCheck?.state === 'no_match';
  const postedResults = paymentCheck?.state === 'posted_match';
  const pendingResults = paymentCheck?.state === 'pending_match';
  const rankedPostedResults = postedResults && candidates.length > 1 && !advisoryCandidate;
  const canFindMore = allowChecks && (
    paymentCheck?.discovery_available ?? Boolean(searchContext?.mode)
  ) && !checking;
  const searchLimitFailure = paymentCheck?.state === 'source_unavailable' && (
    paymentCheck.search_error_code === 'tyrion_bill_match_query_too_broad'
    || paymentCheck.search_error_code === 'tyrion_bill_match_search_limit_exceeded'
  );
  useEffect(() => {
    if (searchLimitFailure) setSearchDetailsOpen(true);
  }, [searchLimitFailure]);
  const searchFailed = Boolean(error) || paymentCheck?.state === 'source_unavailable';
  const hasSearched = Boolean(
    paymentCheck?.checked_at || searchContext || paymentCheck?.discovery_available
    || paymentCheck?.search_error_code || paymentCheck?.last_search
  );
  const findMore = hasSearched && canFindMore;
  const searchLabel = loading ? 'Loading…' : checking ? 'Searching…'
    : searchFailed ? 'Retry search'
    : findMore ? 'Find more' : 'Find transactions';
  const rejectableCount = candidates.filter((item) => item.can_reject ?? (
    closestResults || postedResults || paymentCheck?.state === 'multiple_matches'
  )).length;
  const stateLabel: Record<PaymentCheckState, string> = {
    unchecked: allowChecks ? 'Ready to check' : 'No transaction evidence yet',
    checking: 'Checking accounts',
    posted_match: advisoryCandidate ? 'Leading posted candidate' : 'Posted payment found',
    pending_match: advisoryCandidate ? 'Leading pending candidate' : 'Pending payment candidate',
    multiple_matches: 'Multiple possible payments',
    no_match: 'No payment found',
    partial_payment: paymentCheck && hasRecordedPartialPayment(paymentCheck) ? 'Partial payment recorded' : 'Transactions need review',
    source_unavailable: searchLimitFailure ? 'Payment search incomplete' : 'Payment source unavailable',
    stale: 'Payment result is stale',
    conflict: 'Conflicting payment evidence',
    possible_double_payment: 'Possible double payment',
    confirmed: 'Payment confirmed',
  };
  const submitAdvancedSearch = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setAdvancedError('');
    const amount = advancedAmount.trim() ? Number(advancedAmount) : undefined;
    const tolerance = advancedTolerance.trim() ? Number(advancedTolerance) : undefined;
    const limit = Number(advancedLimit);
    if (amount !== undefined && (!Number.isFinite(amount) || amount <= 0 || amount > 1_000_000_000)) {
      setAdvancedError('Enter a search amount greater than zero.');
      return;
    }
    if (tolerance !== undefined && (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 10_000)) {
      setAdvancedError('Search tolerance must be between $0.00 and $10,000.00.');
      return;
    }
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) {
      setAdvancedError('Choose a result limit from 1 to 50.');
      return;
    }
    if (advancedStartDate && advancedEndDate) {
      const start = new Date(`${advancedStartDate}T00:00:00Z`);
      const end = new Date(`${advancedEndDate}T00:00:00Z`);
      if (start > end) {
        setAdvancedError('The start date must be on or before the end date.');
        return;
      }
      if ((end.getTime() - start.getTime()) / 86_400_000 >= 3660) {
        setAdvancedError('The search period cannot exceed 3,660 inclusive days.');
        return;
      }
    }
    const amountMinor = amount === undefined ? undefined : Math.round(amount * 100);
    const amountToleranceMinor = tolerance === undefined ? undefined : Math.round(tolerance * 100);
    onFindMore({
      mode: 'discovery',
      ...(advancedStartDate ? { start_date: advancedStartDate } : {}),
      ...(advancedEndDate ? { end_date: advancedEndDate } : {}),
      ...(amountMinor !== undefined ? { amount_minor: amountMinor } : {}),
      ...(amountToleranceMinor !== undefined
        ? { amount_tolerance_minor: amountToleranceMinor }
        : {}),
      candidate_limit: limit,
    });
  };
  return (
    <section className={`payment-transactions state-${paymentCheck?.state || 'unchecked'}`} aria-label="Payment check" tabIndex={-1}>
      <div className="payment-check-heading">
        <span className="payment-evidence-label"><CircleDollarSign size={16} /> Transactions</span>
        {candidates.length ? <small className="payment-candidate-count">Review {candidates.length} {candidates.length === 1 ? 'transaction' : 'transactions'}</small> : null}
        <div className="payment-transaction-status" aria-live="polite">{loading ? 'Loading payment status…' : unavailable ? 'Payment status unavailable' : stateLabel[paymentCheck?.state || 'unchecked']}</div>
        <div className="payment-check-controls">
          <Button size="sm" variant="ghost" aria-expanded={searchDetailsOpen} aria-controls="action-payment-search-details"
            onClick={() => setSearchDetailsOpen((open) => !open)}>
            Search details <ChevronDown size={15} />
          </Button>
          {allowChecks ? <Button
            size="sm" disabled={!eligible || loading || checking}
            onClick={searchFailed ? onRetry
              : findMore ? () => onFindMore({ mode: 'discovery', candidate_limit: 50 })
              : onCheck}
          >
            <RefreshCw size={15} className={checking ? 'spin' : ''} /> {searchLabel}
          </Button> : null}
          {paymentCheck?.checked_at ? <small>Last checked {formatApiDateTime(paymentCheck.checked_at)}</small> : null}
        </div>
      </div>
      {searchDetailsOpen ? (
        <div className="payment-search-details" id="action-payment-search-details">
          {searchContext ? (
            <dl className="payment-search-context" aria-label="Payment search scope">
                {searchContext.mode ? <div><dt>Last search</dt><dd>{searchContext.mode === 'discovery' ? 'Find more' : 'Payment check'}</dd></div> : null}
                {searchContext.eligible_account_count != null ? <div><dt>Accounts searched</dt><dd>{searchContext.eligible_account_count}</dd></div> : null}
                {searchContext.candidate_pool_size != null ? <div><dt>Transactions evaluated</dt><dd>{searchContext.candidate_pool_size}</dd></div> : null}
                {searchContext.window_start && searchContext.window_end ? <div><dt>Search period</dt><dd>{formatDate(searchContext.window_start)}–{formatDate(searchContext.window_end)}</dd></div> : null}
                {searchContext.search_amount != null ? (
                  <div><dt>Search amount</dt><dd>{formatDocumentCurrency(searchContext.search_amount, candidate?.currency, defaultCurrency) || 'Currency unavailable'}{searchContext.search_amount_tolerance != null ? ` ± ${formatDocumentCurrency(searchContext.search_amount_tolerance, candidate?.currency, defaultCurrency) || 'Currency unavailable'}` : ''}</dd></div>
                ) : null}
                {searchContext.scoring_amount != null ? <div><dt>Scored against bill</dt><dd>{formatDocumentCurrency(searchContext.scoring_amount, candidate?.currency, defaultCurrency) || 'Currency unavailable'}</dd></div> : null}
                {searchContext.amount_tolerance != null ? <div><dt>Amount tolerance</dt><dd>{formatDocumentCurrency(searchContext.amount_tolerance, candidate?.currency, defaultCurrency) || 'Currency unavailable'}</dd></div> : null}
                {searchContext.result_limit != null ? <div><dt>Maximum results</dt><dd>{searchContext.result_limit}{searchContext.results_truncated ? ' · more available' : ''}</dd></div> : null}
            </dl>
          ) : null}
          {paymentCheck?.mapping_notice ? <p className="payment-mapping-notice" role="note">{paymentCheck.mapping_notice}</p> : null}
          {paymentCheck?.dismissed_edits_notice ? <p className="payment-mapping-notice" role="note">{paymentCheck.dismissed_edits_notice}</p> : null}
          {priorityError ? <p role="status">Series payment settings unavailable; transactions retain their search order.</p> : null}
          {prioritized ? <p>Paid From details prioritize these accounts, but do not verify account identity.</p> : null}
          <p>Search criteria affect retrieval only; matching evidence leaves the action open.</p>
          {canFindMore ? <form onSubmit={submitAdvancedSearch}>
              <div className="payment-document-criteria">
                <label>
                  Start date
                  <input type="date" value={advancedStartDate} onChange={(event) => setAdvancedStartDate(event.target.value)} max={new Date().toISOString().slice(0, 10)} />
                </label>
                <label>
                  End date
                  <input type="date" value={advancedEndDate} onChange={(event) => setAdvancedEndDate(event.target.value)} max={new Date().toISOString().slice(0, 10)} />
                </label>
                <label>
                  Search amount (optional)
                  <input type="number" min="0.01" max="1000000000" step="0.01" value={advancedAmount} onChange={(event) => setAdvancedAmount(event.target.value)} placeholder="Use bill amount" />
                </label>
                <label>
                  Search tolerance (optional)
                  <input type="number" min="0" max="10000" step="0.01" value={advancedTolerance} onChange={(event) => setAdvancedTolerance(event.target.value)} placeholder="Use default" />
                </label>
                <label>
                  Maximum results
                  <input type="number" min="1" max="50" step="1" value={advancedLimit} onChange={(event) => setAdvancedLimit(event.target.value)} />
                </label>
              </div>
              {advancedError ? <p role="alert">{advancedError}</p> : null}
              <Button size="sm" type="submit" disabled={!eligible || loading || checking}>Search with these criteria</Button>
          </form> : null}
        </div>
      ) : null}
      {error || paymentCheck?.message ? <p role={error ? 'alert' : 'status'}>{error || paymentCheck?.message}</p> : null}
      {otherLinkedEvidence.length ? (
        <section className="payment-linked-evidence" aria-label="Linked payment evidence">
          <strong>Linked evidence</strong>
          <p>Links are evidence, not proof of payment.</p>
          <ul>
            {otherLinkedEvidence.map((item) => {
              const documentId = item.document_id;
              const documentTitle = item.document_title || (documentId != null ? `Document #${documentId}` : null);
              const origin = { user: 'User-linked', automatic: 'Automatically linked', imported: 'Imported link' }[item.link_origin];
              const formatAmount = (amount: number) => {
                const formatted = formatDocumentCurrency(amount, item.currency, defaultCurrency);
                return formatted ? `${formatted}${item.currency ? '' : ' (assumed)'}` : `${amount.toLocaleString()} (currency unknown)`;
              };
              return (
                <li key={item.id}>
                  <div>
                    <strong>{item.kind === 'receipt' ? 'Receipt' : item.kind === 'transaction' ? 'Transaction' : 'Other evidence'}</strong>
                    {documentTitle && documentId != null ? (
                      <> · <button type="button" className="payment-linked-document" onClick={() => onPreviewDocument(documentId, documentTitle)}>{documentTitle}</button></>
                    ) : item.payee ? <> · {item.payee}</> : null}
                  </div>
                  <div>
                    {item.amount != null ? `${formatAmount(item.amount)} · ` : ''}
                    {item.allocated_amount != null && item.allocated_amount !== item.amount ? `Linked amount: ${formatAmount(item.allocated_amount)} · ` : ''}
                    {origin}
                    {item.status ? ` · Source status: ${item.status}` : ''}
                    {item.date ? ` · ${formatTransactionDate(item.date)}` : ''}
                    {item.account_display_name ? ` · ${item.account_display_name}` : ''}
                    {item.account_last_four ? ` · •••• ${item.account_last_four}` : ''}
                  </div>
                </li>
              );
            })}
          </ul>
        </section>
      ) : null}
      {candidates.length || linkedTransactions.length ? (
        <section className="payment-candidate-results payment-candidate-results-compact" aria-label="Payment candidates">
          <p className="payment-candidate-note">Recording a match leaves the action open.</p>
          {advisoryCandidate ? <p className="payment-advisory-note">Leading suggestion is advisory; it is not recorded payment evidence.</p> : null}
          <ol className="payment-candidate-list">
            {displayCandidates.map((item, index) => (
              <li key={item.id} className={item.recorded ? 'recorded' : ''}>
                <div className="payment-candidate-heading">
                <dl className="payment-candidate">
                  <div><dt>Payee</dt><dd>{item.payee || 'Payee not provided'}{item.match_reasons?.includes('payee_exact') ? <Check className="payment-exact" size={14} aria-label="Exact payee" /> : item.match_reasons?.some((reason) => reason === 'payee_strong' || reason === 'payee_partial') ? <Icon iconNode={[['path', { d: 'M4 14c4-8 12 8 16-4', key: 'similar' }]]} className="payment-similar" size={14} role="img" aria-label={item.match_reasons.includes('payee_strong') ? 'Similar payee (strong)' : 'Similar payee (partial)'} /> : null}{item.reviewed_payee_match ? <span className="payment-mapping-evidence">Reviewed mapping</span> : null}{item.advisory ? <span className="payment-advisory-tag">Suggested · advisory</span> : null}{item.recorded ? <span className="payment-recorded">Recorded</span> : null}</dd></div>
                  <div><dt>Amount</dt><dd>{item.amount == null ? 'Not provided' : formatDocumentCurrency(item.amount, item.currency, defaultCurrency) || 'Currency unavailable'}{item.match_reasons?.includes('amount_exact') ? <Check className="payment-exact" size={14} aria-label="Exact amount" /> : null}</dd></div>
                  <div><dt>Date</dt><dd><PaymentTransactionDate value={item.transaction_date} dueDate={searchContext?.due_date} documentDate={searchContext?.bill_date}>{item.match_reasons?.includes('date_exact') ? <Check className="payment-exact" size={14} aria-label="Exact date" /> : null}{item.status !== 'posted' ? <><br />{item.status || 'unknown'}</> : null}</PaymentTransactionDate></dd></div>
                  <div><dt>Account</dt><dd>
                    {item.account_display_name && item.account_display_name.length > 22 ? (
                      <details className="payment-account-name">
                        <summary>{item.account_display_name.slice(0, 22).trimEnd()}…</summary>
                        <span>{item.account_display_name}</span>
                      </details>
                    ) : item.account_display_name || 'Eligible account'}
                    {item.account_last_four ? <span className="payment-account-last-four">•••• {item.account_last_four}</span> : null}
                    {item.match_reasons?.includes('account_exact') ? <Check className="payment-exact" size={14} aria-label="Exact account" /> : null}
                  </dd></div>
                  {item.category_name ? <div><dt>Category</dt><dd>{item.category_name}</dd></div> : null}
                </dl>
                  <details className={`payment-score ${['high', 'medium', 'low'].includes(item.confidence || '') ? item.confidence : 'unscored'}`}>
                    <summary aria-label={`Match reasons for ${item.payee || `candidate ${index + 1}`}: ${item.score == null ? 'unscored' : `${item.score.toFixed(0)}% score`}`}>{item.score == null ? 'Unscored' : `${item.score.toFixed(0)}%`}</summary>
                    <ul className="payment-match-reasons" aria-label={`Match signals for ${item.payee || `candidate ${index + 1}`}`}>
                      {(item.match_reasons || []).length ? (item.match_reasons || []).map((reason) => (
                        <li key={reason}>{formatMatchReason(reason)}</li>
                      )) : <li>No match reasons provided.</li>}
                    </ul>
                    <p className="payment-match-explanation">Score ranks a suggestion; it is not proof of payment.</p>
                  </details>
                </div>
                {hasLinkedPaidCheck(item) ? (
                  <p>Same check number as a linked paid check · verify the account, amount, and date.</p>
                ) : null}
                {item.can_reject || item.can_confirm || closestResults || postedResults || paymentCheck?.state === 'multiple_matches' ? (
                  <div className="payment-candidate-actions">
                    {(item.can_reject ?? (closestResults || postedResults || paymentCheck?.state === 'multiple_matches')) ? (
                    <Button
                      variant="ghost"
                      size="sm"
                      aria-label="Not a match"
                      title="Not a match"
                      disabled={busy}
                      onClick={() => onReviewCandidate('reject', item)}
                    >
                      <X size={16} aria-hidden="true" />
                    </Button>
                    ) : null}
                    {(item.can_confirm ?? ((paymentCheck?.state === 'conflict' && item.can_confirm_conflict) || (
                      (closestResults || postedResults || (pendingResults && item.can_reject) || paymentCheck?.state === 'multiple_matches')
                      && (item.status === 'posted' || item.status === 'pending')
                      && (!item.currency || item.currency.toUpperCase() === 'USD')
                      && obligationAmount != null && item.amount != null && item.amount >= obligationAmount
                    ))) ? (
                    <Button
                      variant="primary"
                      size="sm"
                      aria-label={item.status === 'pending' ? 'Confirm pending match' : 'Confirm match'}
                      title={item.status === 'pending' ? 'Confirm pending match' : 'Confirm match'}
                      disabled={busy}
                      onClick={() => onReviewCandidate('confirm', item)}
                    >
                      <Check size={16} aria-hidden="true" />
                    </Button>
                    ) : null}
                  </div>
                ) : null}
                {item.confirm_warning ? (
                  <p className="payment-candidate-warning" role="status">
                    {item.confirm_warning}
                    {item.allocated_actions?.map((allocated) => (
                      <span key={allocated.action_id}> {allocated.edge_state === 'proposed' ? 'Suggested for' : 'Linked to'} <a href={`/actions/${allocated.action_id}`}>{allocated.action_title || 'Action'}</a> — {allocated.document_title || `Document #${allocated.document_id}`} (document #{allocated.document_id}).</span>
                    ))}
                  </p>
                ) : null}
                {item.confirm_block_reason ? (
                  <p className="payment-candidate-note">{item.confirm_block_reason}
                  </p>
                ) : null}
              </li>
            ))}
            {linkedTransactions.map((item) => {
              const formatAmount = (amount: number) => formatDocumentCurrency(amount, item.currency, defaultCurrency)
                || `${amount.toLocaleString()} (currency unknown)`;
              return (
                <li key={`linked-${item.id}`} className="recorded payment-candidate-linked">
                  <div className="payment-candidate-heading">
                    <dl className="payment-candidate">
                      <div><dt>Payee</dt><dd>{item.payee || 'Payee not provided'}</dd></div>
                      <div><dt>Amount</dt><dd>{item.amount == null ? 'Not provided' : formatAmount(item.amount)}</dd></div>
                      <div><dt>Date · {item.status || 'status unavailable'}</dt><dd>{item.date ? formatTransactionDate(item.date) : 'Date unavailable'}</dd></div>
                      <div><dt>Account</dt><dd>{item.account_display_name || 'Account unavailable'}{item.account_last_four ? ` · •••• ${item.account_last_four}` : ''}</dd></div>
                    </dl>
                    <span className="payment-linked-source">Linked evidence</span>
                  </div>
                </li>
              );
            })}
          </ol>
        </section>
      ) : paymentCheck?.state === 'no_match' ? (
        <p className="payment-no-candidates">No transaction had enough matching evidence to rank.</p>
      ) : null}
      {rankedPostedResults ? (
        <div className="payment-check-confirm">
          <span>Choose the transaction that belongs to this obligation.</span>
        </div>
      ) : null}
      {candidates.length > 0 ? (
        <div className="payment-check-confirm">
          <span>{rejectableCount ? 'Review each transaction, or dismiss all reviewable suggestions.' : 'No reviewable suggestions to dismiss.'}</span>
          <div className="payment-review-actions">
            <Button
              variant="ghost"
              size="sm"
              disabled={busy || rejectableCount === 0}
              onClick={() => onReviewCandidate('reject_all')}
            >
              Dismiss all
            </Button>
          </div>
        </div>
      ) : null}
    </section>
  );
}

function QuickWorkLinks({ action }: { action: DocumentAction }) {
  const links: Array<{ label: string; href: string }> = [];
  const seen = new Set<string>();
  const addLink = (label: string, value: string) => {
    const href = value.trim();
    if (!href) return;
    let key = href;
    if (/^https?:\/\//i.test(href)) {
      try {
        key = new URL(href).href;
      } catch {
        // Keep malformed existing links distinct rather than guessing their destination.
      }
    }
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ label, href });
  };
  if (action.recommended_cta?.url) addLink(action.recommended_cta.label || 'Open action link', action.recommended_cta.url);
  if (action.extracted_data?.payment_url) addLink('Pay online', action.extracted_data.payment_url);
  if (action.extracted_data?.phone) addLink(`Call ${formatActionPhone(action.extracted_data.phone)}`, `tel:${action.extracted_data.phone}`);
  if (action.extracted_data?.email) addLink(`Email ${action.extracted_data.email}`, `mailto:${action.extracted_data.email}`);
  for (const link of action.extracted_data?.links ?? []) {
    if (!/^https?:\/\//i.test(link.url.trim())) continue;
    addLink(link.label || 'Open link', link.url);
  }
  if (!links.length) return null;
  const labelCounts = new Map<string, number>();
  for (const link of links) {
    const label = link.label.trim().toLowerCase();
    labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1);
  }
  return (
    <div className="action-work-links">
      <strong>Do the work</strong>
      <div>{links.map((link) => (
        <a key={link.href} href={link.href} target={/^https?:\/\//i.test(link.href) ? '_blank' : undefined} rel="noopener noreferrer">
          <span>{link.label}{(labelCounts.get(link.label.trim().toLowerCase()) ?? 0) > 1 ? <span className="action-work-link-destination"> {link.href}</span> : null}</span>
          <ExternalLink size={14} />
        </a>
      ))}</div>
      <p>Links and contact details are extracted from this document.</p>
    </div>
  );
}
