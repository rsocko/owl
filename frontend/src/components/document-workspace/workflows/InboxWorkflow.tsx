import {
  CheckCircle2,
  ChevronRight,
  CircleAlert,
  ExternalLink,
  FileCheck2,
  FileClock,
  ListChecks,
  Minimize2,
  RefreshCw,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Button, EmptyState, ErrorState, Modal, SkeletonLoader, Toast } from '../../ui';
import { DocumentWorkspaceFrame } from '../../DocumentWorkspace';
import DocumentWorkspaceDocumentView from '../DocumentWorkspaceDocumentView';
import DocumentPreviewPane from '../DocumentPreviewPane';
import DocumentActionsTab from '../tabs/DocumentActionsTab';
import DocumentNotesHistory from '../../DocumentNotesHistory';
import DocumentMetadataTab from '../tabs/DocumentMetadataTab';
import DocumentDetailsFields, { type MetadataCheck } from '../DocumentDetailsFields';
import NamingRuleSuggestion from '../NamingRuleSuggestion';
import SaveSplitButton from '../SaveSplitButton';
import useUnsavedWorkspaceWarning from '../useUnsavedWorkspaceWarning';
import useQuickTriage from '../useQuickTriage';
import useMetadataAutosave, { MANUAL_RECOVERY_CONFIRMATION, MetadataAutosaveRecoveryError, type MetadataAutosaveRecoveryUpdate, type MetadataAutosaveSnapshot } from '../useMetadataAutosave';
import QuickTriagePanel, { useQuickTriageReviewSummaries } from '../QuickTriagePanel';
import QuickTriageGroups from '../QuickTriageGroups';
import QuickTriageInvoiceLinks from '../QuickTriageInvoiceLinks';
import { quickMoneyAnswers, suggestedAnswersFromActions, toggleQuickAnswer } from '../../../lib/quickTriage';
import {
  applyMetadataSuggestion, errorMessage, formatConflictValue, formatDate, initialMetadata, omitConflictField,
  isUnappliedSuggestion, namingCustomFields, optionName, sourceConflictDetails, sparseMetadataPatch, trackSuggestionSelection,
  type ConflictChoice, type Disposition, type IntakeCore, type IntakeSavePayload, type MetadataDraft,
  type PendingWriteConflict, type Suggestion, type TaxonomyKind, type TaxonomyValue,
} from '../documentDetailsModel';
import DocumentOcrTab from '../tabs/DocumentOcrTab';
import DocumentRelatedTab from '../tabs/DocumentRelatedTab';
import {
  documentActionMutation,
  type DocumentAction,
  type DocumentActionDraft,
  type DocumentActionStatus,
} from '../../../lib/documentActions';
import DocumentRelationshipsPanel from '../../DocumentRelationshipsPanel';
import DocumentPaymentEvidencePanel from '../../DocumentPaymentEvidencePanel';
import ProposalPaymentEvidence from '../ProposalPaymentEvidence';
import OcrFocusInspector from '../../OcrFocusInspector';
import WorkspaceQueueControls from '../WorkspaceQueueControls';
import { useOcrSummary } from '../../../hooks/useOcrSummary';
import { useOcrIndicators } from '../../../hooks/useOcrIndicators';
import { ocrTab } from '../OcrTabLabel';
import { endpoints } from '../../../lib/api';
import {
  type AccountIdentifierClass,
} from '../../../lib/accountIdentifier';
import { getToastDuration } from '../../../lib/toast';
import '../../../styles/document-workspace-inbox.css';
import '../../../styles/document-workspace.css';

type ReviewTab = 'quick' | 'metadata' | 'actions' | 'related' | 'notes' | 'history' | 'ocr';
type QueueFilter = 'all' | 'actions' | 'missing_type';
type QueueSort = 'newest' | 'oldest' | 'document_date' | 'title';

interface IntakeListItem {
  id: number;
  title: string;
  created?: string | null;
  modified?: string | null;
  correspondent_name?: string | null;
  document_type_name?: string | null;
  thumbnail_url: string;
  pending_action_count: number;
}

interface IntakeQueueResponse {
  documents: IntakeListItem[];
  total: number;
  next_cursor: string | null;
  filter_counts: Record<QueueFilter, number>;
}

const QUEUE_PAGE_SIZE = 100;
const METADATA_DRAFT_PREFIX = 'owl:inbox-metadata-draft:';
const METADATA_LOCK_PREFIX = 'owl:inbox-metadata-lock:';
const METADATA_ARCHIVE_PREFIX = 'owl:inbox-metadata-manual-recovery:';
const metadataDraftKey = (documentId: number) => `${METADATA_DRAFT_PREFIX}${documentId}`;
const metadataLockKey = (documentId: number) => `${METADATA_LOCK_PREFIX}${documentId}`;
const METADATA_RECOVERY_EVENT = 'owl-inbox-metadata-recovery';

function updateMetadataRecovery(update: MetadataAutosaveRecoveryUpdate) {
  let stored: string | null | undefined;
  try {
    const key = metadataDraftKey(update.documentId);
    stored = sessionStorage.getItem(key);
    const alreadyRemoved = stored === null && update.canRemoveSnapshot
      && !update.previousSnapshot.uncertain && !update.previousSnapshot.pendingUndo
      && JSON.stringify(update.previousSnapshot.draft) === JSON.stringify(update.previousSnapshot.displayedBaseline);
    if (!alreadyRemoved && stored !== JSON.stringify(update.previousSnapshot)) {
      throw new MetadataAutosaveRecoveryError('The saved draft changed while the earlier request was finishing.', stored);
    }
    if (update.canRemoveSnapshot) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify(update.snapshot));
    const expected = update.canRemoveSnapshot ? null : JSON.stringify(update.snapshot);
    if (sessionStorage.getItem(key) !== expected) throw new MetadataAutosaveRecoveryError('Recovery storage verification failed.', stored);
    window.dispatchEvent(new CustomEvent(METADATA_RECOVERY_EVENT, { detail: { documentId: update.documentId, updated: true } }));
  } catch (error) {
    window.dispatchEvent(new CustomEvent(METADATA_RECOVERY_EVENT, {
      detail: { documentId: update.documentId, error: 'Could not update the recovery draft. Keep this tab open and investigate before making further changes.' },
    }));
    throw error instanceof MetadataAutosaveRecoveryError
      ? error : new MetadataAutosaveRecoveryError('Recovery storage failed.', stored);
  }
}

interface IntakeAction extends DocumentAction {
  id: number;
  document_id: number;
  action_type: string;
  title: string;
  summary?: string | null;
  payee_or_owner?: string | null;
  amount?: number | null;
  due_date?: string | null;
  reference?: string | null;
  status: string;
  version: number;
  origin: 'inferred' | 'user' | 'analysis_proposal';
}

function matchesQueueFilter(item: IntakeListItem, query: string, filter: QueueFilter): boolean {
  if (filter === 'actions' && item.pending_action_count === 0) return false;
  if (filter === 'missing_type' && item.document_type_name) return false;
  const needle = query.trim().toLocaleLowerCase();
  return !needle || [item.title, item.correspondent_name, item.document_type_name]
    .some((value) => value?.toLocaleLowerCase().includes(needle));
}

