import { parseApiDate } from '../../../lib/dateTime';
import * as Popover from '@radix-ui/react-popover';
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  RefreshCw,
} from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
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
import { useOcrSummary } from '../../../hooks/useOcrSummary';
import { ocrTab } from '../OcrTabLabel';
import { endpoints, type DocumentSummaryModel } from '../../../lib/api';
import { getToastDuration } from '../../../lib/toast';
import { formatDocumentCurrency } from '../../../lib/currency';
import { matchesActionDueFilter, type ActionDueFilter } from '../../../lib/actionDueDates';
import { useCurrencySettings } from '../../CurrencySettings';
import '../../../styles/document-workspace.css';

type LifecycleFilter = 'pending' | 'snoozed' | 'resolved';
type ActionSort = 'due_asc' | 'due_desc' | 'created_asc' | 'created_desc' | 'amount_desc' | 'recent' | 'possibly_missed';
type PaymentPriority = Record<string, 'unknown' | 'evidence' | 'no_known_evidence'>;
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

function groupDue(group: DocumentGroup, direction: 'asc' | 'desc') {
  const dates = group.matchingActions
    .map((action) => action.due_date?.slice(0, 10))
    .filter((value): value is string => Boolean(value))
    .sort();
  return direction === 'asc' ? dates[0] : dates.at(-1);
}

function missedPaymentDue(group: DocumentGroup, priority: PaymentPriority, today: Date) {
  return group.matchingActions
    .filter((action) => priority[String(action.id)] === 'no_known_evidence' && action.due_date)
    .map((action) => action.due_date!.slice(0, 10))
    .filter((value) => matchesActionDueFilter(value, 'overdue', today) || matchesActionDueFilter(value, 'next7days', today))
    .sort()[0];
}

function groupDocumentDate(group: DocumentGroup) {
  return group.primary.document_date?.slice(0, 10)
    ?? group.matchingActions.find((action) => action.document_date)?.document_date?.slice(0, 10);
}

