import { Fragment, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import * as Popover from '@radix-ui/react-popover';
import { ChevronDown, ChevronLeft, ChevronRight, Columns2, ExternalLink, FileText, Grid2X2, List, X } from 'lucide-react';
import { TagList } from './tags/TagPill';
import TagSelect from './tags/TagSelect';
import { ApiError, endpoints, type BulkCustomField, type PaperlessBulkEdit } from '../lib/api';
import { operations } from '../lib/operations';
import { ACCOUNT_IDENTIFIER_CLASSES, type AccountIdentifierClass } from '../lib/accountIdentifier';
import { BrowseDocument } from '../pages/BrowseDocumentDetail';
import { DEFAULT_SERIES_DOCUMENT_QUERY, formatDate, matchesSeriesDocumentAssignmentFilter, seriesDocumentAssignmentState, type DocumentSeries, type SeriesCoveredDateStatusItem, type SeriesDocumentAssignment, type SeriesDocumentBrowserQuery, type SourceDocument } from '../lib/documentSources';
import type { PeriodEvidence } from './PeriodEvidenceDetails';
import WorkspaceQueueControls from './document-workspace/WorkspaceQueueControls';
import DocumentComparisonDialog from './document-workspace/DocumentComparisonDialog';
import LoadingSkeleton from './LoadingSkeleton';
import BrowserPagination from './BrowserPagination';
import { formatDocumentCurrency } from '../lib/currency';
import { useCurrencySettings } from './CurrencySettings';
import { useOcrIndicators } from '../hooks/useOcrIndicators';
import { useDocumentRangeSelection } from '../hooks/useDocumentRangeSelection';
import { Button, Modal } from './ui';
import '../styles/document-browser.css';

type Named = { id: number; name: string };
type SavedView = Named & { show_on_dashboard?: boolean | null; show_in_sidebar?: boolean | null };
type Tag = Named & { colour?: string | null; color?: string | null };
type Catalog = { views: SavedView[]; correspondents: Named[]; document_types: Named[]; tags: Tag[]; paperless_browser_url?: string | null };
type Group = { id: string; name: string; view_ids: number[] };
export type SavedViewNavigationMetadata = {
  count: number | null;
  availability: 'ready' | 'unavailable' | 'unsupported';
  checked_at: string;
};
type SavedViewNavigationMetadataMap = Record<number, SavedViewNavigationMetadata>;
type Document = {
  id: number;
  title: string;
  created?: string;
  correspondent?: number | null;
  document_type?: number | null;
  tags?: number[];
  currency?: string | null;
  display_fields_configured?: boolean;
  display_fields?: Array<{ label: string; value: string | number | boolean }>;
  detail_fields_configured?: boolean;
  detail_fields?: Array<{ field_id?: number; label: string; value: string | number | boolean; group_id: string; group_name: string }>;
};
type Page = { results: Document[]; count: number; next_page: number | null; custom_fields_available?: boolean };
type SplitPage = Page & { pageNumber: number };
type ViewRefinements = { saved_view?: number; search?: string; correspondent?: number; document_type?: number; tag?: number; ordering?: string };
type ViewPreview = { source_id: number | null; revision: string | null; can_update: boolean | null; writes_enabled: boolean; filter_rules: Array<{ rule_type: number; value: string | null }>; sort_field: string; sort_reverse: boolean };
type ViewSaveState = { query: string; refinements: ViewRefinements; preview: ViewPreview };
type GroupBy = 'none' | 'month' | 'correspondent' | 'series' | 'obligation' | 'review_state';
type GroupValue = { key: string; label: string };
type DocumentGroup = { key: string; label: string; documents: Document[] };
type BulkMethod = PaperlessBulkEdit['method'];
type BatchCheckItem = { id: number; title: string; status: string; done: boolean; success: boolean };
const EMPTY_DOCUMENTS: Document[] = [];
const BULK_TASK_KEY = 'owl.document-browser.bulk-task';
const BULK_UNCONFIRMED_KEY = 'owl.document-browser.bulk-unconfirmed';
const PAPERLESS_OPERATION = 'paperless-bulk-edit';

function CompareSelectedDocuments({ ids, disabled = false, onDeleted }: {
  ids: number[]; disabled?: boolean; onDeleted?: (id: number) => void | Promise<void>;
}) {
  const [comparison, setComparison] = useState<number[] | null>(null);
  return <>
    <Button size="sm" disabled={disabled || ids.length < 2}
      onClick={() => setComparison([...ids])}>Compare selected</Button>
    {comparison && comparison.length >= 2 ? <DocumentComparisonDialog
      documentId={comparison[0]} otherId={comparison[1]} candidates={comparison}
      currentLabel="First selected" onDeleted={onDeleted} onClose={() => setComparison(null)} /> : null}
  </>;
}

export type ContextualDocumentBrowserMode = 'members' | 'add';

export interface ContextualDocumentBrowserProps {
  mode: ContextualDocumentBrowserMode;
  series: DocumentSeries;
  allSeries: DocumentSeries[];
  correspondentName?: string;
  documents: SourceDocument[];
  memberDetailsState?: 'loading' | 'ready' | 'error';
  memberUnavailableIds?: ReadonlySet<number>;
  assignments?: SeriesDocumentAssignment[];
  titleFindings?: ReadonlySet<number>;
  titleReviewState?: 'loading' | 'ready' | 'error';
  coveredEvidence?: Record<number, PeriodEvidence | null>;
  coveredDateStatus?: Record<number, SeriesCoveredDateStatusItem>;
  coveredDateStatusError?: string | null;
  onRescanCoveredDates?: () => void;
  onRescanDocument?: (documentId: number) => void;
  onRetryCoveredDateStatus?: () => void;
  rescanError?: string | null;
  rescanDisabled?: boolean;
  selectedIds: number[];
  onSelectionChange: (ids: number[]) => void;
  onPreview: (document: SourceDocument) => void;
  onAssignPeriod?: (document: SourceDocument, assignment?: SeriesDocumentAssignment) => void;
  onReviewTitle?: (document: SourceDocument) => void;
  renderAssignmentDetails?: (document: SourceDocument | undefined, assignment: SeriesDocumentAssignment | undefined) => ReactNode;
  onAddSelected?: () => void;
  onDocumentDeleted?: (id: number) => void | Promise<void>;
  adding?: boolean;
  selectionActions?: ReactNode;
  pagination?: {
    query: SeriesDocumentBrowserQuery;
    ids: number[];
    count: number;
    loading: boolean;
    onChange: (query: SeriesDocumentBrowserQuery) => void;
  };
}

export interface DocumentBrowserProps {
  viewMetadata?: SavedViewNavigationMetadataMap;
  contextual?: ContextualDocumentBrowserProps;
}

type ContextualRow = {
  id: number;
  title: string;
  document?: SourceDocument;
  owner?: DocumentSeries;
  assignment?: SeriesDocumentAssignment;
};

function coveredDateState(evidence?: PeriodEvidence | null, status?: SeriesCoveredDateStatusItem, statusError?: string | null) {
  if (status?.state === 'pending') return 'Analysis pending';
  if (status?.state === 'failed') return status.last_error ? `Analysis failed · ${status.last_error}` : 'Analysis failed';
  if (statusError) return 'Status unavailable';
  if (status?.state === 'complete' && !evidence) return 'Evidence unavailable';
  if (!evidence) return 'Not analyzed';
  if (evidence.stale) return 'Stale · re-scan';
  if (evidence.status === 'conclusive' && evidence.candidates.length) return 'Dates found';
  if (evidence.status === 'error') return 'Analysis failed';
  return 'Needs review';
}

function BrowserDocumentCard({ title, selected, disabled, onSelectionChange, thumbnail, children, className = '', selectOnRowClick = false }: {
  title: string; selected: boolean; disabled: boolean; onSelectionChange: (checked: boolean, event: MouseEvent) => void;
  thumbnail: ReactNode; children: ReactNode; className?: string; selectOnRowClick?: boolean;
}) {
  return <article className={`browser-document ${className}${selectOnRowClick ? ' browser-document-selectable' : ''}${selectOnRowClick && selected ? ' browser-document-selected' : ''}`}
    onClick={selectOnRowClick ? (event) => {
      const target = event.target;
      if (disabled || !(target instanceof Element) || target.closest('button, a, input, select, textarea, label, [role="button"], [contenteditable="true"], [tabindex]')) return;
      const checkbox = event.currentTarget.querySelector('input[type="checkbox"]');
      if (!checkbox || checkbox.matches(':disabled')) return;
      onSelectionChange(!selected, event.nativeEvent);
    } : undefined}>
    <label className="browser-document-select"><input type="checkbox" aria-label={`Select ${title}`}
      checked={selected} disabled={disabled} onChange={(event) => onSelectionChange(event.target.checked, event.nativeEvent as MouseEvent)} /></label>
    {thumbnail}
    <div className="browser-document-body">{children}</div>
  </article>;
}

function BrowserLayoutControls({ layout, onChange, showSplit = false }: {
  layout: 'grid' | 'list' | 'split'; onChange: (value: 'grid' | 'list' | 'split') => void; showSplit?: boolean;
}) {
  return <div className="browser-layout-selector" role="group" aria-label="Document layout">
    <button type="button" aria-label="Grid view" title="Grid view" aria-pressed={layout === 'grid'} onClick={() => onChange('grid')}><Grid2X2 size={16} aria-hidden="true" /></button>
    <button type="button" aria-label="List view" title="List view" aria-pressed={layout === 'list'} onClick={() => onChange('list')}><List size={16} aria-hidden="true" /></button>
    {showSplit ? <button type="button" aria-label="Split view" title="Split view" aria-pressed={layout === 'split'} onClick={() => onChange('split')}><Columns2 size={16} aria-hidden="true" /></button> : null}
  </div>;
}

export function SeriesDocumentBrowser({
  mode, series, allSeries, correspondentName, documents, memberDetailsState = 'ready', memberUnavailableIds = new Set(),
  assignments = [], titleFindings = new Set(), titleReviewState = 'loading',
  coveredEvidence = {}, coveredDateStatus = {}, coveredDateStatusError, onRescanCoveredDates, onRescanDocument,
  onRetryCoveredDateStatus, rescanError, rescanDisabled = true,
  selectedIds, onSelectionChange, onPreview, onAssignPeriod, onReviewTitle, renderAssignmentDetails, onAddSelected,
  adding = false, selectionActions, pagination, onDocumentDeleted,
}: ContextualDocumentBrowserProps) {
  const [localPageQuery, setLocalPageQuery] = useState(DEFAULT_SERIES_DOCUMENT_QUERY);
  const pageQuery = pagination?.query ?? localPageQuery;
  const { query, sort, pageSize, pageNumber, periodFilter, titleFilter, availabilityFilter, layout = 'list' } = pageQuery;
  const updatePageQuery = <K extends keyof SeriesDocumentBrowserQuery>(
    key: K, value: SeriesDocumentBrowserQuery[K] | ((current: SeriesDocumentBrowserQuery[K]) => SeriesDocumentBrowserQuery[K]),
    resetPage = true,
  ) => {
    const nextValue = typeof value === 'function' ? value(pageQuery[key]) : value;
    if (nextValue === pageQuery[key]) return;
    const next = { ...pageQuery, [key]: nextValue, ...(resetPage ? { pageNumber: 1 } : {}) };
    if (pagination) pagination.onChange(next);
    else setLocalPageQuery(next);
  };
  const setQuery = (value: string) => updatePageQuery('query', value);
  const setSort = (value: SeriesDocumentBrowserQuery['sort']) => updatePageQuery('sort', value);
  const setPageSize = (value: number) => updatePageQuery('pageSize', value);
  const setPageNumber = (value: number | ((current: number) => number)) => updatePageQuery('pageNumber', value, false);
  const setPeriodFilter = (value: string) => updatePageQuery('periodFilter', value);
  const setTitleFilter = (value: string) => updatePageQuery('titleFilter', value);
  const setAvailabilityFilter = (value: string) => updatePageQuery('availabilityFilter', value);
  const [typeFilter, setTypeFilter] = useState('');
  const [tagFilter, setTagFilter] = useState('');
  const [accountFilter, setAccountFilter] = useState('');
  const [createdAfter, setCreatedAfter] = useState('');
  const [createdBefore, setCreatedBefore] = useState('');
  const [showAssigned, setShowAssigned] = useState(false);
  const assignmentById = useMemo(() => new Map(assignments.map((item) => [item.document_id, item])), [assignments]);
  const documentsById = useMemo(() => new Map(documents.map((item) => [item.id, item])), [documents]);
  const ownerById = useMemo(() => {
    const owners = new Map<number, DocumentSeries>();
    allSeries.forEach((item) => item.document_ids.forEach((id) => owners.set(id, item)));
    return owners;
  }, [allSeries]);
  const accountOptions = useMemo(() => [...new Set(documents.map((item) => item.account_identifier_display?.trim()).filter((item): item is string => Boolean(item)))]
    .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base', numeric: true })), [documents]);
  const typeOptions = useMemo(() => [...new Set(documents.map((item) => item.document_type?.trim()).filter((item): item is string => Boolean(item)))]
    .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' })), [documents]);
  const tagOptions = useMemo(() => [...new Set(documents.flatMap((item) => item.tags))]
    .sort((left, right) => left.localeCompare(right, undefined, { sensitivity: 'base' })), [documents]);
  useEffect(() => {
    if (mode !== 'members') return;
    const next = {
      ...pageQuery,
      titleFilter: titleReviewState === 'error' ? 'all' : pageQuery.titleFilter,
      availabilityFilter: memberDetailsState === 'error' ? 'all' : pageQuery.availabilityFilter,
    };
    if (next.titleFilter === pageQuery.titleFilter && next.availabilityFilter === pageQuery.availabilityFilter) return;
    next.pageNumber = 1;
    if (pagination) pagination.onChange(next);
    else setLocalPageQuery(next);
  }, [mode, titleReviewState, memberDetailsState, pageQuery, pagination]);
  const memberIds = pagination?.ids ?? series.document_ids;
  const memberRows = useMemo<ContextualRow[]>(() => memberIds.map((id) => {
    const document = documentsById.get(id);
    const availability = memberUnavailableIds.has(id) ? 'unavailable' : memberDetailsState === 'ready' ? 'not found' : 'details unavailable';
    return { id, title: document?.title ?? `Document #${id} · ${availability}`, document, assignment: assignmentById.get(id) };
  }), [memberIds, documentsById, assignmentById, memberDetailsState, memberUnavailableIds]);
  const candidateRows = useMemo<ContextualRow[]>(() => documents.flatMap((document) => {
    const owner = ownerById.get(document.id);
    if (owner?.id === series.id) return [];
    return [{ id: document.id, title: document.title, document, owner }];
  }), [documents, ownerById, series.id]);
  const dateRangeInvalid = Boolean(createdAfter && createdBefore && createdAfter > createdBefore);
  const baseRows = mode === 'members' ? memberRows : candidateRows;
  const matchedRows = useMemo(() => {
    if (pagination) return baseRows;
    const search = query.trim().toLocaleLowerCase();
    return baseRows.filter((row) => {
      const document = row.document;
      const ownerIsHidden = mode === 'add' && row.owner && !showAssigned;
      if (ownerIsHidden || dateRangeInvalid) return false;
      if (mode === 'members') {
        if (!matchesSeriesDocumentAssignmentFilter(row.assignment, periodFilter, series.schedule?.status === 'confirmed')) return false;
        if (titleFilter === 'review' && titleReviewState === 'ready' && !titleFindings.has(row.id)) return false;
        if (titleFilter === 'clear' && titleReviewState === 'ready' && (!document || titleFindings.has(row.id))) return false;
        if (memberDetailsState === 'ready' && availabilityFilter === 'available' && !document) return false;
        if (memberDetailsState === 'ready' && availabilityFilter === 'unavailable' && !memberUnavailableIds.has(row.id)) return false;
      } else {
        if (typeFilter && document?.document_type !== typeFilter) return false;
        if (tagFilter && !document?.tags.includes(tagFilter)) return false;
        if (accountFilter === '__unknown__' && document?.account_identifier_display?.trim()) return false;
        if (accountFilter && accountFilter !== '__unknown__' && document?.account_identifier_display !== accountFilter) return false;
        const date = document?.created?.slice(0, 10) ?? '';
        if (createdAfter && (!date || date < createdAfter)) return false;
        if (createdBefore && (!date || date > createdBefore)) return false;
      }
      const text = [
        row.title, row.id, document?.created, document?.document_type, document?.account_identifier_display,
        document?.document_amount, document?.document_currency, ...(document?.tags ?? []), row.owner?.name,
      ].filter(Boolean).join(' ').toLocaleLowerCase();
      return !search || text.includes(search);
    }).sort((left, right) => {
      if (sort === 'title') return left.title.localeCompare(right.title, undefined, { sensitivity: 'base', numeric: true });
      if (sort === 'id') return left.id - right.id;
      const leftDate = left.document?.created ?? '';
      const rightDate = right.document?.created ?? '';
      return sort === 'oldest' ? leftDate.localeCompare(rightDate) || left.id - right.id
        : rightDate.localeCompare(leftDate) || right.id - left.id;
    });
  }, [baseRows, mode, query, periodFilter, titleFilter, titleReviewState, titleFindings, availabilityFilter,
    typeFilter, tagFilter, accountFilter, createdAfter, createdBefore, dateRangeInvalid, showAssigned, sort,
    memberDetailsState, memberUnavailableIds, pagination, series.schedule?.status]);
  const matchingCount = pagination?.count ?? matchedRows.length;
  const totalPages = Math.ceil(matchingCount / pageSize);
  const boundedPage = Math.max(1, Math.min(pageNumber, Math.max(1, totalPages)));
  useEffect(() => {
    if (pagination?.loading || boundedPage === pageNumber) return;
    const next = { ...pageQuery, pageNumber: boundedPage };
    if (pagination) pagination.onChange(next);
    else setLocalPageQuery(next);
  }, [boundedPage, pageNumber, pageQuery, pagination]);
  const pageRows = pagination ? matchedRows : matchedRows.slice((pageNumber - 1) * pageSize, pageNumber * pageSize);
  const selectedSet = useMemo(() => new Set(selectedIds), [selectedIds]);
  const selectRange = useDocumentRangeSelection<number>();
  // Moving is only possible between series of the same source.
  const canSelect = (row: ContextualRow) => mode === 'members' || !row.owner
    || row.owner.source_correspondent_id === series.source_correspondent_id;
  const selectedCandidates = mode === 'add' ? candidateRows.filter((row) => selectedSet.has(row.id) && canSelect(row)) : [];
  const moveCount = selectedCandidates.filter((row) => row.owner).length;
  const addCount = selectedCandidates.length - moveCount;
  const addLabel = !moveCount ? `Add ${selectedIds.length || ''} selected`
    : addCount ? `Add ${addCount} and move ${moveCount} selected` : `Move ${moveCount} selected here`;
  const visibleSelectable = pageRows.filter(canSelect).map((row) => row.id);
  const allVisibleSelected = visibleSelectable.length > 0 && visibleSelectable.every((id) => selectedSet.has(id));
  const matchedIds = new Set(matchedRows.map((row) => row.id));
  const selectedOutsideFilter = selectedIds.filter((id) => !matchedIds.has(id)).length;
  const setSelected = (id: number, checked: boolean, event: { shiftKey: boolean }) => {
    onSelectionChange([...selectRange(id, checked, event, visibleSelectable, selectedSet)]);
  };
  const selectPage = () => {
    const next = new Set(selectedIds);
    visibleSelectable.forEach((id) => allVisibleSelected ? next.delete(id) : next.add(id));
    onSelectionChange([...next]);
  };
  const clearFilters = () => {
    const next = { ...pageQuery, query: '', periodFilter: 'all', titleFilter: 'all', availabilityFilter: 'all', pageNumber: 1 };
    if (pagination) pagination.onChange(next);
    else setLocalPageQuery(next);
    setTypeFilter('');
    setTagFilter('');
    setAccountFilter('');
    setCreatedAfter('');
    setCreatedBefore('');
  };
  const assignedElsewhereCount = mode === 'add' ? candidateRows.filter((row) => row.owner).length : 0;
  const showingStart = matchingCount ? (pageNumber - 1) * pageSize + 1 : 0;
  const showingEnd = Math.min(pageNumber * pageSize, matchingCount);

  return <section className="series-document-browser" aria-label={mode === 'members' ? 'Series documents' : 'Add documents from correspondent'}>
    <header className="series-document-browser-heading">
      <div><h2>{mode === 'members' ? 'Series documents' : `Add from ${correspondentName ?? 'this correspondent'}`}</h2>
        <p>{mode === 'members'
          ? 'Complete stored membership, including unavailable IDs. Paperless metadata can change while document pages are loading.'
          : `Choose documents from this correspondent to add to ${series.name}. Membership does not assign a period.`}</p>
      </div>
      {mode === 'add' ? <Button variant="primary" disabled={adding || !selectedCandidates.length}
        onClick={onAddSelected}>{adding ? 'Adding selected…' : addLabel}</Button> : null}
    </header>
    {mode === 'members' ? <div className="series-document-browser-filters">
      <label>Period review<select value={periodFilter} onChange={(event) => setPeriodFilter(event.target.value)}>
        <option value="all">All assignments</option><option value="review">Needs review</option><option value="confirmed">Confirmed assignment</option><option value="unassigned">No period assigned</option><option value="no_current">No current schedule assignment</option><option value="unknown">Assignment unavailable</option>
      </select></label>
      <label>Title review<select value={titleFilter} disabled={titleReviewState !== 'ready'} onChange={(event) => setTitleFilter(event.target.value)}>
        <option value="all">All title states</option><option value="review">Needs title review</option><option value="clear">No title finding</option>
      </select></label>
      <label>Availability<select value={availabilityFilter} disabled={memberDetailsState !== 'ready'} onChange={(event) => setAvailabilityFilter(event.target.value)}>
        <option value="all">All documents</option><option value="available">Available</option><option value="unavailable">Unavailable</option>
      </select></label>
    </div> : <div className="series-document-browser-filters series-document-browser-filters--add">
      <label className="series-document-browser-assigned"><input type="checkbox" checked={!showAssigned} onChange={(event) => { setShowAssigned(!event.target.checked); setPageNumber(1); }} />
        Hide documents assigned to other series{showAssigned && assignedElsewhereCount ? ` (${assignedElsewhereCount} shown)` : ''}
      </label>
      <label>Document type<select value={typeFilter} onChange={(event) => { setTypeFilter(event.target.value); setPageNumber(1); }}>
        <option value="">All types</option>{typeOptions.map((type) => <option key={type} value={type}>{type}</option>)}
      </select></label>
      <div className="series-document-browser-tag-filter">
        <span>Tag</span>
        <TagSelect ariaLabel="Tag" valueKey="name" only={tagOptions} value={tagFilter} emptyLabel="All tags"
          onChange={(tag) => { setTagFilter(tag); setPageNumber(1); }} />
      </div>
      <label>Account evidence<select value={accountFilter} onChange={(event) => { setAccountFilter(event.target.value); setPageNumber(1); }}>
        <option value="">All account evidence</option><option value="__unknown__">No account evidence</option>
        {accountOptions.map((account) => <option key={account} value={account}>{account}</option>)}
      </select></label>
      <label>Date from<input type="date" value={createdAfter} onChange={(event) => { setCreatedAfter(event.target.value); setPageNumber(1); }} /></label>
      <label>Date through<input type="date" value={createdBefore} onChange={(event) => { setCreatedBefore(event.target.value); setPageNumber(1); }} /></label>
    </div>}
    <div className="series-document-browser-toolbar">
      <label className="browser-label">{mode === 'members' ? 'Search series documents' : 'Search correspondent documents'}
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
          placeholder="Title, document ID, date, type, tag, account or amount" />
      </label>
      <label>Sort<select value={sort} onChange={(event) => setSort(event.target.value as typeof sort)}>
        <option value="newest">Date: newest</option><option value="oldest">Date: oldest</option><option value="title">Title: A–Z</option><option value="id">Document ID</option>
      </select></label>
      <label>Rows per page<select value={pageSize} onChange={(event) => setPageSize(Number(event.target.value))}>
        <option value={25}>25</option><option value={50}>50</option><option value={100}>100</option>
      </select></label>
      <Button size="sm" onClick={clearFilters}>Clear filters</Button>
      <BrowserLayoutControls layout={layout} onChange={(value) => { if (value !== 'split') updatePageQuery('layout', value, false); }} />
    </div>
    {dateRangeInvalid ? <p role="alert" className="series-document-browser-error">Start date must not be after the end date.</p> : null}
    <div className="series-document-browser-selection" aria-live="polite">
      <strong>{matchingCount.toLocaleString('en-US')} matching · {(pagination ? series.document_ids.length : baseRows.length).toLocaleString('en-US')} total</strong>
      <span>{selectedIds.length.toLocaleString('en-US')} selected{selectedOutsideFilter ? ` · ${selectedOutsideFilter} ${pagination ? 'on other pages or outside filters' : 'outside filters'}` : ''}</span>
      <Button size="sm" disabled={!visibleSelectable.length} onClick={selectPage}>{allVisibleSelected ? 'Clear this page' : 'Select this page'}</Button>
      <CompareSelectedDocuments ids={selectedIds} onDeleted={onDocumentDeleted} />
      {mode === 'members' && series.kind === 'statement' && onRescanCoveredDates
        ? <Button size="sm" disabled={rescanDisabled} onClick={onRescanCoveredDates}>Re-scan selected covered dates</Button> : null}
      {mode === 'members' ? selectionActions : <>
        <Button size="sm" disabled={!selectedIds.length} onClick={() => onSelectionChange([])}>Clear selection</Button>
      </>}
    </div>
    {mode === 'members' && titleReviewState === 'error' ? <p className="series-document-browser-error" role="alert">Title review status is unavailable. Retry title review to verify these documents.</p> : null}
    {mode === 'members' && selectedIds.length > 50 ? <p className="series-document-browser-error" role="alert">Manual covered-date analysis and re-scan are limited to 50 selected members at a time.</p> : null}
    {mode === 'members' && memberDetailsState === 'loading' ? <p role="status">Loading complete series membership and document availability…</p> : null}
    {mode === 'members' && memberDetailsState === 'error' ? <p className="series-document-browser-error" role="alert">Complete document availability could not be verified. Retry the series document list; unknown records are not marked unavailable.</p> : null}
    {mode === 'members' && coveredDateStatusError ? <p className="series-document-browser-error" role="alert">Covered-date status is unavailable. <Button size="sm" onClick={onRetryCoveredDateStatus}>Retry status</Button></p> : null}
    {mode === 'members' && rescanError ? <p className="series-document-browser-error" role="alert">{rescanError}</p> : null}
    <BrowserPagination pageNumber={pageNumber} totalPages={totalPages} onChange={setPageNumber} numbered top
      label={mode === 'members' ? 'Series document pages, top' : 'Add document pages, top'} />
    <div className={`browser-documents ${layout} series-document-browser-list${selectedIds.length ? ' has-selection' : ''}`} aria-live="polite">
      {pageRows.map((row) => {
        const document = row.document;
        const disabled = !canSelect(row);
        const assignment = row.assignment;
        const state = seriesDocumentAssignmentState(assignment, series.schedule?.status === 'confirmed');
        const titleState = titleReviewState === 'error' ? 'Review unavailable'
          : titleReviewState === 'loading' ? 'Checking title review'
            : titleFindings.has(row.id) ? 'Title review' : document ? 'Title clear' : 'Title status unknown';
        const evidence = coveredEvidence[row.id];
        const coveredStatus = coveredDateStatus[row.id];
        return <BrowserDocumentCard key={row.id} className="series-document-browser-row"
          title={row.title} selected={selectedSet.has(row.id)} disabled={disabled} selectOnRowClick={mode === 'add'}
          onSelectionChange={(checked, event) => setSelected(row.id, checked, event)}
          thumbnail={document ? <DocumentThumbnail document={document} onPreview={() => onPreview(document)}
            thumbnailUrl={endpoints.statements.documentThumb(String(row.id))} selectionCount={selectedIds.length} previewAlways={mode === 'add'}
            selected={selectedSet.has(row.id)} disabled={disabled} onToggle={(event) => setSelected(row.id, !selectedSet.has(row.id), event)} />
            : <span className="browser-thumbnail unavailable" aria-label={`Preview unavailable for document ${row.id}`}><FileText size={24} aria-hidden="true" /></span>}>
            <strong>{row.title}</strong>
            <div className="series-document-browser-meta">
              <span>#{row.id}</span><span>{document?.created ? formatDate(document.created) : 'Date unavailable'}</span>
              {document?.document_type ? <span>{document.document_type}</span> : null}
              {document?.document_amount ? <span>{document.document_amount} {document.document_currency ?? ''}</span> : null}
              {document?.account_identifier_display ? <span>Account evidence: {document.account_identifier_display} · advisory only</span> : null}
            </div>
            {document?.tags.length ? <TagList tags={document.tags} focusable className="browser-tags" /> : null}
            {mode === 'members' ? <div className="series-document-browser-status">
              <span className={`coverage-status ${state}`}>{state === 'unknown' ? 'Assignment unknown' : state === 'confirmed' ? 'Period assigned' : state === 'review' ? 'Period review' : 'No period assigned'}</span>
              <span className={`coverage-status ${titleFindings.has(row.id) ? 'due_soon' : 'neutral'}`}>{titleState}</span>
              <span className={`coverage-status ${document ? 'fulfilled' : memberUnavailableIds.has(row.id) ? 'unmonitored' : 'neutral'}`}>
                {document ? 'Available' : memberUnavailableIds.has(row.id) ? 'Unavailable' : 'Availability unknown'}
              </span>
              {series.kind === 'statement' ? <span className="series-document-browser-evidence" title={coveredStatus?.last_error ?? undefined}>
                Covered dates: {coveredDateState(evidence, coveredStatus, coveredDateStatusError)}
              </span> : null}
            </div> : row.owner ? <div className="series-document-browser-owner">
              Assigned to <Link to={`/coverage/series/${encodeURIComponent(row.owner.id)}`}>{row.owner.name}</Link> · {disabled ? 'cannot move here (different source)' : 'select to move here'}
            </div> : <small>Account evidence is advisory and does not establish identity.</small>}
            {mode === 'members' ? renderAssignmentDetails?.(document, assignment) : null}
          {mode === 'members' && document ? <div className="series-document-browser-actions">
            {assignment && onAssignPeriod ? <Button size="sm"
              aria-label={`${state === 'review' && assignment.confirmed.length ? 'Review proposal' : assignment.confirmed.length ? 'Review match' : assignment.pending.length || assignment.candidates.length ? 'Review proposal' : 'Assign period'} for ${document.title}, document ${document.id}`}
              onClick={() => onAssignPeriod(document, assignment)}>{state === 'review' && assignment.confirmed.length ? 'Review proposal' : assignment.confirmed.length ? 'Review match' : assignment.pending.length || assignment.candidates.length ? 'Review proposal' : 'Assign period'}</Button> : null}
            {titleFindings.has(row.id) && onReviewTitle ? <Button size="sm" onClick={() => onReviewTitle(document)}>Review title</Button> : null}
            {series.kind === 'statement' && onRescanDocument ? <Button size="sm" onClick={() => onRescanDocument(row.id)}>Re-scan covered dates</Button> : null}
            <Link to={`/inbox/${row.id}?tab=actions`}>Actions</Link>
            <Link to={`/ocr-quality/documents/${row.id}`}>OCR</Link>
          </div> : null}
          {mode === 'add' && disabled ? <span className="series-document-browser-owner-disabled">Assigned elsewhere</span> : null}
        </BrowserDocumentCard>;
      })}
      {!pageRows.length && !pagination?.loading ? <div className="series-document-browser-empty" role="status">
        {mode === 'members' ? 'No series documents match these filters.' : 'No addable documents match these filters.'}
      </div> : null}
    </div>
    <div className="series-document-browser-footer">
      <span>Showing {showingStart.toLocaleString('en-US')}–{showingEnd.toLocaleString('en-US')} of {matchingCount.toLocaleString('en-US')}</span>
      <BrowserPagination pageNumber={pageNumber} totalPages={totalPages} onChange={setPageNumber} numbered
        label={mode === 'members' ? 'Series document pages' : 'Add document pages'} />
    </div>
    {mode === 'add' ? <p className="series-document-browser-note">
      Filters only help find documents; they do not become membership rules. Selecting a document assigned to another series moves it here after you review the change. Adding or moving does not confirm a period.
    </p> : null}
  </section>;
}

export default function DocumentBrowser({ contextual, viewMetadata }: DocumentBrowserProps) {
  return contextual
    ? <SeriesDocumentBrowser {...contextual} />
    : <StandaloneDocumentBrowser viewMetadata={viewMetadata} />;
}

function parseBulkCustomValue(field: BulkCustomField, raw: string): string | number | boolean | null {
  const value = raw.trim();
  if (!value) return null;
  if (field.data_type === 'boolean') return value === 'true' ? true : value === 'false' ? false : null;
  if (field.data_type === 'select') return field.options.find((item) => String(item.id) === value)?.id ?? null;
  if (field.data_type === 'integer') {
    const number = Number(value);
    return /^-?\d+$/.test(value) && Number.isSafeInteger(number) ? number : null;
  }
  if (field.data_type === 'monetary' && /^[A-Z]{3}-?\d+\.\d{1,2}$/.test(value) && value.length <= 128) return value;
  if (['float', 'decimal', 'monetary'].includes(field.data_type || '')) {
    return Number.isFinite(Number(value)) && /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(value) ? value : null;
  }
  return raw;
}

const GROUPING_OPTIONS: Array<{ value: GroupBy; label: string }> = [
  { value: 'none', label: 'None' },
  { value: 'month', label: 'Month' },
  { value: 'correspondent', label: 'Correspondent' },
  { value: 'series', label: 'Series' },
  { value: 'obligation', label: 'Obligation' },
  { value: 'review_state', label: 'Review state' },
];

function groupDocuments(
  documents: Document[],
  groupBy: GroupBy,
  names: { correspondents: Map<number, string> },
  values: Record<number, GroupValue>,
  ordering: string,
): DocumentGroup[] {
  if (groupBy === 'none') return [{ key: 'all', label: '', documents }];
  const groups = new Map<string, DocumentGroup>();
  for (const document of documents) {
    let value: GroupValue;
    if (groupBy === 'month') {
      const match = document.created?.match(/^(\d{4})-(\d{2})/);
      if (match && Number(match[2]) >= 1 && Number(match[2]) <= 12) {
        const year = Number(match[1]);
        const month = Number(match[2]);
        value = {
          key: `${year}-${match[2]}`,
          label: new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric', timeZone: 'UTC' })
            .format(new Date(Date.UTC(year, month - 1, 1))),
        };
      } else {
        value = { key: 'none', label: 'No date' };
      }
    } else if (groupBy === 'correspondent') {
      value = document.correspondent
        ? {
          key: String(document.correspondent),
          label: names.correspondents.get(document.correspondent) || `Correspondent #${document.correspondent}`,
        }
        : { key: 'none', label: 'No correspondent' };
    } else {
      value = values[document.id] ?? {
        key: 'none',
        label: groupBy === 'series' ? 'No series'
          : groupBy === 'obligation' ? 'No linked obligation' : 'No OWL action',
      };
    }
    const group = groups.get(value.key) ?? { ...value, documents: [] };
    group.documents.push(document);
    groups.set(value.key, group);
  }
  return [...groups.values()].sort((left, right) => {
    if (left.key === 'none') return right.key === 'none' ? 0 : 1;
    if (right.key === 'none') return -1;
    if (groupBy === 'month') {
      return ordering === 'created'
        ? left.key.localeCompare(right.key)
        : right.key.localeCompare(left.key);
    }
    return left.label.localeCompare(right.label, undefined, { numeric: true, sensitivity: 'base' })
      || left.key.localeCompare(right.key);
  });
}

const message = (error: unknown) => error instanceof Error ? error.message : 'The request failed.';
function documentEvidence(document: Document, tagNames: Map<number, string>, documentType: string) {
  const paidTag = document.tags?.some((id) => tagNames.get(id)?.trim().toLocaleLowerCase() === 'paid');
  const paidField = document.display_fields?.some((field) => field.label === 'Paid' && field.value === true);
  const fields = document.display_fields?.filter((field) => field.label !== 'Paid'
    && (!(paidTag || paidField) || field.label !== 'Due date')
    && (document.display_fields_configured || field.label !== 'Check number'
      || /\b(?:check|cheque)\b/i.test(documentType))) ?? [];
  return { paidTag, paidField, fields };
}

function DocumentThumbnail({ document, target, onPreview, thumbnailUrl, selectionCount, selected, disabled, onToggle, previewAlways = false }: {
  document: Pick<Document, 'id' | 'title'>;
  target?: string;
  onPreview?: () => void;
  thumbnailUrl?: string;
  selectionCount: number;
  selected: boolean;
  disabled: boolean;
  onToggle: (event: { shiftKey: boolean }) => void;
  previewAlways?: boolean;
}) {
  const [unavailable, setUnavailable] = useState(false);
  const linkRef = useRef<HTMLAnchorElement>(null);
  const previewRef = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(false);
  useEffect(() => {
    if (selectionCount === 0 && restoreFocus.current) {
      (linkRef.current ?? previewRef.current)?.focus();
      restoreFocus.current = false;
    }
  }, [selectionCount]);
  const preview = unavailable ? <span className="browser-preview-unavailable"><FileText size={28} aria-hidden="true" />Preview unavailable</span>
    : <img src={thumbnailUrl ?? endpoints.documents.thumbnailUrl(document.id)} alt="" loading="lazy" onError={() => setUnavailable(true)} />;
  return selectionCount > 0 && !previewAlways
    ? <button type="button" className="browser-thumbnail" aria-label={`Select ${document.title} using thumbnail`}
        aria-pressed={selected} disabled={disabled} onClick={(event) => {
          restoreFocus.current = selected && selectionCount === 1 && event.currentTarget === event.currentTarget.ownerDocument.activeElement;
          onToggle(event);
        }}>{preview}</button>
    : onPreview ? <button ref={previewRef} type="button" className="browser-thumbnail" onClick={(event) => {
      if (!disabled && (event.shiftKey || event.ctrlKey || event.metaKey)) onToggle(event);
      else onPreview();
    }}
      aria-label={`Preview ${document.title}`}>{preview}</button>
      : <Link ref={linkRef} className="browser-thumbnail" to={target ?? `/document-views/${document.id}`}
       onClick={(event) => {
         if (!disabled && (event.shiftKey || event.ctrlKey || event.metaKey)) {
           event.preventDefault();
           onToggle(event);
         }
       }} aria-label={`Open ${document.title} in document review`}>{preview}</Link>;
}

function DocumentQueueItem({ document, selected, correspondent, documentType, tagNames, tagCatalog, needsAttention, ocrAttention, onSelect }: {
  document: Document;
  selected: boolean;
  correspondent: string;
  documentType: string;
  tagNames: Map<number, string>;
  tagCatalog?: Tag[];
  needsAttention: boolean;
  ocrAttention: boolean;
  onSelect: () => void;
}) {
  const { defaultCurrency } = useCurrencySettings();
  const [unavailable, setUnavailable] = useState(false);
  const { paidTag, paidField, fields } = documentEvidence(document, tagNames, documentType);
  return <button type="button" className={`document-workspace-queue-item${selected ? ' active' : ''}`}
    aria-current={selected || undefined} onClick={onSelect}>
    {unavailable ? <span className="document-thumbnail-unavailable" aria-hidden="true">No preview</span>
      : <img src={endpoints.documents.thumbnailUrl(document.id)} alt="" loading="lazy" onError={() => setUnavailable(true)} />}
    <span>
      <strong>{document.title}</strong>
      <small>{correspondent} · {documentType}</small>
      <time className="document-workspace-queue-created" dateTime={document.created || undefined}>
        {document.created || 'No created date'}
      </time>
      {needsAttention ? <small>Needs attention · Open OWL action</small> : null}
      {ocrAttention ? <small>OCR needs review</small> : null}
      {paidTag ? <small>PAID tag in Paperless</small> : paidField ? <small>Paid · Paperless field</small> : null}
      {fields.map((field) => <small key={`${field.label}-${String(field.value)}`}>{field.label}: {field.label === 'Amount'
        ? formatDocumentCurrency(String(field.value), document.currency, defaultCurrency) || String(field.value) : String(field.value)}</small>)}
      {document.tags?.length ? <TagList tags={document.tags} catalog={tagCatalog} className="browser-tags" /> : null}
      {unavailable ? <small>Thumbnail unavailable</small> : null}
    </span>
    <ChevronRight size={17} aria-hidden="true" />
  </button>;
}

function StandaloneDocumentBrowser({ viewMetadata = {} }: { viewMetadata?: SavedViewNavigationMetadataMap }) {
  const { defaultCurrency } = useCurrencySettings();
  const [params, setParams] = useSearchParams();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [page, setPage] = useState<Page | null>(null);
  const [selectedDocumentIds, setSelectedDocumentIds] = useState<Set<number>>(() => new Set());
  const [bulkSeries, setBulkSeries] = useState<DocumentSeries[] | null>(null);
  const [bulkSeriesLoading, setBulkSeriesLoading] = useState(false);
  const [bulkSeriesRevision, setBulkSeriesRevision] = useState(0);
  const [bulkSeriesError, setBulkSeriesError] = useState('');
  const [bulkSeriesId, setBulkSeriesId] = useState('');
  const [bulkBusy, setBulkBusy] = useState<'series' | 'metadata' | 'actions' | 'paperless' | 'checks' | null>(null);
  const [confirmBulkChecks, setConfirmBulkChecks] = useState(false);
  const [batchChecks, setBatchChecks] = useState<BatchCheckItem[]>([]);
  const batchCheckController = useRef<AbortController | null>(null);
  const batchCheckOperation = useRef<{ id: string; finished: number; total: number } | null>(null);
  const browserMounted = useRef(true);
  const [bulkMessage, setBulkMessage] = useState('');
  const [bulkMethod, setBulkMethod] = useState<BulkMethod>('set_correspondent');
  const [bulkValue, setBulkValue] = useState('');
  const [storagePaths, setStoragePaths] = useState<Named[] | null>(null);
  const [storagePathsError, setStoragePathsError] = useState('');
  const [storagePathsRevision, setStoragePathsRevision] = useState(0);
  const [bulkCustomFields, setBulkCustomFields] = useState<BulkCustomField[] | null>(null);
  const [bulkCustomFieldsError, setBulkCustomFieldsError] = useState('');
  const [bulkCustomFieldsRevision, setBulkCustomFieldsRevision] = useState(0);
  const [bulkCustomValue, setBulkCustomValue] = useState('');
  const [bulkIdentifierClass, setBulkIdentifierClass] = useState<AccountIdentifierClass>('service_account');
  const [bulkTaskId, setBulkTaskId] = useState<string | null>(() => sessionStorage.getItem(BULK_TASK_KEY));
  const [bulkTaskError, setBulkTaskError] = useState('');
  const [bulkTaskRevision, setBulkTaskRevision] = useState(0);
  const [bulkUnconfirmed, setBulkUnconfirmed] = useState(() => sessionStorage.getItem(BULK_UNCONFIRMED_KEY) === 'true');
  const [splitPages, setSplitPages] = useState<SplitPage[]>([]);
  const [splitLoadingMore, setSplitLoadingMore] = useState(false);
  const [splitLoadMoreError, setSplitLoadMoreError] = useState('');
  const [loadedQuery, setLoadedQuery] = useState('');
  const [catalogError, setCatalogError] = useState('');
  const [pageError, setPageError] = useState('');
  const [indicatorError, setIndicatorError] = useState('');
  const [groupingError, setGroupingError] = useState('');
  const [groupingLoading, setGroupingLoading] = useState(false);
  const [groupingRevision, setGroupingRevision] = useState(0);
  const [groupingData, setGroupingData] = useState<{ key: string; values: Record<number, GroupValue> }>({
    key: '',
    values: {},
  });
  const [attention, setAttention] = useState<number[]>([]);
  const [groupError, setGroupError] = useState('');
  const [loading, setLoading] = useState(true);
  const [viewSearch, setViewSearch] = useState('');
  const [query, setQuery] = useState(params.get('search') || '');
  const [layout, setLayout] = useState<'grid' | 'list' | 'split'>('grid');
  const [groupBy, setGroupBy] = useState<GroupBy>('none');
  const [collapsedGroupKeys, setCollapsedGroupKeys] = useState<Set<string>>(() => new Set());
  const [viewsCollapsed, setViewsCollapsed] = useState(false);
  const [selectedDocument, setSelectedDocument] = useState<number | null>(null);
  const [detailDirty, setDetailDirty] = useState(false);
  const [size, setSize] = useState('medium');
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [pageRevision, setPageRevision] = useState(0);
  const [indicatorRevision, setIndicatorRevision] = useState(0);
  const [saveMode, setSaveMode] = useState<'create' | 'update' | null>(null);
  const [saveState, setSaveState] = useState<ViewSaveState | null>(null);
  const [saveName, setSaveName] = useState('');
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveUncertain, setSaveUncertain] = useState(false);
  const [saveStale, setSaveStale] = useState(false);
  const [saveNotice, setSaveNotice] = useState('');
  const [seriesLabel, setSeriesLabel] = useState<{ id: string; label: string } | null>(null);
  const selectedView = params.get('saved_view') || '';
  const selectedSeries = params.get('series') || '';
  const selectedPage = Number(params.get('page') || '1');
  const filter = viewSearch.trim().toLocaleLowerCase();
  const view = catalog?.views.find((item) => String(item.id) === selectedView);
  const requestQuery = params.toString();
  const documentQuery = new URLSearchParams(requestQuery);
  documentQuery.set('browse_context', '1');
  const currentQuery = useRef(requestQuery);
  currentQuery.current = requestQuery;
  const detailDirtyRef = useRef(detailDirty);
  detailDirtyRef.current = detailDirty;
  const pendingPageSelection = useRef<'first' | 'next' | 'previous' | 'none'>('first');
  const pendingPageDocumentIds = useRef<Set<number>>(new Set());
  const groupIdPrefix = useId();
  const splitQueueRef = useRef<HTMLDivElement>(null);
  const splitLoadMoreRef = useRef<HTMLButtonElement>(null);
  const splitLoadInProgress = useRef(false);
  const splitLoadSequence = useRef(0);
  const pageSize = Number(params.get('page_size') || 25);
  const totalPages = page ? Math.ceil(page.count / pageSize) : 0;

  useEffect(() => {
    if (!selectedSeries) return undefined;
    let active = true;
    setSeriesLabel(null);
    void endpoints.documentSources.series()
      .then((response) => {
        if (active) setSeriesLabel({ id: selectedSeries, label: (response as DocumentSeries[]).find((item) => item.id === selectedSeries)?.name ?? 'Reviewed series' });
      })
      .catch(() => { if (active) setSeriesLabel({ id: selectedSeries, label: 'Series details unavailable' }); });
    return () => { active = false; };
  }, [selectedSeries]);

  useEffect(() => {
    let active = true;
    setCatalogError('');
    endpoints.documentViews.browseCatalog()
      .then((response) => { if (active) setCatalog(response as Catalog); })
      .catch((error: unknown) => { if (active) setCatalogError(message(error)); });
    endpoints.documentViews.groups()
      .then((response) => { if (active) { setGroups((response as { groups: Group[] }).groups); setGroupError(''); } })
      .catch((error: unknown) => { if (active) { setGroups([]); setGroupError(message(error)); } });
    return () => { active = false; };
  }, [catalogRevision]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setPageError('');
    setSplitPages([]);
    setSplitLoadMoreError('');
    setSplitLoadingMore(false);
    splitLoadSequence.current += 1;
    splitLoadInProgress.current = false;
    pendingPageDocumentIds.current = new Set();
    endpoints.documentViews.browseDocuments(requestQuery)
      .then((response) => {
        if (active) {
          const nextPage = response as Page;
          setPage(nextPage);
          setLoadedQuery(requestQuery);
          setSplitPages([]);
          setSelectedDocument((current) => nextPage.results.some((item) => item.id === current) ? current : null);
        }
      })
      .catch((error: unknown) => { if (active) { setPage(null); setSplitPages([]); setPageError(message(error)); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [requestQuery, pageRevision]);

  useEffect(() => {
    setSelectedDocumentIds(new Set());
    setBulkSeriesId('');
    setBulkMessage('');
  }, [requestQuery]);

  useEffect(() => {
    if (layout !== 'split') {
      if (splitPages.length) setSplitPages([]);
      return;
    }
    if (!loading && page && loadedQuery === requestQuery && !splitPages.length) {
      setSplitPages([{ ...page, pageNumber: selectedPage }]);
    }
  }, [layout, loading, page, loadedQuery, requestQuery, selectedPage, splitPages.length]);

  const splitDocuments = useMemo(() => splitPages.flatMap((result) => result.results), [splitPages]);
  const groupingUsesMetadata = layout !== 'grid'
    && (groupBy === 'series' || groupBy === 'obligation' || groupBy === 'review_state');
  const groupingDocuments = layout === 'split'
    ? splitPages.length === 1 && splitPages[0].results === page?.results
      ? page.results
      : splitPages.length || loadedQuery !== requestQuery
        ? splitDocuments
        : page?.results ?? EMPTY_DOCUMENTS
    : page?.results ?? EMPTY_DOCUMENTS;
  const ocrIndicators = useOcrIndicators(groupingDocuments.map((item) => item.id));
  const groupingKey = `${loadedQuery}|${groupBy}|${groupingDocuments.map((item) => item.id).join(',')}`;
  useEffect(() => {
    let active = true;
    if (!page || loadedQuery !== requestQuery || !groupingUsesMetadata) {
      setGroupingLoading(false);
      setGroupingError('');
      return () => { active = false; };
    }
    const documentIds = groupingDocuments.map((item) => item.id);
    if (!documentIds.length) {
      setGroupingData({ key: groupingKey, values: {} });
      setGroupingError('');
      setGroupingLoading(false);
      return () => { active = false; };
    }
    setGroupingData({ key: '', values: {} });
    setGroupingError('');
    setGroupingLoading(true);
    const documentBatches = Array.from({ length: Math.ceil(documentIds.length / 100) }, (_, index) =>
      documentIds.slice(index * 100, (index + 1) * 100));
    const loadValues = groupBy === 'series'
      ? endpoints.documentSources.series().then((response) => {
        const values: Record<number, GroupValue> = {};
        const series = response as DocumentSeries[];
        const documentIdSet = new Set(documentIds);
        for (const item of series) {
          for (const documentId of item.document_ids) {
            if (documentIdSet.has(documentId)) {
              values[documentId] = { key: item.id, label: item.name };
            }
          }
        }
        return values;
      })
      : Promise.all(documentBatches.map((batch) =>
        endpoints.documentViews.browseGroupingValues(batch, groupBy)))
        .then((responses) => Object.assign({}, ...responses.map((response) =>
          Object.fromEntries(Object.entries(response.values).map(([documentId, value]) => [Number(documentId), value])))));
    loadValues.then((values) => {
      if (active) setGroupingData({ key: groupingKey, values });
    }).catch((error: unknown) => {
      if (active) {
        setGroupingError(message(error));
        setGroupingData({ key: groupingKey, values: {} });
      }
    }).finally(() => {
      if (active) setGroupingLoading(false);
    });
    return () => { active = false; };
  }, [page, groupBy, loadedQuery, requestQuery, groupingUsesMetadata, groupingDocuments, groupingKey, groupingRevision]);

  useEffect(() => { setQuery(params.get('search') || ''); }, [params]);
  useEffect(() => { setSaveMode(null); setSaveState(null); setSaveError(''); }, [requestQuery]);
  useEffect(() => {
    let active = true;
    setAttention([]);
    setIndicatorError('');
    if (groupingDocuments.length) {
      const batches = Array.from({ length: Math.ceil(groupingDocuments.length / 100) }, (_, index) =>
        groupingDocuments.slice(index * 100, (index + 1) * 100).map((item) => item.id));
      Promise.all(batches.map((batch) => endpoints.documentViews.browseIndicators(batch)))
        .then((responses) => { if (active) setAttention([...new Set(responses.flatMap((response) => response.needs_attention))]); })
        .catch(() => { if (active) setIndicatorError('OWL action indicators are unavailable.'); });
    }
    return () => { active = false; };
  }, [groupingDocuments, indicatorRevision]);

  const previewSave = async (mode: 'create' | 'update') => {
    if (selectedSeries) return;
    const refinements: ViewRefinements = {};
    for (const key of ['saved_view', 'correspondent', 'document_type', 'tag'] as const) {
      const value = params.get(key);
      if (value) refinements[key] = Number(value);
    }
    for (const key of ['search', 'ordering'] as const) {
      const value = params.get(key);
      if (value) refinements[key] = value;
    }
    setSaveMode(mode);
    setSaveState(null);
    setSaveName(mode === 'create' && view ? `${view.name} copy` : '');
    setSaveError('');
    setSaveNotice('');
    setSaveUncertain(false);
    setSaveStale(false);
    setSaveBusy(true);
    try {
      const preview = await endpoints.documentViews.previewView(refinements) as ViewPreview;
      setSaveState({ query: requestQuery, refinements, preview });
    } catch (error) {
      setSaveError(message(error));
    } finally {
      setSaveBusy(false);
    }
  };
  const saveView = async () => {
    if (selectedSeries || !saveMode || !saveState || saveState.query !== requestQuery || saveBusy || saveUncertain || saveStale) return;
    if (detailDirty) {
      setSaveError('Save or discard your document changes before saving a view.');
      return;
    }
    const { refinements, preview } = saveState;
    if (!preview.writes_enabled || (saveMode === 'update' && (preview.can_update !== true || !preview.source_id || !preview.revision))) return;
    setSaveBusy(true);
    setSaveError('');
    try {
      let result: { id: number; name: string };
      if (saveMode === 'create') {
        result = await endpoints.documentViews.createView({
          ...refinements, name: saveName.trim(), ...(preview.revision ? { expected_revision: preview.revision } : {}),
        }) as { id: number; name: string };
      } else {
        const { saved_view: _savedView, ...changes } = refinements;
        result = await endpoints.documentViews.updateView(preview.source_id!, {
          ...changes, expected_revision: preview.revision,
        }) as { id: number; name: string };
      }
      setSaveMode(null);
      setSaveState(null);
      setSaveNotice(detailDirtyRef.current
        ? `Saved "${result.name}" in Paperless. Your document changes remain open.`
        : `Saved "${result.name}" in Paperless.`);
      setCatalogRevision((current) => current + 1);
      if (currentQuery.current === saveState.query && !detailDirtyRef.current) setParams({ saved_view: String(result.id) });
    } catch (error) {
      setSaveError(message(error));
      const code = error instanceof ApiError
        ? (error.details as { error?: { code?: string }; detail?: { code?: string } } | undefined)
        : undefined;
      if (!(error instanceof ApiError) || error.status >= 500 || code?.error?.code === 'paperless_write_unconfirmed' || code?.detail?.code === 'paperless_write_unconfirmed') setSaveUncertain(true);
      if (code?.error?.code === 'saved_view_changed' || code?.detail?.code === 'saved_view_changed') setSaveStale(true);
    } finally {
      setSaveBusy(false);
    }
  };

  const canLeaveDetail = () => !detailDirty || window.confirm('Leave this document and discard unsaved changes?');
  const update = (changes: Record<string, string>, resetPage = true) => {
    const next = new URLSearchParams(params);
    Object.entries(changes).forEach(([key, value]) => value ? next.set(key, value) : next.delete(key));
    if ('correspondent' in changes && changes.correspondent !== params.get('correspondent')) next.delete('series');
    if (resetPage) next.delete('page');
    if (next.toString() === requestQuery) return true;
    if (!canLeaveDetail()) return false;
    pendingPageSelection.current = 'first';
    setSelectedDocument(null);
    setParams(next);
    return true;
  };
  const selectView = (id: string) => {
    const next = new URLSearchParams(id ? { saved_view: id } : {});
    if (next.toString() !== requestQuery) {
      if (!canLeaveDetail()) return;
      pendingPageSelection.current = 'first';
      setSelectedDocument(null);
    }
    setQuery('');
    setParams(next);
  };
  const changeLayout = (next: 'grid' | 'list' | 'split') => {
    if (next !== layout && !canLeaveDetail()) return;
    if (next === 'split' && layout !== 'split') setViewsCollapsed(true);
    if (next === 'split') {
      setSelectedDocumentIds(new Set());
      setBulkMessage('');
    }
    setLayout(next);
  };
  const names = useMemo(() => ({
    correspondents: new Map(catalog?.correspondents.map((item) => [item.id, item.name])),
    types: new Map(catalog?.document_types.map((item) => [item.id, item.name])),
    tags: new Map(catalog?.tags.map((item) => [item.id, item.name])),
  }), [catalog]);
  const groupingReady = !groupingUsesMetadata
    || (loadedQuery === requestQuery && groupingData.key === groupingKey);
  const activeGroupBy = layout !== 'grid' && groupingReady && !groupingError ? groupBy : 'none';
  const ordering = params.get('ordering') || '';
  const groupedDocuments = useMemo(() => {
    if (!page) return [];
    return groupDocuments(groupingDocuments, activeGroupBy, names, groupingData.values, ordering);
  }, [page, activeGroupBy, names, groupingData.values, groupingDocuments, ordering]);
  const orderedDocuments = useMemo(
    () => groupedDocuments.flatMap((group) => group.documents),
    [groupedDocuments],
  );
  const selectedDocuments = (page?.results ?? []).filter((item) => selectedDocumentIds.has(item.id));
  const selectedCorrespondents = new Set(selectedDocuments.map((item) => item.correspondent).filter((id): id is number => id != null));
  const bulkSeriesCorrespondent = selectedDocuments.length === selectedDocumentIds.size
    && selectedDocuments.length > 0
    && selectedDocuments.every((item) => item.correspondent != null)
    && selectedCorrespondents.size === 1
    ? selectedDocuments[0].correspondent ?? null
    : null;
  const eligibleBulkSeries = (bulkSeries ?? []).filter((item) => item.source_correspondent_id === bulkSeriesCorrespondent);
  const allPageSelected = Boolean(page?.results.length && page.results.every((item) => selectedDocumentIds.has(item.id)));
  const bulkDisabled = bulkBusy !== null || bulkTaskId !== null || bulkUnconfirmed;
  const selectDocumentRange = useDocumentRangeSelection<number>();
  const setDocumentSelection = (id: number, selected: boolean, event: { shiftKey: boolean }) => {
    const visibleIds = groupedDocuments
      .filter((group) => activeGroupBy === 'none' || !collapsedGroupKeys.has(`${groupBy}:${group.key}`))
      .flatMap((group) => group.documents.map((document) => document.id));
    setSelectedDocumentIds(selectDocumentRange(id, selected, event, visibleIds, selectedDocumentIds));
  };
  const isCustomMethod = bulkMethod === 'set_custom_field' || bulkMethod === 'remove_custom_field';
  const bulkOptions = bulkMethod === 'set_correspondent' ? catalog?.correspondents ?? []
    : bulkMethod === 'set_document_type' ? catalog?.document_types ?? []
      : bulkMethod === 'set_storage_path' ? storagePaths ?? [] : catalog?.tags ?? [];
  const selectedCustomField = bulkCustomFields?.find((item) => String(item.id) === bulkValue && item.editable);
  const parsedCustomValue = selectedCustomField
    ? parseBulkCustomValue(selectedCustomField, bulkCustomValue)
    : null;
  const canApplyPaperless = isCustomMethod
    ? Boolean(selectedCustomField && (bulkMethod === 'remove_custom_field' || parsedCustomValue !== null))
    : Boolean(bulkValue);
  const nonCheckPaidCount = selectedDocuments.filter((document) =>
    names.types.get(document.document_type ?? -1)?.trim().toLowerCase() !== 'check-paid').length;

  useEffect(() => {
    browserMounted.current = true;
    return () => {
      browserMounted.current = false;
      if (batchCheckController.current) {
        batchCheckController.current.abort();
        const batch = batchCheckOperation.current;
        if (batch) operations.update(batch.id, {
          state: 'attention',
          message: `Stopped on leaving Documents & Views. ${batch.finished} of ${batch.total} finished; unfinished analyses were canceled. Review saved suggestions in the documents.`,
        });
      }
      if (operations.get(PAPERLESS_OPERATION)?.state === 'running') {
        operations.update(PAPERLESS_OPERATION, {
          state: 'attention',
          message: 'Status checking is paused. Return to Documents & Views to check Paperless; the task may still be running.',
        });
      }
    };
  }, []);

  useEffect(() => {
    if (bulkUnconfirmed) operations.start({
      title: 'Paperless bulk edit',
      message: 'The edit may have been submitted. Check the documents and Paperless tasks before trying again.',
      state: 'attention', detailsPath: '/document-views',
    }, PAPERLESS_OPERATION);
  }, [bulkUnconfirmed]);

  useEffect(() => {
    if (layout === 'split' || bulkSeriesCorrespondent === null || bulkSeries !== null) return undefined;
    let active = true;
    setBulkSeriesLoading(true);
    setBulkSeriesError('');
    void endpoints.documentSources.series()
      .then((response) => { if (active) setBulkSeries(response as DocumentSeries[]); })
      .catch((error: unknown) => { if (active) setBulkSeriesError(message(error)); })
      .finally(() => { if (active) setBulkSeriesLoading(false); });
    return () => { active = false; };
  }, [layout, bulkSeriesCorrespondent, bulkSeries, bulkSeriesRevision]);

  useEffect(() => {
    if (bulkMethod !== 'set_storage_path' || storagePaths !== null) return undefined;
    let active = true;
    setStoragePathsError('');
    void endpoints.documentViews.browseStoragePaths()
      .then((paths) => { if (active) setStoragePaths(paths); })
      .catch((error: unknown) => { if (active) setStoragePathsError(message(error)); });
    return () => { active = false; };
  }, [bulkMethod, storagePaths, storagePathsRevision]);

  useEffect(() => {
    if (!isCustomMethod || bulkCustomFields !== null) return undefined;
    let active = true;
    setBulkCustomFieldsError('');
    void endpoints.documentViews.bulkCustomFields()
      .then((response) => { if (active) setBulkCustomFields(response.custom_fields); })
      .catch((error: unknown) => { if (active) setBulkCustomFieldsError(message(error)); });
    return () => { active = false; };
  }, [isCustomMethod, bulkCustomFields, bulkCustomFieldsRevision]);

  useEffect(() => {
    if (!bulkTaskId) return undefined;
    operations.start({
      title: 'Paperless bulk edit',
      message: 'Queued in Paperless. Waiting for completion.',
      state: 'running', detailsPath: '/document-views',
    }, PAPERLESS_OPERATION);
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const check = async () => {
      try {
        const result = await endpoints.documentViews.bulkEditTask(bulkTaskId);
        if (!active) return;
        if (result.status === 'pending') {
          timer = setTimeout(() => void check(), 2000);
        } else {
          sessionStorage.removeItem(BULK_TASK_KEY);
          setBulkTaskId(null);
          if (result.status === 'success') {
            setBulkMessage('Paperless completed the bulk edit.');
            operations.update(PAPERLESS_OPERATION, { state: 'success', message: 'Paperless completed the bulk edit.' });
            setSelectedDocumentIds(new Set());
            setPageRevision((current) => current + 1);
          } else {
            setBulkMessage(`Paperless reported that bulk edit task ${bulkTaskId} failed or was revoked. Check Paperless before retrying.`);
            operations.update(PAPERLESS_OPERATION, { state: 'attention', message: `Paperless task ${bulkTaskId} failed or was revoked. Check Paperless before retrying.` });
          }
        }
      } catch (error) {
        if (active) {
          setBulkTaskError(`Could not check the Paperless task: ${message(error)}`);
          operations.update(PAPERLESS_OPERATION, { state: 'attention', message: `Could not check the Paperless task: ${message(error)}. Return to check again.` });
        }
      }
    };
    setBulkTaskError('');
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [bulkTaskId, bulkTaskRevision]);

  const runPaperlessBulkEdit = async () => {
    if (!selectedDocuments.length || bulkBusy || bulkTaskId || bulkUnconfirmed || !canApplyPaperless) return;
    const document_ids = selectedDocuments.map((item) => item.id);
    let request: PaperlessBulkEdit;
    if (bulkMethod === 'set_custom_field') {
      if (!selectedCustomField || parsedCustomValue === null) return;
      request = { document_ids, method: bulkMethod, value: selectedCustomField.id, custom_value: parsedCustomValue,
        ...(selectedCustomField.is_account_identifier ? { identifier_class: bulkIdentifierClass } : {}) };
    } else if (bulkMethod === 'remove_custom_field') {
      if (!selectedCustomField) return;
      request = { document_ids, method: bulkMethod, value: selectedCustomField.id };
    } else {
      request = { document_ids, method: bulkMethod, value: bulkValue === 'none' ? null : Number(bulkValue) };
    }
    setBulkBusy('paperless');
    setBulkMessage('');
    operations.start({
      title: 'Paperless bulk edit', message: 'Submitting to Paperless.',
      state: 'running', detailsPath: '/document-views',
    }, PAPERLESS_OPERATION);
    sessionStorage.setItem(BULK_UNCONFIRMED_KEY, 'true');
    try {
      const result = await endpoints.documentViews.bulkEdit(request);
      if ('task_id' in result) {
        sessionStorage.setItem(BULK_TASK_KEY, result.task_id);
        setBulkTaskId(result.task_id);
        setBulkMessage('');
        if (!browserMounted.current) operations.update(PAPERLESS_OPERATION, {
          state: 'attention',
          message: 'Queued in Paperless. Return to Documents & Views to check its status.',
        });
      } else {
        setBulkMessage('Paperless completed the bulk edit.');
        operations.update(PAPERLESS_OPERATION, { state: 'success', message: 'Paperless completed the bulk edit.' });
        setSelectedDocumentIds(new Set());
        setPageRevision((current) => current + 1);
      }
      sessionStorage.removeItem(BULK_UNCONFIRMED_KEY);
    } catch (error) {
      const errorCode = error instanceof ApiError
        ? (error.details as { error?: { code?: string } } | undefined)?.error?.code : undefined;
      if (!(error instanceof ApiError) || (error.status >= 500 && errorCode !== 'custom_field_catalog_unavailable')) {
        setBulkUnconfirmed(true);
        setBulkMessage('The bulk edit may have been submitted. Check the documents and Paperless tasks before trying again.');
        operations.update(PAPERLESS_OPERATION, { state: 'attention', message: 'The edit may have been submitted. Check the documents and Paperless tasks before trying again.' });
      } else {
        sessionStorage.removeItem(BULK_UNCONFIRMED_KEY);
        setBulkMessage(`Paperless rejected the bulk edit: ${message(error)}`);
        operations.update(PAPERLESS_OPERATION, { state: 'attention', message: `Paperless rejected the bulk edit: ${message(error)}` });
      }
    } finally {
      setBulkBusy(null);
    }
  };

  const runBulkAnalysis = async (kind: 'metadata' | 'actions') => {
    const documents = selectedDocuments;
    if (!documents.length || bulkBusy) return;
    setBulkBusy(kind);
    setBulkMessage('');
    const title = kind === 'metadata' ? 'Metadata analysis' : 'Action analysis';
    const operationId = operations.start({
      title, message: `0 of ${documents.length} documents processed. Keep this tab open.`,
      state: 'running', detailsPath: '/document-views', progress: { current: 0, total: documents.length },
    });
    let completed = 0;
    let processed = 0;
    const failures: string[] = [];
    for (const document of documents) {
      try {
        if (kind === 'metadata') {
          await endpoints.intake.documentSuggestions(document.id, true);
        } else {
          const core = await endpoints.intake.documentCore(document.id) as { document: { modified: string } };
          await endpoints.intake.refresh(document.id, core.document.modified, false);
        }
        completed += 1;
      } catch {
        failures.push(document.title);
      }
      processed += 1;
      operations.update(operationId, {
        message: `${processed} of ${documents.length} documents processed. Keep this tab open.`,
        progress: { current: processed, total: documents.length },
      });
    }
    const resultMessage = failures.length
      ? `${kind === 'metadata' ? 'Metadata' : 'Action'} analysis completed for ${completed} of ${documents.length} documents. Could not analyze: ${failures.join(', ')}.${kind === 'metadata' ? ' Review suggestions to apply; no metadata was changed.' : ''}`
      : `${kind === 'metadata' ? 'Metadata' : 'Action'} analysis completed for ${completed} ${completed === 1 ? 'document' : 'documents'}.${kind === 'metadata' ? ' Review suggestions in each document; no metadata was changed.' : ''}`;
    setBulkMessage(resultMessage);
    operations.update(operationId, { state: failures.length ? 'attention' : 'success', message: resultMessage });
    if (kind === 'actions') setIndicatorRevision((current) => current + 1);
    setBulkBusy(null);
  };

  const runBulkChecks = async () => {
    const documents = selectedDocuments;
    if (!documents.length || bulkDisabled || batchCheckController.current) return;
    setConfirmBulkChecks(false);
    setBulkBusy('checks');
    setBulkMessage('');
    setBatchChecks(documents.map(({ id, title }) => ({ id, title, status: 'Waiting', done: false, success: false })));
    const operationId = operations.start({
      title: 'Check image analysis', message: `0 of ${documents.length} finished. Leaving this page cancels unfinished analyses.`,
      state: 'running', detailsPath: '/document-views', progress: { current: 0, total: documents.length },
    });
    batchCheckOperation.current = { id: operationId, finished: 0, total: documents.length };
    const controller = new AbortController();
    batchCheckController.current = controller;
    let next = 0;
    const failures: string[] = [];
    const update = (id: number, patch: Partial<BatchCheckItem>) => {
      if (!controller.signal.aborted) {
        setBatchChecks((items) => items.map((item) => item.id === id ? { ...item, ...patch } : item));
      }
    };
    const worker = async () => {
      while (!controller.signal.aborted && next < documents.length) {
        const document = documents[next++];
        try {
          update(document.id, { status: 'Loading document revision' });
          const core = await endpoints.intake.documentCore(document.id) as { document: { id: number; modified: string } };
          if (controller.signal.aborted) return;
          if (core.document.id !== document.id || !core.document.modified) throw new Error('Could not verify the document revision.');
          const result = await endpoints.intake.extractCheck(document.id, core.document.modified,
            (progress) => update(document.id, { status: progress.message }), controller.signal, true);
          if (result.document_id !== document.id || result.source_modified !== core.document.modified) {
            throw new Error('The result does not match the document revision.');
          }
          update(document.id, { status: 'Ready to review', done: true, success: true });
        } catch (error) {
          if (!controller.signal.aborted) failures.push(`${document.title}: ${message(error)}`);
          update(document.id, { status: message(error), done: true, success: false });
        }
        if (!controller.signal.aborted && batchCheckOperation.current) {
          const batch = batchCheckOperation.current;
          batch.finished += 1;
          operations.update(operationId, {
            message: `${batch.finished} of ${batch.total} finished. Leaving this page cancels unfinished analyses.`,
            progress: { current: batch.finished, total: batch.total },
          });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(2, documents.length) }, () => worker()));
    if (!controller.signal.aborted) {
      batchCheckController.current = null;
      batchCheckOperation.current = null;
      setBulkBusy(null);
      operations.update(operationId, {
        state: failures.length ? 'attention' : 'success',
        message: failures.length
          ? `${documents.length - failures.length} of ${documents.length} analyses completed. Failed: ${failures.join('; ')}.`
          : `${documents.length} ${documents.length === 1 ? 'analysis' : 'analyses'} completed. Review saved suggestions in the documents.`,
      });
    }
  };

  const assignBulkSeries = async () => {
    if (!eligibleBulkSeries.some((item) => item.id === bulkSeriesId) || !selectedDocuments.length || bulkBusy) return;
    const documents = selectedDocuments;
    setBulkBusy('series');
    setBulkMessage('');
    const operationId = operations.start({
      title: 'Assign documents to series', message: 'Assigning selected documents. Keep this tab open.',
      state: 'running', detailsPath: '/document-views',
    });
    try {
      await endpoints.documentSources.addSeriesMembers(bulkSeriesId, documents.map((item) => item.id));
      setBulkMessage(`Added ${documents.length} ${documents.length === 1 ? 'document' : 'documents'} to ${eligibleBulkSeries.find((item) => item.id === bulkSeriesId)?.name ?? 'the series'}.`);
      operations.update(operationId, { state: 'success', message: `Added ${documents.length} ${documents.length === 1 ? 'document' : 'documents'} to the series.` });
      setSelectedDocumentIds(new Set());
      setBulkSeriesId('');
      setPageRevision((current) => current + 1);
    } catch (error) {
      setBulkMessage(`Could not assign documents to the series: ${message(error)}`);
      operations.update(operationId, { state: 'attention', message: `Could not assign documents to the series: ${message(error)}` });
    } finally {
      setBulkBusy(null);
    }
  };
  const splitFirstPage = splitPages[0]?.pageNumber ?? selectedPage;
  const splitNextPage = splitPages.at(-1)?.next_page ?? null;
  const loadSplitPage = useCallback(async (direction: 'next' | 'previous') => {
    if (splitLoadInProgress.current || !splitPages.length) return;
    const targetPage = direction === 'next'
      ? splitPages.at(-1)?.next_page
      : splitPages[0].pageNumber > 1 ? splitPages[0].pageNumber - 1 : null;
    if (!targetPage) return;
    const query = currentQuery.current;
    const sequence = splitLoadSequence.current + 1;
    splitLoadSequence.current = sequence;
    splitLoadInProgress.current = true;
    setSplitLoadingMore(true);
    setSplitLoadMoreError('');
    const pageParams = new URLSearchParams(query);
    pageParams.set('page', String(targetPage));
    try {
      const result = await endpoints.documentViews.browseDocuments(pageParams.toString()) as Page;
      if (currentQuery.current !== query || splitLoadSequence.current !== sequence) return;
      if (pendingPageSelection.current === 'next' || pendingPageSelection.current === 'previous') {
        pendingPageDocumentIds.current = new Set(result.results.map((item) => item.id));
      }
      setSplitPages((current) => current.some((item) => item.pageNumber === targetPage)
        ? current
        : [...current, { ...result, pageNumber: targetPage }].sort((left, right) => left.pageNumber - right.pageNumber));
    } catch (error) {
      if (currentQuery.current === query && splitLoadSequence.current === sequence) {
        setSplitLoadMoreError(message(error));
      }
    } finally {
      if (splitLoadSequence.current === sequence) {
        splitLoadInProgress.current = false;
        setSplitLoadingMore(false);
      }
    }
  }, [splitPages]);
  const selectedIndex = orderedDocuments.findIndex((item) => item.id === selectedDocument);
  const moveDocument = (direction: -1 | 1) => {
    if (detailDirty || loading || !page || selectedIndex < 0) return;
    const adjacent = orderedDocuments[selectedIndex + direction];
    if (adjacent) {
      setSelectedDocument(adjacent.id);
    } else {
      if (direction === -1 && splitFirstPage > 1) {
        pendingPageSelection.current = 'previous';
        void loadSplitPage('previous');
      } else if (direction === 1 && splitNextPage) {
        pendingPageSelection.current = 'next';
        void loadSplitPage('next');
      }
    }
  };
  const removeDeletedDocument = (documentId: number) => {
    const neighbour = orderedDocuments[selectedIndex + 1] ?? orderedDocuments[selectedIndex - 1];
    setDetailDirty(false);
    setSelectedDocument(neighbour?.id ?? null);
    setSelectedDocumentIds((current) => new Set([...current].filter((id) => id !== documentId)));
    setPageRevision((current) => current + 1);
  };
  useEffect(() => {
    if (!page || loading || loadedQuery !== requestQuery || !groupingReady
      || pendingPageSelection.current === 'none') return;
    const pendingSelection = pendingPageSelection.current;
    const newlyLoadedDocuments = orderedDocuments.filter((item) => pendingPageDocumentIds.current.has(item.id));
    const target = pendingSelection === 'next'
      ? newlyLoadedDocuments[0] ?? orderedDocuments[0]
      : pendingSelection === 'previous'
        ? newlyLoadedDocuments.at(-1) ?? orderedDocuments.at(-1)
        : orderedDocuments[0];
    setSelectedDocument(target?.id ?? null);
    pendingPageSelection.current = 'none';
    pendingPageDocumentIds.current = new Set();
  }, [page, loading, loadedQuery, requestQuery, groupingReady, orderedDocuments]);
  useEffect(() => {
    if (layout !== 'split' || loading || splitLoadingMore || splitLoadMoreError || !splitNextPage
      || typeof IntersectionObserver === 'undefined') return;
    const root = splitQueueRef.current;
    const sentinel = splitLoadMoreRef.current;
    if (!root || !sentinel) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) void loadSplitPage('next');
    }, { root, rootMargin: '0px 0px 180px 0px' });
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [layout, loading, splitLoadingMore, splitLoadMoreError, splitNextPage, loadSplitPage]);
  const groupedIds = new Set(groups.flatMap((group) => group.view_ids));
  const pinnedIds = new Set(catalog?.views
    .filter((item) => item.show_on_dashboard || item.show_in_sidebar)
    .map((item) => item.id) ?? []);
  const matchingViews = (items: SavedView[]) => items.filter((item) => item.name.toLocaleLowerCase().includes(filter));
  const navigationView = (item: SavedView) => {
    const metadata = viewMetadata[item.id];
    const countLabel = metadata?.count === null
      ? metadata.availability === 'unsupported' ? 'Count unsupported' : 'Count unavailable'
      : metadata ? `${metadata.count.toLocaleString('en-US')} ${metadata.count === 1 ? 'document' : 'documents'} · Count checked ${metadata.checked_at}`
        : undefined;
    return <div className="browser-view-row" key={item.id}>
      <button type="button" className={`browser-rail-item${selectedView === String(item.id) ? ' selected' : ''}`}
        aria-pressed={selectedView === String(item.id)} onClick={() => selectView(String(item.id))}>
        <span className="browser-view-name">{item.name}</span>
        {metadata ? <span className="browser-view-count" title={metadata.count === null ? countLabel : `Count checked ${metadata.checked_at}`}
          aria-label={metadata.count === null ? countLabel : `${metadata.count.toLocaleString('en-US')} ${metadata.count === 1 ? 'document' : 'documents'}`}>
          {metadata.count?.toLocaleString('en-US') ?? '—'}
        </span> : null}
      </button>
    </div>;
  };
  const renderViewOptions = () => {
    const pinnedViews = matchingViews(catalog?.views.filter((item) => pinnedIds.has(item.id) && !groupedIds.has(item.id)) ?? []);
    const ungroupedViews = matchingViews(catalog?.views.filter((item) => !groupedIds.has(item.id) && !pinnedIds.has(item.id)) ?? []);
    return <>
      {pinnedViews.length ? <section className="browser-view-option-group">
        <h3>Pinned views</h3>{pinnedViews.map(navigationView)}
      </section> : null}
      {groups.map((group) => {
        const allMembers = catalog?.views.filter((item) => group.view_ids.includes(item.id)) ?? [];
        const members = matchingViews(allMembers);
        const matchesGroup = Boolean(filter && group.name.toLocaleLowerCase().includes(filter));
        const visibleMembers = matchesGroup ? allMembers : members;
        if (!visibleMembers.length) return null;
        return <details className="browser-view-option-group" key={group.id} open>
          <summary>{group.name}</summary>
          {visibleMembers.map(navigationView)}
        </details>;
      })}
      {ungroupedViews.length ? <section className="browser-view-option-group">
        <h3>Other saved views</h3>{ungroupedViews.map(navigationView)}
      </section> : null}
    </>;
  };
  const groupContentId = (key: string) => `${groupIdPrefix}-group-${encodeURIComponent(`${groupBy}:${key}`)}`;
  const groupCollapsed = (key: string) => collapsedGroupKeys.has(`${groupBy}:${key}`);
  const toggleGroup = (key: string) => {
    const stateKey = `${groupBy}:${key}`;
    setCollapsedGroupKeys((current) => {
      const next = new Set(current);
      if (next.has(stateKey)) next.delete(stateKey);
      else next.add(stateKey);
      return next;
    });
  };
  const filters = [
    { key: 'correspondent', label: 'Correspondent', items: catalog?.correspondents ?? [] },
    { key: 'document_type', label: 'Type', items: catalog?.document_types ?? [] },
    { key: 'tag', label: 'Tag', items: catalog?.tags ?? [] },
  ];
  const selectedTag = params.get('tag') || '';
  const showAllDocumentsCount = Boolean(page && loadedQuery === requestQuery && !selectedView
    && !['search', 'correspondent', 'document_type', 'tag'].some((key) => params.has(key)));
  const allDocumentsOption = (
    <button type="button" className={`browser-rail-item browser-all-documents${!selectedView ? ' selected' : ''}`}
      aria-pressed={!selectedView} onClick={() => selectView('')}>
      <span className="browser-view-name">All documents</span>
      {showAllDocumentsCount && page ? <span className="browser-view-count" aria-label={`${page.count.toLocaleString('en-US')} ${page.count === 1 ? 'document' : 'documents'}`}>{page.count.toLocaleString('en-US')}</span> : null}
    </button>
  );

  return (
    <section className={`document-browser${viewsCollapsed ? ' browser-views-collapsed' : ''}${layout === 'split' ? ' browser-split-mode' : ''}`} aria-label="Browse documents">
      <aside className="browser-rail" aria-label="Document navigation">
        <div className="browser-rail-heading">
          {!viewsCollapsed ? <strong>Browse documents</strong> : null}
          <button type="button" className="document-workspace-collapse browser-rail-collapse"
            aria-label={viewsCollapsed ? 'Expand saved views' : 'Collapse saved views'}
            aria-expanded={!viewsCollapsed} aria-controls="browser-view-navigation"
            onClick={() => setViewsCollapsed((current) => !current)}>
            {viewsCollapsed ? <ChevronRight size={17} /> : <ChevronLeft size={17} />}
          </button>
        </div>
        <div id="browser-view-navigation" hidden={viewsCollapsed}>
        <label className="browser-label">Find a saved view
          <input type="search" value={viewSearch} onChange={(event) => setViewSearch(event.target.value)} placeholder="Find a view…" />
        </label>
        {allDocumentsOption}
        {catalogError ? <div role="alert"><p>{catalogError}</p><button className="btn" onClick={() => setCatalogRevision((current) => current + 1)}>Retry views</button></div> : null}
        {groupError ? <div role="alert"><p>View groups: {groupError}</p><button className="btn" onClick={() => setCatalogRevision((current) => current + 1)}>Retry groups</button></div> : null}
        {catalog ? <>
          {catalog.views.some((item) => item.show_on_dashboard === null || item.show_in_sidebar === null)
            ? <p>Paperless pin visibility is unavailable; all saved views are still listed below.</p> : null}
          {renderViewOptions()}
          <h3>Browse by</h3>
          <Link className="browser-rail-item" to="/correspondents-home">Correspondents</Link>
          <Link className="browser-rail-settings" to="/settings#view-groups">Manage view groups in Settings</Link>
        </> : !catalogError ? <p role="status">Loading views…</p> : null}
        </div>
      </aside>
      <div className="browser-main">
        <div className="browser-toolbar">
          <div className="browser-crumb">
            <span>Documents /</span>
            <Popover.Root>
              <Popover.Trigger asChild>
                <button type="button" className="browser-view-picker-trigger"
                  aria-label={`Choose document view: ${view?.name || (selectedView ? 'Saved view' : 'All documents')}`}>
                  {view?.name || (selectedView ? 'Saved view' : 'All documents')}
                  <ChevronDown size={14} aria-hidden="true" />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content className="browser-view-picker" sideOffset={6} align="start" collisionPadding={12}
                  aria-label="Choose a saved view">
                  <label className="browser-label">Find a view
                    <input type="search" aria-label="Find a view" value={viewSearch}
                      onChange={(event) => setViewSearch(event.target.value)} placeholder="Find a view…" />
                  </label>
                  <Popover.Close asChild>
                    {allDocumentsOption}
                  </Popover.Close>
                  {catalog ? renderViewOptions() : <p role="status">Loading views…</p>}
                  {catalog && !catalog.views.some((item) => item.name.toLocaleLowerCase().includes(filter))
                    && !groups.some((group) => group.name.toLocaleLowerCase().includes(filter))
                    ? <p>No saved views match “{viewSearch}”.</p> : null}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </div>
          <h2>{view?.name || (selectedView ? 'Saved view' : 'All documents')}</h2>
          <p>Paperless documents{selectedView ? ' · temporary refinements do not change this saved view' : ''}</p>
          {view && catalog?.paperless_browser_url ? <a className="browser-open-paperless"
            href={`${catalog.paperless_browser_url}/view/${view.id}`} target="_blank" rel="noreferrer"
            title="Open the saved view without temporary refinements">
            Open in Paperless <ExternalLink size={14} aria-hidden="true" />
          </a> : null}
          {layout !== 'split' ? <form className="browser-search" onSubmit={(event) => { event.preventDefault(); update({ search: query.trim() }); }}>
            <label className="browser-label">Search {view ? `within ${view.name}` : 'all documents'}
              <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search documents…" />
            </label>
            <button type="submit" className="btn">Search</button>
          </form> : null}
          <div className="browser-controls">
            {layout !== 'split' ? <>
            <label>Correspondent <select value={params.get('correspondent') || ''} onChange={(event) => update({ correspondent: event.target.value })}>
              <option value="">All correspondents</option>{catalog?.correspondents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            <label>Type <select value={params.get('document_type') || ''} onChange={(event) => update({ document_type: event.target.value })}>
              <option value="">All types</option>{catalog?.document_types.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            <div className="browser-tag-filter">
              <label htmlFor="browser-tag-filter">Tag</label>
              <TagSelect inputId="browser-tag-filter" catalog={catalog?.tags} value={selectedTag}
                emptyLabel="All tags" onChange={(tag) => update({ tag })} />
            </div>
            <label>Sort <select value={params.get('ordering') || ''} onChange={(event) => update({ ordering: event.target.value })}>
              <option value="">Created · newest (Default)</option><option value="-created">Created · newest</option><option value="created">Created · oldest</option>
              <option value="-added">Added · newest</option><option value="added">Added · oldest</option><option value="title">Title · A–Z</option><option value="-title">Title · Z–A</option>
              <option value="due-unavailable" disabled>Due date · unavailable</option>
            </select></label>
            </> : null}
            <button type="button" className="btn" onClick={() => selectView(selectedView)}>Reset refinements</button>
            <button type="button" className="btn" disabled={saveBusy || Boolean(selectedSeries)} onClick={() => void previewSave('create')}>Save as view</button>
            {selectedView ? <button type="button" className="btn" disabled={saveBusy || Boolean(selectedSeries)} onClick={() => void previewSave('update')}>Update view</button> : null}
          </div>
          {selectedSeries ? <p>Series membership is an OWL filter and cannot be saved in a Paperless view. Clear it to save a view.</p> : null}
          <div className="browser-active-filters" aria-label="Active refinements">
            {(['search', 'correspondent', 'series', 'document_type', 'tag', 'ordering'] as const).map((key) => {
              if (layout === 'split' && key !== 'search' && key !== 'ordering' && key !== 'series') return null;
              const value = params.get(key);
              if (!value) return null;
              const label = key === 'series' ? (seriesLabel?.id === value ? seriesLabel.label : 'Loading series…')
                : key === 'correspondent' ? names.correspondents.get(Number(value))
                : key === 'document_type' ? names.types.get(Number(value))
                  : key === 'tag' ? names.tags.get(Number(value)) : value;
              return <button type="button" className="browser-filter-chip" key={key}
                aria-label={`Clear ${key.replace('_', ' ')}: ${label || value}`}
                onClick={() => update({ [key]: '' })}>{label || value} <X size={13} aria-hidden="true" /></button>;
            })}
          </div>
          {saveNotice ? <p role="status">{saveNotice}</p> : null}
        </div>
        {saveMode ? <section className="browser-save-view" aria-label={saveMode === 'create' ? 'Save as view' : 'Update view'}>
          <h3>{saveMode === 'create' ? 'Save as a new Paperless view' : `Update ${view?.name || 'saved view'}`}</h3>
          {saveBusy && !saveState ? <p role="status">Checking Paperless view…</p> : null}
          {saveState?.query === requestQuery ? <>
            <p>{saveState.preview.filter_rules.length.toLocaleString('en-US')} saved rules · Sort: {saveState.preview.sort_field} ({saveState.preview.sort_reverse ? 'descending' : 'ascending'}). Existing rules are preserved.</p>
            {saveMode === 'create' ? <>
              <p>New views use your Paperless account’s default sharing and display settings.</p>
              <label className="browser-label">View name <input value={saveName} maxLength={128} onChange={(event) => setSaveName(event.target.value)} /></label>
            </> : <p>Paperless does not provide an atomic update; a concurrent edit could still be overwritten.</p>}
            {!saveState.preview.writes_enabled ? <p role="alert">Paperless writes are disabled in OWL.</p> : null}
            {saveMode === 'update' && saveState.preview.can_update !== true ? <p role="alert">Paperless did not confirm permission to update this view.</p> : null}
            <button type="button" className="btn" disabled={saveBusy || saveUncertain || saveStale || !saveState.preview.writes_enabled || (saveMode === 'create' ? !saveName.trim() : saveState.preview.can_update !== true)} onClick={() => void saveView()}>
              {saveBusy ? 'Saving…' : saveMode === 'create' ? 'Create view' : 'Save updates'}
            </button>{' '}
          </> : null}
          <button type="button" className="btn" disabled={saveBusy} onClick={() => { setSaveMode(null); setSaveState(null); }}>Cancel</button>
          {saveError && !saveUncertain ? <> <button type="button" className="btn" disabled={saveBusy} onClick={() => void previewSave(saveMode)}>Preview again</button></> : null}
          {saveError ? <p role="alert">{saveError}{saveUncertain ? ' Check Paperless before trying again.' : ' Adjust the selection or preview again.'}</p> : null}
        </section> : null}
        <div className="browser-results">
          <div className="browser-resultbar"><strong>{loading ? 'Loading documents…' : page ? `${page.count.toLocaleString('en-US')} ${page.count === 1 ? 'document' : 'documents'}` : 'Documents unavailable'}</strong>
            <div className="browser-controls">
              {layout !== 'split' ? <label>Preview size <select value={size} onChange={(event) => setSize(event.target.value)}><option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option></select></label> : null}
              {layout === 'list' ? <label>Group by <select aria-label="Group by" value={groupBy} onChange={(event) => {
                const option = GROUPING_OPTIONS.find((item) => item.value === event.target.value);
                if (option) setGroupBy(option.value);
              }}>{GROUPING_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}</select></label> : null}
              <BrowserLayoutControls layout={layout} onChange={changeLayout} showSplit />
            </div>
          </div>
          {layout !== 'split' && page?.results.length ? (
            <div className="browser-bulk-actions">
              <div className="browser-bulk-selection">
                <button type="button" className="btn" disabled={bulkDisabled}
                  onClick={() => setSelectedDocumentIds(allPageSelected
                    ? new Set()
                    : new Set(page.results.map((item) => item.id)))}>{allPageSelected ? 'Clear page selection' : 'Select page'}</button>
                <span>{selectedDocumentIds.size} selected on this page</span>
                {selectedDocumentIds.size ? (
                  <button type="button" className="btn" disabled={bulkDisabled}
                    onClick={() => setSelectedDocumentIds(new Set())}>Clear selection</button>
                ) : null}
                <CompareSelectedDocuments ids={[...selectedDocumentIds].filter((id) => selectedDocuments.some((item) => item.id === id))} disabled={bulkDisabled}
                  onDeleted={(id) => {
                    setSelectedDocumentIds((current) => new Set([...current].filter((item) => item !== id)));
                    setPageRevision((current) => current + 1);
                  }} />
              </div>
              {selectedDocumentIds.size ? (
                <>
                <div className="browser-bulk-controls">
                  <label>
                    Paperless action
                    <select aria-label="Paperless action" value={bulkMethod} disabled={bulkDisabled}
                      onChange={(event) => { setBulkMethod(event.target.value as BulkMethod); setBulkValue(''); setBulkCustomValue(''); }}>
                      <option value="set_correspondent">Set correspondent</option>
                      <option value="set_document_type">Set document type</option>
                      <option value="set_storage_path">Set storage path</option>
                      <option value="add_tag">Add tag</option>
                      <option value="remove_tag">Remove tag</option>
                      <option value="set_custom_field">Set custom field</option>
                      <option value="remove_custom_field">Remove custom field</option>
                    </select>
                  </label>
                  {bulkMethod === 'add_tag' || bulkMethod === 'remove_tag' ? <div className="browser-tag-filter">
                    <span>Value</span>
                    <TagSelect ariaLabel="Paperless action value" catalog={catalog?.tags} value={bulkValue} disabled={bulkDisabled}
                      emptyLabel="Choose a value" onChange={setBulkValue} />
                  </div> : <label>
                    {isCustomMethod ? 'Custom field' : 'Value'}
                    <select aria-label={isCustomMethod ? 'Custom field' : 'Paperless action value'} value={bulkValue}
                      disabled={bulkDisabled || (bulkMethod === 'set_storage_path' && storagePaths === null) || (isCustomMethod && bulkCustomFields === null)}
                      onChange={(event) => { setBulkValue(event.target.value); setBulkCustomValue(''); }}>
                      <option value="">{isCustomMethod ? 'Choose a field' : 'Choose a value'}</option>
                      {!isCustomMethod && bulkMethod.startsWith('set_') ? <option value="none">Clear value</option> : null}
                      {isCustomMethod
                        ? bulkCustomFields?.map((item) => <option key={item.id} value={item.id} disabled={!item.editable}>{item.name}{item.editable ? '' : item.data_type === 'documentlink' ? ' (not available for bulk editing)' : ' (read-only in OWL)'}</option>)
                        : bulkOptions.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                    </select>
                  </label>}
                  {bulkMethod === 'set_custom_field' && selectedCustomField ? (
                    <>
                      <label>
                        Custom field value
                        {selectedCustomField.data_type === 'select' || selectedCustomField.data_type === 'boolean' ? (
                          <select aria-label="Custom field value" value={bulkCustomValue} disabled={bulkDisabled}
                            onChange={(event) => setBulkCustomValue(event.target.value)}>
                            <option value="">Choose a value</option>
                            {selectedCustomField.data_type === 'boolean'
                              ? <><option value="true">Yes</option><option value="false">No</option></>
                              : selectedCustomField.options.map((option) => <option key={String(option.id)} value={String(option.id)}>{option.label}</option>)}
                          </select>
                        ) : selectedCustomField.data_type === 'longtext' ? (
                          <textarea aria-label="Custom field value" value={bulkCustomValue} disabled={bulkDisabled}
                            onChange={(event) => setBulkCustomValue(event.target.value)} />
                        ) : (
                          <input aria-label="Custom field value" value={bulkCustomValue} disabled={bulkDisabled}
                            aria-invalid={Boolean(bulkCustomValue && parsedCustomValue === null)}
                            type={selectedCustomField.data_type === 'date' ? 'date'
                              : ['integer', 'float', 'decimal'].includes(selectedCustomField.data_type || '') ? 'number'
                                : selectedCustomField.data_type === 'url' ? 'url' : 'text'}
                            step={['float', 'decimal'].includes(selectedCustomField.data_type || '') ? 'any' : undefined}
                            placeholder={selectedCustomField.data_type === 'monetary' ? 'e.g. USD12.30' : undefined}
                            onChange={(event) => setBulkCustomValue(event.target.value)} />
                        )}
                      </label>
                      {selectedCustomField.is_account_identifier ? <label>
                        Identifier type
                        <select aria-label="Identifier type" value={bulkIdentifierClass} disabled={bulkDisabled}
                          onChange={(event) => setBulkIdentifierClass(event.target.value as AccountIdentifierClass)}>
                          {ACCOUNT_IDENTIFIER_CLASSES.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
                        </select>
                      </label> : null}
                    </>
                  ) : null}
                  <button type="button" className="btn" disabled={bulkDisabled || !canApplyPaperless}
                    onClick={() => void runPaperlessBulkEdit()}>{bulkBusy === 'paperless' ? 'Submitting…' : 'Apply Paperless action'}</button>
                  {bulkMethod === 'remove_tag' ? <span>Paperless also removes descendant tags.</span> : null}
                  {bulkMethod === 'set_custom_field' && selectedCustomField ? <span>
                    This replaces the field value on every selected document.
                  </span> : null}
                  {bulkMethod === 'remove_custom_field' && selectedCustomField ? <span>
                    This removes the field and its value from every selected document.
                  </span> : null}
                  {bulkCustomFieldsError && isCustomMethod ? <span role="alert">Could not load custom fields: {bulkCustomFieldsError}
                    <button type="button" className="btn" onClick={() => setBulkCustomFieldsRevision((current) => current + 1)}>Retry</button>
                  </span> : null}
                  {storagePathsError && bulkMethod === 'set_storage_path' ? <span role="alert">Could not load storage paths: {storagePathsError}
                    <button type="button" className="btn" onClick={() => setStoragePathsRevision((current) => current + 1)}>Retry</button>
                  </span> : null}
                </div>
                <div className="browser-bulk-controls">
                  <strong className="browser-bulk-group-label">OWL actions</strong>
                  {bulkSeriesCorrespondent !== null ? (
                    <>
                      <label>
                        Assign to series
                        <select aria-label="Assign selected documents to series" value={eligibleBulkSeries.some((item) => item.id === bulkSeriesId) ? bulkSeriesId : ''}
                          disabled={bulkDisabled || bulkSeriesLoading || eligibleBulkSeries.length === 0}
                          onChange={(event) => setBulkSeriesId(event.target.value)}>
                          <option value="">{bulkSeriesLoading ? 'Loading series…' : 'Choose a series'}</option>
                          {eligibleBulkSeries.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
                        </select>
                      </label>
                      <button type="button" className="btn" disabled={!eligibleBulkSeries.some((item) => item.id === bulkSeriesId) || bulkDisabled}
                        onClick={() => void assignBulkSeries()}>{bulkBusy === 'series' ? 'Assigning…' : 'Assign series'}</button>
                      {bulkSeriesError ? <span role="alert">Could not load series: {bulkSeriesError}
                        <button type="button" className="btn" disabled={bulkDisabled}
                          onClick={() => setBulkSeriesRevision((current) => current + 1)}>Retry</button>
                      </span> : null}
                      {!bulkSeriesLoading && !bulkSeriesError && bulkSeries !== null && !eligibleBulkSeries.length
                        ? <span>No series are available for this correspondent.</span> : null}
                    </>
                  ) : <span>Assigning a series requires selected documents from the same correspondent.</span>}
                  <button type="button" className="btn" disabled={bulkDisabled}
                    onClick={() => void runBulkAnalysis('metadata')}>{bulkBusy === 'metadata' ? 'Analyzing metadata…' : 'Analyze metadata'}</button>
                  <button type="button" className="btn" disabled={bulkBusy !== null}
                    onClick={() => void runBulkAnalysis('actions')}>{bulkBusy === 'actions' ? 'Analyzing actions…' : 'Analyze actions'}</button>
                  <button type="button" className="btn" disabled={bulkDisabled}
                    onClick={() => setConfirmBulkChecks(true)}>{bulkBusy === 'checks' ? 'Analyzing checks…' : 'Check image analysis'}</button>
                </div>
                </>
              ) : null}
              {confirmBulkChecks ? <Modal title="Analyze check images" onClose={() => setConfirmBulkChecks(false)} footer={<>
                <Button onClick={() => setConfirmBulkChecks(false)}>Cancel</Button>
                <Button variant="primary" onClick={() => void runBulkChecks()}>Send first pages to AI</Button>
              </>}>
                <p>This sends the saved first-page image of each of {selectedDocuments.length} selected documents,
                  including sensitive information visible on it, to OWL&apos;s configured AI gateway and its model provider.
                  Only use a route you trust.</p>
                {nonCheckPaidCount ? <p>{nonCheckPaidCount} selected {nonCheckPaidCount === 1 ? 'document is' : 'documents are'} not
                  classified as Check-Paid or have no known type. Continue only if they contain checks.</p> : null}
                <p>Suggestions are saved for later review and do not change metadata or complete payments. Leaving this page
                  cancels unfinished extractions. Only one identifiable check on each first page can be analyzed.</p>
              </Modal> : null}
              {batchChecks.length ? <section aria-label="Check image analysis results">
                <p role="status" aria-live="polite">
                  Check image analysis: {batchChecks.filter((item) => item.done).length} of {batchChecks.length} finished.
                </p>
                <ul>{batchChecks.map((item) => <li key={item.id}>
                  {item.success ? <Link to={`/document-views/${item.id}`}>Review {item.title}</Link> : <strong>{item.title}</strong>}
                  {' — '}{item.status}
                </li>)}</ul>
              </section> : null}
            </div>
          ) : null}
          {bulkTaskId ? <p role="status">Paperless bulk edit queued (task {bulkTaskId}). Waiting for completion.</p> : null}
          {bulkMessage ? <p role="status" aria-live="polite">{bulkMessage}</p> : null}
          {bulkTaskError ? <p role="alert">{bulkTaskError} <button type="button" className="btn"
            onClick={() => setBulkTaskRevision((current) => current + 1)}>Check task again</button></p> : null}
          {bulkUnconfirmed && !bulkMessage ? <p role="alert">A Paperless bulk edit may have been submitted. Check Paperless tasks before trying again.</p> : null}
          {bulkUnconfirmed ? <button type="button" className="btn" onClick={() => { sessionStorage.removeItem(BULK_UNCONFIRMED_KEY); setBulkUnconfirmed(false); setBulkMessage(''); operations.dismiss(PAPERLESS_OPERATION); }}>
            I checked Paperless
          </button> : null}
          {layout !== 'split' && pageError ? <div role="alert"><p>{pageError}</p><button className="btn" onClick={() => setPageRevision((current) => current + 1)}>Retry documents</button></div> : null}
          {indicatorError ? <p role="status">{indicatorError} <button type="button" className="btn" onClick={() => setIndicatorRevision((current) => current + 1)}>Retry</button></p> : null}
          {ocrIndicators.error ? <p role="status">OCR indicators are unavailable. <button type="button" className="btn" onClick={ocrIndicators.retry}>Retry OCR indicators</button></p> : null}
          {(layout === 'list' || layout === 'split') && groupingLoading ? <p role="status">Loading group information…</p> : null}
          {(layout === 'list' || layout === 'split') && groupingError ? <p role="alert">
            Group information unavailable; showing ungrouped results. {groupingError}{' '}
            <button type="button" className="btn" onClick={() => setGroupingRevision((current) => current + 1)}>Retry grouping</button>
          </p> : null}
          {page?.custom_fields_available === false ? <p role="status">Paperless custom fields are unavailable for this page.</p> : null}
          {layout !== 'split' && loading ? <LoadingSkeleton label="Loading documents…" variant={layout === 'grid' ? 'cards' : 'documents'} /> : null}
          {layout !== 'split' && !loading && page && !page.results.length ? <p>No documents match these criteria.</p> : null}
          {!loading && page && layout !== 'split' ? <div className={`browser-documents ${layout} ${size}${selectedDocumentIds.size ? ' has-selection' : ''}`}>
            {groupedDocuments.map((group) => <Fragment key={group.key}>
              {activeGroupBy !== 'none' ? <h3 className="browser-group-heading">
                <button type="button" aria-expanded={!groupCollapsed(group.key)}
                  aria-controls={groupContentId(group.key)} aria-label={`${groupCollapsed(group.key) ? 'Expand' : 'Collapse'} ${group.label}`}
                  onClick={() => toggleGroup(group.key)}>
                  <ChevronDown className={groupCollapsed(group.key) ? 'is-collapsed' : ''} size={17} aria-hidden="true" />
                  <span>{group.label}</span>
                </button>
                <span className="browser-group-count">{group.documents.length.toLocaleString('en-US')}</span>
              </h3> : null}
              <div id={activeGroupBy !== 'none' ? groupContentId(group.key) : undefined}
                className="browser-group-items" hidden={activeGroupBy !== 'none' && groupCollapsed(group.key)}>
                {group.documents.map((document) => {
              const { paidTag, paidField, fields } = documentEvidence(document, names.tags, document.document_type ? names.types.get(document.document_type) || '' : '');
              return <BrowserDocumentCard key={document.id} title={document.title}
                selected={selectedDocumentIds.has(document.id)} disabled={bulkDisabled}
                onSelectionChange={(checked, event) => setDocumentSelection(document.id, checked, event)}
                thumbnail={<DocumentThumbnail document={document} target={`/document-views/${document.id}?${documentQuery.toString()}`}
                selectionCount={selectedDocumentIds.size} selected={selectedDocumentIds.has(document.id)} disabled={bulkDisabled}
                onToggle={(event) => setDocumentSelection(document.id, !selectedDocumentIds.has(document.id), event)} />}>
                <Link className="browser-document-title" to={`/document-views/${document.id}?${documentQuery.toString()}`}>{document.title}</Link>
                {attention.includes(document.id) ? <p className="browser-attention">Needs attention · Open OWL action</p> : null}
                {ocrIndicators.attention.has(document.id) ? <p className="browser-attention">OCR needs review</p> : null}
                <p>{document.created || 'Date not set'}{document.document_type ? ` · ${names.types.get(document.document_type) || `Type #${document.document_type}`}` : ''}</p>
                {document.correspondent ? <Link to={`/correspondents-home/${document.correspondent}`}>{names.correspondents.get(document.correspondent) || `Correspondent #${document.correspondent}`}</Link> : null}
                {paidTag ? <p>PAID tag in Paperless</p> : paidField ? <p>Paid · Paperless field</p> : null}
                {fields.map((field) => (
                  <p key={`${field.label}-${String(field.value)}`}>{field.label}: {field.label === 'Amount'
                    ? formatDocumentCurrency(String(field.value), document.currency, defaultCurrency) || String(field.value) : String(field.value)}</p>
                ))}
                {document.tags?.length ? <TagList tags={document.tags} catalog={catalog?.tags} focusable className="browser-tags" /> : null}
            </BrowserDocumentCard>;
              })}
              </div>
            </Fragment>)}
          </div> : null}
          {layout === 'split' ? <div className="browser-split">
            <nav className="browser-split-list" aria-label="Documents in this view">
              <div className="document-workspace-tools">
                <WorkspaceQueueControls
                  search={{ value: query, placeholder: 'Search documents', ariaLabel: 'Search documents',
                    onChange: setQuery, onSubmit: (value) => {
                      if (!update({ search: value.trim() }) && !value) setQuery(params.get('search') || '');
                    } }}
                  filterLabel="Filter documents"
                  filterGroups={filters.map(({ key, label, items }) => ({
                    label, mode: 'single' as const, selected: params.get(key) || '',
                    options: [{ value: '', label: `All ${label.toLowerCase()}s` }, ...items.map((item) => ({ value: String(item.id), label: item.name }))],
                    onSelect: (value: string) => update({ [key]: value }),
                    content: key === 'tag' ? <TagSelect ariaLabel="Tag filter" catalog={catalog?.tags} value={selectedTag}
                      emptyLabel="All tags" onChange={(tag) => update({ tag })} /> : undefined,
                  }))}
                  activeFilters={filters.flatMap(({ key, label, items }) => {
                    const value = params.get(key);
                    return value ? [{ key, label: `${label}: ${items.find((item) => String(item.id) === value)?.name || `#${value}`}`, onRemove: () => update({ [key]: '' }) }] : [];
                  })}
                  onClearFilters={() => update({ correspondent: '', series: '', document_type: '', tag: '' })}
                  sort={{ value: params.get('ordering') || '', options: [
                    { value: '', label: 'Created · newest (Default)' }, { value: '-created', label: 'Created · newest' }, { value: 'created', label: 'Created · oldest' },
                    { value: '-added', label: 'Added · newest' }, { value: 'added', label: 'Added · oldest' },
                    { value: 'title', label: 'Title · A–Z' }, { value: '-title', label: 'Title · Z–A' },
                  ], onChange: (value) => update({ ordering: value }) }}
                  grouping={{ value: groupBy, options: GROUPING_OPTIONS, onChange: (value) => {
                    const option = GROUPING_OPTIONS.find((item) => item.value === value);
                    if (option) setGroupBy(option.value);
                  } }}
                />
              </div>
              <div className="document-workspace-queue" ref={splitQueueRef}>
              {loading ? <LoadingSkeleton label="Loading documents…" variant="documents" /> : null}
              {pageError ? <div role="alert"><p>{pageError}</p><button className="btn" onClick={() => setPageRevision((current) => current + 1)}>Retry documents</button></div> : null}
              {!loading && page && !splitDocuments.length && !splitNextPage ? <p>No documents match these criteria.</p> : null}
              {!loading && page && !pageError ? groupedDocuments.map((group) => <Fragment key={group.key}>
                {activeGroupBy !== 'none' ? <h3 className="browser-group-heading">
                  <button type="button" aria-expanded={!groupCollapsed(group.key)}
                    aria-controls={groupContentId(group.key)} aria-label={`${groupCollapsed(group.key) ? 'Expand' : 'Collapse'} ${group.label}`}
                    onClick={() => toggleGroup(group.key)}>
                    <ChevronDown className={groupCollapsed(group.key) ? 'is-collapsed' : ''} size={17} aria-hidden="true" />
                    <span>{group.label}</span>
                  </button>
                  <span className="browser-group-count">{group.documents.length.toLocaleString('en-US')}</span>
                </h3> : null}
                <div id={activeGroupBy !== 'none' ? groupContentId(group.key) : undefined}
                  className="browser-group-items" hidden={activeGroupBy !== 'none' && groupCollapsed(group.key)}>
                  {group.documents.map((document) => <DocumentQueueItem
                    key={document.id} document={document} selected={selectedDocument === document.id}
                    correspondent={document.correspondent ? names.correspondents.get(document.correspondent) || `Correspondent #${document.correspondent}` : 'Correspondent not set'}
                    documentType={document.document_type ? names.types.get(document.document_type) || `Type #${document.document_type}` : 'Type not set'}
                    tagNames={names.tags} tagCatalog={catalog?.tags} needsAttention={attention.includes(document.id)}
                    ocrAttention={ocrIndicators.attention.has(document.id)}
                    onSelect={() => { if (document.id !== selectedDocument && canLeaveDetail()) setSelectedDocument(document.id); }}
                  />)}
                </div>
              </Fragment>) : null}
              </div>
              {!loading && page ? <div className="browser-split-load-status">
                <span>Showing {splitDocuments.length.toLocaleString('en-US')} of {page.count.toLocaleString('en-US')} documents</span>
                {splitLoadMoreError ? <p role="alert">{splitLoadMoreError}</p> : null}
                {splitNextPage ? <button ref={splitLoadMoreRef} type="button" className="btn" disabled={splitLoadingMore}
                  onClick={() => void loadSplitPage('next')}>{splitLoadingMore ? 'Loading…' : splitLoadMoreError ? 'Retry loading' : 'Load more'}</button> : null}
              </div> : null}
            </nav>
            <div className="browser-split-detail">
              {!loading && !pageError && selectedDocument !== null && orderedDocuments.some((item) => item.id === selectedDocument)
                ? <BrowseDocument key={selectedDocument} documentId={selectedDocument} embedded onDirtyChange={setDetailDirty}
                  onDeleted={() => removeDeletedDocument(selectedDocument)}
                  navigation={{
                    previous: selectedIndex > 0 || splitFirstPage > 1,
                    next: selectedIndex < orderedDocuments.length - 1 || Boolean(splitNextPage),
                    onPrevious: () => moveDocument(-1),
                    onNext: () => moveDocument(1),
                  }} />
                : <p className="browser-split-placeholder">Select a document to see its details.</p>}
            </div>
          </div> : null}
          {layout !== 'split' && !loading && page ? <BrowserPagination pageNumber={selectedPage} totalPages={totalPages}
            nextPage={page.next_page ?? null} label="Document pages" onChange={(value) => update({ page: String(value) }, false)} /> : null}
        </div>
      </div>
    </section>
  );
}
