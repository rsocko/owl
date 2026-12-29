import { ArrowLeft, ChevronLeft, ChevronRight, ClipboardList, Pencil, ScanText } from 'lucide-react';
import { type MouseEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { Button, Toast } from '../components/ui';
import { OccurrenceDrawer } from '../components/CoverageOccurrenceReview';
import DocumentViewerModal from '../components/DocumentViewerModal';
import { SourceDocumentAmount, SourceDocumentInspector, SourceDocumentList } from '../components/SourceDocumentEvidence';
import DocumentComparisonDialog from '../components/document-workspace/DocumentComparisonDialog';
import SeriesPeriodReview from '../components/document-workspace/SeriesPeriodReview';
import SeriesTitlePreview from '../components/SeriesTitlePreview';
import SeriesCoveredDateAnalysis from '../components/SeriesCoveredDateAnalysis';
import type { PeriodEvidence } from '../components/PeriodEvidenceDetails';
import { SeriesIcon } from '../components/SeriesIcon';
import type { SeriesSchedule } from '../lib/documentSources';
import DocumentBrowser from '../components/DocumentBrowser';
import { SeriesSettingsPanel } from './SeriesSettings';
import LoadingSkeleton from '../components/LoadingSkeleton';
import { api, ApiError, endpoints } from '../lib/api';
import { documentDatePeriod } from '../lib/documentDatePeriod';
import { suggestCoveredPeriod } from '../lib/coveredPeriod';
import { useOcrIndicators } from '../hooks/useOcrIndicators';
import { DEFAULT_SERIES_DOCUMENT_QUERY, formatDate, humanize, seriesDocumentAssignmentState, seriesScheduleViews, type AcquisitionSource, type CoveragePeriodReview, type DocumentSeries, type SeriesBrowseDocument, type SeriesBrowsePage, type SeriesCoveredDateStatusItem, type SeriesDeletionPreview, type SeriesDocumentAssignment, type SourceDocument } from '../lib/documentSources';
import '../styles/document-coverage.css';
import '../styles/document-workspace-inbox.css';

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'The series membership change could not be saved.';
}

function focusReviewSection(event: MouseEvent<HTMLAnchorElement>, targetId = 'members-period-review') {
  event.preventDefault();
  const target = document.getElementById(targetId);
  target?.focus({ preventScroll: true });
  target?.scrollIntoView?.();
}

function withLatestMembership(saved: DocumentSeries, current: DocumentSeries | null | undefined): DocumentSeries {
  return current?.id === saved.id && current.membership_revision > saved.membership_revision
    ? { ...saved, document_ids: current.document_ids, membership_revision: current.membership_revision }
    : saved;
}

