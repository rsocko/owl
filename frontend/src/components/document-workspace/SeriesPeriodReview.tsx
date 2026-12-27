import { useCallback, useEffect, useRef, useState } from 'react';
import { endpoints } from '../../lib/api';
import { humanize, type CoveragePeriodReview, type RecognitionReview } from '../../lib/documentSources';
import { Button } from '../ui';

function pageNearDocument(periods: CoveragePeriodReview[], documentDate: string): number {
  const sameMonth = periods.findIndex((period) => period.period_key === documentDate.slice(0, 7));
  const nearest = sameMonth >= 0 ? sameMonth : periods.findIndex((period) => period.due_end >= documentDate);
  return Math.floor((nearest < 0 ? Math.max(periods.length - 1, 0) : nearest) / 6);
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

export default function SeriesPeriodReview({ documentId, documentDate, seriesId, isMember = true, initialPeriodId, initialPeriodKey, showDateSuggestion = true, onConfirmed, onCheckDuplicates, onCompare }: {
  documentId: number;
  documentDate?: string | null;
  seriesId: string;
  isMember?: boolean;
  initialPeriodId?: string;
  initialPeriodKey?: string;
  showDateSuggestion?: boolean;
  onConfirmed?: () => void;
  onCheckDuplicates?: () => void;
  onCompare: (otherId: number, periodKey: string) => void;
}) {
  const [periods, setPeriods] = useState<CoveragePeriodReview[] | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [primaryId, setPrimaryId] = useState<number | null>(null);
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reviews, setReviews] = useState<Record<number, RecognitionReview> | null>(null);
  const [reviewedSelection, setReviewedSelection] = useState('');
  const [reviewLoading, setReviewLoading] = useState(false);
  const [reviewError, setReviewError] = useState('');
  const [reviewRevision, setReviewRevision] = useState(0);
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});
  const [confirmed, setConfirmed] = useState<Record<number, boolean>>({});
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const mounted = useRef(true);
  const requestId = useRef(0);
  const recoveredSelection = useRef<{ periodKey: string; primaryId: number } | null>(null);
  const attemptedRecovery = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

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
        setPage(resolvedIndex >= 0 ? Math.floor(resolvedIndex / 6) : pageNearDocument(result, reference));
      }
    } catch (reason) {
      if (mounted.current && request === requestId.current) setError(reason instanceof Error ? reason.message : 'Coverage periods could not be loaded.');
    } finally {
      if (mounted.current && request === requestId.current) setLoading(false);
    }
  }, [documentDate, documentId, initialPeriodId, initialPeriodKey, isMember, seriesId]);

  useEffect(() => {
    void loadPeriods();
  }, [loadPeriods]);

  const selected = periods?.find((period) => period.id === selectedId);
  const timeline = periods ?? [];
  const visiblePeriods = timeline.slice(page * 6, page * 6 + 6);
  const assignedPeriod = timeline.find((period) => period.period_document_ids.includes(documentId));
  const pendingPeriod = timeline.find((period) => period.pending_document_id === documentId);
  const dateMonth = validDocumentDate(documentDate)?.slice(0, 7);
  const suggestedPeriod = showDateSuggestion && !assignedPeriod && !pendingPeriod && /^\d{4}-\d{2}$/.test(dateMonth ?? '')
    ? timeline.find((period) => period.period_key === dateMonth)
    : undefined;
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
    setConfirmed({});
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

  const confirm = async () => {
    if (!selected || loading || primaryId === null || !currentReviews || reviewIds.some((id) =>
      !currentReviews[id] || !confirmed[id]
      || (currentReviews[id].conflicts.length > 0 && !overrides[id])
    )) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const acknowledged = Object.fromEntries(reviewIds.map((id) => [id, currentReviews[id].conflicts]));
      const updated = await endpoints.coverage.confirmPeriod(selected.id, documentId, primaryId, existingPrimary, selected.period_document_ids, currentReviews, acknowledged);
      if (mounted.current) {
        setPeriods((current) => current?.map((period) => period.id === updated.id
          ? { ...updated, period_document_ids: [...new Set([...period.period_document_ids, documentId])].sort((a, b) => a - b) }
          : period) ?? null);
        setMessage('Period confirmed. All documents are retained when a period is shared.');
        setSelectedId('');
        setPrimaryId(null);
        onConfirmed?.();
      }
    } catch (reason) {
      if (mounted.current) {
        setError(reason instanceof Error ? reason.message : 'Period could not be confirmed.');
      }
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  return <div className="intake-series-period">
    <p>{isMember ? 'Series membership does not assign a coverage period.' : 'Confirm series membership before assigning a coverage period.'}</p>
    <Button size="sm" disabled={loading || saving} onClick={() => {
      attemptedRecovery.current = false;
      recoveredSelection.current = null;
      void loadPeriods();
    }}>
      {loading ? 'Loading periods…' : periods ? 'Refresh periods' : 'Retry periods'}
    </Button>
    {error ? <p role="alert">{error}</p> : null}
    {message ? <p role="status">{message}</p> : null}
    {initialPeriodId && periods && !selected && !periods.some((period) => period.id === initialPeriodId)
      ? <p role="alert">The requested period is not available for this active schedule. Refresh or review the series settings.</p> : null}
    {!validDocumentDate(documentDate) ? <p>No valid document date is available; showing periods near today without a date-based suggestion.</p> : null}
    {periods?.length === 0 ? <p>No monitored periods are available in this date range.</p> : null}
    {periods?.length ? <>
      {assignedPeriod ? <p>This document is assigned to {assignedPeriod.period_key} for this schedule.</p>
        : pendingPeriod ? <p>This document has an unverified proposal for {pendingPeriod.period_key}.</p>
          : suggestedPeriod ? <p><strong>May match {suggestedPeriod.period_key}</strong> based on the document date.
            Verify the covered dates and schedule; this is not an assignment.</p> : null}
      <fieldset className="intake-period-timeline" disabled={saving || loading}>
        <legend>Series coverage periods · {periods[0].series_name}</legend>
        <p>{isMember ? 'Choose the period represented by this document; selection does not confirm it.' : 'Review these periods; membership and period confirmation are separate decisions.'}</p>
        <p className="intake-period-scroll-hint">Scroll horizontally to see more periods.</p>
        <div className="intake-period-list" role="region" aria-label="Period choices, scroll horizontally to see more" tabIndex={0}>
          {visiblePeriods.map((period) => {
            const status = period.fulfilled_document_id ? `Covered by #${period.fulfilled_document_id}`
              : period.period_document_ids.length ? 'Primary needs review' : humanize(period.state);
            const description = <span><strong>{period.period_key}</strong><small className={`intake-period-status ${period.state}`}>{status}</small>
              {suggestedPeriod?.id === period.id ? <small>Possible match</small> : null}</span>;
            const className = `intake-period-option${suggestedPeriod?.id === period.id ? ' intake-period-suggested' : ''}`;
            return isMember ? <label className={className} key={period.id}>
              <input type="radio" name={`period-${seriesId}`} checked={selectedId === period.id} onChange={() => {
                attemptedRecovery.current = false;
                setSelectedId(period.id);
                setMessage('');
                setPrimaryId(!period.period_document_ids.some((id) => id !== documentId) ? documentId : null);
              }} />
              {description}
            </label> : <div className={className} key={period.id}>{description}</div>;
          })}
        </div>
        {timeline.length > 6 ? <div className="intake-period-navigation">
          <Button size="sm" disabled={page === 0 || saving} onClick={() => setPage((value) => value - 1)}>Earlier periods</Button>
          <span>{page * 6 + 1}–{Math.min((page + 1) * 6, timeline.length)} of {timeline.length}</span>
          <Button size="sm" disabled={(page + 1) * 6 >= timeline.length || saving} onClick={() => setPage((value) => value + 1)}>Later periods</Button>
        </div> : null}
      </fieldset>
      {selected ? <p>Selected period: {selected.period_key} · {selected.series_name}</p> : null}
      {otherDocuments.length > 0 && selected ? <fieldset disabled={saving}>
        <legend>Choose the primary document for this period</legend>
        <p>Both this document and the existing documents will stay assigned. Choose which is primary; this does not decide whether they are duplicates.</p>
        {otherDocuments.map((id) => <div key={id}>
          <label className="intake-primary-choice"><input type="radio" name={`primary-${selectedId}`} checked={primaryId === id} onChange={() => {
            attemptedRecovery.current = false;
            setPrimaryId(id);
          }} /> {id === existingPrimary ? 'Keep' : 'Make'} document #{id} {id === existingPrimary ? 'as primary' : 'primary'}</label>
          <Button size="sm" onClick={() => onCompare(id, selected.period_key)}>Compare document #{id}</Button>
        </div>)}
        <label className="intake-primary-choice"><input type="radio" name={`primary-${selectedId}`} checked={primaryId === documentId} onChange={() => {
          attemptedRecovery.current = false;
          setPrimaryId(documentId);
        }} /> Make this document primary</label>
        {onCheckDuplicates ? <Button size="sm" onClick={onCheckDuplicates}>Check possible duplicates</Button> : null}
      </fieldset> : null}
      {selected && reviewLoading ? <p role="status">Loading period evidence…</p> : null}
      {selected && reviewError ? <p role="alert">Could not load period evidence: {reviewError} <Button size="sm" onClick={() => {
        attemptedRecovery.current = false;
        setReviewRevision((value) => value + 1);
      }}>Retry evidence</Button></p> : null}
      {selected && currentReviews ? <section aria-label="Review period evidence">
        <p>Review and confirm each document for {selected.series_name}, {selected.period_key}.</p>
        {reviewIds.map((id) => {
          const item = currentReviews[id];
          const covered = item.evidence?.covered_dates;
          return <div key={id}>
            <h4>Document #{id}{id === primaryId ? ' · Primary' : ''}</h4>
            {covered?.freshness === 'fresh' && covered.candidates.length ? <ul>
              {covered.candidates.map((candidate, index) => <li key={`${candidate.source}-${index}`}>
                {candidate.start_date ?? 'Unknown start'} to {candidate.end_date ?? 'unknown end'} · {candidate.evidence}
              </li>)}
            </ul> : <p>Covered dates are {covered?.freshness === 'stale' ? 'stale' : 'not available'}.</p>}
            {item.unverified.length ? <p>Not automatically verified: {item.unverified.map(humanize).join(', ')}.</p> : <p>No unverified checks.</p>}
            {item.conflicts.length ? <>
              <p>Conflicts: {item.conflicts.map((conflict) => `${humanize(conflict.code)} (required ${JSON.stringify(conflict.expected)}, found ${JSON.stringify(conflict.actual)})`).join('; ')}.</p>
              <label className="intake-primary-choice"><input type="checkbox" checked={Boolean(overrides[id])} onChange={(event) => setOverrides((current) => ({ ...current, [id]: event.target.checked }))} /> Override these conflicts for document #{id}</label>
            </> : null}
            <label className="intake-primary-choice"><input type="checkbox" checked={Boolean(confirmed[id])} onChange={(event) => setConfirmed((current) => ({ ...current, [id]: event.target.checked }))} /> I confirm document #{id} for this series and period</label>
          </div>;
        })}
        <Button size="sm" disabled={saving || loading || reviewIds.some((id) => !confirmed[id] || (currentReviews[id].conflicts.length > 0 && !overrides[id]))} onClick={() => void confirm()}>
          {saving ? 'Confirming…' : 'Confirm period match'}
        </Button>
      </section> : null}
    </> : null}
  </div>;
}
