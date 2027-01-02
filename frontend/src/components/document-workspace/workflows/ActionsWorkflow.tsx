import { parseApiDate } from '../../../lib/dateTime';
import * as Popover from '@radix-ui/react-popover';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  List,
  PanelLeft,
  RefreshCw,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { BrowseDocument } from '../../../pages/BrowseDocumentDetail';
import { Button, EmptyState, ErrorState, SkeletonLoader, Toast } from '../../ui';
import {
  DocumentWorkspaceFrame,
} from '../../DocumentWorkspace';
import DocumentWorkspaceDocumentView from '../DocumentWorkspaceDocumentView';
import DocumentPreviewPane, { type PreviewAvailability } from '../DocumentPreviewPane';
import DocumentSourceRecovery from '../DocumentSourceRecovery';
import DocumentActionsTab from '../tabs/DocumentActionsTab';
import DocumentDetailsEditor from '../DocumentDetailsEditor';
import useUnsavedWorkspaceWarning from '../useUnsavedWorkspaceWarning';
import DocumentOcrTab from '../tabs/DocumentOcrTab';
import DocumentRelatedTab from '../tabs/DocumentRelatedTab';
import DocumentRelationshipsPanel from '../../DocumentRelationshipsPanel';
import DocumentNotesHistory from '../../DocumentNotesHistory';
import ActionTypeBadge from '../../ActionTypeBadge';
import {
  DOCUMENT_ACTION_TYPES,
  documentActionMutation,
  formatDocumentActionType,
  normalizeDocumentActionType,
  type DocumentActionDraft,
  type DocumentActionStatus,
} from '../../../lib/documentActions';
import OcrFocusInspector from '../../OcrFocusInspector';
import WorkspaceQueueControls from '../WorkspaceQueueControls';
import PaymentScanControls from '../PaymentScanControls';
import ActionsList, { type ActionListSection } from './ActionsList';
import ActionPriorityPanel, { PriorityHelp, PriorityReason } from './ActionPriorityPanel';
import usePaymentCheck from './usePaymentCheck';
import { paymentStateOf,
  PRIORITY_TIERS,
  actionPriority,
  comparePriority,
  daysUntilDue,
  hasPastDueNotice,
  type ActionPriority,
  type PaymentEvidence,
  type PaymentState,
  type PriorityTier,
} from '../../../lib/actionPriority';
import { useOcrSummary } from '../../../hooks/useOcrSummary';
import { ocrTab } from '../OcrTabLabel';
import { endpoints, type DocumentSummaryModel } from '../../../lib/api';
import { getToastDuration } from '../../../lib/toast';
import { formatDocumentCurrency } from '../../../lib/currency';
import { matchesActionDueFilter, type ActionDueFilter } from '../../../lib/actionDueDates';
import { useCurrencySettings } from '../../CurrencySettings';
import '../../../styles/document-workspace.css';

type LifecycleFilter = 'pending' | 'snoozed' | 'resolved';
type ActionSort = 'priority' | 'due_asc' | 'amount_desc' | 'recent';
type Grouping = 'priority' | 'due' | 'correspondent' | 'type' | 'none';
type QuickFilter = 'overdue' | 'week' | 'nopay';

const SORT_OPTIONS: Array<{ value: ActionSort; label: string }> = [
  { value: 'priority', label: 'Priority' },
  { value: 'due_asc', label: 'Due soonest' },
  { value: 'amount_desc', label: 'Highest amount' },
  { value: 'recent', label: 'Recently added' },
];
const GROUP_OPTIONS: Array<{ value: Grouping; label: string }> = [
  { value: 'priority', label: 'Priority' },
  { value: 'due', label: 'Due period' },
  { value: 'correspondent', label: 'Correspondent' },
  { value: 'type', label: 'Type' },
  { value: 'none', label: 'None' },
];
const QUICK_FILTERS: ReadonlyArray<[QuickFilter, string]> = [
  ['overdue', 'Overdue'],
  ['week', 'Due this week'],
  ['nopay', 'No payment found'],
];
const PAYMENT_FILTERS: ReadonlyArray<[PaymentState, string]> = [
  ['possible', 'Possible payment'],
  ['none', 'No payment found'],
  ['unchecked', 'Not confirmed either way'],
];
const OVERDUE_AGES: ReadonlyArray<[string, string, number, number]> = [
  ['1-30', '1–30 days', 1, 30],
  ['31-90', '31–90 days', 31, 90],
  ['90+', 'Over 90 days', 91, Number.MAX_SAFE_INTEGER],
];
// TODO documents have no action to score, so they sit between urgent and optional work.
const PRIORITY_SECTIONS = [
  ...PRIORITY_TIERS.slice(0, 2),
  { key: 'todo', label: 'Needs details', hint: 'Tagged TODO in Paperless' },
  ...PRIORITY_TIERS.slice(2),
];
const DUE_SECTIONS = [
  { key: 'overdue', label: 'Overdue' },
  { key: 'today', label: 'Today' },
  { key: 'week', label: 'Next 7 days' },
  { key: 'later', label: 'Later' },
  { key: 'none', label: 'No date' },
];
type WorkspaceTab = 'metadata' | 'actions' | 'related' | 'notes' | 'history' | 'ocr';
type ActionStatus = 'completed' | 'dismissed' | 'pending' | 'acknowledged' | 'snoozed' | 'not_an_action';

const DUE_FILTERS: ReadonlyArray<[ActionDueFilter, string]> = [
  ['overdue', 'Overdue'],
  ['today', 'Due today'],
  ['next7days', 'Next 7 days'],
  ['later', 'Later'],
  ['no_date', 'No due date'],
];

interface ActionHistoryEvent {
  id: number;
  event_type?: string | null;
  previous_status?: string | null;
  new_status?: string | null;
  created_at?: string | null;
  details?: { reason?: string; previous_document_id?: number; document_id?: number };
}

interface LinkedDocument {
  document_id: number;
  role: string;
  title?: string | null;
  correspondent?: string | null;
  document_type?: string | null;
  document_date?: string | null;
  thumbnail_url?: string | null;
  preview_url?: string | null;
  document_summary?: DocumentSummaryModel;
}

interface ActionItem {
  id: number;
  document_id?: number | null;
  document_title?: string | null;
  action_type?: string | null;
  title?: string | null;
  summary?: string | null;
  payee_or_owner?: string | null;
  reference?: string | null;
  due_date?: string | null;
  amount?: number | null;
  document_amount?: number | null;
  urgency?: string | null;
  confidence?: number | null;
  status?: string | null;
  correspondent?: string | null;
  document_date?: string | null;
  document_type?: string | null;
  extracted_data?: {
    payment_url?: string | null;
    phone?: string | null;
    email?: string | null;
    reference_number?: string | null;
    links?: Array<{ url: string; label?: string | null; purpose?: string | null }> | null;
  } | null;
  ai_reasoning?: string | null;
  recommended_cta?: {
    id: string;
    label: string;
    url?: string | null;
    phone?: string | null;
    metadata?: Record<string, unknown>;
  } | null;
  preview_url?: string | null;
  version?: number | null;
  created_at?: string | null;
  updated_at?: string | null;
  completed_at?: string | null;
  snoozed_until?: string | null;
  action_index?: number | null;
  is_primary?: boolean;
  linked_documents?: LinkedDocument[];
  linked_document_count?: number;
  history?: ActionHistoryEvent[];
  obligation_id?: string | null;
  relationship_rules?: string[] | null;
}

interface ActionListResponse {
  actions?: ActionItem[];
  total?: number;
}

interface TodoDocument {
  id: number;
  title: string | null;
  created: string | null;
  correspondent?: string | null;
  correspondent_unavailable?: boolean;
}

interface LiveDocumentCore {
  action_versions?: Record<string, number>;
  document: {
    id: number;
    title: string | null;
    created?: string | null;
    correspondent_value?: { name: string } | null;
    document_type_value?: { name: string } | null;
  };
  analysis: { status: 'fresh' | 'stale' | 'reanalyzing' | 'failed' | 'not_analyzed' };
}

interface QueueStatus {
  database?: {
    pending?: number;
    acknowledged?: number;
    completed?: number;
    dismissed?: number;
    snoozed?: number;
    not_an_action?: number;
  };
  read_only?: boolean;
}

interface DocumentGroup {
  documentId: number;
  actions: ActionItem[];
  matchingActions: ActionItem[];
  primary: ActionItem;
}

const UNSET_CORRESPONDENT = 'unset';
const UNAVAILABLE_CORRESPONDENT = 'unavailable';

function correspondentKey(name?: string | null, unavailable = false) {
  const trimmed = name?.trim();
  return trimmed ? `name:${trimmed}` : unavailable ? UNAVAILABLE_CORRESPONDENT : UNSET_CORRESPONDENT;
}

function correspondentLabel(key: string) {
  if (key === UNSET_CORRESPONDENT) return 'Correspondent not set';
  if (key === UNAVAILABLE_CORRESPONDENT) return 'Correspondent unavailable';
  return key.slice(5);
}

function compareCorrespondents(left: string, right: string) {
  const leftNamed = left.startsWith('name:');
  const rightNamed = right.startsWith('name:');
  if (leftNamed !== rightNamed) return leftNamed ? -1 : 1;
  return correspondentLabel(left).localeCompare(correspondentLabel(right));
}

type ToastState = { message: string; tone?: 'success' | 'error' } | null;

const RESOLVED_STATUSES = new Set(['completed', 'dismissed', 'not_an_action']);

function normalizedStatus(value?: string | null) {
  return (value || 'pending').toLowerCase();
}

function lifecycleForStatus(value?: string | null): LifecycleFilter {
  const status = normalizedStatus(value);
  if (status === 'snoozed') return 'snoozed';
  return RESOLVED_STATUSES.has(status) ? 'resolved' : 'pending';
}

