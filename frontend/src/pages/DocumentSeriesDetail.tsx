import { ArrowLeft, ChevronLeft, ChevronRight, ClipboardList, Pencil, ScanText } from 'lucide-react';
import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, Toast } from '../components/ui';
import { OccurrenceDrawer } from '../components/CoverageOccurrenceReview';
import DocumentViewerModal from '../components/DocumentViewerModal';
import { SourceDocumentAmount, SourceDocumentInspector } from '../components/SourceDocumentEvidence';
import DocumentComparisonDialog from '../components/document-workspace/DocumentComparisonDialog';
import SeriesPeriodReview from '../components/document-workspace/SeriesPeriodReview';
import SeriesTitlePreview from '../components/SeriesTitlePreview';
import SeriesCoveredDateAnalysis from '../components/SeriesCoveredDateAnalysis';
import type { PeriodEvidence } from '../components/PeriodEvidenceDetails';
import { SeriesIcon } from '../components/SeriesIcon';
import type { CadenceFrequency, SeriesSchedule } from '../lib/documentSources';
import DocumentBrowser from '../components/DocumentBrowser';
import { SeriesSettingsPanel } from './SeriesSettings';
import LoadingSkeleton from '../components/LoadingSkeleton';
import { api, ApiError, endpoints } from '../lib/api';
import { anchoredSuggestionFrequency, documentDatePeriod } from '../lib/documentDatePeriod';
import { annualPeriodRange } from '../lib/seriesTiming';
import { documentDateRange } from '../lib/seriesDocumentDates';
import { suggestCoveredPeriod } from '../lib/coveredPeriod';
import { coverageTimelineEvidence } from '../lib/coverageTimeline';
import { useOcrIndicators } from '../hooks/useOcrIndicators';
import { useDocumentRangeSelection } from '../hooks/useDocumentRangeSelection';
import { DEFAULT_SERIES_DOCUMENT_QUERY, formatDate, humanize, matchesSeriesDocumentAssignmentFilter, seriesScheduleViews, type SeriesAcquisition, type CoveragePeriodReview, type DocumentSeries, type SeriesBrowseDocument, type SeriesBrowsePage, type SeriesCoveredDateStatusItem, type SeriesDeletionPreview, type SeriesDocumentAssignment, type SourceDocument } from '../lib/documentSources';
import '../styles/document-coverage.css';
import '../styles/coverage-timeline.css';
import '../styles/document-workspace-inbox.css';
import { TagList } from '../components/tags/TagPill';
import type { PaperlessTag } from '../lib/tags';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The series membership change could not be saved.';
}

function focusReviewSection(event: MouseEvent<HTMLAnchorElement>, targetId = 'series-migration-review') {
  event.preventDefault();
  const target = document.getElementById(targetId);
  if (targetId === 'series-migration-review') {
    const signals = target?.querySelector('details');
    if (signals) signals.open = true;
  }
  target?.focus({ preventScroll: true });
  target?.scrollIntoView?.();
}

function withLatestMembership(saved: DocumentSeries, current: DocumentSeries | null | undefined): DocumentSeries {
  return current?.id === saved.id && current.membership_revision > saved.membership_revision
    ? { ...saved, document_ids: current.document_ids, membership_revision: current.membership_revision }
    : saved;
}

function hasYearlyPeriods(schedule?: SeriesSchedule | null) {
  const rule = schedule?.calendar_rule?.rule_type;
  return schedule?.cadence?.frequency === 'annual' || rule === 'annual_month' || rule === 'tax_year';
}

// Yearly schedules page three calendar years (the API maximum); others page half-years.
function coverageWindow(offset: number, yearly = false) {
  const now = new Date();
  const first = yearly ? new Date(now.getFullYear() - 2 + offset * 3, 0, 1)
    : new Date(now.getFullYear(), Math.floor(now.getMonth() / 6) * 6 + offset * 6, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + (yearly ? 36 : 6), 0);
  const formatLocalDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  return { today: formatLocalDate(now), start: formatLocalDate(first), end: formatLocalDate(last) };
}

function coverageHistoryStart(today: string) {
  const start = new Date(`${today}T00:00:00Z`);
  start.setUTCDate(start.getUTCDate() - 1098);
  return start.toISOString().slice(0, 10);
}

async function fetchSeriesCoveredDateStatus(seriesId: string, documentIds: number[]) {
  const batches = Array.from({ length: Math.ceil(documentIds.length / 50) }, (_, index) =>
    documentIds.slice(index * 50, (index + 1) * 50));
  const responses = [];
  for (let index = 0; index < batches.length; index += 10) {
    responses.push(...await Promise.all(batches.slice(index, index + 10)
      .map((batch) => endpoints.documentSources.seriesCoveredDateStatus(seriesId, batch))));
  }
  return Object.fromEntries(responses.flatMap((response) => response.items)
    .map((item) => [item.document_id, item])) as Record<number, SeriesCoveredDateStatusItem>;
}

function periodWindowOffset(dueStart: string, yearly = false) {
  const year = Number(dueStart.slice(0, 4));
  const month = Number(dueStart.slice(5, 7)) - 1;
  const now = new Date();
  if (yearly) return Math.ceil((year - now.getFullYear()) / 3) || 0;
  const currentWindowMonth = Math.floor(now.getMonth() / 6) * 6;
  const currentWindowIndex = now.getFullYear() * 12 + currentWindowMonth;
  return Math.floor((year * 12 + month - currentWindowIndex) / 6);
}

function validPeriodDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function earliestPeriodWindowDate(schedule?: SeriesSchedule | null) {
  const cadence = schedule?.cadence;
  const start = cadence?.start_date;
  if (!start || !validPeriodDate(start) || schedule?.expectation_mode === 'one_off') return null;
  if (cadence.frequency === 'biweekly' || ['annual_month', 'tax_year'].includes(schedule?.calendar_rule?.rule_type ?? '')) return start;
  const earliest = new Date(`${start}T00:00:00Z`);
  earliest.setUTCDate(earliest.getUTCDate() - (cadence.availability_delay_days || 0));
  return earliest.toISOString().slice(0, 10);
}

function scheduledPeriodDate(periodKey: string, schedule?: SeriesSchedule | null) {
  const rule = schedule?.calendar_rule;
  if (rule?.rule_type === 'one_off' && rule.occurrence_id === periodKey) return rule.due_start ?? null;
  if ((rule?.rule_type === 'annual_month' || rule?.rule_type === 'tax_year') && /^\d{4}$/.test(periodKey) && rule.expected_month) {
    const year = Number(periodKey) - (rule.rule_type === 'tax_year' ? rule.tax_year_offset ?? 0 : 0);
    if (year >= 1 && year <= 9999) return `${String(year).padStart(4, '0')}-${String(rule.expected_month).padStart(2, '0')}-01`;
  }
  return null;
}

function periodDocumentIds(period: CoveragePeriodReview) {
  return Array.from(new Set([...period.period_document_ids, ...(period.fulfilled_document_id ? [period.fulfilled_document_id] : [])]));
}

function periodReviewDocumentIds(period: CoveragePeriodReview, suggestions: { month: string; document: SourceDocument }[]) {
  return new Set([...periodDocumentIds(period), ...(period.pending_document_id == null ? [] : [period.pending_document_id]),
    ...suggestions.filter((item) => item.month === period.period_key).map((item) => item.document.id)]);
}

function periodNeedsReview(period: CoveragePeriodReview) {
  return period.state === 'unverified' || period.pending_document_id != null
    || period.confirmation_review_required === true || periodDocumentIds(period).length > 1;
}

function periodStatusLabel(period: CoveragePeriodReview, migrationReviewRequired: boolean, acquisitionSource: SeriesAcquisition | null) {
  if (migrationReviewRequired) return 'Unmonitored';
  if (period.state === 'fulfilled') return 'Received';
  if (period.state === 'fulfilled_late') return 'Received late';
  if (period.state === 'due_soon') {
    if (acquisitionSource?.channel === 'portal_manual' && acquisitionSource.delivery_mode === 'pull') return 'Ready to download';
    if (acquisitionSource?.channel === 'email_manual' && acquisitionSource.delivery_mode === 'pull') return 'Check email';
    if (acquisitionSource?.channel === 'snail_mail' && acquisitionSource.delivery_mode === 'physical') return 'Waiting for mail';
    return 'In receipt window';
  }
  return humanize(period.state);
}

