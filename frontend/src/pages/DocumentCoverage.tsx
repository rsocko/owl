import {
  AlertCircle,
  CalendarClock,
  CheckCircle2,
  CircleDashed,
  ExternalLink,
  FileSearch,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  SkipForward,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Link, useSearchParams } from 'react-router-dom';
import DocumentViewerModal from '../components/DocumentViewerModal';
import { Button, Toast } from '../components/ui';
import { endpoints } from '../lib/api';
import { scheduleLink } from '../lib/correspondentWorkspace';
import { suggestCoveredPeriod } from '../lib/coveredPeriod';
import {
  formatDate,
  humanize,
  type CoverageNearMatch,
  type CoverageOccurrence,
  type CoverageOccurrenceDetail,
  type CoverageState,
  type DocumentSeries,
  type DocumentKind,
  type RecognitionReview,
  type RecognitionConflict,
} from '../lib/documentSources';
import { getToastDuration } from '../lib/toast';
import '../styles/document-coverage.css';

const STATE_ORDER: CoverageState[] = [
  'unverified',
  'missing',
  'skipped',
  'due_soon',
  'fulfilled_late',
  'fulfilled',
  'upcoming',
  'unmonitored',
  'cancelled',
];

const KIND_OPTIONS: Array<{ value: DocumentKind | ''; label: string }> = [
  { value: '', label: 'All document kinds' },
  { value: 'statement', label: 'Statements' },
  { value: 'invoice', label: 'Invoices' },
  { value: 'bill', label: 'Bills' },
  { value: 'tax_document', label: 'Tax documents' },
  { value: 'renewal', label: 'Renewals' },
  { value: 'record', label: 'Records' },
  { value: 'receipt', label: 'Receipts' },
  { value: 'other', label: 'Other' },
];

function today(): string {
  return new Date().toISOString().slice(0, 10);
}

function horizonStart(): string {
  const value = new Date();
  value.setMonth(value.getMonth() - 12);
  return value.toISOString().slice(0, 10);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'Document Coverage could not complete the request.';
}

function stateLabel(state: CoverageState): string {
  if (state === 'fulfilled_late') return 'Fulfilled late';
  if (state === 'skipped') return 'Skipped by operator';
  if (state === 'unmonitored') return 'Unmonitored';
  return humanize(state);
}

function StateIcon({ state }: { state: CoverageState }) {
  if (state === 'missing') return <ShieldAlert aria-hidden="true" />;
  if (state === 'skipped') return <SkipForward aria-hidden="true" />;
  if (state === 'due_soon') return <CalendarClock aria-hidden="true" />;
  if (state === 'fulfilled' || state === 'fulfilled_late') return <CheckCircle2 aria-hidden="true" />;
  if (state === 'unmonitored' || state === 'cancelled') return <CircleDashed aria-hidden="true" />;
  return <AlertCircle aria-hidden="true" />;
}

function conflictValue(value: RecognitionConflict['actual']): string {
  return Array.isArray(value) ? (value.length ? value.join(', ') : 'none') : value === null ? 'none' : String(value);
}

