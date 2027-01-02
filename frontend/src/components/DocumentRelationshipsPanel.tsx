import {
  CheckCircle2,
  ChevronDown,
  CircleDollarSign,
  Eye,
  FileStack,
  Filter,
  Link2,
  Plus,
  RefreshCw,
  Repeat2,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react';
import * as Popover from '@radix-ui/react-popover';
import { useAutoAnimate } from '@formkit/auto-animate/react';
import { Fragment, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import Select from 'react-select';
import { endpoints } from '../lib/api';
import type { DocumentSeries } from '../lib/documentSources';
import type { QuickTriageReviewSummary } from '../lib/quickTriage';
import { medicalMatchFactors, type MedicalMatchBreakdown } from '../lib/medicalMatch';
import { relationshipOperations, trackRelationshipOperation, type RelationshipOperationResponse } from '../lib/relationshipOperations';
import { DocumentTypeBadge, RelatedDocumentDetails, RelationshipConfidence, RelationshipSwatch, SuggestionHelp } from './RelatedDocumentDetails';
import { documentAmount, documentDay, relationshipTone } from '../lib/relatedDocuments';
import CurrentDocumentAmount from './CurrentDocumentAmount';
import DocumentViewerModal from './DocumentViewerModal';
import DocumentRelatedTab, { type RelatedDocument as LinkedEvidence } from './document-workspace/tabs/DocumentRelatedTab';
import { SeriesReviewContext, useSeriesReview } from './document-workspace/seriesReview';
import SeriesPeriodReview from './document-workspace/SeriesPeriodReview';
import SeriesTitleSuggestion from './document-workspace/SeriesTitleSuggestion';
import { anchoredSuggestionFrequency } from '../lib/documentDatePeriod';
import DocumentComparisonDialog from './document-workspace/DocumentComparisonDialog';
import { Button, ErrorState } from './ui';
import '../styles/document-workspace-inbox.css';

type RelationshipType = 'follows' | 'supersedes' | 'supports' | 'same_sequence' | 'possible_duplicate' | 'related';
import { RELATIONSHIP_OPTIONS, type RelationshipChoice } from '../lib/relationshipChoices';

interface SeriesContext {
  correspondent_id: number | null;
  series: DocumentSeries[];
}

interface SeriesDocument {
  id: number;
  title: string;
  created?: string | null;
}

interface RelatedDocument {
  id: number;
  title: string;
  created?: string | null;
  document_date?: string | null;
  correspondent_name?: string | null;
  document_type_name?: string | null;
  in_inbox?: boolean | null;
  thumbnail_url: string;
  preview_url: string;
  amount?: string | number | null;
  currency?: string | null;
  invoice_number?: string | null;
}

interface DocumentRelationship {
  id: string;
  source_document_id: number;
  target_document_id: number;
  relationship_type: RelationshipType;
  provenance: 'automatic' | 'user' | 'imported';
  confidence?: number | null;
  reason_codes: string[];
  direction: 'incoming' | 'outgoing';
  related_document?: RelatedDocument | null;
  paperless_projection_enabled?: boolean;
  paperless_synced?: boolean;
  projection_error?: string | null;
}

interface RelationshipCandidate {
  document: RelatedDocument;
  suggested: boolean;
  payment_evidence_rank?: number | null;
  partial_payment_partner_ids?: number[];
  related_evidence_rank?: number;
  related_date_distance?: number | null;
  medical_match?: {
    score: number;
    breakdown: MedicalMatchBreakdown;
    eob?: MedicalDocumentEvidence;
    bill?: MedicalDocumentEvidence;
  } | null;
  recommendation: {
    source_document_id: number;
    target_document_id: number;
    relationship_type: RelationshipType;
    confidence: number;
    reason_codes: string[];
    priority_adjustment: number;
    priority_explanation: string;
  };
}

interface MedicalDocumentEvidence {
  provider_name?: string | null;
  date_of_service?: string | null;
  date_of_service_end?: string | null;
}

function medicalServiceDate(document?: MedicalDocumentEvidence): string {
  if (!document?.date_of_service) return 'Unavailable';
  if (!document.date_of_service_end) return `${document.date_of_service} (end not recorded)`;
  return document.date_of_service === document.date_of_service_end
    ? document.date_of_service : `${document.date_of_service} – ${document.date_of_service_end}`;
}

interface CurrentDocument {
  id: number;
  title: string;
  created?: string | null;
  document_type_name?: string | null;
  correspondent?: string | null;
  amount?: string | number | null;
  currency?: string | null;
  document_date?: string | null;
  invoice_number?: string | null;
  correspondent_name?: string | null;
}

const EMPTY_LINKED_EVIDENCE: LinkedEvidence[] = [];

function isPaymentEvidence(reasons: string[]): boolean {
  return reasons.some(
    (reason) => reason === 'payment_evidence' || reason === 'possible_payment_receipt' || reason === 'possible_paid_check' || reason === 'check_number_match',
  );
}

interface CandidateResponse {
  candidates: RelationshipCandidate[];
  current_document?: RelatedDocument;
  search_defaults?: { correspondent?: string | null; amount?: string | number | null; created_after?: string | null };
  scan_truncated?: boolean;
  results_truncated?: boolean;
  medical_categories_unavailable?: boolean;
  medical_records_unavailable?: boolean;
  series_ranking_unavailable?: boolean;
  payment_coverage_unavailable?: boolean;
  ocr_account_unavailable?: boolean;
  ocr_account_hint?: { name: string; last_four: string } | null;
}

type DuplicateMatch = Awaited<ReturnType<typeof endpoints.duplicates.checkSingle>>['matches'][number];

interface CompletionOffer {
  action_id: number;
  action_title: string;
  action_version: number;
  reason: string;
}

export interface PaymentReceiptSummary {
  documentId: number;
  linked: number;
  possible: number;
  status: 'loading' | 'ready' | 'limited' | 'unavailable';
  inboxDocuments: PaymentInboxDocument[];
}

export interface PaymentInboxDocument {
  id: number;
  title: string;
  isReceipt: boolean;
}

const RELATIONSHIP_LABELS: Record<RelationshipType, string> = {
  follows: 'Follows',
  supersedes: 'Replacement / supersedes',
  supports: 'Supporting document',
  same_sequence: 'Same sequence (legacy)',
  possible_duplicate: 'Possible duplicate',
  related: 'Related document',
};

function formatDate(value?: string | null): string {
  if (!value) return 'Date unavailable';
  const parsed = new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString();
}

function reasonLabel(reason: string): string {
  return reason.replaceAll('_', ' ');
}

function compareRelated(left: RelationshipCandidate, right: RelationshipCandidate): number {
  return (right.related_evidence_rank ?? 0) - (left.related_evidence_rank ?? 0)
    || right.recommendation.confidence - left.recommendation.confidence
    || (left.related_date_distance ?? Number.MAX_SAFE_INTEGER) - (right.related_date_distance ?? Number.MAX_SAFE_INTEGER);
}

function sortDocuments(left: RelatedDocument, right: RelatedDocument, sort: string): number {
  if (sort === 'title') return left.title.localeCompare(right.title) || left.id - right.id;
  const leftValue = sort === 'amount' ? documentAmount(left.amount) : documentDay(left.document_date || left.created);
  const rightValue = sort === 'amount' ? documentAmount(right.amount) : documentDay(right.document_date || right.created);
  if (leftValue === null || rightValue === null) return leftValue === rightValue ? left.id - right.id : leftValue === null ? 1 : -1;
  return (sort === 'oldest' ? leftValue - rightValue : rightValue - leftValue) || left.id - right.id;
}

function relationshipLabel(relationship: Pick<DocumentRelationship, 'relationship_type' | 'reason_codes'>): string {
  if (relationship.relationship_type === 'supports' && relationship.reason_codes.some((reason) => (
    reason === 'payment_evidence' || reason === 'possible_payment_receipt' || reason === 'possible_paid_check' || reason === 'check_number_match'
  ))) return 'Payment receipt / evidence';
  return RELATIONSHIP_LABELS[relationship.relationship_type];
}

export default function DocumentRelationshipsPanel({
  document,
  onToast,
  refreshKey = 0,
  onChanged,
  additionalEvidence = EMPTY_LINKED_EVIDENCE,
  paymentEvidenceOnly = false,
  compact = false,
  allowAutomaticReceiptLinking = true,
  paymentActionId,
  checkNumbers = [],
  onPaymentEvidenceSummary,
  onReviewSummary,
}: {
  document: CurrentDocument;
  onToast: (message: string, tone?: 'success' | 'error') => void;
  refreshKey?: number;
  onChanged?: () => Promise<void>;
  additionalEvidence?: LinkedEvidence[];
  paymentEvidenceOnly?: boolean;
  compact?: boolean;
  allowAutomaticReceiptLinking?: boolean;
  paymentActionId?: number;
  checkNumbers?: string[];
  onPaymentEvidenceSummary?: (summary: PaymentReceiptSummary) => void;
  onReviewSummary?: (summary: QuickTriageReviewSummary) => void;
}) {
  const sharedSeriesReview = useContext(SeriesReviewContext);
  const localSeriesReview = useSeriesReview(document.id, !paymentEvidenceOnly && !sharedSeriesReview);
  const seriesReview = sharedSeriesReview ?? localSeriesReview;
  const [relationships, setRelationships] = useState<DocumentRelationship[]>([]);
  const [matchingDocument, setMatchingDocument] = useState<RelatedDocument | null>(null);
  const [linkedLayout, setLinkedLayout] = useState<'cards' | 'list' | 'timeline'>('cards');
  const [linkedTypeFilter, setLinkedTypeFilter] = useState('');
  const [linkedRelationshipFilter, setLinkedRelationshipFilter] = useState('');
  const [linkedSort, setLinkedSort] = useState('newest');
  const [linkedGroup, setLinkedGroup] = useState('');
  const [suggestionTypeFilter, setSuggestionTypeFilter] = useState('');
  const [suggestionRelationshipFilter, setSuggestionRelationshipFilter] = useState('');
  const [suggestionCorrespondent, setSuggestionCorrespondent] = useState('');
  const [suggestionAfter, setSuggestionAfter] = useState('');
  const [suggestionBefore, setSuggestionBefore] = useState('');
  const [suggestionSort, setSuggestionSort] = useState('recommended');
  const mounted = useRef(true);
  const [suggestions, setSuggestions] = useState<RelationshipCandidate[]>([]);
  const [ocrAccountHint, setOcrAccountHint] = useState<{ name: string; last_four: string } | null>(null);
  const [checkSuggestions, setCheckSuggestions] = useState<RelationshipCandidate[]>([]);
  const [checkLookupError, setCheckLookupError] = useState('');
  const [checkResultsLimited, setCheckResultsLimited] = useState(false);
  const [checkingChecks, setCheckingChecks] = useState(false);
  const [receiptRefresh, setReceiptRefresh] = useState(0);
  const [paymentAssignments, setPaymentAssignments] = useState<Awaited<ReturnType<typeof endpoints.relationships.paymentLinks>> | null>(null);
  const [paymentAssignmentsError, setPaymentAssignmentsError] = useState('');
  const [paymentActionChoices, setPaymentActionChoices] = useState<Record<number, string>>({});
  const [distinctPayments, setDistinctPayments] = useState<Record<number, boolean>>({});
  const [searchResults, setSearchResults] = useState<RelationshipCandidate[]>([]);
  const [query, setQuery] = useState('');
  const [correspondentId, setCorrespondentId] = useState('');
  const [documentTypeId, setDocumentTypeId] = useState('');
  const [searchSeriesId, setSearchSeriesId] = useState('');
  const [amount, setAmount] = useState('');
  const [createdAfter, setCreatedAfter] = useState('');
  const [createdBefore, setCreatedBefore] = useState('');
  const [searchOptions, setSearchOptions] = useState<Awaited<ReturnType<typeof endpoints.intake.relationshipSearchOptions>> | null>(null);
  const [searchOptionsError, setSearchOptionsError] = useState('');
  const [searchOptionsReload, setSearchOptionsReload] = useState(0);
  const [searched, setSearched] = useState(false);
  const [searchWarning, setSearchWarning] = useState('');
  const [suggestionsLimited, setSuggestionsLimited] = useState(false);
  const [addOpen, setAddOpen] = useState(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(0);
  const [checkStopped, setCheckStopped] = useState(false);
  const [suggestionErrors, setSuggestionErrors] = useState<string[]>([]);
  const [dismissed, setDismissed] = useState<number[] | null>(null);
  const [suggestionsAnimationRef] = useAutoAnimate<HTMLDivElement>({ duration: 180, easing: 'ease-out' });
  const [paymentDocumentsAnimationRef] = useAutoAnimate<HTMLDivElement>({ duration: 180, easing: 'ease-out' });
  const [relatedOnlyDismissed, setRelatedOnlyDismissed] = useState<number[]>([]);
  const [dismissalBatch, setDismissalBatch] = useState<{
    documentId: number; operationId: string; status: 'checking' | 'unknown' | 'undoable'; count: number;
  } | null>(null);
  const [dismissalBatchError, setDismissalBatchError] = useState('');
  const [paymentDismissed, setPaymentDismissed] = useState<number[]>([]);
  const [dismissalError, setDismissalError] = useState('');
  const [showDismissed, setShowDismissed] = useState(false);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const [localBusyKey, setBusyKey] = useState('');
  const operations = useSyncExternalStore(relationshipOperations.subscribe, relationshipOperations.snapshot);
  const busyKey = localBusyKey || (operations.some((item) => item.state === 'saving'
    && (item.documentId === document.id || item.otherId === document.id)) ? 'pending-save' : '');
  const [types, setTypes] = useState<Record<number, RelationshipChoice>>({});
  const [preview, setPreview] = useState<RelatedDocument | null>(null);
  const [titleReviewSeries, setTitleReviewSeries] = useState<{ documentId: number; id: string; name: string; message: string; hasConvention: boolean } | null>(null);
  const [titleSuggestionRefresh, setTitleSuggestionRefresh] = useState(0);
  const [periodRetry, setPeriodRetry] = useState<{ documentId: number; seriesId: string; id: string; key: string } | null>(null);
  const [comparisonDocument, setComparisonDocument] = useState<{ id: number; period?: string } | null>(null);
  const [completionOffer, setCompletionOffer] = useState<CompletionOffer | null>(null);
  const [autoReceiptError, setAutoReceiptError] = useState('');
  const [autoProjectionError, setAutoProjectionError] = useState('');
  const [autoReceiptLoading, setAutoReceiptLoading] = useState(false);
  const [autoReceiptRetry, setAutoReceiptRetry] = useState(0);
  const [duplicateMatches, setDuplicateMatches] = useState<Awaited<ReturnType<typeof endpoints.duplicates.checkSingle>>['matches'] | null>(null);
  const [checkingDuplicates, setCheckingDuplicates] = useState(false);
  const [duplicateError, setDuplicateError] = useState('');
  const [duplicateCache, setDuplicateCache] = useState<{ fetched_at: string | null; stale: boolean; limited: boolean; last_check_failed: boolean } | null>(null);
  const [seriesContext, setSeriesContext] = useState<SeriesContext | null>(null);
  const [seriesError, setSeriesError] = useState('');
  const [seriesLoading, setSeriesLoading] = useState(true);
  const [seriesSelection, setSeriesSelection] = useState<Record<number, string>>({});
  const [seriesReload, setSeriesReload] = useState(0);
  const [recentSeriesDocuments, setRecentSeriesDocuments] = useState<SeriesDocument[]>([]);
  const [recentSeriesLoading, setRecentSeriesLoading] = useState(false);
  const [recentSeriesError, setRecentSeriesError] = useState('');
  const [recentSeriesReload, setRecentSeriesReload] = useState(0);
  const duplicateCheckGeneration = useRef(0);
  const loadGeneration = useRef(0);
  const loadControllers = useRef<AbortController[]>([]);
  const suggestionControllers = useRef<AbortController[]>([]);
  const searchController = useRef<AbortController | null>(null);
  const dismissalEventSource = useRef({});
  const autoReceiptAttempts = useRef(new Set<number>());
  const autoReceiptInFlight = useRef(false);
  const currentDocumentId = useRef(document.id);
  const filterDocumentId = useRef(document.id);
  currentDocumentId.current = document.id;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const load = useCallback(async () => {
    loadControllers.current.forEach((controller) => controller.abort());
    const generation = ++loadGeneration.current;
    const linkedController = new AbortController();
    const dismissalController = new AbortController();
    const quickController = new AbortController();
    const referenceController = new AbortController();
    loadControllers.current = [linkedController, dismissalController, quickController, referenceController];
    suggestionControllers.current = [quickController, referenceController];
    const isCurrent = () => generation === loadGeneration.current;
    setLoading(true);
    setChecking(2);
    setCheckStopped(false);
    setError('');
    setSuggestionErrors([]);
    setDismissalError('');
    setSuggestions([]);
    setOcrAccountHint(null);
    setSuggestionsLimited(false);
    setDismissed(null);
    const linked = (async () => {
      try {
        const response = await endpoints.intake.documentRelationships(document.id, linkedController.signal) as { relationships: DocumentRelationship[] };
        if (isCurrent() && !linkedController.signal.aborted) setRelationships(response.relationships);
      } catch (reason) {
        if (isCurrent() && !linkedController.signal.aborted) setError(reason instanceof Error ? reason.message : 'Related documents could not be loaded.');
      } finally {
        if (isCurrent() && !linkedController.signal.aborted) setLoading(false);
      }
    })();
    const dismissals = (async () => {
      try {
        const response = await endpoints.intake.relationshipDismissals(document.id, dismissalController.signal) as { document_ids: number[]; related_only_document_ids?: number[]; payment_document_ids?: number[] };
        if (isCurrent() && !dismissalController.signal.aborted) {
          setDismissed(response.document_ids);
          setRelatedOnlyDismissed(response.related_only_document_ids ?? []);
          setPaymentDismissed(response.payment_document_ids ?? []);
        }
      } catch {
        if (isCurrent() && !dismissalController.signal.aborted) setDismissalError('Dismissed suggestions could not be loaded. Retry to see suggestions.');
      }
    })();
    const runStage = async (stage: 'quick' | 'references', controller: AbortController) => {
      try {
        const response = await endpoints.intake.relationshipCandidates(document.id, undefined, undefined, {
          stage, ...(paymentEvidenceOnly ? { purpose: 'payment' as const } : {}), signal: controller.signal,
        }) as CandidateResponse;
        if (!isCurrent() || controller.signal.aborted) return;
        if (response.medical_categories_unavailable) {
          setSuggestionErrors((current) => [...current, 'Medical correspondent categories are unavailable; suggestions may include non-medical documents. Retry to check again.']);
        }
        if (response.medical_records_unavailable) {
          setSuggestionErrors((current) => [...current, 'Extracted medical records are unavailable; suggestions use available Paperless metadata only. Retry to check again.']);
        }
        if (response.series_ranking_unavailable) {
          setSuggestionErrors((current) => [...current, 'Series context is unavailable; suggestions do not include series payment preferences.']);
        }
        if (response.payment_coverage_unavailable) {
          setSuggestionErrors((current) => [...current, 'Recorded payment coverage is unavailable; remaining-balance suggestions could not be checked.']);
        }
        if (response.ocr_account_unavailable) {
          setSuggestionErrors((current) => [...current, 'OCR account context is unavailable; account-based suggestions could not be checked.']);
        }
        if (response.ocr_account_hint) setOcrAccountHint(response.ocr_account_hint);
        if (response.current_document) setMatchingDocument(response.current_document);
        setSuggestions((current) => {
          const merged = new Map(current.map((candidate) => [candidate.document.id, candidate]));
          for (const candidate of response.candidates) {
            const previous = merged.get(candidate.document.id);
            if (!previous || (paymentEvidenceOnly
              ? (candidate.payment_evidence_rank ?? 0) > (previous.payment_evidence_rank ?? 0)
              : compareRelated(candidate, previous) < 0)) merged.set(candidate.document.id, candidate);
          }
          return [...merged.values()].sort(paymentEvidenceOnly
            ? (left, right) => (right.payment_evidence_rank ?? 0) - (left.payment_evidence_rank ?? 0)
            : compareRelated);
        });
        setSuggestionsLimited((current) => current || Boolean(response.scan_truncated || response.results_truncated));
      } catch (reason) {
        if (isCurrent() && !controller.signal.aborted) setSuggestionErrors((current) => [...current, `${stage === 'quick' ? 'Quick' : 'Reference'} check failed: ${reason instanceof Error ? reason.message : 'Try again.'}`]);
      } finally {
        if (isCurrent() && !controller.signal.aborted) setChecking((current) => Math.max(0, current - 1));
      }
    };
    await Promise.all([linked, dismissals, runStage('quick', quickController), runStage('references', referenceController)]);
  }, [document.id, paymentEvidenceOnly]);

  const batchScope = paymentEvidenceOnly ? 'payment' : 'related';
  const batchStorageKey = `owl:${batchScope}-dismissal:${document.id}`;
  const refreshDismissalBatch = useCallback(async (operationId: string) => {
    const sourceId = document.id;
    setDismissalBatch({ documentId: sourceId, operationId, status: 'checking', count: 0 });
    try {
      const result = await endpoints.intake.relationshipDismissalBatch(sourceId, operationId);
      if (!mounted.current || currentDocumentId.current !== sourceId) return;
      if (result.scope !== batchScope || result.document_id !== sourceId) throw new Error('Unexpected operation result.');
      if (result.undone || !result.added_ids.length) {
        sessionStorage.removeItem(batchStorageKey);
        setDismissalBatch(null);
      } else {
        setDismissalBatch({ documentId: sourceId, operationId, status: 'undoable', count: result.added_ids.length });
      }
      setDismissalBatchError('');
      void load();
    } catch {
      if (mounted.current && currentDocumentId.current === sourceId) {
        setDismissalBatch({ documentId: sourceId, operationId, status: 'unknown', count: 0 });
        setDismissalBatchError('The dismissal status is not confirmed. Check saved status before making another bulk dismissal.');
      }
    }
  }, [batchScope, batchStorageKey, document.id, load]);

  useEffect(() => {
    setDismissalBatch(null);
    setDismissalBatchError('');
    try {
      const operationId = sessionStorage.getItem(batchStorageKey);
      if (operationId) void refreshDismissalBatch(operationId);
    } catch {
      setDismissalBatchError('Browser storage is unavailable. Bulk dismissal is disabled because its status could not be recovered.');
    }
  }, [batchStorageKey, refreshDismissalBatch]);

  useEffect(() => {
    duplicateCheckGeneration.current += 1;
    setCheckingDuplicates(false);
    setRelationships([]);
    setMatchingDocument(null);
    setBusyKey('');
    setTypes({});
    setPreview(null);
    setComparisonDocument(null);
    if (filterDocumentId.current !== document.id) {
      setLinkedTypeFilter('');
      setLinkedRelationshipFilter('');
      setSuggestionTypeFilter('');
      setSuggestionRelationshipFilter('');
      setSuggestionCorrespondent('');
      setSuggestionAfter('');
      setSuggestionBefore('');
      setLinkedGroup('');
      filterDocumentId.current = document.id;
    }
    setQuery('');
    setCorrespondentId('');
    setSearchSeriesId('');
    setAmount('');
    setCreatedAfter('');
    setCreatedBefore('');
    setSearchResults([]);
    setAddOpen(false);
    setCompletionOffer(null);
    autoReceiptAttempts.current.clear();
    setAutoReceiptError('');
    setAutoProjectionError('');
    setDocumentTypeId('');
    setSearched(false);
    setSearchWarning('');
    setDuplicateMatches(null);
    setDuplicateError('');
    setDuplicateCache(null);
    void load();
    const cacheController = new AbortController();
    const generation = duplicateCheckGeneration.current;
    if (!paymentEvidenceOnly) {
      void endpoints.intake.duplicateSuggestions(document.id, cacheController.signal).then((result) => {
        if (!cacheController.signal.aborted && generation === duplicateCheckGeneration.current) {
          setDuplicateMatches(result.matches);
          setDuplicateCache(result);
        }
      }).catch((reason: unknown) => {
        if (!cacheController.signal.aborted && generation === duplicateCheckGeneration.current) {
          setDuplicateError(`Stored duplicate suggestions could not be loaded: ${reason instanceof Error ? reason.message : 'Try again.'}`);
        }
      });
    }
    return () => {
      cacheController.abort();
      duplicateCheckGeneration.current += 1;
      loadGeneration.current += 1;
      loadControllers.current.forEach((controller) => controller.abort());
      searchController.current?.abort();
    };
  }, [document.id, load, paymentEvidenceOnly, refreshKey]);

  useEffect(() => {
    if (addOpen) searchInputRef.current?.focus();
  }, [addOpen]);

  useEffect(() => {
    if (!addOpen) return;
    const controller = new AbortController();
    setSearchOptionsError('');
    void endpoints.intake.relationshipSearchOptions(document.id, controller.signal).then((options) => {
      if (!controller.signal.aborted) setSearchOptions(options);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setSearchOptionsError(reason instanceof Error ? reason.message : 'Search options could not be loaded.');
    });
    return () => controller.abort();
  }, [addOpen, document.id, searchOptionsReload]);

  useEffect(() => {
    const refresh = (event: Event) => {
      const { pair, source } = (event as CustomEvent<{ pair: number[]; source: object }>).detail;
      if (source !== dismissalEventSource.current && pair.includes(document.id)) void load();
    };
    window.addEventListener('owl-relationship-changed', refresh);
    return () => window.removeEventListener('owl-relationship-changed', refresh);
  }, [document.id, load]);

  const checkNumbersKey = [...new Set(checkNumbers)].sort().join(',');
  useEffect(() => {
    setCheckSuggestions([]);
    setCheckLookupError('');
    setCheckResultsLimited(false);
    if (!paymentEvidenceOnly || !checkNumbersKey) {
      setCheckingChecks(false);
      return;
    }
    const controller = new AbortController();
    setCheckingChecks(true);
    void Promise.all(checkNumbersKey.split(',').map((number) => (
      endpoints.intake.relationshipCandidates(document.id, number, {}, { signal: controller.signal }) as Promise<CandidateResponse>
    ))).then((responses) => {
      if (controller.signal.aborted) return;
      const matches = responses.flatMap((response) => response.candidates)
        .filter((candidate) => candidate.recommendation.reason_codes.includes('check_number_match')
          && !candidate.recommendation.reason_codes.includes('payment_date_far_before_invoice')
          && candidate.document.document_type_name?.trim().toLowerCase() === 'check - paid');
      setCheckSuggestions([...new Map(matches.map((candidate) => [candidate.document.id, candidate])).values()]);
      if (responses.some((response) => response.scan_truncated || response.results_truncated)) {
        setCheckResultsLimited(true);
      }
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setCheckLookupError(reason instanceof Error ? `Check document lookup failed: ${reason.message}` : 'Check document lookup failed.');
    }).finally(() => {
      if (!controller.signal.aborted) setCheckingChecks(false);
    });
    return () => controller.abort();
  }, [document.id, paymentEvidenceOnly, checkNumbersKey, refreshKey, receiptRefresh]);

  useEffect(() => {
    if (paymentEvidenceOnly) return;
    const controller = new AbortController();
    setSeriesLoading(true);
    setSeriesError('');
    setSeriesContext(null);
    void (async () => {
      try {
        const result = await endpoints.documentSources.seriesContext(document.id, controller.signal) as SeriesContext;
        if (!controller.signal.aborted) setSeriesContext(result);
      } catch (reason) {
        if (!controller.signal.aborted) {
          setSeriesError(reason instanceof Error ? reason.message : 'Series could not be loaded.');
          setSeriesContext(null);
        }
      } finally {
        if (!controller.signal.aborted) setSeriesLoading(false);
      }
    })();
    return () => controller.abort();
  }, [document.id, seriesReload, paymentEvidenceOnly, refreshKey]);

  const related = useMemo(
    () => relationships.filter((relationship) => relationship.related_document),
    [relationships],
  );
  const unavailableRelationships = relationships.filter((relationship) => !relationship.related_document);
  const otherEvidence = additionalEvidence.filter((item) => !relationships.some((relationship) => (
    relationship.source_document_id === item.document_id || relationship.target_document_id === item.document_id
  )));
  const combinedSuggestions = [...new Map([...suggestions, ...checkSuggestions].map((candidate) => [candidate.document.id, candidate])).values()];
  const visibleSuggestions = dismissed === null ? [] : combinedSuggestions.filter(
    (candidate) => !dismissed.includes(candidate.document.id)
      && !relationships.some((relationship) => relationship.source_document_id === candidate.document.id || relationship.target_document_id === candidate.document.id),
  );
  useEffect(() => {
    if (!paymentEvidenceOnly) return;
    const controller = new AbortController();
    setPaymentAssignments(null);
    setPaymentAssignmentsError('');
    void endpoints.relationships.paymentLinks(document.id, controller.signal).then((result) => {
      if (!Array.isArray(result.pay_actions)) throw new Error('Payment actions were not returned.');
      if (!controller.signal.aborted) setPaymentAssignments(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setPaymentAssignmentsError(reason instanceof Error ? reason.message : 'Payment actions are unavailable.');
    });
    return () => controller.abort();
  }, [document.id, paymentEvidenceOnly, receiptRefresh, refreshKey]);

  useEffect(() => {
    if (!paymentEvidenceOnly || !allowAutomaticReceiptLinking || dismissed === null || loading || autoReceiptInFlight.current) return;
    const candidate = relationships.find((relationship) => {
      const related = relationship.related_document;
      return related && relationship.provenance === 'user'
        && relationship.relationship_type !== 'possible_duplicate'
        && (/\breceipts?\b/i.test(related.document_type_name || '')
          || related.document_type_name?.trim().toLowerCase() === 'check - paid')
        && !dismissed.includes(related.id) && !paymentDismissed.includes(related.id)
        && !autoReceiptAttempts.current.has(related.id)
        && !additionalEvidence.some((item) => item.document_id === related.id && item.role?.toLowerCase() === 'receipt');
    });
    const related = candidate?.related_document;
    if (!related) return;
    autoReceiptAttempts.current.add(related.id);
    autoReceiptInFlight.current = true;
    setAutoReceiptLoading(true);
    const sourceId = document.id;
    void (async () => {
      try {
        const result = await endpoints.relationships.createPaymentEvidence({
          left_document_id: document.id,
          right_document_id: related.id,
          existing_relationship_only: true,
        }) as { skipped?: boolean; completion_offer?: CompletionOffer | null; projection?: { synced?: boolean; error?: string | null } | null };
        if (currentDocumentId.current !== sourceId) return;
        if (result.skipped) {
          setAutoReceiptRetry((value) => value + 1);
          return;
        }
        setCompletionOffer(result.completion_offer || null);
        if (result.projection?.synced === false) {
          setAutoProjectionError(`Receipt linked in OWL, but Paperless sync failed: ${result.projection.error || 'Retry relationship sync.'}`);
        }
        window.dispatchEvent(new CustomEvent('owl-relationship-changed', {
          detail: { pair: [sourceId, related.id], source: dismissalEventSource.current },
        }));
        try {
          await onChanged?.();
        } catch {
          setAutoProjectionError('Receipt linked, but payment details could not be refreshed. Reload the page.');
        }
        if (currentDocumentId.current === sourceId) void load();
      } catch (reason) {
        if (currentDocumentId.current === sourceId) setAutoReceiptError(`Could not add linked receipt as payment evidence: ${reason instanceof Error ? reason.message : 'Try again.'}`);
      } finally {
        autoReceiptInFlight.current = false;
        if (currentDocumentId.current === sourceId) {
          setAutoReceiptLoading(false);
          setAutoReceiptRetry((value) => value + 1);
        }
      }
    })();
  }, [additionalEvidence, allowAutomaticReceiptLinking, autoReceiptRetry, dismissed, document.id, load, loading, onChanged, paymentDismissed, paymentEvidenceOnly, relationships]);
  const currentSeries = seriesContext?.series.find((series) => series.document_ids.includes(document.id));
  const suggestedCurrentSeries = !currentSeries
    ? seriesContext?.series.find((series) => series.id === seriesReview.result?.candidates[0]?.series_id)
    : undefined;
  const displayedSeries = currentSeries || suggestedCurrentSeries;
  const displayedSeriesId = displayedSeries?.id;
  const displayedSeriesRevision = displayedSeries?.membership_revision;
  const comparisonSeriesDocument = recentSeriesDocuments.find((item) => item.id !== document.id);
  useEffect(() => {
    setRecentSeriesDocuments([]);
    setRecentSeriesError('');
    if (!displayedSeriesId) {
      setRecentSeriesLoading(false);
      return;
    }
    const controller = new AbortController();
    setRecentSeriesLoading(true);
    void endpoints.documentSources.recentSeriesDocuments(displayedSeriesId, controller.signal)
      .then((result) => {
        if (!controller.signal.aborted) setRecentSeriesDocuments(result as SeriesDocument[]);
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setRecentSeriesError(reason instanceof Error ? reason.message : 'Recent documents could not be loaded.');
      })
      .finally(() => {
        if (!controller.signal.aborted) setRecentSeriesLoading(false);
      });
    return () => controller.abort();
  }, [displayedSeriesId, displayedSeriesRevision, document.id, recentSeriesReload]);
  const suggestedCards: Array<{ candidate: RelationshipCandidate | null; duplicate?: DuplicateMatch }> = visibleSuggestions
    .filter((candidate) => !relatedOnlyDismissed.includes(candidate.document.id))
    .map((candidate) => ({
    candidate,
    duplicate: duplicateMatches?.find((match) => match.document_id === candidate.document.id),
  }));
  if (dismissed !== null) {
    for (const duplicate of duplicateMatches ?? []) {
      if (dismissed.includes(duplicate.document_id) || relatedOnlyDismissed.includes(duplicate.document_id)
        || suggestedCards.some(({ candidate, duplicate: existing }) => (
          candidate?.document.id === duplicate.document_id || existing?.document_id === duplicate.document_id
        ))
        || relationships.some((relationship) => (
          relationship.relationship_type === 'possible_duplicate'
          && (relationship.source_document_id === duplicate.document_id || relationship.target_document_id === duplicate.document_id)
        ))) continue;
      suggestedCards.push({ candidate: null, duplicate });
    }
  }
  const timeline = useMemo(() => {
    const nodes = [
      {
        id: document.id,
        title: document.title,
        created: matchingDocument?.document_date || document.document_date || document.created,
        document_type_name: document.document_type_name,
        current: true,
        relationship: null as DocumentRelationship | null,
      },
      ...related.flatMap((relationship) => (
        relationship.related_document
          ? [{
              ...relationship.related_document,
              created: relationship.related_document.document_date || relationship.related_document.created,
              current: false,
              relationship,
            }]
          : []
      )),
    ];
    return nodes.sort((left, right) => (
      (left.created || '9999').localeCompare(right.created || '9999')
      || left.id - right.id
    ));
  }, [document, matchingDocument, related]);

  const runSearch = async () => {
    searchController.current?.abort();
    const controller = new AbortController();
    searchController.current = controller;
    setSearching(true);
    setSearched(false);
    setSearchWarning('');
    setSearchResults([]);
    try {
      const response = await endpoints.intake.relationshipCandidates(
        document.id,
        query.trim(),
        { correspondentId, documentTypeId, seriesId: searchSeriesId, amount, createdAfter, createdBefore },
        { ...(paymentEvidenceOnly ? { purpose: 'payment' as const } : {}), signal: controller.signal },
      ) as CandidateResponse;
      if (controller.signal.aborted) return;
      if (response.current_document) setMatchingDocument(response.current_document);
      setSearchResults(response.candidates);
      setSearched(true);
      if (response.scan_truncated) {
        setSearchWarning('Only the first 200 results per search were checked. Add search text or filters to narrow the results.');
      } else if (response.results_truncated) {
        setSearchWarning('Only the top matches are shown. Add search text or filters to narrow the results.');
      }
    } catch (reason) {
      if (!controller.signal.aborted) onToast(
        reason instanceof Error ? reason.message : 'Related document search failed.',
        'error',
      );
    } finally {
      if (searchController.current === controller) setSearching(false);
    }
  };

  const checkDuplicates = async () => {
    const documentId = document.id;
    const generation = ++duplicateCheckGeneration.current;
    setCheckingDuplicates(true);
    setDuplicateError('');
    setDuplicateMatches(null);
    setDuplicateCache(null);
    try {
      const result = await endpoints.duplicates.checkSingle({ document_id: documentId });
      if (generation === duplicateCheckGeneration.current) setDuplicateMatches(result.matches);
    } catch (reason) {
      if (generation === duplicateCheckGeneration.current) {
        setDuplicateError(reason instanceof Error ? reason.message : 'Duplicate check failed.');
      }
    } finally {
      if (generation === duplicateCheckGeneration.current) setCheckingDuplicates(false);
    }
  };

  const linkDuplicate = async (documentId: number) => {
    const sourceId = document.id;
    setBusyKey(`duplicate-${documentId}`);
    try {
      const result = await trackRelationshipOperation({
        documentId: sourceId, documentTitle: document.title, otherId: documentId,
        otherTitle: duplicateMatches?.find((item) => item.document_id === documentId)?.title || `Document #${documentId}`,
        verb: 'Link', relationshipType: 'possible_duplicate',
      }, async () => await endpoints.relationships.create({
        source_document_id: document.id,
        target_document_id: documentId,
        relationship_type: 'possible_duplicate',
        provenance: 'user',
        reason_codes: ['user_confirmed_possible_duplicate'],
      }) as RelationshipOperationResponse);
      if (!mounted.current || currentDocumentId.current !== sourceId) return;
      onToast(
        result.projection?.synced === false
          ? `Linked in OWL, but Paperless sync failed: ${result.projection.error || 'Retry relationship sync.'}`
          : 'Possible duplicate linked.',
        result.projection?.synced === false ? 'error' : 'success',
      );
      setDuplicateMatches((current) => {
        const remaining = current?.filter((match) => match.document_id !== documentId);
        return remaining?.length ? remaining : null;
      });
      await onChanged?.();
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === sourceId) onToast(reason instanceof Error ? reason.message : 'Possible duplicate could not be linked.', 'error');
    } finally {
      if (mounted.current && currentDocumentId.current === sourceId) setBusyKey('');
    }
  };

  const candidateType = (candidate: RelationshipCandidate): RelationshipChoice => {
    const suggestedPaymentEvidence = (
      candidate.recommendation.relationship_type === 'supports'
      && candidate.recommendation.reason_codes.some((reason) => (
        reason === 'payment_evidence' || reason === 'possible_payment_receipt' || reason === 'possible_paid_check' || reason === 'check_number_match'
      ))
    );
    const differentPeriod = document.created && candidate.document.created
      && document.created.slice(0, 7) !== candidate.document.created.slice(0, 7);
    const selected = types[candidate.document.id];
    if (selected !== undefined) return selected;
    if (suggestedPaymentEvidence) return 'payment_evidence';
    if (candidate.recommendation.relationship_type === 'same_sequence') {
      return suggestedSeries(candidate.document.id) && differentPeriod
        && !candidate.recommendation.reason_codes.includes('invoice_number_match')
        ? 'series_membership' : '';
    }
    if (candidate.recommendation.relationship_type === 'follows'
      || candidate.recommendation.relationship_type === 'supersedes'
      || candidate.recommendation.relationship_type === 'supports') return 'related';
    return candidate.recommendation.relationship_type;
  };

  const suggestedSeries = (otherId: number) => {
    const matching = (seriesContext?.series || []).filter((series) => (
      series.document_ids.includes(document.id) || series.document_ids.includes(otherId)
    ));
    return matching.length === 1 ? matching[0] : undefined;
  };

  const addToSeries = async (seriesId: string, documentIds: number[], busyId: number, fingerprint?: string) => {
    if (!seriesId) return;
    setBusyKey(`series-${busyId}`);
    const sourceId = document.id;
    try {
      const updated = fingerprint
        ? await endpoints.documentSources.confirmSeriesSuggestion(document.id, seriesId, fingerprint)
        : await endpoints.documentSources.addSeriesMembers(seriesId, documentIds) as DocumentSeries;
      if (!mounted.current || currentDocumentId.current !== sourceId) return;
      setSeriesContext((current) => current && ({
        ...current,
        series: current.series.map((series) => series.id === updated.id ? updated : series),
      }));
      if (busyId === document.id) setSeriesSelection((current) => ({ ...current, [document.id]: '' }));
      setSearchResults((current) => current.filter((candidate) => !documentIds.includes(candidate.document.id)));
      setRecentSeriesReload((value) => value + 1);
      if (documentIds.includes(document.id)) seriesReview.refresh();
      if (documentIds.includes(sourceId)) setTitleReviewSeries({
        documentId: sourceId, id: updated.id, name: updated.name,
        message: updated.title_addition?.message ?? 'Titles were not changed.',
        hasConvention: Boolean(updated.schedule?.status === 'confirmed' && updated.schedule.expectation_mode !== 'not_expected' && updated.schedule.title_convention),
      });
      onToast(`Added to ${updated.name}.`, 'success');
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === sourceId) onToast(reason instanceof Error ? reason.message : 'Series membership could not be updated.', 'error');
    } finally {
      if (mounted.current && currentDocumentId.current === sourceId) setBusyKey('');
    }
  };

  const dismissSeriesSuggestion = async (seriesId: string, fingerprint: string) => {
    const sourceId = document.id;
    setBusyKey(`dismiss-series-${seriesId}`);
    try {
      await endpoints.documentSources.dismissSeriesSuggestion(sourceId, seriesId, fingerprint);
      if (mounted.current && currentDocumentId.current === sourceId) seriesReview.refresh();
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === sourceId) onToast(
        reason instanceof Error ? reason.message : 'Series suggestion could not be dismissed.', 'error',
      );
    } finally {
      if (mounted.current && currentDocumentId.current === sourceId) setBusyKey('');
    }
  };

  const addRelationship = async (candidate: RelationshipCandidate) => {
    const sourceId = document.id;
    const selectedType = paymentEvidenceOnly ? 'payment_evidence' : candidateType(candidate);
    if (!selectedType) return;
    if (selectedType === 'series_membership') {
      const seriesId = seriesSelection[candidate.document.id] ?? suggestedSeries(candidate.document.id)?.id ?? '';
      await addToSeries(seriesId, [document.id, candidate.document.id], candidate.document.id);
      return;
    }
    const inferredType = types[candidate.document.id] === undefined && selectedType === 'related'
      ? candidate.recommendation.relationship_type
      : selectedType;
    const relationshipType: RelationshipType = inferredType === 'payment_evidence' ? 'supports' : inferredType;
    const directional = relationshipType === 'follows' || relationshipType === 'supersedes';
    const sourceDocumentId = directional
      ? candidate.recommendation.source_document_id
      : document.id;
    const targetDocumentId = directional
      ? candidate.recommendation.target_document_id
      : candidate.document.id;
    setBusyKey(`add-${candidate.document.id}`);
    try {
      const response = await trackRelationshipOperation({
        documentId: sourceId, documentTitle: document.title,
        otherId: candidate.document.id, otherTitle: candidate.document.title,
        verb: 'Link', relationshipType, sourceDocumentId,
        ...(paymentEvidenceOnly ? { paymentEvidence: {
          paymentDocumentId: candidate.document.id,
          invoiceDocumentId: sourceId,
          status: 'posted' as const,
          ...(paymentActionChoices[candidate.document.id] ? { actionId: Number(paymentActionChoices[candidate.document.id]) } : {}),
        } } : {}),
      }, async () => (
        selectedType === 'payment_evidence'
          ? await endpoints.relationships.createPaymentEvidence({
              left_document_id: sourceId, right_document_id: candidate.document.id,
              ...(paymentEvidenceOnly && paymentActionChoices[candidate.document.id]
                ? { action_id: Number(paymentActionChoices[candidate.document.id]) } : {}),
              ...(paymentEvidenceOnly && distinctPayments[candidate.document.id]
                ? { confirm_distinct_payment: true } : {}),
            })
          : await endpoints.relationships.create({
          source_document_id: sourceDocumentId,
          target_document_id: targetDocumentId,
          relationship_type: relationshipType,
          provenance: 'user',
          confidence: candidate.recommendation.confidence,
          reason_codes: candidate.recommendation.reason_codes,
          priority_adjustment: candidate.recommendation.priority_adjustment,
          priority_explanation: candidate.recommendation.priority_explanation,
            })
      ) as RelationshipOperationResponse & { completion_offer?: CompletionOffer | null; counted?: boolean; count_reason?: string | null });
      if (!mounted.current || currentDocumentId.current !== sourceId) return;
      if (response.completion_offer) setCompletionOffer(response.completion_offer);
      const projection = response.projection;
      onToast(
        projection?.synced === false
          ? `Linked in OWL, but Paperless sync failed: ${projection.error || 'Retry relationship sync.'}`
          : selectedType === 'payment_evidence' && !response.counted
            ? `${candidate.document.title} linked, but not assigned to a payment${response.count_reason ? ` (${response.count_reason.replaceAll('_', ' ')})` : ''}.`
            : `${candidate.document.title} linked${selectedType === 'payment_evidence' ? ' as payment evidence' : ''}.`,
        projection?.synced === false ? 'error' : 'success',
      );
      setSearchResults((current) => current.filter(
        (item) => item.document.id !== candidate.document.id,
      ));
      if (paymentEvidenceOnly) {
        await load();
        setReceiptRefresh((value) => value + 1);
      }
      await onChanged?.();
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === sourceId) onToast(reason instanceof Error ? reason.message : 'Save not confirmed. Check the document before retrying.', 'error');
    } finally {
      if (mounted.current && currentDocumentId.current === sourceId) setBusyKey('');
    }
  };

  const completeObligation = async () => {
    if (!completionOffer) return;
    setBusyKey(`complete-${completionOffer.action_id}`);
    try {
      await endpoints.actionQueue.updateAction(String(completionOffer.action_id), {
        version: completionOffer.action_version,
        status: 'completed',
      });
      setCompletionOffer(null);
      onToast('Payment obligation marked done.');
      await onChanged?.();
    } catch (reason) {
      onToast(
        reason instanceof Error ? reason.message : 'The payment obligation could not be completed.',
        'error',
      );
    } finally {
      setBusyKey('');
    }
  };

  const assignPaymentDocument = async (proof: RelatedDocument) => {
    const actionId = Number(paymentActionChoices[proof.id]);
    if (!actionId) return;
    setBusyKey(`assign-${proof.id}`);
    try {
      const response = await trackRelationshipOperation({
        documentId: document.id, documentTitle: document.title,
        otherId: proof.id, otherTitle: proof.title, verb: 'Link',
        relationshipType: 'supports', sourceDocumentId: proof.id,
        paymentEvidence: { paymentDocumentId: proof.id, invoiceDocumentId: document.id, status: 'posted', actionId },
      }, async () => await endpoints.relationships.createPaymentEvidence({
        left_document_id: document.id, right_document_id: proof.id, action_id: actionId,
        ...(distinctPayments[proof.id] ? { confirm_distinct_payment: true } : {}),
      }) as RelationshipOperationResponse & { counted?: boolean; count_reason?: string | null });
      if (!mounted.current || currentDocumentId.current !== document.id) return;
      onToast(response.counted ? 'Payment document assigned.' : `Payment document remains unassigned${response.count_reason ? ` (${response.count_reason.replaceAll('_', ' ')})` : ''}.`,
        response.counted ? 'success' : 'error');
      setReceiptRefresh((value) => value + 1);
      await onChanged?.();
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === document.id) {
        onToast(reason instanceof Error ? reason.message : 'Assignment not confirmed. Check the document before retrying.', 'error');
      }
    } finally {
      if (mounted.current && currentDocumentId.current === document.id) setBusyKey('');
    }
  };

  const removeRelationship = async (relationship: DocumentRelationship) => {
    const sourceId = document.id;
    const otherId = relationship.source_document_id === sourceId ? relationship.target_document_id : relationship.source_document_id;
    setBusyKey(`remove-${relationship.id}`);
    try {
      const response = await trackRelationshipOperation({
        documentId: sourceId, documentTitle: document.title, otherId,
        otherTitle: relationship.related_document?.title || `Document #${otherId}`,
        verb: 'Remove', relationshipId: relationship.id,
      }, async () => await endpoints.relationships.remove(relationship.id) as RelationshipOperationResponse);
      if (!mounted.current || currentDocumentId.current !== sourceId) return;
      setRelationships((current) => current.filter((item) => item.id !== relationship.id));
      onToast(
        response.projection?.synced === false
          ? `Removed in OWL, but Paperless sync failed: ${response.projection.error || 'Retry relationship sync.'}`
          : 'Document link removed.',
        response.projection?.synced === false ? 'error' : 'success',
      );
      await onChanged?.();
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === sourceId) onToast(reason instanceof Error ? reason.message : 'Removal not confirmed. Check the document before retrying.', 'error');
    } finally {
      if (mounted.current && currentDocumentId.current === sourceId) setBusyKey('');
    }
  };

  const confirmPaymentRelationship = async (relationship: DocumentRelationship) => {
    setBusyKey(`confirm-${relationship.id}`);
    try {
      const response = await endpoints.relationships.confirmPaymentEvidence(relationship.id) as {
        relationship: DocumentRelationship;
      };
      if (!mounted.current || currentDocumentId.current !== document.id) return;
      setRelationships((current) => current.map((item) => (
        item.id === relationship.id ? response.relationship : item
      )));
      onToast('Automatic payment-evidence suggestion confirmed. Paperless fields were not changed.', 'success');
      await onChanged?.();
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === document.id) {
        onToast(reason instanceof Error ? reason.message : 'Payment-evidence suggestion could not be confirmed.', 'error');
      }
    } finally {
      if (mounted.current && currentDocumentId.current === document.id) setBusyKey('');
    }
  };

  const reviewLegacyReceipt = async (
    receipt: LinkedEvidence,
    action: 'confirm' | 'reject',
  ) => {
    const actionId = receipt.action_id ?? paymentActionId;
    if (
      actionId == null
      || !receipt.payment_evidence_case_id
      || receipt.payment_evidence_case_revision == null
    ) {
      onToast('This receipt suggestion is not ready for review. Refresh payment evidence and try again.', 'error');
      return;
    }
    setBusyKey(`receipt-review-${receipt.document_id}`);
    try {
      await endpoints.actionQueue.reviewLegacyReceipt(
        actionId,
        receipt.document_id,
        {
          action,
          expected_revision: receipt.payment_evidence_case_revision,
          idempotency_key: `owl-legacy-receipt-${action}:${actionId}:${receipt.document_id}:${receipt.payment_evidence_case_revision}`,
        },
      );
      if (!mounted.current || currentDocumentId.current !== document.id) return;
      onToast(
        action === 'confirm'
          ? 'Automatic receipt suggestion confirmed as payment evidence.'
          : 'Receipt suggestion dismissed as payment evidence; the document link is preserved.',
        'success',
      );
      await onChanged?.();
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === document.id) {
        onToast(reason instanceof Error ? reason.message : 'Receipt suggestion could not be reviewed.', 'error');
      }
    } finally {
      if (mounted.current && currentDocumentId.current === document.id) setBusyKey('');
    }
  };

  const retryProjection = async (relationship: DocumentRelationship) => {
    const sourceId = document.id;
    const otherId = relationship.source_document_id === sourceId ? relationship.target_document_id : relationship.source_document_id;
    setBusyKey(`sync-${relationship.id}`);
    try {
      await trackRelationshipOperation({
        documentId: sourceId, documentTitle: document.title, otherId,
        otherTitle: relationship.related_document?.title || `Document #${otherId}`,
        verb: 'Sync', relationshipId: relationship.id,
      }, async () => await endpoints.relationships.retryProjection(relationship.id) as RelationshipOperationResponse);
    } catch (reason) {
      if (mounted.current && currentDocumentId.current === sourceId) onToast(reason instanceof Error ? reason.message : 'Paperless sync could not be confirmed.', 'error');
    } finally {
      if (mounted.current && currentDocumentId.current === sourceId) setBusyKey('');
    }
  };

  const changeDismissal = async (otherId: number, restore = false, scope: 'related' | 'related_only' | 'payment' = 'related') => {
    setBusyKey(`${restore ? 'restore' : 'dismiss'}-${otherId}`);
    try {
      if (restore) {
        await endpoints.intake.restoreRelationship(document.id, otherId, scope);
        onToast(`Suggestion for document #${otherId} restored.`, 'success');
      } else {
        await endpoints.intake.dismissRelationship(document.id, otherId, scope === 'related_only' ? 'related' : scope);
        onToast(scope === 'payment'
          ? 'Payment evidence suggestion dismissed. The document may still be related.'
          : 'Related and payment evidence suggestions dismissed. You can still find the document with search.', 'success');
      }
      if (scope === 'payment') {
        setPaymentDismissed((current) => restore ? current.filter((id) => id !== otherId) : [...current, otherId]);
      } else {
        setDismissed((current) => restore ? current?.filter((id) => id !== otherId) ?? [] : [...(current ?? []), otherId]);
        if (restore) setRelatedOnlyDismissed((current) => current.filter((id) => id !== otherId));
      }
      if (restore) void load();
      window.dispatchEvent(new CustomEvent('owl-relationship-changed', {
        detail: { pair: [document.id, otherId], source: dismissalEventSource.current },
      }));
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : 'Suggestion could not be updated.', 'error');
    } finally {
      setBusyKey('');
    }
  };

  const candidateCard = (candidate: RelationshipCandidate | null, suggested: boolean, duplicate?: DuplicateMatch) => {
    const cardDocument: RelatedDocument | null = candidate?.document ?? (duplicate ? {
      id: duplicate.document_id,
      title: duplicate.title || `Document #${duplicate.document_id}`,
      document_date: duplicate.document_date,
      thumbnail_url: endpoints.documents.thumbnailUrl(duplicate.document_id),
      preview_url: endpoints.documents.previewUrl(duplicate.document_id),
    } : null);
    if (!cardDocument) return null;
    const selectedType = candidate
      ? duplicate ? types[cardDocument.id] ?? 'possible_duplicate' : candidateType(candidate)
      : 'possible_duplicate';
    const seriesSuggestion = suggestedSeries(cardDocument.id);
    const selectedSeries = seriesSelection[cardDocument.id] ?? seriesSuggestion?.id ?? '';
    const alreadyInSeries = seriesContext?.series.some((series) => (
      series.id === selectedSeries && series.document_ids.includes(document.id)
      && series.document_ids.includes(cardDocument.id)
    ));
    const uncertain = operations.some((item) => item.state === 'unknown'
      && [item.documentId, item.otherId].includes(document.id)
      && [item.documentId, item.otherId].includes(cardDocument.id));
    const matchDetails = [
      candidate?.recommendation.reason_codes.includes('series_payment_not_applicable')
        ? 'The related series is marked as not requiring payment, so this match ranks lower.' : null,
      candidate?.recommendation.reason_codes.includes('ocr_payment_account_series_match')
        ? 'The receipt mentions an account linked to this document’s series. Review the match.' : null,
      candidate?.recommendation.reason_codes.includes('receipt_near_due_date')
        ? 'Receipt date is near the document’s due date.' : null,
      candidate?.recommendation.reason_codes.includes('receipt_after_document_date')
        ? 'Receipt date follows the document date.' : null,
      candidate?.recommendation.reason_codes.includes('receipt_before_document_date')
        ? 'Receipt predates the document; it may still be related.' : null,
    ].filter((detail): detail is string => Boolean(detail));
    return (
      <article className={`intake-related-candidate${duplicate ? ' is-duplicate' : ''}`} key={cardDocument.id}>
        <button
          type="button"
          className="intake-related-thumb"
          aria-label={`View ${cardDocument.title}`}
          onClick={() => setPreview(cardDocument)}
        >
          <img src={cardDocument.thumbnail_url} alt="" loading="lazy" />
          <span><Eye size={14} /> View</span>
        </button>
        <div className="intake-related-copy">
          <div className="intake-related-title-row">
            <div className="intake-related-title-copy">
              <strong>{cardDocument.title}</strong>
              <DocumentTypeBadge document={cardDocument} />
            </div>
            {candidate?.medical_match ? <span className="related-relationship-badge">{
              candidate.recommendation.reason_codes.includes('possible_eob') ? 'Possible EOB' : 'Possible medical bill'
            }</span> : null}
            {candidate?.recommendation.reason_codes.includes('possible_payment_receipt')
              ? <span className="related-relationship-badge tone-payment">Suggested payment evidence</span>
              : null}
            {duplicate ? <span className="related-relationship-badge tone-duplicate">Possible duplicate</span> : null}
            <div className="intake-related-header-controls">
              {candidate && !candidate.medical_match ? <RelationshipConfidence confidence={candidate.recommendation.confidence} reasons={candidate.recommendation.reason_codes} /> : null}
              {duplicate ? <Button size="sm" onClick={() => setComparisonDocument({ id: cardDocument.id })}>Compare</Button> : null}
              {suggested ? (
                <Button size="sm" variant="ghost" aria-label={`Not related: ${cardDocument.title}`} disabled={Boolean(busyKey)} onClick={() => void changeDismissal(cardDocument.id)}>
                  Not related
                </Button>
              ) : null}
              <div className="related-relationship-split">
                <Button
                  size="sm"
                  variant="primary"
                  aria-label={selectedType === 'series_membership' ? (alreadyInSeries ? 'Already in series' : 'Add to series') : 'Add link'}
                  aria-description={selectedType ? `${RELATIONSHIP_OPTIONS.find((option) => option.value === selectedType)?.label} for ${cardDocument.title}` : 'Choose a relationship first'}
                  disabled={Boolean(busyKey) || uncertain || !selectedType || (selectedType === 'series_membership' && (!selectedSeries || alreadyInSeries))}
                  onClick={() => {
                    if (duplicate && selectedType === 'possible_duplicate') void linkDuplicate(cardDocument.id);
                    else if (candidate) void addRelationship(candidate);
                  }}
                >
                  <Link2 size={14} aria-hidden="true" />
                  {busyKey === `add-${cardDocument.id}` || busyKey === `duplicate-${cardDocument.id}` || busyKey === `series-${cardDocument.id}`
                    ? 'Linking…'
                    : selectedType === 'series_membership' ? (alreadyInSeries ? 'Member' : 'Series')
                      : selectedType === 'payment_evidence' ? 'Payment'
                        : selectedType === 'possible_duplicate' ? 'Duplicate'
                          : selectedType === 'related' ? 'Related' : 'Choose'}
                </Button>
                <Popover.Root>
                  <Popover.Trigger asChild>
                    <Button size="sm" variant="primary" aria-label={`Relationship type for ${cardDocument.title}`}
                      title="Choose relationship type" disabled={Boolean(busyKey) || uncertain}><ChevronDown size={14} aria-hidden="true" /></Button>
                  </Popover.Trigger>
                  <Popover.Portal>
                    <Popover.Content className="related-type-menu" sideOffset={4} align="end" collisionPadding={12}
                      aria-label={`Relationship type for ${cardDocument.title}`}>
                      <div role="group" aria-label={`Choose relationship for ${cardDocument.title}`}>
                        {RELATIONSHIP_OPTIONS.filter((option) => candidate || option.value === 'possible_duplicate').map((option) =>
                          <Popover.Close asChild key={option.value}>
                            <button type="button" aria-pressed={selectedType === option.value}
                              onClick={() => setTypes((current) => ({ ...current, [cardDocument.id]: option.value }))}>
                              <RelationshipSwatch value={option.value} label={option.label} />
                            </button>
                          </Popover.Close>)}
                      </div>
                    </Popover.Content>
                  </Popover.Portal>
                </Popover.Root>
              </div>
            </div>
          </div>
          <RelatedDocumentDetails document={cardDocument} current={matchingDocument || document} reasons={candidate?.recommendation.reason_codes} />
          {candidate?.recommendation.reason_codes.includes('possible_receipt_statement')
            ? <p className="intake-related-warning">Receipt and statement: possible relationship; review before linking.</p>
            : null}
          {candidate?.recommendation.reason_codes.includes('currency_mismatch')
            ? <p className="intake-related-warning">Currencies differ; matching amounts may not represent the same payment.</p>
            : null}
          {candidate?.recommendation.reason_codes.includes('matches_recorded_payment_remainder')
            ? <p className="intake-related-warning">The amount matches the balance after recorded payments. Check that this is a separate payment.</p>
            : candidate?.recommendation.reason_codes.includes('possible_partial_payment') && !candidate.partial_payment_partner_ids?.length
              ? <p className="intake-related-warning">The smaller amount could be a partial payment or a purchase; review the documents.</p>
              : null}
          {candidate?.partial_payment_partner_ids?.length
            ? <p className="intake-related-warning">This amount and one of {candidate.partial_payment_partner_ids.map((id) => `#${id}`).join(', ')} add up to the balance. Check they are distinct payments, not purchases or duplicates.</p>
            : null}
          {matchDetails.length ? <details className="intake-related-match-details">
            <summary>Match details</summary>
            {matchDetails.map((detail) => <p key={detail}>{detail}</p>)}
          </details> : null}
          {candidate?.medical_match ? <details className="related-confidence">
            <summary>Medical match score {Math.round(candidate.medical_match.score)}% · review required</summary>
            <p>EOB: {candidate.medical_match.eob?.provider_name || 'Provider unavailable'} · Service {medicalServiceDate(candidate.medical_match.eob)}</p>
            <p>Bill: {candidate.medical_match.bill?.provider_name || 'Provider unavailable'} · Service {medicalServiceDate(candidate.medical_match.bill)}</p>
            <div>{medicalMatchFactors(candidate.medical_match.breakdown).map((factor) => (
              <span key={factor.key}>{factor.label}: {factor.pct === null ? 'Unavailable' : `${factor.pct}%`} ({factor.weight})</span>
            ))}</div>
          </details> : null}
          {duplicate ? (
            <div className="intake-duplicate-evidence">
              {relationships.some((relationship) => relationship.source_document_id === cardDocument.id || relationship.target_document_id === cardDocument.id)
                ? <span>Already related</span> : null}
              {duplicate.reasons.map((reason) => <span key={reason}>{reason}</span>)}
              {duplicate.actions.map((action) => (
                <span key={action.action_id}>
                  <a href={`/actions/${action.action_id}`}>{action.action_type}: {action.title}</a> ({action.status})
                </span>
              ))}
            </div>
          ) : null}
          <div className="intake-related-candidate-actions">
            {selectedType === 'series_membership' ? (
              <select
                aria-label={`Recurring series for ${cardDocument.title}`}
                value={selectedSeries}
                onChange={(event) => setSeriesSelection((current) => ({ ...current, [cardDocument.id]: event.target.value }))}
              >
                <option value="">Choose a series</option>
                {(seriesContext?.series || []).map((series) => (
                  <option value={series.id} key={series.id}>
                    {series.name}{series.id === seriesSuggestion?.id ? ' (suggested)' : ''}
                  </option>
                ))}
              </select>
            ) : null}
          </div>
          {uncertain ? <p role="status" className="intake-related-search-hint">An earlier save is unconfirmed. Use Check status above before retrying.</p> : null}
          {selectedType === 'series_membership' ? (
            <p className="intake-related-search-hint">
              Adds both documents to the selected reviewed series. Review the match before adding.
              {seriesSuggestion && selectedSeries === seriesSuggestion.id ? ' This series already contains one of the documents.' : ''}
              {!seriesLoading && !seriesContext?.series.length ? ' Create a series in Sources first.' : ''}
            </p>
          ) : null}
        </div>
      </article>
    );
  };

  const cardDocument = (card: typeof suggestedCards[number]): RelatedDocument | null => card.candidate?.document ?? (card.duplicate ? {
    id: card.duplicate.document_id, title: card.duplicate.title || `Document #${card.duplicate.document_id}`,
    document_date: card.duplicate.document_date,
    thumbnail_url: endpoints.documents.thumbnailUrl(card.duplicate.document_id),
    preview_url: endpoints.documents.previewUrl(card.duplicate.document_id),
  } : null);
  const filteredRelationships = relationships.filter((item) => (!linkedTypeFilter || (item.related_document?.document_type_name || 'Type not set') === linkedTypeFilter)
    && (!linkedRelationshipFilter || relationshipLabel(item) === linkedRelationshipFilter));
  const filteredRelated = filteredRelationships.filter((item) => item.related_document)
    .sort((left, right) => sortDocuments(left.related_document!, right.related_document!, linkedLayout === 'timeline' ? 'oldest' : linkedSort));
  const filteredSuggestions = suggestedCards.filter((card) => {
    const other = cardDocument(card);
    const kind = card.duplicate ? (other ? types[other.id] ?? 'possible_duplicate' : '')
      : card.candidate ? candidateType(card.candidate) : '';
    const date = documentDay(other?.document_date || other?.created);
    return other && (!suggestionTypeFilter || (other.document_type_name || 'Type not set') === suggestionTypeFilter)
      && (!suggestionRelationshipFilter || kind === suggestionRelationshipFilter)
      && (!suggestionCorrespondent || (other.correspondent_name || 'Not set') === suggestionCorrespondent)
      && (!suggestionAfter || (date !== null && date >= (documentDay(suggestionAfter) ?? Infinity)))
      && (!suggestionBefore || (date !== null && date <= (documentDay(suggestionBefore) ?? -Infinity)));
  }).sort((left, right) => suggestionSort === 'recommended' ? 0
    : suggestionSort === 'confidence' ? (right.candidate?.recommendation.confidence ?? -1) - (left.candidate?.recommendation.confidence ?? -1)
      : sortDocuments(cardDocument(left)!, cardDocument(right)!, suggestionSort));

  const dismissVisibleBatch = async (selectedIds?: number[]) => {
    const sourceId = document.id;
    const ids = [...new Set(selectedIds ?? filteredSuggestions.flatMap((card) => {
      const other = cardDocument(card);
      return other ? [other.id] : [];
    }))];
    if (!ids.length || (dismissalBatch && dismissalBatch.status !== 'undoable') || dismissalBatchError) return;
    let operationId: string;
    try {
      operationId = crypto.randomUUID();
      sessionStorage.setItem(batchStorageKey, operationId);
    } catch {
      setDismissalBatchError('Bulk dismissal requires browser storage and a secure context to recover its status.');
      return;
    }
    setDismissalBatch({ documentId: sourceId, operationId, status: 'checking', count: 0 });
    try {
      await endpoints.intake.dismissRelationshipBatch(sourceId, { operation_id: operationId, scope: batchScope, document_ids: ids });
      if (!mounted.current || currentDocumentId.current !== sourceId) return;
      window.dispatchEvent(new CustomEvent('owl-relationship-changed', {
        detail: { pair: [sourceId, ...ids], source: dismissalEventSource.current },
      }));
      await refreshDismissalBatch(operationId);
    } catch {
      if (mounted.current && currentDocumentId.current === sourceId) {
        setDismissalBatch({ documentId: sourceId, operationId, status: 'unknown', count: 0 });
        setDismissalBatchError('The dismissal status is not confirmed. Check saved status before making another bulk dismissal.');
      }
    }
  };

  const undoDismissalBatch = async () => {
    if (!dismissalBatch || dismissalBatch.documentId !== document.id) return;
    const { operationId, documentId: sourceId } = dismissalBatch;
    setDismissalBatch({ ...dismissalBatch, status: 'checking' });
    try {
      const result = await endpoints.intake.undoRelationshipDismissalBatch(sourceId, operationId);
      if (!mounted.current || currentDocumentId.current !== sourceId) return;
      window.dispatchEvent(new CustomEvent('owl-relationship-changed', {
        detail: { pair: [sourceId, ...result.added_ids], source: dismissalEventSource.current },
      }));
      await refreshDismissalBatch(operationId);
    } catch {
      if (mounted.current && currentDocumentId.current === sourceId) {
        setDismissalBatch({ documentId: sourceId, operationId, status: 'unknown', count: 0 });
        setDismissalBatchError('Undo is not confirmed. Check saved status before trying again.');
      }
    }
  };

  const linkedCard = (relationship: DocumentRelationship) => {
    const other = relationship.related_document;
    if (!other) return null;
    const automaticPaymentSuggestion = relationship.provenance === 'automatic'
      && relationship.relationship_type === 'supports'
      && isPaymentEvidence(relationship.reason_codes);
    const kind = relationshipLabel(relationship);
    const tone = relationshipTone(kind === 'Payment receipt / evidence' ? 'payment_evidence' : relationship.relationship_type);
    return <article className={`intake-related-document related-linked-card tone-${tone}`} key={relationship.id}>
      <button type="button" aria-label={`View ${other.title}`} onClick={() => setPreview(other)}>
        <img src={other.thumbnail_url} alt="" loading="lazy" />
        <span><Eye size={14} /> View</span>
      </button>
      <div>
        <div className="intake-related-linked-heading">
          <div className="intake-related-title-copy"><strong>{other.title}</strong><DocumentTypeBadge document={other} /></div>
          <div className="intake-related-header-controls">
            <span className={`related-relationship-badge tone-${tone}`}>{automaticPaymentSuggestion ? 'Automatic suggestion · review required' : kind}</span>
            {!automaticPaymentSuggestion ? <Button size="sm" variant="ghost" aria-label={`Remove relationship to ${other.title}`} disabled={Boolean(busyKey)}
              onClick={() => void removeRelationship(relationship)}><Trash2 size={14} /> Remove</Button> : null}
          </div>
        </div>
        <RelatedDocumentDetails document={other} current={matchingDocument || document} />
        {automaticPaymentSuggestion ? <p role="status">This existing automatic link remains in OWL until reviewed; it is not user-confirmed payment evidence.</p> : null}
        {relationship.paperless_projection_enabled && !relationship.paperless_synced ? <div className="related-sync-status">
          <span role="status" title={relationship.projection_error || undefined}>
            Saved in OWL · {relationship.projection_error ? 'Paperless sync failed' : 'Paperless sync pending'}
          </span>
          <Button size="sm" disabled={Boolean(busyKey)} onClick={() => void retryProjection(relationship)}>Retry sync</Button>
        </div> : null}
        {relationship.relationship_type === 'same_sequence' ? <>
          <span className="intake-series-note">Legacy pairwise link; not reviewed series membership.</span>
          <select aria-label={`Recurring series for linked ${other.title}`}
            value={seriesSelection[other.id] ?? suggestedSeries(other.id)?.id ?? ''}
            onChange={(event) => setSeriesSelection((current) => ({ ...current, [other.id]: event.target.value }))}>
            <option value="">Choose a series</option>
            {(seriesContext?.series || []).map((series) => <option key={series.id} value={series.id}>{series.name}</option>)}
          </select>
          <Button size="sm" disabled={Boolean(busyKey) || !(seriesSelection[other.id] ?? suggestedSeries(other.id)?.id)}
            onClick={() => void addToSeries(seriesSelection[other.id] ?? suggestedSeries(other.id)?.id ?? '', [document.id, other.id], other.id)}>Add both to series</Button>
        </> : null}
        {automaticPaymentSuggestion ? <div className="payment-receipt-actions">
          <Button size="sm" variant="primary" disabled={Boolean(busyKey)}
            onClick={() => void confirmPaymentRelationship(relationship)}><CheckCircle2 size={14} /> Confirm payment link</Button>
          <Button size="sm" variant="ghost" disabled={Boolean(busyKey)}
            onClick={() => void changeDismissal(other.id, false, 'payment')}>Not payment evidence</Button>
        </div> : null}
      </div>
    </article>;
  };

  const collectionControls = (suggested: boolean) => {
    const typeFilter = suggested ? suggestionTypeFilter : linkedTypeFilter;
    const kindFilter = suggested ? suggestionRelationshipFilter : linkedRelationshipFilter;
    const typeOptions = suggested ? suggestedCards.map((card) => cardDocument(card)?.document_type_name || 'Type not set')
      : relationships.map((item) => item.related_document?.document_type_name || 'Type not set');
    const scope = suggested ? 'suggestions' : 'linked documents';
    return <div className="related-collection-controls">
      <label>Document type<select aria-label={`Filter ${scope} by document type`} value={typeFilter}
        onChange={(event) => (suggested ? setSuggestionTypeFilter : setLinkedTypeFilter)(event.target.value)}>
        <option value="">All types</option>
        {[...new Set(typeOptions)].sort().map((type) => <option key={type}>{type}</option>)}
      </select></label>
      <label>Relationship<select aria-label={`Filter ${scope} by relationship`} value={kindFilter}
        onChange={(event) => (suggested ? setSuggestionRelationshipFilter : setLinkedRelationshipFilter)(event.target.value)}>
        <option value="">All relationships</option>
        {suggested ? RELATIONSHIP_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)
          : [...new Set(relationships.map(relationshipLabel))].sort().map((kind) => <option key={kind}>{kind}</option>)}
      </select></label>
      {suggested ? <>
        <label>Correspondent<select aria-label="Filter suggestions by correspondent" value={suggestionCorrespondent}
          onChange={(event) => setSuggestionCorrespondent(event.target.value)}>
          <option value="">All correspondents</option>
          {[...new Set(suggestedCards.map((card) => cardDocument(card)?.correspondent_name || 'Not set'))].sort()
            .map((name) => <option key={name}>{name}</option>)}
        </select></label>
        <label>On or after<input type="date" aria-label="Filter suggestions on or after" value={suggestionAfter}
          onChange={(event) => setSuggestionAfter(event.target.value)} /></label>
        <label>On or before<input type="date" aria-label="Filter suggestions on or before" value={suggestionBefore}
          onChange={(event) => setSuggestionBefore(event.target.value)} /></label>
      </> : null}
      <label>Sort<select aria-label={`Sort ${scope}`} value={!suggested && linkedLayout === 'timeline' ? 'oldest' : suggested ? suggestionSort : linkedSort}
        disabled={!suggested && linkedLayout === 'timeline'}
        onChange={(event) => (suggested ? setSuggestionSort : setLinkedSort)(event.target.value)}>
        {suggested ? <><option value="recommended">Recommended</option><option value="confidence">Confidence</option></> : null}
        <option value="newest">Newest first</option><option value="oldest">Oldest first</option>
        <option value="amount">Amount, highest first</option><option value="title">Title</option>
      </select></label>
      {!suggested ? <label>Group<select aria-label="Group linked documents" value={linkedLayout === 'timeline' ? '' : linkedGroup}
        disabled={linkedLayout === 'timeline'} onChange={(event) => setLinkedGroup(event.target.value)}>
        <option value="">None</option><option value="document_type">Document type</option><option value="relationship">Relationship</option>
      </select></label> : null}
      <span role="status">{suggested ? filteredSuggestions.length : filteredRelationships.length} of {suggested ? suggestedCards.length : relationships.length}</span>
      {typeFilter || kindFilter || (suggested && (suggestionCorrespondent || suggestionAfter || suggestionBefore)) ? <Button size="sm" variant="ghost" onClick={() => {
        (suggested ? setSuggestionTypeFilter : setLinkedTypeFilter)('');
        (suggested ? setSuggestionRelationshipFilter : setLinkedRelationshipFilter)('');
        if (suggested) {
          setSuggestionCorrespondent('');
          setSuggestionAfter('');
          setSuggestionBefore('');
        }
      }}>Clear filters</Button> : null}
    </div>;
  };

  const collectionFilter = (suggested: boolean) => {
    const active = Number(Boolean(suggested ? suggestionTypeFilter : linkedTypeFilter))
      + Number(Boolean(suggested ? suggestionRelationshipFilter : linkedRelationshipFilter))
      + (suggested ? Number(Boolean(suggestionCorrespondent)) + Number(Boolean(suggestionAfter)) + Number(Boolean(suggestionBefore)) : 0);
    const scope = suggested ? 'suggestions' : 'linked documents';
    const shown = suggested ? filteredSuggestions.length : filteredRelationships.length;
    const total = suggested ? suggestedCards.length : relationships.length;
    return <div className="related-count-filter">
      <span className="related-count">{shown} of {total}</span>
      <Popover.Root>
        <Popover.Trigger asChild>
          <button type="button" className="related-filter-trigger" aria-label={`Filter and sort ${scope}${active ? `, ${active} active` : ''}`}>
            <Filter size={15} aria-hidden="true" />{active ? <span>{active}</span> : null}
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content className="related-filter-popover" sideOffset={6} align="start" collisionPadding={12} aria-label={`Filter and sort ${scope}`}>
            {collectionControls(suggested)}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>;
  };

  const linkedGroups = new Map<string, DocumentRelationship[]>();
  for (const item of filteredRelated) {
    const key = linkedGroup === 'document_type' ? item.related_document?.document_type_name || 'Type not set'
      : linkedGroup === 'relationship' ? relationshipLabel(item) : '';
    linkedGroups.set(key, [...(linkedGroups.get(key) || []), item]);
  }

  const paymentRelationships = relationships.filter((item) => (
    item.relationship_type === 'supports' && isPaymentEvidence(item.reason_codes)
  ));
  const automaticPaymentSuggestions = paymentRelationships.filter((item) => (
    item.provenance === 'automatic'
    && !paymentDismissed.includes(
      item.source_document_id === document.id ? item.target_document_id : item.source_document_id,
    )
  ));
  const linked = paymentRelationships.filter((item) => item.provenance !== 'automatic');
  const automaticReceiptSuggestions = additionalEvidence.filter((item) => (
    item.role?.toLowerCase() === 'receipt'
    && !paymentDismissed.includes(item.document_id)
    && item.source !== 'user_link'
    && !(
      item.payment_evidence_manual_precedence
      && item.payment_evidence_state !== 'proposed'
    )
    && item.payment_evidence_state !== 'rejected'
    && item.payment_evidence_state !== 'removed'
    && item.payment_evidence_state !== 'replaced'
    && (item.action_id != null || !paymentRelationships.some((relationship) => (
      relationship.source_document_id === item.document_id
      || relationship.target_document_id === item.document_id
    )))
  ));
  const linkedReceipts = additionalEvidence.filter((item) => (
    item.role?.toLowerCase() === 'receipt'
    && !automaticReceiptSuggestions.includes(item)
    && item.payment_evidence_state !== 'rejected'
    && item.payment_evidence_state !== 'removed'
    && item.payment_evidence_state !== 'replaced'
    && (item.source === 'user_link' || (
      item.payment_evidence_state === 'active'
      && item.payment_evidence_manual_precedence
    ))
    && !paymentRelationships.some((relationship) => (
      relationship.source_document_id === item.document_id
      || relationship.target_document_id === item.document_id
    ))
  ));
  const possible = visibleSuggestions.filter((item) => item.recommendation.relationship_type === 'supports'
    && isPaymentEvidence(item.recommendation.reason_codes)
    && !paymentDismissed.includes(item.document.id)
    && !linkedReceipts.some((receipt) => receipt.document_id === item.document.id)
    && !automaticReceiptSuggestions.some((receipt) => receipt.document_id === item.document.id))
    .sort((left, right) => (
      (right.payment_evidence_rank ?? 0) - (left.payment_evidence_rank ?? 0)
      || Number(right.recommendation.reason_codes.includes('check_number_match'))
      - Number(left.recommendation.reason_codes.includes('check_number_match'))
      || right.recommendation.confidence - left.recommendation.confidence
    ));
  const receiptStatus: PaymentReceiptSummary['status'] = error || dismissalError || suggestionErrors.length || checkLookupError || autoReceiptError || linked.some((item) => !item.related_document)
    ? 'unavailable'
    : loading || checking > 0 || checkingChecks || autoReceiptLoading || dismissed === null
      ? 'loading'
      : suggestionsLimited || checkResultsLimited ? 'limited' : 'ready';
  const linkedCount = linked.length + linkedReceipts.length;
  const possibleCount = possible.length + automaticPaymentSuggestions.length + automaticReceiptSuggestions.length;
  const reviewSummaryState: QuickTriageReviewSummary['state'] = loading || dismissed === null
    ? 'loading'
    : error || dismissalError || suggestionErrors.length > 0 || duplicateError || duplicateCache?.last_check_failed
      ? 'unavailable'
      : checking > 0 || checkingDuplicates
        ? 'checking'
        : suggestionsLimited || checkResultsLimited || duplicateCache?.limited
          ? 'limited'
          : checkStopped ? 'unchecked' : 'ready';
  const dismissiblePaymentIds = [...new Set([
    ...possible.map((candidate) => candidate.document.id),
    ...automaticPaymentSuggestions.map((relationship) => relationship.source_document_id === document.id
      ? relationship.target_document_id : relationship.source_document_id),
    ...automaticReceiptSuggestions.map((item) => item.document_id),
  ])];
  const paymentSearchResults = searchResults.filter((candidate) =>
    !possible.some((item) => item.document.id === candidate.document.id)
    && !additionalEvidence.some((item) => item.document_id === candidate.document.id)
    && !relationships.some((item) => item.source_document_id === candidate.document.id || item.target_document_id === candidate.document.id));
  const dismissalBatchNotice = <>
    {dismissalBatch?.status === 'checking' ? <p role="status">Checking dismissal status…</p> : null}
    {dismissalBatch?.status === 'undoable' ? <p role="status">
      Dismissed {dismissalBatch.count} {batchScope === 'payment' ? 'payment document' : 'related'} suggestion{dismissalBatch.count === 1 ? '' : 's'}.{' '}
      <Button size="sm" variant="ghost" onClick={() => void undoDismissalBatch()}>Undo</Button>
    </p> : null}
    {dismissalBatchError ? <p role="alert">{dismissalBatchError}{' '}
      {dismissalBatch?.status === 'unknown' ? <Button size="sm" variant="ghost"
        onClick={() => void refreshDismissalBatch(dismissalBatch.operationId)}>Check saved status</Button> : null}
      {dismissalBatch?.status === 'unknown' ? <Button size="sm" variant="ghost" onClick={() => {
        if (!window.confirm('Only clear this after checking dismissed suggestions and ensuring the previous request is no longer running. Undo for that operation will no longer be available. Clear it?')) return;
        try {
          sessionStorage.removeItem(batchStorageKey);
          setDismissalBatch(null);
          setDismissalBatchError('');
          void load();
        } catch {
          setDismissalBatchError('Could not clear the pending dismissal from browser storage.');
        }
      }}>Clear after checking</Button> : null}
    </p> : null}
  </>;
  const inboxDocuments = useMemo(() => {
    if (loading || error) return [];
    return [...new Map(relationships.flatMap((relationship) => {
      const relatedDocument = relationship.related_document;
      if (!relatedDocument?.in_inbox) return [];
      const isReceipt = relationships.some((item) => item.related_document?.id === relatedDocument.id
        && item.relationship_type === 'supports' && isPaymentEvidence(item.reason_codes))
        || additionalEvidence.some((item) => item.document_id === relatedDocument.id && item.role?.toLowerCase() === 'receipt');
      return [[relatedDocument.id, { id: relatedDocument.id, title: relatedDocument.title, isReceipt }] as const];
    })).values()];
  }, [additionalEvidence, error, loading, relationships]);

  useEffect(() => {
    if (paymentEvidenceOnly) onPaymentEvidenceSummary?.({ documentId: document.id, linked: linkedCount, possible: possibleCount, status: receiptStatus, inboxDocuments });
  }, [document.id, linkedCount, possibleCount, receiptStatus, inboxDocuments, paymentEvidenceOnly, onPaymentEvidenceSummary]);

  useEffect(() => {
    if (!paymentEvidenceOnly) onReviewSummary?.({
      linked: relationships.length + otherEvidence.length,
      suggested: filteredSuggestions.length,
      state: reviewSummaryState,
    });
  }, [filteredSuggestions.length, onReviewSummary, otherEvidence.length, paymentEvidenceOnly, relationships.length, reviewSummaryState]);

  if (paymentEvidenceOnly) {
    return (
      <div className="payment-receipts">
        <div className="payment-receipts-toolbar">
          <Button size="sm" disabled={loading || checking > 0 || checkingChecks || autoReceiptLoading} onClick={() => {
            void load();
            setReceiptRefresh((value) => value + 1);
          }}>
            <RefreshCw size={14} aria-hidden="true" /> Refresh receipts
          </Button>
        </div>
        <div className="payment-documents-heading">
          <div><h3>Payment documents</h3><span>{linkedCount} linked · {possibleCount} suggested</span></div>
          <Button size="sm" aria-label={addOpen ? 'Close payment document search' : 'Find more payment documents'} onClick={() => setAddOpen((open) => !open)}>
            <Search size={15} /> {addOpen ? 'Close search' : 'Find more'}
          </Button>
        </div>
        {addOpen ? <form className="quick-triage-payment-search" onSubmit={(event) => {
          event.preventDefault();
          void runSearch();
        }}>
          <label>Search payment documents
            <input ref={searchInputRef} value={query} onChange={(event) => setQuery(event.target.value)}
              placeholder="Title, document ID, or Paperless URL" />
          </label>
          <Button size="sm" type="submit" disabled={searching || !query.trim()}>{searching ? 'Searching…' : 'Search'}</Button>
          {searchWarning ? <p role="status">{searchWarning}</p> : null}
          {searched && !paymentSearchResults.length && !searching ? <p>No additional unlinked documents found.</p> : null}
        </form> : null}
        <div ref={paymentDocumentsAnimationRef}>
        {dismissiblePaymentIds.length ? <Button size="sm" variant="ghost"
          disabled={Boolean(busyKey) || Boolean(dismissalBatch && dismissalBatch.status !== 'undoable') || Boolean(dismissalBatchError)}
          onClick={() => void dismissVisibleBatch(dismissiblePaymentIds)}>Dismiss document suggestions ({dismissiblePaymentIds.length})</Button> : null}
        {dismissalBatchNotice}
          {loading ? <p role="status">Loading linked documents…</p> : null}
          {error ? <ErrorState message={`Related documents unavailable: ${error}`} onRetry={() => void load()} /> : null}
          {checking || checkingChecks ? <p role="status">Checking for related documents…</p> : null}
          {autoReceiptLoading ? <p role="status">Adding linked receipt as payment evidence…</p> : null}
          {checkLookupError ? <p role="alert">{checkLookupError}</p> : null}
          {paymentAssignmentsError ? <p role="alert">Payment assignments unavailable: {paymentAssignmentsError} Refresh receipts to retry.</p> : null}
          {checkResultsLimited ? <p>Check document results are limited. Use Find more to search.</p> : null}
          {suggestionErrors.map((message) => <p role="alert" key={message}>{message}</p>)}
          {dismissalError ? <ErrorState message={dismissalError} onRetry={() => void load()} /> : null}
          {autoReceiptError ? (
            <ErrorState message={autoReceiptError} onRetry={() => {
              autoReceiptAttempts.current.clear();
              setAutoReceiptError('');
              setAutoReceiptRetry((value) => value + 1);
            }} />
          ) : null}
          {autoProjectionError ? <p role="alert">{autoProjectionError}</p> : null}
          {suggestionsLimited ? <p>Suggestions are limited. Use Find more to search.</p> : null}
          <h4 className="payment-receipt-group-heading">Linked documents <span>{linkedCount}</span></h4>
          {linked.map((item) => item.related_document ? (
            <article className="payment-receipt payment-receipt-linked" key={item.id}>
              <button type="button" className="payment-receipt-thumb" onClick={() => setPreview(item.related_document!)} aria-label={`View ${item.related_document.title}`}>
                <img src={item.related_document.thumbnail_url} alt="" loading="lazy" />
                <span className="related-thumbnail-label"><Eye size={14} /> View</span>
              </button>
              <div className="payment-receipt-content"><div className="payment-receipt-heading"><div className="intake-related-title-copy"><strong>{item.related_document.title}</strong><DocumentTypeBadge document={item.related_document} /></div><span className="payment-receipt-status linked"><CheckCircle2 size={13} aria-hidden="true" /> Linked</span></div>
              <RelatedDocumentDetails document={item.related_document} current={matchingDocument || document} reasons={item.reason_codes} />
                {paymentAssignments?.links.filter((link) => link.payment_document_id === item.related_document?.id
                  && link.invoice_document_id === document.id).map((link) => (
                    <div key={link.relationship_id}>
                      <p>
                        {link.counted ? `Assigned to ${link.pay_actions.filter((action) => link.counted_action_ids.includes(action.id)).map((action) => action.title).join(', ') || 'a payment action'}`
                          : link.evidence_status === 'posted' ? 'Linked; not assigned to a payment action' : `Payment ${link.evidence_status}; not counted`}
                      </p>
                      {!link.counted && link.evidence_status === 'posted' && paymentAssignments.pay_actions.length > 0 ? <>
                        <label className="payment-assignment-select">
                          Assign payment
                          <select aria-label={`Assign payment for ${item.related_document!.title}`}
                            value={paymentActionChoices[item.related_document!.id] || ''}
                            onChange={(event) => setPaymentActionChoices((current) => ({ ...current, [item.related_document!.id]: event.target.value }))}>
                            <option value="">Choose a payment</option>
                            {paymentAssignments.pay_actions.map((action) => <option value={action.id} key={action.id}>
                              {action.title}{action.amount != null ? ` · ${action.amount} ${action.currency || ''}` : ''}
                            </option>)}
                          </select>
                        </label>
                        <label className="payment-distinct-check">
                          <input type="checkbox" checked={Boolean(distinctPayments[item.related_document!.id])}
                            onChange={(event) => setDistinctPayments((current) => ({ ...current, [item.related_document!.id]: event.target.checked }))} />
                          I checked that this is a separate payment, not another document for the same payment.
                        </label>
                        <Button size="sm" disabled={Boolean(busyKey) || !paymentActionChoices[item.related_document!.id]}
                          onClick={() => void assignPaymentDocument(item.related_document!)}>Assign</Button>
                      </> : null}
                    </div>
                  ))}
                {item.related_document.in_inbox ? <div className="payment-related-signals"><span className="payment-evidence-badge review">In Inbox · review metadata</span></div> : null}
                <p>{item.reason_codes.map(reasonLabel).join(' · ')}</p>
              </div>
            </article>
          ) : (
            <p key={item.id} role="status">
              Linked document #{item.source_document_id === document.id ? item.target_document_id : item.source_document_id} was not found in Paperless. Review the link in Related.
            </p>
          ))}
          {linkedReceipts.map((item) => {
            const title = item.title || `Document #${item.document_id}`;
            return (
              <article className="payment-receipt payment-receipt-linked" key={`${item.action_id ?? paymentActionId}-${item.document_id}`}>
                <button type="button" className="payment-receipt-thumb" onClick={() => setPreview({
                  id: item.document_id, title, thumbnail_url: item.thumbnail_url || endpoints.documents.thumbnailUrl(item.document_id),
                  preview_url: item.preview_url || endpoints.documents.previewUrl(item.document_id),
                })} aria-label={`View ${title}`}>
                  <img src={item.thumbnail_url || endpoints.documents.thumbnailUrl(item.document_id)} alt="" loading="lazy" />
                  <span className="related-thumbnail-label"><Eye size={14} /> View</span>
                </button>
                <div className="payment-receipt-content"><div className="payment-receipt-heading"><div className="intake-related-title-copy"><strong>{title}</strong><DocumentTypeBadge document={{ title, document_type_name: '' }} /></div><span className="payment-receipt-status linked"><CheckCircle2 size={13} aria-hidden="true" /> Linked</span></div>
                  {item.action_title ? <p>Payment: {item.action_title}</p> : null}
                  <div className="payment-receipt-meta"><CurrentDocumentAmount documentId={item.document_id} refreshKey={`${refreshKey}:${receiptRefresh}`} /></div>
                  {inboxDocuments.some((document) => document.id === item.document_id) ? <div className="payment-related-signals"><span className="payment-evidence-badge review">In Inbox · review metadata</span></div> : null}
                </div>
              </article>
            );
          })}
          <h4 className="payment-receipt-group-heading">Suggestions <span>{possibleCount}</span></h4>
          {automaticPaymentSuggestions.map((item) => linkedCard(item))}
          {automaticReceiptSuggestions.map((item) => {
            const title = item.title || `Document #${item.document_id}`;
            const related: RelatedDocument = {
              id: item.document_id,
              title,
              document_date: item.document_summary?.document_date,
              correspondent_name: item.document_summary?.correspondent,
              document_type_name: item.document_type || item.document_summary?.document_type,
              amount: item.amount,
              thumbnail_url: item.thumbnail_url || endpoints.documents.thumbnailUrl(item.document_id),
              preview_url: item.preview_url || endpoints.documents.previewUrl(item.document_id),
            };
            return (
              <article className="payment-receipt related-linked-card" key={`legacy-receipt-${item.action_id ?? paymentActionId}-${item.document_id}-${item.payment_evidence_case_id}`}>
                <button type="button" className="payment-receipt-thumb" onClick={() => setPreview(related)} aria-label={`View ${title}`}>
                  <img src={related.thumbnail_url} alt="" loading="lazy" />
                  <span className="related-thumbnail-label"><Eye size={14} /> View</span>
                </button>
                <div className="payment-receipt-content">
                  <div className="payment-receipt-heading">
                    <div className="intake-related-title-copy"><strong>{title}</strong><DocumentTypeBadge document={related} /></div>
                    <span className="payment-receipt-status">Automatic suggestion · review required</span>
                  </div>
                  <RelatedDocumentDetails document={{ ...related, amount: null }} current={matchingDocument || document} />
                  <div className="payment-receipt-meta"><CurrentDocumentAmount documentId={item.document_id} refreshKey={`${refreshKey}:${receiptRefresh}`} /></div>
                  <p>This existing receipt association is preserved but is not confirmed payment evidence.</p>
                  {item.action_title ? <p>Payment: {item.action_title}</p> : null}
                  <div className="payment-receipt-actions">
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={Boolean(busyKey) || !(item.action_id ?? paymentActionId) || !item.payment_evidence_case_id}
                      onClick={() => void reviewLegacyReceipt(item, 'confirm')}
                    >
                      <CheckCircle2 size={14} /> Confirm receipt evidence
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={Boolean(busyKey) || !(item.action_id ?? paymentActionId) || !item.payment_evidence_case_id}
                      onClick={() => void reviewLegacyReceipt(item, 'reject')}
                    >
                      Not payment evidence
                    </Button>
                  </div>
                </div>
              </article>
            );
          })}
          {[...possible, ...(addOpen ? paymentSearchResults : [])].map((candidate, index) => (
            <Fragment key={candidate.document.id}>
            {addOpen && index === possible.length ? <h4 className="payment-receipt-group-heading">Search results <span>{paymentSearchResults.length}</span></h4> : null}
            <article className="payment-receipt" key={candidate.document.id}>
              <button type="button" className="payment-receipt-thumb" onClick={() => setPreview(candidate.document)} aria-label={`View ${candidate.document.title}`}>
                <img src={candidate.document.thumbnail_url} alt="" loading="lazy" />
                <span className="related-thumbnail-label"><Eye size={14} /> View</span>
              </button>
              <div className="payment-receipt-content"><div className="payment-receipt-heading"><div className="intake-related-title-copy"><strong>{candidate.document.title}</strong><DocumentTypeBadge document={candidate.document} /></div><div className="intake-related-header-controls">
                <RelationshipConfidence confidence={candidate.recommendation.confidence} reasons={candidate.recommendation.reason_codes} />
                <span className="payment-receipt-status">{candidate.recommendation.reason_codes.includes('possible_paid_check') || candidate.recommendation.reason_codes.includes('check_number_match') ? 'Possible check' : 'Possible receipt'}</span>
                <Button size="sm" variant="ghost" disabled={Boolean(busyKey)} onClick={() => void changeDismissal(candidate.document.id, false, 'payment')}>Not payment evidence</Button>
                <Button size="sm" variant="primary" disabled={Boolean(busyKey) || !paymentAssignments} onClick={() => void addRelationship(candidate)}>{candidate.recommendation.reason_codes.includes('possible_paid_check') || candidate.recommendation.reason_codes.includes('check_number_match') ? 'Link check' : 'Link receipt'}</Button>
              </div></div>
                <RelatedDocumentDetails document={candidate.document} current={matchingDocument || document} reasons={candidate.recommendation.reason_codes} />
                {candidate.recommendation.reason_codes.includes('currency_mismatch') ? <p className="intake-related-warning">Currencies differ; matching amounts may not represent the same payment.</p> : null}
                {candidate.recommendation.reason_codes.includes('possible_partial_payment') ? <p className="intake-related-warning">This may be a partial payment; confirm it is a distinct payment before linking.</p> : null}
                {paymentAssignments && paymentAssignments.pay_actions.length > 1 ? <label className="payment-assignment-select">
                  Payment action
                  <select aria-label={`Payment action for ${candidate.document.title}`}
                    value={paymentActionChoices[candidate.document.id] || ''}
                    onChange={(event) => setPaymentActionChoices((current) => ({ ...current, [candidate.document.id]: event.target.value }))}>
                    <option value="">Link only; leave unassigned</option>
                    {paymentAssignments.pay_actions.map((action) => <option value={action.id} key={action.id}>
                      {action.title}{action.amount != null ? ` · ${action.amount} ${action.currency || ''}` : ''}{action.due_date ? ` · ${action.due_date}` : ''}
                    </option>)}
                  </select>
                </label> : null}
                {paymentAssignments?.pay_actions.length === 1 ? <p>Will be assigned to {paymentAssignments.pay_actions[0].title}.</p> : null}
                {paymentAssignments?.pay_actions.length === 0 ? <p>No eligible payment action; this document will remain unassigned.</p> : null}
                {paymentAssignments?.pay_actions.length ? <label className="payment-distinct-check">
                  <input type="checkbox" checked={Boolean(distinctPayments[candidate.document.id])}
                    onChange={(event) => setDistinctPayments((current) => ({ ...current, [candidate.document.id]: event.target.checked }))} />
                  I checked that this is a separate payment, not another document for the same payment.
                </label> : null}
              </div>
            </article>
            </Fragment>
          ))}
          {!loading && !checking && !checkingChecks && !checkLookupError && !checkResultsLimited && !error && !dismissalError && !suggestionErrors.length && !linked.length && !linkedReceipts.length && !automaticPaymentSuggestions.length && !automaticReceiptSuggestions.length && !possible.length && !(addOpen && paymentSearchResults.length) ? <p>No linked or suggested receipts. Use Find more to search.</p> : null}
          {paymentDismissed.length ? (
            <details>
              <summary>Show dismissed payment evidence ({paymentDismissed.length})</summary>
              {paymentDismissed.map((id) => (
                <div key={id}>Document #{id} <Button size="sm" disabled={Boolean(busyKey)} onClick={() => void changeDismissal(id, true, 'payment')}>Restore</Button></div>
              ))}
            </details>
          ) : null}
          {suggestionErrors.length ? <Button size="sm" onClick={() => void load()}>Retry documents</Button> : null}
        </div>
        {completionOffer ? (
          <div className="intake-payment-completion-offer" aria-live="polite">
            <div><strong>Payment evidence linked</strong><span>{completionOffer.reason}</span><span>Mark “{completionOffer.action_title}” done?</span></div>
            <Button size="sm" disabled={Boolean(busyKey)} onClick={() => void completeObligation()}>Mark obligation done</Button>
            <Button size="sm" disabled={Boolean(busyKey)} onClick={() => setCompletionOffer(null)}>Not now</Button>
          </div>
        ) : null}
        {preview ? <DocumentViewerModal documentId={preview.id} title={preview.title} onClose={() => setPreview(null)} /> : null}
      </div>
    );
  }

  return (
    <div className={`intake-relationships-panel${compact ? ' is-compact' : ''}`}>
      {titleReviewSeries?.documentId === document.id ? (
        <div className="intake-series-note">
          <p role="status">{titleReviewSeries.message}{' '}
            <a href={`#/coverage/series/${encodeURIComponent(titleReviewSeries.id)}`}>
              Review titles in {titleReviewSeries.name}
            </a>
          </p>
          {titleReviewSeries.hasConvention ? <SeriesTitleSuggestion key={`${document.id}-${titleReviewSeries.id}`}
            documentId={document.id} seriesId={titleReviewSeries.id} refreshKey={titleSuggestionRefresh} /> : null}
        </div>
      ) : null}
      {!compact ? <div className="intake-relationships-heading">
        <div><h3>Document relationships</h3></div>
        <Button size="sm" onClick={() => setAddOpen((open) => !open)}>
          {addOpen ? <X size={15} /> : <Plus size={15} />}
          {addOpen ? 'Close search' : 'Find related'}
        </Button>
      </div> : null}

      {completionOffer ? (
        <section className="intake-payment-completion-offer" aria-live="polite">
          <CircleDollarSign size={20} aria-hidden="true" />
          <div>
            <strong>Payment evidence linked</strong>
            <span>{completionOffer.reason}</span>
            <span>Would you like to mark “{completionOffer.action_title}” done?</span>
          </div>
          <div className="intake-payment-completion-actions">
            <Button
              size="sm"
              variant="success"
              disabled={Boolean(busyKey)}
              onClick={() => void completeObligation()}
            >
              <CheckCircle2 size={14} />
              {busyKey === `complete-${completionOffer.action_id}` ? 'Marking done…' : 'Mark obligation done'}
            </Button>
            <Button
              size="sm"
              variant="ghost"
              disabled={Boolean(busyKey)}
              onClick={() => setCompletionOffer(null)}
            >
              Not now
            </Button>
          </div>
        </section>
      ) : null}

      {addOpen ? (
        <section className="intake-related-search" aria-label="Add a related document">
          <div className="intake-related-search-row">
            <label>
              <Search size={16} />
              <input
                ref={searchInputRef}
                aria-label="Search Paperless documents"
                value={query}
                placeholder="Search text, Paperless URL, or document ID"
                onChange={(event) => setQuery(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    void runSearch();
                  }
                }}
              />
            </label>
            {searching ? (
              <Button onClick={() => { searchController.current?.abort(); setSearching(false); setSearched(false); }}>
                Stop search
              </Button>
            ) : <Button onClick={() => void runSearch()}>Search</Button>}
          </div>
          <div className="intake-related-filters">
            <label>Correspondent<Select
              aria-label="Search by correspondent" classNamePrefix="related-select"
              instanceId={`search-correspondent-${document.id}`} isClearable
              isDisabled={!searchOptions}
              options={(searchOptions?.correspondents ?? []).map((item) => ({ value: String(item.id), label: item.name }))}
              value={searchOptions?.correspondents.filter((item) => String(item.id) === correspondentId).map((item) => ({ value: String(item.id), label: item.name }))[0] ?? null}
              onChange={(option) => setCorrespondentId(option?.value ?? '')} placeholder="All correspondents"
            /></label>
            <label>Document type<Select
              aria-label="Search by document type" classNamePrefix="related-select"
              instanceId={`search-type-${document.id}`} isClearable
              isDisabled={!searchOptions}
              options={(searchOptions?.document_types ?? []).map((item) => ({ value: String(item.id), label: item.name }))}
              value={searchOptions?.document_types.filter((item) => String(item.id) === documentTypeId).map((item) => ({ value: String(item.id), label: item.name }))[0] ?? null}
              onChange={(option) => setDocumentTypeId(option?.value ?? '')} placeholder="All types"
            /></label>
            <label>Series<Select
              aria-label="Search by series" classNamePrefix="related-select"
              instanceId={`search-series-${document.id}`} isClearable
              isDisabled={!searchOptions}
              options={(searchOptions?.series ?? []).map((item) => ({
                value: item.id,
                label: `${item.name} · ${searchOptions?.correspondents.find((source) => source.id === item.correspondent_id)?.name ?? `Correspondent #${item.correspondent_id}`}`,
              }))}
              value={searchSeriesId ? (() => {
                const item = searchOptions?.series.find((series) => series.id === searchSeriesId);
                return item ? { value: item.id, label: `${item.name} · ${searchOptions?.correspondents.find((source) => source.id === item.correspondent_id)?.name ?? `Correspondent #${item.correspondent_id}`}` } : null;
              })() : null}
              onChange={(option) => setSearchSeriesId(option?.value ?? '')} placeholder="All series"
            /></label>
            <label>Amount<input type="number" min="0" step="0.01" value={amount} onChange={(event) => setAmount(event.target.value)} /></label>
            <label>On or after<input type="date" value={createdAfter} onChange={(event) => setCreatedAfter(event.target.value)} /></label>
            <label>On or before<input type="date" value={createdBefore} onChange={(event) => setCreatedBefore(event.target.value)} /></label>
          </div>
          {searchOptionsError ? <ErrorState message={`Search filters unavailable: ${searchOptionsError}`} onRetry={() => setSearchOptionsReload((value) => value + 1)} /> : null}
          <p className="intake-related-search-hint">Search full text and supported custom fields. Filters narrow the Paperless search where supported; amounts are also checked afterward and missing amounts remain visible. A document ID or Paperless URL looks up that document directly.</p>
          {searchWarning ? <p role="status" className="intake-related-search-hint">{searchWarning}</p> : null}
          {searchResults.length ? (
            <div className="intake-related-candidates" ref={suggestionsAnimationRef}>
              {searchResults.map((candidate) => candidateCard(candidate, false))}
            </div>
          ) : searched && !searching ? (
            <p className="intake-related-search-hint">No unlinked documents found. Broaden the filters or try a document ID.</p>
          ) : (
            <p className="intake-related-search-hint">Confirm a link to save it in OWL and project it to Paperless.</p>
          )}
        </section>
      ) : null}

      {comparisonDocument !== null ? <DocumentComparisonDialog documentId={document.id} otherId={comparisonDocument.id}
        otherPeriod={comparisonDocument.period} onClose={() => setComparisonDocument(null)}
        onLinkChanged={async () => { await load(); onChanged?.(); }}
        onDeleted={async () => { await load(); onChanged?.(); }} /> : null}

      <section className="intake-relationship-section">
        <div className="intake-relationship-section-title">
          <FileStack size={17} />
          <h4>Linked</h4>{collectionFilter(false)}
          {related.length ? <div className="related-layout-control" role="group" aria-label="Linked document layout">
            {(['cards', 'list', 'timeline'] as const).map((layout) => <button type="button" key={layout}
              aria-pressed={linkedLayout === layout} onClick={() => setLinkedLayout(layout)}>
              {layout === 'cards' ? 'Cards' : layout === 'list' ? 'List' : 'Timeline'}
            </button>)}
          </div> : null}
        </div>
        {!loading && !error ? filteredRelationships.filter((item) => !item.related_document).map((relationship) => {
          const relatedId = relationship.source_document_id === document.id
            ? relationship.target_document_id : relationship.source_document_id;
          return (
            <div key={relationship.id} role="status">
              <span>Linked document #{relatedId} was not found in Paperless. The link remains in OWL.</span>{' '}
              <Button
                size="sm"
                variant="ghost"
                aria-label={`Remove relationship to document #${relatedId}`}
                disabled={Boolean(busyKey)}
                onClick={() => void removeRelationship(relationship)}
              >
                <Trash2 size={14} /> Remove link
              </Button>
            </div>
          );
        }) : null}
        {loading ? (
          <p role="status">Loading linked documents…</p>
        ) : error ? (
          <ErrorState message={`Related documents unavailable: ${error}`} onRetry={() => void load()} />
        ) : relationships.length && !filteredRelationships.length ? (
          <p role="status">No linked documents match these filters.</p>
        ) : related.length ? (
          linkedLayout === 'timeline' ? <ol className="intake-document-timeline related-linked-timeline">
            {timeline.filter((node) => node.current || filteredRelated.some((item) => item.id === node.relationship?.id)).map((node) => (
              <li className={node.current ? 'current' : ''} key={node.relationship?.id || `current-${node.id}`}>
                <span className="intake-timeline-marker" aria-hidden="true" />
                {node.current ? <><div className="intake-timeline-copy"><time>{formatDate(node.created)}</time>
                  <strong>{node.title}</strong><DocumentTypeBadge document={matchingDocument || document} />
                </div><span className="intake-current-badge">Current</span></> : node.relationship ? linkedCard(node.relationship) : null}
              </li>
            ))}
          </ol> : filteredRelated.length ? [...linkedGroups].map(([group, items]) => <div className="related-linked-group" key={group}>
            {group ? <h5>{group} <span>{items.length}</span></h5> : null}
            <div className={`intake-related-grid related-linked-grid is-${linkedLayout}`}>{items.map(linkedCard)}</div>
          </div>) : filteredRelationships.some((item) => !item.related_document) ? null : <p role="status">No linked documents match these filters.</p>
        ) : unavailableRelationships.length ? null : (
          <p className="intake-series-note">No linked documents yet.</p>
        )}
      </section>

      {otherEvidence.length ? <DocumentRelatedTab documents={otherEvidence} refreshKey={refreshKey} /> : null}

      <section className="intake-relationship-section intake-suggestions-section">
          <div className="intake-relationship-section-title">
            <Sparkles size={17} />
            <h4>Suggested</h4>
            {collectionFilter(true)}
            <SuggestionHelp />
            <Button size="sm" variant="ghost" disabled={!filteredSuggestions.length || Boolean(busyKey) || Boolean(dismissalBatch && dismissalBatch.status !== 'undoable') || Boolean(dismissalBatchError)}
              onClick={() => void dismissVisibleBatch()}>Dismiss visible</Button>
            <Button size="sm" onClick={() => {
              if (addOpen) searchInputRef.current?.focus();
              else setAddOpen(true);
            }}><Search size={15} /> Find more</Button>
          </div>
          {dismissalBatchNotice}
          <details className="related-more-actions"><summary>More</summary>
            <Button size="sm" variant="ghost" disabled={checkingDuplicates} onClick={() => void checkDuplicates()}>
              <Search size={15} />
              {checkingDuplicates ? 'Scanning for duplicates…' : 'Run duplicate scan'}
            </Button>
            <p className="intake-related-search-hint">Read-only scan for additional duplicate candidates. Does not link or remove documents.</p>
          </details>
          {duplicateError ? <p role="alert">{duplicateError}</p> : null}
          {duplicateCache?.last_check_failed ? <p role="alert">The latest background duplicate check failed. Stored results may be out of date; run a duplicate scan to retry.</p> : null}
          {duplicateMatches ? (
            <p role="status">{duplicateCache
              ? `Background duplicate check${duplicateCache.stale ? ' may be out of date' : ' complete'}${duplicateCache.limited ? ' · Search was limited; run a duplicate scan for more results' : ''}.`
              : duplicateMatches.length
                ? 'Duplicate check complete. New matches appear below.'
                : 'No possible matches found with the available document evidence.'}</p>
          ) : null}
          {checking ? (
            <div className="intake-related-check-status">
              <span role="status">Checking for related documents…</span>
              <Button size="sm" variant="ghost" onClick={() => {
                suggestionControllers.current.forEach((controller) => controller.abort());
                setChecking(0);
                setCheckStopped(true);
              }}>Stop checking</Button>
            </div>
          ) : checkStopped ? <p role="status">Check stopped. Existing results are shown.</p> : null}
          {suggestionErrors.map((message) => <p role="alert" key={message}>{message}</p>)}
          {ocrAccountHint ? <p className="intake-related-search-hint">OCR mentions {ocrAccountHint.name} ending {ocrAccountHint.last_four}. This is a possible account match, not a confirmed link.</p> : null}
          {!seriesLoading && seriesError ? <p role="status">Series details are unavailable; relationship suggestions remain visible. Retry in Recurring series.</p> : null}
          {!checking && (checkStopped || suggestionErrors.length > 0) ? (
            <Button size="sm" variant="ghost" onClick={() => void load()}>Check again</Button>
          ) : null}
          {dismissalError ? <ErrorState message={dismissalError} onRetry={() => void load()} /> : null}
          {suggestionsLimited ? <p className="intake-related-search-hint">Suggestions are limited. Use Find related to search for other documents.</p> : null}
          <div className="intake-related-candidates">
            {filteredSuggestions.map(({ candidate, duplicate }) => candidateCard(candidate, true, duplicate))}
          </div>
          {suggestedCards.length && !filteredSuggestions.length ? <p role="status">No suggestions match these filters.</p> : null}
          {!checking && !checkStopped && !suggestionErrors.length && !dismissalError && dismissed !== null && !suggestedCards.length ? <p>No suggestions found. Use Find related to search Paperless.</p> : null}
          {dismissed !== null && (dismissed.length || relatedOnlyDismissed.length) ? (
            <div className="intake-dismissed-suggestions">
              <Button size="sm" variant="ghost" onClick={() => setShowDismissed((value) => !value)}>
                {showDismissed ? 'Hide dismissed' : `Show dismissed (${new Set([...dismissed, ...relatedOnlyDismissed]).size})`}
              </Button>
              {showDismissed ? [...new Set([...dismissed, ...relatedOnlyDismissed])].map((id) => (
                <div key={id}>Document #{id} <Button size="sm" variant="ghost" disabled={Boolean(busyKey)} onClick={() => void changeDismissal(id, true, dismissed.includes(id) ? 'related' : 'related_only')}>Restore</Button></div>
              )) : null}
            </div>
          ) : null}
      </section>

      {!compact ? <section className="intake-relationship-section">
        <div className="intake-relationship-section-title">
          <Repeat2 size={17} />
          <div><h4>Recurring series</h4></div>
        </div>
        {seriesLoading ? <p className="intake-series-note" role="status">Checking series…</p> : seriesError ? (
          <ErrorState message={`Series unavailable: ${seriesError}`} onRetry={() => setSeriesReload((value) => value + 1)} />
        ) : !seriesContext?.correspondent_id ? (
          <p className="intake-series-note">Set a correspondent in Paperless to find a series.</p>
        ) : (
          <>
            {displayedSeries ? (
              <>
                {currentSeries ? <div className="intake-series-summary">
                  <span>In series: <a href={`#/coverage/series/${encodeURIComponent(currentSeries.id)}`}>{currentSeries.name}</a> · {currentSeries.document_ids.length} documents</span>
                </div> : null}
                {currentSeries ? <SeriesPeriodReview key={`${currentSeries.id}-${document.id}`} documentId={document.id}
                  documentDate={document.document_date || document.created} seriesId={currentSeries.id}
                  initialPeriodId={periodRetry?.documentId === document.id && periodRetry.seriesId === currentSeries.id ? periodRetry.id : undefined}
                  initialPeriodKey={periodRetry?.documentId === document.id && periodRetry.seriesId === currentSeries.id ? periodRetry.key : undefined}
                  onConfirmed={() => { setPeriodRetry(null); setTitleSuggestionRefresh((value) => value + 1); }}
                  priorMonthOnFirst={currentSeries.kind === 'statement' && currentSeries.schedule?.cadence?.frequency === 'monthly'}
                  dateSuggestionFrequency={currentSeries.schedule_review_required ? null : anchoredSuggestionFrequency(currentSeries.schedule)}
                  dateSuggestionCadence={currentSeries.schedule?.cadence}
                  annualStartMonth={currentSeries.schedule?.cadence?.annual_period_timing === 'start' ? currentSeries.schedule.cadence.anchor?.month : undefined}
                  onCheckDuplicates={() => void checkDuplicates()} onCompare={(id, period) => setComparisonDocument({ id, period })} /> : null}
                {recentSeriesLoading ? <p className="intake-series-note" role="status">Loading recent series documents…</p> : recentSeriesError ? (
                  <p className="intake-series-note" role="alert">Recent series documents unavailable: {recentSeriesError} <button type="button" className="intake-series-link" onClick={() => setRecentSeriesReload((value) => value + 1)}>Retry</button></p>
                ) : recentSeriesDocuments.some((item) => item.id !== document.id) ? (
                  <div className="intake-series-recent" aria-label="Recent series documents">
                    <span>Recent documents (not coverage)</span>
                    <ol className="intake-series-timeline">
                      {recentSeriesDocuments.filter((item) => item.id !== document.id).slice(0, 3).map((item) => (
                        <li key={item.id}>
                          <button
                            type="button"
                            aria-label={`View ${item.title}, ${formatDate(item.created)}`}
                            title={item.title}
                            onClick={() => setPreview({ ...item, thumbnail_url: '', preview_url: '' })}
                          >
                            {item.created ? formatDate(item.created) : `Undated #${item.id}`}
                          </button>
                        </li>
                      ))}
                    </ol>
                  </div>
                ) : <p className="intake-series-note">No other recent documents available.</p>}
                {currentSeries && comparisonSeriesDocument ? <Button size="sm"
                  onClick={() => setComparisonDocument({ id: comparisonSeriesDocument.id })}>Compare documents</Button> : null}
              </>
            ) : null}
            {!currentSeries && seriesReview.status === 'loading' ? <p className="intake-series-note" role="status">Checking series suggestions…</p> : null}
            {!currentSeries && seriesReview.status === 'unavailable' ? <ErrorState message={`Series suggestions unavailable: ${seriesReview.error}`} onRetry={seriesReview.refresh} /> : null}
            {!currentSeries && seriesReview.result?.limited ? <p className="intake-series-note" role="status">The check was limited; other matches may exist.</p> : null}
            {!currentSeries && seriesReview.status === 'ready' && !seriesReview.result?.candidates.length && !seriesReview.result?.limited
              ? <p className="intake-series-note">No series suggestion identified for this document.</p> : null}
            {!currentSeries ? seriesReview.result?.candidates.map((candidate) => {
              const series = seriesContext.series.find((item) => item.id === candidate.series_id);
              if (!series) return null;
              return <div className="intake-series-suggestion" key={series.id}>
                <p><strong>Possible series:</strong> <a href={`#/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</a></p>
                <p>{candidate.reasons.join(' · ')} · Compared with {candidate.evidence_document.title}. Review before confirming.</p>
                {candidate.possible_overlap ? <p>These documents have the same invoice number and may be duplicates.</p> : null}
                <div className="intake-related-candidate-actions">
                  <Button size="sm" aria-label={`Confirm membership in ${series.name}`} disabled={Boolean(busyKey)} onClick={() => void addToSeries(series.id, [document.id], document.id, candidate.fingerprint)}>
                    {busyKey === `series-${document.id}` ? 'Confirming…' : 'Confirm membership only'}
                  </Button>
                  <Button size="sm" disabled={Boolean(busyKey)} onClick={() => void dismissSeriesSuggestion(series.id, candidate.fingerprint)}>Dismiss suggestion</Button>
                  <Button size="sm" onClick={() => setComparisonDocument({ id: candidate.evidence_document.id })}>Compare documents</Button>
                  {candidate.possible_overlap ? <Button size="sm" disabled={checkingDuplicates} onClick={() => void checkDuplicates()}>Check possible duplicates</Button> : null}
                </div>
                <details>
                  <summary>Choose a period with membership</summary>
                  <SeriesPeriodReview key={`${series.id}-${document.id}`} documentId={document.id}
                    documentDate={document.document_date || document.created} seriesId={series.id} isMember={false}
                    membershipBusy={Boolean(busyKey)}
                    priorMonthOnFirst={series.kind === 'statement' && series.schedule?.cadence?.frequency === 'monthly'}
                    dateSuggestionFrequency={series.schedule_review_required ? null : anchoredSuggestionFrequency(series.schedule)}
                    dateSuggestionCadence={series.schedule?.cadence}
                    annualStartMonth={series.schedule?.cadence?.annual_period_timing === 'start' ? series.schedule.cadence.anchor?.month : undefined}
                    onConfirmMembership={() => endpoints.documentSources.confirmSeriesSuggestion(document.id, series.id, candidate.fingerprint)}
                    onMembershipBusy={(busy) => {
                      if (mounted.current && currentDocumentId.current === document.id) setBusyKey(busy ? `series-${document.id}` : '');
                    }}
                    onMembershipFinished={(updated, period, failure) => {
                      if (!mounted.current || currentDocumentId.current !== document.id) return;
                      setSeriesContext((current) => current && ({
                        ...current, series: current.series.map((item) => item.id === updated.id ? updated : item),
                      }));
                      setRecentSeriesReload((value) => value + 1);
                      seriesReview.refresh();
                      setTitleReviewSeries({
                        documentId: document.id, id: updated.id, name: updated.name,
                        message: updated.title_addition?.message ?? 'Titles were not changed.',
                        hasConvention: Boolean(updated.schedule?.status === 'confirmed' && updated.schedule.expectation_mode !== 'not_expected' && updated.schedule.title_convention),
                      });
                      setPeriodRetry(failure ? { documentId: document.id, seriesId: updated.id, ...period } : null);
                      onToast(failure ? `Membership saved, but the period confirmation could not be verified. Review the current period before retrying. ${failure}` : `Added to ${updated.name} and confirmed period ${period.key}.`, failure ? 'error' : 'success');
                    }}
                    onCheckDuplicates={() => void checkDuplicates()} onCompare={(id, period) => setComparisonDocument({ id, period })} />
                </details>
              </div>;
            }) : null}
            <details className="intake-series-manage">
              <summary>{currentSeries ? 'Manage series' : 'Choose another series'}</summary>
              {!currentSeries && seriesContext.series.some((series) => !series.document_ids.includes(document.id)) ? (
                <div className="intake-related-candidate-actions">
                  <select
                    aria-label="Recurring series for current document"
                    value={seriesSelection[document.id] || ''}
                    onChange={(event) => setSeriesSelection((current) => ({ ...current, [document.id]: event.target.value }))}
                  >
                    <option value="">Choose a series</option>
                    {seriesContext.series.filter((series) => !series.document_ids.includes(document.id)).map((series) => (
                      <option value={series.id} key={series.id}>{series.name}</option>
                    ))}
                  </select>
                  <Button size="sm" disabled={Boolean(busyKey) || !seriesSelection[document.id]} onClick={() => void addToSeries(seriesSelection[document.id], [document.id], document.id)}>
                    {busyKey === `series-${document.id}` ? 'Confirming…' : 'Confirm membership'}
                  </Button>
                </div>
              ) : null}
              <a href={currentSeries ? `#/coverage/series/${encodeURIComponent(currentSeries.id)}` : `#/correspondents-home/${seriesContext.correspondent_id}`}>Open {currentSeries ? 'series details' : 'correspondent workspace'}</a>
            </details>
          </>
        )}
      </section> : null}

      {preview ? (
        <DocumentViewerModal
          documentId={preview.id}
          title={preview.title}
          onClose={() => setPreview(null)}
        />
      ) : null}
    </div>
  );
}