function coverageWindow(offset: number) {
  const now = new Date();
  const first = new Date(now.getFullYear(), Math.floor(now.getMonth() / 6) * 6 + offset * 6, 1);
  const last = new Date(first.getFullYear(), first.getMonth() + 6, 0);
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

function periodWindowOffset(dueStart: string) {
  const year = Number(dueStart.slice(0, 4));
  const month = Number(dueStart.slice(5, 7)) - 1;
  const now = new Date();
  const currentWindowMonth = Math.floor(now.getMonth() / 6) * 6;
  const currentWindowIndex = now.getFullYear() * 12 + currentWindowMonth;
  return Math.floor((year * 12 + month - currentWindowIndex) / 6);
}

function validPeriodDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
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

function periodStatusLabel(period: CoveragePeriodReview, migrationReviewRequired: boolean, acquisitionSource: AcquisitionSource | null) {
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
  const [year, month] = periodKey.split('-').map(Number);
  return Number.isFinite(year) && Number.isFinite(month)
    ? new Date(year, month - 1, 1).toLocaleDateString(undefined, { month: 'short' })
    : periodKey;
}

function possibleDocumentMonth(document: SourceDocument, assignment: SeriesDocumentAssignment, series: DocumentSeries, evidence?: PeriodEvidence | null): { month: string; source: 'covered dates' | 'document date' } | null {
  const cadence = series.schedule?.cadence;
  if (series.migration_review_required || series.schedule_review_required || series.schedule?.status !== 'confirmed' || series.schedule.monitoring_mode === 'none'
      || (cadence?.frequency !== 'monthly' && (cadence?.frequency !== 'quarterly' || !cadence.anchor || series.schedule.calendar_rule))
      || assignment.legacy_period || assignment.confirmed.length || assignment.candidates.length || assignment.pending.length) return null;
  const candidate = evidence && evidence.stale === false && evidence.status === 'conclusive' ? evidence.candidates[0] : null;
  const covered = candidate?.start_date && candidate.end_date
    ? suggestCoveredPeriod(series.schedule, candidate.start_date, candidate.end_date) : null;
  const period = covered ?? documentDatePeriod(document.created, cadence.frequency, series.kind === 'statement');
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

type CatalogTag = { id?: number; name: string; colour?: string | null; color?: string | null };
type CatalogOption = { id: number; name: string };

function DocumentTags({ document, tags }: { document: SourceDocument; tags: CatalogTag[] }) {
  if (!document.tags.length) return null;
  return <div className="series-document-tags" aria-label="Tags">{document.tags.map((name) => {
    const tag = tags.find((item) => item.name === name);
    const raw = tag?.colour || tag?.color || '';
    const color = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.test(raw.trim()) ? `#${raw.trim().replace(/^#/, '')}` : undefined;
    return <span key={name}><i aria-hidden="true" style={{ backgroundColor: color }} />{name}</span>;
  })}</div>;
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
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header><h2 id="series-title-dialog-title">Review document titles</h2><Button onClick={onClose}>Close</Button></header>
    <div className="series-period-dialog-content">
      {schedules.map((schedule) => <SeriesTitlePreview key={schedule.id} schedule={schedule} seriesName={seriesName}
        documents={documents} memberCount={memberCount} onPreview={onPreview} onApplied={onApplied} autoOpen />)}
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
  acquisitionSource: AcquisitionSource | null;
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

function MemberPeriodDialog({ document: sourceDocument, documents, seriesId, correspondentId, period, suggestion, quarterlyDateSuggestion, priorMonthOnFirst, dismissedPeriods, onClose, onConfirmed, onDismissed, onCompare, onEvidence }: {
  document: SourceDocument;
  documents: SourceDocument[];
  seriesId: string;
  correspondentId: number;
  period?: { id: string; key: string };
  suggestion: { month: string; source: 'covered dates' | 'document date' } | null;
  quarterlyDateSuggestion: boolean;
  priorMonthOnFirst: boolean;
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
        quarterlyDateSuggestion={quarterlyDateSuggestion} priorMonthOnFirst={priorMonthOnFirst} preselectSuggestion={Boolean(initialSuggestion)} dismissedPeriods={dismissedPeriods} onConfirmed={onConfirmed} onDismissed={onDismissed} onCompare={onCompare} />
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
  const [reviewSearch, setReviewSearch] = useState('');
  const [reviewLimit, setReviewLimit] = useState(20);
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
  const [documentsError, setDocumentsError] = useState<string | null>(null);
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
  const [acquisitionSource, setAcquisitionSource] = useState<AcquisitionSource | null>(null);
  const [acquisitionSourceError, setAcquisitionSourceError] = useState<string | null>(null);
  const [acquisitionSourceRevision, setAcquisitionSourceRevision] = useState(0);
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
  const [periodFilter, setPeriodFilter] = useState('all');
  const [windowOffset, setWindowOffset] = useState(0);
  const loadRevision = useRef(0);
  const seriesMembershipRevision = series?.id === seriesId ? series.membership_revision : undefined;
  const linkSchedule = series?.id === seriesId ? series.schedule : undefined;
  const seriesMembershipIds = useMemo(() => series?.id === seriesId ? series.document_ids : [], [series?.id, series?.document_ids, seriesId]);

  const load = useCallback(async () => {
    const revision = ++loadRevision.current;
    setError(null);
    setDocumentsError(null);
    setDocumentsLoading(true);
    let loadingDocuments = false;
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
        const evidence = await endpoints.documentSources.documents(current.source_correspondent_id) as SourceDocument[];
        if (revision !== loadRevision.current) return;
        setDocuments(evidence);
      } else {
        setError('This reviewed series no longer exists. Return to Document Sources and refresh.');
      }
    } catch (requestError) {
      if (revision === loadRevision.current) {
        if (loadingDocuments) setDocumentsError(message(requestError));
        else setError(message(requestError));
      }
    } finally {
      if (revision === loadRevision.current) setDocumentsLoading(false);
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
    const byId = new Map((assignments ?? []).map((item) => [item.document_id, item]));
    return (JSON.parse(seriesMembershipIdsKey) as number[]).filter((id) =>
      (seriesBrowseQuery.periodFilter === 'all' || seriesDocumentAssignmentState(byId.get(id)) === seriesBrowseQuery.periodFilter)
      && (seriesBrowseQuery.titleFilter === 'all' || titleFindings.has(id) === (seriesBrowseQuery.titleFilter === 'review')));
  }, [seriesMembershipIdsKey, seriesBrowseQuery.periodFilter, seriesBrowseQuery.titleFilter, assignments, titleFindings]);
  const coverageBrowseIdsKey = JSON.stringify([...new Set([
    ...(periods ?? []).flatMap((period) => [...periodDocumentIds(period), ...(period.pending_document_id == null ? [] : [period.pending_document_id])]),
    ...(assignments ?? []).filter((item) => item.pending.length || item.candidates.length
      || item.confirmed.some((match) => match.review_required)
      || !item.confirmed.length && (series?.schedule?.status === 'confirmed' || item.legacy_period))
      .slice(0, 50).map((item) => item.document_id),
  ])].filter((id) => seriesMemberIdSet.has(id)).slice(0, 100));
  const coverageRequestIdsKey = activeTab === 'coverage' ? coverageBrowseIdsKey : '[]';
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
      const pageSize = activeTab === 'coverage' ? 100 : seriesBrowseQuery.pageSize;
      const page = await endpoints.documentViews.browseSeriesDocuments(seriesId, activeTab === 'coverage' ? 1 : seriesBrowseQuery.pageNumber, {
        pageSize,
        ordering: activeTab === 'coverage' ? 'id' : { newest: '-created', oldest: 'created', title: 'title', id: 'id' }[seriesBrowseQuery.sort],
        search: activeTab === 'coverage' ? '' : seriesBrowseQuery.query,
        membershipRevision: seriesMembershipRevision,
        signal: controller.signal,
        documentIds: activeTab === 'coverage' ? coverageIds
          : seriesBrowseQuery.titleFilter === 'clear' && seriesBrowseQuery.availabilityFilter === 'unavailable' ? [] : seriesBrowseFilterIds,
        availability: activeTab === 'coverage' ? undefined : seriesBrowseQuery.titleFilter === 'clear' ? 'available'
          : seriesBrowseQuery.availabilityFilter === 'available' || seriesBrowseQuery.availabilityFilter === 'unavailable'
            ? seriesBrowseQuery.availabilityFilter : undefined,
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
    const timeout = activeTab === 'documents' && seriesBrowseQuery.query.trim()
      ? window.setTimeout(() => void loadSafely(), 300) : null;
    if (timeout === null) void loadSafely();
    return () => {
      active = false;
      controller.abort();
      if (timeout !== null) window.clearTimeout(timeout);
    };
  }, [seriesId, seriesBrowseRevision, seriesMembershipRevision, seriesMembershipIdsKey, seriesBrowseQuery, seriesBrowseFilterIds, activeTab, coverageRequestIdsKey, load]);
  useEffect(() => { setSeriesBrowseQuery(DEFAULT_SERIES_DOCUMENT_QUERY); }, [seriesId]);
  const suggestionCadence = series?.schedule?.cadence;
  const canSuggestPeriods = !series?.migration_review_required && !series?.schedule_review_required
    && series?.schedule?.status === 'confirmed' && series.schedule.monitoring_mode !== 'none'
    && (suggestionCadence?.frequency === 'monthly'
      || suggestionCadence?.frequency === 'quarterly' && suggestionCadence.anchor && !series.schedule.calendar_rule);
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
    setReviewSearch('');
    setReviewLimit(20);
    setSelectedPeriodId(null);
    setComparison(null);
    setWindowOffset(0);
    setPendingMissingJump(null);
    setPendingPeriodJump(null);
    setCorrectionPreview(null);
    setTitleDialogOpen(false);
    setMembershipAction(null);
    void load();
    return () => { loadRevision.current += 1; };
  }, [load]);
  useLayoutEffect(() => { if (correctionPreview) correctionPreviewRef.current?.focus(); }, [correctionPreview]);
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
    if (!series || searchParams.get('section') !== 'member-period-review') return;
    const target = document.getElementById('members-period-review');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.();
  }, [searchParams, series]);
  useEffect(() => {
    let active = true;
    const { today, start, end } = coverageWindow(windowOffset);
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
  }, [seriesId, periodRevision, windowOffset]);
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
      const offset = periodWindowOffset(dueStart);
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
  }, [seriesId, series?.id, linkSchedule, linkedPeriod, linkedPeriodDate, linkedPeriodWindow, periodLinkRevision]);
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
      if (!row) {
        setPeriodFilter('all');
        return;
      }
      setSelectedPeriodId(period.id);
      if (!detailPeriod && !comparison && !reviewDocument) {
        row.focus();
        row.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
      }
    }
    setPeriodLinkLoading(false);
    setPendingPeriodJump(null);
  }, [pendingPeriodJump, linkedPeriod, periods, periodsWindowOffset, windowOffset, series, activeTab, periodFilter, detailPeriod, comparison, reviewDocument]);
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
  useEffect(() => {
    let active = true;
    const sourceId = series?.schedule?.acquisition_source_id;
    setAcquisitionSource(null);
    setAcquisitionSourceError(null);
    if (!sourceId) return () => { active = false; };
    void endpoints.documentSources.acquisitionSources().then((sources) => {
      if (!active) return;
      const source = (sources as AcquisitionSource[]).find((item) => item.id === sourceId) ?? null;
      setAcquisitionSource(source);
      if (!source) setAcquisitionSourceError('The configured acquisition method is unavailable; showing the general receipt-window status.');
    }).catch((reason: unknown) => {
      if (active) setAcquisitionSourceError(reason instanceof Error
        ? `The acquisition method could not be loaded: ${reason.message}. Showing the general receipt-window status.`
        : 'The acquisition method could not be loaded. Showing the general receipt-window status.');
    });
    return () => { active = false; };
  }, [series?.schedule?.acquisition_source_id, acquisitionSourceRevision]);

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
  const membersWithoutPeriod = (assignments ?? []).filter((assignment) =>
    assignment.is_member && series?.document_ids.includes(assignment.document_id)
      && !membersNeedingPeriodReview.some((member) => member.document_id === assignment.document_id)
      && assignment.confirmed.every((match) => match.schedule_status !== 'confirmed')
      && !assignment.pending.length && !assignment.candidates.length && !assignment.legacy_period);
  const dateSuggestions = series ? membersNeedingPeriodReview.flatMap((assignment) => {
    const sourceDocument = detailDocuments.find((item) => item.id === assignment.document_id);
    const suggestion = sourceDocument ? possibleDocumentMonth(sourceDocument, assignment, series, coveredEvidence[assignment.document_id]) : null;
    return sourceDocument && suggestion ? [{ document: sourceDocument, ...suggestion }] : [];
  }) : [];
  const reviewMatches = membersNeedingPeriodReview.filter((assignment) => {
    const sourceDocument = detailDocuments.find((item) => item.id === assignment.document_id);
    return [sourceDocument?.title, sourceDocument?.created, sourceDocument?.document_type,
      sourceDocument?.account_identifier_display, ...(sourceDocument?.tags ?? []), String(assignment.document_id),
      assignment.legacy_period?.period_key, ...assignment.pending.map((item) => item.period_key),
      ...assignment.candidates.map((item) => item.period_key), ...assignment.confirmed.map((item) => item.period_key)]
      .filter(Boolean).join(' ').toLowerCase().includes(reviewSearch.trim().toLowerCase());
  });
  const { today: evaluationDate, start: windowStart, end: windowEnd } = coverageWindow(windowOffset);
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
  const periodLinkSearch = (periodKey: string, dueStart?: string, periodWindow?: string) => {
    const next = new URLSearchParams(searchParams);
    next.set('period', periodKey);
    if (dueStart) next.set('period_due', dueStart);
    else next.delete('period_due');
    if (periodWindow) next.set('period_window', periodWindow);
    else next.delete('period_window');
    next.delete('section');
    return next;
  };
  const openPeriodLink = (periodKey: string, dueStart?: string, periodWindow?: string) => {
    setSearchParams(periodLinkSearch(periodKey, dueStart, periodWindow));
    setPeriodLinkRevision((value) => value + 1);
  };
  const movePeriodWindow = (direction: number) => {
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
  const toggleSelected = (id: number) => setSelected((current) =>
    current.includes(id) ? current.filter((item) => item !== id) : [...current, id]);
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

  const addDocuments = async () => {
    if (!adding.length) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await endpoints.documentSources.addSeriesMembers(seriesId, adding);
      setAdding([]);
      setOfferTitleReview(true);
      setToast(`Selected documents added. ${updated?.title_addition?.message ?? 'Titles were not changed.'}`);
      await load();
      setPeriodRevision((value) => value + 1);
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

  const prepareCorrection = async (correction: Correction) => {
    setBusy(true);
    setError(null);
    setCorrectionPreview(null);
    try {
      const result = await endpoints.documentSources.previewSeriesCorrection(seriesId, correction) as CorrectionPreview;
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
      await endpoints.documentSources.applySeriesCorrection(seriesId, {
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
      await load();
      setPeriodRevision((value) => value + 1);
    } catch (requestError) {
      setError(message(requestError));
    } finally {
      setBusy(false);
    }
  };

  const removeMissingDocument = async (id: number, periodKey?: string) => {
    if (series?.document_ids.includes(id)) {
      const result = await endpoints.documentSources.previewSeriesCorrection(seriesId, { operation: 'remove', document_ids: [id] }) as CorrectionPreview;
      await endpoints.documentSources.applySeriesCorrection(seriesId, {
        correction: result.correction,
        preview: result,
        resolutions: [
          ...result.affected_matches.map((item) => ({ document_id: item.document_id, action: 'unmatch' })),
          ...result.affected_schedule_matches.map((item) => ({
            document_id: item.document_id, series_id: item.series_id, period_key: item.period_key, action: 'unmatch',
          })),
        ],
      });
      await load();
    } else if (periodKey) {
      await endpoints.documentSources.dismissPeriodSuggestion(seriesId, id, periodKey);
    }
    setPeriodRevision((value) => value + 1);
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
    <Button size="sm" disabled={!selectedMembers.length || busy} onClick={() => setSelected((current) => current.filter((id) => !series.document_ids.includes(id)))}>Clear member selection</Button>
    <Button size="sm" disabled={!selectedMembers.length || busy} onClick={() => setMembershipAction('split')}>Split selected</Button>
    <Button size="sm" disabled={!selectedMembers.length || busy} onClick={() => setMembershipAction('move')}>Move selected</Button>
    <Button size="sm" disabled={!selectedMembers.length || busy} onClick={() => void prepareCorrection({ operation: 'remove', document_ids: selectedMembers })}>Preview removal</Button>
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
    {membershipAction === 'split' ? <div className="series-selection-form">
      <label>New series name<input value={newName} onChange={(event) => setNewName(event.target.value)} /></label>
      <Button size="sm" disabled={busy || !newName.trim() || !selectedMembers.length} onClick={() => void prepareCorrection({ operation: 'split', document_ids: selectedMembers, new_series_name: newName.trim() })}>Preview split</Button>
      <Button size="sm" onClick={() => setMembershipAction(null)}>Cancel</Button>
    </div> : null}
    {membershipAction === 'move' ? <div className="series-selection-form">
      <label>Target series<select value={targetId} onChange={(event) => setTargetId(event.target.value)}><option value="">Choose a series</option>{otherSeries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
      <Button size="sm" disabled={busy || !targetId || !selectedMembers.length} onClick={() => void prepareCorrection({ operation: 'move', document_ids: selectedMembers, target_series_id: targetId })}>Preview move</Button>
      <Button size="sm" disabled={busy || !targetId || !series.document_ids.length} onClick={() => void prepareCorrection({ operation: 'merge', document_ids: series.document_ids, target_series_id: targetId })}>Preview merge of all members</Button>
      <Button size="sm" onClick={() => setMembershipAction(null)}>Cancel</Button>
    </div> : null}
  </>;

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
        <div><h1><SeriesIcon series={series} />{' '}{series.name}</h1><p>{humanize(series.kind)} series · membership revision {series.membership_revision}</p></div>
        <Button variant="primary" onClick={() => setActiveTab('add')}>Add documents</Button>
      </header>
      <nav className="series-detail-tabs" role="tablist" aria-label="Series workspace">
        <button id="series-tab-coverage" type="button" role="tab" aria-selected={activeTab === 'coverage'} aria-controls="series-panel-coverage"
          onClick={() => setActiveTab('coverage')}>Coverage</button>
        <button id="series-tab-documents" type="button" role="tab" aria-selected={activeTab === 'documents'} aria-controls="series-panel-documents"
          onClick={() => setActiveTab('documents')}>Series documents</button>
        <button id="series-tab-add" type="button" role="tab" aria-selected={activeTab === 'add'} aria-controls="series-panel-add"
          onClick={() => setActiveTab('add')}>Add from {correspondentName || 'correspondent'}</button>
        <button id="series-tab-settings" type="button" role="tab" aria-selected={activeTab === 'settings'} aria-controls="series-panel-settings"
          onClick={() => setActiveTab('settings')}>Schedule &amp; settings</button>
      </nav>
      {activeTab === 'coverage' ? <div id="series-panel-coverage" role="tabpanel" aria-labelledby="series-tab-coverage">
      <section className="series-review-prompts" aria-label="Series review actions">
        <div role="group" aria-label="Members needing period review" className={`series-review-prompt--${memberPromptHealth}`}>
          <strong>Period review</strong>
          <a href="#members-period-review" onClick={focusReviewSection}>{assignmentError || assignments === null ? 'Review members' : `Review ${membersNeedingPeriodReview.length} member${membersNeedingPeriodReview.length === 1 ? '' : 's'}${unknownAssignmentIds.length ? ` · ${unknownAssignmentIds.length} assignment${unknownAssignmentIds.length === 1 ? '' : 's'} unknown` : ''}`}</a>
        </div>
        <div role="group" aria-label="Document titles" className={`series-review-prompt--${titlePromptHealth}`}>
          <strong>Title review</strong>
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
                      const targetOffset = periodWindowOffset(firstMissingPeriod.due_start);
                      setPeriodFilter('missing');
                      setPendingMissingJump({ periodId: firstMissingPeriod.id, windowOffset: targetOffset });
                      setWindowOffset(targetOffset);
                    }}>{missingSummary.length} missing</Button> : null}
                  </> : <span>No missing periods in the last three years.</span>}
        </div>
        {titleReview && (!series.schedule || series.schedule.status !== 'confirmed' || series.schedule.expectation_mode === 'not_expected' || !series.schedule.title_convention) &&
          <p role="alert">This title convention is no longer available. Refresh Needs Review.</p>}
        {series.migration_review_required ? <section id="series-migration-review" className="series-migration-review" aria-label="Migration review" tabIndex={-1}>
          <h2>Review the migrated series</h2>
          <p>Existing membership and period assignments are preserved. Completing this review removes only the monitoring hold; it does not change documents or period matches.</p>
          <p>The server does not provide legacy-source provenance. The following records have verifiable review signals:</p>
          {series.overlapping_document_ids?.length ? <div>
            <strong>Verified legacy period overlaps</strong>
            <ul>{series.overlapping_document_ids.map((id) => <li key={id}>
              <button type="button" className="coverage-text-link" onClick={() => {
                setActiveTab('documents');
                selectMemberIds([...selectedMembers, id]);
              }}>Review document #{id} in Series documents</button>
            </li>)}</ul>
          </div> : null}
          {membersNeedingPeriodReview.length ? <div><strong>Members needing period review</strong>
            <ul>{membersNeedingPeriodReview.map((assignment) => <li key={assignment.document_id}>
              <a href="#members-period-review" onClick={focusReviewSection}>Review document #{assignment.document_id}</a>
            </li>)}</ul>
          </div> : null}
          {unknownAssignmentIds.length ? <div><strong>Assignment state unavailable</strong>
            <ul>{unknownAssignmentIds.map((id) => <li key={id}><a href="#members-period-review" onClick={focusReviewSection}>Review document #{id}</a></li>)}</ul>
          </div> : null}
          {!series.overlapping_document_ids?.length && !membersNeedingPeriodReview.length && !unknownAssignmentIds.length
            ? <p>No specific blocking member IDs were returned.</p> : null}
          {migrationError ? <p role="alert">{migrationError}</p> : null}
          <Button variant="primary" disabled={migrationBusy} onClick={() => void completeMigrationReview()}>
            {migrationBusy ? 'Saving review…' : 'Mark migration review complete'}
          </Button>
        </section> : null}
        {!series.schedule ? <p>No schedule configured; schedules are optional.</p> : null}
        {!titleSchedules.length ? <p>No confirmed title convention. Configure one in Series settings.</p> : null}
      </section>
      <section className="series-coverage-periods" aria-label="Series coverage periods">
        <h2>Coverage timeline</h2>
        <p>Review periods or select documents to manage series membership.</p>
        <div className="series-document-entrypoints">
          <Link to={`/document-views?series=${encodeURIComponent(series.id)}`}>Open this series in Documents</Link>
          <Button size="sm" onClick={() => setActiveTab('add')}>Add documents to this series</Button>
        </div>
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
                    <Link className="coverage-text-link" to={{ search: `?${periodLinkSearch(key, dueStart)}` }} onClick={() => {
                      setPeriodFilter('multiple');
                      if (linkedPeriod === key && linkedPeriodDate === (dueStart ?? null) && !linkedPeriodWindow) setPeriodLinkRevision((value) => value + 1);
                    }}>{key} · {ids.size} documents</Link>
                  </li>;
                })}</ul>}
        </details>
        {!comparisonIndexOpen && linkedPeriod && comparisonIndexError ? <p role="alert">{comparisonIndexError} <Button size="sm" onClick={() => setComparisonIndexRevision((value) => value + 1)}>Retry comparison evidence</Button></p> : null}
        {periodLinkLoading ? <p role="status">Opening period {linkedPeriod}…</p> : null}
        {periodLinkError ? <p role="alert">{periodLinkError} <Button size="sm" onClick={() => setPeriodLinkRevision((value) => value + 1)}>Retry period</Button></p> : null}
        <div className="series-timeline-shell">
          <header className="series-timeline-header">
            <div className="series-timeline-window series-timeline-window--earlier">
              <Button size="sm" onClick={() => movePeriodWindow(-1)}><ChevronLeft size={16} aria-hidden="true" /> Earlier periods</Button>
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
          {acquisitionSourceError ? <p role="alert">{acquisitionSourceError} <Button onClick={() => setAcquisitionSourceRevision((value) => value + 1)}>Retry acquisition method</Button></p> : null}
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
                          <strong aria-hidden="true">···</strong><span>{label}</span>
                        </button>
                      </li>;
                    }
                    const { period } = group;
                    const suggestedIds = dateSuggestions.filter((item) => item.month === period.period_key).map((item) => item.document.id);
                    const candidateCount = periodReviewDocumentIds(period, dateSuggestions).size;
                    const reviewSummary = candidateCount > 1 ? `${candidateCount} documents · review`
                      : period.pending_document_id != null ? `${period.fulfilled_document_id != null ? '1 current · ' : ''}1 potential`
                        : periodNeedsReview(period) ? 'Needs review' : suggestedIds.length ? 'Possible match · review' : null;
                    const month = periodMonth(period.period_key);
                    return <li key={period.id}>
                      <button type="button" className={`series-timeline-marker ${period.state}`}
                        aria-label={`${period.period_key}, ${periodStatusLabel(period, series.migration_review_required === true, acquisitionSource)}${reviewSummary ? `, ${reviewSummary}` : ''}`}
                        aria-pressed={selectedPeriodId === period.id}
                        onClick={() => {
                          setSelectedPeriodId(period.id);
                          openPeriodLink(period.period_key, period.due_start, windowStart);
                          const row = document.getElementById(`series-period-${encodeURIComponent(period.id)}`);
                          row?.focus();
                          row?.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
                        }}>
                        <strong>{month}</strong><span>{periodStatusLabel(period, series.migration_review_required === true, acquisitionSource)}</span>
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
                              checked={selected.includes(id)} onChange={() => toggleSelected(id)} /> : null}
                            {sourceDocument ? <button type="button" className="series-period-thumb" aria-label={`Preview ${title}`}
                              onClick={() => setPreview(sourceDocument)}>
                              <img src={endpoints.statements.documentThumb(String(id))} alt="" loading="lazy" />
                            </button> : documentsLoading ? <DocumentThumbnailPlaceholder /> : null}
                            <div><DocumentTitle document={sourceDocument} id={id} loading={documentsLoading} failed={documentsError !== null} /><small>{role ? `${role} · ` : ''}#{id}</small>
                              {sourceDocument ? <><DocumentDateEvidence document={sourceDocument} period={period} />
                                {sourceDocument.document_amount != null ? <small><SourceDocumentAmount document={sourceDocument} /></small> : null}
                                <DocumentComparisonSignals document={sourceDocument} baseline={baseline} />
                                <DocumentTags document={sourceDocument} tags={catalogTags} /></> : null}</div>
                            <div className="series-document-actions">{documentActions(id, title)}</div>
                          </article>;
                        })}
                        {period.pending_document_id != null ? <article className="series-period-evidence">
                          {potentialDocument ? <button type="button" className="series-period-thumb" aria-label={`Preview ${potentialDocument.title}`}
                            onClick={() => setPreview(potentialDocument)}>
                            <img src={endpoints.statements.documentThumb(String(potentialId))} alt="" loading="lazy" />
                          </button> : documentsLoading ? <DocumentThumbnailPlaceholder /> : null}
                          {potentialId != null && series.document_ids.includes(potentialId) ? <input type="checkbox" aria-label={`Select ${potentialDocument?.title ?? `document ${potentialId}`}, document ${potentialId}`}
                            checked={selected.includes(potentialId)} onChange={() => toggleSelected(potentialId)} /> : null}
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
                            checked={selected.includes(document.id)} onChange={() => toggleSelected(document.id)} />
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
                <div className="series-timeline-legend">Membership and policy are separate. A series member does not automatically fulfill a period.</div>
              </>}
        </div>
      </section>
      <section id="members-period-review" tabIndex={-1} className="series-member-review" aria-labelledby="members-period-review-heading">
        <h2 id="members-period-review-heading">Members needing period review</h2>
        <p>Only confirmed members of this series are listed. Suggestions are not assignments; check the covered dates before confirming.</p>
        {series.migration_review_required ? <p>Period matching is paused until migration review is complete.{' '}
          <a href="#series-migration-review" onClick={(event) => focusReviewSection(event, 'series-migration-review')}>Review migrated series</a>
        </p> : !canReviewPeriod ? <p>To choose periods for these documents, confirm an active monitoring schedule in{' '}
          <Button size="sm" onClick={() => setActiveTab('settings')}>Schedule &amp; settings</Button>.
        </p> : <p>Choose <strong>Assign period</strong> beside a member to pick and confirm its period. Adding a document alone does not assign it.</p>}
        {membersNeedingPeriodReview.length ? <label className="series-review-search">Find a member needing review
          <input type="search" value={reviewSearch} onChange={(event) => { setReviewSearch(event.target.value); setReviewLimit(20); }}
            placeholder="Search title, date, period, type, tag, or document ID" />
        </label> : null}
        {assignmentError ? <p role="alert">Assignment history is unavailable: {assignmentError} <Button onClick={() => setPeriodRevision((value) => value + 1)}>Retry assignment history</Button></p>
          : assignments === null ? <LoadingSkeleton label="Loading complete assignment history…" rows={3} />
            : <>
              {unknownAssignmentIds.length ? <p role="alert">Assignment status is unknown for {unknownAssignmentIds.length} member{unknownAssignmentIds.length === 1 ? '' : 's'}. Refresh the series before relying on this list.</p> : null}
              {!membersNeedingPeriodReview.length && !unknownAssignmentIds.length ? <p>No members currently need period review.</p> : null}
              {membersNeedingPeriodReview.length && !reviewMatches.length ? <p>No members match this search.</p> : null}
              {reviewMatches.slice(0, reviewLimit).map((assignment) => {
                const document = detailDocuments.find((item) => item.id === assignment.document_id);
                const suggestion = dateSuggestions.find((item) => item.document.id === assignment.document_id);
                const possibleOverlapIds = suggestion && series.kind === 'statement' && series.schedule?.cadence?.frequency === 'monthly' ? Array.from(new Set([
                  ...dateSuggestions.filter((item) => item.document.id !== assignment.document_id && item.month === suggestion.month).map((item) => item.document.id),
                  ...(assignments ?? []).filter((item) => item.document_id !== assignment.document_id
                    && item.confirmed.some((match) => match.schedule_status === 'confirmed' && match.period_key === suggestion.month)).map((item) => item.document_id),
                ])) : [];
                const proposed = assignment.pending.find((item) => item.schedule_status === 'confirmed')
                  ?? assignment.candidates.find((item) => item.occurrence_id && item.schedule_status === 'confirmed')
                  ?? assignment.confirmed.find((item) => item.review_required && item.occurrence_id && item.schedule_status === 'confirmed');
                return <article className="series-review-member" key={assignment.document_id}>
                  <div>
                    {document ? <SourceDocumentList documents={[document]} selected={selected} onToggle={toggleSelected} onPreview={setPreview}
                      renderTags={(item) => <DocumentTags document={item} tags={catalogTags} />} />
                      : <label><input type="checkbox" checked={selected.includes(assignment.document_id)}
                        onChange={() => toggleSelected(assignment.document_id)} /> Select document #{assignment.document_id}</label>}
                    {!document && !documentsLoading ? <p>Document details are unavailable in this source.</p> : null}
                    {!assignment.confirmed.length ? <p>No confirmed period assignment{hasActivePolicy ? '.' : ' (a schedule is optional).'}</p> : null}
                    {assignment.legacy_period ? <p>Legacy period hint: {assignment.legacy_period.period_key}; not confirmation.</p> : null}
                    {suggestion ? <p>Possible {suggestion.month} period based on {suggestion.source === 'covered dates' ? 'covered dates' : 'the document date'}; not assigned.
                      {suggestion.source === 'document date' && series.kind === 'statement' && document?.created?.slice(8, 10) === '01'
                        && series.schedule?.cadence?.frequency === 'monthly' ? ' A statement dated on the 1st may cover the prior month.' : null}</p> : null}
                    {suggestion?.source === 'document date' && coveredEvidence[assignment.document_id]?.stale === false
                      && coveredEvidence[assignment.document_id]?.status === 'conclusive'
                      ? <p>Covered dates are available, but the series settings do not determine a period from them. Review the evidence.</p> : null}
                    {possibleOverlapIds.length ? <p>Other documents may match this period: {possibleOverlapIds.map((id) => `#${id}`).join(', ')}. Review for possible overlap; this is not a duplicate finding.</p> : null}
                    {assignment.candidates.map((item, index) => <p key={`candidate:${item.period_key}:${index}`}>
                      Unconfirmed association: {item.period_key} (schedule: {humanize(item.schedule_status)}).
                    </p>)}
                    {assignment.pending.map((item, index) => <p key={`pending:${item.period_key}:${index}`}>
                      Potential match: {item.period_key} (schedule: {humanize(item.schedule_status)}); not confirmed.
                    </p>)}
                    {assignment.confirmed.filter((item) => item.review_required).map((item, index) => <p key={`confirmed:${item.period_key}:${index}`}>
                      Confirmation for {item.period_key} needs evidence review (schedule: {humanize(item.schedule_status)}).
                      {item.schedule_status !== 'confirmed' ? ' This schedule is not active; review its settings before making a change.' : null}
                      {item.schedule_status !== 'confirmed' && item.occurrence_id
                        ? <> <Link to={`/coverage?occurrence=${encodeURIComponent(item.occurrence_id)}`}>Open historical Coverage record</Link></> : null}
                    </p>)}
                  </div>
                  {document && canReviewPeriod && (proposed || !assignment.confirmed.length) ? <Button size="sm"
                    aria-label={`${proposed ? 'Review proposal' : 'Assign period'} for ${document.title}, document ${document.id}`} onClick={() => setReviewDocument({
                    document, period: proposed?.occurrence_id ? { id: proposed.occurrence_id, key: proposed.period_key } : undefined,
                  })}>{proposed ? 'Review proposal' : 'Assign period'}</Button> : null}
                </article>;
              })}
              {reviewMatches.length > reviewLimit ? <Button onClick={() => setReviewLimit((value) => value + 20)}>
                Show more members ({Math.min(reviewLimit, reviewMatches.length)} of {reviewMatches.length} shown)
              </Button> : null}
              {unknownAssignmentIds.map((id) => <label key={id}><input type="checkbox" checked={selected.includes(id)}
                onChange={() => toggleSelected(id)} /> Select {detailDocuments.find((document) => document.id === id)?.title ?? `document #${id}`} · assignment unknown</label>)}
            </>}
      </section>
      {membersWithoutPeriod.length ? <section className="series-member-review" aria-label="Members without current schedule assignments">
        <h2>Members without current schedule assignments</h2>
        <p>These members have no current schedule assignment; historical matches may still exist. A schedule is optional.</p>
        {membersWithoutPeriod.map((assignment) => {
          const document = detailDocuments.find((item) => item.id === assignment.document_id);
          return document ? <SourceDocumentList key={document.id} documents={[document]} selected={selected}
            onToggle={toggleSelected} onPreview={setPreview} renderTags={(item) => <DocumentTags document={item} tags={catalogTags} />} />
            : <label key={assignment.document_id}><input type="checkbox" checked={selected.includes(assignment.document_id)}
              onChange={() => toggleSelected(assignment.document_id)} /> Select document #{assignment.document_id}</label>;
        })}
      </section> : null}
      </div> : activeTab === 'documents' ? <section id="series-panel-documents" role="tabpanel" aria-labelledby="series-tab-documents">
        {coveredEvidenceError ? <p role="alert">Saved covered-date evidence could not be loaded: {coveredEvidenceError}
          <Button size="sm" onClick={() => setCoveredDateStatusRevision((value) => value + 1)}>Retry saved evidence</Button></p> : null}
        {seriesBrowseError ? <p role="alert">Series documents could not be loaded: {seriesBrowseError}
          <Button size="sm" onClick={() => { void load(); setSeriesBrowseRevision((value) => value + 1); }}>Retry series documents</Button></p> : null}
        {seriesMetadataUnavailable ? <p role="status" className="series-document-browser-error">
          {seriesMetadataError ?? 'Paperless metadata is temporarily unavailable. Stored member IDs are shown, but individual document availability is unknown; this does not mean the documents were deleted.'}
          <Button size="sm" onClick={() => setSeriesBrowseRevision((value) => value + 1)}>Retry metadata</Button>
        </p> : null}
        {documentsError ? <p role="alert">Document details could not be loaded: {documentsError} <Button size="sm" onClick={() => void load()}>Retry document details</Button></p> : null}
        <DocumentBrowser contextual={{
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
          titleReviewState: titleIndicatorError ? 'error' : titleIndicatorsLoaded ? 'ready' : 'loading',
          coveredEvidence, coveredDateStatus, coveredDateStatusError,
          rescanError,
          onRetryCoveredDateStatus: () => setCoveredDateStatusRevision((value) => value + 1),
          onRescanCoveredDates: () => void rescanCoveredDates(),
          onRescanDocument: (id) => void rescanCoveredDates([id]),
          rescanDisabled: rescanBusy || !selectedMembers.length || selectedMembers.length > 50,
          selectedIds: selectedMembers, onSelectionChange: selectMemberIds, onPreview: setPreview,
          onAssignPeriod: (document, assignment) => {
            const proposed = assignment?.pending[0] ?? assignment?.candidates[0];
            setReviewDocument({ document, period: proposed?.occurrence_id ? { id: proposed.occurrence_id, key: proposed.period_key } : undefined });
          },
          onReviewTitle: () => setTitleDialogOpen(true), selectionActions: memberSelectionActions,
        }} />
      </section> : activeTab === 'add' ? <section id="series-panel-add" role="tabpanel" aria-labelledby="series-tab-add">
        {documentsError ? <p role="alert">Correspondent documents could not be loaded: {documentsError} <Button size="sm" onClick={() => void load()}>Retry document details</Button></p> : null}
        <DocumentBrowser contextual={{
          mode: 'add', series, allSeries, correspondentName, documents,
          selectedIds: adding, onSelectionChange: setAdding, onPreview: setPreview,
          onAddSelected: () => void addDocuments(), adding: busy,
        }} />
        {offerTitleReview && titleSchedules.length ? <p role="status">
          <button type="button" className="coverage-text-link" onClick={() => { setActiveTab('coverage'); setTitleDialogOpen(true); }}>Review titles in this series</button>
        </p> : null}
      </section> : null}
      {settingsVisited ? <section id="series-panel-settings" role="tabpanel" aria-labelledby="series-tab-settings" className="series-embedded-settings"
        hidden={activeTab !== 'settings'}>
        <Link to={`/coverage/series/${encodeURIComponent(series.id)}/settings`}>Open standalone settings</Link>
        <SeriesSettingsPanel seriesId={series.id} embedded onSeriesChanged={updateSavedSeries} />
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
        quarterlyDateSuggestion={series.schedule?.cadence?.frequency === 'quarterly' && !!series.schedule.cadence.anchor && !series.schedule.calendar_rule && !series.schedule_review_required}
        priorMonthOnFirst={series.kind === 'statement' && series.schedule?.cadence?.frequency === 'monthly'}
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
        onRemoveDocument={(id) => removeMissingDocument(id, comparison.periodKey)}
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