function compareDocumentDates(left?: string | null, right?: string | null, direction: 'asc' | 'desc' = 'asc') {
  const leftDate = left?.slice(0, 10);
  const rightDate = right?.slice(0, 10);
  if (!leftDate) return rightDate ? 1 : 0;
  if (!rightDate) return -1;
  const comparison = leftDate.localeCompare(rightDate);
  return direction === 'asc' ? comparison : -comparison;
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
  documents: Record<number, LiveDocumentCore['document']>,
  priority: PaymentPriority,
  today: Date,
) {
  return [...groups].sort((left, right) => {
    if (sort === 'possibly_missed') {
      const leftPriority = missedPaymentDue(left, priority, today);
      const rightPriority = missedPaymentDue(right, priority, today);
      if (leftPriority && !rightPriority) return -1;
      if (rightPriority && !leftPriority) return 1;
      if (leftPriority && rightPriority) {
        return leftPriority.localeCompare(rightPriority) || left.documentId - right.documentId;
      }
    }
    if (sort === 'amount_desc') {
      return (groupAmount(right) ?? 0) - (groupAmount(left) ?? 0) || left.documentId - right.documentId;
    }
    if (sort === 'recent') {
      return groupCreatedAt(right) - groupCreatedAt(left) || left.documentId - right.documentId;
    }
    if (sort === 'created_asc' || sort === 'created_desc') {
      return compareDocumentDates(
        documents[left.documentId] ? documents[left.documentId].created : groupDocumentDate(left),
        documents[right.documentId] ? documents[right.documentId].created : groupDocumentDate(right),
        sort === 'created_asc' ? 'asc' : 'desc',
      ) || left.documentId - right.documentId;
    }
    if (sort === 'due_desc') {
      const leftDue = groupDue(left, 'desc');
      const rightDue = groupDue(right, 'desc');
      if (!leftDue) return rightDue ? 1 : left.documentId - right.documentId;
      if (!rightDue) return -1;
      return rightDue.localeCompare(leftDue) || left.documentId - right.documentId;
    }
    const leftDue = groupDue(left, 'asc');
    const rightDue = groupDue(right, 'asc');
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
  const [groupByCorrespondent, setGroupByCorrespondent] = useState(false);
  const [actionSort, setActionSort] = useState<ActionSort>('due_asc');
  const [paymentPriority, setPaymentPriority] = useState<PaymentPriority>({});
  const [priorityState, setPriorityState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [query, setQuery] = useState('');
  const [selectedActionId, setSelectedActionId] = useState<number | null>(linkedActionId);
  const [tab, setTab] = useState<WorkspaceTab>('actions');
  const [railCollapsed, setRailCollapsed] = useState(false);
  const [actionEditorDirty, setActionPanelDirty] = useState(false);
  const [noteDirty, setNoteDirty] = useState(false);
  const actionPanelDirty = actionEditorDirty || noteDirty;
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
        return supported.find((action) => statusMatches(action, 'pending'))?.id ?? supported[0]?.id ?? null;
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
    if (actionSort !== 'possibly_missed') return undefined;
    let active = true;
    const ids = actions
      .filter((action) => normalizeDocumentActionType(action.action_type) === 'PAY')
      .map((action) => action.id);
    setPaymentPriority({});
    if (!ids.length) {
      setPriorityState('ready');
      return () => { active = false; };
    }
    setPriorityState('loading');
    const batches = Array.from({ length: Math.ceil(ids.length / 200) }, (_, index) => ids.slice(index * 200, index * 200 + 200));
    Promise.all(batches.map((batch) => endpoints.actionQueue.paymentPriority(batch))).then(
      (results) => {
        if (!active) return;
        setPaymentPriority(Object.assign({}, ...results.map((result) => result.states)));
        setPriorityState('ready');
      },
      () => {
        if (!active) return;
        setPriorityState('error');
      },
    );
    return () => { active = false; };
  }, [actionSort, actions]);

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

  const matchingActions = useMemo(() => actions.filter((action) => {
    if (!statusMatches(action, lifecycleFilter)) return false;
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
  }), [actions, correspondentFilters, dueFilters, lifecycleFilter, query, refreshedDocuments, today, typeFilters]);

  const groups = useMemo(
    () => {
      const sorted = sortDocumentGroups(documentGroups(actions, matchingActions), actionSort, refreshedDocuments, paymentPriority, today);
      if (!groupByCorrespondent) return sorted;
      return sorted.sort((left, right) => compareCorrespondents(
        correspondentKey(refreshedDocuments[left.documentId]
          ? refreshedDocuments[left.documentId].correspondent_value?.name : left.primary.correspondent),
        correspondentKey(refreshedDocuments[right.documentId]
          ? refreshedDocuments[right.documentId].correspondent_value?.name : right.primary.correspondent),
      ));
    },
    [actionSort, actions, groupByCorrespondent, matchingActions, paymentPriority, refreshedDocuments, today],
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
    const matching = todoWithoutActiveActions.filter((document) => {
      const refreshed = refreshedDocuments[document.id];
      const title = refreshed ? refreshed.title : document.title;
      const correspondent = refreshed ? refreshed.correspondent_value?.name : document.correspondent;
      const key = correspondentKey(correspondent, !refreshed && document.correspondent_unavailable);
      if (correspondentFilters.length && !correspondentFilters.includes(key)) return false;
      return !query.trim() || [title, correspondent].some((value) => (
        (value || '').toLowerCase().includes(query.trim().toLowerCase())
      ));
    });
    if (actionSort === 'created_asc' || actionSort === 'created_desc') {
      const direction = actionSort === 'created_asc' ? 'asc' : 'desc';
      return matching.sort((left, right) => (
        compareDocumentDates(
          refreshedDocuments[left.id] ? refreshedDocuments[left.id].created : left.created,
          refreshedDocuments[right.id] ? refreshedDocuments[right.id].created : right.created,
          direction,
        ) || left.id - right.id
      ));
    }
    return matching;
  }, [actionSort, correspondentFilters, query, refreshedDocuments, todoWithoutActiveActions]);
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

  useEffect(() => {
    const previous = previousQueue.current;
    previousQueue.current = { actions, groups };
    if (selectedTodoId !== null || actionPanelDirty || detailsDirty) return;
    if (!groups.length) return;
    const visibleGroup = selectedAction?.document_id == null
      ? undefined
      : groups.find((group) => group.documentId === selectedAction.document_id);
    if (visibleGroup && !visibleGroup.matchingActions.some((action) => action.id === selectedAction?.id)) {
      const earliestDue = groupDue(visibleGroup, 'asc');
      setSelectedActionId(
        visibleGroup.matchingActions.find((action) => action.due_date?.slice(0, 10) === earliestDue)?.id
          ?? visibleGroup.primary.id,
      );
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
      setSelectedActionId((next ?? groups[0]).primary.id);
    }
  }, [actionPanelDirty, actions, detailsDirty, groups, selectedAction?.document_id, selectedAction?.id, selectedTodoId]);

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
    setSelectedActionId(next.primary.id);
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
  const showTodos = !initialLoading && lifecycleFilter === 'pending' && !dueFilters.length && !typeFilters.length;
  type QueueRow = { kind: 'todo'; document: TodoDocument; correspondent: string }
    | { kind: 'action'; group: DocumentGroup; correspondent: string };
  const todoRows: QueueRow[] = showTodos ? matchingTodoDocuments.map((document): QueueRow => ({
      kind: 'todo', document, correspondent: todoCorrespondent(document),
    })) : [];
  const actionRows: QueueRow[] = groups.map((group): QueueRow => ({ kind: 'action', group, correspondent: actionCorrespondent(group) }));
  const queueRows: QueueRow[] = actionSort === 'possibly_missed'
    ? [...actionRows, ...todoRows]
    : [...todoRows, ...actionRows];
  if (groupByCorrespondent) {
    queueRows.sort((left, right) => {
      const correspondentOrder = compareCorrespondents(left.correspondent, right.correspondent);
      if (correspondentOrder) return correspondentOrder;
      if (actionSort === 'created_asc' || actionSort === 'created_desc') {
        const rowDate = (row: QueueRow) => row.kind === 'todo'
          ? (refreshedDocuments[row.document.id] ? refreshedDocuments[row.document.id].created : row.document.created)
          : (refreshedDocuments[row.group.documentId] ? refreshedDocuments[row.group.documentId].created : groupDocumentDate(row.group));
        const dateOrder = compareDocumentDates(rowDate(left), rowDate(right), actionSort === 'created_asc' ? 'asc' : 'desc');
        if (dateOrder) return dateOrder;
      } else if (left.kind !== right.kind) {
        return left.kind === 'action' ? -1 : 1;
      }
      return 0;
    });
  }
  const visibleDocumentCount = groups.length + (
    showTodos ? matchingTodoDocuments.length : 0
  );

  return (
    <DocumentWorkspaceFrame
      collapsed={railCollapsed}
      className="action-document-workspace"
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
          <button
            type="button"
            className="document-workspace-collapse"
            onClick={() => setRailCollapsed((current) => !current)}
            aria-label={railCollapsed ? 'Expand action documents' : 'Collapse action documents'}
          >
            {railCollapsed ? <ChevronRight size={17} /> : <ChevronLeft size={17} />}
          </button>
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
                ]}
                onClearFilters={() => {
                  setDueFilters([]);
                  setTypeFilters([]);
                  setCorrespondentFilters([]);
                }}
                sort={{
                  value: actionSort,
                  options: [
                    { value: 'due_asc', label: 'Oldest due first' },
                    { value: 'due_desc', label: 'Newest due first' },
                    { value: 'created_asc', label: 'Oldest created first' },
                    { value: 'created_desc', label: 'Newest created first' },
                    { value: 'amount_desc', label: 'Highest amount' },
                    { value: 'recent', label: 'Recently added' },
                    { value: 'possibly_missed', label: 'Possibly missed payments' },
                  ],
                  onChange: (value) => {
                    if (value === 'possibly_missed') setGroupByCorrespondent(false);
                    setActionSort(value as ActionSort);
                  },
                }}
              />
              {actionSort === 'possibly_missed' && priorityState === 'loading' ? <p role="status">Checking evidence for payment ordering…</p> : null}
              {actionSort === 'possibly_missed' && priorityState === 'error' ? <p role="alert">Payment evidence is unavailable; showing due-date order instead.</p> : null}
              <label className="action-queue-group-control">
                Group by
                <select
                  aria-label="Group action documents"
                  disabled={actionSort === 'possibly_missed'}
                  value={groupByCorrespondent ? 'correspondent' : 'none'}
                  onChange={(event) => setGroupByCorrespondent(event.target.value === 'correspondent')}
                >
                  <option value="none">None</option>
                  <option value="correspondent">Correspondent</option>
                </select>
              </label>
              <PaymentScanControls
                selectedPaymentId={selectedAction && normalizeDocumentActionType(selectedAction.action_type) === 'PAY' ? selectedAction.id : null}
              />
            </div>
            <div className={`document-workspace-queue${groupByCorrespondent ? ' action-queue-grouped' : ''}`}>
              {initialLoading ? <div className="document-workspace-loading"><SkeletonLoader rows={8} /></div> : null}
              {showTodos && todoLoading ? <p role="status">Loading TODO documents...</p> : null}
              {todoError ? <ErrorState message={`TODO documents unavailable: ${todoError}`} onRetry={() => void loadData()} /> : null}
              {queueRows.map((row, index) => {
                const heading = groupByCorrespondent && (index === 0 || queueRows[index - 1].correspondent !== row.correspondent)
                  ? <h2 className="action-queue-group-heading">{correspondentLabel(row.correspondent)}</h2> : null;
                if (row.kind === 'todo') {
                const document = row.document;
                const currentDocument = refreshedDocuments[document.id];
                const createdDate = currentDocument ? currentDocument.created : document.created;
                return (
                <Fragment key={`todo-${document.id}`}>
                {heading}
                <button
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
                </Fragment>
                );
                }
                const group = row.group;
                const selected = selectedTodoId === null && selectedAction?.document_id === group.documentId;
                const types = [...new Set(group.actions.map((action) => normalizeDocumentActionType(action.action_type)))];
                const pending = group.actions.filter((action) => statusMatches(action, 'pending')).length;
                const snoozed = group.actions.filter((action) => statusMatches(action, 'snoozed')).length;
                const resolved = group.actions.filter((action) => statusMatches(action, 'resolved')).length;
                const amount = groupAmount(group);
                const displayedDue = groupDue(group, 'asc');
                const displayedAction = group.matchingActions.find(
                  (action) => action.due_date?.slice(0, 10) === displayedDue,
                ) ?? group.matchingActions[0];
                const currentDocument = refreshedDocuments[group.documentId];
                const createdDate = currentDocument ? currentDocument.created : groupDocumentDate(group);
                const lifecycle = [
                  pending ? `${pending} pending` : '',
                  snoozed ? `${snoozed} reminder${snoozed === 1 ? '' : 's'}` : '',
                  resolved ? `${resolved} resolved` : '',
                ].filter(Boolean).join(' · ');
                return (
                  <Fragment key={`action-${group.documentId}`}>
                  {heading}
                  <button
                    type="button"
                    className={`document-workspace-queue-item${selected ? ' active' : ''}`}
                    onClick={() => selectAction(displayedAction?.id ?? group.primary.id)}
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
                      {actionSort === 'possibly_missed' && missedPaymentDue(group, paymentPriority, today) ? <small>Due within 7 days or overdue · no known payment evidence</small> : null}
                      {dueFilters.length && group.actions.length > 1 && displayedAction ? (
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
                  </Fragment>
                );
              })}
              {!queueRows.length && !initialLoading && !(showTodos && todoLoading) ? (
                <EmptyState title="No matching documents" desc="Try another status, due-window, type, correspondent, or search filter." />
              ) : null}
            </div>
          </>
        ) : null}
        </>
      )}
    >
        {selectedTodo ? (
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
            headerActions={metadataControls}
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
                      await endpoints.actionQueue.updateAction(String(action.id), { version: actionVersion(action.id, action.version), ...documentActionMutation(draft, action) });
                      await loadData();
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
                    <DocumentActionsTab
                      documentId={selectedGroup.documentId}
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
                          await endpoints.actionQueue.updateAction(String(action.id), {
                            version: actionVersion(action.id, action.version),
                            ...documentActionMutation(nextDraft, action),
                          });
                          await loadData();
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

      {toast ? <Toast message={toast.message} tone={toast.tone} onDismiss={() => setToast(null)} /> : null}
      {queueStatus?.read_only ? <div className="workspace-read-only">Paperless writeback is currently read-only.</div> : null}
    </DocumentWorkspaceFrame>
  );
}
