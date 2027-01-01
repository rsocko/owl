import { parseApiDate } from '../../../lib/dateTime';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { Link, useSearchParams } from 'react-router-dom';
import { BrowseDocument } from '../../../pages/BrowseDocumentDetail';
import { ChevronLeft, ChevronRight, List, PanelLeft } from 'lucide-react';
import {
  Badge,
  Button,
  Card,
  ConfidenceBadge,
  EmptyState,
  SkeletonLoader,
  Toast,
} from '../../ui';
import EobMatchDetail from '../../EobMatchDetail';
import PaperlessImportDetail from '../../PaperlessImportDetail';
import OrphanDetail from '../../triage/OrphanDetail';
import DocumentPreview from '../../DocumentPreview';
import { endpoints } from '../../../lib/api';
import { importDate } from '../../../lib/paperlessImports';
import type { ContextReviewItem } from '../../../lib/contextReviews';
import { getToastDuration } from '../../../lib/toast';
import { importOperations, isDismissed, useImportOperations } from '../../../lib/importOperations';
import { StatementGroupingDetail } from '../../triage/StatementGroupingDetail';
import DuplicateDetail from '../../../pages/DuplicateDetail';
import OcrFocusInspector from '../../OcrFocusInspector';
import { DocumentWorkspaceFrame } from '../../DocumentWorkspace';
import DocumentWorkspaceDocumentView from '../DocumentWorkspaceDocumentView';
import ProposalPaymentEvidence from '../ProposalPaymentEvidence';
import DocumentDetailsEditor from '../DocumentDetailsEditor';
import useUnsavedWorkspaceWarning from '../useUnsavedWorkspaceWarning';
import DocumentOcrTab from '../tabs/DocumentOcrTab';
import { ocrTab } from '../OcrTabLabel';
import { useOcrSummary } from '../../../hooks/useOcrSummary';
import DocumentRelatedTab from '../tabs/DocumentRelatedTab';
import DocumentRelationshipsPanel from '../../DocumentRelationshipsPanel';
import WorkspaceQueueControls from '../WorkspaceQueueControls';
import CurrencyInput from '../../CurrencyInput';
import { formatDocumentCurrency } from '../../../lib/currency';
import { useCurrencySettings } from '../../CurrencySettings';
import '../../../styles/document-workspace-review.css';
import '../../../styles/document-workspace.css';

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

interface TriageItem {
  id: string;
  item_type: string;
  priority: number;
  status: string;
  source: string;
  target_type: string;
  target_id: string;
  reason: string | null;
  metadata: Record<string, unknown> | null;
  deferred_until: string | null;
  resolved_at: string | null;
  resolved_action: string | null;
  created_at: string | null;
  contextReview?: ContextReviewItem['contextReview'];
}

interface QueueResponse {
  items: TriageItem[];
  total: number;
  page: number;
  limit: number;
  context_count: number;
  correspondents: string[];
  errors: Record<string, string>;
}

interface StatsResponse {
  total: number;
  by_type: Record<string, number>;
  by_status: Record<string, number>;
  by_type_status: Record<string, Record<string, number>>;
  pending: number;
}

type ItemTypeFilter = 'all' | 'action_classification' | 'eob_match_review' | 'grouping_anomaly' | 'orphan_document' | 'duplicate_document' | 'ocr_quality_review' | 'naming_review' | 'source_coverage' | 'paperless_import' | 'quick_triage';
type StatusFilter = 'pending' | 'deferred' | 'resolved';
type OcrReviewStatusFilter = '' | 'UNCERTAIN' | 'REVIEW_RECOMMENDED' | 'FAILED';
type ActionTypeFilter = '' | typeof ACTION_TYPES[number];
type ReviewDocumentTab = 'actions' | 'metadata' | 'ocr' | 'related';
type ReviewSort = 'oldest' | 'confidence' | 'priority' | 'recent' | 'due';
type ToastState = { message: string; tone?: 'success' | 'error'; undoId?: string } | null;
type ActionCorrectionDraft = {
  action_type: string;
  title: string;
  summary: string;
  due_date: string;
  amount: string;
};

const ACTION_TYPES = [
  'PAY',
  'RESPOND',
  'SIGN',
  'SCHEDULE',
  'TASK',
  'REVIEW',
  'SHARE',
  'CANCEL',
  'RENEW',
  'DISPUTE',
];

const ITEM_TYPE_FILTERS: ReadonlySet<ItemTypeFilter> = new Set([
  'all',
  'action_classification',
  'eob_match_review',
  'grouping_anomaly',
  'orphan_document',
  'duplicate_document',
  'ocr_quality_review',
  'naming_review',
  'source_coverage',
  'paperless_import',
  'quick_triage',
]);

function itemTypeFilterFromQuery(value: string | null): ItemTypeFilter {
  return value !== null && ITEM_TYPE_FILTERS.has(value as ItemTypeFilter)
    ? value as ItemTypeFilter
    : 'all';
}

function actionCorrectionDraft(item: TriageItem | null): ActionCorrectionDraft | null {
  if (item?.item_type !== 'action_classification') return null;
  const metadata = item.metadata ?? {};
  return {
    action_type: String(metadata.action_type ?? 'REVIEW').toUpperCase(),
    title: String(metadata.title ?? metadata.action_title ?? metadata.document_title ?? ''),
    summary: String(metadata.summary ?? ''),
    due_date: metadata.due_date ? String(metadata.due_date).slice(0, 10) : '',
    amount: metadata.amount == null ? '' : String(metadata.amount),
  };
}

function actionDraftsMatch(
  current: ActionCorrectionDraft | null,
  detected: ActionCorrectionDraft | null,
): boolean {
  if (!current || !detected) return current === detected;
  return Object.keys(current).every(
    (key) => current[key as keyof ActionCorrectionDraft] === detected[key as keyof ActionCorrectionDraft],
  );
}

function actionDraftRequirement(draft: ActionCorrectionDraft, position = 0): string | null {
  const prefix = position > 0 ? `Action ${position + 1}: ` : '';
  if (!(draft.title || '').trim()) return `${prefix}Enter a task name to continue.`;
  if (draft.action_type === 'PAY' && draft.amount === '') {
    return `${prefix}Enter an amount to continue. A due date is optional.`;
  }
  return null;
}

