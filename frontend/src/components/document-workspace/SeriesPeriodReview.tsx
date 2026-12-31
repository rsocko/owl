import { ChevronLeft, ChevronRight } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { endpoints } from '../../lib/api';
import { documentDatePeriod } from '../../lib/documentDatePeriod';
import { formatDate, humanize, type CadenceFrequency, type CoveragePeriodReview, type DocumentSeries, type RecognitionConflict, type RecognitionReview, type SeriesDocumentAssignment, type SourceDocument } from '../../lib/documentSources';
import { type IntakeCore, type IntakeMetadataPatch, type IntakeSavePayload } from './documentDetailsModel';
import { TagList } from '../tags/TagPill';
import { SourceDocumentAmount } from '../SourceDocumentEvidence';
import { Button } from '../ui';
import { annualPeriodRange } from '../../lib/seriesTiming';
import { coverageTimelineEvidence } from '../../lib/coverageTimeline';
import '../../styles/coverage-timeline.css';

function indexNearDocument(periods: CoveragePeriodReview[], documentDate: string, frequency: CadenceFrequency | null, priorMonthOnFirst: boolean, annualStartMonth?: number, cadence?: { expected_days?: [number, number] | null; start_date?: string | null } | null): number {
  const datePeriod = documentDatePeriod(documentDate, frequency ?? 'monthly', priorMonthOnFirst, annualStartMonth, cadence);
  const samePeriod = periods.findIndex((period) => period.period_key === datePeriod);
  const nearest = samePeriod >= 0 ? samePeriod : periods.findIndex((period) => period.due_end >= documentDate);
  return nearest < 0 ? Math.max(periods.length - 1, 0) : nearest;
}

function validDocumentDate(value?: string | null): string | null {
  const reference = value?.slice(0, 10);
  if (!reference || !/^\d{4}-\d{2}-\d{2}$/.test(reference)) return null;
  const parsed = new Date(`${reference}T00:00:00Z`);
  return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === reference ? reference : null;
}

