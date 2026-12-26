import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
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

export default function SeriesPeriodReview({ documentId, documentDate, seriesId, isMember = true, onCheckDuplicates, onCompare }: {
  documentId: number;
  documentDate?: string | null;
  seriesId: string;
  isMember?: boolean;
  onCheckDuplicates: () => void;
  onCompare: (otherId: number, periodKey: string) => void;
}) {
  const [periods, setPeriods] = useState<CoveragePeriodReview[] | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [primaryId, setPrimaryId] = useState<number | null>(null);
  const [expectationId, setExpectationId] = useState('');
  const [page, setPage] = useState(0);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [reviews, setReviews] = useState<Record<number, RecognitionReview> | null>(null);
  const [confirmed, setConfirmed] = useState<Record<number, boolean>>({});
  const [overrides, setOverrides] = useState<Record<number, boolean>>({});
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const mounted = useRef(true);
  const requestId = useRef(0);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const loadPeriods = useCallback(async () => {
    const request = ++requestId.current;
    const today = localToday();
    const reference = validDocumentDate(documentDate) ?? today;
    const year = Number(reference.slice(0, 4));
    setLoading(true);
    setError('');
    setReviews(null);
    setConfirmed({});
    setOverrides({});
    try {
      const result = await endpoints.coverage.seriesPeriods(seriesId, `${year + 1}-12-31`, `${year - 1}-01-01`, today);
      if (mounted.current && request === requestId.current) {
        setPeriods(result);
        setSelectedId('');
        setPrimaryId(null);
        const first = result[0]?.expectation_id ?? '';
        setExpectationId(first);
        const group = result.filter((item) => item.expectation_id === first);
        setPage(pageNearDocument(group, reference));
      }
    } catch (reason) {
      if (mounted.current && request === requestId.current) setError(reason instanceof Error ? reason.message : 'Coverage periods could not be loaded.');
    } finally {
      if (mounted.current && request === requestId.current) setLoading(false);
    }
  }, [documentDate, seriesId]);

  useEffect(() => {
    void loadPeriods();
  }, [loadPeriods]);

  const selected = periods?.find((period) => period.id === selectedId);
  const expectations = useMemo(() => [...new Map((periods ?? []).map((period) => [
    period.expectation_id, period.expectation_name,
  ])).entries()], [periods]);
  const timeline = (periods ?? []).filter((period) => period.expectation_id === expectationId);
  const visiblePeriods = timeline.slice(page * 6, page * 6 + 6);
  const assignedPeriod = timeline.find((period) => period.period_document_ids.includes(documentId));
  const pendingPeriod = timeline.find((period) => period.pending_document_id === documentId);
  const dateMonth = validDocumentDate(documentDate)?.slice(0, 7);
  const suggestedPeriod = !assignedPeriod && !pendingPeriod && /^\d{4}-\d{2}$/.test(dateMonth ?? '')
    ? timeline.find((period) => period.period_key === dateMonth)
    : undefined;
  const existingPrimary = selected?.fulfilled_document_id ?? null;
  const otherDocuments = selected?.period_document_ids.filter((id) => id !== documentId) ?? [];
  const reviewIds = primaryId === null ? [] : [...new Set([documentId, primaryId])];
  const resetReview = () => {
    setReviews(null);
    setConfirmed({});
    setOverrides({});
  };
  const review = async () => {
    if (!selected || primaryId === null) return;
    setSaving(true);
    setError('');
    resetReview();
    try {
      const entries = await Promise.all(reviewIds.map(async (id) => [
        id, await endpoints.coverage.recognitionWithDocumentDate(selected.id, id),
      ] as const));
      if (mounted.current) setReviews(Object.fromEntries(entries));
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'Evidence could not be reviewed.');
    } finally {
      if (mounted.current) setSaving(false);
    }
  };
  const confirm = async () => {
    if (!selected || primaryId === null || !reviews || reviewIds.some((id) =>
      !reviews[id] || !confirmed[id] || (reviews[id].conflicts.length > 0 && !overrides[id])
    )) return;
    setSaving(true);
    setError('');
    setMessage('');
    try {
      const acknowledged = Object.fromEntries(reviewIds.map((id) => [id, reviews[id].conflicts]));
      const updated = await endpoints.coverage.confirmPeriod(selected.id, documentId, primaryId, existingPrimary, selected.period_document_ids, reviews, acknowledged);
      if (mounted.current) {
        setPeriods((current) => current?.map((period) => period.id === updated.id
          ? { ...updated, period_document_ids: [...new Set([...period.period_document_ids, documentId])].sort((a, b) => a - b) }
          : period) ?? null);
        setMessage('Period confirmed. All documents are retained when a period is shared.');
        resetReview();
      }
    } catch (reason) {
      if (mounted.current) {
        resetReview();
        setError(reason instanceof Error ? reason.message : 'Period could not be confirmed.');
      }
    } finally {
      if (mounted.current) setSaving(false);
    }
  };

  return <div className="intake-series-period">
    <p>{isMember ? 'Series membership does not assign a coverage period.' : 'Confirm series membership before assigning a coverage period.'}</p>
    <Button size="sm" disabled={loading || saving} onClick={() => void loadPeriods()}>
      {loading ? 'Loading periods…' : periods ? 'Refresh periods' : 'Retry periods'}
    </Button>
    {error ? <p role="alert">{error}</p> : null}
    {message ? <p role="status">{message}</p> : null}
    {!validDocumentDate(documentDate) ? <p>No valid document date is available; showing periods near today without a date-based suggestion.</p> : null}
    {periods?.length === 0 ? <p>No monitored periods are available in this date range.</p> : null}
    {periods?.length ? <>
      {expectations.length > 1 ? <label>Expectation
        <select value={expectationId} disabled={saving} onChange={(event) => {
          setExpectationId(event.target.value);
          setPage(pageNearDocument(periods.filter((item) => item.expectation_id === event.target.value), validDocumentDate(documentDate) ?? localToday()));
          setSelectedId('');
          setPrimaryId(null);
          resetReview();
          setMessage('');
        }}>
          {expectations.map(([id, name]) => <option key={id} value={id}>{name}</option>)}
        </select>
      </label> : null}
      {assignedPeriod ? <p>This document is assigned to {assignedPeriod.period_key} for this schedule.</p>
        : pendingPeriod ? <p>This document has an unverified proposal for {pendingPeriod.period_key}.</p>
          : suggestedPeriod ? <p><strong>May match {suggestedPeriod.period_key}</strong> based on the document date.
            Verify the covered dates and schedule; this is not an assignment.</p> : null}
      <fieldset className="intake-period-timeline" disabled={saving}>
        <legend>Series coverage periods{expectations.length === 1 ? ` · ${expectations[0][1]}` : ''}</legend>
        <p>{isMember ? 'Choose the period represented by this document; selection does not confirm it.' : 'Review these periods; membership and period confirmation are separate decisions.'}</p>
        <div className="intake-period-list">
          {visiblePeriods.map((period) => {
            const status = period.fulfilled_document_id ? `Covered by #${period.fulfilled_document_id}`
              : period.period_document_ids.length ? 'Primary needs review' : period.state.replaceAll('_', ' ');
            const description = <span><strong>{period.period_key}</strong><small>{status}</small>
              {suggestedPeriod?.id === period.id ? <small>Possible match</small> : null}</span>;
            const className = `intake-period-option${suggestedPeriod?.id === period.id ? ' intake-period-suggested' : ''}`;
            return isMember ? <label className={className} key={period.id}>
              <input type="radio" name={`period-${seriesId}`} checked={selectedId === period.id} onChange={() => {
                setSelectedId(period.id);
                setMessage('');
                setPrimaryId(!period.period_document_ids.some((id) => id !== documentId) ? documentId : null);
                resetReview();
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
      {selected ? <p>Selected period: {selected.period_key} · {selected.expectation_name}</p> : null}
      {otherDocuments.length > 0 && selected ? <fieldset disabled={saving}>
        <legend>Choose the primary document for this period</legend>
        <p>Other documents are assigned to this period. They may be duplicates, but all documents will be kept.</p>
        {otherDocuments.map((id) => <div key={id}>
          <label><input type="radio" name={`primary-${selectedId}`} checked={primaryId === id} onChange={() => { setPrimaryId(id); resetReview(); }} /> {id === existingPrimary ? 'Keep' : 'Make'} document #{id} {id === existingPrimary ? 'as primary' : 'primary'}</label>
          <Button size="sm" onClick={() => onCompare(id, selected.period_key)}>Compare document #{id}</Button>
        </div>)}
        <label><input type="radio" name={`primary-${selectedId}`} checked={primaryId === documentId} onChange={() => { setPrimaryId(documentId); resetReview(); }} /> Make this document primary</label>
        <Button size="sm" onClick={onCheckDuplicates}>Check possible duplicates</Button>
      </fieldset> : null}
      {selected && !reviews ? <Button size="sm" disabled={saving || primaryId === null} onClick={() => void review()}>
        {saving ? 'Loading evidence…' : 'Review period match'}
      </Button> : null}
      {selected && reviews ? <section aria-label="Review period evidence">
        <p>Review and confirm each document for {selected.expectation_name}, {selected.period_key}.</p>
        {reviewIds.map((id) => {
          const item = reviews[id];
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
              <label><input type="checkbox" checked={Boolean(overrides[id])} onChange={(event) => setOverrides((current) => ({ ...current, [id]: event.target.checked }))} /> Override these conflicts for document #{id}</label>
            </> : null}
            <label><input type="checkbox" checked={Boolean(confirmed[id])} onChange={(event) => setConfirmed((current) => ({ ...current, [id]: event.target.checked }))} /> I confirm document #{id} for this schedule and period</label>
          </div>;
        })}
        <Button size="sm" disabled={saving || reviewIds.some((id) => !confirmed[id] || (reviews[id].conflicts.length > 0 && !overrides[id]))} onClick={() => void confirm()}>
          {saving ? 'Confirming…' : 'Confirm period match'}
        </Button>
      </section> : null}
    </> : null}
  </div>;
}