function periodMonth(periodKey: string) {
  if (/^\d{4}-\d{2}-\d{2}$/.test(periodKey)) {
    return new Date(`${periodKey}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  }
  const [year, month] = periodKey.split('-').map(Number);
  return Number.isFinite(year) && Number.isFinite(month)
    ? new Date(year, month - 1, 1).toLocaleDateString(undefined, { month: 'short' })
    : periodKey;
}

function possibleDocumentMonth(document: SourceDocument, assignment: SeriesDocumentAssignment, series: DocumentSeries, evidence?: PeriodEvidence | null): { month: string; source: 'covered dates' | 'document date' } | null {
  const cadence = series.schedule?.cadence;
  if (series.migration_review_required || series.schedule_review_required || series.schedule?.status !== 'confirmed' || series.schedule.monitoring_mode === 'none'
      || !cadence || !anchoredSuggestionFrequency(series.schedule)
      || assignment.legacy_period || assignment.confirmed.length || assignment.candidates.length || assignment.pending.length) return null;
  const candidate = evidence && evidence.stale === false && evidence.status === 'conclusive' ? evidence.candidates[0] : null;
  const covered = candidate?.start_date && candidate.end_date
    ? suggestCoveredPeriod(series.schedule, candidate.start_date, candidate.end_date) : null;
  const period = covered ?? documentDatePeriod(document.created, cadence.frequency, series.kind === 'statement',
    cadence.annual_period_timing === 'start' ? cadence.anchor?.month : undefined, cadence);
  return period && !assignment.dismissed_period_suggestions?.includes(period)
    ? { month: period, source: covered ? 'covered dates' : 'document date' } : null;
}

function DocumentDateEvidence({ document, period }: { document: SourceDocument; period: CoveragePeriodReview }) {
  const date = document.created?.slice(0, 10);
  const valid = (value: string | undefined) => {
    if (!value || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const parsed = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value;
  };
  if (!date || !valid(date)) return <small>Document date unavailable</small>;
  const comparable = valid(period.due_start) && valid(period.due_end);
  const inside = comparable && date >= period.due_start && date <= period.due_end;
  return <small className={comparable ? (inside ? 'series-date-within' : 'series-date-outside') : undefined}>
    Document date: {formatDate(date)} · {comparable ? (inside ? 'Within expected window' : 'Outside expected window') : 'Expected window unavailable'}
  </small>;
}

function DocumentComparisonSignals({ document, baseline }: { document: SourceDocument; baseline?: SourceDocument }) {
  if (!baseline || baseline.id === document.id) return null;
  const signals: string[] = [];
  const date = document.created?.slice(0, 10);
  const baselineDate = baseline.created?.slice(0, 10);
  if (/^\d{4}-\d{2}-\d{2}$/.test(date) && /^\d{4}-\d{2}-\d{2}$/.test(baselineDate)) {
    signals.push(date === baselineDate ? 'Same document date' : 'Different document dates');
  }
  const amount = document.document_amount?.trim();
  const baselineAmount = baseline.document_amount?.trim();
  const currency = document.document_currency?.trim().toUpperCase();
  if (amount && baselineAmount && currency && currency === baseline.document_currency?.trim().toUpperCase()
      && /^-?\d+(?:\.\d+)?$/.test(amount) && /^-?\d+(?:\.\d+)?$/.test(baselineAmount)) {
    const normalize = (value: string) => {
      const [whole, fraction = ''] = value.split('.');
      return `${whole.replace(/^(-?)0+(?=\d)/, '$1')}.${fraction.replace(/0+$/, '')}`;
    };
    signals.push(normalize(amount) === normalize(baselineAmount) ? 'Same amount' : 'Different amounts');
  }
  if (document.document_type && baseline.document_type) {
    signals.push(document.document_type.trim().toLowerCase() === baseline.document_type.trim().toLowerCase() ? 'Same type' : 'Different types');
  }
  return signals.length ? <small className="series-comparison-signals">Compared with #{baseline.id}: {signals.join(' · ')}</small> : null;
}

function formatPeriodWindow(start: string, end: string) {
  const startDate = new Date(`${start}T12:00:00`);
  const endDate = new Date(`${end}T12:00:00`);
  const startMonth = startDate.toLocaleDateString(undefined, { month: 'short' });
  const endMonth = endDate.toLocaleDateString(undefined, { month: 'short' });
  const year = endDate.getFullYear();
  return startDate.getFullYear() === year
    ? `${startMonth} – ${endMonth} ${year}`
    : `${startMonth} ${startDate.getFullYear()} – ${endMonth} ${year}`;
}

function formatExpectedWindow(start: string, end: string, periodKey: string) {
  const first = new Date(`${start}T12:00:00`);
  const last = new Date(`${end}T12:00:00`);
  if (Number.isNaN(first.valueOf()) || Number.isNaN(last.valueOf())) return `${formatDate(start)} – ${formatDate(end)}`;
  const month = (date: Date) => date.toLocaleDateString(undefined, { month: 'short' });
  if (first.getFullYear() !== last.getFullYear() || String(first.getFullYear()) !== periodKey.slice(0, 4)) return `${formatDate(start)} – ${formatDate(end)}`;
  if (first.getMonth() === last.getMonth()) return `${month(first)} ${first.getDate()} – ${last.getDate()}`;
  return `${month(first)} ${first.getDate()} – ${month(last)} ${last.getDate()}`;
}

type CatalogTag = PaperlessTag;
type CatalogOption = { id: number; name: string };

function DocumentTags({ document, tags }: { document: SourceDocument; tags: CatalogTag[] }) {
  return <TagList tags={document.tags} catalog={tags} focusable className="series-document-tags" />;
}

function assumedMonthGroups(documents: SourceDocument[], start: string, end: string) {
  const firstMonth = start.slice(0, 7);
  const lastMonth = end.slice(0, 7);
  const grouped = new Map<string, SourceDocument[]>();
  for (const document of documents) {
    const month = documentDatePeriod(document.created, 'monthly');
    if (!month || month < firstMonth || month > lastMonth) continue;
    const members = grouped.get(month) ?? [];
    members.push(document);
    grouped.set(month, members);
  }
  return [...grouped].sort(([a], [b]) => a.localeCompare(b))
    .map(([month, members]) => ({
      month,
      documents: members.sort((a, b) => a.created.localeCompare(b.created) || a.id - b.id),
    }));
}

function AssumedDocumentTimeline({ documents, memberCount, start, end, offset, loading, error, onMove, onPreview, onRetry }: {
  documents: SourceDocument[];
  memberCount: number;
  start: string;
  end: string;
  offset: number;
  loading: boolean;
  error: string | null;
  onMove: (direction: number) => void;
  onPreview: (document: SourceDocument) => void;
  onRetry: () => void;
}) {
  const groups = assumedMonthGroups(documents, start, end);
  const undated = documents.filter((document) => !documentDatePeriod(document.created, 'monthly'));
  const groupId = (month: string) => `series-assumed-month-${month}`;
  return <div className="series-timeline-shell">
    <header className="series-timeline-header">
      <div className="series-timeline-window series-timeline-window--earlier">
        <Button size="sm" onClick={() => onMove(-1)}><ChevronLeft size={16} aria-hidden="true" /> Earlier months</Button>
      </div>
      <div className="series-timeline-period">
        <strong>{formatPeriodWindow(start, end)}</strong>
        <span>Months assumed from Paperless document dates</span>
      </div>
      <div className="series-timeline-window series-timeline-window--later">
        <Button size="sm" disabled={offset >= 0} onClick={() => onMove(1)}>Later months <ChevronRight size={16} aria-hidden="true" /></Button>
      </div>
    </header>
    {error ? <p role="alert">Document details could not be loaded: {error} <Button onClick={onRetry}>Retry document details</Button></p>
      : loading ? <LoadingSkeleton label="Loading series documents…" rows={3} />
      : memberCount === 0 ? <p className="series-assumed-timeline-empty">This series has no member documents yet.</p>
        : groups.length === 0 && undated.length === 0 ? <p className="series-assumed-timeline-empty">No member documents have a document date in this window.</p> : <>
          {groups.length ? <ol className="series-timeline-track" aria-label="Assumed document months">
            {groups.map(({ month, documents: monthDocuments }) => <li key={month}>
              <button type="button" className={`series-timeline-marker series-timeline-marker--assumed coverage-timeline-state${monthDocuments.length > 1 ? ' has-review' : ''}`}
                aria-label={`${month}: ${monthDocuments.length} document${monthDocuments.length === 1 ? '' : 's'}, grouped by document date`}
                onClick={() => document.getElementById(groupId(month))?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' })}>
                <span className="series-timeline-marker-label">
                  <strong>{periodMonth(month)}</strong>
                  <span>{monthDocuments.length} document{monthDocuments.length === 1 ? '' : 's'}</span>
                </span>
              </button>
            </li>)}
          </ol> : null}
          <ol className="series-period-list" aria-label="Documents grouped by assumed month">
            {groups.map(({ month, documents: monthDocuments }) => <li className="series-assumed-month" id={groupId(month)} key={month} tabIndex={-1}>
              <div className="series-period-title">
                <strong>{month}</strong>
                <small>Assumed month</small>
              </div>
              <div className="series-period-evidence-list">
                {monthDocuments.map((document) => <article className="series-period-evidence" key={document.id}>
                  <button type="button" className="series-period-thumb" aria-label={`Preview ${document.title}`} onClick={() => onPreview(document)}>
                    <img src={endpoints.statements.documentThumb(String(document.id))} alt="" loading="lazy" />
                  </button>
                  <div>
                    <strong>{document.title}</strong>
                    <small>Paperless document date: {formatDate(document.created.slice(0, 10))} · #{document.id}</small>
                    {document.document_amount != null ? <small><SourceDocumentAmount document={document} /></small> : null}
                  </div>
                </article>)}
                {monthDocuments.length > 1 ? <p className="series-period-evidence-note">
                  Multiple documents share this assumed month. This grouping does not identify duplicates.
                </p> : null}
              </div>
            </li>)}
            {undated.length ? <li className="series-assumed-month series-assumed-month--undated">
              <div className="series-period-title"><strong>Date unavailable</strong><small>Not placed in a month</small></div>
              <div className="series-period-evidence-list">
                {undated.map((document) => <article className="series-period-evidence" key={document.id}>
                  <button type="button" className="series-period-thumb" aria-label={`Preview ${document.title}`} onClick={() => onPreview(document)}>
                    <img src={endpoints.statements.documentThumb(String(document.id))} alt="" loading="lazy" />
                  </button>
                  <div><strong>{document.title}</strong><small>Paperless document date unavailable · #{document.id}</small></div>
                </article>)}
              </div>
            </li> : null}
          </ol>
        </>}
  </div>;
}

function DocumentTitle({ document, id, loading, failed }: {
  document: SourceDocument | undefined;
  id: number;
  loading: boolean;
  failed: boolean;
}) {
  if (document) return <strong>{document.title}</strong>;
  if (loading) return <span className="series-document-title-loading" role="status" aria-label={`Loading document #${id}`}>
    <span className="skeleton-line" aria-hidden="true" />
    <span className="skeleton-line" aria-hidden="true" />
  </span>;
  return <strong>Document #{id} {failed ? 'unavailable' : 'not found in this source'}</strong>;
}

function DocumentThumbnailPlaceholder() {
  return <span className="series-period-thumb-placeholder" aria-hidden="true"><span className="skeleton-line" /></span>;
}

function TitleReviewDialog({ schedules, seriesName, documents, memberCount, onPreview, onApplied, onClose }: {
  schedules: ReturnType<typeof seriesScheduleViews>;
  seriesName: string;
  documents: SourceDocument[];
  memberCount: number;
  onPreview: (document: SourceDocument) => void;
  onApplied: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [applying, setApplying] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    if (element && typeof element.showModal === 'function') element.showModal();
    else if (element) element.open = true;
    return () => {
      if (element?.open && typeof element.close === 'function') element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return <dialog ref={dialog} className="series-period-dialog" aria-labelledby="series-title-dialog-title"
    onCancel={(event) => { event.preventDefault(); if (!applying) onClose(); }}>
    <header><h2 id="series-title-dialog-title">Review document titles</h2><Button disabled={applying} onClick={onClose}>Close</Button></header>
    <div className="series-period-dialog-content">
      {schedules.map((schedule) => <SeriesTitlePreview key={schedule.id} schedule={schedule} seriesName={seriesName}
        documents={documents} memberCount={memberCount} onPreview={onPreview} onApplied={onApplied} onApplyingChange={setApplying} autoOpen />)}
    </div>
  </dialog>;
}

type PeriodGroup =
  | { kind: 'period'; period: CoveragePeriodReview }
  | { kind: 'gap'; periods: CoveragePeriodReview[] };

function groupPeriods(periods: CoveragePeriodReview[], matches: (period: CoveragePeriodReview) => boolean): PeriodGroup[] {
  const groups: PeriodGroup[] = [];
  periods.forEach((period) => {
    if (matches(period)) {
      groups.push({ kind: 'period', period });
      return;
    }
    const last = groups.at(-1);
    if (last?.kind === 'gap') last.periods.push(period);
    else groups.push({ kind: 'gap', periods: [period] });
  });
  return groups;
}

function PeriodDetailsDialog({
  period, seriesName, migrationReviewRequired, acquisitionSource, documents, documentsLoading, documentsFailed, members, suggestions, onClose, onPreview, onCompare, onAssign, onChanged,
}: {
  period: CoveragePeriodReview;
  seriesName: string;
  migrationReviewRequired: boolean;
  acquisitionSource: SeriesAcquisition | null;
  documents: SourceDocument[];
  documentsLoading: boolean;
  documentsFailed: boolean;
  members: SourceDocument[];
  suggestions: SourceDocument[];
  onClose: () => void;
  onPreview: (document: SourceDocument) => void;
  onCompare: (current: number, other: number) => void;
  onAssign: (document: SourceDocument, period: CoveragePeriodReview) => void;
  onChanged: (message: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const ids = periodDocumentIds(period);
  const comparisonBase = period.fulfilled_document_id ?? ids[0];
  const comparisonOther = ids.find((id) => id !== comparisonBase);
  const potentialId = period.pending_document_id;
  const baselineId = comparisonBase ?? potentialId ?? suggestions[0]?.id;
  const baseline = documents.find((item) => item.id === baselineId);
  const [memberId, setMemberId] = useState('');
  const [otherActionsOpen, setOtherActionsOpen] = useState(false);

  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    if (element && typeof element.showModal === 'function') element.showModal();
    else if (element) element.open = true;
    return () => {
      if (element?.open && typeof element.close === 'function') element.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);

  const renderDocument = (id: number, role: string) => {
    const sourceDocument = documents.find((item) => item.id === id);
    const title = sourceDocument?.title ?? `document ${id}`;
    return (
      <article className="series-period-evidence" key={`${role}:${id}`}>
        {sourceDocument ? <button type="button" className="series-period-thumb" aria-label={`Preview ${title}`}
          onClick={() => onPreview(sourceDocument)}>
          <img src={endpoints.statements.documentThumb(String(id))} alt="" loading="lazy" />
        </button> : documentsLoading ? <DocumentThumbnailPlaceholder /> : null}
        <div><DocumentTitle document={sourceDocument} id={id} loading={documentsLoading} failed={documentsFailed} /><small>{role} · #{id}</small>
          {sourceDocument ? <><DocumentDateEvidence document={sourceDocument} period={period} />
            {sourceDocument.document_amount != null ? <small><SourceDocumentAmount document={sourceDocument} /></small> : null}
            <DocumentComparisonSignals document={sourceDocument} baseline={baseline} /></> : null}</div>
        {sourceDocument ? <Button size="sm" onClick={() => onPreview(sourceDocument)}>Preview</Button> : null}
      </article>
    );
  };

  return (
    <dialog ref={dialog} className="series-period-dialog" aria-labelledby="series-period-dialog-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <header>
        <div><h2 id="series-period-dialog-title">Period {period.period_key}</h2><p>{seriesName}</p></div>
        <Button onClick={onClose}>Close</Button>
      </header>
      <div className="series-period-dialog-content">
        <span className={`coverage-status ${period.state}`}>{periodStatusLabel(period, migrationReviewRequired, acquisitionSource)}</span>
        {periodNeedsReview(period) ? <span className="coverage-status due_soon">Needs review</span> : null}
        <p><strong>Expected window:</strong> {formatDate(period.due_start)} – {formatDate(period.due_end)}</p>
        <h3>Document evidence</h3>
        {ids.length || potentialId != null ? (
          <div className="series-period-evidence-list">
            {ids.map((id) => renderDocument(id, id === period.fulfilled_document_id
              ? 'Current · primary'
              : period.fulfilled_document_id != null ? 'Also assigned · not primary' : 'Associated · not confirmed as coverage'))}
            {potentialId != null ? renderDocument(potentialId, 'Potential · not confirmed') : null}
          </div>
        ) : <p>No confirmed document currently covers this period.</p>}
        {ids.length > 1 ? <p>Multiple documents are assigned. Compare them before deciding whether they overlap; this is not a duplicate finding.</p> : null}
        {potentialId != null ? <p>{period.fulfilled_document_id != null
          ? 'The current match remains in place while this potential match is reviewed.'
          : 'This potential match has not been confirmed.'}</p> : null}
        {potentialId != null && !migrationReviewRequired && members.some((member) => member.id === potentialId) ? <Button size="sm" onClick={() => {
          const member = members.find((item) => item.id === potentialId);
          if (member) onAssign(member, period);
        }}>Review proposal</Button> : null}
        {period.confirmed_by_user ? <p>Receipt confirmed by you.</p> : null}
        {period.confirmation_review_required ? <p>Confirmation evidence needs review.</p> : null}
        {suggestions.length ? <section aria-label="Possible series members for this period">
          <h3>Possible members for this period</h3>
          <p>Not assigned. Compare details and verify covered dates before matching; similarities do not establish duplicates.</p>
          {suggestions.map((document) => <article className="series-period-evidence" key={document.id}>
            <button type="button" className="series-period-thumb" aria-label={`Preview ${document.title}`} onClick={() => onPreview(document)}>
              <img src={endpoints.statements.documentThumb(String(document.id))} alt="" loading="lazy" />
            </button>
            <div><strong>{document.title}</strong><small>Possible match · not assigned · #{document.id}</small>
              <DocumentDateEvidence document={document} period={period} />
              {document.document_amount != null ? <small><SourceDocumentAmount document={document} /></small> : null}
              <DocumentComparisonSignals document={document} baseline={baseline} /></div>
            <div className="series-document-actions">
              {baselineId != null && baselineId !== document.id ? <Button size="sm" onClick={() => onCompare(baselineId, document.id)}>Compare with #{baselineId}</Button> : null}
              <Button variant="primary" size="sm" aria-label={`Review suggestion for ${document.title}, document ${document.id}`} onClick={() => onAssign(document, period)}>Review match</Button>
            </div>
          </article>)}
        </section> : null}
        {members.length && !migrationReviewRequired ? <section className="series-period-assign">
          <h3>Assign a series member</h3>
          <label>Document
            <select value={memberId} onChange={(event) => setMemberId(event.target.value)}>
              <option value="">Choose a document</option>
              {members.map((document) => <option value={document.id} key={document.id}>{document.title} · {formatDate(document.created)} · #{document.id}</option>)}
            </select>
          </label>
          <Button size="sm" disabled={!memberId} onClick={() => {
            const member = members.find((document) => document.id === Number(memberId));
            if (member) onAssign(member, period);
          }}>Review assignment</Button>
        </section> : null}
        <details onToggle={(event) => setOtherActionsOpen(event.currentTarget.open)}>
          <summary>Other period actions and evidence</summary>
          {otherActionsOpen ? <OccurrenceDrawer occurrence={period} embedded onClose={onClose} onChanged={onChanged} /> : null}
        </details>
      </div>
      {comparisonBase != null && (comparisonOther != null || (potentialId != null && potentialId !== comparisonBase)) ? <footer>
        {comparisonBase != null && comparisonOther != null ? <Button onClick={() => onCompare(comparisonBase, comparisonOther)}>
          Compare documents
        </Button> : null}
        {comparisonBase != null && potentialId != null && potentialId !== comparisonBase
          ? <Button onClick={() => onCompare(comparisonBase, potentialId)}>Compare current with potential</Button> : null}
      </footer> : null}
    </dialog>
  );
}

function MemberPeriodDialog({ document: sourceDocument, documents, seriesId, correspondentId, period, suggestion, dateSuggestionFrequency, dateSuggestionCadence, priorMonthOnFirst, annualStartMonth, dismissedPeriods, onClose, onConfirmed, onDismissed, onCompare, onEvidence }: {
  document: SourceDocument;
  documents: SourceDocument[];
  seriesId: string;
  correspondentId: number;
  period?: { id: string; key: string };
  suggestion: { month: string; source: 'covered dates' | 'document date' } | null;
  dateSuggestionFrequency: CadenceFrequency | null;
  dateSuggestionCadence?: { expected_days?: [number, number] | null; start_date?: string | null } | null;
  priorMonthOnFirst: boolean;
  annualStartMonth?: number;
  dismissedPeriods: string[];
  onEvidence: (results: Record<number, PeriodEvidence | null>) => void;
  onClose: () => void;
  onConfirmed: () => void;
  onDismissed: () => void;
  onCompare: (otherId: number, periodKey: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [initialSuggestion] = useState(suggestion);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    if (element && typeof element.showModal === 'function') element.showModal();
    else if (element) element.open = true;
    return () => {
      if (element?.open && typeof element.close === 'function') element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return <dialog ref={dialog} className="series-period-dialog series-assignment-dialog" aria-labelledby="member-period-dialog-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header><div><h2 id="member-period-dialog-title">Match document to period</h2></div>
      <Button onClick={onClose}>Close</Button></header>
    <div className="series-period-dialog-content">
      <SeriesPeriodReview documentId={sourceDocument.id} documentDate={sourceDocument.created} sourceDocument={sourceDocument} relatedDocuments={documents}
        onPreview={() => setPreviewOpen(true)} seriesId={seriesId} initialPeriodId={period?.id} initialPeriodKey={period?.key}
        showDateSuggestion={Boolean(initialSuggestion)} suggestedPeriodKey={initialSuggestion?.month ?? null} suggestionSource={initialSuggestion?.source}
        dateSuggestionFrequency={dateSuggestionFrequency} dateSuggestionCadence={dateSuggestionCadence} priorMonthOnFirst={priorMonthOnFirst} annualStartMonth={annualStartMonth} preselectSuggestion={Boolean(initialSuggestion)} dismissedPeriods={dismissedPeriods} onConfirmed={onConfirmed} onDismissed={onDismissed} onCompare={onCompare} />
      {sourceDocument.correspondent_id === undefined || sourceDocument.correspondent_id === correspondentId
        ? <SeriesCoveredDateAnalysis correspondentId={correspondentId}
          selected={[sourceDocument.id]} documents={documents} onEvidence={onEvidence} />
        : <p>Manual analysis is unavailable because this member now belongs to another correspondent. Series re-scan remains available from the document list.</p>}
    </div>
    {previewOpen ? <DocumentViewerModal documentId={sourceDocument.id} title={sourceDocument.title}
      showMonarchDelivery={false} preserveContext onClose={() => setPreviewOpen(false)} /> : null}
  </dialog>;
}

type Correction = {
  operation: 'remove' | 'move' | 'split' | 'merge';
  document_ids: number[];
  target_series_id?: string | null;
  new_series_name?: string | null;
};
type CorrectionPreview = {
  correction: Correction;
  source: DocumentSeries;
  target: DocumentSeries | null;
  source_members: { document_id: number; period_key: string | null }[];
  target_members: { document_id: number; period_key: string | null }[];
  schedules: { series_id: string; series_name: string; status: string; updated_at: string }[];
  affected_matches: { document_id: number; document_date: string | null; period_key: string }[];
  affected_schedule_matches: { series_id: string; series_name: string; schedule_status: string; document_id: number; document_date: string | null; period_key: string }[];
  can_apply: boolean;
};

export default function DocumentSeriesDetail() {
  const selectPeriodRange = useDocumentRangeSelection<string>();
  const { seriesId = '' } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const linkedPeriod = searchParams.get('period');
  const linkedPeriodDate = searchParams.get('period_due');
  const linkedPeriodWindow = searchParams.get('period_window');
  const titleReview = searchParams.get('titleReview') === '1';
  const [series, setSeries] = useState<DocumentSeries | null>(null);
  const [allSeries, setAllSeries] = useState<DocumentSeries[]>([]);
  const [selected, setSelected] = useState<number[]>([]);
  const [newName, setNewName] = useState('');
  const [targetId, setTargetId] = useState('');
  const [documents, setDocuments] = useState<SourceDocument[]>([]);
  const [seriesBrowseRows, setSeriesBrowseRows] = useState<SeriesBrowseDocument[]>([]);
  const [comparisonRows, setComparisonRows] = useState<SeriesBrowseDocument[]>([]);
  const [comparisonIndexOpen, setComparisonIndexOpen] = useState(false);
  const [comparisonIndexLoading, setComparisonIndexLoading] = useState(false);
  const [comparisonIndexError, setComparisonIndexError] = useState<string | null>(null);
  const [comparisonIndexRevision, setComparisonIndexRevision] = useState(0);
  const [seriesBrowseMembership, setSeriesBrowseMembership] = useState<SeriesBrowsePage['series_membership'] | null>(null);
  const [seriesMetadataUnavailable, setSeriesMetadataUnavailable] = useState(false);
  const [seriesMetadataError, setSeriesMetadataError] = useState<string | null>(null);
  const [seriesBrowseLoading, setSeriesBrowseLoading] = useState(false);
  const [seriesBrowseError, setSeriesBrowseError] = useState<string | null>(null);
  const [seriesBrowseRevision, setSeriesBrowseRevision] = useState(0);
  const [seriesBrowseQuery, setSeriesBrowseQuery] = useState(DEFAULT_SERIES_DOCUMENT_QUERY);
  const [adding, setAdding] = useState<number[]>([]);
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const [detailPeriod, setDetailPeriod] = useState<CoveragePeriodReview | null>(null);
  const [reviewDocument, setReviewDocument] = useState<{ document: SourceDocument; period?: { id: string; key: string } } | null>(null);
  const [selectedPeriodId, setSelectedPeriodId] = useState<string | null>(null);
  const [comparison, setComparison] = useState<{ current: number; other: number; currentLabel?: string; periodId?: string; periodKey?: string; suggestionIds?: number[] } | null>(null);
  // Periods reload after a save; keep the compared one so the open dialog does not lose its footer.
  const comparedPeriod = useRef<CoveragePeriodReview | null>(null);
  const [correctionPreview, setCorrectionPreview] = useState<CorrectionPreview | null>(null);
  const correctionPreviewRef = useRef<HTMLElement>(null);
  const [offerTitleReview, setOfferTitleReview] = useState(false);
  const [titleDialogOpen, setTitleDialogOpen] = useState(false);
  const openedTitleDeepLink = useRef<string | null>(null);
  const [membershipAction, setMembershipAction] = useState<'split' | 'move' | 'merge' | null>(null);
  const [catalogTags, setCatalogTags] = useState<CatalogTag[]>([]);
  const [catalogDocumentTypes, setCatalogDocumentTypes] = useState<CatalogOption[]>([]);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [actionAttention, setActionAttention] = useState<Set<number>>(new Set());
  const [indicatorError, setIndicatorError] = useState<string | null>(null);
  const [indicatorRevision, setIndicatorRevision] = useState(0);
  const [titleFindings, setTitleFindings] = useState<Set<number>>(new Set());
  const [titleIndicatorError, setTitleIndicatorError] = useState<string | null>(null);
  const [titleIndicatorsLoaded, setTitleIndicatorsLoaded] = useState(false);
  const [resolutions, setResolutions] = useState<Record<string, 'unmatch' | 'move'>>({});
  const [documentsLoading, setDocumentsLoading] = useState(true);
  const [documentsEnriching, setDocumentsEnriching] = useState(false);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [documentsEnrichmentError, setDocumentsEnrichmentError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [periods, setPeriods] = useState<CoveragePeriodReview[] | null>(null);
  const [periodsWindowOffset, setPeriodsWindowOffset] = useState<number | null>(null);
  const [periodError, setPeriodError] = useState<string | null>(null);
  const [periodErrorWindowOffset, setPeriodErrorWindowOffset] = useState<number | null>(null);
  const [periodRevision, setPeriodRevision] = useState(0);
  const [missingSummaryPeriods, setMissingSummaryPeriods] = useState<CoveragePeriodReview[] | null>(null);
  const [missingSummaryError, setMissingSummaryError] = useState<string | null>(null);
  const [missingSummaryRevision, setMissingSummaryRevision] = useState(0);
  const [pendingMissingJump, setPendingMissingJump] = useState<{ periodId: string; windowOffset: number } | null>(null);
  const [pendingPeriodJump, setPendingPeriodJump] = useState<{ periodKey: string; windowOffset: number; initialOffset: number; attempt: number } | null>(null);
  const [periodLinkLoading, setPeriodLinkLoading] = useState(false);
  const [periodLinkError, setPeriodLinkError] = useState<string | null>(null);
  const [periodLinkRevision, setPeriodLinkRevision] = useState(0);
  const [assignments, setAssignments] = useState<SeriesDocumentAssignment[] | null>(null);
  const [coveredDateStatus, setCoveredDateStatus] = useState<Record<number, SeriesCoveredDateStatusItem>>({});
  const [coveredDateStatusError, setCoveredDateStatusError] = useState<string | null>(null);
  const [coveredDateStatusRevision, setCoveredDateStatusRevision] = useState(0);
  const [coveredDateStatusPollRevision, setCoveredDateStatusPollRevision] = useState(0);
  const coveredDateStatusPollCursor = useRef(0);
  const [rescanBusy, setRescanBusy] = useState(false);
  const [rescanError, setRescanError] = useState<string | null>(null);
  const [coveredEvidence, setCoveredEvidence] = useState<Record<number, PeriodEvidence | null>>({});
  const [coveredEvidenceError, setCoveredEvidenceError] = useState<string | null>(null);
  const [correspondentName, setCorrespondentName] = useState('');
  const [activeTab, setActiveTab] = useState<'coverage' | 'documents' | 'add' | 'settings'>('coverage');
  const [settingsVisited, setSettingsVisited] = useState(false);
  const documentsTabRef = useRef<HTMLButtonElement>(null);
  const membershipFormRef = useRef<HTMLElement>(null);
  const openDocumentReview = useCallback((filter = 'review', documentId?: number) => {
    setSeriesBrowseQuery((current) => ({
      ...current, query: documentId === undefined ? '' : String(documentId),
      periodFilter: filter, titleFilter: 'all', availabilityFilter: 'all', pageNumber: 1,
    }));
    setActiveTab('documents');
    documentsTabRef.current?.focus();
  }, []);
  useEffect(() => {
    if (activeTab === 'settings') setSettingsVisited(true);
  }, [activeTab]);
  const [migrationBusy, setMigrationBusy] = useState(false);
  const [migrationError, setMigrationError] = useState<string | null>(null);
  const [deletionOpen, setDeletionOpen] = useState(false);
  const [deletionPreview, setDeletionPreview] = useState<SeriesDeletionPreview | null>(null);
  const [deletionLoading, setDeletionLoading] = useState(false);
  const [deletionBusy, setDeletionBusy] = useState(false);
  const [deletionAcknowledged, setDeletionAcknowledged] = useState(false);
  const [deletionError, setDeletionError] = useState<string | null>(null);
  const [deletionUncertain, setDeletionUncertain] = useState(false);
  const deletionDialogRef = useRef<HTMLDialogElement>(null);
  const updateCoveredEvidence = useCallback((results: Record<number, PeriodEvidence | null>) => {
    setCoveredEvidence((current) => ({ ...current, ...results }));
  }, []);
  const [assignmentError, setAssignmentError] = useState<string | null>(null);
  const requestedPeriodFilter = searchParams.get('period_filter');
  const periodFilter = ['missing', 'review', 'multiple', 'review_or_missing', 'attention', 'received', 'upcoming', 'skipped']
    .find((value) => value === requestedPeriodFilter) ?? 'all';
  const setPeriodFilter = (value: string) => {
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      if (value === 'all') next.delete('period_filter');
      else next.set('period_filter', value);
      return next;
    }, { replace: true });
  };
  const [windowOffset, setWindowOffset] = useState(0);
  const [timelineMinHeight, setTimelineMinHeight] = useState(0);
  const timelineShellRef = useRef<HTMLDivElement>(null);
  const loadRevision = useRef(0);
  const seriesMembershipRevision = series?.id === seriesId ? series.membership_revision : undefined;
  const linkSchedule = series?.id === seriesId ? series.schedule : undefined;
  const seriesMembershipIds = useMemo(() => series?.id === seriesId ? series.document_ids : [], [series?.id, series?.document_ids, seriesId]);

  const load = useCallback(async () => {
    const revision = ++loadRevision.current;
    setError(null);
    setDocumentsError(null);
    setDocumentsEnrichmentError(null);
    setDocumentsLoading(true);
    setDocumentsEnriching(false);
    let loadingDocuments = false;
    let loadingEnrichment = false;
    try {
      const seriesResponse = await endpoints.documentSources.series() as DocumentSeries[];
      if (revision !== loadRevision.current) return;
      setAllSeries((previous) => seriesResponse.map((item) => {
        const existing = previous.find((entry) => entry.id === item.id);
        return withLatestMembership(item, existing);
      }));
      const current = seriesResponse.find((item) => item.id === seriesId) ?? null;
      setSeries((previous) => current ? withLatestMembership(current, previous) : current);
      if (current) {
        loadingDocuments = true;
        const evidence = await endpoints.documentSources.documents(current.source_correspondent_id, false) as SourceDocument[];
        if (revision !== loadRevision.current) return;
        setDocuments(evidence);
        setDocumentsLoading(false);
        setDocumentsEnriching(true);
        loadingEnrichment = true;
        const enriched = await endpoints.documentSources.documents(current.source_correspondent_id) as SourceDocument[];
        if (revision !== loadRevision.current) return;
        setDocuments(enriched);
      } else {
        setError('This reviewed series no longer exists. Return to Document Sources and refresh.');
      }
    } catch (requestError) {
      if (revision === loadRevision.current) {
        if (loadingEnrichment) setDocumentsEnrichmentError(message(requestError));
        else if (loadingDocuments) setDocumentsError(message(requestError));
        else setError(message(requestError));
      }
    } finally {
      if (revision === loadRevision.current) {
        setDocumentsLoading(false);
        setDocumentsEnriching(false);
      }
    }
  }, [seriesId]);
  useEffect(() => {
    if (!titleReview) {
      openedTitleDeepLink.current = null;
      return;
    }
    if (series && titleReview && !series.migration_review_required && series.schedule?.status === 'confirmed'
      && series.schedule.expectation_mode !== 'not_expected' && series.schedule.title_convention
      && openedTitleDeepLink.current !== series.id) {
      openedTitleDeepLink.current = series.id;
      setTitleDialogOpen(true);
    }
  }, [series, titleReview]);
  useEffect(() => { setOfferTitleReview(false); }, [seriesId]);
  const seriesMembershipIdsKey = JSON.stringify(seriesMembershipIds);
  const seriesMemberIdSet = useMemo(() => new Set(JSON.parse(seriesMembershipIdsKey) as number[]), [seriesMembershipIdsKey]);
  const seriesBrowseFilterIds = useMemo(() => {
    if (seriesBrowseQuery.periodFilter === 'all' && seriesBrowseQuery.titleFilter === 'all') return undefined;
    const byId = new Map((assignments ?? []).filter((item) => item.is_member).map((item) => [item.document_id, item]));
    return (JSON.parse(seriesMembershipIdsKey) as number[]).filter((id) =>
      matchesSeriesDocumentAssignmentFilter(byId.get(id), seriesBrowseQuery.periodFilter, series?.schedule?.status === 'confirmed')
      && (seriesBrowseQuery.titleFilter === 'all' || titleFindings.has(id) === (seriesBrowseQuery.titleFilter === 'review')));
  }, [seriesMembershipIdsKey, seriesBrowseQuery.periodFilter, seriesBrowseQuery.titleFilter, assignments, titleFindings, series?.schedule?.status]);
  const coverageBrowseIdsKey = JSON.stringify([...new Set([
    ...(periods ?? []).flatMap((period) => [...periodDocumentIds(period), ...(period.pending_document_id == null ? [] : [period.pending_document_id])]),
  ])].filter((id) => seriesMemberIdSet.has(id)).slice(0, 100));
  const coverageRequestIdsKey = activeTab === 'coverage' ? coverageBrowseIdsKey : '[]';
  const { pageNumber: seriesBrowsePage, pageSize: seriesBrowsePageSize, sort: seriesBrowseSort,
    query: seriesBrowseSearch, titleFilter: seriesBrowseTitleFilter,
    availabilityFilter: seriesBrowseAvailabilityFilter } = seriesBrowseQuery;
  useEffect(() => {
    const coverageIds = JSON.parse(coverageRequestIdsKey) as number[];
    if (seriesMembershipRevision === undefined || activeTab !== 'documents' && (activeTab !== 'coverage' || !coverageIds.length)) return;
    let active = true;
    const controller = new AbortController();
    setSeriesBrowseRows([]);
    setSeriesBrowseMembership(null);
    setSeriesMetadataUnavailable(false);
    setSeriesMetadataError(null);
    setSeriesBrowseError(null);
    setSeriesBrowseLoading(true);
    const loadPage = async () => {
      const pageSize = activeTab === 'coverage' ? 100 : seriesBrowsePageSize;
      const page = await endpoints.documentViews.browseSeriesDocuments(seriesId, activeTab === 'coverage' ? 1 : seriesBrowsePage, {
        pageSize,
        ordering: activeTab === 'coverage' ? 'id' : { newest: '-created', oldest: 'created', title: 'title', id: 'id' }[seriesBrowseSort],
        search: activeTab === 'coverage' ? '' : seriesBrowseSearch,
        membershipRevision: seriesMembershipRevision,
        signal: controller.signal,
        documentIds: activeTab === 'coverage' ? coverageIds
          : seriesBrowseTitleFilter === 'clear' && seriesBrowseAvailabilityFilter === 'unavailable' ? [] : seriesBrowseFilterIds,
        availability: activeTab === 'coverage' ? undefined : seriesBrowseTitleFilter === 'clear' ? 'available'
          : seriesBrowseAvailabilityFilter === 'available' || seriesBrowseAvailabilityFilter === 'unavailable'
            ? seriesBrowseAvailabilityFilter : undefined,
      });
      if (!active) return;
      const membership = page.series_membership;
      const ids = new Set(JSON.parse(seriesMembershipIdsKey) as number[]);
      if (!membership || membership.revision !== seriesMembershipRevision || membership.total !== ids.size
        || page.results.length > pageSize || new Set(page.results.map((row) => row.id)).size !== page.results.length
        || page.results.some((row) => !ids.has(row.id)) || membership.matching !== page.count) {
        throw new ApiError('Series membership changed while loading its document page. Reload the series and retry.', 409);
      }
      setSeriesBrowseRows(page.results);
      setSeriesBrowseMembership(membership);
      setSeriesMetadataUnavailable(page.series_metadata_unavailable === true);
      setSeriesMetadataError(page.series_metadata_error?.message ?? null);
    };
    const loadSafely = () => loadPage().catch(async (reason: unknown) => {
      if (!active) return;
      setSeriesBrowseError(message(reason));
      if (reason instanceof ApiError && reason.status === 409) await load();
    }).finally(() => {
      if (active) setSeriesBrowseLoading(false);
    });
    const timeout = activeTab === 'documents' && seriesBrowseSearch.trim()
      ? window.setTimeout(() => void loadSafely(), 300) : null;
    if (timeout === null) void loadSafely();
    return () => {
      active = false;
      controller.abort();
      if (timeout !== null) window.clearTimeout(timeout);
    };
  }, [seriesId, seriesBrowseRevision, seriesMembershipRevision, seriesMembershipIdsKey, seriesBrowsePage,
    seriesBrowsePageSize, seriesBrowseSort, seriesBrowseSearch, seriesBrowseTitleFilter, seriesBrowseAvailabilityFilter,
    seriesBrowseFilterIds, activeTab, coverageRequestIdsKey, load]);
  useEffect(() => { setSeriesBrowseQuery(DEFAULT_SERIES_DOCUMENT_QUERY); }, [seriesId]);
  const suggestionCadence = series?.schedule?.cadence;
  const canSuggestPeriods = !series?.migration_review_required && !series?.schedule_review_required
    && series?.schedule?.status === 'confirmed' && series.schedule.monitoring_mode !== 'none'
    && (suggestionCadence?.frequency === 'monthly' || anchoredSuggestionFrequency(series.schedule) !== null);
  const yearlyPeriods = series?.id === seriesId && hasYearlyPeriods(series.schedule);
  const missingSuggestionIdsKey = JSON.stringify((canSuggestPeriods ? assignments ?? [] : [])
    .filter((item) => item.is_member && seriesMemberIdSet.has(item.document_id) && !item.legacy_period
      && !item.confirmed.length && !item.candidates.length && !item.pending.length
      && !documents.some((document) => document.id === item.document_id && document.created)
      && !seriesBrowseRows.some((row) => row.id === item.document_id && !row.series_member_unavailable && row.title && row.created)
      && !comparisonRows.some((row) => row.id === item.document_id && !row.series_member_unavailable && row.title && row.created))
    .map((item) => item.document_id));
  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    const ids = JSON.parse(missingSuggestionIdsKey) as number[];
    if ((!comparisonIndexOpen && !linkedPeriod) || activeTab !== 'coverage' || documentsLoading || documentsError
      || assignments === null || seriesMembershipRevision === undefined || !ids.length) {
      setComparisonIndexLoading(false);
      setComparisonIndexError(null);
      return () => { active = false; controller.abort(); };
    }
    setComparisonIndexLoading(true);
    setComparisonIndexError(null);
    const loadMissing = async () => {
      const rows: SeriesBrowseDocument[] = [];
      for (let index = 0; index < ids.length; index += 100) {
        const batch = ids.slice(index, index + 100);
        const page = await endpoints.documentViews.browseSeriesDocuments(seriesId, 1, {
          pageSize: 100, ordering: 'id', search: '', membershipRevision: seriesMembershipRevision,
          signal: controller.signal, documentIds: batch,
        });
        if (!active) return;
        if (!page.series_membership || page.series_membership.revision !== seriesMembershipRevision
          || page.series_membership.total !== seriesMemberIdSet.size || page.results.length !== batch.length
          || page.results.some((row) => !batch.includes(row.id))
          || new Set(page.results.map((row) => row.id)).size !== page.results.length) {
          throw new Error('Series membership changed while loading comparison evidence. Refresh and retry.');
        }
        if (page.series_metadata_unavailable || page.results.some((row) => row.series_member_unavailable || !row.title || !row.created)) {
          throw new Error('Some member details are unavailable, so possible overlaps may be missing.');
        }
        rows.push(...page.results);
      }
      if (active) setComparisonRows((current) => [...current.filter((row) => !ids.includes(row.id)), ...rows]);
    };
    void loadMissing().catch((reason: unknown) => {
      if (active) setComparisonIndexError(message(reason));
    }).finally(() => {
      if (active) setComparisonIndexLoading(false);
    });
    return () => { active = false; controller.abort(); };
  }, [comparisonIndexOpen, linkedPeriod, activeTab, documentsLoading, documentsError, assignments, missingSuggestionIdsKey,
    seriesId, seriesMembershipRevision, seriesMemberIdSet, comparisonIndexRevision]);
  useEffect(() => { setComparisonRows([]); }, [seriesId, seriesMembershipRevision]);
  useEffect(() => {
    setSeries(null);
    setDocuments([]);
    setSeriesBrowseRows([]);
    setSeriesBrowseMembership(null);
    setSeriesMetadataUnavailable(false);
    setSeriesMetadataError(null);
    setSelected([]);
    setCoveredEvidence({});
    setAdding([]);
    setActiveTab('coverage');
    setSettingsVisited(false);
    setPreview(null);
    setDetailPeriod(null);
    setReviewDocument(null);
    setSelectedPeriodId(null);
    setComparison(null);
    setWindowOffset(0);
    setTimelineMinHeight(0);
    setPendingMissingJump(null);
    setPendingPeriodJump(null);
    setCorrectionPreview(null);
    setTitleDialogOpen(false);
    setMembershipAction(null);
    void load();
    return () => { loadRevision.current += 1; };
  }, [load]);
  useLayoutEffect(() => { if (correctionPreview) correctionPreviewRef.current?.focus(); }, [correctionPreview]);
  useLayoutEffect(() => { if (membershipAction) membershipFormRef.current?.focus(); }, [membershipAction, activeTab]);
  useEffect(() => {
    const dialog = deletionDialogRef.current;
    if (!deletionOpen || !dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.open = true;
    return () => {
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
    };
  }, [deletionOpen]);
  useEffect(() => {
    if (!series?.id || searchParams.get('section') !== 'member-period-review') return;
    openDocumentReview();
  }, [searchParams, series?.id, openDocumentReview]);
  useEffect(() => {
    let active = true;
    const { today, start, end } = coverageWindow(windowOffset, yearlyPeriods);
    setPeriods(null);
    setPeriodsWindowOffset(null);
    setPeriodError(null);
    setPeriodErrorWindowOffset(null);
    void endpoints.coverage.seriesPeriods(seriesId, end, start, today).then((result) => {
      if (active) {
        setPeriods(result);
        setPeriodsWindowOffset(windowOffset);
      }
    }).catch((reason: unknown) => {
      if (active) {
        setPeriodError(reason instanceof Error ? reason.message : 'Coverage periods could not be loaded.');
        setPeriodErrorWindowOffset(windowOffset);
      }
    });
    return () => { active = false; };
  }, [seriesId, periodRevision, windowOffset, yearlyPeriods]);
  useEffect(() => {
    let active = true;
    const { today } = coverageWindow(0);
    setMissingSummaryPeriods(null);
    setMissingSummaryError(null);
    void endpoints.coverage.seriesPeriods(seriesId, today, coverageHistoryStart(today), today).then((result) => {
      if (active) setMissingSummaryPeriods(result);
    }).catch((reason: unknown) => {
      if (active) setMissingSummaryError(reason instanceof Error ? reason.message : 'Missing-period summary could not be loaded.');
    });
    return () => { active = false; };
  }, [seriesId, periodRevision, missingSummaryRevision]);
  useEffect(() => {
    let active = true;
    setPendingPeriodJump(null);
    setPeriodLinkError(null);
    setPeriodLinkLoading(false);
    if (!linkedPeriod) {
      setSelectedPeriodId(null);
      return () => { active = false; };
    }
    setActiveTab('coverage');
    setPeriodLinkLoading(true);
    if (series?.id !== seriesId) return () => { active = false; };
    const openPeriod = (dueStart: string) => {
      const offset = periodWindowOffset(dueStart, yearlyPeriods);
      setPendingPeriodJump({ periodKey: linkedPeriod, windowOffset: offset, initialOffset: offset, attempt: 0 });
      setWindowOffset(offset);
    };
    if (linkedPeriodWindow) {
      if (validPeriodDate(linkedPeriodWindow) && ['01-01', '07-01'].includes(linkedPeriodWindow.slice(5))) openPeriod(linkedPeriodWindow);
      else {
        setPeriodLinkError('The linked period has an invalid coverage window.');
        setPeriodLinkLoading(false);
      }
    } else if (linkedPeriodDate) {
      if (validPeriodDate(linkedPeriodDate)) openPeriod(linkedPeriodDate);
      else {
        setPeriodLinkError('The linked period has an invalid due date.');
        setPeriodLinkLoading(false);
      }
    } else if (scheduledPeriodDate(linkedPeriod, linkSchedule)) {
      const date = scheduledPeriodDate(linkedPeriod, linkSchedule);
      if (date && validPeriodDate(date)) openPeriod(date);
      else {
        setPeriodLinkError('The linked period has an invalid scheduled due date.');
        setPeriodLinkLoading(false);
      }
    } else {
      const year = Number(/^\d{4}/.exec(linkedPeriod)?.[0]);
      if (!year || year < 1000 || year > 9998) {
        setPeriodLinkError(`Cannot locate ${linkedPeriod} without a valid period due date.`);
        setPeriodLinkLoading(false);
      } else {
        const { today } = coverageWindow(0);
        void endpoints.coverage.seriesPeriods(seriesId, `${year + 1}-12-31`, `${year - 1}-01-01`, today)
          .then((results) => {
            if (!active) return;
            const period = results.find((item) => item.period_key === linkedPeriod);
            if (!period) throw new Error(`Period ${linkedPeriod} is not available in the active coverage schedule.`);
            openPeriod(period.due_start);
          }).catch((reason: unknown) => {
            if (!active) return;
            setPeriodLinkError(reason instanceof Error ? reason.message : 'The linked period could not be located.');
            setPeriodLinkLoading(false);
          });
      }
    }
    return () => { active = false; };
  }, [seriesId, series?.id, yearlyPeriods, linkSchedule, linkedPeriod, linkedPeriodDate, linkedPeriodWindow, periodLinkRevision]);
  useEffect(() => {
    if (!pendingPeriodJump || pendingPeriodJump.periodKey !== linkedPeriod || pendingPeriodJump.windowOffset !== windowOffset || periodsWindowOffset !== windowOffset || !periods || !series || activeTab !== 'coverage') return;
    const period = periods.find((item) => item.period_key === pendingPeriodJump.periodKey);
    if (!period) {
      if (pendingPeriodJump.attempt < 3) {
        const offset = pendingPeriodJump.initialOffset + [-1, -2, 1][pendingPeriodJump.attempt];
        setPendingPeriodJump({ ...pendingPeriodJump, windowOffset: offset, attempt: pendingPeriodJump.attempt + 1 });
        setWindowOffset(offset);
        return;
      }
      setPeriodLinkError(`Period ${pendingPeriodJump.periodKey} is not available in this coverage window.`);
    } else {
      const row = document.getElementById(`series-period-${encodeURIComponent(period.id)}`);
      setSelectedPeriodId(period.id);
      if (row && !detailPeriod && !comparison && !reviewDocument) {
        row.focus();
        row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      }
    }
    setPeriodLinkLoading(false);
    setPendingPeriodJump(null);
  }, [pendingPeriodJump, linkedPeriod, periods, periodsWindowOffset, windowOffset, series, activeTab, detailPeriod, comparison, reviewDocument]);
  useEffect(() => {
    if (pendingPeriodJump?.periodKey === linkedPeriod && pendingPeriodJump?.windowOffset === windowOffset && periodError && periodErrorWindowOffset === windowOffset) {
      setPendingPeriodJump(null);
      setPeriodLinkLoading(false);
    }
  }, [pendingPeriodJump, linkedPeriod, windowOffset, periodError, periodErrorWindowOffset]);
  useEffect(() => {
    if (!pendingMissingJump || !missingSummaryPeriods) return;
    const period = missingSummaryPeriods.find((item) => item.id === pendingMissingJump.periodId);
    setPendingMissingJump(null);
    if (!period) return;
    setSearchParams((current) => {
      const next = new URLSearchParams(current);
      next.set('period', period.period_key);
      next.set('period_due', period.due_start);
      next.delete('period_window');
      next.delete('section');
      return next;
    });
    setPeriodLinkRevision((value) => value + 1);
  }, [pendingMissingJump, missingSummaryPeriods, setSearchParams]);
  useEffect(() => {
    if (seriesMembershipRevision === undefined) return;
    let active = true;
    setAssignments(null);
    setAssignmentError(null);
    void endpoints.documentSources.seriesAssignments(seriesId).then((result) => {
      if (active) setAssignments(result);
    }).catch((reason: unknown) => {
      if (active) setAssignmentError(reason instanceof Error ? reason.message : 'Assignment history could not be loaded.');
    });
    return () => { active = false; };
  }, [seriesId, periodRevision, seriesMembershipRevision]);
  const coveredDateSeriesId = series?.id;
  const evidenceScopeKey = JSON.stringify(series?.kind === 'statement' ? [...new Set([
    ...(activeTab === 'documents' ? seriesBrowseRows.map((row) => row.id) : JSON.parse(coverageBrowseIdsKey) as number[]),
    ...selected.filter((id) => seriesMemberIdSet.has(id)),
  ])].slice(0, 100) : []);
  const memberDocumentIds = useMemo(() => JSON.parse(evidenceScopeKey) as number[], [evidenceScopeKey]);
  const pendingCoveredDateIdsKey = Object.values(coveredDateStatus)
    .filter((item) => item.state === 'pending')
    .map((item) => item.document_id)
    .join(',');
  const completedCoveredDateIdsKey = Object.values(coveredDateStatus)
    .filter((item) => item.state === 'complete').map((item) => item.document_id).join(',');
  useEffect(() => {
    let active = true;
    setCoveredEvidenceError(null);
    const loadEvidence = async () => {
      for (let index = 0; index < memberDocumentIds.length; index += 10) {
        if (!active) return;
        const results = await Promise.all(memberDocumentIds.slice(index, index + 10).map(async (id) =>
          [id, await api.get<PeriodEvidence | null>(`/api/covered-date-evidence/${id}`)] as const));
        if (active) updateCoveredEvidence(Object.fromEntries(results));
      }
    };
    void loadEvidence().catch((reason: unknown) => { if (active) setCoveredEvidenceError(message(reason)); });
    return () => { active = false; };
  }, [memberDocumentIds, completedCoveredDateIdsKey, coveredDateSeriesId, coveredDateStatusRevision, updateCoveredEvidence]);
  useEffect(() => {
    let active = true;
    setCoveredDateStatus({});
    setCoveredDateStatusError(null);
    coveredDateStatusPollCursor.current = 0;
    if (!coveredDateSeriesId || !memberDocumentIds.length) return () => { active = false; };
    void fetchSeriesCoveredDateStatus(coveredDateSeriesId, memberDocumentIds)
      .then((result) => {
        if (active) setCoveredDateStatus(result);
      })
      .catch((reason: unknown) => {
        if (active) setCoveredDateStatusError(reason instanceof Error ? reason.message : 'Covered-date status could not be loaded.');
      });
    return () => { active = false; };
  }, [coveredDateSeriesId, memberDocumentIds, coveredDateStatusRevision]);
  useEffect(() => {
    const pendingIds = pendingCoveredDateIdsKey.split(',').filter(Boolean).map(Number);
    if (!coveredDateSeriesId || !pendingIds.length) return;
    const start = coveredDateStatusPollCursor.current % pendingIds.length;
    const ids = Array.from({ length: Math.min(50, pendingIds.length) }, (_, index) =>
      pendingIds[(start + index) % pendingIds.length]);
    coveredDateStatusPollCursor.current = (start + ids.length) % pendingIds.length;
    let active = true;
    void endpoints.documentSources.seriesCoveredDateStatus(coveredDateSeriesId, ids).then((response) => {
      if (active) {
        setCoveredDateStatusError(null);
        setCoveredDateStatus((current) => ({
        ...current,
        ...Object.fromEntries(response.items.map((item) => [item.document_id, item])),
        }));
      }
    }).catch((reason: unknown) => {
      if (active) setCoveredDateStatusError(reason instanceof Error ? reason.message : 'Covered-date status could not be loaded.');
    });
    return () => { active = false; };
  }, [coveredDateSeriesId, pendingCoveredDateIdsKey, coveredDateStatusPollRevision]);
  useEffect(() => {
    if (!pendingCoveredDateIdsKey) return;
    const timeout = window.setTimeout(() => setCoveredDateStatusPollRevision((value) => value + 1), 5000);
    return () => window.clearTimeout(timeout);
  }, [pendingCoveredDateIdsKey, coveredDateStatusPollRevision]);
  const acquisitionSource = series?.schedule?.acquisition ?? null;

  const otherSeries = useMemo(() => allSeries.filter((item) => item.id !== seriesId && item.source_correspondent_id === series?.source_correspondent_id), [allSeries, series, seriesId]);
  const detailDocuments = useMemo(() => {
    const correspondentById = new Map(documents.map((document) => [document.id, document]));
    const browserDocuments = [...seriesBrowseRows, ...comparisonRows].flatMap((row) => {
      if (row.series_member_unavailable || !row.title) return [];
      const existing = correspondentById.get(row.id);
      const accountField = row.display_fields?.find((field) => /account/i.test(field.label));
      const accountEvidence = accountField ? String(accountField.value) : null;
      const typeName = typeof row.document_type === 'number'
        ? catalogDocumentTypes.find((item) => item.id === row.document_type)?.name ?? `Type #${row.document_type}`
        : row.document_type;
      const tags = row.tags?.map((tag) => typeof tag === 'number'
        ? catalogTags.find((item) => item.id === tag)?.name ?? `Tag #${tag}`
        : tag).filter((tag): tag is string => Boolean(tag)) ?? existing?.tags ?? [];
      return [{
        ...row,
        ...existing,
        id: row.id,
        title: existing?.title ?? row.title ?? `Document #${row.id}`,
        created: existing?.created || row.created || '',
        correspondent_id: row.correspondent ?? existing?.correspondent_id,
        document_type: existing?.document_type ?? typeName ?? null,
        tags: existing?.tags.length ? existing.tags : tags,
        account_identifier_display: row.account_identifier_display ?? existing?.account_identifier_display ?? accountEvidence,
        account_identifier_source: row.account_identifier_source ?? existing?.account_identifier_source,
        document_amount: row.document_amount ?? existing?.document_amount,
        document_currency: row.document_currency ?? existing?.document_currency,
      }];
    });
    const merged = new Map(documents.map((document) => [document.id, document]));
    browserDocuments.forEach((document) => merged.set(document.id, document));
    return [...merged.values()];
  }, [documents, seriesBrowseRows, comparisonRows, catalogTags, catalogDocumentTypes]);
  const memberDocuments = detailDocuments.filter((document) => series?.document_ids.includes(document.id));
  const detailDocumentById = new Map(detailDocuments.map((document) => [document.id, document]));
  const hasActivePolicy = series?.schedule?.status === 'confirmed';
  const canReviewPeriod = hasActivePolicy && series?.schedule?.monitoring_mode !== 'none'
    && series?.schedule?.expectation_mode !== 'not_expected' && !series?.migration_review_required;
  const assignmentByDocument = new Map((assignments ?? []).filter((item) => item.is_member).map((item) => [item.document_id, item]));
  const unknownAssignmentIds = assignments && series ? series.document_ids.filter((id) => !assignmentByDocument.has(id)) : [];
  const membersNeedingPeriodReview = (series?.document_ids ?? []).flatMap((id) => {
    const assignment = assignmentByDocument.get(id);
    if (!assignment) return [];
    const needsReview = assignment.pending.length > 0 || assignment.candidates.length > 0
      || assignment.confirmed.some((match) => match.review_required)
      || (assignment.confirmed.length === 0 && (hasActivePolicy || assignment.legacy_period !== null));
    return needsReview ? [assignment] : [];
  });
  const dateSuggestions = series ? membersNeedingPeriodReview.flatMap((assignment) => {
    const sourceDocument = detailDocumentById.get(assignment.document_id);
    const suggestion = sourceDocument ? possibleDocumentMonth(sourceDocument, assignment, series, coveredEvidence[assignment.document_id]) : null;
    return sourceDocument && suggestion ? [{ document: sourceDocument, ...suggestion }] : [];
  }) : [];
  const dateSuggestionById = new Map(dateSuggestions.map((item) => [item.document.id, item]));
  const suggestedPeriodMembers = new Map<string, Set<number>>();
  for (const suggestion of dateSuggestions) {
    const ids = suggestedPeriodMembers.get(suggestion.month) ?? new Set<number>();
    ids.add(suggestion.document.id);
    suggestedPeriodMembers.set(suggestion.month, ids);
  }
  for (const assignment of assignmentByDocument.values()) {
    for (const match of assignment.confirmed.filter((item) => item.schedule_status === 'confirmed')) {
      const ids = suggestedPeriodMembers.get(match.period_key) ?? new Set<number>();
      ids.add(assignment.document_id);
      suggestedPeriodMembers.set(match.period_key, ids);
    }
  }
  const { today: evaluationDate, start: windowStart, end: windowEnd } = coverageWindow(windowOffset, yearlyPeriods);
  const earliestPeriodDate = earliestPeriodWindowDate(series?.schedule);
  const missingSummary = (missingSummaryPeriods ?? [])
    .filter((period) => !series?.migration_review_required && period.state === 'missing')
    .sort((a, b) => a.due_start.localeCompare(b.due_start));
  const firstMissingPeriod = missingSummary[0] ?? null;
  const comparisonPeriods = new Map<string, Set<number>>();
  const addComparisonDocument = (key: string, id: number) => {
    const ids = comparisonPeriods.get(key) ?? new Set<number>();
    ids.add(id);
    comparisonPeriods.set(key, ids);
  };
  (assignments ?? []).forEach((assignment) => {
    [...assignment.confirmed, ...assignment.candidates, ...assignment.pending]
      .filter((match) => match.schedule_status === 'confirmed')
      .forEach((match) => addComparisonDocument(match.period_key, assignment.document_id));
  });
  dateSuggestions.forEach(({ month, document }) => addComparisonDocument(month, document.id));
  const comparisonPeriodList = [...comparisonPeriods]
    .filter(([, ids]) => ids.size > 1)
    .sort(([a], [b]) => b.localeCompare(a));
  const missingComparisonDetails = (JSON.parse(missingSuggestionIdsKey) as number[]).length > 0;
  const hasActiveSchedule = series?.schedule?.status === 'confirmed'
    && series?.schedule?.expectation_mode !== 'not_expected'
    && series?.schedule?.monitoring_mode !== 'none';
  const missingPromptHealth = series?.migration_review_required || !hasActiveSchedule ? 'neutral'
    : missingSummaryError ? 'warning'
      : missingSummaryPeriods === null ? 'neutral'
        : missingSummary.length ? 'danger' : 'success';
  const memberPromptHealth = assignmentError || assignments === null || unknownAssignmentIds.length
    ? 'warning' : membersNeedingPeriodReview.length ? 'warning' : canReviewPeriod ? 'success' : 'neutral';
  const sortedPeriods = (periods ?? []).map((period) => series?.migration_review_required ? { ...period, state: 'unmonitored' as const } : period)
    .sort((a, b) => a.due_start.localeCompare(b.due_start) || a.series_name.localeCompare(b.series_name));
  const matchesPeriodFilter = (period: CoveragePeriodReview) => {
    const needsReview = periodNeedsReview(period) || dateSuggestions.some((item) => item.month === period.period_key);
    return periodFilter === 'all'
    || (periodFilter === 'received' && (period.state === 'fulfilled' || period.state === 'fulfilled_late'))
    || (periodFilter === 'attention' && (period.state === 'missing' || period.state === 'due_soon' || needsReview))
    || (periodFilter === 'review' && needsReview)
    || (periodFilter === 'review_or_missing' && (period.state === 'missing' || needsReview))
    || (periodFilter === 'multiple' && periodReviewDocumentIds(period, dateSuggestions).size > 1)
    || period.state === periodFilter;
  };
  const periodLinkSearch = (periodKey: string, dueStart?: string, periodWindow?: string, filter?: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('period', periodKey);
    if (dueStart) next.set('period_due', dueStart);
    else next.delete('period_due');
    if (periodWindow) next.set('period_window', periodWindow);
    else next.delete('period_window');
    if (filter) next.set('period_filter', filter);
    next.delete('section');
    return next;
  };
  const openPeriodLink = (periodKey: string, dueStart?: string, periodWindow?: string) => {
    setSearchParams(periodLinkSearch(periodKey, dueStart, periodWindow));
    setPeriodLinkRevision((value) => value + 1);
  };
  const movePeriodWindow = (direction: number) => {
    const bounds = timelineShellRef.current?.getBoundingClientRect();
    if (bounds) {
      // Keep the visible part of the shell from collapsing while periods reload.
      setTimelineMinHeight(Math.min(bounds.height, Math.max(0, window.innerHeight - bounds.top)));
    }
    if (linkedPeriod || linkedPeriodDate || linkedPeriodWindow) {
      setSearchParams((current) => {
        const next = new URLSearchParams(current);
        next.delete('period');
        next.delete('period_due');
        next.delete('period_window');
        return next;
      });
    }
    setWindowOffset((value) => value + direction);
  };
  const timelineGroups = groupPeriods(sortedPeriods, matchesPeriodFilter);
  const titleSchedules = seriesScheduleViews([series].filter((item): item is DocumentSeries => item !== null))
    .filter((schedule) => schedule.status === 'confirmed' && schedule.expectation_mode !== 'not_expected' && schedule.title_convention);
  const titleScheduleId = titleSchedules[0]?.id;
  const titlePromptHealth = titleIndicatorError ? 'warning'
    : !titleScheduleId || series?.migration_review_required || !titleIndicatorsLoaded ? 'neutral'
      : titleFindings.size ? 'warning' : 'success';
  const visibleDocumentIds = Array.from(new Set(sortedPeriods.flatMap((period) =>
    [...periodDocumentIds(period), ...(period.pending_document_id == null ? [] : [period.pending_document_id]),
      ...dateSuggestions.filter((item) => item.month === period.period_key).map((item) => item.document.id)])));
  const visibleDocumentIdsKey = JSON.stringify(visibleDocumentIds);
  const ocrIndicators = useOcrIndicators(visibleDocumentIds);
  useEffect(() => {
    let active = true;
    setCatalogError(null);
    void endpoints.documentViews.browseCatalog().then((result) => {
      if (active) {
        const catalog = result as { tags: CatalogTag[]; document_types?: CatalogOption[]; correspondents?: CatalogOption[] };
        setCatalogTags(catalog.tags);
        setCatalogDocumentTypes(catalog.document_types ?? []);
        setCorrespondentName(catalog.correspondents?.find((item) => item.id === series?.source_correspondent_id)?.name ?? '');
      }
    }).catch((reason: unknown) => {
      if (active) setCatalogError(reason instanceof Error ? reason.message : 'Tag colors could not be loaded.');
    });
    return () => { active = false; };
  }, [catalogRevision, series?.source_correspondent_id]);
  useEffect(() => {
    let active = true;
    const ids = JSON.parse(visibleDocumentIdsKey) as number[];
    setActionAttention(new Set());
    setIndicatorError(null);
    if (ids.length) {
      const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) => ids.slice(index * 100, (index + 1) * 100));
      void Promise.all(batches.map((batch) => endpoints.documentViews.browseIndicators(batch)))
        .then((results) => { if (active) setActionAttention(new Set(results.flatMap((result) => result.needs_attention))); })
        .catch((reason: unknown) => { if (active) setIndicatorError(reason instanceof Error ? reason.message : 'Action indicators could not be loaded.'); });
    }
    return () => { active = false; };
  }, [visibleDocumentIdsKey, indicatorRevision]);
  useEffect(() => {
    let active = true;
    setTitleFindings(new Set());
    setTitleIndicatorError(null);
    setTitleIndicatorsLoaded(false);
    if (titleScheduleId && !series?.migration_review_required) {
      void endpoints.documentSources.previewTitleReview(titleScheduleId)
        .then((result) => {
          if (active) {
            setTitleFindings(new Set((result as { findings: { operation: { document_id: number } }[] }).findings.map((item) => item.operation.document_id)));
            setTitleIndicatorsLoaded(true);
          }
        })
        .catch((reason: unknown) => {
          if (active) {
            setTitleIndicatorError(reason instanceof Error ? reason.message : 'Title indicators could not be loaded.');
            setTitleIndicatorsLoaded(true);
          }
        });
    } else {
      setTitleIndicatorsLoaded(true);
    }
    return () => { active = false; };
  }, [titleScheduleId, series?.migration_review_required, series?.membership_revision, indicatorRevision]);
  const periodSelectionRows = timelineGroups.flatMap((group) => {
    if (group.kind === 'gap' || !series) return [];
    const period = group.period;
    return [
      ...periodDocumentIds(period).filter((id) => series.document_ids.includes(id))
        .map((id) => ({ id, key: `${period.id}:linked:${id}` })),
      ...(period.pending_document_id != null && series.document_ids.includes(period.pending_document_id)
        ? [{ id: period.pending_document_id, key: `${period.id}:pending:${period.pending_document_id}` }] : []),
      ...dateSuggestions.filter((item) => item.month === period.period_key)
        .map((item) => ({ id: item.document.id, key: `${period.id}:suggested:${item.document.id}` })),
    ];
  });
  const selectPeriodDocument = (key: string, checked: boolean, event: { shiftKey: boolean }) => {
    const selectedIds = new Set(selected);
    const selectedRows = new Set(periodSelectionRows.filter((row) => selectedIds.has(row.id)).map((row) => row.key));
    const nextRows = selectPeriodRange(key, checked, event, periodSelectionRows.map((row) => row.key), selectedRows);
    periodSelectionRows.forEach((row) => {
      if (selectedRows.has(row.key) !== nextRows.has(row.key)) {
        if (checked) selectedIds.add(row.id);
        else selectedIds.delete(row.id);
      }
    });
    setSelected([...selectedIds]);
  };
  const selectedMembers = selected.filter((id) => series?.document_ids.includes(id));
  const selectMemberIds = (ids: number[]) => setSelected((current) => [
    ...current.filter((id) => !series?.document_ids.includes(id)),
    ...ids,
  ]);
  const documentActions = (id: number, title: string) => <>
    {titleFindings.has(id) ? <button type="button" onClick={() => setTitleDialogOpen(true)} aria-label={`Review suggested title for ${title}`}><Pencil aria-hidden="true" /> Title</button> : null}
    {actionAttention.has(id) ? <Link to={`/inbox/${id}?tab=actions`} aria-label={`Review actions for ${title}`}><ClipboardList aria-hidden="true" /> Actions</Link> : null}
    {ocrIndicators.attention.has(id) ? <Link to={`/ocr-quality/documents/${id}`} aria-label={`Review OCR for ${title}`}><ScanText aria-hidden="true" /> OCR</Link> : null}
  </>;

  // Documents owned by another series move one source series at a time, each with its own review.
  const prepareMoveHere = async (ids: number[]) => {
    const source = otherSeries.find((item) => item.document_ids.some((id) => ids.includes(id)));
    if (!source) return;
    await prepareCorrection({ operation: 'move', document_ids: ids.filter((id) => source.document_ids.includes(id)), target_series_id: seriesId }, source.id);
  };

  const addDocuments = async () => {
    if (!adding.length) return;
    const owned = new Set(otherSeries.flatMap((item) => item.document_ids));
    const toMove = adding.filter((id) => owned.has(id));
    const toAdd = adding.filter((id) => !owned.has(id));
    setBusy(true);
    setError(null);
    setCorrectionPreview(null);
    try {
      if (toAdd.length) {
        const updated = await endpoints.documentSources.addSeriesMembers(seriesId, toAdd);
        setAdding(toMove);
        setOfferTitleReview(true);
        setToast(`Selected documents added. ${updated?.title_addition?.message ?? 'Titles were not changed.'}`);
        await load();
        setPeriodRevision((value) => value + 1);
      }
      await prepareMoveHere(toMove);
    } catch (requestError) {
      setError(message(requestError));
    } finally {
      setBusy(false);
    }
  };

  const completeMigrationReview = async () => {
    const currentSeries = series;
    if (!currentSeries?.migration_review_required || migrationBusy) return;
    setMigrationBusy(true);
    setMigrationError(null);
    try {
      const saved = await endpoints.documentSources.completeSeriesMigrationReview(currentSeries.id);
      if (saved.migration_review_required) throw new Error('The server did not confirm that the migration hold was removed.');
      setSeries(saved);
      setAllSeries((current) => current.map((item) => item.id === saved.id ? saved : item));
      setToast('Migration review completed. The hold was removed; membership and period assignments were not changed.');
    } catch (requestError) {
      setMigrationError(message(requestError));
    } finally {
      setMigrationBusy(false);
    }
  };

  const loadDeletionPreview = async () => {
    setDeletionLoading(true);
    setDeletionError(null);
    setDeletionUncertain(false);
    setDeletionAcknowledged(false);
    setDeletionPreview(null);
    try {
      const preview = await endpoints.documentSources.seriesDeletionPreview(seriesId);
      if (preview.series_id !== seriesId || !preview.revision || !Array.isArray(preview.member_document_ids)
        || preview.member_document_ids.some((id) => !Number.isSafeInteger(id) || id <= 0)
        || Object.values(preview.impact).some((count) => !Number.isFinite(count) || count < 0)) {
        throw new Error('The server returned an invalid deletion preview.');
      }
      setDeletionPreview(preview);
    } catch (requestError) {
      setDeletionError(message(requestError));
    } finally {
      setDeletionLoading(false);
    }
  };

  const openDeletionPreview = () => {
    setDeletionOpen(true);
    void loadDeletionPreview();
  };

  const submitSeriesDeletion = async () => {
    if (!deletionPreview || !deletionAcknowledged || deletionBusy || deletionUncertain) return;
    setDeletionBusy(true);
    setDeletionError(null);
    try {
      await endpoints.documentSources.deleteSeries(seriesId, deletionPreview.revision);
      setDeletionOpen(false);
      navigate('/series', { replace: true });
    } catch (requestError) {
      if (requestError instanceof ApiError && requestError.status === 409) {
        setDeletionPreview(null);
        setDeletionAcknowledged(false);
        setDeletionError('The series changed after this preview. Load a fresh preview before deciding whether to delete.');
      } else {
        setDeletionUncertain(true);
        setDeletionError(`${message(requestError)} The deletion outcome is unconfirmed; do not submit again until a fresh preview has loaded.`);
      }
    } finally {
      setDeletionBusy(false);
    }
  };

  const updateSavedSeries = (saved: DocumentSeries) => {
    setSeries((current) => current?.id === saved.id ? withLatestMembership(saved, current) : current);
    setAllSeries((current) => current.map((item) => item.id === saved.id ? withLatestMembership(saved, item) : item));
    if (JSON.stringify(saved.schedule) !== JSON.stringify(series?.schedule)
      || saved.migration_review_required !== series?.migration_review_required) {
      setPeriodRevision((value) => value + 1);
    }
  };

  const rescanCoveredDates = async (documentIds: number[] = selectedMembers) => {
    if (rescanBusy) return;
    if (!documentIds.length || documentIds.length > 50) {
      setRescanError(documentIds.length > 50
        ? 'Select no more than 50 series documents per covered-date re-scan.'
        : 'Select at least one series document to re-scan.');
      return;
    }
    setRescanBusy(true);
    setRescanError(null);
    try {
      const response = await endpoints.documentSources.rescanSeriesCoveredDates(seriesId, documentIds);
      if (response.queued_document_ids.length !== documentIds.length
        || documentIds.some((id) => !response.queued_document_ids.includes(id))) {
        throw new Error('The server did not confirm that every selected member was queued. Refresh status before retrying.');
      }
      setToast(`${response.queued_document_ids.length} covered-date ${response.queued_document_ids.length === 1 ? 're-scan was' : 're-scans were'} queued. This does not confirm any period.`);
      setCoveredDateStatusRevision((value) => value + 1);
    } catch (requestError) {
      setRescanError(message(requestError));
    } finally {
      setRescanBusy(false);
    }
  };

  const prepareCorrection = async (correction: Correction, sourceId = seriesId) => {
    setBusy(true);
    setError(null);
    setCorrectionPreview(null);
    try {
      const result = await endpoints.documentSources.previewSeriesCorrection(sourceId, correction) as CorrectionPreview;
      setCorrectionPreview(result);
      setResolutions({});
    } catch (requestError) {
      setError(message(requestError));
    } finally {
      setBusy(false);
    }
  };

  const applyCorrection = async () => {
    if (!correctionPreview) return;
    setBusy(true);
    setError(null);
    try {
      const movedHere = correctionPreview.source.id !== seriesId;
      await endpoints.documentSources.applySeriesCorrection(correctionPreview.source.id, {
        correction: correctionPreview.correction,
        preview: correctionPreview,
        resolutions: [...correctionPreview.affected_matches.map((item) => ({
          document_id: item.document_id, action: resolutions[`legacy:${item.document_id}`],
        })), ...correctionPreview.affected_schedule_matches.map((item) => ({
          document_id: item.document_id, series_id: item.series_id,
          period_key: item.period_key, action: resolutions[JSON.stringify([item.series_id, item.period_key, item.document_id])],
        }))],
      });
      setCorrectionPreview(null);
      setNewName('');
      setSelected([]);
      setToast('Membership updated. Unaffected period matches and monitoring policies were preserved.');
      const remaining = adding.filter((id) => !correctionPreview.correction.document_ids.includes(id));
      if (movedHere) {
        setAdding(remaining);
        setOfferTitleReview(true);
      }
      await load();
      setPeriodRevision((value) => value + 1);
      if (movedHere) await prepareMoveHere(remaining);
    } catch (requestError) {
      setError(message(requestError));
    } finally {
      setBusy(false);
    }
  };

  if (error && !series) return <div className="coverage-state-panel error" role="alert">{error}</div>;
  if (!series) return <LoadingSkeleton label="Loading reviewed series…" variant="detail" />;

  const foundPeriod = periods?.find((item) => item.id === comparison?.periodId);
  if (foundPeriod) comparedPeriod.current = foundPeriod;
  const comparisonOccurrence = comparison && comparedPeriod.current?.id === comparison.periodId ? comparedPeriod.current : null;
  const comparisonCandidates = comparisonOccurrence ? [...new Set([
    ...periodDocumentIds(comparisonOccurrence),
    ...(comparisonOccurrence.pending_document_id == null ? [] : [comparisonOccurrence.pending_document_id]),
    ...dateSuggestions.filter((item) => item.month === comparisonOccurrence.period_key).map((item) => item.document.id),
  ])] : [];

  const memberSelectionActions = <>
    <Popover.Root>
      <Popover.Trigger asChild><Button size="sm" disabled={!selectedMembers.length || busy}>Manage selected</Button></Popover.Trigger>
      <Popover.Portal><Popover.Content className="series-management-menu" sideOffset={6} align="start" collisionPadding={12}
        onCloseAutoFocus={(event) => {
          if (document.activeElement === membershipFormRef.current || document.activeElement === correctionPreviewRef.current) event.preventDefault();
        }}>
        <Popover.Close asChild><Button size="sm" disabled={!selectedMembers.length || busy} onClick={() => setMembershipAction('split')}>Split selected</Button></Popover.Close>
        <Popover.Close asChild><Button size="sm" disabled={!selectedMembers.length || busy} onClick={() => setMembershipAction('move')}>Move selected</Button></Popover.Close>
        <Popover.Close asChild><Button size="sm" disabled={!selectedMembers.length || busy} onClick={() => void prepareCorrection({ operation: 'remove', document_ids: selectedMembers })}>Preview removal</Button></Popover.Close>
      </Popover.Content></Popover.Portal>
    </Popover.Root>
    <Button size="sm" disabled={!series.document_ids.length || busy} onClick={() => setMembershipAction('merge')}>Merge entire series</Button>
    <Button size="sm" disabled={!selectedMembers.length || busy} onClick={() => setSelected([])}>Clear member selection</Button>
  </>;
  const showStoredMemberPage = Boolean(seriesBrowseError && !seriesBrowseQuery.query.trim()
    && [seriesBrowseQuery.periodFilter, seriesBrowseQuery.titleFilter, seriesBrowseQuery.availabilityFilter].every((value) => value === 'all'));
  const storedPageStart = (seriesBrowseQuery.pageNumber - 1) * seriesBrowseQuery.pageSize;
  const selectionControls = <>
    <div className="series-selection-toolbar">
      <strong>{selectedMembers.length} member{selectedMembers.length === 1 ? '' : 's'} selected</strong>
      <span>Selection stays across period pages</span>
      {memberSelectionActions}
      {series.kind === 'statement' ? <Button size="sm" disabled={!selectedMembers.length || selectedMembers.length > 50 || rescanBusy}
        onClick={() => void rescanCoveredDates()}>Re-scan covered dates</Button> : null}
    </div>
    {coveredEvidenceError ? <p role="alert">Saved covered-date evidence could not be loaded: {coveredEvidenceError}
      <Button size="sm" onClick={() => setCoveredDateStatusRevision((value) => value + 1)}>Retry saved evidence</Button></p> : null}
    {rescanError ? <p role="alert">{rescanError}</p> : null}
  </>;
  const membershipForm = membershipAction ? <section ref={membershipFormRef} tabIndex={-1}
    className="series-selection-form" aria-label={membershipAction === 'split' ? 'Split selected documents' : membershipAction === 'merge' ? 'Merge entire series' : 'Move selected documents'}>
    {membershipAction === 'split' ? <>
      <label>New series name<input value={newName} onChange={(event) => setNewName(event.target.value)} /></label>
      <Button size="sm" disabled={busy || !newName.trim() || !selectedMembers.length} onClick={() => void prepareCorrection({ operation: 'split', document_ids: selectedMembers, new_series_name: newName.trim() })}>Preview split</Button>
    </> : <>
      <label>Target series<select value={targetId} onChange={(event) => setTargetId(event.target.value)}><option value="">Choose a series</option>{otherSeries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      {membershipAction === 'move'
        ? <Button size="sm" disabled={busy || !targetId || !selectedMembers.length} onClick={() => void prepareCorrection({ operation: 'move', document_ids: selectedMembers, target_series_id: targetId })}>Preview move</Button>
        : <Button size="sm" disabled={busy || !targetId || !series.document_ids.length} onClick={() => void prepareCorrection({ operation: 'merge', document_ids: series.document_ids, target_series_id: targetId })}>Preview merge of all members</Button>}
    </>}
    <Button size="sm" onClick={() => setMembershipAction(null)}>Cancel</Button>
  </section> : null;

  const assignmentDetails = (document: SourceDocument | undefined, assignment: SeriesDocumentAssignment | undefined) => {
    if (!assignment) return null;
    const suggestion = dateSuggestionById.get(assignment.document_id);
    const possibleOverlapIds = suggestion && series.kind === 'statement' && series.schedule?.cadence?.frequency === 'monthly'
      ? [...suggestedPeriodMembers.get(suggestion.month) ?? []].filter((id) => id !== assignment.document_id) : [];
    return <div className="series-document-assignment-details">
      {!assignment.confirmed.length ? <p>No confirmed period assignment{hasActivePolicy ? '.' : ' (a schedule is optional).'}</p> : null}
      {assignment.legacy_period ? <p>Legacy period hint: {assignment.legacy_period.period_key}; not confirmation.</p> : null}
      {suggestion ? <p>Possible {suggestion.month} period based on {suggestion.source === 'covered dates' ? 'covered dates' : 'the document date'}; not assigned.
        {suggestion.source === 'document date' && series.kind === 'statement' && document?.created?.slice(8, 10) === '01'
          && series.schedule?.cadence?.frequency === 'monthly' ? ' A statement dated on the 1st may cover the prior month.' : null}</p> : null}
      {suggestion?.source === 'document date' && coveredEvidence[assignment.document_id]?.stale === false
        && coveredEvidence[assignment.document_id]?.status === 'conclusive'
        ? <p>Covered dates are available, but the series settings do not determine a period from them. Review the evidence.</p> : null}
      {possibleOverlapIds.length ? <p>Other documents may match this period: {possibleOverlapIds.map((id) => `#${id}`).join(', ')}. Review for possible overlap; this is not a duplicate finding.</p> : null}
      {assignment.candidates.map((item, index) => <p key={`candidate:${index}`}>Unconfirmed association: {item.period_key} (schedule: {humanize(item.schedule_status)}).</p>)}
      {assignment.pending.map((item, index) => <p key={`pending:${index}`}>Potential match: {item.period_key} (schedule: {humanize(item.schedule_status)}); not confirmed.</p>)}
      {assignment.confirmed.map((item, index) => <p key={`confirmed:${index}`}>
        {item.review_required ? `Confirmation for ${item.period_key} needs evidence review` : `Confirmed period: ${item.period_key}`} (schedule: {humanize(item.schedule_status)}).
        {item.schedule_status !== 'confirmed' ? ' This schedule is not active; review its settings before making a change.' : null}
        {item.schedule_status !== 'confirmed' && item.occurrence_id ? <> <Link to={`/coverage?occurrence=${encodeURIComponent(item.occurrence_id)}`}>Open historical Coverage record</Link></> : null}
      </p>)}
    </div>;
  };

  const migrationReview = series.migration_review_required ? <section id="series-migration-review"
    className="series-migration-review" aria-label="Migration review" tabIndex={-1}>
    <h2>Review the migrated series</h2>
    <p>Existing membership and period assignments are preserved. Completing this review removes only the monitoring hold; it does not change documents or period matches.</p>
    <details>
      <summary>Review migration signals</summary>
      <p>The server does not provide legacy-source provenance. The following records have verifiable review signals:</p>
      {series.overlapping_document_ids?.length ? <div>
        <strong>Verified legacy period overlaps</strong>
        <ul>{series.overlapping_document_ids.map((id) => <li key={id}>
          <button type="button" className="coverage-text-link" onClick={() => {
            openDocumentReview('all', id);
            selectMemberIds([...selectedMembers, id]);
          }}>Review document #{id} in Series documents</button>
        </li>)}</ul>
      </div> : null}
      {membersNeedingPeriodReview.length ? <div><strong>Members needing period review</strong>
        <ul>{membersNeedingPeriodReview.map((assignment) => <li key={assignment.document_id}>
          <a href="#series-panel-documents" onClick={(event) => { event.preventDefault(); openDocumentReview('all', assignment.document_id); }}>Review document #{assignment.document_id}</a>
        </li>)}</ul>
      </div> : null}
      {unknownAssignmentIds.length ? <div><strong>Assignment state unavailable</strong>
        <ul>{unknownAssignmentIds.map((id) => <li key={id}><a href="#series-panel-documents" onClick={(event) => { event.preventDefault(); openDocumentReview('unknown', id); }}>Review document #{id}</a></li>)}</ul>
      </div> : null}
      {!series.overlapping_document_ids?.length && !membersNeedingPeriodReview.length && !unknownAssignmentIds.length
        ? <p>No specific blocking member IDs were returned.</p> : null}
    </details>
    {migrationError ? <p role="alert">{migrationError}</p> : null}
    <Button variant="primary" disabled={migrationBusy} onClick={() => void completeMigrationReview()}>
      {migrationBusy ? 'Saving review…' : 'Mark migration review complete'}
    </Button>
  </section> : null;

  return (
    <main className="series-editor">
      <nav className="series-detail-navigation" aria-label="Series navigation">
        <Link to="/series" className="coverage-text-link"><ArrowLeft /> All series</Link>
        <Link to={`/correspondents-home/${series.source_correspondent_id}`}>Correspondent workspace</Link>
        {otherSeries.length ? <label>Other series from this correspondent
          <select value="" onChange={(event) => { if (event.target.value) navigate(`/coverage/series/${encodeURIComponent(event.target.value)}`); }}>
            <option value="">Choose a series</option>
            {otherSeries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select>
        </label> : null}
      </nav>
      <header>
        <div>
          <h1><SeriesIcon series={series} />{' '}{series.name}</h1>
          <p>{humanize(series.kind)} series · {series.schedule?.cadence ? humanize(series.schedule.cadence.frequency) : 'No cadence'} · {series.document_ids.length} member{series.document_ids.length === 1 ? '' : 's'} · membership revision {series.membership_revision}</p>
          <p>{documentDateRange(series.document_ids, documentsLoading ? undefined : documentsError ? { error: true } : { documents })}{series.document_ids.length ? ' · Member dates, not continuous coverage' : ''}</p>
        </div>
        <Button variant="primary" onClick={() => setActiveTab('add')}>Add documents</Button>
      </header>
      {documentsEnriching ? <p role="status">Loading complete account evidence…</p> : null}
      {documentsEnrichmentError ? <p role="alert">Complete account evidence could not be loaded: {documentsEnrichmentError}{' '}
        <Button size="sm" onClick={() => void load()}>Retry account evidence</Button></p> : null}
      {migrationReview}
      <section className="series-review-prompts" aria-label="Series review actions">
        <div role="group" aria-label="Members needing period review" className={`series-review-prompt--${memberPromptHealth}`}>
          <strong>Period review</strong>
          <a href="#series-panel-documents" onClick={(event) => { event.preventDefault(); openDocumentReview(assignmentError || assignments === null || unknownAssignmentIds.length ? 'all' : 'review'); }}>{assignmentError || assignments === null ? 'Review members' : `Review ${membersNeedingPeriodReview.length} member${membersNeedingPeriodReview.length === 1 ? '' : 's'}${unknownAssignmentIds.length ? ` · ${unknownAssignmentIds.length} assignment${unknownAssignmentIds.length === 1 ? '' : 's'} unknown` : ''}`}</a>
        </div>
        <div role="group" aria-label="Document titles" className={`series-review-prompt--${titlePromptHealth}`}>
          <strong>Title review</strong>
          <span>{series.migration_review_required ? 'Review paused' : !titleSchedules.length ? 'Not configured'
            : titleIndicatorError ? 'Count unavailable' : titleIndicatorsLoaded
              ? `${titleFindings.size} title${titleFindings.size === 1 ? ' needs' : 's need'} review` : 'Checking titles…'}</span>
          <Button size="sm" disabled={!titleSchedules.length || series.migration_review_required} onClick={() => setTitleDialogOpen(true)}>Review titles</Button>
        </div>
        <div role="group" aria-label="Missing periods" aria-live="polite" className={`series-review-prompt--${missingPromptHealth}`}>
          <strong>Missing periods</strong>
          {series.migration_review_required ? <span>Monitoring is paused until the series migration review is complete.</span>
            : !hasActiveSchedule ? <span>Confirm an active schedule to track missing periods.</span>
              : missingSummaryError ? <><span role="alert">Count unavailable: {missingSummaryError}</span>
                <Button size="sm" onClick={() => setMissingSummaryRevision((value) => value + 1)}>Retry count</Button></>
                : missingSummaryPeriods === null ? <span role="status">Checking the last three years…</span>
                  : missingSummary.length ? <>
                    <span id="series-missing-summary" className={firstMissingPeriod ? 'sr-only' : undefined}><b>{missingSummary.length}</b> missing {missingSummary.length === 1 ? 'period' : 'periods'} in the last three years</span>
                    {firstMissingPeriod ? <Button size="sm" aria-label={`Jump to oldest missing · ${firstMissingPeriod.period_key}`}
                      aria-describedby="series-missing-summary" title="Show the oldest missing period in the last three years" onClick={() => {
                      const targetOffset = periodWindowOffset(firstMissingPeriod.due_start, yearlyPeriods);
                      setActiveTab('coverage');
                      setPeriodFilter('missing');
                      setPendingMissingJump({ periodId: firstMissingPeriod.id, windowOffset: targetOffset });
                      setWindowOffset(targetOffset);
                    }}>{missingSummary.length} missing</Button> : null}
                  </> : <span>No missing periods in the last three years.</span>}
        </div>
        {titleReview && (!series.schedule || series.schedule.status !== 'confirmed' || series.schedule.expectation_mode === 'not_expected' || !series.schedule.title_convention) &&
          <p role="alert">This title convention is no longer available. Refresh Needs Review.</p>}
        {!series.schedule ? <p>No schedule configured; schedules are optional.</p> : null}
        {!titleSchedules.length ? <p>No confirmed title convention. Configure one in Series settings.</p> : null}
      </section>
      <nav className="series-detail-tabs" role="tablist" aria-label="Series workspace">
        <button id="series-tab-coverage" type="button" role="tab" aria-selected={activeTab === 'coverage'} aria-controls="series-panel-coverage"
          onClick={() => setActiveTab('coverage')}>Timeline</button>
        <button ref={documentsTabRef} id="series-tab-documents" type="button" role="tab" aria-selected={activeTab === 'documents'} aria-controls="series-panel-documents"
          onClick={() => setActiveTab('documents')}>Series documents <span className="series-tab-count" aria-hidden="true">{series.document_ids.length}</span></button>
        <button id="series-tab-add" type="button" role="tab" aria-selected={activeTab === 'add'} aria-controls="series-panel-add"
          onClick={() => setActiveTab('add')}>Add from {correspondentName || 'correspondent'}</button>
        <button id="series-tab-settings" type="button" role="tab" aria-selected={activeTab === 'settings'} aria-controls="series-panel-settings"
          onClick={() => setActiveTab('settings')}>Schedule &amp; settings</button>
      </nav>
      {activeTab === 'coverage' || activeTab === 'documents' ? membershipForm : null}
      {activeTab === 'coverage' ? <div id="series-panel-coverage" role="tabpanel" aria-labelledby="series-tab-coverage">
      <section className="series-coverage-periods" aria-label="Series timeline">
        <h2>Timeline</h2>
        <p>{series.schedule
          ? 'Review periods or select documents to manage series membership.'
          : 'Documents are grouped into assumed months using their Paperless document dates. This is not a coverage match or a missing-document check.'}</p>
        <div className="series-document-entrypoints">
          <Link to={`/document-views?series=${encodeURIComponent(series.id)}`}>Open this series in Documents</Link>
          <Button size="sm" onClick={() => setActiveTab('add')}>Add documents to this series</Button>
        </div>
        {series.schedule ? <>
        <div className="series-timeline-toolbar">
          <label className="series-timeline-filter">Show periods
            <select value={periodFilter} onChange={(event) => setPeriodFilter(event.target.value)}>
              <option value="all">All periods</option><option value="missing">Missing</option><option value="review">Needs review</option>
              <option value="multiple">Multiple documents</option>
              <option value="review_or_missing">Missing or needs review</option><option value="attention">Needs attention</option>
              <option value="received">Received</option><option value="upcoming">Upcoming</option><option value="skipped">Skipped</option>
            </select>
          </label>
        </div>
        <details className="series-comparison-index" onToggle={(event) => setComparisonIndexOpen(event.currentTarget.open)}>
          <summary>Find periods with multiple documents{assignments && !assignmentError && !documentsLoading && !documentsError && !comparisonIndexLoading && !comparisonIndexError && !missingComparisonDetails ? ` (${comparisonPeriodList.length})` : ''}</summary>
          <p>These are possible overlaps, not confirmed duplicates. Includes assigned documents, potential matches and date-based suggestions across available history.</p>
          {unknownAssignmentIds.length ? <p role="alert">Some members have unknown assignment history, so this list may be incomplete.</p> : null}
          {comparisonIndexError ? <p role="alert">{comparisonIndexError} <Button size="sm" onClick={() => setComparisonIndexRevision((value) => value + 1)}>Retry comparison evidence</Button></p> : null}
          {assignmentError || documentsError ? <p>The period list may be incomplete because assignment history or document details could not be loaded.</p>
            : assignments === null || documentsLoading || comparisonIndexLoading ? <p role="status">Loading period evidence…</p>
              : comparisonPeriodList.length === 0 ? comparisonIndexError ? null : <p>No periods with multiple documents found in the available evidence.</p>
                : <ul>{comparisonPeriodList.map(([key, ids]) => {
                  const dueStart = scheduledPeriodDate(key, series.schedule) ?? undefined;
                  return <li key={key}>
                    <Link className="coverage-text-link" to={{ search: `?${periodLinkSearch(key, dueStart, undefined, 'multiple')}` }} onClick={() => {
                      if (linkedPeriod === key && linkedPeriodDate === (dueStart ?? null) && !linkedPeriodWindow) setPeriodLinkRevision((value) => value + 1);
                    }}>{key} · {ids.size} documents</Link>
                  </li>;
                })}</ul>}
        </details>
        {!comparisonIndexOpen && linkedPeriod && comparisonIndexError ? <p role="alert">{comparisonIndexError} <Button size="sm" onClick={() => setComparisonIndexRevision((value) => value + 1)}>Retry comparison evidence</Button></p> : null}
        {periodLinkLoading ? <p role="status">Opening period {linkedPeriod}…</p> : null}
        {periodLinkError ? <p role="alert">{periodLinkError} <Button size="sm" onClick={() => setPeriodLinkRevision((value) => value + 1)}>Retry period</Button></p> : null}
        <div ref={timelineShellRef} className="series-timeline-shell" style={{ minHeight: timelineMinHeight || undefined }}>
          <header className="series-timeline-header">
            <div className="series-timeline-window series-timeline-window--earlier">
              <Button size="sm" disabled={Boolean(earliestPeriodDate && windowStart <= earliestPeriodDate)} onClick={() => movePeriodWindow(-1)}><ChevronLeft size={16} aria-hidden="true" /> Earlier periods</Button>
            </div>
            <div className="series-timeline-period">
              <strong>{formatPeriodWindow(windowStart, windowEnd)}</strong>
              <span>Evaluated {formatDate(evaluationDate)}</span>
            </div>
            <div className="series-timeline-window series-timeline-window--later">
              <Button size="sm" disabled={windowOffset >= 0} onClick={() => movePeriodWindow(1)}>Later periods <ChevronRight size={16} aria-hidden="true" /></Button>
            </div>
          </header>
          {periodError || !periods?.length ? selectionControls : null}
          {documentsError ? <p role="alert">Document details could not be loaded: {documentsError} <Button size="sm" onClick={() => void load()}>Retry document details</Button></p> : null}
          {catalogError ? <p role="alert">Tag colors unavailable: {catalogError} <Button size="sm" onClick={() => setCatalogRevision((value) => value + 1)}>Retry tag colors</Button></p> : null}
          {indicatorError ? <p role="alert">Action indicators unavailable: {indicatorError} <Button size="sm" onClick={() => setIndicatorRevision((value) => value + 1)}>Retry</Button></p> : null}
          {titleIndicatorError ? <p role="alert">Title indicators unavailable: {titleIndicatorError} <Button size="sm" onClick={() => setIndicatorRevision((value) => value + 1)}>Retry</Button></p> : null}
          {ocrIndicators.error ? <p role="alert">OCR indicators unavailable. <Button size="sm" onClick={ocrIndicators.retry}>Retry</Button></p> : null}
          {series.schedule?.acquisition_source_id && !acquisitionSource ? <p role="alert">The previous acquisition method is unavailable; showing the general receipt-window status. Review acquisition settings.</p> : null}
          {periodError ? <p role="alert">Coverage unavailable: {periodError} <Button onClick={() => {
            setPeriodError(null);
            setPeriodErrorWindowOffset(null);
            setPeriodRevision((value) => value + 1);
            if (linkedPeriod) setPeriodLinkRevision((value) => value + 1);
          }}>Retry coverage</Button></p>
            : periods === null ? <LoadingSkeleton label="Loading coverage periods…" rows={3} />
              : periods.length === 0 ? <p>No evaluated periods in this window. {series.migration_review_required
                ? 'Complete the series migration review to resume monitoring.'
                : !canReviewPeriod ? 'A confirmed monitoring schedule is needed to match documents to periods.'
                  : <>Try an earlier window or check the <Link to={`/correspondents-home/${series.source_correspondent_id}`}>correspondent monitoring settings</Link>.</>}</p> : <>
                <ol className="series-timeline-track" aria-label="Coverage periods">
                  {timelineGroups.map((group) => {
                    if (group.kind === 'gap') {
                      const first = group.periods[0].period_key;
                      const last = group.periods[group.periods.length - 1].period_key;
                      const label = `${group.periods.length} filtered period${group.periods.length === 1 ? '' : 's'}: ${periodMonth(first)}${first === last ? '' : ` – ${periodMonth(last)}`}`;
                      return <li className="series-timeline-gap" key={`gap:${first}`}>
                        <button type="button" aria-label={`${label}. Show all periods`} onClick={() => setPeriodFilter('all')}>
                          <span className="series-timeline-marker-label">
                            <strong aria-hidden="true">···</strong><span>{label}</span>
                          </span>
                        </button>
                      </li>;
                    }
                    const { period } = group;
                    const suggestedIds = dateSuggestions.filter((item) => item.month === period.period_key).map((item) => item.document.id);
                    const evidence = coverageTimelineEvidence(period, suggestedIds);
                    const candidateCount = evidence.count;
                    const reviewSummary = candidateCount > 1 ? `${candidateCount} documents · review`
                      : period.pending_document_id != null ? `${period.fulfilled_document_id != null ? '1 current · ' : ''}1 potential`
                        : periodNeedsReview(period) ? 'Needs review' : suggestedIds.length ? 'Possible match · review' : null;
                    const month = periodMonth(period.period_key);
                    return <li key={period.id}>
                      <button type="button" className={`series-timeline-marker coverage-timeline-state ${period.state}${evidence.possible || evidence.multiple ? ' has-review' : ''}`}
                        aria-label={`${period.period_key}, ${periodStatusLabel(period, series.migration_review_required === true, acquisitionSource)}${reviewSummary ? `, ${reviewSummary}` : ''}`}
                        aria-pressed={selectedPeriodId === period.id}
                        onClick={() => {
                          setSelectedPeriodId(period.id);
                          openPeriodLink(period.period_key, period.due_start, windowStart);
                          const row = document.getElementById(`series-period-${encodeURIComponent(period.id)}`);
                          row?.focus();
                          row?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
                        }}>
                        <span className="series-timeline-marker-label">
                          <strong>{month}</strong><span>{periodStatusLabel(period, series.migration_review_required === true, acquisitionSource)}</span>
                        </span>
                        {reviewSummary ? <span className={`series-timeline-marker-review${candidateCount > 1 ? ' series-timeline-marker-review--multiple' : ''}`}>{reviewSummary}</span> : null}
                      </button>
                    </li>;
                  })}
                </ol>
                {selectionControls}
                <ol className="series-period-list" aria-label="Period details">
                  {timelineGroups.map((group) => {
                    if (group.kind === 'gap') {
                      const first = group.periods[0].period_key;
                      const last = group.periods[group.periods.length - 1].period_key;
                      return <li className="series-period-gap" key={`gap:${first}`}>
                        {group.periods.length} filtered period{group.periods.length === 1 ? '' : 's'} ({first}{first === last ? '' : ` – ${last}`}) ·{' '}
                        <button type="button" onClick={() => setPeriodFilter('all')}>Show all periods</button>
                      </li>;
                    }
                    const { period } = group;
                    const ids = periodDocumentIds(period);
                    const comparisonBase = period.fulfilled_document_id ?? ids[0];
                    const comparisonOther = ids.find((id) => id !== comparisonBase);
                    const potentialId = period.pending_document_id;
                    const review = periodNeedsReview(period);
                    const linked = ids.map((id) => detailDocuments.find((item) => item.id === id));
                    const potentialDocument = potentialId == null ? null : detailDocuments.find((item) => item.id === potentialId);
                    const suggestedMembers = dateSuggestions.filter((item) => item.month === period.period_key);
                    const baselineId = comparisonBase ?? potentialId ?? suggestedMembers[0]?.document.id;
                    const baseline = detailDocuments.find((item) => item.id === baselineId);
                    return <li id={`series-period-${encodeURIComponent(period.id)}`} tabIndex={-1} key={period.id}>
                      <div className="series-period-title">
                        <strong>{period.period_key}</strong>
                        {series.schedule?.cadence?.annual_period_timing === 'start' && series.schedule.cadence.anchor?.month && /^\d{4}$/.test(period.period_key)
                          ? <small>{annualPeriodRange(Number(period.period_key), series.schedule.cadence.anchor.month)}</small> : null}
                        <span className={`coverage-status ${period.state}`}>{periodStatusLabel(period, series.migration_review_required === true, acquisitionSource)}</span>
                        {review ? <span className="coverage-status due_soon">Needs review</span> : null}
                        <small>Expected {formatExpectedWindow(period.due_start, period.due_end, period.period_key)}</small>
                      </div>
                      <div className="series-period-evidence-list">
                        {ids.map((id, index) => {
                          const sourceDocument = linked[index];
                          const title = sourceDocument?.title ?? `document ${id}`;
                          const role = id === period.fulfilled_document_id ? (ids.length > 1 || potentialId != null ? 'Current · primary' : '')
                            : period.fulfilled_document_id != null ? 'Also assigned · not primary' : 'Associated · not confirmed as coverage';
                          return <article className="series-period-evidence" key={id}>
                            {series.document_ids.includes(id) ? <input type="checkbox" aria-label={`Select ${title}, document ${id}`}
                              checked={selected.includes(id)} onChange={(event) => selectPeriodDocument(`${period.id}:linked:${id}`, event.target.checked, event.nativeEvent as globalThis.MouseEvent)} /> : null}
                            {sourceDocument ? <button type="button" className="series-period-thumb" aria-label={`Preview ${title}`}
                              onClick={() => setPreview(sourceDocument)}>
                              <img src={endpoints.statements.documentThumb(String(id))} alt="" loading="lazy" />
                            </button> : documentsLoading ? <DocumentThumbnailPlaceholder /> : null}
                            <div><DocumentTitle document={sourceDocument} id={id} loading={documentsLoading} failed={documentsError !== null} /><small>{role ? `${role} · ` : ''}#{id}</small>
                              {sourceDocument ? <><DocumentDateEvidence document={sourceDocument} period={period} />
                                {sourceDocument.document_amount != null ? <small><SourceDocumentAmount document={sourceDocument} /></small> : null}
                                <DocumentComparisonSignals document={sourceDocument} baseline={baseline} />
                                <DocumentTags document={sourceDocument} tags={catalogTags} /></> : null}</div>
                            <div className="series-document-actions">
                              {canReviewPeriod && sourceDocument && series.document_ids.includes(id) ? <Button size="sm"
                                aria-label={`Move ${title} to another period`}
                                onClick={() => setReviewDocument({ document: sourceDocument, period: { id: period.id, key: period.period_key } })}>
                                Move period
                              </Button> : null}
                              {documentActions(id, title)}
                            </div>
                          </article>;
                        })}
                        {period.pending_document_id != null ? <article className="series-period-evidence">
                          {potentialDocument ? <button type="button" className="series-period-thumb" aria-label={`Preview ${potentialDocument.title}`}
                            onClick={() => setPreview(potentialDocument)}>
                            <img src={endpoints.statements.documentThumb(String(potentialId))} alt="" loading="lazy" />
                          </button> : documentsLoading ? <DocumentThumbnailPlaceholder /> : null}
                          {potentialId != null && series.document_ids.includes(potentialId) ? <input type="checkbox" aria-label={`Select ${potentialDocument?.title ?? `document ${potentialId}`}, document ${potentialId}`}
                            checked={selected.includes(potentialId)} onChange={(event) => selectPeriodDocument(`${period.id}:pending:${potentialId}`, event.target.checked, event.nativeEvent as globalThis.MouseEvent)} /> : null}
                          <div>{potentialId != null ? <DocumentTitle document={potentialDocument ?? undefined} id={potentialId} loading={documentsLoading} failed={documentsError !== null} /> : null}
                            <small>Potential match · not confirmed · #{potentialId}</small>
                            {potentialDocument ? <><DocumentDateEvidence document={potentialDocument} period={period} />
                              {potentialDocument.document_amount != null ? <small><SourceDocumentAmount document={potentialDocument} /></small> : null}
                              <DocumentComparisonSignals document={potentialDocument} baseline={baseline} />
                              <DocumentTags document={potentialDocument} tags={catalogTags} /></> : null}</div>
                          {potentialId != null ? <div className="series-document-actions">{documentActions(potentialId, potentialDocument?.title ?? `document ${potentialId}`)}</div> : null}
                        </article> : null}
                        {suggestedMembers.map(({ document }) => <article className="series-period-evidence" key={`suggested:${document.id}`}>
                          <input type="checkbox" aria-label={`Select ${document.title}, document ${document.id}`}
                            checked={selected.includes(document.id)} onChange={(event) => selectPeriodDocument(`${period.id}:suggested:${document.id}`, event.target.checked, event.nativeEvent as globalThis.MouseEvent)} />
                          <button type="button" className="series-period-thumb" aria-label={`Preview ${document.title}`} onClick={() => setPreview(document)}>
                            <img src={endpoints.statements.documentThumb(String(document.id))} alt="" loading="lazy" />
                          </button>
                          <div><strong>{document.title}</strong><small>Possible match · not assigned · #{document.id}</small>
                            <DocumentDateEvidence document={document} period={period} />
                            {document.document_amount != null ? <small><SourceDocumentAmount document={document} /></small> : null}
                            <DocumentComparisonSignals document={document} baseline={baseline} />
                            <DocumentTags document={document} tags={catalogTags} />
                          </div>
                          <div className="series-document-actions">{documentActions(document.id, document.title)}
                            {baselineId != null && baselineId !== document.id ? <Button size="sm" onClick={() => {
                              openPeriodLink(period.period_key, period.due_start, windowStart);
                              setComparison({ current: baselineId, other: document.id, currentLabel: 'Period document', periodId: period.id, periodKey: period.period_key, suggestionIds: suggestedMembers.map((item) => item.document.id) });
                            }}>Compare with #{baselineId}</Button> : null}
                            <Button variant="primary" size="sm" aria-label={`Review suggestion for ${document.title}, document ${document.id}`}
                            onClick={() => {
                              openPeriodLink(period.period_key, period.due_start, windowStart);
                              setReviewDocument({ document, period: { id: period.id, key: period.period_key } });
                            }}>Review match</Button></div>
                        </article>)}
                        {suggestedMembers.length && baselineId != null && (ids.length + suggestedMembers.length + (potentialId == null ? 0 : 1)) > 1
                          ? <p className="series-period-evidence-note">Compare details and covered dates; similarities do not establish duplicates.</p> : null}
                        {!ids.length && period.pending_document_id == null && !suggestedMembers.length ? <div className="series-period-empty">
                          <strong>{period.state === 'upcoming' ? 'No document expected yet' : 'No confirmed document'}</strong>
                        </div> : null}
                        {ids.length > 1 ? <p className="series-period-evidence-note">Multiple documents are assigned; compare them before deciding whether they overlap. This is not a duplicate finding.</p> : null}
                        {period.pending_document_id != null ? <p className="series-period-evidence-note">
                          {period.fulfilled_document_id != null ? 'The current match remains in place while the potential match is reviewed.' : 'The potential match has not been confirmed.'}
                        </p> : null}
                      </div>
                      <div className="series-period-actions">
                        {comparisonBase != null && comparisonOther != null ? <Button size="sm" onClick={() => {
                          openPeriodLink(period.period_key, period.due_start, windowStart);
                          setComparison({ current: comparisonBase, other: comparisonOther, currentLabel: period.fulfilled_document_id == null ? 'Associated' : undefined, periodId: period.id, periodKey: period.period_key });
                        }}>Compare documents</Button> : null}
                        {comparisonBase != null && potentialId != null && potentialId !== comparisonBase
                          ? <Button size="sm" aria-label="Compare potential with current" onClick={() => {
                            openPeriodLink(period.period_key, period.due_start, windowStart);
                            setComparison({ current: comparisonBase, other: potentialId, periodId: period.id, periodKey: period.period_key });
                          }}>Compare with potential</Button> : null}
                        <Button size="sm" aria-label={`Inspect period ${period.period_key}`} onClick={() => {
                          openPeriodLink(period.period_key, period.due_start, windowStart);
                          setDetailPeriod(period);
                        }}>Inspect period</Button>
                      </div>
                    </li>;
                  })}
                </ol>
                <div className="series-timeline-legend">Hatched line: possible match or multiple documents to review, not a duplicate finding. Membership and policy are separate; a series member does not automatically fulfill a period.</div>
              </>}
        </div>
        </> : <AssumedDocumentTimeline documents={memberDocuments} memberCount={series.document_ids.length}
          start={windowStart} end={windowEnd} offset={windowOffset} loading={documentsLoading}
          error={documentsError} onMove={movePeriodWindow} onPreview={setPreview} onRetry={() => void load()} />}
      </section>
      </div> : activeTab === 'documents' ? <section id="series-panel-documents" role="tabpanel" aria-labelledby="series-tab-documents">
        {series.migration_review_required ? <p>Period matching is paused until migration review is complete.{' '}
          <a href="#series-migration-review" onClick={focusReviewSection}>Review migrated series</a>
        </p> : !canReviewPeriod ? <p>To choose periods for these documents, confirm an active monitoring schedule in{' '}
          <Button size="sm" onClick={() => setActiveTab('settings')}>Schedule &amp; settings</Button>.
        </p> : null}
        {assignmentError ? <p role="alert">Assignment history is unavailable: {assignmentError} <Button onClick={() => setPeriodRevision((value) => value + 1)}>Retry assignment history</Button></p>
          : assignments === null ? <LoadingSkeleton label="Loading complete assignment history…" rows={3} /> : null}
        {unknownAssignmentIds.length ? <p role="alert">Assignment status is unknown for {unknownAssignmentIds.length} member{unknownAssignmentIds.length === 1 ? '' : 's'}. Refresh the series before relying on this list.</p> : null}
        {coveredEvidenceError ? <p role="alert">Saved covered-date evidence could not be loaded: {coveredEvidenceError}
          <Button size="sm" onClick={() => setCoveredDateStatusRevision((value) => value + 1)}>Retry saved evidence</Button></p> : null}
        {seriesBrowseError ? <p role="alert">Series documents could not be loaded: {seriesBrowseError}
          <Button size="sm" onClick={() => { void load(); setSeriesBrowseRevision((value) => value + 1); }}>Retry series documents</Button></p> : null}
        {seriesMetadataUnavailable ? <p role="status" className="series-document-browser-error">
          {seriesMetadataError ?? 'Paperless metadata is temporarily unavailable. Stored member IDs are shown, but individual document availability is unknown; this does not mean the documents were deleted.'}
          <Button size="sm" onClick={() => setSeriesBrowseRevision((value) => value + 1)}>Retry metadata</Button>
        </p> : null}
        {documentsError ? <p role="alert">Document details could not be loaded: {documentsError} <Button size="sm" onClick={() => void load()}>Retry document details</Button></p> : null}
        {documentsEnriching ? <LoadingSkeleton label="Loading complete document evidence…" rows={3} /> : documentsEnrichmentError ? null : <DocumentBrowser contextual={{
          mode: 'members', series, allSeries, correspondentName, documents: detailDocuments,
          pagination: {
            query: seriesBrowseQuery, ids: showStoredMemberPage
              ? series.document_ids.slice(storedPageStart, storedPageStart + seriesBrowseQuery.pageSize)
              : seriesBrowseRows.map((row) => row.id),
            count: seriesBrowseMembership?.matching ?? (showStoredMemberPage ? series.document_ids.length : 0),
            loading: seriesBrowseLoading || seriesBrowseMembership === null && !seriesBrowseError,
            onChange: setSeriesBrowseQuery,
          },
          memberDetailsState: seriesBrowseError || seriesMetadataUnavailable ? 'error' : seriesBrowseLoading || seriesBrowseMembership === null ? 'loading' : 'ready',
          memberUnavailableIds: new Set(seriesMetadataUnavailable ? [] : seriesBrowseRows.filter((row) => row.series_member_unavailable).map((row) => row.id)),
          assignments: assignments ?? [], titleFindings,
          renderAssignmentDetails: assignmentDetails,
          titleReviewState: titleIndicatorError ? 'error' : titleIndicatorsLoaded ? 'ready' : 'loading',
          coveredEvidence, coveredDateStatus, coveredDateStatusError,
          rescanError,
          onRetryCoveredDateStatus: () => setCoveredDateStatusRevision((value) => value + 1),
          onRescanCoveredDates: () => void rescanCoveredDates(),
          onRescanDocument: (id) => void rescanCoveredDates([id]),
          rescanDisabled: rescanBusy || !selectedMembers.length || selectedMembers.length > 50,
          selectedIds: selectedMembers, onSelectionChange: selectMemberIds, onPreview: setPreview,
          onAssignPeriod: canReviewPeriod ? (document, assignment) => {
            const proposed = assignment?.pending.find((item) => item.schedule_status === 'confirmed')
              ?? assignment?.candidates.find((item) => item.occurrence_id && item.schedule_status === 'confirmed')
              ?? assignment?.confirmed.find((item) => item.review_required && item.schedule_status === 'confirmed')
              ?? assignment?.confirmed.find((item) => item.schedule_status === 'confirmed');
            setReviewDocument({ document, period: proposed?.occurrence_id ? { id: proposed.occurrence_id, key: proposed.period_key } : undefined });
          } : undefined,
          onReviewTitle: () => setTitleDialogOpen(true), selectionActions: memberSelectionActions,
          onDocumentDeleted: async (id) => {
            selectMemberIds(selectedMembers.filter((item) => item !== id));
            await load();
            setPeriodRevision((value) => value + 1);
          },
        }} />}
      </section> : activeTab === 'add' ? <section id="series-panel-add" role="tabpanel" aria-labelledby="series-tab-add">
        {documentsError ? <p role="alert">Correspondent documents could not be loaded: {documentsError} <Button size="sm" onClick={() => void load()}>Retry document details</Button></p> : null}
        {documentsEnriching ? <LoadingSkeleton label="Loading complete document evidence…" rows={3} /> : documentsEnrichmentError ? null : <DocumentBrowser contextual={{
          mode: 'add', series, allSeries, correspondentName, documents,
          selectedIds: adding, onSelectionChange: setAdding, onPreview: setPreview,
          onAddSelected: () => void addDocuments(), adding: busy,
          onDocumentDeleted: async (id) => {
            setAdding((current) => current.filter((item) => item !== id));
            await load();
          },
        }} />}
        {offerTitleReview && titleSchedules.length ? <p role="status">
          <button type="button" className="coverage-text-link" onClick={() => { setActiveTab('coverage'); setTitleDialogOpen(true); }}>Review titles in this series</button>
        </p> : null}
      </section> : null}
      {settingsVisited ? <section id="series-panel-settings" role="tabpanel" aria-labelledby="series-tab-settings" className="series-embedded-settings"
        hidden={activeTab !== 'settings'}>
        <Link to={`/coverage/series/${encodeURIComponent(series.id)}/settings`}>Open standalone settings</Link>
        <SeriesSettingsPanel seriesId={series.id} embedded onSeriesChanged={updateSavedSeries}
          initialSeries={series}
          documentHistory={{ documents: documentsLoading || documentsError ? [] : documents, loading: documentsLoading, unavailable: Boolean(documentsError) }} />
        <div className="series-delete-entry">
          <h2>Delete this series</h2>
          <p>Preview all stored members and related records before deleting. Paperless documents are never deleted.</p>
          <Button variant="danger" onClick={openDeletionPreview}>Review deletion</Button>
        </div>
      </section> : null}
      {error ? <div className="coverage-inline-error" role="alert">{error}</div> : null}
      {correctionPreview ? (
        <section ref={correctionPreviewRef} tabIndex={-1} className="series-policy-boundary series-correction-preview" aria-label="Membership correction preview">
          <h2>Review membership change</h2>
          <p>{humanize(correctionPreview.correction.operation)} {correctionPreview.correction.document_ids.length} document{correctionPreview.correction.document_ids.length === 1 ? '' : 's'}
            {correctionPreview.target ? ` to ${correctionPreview.target.name}` : correctionPreview.correction.new_series_name ? ` to new series ${correctionPreview.correction.new_series_name}` : ''}.
            {' '}{correctionPreview.source_members.length - correctionPreview.correction.document_ids.length} {correctionPreview.source_members.length - correctionPreview.correction.document_ids.length === 1 ? 'member remains' : 'members remain'} in {correctionPreview.source.name}.</p>
          <ul>{correctionPreview.correction.document_ids.map((id) => <li key={id}>{detailDocuments.find((document) => document.id === id)?.title ?? `Document #${id}`}</li>)}</ul>
          {correctionPreview.schedules.length ? <div><p>Monitoring policies stay attached to their current series. Coverage may change when a match is cleared.</p>
            <ul>{correctionPreview.schedules.map((item) => <li key={item.series_id}>{item.series_name} ({item.status})</li>)}</ul>
          </div> : null}
          {correctionPreview.affected_schedule_matches.length ? (
            <div><strong>Resolve each affected schedule match</strong>
              <p>Matches cannot transfer between schedules. Clear each one here; confirm a new match separately in coverage if needed. Other matches remain unchanged.</p>
              {correctionPreview.affected_schedule_matches.map((item) => {
                const key = JSON.stringify([item.series_id, item.period_key, item.document_id]);
                const title = detailDocuments.find((document) => document.id === item.document_id)?.title ?? `Document #${item.document_id}`;
                return <label key={key}>{title} · {item.series_name} ({item.schedule_status}) · {item.period_key}{item.document_date ? ` · ${item.document_date}` : ''}
                  <select value={resolutions[key] ?? ''} onChange={(event) => setResolutions((current) => ({ ...current, [key]: event.target.value as 'unmatch' }))}>
                    <option value="">Choose a resolution</option>
                    <option value="unmatch">Clear this schedule match</option>
                  </select>
                </label>;
              })}
            </div>
          ) : null}
          {correctionPreview.affected_matches.length ? (
            <div><strong>Resolve legacy member period data</strong>
              <p>This older membership metadata is separate from schedule matches. Choose whether to clear or retain it with the document.</p>
              {correctionPreview.affected_matches.map((item) => {
                const title = detailDocuments.find((document) => document.id === item.document_id)?.title ?? `Document #${item.document_id}`;
                const occupied = correctionPreview.target_members.some((member) => member.period_key === item.period_key)
                  || correctionPreview.affected_matches.some((other) => other.document_id !== item.document_id
                    && other.period_key === item.period_key && resolutions[`legacy:${other.document_id}`] === 'move');
                return <label key={item.document_id}>{title} · {item.period_key}{item.document_date ? ` · ${item.document_date}` : ''}
                  <select value={resolutions[`legacy:${item.document_id}`] ?? ''} onChange={(event) => {
                    const value = event.target.value as 'unmatch' | 'move';
                    setResolutions((current) => ({ ...current, [`legacy:${item.document_id}`]: value }));
                  }}>
                    <option value="">Choose a resolution</option>
                    <option value="unmatch">Clear legacy period data</option>
                    {correctionPreview.correction.operation !== 'remove' ? <option value="move" disabled={occupied}>Move legacy period data with the document{occupied ? ' (destination period occupied)' : ''}</option> : null}
                  </select>
                </label>;
              })}
            </div>
          ) : null}
          {!correctionPreview.affected_matches.length && !correctionPreview.affected_schedule_matches.length ? <p>No selected document has a period match. All other matches remain unchanged.</p> : null}
          <div className="series-correction-actions"><Button variant="primary" disabled={busy || !correctionPreview.can_apply || correctionPreview.affected_matches.some((item) => !resolutions[`legacy:${item.document_id}`]) || correctionPreview.affected_schedule_matches.some((item) => !resolutions[JSON.stringify([item.series_id, item.period_key, item.document_id])])} onClick={() => void applyCorrection()}>Apply reviewed change</Button>
            <Button disabled={busy} onClick={() => setCorrectionPreview(null)}>Cancel preview</Button></div>
        </section>
      ) : null}
      {toast ? <Toast message={toast} tone="success" onDismiss={() => setToast(null)} /> : null}
      {titleDialogOpen && titleSchedules.length && !series.migration_review_required ? <TitleReviewDialog schedules={titleSchedules} seriesName={series.name}
        documents={detailDocuments} memberCount={series.document_ids.length} onPreview={setPreview}
        onApplied={() => { void load(); setIndicatorRevision((value) => value + 1); }}
        onClose={() => { setTitleDialogOpen(false); setIndicatorRevision((value) => value + 1); }} /> : null}
      {detailPeriod ? <PeriodDetailsDialog period={detailPeriod} seriesName={series.name}
        migrationReviewRequired={series.migration_review_required === true} acquisitionSource={acquisitionSource} documents={detailDocuments}
        documentsLoading={documentsLoading} documentsFailed={documentsError !== null} members={memberDocuments}
        suggestions={dateSuggestions.filter((item) => item.month === detailPeriod.period_key).map((item) => item.document)}
        onClose={() => setDetailPeriod(null)} onPreview={(sourceDocument) => { setDetailPeriod(null); setPreview(sourceDocument); }}
        onCompare={(current, other) => { setDetailPeriod(null); setComparison({ current, other, periodId: detailPeriod.id, periodKey: detailPeriod.period_key, suggestionIds: dateSuggestions.filter((item) => item.month === detailPeriod.period_key).map((item) => item.document.id) }); }}
        onAssign={(document, period) => { setDetailPeriod(null); setReviewDocument({ document, period: { id: period.id, key: period.period_key } }); }}
        onChanged={(notice) => { setDetailPeriod(null); setToast(notice); setPeriodRevision((value) => value + 1); }} /> : null}
      {reviewDocument ? <MemberPeriodDialog key={`${reviewDocument.document.id}:${reviewDocument.period?.id ?? ''}`} document={reviewDocument.document} documents={detailDocuments} seriesId={seriesId}
        correspondentId={series.source_correspondent_id} period={reviewDocument.period}
        dateSuggestionFrequency={series.schedule_review_required ? null : anchoredSuggestionFrequency(series.schedule)}
        dateSuggestionCadence={series.schedule?.cadence}
        priorMonthOnFirst={series.kind === 'statement' && series.schedule?.cadence?.frequency === 'monthly'}
        annualStartMonth={series.schedule?.cadence?.annual_period_timing === 'start' ? series.schedule.cadence.anchor?.month : undefined}
        suggestion={dateSuggestions.find((item) => item.document.id === reviewDocument.document.id) ?? null}
        dismissedPeriods={assignments?.find((assignment) => assignment.document_id === reviewDocument.document.id)?.dismissed_period_suggestions ?? []}
        onClose={() => setReviewDocument(null)}
        onConfirmed={() => { setReviewDocument(null); setToast('Period match confirmed.'); setPeriodRevision((value) => value + 1); }}
        onDismissed={() => { setReviewDocument(null); setToast('Period suggestion dismissed. The document remains in the series.'); setPeriodRevision((value) => value + 1); }}
        onCompare={(otherId, periodKey) => {
          setComparison({ current: reviewDocument.document.id, other: otherId, currentLabel: `Reviewing ${periodKey}`, periodId: periods?.find((period) => period.period_key === periodKey)?.id, periodKey, suggestionIds: dateSuggestions.filter((item) => item.month === periodKey).map((item) => item.document.id) });
          setReviewDocument(null);
        }} onEvidence={updateCoveredEvidence} /> : null}
      {preview ? <SourceDocumentInspector document={preview} documents={detailDocuments}
        onChange={setPreview} onClose={() => setPreview(null)} /> : null}
      {comparison ? <DocumentComparisonDialog documentId={comparison.current} otherId={comparison.other} currentLabel={comparison.currentLabel}
        periodKey={comparison.periodKey} suggestionIds={comparison.suggestionIds} reviewableIds={series.document_ids}
        candidates={comparisonCandidates}
        contextLabel={comparison.periodKey ? `${series.name} · Period ${comparison.periodKey}` : series.name}
        period={comparisonOccurrence && canReviewPeriod ? {
          occurrenceId: comparisonOccurrence.id,
          key: comparisonOccurrence.period_key,
          primaryId: comparisonOccurrence.fulfilled_document_id ?? null,
          documentIds: periodDocumentIds(comparisonOccurrence),
          memberIds: series.document_ids,
        } : undefined}
        onPrimarySaved={() => setPeriodRevision((value) => value + 1)}
        onLinkChanged={async () => {
          await load();
          setPeriodRevision((value) => value + 1);
        }}
        onDeleted={async () => {
          await load();
          setPeriodRevision((value) => value + 1);
        }}
        onDismissSuggestion={comparison.periodKey ? async (id) => {
          await endpoints.documentSources.dismissPeriodSuggestion(seriesId, id, comparison.periodKey!);
          setPeriodRevision((value) => value + 1);
        } : undefined}
        onReviewPeriod={comparison.periodId && comparison.periodKey ? (id) => {
          const document = detailDocuments.find((item) => item.id === id);
          if (!document || !series.document_ids.includes(id)) return;
          setComparison(null);
          setReviewDocument({ document, period: { id: comparison.periodId!, key: comparison.periodKey! } });
        } : undefined}
        onClose={() => setComparison(null)} /> : null}
      {deletionOpen ? <dialog ref={deletionDialogRef} className="series-period-dialog series-deletion-dialog" aria-labelledby="series-deletion-title"
        onCancel={(event) => { event.preventDefault(); if (!deletionBusy) setDeletionOpen(false); }}>
        <header><div><h2 id="series-deletion-title">Delete {series.name}?</h2>
          <p>This removes series records and membership, not the Paperless documents.</p></div>
          <Button disabled={deletionBusy} onClick={() => setDeletionOpen(false)}>Close</Button></header>
        <div className="series-period-dialog-content">
          {deletionLoading ? <p role="status">Loading complete deletion preview…</p> : null}
          {deletionError ? <p role="alert">{deletionError}</p> : null}
          {deletionPreview ? <>
            <p>All {deletionPreview.member_document_ids.length} stored member IDs are included, including unavailable documents. Related counts are the server's current deletion impact.</p>
            <ul className="series-deletion-members">
              {deletionPreview.member_document_ids.map((id) => <li key={id}>
                {detailDocuments.find((document) => document.id === id)?.title ?? `Document #${id}${seriesMetadataUnavailable ? ' · availability unknown' : ''}`}
              </li>)}
            </ul>
            <h3>Related records to remove</h3>
            <dl className="series-deletion-impact">{Object.entries(deletionPreview.impact).map(([key, count]) =>
              <div key={key}><dt>{humanize(key)}</dt><dd>{count}</dd></div>)}</dl>
            <label className="series-deletion-acknowledgment">
              <input type="checkbox" checked={deletionAcknowledged} onChange={(event) => setDeletionAcknowledged(event.target.checked)} />
              I reviewed all member IDs and impact counts. Keep every underlying Paperless document.
            </label>
          </> : null}
        </div>
        <footer className="series-deletion-actions">
          {(deletionUncertain || (deletionError && !deletionPreview && !deletionLoading)) ? <Button disabled={deletionBusy || deletionLoading} onClick={() => void loadDeletionPreview()}>
            Load fresh preview
          </Button> : null}
          <Button variant="danger" disabled={!deletionPreview || !deletionAcknowledged || deletionBusy || deletionLoading || deletionUncertain}
            onClick={() => void submitSeriesDeletion()}>{deletionBusy ? 'Deleting…' : 'Delete series'}</Button>
          <Button disabled={deletionBusy} onClick={() => setDeletionOpen(false)}>Cancel</Button>
        </footer>
      </dialog> : null}
    </main>
  );
}