export default function InboxWorkflow() {
  const { documentId } = useParams();
  const [searchParams, setSearchParams] = useSearchParams();
  const requestedDocument = searchParams.get('document') || documentId;
  const requestedTab = searchParams.get('tab');
  const fromNeedsReview = searchParams.get('from') === 'needs-review';
  const ocrFocus = searchParams.get('inspect') === 'ocr';
  const [tab, setTab] = useState<ReviewTab>(
    requestedTab === 'quick' || requestedTab === 'actions' || requestedTab === 'related' || requestedTab === 'ocr'
      ? requestedTab
      : 'metadata',
  );
  const [queue, setQueue] = useState<IntakeListItem[]>([]);
  const [queueTotal, setQueueTotal] = useState(0);
  const [queueFilterCounts, setQueueFilterCounts] = useState<Record<QueueFilter, number>>({
    all: 0,
    actions: 0,
    missing_type: 0,
  });
  const [nextQueueCursor, setNextQueueCursor] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(requestedDocument ? Number(requestedDocument) : null);
  const { reviewSummary, updateSummary } = useQuickTriageReviewSummaries(selectedId);
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  const [groupPending, setGroupPending] = useState(false);
  const [quickEnabled, setQuickEnabled] = useState(requestedTab === 'quick');
  const previousTab = useRef<ReviewTab>('metadata');
  const [focusedId, setFocusedId] = useState<number | null>(selectedId);
  const [queueQuery, setQueueQuery] = useState('');
  const [queueFilter, setQueueFilter] = useState<QueueFilter>('all');
  const [queueSort, setQueueSort] = useState<QueueSort>('newest');
  const [pinnedFilteredId, setPinnedFilteredId] = useState<number | null>(null);
  const [core, setCore] = useState<IntakeCore | null>(null);
  const [accountIdentifierClass, setAccountIdentifierClass] =
    useState<AccountIdentifierClass>('service_account');
  const [suggestions, setSuggestions] = useState<Suggestion[]>([]);
  const [dismissedSuggestions, setDismissedSuggestions] = useState<string[]>([]);
  const [undoDismissal, setUndoDismissal] = useState<string[]>([]);
  const [dismissalBusy, setDismissalBusy] = useState(false);
  const [checkingMl, setCheckingMl] = useState(false);
  const suggestionGeneration = useRef(0);
  const selectedSuggestions = useRef<NonNullable<IntakeSavePayload['suggestion_selections']>>([]);
  const refreshQueueAfterAutosave = useRef<() => void>(() => {});
  const [autosaveWarning, setAutosaveWarning] = useState('');
  const [draftStorageError, setDraftStorageError] = useState('');
  const [recoveryError, setRecoveryError] = useState('');
  const [lockedSnapshot, setLockedSnapshot] = useState<MetadataAutosaveSnapshot | null>(null);
  const [lockedDocumentId, setLockedDocumentId] = useState<number | null>(null);
  const [metadataDraftIds, setMetadataDraftIds] = useState<Set<number>>(() => new Set());
  const [metadataArchiveIds, setMetadataArchiveIds] = useState<Set<number>>(() => new Set());
  const autosaveRef = useRef<ReturnType<typeof useMetadataAutosave> | null>(null);
  const unpreservedLocks = useRef(new Set<number>());
  const expectedDrafts = useRef(new Map<number, string | null>());
  const [autosaveConflictOpen, setAutosaveConflictOpen] = useState(false);
  const [autosaveConflictChoices, setAutosaveConflictChoices] = useState<Record<string, ConflictChoice>>({});
  const [manualRecoveryOpen, setManualRecoveryOpen] = useState(false);
  const [manualRecoveryConfirmation, setManualRecoveryConfirmation] = useState('');
  const [manualRecoveryError, setManualRecoveryError] = useState('');
  const persistMetadataSnapshot = useCallback((documentId: number, value: string | null) => {
    const key = metadataDraftKey(documentId);
    if (!expectedDrafts.current.has(documentId)
      || sessionStorage.getItem(key) !== expectedDrafts.current.get(documentId)) {
      throw new Error('The saved metadata draft changed. Keep this tab open and investigate before continuing.');
    }
    if (value === null) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, value);
    if (sessionStorage.getItem(key) !== value) throw new Error('Draft recovery storage could not be verified.');
    expectedDrafts.current.set(documentId, value);
  }, []);
  const preserveRecoveryLock = useCallback((documentId: number) => {
    const entry = autosaveRef.current?.getRecoveryLocks().find((item) => item.documentId === documentId);
    if (!entry) {
      unpreservedLocks.current.add(documentId);
      const error = 'Recovery evidence could not be preserved. Keep this tab open.';
      setRecoveryError(error);
      window.dispatchEvent(new CustomEvent(METADATA_RECOVERY_EVENT, { detail: { documentId, error, unpreserved: true } }));
      return;
    }
    try {
      const key = metadataLockKey(documentId);
      const raw = sessionStorage.getItem(key);
      const previous: unknown = raw === null ? [] : JSON.parse(raw);
      if (!Array.isArray(previous)) throw new Error('Invalid recovery evidence');
      const alreadyStored = previous.some((item) => JSON.stringify(item) === JSON.stringify(entry));
      const serialized = JSON.stringify(alreadyStored ? previous : [...previous, entry]);
      sessionStorage.setItem(key, serialized);
      if (sessionStorage.getItem(key) !== serialized) throw new Error('Recovery evidence verification failed');
      unpreservedLocks.current.delete(documentId);
      window.dispatchEvent(new CustomEvent(METADATA_RECOVERY_EVENT, { detail: { documentId, saved: true } }));
    } catch {
      unpreservedLocks.current.add(documentId);
      const error = 'Recovery evidence could not be preserved. Keep this tab open and restore browser storage before navigating.';
      setRecoveryError(error);
      window.dispatchEvent(new CustomEvent(METADATA_RECOVERY_EVENT, { detail: { documentId, error, unpreserved: true } }));
    }
  }, []);
  const autosave = useMetadataAutosave({
    onRecoveryUpdate: updateMetadataRecovery,
    onRecoveryBlocked: preserveRecoveryLock,
    beforeManualRecovery: (original, recovered) => {
      const key = metadataDraftKey(original.documentId);
      if (sessionStorage.getItem(metadataLockKey(original.documentId)) !== null
        || sessionStorage.getItem(key) !== JSON.stringify(original)) {
        throw new Error('Recovery data changed. Neither version will be overwritten.');
      }
      const evidenceKey = `${METADATA_ARCHIVE_PREFIX}${original.documentId}:${crypto.randomUUID()}`;
      const evidence = JSON.stringify({ recordedAt: new Date().toISOString(), confirmation: MANUAL_RECOVERY_CONFIRMATION, original });
      sessionStorage.setItem(evidenceKey, evidence);
      if (sessionStorage.getItem(evidenceKey) !== evidence) throw new Error('Recovery evidence could not be retained.');
      window.dispatchEvent(new CustomEvent(METADATA_RECOVERY_EVENT, { detail: { documentId: original.documentId } }));
      persistMetadataSnapshot(original.documentId, JSON.stringify(recovered));
    },
    getSuggestionSelections: () => selectedSuggestions.current,
    beforeDispatch: (snapshot) => {
      try {
        if (sessionStorage.getItem(metadataLockKey(snapshot.documentId)) !== null
          || autosaveRef.current?.getRecoveryLocks().some((item) => item.documentId === snapshot.documentId)) {
          throw new Error('Recovery is locked.');
        }
        persistMetadataSnapshot(snapshot.documentId, JSON.stringify(snapshot));
        setMetadataDraftIds((current) => new Set(current).add(snapshot.documentId));
        setDraftStorageError('');
      } catch (error) {
        const message = error instanceof Error && error.message.startsWith('The saved metadata draft changed')
          ? error.message : 'Draft recovery is unavailable. Restore browser session storage to save; your edits remain here.';
        setDraftStorageError(message);
        throw new Error(message);
      }
    },
    onSaved: (result, payload) => {
      const saved = new Set(payload.suggestion_selections?.map((item) => `${item.source}:${item.key}`));
      selectedSuggestions.current = selectedSuggestions.current.filter((item) => !saved.has(`${item.source}:${item.key}`));
      if (result?.warnings?.length) setAutosaveWarning(result.warnings.map((item) => item.message).join(' '));
      refreshQueueAfterAutosave.current();
    },
  });
  autosaveRef.current = autosave;
  const metadata = lockedSnapshot?.draft ?? autosave.draft;
  const baseline = lockedSnapshot?.storedBaseline ?? autosave.storedBaseline;
  const {
    change: changeMetadata, clear: clearMetadata, initialize: initializeMetadata,
    restore: restoreMetadata, snapshot: metadataSnapshot, setIdentifierClass: setAutosaveIdentifierClass,
    addSavedTag, conflict: metadataConflict, status: metadataStatus, unsaved: metadataUnsaved,
  } = autosave;
  const setMetadata = useCallback<Dispatch<SetStateAction<MetadataDraft | null>>>((update) => {
    if (update === null) {
      clearMetadata();
      return;
    }
    changeMetadata((current) => {
      const next = typeof update === 'function' ? update(current) : update;
      return next ?? current;
    });
  }, [changeMetadata, clearMetadata]);
  const [suggestionSources, setSuggestionSources] = useState<Record<string, { available: boolean; error?: string | null }>>({});
  const [suggestionsCached, setSuggestionsCached] = useState(false);
  const [suggestionsAvailable, setSuggestionsAvailable] = useState(false);
  const [suggestionsStale, setSuggestionsStale] = useState(false);
  const [actions, setActions] = useState<IntakeAction[]>([]);
  const paymentActionEvidence = useMemo(() => actions
    .filter((action) => action.action_type?.toUpperCase() === 'PAY')
    .flatMap((action) => (action.linked_documents ?? []).map((item) => ({
      ...item, action_id: action.id, action_title: action.title,
    }))), [actions]);
  const [selectedActionId, setSelectedActionId] = useState<number | null>(null);
  const [paymentFocus, setPaymentFocus] = useState<{ actionId: number | null; revision: number } | null>(null);
  const [actionEditorDirty, setActionPanelDirty] = useState(false);
  const [noteDirty, setNoteDirty] = useState(false);
  const actionPanelDirty = actionEditorDirty || noteDirty;
  const [loadingQueue, setLoadingQueue] = useState(true);
  const [loadingMoreQueue, setLoadingMoreQueue] = useState(false);
  const [loadingCore, setLoadingCore] = useState(false);
  const [loadingSuggestions, setLoadingSuggestions] = useState(false);
  const [loadingActions, setLoadingActions] = useState(false);
  const [analysisPollError, setAnalysisPollError] = useState('');
  const [analysisPollRetry, setAnalysisPollRetry] = useState(0);
  const quick = useQuickTriage(
    quickEnabled ? selectedId : null,
    core?.analysis.status === 'fresh' && !loadingActions ? suggestedAnswersFromActions(actions) : [],
  );
  const [queueError, setQueueError] = useState('');
  const [queueMoreError, setQueueMoreError] = useState('');
  const [coreError, setCoreError] = useState('');
  const [suggestionError, setSuggestionError] = useState('');
  const [actionError, setActionError] = useState('');
  const [busyKey, setBusyKey] = useState('');
  const [relationshipRefreshKey, setRelationshipRefreshKey] = useState(0);
  const ocrSummary = useOcrSummary(selectedId);
  const ocrIndicators = useOcrIndicators(queue.map((item) => item.id));
  const [toast, setToast] = useState<{
    message: string;
    tone?: 'success' | 'error';
    actionLabel?: string;
    onAction?: () => void;
  } | null>(null);
  const [writeConflict, setWriteConflict] = useState<PendingWriteConflict | null>(null);
  const [previewExpanded, setPreviewExpanded] = useState(false);
  const queueButtonRefs = useRef(new Map<number, HTMLButtonElement>());
  const queueRequestId = useRef(0);
  const requestId = useRef(0);
  const saveAndNext = useRef(false);
  const queueViewRef = useRef({ queueLength: queue.length, queueQuery, queueFilter, queueSort });
  queueViewRef.current = { queueLength: queue.length, queueQuery, queueFilter, queueSort };

  const dirty = useMemo(() => Boolean(metadata && baseline && JSON.stringify(metadata) !== JSON.stringify(baseline)), [baseline, metadata]);
  const saving = ['save', 'file_only', 'confirm_and_file', 'resolve-conflict'].includes(busyKey) || quick.unsaved || groupPending;
  const metadataWriteLocked = Boolean(lockedDocumentId === selectedId && selectedId !== null
    || lockedSnapshot || autosave.recoveryLock || autosave.snapshot()?.uncertain);
  useUnsavedWorkspaceWarning(dirty || autosave.unsaved || metadataDraftIds.size > 0 || actionPanelDirty || quick.unsaved || groupPending);
  const pendingActions = actions.filter((action) => !['completed', 'not_an_action', 'dismissed'].includes(action.status));
  const inboxTag = core?.taxonomies.tags.find((item) => item.name.toLowerCase() === 'inbox');
  const isInboxDocument = Boolean(inboxTag && core?.document.tags?.includes(inboxTag.id));
  const selectedQueueItem = queue.find((item) => item.id === selectedId);
  const filteredQueue = useMemo(() => {
    return queue.filter(
      (item) => item.id === pinnedFilteredId || matchesQueueFilter(item, '', queueFilter),
    );
  }, [pinnedFilteredId, queue, queueFilter]);

  const showToast = useCallback((message: string, tone: 'success' | 'error' = 'success') => {
    setToast({ message, tone });
    const duration = getToastDuration(tone);
    if (duration) window.setTimeout(() => setToast(null), duration);
  }, []);

  useEffect(() => {
    const refresh = (event?: Event) => {
      const detail = (event as CustomEvent<{ documentId?: number; error?: string; unpreserved?: boolean; saved?: boolean; updated?: boolean }> | undefined)?.detail;
      if (detail?.error) setRecoveryError(detail.error);
      if (detail?.documentId && detail.unpreserved) unpreservedLocks.current.add(detail.documentId);
      if (detail?.documentId && detail.saved) unpreservedLocks.current.delete(detail.documentId);
      try {
        if (detail?.documentId && detail.updated) {
          expectedDrafts.current.set(detail.documentId, sessionStorage.getItem(metadataDraftKey(detail.documentId)));
        }
        const ids = new Set<number>();
        const archives = new Set<number>();
        for (let index = 0; index < sessionStorage.length; index += 1) {
          const key = sessionStorage.key(index);
          if (key?.startsWith(METADATA_ARCHIVE_PREFIX)) {
            const id = key.slice(METADATA_ARCHIVE_PREFIX.length).split(':')[0];
            if (/^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))) archives.add(Number(id));
          }
          const prefix = key?.startsWith(METADATA_DRAFT_PREFIX) ? METADATA_DRAFT_PREFIX
            : key?.startsWith(METADATA_LOCK_PREFIX) ? METADATA_LOCK_PREFIX : null;
          if (!key || !prefix) continue;
          const id = key.slice(prefix.length);
          if (/^[1-9]\d*$/.test(id) && Number.isSafeInteger(Number(id))) ids.add(Number(id));
        }
        autosaveRef.current?.getRecoveryLocks().forEach((item) => ids.add(item.documentId));
        setMetadataDraftIds(ids);
        setMetadataArchiveIds(archives);
      } catch {
        setDraftStorageError('Draft recovery is unavailable. Restore browser session storage to save; your edits remain here.');
      }
    };
    window.addEventListener(METADATA_RECOVERY_EVENT, refresh);
    autosaveRef.current?.getRecoveryLocks().forEach((item) => preserveRecoveryLock(item.documentId));
    refresh();
    return () => window.removeEventListener(METADATA_RECOVERY_EVENT, refresh);
  }, [preserveRecoveryLock]);

  useEffect(() => {
    if (!metadataConflict) return;
    setAutosaveConflictChoices(Object.fromEntries(metadataConflict.conflicts.map((item) => [item.field, 'paperless'])));
    setAutosaveConflictOpen(true);
  }, [metadataConflict]);

  useEffect(() => {
    setAutosaveIdentifierClass(accountIdentifierClass);
  }, [accountIdentifierClass, setAutosaveIdentifierClass]);

  useEffect(() => {
    if (selectedId == null) return undefined;
    const persist = () => {
      const snapshot = metadataSnapshot();
      if (!snapshot || snapshot.documentId !== selectedId) return;
      if (autosaveRef.current?.getRecoveryLocks().some((item) => item.documentId === selectedId)) return;
      try {
        const pending = snapshot.uncertain || snapshot.pendingUndo
          || JSON.stringify(snapshot.draft) !== JSON.stringify(snapshot.displayedBaseline);
        persistMetadataSnapshot(selectedId, metadataUnsaved || pending ? JSON.stringify(snapshot) : null);
        setMetadataDraftIds((current) => {
          const next = new Set(current);
          if (metadataUnsaved || pending) next.add(selectedId);
          else next.delete(selectedId);
          return next;
        });
        setDraftStorageError('');
      } catch (error) {
        setDraftStorageError(error instanceof Error && error.message.startsWith('The saved metadata draft changed')
          ? error.message : 'Draft recovery is unavailable. Restore browser session storage to save; your edits remain here.');
      }
    };
    persist();
    window.addEventListener('beforeunload', persist);
    return () => window.removeEventListener('beforeunload', persist);
  }, [metadata, metadataSnapshot, metadataStatus, metadataUnsaved, persistMetadataSnapshot, selectedId]);

  const loadQueue = useCallback(async (
    pageCount = 1,
    search = '',
    filter: QueueFilter = 'all',
    sort: QueueSort = 'newest',
  ): Promise<IntakeListItem[]> => {
    const currentRequest = ++queueRequestId.current;
    setLoadingQueue(true);
    setQueueError('');
    try {
      const documents: IntakeListItem[] = [];
      let cursor: string | null = null;
      let total = 0;
      let filterCounts: Record<QueueFilter, number> = {
        all: 0,
        actions: 0,
        missing_type: 0,
      };
      let pagesLoaded = 0;
      do {
        const response = await endpoints.intake.documents({
          pageSize: QUEUE_PAGE_SIZE,
          cursor,
          search,
          filter,
          ...(sort === 'newest' ? {} : { sort }),
        }) as IntakeQueueResponse;
        documents.push(...response.documents);
        total = response.total;
        filterCounts = response.filter_counts;
        cursor = response.next_cursor;
        pagesLoaded += 1;
      } while (cursor && pagesLoaded < pageCount);
      if (queueRequestId.current !== currentRequest) return documents;
      setQueue(documents);
      setQueueTotal(total);
      setQueueFilterCounts(filterCounts);
      setNextQueueCursor(cursor);
      setSelectedId((current) => current ?? documents[0]?.id ?? null);
      setFocusedId((current) => current ?? documents[0]?.id ?? null);
      return documents;
    } catch (error) {
      if (queueRequestId.current === currentRequest) setQueueError(errorMessage(error));
      return [];
    } finally {
      if (queueRequestId.current === currentRequest) setLoadingQueue(false);
    }
  }, []);

  const loadMoreQueue = useCallback(async () => {
    if (!nextQueueCursor || loadingMoreQueue) return;
    setLoadingMoreQueue(true);
    setQueueMoreError('');
    try {
      const response = await endpoints.intake.documents({
        pageSize: QUEUE_PAGE_SIZE,
        cursor: nextQueueCursor,
        search: queueQuery,
        filter: queueFilter,
        ...(queueSort === 'newest' ? {} : { sort: queueSort }),
      }) as IntakeQueueResponse;
      setQueue((current) => {
        const existingIds = new Set(current.map((item) => item.id));
        return [...current, ...response.documents.filter((item) => !existingIds.has(item.id))];
      });
      setQueueTotal(response.total);
      setQueueFilterCounts(response.filter_counts);
      setNextQueueCursor(response.next_cursor);
    } catch (error) {
      setQueueMoreError(errorMessage(error));
    } finally {
      setLoadingMoreQueue(false);
    }
  }, [loadingMoreQueue, nextQueueCursor, queueFilter, queueQuery, queueSort]);

  refreshQueueAfterAutosave.current = () => {
    const id = selectedIdRef.current;
    const previous = queue.find((item) => item.id === id);
    if (id == null) return;
    void loadQueue(Math.max(1, Math.ceil(queue.length / QUEUE_PAGE_SIZE)), queueQuery, queueFilter, queueSort)
      .then((refreshed) => {
        const view = queueViewRef.current;
        if (selectedIdRef.current !== id || view.queueQuery !== queueQuery
          || view.queueFilter !== queueFilter || view.queueSort !== queueSort) return;
        const current = refreshed.find((item) => item.id === id);
        const pin = !current || !matchesQueueFilter(current, '', queueFilter);
        if (!current && previous) setQueue([previous, ...refreshed]);
        setPinnedFilteredId(pin ? id : null);
      });
  };

  const loadDocument = useCallback(async (id: number) => {
    const currentRequest = ++requestId.current;
    const currentSuggestion = ++suggestionGeneration.current;
    selectedSuggestions.current = [];
    setCore(null);
    setLockedSnapshot(null);
    setLockedDocumentId(null);
    setManualRecoveryOpen(false);
    setMetadata(null);
    setAutosaveWarning('');
    setDraftStorageError('');
    setAccountIdentifierClass('service_account');
    setSuggestions([]);
    setDismissedSuggestions([]);
    setUndoDismissal([]);
    setDismissalBusy(false);
    setCheckingMl(false);
    setSuggestionsCached(false);
    setSuggestionsAvailable(false);
    setSuggestionsStale(false);
    setSuggestionSources({});
    setActions([]);
    setCoreError('');
    setSuggestionError('');
    setActionError('');
    setAnalysisPollError('');
    setLoadingCore(true);
    setLoadingSuggestions(true);
    setLoadingActions(true);

    const coreRequest = endpoints.intake.documentCore(id)
      .then((response) => {
        if (requestId.current !== currentRequest) return;
        const nextCore = response as IntakeCore;
        const nextMetadata = initialMetadata(nextCore);
        const accountIdentifierField = nextCore.document.review_fields?.find(
          (field) => field.field_key === 'account_identifier',
        );
        setCore(nextCore);
        const identifierClass = accountIdentifierField?.identifier_class || 'service_account';
        setAccountIdentifierClass(identifierClass);
        const memoryLock = autosaveRef.current?.getRecoveryLocks().find((item) => item.documentId === id);
        if (memoryLock) {
          setLockedDocumentId(id);
          preserveRecoveryLock(id);
          setLockedSnapshot(memoryLock.snapshot);
          setAccountIdentifierClass(memoryLock.snapshot.identifierClass);
          return;
        }
        const locked = sessionStorage.getItem(metadataLockKey(id));
        if (locked !== null) {
          setLockedDocumentId(id);
          const entries: unknown = JSON.parse(locked);
          if (!Array.isArray(entries) || !entries.length || entries[0]?.documentId !== id || !entries[0]?.snapshot) {
            throw new Error('Saved recovery evidence is invalid. No changes were made.');
          }
          const snapshot = entries[0].snapshot as MetadataAutosaveSnapshot;
          setLockedSnapshot(snapshot);
          setAccountIdentifierClass(snapshot.identifierClass);
          return;
        }
        const stored = sessionStorage.getItem(metadataDraftKey(id));
        expectedDrafts.current.set(id, stored);
        if (stored) {
          const snapshot = JSON.parse(stored) as MetadataAutosaveSnapshot;
          restoreMetadata(nextCore, snapshot);
          setAccountIdentifierClass(snapshot.identifierClass);
        } else {
          initializeMetadata(nextCore, nextMetadata, initialMetadata(nextCore, true), identifierClass);
        }
      })
      .catch((error) => {
        if (requestId.current === currentRequest) setCoreError(errorMessage(error));
      })
      .finally(() => {
        if (requestId.current === currentRequest) setLoadingCore(false);
      });
    const suggestionsRequest = endpoints.intake.documentSuggestions(id)
      .then((response) => {
        if (requestId.current !== currentRequest || suggestionGeneration.current !== currentSuggestion) return;
        const result = response as {
          suggestions: Suggestion[];
          dismissed_suggestions: string[];
          suggestion_sources: Record<string, { available: boolean; error?: string | null; stale?: boolean }>;
          cached: boolean;
          has_snapshot: boolean;
          stale: boolean;
        };
        setSuggestions(result.suggestions);
        setDismissedSuggestions(result.dismissed_suggestions || []);
        setSuggestionSources(result.suggestion_sources);
        setSuggestionsCached(result.cached);
        setSuggestionsAvailable(result.has_snapshot);
        setSuggestionsStale(result.stale);
        setLoadingSuggestions(false);
        if (result.suggestion_sources.paperless_ml?.available
          && result.suggestion_sources.paperless_ml.stale === false) return;
        setCheckingMl(true);
        void endpoints.intake.documentSuggestions(id, true, 'ml', true).then((updated) => {
          if (requestId.current !== currentRequest || suggestionGeneration.current !== currentSuggestion) return;
          const next = updated as typeof result;
          setSuggestions(next.suggestions);
          setSuggestionSources(next.suggestion_sources);
          setSuggestionsCached(next.cached);
          setSuggestionsAvailable(next.has_snapshot);
          setSuggestionsStale(next.stale);
        }).catch((error: unknown) => {
          if (requestId.current === currentRequest && suggestionGeneration.current === currentSuggestion) {
            setSuggestionError(`Paperless ML check failed: ${errorMessage(error)}`);
          }
        }).finally(() => {
          if (requestId.current === currentRequest && suggestionGeneration.current === currentSuggestion) setCheckingMl(false);
        });
      })
      .catch((error) => {
        if (requestId.current === currentRequest && suggestionGeneration.current === currentSuggestion) setSuggestionError(errorMessage(error));
      })
      .finally(() => {
        if (requestId.current === currentRequest && suggestionGeneration.current === currentSuggestion) setLoadingSuggestions(false);
      });
    const actionsRequest = endpoints.intake.documentActions(id)
      .then((response) => {
        if (requestId.current !== currentRequest) return;
        const result = response as { actions: IntakeAction[] };
        setActions(result.actions);
        setSelectedActionId((current) => (
          current && result.actions.some((action) => action.id === current)
            ? current
            : result.actions[0]?.id ?? null
        ));
      })
      .catch((error) => {
        if (requestId.current === currentRequest) setActionError(errorMessage(error));
      })
      .finally(() => {
        if (requestId.current === currentRequest) setLoadingActions(false);
      });
    await Promise.all([coreRequest, suggestionsRequest, actionsRequest]);
  }, [initializeMetadata, preserveRecoveryLock, restoreMetadata, setMetadata]);

  useEffect(() => {
    const timeout = window.setTimeout(
      () => void loadQueue(1, queueQuery, queueFilter, queueSort),
      queueQuery.trim() ? 250 : 0,
    );
    return () => window.clearTimeout(timeout);
  }, [loadQueue, queueFilter, queueQuery, queueSort]);
  useEffect(() => {
    if (selectedId != null) void loadDocument(selectedId);
  }, [loadDocument, selectedId]);
  useEffect(() => {
    if (!core || core.analysis.status !== 'reanalyzing' || analysisPollError) return undefined;
    const documentId = core.document.id;
    let active = true;
    const timeout = window.setTimeout(() => {
      void Promise.all([
        endpoints.intake.documentCore(documentId),
        endpoints.intake.documentActions(documentId),
      ]).then(([coreResponse, actionsResponse]) => {
        if (!active || selectedIdRef.current !== documentId) return;
        const analysis = (coreResponse as IntakeCore).analysis;
        // The metadata draft still belongs to the revision loaded by the editor.
        setCore((current) => current && current.document.id === documentId
          ? { ...current, analysis }
          : current);
        setActions((actionsResponse as { actions: IntakeAction[] }).actions);
      }).catch((error: unknown) => {
        if (active && selectedIdRef.current === documentId) setAnalysisPollError(errorMessage(error));
      });
    }, 1500);
    return () => { active = false; window.clearTimeout(timeout); };
  }, [analysisPollError, analysisPollRetry, core, selectedId]);
  useEffect(() => {
    if (!previewExpanded) return undefined;
    const previousOverflow = document.body.style.overflow;
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPreviewExpanded(false);
    };
    document.body.style.overflow = 'hidden';
    document.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      document.removeEventListener('keydown', closeOnEscape);
    };
  }, [previewExpanded]);

  const updateUrl = (document: number | null, nextTab = tab) => {
    const nextParams = new URLSearchParams(searchParams);
    if (document !== selectedId) nextParams.delete('from');
    if (document == null) nextParams.delete('document');
    else nextParams.set('document', String(document));
    if (nextTab === 'metadata') nextParams.delete('tab');
    else nextParams.set('tab', nextTab);
    setSearchParams(nextParams, { replace: true });
  };

  useEffect(() => {
    try { setGroupPending(selectedId != null && Boolean(sessionStorage.getItem(`owl:quick-triage-group:${selectedId}`))); }
    catch { setGroupPending(false); }
  }, [selectedId]);

  const groupAdded = useCallback((documentId: number, tagId: number, name: string) => {
    if (selectedIdRef.current !== documentId) return;
    addSavedTag(documentId, tagId);
    setCore((current) => current && current.document.id === documentId ? {
      ...current,
      document: { ...current.document, tags: [...new Set([...(current.document.tags ?? []), tagId])] },
      taxonomies: { ...current.taxonomies, tags: current.taxonomies.tags.some((tag) => tag.id === tagId)
        ? current.taxonomies.tags : [...current.taxonomies.tags, { id: tagId, name }] },
    } : current);
  }, [addSavedTag]);

  const chooseTab = (next: ReviewTab) => {
    if (groupPending && next !== 'quick' && next !== tab) {
      showToast('Check the pending group change before switching tabs.', 'error');
      return;
    }
    if (actionPanelDirty && next !== tab) {
      showToast('Save or discard action edits before switching tabs.', 'error');
      return;
    }
    if ((autosave.unsaved || metadataWriteLocked) && next !== tab && ['quick', 'actions', 'related', 'notes'].includes(next)) {
      showToast('Resolve the metadata save before making other changes to this document.', 'error');
      return;
    }
    if (next === 'quick') setQuickEnabled(true);
    if (next !== 'quick') previousTab.current = next;
    setTab(next);
    updateUrl(selectedId, next);
  };

  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey
        || !(target instanceof HTMLElement) || target.isContentEditable
        || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
        || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      if (event.key.toLowerCase() === 'q' && selectedId != null) {
        event.preventDefault();
        chooseTab(tab === 'quick' ? previousTab.current : 'quick');
      } else if (tab === 'quick' && quick.loaded && /^[1-6]$/.test(event.key)) {
        event.preventDefault();
        const answer = quickMoneyAnswers[Number(event.key) - 1];
        quick.changeAnswers((values) => toggleQuickAnswer(values, answer));
      }
    };
    document.addEventListener('keydown', handleShortcut);
    return () => document.removeEventListener('keydown', handleShortcut);
  });

  const openOcrFocus = () => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('inspect', 'ocr');
    nextParams.set('tab', 'ocr');
    setTab('ocr');
    setSearchParams(nextParams, { replace: true });
  };

  const closeOcrFocus = () => {
    const nextParams = new URLSearchParams(searchParams);
    nextParams.delete('inspect');
    nextParams.set('tab', 'ocr');
    setTab('ocr');
    setSearchParams(nextParams, { replace: true });
  };

  const activateDocument = (id: number) => {
    setPaymentFocus(null);
    setPinnedFilteredId(null);
    setSelectedId(id);
    setFocusedId(id);
    updateUrl(id);
  };

  const selectDocument = (id: number) => {
    if (saving) return;
    if (actionPanelDirty) {
      showToast('Save or discard action edits before opening another document.', 'error');
      return;
    }
    if (selectedId !== null && unpreservedLocks.current.has(selectedId)) {
      preserveRecoveryLock(selectedId);
      if (unpreservedLocks.current.has(selectedId)) {
        showToast('Recovery evidence could not be preserved. Restore browser storage before moving to another document.', 'error');
        return;
      }
    }
    if (!autosave.recoveryLock && !lockedSnapshot && autosave.unsaved) {
      const snapshot = metadataSnapshot();
      if (!snapshot || snapshot.documentId !== selectedId) {
        showToast('The metadata draft could not be preserved. Stay on this document and retry.', 'error');
        return;
      }
      try {
        const serialized = JSON.stringify(snapshot);
        persistMetadataSnapshot(snapshot.documentId, serialized);
        setMetadataDraftIds((current) => new Set(current).add(snapshot.documentId));
      } catch {
        showToast('The metadata draft could not be preserved. Restore browser session storage before moving to another document.', 'error');
        return;
      }
    } else if (!autosave.recoveryLock && !lockedSnapshot && dirty && !window.confirm('Discard unsaved metadata changes and open another document?')) return;
    activateDocument(id);
  };

  const downloadMetadataRecovery = () => {
    if (selectedId === null) return;
    let url: string | undefined;
    try {
      const evidence: Record<string, string | null> = {};
      for (let index = 0; index < sessionStorage.length; index += 1) {
        const key = sessionStorage.key(index);
        if (key === metadataDraftKey(selectedId) || key === metadataLockKey(selectedId)
          || key?.startsWith(`${METADATA_ARCHIVE_PREFIX}${selectedId}:`)) {
          evidence[key] = sessionStorage.getItem(key);
        }
      }
      const snapshot = metadataSnapshot() ?? lockedSnapshot;
      const blob = new Blob([JSON.stringify({
        documentId: selectedId, exportedAt: new Date().toISOString(), snapshot, evidence,
        warning: 'Sensitive metadata. An unknown save is not successful; a Paperless read does not prove prior writes have finished.',
      }, null, 2)], { type: 'application/json' });
      url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = `owl-metadata-recovery-${selectedId}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      const downloadUrl = url;
      window.setTimeout(() => URL.revokeObjectURL(downloadUrl), 60_000);
    } catch {
      if (url) URL.revokeObjectURL(url);
      setRecoveryError('Recovery evidence could not be exported. Keep this tab open and preserve its drafts before continuing.');
    }
  };

  const reloadCurrentDocument = async () => {
    if (!core) return;
    if (autosave.unsaved || metadataWriteLocked) {
      showToast('Resolve the pending metadata save before reloading.', 'error');
      return;
    }
    if (actionPanelDirty) {
      showToast('Save or discard action edits before reloading.', 'error');
      return;
    }
    if (dirty && !window.confirm('Reload this document and discard your unsaved changes?')) return;
    const documentId = core.document.id;
    setToast(null);
    setBusyKey('reload-document');
    try {
      await loadDocument(documentId);
    } finally {
      setBusyKey('');
    }
  };

  const deferDocument = async () => {
    if (!core) return;
    const currentIndex = filteredQueue.findIndex((item) => item.id === core.document.id);
    const nextDocument = filteredQueue[currentIndex + 1] || filteredQueue[currentIndex - 1];
    setPinnedFilteredId(null);
    if (nextDocument) activateDocument(nextDocument.id);
    else {
      setBusyKey('defer');
      try {
        await loadDocument(core.document.id);
      } finally {
        setBusyKey('');
      }
    }
    showToast('Document kept in Inbox.');
  };

  const moveQueueFocus = (direction: -1 | 1) => {
    if (!filteredQueue.length) return;
    const currentIndex = Math.max(0, filteredQueue.findIndex((item) => item.id === focusedId));
    const nextIndex = Math.min(filteredQueue.length - 1, Math.max(0, currentIndex + direction));
    const nextId = filteredQueue[nextIndex].id;
    setFocusedId(nextId);
    queueButtonRefs.current.get(nextId)?.focus();
  };

  const createTaxonomy = async (kind: TaxonomyKind, name: string) => {
    try {
      const response = await endpoints.intake.createTaxonomy(kind, name) as { value: TaxonomyValue };
      const key = kind === 'tag' ? 'tags' : `${kind}s` as keyof IntakeCore['taxonomies'];
      setCore((current) => current ? {
        ...current,
        taxonomies: { ...current.taxonomies, [key]: [...current.taxonomies[key], response.value] },
      } : current);
      setMetadata((current) => current ? {
        ...current,
        [kind === 'tag' ? 'tags' : kind]: kind === 'tag'
          ? [...current.tags, String(response.value.id)]
          : String(response.value.id),
      } : current);
      showToast(`${response.value.name} created.`);
    } catch (error) {
      showToast(errorMessage(error), 'error');
      throw error;
    }
  };

  const applySuggestion = async (suggestion: Suggestion) => {
    if (!metadata) return;
    if (suggestion.create && suggestion.id == null) {
      const kind = suggestion.field === 'tags' ? 'tag' : suggestion.field as TaxonomyKind;
      setBusyKey(`suggestion-${suggestion.field}-${suggestion.name}`);
      try {
        await createTaxonomy(kind, suggestion.name);
      } finally {
        setBusyKey('');
      }
      return;
    }
    selectedSuggestions.current = trackSuggestionSelection(selectedSuggestions.current, suggestion);
    setMetadata(applyMetadataSuggestion(metadata, suggestion));
  };

  const leaveDeletedDocument = async (documentId: number) => {
    showToast('Document moved to the Paperless trash.', 'success');
    const index = queue.findIndex((item) => item.id === documentId);
    const neighbour = queue[index + 1] || queue[index - 1];
    setPinnedFilteredId(null);
    const refreshed = (await loadQueue(
      Math.max(1, Math.ceil(queue.length / QUEUE_PAGE_SIZE)), queueQuery, queueFilter, queueSort,
    )).filter((item) => item.id !== documentId);
    const next = refreshed.find((item) => item.id === neighbour?.id) || refreshed[0];
    if (next) activateDocument(next.id);
    else {
      setSelectedId(null);
      updateUrl(null);
      setCore(null);
    }
  };

  const performSave = async (payload: IntakeSavePayload, advance = false) => {
    if (!core) return;
    const currentIndex = queue.findIndex((item) => item.id === core.document.id);
    const nextDocument = queue[currentIndex + 1] || queue[currentIndex - 1];
    const visibleIndex = filteredQueue.findIndex((item) => item.id === core.document.id);
    const nextVisible = visibleIndex >= 0 ? filteredQueue[visibleIndex + 1] : undefined;
    try {
      const response = await endpoints.intake.saveDocument(
        core.document.id,
        { ...payload, ...(selectedSuggestions.current.length ? { suggestion_selections: selectedSuggestions.current } : {}) },
      ) as { filed: boolean; warnings?: Array<{ message: string }> };
      selectedSuggestions.current = [];
      setWriteConflict(null);
      showToast(
        response.warnings?.length
          ? `${response.filed ? 'Document filed' : 'Changes saved'}. ${response.warnings.map((warning) => warning.message).join(' ')}`
          : response.filed ? 'Document filed.' : 'Changes saved.',
        response.warnings?.length ? 'error' : 'success',
      );
      const refreshedQueue = await loadQueue(
        Math.max(1, Math.ceil(queue.length / QUEUE_PAGE_SIZE)) + (advance && !nextVisible && nextQueueCursor ? 1 : 0),
        queueQuery,
        queueFilter,
        queueSort,
      );
      const matchingQueue = refreshedQueue;
      if (response.filed) {
        setPinnedFilteredId(null);
        const nextMatching = matchingQueue.find((item) => item.id !== core.document.id)
          || (nextDocument && refreshedQueue.find((item) => item.id === nextDocument.id));
        if (nextMatching) activateDocument(nextMatching.id);
        else {
          setSelectedId(null);
          updateUrl(null);
          setCore(null);
        }
      } else if (advance && (nextVisible || nextQueueCursor)) {
        const refreshedIndex = refreshedQueue.findIndex((item) => item.id === core.document.id);
        const target = nextVisible
          ? refreshedQueue.find((item) => item.id === nextVisible.id)
          : refreshedIndex >= 0 ? refreshedQueue[refreshedIndex + 1] : undefined;
        if (target) {
          activateDocument(target.id);
        } else {
          await loadDocument(core.document.id);
          showToast('Changes saved, but the next document is unavailable. Refresh the queue and try again.', 'error');
        }
      } else {
        const refreshedCurrent = refreshedQueue.find((item) => item.id === core.document.id);
        const shouldPinCurrent = !refreshedCurrent
          || !matchesQueueFilter(refreshedCurrent, '', queueFilter);
        if (shouldPinCurrent && !refreshedCurrent && selectedQueueItem) {
          setQueue([selectedQueueItem, ...refreshedQueue]);
        }
        setPinnedFilteredId(shouldPinCurrent ? core.document.id : null);
        await loadDocument(core.document.id);
      }
    } catch (error) {
      const conflict = sourceConflictDetails(error);
      if (conflict) {
        setWriteConflict({
          details: conflict,
          payload,
          choices: Object.fromEntries(
            conflict.conflicts.map((item) => [item.field, 'paperless' as const]),
          ),
        });
      } else {
        showToast(errorMessage(error), 'error');
      }
    }
  };

  const save = async (disposition: Disposition, advance = false) => {
    if (!core || !metadata || !baseline || autosave.unsaved || metadataWriteLocked) return;
    saveAndNext.current = advance;
    setBusyKey(disposition);
    try {
      const displayed = autosave.snapshot()?.displayedBaseline;
      const metadataToSave = disposition === 'save' || !displayed ? metadata : {
        ...metadata,
        customFields: Object.fromEntries(Object.entries(metadata.customFields).map(([id, value]) => {
          const field = core.document.review_fields?.find((item) => String(item.field) === id);
          return [id, field?.recovered_from_document && value === displayed.customFields[id]
            ? baseline.customFields[id] ?? '' : value];
        })),
      };
      const patches = sparseMetadataPatch(metadataToSave, baseline, core, accountIdentifierClass);
      await performSave({
        expected_modified: Object.keys(patches.metadata).length === 0
          ? autosave.lastSavedModified ?? core.document.modified
          : autosave.expectedModified ?? core.document.modified,
        ...patches,
        disposition,
        action_versions: disposition === 'confirm_and_file'
          ? Object.fromEntries(pendingActions.map((action) => [action.id, action.version]))
          : {},
        initiated_by: 'owl-intake-review',
      }, advance);
    } catch (error) {
      showToast(errorMessage(error), 'error');
    } finally {
      setBusyKey('');
    }
  };

  const resolveWriteConflict = async () => {
    if (!writeConflict) return;
    setBusyKey('resolve-conflict');
    let metadataPatch = writeConflict.payload.metadata;
    let basePatch = writeConflict.payload.base_metadata;
    for (const conflict of writeConflict.details.conflicts) {
      if (writeConflict.choices[conflict.field] === 'paperless') {
        metadataPatch = omitConflictField(metadataPatch, conflict.field);
        basePatch = omitConflictField(basePatch, conflict.field);
      }
    }
    try {
      await performSave({
        ...writeConflict.payload,
        expected_modified: writeConflict.details.current_modified,
        metadata: metadataPatch,
        base_metadata: basePatch,
      }, saveAndNext.current);
    } finally {
      setBusyKey('');
    }
  };

  const updateAction = async (action: DocumentAction, draft: DocumentActionDraft) => {
    setBusyKey(`action-${action.id}`);
    try {
      const updated = await endpoints.actionQueue.updateAction(String(action.id), {
        version: action.version,
        ...documentActionMutation(draft, action),
      }) as IntakeAction;
      setActions((current) => current.map((item) => item.id === updated.id ? updated : item));
      showToast('Action saved.');
      return updated;
    } catch (error) {
      showToast(errorMessage(error), 'error');
      throw error;
    } finally {
      setBusyKey('');
    }
  };

  const confirmAction = async (action: DocumentAction, draft: DocumentActionDraft, markDone: boolean) => {
    if (typeof action.version !== 'number') throw new Error('Action version is unavailable. Reload before confirming.');
    setBusyKey(`action-${action.id}`);
    try {
      const updated = await endpoints.actionQueue.updateAction(String(action.id), {
        version: action.version,
        ...documentActionMutation(draft, action),
        confirm_action: true,
        ...(markDone ? { status: 'completed' } : {}),
      }) as IntakeAction;
      setActions((current) => current.map((item) => item.id === updated.id ? updated : item));
      showToast(updated.confirmation_warning || (markDone ? 'Action confirmed and marked done.' : 'Action confirmed.'),
        updated.confirmation_warning ? 'error' : undefined);
      return updated;
    } catch (error) {
      showToast(errorMessage(error), 'error');
      throw error;
    } finally {
      setBusyKey('');
    }
  };

  const actionUpdated = (updated: DocumentAction) => {
    if (typeof updated.document_id !== 'number' || typeof updated.action_type !== 'string'
      || typeof updated.title !== 'string' || typeof updated.status !== 'string'
      || typeof updated.version !== 'number' || !updated.origin) {
      throw new Error('Updated action response is incomplete. Reload actions before continuing.');
    }
    const action: IntakeAction = {
      ...updated,
      document_id: updated.document_id,
      action_type: updated.action_type,
      title: updated.title,
      status: updated.status,
      version: updated.version,
      origin: updated.origin,
    };
    setActions((current) => current.map((item) => item.id === action.id ? action : item));
  };

  const updateActionStatus = async (
    action: DocumentAction,
    status: DocumentActionStatus,
    snoozedUntil?: string,
  ) => {
    setBusyKey(`action-${action.id}`);
    try {
      const updated = await endpoints.actionQueue.updateAction(String(action.id), {
        version: action.version,
        status,
        ...(snoozedUntil ? { snoozed_until: snoozedUntil } : {}),
      }) as IntakeAction;
      setActions((current) => current.map((item) => item.id === updated.id ? updated : item));
      showToast(status === 'completed' ? 'Action marked done.' : status === 'pending' ? 'Action restored.' : 'Action updated.');
    } catch (error) {
      showToast(errorMessage(error), 'error');
    } finally {
      setBusyKey('');
    }
  };

  const addAction = async (draft: DocumentActionDraft) => {
    if (!core) return;
    setBusyKey('new-action');
    try {
      const created = await endpoints.intake.createAction(core.document.id, {
        ...documentActionMutation(draft),
      }) as IntakeAction;
      setActions((current) => [...current, created]);
      setSelectedActionId(created.id);
      showToast('Action added.');
    } finally {
      setBusyKey('');
    }
  };

  const refreshAnalysis = async (check: MetadataCheck = 'both') => {
    if (!core) return;
    const currentRequest = requestId.current;
    ++suggestionGeneration.current;
    setCheckingMl(false);
    if (check === 'paperless' || check === 'ml' || check === 'ai') {
      setLoadingSuggestions(true);
      setSuggestionError('');
      try {
        const response = await (check === 'paperless'
          ? endpoints.intake.documentSuggestions(core.document.id, true)
          : endpoints.intake.documentSuggestions(core.document.id, true, check)) as {
          suggestions: Suggestion[];
          suggestion_sources: Record<string, { available: boolean; error?: string | null }>;
          cached: boolean;
          has_snapshot: boolean;
          stale: boolean;
        };
        if (requestId.current !== currentRequest) return;
        setSuggestions(response.suggestions);
        setSuggestionSources(response.suggestion_sources);
        setSuggestionsCached(response.cached);
        setSuggestionsAvailable(response.has_snapshot);
        setSuggestionsStale(response.stale);
      } catch (error) {
        if (requestId.current === currentRequest) setSuggestionError(errorMessage(error));
      } finally {
        if (requestId.current === currentRequest) setLoadingSuggestions(false);
      }
      return;
    }
    if (actionPanelDirty) {
      showToast('Save or discard action edits before refreshing analysis.', 'error');
      return;
    }
    if (dirty || autosave.unsaved || metadataWriteLocked) {
      showToast('Save or discard metadata changes before refreshing analysis.', 'error');
      return;
    }
    setBusyKey('refresh');
    try {
      const response = await endpoints.intake.refresh(core.document.id, core.document.modified, check === 'both') as {
        core: IntakeCore;
        actions: { actions: IntakeAction[] };
        suggestions?: Suggestion[];
        suggestion_sources?: Record<string, { available: boolean; error?: string | null }>;
      };

      const currentQueueView = queueViewRef.current;
      void loadQueue(
        Math.max(1, Math.ceil(currentQueueView.queueLength / QUEUE_PAGE_SIZE)),
        currentQueueView.queueQuery,
        currentQueueView.queueFilter,
        currentQueueView.queueSort,
      );
      if (requestId.current !== currentRequest) return;
      setCore(response.core);
      const refreshedMetadata = initialMetadata(response.core);
      autosave.initialize(response.core, refreshedMetadata, initialMetadata(response.core, true), accountIdentifierClass);
      setActions(response.actions.actions);
      setSelectedActionId((current) => (
        current && response.actions.actions.some((action) => action.id === current)
          ? current
          : response.actions.actions[0]?.id ?? null
      ));
      if (response.suggestions && response.suggestion_sources) {
        setSuggestions(response.suggestions);
        setSuggestionSources(response.suggestion_sources);
        setSuggestionsCached(false);
        setSuggestionsAvailable(true);
        setSuggestionsStale(false);
        setSuggestionError('');
      } else if (suggestionsAvailable && response.core.document.modified !== core.document.modified) {
        setSuggestionsCached(true);
        setSuggestionsStale(true);
      }
      ocrSummary.reload();
      setRelationshipRefreshKey((current) => current + 1);
      showToast(check === 'both' ? 'Metadata, suggestions, actions, and relationships refreshed.' : 'OWL analysis refreshed.');
    } catch (error) {
      showToast(errorMessage(error), 'error');
    } finally {
      setBusyKey('');
    }
  };

  const changeSuggestionDismissals = async (keys: string[], undo = false) => {
    if (!core || !keys.length) return;
    const currentRequest = requestId.current;
    setDismissalBusy(true);
    try {
      const result = await endpoints.intake.changeSuggestionDismissals(
        core.document.id, undo ? { remove: keys } : { add: keys },
      );
      if (requestId.current !== currentRequest) return;
      setDismissedSuggestions(result.dismissed_suggestions);
      setUndoDismissal(undo ? [] : result.added_suggestions);
    } catch (error) {
      if (requestId.current === currentRequest) showToast(`Could not update suggestion dismissals: ${errorMessage(error)}`, 'error');
    } finally {
      if (requestId.current === currentRequest) setDismissalBusy(false);
    }
  };

  const previewUrl = selectedId
    ? `${core?.preview_url || `/api/statements/documents/${selectedId}/preview`}#page=1&view=FitH`
    : '';
  const title = metadata?.title || core?.document.title || selectedQueueItem?.title || 'Loading document…';
  const analysisLabel = core?.analysis.status === 'fresh'
    ? 'Fresh'
    : core?.analysis.status === 'stale'
      ? 'Stale'
      : core?.analysis.status === 'reanalyzing'
        ? 'Reanalyzing'
        : core?.analysis.status === 'failed'
          ? 'Analysis failed'
          : 'Not analyzed';
  const analysisDetail = core?.analysis.status === 'fresh'
    ? `Evaluated ${formatDate(core.analysis.evaluated_at)}`
    : core?.analysis.status === 'reanalyzing'
      ? 'Metadata changed; a targeted update is queued.'
      : core?.analysis.status === 'failed'
        ? 'The last targeted update failed. Editing remains available.'
        : core?.analysis.status === 'stale'
          ? 'Source inputs changed after the last evaluation.'
          : 'No prior action analysis is available.';
  const analysisProvenance = core
    ? `${core.analysis.analyzer_version} · ${
      core.analysis.evaluated_source_fingerprint
        ? `source ${core.analysis.evaluated_source_fingerprint.slice(0, 12)}`
        : 'no evaluated source'
    }`
    : '';
  const detailsReady = Boolean(core && metadata && core.document.id === selectedId && !loadingCore && !coreError);
  const missingDetails = detailsReady && metadata
    ? [!metadata.correspondent ? 'correspondent' : '', !metadata.created ? 'document date' : ''].filter(Boolean)
    : [];
  const unappliedSuggestions = detailsReady && core && metadata
    ? suggestions.filter((item) => isUnappliedSuggestion(item, core, metadata, dismissedSuggestions)).length
    : 0;
  const suggestionsStatus = loadingSuggestions || checkingMl ? 'suggestions checking'
    : suggestionError || !suggestionsAvailable ? 'suggestions unavailable'
      : suggestionsStale ? 'suggestions may be stale' : '';
  const detailsStatus = [
    ...(coreError ? ['metadata unavailable'] : !detailsReady ? ['metadata loading'] : []),
    ...(missingDetails.length ? [`missing ${missingDetails.join(' and ')}`] : []),
    ...(unappliedSuggestions ? [`${unappliedSuggestions} metadata ${unappliedSuggestions === 1 ? 'suggestion' : 'suggestions'}`] : []),
    ...(suggestionsStatus ? [suggestionsStatus] : []),
  ].join(', ');

  return (
    <DocumentWorkspaceFrame
      collapsed={ocrFocus}
      className={`intake-review-page${ocrFocus ? ' ocr-focus-mode' : ''}`}
      railClassName="intake-queue"
      mainClassName="intake-workspace"
      rail={(
        <>
        <div className="intake-queue-header">
          <div>
            <span className="intake-eyebrow">Paperless inbox</span>
            <h1>Inbox Review</h1>
            <p>{queueTotal} {queueQuery.trim() || queueFilter !== 'all' ? 'matching documents' : 'awaiting review'}</p>
          </div>
          <Button
            size="sm"
            aria-label="Reload queue"
            disabled={loadingQueue}
            onClick={() => void loadQueue(
              Math.max(1, Math.ceil(queue.length / QUEUE_PAGE_SIZE)),
              queueQuery,
              queueFilter,
              queueSort,
            )}
          ><RefreshCw size={15} /></Button>
        </div>
        {metadataDraftIds.size ? (
          <p role="status">{metadataDraftIds.size} {metadataDraftIds.size === 1 ? 'document has' : 'documents have'} a metadata draft needing attention in this tab.</p>
        ) : null}
        <div className="intake-queue-tools">
          <WorkspaceQueueControls
            search={{
              value: queueQuery,
              placeholder: 'Search documents…',
              ariaLabel: 'Search intake documents',
              onChange: (value) => {
                setPinnedFilteredId(null);
                setQueueQuery(value);
              },
            }}
            primary={{
              value: queueFilter,
              ariaLabel: 'Inbox view',
              options: [
                { value: 'all', label: 'All documents', count: queueFilterCounts.all },
                { value: 'actions', label: 'Action needed', count: queueFilterCounts.actions },
                { value: 'missing_type', label: 'Missing type', count: queueFilterCounts.missing_type },
              ],
              onChange: (value) => {
                setPinnedFilteredId(null);
                setQueueFilter(value as QueueFilter);
              },
            }}
            sort={{
              value: queueSort,
              options: [
                { value: 'newest', label: 'Newest added first' },
                { value: 'oldest', label: 'Oldest added first' },
                { value: 'document_date', label: 'Newest document date' },
                { value: 'title', label: 'Title A–Z' },
              ],
              onChange: (value) => setQueueSort(value as QueueSort),
            }}
          />
        </div>
        {ocrIndicators.error ? <p role="status">OCR indicators are unavailable. <button type="button" className="btn" onClick={ocrIndicators.retry}>Retry OCR indicators</button></p> : null}
        {loadingQueue ? <SkeletonLoader variant="default" /> : queueError ? (
          <ErrorState message={`Inbox unavailable: ${queueError}`} onRetry={() => void loadQueue(1, queueQuery, queueFilter, queueSort)} />
        ) : queue.length === 0 ? (
          <EmptyState title="Inbox is clear" desc="No documents match the configured intake tags." />
        ) : filteredQueue.length === 0 ? (
          <EmptyState title="No matching documents" desc="Try another search or filter." />
        ) : (
          <div
            className="intake-queue-list"
            onKeyDown={(event) => {
              if (event.key === 'ArrowDown') { event.preventDefault(); moveQueueFocus(1); }
              else if (event.key === 'ArrowUp') { event.preventDefault(); moveQueueFocus(-1); }
              else if (
                event.key === 'Enter'
                && focusedId != null
                && (event.target as HTMLElement).classList.contains('intake-queue-item')
              ) { event.preventDefault(); selectDocument(focusedId); }
            }}
          >
            {filteredQueue.map((item) => (
              <button
                key={item.id}
                ref={(node) => {
                  if (node) queueButtonRefs.current.set(item.id, node);
                  else queueButtonRefs.current.delete(item.id);
                }}
                type="button"
                disabled={saving}
                className={`intake-queue-item${item.id === selectedId ? ' active' : ''}`}
                aria-current={item.id === selectedId ? 'true' : undefined}
                onFocus={() => setFocusedId(item.id)}
                onClick={() => selectDocument(item.id)}
              >
                <img src={item.thumbnail_url} alt="" loading="lazy" />
                <span className="intake-queue-copy">
                  <strong>{item.title}</strong>
                  <span>{item.correspondent_name || 'Correspondent not set'}</span>
                  <span>{formatDate(item.created)} · {item.document_type_name || 'Document type not set'}</span>
                  {item.pending_action_count ? <em><CircleAlert size={13} /> Action needed · {item.pending_action_count}</em> : null}
                  {ocrIndicators.attention.has(item.id) ? <em><CircleAlert size={13} aria-hidden="true" /> OCR needs review</em> : null}
                  {metadataDraftIds.has(item.id) ? <em><CircleAlert size={13} aria-hidden="true" /> Metadata draft needs attention</em> : null}
                </span>
                <ChevronRight size={17} aria-hidden="true" />
              </button>
            ))}
            {nextQueueCursor ? (
              <div className="intake-queue-more">
                {queueMoreError ? (
                  <span role="alert">Could not load more documents: {queueMoreError}</span>
                ) : null}
                <Button
                  size="sm"
                  disabled={loadingMoreQueue}
                  onClick={() => void loadMoreQueue()}
                >
                  {loadingMoreQueue ? <RefreshCw className="intake-spin" size={14} /> : null}
                  {loadingMoreQueue ? 'Loading…' : `Load more (${queue.length} of ${queueTotal} loaded)`}
                </Button>
              </div>
            ) : null}
          </div>
        )}
        </>
      )}
    >
        {ocrFocus && selectedId ? (
          <OcrFocusInspector documentId={selectedId} contextLabel="Inbox review" onReturn={closeOcrFocus} />
        ) : !selectedId ? (
          <EmptyState title="Select a document" desc="Choose an Inbox document to review its metadata, actions, and OCR." />
        ) : (
          <>
            <DocumentWorkspaceDocumentView
              document={{
                id: selectedId,
                title,
                date: metadata ? formatDate(metadata.created) : 'Loading…',
                correspondent: core && metadata ? optionName(core.taxonomies.correspondents, metadata.correspondent) : 'Loading…',
                documentType: core && metadata ? optionName(core.taxonomies.document_types, metadata.document_type) : 'Loading…',
              }}
              activeTab={tab}
              showCounts
              onDeleted={() => leaveDeletedDocument(selectedId)}
              deleteBlocked={!core || loadingCore || Boolean(coreError) || dirty || autosave.unsaved || metadataWriteLocked || actionPanelDirty || quick.unsaved || groupPending}
              seriesRevision={`${core?.document.modified ?? ''}:${relationshipRefreshKey}`}
              countActions={loadingActions || actionError ? undefined : actions.filter((action) => action.document_id === selectedId)}
              onReviewPayment={(actionId) => {
                if (actionPanelDirty) {
                  showToast('Save or discard action edits before reviewing payment.', 'error');
                  return;
                }
                if (actionId !== null) setSelectedActionId(actionId);
                setPaymentFocus((current) => ({ actionId, revision: (current?.revision ?? 0) + 1 }));
                chooseTab('actions');
              }}
              onTabChange={(value) => chooseTab(value as ReviewTab)}
              headerClassName="intake-document-header"
              titleClassName="intake-document-title"
              metadataClassName="intake-live-metadata"
              actionsClassName="intake-header-actions"
              bodyClassName="intake-workspace-grid"
              previewClassName="intake-preview"
              panelClassName="intake-review-panel"
              previewUrl={previewUrl}
              onExpandPreview={() => setPreviewExpanded(true)}
              headerActions={(
                <>
                {core ? (
                  <div
                    className={`intake-analysis-status ${core.analysis.status}`}
                    title={`${analysisDetail} Analyzer ${core.analysis.analyzer_version}.`}
                    role="status"
                  >
                    {core.analysis.status === 'fresh' ? <CheckCircle2 size={15} /> : core.analysis.status === 'reanalyzing' ? <RefreshCw className="intake-spin" size={15} /> : <CircleAlert size={15} />}
                    <span><strong>{analysisLabel}</strong><small>{analysisDetail}</small><small>{analysisProvenance}</small></span>
                  </div>
                ) : null}
                {analysisPollError ? <div role="alert">Could not check analysis: {analysisPollError}. <button type="button" className="btn ghost" onClick={() => { setAnalysisPollError(''); setAnalysisPollRetry((value) => value + 1); }}>Retry analysis status</button></div> : null}
                <Button disabled={!core} onClick={() => chooseTab(tab === 'quick' ? previousTab.current : 'quick')}>
                  <ListChecks size={16} /> Quick triage <kbd>Q</kbd>
                </Button>
                {core?.paperless_url ? (
                  <a className="btn ghost" href={core.paperless_url} target="_blank" rel="noopener noreferrer">
                    <ExternalLink size={16} /> Open in Paperless
                  </a>
                ) : null}
                <Button disabled={busyKey === 'refresh' || !core} onClick={() => void refreshAnalysis()}><RefreshCw size={16} /> {busyKey === 'refresh' ? 'Analyzing…' : core?.analysis.available ? 'Re-evaluate' : 'Analyze'}</Button>
                </>
              )}
              tabs={[
                { key: 'quick', label: 'Quick triage' },
                {
                  key: 'metadata',
                  label: <>Details
                    {missingDetails.length ? <span className="document-workspace-tab-count is-missing" title={`Missing ${missingDetails.join(' and ')}`} aria-hidden="true">!</span> : null}
                    {unappliedSuggestions ? <span className="document-workspace-tab-count is-open" title={`${unappliedSuggestions} metadata suggestions`} aria-hidden="true">{unappliedSuggestions}</span> : null}
                    {!missingDetails.length && !unappliedSuggestions && (coreError || suggestionsStatus) ? <span className="document-workspace-tab-count" title={detailsStatus} aria-hidden="true">?</span> : null}
                  </>,
                  ariaLabel: detailsStatus ? `Details, ${detailsStatus}` : undefined,
                },
                { key: 'actions', label: 'Actions' },
                { key: 'related', label: 'Related' },
                { key: 'notes', label: 'Notes' },
                { key: 'history', label: 'History' },
                ocrTab(ocrSummary.assessment),
              ]}
            >
                  {coreError ? <ErrorState message={`Document metadata unavailable: ${coreError}`} onRetry={() => void loadDocument(selectedId)} /> : null}
                  {metadataWriteLocked && ['quick', 'actions', 'related', 'notes'].includes(tab) ? (
                    <p role="status">Changes in this section are unavailable while this document's metadata save is unresolved. Open Details for the draft and save status.</p>
                  ) : null}
                  {tab === 'quick' && !coreError && !metadataWriteLocked && !loadingCore && core?.document.id === selectedId ? (
                    <QuickTriagePanel documentId={selectedId} sourceRevision={`${core?.document.modified ?? ''}:${relationshipRefreshKey}`}
                      reviewSummary={{ ...reviewSummary, actions: {
                        linked: actions.filter((action) => action.action_confirmed !== false && (action.action_confirmed != null || action.origin !== 'analysis_proposal')).length,
                        suggested: actions.filter((action) => action.action_confirmed === false || (action.action_confirmed == null && action.origin === 'analysis_proposal')).length,
                        state: loadingActions ? 'loading' : actionError ? 'unavailable' : 'ready',
                      } }}
                      quick={quick} onRelated={() => chooseTab('related')}
                      onSeriesChanged={() => setRelationshipRefreshKey((value) => value + 1)}
                      actionReviewDirty={actionEditorDirty}
                      groupPending={groupPending}
                      paymentEvidence={<DocumentPaymentEvidencePanel key={selectedId} documentId={selectedId} compact
                        onReviewSummary={(summary) => updateSummary('payment', summary)} />}
                      paymentDocuments={<DocumentRelationshipsPanel
                        key={`payment-documents-${selectedId}`}
                        document={{
                          id: selectedId, title,
                          created: metadata?.created || core?.document.created,
                          document_type_name: core && metadata
                            ? optionName(core.taxonomies.document_types, metadata.document_type)
                            : selectedQueueItem?.document_type_name,
                        }}
                        paymentEvidenceOnly
                        onPaymentEvidenceSummary={(summary) => updateSummary('payment_documents', {
                          linked: summary.linked, suggested: summary.possible, state: summary.status === 'unavailable' ? 'unavailable' : summary.status === 'limited' ? 'limited' : summary.status === 'loading' ? 'loading' : 'ready',
                        })}
                        additionalEvidence={paymentActionEvidence}
                        allowAutomaticReceiptLinking={false}
                        refreshKey={relationshipRefreshKey}
                        onToast={showToast}
                        onChanged={reloadCurrentDocument}
                      />}
                      proposalEvidence={<ProposalPaymentEvidence key={selectedId} documentId={selectedId} actions={actions} />}
                      invoiceReview={<QuickTriageInvoiceLinks key={selectedId} documentId={selectedId} documentTitle={title}
                        onReviewSummary={(summary) => updateSummary('invoice', summary)}
                        refreshKey={`${core?.document.modified ?? ''}:${relationshipRefreshKey}`} />}
                      groupReview={<QuickTriageGroups
                        key={selectedId} documentId={selectedId} correspondentId={core?.document.correspondent} tagIds={core?.document.tags ?? []}
                        writesEnabled={Boolean(core?.write_enabled)} disabled={Boolean(busyKey)}
                        onAdded={groupAdded} onPendingChange={setGroupPending}
                      />}
                      actionReview={<DocumentActionsTab
                        documentId={selectedId}
                        inlineActionEditor
                        actions={actions}
                        selectedActionId={selectedActionId}
                        onSelectAction={(id) => { setPaymentFocus(null); setSelectedActionId(id); }}
                        paymentFocus={paymentFocus}
                        hideDocumentPayment
                        busy={Boolean(busyKey)}
                        error={actionError}
                        loading={loadingActions}
                        onDirtyChange={setActionPanelDirty}
                        onOpenNotes={() => chooseTab('notes')}
                        onRefresh={reloadCurrentDocument}
                        onActionUpdate={actionUpdated}
                        onSave={updateAction}
                        onConfirm={confirmAction}
                        onCreate={addAction}
                        onStatus={updateActionStatus}
                      />}
                      relatedReview={<DocumentRelatedTab><DocumentRelationshipsPanel
                        key={selectedId}
                        compact onReviewSummary={(summary) => updateSummary('related', summary)}
                        document={{
                          id: selectedId,
                          title,
                          created: metadata?.created || core?.document.created,
                          document_type_name: core && metadata
                            ? optionName(core.taxonomies.document_types, metadata.document_type)
                            : selectedQueueItem?.document_type_name,
                        }}
                        onToast={showToast}
                        refreshKey={relationshipRefreshKey}
                        allowAutomaticReceiptLinking={false}
                      /></DocumentRelatedTab>}
                    />
                  ) : null}
                  {tab === 'metadata' && !coreError ? (
                    loadingCore || !core || !metadata ? <SkeletonLoader variant="detail-panel" /> : (
                      <DocumentMetadataTab>
                      <NamingRuleSuggestion
                        draft={{
                          document_id: core.document.id,
                          correspondent_id: metadata.correspondent ? Number(metadata.correspondent) : null,
                          document_type_id: metadata.document_type ? Number(metadata.document_type) : null,
                          document_date: metadata.created || null,
                          tag_ids: metadata.tags.map(Number).sort((a, b) => a - b),
                          custom_fields: namingCustomFields(core, metadata),
                        }}
                        title={metadata.title}
                        disabled={!core.write_enabled || saving || Boolean(lockedSnapshot || autosave.recoveryLock) || busyKey === 'refresh'}
                        onApply={(title, draft) => setMetadata(current => {
                          if (!current || core.document.id !== draft.document_id
                            || (current.correspondent ? Number(current.correspondent) : null) !== draft.correspondent_id
                            || (current.document_type ? Number(current.document_type) : null) !== draft.document_type_id
                            || (current.created || null) !== draft.document_date
                            || JSON.stringify(current.tags.map(Number).sort((a, b) => a - b)) !== JSON.stringify(draft.tag_ids)
                            || JSON.stringify(namingCustomFields(core, current)) !== JSON.stringify(draft.custom_fields)) return current;
                          return { ...current, title };
                        })}
                      />
                      <DocumentDetailsFields
                        core={{ ...core, write_enabled: core.write_enabled && !saving && !lockedSnapshot && !autosave.recoveryLock && busyKey !== 'refresh' }} metadata={metadata} setMetadata={setMetadata}
                        accountIdentifierClass={accountIdentifierClass} setAccountIdentifierClass={setAccountIdentifierClass}
                        suggestions={suggestions} suggestionSources={suggestionSources}
                        suggestionsCached={suggestionsCached} suggestionsAvailable={suggestionsAvailable}
                        suggestionsStale={suggestionsStale} loadingSuggestions={loadingSuggestions}
                        suggestionError={suggestionError} busyKey={busyKey}
                        dismissedSuggestions={dismissedSuggestions} dismissalDisabled={dismissalBusy}
                        onDismissSuggestions={(keys) => void changeSuggestionDismissals(keys)}
                        createTaxonomy={createTaxonomy} applySuggestion={applySuggestion}
                        onRefreshSuggestions={(check) => void refreshAnalysis(check)}
                      />
                      {checkingMl ? <p aria-live="polite">Checking Paperless ML suggestions…</p> : null}
                      {undoDismissal.length ? <button type="button" className="btn" disabled={dismissalBusy}
                        onClick={() => void changeSuggestionDismissals(undoDismissal, true)}>Undo suggestion dismissal</button> : null}
                      </DocumentMetadataTab>
                    )
                  ) : null}

                  {tab === 'actions' && !metadataWriteLocked && !loadingCore && core?.document.id === selectedId ? (
                    <DocumentActionsTab
                      documentId={selectedId}
                      inlineActionEditor
                      actions={actions}
                      selectedActionId={selectedActionId}
                      onSelectAction={(id) => { setPaymentFocus(null); setSelectedActionId(id); }}
                      paymentFocus={paymentFocus}
                      busy={Boolean(busyKey)}
                      error={actionError}
                      loading={loadingActions}
                      onDirtyChange={setActionPanelDirty}
                      onOpenNotes={() => chooseTab('notes')}
                      onRefresh={reloadCurrentDocument}
                      onActionUpdate={actionUpdated}
                      onSave={updateAction}
                      onCreate={addAction}
                      onStatus={updateActionStatus}
                    />
                  ) : null}

                  {tab === 'related' && !metadataWriteLocked && !loadingCore && core?.document.id === selectedId ? (
                    <DocumentRelatedTab>
                    <DocumentRelationshipsPanel
                      key={selectedId}
                      document={{
                        id: selectedId,
                        title,
                        created: metadata?.created || core?.document.created,
                        document_type_name: core && metadata
                          ? optionName(core.taxonomies.document_types, metadata.document_type)
                          : selectedQueueItem?.document_type_name,
                      }}
                      onToast={showToast}
                      refreshKey={relationshipRefreshKey}
                    />
                    </DocumentRelatedTab>
                  ) : null}

                  {tab === 'notes' && !metadataWriteLocked && !loadingCore && core?.document.id === selectedId ? <DocumentNotesHistory documentId={selectedId} mode="notes" onDirtyChange={setNoteDirty} /> : null}
                  {tab === 'history' ? <DocumentNotesHistory documentId={selectedId} mode="history" /> : null}

                  {tab === 'ocr' ? (
                    <DocumentOcrTab documentId={selectedId} state={ocrSummary} onInspect={openOcrFocus} />
                  ) : null}
            </DocumentWorkspaceDocumentView>

            <footer className="intake-footer">
              <div className="intake-footer-left">
                {fromNeedsReview
                  ? <Link to="/needs-review?type=quick_triage">Back to Needs Review</Link>
                  : isInboxDocument ? <Button disabled={!core || Boolean(busyKey) || autosave.unsaved || metadataWriteLocked || actionPanelDirty || quick.unsaved || groupPending} onClick={() => void deferDocument()}><FileClock size={16} /> Defer & next</Button> : null}
                {!fromNeedsReview ? <Button
                  disabled={!core || saving || actionPanelDirty
                    || filteredQueue.findIndex((item) => item.id === selectedId) < 0
                    || filteredQueue.findIndex((item) => item.id === selectedId) >= filteredQueue.length - 1}
                  onClick={() => {
                    const index = filteredQueue.findIndex((item) => item.id === selectedId);
                    if (index >= 0 && filteredQueue[index + 1]) selectDocument(filteredQueue[index + 1].id);
                  }}
                >Next document</Button> : null}
                <span role="status" aria-live="polite" className={dirty || autosave.unsaved || actionPanelDirty || quick.unsaved || groupPending ? 'intake-dirty' : ''}>
                  {lockedDocumentId === selectedId || lockedSnapshot || autosave.recoveryLock ? 'Metadata recovery locked'
                    : groupPending ? 'Group change pending · open Quick triage'
                    : autosave.status === 'saving' ? 'Saving metadata…'
                      : autosave.status === 'error' || autosave.status === 'conflict' ? 'Metadata not saved'
                        : autosave.unsaved ? 'Metadata changes pending'
                          : dirty || actionPanelDirty || quick.unsaved ? 'Unsaved changes' : 'All changes saved'}
                </span>
                {autosave.canUndo ? <Button disabled={autosave.status === 'error' || autosave.status === 'conflict'} onClick={autosave.undo}>Undo metadata save</Button> : null}
                {autosave.status === 'error' && !metadataWriteLocked ? <Button onClick={() => void autosave.retry()}>Retry metadata save</Button> : null}
                {!lockedSnapshot && !autosave.recoveryLock && autosave.snapshot()?.uncertain && autosave.status === 'error' ? <span role="alert">This save's outcome is unknown. Further writes to this document are paused; a Paperless refresh cannot prove the earlier save has finished. You can continue with another document while this draft remains in this tab.</span> : null}
                {!lockedSnapshot && !autosave.recoveryLock && autosave.snapshot()?.uncertain && autosave.status === 'error' ? <Button onClick={() => {
                  setManualRecoveryConfirmation('');
                  setManualRecoveryError('');
                  setManualRecoveryOpen(true);
                }}>Administrator-assisted recovery</Button> : null}
                {lockedDocumentId === selectedId || lockedSnapshot || autosave.recoveryLock ? <span role="alert">Recovery versions differ or could not be saved. All writes to this document are paused. Keep this tab open and contact an administrator; do not clear its recovery data.</span> : null}
                {autosave.conflict ? <Button onClick={() => setAutosaveConflictOpen(true)}>Review metadata conflict</Button> : null}
                {autosave.error ? <span role="alert">{autosave.error}</span> : null}
                {autosave.postSaveWarning ? <span role="alert">{autosave.postSaveWarning}{' '}
                  <button type="button" className="btn ghost" onClick={autosave.dismissPostSaveWarning}>Dismiss</button></span> : null}
                {draftStorageError && draftStorageError !== autosave.error ? <span role="alert">{draftStorageError}</span> : null}
                {recoveryError ? <span role="alert">{recoveryError}</span> : null}
                {metadataWriteLocked || autosave.postSaveWarning || selectedId !== null && metadataArchiveIds.has(selectedId) ? <Button onClick={downloadMetadataRecovery}>Download sensitive recovery evidence</Button> : null}
                {autosaveWarning ? <span role="alert">{autosaveWarning}</span> : null}
                {core && !core.write_enabled ? <span className="intake-write-warning">Paperless writes are disabled.</span> : null}
              </div>
              <div className="intake-footer-actions">
                <SaveSplitButton
                  disabled={!core?.write_enabled || Boolean(busyKey) || autosave.unsaved || metadataWriteLocked || actionPanelDirty || quick.unsaved || groupPending}
                  saving={busyKey === 'save'}
                  canNext={filteredQueue.findIndex((item) => item.id === selectedId) >= 0
                    && (filteredQueue.findIndex((item) => item.id === selectedId) < filteredQueue.length - 1 || Boolean(nextQueueCursor))}
                  onSave={(choice) => void save('save', choice === 'next')}
                />
                {!fromNeedsReview && (isInboxDocument || (loadingCore && selectedQueueItem)) && (pendingActions.length ? (
                  <>
                    <Button disabled={!core?.write_enabled || Boolean(busyKey) || autosave.unsaved || metadataWriteLocked || actionPanelDirty || quick.unsaved || groupPending} onClick={() => void save('file_only')}><FileCheck2 size={16} /> File only</Button>
                    <Button variant="primary" disabled={!core?.write_enabled || Boolean(busyKey) || autosave.unsaved || metadataWriteLocked || actionPanelDirty || quick.unsaved || groupPending} onClick={() => void save('confirm_and_file')}><CheckCircle2 size={16} /> Confirm action{pendingActions.length === 1 ? '' : 's'} & file</Button>
                  </>
                ) : (
                  <Button variant="primary" disabled={!core?.write_enabled || Boolean(busyKey) || autosave.unsaved || metadataWriteLocked || actionPanelDirty || quick.unsaved || groupPending} onClick={() => void save('file_only')}><FileCheck2 size={16} /> Save & file</Button>
                ))}
              </div>
            </footer>
          </>
        )}
      {previewExpanded && selectedId ? (
        <div className="intake-preview-overlay" role="dialog" aria-modal="true" aria-label={`Expanded preview of ${title}`}>
          <div className="intake-preview-overlay-header">
            <div><span>Document #{selectedId}</span><strong>{title}</strong></div>
            <div>
              {core?.paperless_url ? (
                <a href={core.paperless_url} target="_blank" rel="noopener noreferrer"><ExternalLink size={16} /> Paperless</a>
              ) : null}
              <a href={previewUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={16} /> New tab</a>
              <button type="button" autoFocus onClick={() => setPreviewExpanded(false)}><Minimize2 size={16} /> Close</button>
            </div>
          </div>
          <div className="intake-preview-overlay-body">
            <DocumentPreviewPane title={title} iframeTitle={`Expanded preview of ${title}`} previewUrl={previewUrl} />
          </div>
        </div>
      ) : null}
      {autosaveConflictOpen && autosave.conflict ? (
        <Modal
          title="Paperless changed while you were reviewing"
          onClose={() => setAutosaveConflictOpen(false)}
          footer={(
            <>
              <Button variant="ghost" onClick={() => setAutosaveConflictOpen(false)}>Continue editing</Button>
              <Button variant="primary" disabled={autosave.status === 'saving'} onClick={() => {
                void autosave.resolveConflict(autosaveConflictChoices).then(() => setAutosaveConflictOpen(false));
              }}>Resolve &amp; save</Button>
            </>
          )}
        >
          <div className="intake-conflict-dialog">
            <p>Choose the value to keep for each field. Later edits remain in your draft.</p>
            {autosave.conflict.conflicts.map((conflict) => (
              <fieldset className="intake-conflict-field" key={conflict.field}>
                <legend>{conflict.label}</legend>
                <div className="intake-conflict-history">
                  <span>When opened</span>
                  <strong>{formatConflictValue(conflict.field, conflict.loaded_value, core)}</strong>
                </div>
                {(['paperless', 'owl'] as const).map((choice) => (
                  <label className={`intake-conflict-choice${autosaveConflictChoices[conflict.field] === choice ? ' selected' : ''}`} key={choice}>
                    <input type="radio" name={`autosave-conflict-${conflict.field}`} value={choice}
                      checked={autosaveConflictChoices[conflict.field] === choice}
                      onChange={() => setAutosaveConflictChoices((current) => ({ ...current, [conflict.field]: choice }))} />
                    <span><strong>{choice === 'paperless' ? 'Keep Paperless' : 'Apply OWL'}</strong></span>
                    <b>{formatConflictValue(conflict.field, choice === 'paperless' ? conflict.paperless_value : conflict.owl_value, core)}</b>
                  </label>
                ))}
              </fieldset>
            ))}
          </div>
        </Modal>
      ) : null}
      {manualRecoveryOpen ? (
        <Modal title="Recover an unknown save after stopping prior writes"
          onClose={() => setManualRecoveryOpen(false)}
          footer={<>
            <Button variant="ghost" onClick={() => setManualRecoveryOpen(false)}>Keep locked</Button>
            <Button disabled={manualRecoveryConfirmation !== MANUAL_RECOVERY_CONFIRMATION} onClick={() => {
              if (autosave.recoverAfterAdministratorDrain(manualRecoveryConfirmation)) setManualRecoveryOpen(false);
              else setManualRecoveryError('Recovery was not applied. Keep the document locked and check the save error.');
            }}>Retain draft for a new review</Button>
          </>}>
          <p>This does not prove or mark the previous save successful. Do not proceed based on a Paperless refresh, elapsed time, or a browser reload.</p>
          <p>An administrator must first stop and drain every prior OWL and Paperless write to this document, including queued tasks and other clients. If they cannot establish that the earlier request can no longer run, keep the document locked.</p>
          <p>The original request and draft will remain in this tab's recovery evidence. They are sensitive metadata and are not a durable backup. Keep the tab open. The draft must be reviewed against current Paperless values before it can be saved again.</p>
          <Button onClick={downloadMetadataRecovery}>Download sensitive recovery evidence</Button>
          <label>After the administrator has completed these steps, type exactly: <strong>{MANUAL_RECOVERY_CONFIRMATION}</strong>
            <input aria-label="Administrator recovery confirmation" value={manualRecoveryConfirmation}
              onChange={(event) => setManualRecoveryConfirmation(event.target.value)} />
          </label>
          {manualRecoveryError ? <p role="alert">{manualRecoveryError}</p> : null}
        </Modal>
      ) : null}
      {writeConflict ? (
        <Modal
          title="Paperless changed while you were reviewing"
          onClose={() => setWriteConflict(null)}
          footer={(
            <>
              <Button
                variant="ghost"
                disabled={busyKey === 'resolve-conflict'}
                onClick={() => setWriteConflict(null)}
              >
                Continue editing
              </Button>
              <Button
                variant="primary"
                disabled={busyKey === 'resolve-conflict'}
                onClick={() => void resolveWriteConflict()}
              >
                {busyKey === 'resolve-conflict'
                  ? 'Resolving…'
                  : writeConflict.details.conflicts.length
                    ? 'Resolve & save'
                    : 'Apply my changes'}
              </Button>
            </>
          )}
        >
          <div className="intake-conflict-dialog">
            <p>
              {writeConflict.details.conflicts.length
                ? 'Choose the value to keep for each field changed in both places. Unrelated Paperless edits will be preserved.'
                : 'Paperless changed, but not in the fields you edited. Your changes can be applied without replacing the newer Paperless values.'}
            </p>
            {writeConflict.details.conflicts.map((conflict) => (
              <fieldset className="intake-conflict-field" key={conflict.field}>
                <legend>{conflict.label}</legend>
                <div className="intake-conflict-history">
                  <span>When opened</span>
                  <strong>{formatConflictValue(conflict.field, conflict.loaded_value, core)}</strong>
                </div>
                <label className={`intake-conflict-choice${writeConflict.choices[conflict.field] === 'paperless' ? ' selected' : ''}`}>
                  <input
                    type="radio"
                    name={`conflict-${conflict.field}`}
                    value="paperless"
                    checked={writeConflict.choices[conflict.field] === 'paperless'}
                    onChange={() => setWriteConflict((current) => current ? {
                      ...current,
                      choices: { ...current.choices, [conflict.field]: 'paperless' },
                    } : current)}
                  />
                  <span><strong>Keep Paperless</strong><small>Current external value</small></span>
                  <b>{formatConflictValue(conflict.field, conflict.paperless_value, core)}</b>
                </label>
                <label className={`intake-conflict-choice${writeConflict.choices[conflict.field] === 'owl' ? ' selected' : ''}`}>
                  <input
                    type="radio"
                    name={`conflict-${conflict.field}`}
                    value="owl"
                    checked={writeConflict.choices[conflict.field] === 'owl'}
                    onChange={() => setWriteConflict((current) => current ? {
                      ...current,
                      choices: { ...current.choices, [conflict.field]: 'owl' },
                    } : current)}
                  />
                  <span><strong>Apply OWL</strong><small>Your reviewed value</small></span>
                  <b>{formatConflictValue(conflict.field, conflict.owl_value, core)}</b>
                </label>
              </fieldset>
            ))}
          </div>
        </Modal>
      ) : null}
      {toast?.actionLabel && toast.onAction ? (
        <div className={`toast ${toast.tone || 'success'}`} role="alert" aria-live="assertive">
          <span className="toast-message">{toast.message}</span>
          <button className="toast-dismiss" onClick={toast.onAction} type="button">
            {toast.actionLabel}
          </button>
          <button
            className="toast-dismiss"
            onClick={() => setToast(null)}
            type="button"
            aria-label="Dismiss notification"
          >
            Dismiss
          </button>
        </div>
      ) : toast ? (
        <Toast
          message={toast.message}
          tone={toast.tone}
          onDismiss={() => setToast(null)}
        />
      ) : null}
    </DocumentWorkspaceFrame>
  );
}