function emptyActionCorrection(): ActionCorrectionDraft {
  return {
    action_type: 'TASK',
    title: '',
    summary: '',
    due_date: '',
    amount: '',
  };
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function timeAgo(value?: string | null) {
  if (!value) return 'Unknown';
  const date = parseApiDate(value);
  if (Number.isNaN(date.getTime())) return value;
  const diff = Math.max(0, Date.now() - date.getTime());
  const mins = Math.floor(diff / 60000);
  if (mins < 60) return mins <= 1 ? 'Just now' : `${mins}m ago`;
  const hours = Math.floor(mins / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days === 1) return '1d ago';
  return `${days}d ago`;
}

function typeLabel(itemType: string): string {
  switch (itemType) {
    case 'action_classification': return 'ACTION';
    case 'eob_match_review': return 'EOB';
    case 'grouping_anomaly': return 'GROUPING';
    case 'orphan_document': return 'ORPHAN';
    case 'duplicate_document': return 'DUPLICATE';
    case 'ocr_quality_review': return 'OCR';
    case 'naming_review': return 'TITLES';
    case 'source_coverage': return 'SERIES';
    case 'paperless_import': return 'IMPORT';
    case 'quick_triage': return 'QUICK TRIAGE';
    default: return itemType.toUpperCase();
  }
}

function typeBadgeTone(itemType: string) {
  switch (itemType) {
    case 'action_classification': return 'warning' as const;
    case 'eob_match_review': return 'info' as const;
    case 'grouping_anomaly': return 'warning' as const;
    case 'orphan_document': return 'danger' as const;
    case 'duplicate_document': return 'warning' as const;
    case 'ocr_quality_review': return 'info' as const;
    case 'naming_review': return 'info' as const;
    case 'source_coverage': return 'info' as const;
    case 'paperless_import': return 'warning' as const;
    case 'quick_triage': return 'info' as const;
    default: return 'muted' as const;
  }
}

function itemTitle(item: TriageItem): string {
  if (item.contextReview) return item.contextReview.title;
  const meta = item.metadata || {};
  if (item.item_type === 'quick_triage') return `Document #${String(meta.document_id ?? item.target_id)} · ${item.reason ?? 'Quick triage'}`;
  if (item.item_type === 'paperless_import') return String(meta.latest_filename || item.reason || 'Paperless import');
  if (item.item_type === 'naming_review') return `Titles: ${String(meta.name || item.target_id)}`;
  if (item.item_type === 'action_classification') {
    return String(meta.title || meta.document_title || `Action #${meta.action_id ?? item.target_id}`);
  }
  if (item.item_type === 'eob_match_review') {
    const eobId = meta.eob_document_id ?? '?';
    const billId = meta.bill_document_id ?? '?';
    const scorePct = typeof meta.score_pct === 'number' ? `${meta.score_pct}%` : '';
    return `EOB #${eobId} ↔ Bill #${billId}${scorePct ? ` (${scorePct})` : ''}`;
  }
  if (item.item_type === 'orphan_document') {
    const provider = meta.provider_name || 'Unknown provider';
    return `Orphan: ${provider} (doc #${meta.document_id ?? item.target_id})`;
  }
  if (item.item_type === 'grouping_anomaly') {
    return `Grouping: ${meta.series_name || item.target_id}`;
  }
  if (item.item_type === 'duplicate_document') {
    const docA = meta.doc_a_id ?? '?';
    const docB = meta.doc_b_id ?? '?';
    const scorePct = typeof meta.score_pct === 'number' ? `${meta.score_pct}%` : '';
    return `Duplicate: #${docA} ↔ #${docB}${scorePct ? ` (${scorePct})` : ''}`;
  }
  if (item.item_type === 'ocr_quality_review') {
    return String(meta.document_title || `Document #${meta.document_id ?? item.target_id}`);
  }
  return `${typeLabel(item.item_type)}: ${item.target_id}`;
}

type QuickReviewDecision = {
  decision: string;
  label: string;
  triage_revision: number;
  suggested_labels?: string[];
  suggestion_signature?: string;
  outcome?: string;
};

function quickReviewDecisions(item: TriageItem): QuickReviewDecision[] {
  const metadata = item.metadata ?? {};
  const values: unknown[] = Array.isArray(metadata.decisions) ? metadata.decisions : [{
    decision: metadata.decision, label: item.reason, triage_revision: metadata.triage_revision,
    suggested_labels: metadata.suggested_labels,
    suggestion_signature: metadata.suggestion_signature, outcome: metadata.outcome,
  }];
  return values.flatMap((value) => {
    if (!value || typeof value !== 'object') return [];
    const entry = value as Record<string, unknown>;
    if (typeof entry.decision !== 'string' || typeof entry.label !== 'string'
      || typeof entry.triage_revision !== 'number' || !Number.isSafeInteger(entry.triage_revision)) return [];
    const suggestedLabels = Array.isArray(entry.suggested_labels)
      ? entry.suggested_labels.filter((label): label is string => typeof label === 'string')
      : [];
    return [{
      decision: entry.decision,
      label: entry.label,
      triage_revision: entry.triage_revision,
      ...(suggestedLabels.length ? { suggested_labels: suggestedLabels } : {}),
      ...(typeof entry.suggestion_signature === 'string' ? { suggestion_signature: entry.suggestion_signature } : {}),
      ...(typeof entry.outcome === 'string' ? { outcome: entry.outcome } : {}),
    }];
  });
}

function itemDocumentId(item: TriageItem): number | null {
  const metadata = item.metadata ?? {};
  const candidates = [
    metadata.document_id,
    metadata.eob_document_id,
    metadata.doc_a_id,
    item.target_type === 'document' ? item.target_id : null,
  ];
  const value = candidates.find((candidate) => candidate != null);
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function ReviewRelatedTab({ item, documentId, onToast }: {
  item: TriageItem;
  documentId: number;
  onToast: (message: string, tone?: 'success' | 'error') => void;
}) {
  return <DocumentRelatedTab><DocumentRelationshipsPanel
    key={documentId}
    document={{
      id: documentId,
      title: itemTitle(item),
      created: typeof item.metadata?.document_date === 'string' ? item.metadata.document_date : null,
      document_type_name: typeof item.metadata?.document_type === 'string' ? item.metadata.document_type : null,
      correspondent: typeof item.metadata?.correspondent === 'string' ? item.metadata.correspondent : null,
    }}
    onToast={onToast}
  /></DocumentRelatedTab>;
}

function inferredDueDate(item: TriageItem): string | null {
  if (item.item_type !== 'action_classification') return null;
  const raw = item.metadata?.due_date;
  if (typeof raw !== 'string') return null;
  const date = raw.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().slice(0, 10) === date ? date : null;
}

function localDate(offset = 0): string {
  const date = new Date();
  date.setHours(0, 0, 0, 0);
  date.setDate(date.getDate() + offset);
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function urgency(item: TriageItem): { rank: number; reason: string } {
  if (!['pending', 'deferred'].includes(item.status)) return { rank: 2, reason: 'Review closed' };
  const due = inferredDueDate(item);
  if (due && due < localDate()) return { rank: 0, reason: 'Inferred overdue · unconfirmed' };
  if (due && due <= localDate(7)) return { rank: 1, reason: 'Inferred due within 7 days · unconfirmed' };
  return { rank: 2, reason: 'Urgency unknown' };
}

function extraFilterLabel(key: 'priority' | 'due' | 'age' | 'correspondent', value: string): string {
  const labels: Record<string, string> = {
    'priority:0': 'Inferred overdue',
    'priority:1': 'Inferred due within 7 days',
    'priority:2': 'Other or unknown urgency',
    'due:overdue': 'Overdue (unconfirmed)',
    'due:soon': 'Within 7 days (unconfirmed)',
    'due:later': 'Later (unconfirmed)',
    'due:unknown': 'No inferred date',
    'due:not-applicable': 'Not an action review',
    'age:week': 'Under 7 days',
    'age:month': '7–29 days',
    'age:older': '30 days or more',
    'age:unknown': 'Unknown review age',
  };
  return labels[`${key}:${value}`] ?? value;
}

function TriageDetailBreadcrumb({ item }: { item: TriageItem }) {
  const typeIcons: Record<string, string> = {
    eob_match_review: '🔗',
    grouping_anomaly: '📊',
    orphan_document: '📎',
    duplicate_document: '📋',
    action_classification: '⚡',
    ocr_quality_review: '🔎',
  };
  const icon = typeIcons[item.item_type] ?? '📄';

  return (
    <div className="triage-detail-breadcrumb">
      <span className="triage-breadcrumb-trail">
        <span className="triage-breadcrumb-segment">Queue</span>
        <span className="triage-breadcrumb-sep">›</span>
        <span className="triage-breadcrumb-segment">
          <Badge tone={typeBadgeTone(item.item_type)}>{icon} {typeLabel(item.item_type)}</Badge>
        </span>
        <span className="triage-breadcrumb-sep">›</span>
        <span className="triage-breadcrumb-segment triage-breadcrumb-current">Item #{item.id}</span>
      </span>
    </div>
  );
}

function MoreActionsMenu({
  onDismiss,
  disabled,
  size,
}: {
  onDismiss: () => void;
  disabled?: boolean;
  size?: 'sm';
}) {
  return (
    <Popover.Root>
      <Popover.Trigger asChild>
        <Button size={size} variant="ghost" disabled={disabled}>More…</Button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content className="triage-more-popover" sideOffset={5} align="end">
          <div className="triage-more-title">Other actions</div>
          <Popover.Close asChild>
            <Button size="sm" variant="ghost" onClick={onDismiss}>
              Dismiss
            </Button>
          </Popover.Close>
          <div className="triage-more-help">Close without deciding whether the suggestion is correct.</div>
          <Popover.Arrow className="triage-more-arrow" />
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}

function reviewActionLabel(action: string): string {
  const labels: Record<string, string> = {
    confirm: 'accept',
    reject: 'reject',
    defer: 'review later',
    dismiss: 'dismiss',
  };
  return labels[action] ?? action;
}

function ActionCorrectionEditor({
  draft,
  index,
  onChange,
}: {
  draft: ActionCorrectionDraft;
  index: number;
  onChange: (draft: ActionCorrectionDraft) => void;
}) {
  const suffix = index === 0 ? '' : ` for action ${index + 1}`;
  return (
    <div className="triage-action-correction">
      <label>
        <span>Action type</span>
        <select
          aria-label={`Corrected action type${suffix}`}
          value={draft.action_type}
          onChange={(event) => onChange({ ...draft, action_type: event.target.value })}
        >
          {ACTION_TYPES.map((type) => <option value={type} key={type}>{type}</option>)}
        </select>
      </label>
      <label>
        <span>Task name</span>
        <input
          aria-label={`Corrected task name${suffix}`}
          value={draft.title}
          onChange={(event) => onChange({ ...draft, title: event.target.value })}
        />
      </label>
      <label className="triage-action-correction-wide">
        <span>Summary</span>
        <textarea
          aria-label={`Corrected summary${suffix}`}
          rows={3}
          value={draft.summary}
          onChange={(event) => onChange({ ...draft, summary: event.target.value })}
        />
      </label>
      <label>
        <span>Due date</span>
        <input
          aria-label={`Corrected due date${suffix}`}
          type="date"
          value={draft.due_date}
          onChange={(event) => onChange({ ...draft, due_date: event.target.value })}
        />
      </label>
      <label>
        <span>Amount</span>
        <CurrencyInput
          label={`Corrected amount${suffix}`}
          value={draft.amount}
          onChange={(amount) => onChange({ ...draft, amount })}
        />
      </label>
    </div>
  );
}

// ------------------------------------------------------------------
// Component
// ------------------------------------------------------------------

export default function ReviewWorkflow() {
  const { defaultCurrency } = useCurrencySettings();
  const [searchParams, setSearchParams] = useSearchParams();
  const typeQuery = searchParams.get('type') ?? '';
  const selectedTypes = useMemo(() => typeQuery.split(',')
    .map(itemTypeFilterFromQuery).filter((value): value is Exclude<ItemTypeFilter, 'all'> => value !== 'all'), [typeQuery]);
  const queryTypeFilter = selectedTypes.length === 1 ? selectedTypes[0] : 'all';
  const queryItemId = searchParams.get('item');
  const query = searchParams.get('q') ?? '';
  const [searchInput, setSearchInput] = useState(query);
  const searchTimer = useRef<number | null>(null);
  useEffect(() => {
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    setSearchInput(query);
  }, [query]);
  useEffect(() => () => {
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
  }, []);
  const queryStatus = searchParams.get('status');
  const queryOcrReviewStatus = searchParams.get('ocr_review_status');
  const queryActionType = searchParams.get('action_type');

  // Data state
  const [queueItems, setQueueItems] = useState<TriageItem[]>([]);
  const [queueTotal, setQueueTotal] = useState(0);
  const [contextCount, setContextCount] = useState(0);
  const [correspondents, setCorrespondents] = useState<string[]>([]);
  const [sourceErrors, setSourceErrors] = useState<Record<string, string>>({});
  const [stats, setStats] = useState<StatsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [statsError, setStatsError] = useState<string | null>(null);
  const [paperlessWarning, setPaperlessWarning] = useState('');
  const filterQuery = new URLSearchParams(
    ['quick', 'priority', 'due', 'age', 'correspondent'].flatMap((key) =>
      searchParams.getAll(key).map((value) => [key, value])),
  ).toString();
  const extraFilters = useMemo(() => {
    const params = new URLSearchParams(filterQuery);
    const values = (key: string) => params.getAll(key);
    return {
      quick: values('quick'), priority: values('priority'), due: values('due'),
      age: values('age'), correspondent: values('correspondent'),
    };
  }, [filterQuery]);

  // Filters
  const typeFilter = queryTypeFilter;
  const quickView = typeFilter === 'quick_triage' && searchParams.get('quick_view') === 'document'
    ? 'document' : 'decision';
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    queryStatus === 'deferred' || queryStatus === 'resolved' ? queryStatus : 'pending',
  );
  const ocrReviewStatus: OcrReviewStatusFilter = (
    queryOcrReviewStatus === 'UNCERTAIN'
    || queryOcrReviewStatus === 'REVIEW_RECOMMENDED'
    || queryOcrReviewStatus === 'FAILED'
  ) ? queryOcrReviewStatus : '';
  const actionType: ActionTypeFilter = ACTION_TYPES.includes(queryActionType as typeof ACTION_TYPES[number])
    ? queryActionType as ActionTypeFilter
    : '';
  const imports = useImportOperations();
  const items = useMemo(() => queueItems.filter((item) =>
    statusFilter !== 'pending' || !isDismissed(imports.items[item.id])),
  [imports.items, queueItems, statusFilter]);

  // Selection
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [checkedIds, setCheckedIds] = useState<Set<string>>(new Set());
  const lastCheckedRef = useRef<string | null>(null);
  const [actionCorrection, setActionCorrection] = useState<ActionCorrectionDraft | null>(null);
  const [additionalActionCorrections, setAdditionalActionCorrections] = useState<ActionCorrectionDraft[]>([]);
  const actionCorrectionItem = useRef<string | null>(null);
  const [documentTab, setDocumentTab] = useState<ReviewDocumentTab>('actions');
  const [reviewDetailsDirty, setDetailsDirty] = useState(false);
  const [quickTarget, setQuickTarget] = useState<{ itemId: string; documentId: number } | null>(null);
  const [quickDirty, setQuickDirty] = useState(false);
  const detailsDirty = reviewDetailsDirty || quickDirty;
  const selectedItem = useMemo(
    () => items.find((item) => item.id === selectedId) ?? null,
    [items, selectedId],
  );
  useEffect(() => {
    if (quickTarget && quickTarget.itemId !== selectedId) setQuickTarget(null);
  }, [quickTarget, selectedId]);
  const ocrSummary = useOcrSummary(selectedItem && ['action_classification', 'ocr_quality_review'].includes(selectedItem.item_type)
    ? itemDocumentId(selectedItem) : null);
  const reloadOcrSummary = ocrSummary.reload;
  const detectedActionCorrection = useMemo(
    () => actionCorrectionDraft(selectedItem),
    [selectedItem],
  );
  const actionCorrectionIsDirty = selectedItem !== null && actionCorrectionItem.current === selectedItem.id
    && ((actionCorrection !== null && !actionDraftsMatch(actionCorrection, detectedActionCorrection))
      || additionalActionCorrections.length > 0);
  useUnsavedWorkspaceWarning(detailsDirty || actionCorrectionIsDirty);

  // UI state
  const [collapsed, setCollapsed] = useState(false);
  const [view, setView] = useState<'split' | 'list'>(searchParams.get('view') === 'list' ? 'list' : 'split');
  const [page, setPage] = useState(0);
  const anchor = useRef<string | null>(queryItemId);
  const lastAnchor = useRef<string | null>(queryItemId);
  const [toast, setToast] = useState<ToastState>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [quickReviewUncertain, setQuickReviewUncertain] = useState(false);
  const [importDetailBusy, setImportDetailBusy] = useState(false);
  const [populating, setPopulating] = useState(false);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const [confirmReviseId, setConfirmReviseId] = useState<string | null>(null);
  const sortQuery = searchParams.get('sort');
  const reviewSortOverride: ReviewSort | null = sortQuery === 'oldest' || sortQuery === 'confidence'
    || sortQuery === 'priority' || sortQuery === 'recent' || sortQuery === 'due' ? sortQuery : null;
  const reviewSort = reviewSortOverride === 'confidence'
    && !['action_classification', 'eob_match_review', 'duplicate_document'].includes(typeFilter)
    ? 'priority' : reviewSortOverride ?? 'priority';

  // Bulk confirm modal & threshold
  const [pendingBulkAction, setPendingBulkAction] = useState<{ action: string; ids: string[] } | null>(null);
  const [thresholdPct, setThresholdPct] = useState(90);
  const [pendingThreshold, setPendingThreshold] = useState(false);

  const handleTypeFilterChange = (value: string) => {
    if (detailsDirty || actionCorrectionIsDirty) {
      setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
      return;
    }
    const nextType = itemTypeFilterFromQuery(value);
    const nextTypes = nextType === 'all' ? [] : selectedTypes.includes(nextType)
      ? selectedTypes.filter((type) => type !== nextType) : [...selectedTypes, nextType];
    const nextParams = new URLSearchParams(searchParams);
    if (!nextTypes.length) {
      nextParams.delete('type');
    } else {
      nextParams.set('type', nextTypes.join(','));
    }
    if (nextTypes.length !== 1 || nextTypes[0] !== 'ocr_quality_review') nextParams.delete('ocr_review_status');
    if (nextTypes.length !== 1 || nextTypes[0] !== 'action_classification') nextParams.delete('action_type');
    if (nextTypes.length !== 1 || nextTypes[0] !== 'quick_triage') nextParams.delete('quick_view');
    nextParams.delete('item');
    anchor.current = null;
    setPage(0);
    setCheckedIds(new Set());
    setSearchParams(nextParams, { replace: true });
  };

  const changeQuickView = (value: 'decision' | 'document') => {
    if (detailsDirty || actionCorrectionIsDirty) {
      setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
      return;
    }
    const next = new URLSearchParams(searchParams);
    if (value === 'document') next.set('quick_view', value);
    else next.delete('quick_view');
    next.delete('item');
    anchor.current = null;
    setPage(0);
    setCheckedIds(new Set());
    setSearchParams(next, { replace: true });
  };

  const toggleExtraFilter = (key: keyof typeof extraFilters, value: string) => {
    if (detailsDirty || actionCorrectionIsDirty) {
      setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
      return;
    }
    const next = new URLSearchParams(searchParams);
    next.delete(key);
    const selected = extraFilters[key];
    for (const entry of selected.includes(value) ? selected.filter((item) => item !== value) : [...selected, value]) {
      next.append(key, entry);
    }
    next.delete('item');
    anchor.current = null;
    setPage(0);
    setSearchParams(next, { replace: true });
  };

  const handleStatusFilterChange = (value: StatusFilter) => {
    if (detailsDirty || actionCorrectionIsDirty) {
      setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
      return;
    }
    setStatusFilter(value);
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('status', value);
    nextParams.delete('item');
    anchor.current = null;
    setPage(0);
    setSearchParams(nextParams, { replace: true });
  };

  const handleSearchChange = (value: string) => {
    if (detailsDirty || actionCorrectionIsDirty) {
      setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
      return;
    }
    setSearchInput(value);
    if (searchTimer.current !== null) window.clearTimeout(searchTimer.current);
    searchTimer.current = window.setTimeout(() => {
      if (!value.trim()) setSearchInput('');
      anchor.current = null;
      setPage(0);
      setSearchParams((previous) => {
        const next = new URLSearchParams(previous);
        if (value.trim()) next.set('q', value);
        else next.delete('q');
        next.delete('item');
        return next;
      }, { replace: true });
      searchTimer.current = null;
    }, 250);
  };

  const handleOcrReviewStatusChange = (value: OcrReviewStatusFilter) => {
    if (detailsDirty || actionCorrectionIsDirty) {
      setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
      return;
    }
    const nextParams = new URLSearchParams(searchParams);
    if (value) nextParams.set('ocr_review_status', value);
    else nextParams.delete('ocr_review_status');
    nextParams.delete('item');
    anchor.current = null;
    setPage(0);
    setSearchParams(nextParams, { replace: true });
  };

  const handleActionTypeChange = (value: ActionTypeFilter) => {
    if (detailsDirty || actionCorrectionIsDirty) {
      setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
      return;
    }
    const nextParams = new URLSearchParams(searchParams);
    if (value) nextParams.set('action_type', value);
    else nextParams.delete('action_type');
    nextParams.delete('item');
    anchor.current = null;
    setPage(0);
    setSearchParams(nextParams, { replace: true });
  };

  const selectItem = useCallback((itemId: string | null) => {
    if ((detailsDirty || actionCorrectionIsDirty) && itemId !== selectedId) {
      setToast({ message: 'Save or discard edits before opening another item.', tone: 'error' });
      return;
    }
    setSelectedId(itemId);
    const nextParams = new URLSearchParams(searchParams);
    if (itemId) nextParams.set('item', itemId);
    else nextParams.delete('item');
    setSearchParams(nextParams, { replace: true });
  }, [actionCorrectionIsDirty, detailsDirty, selectedId, searchParams, setSearchParams]);

  const changeView = (next: 'split' | 'list') => {
    if (next !== view && (detailsDirty || actionCorrectionIsDirty)) {
      setToast({ message: 'Save or discard edits before changing the view.', tone: 'error' });
      return;
    }
    setCollapsed(false);
    setView(next);
    const params = new URLSearchParams(searchParams);
    if (next === 'list') params.set('view', 'list');
    else params.delete('view');
    setSearchParams(params, { replace: true });
  };
  useEffect(() => {
    setView(searchParams.get('view') === 'list' ? 'list' : 'split');
  }, [searchParams]);

  // Deleting dismisses every review item for the document, so skip past all of them.
  const leaveDeletedDocument = async (deletedId: number, itemId: string) => {
    setToast({ message: 'Document moved to the Paperless trash.', tone: 'success' });
    const index = items.findIndex((item) => item.id === itemId);
    const next = [...items.slice(index + 1), ...items.slice(0, Math.max(index, 0)).reverse()]
      .find((item) => itemDocumentId(item) !== deletedId);
    selectItem(next?.id ?? null);
    await loadData();
  };

  const changeDocumentTab = (key: string) => {
    if (detailsDirty && key !== documentTab) {
      setToast({ message: 'Save or discard details edits before switching tabs.', tone: 'error' });
      return;
    }
    setDocumentTab(key as ReviewDocumentTab);
  };

  // ------------------------------------------------------------------
  // Data loading
  // ------------------------------------------------------------------

  const dataRequest = useRef(0);
  const statsRequest = useRef(0);
  useEffect(() => () => { dataRequest.current += 1; statsRequest.current += 1; }, []);
  const loadStats = useCallback(() => {
    const requestId = ++statsRequest.current;
    setStats(null);
    setStatsError(null);
    void (endpoints.triage.stats() as Promise<StatsResponse>).then(
      (result) => {
        if (requestId !== statsRequest.current) return;
        if (typeof result?.pending !== 'number' || !result.by_status || !result.by_type_status) {
          setStatsError('Review counts were not returned in the expected format.');
        } else {
          setStats(result);
        }
      },
      (err: unknown) => {
        if (requestId === statsRequest.current) {
          setStatsError(err instanceof Error ? err.message : 'Failed to load review counts.');
        }
      },
    );
  }, []);
  const loadSequence = useRef(0);
  const loadData = useCallback(async (refreshStats = true, background = false) => {
    const requestId = ++dataRequest.current;
    const sequence = importOperations.sequence();
    if (!background) setLoading(true);
    setError(null);
    if (typeFilter === 'all' || typeFilter === 'paperless_import') {
      if (!background) setPaperlessWarning('Checking Paperless task sync status.');
      void endpoints.imports.status().then((status) => {
        if (requestId !== dataRequest.current) return;
        setPaperlessWarning(!status.configured ? 'Paperless is not configured; task reviews are unavailable.'
          : !status.available ? `Paperless task sync is unavailable.${status.last_synced_at ? ` Showing data last synced ${importDate(status.last_synced_at)}.` : ' No successful sync has been recorded.'}` : '');
      }).catch(() => {
        if (requestId === dataRequest.current) setPaperlessWarning('Paperless task sync status could not be checked.');
      });
    } else {
      setPaperlessWarning('');
    }
    if (refreshStats) loadStats();
    try {
      const params = new URLSearchParams();
      for (const type of selectedTypes) params.append('type', type);
      params.set('status', statusFilter);
      if (query.trim()) params.set('search', query.trim());
      if (typeFilter === 'ocr_quality_review' && ocrReviewStatus) {
        params.set('ocr_review_status', ocrReviewStatus);
      }
      if (typeFilter === 'action_classification' && actionType) {
        params.set('action_type', actionType);
      }
      if (quickView === 'document') params.set('quick_view', 'document');
      for (const [key, values] of Object.entries(extraFilters)) {
        for (const value of values) params.append(key, value);
      }
      params.set('sort', reviewSort);
      params.set('today', localDate());
      params.set('limit', '50');
      params.set('page', String(page));
      if (anchor.current) params.set('item', anchor.current);

      const queueRes = await endpoints.triage.reviewQueue(params.toString()) as QueueResponse;

      if (requestId !== dataRequest.current) return false;
      if (!queueRes || !Array.isArray(queueRes.items)
        || !Array.isArray(queueRes.correspondents)
        || !queueRes.correspondents.every((value) => typeof value === 'string')
        || !queueRes.errors || typeof queueRes.errors !== 'object' || Array.isArray(queueRes.errors)
        || !Object.values(queueRes.errors).every((value) => typeof value === 'string')
        || !Number.isSafeInteger(queueRes.total) || queueRes.total < 0
        || !Number.isSafeInteger(queueRes.context_count) || queueRes.context_count < 0
        || !Number.isSafeInteger(queueRes.page) || queueRes.page < 0
        || queueRes.limit !== 50 || queueRes.items.length > queueRes.limit
        || queueRes.page > Math.max(0, Math.ceil(queueRes.total / queueRes.limit) - 1)
        || queueRes.items.length !== Math.min(queueRes.limit, Math.max(0, queueRes.total - queueRes.page * queueRes.limit))
        || !queueRes.items.every((item) => item && typeof item.id === 'string' && typeof item.item_type === 'string')) {
        throw new Error('Review data was not returned in the expected format.');
      }
      anchor.current = null;
      if (!queueRes.errors.triage) loadSequence.current = sequence;
      setQueueItems(queueRes.items);
      setQueueTotal(queueRes.total);
      setContextCount(queueRes.context_count);
      setCorrespondents(queueRes.correspondents);
      setSourceErrors(queueRes.errors);
      setPage(queueRes.page);
      return !queueRes.errors.quick_triage;
    } catch (err) {
      if (requestId === dataRequest.current) {
        if (!background) {
          setQueueItems([]);
          setQueueTotal(0);
          setContextCount(0);
          setCorrespondents([]);
          setSourceErrors({});
        }
        setError(err instanceof Error ? err.message : 'Failed to load items needing review.');
      }
      return false;
    } finally {
      if (requestId === dataRequest.current) setLoading(false);
    }
  }, [actionType, extraFilters, loadStats, ocrReviewStatus, page, query, quickView, reviewSort, selectedTypes, statusFilter, typeFilter]);

  const initialLoad = useRef<Promise<boolean> | null>(null);
  const loadDataRef = useRef(loadData);
  useLayoutEffect(() => { loadDataRef.current = loadData; }, [loadData]);
  useEffect(() => { loadStats(); }, [loadStats]);
  useEffect(() => {
    const request = loadData(false);
    if (!initialLoad.current) initialLoad.current = request;
  }, [loadData]);
  useEffect(() => {
    if (!queryItemId) {
      lastAnchor.current = null;
    } else if (!loading && lastAnchor.current !== queryItemId) {
      lastAnchor.current = queryItemId;
      if (!queueItems.some((item) => item.id === queryItemId)) {
        anchor.current = queryItemId;
        void loadDataRef.current(false);
      }
    }
  }, [loading, queryItemId, queueItems]);
  const seenImportRevision = useRef(imports.revision);
  useEffect(() => {
    if (seenImportRevision.current === imports.revision) return;
    seenImportRevision.current = imports.revision;
    void loadDataRef.current(true, true);
  }, [imports.revision]);
  useEffect(() => { importOperations.prune(loadSequence.current); }, [queueItems]);
  const [namingScanError, setNamingScanError] = useState('');
  const [namingScanning, setNamingScanning] = useState(false);
  const scanNaming = useCallback(async (initial = false) => {
    setNamingScanning(true);
    setNamingScanError('');
    try {
      const result = await endpoints.triage.scanNaming();
      if (result.incomplete_groups) setNamingScanError(`${result.incomplete_groups} title checks could not finish. Open the affected items or retry.`);
      if (!initial || await initialLoad.current) await loadDataRef.current();
    } catch (reason) {
      setNamingScanError(`Title checks could not run: ${reason instanceof Error ? reason.message : 'Unknown error'}. Retry the title scan.`);
    } finally { setNamingScanning(false); }
  }, []);
  useEffect(() => { void scanNaming(true); }, [scanNaming]);

  // Auto-clear toast
  useEffect(() => {
    if (!toast) return undefined;
    const duration = getToastDuration(toast.tone, !!toast.undoId);
    if (duration <= 0) return undefined;
    const timeout = window.setTimeout(() => setToast(null), duration);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  // ------------------------------------------------------------------
  // Selection helpers
  // ------------------------------------------------------------------

  useEffect(() => {
    setDocumentTab(selectedItem?.item_type === 'ocr_quality_review' ? 'ocr' : 'actions');
  }, [selectedItem?.id, selectedItem?.item_type]);
  const pageSize = 50;
  const lastPage = Math.max(0, Math.ceil(queueTotal / pageSize) - 1);
  const currentPage = Math.min(page, lastPage);
  const searchPending = searchInput !== query;
  const visibleItems = loading || searchPending ? [] : items;
  useEffect(() => {
    if (!loading && !queryItemId && visibleItems.length && !visibleItems.some((item) => item.id === selectedId)) {
      setSelectedId(visibleItems[0].id);
    }
  }, [loading, queryItemId, selectedId, visibleItems]);
  const bulkEligibleItems = useMemo(
    () => visibleItems.filter(
      (item) => !item.contextReview && !['action_classification', 'ocr_quality_review', 'naming_review', 'paperless_import', 'quick_triage'].includes(item.item_type),
    ),
    [visibleItems],
  );
  const selectedBulkTypes = new Set(
    items.filter((item) => checkedIds.has(item.id)).map((item) => item.item_type),
  );
  const hiddenBulkSelection = Array.from(checkedIds).some((id) => !visibleItems.some((item) => item.id === id));
  const mixedBulkSelection = selectedBulkTypes.size > 1;
  const bulkSelectionBlocked = mixedBulkSelection || hiddenBulkSelection;
  const routineImports = useMemo(() => visibleItems.filter((item) =>
    item.item_type === 'paperless_import'
      && item.status === 'pending'
      && item.metadata?.kind === 'duplicate'
      && item.metadata?.document_state === 'live'
      && !imports.items[item.id],
  ), [visibleItems, imports.items]);
  // Move on before the dismissed row disappears, so a failure doesn't pull the view back to it.
  const advancePast = (id: string) => {
    if (id !== selectedId || statusFilter !== 'pending') return;
    const index = visibleItems.findIndex((item) => item.id === id);
    selectItem((visibleItems[index + 1] ?? visibleItems[index - 1])?.id ?? null);
  };
  const dismissImport = (item: TriageItem) => {
    advancePast(item.id);
    void importOperations.dismiss(item.id, itemTitle(item));
  };
  const selectedReviewCanResolve = selectedItem?.item_type !== 'action_classification'
    || ['pending', 'deferred'].includes(selectedItem.status);
  const actionCorrectionMissingRequirement = actionCorrection
    ? [actionCorrection, ...additionalActionCorrections]
      .map((draft, index) => actionDraftRequirement(draft, index))
      .find((requirement) => requirement !== null) ?? null
    : null;

  useEffect(() => {
    actionCorrectionItem.current = selectedItem?.id ?? null;
    setActionCorrection(detectedActionCorrection);
    setAdditionalActionCorrections([]);
  }, [detectedActionCorrection, selectedItem?.id]);

  // Keep selectedId valid when items change
  useEffect(() => {
    if (loading) return;
    if (items.length === 0) {
      setSelectedId(null);
      return;
    }
    if (queryItemId && items.some((item) => item.id === queryItemId)) {
      setSelectedId(queryItemId);
      return;
    }
    if (!items.some((item) => item.id === selectedId)) {
      setSelectedId(items[0]?.id ?? null);
    }
  }, [items, loading, queryItemId, selectedId]);

  const changePage = (next: number) => {
    if (detailsDirty || actionCorrectionIsDirty) {
      setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
      return;
    }
    const target = Math.max(0, Math.min(lastPage, next));
    anchor.current = null;
    setPage(target);
    selectItem(null);
  };

  const toggleCheck = (itemId: string, shiftKey = false) => {
    setCheckedIds((prev) => {
      const next = new Set(prev);

      if (shiftKey && lastCheckedRef.current) {
        const startIdx = visibleItems.findIndex((i) => i.id === lastCheckedRef.current);
        const endIdx = visibleItems.findIndex((i) => i.id === itemId);
        if (startIdx >= 0 && endIdx >= 0) {
          const [lo, hi] = startIdx < endIdx ? [startIdx, endIdx] : [endIdx, startIdx];
          for (let i = lo; i <= hi; i++) {
            if (!visibleItems[i].contextReview && !['action_classification', 'ocr_quality_review', 'naming_review', 'paperless_import', 'quick_triage'].includes(visibleItems[i].item_type)) {
              next.add(visibleItems[i].id);
            }
          }
          lastCheckedRef.current = itemId;
          return next;
        }
      }

      if (next.has(itemId)) {
        next.delete(itemId);
      } else {
        next.add(itemId);
      }
      lastCheckedRef.current = itemId;
      return next;
    });
  };

  const selectAllVisible = () => {
    const allChecked = bulkEligibleItems.length > 0
      && bulkEligibleItems.every((item) => checkedIds.has(item.id));
    if (allChecked) {
      setCheckedIds(new Set());
    } else {
      setCheckedIds(new Set(bulkEligibleItems.map((item) => item.id)));
    }
  };

  const moveSelection = useCallback((direction: -1 | 1) => {
    if (visibleItems.length === 0) return;
    const idx = visibleItems.findIndex((i) => i.id === selectedId);
    const next = idx < 0 ? 0 : Math.max(0, Math.min(visibleItems.length - 1, idx + direction));
    selectItem(visibleItems[next]?.id ?? null);
  }, [selectItem, selectedId, visibleItems]);

  // ------------------------------------------------------------------
  // Actions
  // ------------------------------------------------------------------

  const handleQuickReview = async (item: TriageItem, decision: QuickReviewDecision) => {
    const documentId = itemDocumentId(item);
    if (documentId === null || quickReviewUncertain) return;
    setBusyAction(`${item.id}-${decision.decision}`);
    try {
      if (decision.decision !== 'suggestions') {
        await endpoints.intake.reviewQuickTriageDecision(documentId, decision.decision, decision.triage_revision);
      } else if (item.status === 'resolved') {
        await endpoints.intake.reopenQuickTriageSuggestions(documentId, decision.suggestion_signature!);
      } else {
        await endpoints.intake.reviewQuickTriageSuggestions(documentId, decision.suggestion_signature!, 'set_aside');
      }
      if (!await loadData()) {
        setQuickReviewUncertain(true);
        setToast({ message: 'Review saved, but the queue could not be refreshed. Refresh before continuing.', tone: 'error' });
      }
    } catch (reason) {
      setQuickReviewUncertain(true);
      setToast({ message: `${reason instanceof Error ? reason.message : 'Review could not be saved.'} Refresh the queue before trying again.`, tone: 'error' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleResolve = useCallback(async (itemId: string, action: string) => {
    setBusyAction(`${itemId}-${action}`);
    try {
      const result = await endpoints.triage.resolve(itemId, { action }) as {
        action_ready?: boolean;
        review_state?: string;
        reason?: string;
      };
      if (action === 'mark_reviewed') reloadOcrSummary();
      const isActionClassification = items.find((item) => item.id === itemId)?.item_type === 'action_classification';
      const remainsInReview = isActionClassification && result.action_ready === false;
      setToast({
        message: remainsInReview
          ? result.reason || 'This action still needs review.'
          : action === 'mark_reviewed'
            ? 'OCR review marked complete.'
          : action === 'confirm'
            ? 'Suggestion accepted.'
            : action === 'no_action'
              ? 'False positive recorded.'
              : action === 're_evaluate'
                ? 'Re-evaluation completed.'
                : 'Suggestion rejected.',
        tone: remainsInReview ? undefined : 'success',
        undoId: isActionClassification || remainsInReview ? undefined : itemId,
      });
      await loadData();
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Action failed.', tone: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [items, loadData, reloadOcrSummary]);

  const correctActionClassification = async (itemId: string) => {
    if (!actionCorrection) return;
    setBusyAction(`${itemId}-correct`);
    try {
      const result = await endpoints.triage.resolve(itemId, {
        action: 'correct',
        payload: additionalActionCorrections.length > 0
          ? {
              actions: [actionCorrection, ...additionalActionCorrections].map((draft) => ({
                action_type: draft.action_type,
                title: draft.title,
                summary: draft.summary,
                due_date: draft.due_date || null,
                amount: draft.amount === '' ? null : Number(draft.amount),
              })),
            }
          : {
              action_type: actionCorrection.action_type,
              title: actionCorrection.title,
              summary: actionCorrection.summary,
              due_date: actionCorrection.due_date || null,
              amount: actionCorrection.amount === '' ? null : Number(actionCorrection.amount),
            },
      }) as { action_ready?: boolean; reason?: string };
      setToast({
        message: result.action_ready
          ? additionalActionCorrections.length > 0
            ? `${additionalActionCorrections.length + 1} actions accepted and added to Actions.`
            : 'Correction saved and action added to Actions.'
          : result.reason || 'Correction saved; this item still needs review.',
        tone: result.action_ready ? 'success' : undefined,
      });
      await loadData();
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Correction failed.', tone: 'error' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleDefer = useCallback(async (itemId: string) => {
    setBusyAction(`${itemId}-defer`);
    try {
      await endpoints.triage.defer(itemId);
      setToast({ message: 'Review postponed for 7 days.', tone: 'success', undoId: itemId });
      await loadData();
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Unable to schedule another review.', tone: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [loadData]);

  const handleDismiss = async (itemId: string) => {
    setBusyAction(`${itemId}-dismiss`);
    try {
      await endpoints.triage.dismiss(itemId);
      setToast({ message: 'Item dismissed.', tone: 'success', undoId: itemId });
      await loadData();
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Dismiss failed.', tone: 'error' });
    } finally {
      setBusyAction(null);
    }
  };

  const handleUndo = async (itemId: string) => {
    try {
      await endpoints.triage.undo(itemId);
      setStatusFilter('pending');
      setToast({ message: 'Action undone.', tone: 'success' });
      await loadData();
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Undo failed.', tone: 'error' });
    }
  };

  const handleBulkAction = async (action: 'confirm' | 'reject' | 'defer' | 'dismiss') => {
    const ids = Array.from(checkedIds);
    if (ids.length === 0) return;
    if (bulkSelectionBlocked) {
      setToast({ message: 'Clear hidden items and select one review type at a time for bulk actions.', tone: 'error' });
      return;
    }

    // Destructive actions require confirmation
    if (action === 'reject' || action === 'dismiss') {
      setPendingBulkAction({ action, ids });
      return;
    }

    await executeBulkAction(action, ids);
  };

  const executeBulkAction = async (action: string, ids: string[]) => {
    setBusyAction(`bulk-${action}`);
    try {
      const result = await endpoints.triage.bulk({ action, item_ids: ids });
      setCheckedIds(new Set());
      setToast({
        message: `${result.affected} item${result.affected !== 1 ? 's' : ''} updated: ${reviewActionLabel(action)}.`,
        tone: 'success',
      });
      await loadData();
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : `Bulk ${action} failed.`, tone: 'error' });
    } finally {
      setBusyAction(null);
    }
  };

  const confirmPendingBulkAction = async () => {
    if (!pendingBulkAction) return;
    const { action, ids } = pendingBulkAction;
    setPendingBulkAction(null);
    await executeBulkAction(action, ids);
  };

  const handleBulkConfirmThreshold = async () => {
    setPendingThreshold(true);
  };

  const executeBulkConfirmThreshold = async () => {
    setPendingThreshold(false);
    setBusyAction('bulk-threshold');
    try {
      const result = await endpoints.triage.bulkConfirmThreshold({ min_confidence: thresholdPct });
      setToast({
        message: `${result.affected} item${result.affected !== 1 ? 's' : ''} auto-accepted (≥${thresholdPct}%).`,
        tone: 'success',
      });
      await loadData();
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Auto-accept failed.', tone: 'error' });
    } finally {
      setBusyAction(null);
    }
  };

  const handlePopulate = async () => {
    setPopulating(true);
    try {
      const result = await endpoints.triage.populate() as { items_created: number };
      setToast({ message: `Queue scan complete: ${result.items_created} items added.`, tone: 'success' });
      await loadData();
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Queue population failed.', tone: 'error' });
    } finally {
      setPopulating(false);
    }
  };

  // ------------------------------------------------------------------
  // Keyboard shortcuts
  // ------------------------------------------------------------------

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      const tag = target?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || tag === 'select' || target?.isContentEditable) return;
      if (quickTarget?.itemId === selectedId) return;
      // An open dialog (such as the document comparison) owns its own keys
      if (target?.closest?.('dialog, [role="dialog"]')) return;

      // EobMatchDetail owns Y/N/S/R; duplicates are decided in the comparison view
      const itemOwnsDecisionShortcuts = Boolean(selectedItem?.contextReview) || ['eob_match_review', 'ocr_quality_review', 'naming_review', 'duplicate_document', 'paperless_import', 'quick_triage'].includes(
        selectedItem?.item_type ?? '',
      );

      // Escape closes modals first, then deselects
      if (e.key === 'Escape') {
        e.preventDefault();
        if (showShortcuts) { setShowShortcuts(false); return; }
        if (pendingBulkAction) { setPendingBulkAction(null); return; }
        if (pendingThreshold) { setPendingThreshold(false); return; }
        selectItem(null);
        return;
      }

      // ? opens keyboard shortcuts overlay
      if (e.key === '?' || (e.shiftKey && e.key === '/')) {
        e.preventDefault();
        setShowShortcuts((s) => !s);
        return;
      }

      // Suppress all other shortcuts while a modal is open
      if (pendingBulkAction || pendingThreshold || showShortcuts) return;

      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveSelection(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveSelection(-1);
      } else if (e.key.toLowerCase() === 'y' && selectedId && !itemOwnsDecisionShortcuts) {
        e.preventDefault();
        void handleResolve(selectedId, 'confirm');
      } else if (e.key.toLowerCase() === 'n' && selectedId && !itemOwnsDecisionShortcuts) {
        e.preventDefault();
        void handleResolve(selectedId, 'reject');
      } else if (e.key.toLowerCase() === 's' && selectedId && !itemOwnsDecisionShortcuts) {
        e.preventDefault();
        // Skip — move to next
        moveSelection(1);
      } else if (e.key.toLowerCase() === 'd' && selectedId && !selectedItem?.contextReview && !['paperless_import', 'quick_triage'].includes(selectedItem?.item_type ?? '')) {
        e.preventDefault();
        void handleDefer(selectedId);
      } else if (e.key.toLowerCase() === 'f') {
        e.preventDefault();
        setCollapsed((c) => !c);
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    handleDefer,
    handleResolve,
    moveSelection,
    pendingBulkAction,
    pendingThreshold,
    quickTarget,
    selectedId,
    selectedItem,
    selectItem,
    showShortcuts,
  ]);

  // ------------------------------------------------------------------
  // Derived counts
  // ------------------------------------------------------------------

  const pendingCount = (stats?.pending ?? 0) + contextCount;
  const contextUnavailable = Boolean(error || loading || searchPending || Object.keys(sourceErrors).length);
  const countsUpdating = Object.values(imports.items).some((operation) => operation.state !== 'failed');
  const queueInitialLoading = loading || searchPending;
  const statusCounts = stats?.by_status ?? {};
  const currentTypeCounts = Object.fromEntries(
    Object.entries(stats?.by_type_status ?? {}).map(([itemType, counts]) => [
      itemType,
      statusFilter === 'resolved'
        ? (counts.resolved ?? 0) + (counts.dismissed ?? 0)
        : counts[statusFilter] ?? 0,
    ]),
  );
  const currentContextCount = statusFilter === 'pending' ? contextCount : 0;
  const currentTotal = Object.values(currentTypeCounts).reduce((sum, count) => sum + count, 0) + currentContextCount;

  // ------------------------------------------------------------------
  // Render
  // ------------------------------------------------------------------

  return (
    <>
        <DocumentWorkspaceFrame
          collapsed={collapsed}
          className={`triage-shell document-review-workspace${view === 'list' ? ' action-list-view' : ''}`}
          rail={(
            <>
          {/* ── Queue list panel (left) ── */}
          <section className={collapsed ? 'triage-queue-panel collapsed' : 'triage-queue-panel'}>
            <div className="triage-queue-header">
              <div className="triage-queue-header-content">
                <div className="triage-queue-title">
                  <strong>Needs Review</strong>
                  {stats
                    ? <span>{error ? 'Review counts unavailable' : countsUpdating ? 'Updating counts…' : `${contextUnavailable ? 'At least ' : ''}${pendingCount} pending`} · {visibleItems.length} shown</span>
                    : <span role="status">{statsError ? 'Review counts unavailable' : 'Loading review counts…'} · {visibleItems.length} shown</span>}
                </div>
                <div className="review-header-actions">
                  {!collapsed && <div className="action-view-toggle" role="group" aria-label="View">
                    <button type="button" aria-pressed={view === 'split'} onClick={() => changeView('split')}><PanelLeft size={14} aria-hidden="true" /> Split</button>
                    <button type="button" aria-pressed={view === 'list'} onClick={() => changeView('list')}><List size={14} aria-hidden="true" /> List</button>
                  </div>}
                  {view === 'split' && <button
                    type="button"
                    className="document-workspace-collapse"
                    onClick={() => setCollapsed((current) => !current)}
                    title="Toggle review queue (F)"
                    aria-label={collapsed ? 'Expand review queue' : 'Collapse review queue'}
                  >
                    {collapsed ? <ChevronRight size={17} /> : <ChevronLeft size={17} />}
                  </button>}
                </div>
                {!collapsed && paperlessWarning ? <div className="import-warning" role="status">{paperlessWarning} <Link to="/imports">Open Imports</Link></div> : null}
                {!collapsed ? (
                  <WorkspaceQueueControls
                    search={{
                      value: searchInput,
                      placeholder: 'Find document, reason, or review',
                      ariaLabel: 'Search review items',
                      onChange: handleSearchChange,
                    }}
                    primary={{
                      value: statusFilter,
                      ariaLabel: 'Review status',
                      options: [
                        { value: 'pending', label: 'Pending', count: stats && !contextUnavailable && !countsUpdating ? (statusCounts.pending ?? 0) + contextCount : undefined },
                        { value: 'deferred', label: 'Review later', count: stats && !countsUpdating ? statusCounts.deferred ?? 0 : undefined },
                        {
                          value: 'resolved',
                          label: 'Resolved',
                          count: stats && !countsUpdating ? (statusCounts.resolved ?? 0) + (statusCounts.dismissed ?? 0) : undefined,
                        },
                      ],
                      onChange: (value) => handleStatusFilterChange(value as StatusFilter),
                    }}
                    filterLabel="Filter reviews"
                    filterGroups={[
                      {
                        label: 'Review type',
                        mode: 'multiple',
                        selected: selectedTypes.length ? selectedTypes : ['all'],
                        onSelect: handleTypeFilterChange,
                        options: [
                          { value: 'all', label: 'All', count: stats && !contextUnavailable && !countsUpdating ? currentTotal : undefined },
                          { value: 'action_classification', label: 'Actions', count: stats && !countsUpdating ? currentTypeCounts.action_classification ?? 0 : undefined },
                          { value: 'eob_match_review', label: 'EOB', count: stats && !countsUpdating ? currentTypeCounts.eob_match_review ?? 0 : undefined },
                          { value: 'ocr_quality_review', label: 'OCR', count: stats && !countsUpdating ? currentTypeCounts.ocr_quality_review ?? 0 : undefined },
                          { value: 'naming_review', label: 'Titles', count: stats && !countsUpdating ? currentTypeCounts.naming_review ?? 0 : undefined },
                          { value: 'grouping_anomaly', label: 'Groups', count: stats && !countsUpdating ? currentTypeCounts.grouping_anomaly ?? 0 : undefined },
                          { value: 'orphan_document', label: 'Orphans', count: stats && !countsUpdating ? currentTypeCounts.orphan_document ?? 0 : undefined },
                          { value: 'duplicate_document', label: 'Duplicates', count: stats && !countsUpdating ? currentTypeCounts.duplicate_document ?? 0 : undefined },
                          { value: 'paperless_import', label: 'Imports', count: stats && !countsUpdating ? currentTypeCounts.paperless_import ?? 0 : undefined },
                          { value: 'quick_triage', label: 'Quick triage', count: stats && !countsUpdating ? currentTypeCounts.quick_triage ?? 0 : undefined },
                          { value: 'source_coverage', label: 'Series & coverage', count: contextUnavailable || countsUpdating ? undefined : currentContextCount },
                        ],
                      },
                      ...(typeFilter === 'ocr_quality_review' ? [{
                        label: 'OCR assessment',
                        mode: 'single' as const,
                        selected: ocrReviewStatus,
                        onSelect: (value: string) => handleOcrReviewStatusChange(value as OcrReviewStatusFilter),
                        options: [
                          { value: '', label: 'All OCR' },
                          { value: 'FAILED', label: 'Failed' },
                          { value: 'REVIEW_RECOMMENDED', label: 'Review recommended' },
                          { value: 'UNCERTAIN', label: 'Uncertain' },
                        ],
                      }] : []),
                      ...(typeFilter === 'action_classification' ? [{
                        label: 'Action subtype',
                        mode: 'single' as const,
                        selected: actionType,
                        onSelect: (value: string) => handleActionTypeChange(value as ActionTypeFilter),
                        options: [
                          { value: '', label: 'All actions' },
                          ...ACTION_TYPES.map((value) => ({
                            value,
                            label: value.charAt(0) + value.slice(1).toLowerCase(),
                          })),
                        ],
                      }] : []),
                      {
                        label: 'Priority',
                        mode: 'multiple',
                        selected: extraFilters.priority,
                        onSelect: (value) => toggleExtraFilter('priority', value),
                        options: [
                          { value: '0', label: 'Inferred overdue' },
                          { value: '1', label: 'Inferred due within 7 days' },
                          { value: '2', label: 'Other or unknown urgency' },
                        ],
                      },
                      {
                        label: 'Inferred action due date',
                        mode: 'multiple',
                        selected: extraFilters.due,
                        onSelect: (value) => toggleExtraFilter('due', value),
                        options: [
                          { value: 'overdue', label: 'Overdue (unconfirmed)' },
                          { value: 'soon', label: 'Within 7 days (unconfirmed)' },
                          { value: 'later', label: 'Later (unconfirmed)' },
                          { value: 'unknown', label: 'No inferred date' },
                          { value: 'not-applicable', label: 'Not an action review' },
                        ],
                      },
                      {
                        label: 'Review age',
                        mode: 'multiple',
                        selected: extraFilters.age,
                        onSelect: (value) => toggleExtraFilter('age', value),
                        options: [
                          { value: 'week', label: 'Under 7 days' },
                          { value: 'month', label: '7–29 days' },
                          { value: 'older', label: '30 days or more' },
                          { value: 'unknown', label: 'Unknown' },
                        ],
                      },
                      {
                        label: 'Correspondent',
                        mode: 'multiple',
                        selected: extraFilters.correspondent,
                        onSelect: (value) => toggleExtraFilter('correspondent', value),
                        options: correspondents.map((value) => ({ value, label: value })),
                      },
                    ]}
                    activeFilters={[
                      ...selectedTypes.map((selectedType) => ({
                        key: `type-${selectedType}`,
                        label: {
                          action_classification: 'Actions',
                          eob_match_review: 'EOB',
                          ocr_quality_review: 'OCR',
                          naming_review: 'Titles',
                          grouping_anomaly: 'Groups',
                          orphan_document: 'Orphans',
                          duplicate_document: 'Duplicates',
                          paperless_import: 'Imports',
                          quick_triage: 'Quick triage',
                          source_coverage: 'Series & coverage',
                        }[selectedType],
                        count: selectedType === 'source_coverage' ? (contextUnavailable ? undefined : currentContextCount) : stats ? currentTypeCounts[selectedType] ?? 0 : undefined,
                        onRemove: () => handleTypeFilterChange(selectedType),
                      })),
                      ...(ocrReviewStatus ? [{
                        key: `ocr-${ocrReviewStatus}`,
                        label: {
                          FAILED: 'Failed',
                          REVIEW_RECOMMENDED: 'Review recommended',
                          UNCERTAIN: 'Uncertain',
                        }[ocrReviewStatus],
                        onRemove: () => handleOcrReviewStatusChange(''),
                      }] : []),
                      ...(actionType ? [{
                        key: `action-${actionType}`,
                        label: actionType.charAt(0) + actionType.slice(1).toLowerCase(),
                        onRemove: () => handleActionTypeChange(''),
                      }] : []),
                      ...(['priority', 'due', 'age', 'correspondent'] as const).flatMap((key) =>
                        extraFilters[key].map((value) => ({
                          key: `${key}-${value}`,
                          label: extraFilterLabel(key, value),
                          onRemove: () => toggleExtraFilter(key, value),
                        }))),
                    ]}
                    onClearFilters={() => {
                      if (detailsDirty || actionCorrectionIsDirty) {
                        setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
                        return;
                      }
                      const nextParams = new URLSearchParams(searchParams);
                      nextParams.delete('type');
                      nextParams.delete('ocr_review_status');
                      nextParams.delete('action_type');
                      nextParams.delete('item');
                      anchor.current = null;
                      for (const key of ['quick', 'priority', 'due', 'age', 'correspondent']) nextParams.delete(key);
                      setPage(0);
                      setSearchParams(nextParams, { replace: true });
                    }}
                    sort={{
                      value: reviewSort,
                      options: [
                        { value: 'oldest', label: 'Oldest first' },
                        { value: 'priority', label: 'Highest priority first' },
                        { value: 'recent', label: 'Recently added' },
                        { value: 'due', label: 'Inferred action due date' },
                        ...(['action_classification', 'eob_match_review', 'duplicate_document'].includes(typeFilter)
                          ? [{ value: 'confidence', label: 'Lowest confidence first' }] : []),
                      ],
                      onChange: (value) => {
                        if (detailsDirty || actionCorrectionIsDirty) {
                          setToast({ message: 'Save or discard edits before changing the queue.', tone: 'error' });
                          return;
                        }
                        const next = new URLSearchParams(searchParams);
                        next.set('sort', value);
                        next.delete('item');
                        anchor.current = null;
                        setPage(0);
                        setSearchParams(next, { replace: true });
                      },
                    }}
                  />
                ) : null}
                {!collapsed && typeFilter === 'quick_triage' && (
                  <div className="action-view-toggle" role="group" aria-label="Quick triage grouping">
                    <button type="button" aria-pressed={quickView === 'decision'} onClick={() => changeQuickView('decision')}>By decision</button>
                    <button type="button" aria-pressed={quickView === 'document'} onClick={() => changeQuickView('document')}>By document</button>
                  </div>
                )}
                {!collapsed && <div className="workspace-active-filters review-quick-filters" aria-label="Quick filters">
                  {[
                    ['act-now', 'Act now · inferred'],
                    ['overdue', 'Inferred overdue'],
                    ['exclude-ocr', 'Exclude OCR'],
                  ].map(([value, label]) => <button type="button" key={value}
                    aria-pressed={extraFilters.quick.includes(value)}
                    onClick={() => toggleExtraFilter('quick', value)}>{label}</button>)}
                </div>}

                {/* Auto-accept threshold */}
                {!collapsed && statusFilter === 'pending' && typeFilter === 'eob_match_review' && (
                  <div className="triage-threshold-bar">
                    <button
                      className="triage-auto-confirm-btn"
                      onClick={() => void handleBulkConfirmThreshold()}
                      disabled={busyAction !== null}
                      title={`Auto-accept all EOB matches with confidence ≥ ${thresholdPct}%`}
                    >
                      ⚡ Auto-accept ≥
                    </button>
                    <input
                      type="number"
                      className="triage-threshold-input"
                      value={thresholdPct}
                      onChange={(e) => setThresholdPct(Math.max(0, Math.min(100, Number(e.target.value))))}
                      min={0}
                      max={100}
                    />
                    <span className="triage-threshold-label">%</span>
                  </div>
                )}
              </div>
            </div>

            {collapsed ? (
              <div className="triage-collapsed-strip">
                <span>{visibleItems.length}</span>
              </div>
            ) : (
              <>
                {error ? <div className="triage-context-notice" role="alert">
                  Reviews could not be loaded: {error}
                  {' '}<Button size="sm" onClick={() => void loadData()}>Retry reviews</Button>
                </div> : null}
                {statsError ? <div className="triage-context-notice" role="alert">
                  Review counts could not be loaded: {statsError}
                  {' '}<Button size="sm" onClick={loadStats}>Retry review counts</Button>
                </div> : null}
                {sourceErrors.triage ? <div className="triage-context-notice" role="alert">
                  Document reviews could not be loaded: {sourceErrors.triage}
                  {' '}<Button size="sm" onClick={() => void loadData()}>Retry reviews</Button>
                </div> : null}
                {sourceErrors.quick_triage ? <div className="triage-context-notice" role="alert">
                  {sourceErrors.quick_triage}
                  {' '}<Button size="sm" onClick={() => void loadData()}>Retry reviews</Button>
                </div> : null}
                {quickReviewUncertain ? <div className="triage-context-notice" role="alert">
                  Refresh the queue to check the review before continuing.
                  {' '}<Button size="sm" onClick={() => void loadData().then((loaded) => { if (loaded) setQuickReviewUncertain(false); })}>Refresh reviews</Button>
                </div> : null}
                {sourceErrors.triage_metadata ? <div className="triage-context-notice" role="alert">
                  {sourceErrors.triage_metadata}
                </div> : null}
                {sourceErrors.inventory || sourceErrors.coverage ? <div className="triage-context-notice" role="alert">
                  Series or coverage reviews could not be fully loaded: {sourceErrors.inventory ?? sourceErrors.coverage}
                  {' '}<Button size="sm" onClick={() => void loadData()}>Retry</Button>
                </div> : null}
                {sourceErrors.assignments ? <div className="triage-context-notice" role="alert">
                  Member period reviews are incomplete: {sourceErrors.assignments}
                  {' '}<Button size="sm" onClick={() => void loadData()}>Retry assignment history</Button>
                </div> : null}
                {!loading && !error && !sourceErrors.coverage && !sourceErrors.inventory ? <p className="triage-context-notice">
                  Coverage includes the past 12 months. <Link to="/coverage">Open coverage overview</Link>.
                </p> : null}
                {/* Bulk action bar — only for pending items (bulk ops target pending status) */}
                {checkedIds.size > 0 && statusFilter === 'pending' && (
                  <div className="triage-bulk-bar">
                    <span>
                      {checkedIds.size} selected
                      {(() => {
                        const visibleIds = new Set(visibleItems.map((i) => i.id));
                        const hiddenCount = Array.from(checkedIds).filter((id) => !visibleIds.has(id)).length;
                        return hiddenCount > 0 ? ` (${hiddenCount} hidden by filter)` : '';
                      })()}
                    </span>
                    {bulkSelectionBlocked && <span role="status">Clear hidden items and select one review type at a time for bulk actions.</span>}
                    <div className="btn-group">
                      <Button variant="success" size="sm" onClick={() => void handleBulkAction('confirm')} disabled={busyAction !== null || bulkSelectionBlocked}>
                        Accept
                      </Button>
                      <Button variant="danger" size="sm" onClick={() => void handleBulkAction('reject')} disabled={busyAction !== null || bulkSelectionBlocked}>
                        Reject
                      </Button>
                      <Button size="sm" onClick={() => void handleBulkAction('defer')} disabled={busyAction !== null || bulkSelectionBlocked}>
                        Review later
                      </Button>
                      <MoreActionsMenu
                        size="sm"
                        disabled={busyAction !== null || bulkSelectionBlocked}
                        onDismiss={() => void handleBulkAction('dismiss')}
                      />
                      <Button size="sm" onClick={() => setCheckedIds(new Set())} disabled={busyAction !== null}>
                        Clear
                      </Button>
                    </div>
                  </div>
                )}

                {/* Select-all + populate */}
                <div className="triage-list-toolbar">
                  {typeFilter === 'paperless_import' && statusFilter === 'pending' && routineImports.length > 0 ? (
                    <Button size="sm" disabled={busyAction !== null || importDetailBusy || Boolean(paperlessWarning)} onClick={() => void importOperations.dismissRoutine(routineImports.map((item) => item.id))}>
                      Dismiss {routineImports.length} shown routine duplicate{routineImports.length === 1 ? '' : 's'}
                    </Button>
                  ) : null}
                  {statusFilter === 'pending' && bulkEligibleItems.length > 0 ? (
                    <label className="triage-select-all">
                      <input
                        type="checkbox"
                        checked={bulkEligibleItems.every((item) => checkedIds.has(item.id))}
                        onChange={selectAllVisible}
                      />
                      <span>Select visible</span>
                    </label>
                  ) : (
                    <span />
                  )}
                  <Button size="sm" disabled={namingScanning} onClick={() => void scanNaming()}>
                    {namingScanning ? 'Checking titles…' : 'Refresh title checks'}
                  </Button>
                  <Button size="sm" onClick={() => void handlePopulate()} disabled={populating}>
                    {populating ? 'Scanning…' : '🔄 Populate'}
                  </Button>
                </div>
                {namingScanning && <p role="status">Checking title conventions…</p>}
                {namingScanError && <p role="alert">{namingScanError}</p>}

                {/* Queue list */}
                <div className="triage-queue-list">
                  {queueInitialLoading ? <div className="document-workspace-loading"><SkeletonLoader rows={8} /></div> : visibleItems.length === 0 ? (
                    <EmptyState
                      title="Queue is empty"
                      desc={
                        query.trim()
                          ? 'No review items match the current search.'
                          : statusFilter === 'pending'
                          ? contextUnavailable ? 'Some reviews are unavailable. Retry loading them.' : 'No items need review. Use "Populate" to scan for new flagged items.'
                          : `No ${statusFilter} items found.`
                      }
                    />
                  ) : view === 'list' ? (
                    <div className="action-list-scroll">
                      <table className="action-list">
                        <thead><tr><th scope="col"><span className="sr-only">Select</span></th><th scope="col">Review</th><th scope="col">Type</th><th scope="col">Reason</th><th scope="col">Added</th></tr></thead>
                        <tbody>{visibleItems.map((item) => (
                          <tr key={item.id}>
                            <td>{statusFilter === 'pending' && bulkEligibleItems.some((candidate) => candidate.id === item.id) ? (
                              <input type="checkbox" aria-label={`Select ${itemTitle(item)}`} checked={checkedIds.has(item.id)} onChange={(event) => toggleCheck(item.id, event.nativeEvent instanceof MouseEvent && event.nativeEvent.shiftKey)} />
                            ) : null}</td>
                            <td><button type="button" className="action-list-open" onClick={() => {
                              if (detailsDirty || actionCorrectionIsDirty) {
                                setToast({ message: 'Save or discard edits before opening another item.', tone: 'error' });
                                return;
                              }
                              const next = new URLSearchParams(searchParams);
                              next.set('item', item.id);
                              next.delete('view');
                              setSelectedId(item.id);
                              setSearchParams(next, { replace: true });
                              setView('split');
                            }}>{itemTitle(item)}</button>
                            {item.contextReview?.correspondent ? <small>{item.contextReview.correspondent}</small> : null}</td>
                            <td>{typeLabel(item.item_type)}</td>
                            <td><strong>{urgency(item).reason}</strong><br />{item.reason || 'Flagged for review'}</td>
                            <td>{timeAgo(item.created_at)}</td>
                          </tr>
                        ))}</tbody>
                      </table>
                    </div>
                  ) : (
                    visibleItems.map((item) => {
                      const documentId = itemDocumentId(item);
                      return (
                      <article
                        key={item.id}
                        className={[
                          'triage-item',
                          selectedId === item.id ? 'selected' : '',
                          checkedIds.has(item.id) ? 'checked' : '',
                        ].filter(Boolean).join(' ')}
                        onClick={() => selectItem(item.id)}
                        role={item.contextReview ? 'button' : undefined}
                        tabIndex={item.contextReview ? 0 : undefined}
                        onKeyDown={item.contextReview ? (event) => {
                          if (event.key === 'Enter' || event.key === ' ') {
                            event.preventDefault();
                            selectItem(item.id);
                          }
                        } : undefined}
                      >
                        {documentId ? (
                          <img
                            className="triage-item-thumbnail"
                            src={endpoints.documents.thumbnailUrl(documentId)}
                            alt=""
                            loading="lazy"
                          />
                        ) : <div className="triage-item-thumbnail-placeholder">{typeLabel(item.item_type).slice(0, 1)}</div>}
                        <div className="triage-item-content">
                          <div className="triage-item-top">
                            {statusFilter === 'pending' && !item.contextReview && !['action_classification', 'ocr_quality_review', 'naming_review', 'paperless_import', 'quick_triage'].includes(item.item_type) && (
                              <input
                                type="checkbox"
                                checked={checkedIds.has(item.id)}
                                onChange={(e) => toggleCheck(item.id, e.nativeEvent instanceof MouseEvent && e.nativeEvent.shiftKey)}
                                onClick={(e) => e.stopPropagation()}
                              />
                            )}
                            <Badge tone={typeBadgeTone(item.item_type)}>{item.contextReview
                              ? ({ correspondent: 'CORRESPONDENT', series: 'SERIES', occurrence: 'PERIOD', expectation: 'SCHEDULE', member_review: 'MEMBERS' } as const)[item.contextReview.kind]
                              : typeLabel(item.item_type)}</Badge>
                            {item.metadata && typeof item.metadata.score_pct === 'number' && (
                              <ConfidenceBadge pct={item.metadata.score_pct as number} />
                            )}
                            {item.item_type === 'ocr_quality_review' && item.metadata?.review_status ? (
                              <Badge tone={String(item.metadata.review_status) === 'FAILED' ? 'danger' : 'warning'}>
                                {String(item.metadata.review_status).replaceAll('_', ' ')}
                              </Badge>
                            ) : null}
                            {item.item_type === 'ocr_quality_review' && item.metadata?.weakest_dimension ? (
                              <Badge tone="muted">
                                {String(item.metadata.weakest_dimension)} {String(item.metadata.weakest_score ?? '—')}
                              </Badge>
                            ) : null}
                          </div>
                          {item.item_type === 'paperless_import'
                            ? <button type="button" className="triage-item-title triage-import-select" onClick={(event) => { event.stopPropagation(); selectItem(item.id); }}>{itemTitle(item)}</button>
                            : <div className="triage-item-title">{itemTitle(item)}</div>}
                          <div className="triage-item-reason">{item.reason || 'Flagged for review'}</div>
                          <div className="triage-item-meta">
                            {item.contextReview ? <span>{item.contextReview.correspondent}</span> : null}
                            <Badge tone={urgency(item).rank < 2 ? 'warning' : 'muted'}>{urgency(item).reason}</Badge>
                            {item.item_type === 'ocr_quality_review' ? (
                              <span>Candidate: {String(item.metadata?.candidate_state ?? 'none')}</span>
                            ) : null}
                            {!item.contextReview ? <span>{timeAgo(item.created_at)}</span> : null}
                          </div>
                          {item.item_type === 'paperless_import' ? <>
                            <div className="triage-import-actions" onClick={(event) => event.stopPropagation()}>
                              {item.metadata?.document_state === 'live' && typeof item.metadata.duplicate_of === 'number' && item.metadata.duplicate_of > 0
                                ? <Link className="btn sm" to={`/document-views/${item.metadata.duplicate_of}`}>Open document</Link> : null}
                              {item.status === 'pending' && !isDismissed(imports.items[item.id]) ? <Button size="sm" disabled={busyAction !== null || importDetailBusy || Boolean(paperlessWarning) || Boolean(item.metadata?.unavailable_task_count) || Boolean(imports.items[item.id])} onClick={() => dismissImport(item)}>Dismiss</Button> : null}
                            </div>
                            {imports.items[item.id]?.state === 'failed' ? <p className="import-error" role="alert">{imports.items[item.id].message}</p> : null}
                          </> : null}
                        </div>
                      </article>
                    )})
                  )}
                </div>
                {queueTotal > pageSize && <nav className="triage-list-toolbar" aria-label="Review pages">
                  <Button size="sm" disabled={loading || currentPage === 0} onClick={() => changePage(currentPage - 1)}>Previous</Button>
                  <span>Page {currentPage + 1} of {lastPage + 1} · {error ? 'Count unavailable' : countsUpdating ? 'Updating count…' : `${queueTotal} ${contextUnavailable ? 'available ' : ''}matching`}</span>
                  <Button size="sm" disabled={loading || currentPage === lastPage} onClick={() => changePage(currentPage + 1)}>Next</Button>
                </nav>}
              </>
            )}
          </section>
            </>
          )}
        >

          {/* ── Detail panel (right) ── */}
          <section className={[
            'triage-detail-panel',
            selectedItem && ['action_classification', 'ocr_quality_review'].includes(selectedItem.item_type)
              ? 'document-workspace-detail-host'
              : '',
          ].filter(Boolean).join(' ')}>
            {selectedItem && itemDocumentId(selectedItem) !== null && quickTarget?.itemId !== selectedItem.id ? (
              <Button disabled={detailsDirty || actionCorrectionIsDirty || busyAction !== null}
                onClick={() => setQuickTarget({ itemId: selectedItem.id, documentId: itemDocumentId(selectedItem) as number })}>
                Open quick triage
              </Button>
            ) : null}
            {selectedItem && quickTarget?.itemId === selectedItem.id ? (
              <div>
                <Button disabled={quickDirty} onClick={() => setQuickTarget(null)}>Back to review</Button>
                <BrowseDocument key={quickTarget.documentId} documentId={quickTarget.documentId} embedded initialTab="quick"
                  parentGuardsNavigation onDirtyChange={setQuickDirty} />
              </div>
            ) : selectedItem ? (
              selectedItem.contextReview ? (
                <div className="triage-context-detail">
                  <Badge tone="info">Series &amp; coverage</Badge>
                  <h2>{selectedItem.contextReview.title}</h2>
                  <p>{selectedItem.contextReview.correspondent}</p>
                  <p>{selectedItem.reason}</p>
                  <p>Review this item in its original workflow. It is not a separate document-triage task.</p>
                  <div className="triage-context-links">
                    <Link to={selectedItem.contextReview.href}>{selectedItem.contextReview.action}</Link>
                    {selectedItem.contextReview.seriesHref ? <Link to={selectedItem.contextReview.seriesHref}>Open series timeline</Link> : null}
                  </div>
                </div>
              ) : selectedItem.item_type === 'quick_triage' ? (
                <div className="triage-context-detail">
                  <Badge tone="info">Quick triage</Badge>
                  <h2>{itemTitle(selectedItem)}</h2>
                  <p>Review the relevant details in the document before marking each decision reviewed.</p>
                  <p>Marking a decision reviewed does not confirm a match or complete a payment.</p>
                  {itemDocumentId(selectedItem) === null ? <p role="alert">This review has no valid document ID.</p> : null}
                  {quickReviewDecisions(selectedItem).length === 0
                    ? <p role="alert">These review details are incomplete. Refresh the queue.</p>
                    : quickReviewDecisions(selectedItem).map((decision) => (
                      <div className="triage-detail-row" key={decision.decision}>
                        <div><strong>{decision.label}</strong>
                          {decision.suggested_labels?.length
                            ? <p>AI suggestions: {decision.suggested_labels.join(', ')}. They remain unaccepted until you choose them in quick triage.</p>
                            : null}
                          {decision.decision === 'suggestions' && selectedItem.status !== 'resolved'
                            ? <p>Freshness unverified: the document may have changed since this analysis. Open quick triage to check it and mark it reviewed, or set it aside without accepting these suggestions. It returns if the suggestions or analyzed document change.</p>
                            : null}
                        </div>
                        {selectedItem.status === 'resolved'
                          ? <span>{decision.outcome === 'set_aside' ? 'Set aside, not accepted' : 'Reviewed'}</span>
                          : null}
                        {decision.decision === 'suggestions' ? (decision.suggestion_signature
                          && (selectedItem.status !== 'resolved' || decision.outcome === 'set_aside') ? (
                            <Button size="sm" disabled={busyAction !== null || quickReviewUncertain || itemDocumentId(selectedItem) === null}
                              onClick={() => void handleQuickReview(selectedItem, decision)}>
                              {selectedItem.status === 'resolved' ? 'Reopen' : 'Set aside'}
                            </Button>
                          ) : null) : selectedItem.status === 'resolved' ? null : (
                          <Button size="sm" disabled={busyAction !== null || quickReviewUncertain || itemDocumentId(selectedItem) === null}
                            onClick={() => void handleQuickReview(selectedItem, decision)}>Mark reviewed</Button>
                        )}
                      </div>
                    ))}
                </div>
              ) : selectedItem.item_type === 'paperless_import' ? (
                <PaperlessImportDetail key={selectedItem.id} id={selectedItem.id}
                  externallyBusy={busyAction !== null}
                  onBusyChange={setImportDetailBusy}
                  onDismiss={() => advancePast(selectedItem.id)}
                  onChanged={() => void loadData()} />
              ) : selectedItem.item_type === 'action_classification' ? (
                <DocumentWorkspaceDocumentView
                  className="document-review-document"
                  document={{
                    id: itemDocumentId(selectedItem) ?? Number(selectedItem.target_id),
                    context: 'Needs Review · Action',
                    title: itemTitle(selectedItem),
                    date: String(selectedItem.metadata?.document_date ?? 'Not set'),
                    correspondent: String(selectedItem.metadata?.correspondent ?? 'Not set'),
                    documentType: String(selectedItem.metadata?.document_type ?? 'Not set'),
                  }}
                  activeTab={documentTab}
                  onTabChange={changeDocumentTab}
                  showCounts={itemDocumentId(selectedItem) !== null}
                  deleteBlocked={detailsDirty || actionCorrectionIsDirty}
                  onDeleted={itemDocumentId(selectedItem)
                    ? () => leaveDeletedDocument(itemDocumentId(selectedItem) as number, selectedItem.id)
                    : undefined}
                  previewUrl={itemDocumentId(selectedItem)
                    ? `${endpoints.documents.previewUrl(itemDocumentId(selectedItem) as number)}#page=1&view=FitH`
                    : undefined}
                  tabs={[
                    { key: 'actions', label: 'Actions' },
                    { key: 'metadata', label: 'Details' },
                    ocrTab(ocrSummary.assessment),
                    ...(itemDocumentId(selectedItem) ? [{ key: 'related', label: 'Related' }] : []),
                  ]}
                >
                  {documentTab === 'actions' ? (
                  <>
                  <div className="document-review-guidance text-muted">
                    {selectedReviewCanResolve
                      ? 'Decide what OWL should believe before this becomes actionable work.'
                      : 'This review is complete. The accepted values are shown below.'}
                  </div>
                  <Card title="Document action review">
                    <div className="triage-detail-info">
                      <div className="triage-detail-row">
                        <span>Suggested type</span>
                        <strong>{String(selectedItem.metadata?.action_type ?? 'REVIEW')}</strong>
                      </div>
                      <div className="triage-detail-row">
                        <span>Confidence</span>
                        <strong>{String(selectedItem.metadata?.confidence ?? '—')}%</strong>
                      </div>
                      <div className="triage-detail-row">
                        <span>Due date</span>
                        <strong>{String(selectedItem.metadata?.due_date ?? 'No due date')}</strong>
                      </div>
                      <div className="triage-detail-row">
                        <span>Amount</span>
                        <strong>{formatDocumentCurrency(
                          typeof selectedItem.metadata?.amount === 'number' || typeof selectedItem.metadata?.amount === 'string'
                            ? selectedItem.metadata.amount : null,
                          typeof selectedItem.metadata?.currency === 'string' ? selectedItem.metadata.currency : null,
                          defaultCurrency,
                        ) || '—'}</strong>
                      </div>
                    </div>
                    {selectedReviewCanResolve && actionCorrection && (
                      <div className="triage-action-set-review">
                        <div className="triage-action-set-heading">
                          <div>
                            <strong>Proposed actions on this document</strong>
                            <span>{additionalActionCorrections.length + 1} proposed</span>
                          </div>
                          <Button
                            size="sm"
                            onClick={() => setAdditionalActionCorrections((current) => [
                              ...current,
                              emptyActionCorrection(),
                            ])}
                          >
                            Add action
                          </Button>
                        </div>
                        <ActionCorrectionEditor
                          draft={actionCorrection}
                          index={0}
                          onChange={(draft) => setActionCorrection(draft)}
                        />
                        {additionalActionCorrections.map((draft, index) => (
                          <div className="triage-additional-action" key={index}>
                            <div className="triage-additional-action-header">
                              <strong>Action {index + 2}</strong>
                              <Button
                                size="sm"
                                variant="ghost"
                                onClick={() => setAdditionalActionCorrections((current) => (
                                  current.filter((_, candidateIndex) => candidateIndex !== index)
                                ))}
                              >
                                Remove
                              </Button>
                            </div>
                            <ActionCorrectionEditor
                              draft={draft}
                              index={index + 1}
                              onChange={(nextDraft) => setAdditionalActionCorrections((current) => (
                                current.map((candidate, candidateIndex) => (
                                  candidateIndex === index ? nextDraft : candidate
                                ))
                              ))}
                            />
                          </div>
                        ))}
                      </div>
                    )}
                    {selectedReviewCanResolve && actionCorrectionMissingRequirement && (
                      <p className="triage-action-requirement" role="status">
                        {actionCorrectionMissingRequirement}
                      </p>
                    )}
                    {selectedReviewCanResolve ? (
                      <div className="btn-group">
                        <Button
                          variant="success"
                          disabled={
                            busyAction !== null
                            || actionCorrectionMissingRequirement !== null
                          }
                          onClick={() => {
                            if (actionCorrectionIsDirty) {
                              void correctActionClassification(selectedItem.id);
                            } else {
                              void handleResolve(selectedItem.id, 'confirm');
                            }
                          }}
                        >
                          {additionalActionCorrections.length > 0
                            ? `Accept ${additionalActionCorrections.length + 1} actions`
                            : actionCorrectionIsDirty
                              ? 'Save corrections'
                              : 'Accept suggestion'}
                        </Button>
                        {actionCorrectionIsDirty && (
                          <Button
                            variant="ghost"
                            disabled={busyAction !== null}
                            onClick={() => {
                              setActionCorrection(detectedActionCorrection);
                              setAdditionalActionCorrections([]);
                            }}
                          >
                            Reset to suggested values
                          </Button>
                        )}
                        <Button
                          variant="danger"
                          disabled={busyAction !== null}
                          onClick={() => void handleResolve(selectedItem.id, 'no_action')}
                        >
                          Not an action
                        </Button>
                        <Button
                          variant="ghost"
                          disabled={busyAction !== null}
                          onClick={() => void handleResolve(selectedItem.id, 're_evaluate')}
                          title="Discard these values and rerun extraction from the original document."
                        >
                          Analyze document again
                        </Button>
                      </div>
                    ) : (
                      <div className="triage-action-resolution" role="status">
                        <div>
                          <strong>
                            {selectedItem.resolved_action === 'correct'
                              ? 'Corrections saved'
                              : selectedItem.resolved_action === 'confirm'
                                ? 'Suggestion accepted'
                                  : 'Not an action'}
                          </strong>
                          <span>
                            {selectedItem.resolved_at
                              ? `Completed ${parseApiDate(selectedItem.resolved_at).toLocaleString()}`
                              : 'Review completed'}
                          </span>
                        </div>
                        {['confirm', 'correct'].includes(selectedItem.resolved_action ?? '') && (
                          <a href={`#/actions/${selectedItem.metadata?.action_id ?? selectedItem.target_id}`}>
                            View action
                          </a>
                        )}
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => setConfirmReviseId(selectedItem.id)}
                        >
                          Revise decision
                        </Button>
                      </div>
                    )}
                  </Card>
                  {selectedReviewCanResolve && itemDocumentId(selectedItem) !== null ? (
                    <ProposalPaymentEvidence
                      key={selectedItem.id}
                      documentId={itemDocumentId(selectedItem) as number}
                      actions={[{
                        id: Number(selectedItem.metadata?.action_id ?? selectedItem.target_id),
                        title: itemTitle(selectedItem),
                        action_type: String(selectedItem.metadata?.action_type ?? 'REVIEW'),
                        origin: 'analysis_proposal',
                      }]}
                    />
                  ) : null}
                  </>
                  ) : null}
                  {documentTab === 'metadata' ? (
                    itemDocumentId(selectedItem) ? <DocumentDetailsEditor
                      key={itemDocumentId(selectedItem)}
                      documentId={itemDocumentId(selectedItem) as number}
                      onDirtyChange={setDetailsDirty}
                      onSaved={() => {}}
                    /> : <p>Document details are unavailable for this review item.</p>
                  ) : null}
                  {documentTab === 'ocr' && itemDocumentId(selectedItem) ? (
                    <DocumentOcrTab
                      documentId={itemDocumentId(selectedItem) as number}
                      state={ocrSummary}
                      onReviewMarked={() => void loadData()}
                    />
                  ) : null}
                  {documentTab === 'related' && itemDocumentId(selectedItem) ? (
                    <ReviewRelatedTab item={selectedItem} documentId={itemDocumentId(selectedItem) as number}
                      onToast={(message, tone) => setToast({ message, tone })} />
                  ) : null}
                </DocumentWorkspaceDocumentView>
              ) : selectedItem.item_type === 'eob_match_review' ? (
                /* EOB Match Review — rich detail component (#834) */
                <>
                  <TriageDetailBreadcrumb item={selectedItem} />
                  <EobMatchDetail
                    matchId={Number(selectedItem.target_id)}
                    triageItemId={selectedItem.id}
                    onResolved={() => {
                      void loadData();
                    }}
                    onSkip={() => {
                      // Advance to next item in the list
                      const currentIndex = items.findIndex((i) => i.id === selectedItem.id);
                      const nextItem = items[currentIndex + 1] ?? items[0];
                      if (nextItem && nextItem.id !== selectedItem.id) {
                        selectItem(nextItem.id);
                      }
                    }}
                  />
                </>
              ) : selectedItem.item_type === 'ocr_quality_review' ? (
                <DocumentWorkspaceDocumentView
                  className="document-review-document document-review-ocr"
                  document={{
                    id: itemDocumentId(selectedItem) ?? Number(selectedItem.target_id),
                    context: 'Needs Review · OCR',
                    title: itemTitle(selectedItem),
                    date: String(selectedItem.metadata?.document_date ?? 'Not set'),
                    correspondent: String(selectedItem.metadata?.correspondent ?? 'Not set'),
                    documentType: String(selectedItem.metadata?.document_type ?? 'Not set'),
                  }}
                  activeTab={documentTab}
                  onTabChange={changeDocumentTab}
                  showCounts={itemDocumentId(selectedItem) !== null}
                  deleteBlocked={detailsDirty}
                  onDeleted={itemDocumentId(selectedItem)
                    ? () => leaveDeletedDocument(itemDocumentId(selectedItem) as number, selectedItem.id)
                    : undefined}
                  tabs={[
                    ocrTab(ocrSummary.assessment),
                    { key: 'metadata', label: 'Details' },
                    ...(itemDocumentId(selectedItem) ? [{ key: 'related', label: 'Related' }] : []),
                  ]}
                  headerActions={(
                    <div className="btn-group">
                      {['pending', 'deferred'].includes(selectedItem.status) ? (
                        <>
                          <Button
                            variant="success"
                            disabled={busyAction !== null || detailsDirty}
                            onClick={() => void handleResolve(selectedItem.id, 'mark_reviewed')}
                          >
                            Mark OCR review complete
                          </Button>
                          <Button
                            disabled={busyAction !== null || detailsDirty}
                            onClick={() => void handleDefer(selectedItem.id)}
                          >
                            Review later
                          </Button>
                        </>
                      ) : (
                        <Button
                          variant="ghost"
                          disabled={busyAction !== null || detailsDirty}
                          onClick={() => setConfirmReviseId(selectedItem.id)}
                        >
                          Revise decision
                        </Button>
                      )}
                    </div>
                  )}
                >
                  {documentTab === 'ocr' ? (
                    <>
                    <div className="document-review-guidance">
                      <strong>OCR review reason:</strong> {selectedItem.reason || 'OCR quality needs review.'}
                      <span>
                        {selectedItem.metadata?.weakest_dimension
                          ? `Weakest signal: ${String(selectedItem.metadata.weakest_dimension)} ${String(selectedItem.metadata.weakest_score ?? '—')}`
                          : 'Review the OCR evidence and candidate state.'}
                        {' · '}
                        Candidate: {String(selectedItem.metadata?.candidate_state ?? 'none')}
                      </span>
                    </div>
                    <div className="triage-ocr-inspector">
                    <OcrFocusInspector
                      documentId={Number(selectedItem.metadata?.document_id ?? selectedItem.target_id)}
                      contextLabel="Needs Review"
                      onReturn={() => selectItem(null)}
                    />
                    </div>
                    </>
                  ) : null}
                  {documentTab === 'metadata' ? (
                    itemDocumentId(selectedItem) ? <DocumentDetailsEditor
                      key={itemDocumentId(selectedItem)}
                      documentId={itemDocumentId(selectedItem) as number}
                      onDirtyChange={setDetailsDirty}
                      onSaved={() => {}}
                    /> : <p>Document details are unavailable for this review item.</p>
                  ) : null}
                  {documentTab === 'related' && itemDocumentId(selectedItem) ? (
                    <ReviewRelatedTab item={selectedItem} documentId={itemDocumentId(selectedItem) as number}
                      onToast={(message, tone) => setToast({ message, tone })} />
                  ) : null}
                </DocumentWorkspaceDocumentView>
              ) : selectedItem.item_type === 'naming_review' ? (
                <>
                  <TriageDetailBreadcrumb item={selectedItem} />
                  <div className="triage-detail-header"><div>
                    <div className="triage-detail-title">{itemTitle(selectedItem)}</div>
                    <p>{selectedItem.reason}</p>
                    <p>Title findings are refreshed when Needs Review opens. Review the current evidence before changing any titles.</p>
                    {selectedItem.target_type === 'series' ? (
                      <Link to={`/coverage/series/${encodeURIComponent(selectedItem.target_id)}?titleReview=1`}>Review series titles</Link>
                    ) : selectedItem.target_type === 'rule' ? (
                      <Link to={`/settings?titleRule=${encodeURIComponent(selectedItem.target_id)}#naming-rules`}>Review matching titles</Link>
                    ) : <p role="alert">This title review is unavailable. Retry the title scan.</p>}
                  </div>
                  {selectedItem.status === 'pending' && <Button disabled={busyAction !== null} onClick={() => void handleDefer(selectedItem.id)}>Review later</Button>}
                  </div>
                </>
              ) : selectedItem.item_type === 'orphan_document' ? (
                /* Orphan Document — rich detail component (#831) */
                <>
                  <TriageDetailBreadcrumb item={selectedItem} />
                  <OrphanDetail
                    triageItem={selectedItem}
                    onResolved={() => {
                      void loadData();
                    }}
                    onSkip={() => {
                      const currentIndex = items.findIndex((i) => i.id === selectedItem.id);
                      const nextItem = items[currentIndex + 1] ?? items[0];
                      if (nextItem && nextItem.id !== selectedItem.id) {
                        selectItem(nextItem.id);
                      }
                    }}
                  />
                </>
              ) : (
                <>
                <TriageDetailBreadcrumb item={selectedItem} />
                <div className="triage-detail-header">
                  <div>
                    <div className="triage-detail-title">{itemTitle(selectedItem)}</div>
                    <div className="text-muted">
                      <Badge tone={typeBadgeTone(selectedItem.item_type)}>{typeLabel(selectedItem.item_type)}</Badge>
                      {' · '}
                      Status: {selectedItem.status}
                      {' · '}
                      Stored priority (type-specific): {selectedItem.priority}
                    </div>
                  </div>
                  <div className="btn-group">
                    {selectedItem.item_type !== 'duplicate_document' && (
                      <>
                        <Button
                          variant="success"
                          onClick={() => void handleResolve(selectedItem.id, 'confirm')}
                          disabled={busyAction !== null || selectedItem.status !== 'pending'}
                          title="Accept (Y)"
                        >
                          Accept
                        </Button>
                        <Button
                          variant="danger"
                          onClick={() => void handleResolve(selectedItem.id, 'reject')}
                          disabled={busyAction !== null || selectedItem.status !== 'pending'}
                          title="Reject (N)"
                        >
                          Reject
                        </Button>
                      </>
                    )}
                    <Button
                      onClick={() => void handleDefer(selectedItem.id)}
                      disabled={busyAction !== null || selectedItem.status !== 'pending'}
                      title="Review later (D)"
                    >
                      Review later
                    </Button>
                    <MoreActionsMenu
                      disabled={busyAction !== null || selectedItem.status !== 'pending'}
                      onDismiss={() => void handleDismiss(selectedItem.id)}
                    />
                    {selectedItem.status !== 'pending' ? (
                      <Button
                        variant="ghost"
                        disabled={busyAction !== null}
                        onClick={() => setConfirmReviseId(selectedItem.id)}
                      >
                        Revise decision
                      </Button>
                    ) : null}
                  </div>
                </div>

                {/* Reason banner — skip for types with dedicated detail components */}
                {selectedItem.reason && !['grouping_anomaly', 'duplicate_document'].includes(selectedItem.item_type) && (
                  <div className="triage-reason-banner">
                    <strong>Flagged for review:</strong> {selectedItem.reason}
                  </div>
                )}

                {/* Item info card — skip for types with dedicated detail components */}
                {!['grouping_anomaly', 'duplicate_document'].includes(selectedItem.item_type) && (
                <Card title="Item details">
                  <div className="triage-detail-info">
                    <div className="triage-detail-row">
                      <span>Type</span>
                      <strong>{typeLabel(selectedItem.item_type)}</strong>
                    </div>
                    <div className="triage-detail-row">
                      <span>Stored priority (type-specific)</span>
                      <strong>{selectedItem.priority}</strong>
                    </div>
                    <div className="triage-detail-row">
                      <span>Source</span>
                      <strong>{selectedItem.source}</strong>
                    </div>
                    <div className="triage-detail-row">
                      <span>Target</span>
                      <strong>{selectedItem.target_type}: {selectedItem.target_id}</strong>
                    </div>
                    <div className="triage-detail-row">
                      <span>Created</span>
                      <strong>{selectedItem.created_at ? parseApiDate(selectedItem.created_at).toLocaleString() : '—'}</strong>
                    </div>
                    {selectedItem.deferred_until && (
                      <div className="triage-detail-row">
                        <span>Review after</span>
                        <strong>{parseApiDate(selectedItem.deferred_until).toLocaleString()}</strong>
                      </div>
                    )}
                    {selectedItem.resolved_at && (
                      <div className="triage-detail-row">
                        <span>Resolved</span>
                        <strong>{selectedItem.resolved_action} at {parseApiDate(selectedItem.resolved_at).toLocaleString()}</strong>
                      </div>
                    )}
                  </div>
                </Card>
                )}

                {/* Document preview — show when target is a document */}
                {selectedItem.target_type === 'document' && selectedItem.target_id && !Number.isNaN(Number(selectedItem.target_id)) && (
                  <Card title="Document preview">
                    <DocumentPreview
                      documentId={Number(selectedItem.target_id)}
                    />
                  </Card>
                )}

                {/* Type-specific detail views */}
                {selectedItem.item_type === 'grouping_anomaly' ? (
                  <StatementGroupingDetail
                    seriesId={selectedItem.target_id}
                    triageItemId={selectedItem.id}
                    reason={selectedItem.reason}
                    onResolved={(action) => {
                      setToast({ message: `Series ${action} completed.`, tone: 'success' });
                      void loadData();
                      // Auto-advance to next item
                      const currentIdx = items.findIndex(i => i.id === selectedItem.id);
                      const next = items[currentIdx + 1] || items[currentIdx - 1];
                      selectItem(next?.id ?? null);
                    }}
                  />
                ) : selectedItem.item_type === 'duplicate_document' && selectedItem.metadata?.duplicate_pair_id ? (
                  <DuplicateDetail
                    pairId={selectedItem.metadata.duplicate_pair_id as string}
                    onResolved={() => void loadData()}
                    onReviewLater={selectedItem.status === 'pending' ? () => void handleDefer(selectedItem.id) : undefined}
                    onDismiss={selectedItem.status === 'pending' ? () => void handleDismiss(selectedItem.id) : undefined}
                  />
                ) : (
                  /* Metadata dump — placeholder for remaining detail views */
                  <Card title="Item metadata">
                    <div className="triage-metadata-dump">
                      {selectedItem.metadata ? (
                        <pre>{JSON.stringify(selectedItem.metadata, null, 2)}</pre>
                      ) : (
                        <div className="text-muted">No additional metadata available for this item.</div>
                      )}
                    </div>
                  </Card>
                )}

                {/* Metadata correction link — when target is a document */}
                {(selectedItem.target_type === 'document' || selectedItem.metadata?.document_id) && (
                  <div className="triage-metadata-link">
                    <a href={`#/metadata/${selectedItem.metadata?.document_id ?? selectedItem.target_id}`}>
                      ✏️ Correct Metadata →
                    </a>
                  </div>
                )}
              </>
              )
            ) : queueInitialLoading ? (
              <div className="document-workspace-loading"><SkeletonLoader variant="detail-panel" /></div>
            ) : (
              <EmptyState
                title="No review item selected"
                desc="Choose an item to inspect its details, metadata, and available actions."
              />
            )}
          </section>
        </DocumentWorkspaceFrame>

      {/* Confirmation modal for destructive bulk actions */}
      {pendingBulkAction && (
        <div className="triage-modal-overlay" onClick={() => setPendingBulkAction(null)}>
          <div className="triage-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="triage-modal-title">
              Confirm bulk action
            </div>
            <p className="triage-modal-desc">
              Are you sure you want to <strong>{reviewActionLabel(pendingBulkAction.action)}</strong>{' '}
              {pendingBulkAction.ids.length} item{pendingBulkAction.ids.length !== 1 ? 's' : ''}?
              This action cannot be easily undone in bulk.
            </p>
            <div className="triage-modal-actions">
              <Button size="sm" onClick={() => setPendingBulkAction(null)}>Cancel</Button>
              <Button
                variant={pendingBulkAction.action === 'reject' ? 'danger' : 'ghost'}
                size="sm"
                onClick={() => void confirmPendingBulkAction()}
              >
                {pendingBulkAction.action === 'reject' ? 'Reject' : 'Dismiss'} {pendingBulkAction.ids.length} items
              </Button>
            </div>
          </div>
        </div>
      )}

      {confirmReviseId && (
        <div className="triage-modal-overlay" onClick={() => setConfirmReviseId(null)}>
          <div className="triage-modal" role="dialog" aria-modal="true" aria-labelledby="revise-review-title" onClick={(event) => event.stopPropagation()}>
            <div className="triage-modal-title" id="revise-review-title">
              Reopen this document review?
            </div>
            <p className="triage-modal-desc">
              The accepted values will remain visible while you revise them. If the resulting action was already completed,
              its completion history is preserved and the revised classification may change downstream metadata.
            </p>
            <div className="triage-modal-actions">
              <Button size="sm" onClick={() => setConfirmReviseId(null)}>Cancel</Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  const itemId = confirmReviseId;
                  setConfirmReviseId(null);
                  void handleUndo(itemId);
                }}
              >
                Reopen review
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation modal for threshold auto-accept */}
      {pendingThreshold && (
        <div className="triage-modal-overlay" onClick={() => setPendingThreshold(false)}>
          <div className="triage-modal" role="dialog" aria-modal="true" onClick={(e) => e.stopPropagation()}>
            <div className="triage-modal-title">
              Auto-accept matches ≥ {thresholdPct}%
            </div>
            <p className="triage-modal-desc">
              This will accept <strong>all pending EOB matches</strong> with a confidence score
              of {thresholdPct}% or higher. This may affect many items.
            </p>
            <div className="triage-modal-actions">
              <Button size="sm" onClick={() => setPendingThreshold(false)}>Cancel</Button>
              <Button
                variant="success"
                size="sm"
                onClick={() => void executeBulkConfirmThreshold()}
              >
                ⚡ Auto-accept
              </Button>
            </div>
          </div>
        </div>
      )}

      {/* Keyboard shortcuts overlay (UX-11) */}
      {showShortcuts && (
        <div className="triage-modal-overlay" onClick={() => setShowShortcuts(false)}>
          <div className="triage-modal triage-shortcuts-modal" role="dialog" aria-modal="true" aria-label="Keyboard shortcuts" onClick={(e) => e.stopPropagation()}>
            <div className="triage-modal-title">
              ⌨️ Keyboard shortcuts
            </div>
            <div className="triage-shortcuts-grid">
              <div className="triage-shortcut-section">
                <div className="triage-shortcut-section-title">Document review actions</div>
                <div className="triage-shortcut-row"><kbd>Y</kbd><span>Accept selected item</span></div>
                <div className="triage-shortcut-row"><kbd>N</kbd><span>Reject selected item</span></div>
                <div className="triage-shortcut-row"><kbd>D</kbd><span>Review again in 7 days</span></div>
              </div>
              <div className="triage-shortcut-section">
                <div className="triage-shortcut-section-title">Navigation</div>
                <div className="triage-shortcut-row"><kbd>↑</kbd><span>Previous item</span></div>
                <div className="triage-shortcut-row"><kbd>↓</kbd><span>Next item</span></div>
                <div className="triage-shortcut-row"><kbd>S</kbd><span>Skip (next item)</span></div>
                <div className="triage-shortcut-row"><kbd>F</kbd><span>Toggle queue panel</span></div>
              </div>
              <div className="triage-shortcut-section">
                <div className="triage-shortcut-section-title">General</div>
                <div className="triage-shortcut-row"><kbd>?</kbd><span>Show this help</span></div>
                <div className="triage-shortcut-row"><kbd>Esc</kbd><span>Close modal / deselect</span></div>
              </div>
            </div>
            <p>Series and coverage decisions open in their own review workflow.</p>
            <div className="triage-modal-actions">
              <Button size="sm" onClick={() => setShowShortcuts(false)}>Close</Button>
            </div>
          </div>
        </div>
      )}

      {/* Keyboard hint bar */}
      <div className="triage-keyboard-hint">
        {!selectedItem?.contextReview && selectedItem?.item_type !== 'paperless_import' ? <><kbd>Y</kbd> Accept · <kbd>N</kbd> Reject · <kbd>D</kbd> Review later · </> : null}
        <kbd>S</kbd> Skip · <kbd>↑↓</kbd> Navigate · <kbd>F</kbd> Toggle queue ·{' '}
        <button type="button" className="triage-shortcuts-link" onClick={() => setShowShortcuts(true)}>
          <kbd>?</kbd> All shortcuts
        </button>
      </div>

      {/* Toast with optional undo */}
      {toast && (
        <div className="triage-toast-wrapper">
          <Toast message={toast.message} tone={toast.tone} onDismiss={() => setToast(null)} />
          {toast.undoId && (
            <button className="triage-undo-btn" onClick={() => void handleUndo(toast.undoId!)}>
              Undo
            </button>
          )}
        </div>
      )}
    </>
  );
}