function formatDate(value?: string | null) {
  if (!value) return 'No due date';
  const parsed = parseApiDate(value);
  if (Number.isNaN(parsed.getTime())) return value;
  return parsed.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function statusMatches(action: ActionItem, filter: LifecycleFilter) {
  const status = normalizedStatus(action.status);
  if (filter === 'pending') return status === 'pending' || status === 'acknowledged';
  if (filter === 'snoozed') return status === 'snoozed';
  return RESOLVED_STATUSES.has(status);
}

function documentGroups(actions: ActionItem[], matching: ActionItem[]): DocumentGroup[] {
  const allByDocument = new Map<number, ActionItem[]>();
  for (const action of actions) {
    if (action.document_id == null) continue;
    const current = allByDocument.get(action.document_id) ?? [];
    current.push(action);
    allByDocument.set(action.document_id, current);
  }
  const groups = new Map<number, DocumentGroup>();
  for (const action of matching) {
    if (action.document_id == null) continue;
    const existing = groups.get(action.document_id);
    if (existing) {
      existing.matchingActions.push(action);
    } else {
      groups.set(action.document_id, {
        documentId: action.document_id,
        actions: allByDocument.get(action.document_id) ?? [action],
        matchingActions: [action],
        primary: action,
      });
    }
  }
  return [...groups.values()];
}

function groupDue(group: DocumentGroup) {
  return group.matchingActions
    .map((action) => action.due_date?.slice(0, 10))
    .filter((value): value is string => Boolean(value))
    .sort()[0];
}

function duePeriod(group: DocumentGroup, today: Date) {
  const days = daysUntilDue(groupDue(group), today);
  if (days === null) return 'none';
  return days < 0 ? 'overdue' : days === 0 ? 'today' : days <= 7 ? 'week' : 'later';
}

function groupDocumentDate(group: DocumentGroup) {
  return group.primary.document_date?.slice(0, 10)
    ?? group.matchingActions.find((action) => action.document_date)?.document_date?.slice(0, 10);
}

function groupAmount(group: DocumentGroup) {
  const documentAmount = group.matchingActions.find((action) => action.document_amount != null)?.document_amount;
  if (documentAmount != null) return documentAmount;
  const amounts = group.matchingActions.flatMap((action) => action.amount == null ? [] : [action.amount]);
  return amounts.length ? amounts.reduce((sum, amount) => sum + amount, 0) : null;
}

function groupCreatedAt(group: DocumentGroup) {
  return Math.max(...group.matchingActions.map((action) => parseApiDate(action.created_at ?? '').getTime() || 0));
}

function sortDocumentGroups(
  groups: DocumentGroup[],
  sort: ActionSort,
  priorityOf: (group: DocumentGroup) => ActionPriority,
) {
  return [...groups].sort((left, right) => {
    if (sort === 'priority') {
      return comparePriority(priorityOf(left), priorityOf(right)) || left.documentId - right.documentId;
    }
    if (sort === 'amount_desc') {
      return (groupAmount(right) ?? 0) - (groupAmount(left) ?? 0) || left.documentId - right.documentId;
    }
    if (sort === 'recent') {
      return groupCreatedAt(right) - groupCreatedAt(left) || left.documentId - right.documentId;
    }
    const leftDue = groupDue(left);
    const rightDue = groupDue(right);
    if (!leftDue) return rightDue ? 1 : left.documentId - right.documentId;
    if (!rightDue) return -1;
    return leftDue.localeCompare(rightDue) || left.documentId - right.documentId;
  });
}

function nextMondayAtNine() {
  const date = new Date();
  const days = ((8 - date.getDay()) % 7) || 7;
  date.setDate(date.getDate() + days);
  date.setHours(9, 0, 0, 0);
  return date.toISOString();
}

export default function ActionsWorkflow() {
  const { defaultCurrency } = useCurrencySettings();
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedActionId = Number(searchParams.get('action')) || null;
  const initialLinkedActionId = useRef(linkedActionId);
  const [unavailableActionId, setUnavailableActionId] = useState<number | null>(null);
  const ocrFocus = searchParams.get('inspect') === 'ocr';
  const [actions, setActions] = useState<ActionItem[]>([]);
  const [todoDocuments, setTodoDocuments] = useState<TodoDocument[]>([]);
  const [todoError, setTodoError] = useState('');
  const [todoLoading, setTodoLoading] = useState(true);
  const [selectedTodoId, setSelectedTodoId] = useState<number | null>(null);
  const [queueStatus, setQueueStatus] = useState<QueueStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState>(null);
  const [lifecycleFilter, setLifecycleFilter] = useState<LifecycleFilter>(
    () => linkedActionId ? lifecycleForStatus(searchParams.get('status')) : 'pending',
  );
  const [dueFilters, setDueFilters] = useState<ActionDueFilter[]>([]);
  const [today, setToday] = useState(() => new Date());
  const [typeFilters, setTypeFilters] = useState<string[]>([]);
  const [correspondentFilters, setCorrespondentFilters] = useState<string[]>([]);
  const [grouping, setGrouping] = useState<Grouping>('priority');
  const [actionSort, setActionSort] = useState<ActionSort>('priority');
  const [paymentEvidence, setPaymentEvidence] = useState<PaymentEvidence>({});
  const [evidenceError, setEvidenceError] = useState(false);
  const [view, setView] = useState<'split' | 'list'>('split');
  const [quickFilters, setQuickFilters] = useState<QuickFilter[]>([]);
  const [tierFilters, setTierFilters] = useState<PriorityTier[]>([]);
  const [paymentFilters, setPaymentFilters] = useState<PaymentState[]>([]);
  const [overdueAges, setOverdueAges] = useState<string[]>([]);
  const [minAmount, setMinAmount] = useState('');
  const [maxAmount, setMaxAmount] = useState('');
  const [closedSections, setClosedSections] = useState<string[]>(['priority:backlog']);
  const [picked, setPicked] = useState<string[]>([]);
  const [undo, setUndo] = useState<{ ids: number[]; message: string } | null>(null);
  const [showPriorityHelp, setShowPriorityHelp] = useState(false);
  const [review, setReview] = useState<{ total: number; urgent: number } | null>(null);
  const [query, setQuery] = useState('');
  const [selectedActionId, setSelectedActionId] = useState<number | null>(linkedActionId);
  const [tab, setTab] = useState<WorkspaceTab>('actions');
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [actionEditorDirty, setActionPanelDirty] = useState(false);
  const [noteDirty, setNoteDirty] = useState(false);
  const [quickTarget, setQuickTarget] = useState<number | null>(null);
  const [quickDirty, setQuickDirty] = useState(false);
  const actionPanelDirty = actionEditorDirty || noteDirty || quickDirty;
  const [detailsDirty, setDetailsDirty] = useState(false);
  useUnsavedWorkspaceWarning(actionPanelDirty || detailsDirty);
  const [confirmNotAction, setConfirmNotAction] = useState<number | null>(null);
  const [confirmAllDone, setConfirmAllDone] = useState(false);
  const [availability, setAvailability] = useState<Record<number, PreviewAvailability>>({});
  const [thumbnailErrors, setThumbnailErrors] = useState<Record<number, boolean>>({});
  const [refreshedDocuments, setRefreshedDocuments] = useState<Record<number, LiveDocumentCore['document']>>({});
  const [metadataRefresh, setMetadataRefresh] = useState<{
    documentId: number;
    state: 'loading' | 'ready' | 'error';
    analysis?: LiveDocumentCore['analysis']['status'];
    document?: LiveDocumentCore['document'];
  } | null>(null);
  const metadataRequest = useRef(0);
  const loadRequest = useRef(0);
  const refreshedActionVersions = useRef<Record<string, number>>({});
  const actionVersion = (actionId: number, version?: number | null) => {
    const refreshed = refreshedActionVersions.current[String(actionId)];
    return refreshed === undefined ? version : Math.max(version ?? 1, refreshed);
  };

  const loadData = useCallback(async (silent = false) => {
    const requestId = ++loadRequest.current;
    if (!silent) setLoading(true);
    setError(null);
    setTodoError('');
    setTodoLoading(true);
    void endpoints.actionQueue.todoDocuments().then(
      (result) => {
        if (requestId !== loadRequest.current) return;
        setTodoDocuments(result.documents);
        setTodoLoading(false);
      },
      (loadError: unknown) => {
        if (requestId !== loadRequest.current) return;
        setTodoDocuments([]);
        setTodoError(loadError instanceof Error ? loadError.message : 'Could not load TODO documents.');
        setTodoLoading(false);
      },
    );
    // Status only drives the read-only flag, so it never holds up the queue.
    void (endpoints.actionQueue.status() as Promise<QueueStatus>).then(
      (result) => {
        if (requestId === loadRequest.current) setQueueStatus(result);
      },
      () => undefined,
    );
    try {
      const firstPage = await endpoints.actionQueue.actions(
        'limit=200&offset=0&include_resolved_no_action=true',
      ) as ActionListResponse;
      if (requestId !== loadRequest.current) return;
      const loaded = firstPage.actions ?? [];
      const total = firstPage.total ?? loaded.length;
      for (let offset = loaded.length; offset < total; offset += 200) {
        const page = await endpoints.actionQueue.actions(
          `limit=200&offset=${offset}&include_resolved_no_action=true`,
        ) as ActionListResponse;
        if (requestId !== loadRequest.current) return;
        loaded.push(...(page.actions ?? []));
        if (!(page.actions ?? []).length) break;
      }
      if (requestId !== loadRequest.current) return;
      const supported = loaded.filter((action) => !['FILE', 'ARCHIVE'].includes((action.action_type || '').toUpperCase()));
      if (initialLinkedActionId.current !== null) {
        const linkedAction = supported.find((action) => action.id === initialLinkedActionId.current && action.document_id != null);
        if (linkedAction) setLifecycleFilter(lifecycleForStatus(linkedAction.status));
        else setUnavailableActionId(initialLinkedActionId.current);
        initialLinkedActionId.current = null;
      }
      setActions(supported);
      setSelectedActionId((current) => {
        if (current && supported.some((action) => action.id === current)) return current;
        // With pending work, the queue picks its highest-priority document once ordered.
        return supported.some((action) => statusMatches(action, 'pending')) ? null : supported[0]?.id ?? null;
      });
    } catch (loadError) {
      if (requestId === loadRequest.current) {
        setError(loadError instanceof Error ? loadError.message : 'Failed to load actions.');
      }
    } finally {
      if (requestId === loadRequest.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
    return () => { loadRequest.current += 1; };
  }, [loadData]);

  useEffect(() => {
    let active = true;
    const ids = actions
      .filter((action) => normalizeDocumentActionType(action.action_type) === 'PAY'
        && !RESOLVED_STATUSES.has(normalizedStatus(action.status)))
      .map((action) => action.id);
    setEvidenceError(false);
    if (!ids.length) return undefined;
    const batches = Array.from({ length: Math.ceil(ids.length / 200) }, (_, index) => ids.slice(index * 200, index * 200 + 200));
    Promise.all(batches.map((batch) => endpoints.actionQueue.paymentPriority(batch))).then(
      (results) => {
        if (active) setPaymentEvidence(Object.assign({}, ...results.map((result) => result?.states)));
      },
      () => {
        if (!active) return;
        setPaymentEvidence({});
        setEvidenceError(true);
      },
    );
    return () => { active = false; };
  }, [actions]);

  useEffect(() => {
    let active = true;
    // The notice is informational, so a failure here never blocks the queue.
    void Promise.resolve()
      .then(() => endpoints.triage.queue('type=action_classification&status=pending&limit=200'))
      .then((response) => {
        if (!active) return;
        const result = response as { items?: Array<{ metadata?: { due_date?: string | null } | null }>; total?: number };
        const items = result.items ?? [];
        setReview({
          total: result.total ?? items.length,
          urgent: items.filter((item) => {
            const days = daysUntilDue(item.metadata?.due_date, new Date());
            return days !== null && days >= -90 && days <= 7;
          }).length,
        });
      })
      .catch(() => undefined);
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout>;
    const refreshToday = () => {
      const now = new Date();
      setToday(now);
      const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
      clearTimeout(timer);
      timer = setTimeout(refreshToday, midnight.getTime() - now.getTime() + 50);
    };
    refreshToday();
    window.addEventListener('focus', refreshToday);
    document.addEventListener('visibilitychange', refreshToday);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', refreshToday);
      document.removeEventListener('visibilitychange', refreshToday);
    };
  }, []);

  useEffect(() => {
    if (!toast) return undefined;
    const duration = getToastDuration(toast.tone);
    if (!duration) return undefined;
    const timeout = window.setTimeout(() => setToast(null), duration);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const formatAmount = useCallback(
    (amount: number) => formatDocumentCurrency(amount, null, defaultCurrency) || String(amount),
    [defaultCurrency],
  );
  const priorities = useMemo(() => new Map(actions.map((action) => [action.id, actionPriority({
    dueDate: action.due_date,
    amount: action.amount ?? action.document_amount,
    notice: hasPastDueNotice(action),
    payment: paymentStateOf(action, paymentEvidence),
  }, today, formatAmount)])), [actions, formatAmount, paymentEvidence, today]);
  const pendingView = lifecycleFilter === 'pending';
  // Priority only describes work that is still open.
  const effectiveSort = !pendingView && actionSort === 'priority' ? 'due_asc' : actionSort;
  const effectiveGrouping = !pendingView && grouping === 'priority' ? 'none' : grouping;
  const leadOf = useCallback((group: DocumentGroup) => {
    if (pendingView) {
      return [...group.matchingActions]
        .sort((left, right) => comparePriority(priorities.get(left.id)!, priorities.get(right.id)!))[0];
    }
    const earliest = groupDue(group);
    return group.matchingActions.find((action) => action.due_date?.slice(0, 10) === earliest) ?? group.primary;
  }, [pendingView, priorities]);
  const extraFiltered = Boolean(
    quickFilters.length || tierFilters.length || paymentFilters.length || overdueAges.length || minAmount || maxAmount,
  );

  const matchingActions = useMemo(() => actions.filter((action) => {
    if (!statusMatches(action, lifecycleFilter)) return false;
    const payment = paymentStateOf(action, paymentEvidence);
    const days = daysUntilDue(action.due_date, today);
    if (quickFilters.includes('overdue') && !(days !== null && days < 0)) return false;
    if (quickFilters.includes('week') && !(days !== null && days >= 0 && days <= 7)) return false;
    if (quickFilters.includes('nopay') && payment !== 'none') return false;
    if (lifecycleFilter === 'pending' && tierFilters.length
      && !tierFilters.includes(priorities.get(action.id)!.tier)) return false;
    if (paymentFilters.length && !(payment && paymentFilters.includes(payment))) return false;
    if (overdueAges.length && !OVERDUE_AGES.some(([key, , from, to]) => (
      overdueAges.includes(key) && days !== null && -days >= from && -days <= to
    ))) return false;
    const amount = action.amount ?? action.document_amount;
    if (minAmount && !(amount != null && amount >= Number(minAmount))) return false;
    if (maxAmount && !(amount != null && amount <= Number(maxAmount))) return false;
    if (typeFilters.length && !typeFilters.includes(normalizeDocumentActionType(action.action_type))) return false;
    if (dueFilters.length && !dueFilters.some((filter) => (
      matchesActionDueFilter(action.due_date, filter, today)
    ))) return false;
    const document = action.document_id == null ? undefined : refreshedDocuments[action.document_id];
    if (correspondentFilters.length && !correspondentFilters.includes(correspondentKey(
      document ? document.correspondent_value?.name : action.correspondent,
    ))) return false;
    if (query.trim()) {
      const needle = query.trim().toLowerCase();
      const haystack = [
        document ? document.title : action.document_title,
        action.title,
        document ? document.correspondent_value?.name : action.correspondent,
        document ? document.document_type_value?.name : action.document_type,
        action.action_type,
      ].filter(Boolean).join(' ').toLowerCase();
      if (!haystack.includes(needle)) return false;
    }
    return true;
  }), [actions, correspondentFilters, dueFilters, lifecycleFilter, maxAmount, minAmount, overdueAges, paymentEvidence, paymentFilters, priorities, query, quickFilters, refreshedDocuments, tierFilters, today, typeFilters]);

  const sectionOf = useCallback((group: DocumentGroup) => {
    if (effectiveGrouping === 'priority') return priorities.get(leadOf(group).id)!.tier;
    if (effectiveGrouping === 'due') return duePeriod(group, today);
    if (effectiveGrouping === 'type') return normalizeDocumentActionType(leadOf(group).action_type);
    if (effectiveGrouping === 'correspondent') {
      const document = refreshedDocuments[group.documentId];
      return correspondentKey(document ? document.correspondent_value?.name : group.primary.correspondent);
    }
    return 'all';
  }, [effectiveGrouping, leadOf, priorities, refreshedDocuments, today]);
  const compareSections = useCallback((left: string, right: string) => {
    if (effectiveGrouping === 'correspondent') return compareCorrespondents(left, right);
    if (effectiveGrouping === 'type') return left.localeCompare(right);
    const order = (effectiveGrouping === 'priority' ? PRIORITY_SECTIONS : DUE_SECTIONS).map(({ key }) => key as string);
    return order.indexOf(left) - order.indexOf(right);
  }, [effectiveGrouping]);
  const groups = useMemo(
    () => sortDocumentGroups(
      documentGroups(actions, matchingActions),
      effectiveSort,
      (group) => priorities.get(leadOf(group).id)!,
    ).sort((left, right) => compareSections(sectionOf(left), sectionOf(right))),
    [actions, compareSections, effectiveSort, leadOf, matchingActions, priorities, sectionOf],
  );
  const todoWithoutActiveActions = useMemo(() => {
    const activeDocumentIds = new Set(
      actions
        .filter((action) => !RESOLVED_STATUSES.has(normalizedStatus(action.status)))
        .map((action) => action.document_id),
    );
    return todoDocuments.filter((document) => !activeDocumentIds.has(document.id));
  }, [actions, todoDocuments]);
  const matchingTodoDocuments = useMemo(() => {
    return todoWithoutActiveActions.filter((document) => {
      const refreshed = refreshedDocuments[document.id];
      const title = refreshed ? refreshed.title : document.title;
      const correspondent = refreshed ? refreshed.correspondent_value?.name : document.correspondent;
      const key = correspondentKey(correspondent, !refreshed && document.correspondent_unavailable);
      if (correspondentFilters.length && !correspondentFilters.includes(key)) return false;
      return !query.trim() || [title, correspondent].some((value) => (
        (value || '').toLowerCase().includes(query.trim().toLowerCase())
      ));
    });
  }, [correspondentFilters, query, refreshedDocuments, todoWithoutActiveActions]);
  const selectedTodo = todoDocuments.find((document) => document.id === selectedTodoId) ?? null;
  const previousQueue = useRef({ actions, groups });
  const selectedAction = useMemo(
    () => actions.find((action) => action.id === selectedActionId) ?? null,
    [actions, selectedActionId],
  );
  const ocrSummary = useOcrSummary(selectedAction?.document_id ?? null);
  const selectedGroup = useMemo(
    () => selectedAction?.document_id == null
      ? null
      : groups.find((group) => group.documentId === selectedAction.document_id)
        ?? documentGroups(actions, actions.filter((action) => action.document_id === selectedAction.document_id))[0]
        ?? null,
    [actions, groups, selectedAction],
  );
  const selectedGroupIndex = selectedGroup
    ? groups.findIndex((group) => group.documentId === selectedGroup.documentId)
    : -1;
  const selectedDocumentId = selectedGroup?.documentId;
  const activeDocumentId = selectedTodo?.id ?? selectedDocumentId ?? null;
  useEffect(() => {
    if (quickTarget !== null && quickTarget !== activeDocumentId) setQuickTarget(null);
  }, [activeDocumentId, quickTarget]);
  const refreshDocumentMetadata = useCallback(async (documentId: number) => {
    const requestId = ++metadataRequest.current;
    setMetadataRefresh((current) => ({
      documentId,
      state: 'loading',
      document: current?.documentId === documentId ? current.document : undefined,
    }));
    try {
      const core = await endpoints.intake.documentCore(documentId, true) as LiveDocumentCore;
      if (requestId !== metadataRequest.current) return;
      if (core.document.id !== documentId) throw new Error('Unexpected document returned');
      Object.assign(refreshedActionVersions.current, core.action_versions);
      setRefreshedDocuments((current) => ({ ...current, [documentId]: core.document }));
      setMetadataRefresh({
        documentId, state: 'ready', analysis: core.analysis.status, document: core.document,
      });
    } catch {
      if (requestId === metadataRequest.current) {
        setMetadataRefresh((current) => ({
          documentId, state: 'error', document: current?.documentId === documentId ? current.document : undefined,
        }));
      }
    }
  }, []);

  useEffect(() => {
    if (activeDocumentId !== null) void refreshDocumentMetadata(activeDocumentId);
    return () => { metadataRequest.current += 1; };
  }, [activeDocumentId, refreshDocumentMetadata]);

  const metadataStatus = metadataRefresh?.documentId === activeDocumentId ? metadataRefresh : null;
  const liveDocument = metadataStatus?.document
    ?? (activeDocumentId === null ? undefined : refreshedDocuments[activeDocumentId]);
  const metadataControls = activeDocumentId === null ? null : (
    <>
      <span role="status">
        {metadataStatus?.state === 'loading' ? 'Refreshing metadata...' : null}
        {metadataStatus?.state === 'error' ? 'Paperless refresh failed. Showing last available metadata.' : null}
        {metadataStatus?.state === 'ready' && metadataStatus.analysis === 'stale'
          ? 'Analysis is stale: source inputs changed.' : null}
        {metadataStatus?.state === 'ready' && metadataStatus.analysis === 'failed'
          ? 'The last analysis failed.' : null}
        {metadataStatus?.state === 'ready' && metadataStatus.analysis === 'reanalyzing'
          ? 'Analysis is updating.' : null}
      </span>
      {metadataStatus?.state === 'ready' && ['stale', 'failed'].includes(metadataStatus.analysis ?? '') ? (
        <a className="btn" href={`#/inbox?document=${activeDocumentId}&tab=metadata`}>Re-evaluate in Inbox</a>
      ) : null}
      <Button
        variant="ghost"
        disabled={metadataStatus?.state === 'loading'}
        onClick={() => void refreshDocumentMetadata(activeDocumentId)}
      >
        <RefreshCw size={16} /> Refresh metadata
      </Button>
    </>
  );
  const onPreviewAvailability = useCallback((value: PreviewAvailability) => {
    if (selectedDocumentId == null) return;
    setAvailability((current) => current[selectedDocumentId] === value
      ? current : { ...current, [selectedDocumentId]: value });
  }, [selectedDocumentId]);

  useEffect(() => {
    if (!selectedAction || selectedTodoId !== null) return;
    setSearchParams((current) => {
      if (current.get('action') === String(selectedAction.id)) return current;
      const nextParams = new URLSearchParams(current);
      nextParams.set('action', String(selectedAction.id));
      return nextParams;
    }, { replace: true });
  }, [selectedAction, selectedTodoId, setSearchParams]);

  // Layout effect so the queue never first paints without its top document open.
  useLayoutEffect(() => {
    if (selectedActionId === null && selectedTodoId === null && groups.length) {
      setSelectedActionId(leadOf(groups[0]).id);
    }
  }, [groups, leadOf, selectedActionId, selectedTodoId]);

  useEffect(() => {
    const previous = previousQueue.current;
    previousQueue.current = { actions, groups };
    if (selectedTodoId !== null || actionPanelDirty || detailsDirty) return;
    if (!groups.length) return;
    const visibleGroup = selectedAction?.document_id == null
      ? undefined
      : groups.find((group) => group.documentId === selectedAction.document_id);
    if (visibleGroup && !visibleGroup.matchingActions.some((action) => action.id === selectedAction?.id)) {
      setSelectedActionId(leadOf(visibleGroup).id);
    } else if (!visibleGroup) {
      const previousIndex = previous.groups.findIndex(
        (group) => group.documentId === selectedAction?.document_id,
      );
      const candidates = previous.actions !== actions && previousIndex >= 0
        ? [
          ...previous.groups.slice(previousIndex + 1),
          ...previous.groups.slice(0, previousIndex).reverse(),
        ]
        : [];
      const next = candidates
        .map((candidate) => groups.find((group) => group.documentId === candidate.documentId))
        .find((group) => group != null);
      setSelectedActionId(leadOf(next ?? groups[0]).id);
    }
  }, [actionPanelDirty, actions, detailsDirty, groups, leadOf, selectedAction?.document_id, selectedAction?.id, selectedTodoId]);

  // Never leave the open document hidden inside a collapsed group.
  const selectedSectionKey = selectedGroupIndex >= 0
    ? `${effectiveGrouping}:${sectionOf(groups[selectedGroupIndex])}` : null;
  useEffect(() => {
    if (selectedSectionKey) {
      setClosedSections((current) => current.filter((key) => key !== selectedSectionKey));
    }
  }, [selectedActionId, selectedSectionKey]);

  useEffect(() => {
    setPicked([]);
    setUndo(null);
  }, [lifecycleFilter, view]);

  const paymentCheck = usePaymentCheck(async () => {
    // Reloading the queue also refreshes the open payment panel; skip it while edits are unsaved.
    if (!actionPanelDirty && !detailsDirty) await loadData(true);
  });

  const selectAction = (actionId: number) => {
    if (actionPanelDirty || detailsDirty) {
      setToast({ message: 'Save or discard your changes before switching.', tone: 'error' });
      return;
    }
    setSelectedTodoId(null);
    setSelectedActionId(actionId);
    setTab('actions');
  };

  const openOcrFocus = () => {
    setRailCollapsed(true);
    setTab('ocr');
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set('inspect', 'ocr');
      return next;
    }, { replace: true });
  };

  const closeOcrFocus = () => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.delete('inspect');
      return next;
    }, { replace: true });
    setTab('ocr');
  };

  const patchAction = async (
    actionId: number,
    payload: Record<string, unknown>,
    successMessage: string,
  ) => {
    setBusy(`action-${actionId}`);
    try {
      await endpoints.actionQueue.updateAction(String(actionId), {
        ...payload,
        version: actionVersion(
          actionId, typeof payload.version === 'number' ? payload.version : undefined,
        ),
      });
      setToast({ message: successMessage, tone: 'success' });
      await loadData();
      return true;
    } catch (updateError) {
      setToast({
        message: updateError instanceof Error ? updateError.message : 'Could not update action.',
        tone: 'error',
      });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const changeStatus = async (action: ActionItem, status: ActionStatus, snoozedUntil?: string) => {
    if (actionPanelDirty || detailsDirty) {
      setToast({ message: 'Save or discard your changes before choosing an outcome.', tone: 'error' });
      return;
    }
    if (status === 'not_an_action') {
      setConfirmNotAction(action.id);
      return;
    }
    const updated = await patchAction(action.id, {
      status,
      dry_run: false,
      version: action.version,
      ...(snoozedUntil ? { snoozed_until: snoozedUntil } : {}),
    }, status === 'completed'
      ? `${action.title || 'Action'} marked done.`
      : status === 'dismissed'
        ? `${action.title || 'Action'} marked won't do.`
        : status === 'snoozed'
          ? `${action.title || 'Action'} scheduled for later.`
          : `${action.title || 'Action'} moved to Pending.`);
    if (updated && (status === 'completed' || status === 'dismissed') && action.document_id != null
      && todoDocuments.some((document) => document.id === action.document_id)
      && actions.every((sibling) => sibling.document_id !== action.document_id || sibling.id === action.id
        || RESOLVED_STATUSES.has(normalizedStatus(sibling.status)))) {
      setSelectedTodoId(action.document_id);
    } else if (updated && status === 'pending') {
      setSelectedTodoId(null);
    }
  };

  const confirmNotActionOutcome = async () => {
    const action = actions.find((candidate) => candidate.id === confirmNotAction);
    if (!action) return;
    setConfirmNotAction(null);
    setBusy(`action-${action.id}`);
    try {
      await endpoints.actionQueue.feedback(String(action.id), { feedback_type: 'not_an_action' });
      setToast({ message: `${action.title || 'Action'} marked Not an action.`, tone: 'success' });
      await loadData();
    } catch (feedbackError) {
      setToast({
        message: feedbackError instanceof Error ? feedbackError.message : 'Could not save feedback.',
        tone: 'error',
      });
    } finally {
      setBusy(null);
    }
  };

  const markAllDone = async () => {
    if (!selectedGroup) return;
    const ids = selectedGroup.actions
      .filter((action) => !RESOLVED_STATUSES.has(normalizedStatus(action.status)))
      .map((action) => action.id);
    setConfirmAllDone(false);
    setBusy('all-done');
    try {
      await endpoints.actionQueue.bulk({ action: 'complete', action_ids: ids });
      setToast({ message: `${ids.length} actions marked done.`, tone: 'success' });
      await loadData();
      if (todoDocuments.some((document) => document.id === selectedGroup.documentId)) {
        setSelectedTodoId(selectedGroup.documentId);
      }
    } catch (bulkError) {
      setToast({
        message: bulkError instanceof Error ? bulkError.message : 'Could not complete all actions.',
        tone: 'error',
      });
    } finally {
      setBusy(null);
    }
  };

  const nextDocument = () => {
    if (actionPanelDirty || detailsDirty) {
      setToast({ message: 'Save or discard your changes before moving to the next document.', tone: 'error' });
      return;
    }
    const next = groups[selectedGroupIndex + 1];
    if (!next) {
      setToast({ message: 'This is the last document in the current queue.' });
      return;
    }
    setSelectedActionId(leadOf(next).id);
  };

  const bulkUpdate = async (action: 'complete' | 'dismiss' | 'snooze' | 'reopen', ids: number[]) => {
    setBusy('bulk');
    setUndo(null);
    try {
      for (let index = 0; index < ids.length; index += 200) {
        await endpoints.actionQueue.bulk({
          action,
          action_ids: ids.slice(index, index + 200),
          ...(action === 'snooze' ? { snoozed_until: nextMondayAtNine() } : {}),
        });
      }
      setPicked([]);
      const noun = ids.length === 1 ? 'action' : 'actions';
      if (action === 'reopen') setToast({ message: `${ids.length} ${noun} moved to Pending.`, tone: 'success' });
      else {
        setUndo({
          ids,
          message: `${ids.length} ${noun} ${action === 'complete' ? 'marked done' : action === 'dismiss' ? "marked won't do" : 'scheduled for next Monday'}.`,
        });
      }
    } catch (bulkError) {
      setToast({
        message: bulkError instanceof Error ? bulkError.message : 'Could not update the selected actions.',
        tone: 'error',
      });
    } finally {
      await loadData(true);
      setBusy(null);
    }
  };

  const counts = useMemo(() => ({
    pending: actions.filter((action) => statusMatches(action, 'pending')).length + todoWithoutActiveActions.length,
    snoozed: actions.filter((action) => statusMatches(action, 'snoozed')).length,
    resolved: actions.filter((action) => statusMatches(action, 'resolved')).length,
  }), [actions, todoWithoutActiveActions]);

  const initialLoading = loading && !actions.length;
  if (error) return <ErrorState message={error} onRetry={() => void loadData()} />;
  if (unavailableActionId !== null) {
    return <div role="alert">Action #{unavailableActionId} is unavailable in the Action Queue. <a href="#/actions" onClick={() => setUnavailableActionId(null)}>Open Action Queue</a></div>;
  }

  const previewUrl = selectedAction?.document_id
    ? `${endpoints.documents.previewUrl(selectedAction.document_id)}#page=1&view=FitH`
    : '';
  const relatedDocuments = selectedAction?.linked_documents?.filter(
    (document) => document.document_id !== selectedGroup?.documentId,
  ).map((document) => {
    const refreshed = refreshedDocuments[document.document_id];
    if (!refreshed) return document;
    const metadata = {
      title: refreshed.title,
      correspondent: refreshed.correspondent_value?.name ?? null,
      document_type: refreshed.document_type_value?.name ?? null,
      document_date: refreshed.created,
    };
    return {
      ...document,
      ...metadata,
      document_summary: document.document_summary ? {
        ...document.document_summary,
        ...metadata,
        date_label: refreshed.created ? formatDate(refreshed.created) : 'Not set',
      } : undefined,
    };
  }) ?? [];
  const actionTypes = [...new Set<string>([
    ...DOCUMENT_ACTION_TYPES,
    ...actions.map((action) => normalizeDocumentActionType(action.action_type)),
  ])].map((type) => ({
    type,
    count: actions.filter((action) => statusMatches(action, lifecycleFilter) && normalizeDocumentActionType(action.action_type) === type).length,
  }));
  const dueOptions: Array<[ActionDueFilter, string, number]> = DUE_FILTERS.map(([filter, label]) => [
    filter,
    label,
    actions.filter((action) => statusMatches(action, lifecycleFilter)
      && matchesActionDueFilter(action.due_date, filter, today)).length,
  ]);

  const toggleDueFilter = (value: string) => {
    const filter = value as ActionDueFilter;
    setDueFilters((current) => current.includes(filter)
      ? current.filter((candidate) => candidate !== filter)
      : [...current, filter]);
  };

  const toggleTypeFilter = (value: string) => {
    const filter = value;
    setTypeFilters((current) => current.includes(filter)
      ? current.filter((candidate) => candidate !== filter)
      : [...current, filter]);
  };

  const toggleCorrespondentFilter = (value: string) => {
    setCorrespondentFilters((current) => current.includes(value)
      ? current.filter((candidate) => candidate !== value)
      : [...current, value]);
  };
  const actionCorrespondent = (group: DocumentGroup) => correspondentKey(
    refreshedDocuments[group.documentId]
      ? refreshedDocuments[group.documentId].correspondent_value?.name : group.primary.correspondent,
  );
  const todoCorrespondent = (document: TodoDocument) => {
    const refreshed = refreshedDocuments[document.id];
    return correspondentKey(
      refreshed ? refreshed.correspondent_value?.name : document.correspondent,
      !refreshed && document.correspondent_unavailable,
    );
  };
  const correspondentOptions = new Map<string, Set<number>>();
  const addCorrespondent = (key: string, documentId: number) => {
    const ids = correspondentOptions.get(key) ?? new Set<number>();
    ids.add(documentId);
    correspondentOptions.set(key, ids);
  };
  actions.filter((action) => statusMatches(action, lifecycleFilter)).forEach((action) => {
    if (action.document_id == null) return;
    const document = refreshedDocuments[action.document_id];
    addCorrespondent(correspondentKey(document ? document.correspondent_value?.name : action.correspondent), action.document_id);
  });
  if (lifecycleFilter === 'pending') {
    todoWithoutActiveActions.forEach((document) => addCorrespondent(todoCorrespondent(document), document.id));
  }
  const showTodos = !initialLoading && lifecycleFilter === 'pending' && !dueFilters.length && !typeFilters.length && !extraFiltered;
  type QueueRow = { kind: 'todo'; document: TodoDocument; correspondent: string }
    | { kind: 'action'; group: DocumentGroup; correspondent: string };
  const todoRows: QueueRow[] = showTodos ? matchingTodoDocuments.map((document): QueueRow => ({
      kind: 'todo', document, correspondent: todoCorrespondent(document),
    })) : [];
  const actionRows: QueueRow[] = groups.map((group): QueueRow => ({ kind: 'action', group, correspondent: actionCorrespondent(group) }));
  const rowSection = (row: QueueRow) => {
    if (row.kind === 'action') return sectionOf(row.group);
    if (effectiveGrouping === 'correspondent') return row.correspondent;
    if (effectiveGrouping === 'due') return 'none';
    return effectiveGrouping === 'none' ? 'all' : 'todo';
  };
  const queueRows: QueueRow[] = [...todoRows, ...actionRows];
  if (effectiveGrouping !== 'none') {
    queueRows.sort((left, right) => compareSections(rowSection(left), rowSection(right))
      || Number(left.kind === 'todo') - Number(right.kind === 'todo'));
  }
  const sectionRows = new Map<string, QueueRow[]>();
  queueRows.forEach((row) => {
    const key = rowSection(row);
    sectionRows.set(key, [...(sectionRows.get(key) ?? []), row]);
  });
  const filtering = Boolean(query.trim() || extraFiltered || dueFilters.length || typeFilters.length || correspondentFilters.length);
  const sections = [...sectionRows].map(([key, rows]) => {
    const priority = PRIORITY_SECTIONS.find((section) => section.key === key);
    const label = effectiveGrouping === 'none' ? null
      : effectiveGrouping === 'priority' ? priority?.label
        : effectiveGrouping === 'due' ? DUE_SECTIONS.find((section) => section.key === key)?.label
          : effectiveGrouping === 'correspondent' ? correspondentLabel(key)
            : key === 'todo' ? 'Needs details' : formatDocumentActionType(key);
    const stateKey = `${effectiveGrouping}:${key}`;
    const open = filtering || !closedSections.includes(stateKey);
    return {
      key,
      rows,
      open,
      heading: label ? (
        <>
          <h2 className="action-queue-group-heading">
            <button type="button" aria-expanded={open} disabled={filtering}
              onClick={() => setClosedSections((current) => open
                ? [...current, stateKey] : current.filter((candidate) => candidate !== stateKey))}>
              <ChevronDown size={14} aria-hidden="true" />
              {label}
              <span aria-hidden="true">{rows.length}</span>
            </button>
          </h2>
          {effectiveGrouping === 'priority' ? <small className="action-queue-group-hint">{priority?.hint}</small> : null}
        </>
      ) : null,
    };
  });
  const documentTitle = (group: DocumentGroup) => (refreshedDocuments[group.documentId]
    ? refreshedDocuments[group.documentId].title : group.primary.document_title) || `Document #${group.documentId}`;
  const lifecycleSummary = (group: DocumentGroup) => {
    const pending = group.actions.filter((action) => statusMatches(action, 'pending')).length;
    const snoozed = group.actions.filter((action) => statusMatches(action, 'snoozed')).length;
    const resolved = group.actions.filter((action) => statusMatches(action, 'resolved')).length;
    return [
      pending ? `${pending} pending` : '',
      snoozed ? `${snoozed} reminder${snoozed === 1 ? '' : 's'}` : '',
      resolved ? `${resolved} resolved` : '',
    ].filter(Boolean).join(' · ');
  };
  const listSections: ActionListSection[] = view !== 'list' ? [] : sections.map((section) => ({
    key: section.key,
    heading: section.heading,
    open: section.open,
    rows: section.rows.map((row) => {
      if (row.kind === 'todo') {
        const refreshed = refreshedDocuments[row.document.id];
        return {
          key: `todo-${row.document.id}`,
          title: (refreshed ? refreshed.title : row.document.title) || `Document #${row.document.id}`,
          detail: `TODO · ${correspondentLabel(row.correspondent)}`,
          reason: 'Needs action details',
          due: formatDate(null),
          amount: '—',
          actionIds: [],
          payIds: [],
        };
      }
      const lead = leadOf(row.group);
      const amount = groupAmount(row.group);
      const open = row.group.matchingActions.filter((action) => !RESOLVED_STATUSES.has(normalizedStatus(action.status)));
      return {
        key: `action-${row.group.documentId}`,
        title: documentTitle(row.group),
        detail: [
          [...new Set(row.group.matchingActions.map((action) => formatDocumentActionType(normalizeDocumentActionType(action.action_type))))].join(' + '),
          correspondentLabel(row.correspondent),
          row.group.matchingActions.length > 1 ? `${row.group.matchingActions.length} actions` : '',
        ].filter(Boolean).join(' · '),
        reason: pendingView ? <PriorityReason reason={priorities.get(lead.id)!.reason} /> : lifecycleSummary(row.group),
        due: formatDate(lead.due_date),
        amount: amount == null ? '—' : formatAmount(amount),
        actionIds: open.map((action) => action.id),
        payIds: open.filter((action) => normalizeDocumentActionType(action.action_type) === 'PAY').map((action) => action.id),
      };
    }),
  }));
  const openListRow = (key: string) => {
    const [kind, id] = key.split('-');
    if (actionPanelDirty || detailsDirty) {
      setToast({ message: 'Save or discard your changes before switching.', tone: 'error' });
      return;
    }
    if (kind === 'todo') {
      setSelectedTodoId(Number(id));
      setTab('actions');
    } else {
      const group = groups.find((candidate) => candidate.documentId === Number(id));
      if (group) selectAction(leadOf(group).id);
    }
    setView('split');
  };
  const changeView = (next: 'split' | 'list') => {
    if (next === view) return;
    if (actionPanelDirty || detailsDirty) {
      setToast({ message: 'Save or discard your changes before changing views.', tone: 'error' });
      return;
    }
    setRailCollapsed(false);
    setView(next);
  };
  const toggleIn = <T,>(setter: (update: (current: T[]) => T[]) => void) => (value: string) => {
    const item = value as T;
    setter((current) => current.includes(item)
      ? current.filter((candidate) => candidate !== item) : [...current, item]);
  };
  const toggleTierFilter = toggleIn<PriorityTier>(setTierFilters);
  const togglePaymentFilter = toggleIn<PaymentState>(setPaymentFilters);
  const toggleOverdueAge = toggleIn<string>(setOverdueAges);
  const toggleQuickFilter = toggleIn<QuickFilter>(setQuickFilters);
  const lifecycleActions = actions.filter((action) => statusMatches(action, lifecycleFilter));
  const selectedPriority = selectedAction && statusMatches(selectedAction, 'pending')
    ? priorities.get(selectedAction.id) : undefined;
  const visibleDocumentCount = groups.length + (
    showTodos ? matchingTodoDocuments.length : 0
  );

  return (
    <DocumentWorkspaceFrame
      collapsed={railCollapsed}
      className={`action-document-workspace${view === 'list' ? ' action-list-view' : ''}`}
      railClassName="document-workspace-rail"
      rail={(
        <>
        <header className="document-workspace-rail-header">
          <div>
            <h1>Actions</h1>
            {initialLoading
              ? <p role="status">Loading actions...</p>
              : <p>{visibleDocumentCount} {visibleDocumentCount === 1 ? 'document' : 'documents'} · {matchingActions.length} {lifecycleFilter === 'snoozed' ? 'reminder' : lifecycleFilter} actions</p>}
          </div>
          {!railCollapsed ? (
            <div className="action-view-toggle" role="group" aria-label="View">
              <button type="button" aria-pressed={view === 'split'} onClick={() => changeView('split')}><PanelLeft size={14} aria-hidden="true" /> Split</button>
              <button type="button" aria-pressed={view === 'list'} onClick={() => changeView('list')}><List size={14} aria-hidden="true" /> List</button>
            </div>
          ) : null}
          {view === 'split' ? (
            <button
              type="button"
              className="document-workspace-collapse"
              onClick={() => setRailCollapsed((current) => !current)}
              aria-label={railCollapsed ? 'Expand action documents' : 'Collapse action documents'}
            >
              {railCollapsed ? <ChevronRight size={17} /> : <ChevronLeft size={17} />}
            </button>
          ) : null}
        </header>
        {!railCollapsed ? (
          <>
            <div className="document-workspace-tools">
              <WorkspaceQueueControls
                search={{
                  value: query,
                  placeholder: 'Find document, action, or correspondent',
                  ariaLabel: 'Search action documents',
                  onChange: setQuery,
                }}
                primary={{
                  value: lifecycleFilter,
                  ariaLabel: 'Action status',
                  options: [
                    { value: 'pending', label: 'Pending', count: initialLoading ? undefined : counts.pending },
                    { value: 'snoozed', label: 'Remind later', count: initialLoading ? undefined : counts.snoozed },
                    { value: 'resolved', label: 'Resolved', count: initialLoading ? undefined : counts.resolved },
                  ],
                  onChange: (value) => setLifecycleFilter(value as LifecycleFilter),
                }}
                filterLabel="Filter actions"
                filterGroups={[
                  ...(pendingView ? [{
                    label: 'Priority group',
                    mode: 'multiple' as const,
                    selected: tierFilters,
                    onSelect: toggleTierFilter,
                    options: PRIORITY_TIERS.map(({ key, label }) => ({
                      value: key,
                      label,
                      count: lifecycleActions.filter((action) => priorities.get(action.id)!.tier === key).length,
                    })),
                  }] : []),
                  {
                    label: 'Payment evidence',
                    mode: 'multiple',
                    selected: paymentFilters,
                    onSelect: togglePaymentFilter,
                    options: PAYMENT_FILTERS.map(([value, label]) => ({
                      value,
                      label,
                      count: lifecycleActions.filter((action) => paymentStateOf(action, paymentEvidence) === value).length,
                    })),
                  },
                  {
                    label: 'How overdue',
                    mode: 'multiple',
                    selected: overdueAges,
                    onSelect: toggleOverdueAge,
                    options: OVERDUE_AGES.map(([value, label]) => ({ value, label })),
                  },
                  {
                    label: 'Amount',
                    mode: 'single',
                    selected: '',
                    onSelect: () => undefined,
                    options: [],
                    content: (
                      <div className="action-amount-filter">
                        <label>Minimum<input type="number" min="0" inputMode="decimal" value={minAmount} onChange={(event) => setMinAmount(event.target.value)} /></label>
                        <label>Maximum<input type="number" min="0" inputMode="decimal" value={maxAmount} onChange={(event) => setMaxAmount(event.target.value)} /></label>
                      </div>
                    ),
                  },
                  {
                    label: 'Action due date',
                    mode: 'multiple',
                    selected: dueFilters,
                    onSelect: toggleDueFilter,
                    options: dueOptions.map(([value, label, count]) => ({ value, label, count })),
                  },
                  {
                    label: 'Action type',
                    mode: 'multiple',
                    selected: typeFilters,
                    onSelect: toggleTypeFilter,
                    options: actionTypes.map(({ type, count }) => ({
                      value: type,
                      label: formatDocumentActionType(type),
                      count,
                    })),
                  },
                  {
                    label: 'Correspondent',
                    mode: 'multiple',
                    selected: correspondentFilters,
                    onSelect: toggleCorrespondentFilter,
                    options: [...correspondentOptions.entries()]
                      .sort(([left], [right]) => compareCorrespondents(left, right))
                      .map(([value, ids]) => ({ value, label: correspondentLabel(value), count: ids.size })),
                  },
                ]}
                activeFilters={[
                  ...dueFilters.map((filter) => {
                    const option = dueOptions.find(([value]) => value === filter);
                    return {
                      key: `due-${filter}`,
                      label: option?.[1] ?? filter,
                      count: option?.[2],
                      onRemove: () => toggleDueFilter(filter),
                    };
                  }),
                  ...typeFilters.map((filter) => {
                    const option = actionTypes.find(({ type }) => type === filter);
                    return {
                      key: `type-${filter}`,
                      label: formatDocumentActionType(filter),
                      count: option?.count,
                      onRemove: () => toggleTypeFilter(filter),
                    };
                  }),
                  ...correspondentFilters.map((filter) => ({
                    key: `correspondent-${filter}`,
                    label: correspondentLabel(filter),
                    onRemove: () => toggleCorrespondentFilter(filter),
                  })),
                  ...tierFilters.map((filter) => ({
                    key: `tier-${filter}`,
                    label: PRIORITY_TIERS.find(({ key }) => key === filter)!.label,
                    onRemove: () => toggleTierFilter(filter),
                  })),
                  ...paymentFilters.map((filter) => ({
                    key: `payment-${filter}`,
                    label: PAYMENT_FILTERS.find(([value]) => value === filter)![1],
                    onRemove: () => togglePaymentFilter(filter),
                  })),
                  ...overdueAges.map((filter) => ({
                    key: `age-${filter}`,
                    label: `Overdue ${OVERDUE_AGES.find(([value]) => value === filter)![1]}`,
                    onRemove: () => toggleOverdueAge(filter),
                  })),
                  ...(minAmount ? [{ key: 'min', label: `At least ${formatAmount(Number(minAmount))}`, onRemove: () => setMinAmount('') }] : []),
                  ...(maxAmount ? [{ key: 'max', label: `At most ${formatAmount(Number(maxAmount))}`, onRemove: () => setMaxAmount('') }] : []),
                ]}
                onClearFilters={() => {
                  setDueFilters([]);
                  setTypeFilters([]);
                  setCorrespondentFilters([]);
                  setTierFilters([]);
                  setPaymentFilters([]);
                  setOverdueAges([]);
                  setQuickFilters([]);
                  setMinAmount('');
                  setMaxAmount('');
                }}
                grouping={{
                  value: effectiveGrouping,
                  options: GROUP_OPTIONS.filter(({ value }) => pendingView || value !== 'priority'),
                  onChange: (value) => setGrouping(value as Grouping),
                }}
                sort={{
                  value: effectiveSort,
                  options: SORT_OPTIONS.filter(({ value }) => pendingView || value !== 'priority'),
                  onChange: (value) => setActionSort(value as ActionSort),
                }}
              />
              <div className="action-quick-filters" role="group" aria-label="Quick filters">
                {QUICK_FILTERS.map(([value, label]) => (
                  <button type="button" key={value} aria-pressed={quickFilters.includes(value)} onClick={() => toggleQuickFilter(value)}>{label}</button>
                ))}
                {pendingView ? <button type="button" className="action-priority-help-link" onClick={() => setShowPriorityHelp(true)}>How priority works</button> : null}
              </div>
              {evidenceError ? <p role="alert">Payment evidence is unavailable; priority is not accounting for it.</p> : null}
              {paymentCheck.message ? <p role="status">{paymentCheck.message}</p> : null}
              {pendingView && review?.total ? (
                <p className="action-review-notice">
                  <b>{review.total} proposed {review.total === 1 ? 'action is' : 'actions are'}</b> waiting in Needs Review.
                  {review.urgent ? ` ${review.urgent} ${review.urgent === 1 ? 'looks' : 'look'} urgent.` : ''}{' '}
                  <a href="#/needs-review?type=action_classification">Show</a>
                </p>
              ) : null}
              {undo ? (
                <p className="action-undo" role="status">
                  {undo.message}
                  <button type="button" disabled={busy !== null} onClick={() => void bulkUpdate('reopen', undo.ids)}>Undo</button>
                </p>
              ) : null}
              <PaymentScanControls
                selectedPaymentId={selectedAction && normalizeDocumentActionType(selectedAction.action_type) === 'PAY' ? selectedAction.id : null}
              />
            </div>
            <div className={`document-workspace-queue${effectiveGrouping !== 'none' || view === 'list' ? ' action-queue-grouped' : ''}`}>
              {initialLoading ? <div className="document-workspace-loading"><SkeletonLoader rows={8} /></div> : null}
              {showTodos && todoLoading ? <p role="status">Loading TODO documents...</p> : null}
              {todoError ? <ErrorState message={`TODO documents unavailable: ${todoError}`} onRetry={() => void loadData()} /> : null}
              {view === 'list' && queueRows.length ? (
                <ActionsList
                  sections={listSections}
                  selected={picked}
                  onSelectedChange={setPicked}
                  onOpen={openListRow}
                  selectable={pendingView}
                  busy={busy !== null || paymentCheck.checking}
                  onCheck={(ids) => void paymentCheck.check(ids)}
                  onComplete={(ids) => void bulkUpdate('complete', ids)}
                  onDismiss={(ids) => void bulkUpdate('dismiss', ids)}
                  onSnooze={(ids) => void bulkUpdate('snooze', ids)}
                />
              ) : null}
              {(view === 'list' ? [] : sections).map((section) => (
              <Fragment key={section.key}>
              {section.heading}
              {(section.open ? section.rows : []).map((row) => {
                if (row.kind === 'todo') {
                const document = row.document;
                const currentDocument = refreshedDocuments[document.id];
                const createdDate = currentDocument ? currentDocument.created : document.created;
                return (
                <button
                  key={`todo-${document.id}`}
                  type="button"
                  className={`document-workspace-queue-item${selectedTodoId === document.id ? ' active' : ''}`}
                  onClick={() => {
                    if (actionPanelDirty || detailsDirty) {
                      setToast({ message: 'Save or discard your changes before switching.', tone: 'error' });
                      return;
                    }
                    setSelectedTodoId(document.id);
                    setTab('actions');
                  }}
                  aria-current={selectedTodoId === document.id || undefined}
                >
                  {thumbnailErrors[document.id] ? (
                    <span className="document-thumbnail-unavailable" aria-hidden="true">No preview</span>
                  ) : (
                    <img src={endpoints.statements.documentThumb(String(document.id))} alt="" loading="lazy"
                      onError={() => setThumbnailErrors((current) => ({ ...current, [document.id]: true }))} />
                  )}
                  <span>
                    <strong>{(currentDocument ? currentDocument.title : document.title) || `Document #${document.id}`}</strong>
                    <small>TODO · {actions.some((action) => action.document_id === document.id) ? 'Review remaining work' : 'Needs action details'}</small>
                    <time
                      className="document-workspace-queue-created"
                      dateTime={createdDate || undefined}
                      title="Created date"
                      aria-label={`Created date: ${createdDate ? formatDate(createdDate) : 'Not set'}`}
                    >
                      {createdDate ? formatDate(createdDate) : 'No created date'}
                    </time>
                  </span>
                  <ChevronRight size={17} aria-hidden="true" />
                </button>
                );
                }
                const group = row.group;
                const selected = selectedTodoId === null && selectedAction?.document_id === group.documentId;
                const types = [...new Set(group.actions.map((action) => normalizeDocumentActionType(action.action_type)))];
                const amount = groupAmount(group);
                const displayedAction = leadOf(group);
                const displayedDue = displayedAction.due_date?.slice(0, 10);
                const currentDocument = refreshedDocuments[group.documentId];
                const createdDate = currentDocument ? currentDocument.created : groupDocumentDate(group);
                const lifecycle = lifecycleSummary(group);
                return (
                  <button
                    key={`action-${group.documentId}`}
                    type="button"
                    className={`document-workspace-queue-item${selected ? ' active' : ''}`}
                    onClick={() => selectAction(displayedAction.id)}
                    aria-current={selected || undefined}
                  >
                    {thumbnailErrors[group.documentId] ? (
                      <span className="document-thumbnail-unavailable" aria-hidden="true">No preview</span>
                    ) : (
                      <img src={endpoints.statements.documentThumb(String(group.documentId))} alt="" loading="lazy"
                        onError={() => setThumbnailErrors((current) => ({ ...current, [group.documentId]: true }))} />
                    )}
                    <span>
                      <strong>{(currentDocument ? currentDocument.title : group.primary.document_title) || `Document #${group.documentId}`}</strong>
                      <small>{(currentDocument ? currentDocument.correspondent_value?.name : group.primary.correspondent) || 'Correspondent not set'} · {(currentDocument ? currentDocument.document_type_value?.name : group.primary.document_type) || 'Type not set'}</small>
                      <em>
                        {types.length > 1 ? `${group.actions.length} actions · ` : null}
                        {types.map((type, index) => (
                          <span key={type}>{index ? ' + ' : null}<ActionTypeBadge type={type} /></span>
                        ))}
                      </em>
                      <small>{lifecycle}</small>
                      {pendingView ? <PriorityReason reason={priorities.get(displayedAction.id)!.reason} /> : null}
                      {dueFilters.length && group.actions.length > 1 ? (
                        <small>Matching action: {displayedAction.title || formatDocumentActionType(normalizeDocumentActionType(displayedAction.action_type))}</small>
                      ) : null}
                      {todoDocuments.some((document) => document.id === group.documentId) ? <small>TODO in Paperless</small> : null}
                      {availability[group.documentId] === 'source_unavailable'
                        ? <small>Source unavailable</small>
                        : thumbnailErrors[group.documentId] ? <small>Thumbnail unavailable</small> : null}
                      <span className="document-workspace-queue-meta">
                        <b
                          className={group.matchingActions.some((action) => matchesActionDueFilter(action.due_date, 'overdue', today)) ? 'overdue' : ''}
                          title="Action due date"
                          aria-label={`Action due date: ${formatDate(displayedDue)}`}
                        >
                          {formatDate(displayedDue)}
                        </b>
                        <time
                          className="document-workspace-queue-created"
                          dateTime={createdDate ?? undefined}
                          title="Created date"
                          aria-label={`Created date: ${createdDate ? formatDate(createdDate) : 'Not set'}`}
                        >
                          {createdDate ? formatDate(createdDate) : 'No created date'}
                        </time>
                        <strong>{amount == null ? '—' : formatDocumentCurrency(amount, null, defaultCurrency) || String(amount)}</strong>
                      </span>
                    </span>
                    <ChevronRight size={17} aria-hidden="true" />
                  </button>
                );
              })}
              </Fragment>
              ))}
              {!queueRows.length && !initialLoading && !(showTodos && todoLoading) ? (
                <EmptyState title="No matching documents" desc="Try another status, due-window, type, correspondent, or search filter." />
              ) : null}
            </div>
          </>
        ) : null}
        </>
      )}
    >
        {view === 'list' ? null : quickTarget !== null && quickTarget === (selectedTodo?.id ?? selectedGroup?.documentId) ? (
          <div>
            <Button disabled={quickDirty} onClick={() => { setQuickTarget(null); void loadData(true); }}>Back to action review</Button>
            <BrowseDocument key={quickTarget} documentId={quickTarget} embedded initialTab="quick"
              parentGuardsNavigation onDirtyChange={setQuickDirty} />
          </div>
        ) : selectedTodo ? (
          <DocumentWorkspaceDocumentView
            document={{
              id: selectedTodo.id,
              context: `TODO · Paperless #${selectedTodo.id}`,
              title: (liveDocument ? liveDocument.title : selectedTodo.title) || `Document #${selectedTodo.id}`,
              date: (liveDocument ? liveDocument.created : selectedTodo.created) ? formatDate(liveDocument ? liveDocument.created : selectedTodo.created) : 'Date not set',
              correspondent: liveDocument?.correspondent_value?.name || 'Not set',
              documentType: liveDocument?.document_type_value?.name || 'Not set',
            }}
            activeTab={tab}
            showCounts
            deleteBlocked={actionPanelDirty || detailsDirty}
            onDeleted={async () => {
              setSelectedTodoId(null);
              setToast({ message: 'Document moved to the Paperless trash.', tone: 'success' });
              await loadData();
            }}
            countActions={actions.filter((action) => action.document_id === selectedTodo.id)}
            onTabChange={(value) => {
              if ((actionPanelDirty || detailsDirty) && value !== tab) {
                setToast({ message: detailsDirty ? 'Save or discard details edits before switching tabs.' : 'Save or discard action edits before switching tabs.', tone: 'error' });
                return;
              }
              setTab(value as WorkspaceTab);
            }}
            headerActions={<>{metadataControls}<Button disabled={actionPanelDirty || detailsDirty || busy !== null}
              onClick={() => setQuickTarget(selectedTodo.id)}>Quick triage</Button></>}
            previewUrl={`${endpoints.documents.previewUrl(selectedTodo.id)}#page=1&view=FitH`}
            preview={<DocumentPreviewPane title={(liveDocument ? liveDocument.title : selectedTodo.title) || `Document #${selectedTodo.id}`} previewUrl={`${endpoints.documents.previewUrl(selectedTodo.id)}#page=1&view=FitH`} />}
            tabs={[{
              key: 'metadata',
              label: 'Details',
              content: <DocumentDetailsEditor key={selectedTodo.id} documentId={selectedTodo.id}
                onDirtyChange={setDetailsDirty} onSaved={() => void refreshDocumentMetadata(selectedTodo.id)} />,
            }, {
              key: 'actions',
              label: 'Actions',
              content: (
                <>
                  <p>This document is tagged TODO in Paperless. Add an action or remove the tag when no further work is needed.</p>
                  <DocumentActionsTab
                    documentId={selectedTodo.id}
                    actions={actions.filter((action) => action.document_id === selectedTodo.id)}
                    selectedActionId={null}
                    onSelectAction={selectAction}
                    onDirtyChange={setActionPanelDirty}
                    onOpenNotes={() => {
                      if (actionPanelDirty || detailsDirty) {
                        setToast({ message: 'Save or discard your changes before switching tabs.', tone: 'error' });
                      } else setTab('notes');
                    }}
                    busy={busy !== null}
                    onRefresh={loadData}
                    onSave={async (action, draft) => {
                      const updated = await endpoints.actionQueue.updateAction(String(action.id), { version: actionVersion(action.id, action.version), ...documentActionMutation(draft, action) });
                      await loadData();
                      return updated;
                    }}
                    onCreate={async (draft) => {
                      setBusy('new-action');
                      try {
                        const created = await endpoints.intake.createAction(selectedTodo.id, documentActionMutation(draft)) as { id: number };
                        setSelectedTodoId(null);
                        setSelectedActionId(created.id);
                        await loadData();
                      } finally {
                        setBusy(null);
                      }
                    }}
                    onStatus={changeStatus}
                  />
                  <Button disabled={busy !== null || actionPanelDirty || queueStatus?.read_only} onClick={() => {
                    setBusy('clear-todo');
                    void endpoints.actionQueue.clearTodoDocument(selectedTodo.id).then(async () => {
                      setSelectedTodoId(null);
                      setToast({ message: 'TODO tag removed from Paperless.', tone: 'success' });
                      await loadData();
                    }).catch((clearError: unknown) => {
                      setToast({ message: clearError instanceof Error ? clearError.message : 'Could not remove TODO tag.', tone: 'error' });
                    }).finally(() => setBusy(null));
                  }}>Remove TODO tag</Button>
                </>
              ),
            }, {
              key: 'related',
              label: 'Related',
              content: <DocumentRelatedTab><DocumentRelationshipsPanel
                key={selectedTodo.id}
                document={{
                  id: selectedTodo.id,
                  title: (liveDocument ? liveDocument.title : selectedTodo.title) || `Document #${selectedTodo.id}`,
                  created: liveDocument ? liveDocument.created : selectedTodo.created,
                  document_type_name: liveDocument?.document_type_value?.name,
                  correspondent: liveDocument?.correspondent_value?.name,
                }}
                onToast={(message, tone) => setToast({ message, tone })}
                onChanged={() => loadData(true)}
              /></DocumentRelatedTab>,
            }, {
              key: 'notes', label: 'Notes',
              content: <DocumentNotesHistory documentId={selectedTodo.id} mode="notes" onDirtyChange={setNoteDirty} />,
            }, {
              key: 'history', label: 'History',
              content: <DocumentNotesHistory documentId={selectedTodo.id} mode="history" />,
            }]}
          />
        ) : ocrFocus && selectedGroup ? (
          <OcrFocusInspector documentId={selectedGroup.documentId} contextLabel="Action review" onReturn={closeOcrFocus} />
        ) : initialLoading ? (
          <div className="document-workspace-loading"><SkeletonLoader variant="detail-panel" /></div>
        ) : !selectedAction || !selectedGroup ? (
          <EmptyState title="Select a document" desc="Choose a document to review its actions and source evidence." />
        ) : (
          <>
            <DocumentWorkspaceDocumentView
              document={{
                id: selectedGroup.documentId,
                context: `Document ${selectedGroupIndex >= 0 ? selectedGroupIndex + 1 : '—'} of ${groups.length} · Paperless #${selectedGroup.documentId}`,
                title: (liveDocument ? liveDocument.title : selectedAction.document_title) || `Document #${selectedGroup.documentId}`,
                date: formatDate(liveDocument ? liveDocument.created : selectedAction.document_date),
                correspondent: (liveDocument ? liveDocument.correspondent_value?.name : selectedAction.correspondent) || 'Not set',
                documentType: (liveDocument ? liveDocument.document_type_value?.name : selectedAction.document_type) || 'Not set',
              }}
              activeTab={tab}
              showCounts
              deleteBlocked={actionPanelDirty || detailsDirty}
              onDeleted={async () => {
                setToast({ message: 'Document moved to the Paperless trash.', tone: 'success' });
                await loadData();
              }}
              countActions={selectedGroup.actions}
              relatedEvidence={relatedDocuments}
              onTabChange={(value) => {
                if ((actionPanelDirty || detailsDirty) && value !== tab) {
                  setToast({ message: detailsDirty ? 'Save or discard details edits before switching tabs.' : 'Save or discard action edits before switching tabs.', tone: 'error' });
                  return;
                }
                setTab(value as WorkspaceTab);
              }}
              previewUrl={previewUrl}
              preview={(
                <DocumentPreviewPane
                  title={(liveDocument ? liveDocument.title : selectedAction.document_title) || `Document #${selectedGroup.documentId}`}
                  previewUrl={previewUrl}
                  paperlessUrl={selectedAction.preview_url}
                  onAvailabilityChange={onPreviewAvailability}
                  recovery={(
                    <DocumentSourceRecovery
                      key={`${selectedAction.id}-${selectedGroup.documentId}`}
                      action={selectedAction}
                      documentId={selectedGroup.documentId}
                      paperlessUrl={selectedAction.preview_url}
                      pendingActions={selectedGroup.actions.filter((action) => statusMatches(action, 'pending'))}
                      disabled={busy !== null || actionPanelDirty}
                      onReplace={async (documentId) => {
                        setBusy('replace-source');
                        try {
                          await endpoints.actionQueue.replaceSource(String(selectedAction.id), documentId, actionVersion(selectedAction.id, selectedAction.version) ?? 1);
                          setToast({ message: 'Replacement source linked. Action history was preserved.', tone: 'success' });
                          await loadData();
                        } finally {
                          setBusy(null);
                        }
                      }}
                      onDismiss={async () => {
                        setBusy('discard-source-actions');
                        try {
                          const result = await endpoints.actionQueue.bulk({
                            action: 'dismiss',
                            action_ids: selectedGroup.actions.filter((action) => statusMatches(action, 'pending')).map((action) => action.id),
                            source_removed_document_id: selectedGroup.documentId,
                          });
                          setToast({ message: `${result.affected} actions marked won't do. History was preserved.`, tone: 'success' });
                          await loadData();
                        } finally {
                          setBusy(null);
                        }
                      }}
                    />
                  )}
                />
              )}
              previewClassName="document-workspace-preview"
              panelClassName="document-workspace-panel"
              headerActions={(
                <>
                  {metadataControls}
                  <Button disabled={actionPanelDirty || detailsDirty || busy !== null} onClick={() => setQuickTarget(selectedGroup.documentId)}>Quick triage</Button>
                  <a className="btn ghost" href={selectedAction.preview_url || previewUrl} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={16} /> Paperless
                  </a>
                </>
              )}
              tabs={[
                {
                  key: 'metadata',
                  label: 'Details',
                  content: (
                    <DocumentDetailsEditor key={selectedGroup.documentId} documentId={selectedGroup.documentId}
                      onDirtyChange={setDetailsDirty}
                      onSaved={() => void refreshDocumentMetadata(selectedGroup.documentId)} />
                  ),
                },
                {
                  key: 'actions',
                  label: `Actions ${selectedGroup.actions.length}`,
                  content: (
                    <>
                    {selectedPriority ? (
                      <ActionPriorityPanel
                        key={selectedAction.id}
                        priority={selectedPriority}
                        payment={paymentStateOf(selectedAction, paymentEvidence)}
                        checking={paymentCheck.checking}
                        onCheck={() => void paymentCheck.check([selectedAction.id])}
                      />
                    ) : null}
                    <DocumentActionsTab
                      documentId={selectedGroup.documentId}
                      inlineActionEditor
                      documentTitle={liveDocument ? liveDocument.title : selectedAction.document_title}
                      relatedDocuments={relatedDocuments}
                      actions={selectedGroup.actions}
                      selectedActionId={selectedAction.id}
                      onSelectAction={selectAction}
                      busy={busy !== null}
                      onDirtyChange={setActionPanelDirty}
                      onOpenNotes={() => {
                        if (actionPanelDirty || detailsDirty) {
                          setToast({ message: 'Save or discard your changes before switching tabs.', tone: 'error' });
                        } else setTab('notes');
                      }}
                      onRefresh={loadData}
                      onSave={async (action, nextDraft) => {
                        setBusy(`action-${action.id}`);
                        try {
                          const updated = await endpoints.actionQueue.updateAction(String(action.id), {
                            version: actionVersion(action.id, action.version),
                            ...documentActionMutation(nextDraft, action),
                          });
                          await loadData();
                          return updated;
                        } finally {
                          setBusy(null);
                        }
                      }}
                      onCreate={async (nextDraft: DocumentActionDraft) => {
                        setBusy('new-action');
                        try {
                          await endpoints.intake.createAction(selectedGroup.documentId, documentActionMutation(nextDraft));
                          await loadData();
                        } finally {
                          setBusy(null);
                        }
                      }}
                      onStatus={(action, status: DocumentActionStatus, until) => changeStatus(action, status, until)}
                    />
                    </>
                  ),
                },
                {
                  key: 'related',
                  label: 'Related',
                  content: (
                      <DocumentRelatedTab>
                        <DocumentRelationshipsPanel
                          key={selectedGroup.documentId}
                          document={{
                            id: selectedGroup.documentId,
                            title: (liveDocument ? liveDocument.title : selectedAction.document_title) || `Document #${selectedGroup.documentId}`,
                            created: liveDocument ? liveDocument.created : selectedAction.document_date,
                            document_type_name: liveDocument ? liveDocument.document_type_value?.name : selectedAction.document_type,
                            correspondent: liveDocument ? liveDocument.correspondent_value?.name : selectedAction.correspondent,
                            amount: selectedAction.amount,
                          }}
                          onToast={(message, tone) => setToast({ message, tone })}
                          onChanged={() => loadData(true)}
                          additionalEvidence={relatedDocuments}
                        />
                      </DocumentRelatedTab>
                  ),
                },
                {
                  key: 'notes', label: 'Notes',
                  content: <DocumentNotesHistory documentId={selectedGroup.documentId} mode="notes" onDirtyChange={setNoteDirty} />,
                },
                {
                  key: 'history', label: 'History',
                  content: <DocumentNotesHistory documentId={selectedGroup.documentId} mode="history" />,
                },
                {
                  ...ocrTab(ocrSummary.assessment),
                  content: (
                    <DocumentOcrTab
                      documentId={selectedGroup.documentId}
                      state={ocrSummary}
                      onInspect={openOcrFocus}
                    />
                  ),
                },
              ]}
              footer={(
                <footer className="document-workspace-lifecycle">
              <div>
                <span className="lifecycle-dot" />
                <span><strong>{selectedAction.title || `Action #${selectedAction.id}`}</strong><small>{selectedGroup.actions.length > 1 ? 'These outcomes apply only to the selected action.' : 'Choose an outcome or move to the next document.'}</small></span>
              </div>
              {RESOLVED_STATUSES.has(normalizedStatus(selectedAction.status)) ? (
                <Button disabled={busy !== null || detailsDirty} onClick={() => void changeStatus(selectedAction, 'pending')}>Move back to Pending</Button>
              ) : (
                <div className="lifecycle-buttons">
                  <Button
                    variant="ghost"
                    disabled={busy !== null || actionPanelDirty || detailsDirty}
                    onClick={() => setConfirmNotAction(selectedAction.id)}
                  >
                    Not an action
                  </Button>
                  <Button variant="ghost" disabled={busy !== null || actionPanelDirty || detailsDirty} onClick={() => void changeStatus(selectedAction, 'dismissed')}>Won't do</Button>
                  <Popover.Root>
                    <Popover.Trigger asChild>
                      <Button disabled={busy !== null || actionPanelDirty || detailsDirty}>Remind me later</Button>
                    </Popover.Trigger>
                    <Popover.Portal>
                      <Popover.Content className="workspace-popover" sideOffset={6}>
                        <button type="button" onClick={() => void changeStatus(selectedAction, 'snoozed', nextMondayAtNine())}>Next Monday at 9:00 AM</button>
                        <label>Pick a date<input type="date" onChange={(event) => {
                          if (!event.target.value) return;
                          void changeStatus(selectedAction, 'snoozed', `${event.target.value}T09:00:00`);
                        }} /></label>
                      </Popover.Content>
                    </Popover.Portal>
                  </Popover.Root>
                  <Button disabled={busy !== null || actionPanelDirty || detailsDirty} onClick={nextDocument}>Next doc</Button>
                  <div className="done-split-production">
                    <Button variant="primary" disabled={busy !== null || actionPanelDirty || detailsDirty} onClick={() => void changeStatus(selectedAction, 'completed')}>
                      <Check size={16} /> Done
                    </Button>
                    {selectedGroup.actions.filter((action) => !RESOLVED_STATUSES.has(normalizedStatus(action.status))).length > 1 ? (
                      <Popover.Root>
                        <Popover.Trigger asChild>
                          <Button variant="primary" disabled={busy !== null || actionPanelDirty || detailsDirty} aria-label="More completion options"><ChevronDown size={15} /></Button>
                        </Popover.Trigger>
                        <Popover.Portal>
                          <Popover.Content className="workspace-popover" sideOffset={6} align="end">
                            <button type="button" onClick={() => void changeStatus(selectedAction, 'completed')}>Mark selected action done</button>
                            <button type="button" onClick={() => setConfirmAllDone(true)}>Mark all pending actions done…</button>
                          </Popover.Content>
                        </Popover.Portal>
                      </Popover.Root>
                    ) : null}
                  </div>
                </div>
              )}
                </footer>
              )}
            />
          </>
        )}

      {confirmNotAction != null ? (
        <div className="workspace-dialog-backdrop">
          <section role="dialog" aria-modal="true" aria-labelledby="not-action-title" className="workspace-dialog">
            <h2 id="not-action-title">Mark as Not an action?</h2>
            <p>Use this when OWL incorrectly identified work that does not exist. This records classifier feedback without filing or changing the document.</p>
            <div><Button onClick={() => setConfirmNotAction(null)}>Cancel</Button><Button variant="primary" onClick={() => void confirmNotActionOutcome()}>Save feedback</Button></div>
          </section>
        </div>
      ) : null}

      {confirmAllDone && selectedGroup ? (
        <div className="workspace-dialog-backdrop">
          <section role="dialog" aria-modal="true" aria-labelledby="all-done-title" className="workspace-dialog">
            <h2 id="all-done-title">Mark every pending action done?</h2>
            <p>This completes each pending action attached to the current document:</p>
            <ul>{selectedGroup.actions.filter((action) => !RESOLVED_STATUSES.has(normalizedStatus(action.status))).map((action) => <li key={action.id}>{action.title}</li>)}</ul>
            <div><Button onClick={() => setConfirmAllDone(false)}>Cancel</Button><Button variant="primary" onClick={() => void markAllDone()}>Mark all done</Button></div>
          </section>
        </div>
      ) : null}

      {showPriorityHelp ? <PriorityHelp onClose={() => setShowPriorityHelp(false)} /> : null}

      {toast ? <Toast message={toast.message} tone={toast.tone} onDismiss={() => setToast(null)} /> : null}
      {queueStatus?.read_only ? <div className="workspace-read-only">Paperless writeback is currently read-only.</div> : null}
    </DocumentWorkspaceFrame>
  );
}