function RecordedEvidence({ confirmation }: { confirmation: NonNullable<CoverageOccurrenceDetail['human_confirmation']> }) {
  const { evidence } = confirmation;
  const review = evidence.review;
  const paperless = evidence.paperless;
  const covered = review?.evidence?.covered_dates;
  const rule = evidence.rule;
  const flag = (value: boolean | undefined) => value === undefined ? 'not recorded' : value ? 'on' : 'off';
  const metadataValue = (value: unknown) =>
    value === null ? 'none' : typeof value === 'number' ? String(value) : 'unavailable';
  const recordedDate = paperless?.created_date ?? paperless?.created;
  return <details className="coverage-recorded-evidence">
    <summary>Evidence recorded with your confirmation</summary>
    <p>These details reflect the review at confirmation, not necessarily the document’s current metadata.</p>
    <dl>
      <div><dt>Covered period entered</dt><dd>{confirmation.covered_start || 'not entered'} to {confirmation.covered_end || 'not entered'}</dd></div>
      <div><dt>Paperless metadata</dt><dd>{paperless === null ? 'Unavailable at confirmation' : paperless ? <>
        Document date: {typeof recordedDate === 'string' ? formatDate(recordedDate) : 'unavailable'}; correspondent ID: {metadataValue(paperless.correspondent)}; type ID: {metadataValue(paperless.document_type)}; tag IDs: {Array.isArray(paperless.tags) && paperless.tags.every((tag) => typeof tag === 'number') ? (paperless.tags.length ? paperless.tags.join(', ') : 'none') : 'unavailable'}.
      </> : 'Not recorded'}</dd></div>
      <div><dt>Matching preferences</dt><dd>{rule ? <>
        Series: {flag(rule.match_series)}; kind: {flag(rule.match_kind)}; covered period: {flag(rule.match_calendar_period)}; required tag IDs: {rule.required_tag_ids ? (rule.required_tag_ids.length ? rule.required_tag_ids.join(', ') : 'none') : 'not recorded'}; required type ID: {rule.required_document_type_id === undefined ? 'not recorded' : metadataValue(rule.required_document_type_id)}.
      </> : 'Not recorded'}</dd></div>
      <div><dt>Unverified at confirmation</dt><dd>{review ? (review.unverified.length ? review.unverified.map(humanize).join(', ') : 'None recorded') : 'Not recorded'}</dd></div>
      <div><dt>Conflicts acknowledged</dt><dd>{evidence.acknowledged_conflicts ? (evidence.acknowledged_conflicts.length ? <ul>
        {evidence.acknowledged_conflicts.map((conflict) => <li key={conflict.code}>{humanize(conflict.code)}: required {conflictValue(conflict.expected)}, found {conflictValue(conflict.actual)}.</li>)}
      </ul> : 'None') : 'Not recorded'}</dd></div>
      <div><dt>Extracted dates at confirmation</dt><dd>{covered ? <>
        {humanize(covered.freshness)}{covered.status ? ` · ${humanize(covered.status)}` : ''}. These candidates are advisory, not verified.
        {covered.ocr_truncated || covered.model_input_truncated ? ' Analysis used incomplete text.' : ''}
        {covered.candidates.length ? <ul>{covered.candidates.map((candidate, index) => <li key={`${candidate.source}-${index}`}>
          {candidate.start_date ?? 'Unknown start'} to {candidate.end_date ?? 'unknown end'} · {candidate.source.toUpperCase()} · {candidate.confidence} confidence: {candidate.evidence}
        </li>)}</ul> : null}
      </> : 'Not recorded'}</dd></div>
    </dl>
  </details>;
}