function localToday(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

function periodName(key: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(key)) {
    return new Date(`${key}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' });
  }
  const match = /^(\d{4})-(\d{2})$/.exec(key);
  if (!match || Number(match[2]) < 1 || Number(match[2]) > 12) return key;
  return new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, 1))
    .toLocaleDateString(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' });
}

function periodDateRange(key: string): string | null {
  const quarter = /^(\d{4})-Q([1-4])$/.exec(key);
  const halfYear = /^(\d{4})-H([1-2])$/.exec(key);
  const legacyHalfYear = /^(\d{4})-S(0[1-9]|1[0-2])$/.exec(key);
  const match = quarter ?? halfYear ?? legacyHalfYear;
  if (!match) return null;

  const year = Number(match[1]);
  const startMonth = quarter
    ? (Number(quarter[2]) - 1) * 3 + 1
    : halfYear
      ? (Number(halfYear[2]) - 1) * 6 + 1
      : Number(legacyHalfYear![2]);
  const monthCount = quarter ? 3 : 6;
  const start = new Date(0);
  start.setUTCHours(0, 0, 0, 0);
  start.setUTCFullYear(year, startMonth - 1, 1);
  const end = new Date(0);
  end.setUTCHours(0, 0, 0, 0);
  end.setUTCFullYear(year, startMonth - 1 + monthCount, 0);
  const format = (date: Date) => date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `${format(start)} – ${format(end)}`;
}

function expectedWindow(documentDate: string | null, period: CoveragePeriodReview) {
  const start = validDocumentDate(period.due_start);
  const end = validDocumentDate(period.due_end);
  if (!documentDate || !start || !end || start > end) return null;
  const dateMs = Date.parse(`${documentDate}T00:00:00Z`);
  const startMs = Date.parse(`${start}T00:00:00Z`);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  const days = dateMs < startMs ? (startMs - dateMs) / 86400000 : dateMs > endMs ? (dateMs - endMs) / 86400000 : 0;
  return { start, end, state: days === 0 ? 'within' : days > 30 ? 'far' : 'outside' };
}

function conflictValues(conflict: RecognitionConflict, core?: IntakeCore): { expected: string; actual: string } {
  const values = conflict.code === 'required_tags' ? core?.taxonomies.tags : core?.taxonomies.document_types;
  const name = (id: number) => values?.find((item) => item.id === id)?.name ?? `#${id}`;
  const display = (value: RecognitionConflict['actual']) => value === null ? 'None'
    : Array.isArray(value) ? value.map(name).join(', ') || 'None' : name(value);
  return { expected: display(conflict.expected), actual: display(conflict.actual) };
}

function maskedAccount(core?: IntakeCore): string | null {
  const value = core?.document.review_fields?.find((field) => field.field_key === 'account_identifier')?.value;
  const match = (typeof value === 'string' || typeof value === 'number')
    ? String(value).trim().match(/(?:ending\s+|[*•xX]{2,})([a-zA-Z0-9]{2,8})$/i) : null;
  return match ? `ending ${match[1]}` : null;
}

export default function SeriesPeriodReview({ documentId, documentDate, sourceDocument, relatedDocuments, onPreview, seriesId, isMember = true, initialPeriodId, initialPeriodKey, showDateSuggestion = true, dateSuggestionFrequency = null, dateSuggestionCadence, priorMonthOnFirst = false, annualStartMonth, suggestedPeriodKey, suggestionSource, preselectSuggestion = false, dismissedPeriods, onConfirmed, onDismissed, onCheckDuplicates, onCompare, onConfirmMembership, onMembershipFinished, onMembershipBusy, membershipBusy = false }: {
  documentId: number;
  documentDate?: string | null;
  sourceDocument?: SourceDocument;
  relatedDocuments?: SourceDocument[];
  onPreview?: () => void;
  seriesId: string;
  isMember?: boolean;
  initialPeriodId?: string;
  initialPeriodKey?: string;
  showDateSuggestion?: boolean;
  dateSuggestionFrequency?: CadenceFrequency | null;
  dateSuggestionCadence?: { expected_days?: [number, number] | null; start_date?: string | null } | null;
  priorMonthOnFirst?: boolean;
  annualStartMonth?: number;
  suggestedPeriodKey?: string | null;
  suggestionSource?: 'covered dates' | 'document date';
  preselectSuggestion?: boolean;
  dismissedPeriods?: string[];
  onConfirmed?: () => void;
  onDismissed?: () => void;
  onCheckDuplicates?: () => void;
  onCompare: (otherId: number, periodKey: string) => void;
  onConfirmMembership?: () => Promise<DocumentSeries>;
  onMembershipFinished?: (series: DocumentSeries, period: { id: string; key: string }, error?: string) => void;
  onMembershipBusy?: (busy: boolean) => void;
  membershipBusy?: boolean;
}) {
  const [periods, setPeriods] = useState<CoveragePeriodReview[] | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [primaryId, setPrimaryId] = useState<number | null>(null);
  const [windowStart, setWindowStart] = useState(0);
  const [windowSize, setWindowSize] = useState(6);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loadedDismissals, setLoadedDismissals] = useState<string[] | null>(null);
  const [loadedSuggestionEligible, setLoadedSuggestionEligible] = useState(false);
  const [assignment, setAssignment] = useState<SeriesDocumentAssignment | null>(null);
  const [moveAcknowledged, setMoveAcknowledged] = useState(false);
  const [dismissalError, setDismissalError] = useState('');
  const [dismissalRevision, setDismissalRevision] = useState(0);
  const [reviews, setReviews] = useState<Record<number, RecognitionReview> | null>(null);
  const [reviewedSelection, setReviewedSelection] = useState('');
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [reviewRevision, setReviewRevision] = useState(0);
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});
  const [cores, setCores] = useState<Record<number, IntakeCore>>({});
  const [coreErrors, setCoreErrors] = useState<Record<number, string>>({});
  const [coreRevision, setCoreRevision] = useState(0);
  const [editingType, setEditingType] = useState<number | null>(null);
  const [typeChoice, setTypeChoice] = useState('');
  const [metadataBusy, setMetadataBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [unavailableThumbnail, setUnavailableThumbnail] = useState<number | null>(null);
  const mounted = useRef(true);
  const requestId = useRef(0);
  const recoveredSelection = useRef<{ periodKey: string; primaryId: number } | null>(null);
  const attemptedRecovery = useRef(false);
  const suggestionSelectionHandled = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const sizeRef = useRef(6);
  const positionRef = useRef({ periods: [] as CoveragePeriodReview[], selectedId: '', documentDate: '' });
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (!isMember) return;
    let active = true;
    setAssignment(null);
    setLoadedDismissals(null);
    setLoadedSuggestionEligible(false);
    setDismissalError('');
    void endpoints.documentSources.seriesAssignments(seriesId).then((assignments) => {
      if (!active) return;
      const assignment = assignments.find((item) => item.document_id === documentId && item.is_member);
      if (!assignment) throw new Error('Series membership could not be verified.');
      setAssignment(assignment);
      setLoadedDismissals(assignment.dismissed_period_suggestions ?? []);
      setLoadedSuggestionEligible(!assignment.legacy_period && !assignment.confirmed.length
        && !assignment.candidates.length && !assignment.pending.length);
    }).catch((reason: unknown) => {
      if (active) setDismissalError(reason instanceof Error ? reason.message : 'Suggestion decisions could not be loaded.');
    });
    return () => { active = false; };
  }, [seriesId, documentId, isMember, dismissalRevision]);
  useEffect(() => {
    const element = containerRef.current;
    if (!element || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(([entry]) => {
      const next = entry.contentRect.width <= 520 ? 3 : 6;
      if (next === sizeRef.current) return;
      sizeRef.current = next;
      setWindowSize(next);
      const { periods: current, selectedId: id, documentDate: date } = positionRef.current;
      const index = current.findIndex((period) => period.id === id);
      const anchor = index >= 0 ? index : indexNearDocument(current, date, dateSuggestionFrequency, priorMonthOnFirst, annualStartMonth, dateSuggestionCadence);
      setWindowStart(next === 3 ? Math.max(0, Math.min(current.length - next, anchor - 1)) : Math.floor(anchor / next) * next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [dateSuggestionFrequency, dateSuggestionCadence, priorMonthOnFirst, annualStartMonth]);

  const loadPeriods = useCallback(async () => {
    const request = ++requestId.current;
    const today = localToday();
    const periodYear = initialPeriodKey?.match(/^\d{4}(?:-|$)/)?.[0].slice(0, 4);
    const reference = (periodYear ? `${periodYear}-01-01` : null) ?? validDocumentDate(documentDate) ?? today;
    const year = Number(reference.slice(0, 4));
    setLoading(true);
    setError('');
    setReviews(null);
    setOverrides({});
    try {
      const result = await endpoints.coverage.seriesPeriods(seriesId, `${year + 1}-12-31`, `${year - 1}-01-01`, today);
      if (mounted.current && request === requestId.current) {
        setPeriods(result);
        const requestedIndex = initialPeriodId ? result.findIndex((period) => period.id === initialPeriodId) : -1;
        const requested = requestedIndex >= 0 ? result[requestedIndex] : null;
        const recovery = recoveredSelection.current;
        const recovered = recovery
          ? result.find((period) => period.period_key === recovery.periodKey)
          : null;
        const date = validDocumentDate(documentDate);
        const resolved = recovery ? recovered : requested;
        if (recovery && !recovered) setError('The selected period is no longer available. Choose another period or review the series settings.');
        const recoveredPrimary = recovered && recovery
          && (recovery.primaryId === documentId || recovered.period_document_ids.includes(recovery.primaryId))
          ? recovery.primaryId : null;
        recoveredSelection.current = null;
        setSelectedId(isMember && resolved ? resolved.id : '');
        setPrimaryId(isMember && resolved
          ? recoveredPrimary ?? (!resolved.period_document_ids.some((id) => id !== documentId) ? documentId : null)
          : null);
        const resolvedIndex = resolved ? result.findIndex((period) => period.id === resolved.id) : -1;
        const suggestedIndex = suggestedPeriodKey ? result.findIndex((period) => period.period_key === suggestedPeriodKey) : -1;
        const index = resolvedIndex >= 0 ? resolvedIndex : suggestedIndex >= 0 ? suggestedIndex : indexNearDocument(result, date ?? reference, dateSuggestionFrequency, priorMonthOnFirst, annualStartMonth, dateSuggestionCadence);
        setWindowStart(sizeRef.current === 3
          ? Math.max(0, Math.min(result.length - 3, index - 1))
          : Math.floor(index / 6) * 6);
      }
    } catch (reason) {
      if (mounted.current && request === requestId.current) setError(reason instanceof Error ? reason.message : 'Coverage periods could not be loaded.');
    } finally {
      if (mounted.current && request === requestId.current) setLoading(false);
    }
  }, [documentDate, documentId, initialPeriodId, initialPeriodKey, isMember, seriesId, dateSuggestionFrequency, dateSuggestionCadence, priorMonthOnFirst, annualStartMonth, suggestedPeriodKey]);

  useEffect(() => {
    void loadPeriods();
  }, [loadPeriods]);

  const selected = periods?.find((period) => period.id === selectedId);
  const timeline = periods ?? [];
  positionRef.current = { periods: timeline, selectedId, documentDate: validDocumentDate(documentDate) ?? localToday() };
  const visiblePeriods = timeline.slice(windowStart, windowStart + windowSize);
  const assignedPeriod = timeline.find((period) => period.period_document_ids.includes(documentId));
  const activeAssignment = [...(assignment?.confirmed ?? []), ...(assignment?.candidates ?? [])]
    .find((item) => item.schedule_status === 'confirmed');
  const assignedKey = activeAssignment?.period_key ?? assignedPeriod?.period_key;
  const assignedIsPrimary = activeAssignment?.is_primary ?? (assignedPeriod?.fulfilled_document_id === documentId);
  const moving = Boolean(selected && assignedKey && selected.period_key !== assignedKey);
  useEffect(() => { setMoveAcknowledged(false); }, [assignedKey, selectedId]);
  const pendingPeriod = timeline.find((period) => period.pending_document_id === documentId);
  const datePeriod = suggestedPeriodKey !== undefined ? suggestedPeriodKey
    : documentDatePeriod(documentDate, dateSuggestionFrequency ?? 'monthly', priorMonthOnFirst, annualStartMonth, dateSuggestionCadence);
  const dismissals = dismissedPeriods ?? loadedDismissals;
  const suggestedPeriod = showDateSuggestion && (!isMember || (dismissals !== null && (dismissedPeriods !== undefined || loadedSuggestionEligible)))
    && !dismissals?.includes(datePeriod ?? '') && !assignedPeriod && !pendingPeriod && datePeriod
    ? timeline.find((period) => period.period_key === datePeriod && !period.schedule_review_required)
    : undefined;
  useEffect(() => {
    if (!isMember || !preselectSuggestion || initialPeriodId || suggestionSelectionHandled.current || !suggestedPeriod) return;
    suggestionSelectionHandled.current = true;
    setSelectedId(suggestedPeriod.id);
    setPrimaryId(suggestedPeriod.period_document_ids.some((id) => id !== documentId) ? null : documentId);
  }, [isMember, preselectSuggestion, initialPeriodId, suggestedPeriod, documentId]);
  const existingPrimary = selected?.fulfilled_document_id ?? null;
  const otherDocuments = selected?.period_document_ids.filter((id) => id !== documentId) ?? [];
  const reviewIds = primaryId === null ? [] : [...new Set([documentId, primaryId])];
  const reviewIdentity = `${selectedId}:${primaryId}`;
  const currentReviews = reviewedSelection === reviewIdentity ? reviews : null;
  useEffect(() => {
    let active = true;
    setReviews(null);
    setReviewedSelection('');
    setOverrides({});
    setReviewError('');
    if (loading || !selectedId || primaryId === null) {
      setReviewLoading(false);
      return () => { active = false; };
    }
    const selectedPeriodKey = selected?.period_key;
    setReviewLoading(true);
    const ids = [...new Set([documentId, primaryId])];
    void Promise.all(ids.map(async (id) => [
      id, await endpoints.coverage.recognitionWithDocumentDate(selectedId, id),
    ] as const)).then((entries) => {
      if (active) {
        setReviews(Object.fromEntries(entries));
        setReviewedSelection(`${selectedId}:${primaryId}`);
        setReviewError('');
      }
    }).catch((reason: unknown) => {
      if (active) {
        const message = reason instanceof Error ? reason.message : 'Evidence could not be reviewed.';
        setReviewError(message);
        if (message.includes('coverage occurrence not found') && selectedPeriodKey && !attemptedRecovery.current) {
          attemptedRecovery.current = true;
          recoveredSelection.current = { periodKey: selectedPeriodKey, primaryId };
          void loadPeriods();
          setReviewRevision((value) => value + 1);
        }
      }
    }).finally(() => {
      if (active) setReviewLoading(false);
    });
    return () => { active = false; };
  }, [selectedId, selected?.period_key, primaryId, documentId, reviewRevision, loading, loadPeriods]);

  useEffect(() => {
    let active = true;
    const ids = [...new Set([documentId, ...(selected?.period_document_ids ?? [])])];
    setCores({});
    setCoreErrors({});
    for (const id of ids) {
      void endpoints.intake.documentCore(id).then((result) => {
        if (active) setCores((current) => ({ ...current, [id]: result as IntakeCore }));
      }).catch((reason: unknown) => {
        if (active) setCoreErrors((current) => ({ ...current, [id]: reason instanceof Error ? reason.message : 'Document details unavailable.' }));
      });
    }
    return () => { active = false; };
  }, [documentId, selectedId, selected?.period_document_ids, coreRevision]);

  const confirm = async () => {
    if (!selected || saving || membershipBusy || loading || metadataBusy || (!assignment && (isMember || !onConfirmMembership)) || primaryId === null || !currentReviews
      || (moving && !moveAcknowledged) || reviewIds.some((id) =>
      !currentReviews[id] || (currentReviews[id].conflicts.length > 0 && !overrides[id])
    )) return;
    setSaving(true);
    if (!isMember) onMembershipBusy?.(true);
    setError('');
    setMessage('');
    let addedSeries: DocumentSeries | undefined;
    try {
      if (!isMember && onConfirmMembership) {
        addedSeries = await onConfirmMembership();
        if (!mounted.current) return;
        const assignments = await endpoints.documentSources.seriesAssignments(seriesId);
        if (!mounted.current) return;
        const added = assignments.find((item) => item.document_id === documentId && item.is_member);
        if (!added || added.legacy_period || added.confirmed.length || added.candidates.length || added.pending.length) {
          throw new Error('Membership or period assignments changed. Review the current assignments before retrying.');
        }
      }
      const acknowledged = Object.fromEntries(reviewIds.map((id) => [id, currentReviews[id].conflicts]));
      const args = [selected.id, documentId, primaryId, existingPrimary, selected.period_document_ids, currentReviews, acknowledged] as const;
      const updated = moving && assignedKey
        ? await endpoints.coverage.confirmPeriod(...args, assignedKey)
        : await endpoints.coverage.confirmPeriod(...args);
      if (addedSeries) {
        onMembershipFinished?.(addedSeries, { id: selected.id, key: selected.period_key });
        return;
      }
      if (mounted.current) {
        setPeriods((current) => current?.map((period) => period.id === updated.id
          ? { ...updated, period_document_ids: [...new Set([...period.period_document_ids, documentId])].sort((a, b) => a - b) }
          : moving && period.period_key === assignedKey
            ? { ...period, period_document_ids: period.period_document_ids.filter((id) => id !== documentId) }
            : period) ?? null);
        setAssignment(null);
        setDismissalRevision((value) => value + 1);
        setMessage(moving
          ? `Moved from ${assignedKey} to ${selected.period_key}.${assignedIsPrimary ? ` ${assignedKey} no longer has a confirmed document.` : ` The confirmed document for ${assignedKey} remains.`}`
          : 'Period confirmed. All documents are retained when a period is shared.');
        setSelectedId('');
        setPrimaryId(null);
        onConfirmed?.();
      }
    } catch (reason) {
      if (addedSeries) {
        onMembershipFinished?.(addedSeries, { id: selected.id, key: selected.period_key },
          reason instanceof Error ? reason.message : 'The period match could not be saved.');
        return;
      }
      if (mounted.current) {
        setError(`${isMember ? 'Period match could not be confirmed.' : 'Membership could not be confirmed; refresh before retrying.'} ${reason instanceof Error ? reason.message : ''}`.trim());
      }
    } finally {
      if (!isMember) onMembershipBusy?.(false);
      if (mounted.current) setSaving(false);
    }
  };

  const dismissSuggestion = async () => {
    if (!suggestedPeriod || saving || loading || metadataBusy) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      await endpoints.documentSources.dismissPeriodSuggestion(seriesId, documentId, suggestedPeriod.period_key);
      if (mounted.current) {
        suggestionSelectionHandled.current = true;
        setLoadedDismissals((current) => [...(current ?? []), suggestedPeriod.period_key]);
        setSelectedId('');
        setPrimaryId(null);
        setMessage(`Suggestion for ${periodName(suggestedPeriod.period_key)} dismissed. The document remains in the series and can still be assigned manually.`);
        onDismissed?.();
      }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'The suggestion could not be dismissed.');
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  const updateMetadata = async (id: number, conflict: RecognitionConflict, value: number | number[]) => {
    if (metadataBusy || saving || !selected || !cores[id]?.write_enabled || !currentReviews?.[id]) return;
    setMetadataBusy(true);
    setReviews(null);
    setError('');
    setMessage('');
    try {
      const latestReview = await endpoints.coverage.recognitionWithDocumentDate(selected.id, id);
      const latestConflict = latestReview.conflicts.find((item) => item.code === conflict.code);
      if (!latestConflict || JSON.stringify(latestConflict.expected) !== JSON.stringify(conflict.expected)
          || JSON.stringify(latestConflict.actual) !== JSON.stringify(conflict.actual)) {
        throw new Error('The schedule or document evidence changed. Review the refreshed evidence before editing.');
      }
      const fresh = await endpoints.intake.documentCore(id) as IntakeCore;
      if (!fresh.write_enabled) throw new Error('Paperless metadata editing is disabled.');
      const field = conflict.code === 'required_tags' ? 'tags' : 'document_type';
      const current = field === 'tags' ? fresh.document.tags : fresh.document.document_type ?? null;
      const same = Array.isArray(current) && Array.isArray(conflict.actual)
        ? [...current].sort((a, b) => a - b).join(',') === [...conflict.actual].sort((a, b) => a - b).join(',')
        : current === conflict.actual;
      if (!same) throw new Error('Document metadata changed. Retry evidence before editing.');
      let metadata: IntakeMetadataPatch;
      let base: IntakeMetadataPatch;
      if (field === 'tags' && Array.isArray(value) && Array.isArray(current)) {
        metadata = { tags: value };
        base = { tags: current };
      } else if (field === 'document_type' && typeof value === 'number' && (typeof current === 'number' || current === null)) {
        metadata = { document_type: value };
        base = { document_type: current };
      } else {
        throw new Error('Document metadata is unavailable. Refresh evidence before editing.');
      }
      const payload: IntakeSavePayload = {
        expected_modified: fresh.document.modified, metadata, base_metadata: base,
        disposition: 'save', action_versions: {}, initiated_by: 'owl-document-details',
      };
      const response = await endpoints.intake.saveDocument(id, payload) as { warnings?: Array<{ message: string }> };
      if (!mounted.current) return;
      setOverrides({});
      setEditingType(null);
      setMessage(response.warnings?.length ? `Metadata saved. ${response.warnings.map((warning) => warning.message).join(' ')}` : 'Metadata saved. Refreshing evidence.');
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'Metadata could not be saved.');
    } finally {
      if (mounted.current) {
        setCoreRevision((revision) => revision + 1);
        setReviewRevision((revision) => revision + 1);
        setMetadataBusy(false);
      }
    }
  };

  const sourceCore = cores[documentId];
  const sourceTags: Array<number | string> = sourceCore ? sourceCore.document.tags ?? [] : sourceDocument?.tags ?? [];
  const accountDisplay = sourceDocument?.account_identifier_source === 'extraction_failed' ? null
    : sourceDocument?.account_identifier_display || maskedAccount(sourceCore);
  const accountSource = sourceDocument?.account_identifier_display
    ? sourceDocument.account_identifier_source === 'extracted' ? ' · OCR'
      : sourceDocument.account_identifier_source === 'stored' ? ' · stored metadata' : '' : '';
  const comparedPeriod = selected ?? suggestedPeriod;
  const date = validDocumentDate(documentDate);
  const comparison = comparedPeriod ? expectedWindow(date, comparedPeriod) : null;
  const displayRange = (key: string) => annualStartMonth && /^\d{4}$/.test(key)
    ? annualPeriodRange(Number(key), annualStartMonth) : periodDateRange(key);
  const comparedPeriodDateRange = comparedPeriod ? displayRange(comparedPeriod.period_key) : null;
  const details = (id: number) => {
    const core = cores[id];
    const source = id === documentId ? sourceDocument : relatedDocuments?.find((item) => item.id === id);
    if (!core && !source) return coreErrors[id] ? 'Details unavailable' : 'Loading details…';
    const type = core ? core.taxonomies.document_types.find((item) => item.id === core.document.document_type)?.name
      ?? (core.document.document_type ? `Type #${core.document.document_type}` : 'Type unavailable') : source?.document_type ?? 'Type unavailable';
    const account = source?.account_identifier_source === 'extraction_failed' ? null
      : source?.account_identifier_display || maskedAccount(core);
    const created = core?.document.created ?? source?.created;
    return [core?.document.title ?? source?.title, created ? formatDate(created) : 'Date unavailable', type,
      account ? `Account ${account}` : 'Account unresolved', `#${id}`].join(' · ');
  };

  const showActions = Boolean(periods?.length && ((selected && currentReviews) || (isMember && suggestedPeriod)));

  return <div ref={containerRef} className="intake-series-period">
    {isMember ? <div className="period-source">
      <div className="period-source-heading">
        {onPreview ? <button type="button" className="period-source-thumbnail"
          aria-label={`Preview ${sourceDocument?.title ?? `document #${documentId}`}`} onClick={onPreview}>
          {unavailableThumbnail === documentId ? <span>No preview</span>
            : <img src={endpoints.statements.documentThumb(String(documentId))} alt="" onError={() => setUnavailableThumbnail(documentId)} />}
        </button> : null}
        <div><strong>{sourceCore?.document.title ?? sourceDocument?.title ?? `Document #${documentId}`}</strong>
        <p>{sourceCore ? sourceCore.taxonomies.document_types.find((item) => item.id === sourceCore.document.document_type)?.name ?? (sourceCore.document.document_type ? `Type #${sourceCore.document.document_type}` : 'Document type unavailable') : sourceDocument?.document_type ?? 'Document type unavailable'} · Paperless #{documentId}</p>
        {sourceDocument?.document_amount != null ? <p><SourceDocumentAmount document={sourceDocument} /></p> : null}</div>
        {onPreview ? <Button size="sm" aria-label={`View ${sourceDocument?.title ?? `document #${documentId}`}`} onClick={onPreview}>View document</Button> : null}
      </div>
      <div className="period-source-tags">
        <TagList tags={sourceTags} catalog={sourceCore?.taxonomies.tags} focusable />
        <span className={accountDisplay ? 'period-source-account' : 'period-source-account unresolved'}>
          {accountDisplay ? `Account ${accountDisplay}${accountSource}` : sourceDocument || sourceCore ? 'Account unresolved' : 'Account unavailable'}
        </span>
      </div>
    </div> : <p>{onConfirmMembership ? 'Optionally choose a period to confirm with membership.' : 'Confirm series membership before assigning a coverage period.'}</p>}
    {error && !showActions ? <p role="alert">{error}</p> : null}
    {dismissalError ? <p role="alert">Could not load period assignments and suggestion decisions: {dismissalError} <Button size="sm" onClick={() => setDismissalRevision((value) => value + 1)}>Retry</Button></p> : null}
    {message ? <p role="status">{message}</p> : null}
    {initialPeriodId && periods && !selected && !periods.some((period) => period.id === initialPeriodId)
      ? <p role="alert">The requested period is not available for this active schedule. Refresh or review the series settings.</p> : null}
    {!date ? <p>No valid document date is available; showing periods near today without a date-based suggestion.</p> : null}
    {periods?.length === 0 ? <p>No monitored periods are available in this date range.</p> : null}
    {periods?.length ? <>
      {isMember || onConfirmMembership ? <p className="period-next-step" aria-live="polite"><strong>Next:</strong>{' '}
        {!selected ? 'Choose a period below.'
          : otherDocuments.length > 0 && primaryId === null ? 'Choose the primary document below.'
            : reviewLoading ? 'Loading checks before confirmation.'
              : currentReviews ? 'Review any conflicts, then confirm the period match below.'
                : 'Review the period evidence below.'}
      </p> : null}
      {assignedKey ? <p>
        This document is assigned to {assignedKey} for this schedule.
        {moving && assignedIsPrimary ? ' Moving it will clear its confirmed match for that period.' : null}
      </p>
        : pendingPeriod ? <p>This document has an unverified proposal for {pendingPeriod.period_key}.</p>
          : null}
      <div className="period-evidence">
        <div><span>Document date</span><strong>{date ? formatDate(date) : 'Unavailable'}</strong></div>
        <div><span>{comparedPeriod && comparedPeriod.id === suggestedPeriod?.id ? 'Suggested period' : 'Selected period'}</span>
          <strong>{comparedPeriod ? periodName(comparedPeriod.period_key) : 'Choose a period'}</strong>
          {comparedPeriodDateRange ? <small>{comparedPeriodDateRange}</small>
            : comparedPeriod && periodName(comparedPeriod.period_key) !== comparedPeriod.period_key ? <small>{comparedPeriod.period_key}</small> : null}
        </div>
      </div>
      {comparedPeriod ? <p className={`period-window ${comparison?.state ?? 'unknown'}`}>
        <strong>{!comparison ? 'Expected window unavailable' : comparison.state === 'within' ? 'Within expected window' : comparison.state === 'far' ? 'Far outside expected window' : 'Outside expected window'}</strong>
        {comparison ? <> · {formatDate(comparison.start)} – {formatDate(comparison.end)}</> : null}
      </p> : null}
      <fieldset className="intake-period-timeline" disabled={saving || membershipBusy || loading || metadataBusy}>
        <legend>Choose a coverage period · {periods[0].series_name}</legend>
        <div className={`intake-period-list columns-${windowSize}`}>
          {visiblePeriods.map((period) => {
            const evidence = coverageTimelineEvidence(period, suggestedPeriod?.id === period.id ? [documentId] : []);
            const review = evidence.multiple ? `${evidence.count} documents to review` : evidence.possible ? 'Possible match' : null;
            const status = period.fulfilled_document_id ? `Covered by #${period.fulfilled_document_id}`
              : period.period_document_ids.length ? 'Primary needs review' : humanize(period.state);
            const hintId = `period-suggestion-${encodeURIComponent(seriesId)}-${encodeURIComponent(period.id)}-${documentId}`;
            const description = <span><strong>{periodName(period.period_key)}</strong>
              {periodName(period.period_key) !== period.period_key ? <small>{period.period_key}</small> : null}
              {annualStartMonth && displayRange(period.period_key) ? <small>{displayRange(period.period_key)}</small> : null}
              <small className="intake-period-status">{status}{review ? ` · ${review}` : ''}</small></span>;
            return <div className="intake-period-cell" key={period.id}>
              {isMember || onConfirmMembership ? <label className={`intake-period-option coverage-timeline-state ${period.state}${review ? ' has-review' : ''}`}>
                <input type="radio" name={`period-${seriesId}-${documentId}`} checked={selectedId === period.id}
                  aria-describedby={suggestedPeriod?.id === period.id ? hintId : undefined} onChange={() => {
                    attemptedRecovery.current = false;
                    suggestionSelectionHandled.current = true;
                    setSelectedId(period.id);
                    setMessage('');
                    setPrimaryId(!period.period_document_ids.some((id) => id !== documentId) ? documentId : null);
                  }} />
                {description}
              </label> : <div className={`intake-period-option coverage-timeline-state ${period.state}${review ? ' has-review' : ''}`}>{description}</div>}
              <small className="intake-period-hint" id={suggestedPeriod?.id === period.id ? hintId : undefined}>{suggestedPeriod?.id === period.id ? (suggestionSource === 'covered dates' ? 'Covered-date suggestion' : 'Date suggestion') : ''}</small>
            </div>;
          })}
        </div>
        <p className="intake-series-note">Hatched line: possible match or multiple documents to review, not a duplicate finding.</p>
        {timeline.length > windowSize ? <div className="intake-period-navigation">
          <Button size="sm" disabled={windowStart === 0 || saving} onClick={() => setWindowStart((value) => Math.max(0, value - windowSize))}><ChevronLeft size={16} /> Earlier periods</Button>
          <span>{windowStart + 1}–{Math.min(windowStart + windowSize, timeline.length)} of {timeline.length}</span>
          <Button size="sm" disabled={windowStart + windowSize >= timeline.length || saving} onClick={() => setWindowStart((value) => Math.min(timeline.length - windowSize, value + windowSize))}>Later periods <ChevronRight size={16} /></Button>
        </div> : null}
      </fieldset>
      {otherDocuments.length > 0 && selected ? <fieldset disabled={saving || metadataBusy}>
        <legend>Choose the primary document for this period</legend>
        <p>Both this document and the existing documents will stay assigned. Choose which is primary; this does not decide whether they are duplicates. For an updated invoice, select the newer document only if it should be the main evidence for this period.</p>
        {otherDocuments.map((id) => <div key={id}>
          <label className="intake-primary-choice"><input type="radio" name={`primary-${selectedId}`} checked={primaryId === id}
            aria-label={`${id === existingPrimary ? 'Keep' : 'Make'} document #${id} ${id === existingPrimary ? 'as primary' : 'primary'}`}
            aria-describedby={`primary-detail-${selected.id}-${id}`} onChange={() => {
            attemptedRecovery.current = false;
            setPrimaryId(id);
          }} /> <span>{id === existingPrimary ? 'Keep' : 'Make'} document #{id} {id === existingPrimary ? 'as primary' : 'primary'}<small id={`primary-detail-${selected.id}-${id}`}>{details(id)}</small></span></label>
          <Button size="sm" onClick={() => onCompare(id, selected.period_key)}>Compare document #{id}</Button>
        </div>)}
        <label className="intake-primary-choice"><input type="radio" name={`primary-${selectedId}`} checked={primaryId === documentId}
          aria-label="Make this document primary" aria-describedby={`primary-detail-${selected.id}-${documentId}`} onChange={() => {
          attemptedRecovery.current = false;
          setPrimaryId(documentId);
        }} /> <span>Make this document primary<small id={`primary-detail-${selected.id}-${documentId}`}>{details(documentId)}</small></span></label>
        {onCheckDuplicates ? <Button size="sm" onClick={onCheckDuplicates}>Check possible duplicates</Button> : null}
      </fieldset> : null}
      {Object.keys(coreErrors).length ? <p role="alert">Some document details could not be loaded. <Button size="sm" onClick={() => setCoreRevision((value) => value + 1)}>Retry document details</Button></p> : null}
      {selected && reviewLoading ? <p role="status">Loading period evidence…</p> : null}
      {selected && reviewError ? <p role="alert">Could not load period evidence: {reviewError} <Button size="sm" onClick={() => {
        attemptedRecovery.current = false;
        setReviewRevision((value) => value + 1);
      }}>Retry evidence</Button></p> : null}
      {selected && currentReviews ? <section className="period-review-evidence" aria-label="Review period evidence">
        {reviewIds.map((id) => {
          const item = currentReviews[id];
          const covered = item.evidence?.covered_dates;
          return <div key={id}>
            <details><summary>Covered dates and checks{reviewIds.length > 1 ? ` · Document #${id}` : ''}</summary>
            {covered?.freshness === 'fresh' && covered.candidates.length ? <ul>
              {covered.candidates.map((candidate, index) => <li key={`${candidate.source}-${index}`}>
                {candidate.start_date ?? 'Unknown start'} to {candidate.end_date ?? 'unknown end'} · {candidate.evidence}
              </li>)}
            </ul> : <p>Covered dates are {covered?.freshness === 'stale' ? 'stale' : 'not available'}.</p>}
            {item.unverified.length ? <p>Not automatically verified: {item.unverified.map(humanize).join(', ')}.</p> : <p>No unverified checks.</p>}
            </details>
            {item.conflicts.length ? <div className="period-conflict">
              <strong>Conflicts for {details(id)}</strong>
              {item.conflicts.map((conflict) => {
                const values = conflictValues(conflict, cores[id]);
                const missing = conflict.code === 'required_tags' && Array.isArray(conflict.expected) && Array.isArray(conflict.actual)
                  ? conflict.expected.filter((tag) => !(conflict.actual as number[]).includes(tag)) : [];
                return <div key={conflict.code}>
                  <p>{humanize(conflict.code)} · Schedule requires: <strong>{values.expected}</strong> · Document has: <strong>{values.actual}</strong></p>
                  {missing.length > 0 && cores[id]?.write_enabled ? <Button size="sm" disabled={metadataBusy || saving} onClick={() => {
                    if (Array.isArray(conflict.actual)) void updateMetadata(id, conflict, [...new Set([...conflict.actual, ...missing])]);
                  }}>Add {missing.map((tag) => cores[id].taxonomies.tags.find((item) => item.id === tag)?.name ?? `tag #${tag}`).join(', ')} {missing.length === 1 ? 'tag' : 'tags'}</Button> : null}
                  {conflict.code === 'document_type' && cores[id]?.write_enabled ? <Button size="sm" disabled={metadataBusy || saving} onClick={() => {
                    setEditingType(id);
                    setTypeChoice(typeof conflict.expected === 'number' ? String(conflict.expected) : '');
                  }}>Edit document type</Button> : null}
                  {conflict.code === 'document_type' && editingType === id ? <label>Document type
                    <select value={typeChoice} onChange={(event) => setTypeChoice(event.target.value)}>
                      <option value="">Choose document type</option>
                      {typeof conflict.expected === 'number' && !cores[id]?.taxonomies.document_types.some((type) => type.id === conflict.expected)
                        ? <option value={conflict.expected}>Type #{conflict.expected}</option> : null}
                      {cores[id]?.taxonomies.document_types.map((type) => <option value={type.id} key={type.id}>{type.name}</option>)}
                    </select><Button size="sm" disabled={metadataBusy || !typeChoice} onClick={() => void updateMetadata(id, conflict, Number(typeChoice))}>Save document type</Button></label> : null}
                </div>;
              })}
              {cores[id] && !cores[id].write_enabled ? <p>Document metadata editing is disabled.</p> : null}
              <a href={`#/coverage/series/${encodeURIComponent(seriesId)}/settings`} target="_blank" rel="noreferrer">Review schedule settings</a>
              <label className="intake-primary-choice"><input type="checkbox" checked={Boolean(overrides[id])} onChange={(event) => setOverrides((current) => ({ ...current, [id]: event.target.checked }))} /> Override these conflicts for document #{id}</label>
            </div> : null}
          </div>;
        })}
      </section> : null}
      {error && showActions ? <p role="alert">{error}</p> : null}
      {moving && selected ? <label className="intake-primary-choice">
        <input type="checkbox" checked={moveAcknowledged} onChange={(event) => setMoveAcknowledged(event.target.checked)} />
        Move this document from {assignedKey} to {selected.period_key}.{assignedIsPrimary
          ? ` ${assignedKey} will no longer have a confirmed document.`
          : ` The confirmed document for ${assignedKey} will remain.`}
      </label> : null}
      {showActions ? <div className="period-review-actions">
        {selected && currentReviews ? <Button variant="primary" disabled={saving || membershipBusy || loading || metadataBusy || (isMember && !assignment) || (moving && !moveAcknowledged) || reviewIds.some((id) => currentReviews[id].conflicts.length > 0 && !overrides[id])} onClick={() => void confirm()}>
          {saving ? 'Confirming…' : isMember ? 'Confirm period match' : 'Confirm membership and period'}
        </Button> : null}
        {isMember && suggestedPeriod ? <Button disabled={saving || loading || metadataBusy} onClick={() => void dismissSuggestion()}>
          {saving ? 'Saving…' : `Dismiss ${periodName(suggestedPeriod.period_key)} suggestion`}
        </Button> : null}
      </div> : null}
    </> : null}
    <Button size="sm" disabled={loading || saving || metadataBusy} onClick={() => {
      attemptedRecovery.current = false;
      recoveredSelection.current = null;
      setDismissalRevision((value) => value + 1);
      void loadPeriods();
    }}>{loading ? 'Loading periods…' : periods ? 'Refresh periods' : 'Retry periods'}</Button>
  </div>;
}