function OccurrenceDrawer({
  occurrence,
  onClose,
  onChanged,
}: {
  occurrence: CoverageOccurrence;
  onClose: () => void;
  onChanged: (message: string) => void;
}) {
  const [detail, setDetail] = useState<CoverageOccurrenceDetail | null>(null);
  const [matches, setMatches] = useState<CoverageNearMatch[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [extendUntil, setExtendUntil] = useState(occurrence.grace_extended_until ?? occurrence.due_end);
  const [selectedMatch, setSelectedMatch] = useState<CoverageNearMatch | null>(null);
  const [recognition, setRecognition] = useState<RecognitionReview | null>(null);
  const [override, setOverride] = useState(false);
  const [confirmByUser, setConfirmByUser] = useState(false);
  const [coveredStart, setCoveredStart] = useState('');
  const [coveredEnd, setCoveredEnd] = useState('');
  const [preview, setPreview] = useState<{ documentId: number; title: string } | null>(null);

  useEffect(() => {
    setError(null);
    setDetail(null);
    setMatches(null);
    setSelectedMatch(null);
    setRecognition(null);
    setOverride(false);
    setCoveredStart('');
    setCoveredEnd('');
    setPreview(null);
    void endpoints.coverage.detail(occurrence.id)
      .then((response) => setDetail(response as CoverageOccurrenceDetail))
      .catch((requestError) => setError(errorMessage(requestError)));
  }, [occurrence.id]);

  const loadMatches = async () => {
    setBusy(true);
    setError(null);
    try {
      setMatches(await endpoints.coverage.nearMatches(occurrence.id) as CoverageNearMatch[]);
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const extendGrace = async () => {
    setBusy(true);
    setError(null);
    try {
      await endpoints.coverage.extendGrace(occurrence.id, extendUntil);
      onChanged('Grace was extended for this occurrence only.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const setSkipped = async (skipped: boolean) => {
    setBusy(true);
    setError(null);
    try {
      if (skipped) await endpoints.coverage.skip(occurrence.id);
      else await endpoints.coverage.restore(occurrence.id);
      onChanged(
        skipped
          ? 'This period was skipped. It is not counted as a received document.'
          : 'This period is active again and may show as missing.',
      );
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const reviewMatch = async (match: CoverageNearMatch) => {
    setBusy(true);
    setError(null);
    setRecognition(null);
    setSelectedMatch(match);
    setOverride(false);
    setConfirmByUser(false);
    setCoveredStart(detail?.human_confirmation?.document_id === match.document_id ? detail.human_confirmation.covered_start ?? '' : '');
    setCoveredEnd(detail?.human_confirmation?.document_id === match.document_id ? detail.human_confirmation.covered_end ?? '' : '');
    try {
      setRecognition(await endpoints.coverage.recognition(
        occurrence.id, match.document_id, match.document_date?.slice(0, 10) ?? null,
      ) as RecognitionReview);
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const reassign = async () => {
    if (!selectedMatch || !recognition || (recognition.conflicts.length > 0 && !override)) return;
    setBusy(true);
    setError(null);
    try {
      const result = await endpoints.coverage.reassign(
        occurrence.id, selectedMatch.document_id, selectedMatch.document_date?.slice(0, 10) ?? null,
        recognition.conflicts, recognition,
        confirmByUser ? { confirm_by_user: true, covered_start: coveredStart || null, covered_end: coveredEnd || null } : undefined,
      ) as CoverageOccurrence;
      onChanged(result.pending_document_id
        ? 'Proposal saved as unverified. It remains open for review.'
        : result.confirmed_by_user ? 'The period was confirmed by you.' : 'The Paperless document now fulfills this occurrence.');
    } catch (requestError) {
      setRecognition(null);
      setError(`${errorMessage(requestError)} Review the document again.`);
    } finally {
      setBusy(false);
    }
  };

  const discardPending = async () => {
    setBusy(true);
    setError(null);
    try {
      await endpoints.coverage.discardRecognition(occurrence.id);
      onChanged('The unverified proposal was discarded.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const retireExpectation = async () => {
    setBusy(true);
    setError(null);
    try {
      await endpoints.documentSources.updateSeriesSchedule(occurrence.series_id, {
        status: 'retired',
      });
      onChanged('The schedule was retired and will no longer emit active coverage gaps.');
    } catch (requestError) {
      setError(errorMessage(requestError));
    } finally {
      setBusy(false);
    }
  };

  const periodSuggestion = detail?.series.schedule ? suggestCoveredPeriod(detail.series.schedule, coveredStart, coveredEnd) : null;
  const migrationPaused = Boolean(detail?.series?.migration_review_required);

  return (
    <aside className="coverage-drawer" aria-label={`Coverage detail for ${occurrence.schedule_name}`}>
      <header>
        <div>
          <span>{humanize(occurrence.kind)} · {occurrence.period_key}</span>
          <h2>{occurrence.schedule_name}</h2>
          <p>{occurrence.source_name}</p>
        </div>
        <button type="button" onClick={onClose} aria-label="Close coverage detail"><X /></button>
      </header>
      {error ? <div className="coverage-inline-error" role="alert">{error}</div> : null}
      {!detail && !error ? <div className="coverage-drawer-loading" role="status">Loading occurrence evidence…</div> : null}
      {detail ? (
        <div className="coverage-drawer-scroll">
          <section className="coverage-finding">
            <StateIcon state={migrationPaused ? 'unmonitored' : occurrence.state} />
            <div>
              <strong>{migrationPaused ? 'Monitoring paused for migration review' : stateLabel(occurrence.state)}</strong>
              {migrationPaused && occurrence.state !== 'unmonitored' ? <p>Last recorded state: {stateLabel(occurrence.state)}. It may predate the pause.</p> : null}
              {migrationPaused && detail.series ? <p><Link to={`/coverage/series/${encodeURIComponent(detail.series.id)}/settings`}>Review series settings</Link></p> : null}
              <p>Expected {formatDate(occurrence.due_start)} through {formatDate(occurrence.due_end)}. {detail.occurrence.confirmed_by_user ? 'You confirmed receipt for this period; this is not automatic verification.' : 'Period confirmation is separate from document membership.'}</p>
            </div>
          </section>
          {!migrationPaused && (occurrence.state === 'missing' || occurrence.state === 'skipped') ? (
            <section className="coverage-skip-section">
              <h3>Period decision</h3>
              <p className="coverage-help">
                Skipping suppresses this period’s missing warning only. It never counts as a received document.
              </p>
              {occurrence.state === 'missing' ? (
                <Button disabled={busy} onClick={() => void setSkipped(true)}>
                  <SkipForward /> Skip this period
                </Button>
              ) : (
                <div className="coverage-restore-row">
                  <span className="coverage-status skipped"><SkipForward />Skipped by operator</span>
                  <Button disabled={busy} onClick={() => void setSkipped(false)}>
                    <RotateCcw /> Restore missing warning
                  </Button>
                </div>
              )}
            </section>
          ) : null}
          <section>
            <h3>Schedule and evidence</h3>
            <dl className="coverage-detail-list">
              <div><dt>Importance</dt><dd>{detail.series.schedule ? humanize(detail.series.schedule.importance) : 'Schedule unavailable'}</dd></div>
              <div><dt>Monitoring</dt><dd>{detail.series.schedule ? humanize(detail.series.schedule.monitoring_mode) : 'Schedule unavailable'}</dd></div>
              <div><dt>Series</dt><dd>{detail.series.name}</dd></div>
              <div><dt>Recent evidence</dt><dd>{detail.recent_document_ids.length ? detail.recent_document_ids.map((id) => `#${id}`).join(', ') : 'No recent series documents'}</dd></div>
            </dl>
            {detail.series ? <Link className="coverage-text-link" to={`/coverage/series/${detail.series.id}`}>Correct series membership <ExternalLink /></Link> : null}
          </section>
          <section>
            <h3>Recover this occurrence</h3>
            <p className="coverage-help">Use a near match only when the Paperless document belongs to this source and expected period. Membership changes do not rewrite expectation policy.</p>
            {detail.occurrence.confirmed_by_user ? <p>Confirmed by you.{detail.occurrence.confirmation_review_required ? ' Evidence has changed or is unavailable; review this confirmation.' : ' This is your confirmation, not automatic verification.'}</p> : null}
            {detail.human_confirmation ? <RecordedEvidence confirmation={detail.human_confirmation} /> : null}
            <div className="coverage-confirmation-actions">
              {detail.human_confirmation ? <Button onClick={() => setPreview({ documentId: detail.human_confirmation!.document_id, title: `Paperless #${detail.human_confirmation!.document_id}` })}>Preview confirmed document</Button> : null}
              {detail.occurrence.confirmed_by_user && detail.occurrence.fulfilled_document_id ? <Button disabled={busy || Boolean(detail.pending_match && detail.pending_match.document_id !== detail.occurrence.fulfilled_document_id)} onClick={() => void reviewMatch({
                document_id: detail.occurrence.fulfilled_document_id!, document_date: detail.occurrence.fulfilled_at?.slice(0, 10) ?? null,
                title: `Paperless #${detail.occurrence.fulfilled_document_id}`, already_assigned: false,
              })}>Review your confirmation</Button> : null}
            </div>
            {detail.occurrence.confirmed_by_user && detail.pending_match && detail.pending_match.document_id !== detail.occurrence.fulfilled_document_id ? <p>Discard the other pending proposal before reviewing this confirmation.</p> : null}
            {detail.pending_match ? <div role="status">
              <p>Unverified proposal: Paperless #{detail.pending_match.document_id}. It does not confirm this schedule. Any existing confirmation remains unchanged.</p>
              <Button disabled={busy} onClick={() => void reviewMatch({
                document_id: detail.pending_match!.document_id,
                document_date: detail.pending_match!.document_date,
                title: `Paperless #${detail.pending_match!.document_id}`,
                already_assigned: false,
              })}>Review proposal again</Button>{' '}
              <Button disabled={busy} onClick={() => void discardPending()}>Discard proposal</Button>
            </div> : null}
            <Button onClick={() => void loadMatches()} disabled={busy}>
              <FileSearch /> {matches ? 'Refresh near matches' : 'Inspect near matches'}
            </Button>
            {matches ? (
              <div className="coverage-match-list">
                {matches.length === 0 ? <p>No nearby Paperless documents were found.</p> : matches.map((match) => (
                  <article key={match.document_id}>
                    <div>
                      <strong>{match.title}</strong>
                      <span>Paperless #{match.document_id} · {formatDate(match.document_date)}{match.document_type ? ` · ${match.document_type}` : ''}</span>
                    </div>
                    <Button size="sm" variant="primary" disabled={busy || match.already_assigned || Boolean(detail.pending_match && detail.pending_match.document_id !== match.document_id)} onClick={() => void reviewMatch(match)}>
                      {match.already_assigned ? 'Already assigned' : 'Review document'}
                    </Button>
                  </article>
                ))}
              </div>
            ) : null}
            {selectedMatch ? <Button onClick={() => setPreview({ documentId: selectedMatch.document_id, title: selectedMatch.title })}>Preview selected document</Button> : null}
            {recognition && selectedMatch ? <div aria-live="polite">
              <h4>Review Paperless #{selectedMatch.document_id}</h4>
              {recognition.evidence?.covered_dates?.freshness === 'fresh' ? <div>
                <p>Extracted dates are suggestions, not verified evidence. Check the document before using them.</p>
                {!recognition.evidence.covered_dates.candidates.length ? <p>No extracted dates available ({recognition.evidence.covered_dates.status ?? 'unknown'}).</p> : null}
                {recognition.evidence.covered_dates.ocr_truncated || recognition.evidence.covered_dates.model_input_truncated ? <p>Analysis used incomplete text; additional dates may be missing.</p> : null}
                {recognition.evidence.covered_dates.candidates.map((candidate, index) => <div key={`${candidate.source}-${index}`}>
                  <p>{candidate.start_date ?? 'Unknown start'} to {candidate.end_date ?? 'unknown end'} · {candidate.source.toUpperCase()} · {candidate.confidence} confidence: {candidate.evidence}</p>
                  <Button size="sm" onClick={() => {
                    setCoveredStart(candidate.start_date ?? '');
                    setCoveredEnd(candidate.end_date ?? '');
                  }}>Use these dates</Button>
                </div>)}
              </div> : recognition.evidence?.covered_dates?.freshness === 'stale' || recognition.evidence?.covered_dates?.freshness === 'unavailable' ? <p>Extracted dates are stale or unavailable and cannot be used without a fresh review.</p> : null}
              <p>Enter the document’s covered dates if known. The Paperless document date is not evidence of coverage.</p>
              <div className="coverage-grace-control">
                <label>Covered period starts<input type="date" value={coveredStart} onChange={(event) => setCoveredStart(event.target.value)} /></label>
                <label>Covered period ends<input type="date" value={coveredEnd} onChange={(event) => setCoveredEnd(event.target.value)} /></label>
              </div>
              <p>These optional dates inform the suggestion and are saved when you confirm receipt. They are not saved if you leave a proposal unverified.</p>
              {periodSuggestion ? <p>
                Suggested period: <strong>{periodSuggestion}</strong>. This is advisory; verify the document and choose the correct period yourself.
                {periodSuggestion !== occurrence.period_key ? ` This differs from the selected period ${occurrence.period_key}; return to Coverage to choose another period if needed.` : null}
              </p> : <p>No period suggestion available. Suggestions require both covered dates and a supported monthly convention. Choose the period manually for quarterly or annual schedules, unknown dates, or ranges spanning multiple cycles.</p>}
              {recognition.conflicts.length ? <>
                <p>Recognition conflicts with this schedule:</p>
                <ul>{recognition.conflicts.map((conflict) => <li key={conflict.code}>
                  {humanize(conflict.code)}: required {JSON.stringify(conflict.expected)}, found {JSON.stringify(conflict.actual)}.
                </li>)}</ul>
                <label className="coverage-review-checkbox"><input type="checkbox" checked={override} onChange={(event) => setOverride(event.target.checked)} /> Override these specific conflicts for this document and period</label>
              </> : <p>No known recognition conflicts.</p>}
              {recognition.unverified.length ? <>
                <p>Cannot verify: {recognition.unverified.map(humanize).join(', ')}. You can leave this proposal open or explicitly confirm receipt yourself.</p>
              </> : null}
              <label className="coverage-review-checkbox"><input type="checkbox" checked={confirmByUser} onChange={(event) => setConfirmByUser(event.target.checked)} /> I confirm this document was received for this schedule and period</label>
              {coveredStart && coveredEnd && coveredStart > coveredEnd ? <p role="alert">Covered period start must not be after its end.</p> : null}
              <Button disabled={busy || (recognition.conflicts.length > 0 && !override) || (!recognition.unverified.length && !confirmByUser) || Boolean(coveredStart && coveredEnd && coveredStart > coveredEnd)} onClick={() => void reassign()}>
                {recognition.unverified.length && !confirmByUser ? 'Save unverified proposal' : 'Confirm received by you'}
              </Button>
            </div> : null}
          </section>
          <section>
            <h3>Wait for a known delay</h3>
            <div className="coverage-grace-control">
              <label>Extend this occurrence through<input type="date" value={extendUntil} min={occurrence.due_end} onChange={(event) => setExtendUntil(event.target.value)} /></label>
              <Button disabled={busy || !extendUntil} onClick={() => void extendGrace()}>Extend grace</Button>
            </div>
          </section>
          <section>
            <h3>Correct the policy</h3>
            <p className="coverage-help">Review series settings or retire the schedule. This is separate from document membership.</p>
            <div className="coverage-policy-actions">
              <Link className="coverage-primary-link" to={scheduleLink(detail.series.id)}>Review schedule</Link>
              <Button variant="danger" disabled={busy || !detail.series.schedule} onClick={() => void retireExpectation()}>Retire schedule</Button>
            </div>
          </section>
          <section className="coverage-acquisition">
            <h3>Acquisition status</h3>
            <p>{detail.series.schedule?.acquisition_notes
              ?? 'No automatic retrieval is claimed here. Follow the schedule’s manual or connector guidance, then refresh Coverage after Paperless ingests the document.'}</p>
          </section>
        </div>
      ) : null}
      {preview ? createPortal(
        <DocumentViewerModal documentId={preview.documentId} title={preview.title} onClose={() => setPreview(null)} />,
        document.body,
      ) : null}
    </aside>
  );
}

export default function DocumentCoverage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const [occurrences, setOccurrences] = useState<CoverageOccurrence[]>([]);
  const [series, setSeries] = useState<DocumentSeries[]>([]);
  const [loading, setLoading] = useState(true);
  const [scheduleReviewLoading, setScheduleReviewLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scheduleReviewError, setScheduleReviewError] = useState<string | null>(null);
  const [selected, setSelected] = useState<CoverageOccurrence | null>(null);
  const [linkedOccurrenceLoading, setLinkedOccurrenceLoading] = useState(false);
  const [linkedOccurrenceError, setLinkedOccurrenceError] = useState<string | null>(null);
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);
  const [search, setSearch] = useState('');
  const stateFilter = searchParams.get('state') ?? '';
  const kindFilter = searchParams.get('kind') ?? '';
  const importanceFilter = searchParams.get('importance') ?? '';
  const sourceFilter = searchParams.get('source') ?? '';
  const occurrenceId = searchParams.get('occurrence');

  const load = useCallback(async (isRefresh = false) => {
    if (isRefresh) setRefreshing(true);
    else setLoading(true);
    setError(null);
    setScheduleReviewError(null);
    setScheduleReviewLoading(true);
    try {
      const [coverageResult, seriesResult] = await Promise.allSettled([
        endpoints.coverage.list(today(), horizonStart()) as Promise<CoverageOccurrence[]>,
        endpoints.documentSources.series() as Promise<DocumentSeries[]>,
      ]);
      if (coverageResult.status === 'fulfilled') {
        setOccurrences(coverageResult.value);
      } else {
        setError(errorMessage(coverageResult.reason));
      }
      if (seriesResult.status === 'fulfilled') {
        setSeries(seriesResult.value);
      } else {
        setScheduleReviewError(errorMessage(seriesResult.reason));
      }
    } catch (requestError) {
      setError(errorMessage(requestError));
      setScheduleReviewError(errorMessage(requestError));
    } finally {
      setLoading(false);
      setScheduleReviewLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    let active = true;
    if (loading || !occurrenceId) return () => { active = false; };
    const occurrence = error ? undefined : occurrences.find((item) => item.id === occurrenceId);
    setLinkedOccurrenceError(null);
    if (occurrence) {
      setLinkedOccurrenceLoading(false);
      setSelected(occurrence);
    } else {
      setSelected(null);
      setLinkedOccurrenceLoading(true);
      void (endpoints.coverage.detail(occurrenceId) as Promise<CoverageOccurrenceDetail>).then((detail) => {
        if (active) setSelected(detail.occurrence);
      }).catch((reason: unknown) => {
        if (active) setLinkedOccurrenceError(errorMessage(reason));
      }).finally(() => {
        if (active) setLinkedOccurrenceLoading(false);
      });
    }
    return () => { active = false; };
  }, [loading, error, occurrenceId, occurrences]);
  useEffect(() => {
    if (!toast) return undefined;
    const timeout = window.setTimeout(() => setToast(null), getToastDuration(toast.tone));
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const setFilter = (key: string, value: string) => {
    const next = new URLSearchParams(searchParams);
    if (value) next.set(key, value);
    else next.delete(key);
    setSearchParams(next, { replace: true });
  };

  const sources = useMemo(() => Array.from(new Set(occurrences.map((item) => item.source_name))).sort(), [occurrences]);
  const visible = useMemo(() => occurrences
    .filter((item) => !stateFilter || item.state === stateFilter)
    .filter((item) => !kindFilter || item.kind === kindFilter)
    .filter((item) => !importanceFilter || item.importance === importanceFilter)
    .filter((item) => !sourceFilter || item.source_name === sourceFilter)
    .filter((item) => !search.trim() || [item.source_name, item.schedule_name, item.kind, item.period_key].some((value) => value.toLowerCase().includes(search.trim().toLowerCase())))
    .sort((left, right) => {
      const state = STATE_ORDER.indexOf(left.state) - STATE_ORDER.indexOf(right.state);
      return state || left.due_end.localeCompare(right.due_end);
    }), [importanceFilter, kindFilter, occurrences, search, sourceFilter, stateFilter]);
  const counts = useMemo(() => Object.fromEntries(STATE_ORDER.map((state) => [state, occurrences.filter((item) => item.state === state).length])), [occurrences]);
  const schedulesNeedingReview = useMemo(
    () => series
      .filter((item) => item.migration_review_required || item.schedule_review_required || item.schedule?.status === 'suggested')
      .sort((left, right) => left.name.localeCompare(right.name)),
    [series],
  );

  const changed = async (message: string) => {
    setToast({ message, tone: 'success' });
    closeDetail();
    await load(true);
  };

  const closeDetail = () => {
    setSelected(null);
    if (occurrenceId) {
      const next = new URLSearchParams(searchParams);
      next.delete('occurrence');
      setSearchParams(next, { replace: true });
    }
  };

  return (
    <div className="coverage-workspace">
      <header className="coverage-page-header">
        <div>
          <h1>Document Coverage</h1>
          <p>See what should exist now across statements, invoices, tax documents, renewals, records, and other recurring evidence.</p>
        </div>
        <div>
          <Button onClick={() => void load(true)} disabled={refreshing}><RefreshCw className={refreshing ? 'spin' : ''} /> {refreshing ? 'Refreshing…' : 'Refresh coverage'}</Button>
          <Link className="coverage-primary-link" to="/correspondents-home">Manage correspondents</Link>
        </div>
      </header>
      <section className="coverage-summary" aria-label="Coverage summary">
        {(['missing', 'skipped', 'due_soon', 'fulfilled', 'unmonitored'] as CoverageState[]).map((state) => (
          <button key={state} type="button" className={stateFilter === state ? 'active' : ''} onClick={() => setFilter('state', stateFilter === state ? '' : state)}>
            <StateIcon state={state} /><span>{stateLabel(state)}</span><strong>{counts[state]}</strong>
          </button>
        ))}
      </section>
      {scheduleReviewLoading ? (
        <div className="coverage-review-state" role="status">Checking schedules that need review…</div>
      ) : null}
      {scheduleReviewError ? (
        <div className="coverage-state-panel error coverage-review-error" role="alert">
          <strong>Schedule review status is unavailable</strong>
          <span>{scheduleReviewError}</span>
          <Button onClick={() => void load()}>Retry</Button>
        </div>
      ) : null}
      {!scheduleReviewLoading && !scheduleReviewError && schedulesNeedingReview.length > 0 ? (
        <section className="coverage-review-panel" aria-labelledby="coverage-review-heading">
          <header>
            <div>
              <h2 id="coverage-review-heading">Schedules needing review</h2>
              <p>Confirm these schedule anchors. Existing coverage dates remain unchanged until reviewed.</p>
            </div>
            <strong>{schedulesNeedingReview.length}</strong>
          </header>
          <ul>
            {schedulesNeedingReview.map((item) => (
              <li key={item.id}>
                <div>
                  <strong>{item.name}</strong>
                  <span>{humanize(item.kind)} · Source #{item.source_correspondent_id}{item.migration_review_required ? ' · Migration review required' : ''}</span>
                </div>
                <Link
                  aria-label={`Review schedule for ${item.name}`}
                  className="coverage-text-link"
                  to={scheduleLink(item.id)}
                >
                  Review schedule <ExternalLink />
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      <section className="coverage-toolbar" aria-label="Coverage filters">
        <label className="coverage-search"><Search /><input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Find source, schedule, period, or kind" /></label>
        <select aria-label="Coverage state" value={stateFilter} onChange={(event) => setFilter('state', event.target.value)}>
          <option value="">All coverage states</option>
          {STATE_ORDER.map((state) => <option key={state} value={state}>{stateLabel(state)}</option>)}
        </select>
        <select aria-label="Importance" value={importanceFilter} onChange={(event) => setFilter('importance', event.target.value)}>
          <option value="">All importance</option><option value="critical">Critical</option><option value="important">Important</option><option value="routine">Routine</option>
        </select>
        <select aria-label="Source" value={sourceFilter} onChange={(event) => setFilter('source', event.target.value)}>
          <option value="">All sources</option>{sources.map((source) => <option key={source} value={source}>{source}</option>)}
        </select>
        <select aria-label="Document kind" value={kindFilter} onChange={(event) => setFilter('kind', event.target.value)}>
          {KIND_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
        </select>
      </section>
      <main className="coverage-ledger">
        {occurrenceId && linkedOccurrenceLoading ? <div className="coverage-state-panel" role="status">Loading linked period…</div> : null}
        {occurrenceId && linkedOccurrenceError ? <div className="coverage-state-panel" role="alert">This linked period could not be loaded: {linkedOccurrenceError}</div> : null}
        <div className="coverage-ledger-heading"><span>Source and schedule</span><span>Expected window</span><span>Coverage</span><span>Evidence</span></div>
        {loading ? <div className="coverage-state-panel" role="status">Evaluating confirmed schedules…</div> : null}
        {!loading && error ? <div className="coverage-state-panel error" role="alert"><strong>Coverage is unavailable</strong><span>{error}</span><Button onClick={() => void load()}>Retry</Button></div> : null}
        {!loading && !error && visible.length === 0 ? <div className="coverage-state-panel"><strong>No occurrences match these filters</strong><span>Clear a filter or manage source expectations to change what Coverage evaluates.</span></div> : null}
        {!loading && !error ? visible.map((item) => (
          <button type="button" className="coverage-row" key={item.id} onClick={() => setSelected(item)}>
            <span className="coverage-row-title"><strong>{item.source_name}</strong><span>{item.schedule_name} · {humanize(item.kind)} · {humanize(item.importance)}</span></span>
            <span><strong>{formatDate(item.due_start)} – {formatDate(item.due_end)}</strong><small>{item.period_key}{item.grace_extended_until ? ` · extended to ${formatDate(item.grace_extended_until)}` : ''}</small></span>
            <span className={`coverage-status ${item.state}`}><StateIcon state={item.state} />{stateLabel(item.state)}</span>
            <span><strong>{item.fulfilled_document_id ? `Paperless #${item.fulfilled_document_id}` : item.pending_document_id ? `Unverified: Paperless #${item.pending_document_id}` : 'No qualifying document'}</strong><small>{item.confirmed_by_user ? `Confirmed by you${item.confirmation_review_required ? ' · Evidence changed; review needed' : ''}` : item.fulfilled_document_id && item.pending_document_id ? `Unverified proposal: Paperless #${item.pending_document_id}` : item.fulfilled_at ? formatDate(item.fulfilled_at) : 'Inspect evidence and recovery options'}</small>{item.confirmed_by_user && item.pending_document_id ? <small>Unverified proposal: Paperless #{item.pending_document_id}</small> : null}</span>
          </button>
        )) : null}
      </main>
      {selected ? <OccurrenceDrawer occurrence={selected} onClose={closeDetail} onChanged={(message) => void changed(message)} /> : null}
      {selected ? <button className="coverage-scrim" aria-label="Close coverage detail" onClick={closeDetail} /> : null}
      {toast ? <Toast message={toast.message} tone={toast.tone} onDismiss={() => setToast(null)} /> : null}
    </div>
  );
}
