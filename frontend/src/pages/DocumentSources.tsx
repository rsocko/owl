import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  ChevronDown,
  ChevronRight,
  FileText,
  Filter,
  FolderSearch,
  Link2,
  LoaderCircle,
  Plus,
  Search,
  SlidersHorizontal,
  Sparkles,
  RefreshCw,
  Unlink,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button, Toast } from '../components/ui';
import { SourceDocumentInspector, SourceDocumentList } from '../components/SourceDocumentEvidence';
import { endpoints } from '../lib/api';
import { accountSuffix, relationshipLabel } from '../lib/tyrionRelationships';
import {
  formatDate,
  humanize,
  sourceDocumentCount,
  type DocumentExpectation,
  type DocumentSeries,
  type DocumentSource,
  type ExternalSignal,
  type SeriesAnalysisResult,
  type SeriesAnalysisSuggestion,
  type SourceDisposition,
  type SourceDocument,
} from '../lib/documentSources';

type SourceMode = 'review' | 'signals' | 'directory';
type FilterState = {
  reason: string;
  disposition: string;
  evidence: string;
  relationship: string;
};

const EMPTY_FILTERS: FilterState = {
  reason: '',
  disposition: '',
  evidence: '',
  relationship: '',
};

const DISPOSITIONS: Array<{ value: SourceDisposition; label: string; description: string }> = [
  {
    value: 'expectations_configured',
    label: 'Expectations configured',
    description: 'One or more confirmed document expectations intentionally exist.',
  },
  {
    value: 'no_series_expected',
    label: 'No series expected',
    description: 'Documents from this correspondent are isolated or one-off.',
  },
  {
    value: 'waiting_for_history',
    label: 'Waiting for more history',
    description: 'Evidence is too sparse; revisit after more history or on a chosen date.',
  },
  {
    value: 'ignored_retired',
    label: 'Ignored or retired',
    description: 'Keep the audit history but remove this source from active intelligence.',
  },
];

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The Document Sources workspace could not complete the request.';
}

function sourceReason(source: DocumentSource): string {
  if (source.reopen_reasons.length === 0) return 'Manual review';
  return source.reopen_reasons.map(humanize).join(', ');
}

function sourceRelationshipCount(sourceId: number, signals: ExternalSignal[]): number {
  return signals.filter((signal) => signal.relationship?.source_correspondent_id === sourceId).length;
}

function normalizeMatchText(value: string): string {
  return value
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

function bigramSimilarity(left: string, right: string): number {
  const a = normalizeMatchText(left);
  const b = normalizeMatchText(right);
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.includes(b) || b.includes(a)) return Math.min(a.length, b.length) / Math.max(a.length, b.length);

  const bigrams = (value: string) => {
    const result = new Map<string, number>();
    for (let index = 0; index < value.length - 1; index += 1) {
      const pair = value.slice(index, index + 2);
      result.set(pair, (result.get(pair) ?? 0) + 1);
    }
    return result;
  };
  const leftPairs = bigrams(a);
  const rightPairs = bigrams(b);
  let overlap = 0;
  leftPairs.forEach((count, pair) => {
    overlap += Math.min(count, rightPairs.get(pair) ?? 0);
  });
  return (2 * overlap) / Math.max(1, a.length + b.length - 2);
}

function sourceMatchScore(source: DocumentSource, signal: ExternalSignal): number {
  const sourceNames = [source.current_name, ...source.aliases];
  const institutionName = signal.institution_name;
  return institutionName
    ? Math.max(...sourceNames.map((name) => bigramSimilarity(name, institutionName)))
    : 0;
}

function SourceTypeahead({
  signal,
  sources,
  sourceId,
  onChange,
}: {
  signal: ExternalSignal;
  sources: DocumentSource[];
  sourceId: string;
  onChange: (sourceId: string) => void;
}) {
  const activeSources = useMemo(() => sources.filter((source) => source.lifecycle === 'active'), [sources]);
  const rankedSources = useMemo(() => activeSources
    .map((source) => ({ source, score: sourceMatchScore(source, signal) }))
    .sort((left, right) => right.score - left.score || left.source.current_name.localeCompare(right.source.current_name)), [activeSources, signal]);
  const recommended = rankedSources[0]?.score >= 0.55 ? rankedSources[0] : null;
  const exactInstitutionMatch = recommended && signal.institution_name
    ? [recommended.source.current_name, ...recommended.source.aliases]
        .some((name) => normalizeMatchText(name) === normalizeMatchText(signal.institution_name!))
    : false;
  const selectedSource = activeSources.find((source) => source.correspondent_id.toString() === sourceId) ?? null;
  const [query, setQuery] = useState(selectedSource?.current_name ?? '');
  const [open, setOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxId = `signal-source-options-${signal.id.replace(/[^a-zA-Z0-9_-]/g, '-')}`;

  const visibleSources = useMemo(() => {
    const normalizedQuery = normalizeMatchText(query);
    if (!normalizedQuery || selectedSource?.current_name === query) return rankedSources.slice(0, 8);
    return rankedSources
      .map((item) => ({
        ...item,
        queryScore: Math.max(
          bigramSimilarity(item.source.current_name, normalizedQuery),
          ...item.source.aliases.map((alias) => bigramSimilarity(alias, normalizedQuery)),
        ),
      }))
      .filter((item) => item.queryScore >= 0.3)
      .sort((left, right) => right.queryScore - left.queryScore || right.score - left.score)
      .slice(0, 8);
  }, [query, rankedSources, selectedSource]);

  useEffect(() => {
    setQuery('');
    setActiveIndex(0);
  }, [signal.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (sourceId) {
      setQuery(activeSources.find((source) => source.correspondent_id.toString() === sourceId)?.current_name ?? '');
    }
  }, [activeSources, sourceId]);

  const selectSource = (source: DocumentSource) => {
    onChange(source.correspondent_id.toString());
    setQuery(source.current_name);
    setOpen(false);
  };

  return (
    <div className="source-typeahead">
      <label htmlFor={`${listboxId}-input`}>Document source</label>
      <div className="source-typeahead-control">
        <Search aria-hidden="true" />
        <input
          ref={inputRef}
          id={`${listboxId}-input`}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={open}
          aria-controls={listboxId}
          aria-activedescendant={open && visibleSources[activeIndex] ? `${listboxId}-${visibleSources[activeIndex].source.correspondent_id}` : undefined}
          autoComplete="off"
          placeholder="Search Paperless correspondents"
          value={query}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onChange={(event) => {
            setQuery(event.target.value);
            onChange('');
            setActiveIndex(0);
            setOpen(true);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setOpen(true);
              setActiveIndex((current) => Math.min(current + 1, visibleSources.length - 1));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActiveIndex((current) => Math.max(current - 1, 0));
            } else if (event.key === 'Enter' && open && visibleSources[activeIndex]) {
              event.preventDefault();
              selectSource(visibleSources[activeIndex].source);
            } else if (event.key === 'Escape') {
              setOpen(false);
              setQuery(selectedSource?.current_name ?? '');
            }
          }}
        />
        <button type="button" aria-label="Show Paperless correspondents" onClick={() => { setOpen((current) => !current); inputRef.current?.focus(); }}>
          <ChevronDown aria-hidden="true" />
        </button>
      </div>
      {recommended ? (
        <p className="source-typeahead-hint">
          Possible correspondent: <strong>{recommended.source.current_name}</strong>
          <span>{exactInstitutionMatch ? 'Institution-name text match · verify before linking' : 'Closest institution-name text match · verify before linking'}</span>
        </p>
      ) : null}
      {open ? (
        <div className="source-typeahead-options" id={listboxId} role="listbox">
          {visibleSources.length > 0 ? visibleSources.map(({ source }, index) => {
            const isRecommended = source.correspondent_id === recommended?.source.correspondent_id;
            const isSelected = source.correspondent_id.toString() === sourceId;
            return (
              <button
                type="button"
                id={`${listboxId}-${source.correspondent_id}`}
                role="option"
                aria-selected={isSelected}
                className={[isSelected ? 'selected' : '', index === activeIndex ? 'active' : ''].filter(Boolean).join(' ')}
                key={source.correspondent_id}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => selectSource(source)}
              >
                <span>
                  <strong>{source.current_name}</strong>
                  <small>Paperless #{source.correspondent_id}{source.aliases.length > 0 ? ` · Also known as ${source.aliases.join(', ')}` : ''}</small>
                </span>
                {isRecommended ? <em>Suggested</em> : null}
                {isSelected ? <Check aria-hidden="true" /> : null}
              </button>
            );
          }) : <p>No Paperless correspondents match “{query}”.</p>}
        </div>
      ) : null}
    </div>
  );
}

function FilterPopover({
  filters,
  onChange,
  onClose,
}: {
  filters: FilterState;
  onChange: (filters: FilterState) => void;
  onClose: () => void;
}) {
  const update = (key: keyof FilterState, value: string) => onChange({ ...filters, [key]: value });
  return (
    <div className="sources-filter-popover" role="dialog" aria-label="Filter document sources">
      <header>
        <strong>Filter document sources</strong>
        <button type="button" onClick={() => onChange(EMPTY_FILTERS)}>Clear</button>
      </header>
      <label>
        Review reason
        <select value={filters.reason} onChange={(event) => update('reason', event.target.value)}>
          <option value="">Any reason</option>
          <option value="new_source">New correspondent</option>
          <option value="repeatable_pattern_detected">New pattern detected</option>
          <option value="new_document">New document</option>
          <option value="waiting_revisit_due">Revisit due</option>
          <option value="external_relationship_proposed">External relationship proposed</option>
        </select>
      </label>
      <label>
        Disposition
        <select value={filters.disposition} onChange={(event) => update('disposition', event.target.value)}>
          <option value="">Any disposition</option>
          <option value="unresolved">No durable disposition</option>
          {DISPOSITIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
        </select>
      </label>
      <label>
        Evidence
        <select value={filters.evidence} onChange={(event) => update('evidence', event.target.value)}>
          <option value="">Any evidence</option>
          <option value="none">No reviewed documents</option>
          <option value="single">Single document</option>
          <option value="series">Reviewed series</option>
          <option value="multiple">Multiple documents</option>
        </select>
      </label>
      <label>
        System relationship
        <select value={filters.relationship} onChange={(event) => update('relationship', event.target.value)}>
          <option value="">Any relationship</option>
          <option value="tyrion">Tyrion linked</option>
          <option value="paperless">Paperless only</option>
        </select>
      </label>
      <Button variant="primary" onClick={onClose}>Apply filters</Button>
    </div>
  );
}

function SourceRail({
  mode,
  signalFilter,
  onSignalFilterChange,
  onModeChange,
  sources,
  signals,
  series,
  selectedSourceId,
  selectedSignalId,
  onSelectSource,
  onSelectSignal,
  onSync,
  syncing,
  loading,
}: {
  mode: SourceMode;
  signalFilter: string;
  onSignalFilterChange: (filter: string) => void;
  onModeChange: (mode: SourceMode) => void;
  sources: DocumentSource[];
  signals: ExternalSignal[];
  series: DocumentSeries[];
  selectedSourceId: number | null;
  selectedSignalId: string | null;
  onSelectSource: (id: number) => void;
  onSelectSignal: (id: string) => void;
  onSync: () => void;
  syncing: boolean;
  loading: boolean;
}) {
  const [search, setSearch] = useState('');
  const [filters, setFilters] = useState<FilterState>(EMPTY_FILTERS);
  const [filterOpen, setFilterOpen] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const activeFilterCount = Object.values(filters).filter(Boolean).length;

  const visibleSources = useMemo(() => {
    const normalized = search.trim().toLowerCase();
    return sources.filter((source) => {
      if (mode === 'review' && source.review_state !== 'needs_review') return false;
      if (normalized && ![source.current_name, ...source.aliases].some((value) => value.toLowerCase().includes(normalized))) {
        return false;
      }
      if (filters.reason && !source.reopen_reasons.includes(filters.reason as never)) return false;
      if (filters.disposition === 'unresolved' && source.disposition !== null) return false;
      if (filters.disposition && filters.disposition !== 'unresolved' && source.disposition !== filters.disposition) return false;
      const count = sourceDocumentCount(source.correspondent_id, series);
      const hasSeries = series.some((item) => item.source_correspondent_id === source.correspondent_id);
      if (filters.evidence === 'none' && count !== 0) return false;
      if (filters.evidence === 'single' && count !== 1) return false;
      if (filters.evidence === 'multiple' && count < 2) return false;
      if (filters.evidence === 'series' && !hasSeries) return false;
      const links = sourceRelationshipCount(source.correspondent_id, signals);
      if (filters.relationship === 'tyrion' && links === 0) return false;
      if (filters.relationship === 'paperless' && links > 0) return false;
      return true;
    });
  }, [filters, mode, search, series, signals, sources]);

  const visibleSignals = useMemo(() => {
    const normalized = search.trim().toLowerCase();
    return signals.filter((signal) => {
      const status = signal.relationship?.resolution ?? 'unresolved';
      if (signalFilter === 'open' && (!signal.active || !['unresolved', 'deferred'].includes(status))) return false;
      if (signalFilter === 'linked' && status !== 'linked') return false;
      if (signalFilter === 'not_expected' && status !== 'not_expected') return false;
      return !normalized || [
        signal.display_hint,
        signal.account_name,
        signal.institution_name,
        signal.account_last_four,
      ].some((value) => value?.toLowerCase().includes(normalized));
    });
  }, [search, signalFilter, signals]);

  const navigateList = (direction: 1 | -1) => {
    if (mode === 'signals') {
      const current = visibleSignals.findIndex((item) => item.id === selectedSignalId);
      const next = visibleSignals[Math.max(0, Math.min(visibleSignals.length - 1, current + direction))];
      if (next) onSelectSignal(next.id);
      return;
    }
    const current = visibleSources.findIndex((item) => item.correspondent_id === selectedSourceId);
    const next = visibleSources[Math.max(0, Math.min(visibleSources.length - 1, current + direction))];
    if (next) onSelectSource(next.correspondent_id);
  };

  return (
    <aside className="sources-rail" aria-label="Document source queue">
      <header className="sources-rail-heading">
        <div>
          <h1>{mode === 'signals' ? 'Tyrion relationships' : 'Document Sources'}</h1>
          <p>{mode === 'review' ? `${visibleSources.length} correspondents need review` : mode === 'signals' ? `${visibleSignals.length} ${visibleSignals.length === 1 ? 'signal' : 'signals'} in this view` : `${visibleSources.length} Paperless correspondents`}</p>
        </div>
        {mode !== 'signals' ? <button type="button" className="sources-sync" onClick={onSync} disabled={syncing} aria-label="Sync Paperless correspondents">
          <RefreshCw className={syncing ? 'spin' : ''} />
        </button> : null}
      </header>
      <div className="sources-rail-tools">
        <div className="sources-mode-switch" role="group" aria-label="Document source mode">
          <button className={mode === 'review' ? 'active' : ''} onClick={() => onModeChange('review')} type="button">
            Needs review <span>{sources.filter((item) => item.review_state === 'needs_review').length}</span>
          </button>
          <button className={mode === 'signals' ? 'active' : ''} onClick={() => onModeChange('signals')} type="button">
            Tyrion <span>{signals.filter((item) => item.active && ['unresolved', 'deferred'].includes(item.relationship?.resolution ?? 'unresolved')).length}</span>
          </button>
          <button className={mode === 'directory' ? 'active' : ''} onClick={() => onModeChange('directory')} type="button">
            All correspondents <span>{sources.length}</span>
          </button>
        </div>
        {mode === 'signals' ? (
          <label className="signal-filter">
            Show relationships
            <select value={signalFilter} onChange={(event) => onSignalFilterChange(event.target.value)}>
              <option value="open">Needs review or deferred</option>
              <option value="all">All relationships</option>
              <option value="linked">Linked</option>
              <option value="not_expected">No document relationship</option>
            </select>
          </label>
        ) : null}
        <div className="sources-search-row">
          <label className="sources-search">
            <Search aria-hidden="true" />
            <input
              type="search"
              aria-label={mode === 'signals' ? 'Search external signals' : 'Search document sources'}
              placeholder={mode === 'signals' ? 'Find account or obligation' : 'Find correspondent or series'}
              value={search}
              onChange={(event) => setSearch(event.target.value)}
            />
          </label>
          {mode !== 'signals' ? (
            <div className="sources-filter-wrap">
              <button
                className="sources-filter-trigger"
                type="button"
                aria-label="Filter document sources"
                aria-expanded={filterOpen}
                onClick={() => setFilterOpen((open) => !open)}
              >
                <Filter aria-hidden="true" />
                {activeFilterCount > 0 ? <span>{activeFilterCount}</span> : null}
              </button>
              {filterOpen ? <FilterPopover filters={filters} onChange={setFilters} onClose={() => setFilterOpen(false)} /> : null}
            </div>
          ) : null}
        </div>
      </div>
      <div className="sources-list-label">
        <span>{mode === 'review' ? 'Correspondents needing review' : mode === 'signals' ? signalFilter === 'open' ? 'Signals needing reconciliation' : 'Tyrion relationship records' : 'Paperless correspondent directory'}</span>
        <span><ArrowUp /> <ArrowDown /> navigate</span>
      </div>
      <div
        className="sources-list"
        ref={listRef}
        tabIndex={0}
        onKeyDown={(event) => {
          if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            navigateList(event.key === 'ArrowDown' ? 1 : -1);
          }
        }}
      >
        {loading ? (
          Array.from({ length: 6 }).map((_, index) => <div className="sources-list-skeleton" key={index} />)
        ) : mode === 'signals' ? (
          visibleSignals.length > 0 ? visibleSignals.map((signal) => (
            <button
              type="button"
              className={`source-list-item ${selectedSignalId === signal.id ? 'active' : ''}`}
              key={signal.id}
              onClick={() => onSelectSignal(signal.id)}
            >
              <span>
                <strong>{signal.display_hint}</strong>
                <small>{signal.kind === 'accountStatementCandidate' ? 'Tyrion account' : 'Tyrion obligation'} · {signal.active ? 'Active evidence' : 'Inactive evidence'}</small>
                <small>{humanize(signal.relationship?.resolution ?? 'unresolved')}{signal.relationship?.source_correspondent_id
                  ? ` · ${sources.find((source) => source.correspondent_id === signal.relationship?.source_correspondent_id)?.current_name ?? 'Correspondent linked'}`
                  : ''}{signal.relationship?.series_ids?.length ? ` · ${signal.relationship.series_ids.length} series` : ''}</small>
                {signal.relationship?.resolution === 'deferred' ? <small>Revisit {formatDate(signal.relationship.revisit_date)}</small> : null}
              </span>
              <span className="source-list-badge signal">{signal.active ? 'Signal' : 'History'}</span>
            </button>
          )) : <QueueEmpty title="No external signals match" body="Clear the search or wait for new Tyrion evidence." />
        ) : visibleSources.length > 0 ? visibleSources.map((source) => {
          const count = sourceDocumentCount(source.correspondent_id, series);
          const links = sourceRelationshipCount(source.correspondent_id, signals);
          return (
            <button
              type="button"
              className={`source-list-item ${selectedSourceId === source.correspondent_id ? 'active' : ''}`}
              key={source.correspondent_id}
              onClick={() => onSelectSource(source.correspondent_id)}
            >
              <span>
                <strong>{source.current_name}</strong>
                <small>{source.review_state === 'needs_review' ? sourceReason(source) : humanize(source.disposition ?? 'not reviewed')}</small>
                <small>{count} reviewed {count === 1 ? 'document' : 'documents'} · {links > 0 ? `${links} Tyrion ${links === 1 ? 'link' : 'links'}` : 'Paperless only'}</small>
              </span>
              <span className={`source-list-badge ${source.review_state === 'resolved' ? 'resolved' : ''}`}>
                {source.review_state === 'needs_review' ? 'Review' : 'Done'}
              </span>
            </button>
          );
        }) : <QueueEmpty title="No document sources match" body="Clear search or filters to restore the queue." />}
      </div>
      <footer className="sources-rail-footer">
        {mode === 'review'
          ? 'This queue contains only new or materially changed correspondents.'
          : mode === 'signals'
            ? 'Tyrion supplies advisory evidence. OWL owns every reviewed relationship.'
            : 'The full Paperless directory includes intentionally inactive and one-off sources.'}
      </footer>
    </aside>
  );
}

function QueueEmpty({ title, body }: { title: string; body: string }) {
  return (
    <div className="sources-queue-empty">
      <Search aria-hidden="true" />
      <strong>{title}</strong>
      <span>{body}</span>
    </div>
  );
}

function AnalysisCandidate({
  suggestion,
  analysis,
  sourceName,
  busy,
  creating,
  dismissing,
  onConfirm,
  onDismiss,
  series,
  onPreview,
  selected,
  onSelect,
  combined = false,
}: {
  suggestion: SeriesAnalysisSuggestion;
  analysis: SeriesAnalysisResult;
  sourceName: string;
  busy: boolean;
  creating: boolean;
  dismissing: boolean;
  onConfirm: (suggestion: SeriesAnalysisSuggestion, targetId?: string) => void;
  onDismiss: (suggestion: SeriesAnalysisSuggestion) => void;
  series: DocumentSeries[];
  onPreview: (document: SourceDocument) => void;
  selected?: boolean;
  onSelect?: () => void;
  combined?: boolean;
}) {
  const [expanded, setExpanded] = useState(combined);
  const [selectedDocumentIds, setSelectedDocumentIds] = useState(suggestion.document_ids);
  const documents = suggestion.document_ids
    .map((documentId) => analysis.documents.find((document) => document.id === documentId))
    .filter((document): document is SeriesAnalysisResult['documents'][number] => Boolean(document));
  const confidence = suggestion.evidence.confidence;
  const candidateName = suggestion.series_discriminator === 'default'
    ? `${sourceName} documents`
    : humanize(suggestion.series_discriminator);
  const [name, setName] = useState(candidateName);
  const [targetId, setTargetId] = useState('');
  const target = series.find((item) => item.id === targetId);
  const targetDocuments = target
    ? analysis.documents.filter((document) => target.document_ids.includes(document.id)).slice(0, 3)
    : [];

  return (
    <article className="source-analysis-candidate">
      <header>
        <div>
          {onSelect ? <label className="source-candidate-select">
            <input type="checkbox" checked={selected} disabled={busy} onChange={onSelect} />
            Include in combined review
          </label> : null}
          <strong>{candidateName}</strong>
          <span>
            {humanize(suggestion.kind)} · {suggestion.document_ids.length} documents
            {confidence == null ? '' : ` · ${Math.round(confidence * 100)}% cadence confidence`}
          </span>
          <small className="source-candidate-evidence">
            Grouping: {suggestion.evidence.reason_codes
              .filter((reason) => /match|override|existing_statement_series/.test(reason))
              .map(humanize).join(', ') || 'Paperless filing metadata and title pattern'}.
            Cadence confidence does not measure account identity.
          </small>
        </div>
        <button
          type="button"
          className="source-analysis-inspect"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? 'Hide documents' : 'Inspect documents'} <ChevronDown aria-hidden="true" />
        </button>
      </header>
      {expanded ? (
        <div className="source-analysis-documents">
          <p>
            Uncheck anything that does not belong. Confirming creates a series from only the selected documents;
            unchecked documents remain available for future analysis.
          </p>
          <SourceDocumentList documents={documents} selected={selectedDocumentIds}
            onToggle={(id) => setSelectedDocumentIds((current) => current.includes(id)
              ? current.filter((item) => item !== id) : [...current, id])}
            onPreview={onPreview} />
        </div>
      ) : null}
      <div className="source-candidate-destination">
        <label>Destination series
          <select value={targetId} disabled={busy} onChange={(event) => setTargetId(event.target.value)}>
            <option value="">Create a new reviewed series</option>
            {series.filter((item) => item.kind === suggestion.kind).map((item) => (
              <option key={item.id} value={item.id}>{item.name} · {item.document_ids.length} documents · {humanize(item.kind)}</option>
            ))}
          </select>
        </label>
        {!target ? <label>Series name<input value={name} maxLength={200} disabled={busy}
          onChange={(event) => setName(event.target.value)} /></label> : (
          <div>
            <p>Append to <strong>{target.name}</strong>; existing members and expectation policy stay unchanged.</p>
            {targetDocuments.length ? <SourceDocumentList documents={targetDocuments} onPreview={onPreview} /> : null}
          </div>
        )}
      </div>
      <footer>
        <p>{combined ? 'Review the combined selection before confirming. Different account suffixes may indicate separate accounts or replacement cards; they are never merged automatically.' : <><strong>Not a series</strong> excludes all {suggestion.document_ids.length} documents in this candidate from future detection.</>}</p>
        <div className="source-analysis-candidate-actions">
          {!combined ? <Button disabled={busy} onClick={() => onDismiss(suggestion)}>
            {dismissing ? <LoaderCircle className="spin" /> : null} Not a series
          </Button> : null}
          <Button
            variant="primary"
            disabled={busy || selectedDocumentIds.length === 0 || (!targetId && !name.trim())}
            onClick={() => onConfirm({ ...suggestion, series_discriminator: name === candidateName ? suggestion.series_discriminator : name.trim(), document_ids: selectedDocumentIds }, targetId || undefined)}
          >
            {creating ? <LoaderCircle className="spin" /> : <Check />} {target ? 'Add' : 'Confirm'} {selectedDocumentIds.length} selected
          </Button>
        </div>
      </footer>
    </article>
  );
}

function SourceEvidence({
  source,
  series,
  expectations,
  signals,
  onConfigure,
  onAnalyze,
  onCreateSeries,
  onDismissSeries,
  onReopen,
  analysis,
  analyzing,
  creatingSeriesKey,
  dismissingSeriesKey,
  reopening,
}: {
  source: DocumentSource;
  series: DocumentSeries[];
  expectations: DocumentExpectation[];
  signals: ExternalSignal[];
  onConfigure: (seriesId?: string, expectationId?: string, signalId?: string) => void;
  onAnalyze: (signalId?: string) => void;
  onCreateSeries: (suggestion: SeriesAnalysisSuggestion, targetId?: string) => void;
  onDismissSeries: (suggestion: SeriesAnalysisSuggestion) => void;
  onReopen: () => void;
  analysis: SeriesAnalysisResult | null;
  analyzing: boolean;
  creatingSeriesKey: string | null;
  dismissingSeriesKey: string | null;
  reopening: boolean;
}) {
  const [showAllCandidates, setShowAllCandidates] = useState(false);
  const [selectedCandidates, setSelectedCandidates] = useState<string[]>([]);
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const [reviewedDocuments, setReviewedDocuments] = useState<SourceDocument[]>([]);
  const [evidenceError, setEvidenceError] = useState<string | null>(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);
  const sourceSeries = series.filter((item) => item.source_correspondent_id === source.correspondent_id);
  const hasReviewedSeries = sourceSeries.length > 0;
  const evidenceDocuments = Array.from(new Map([
    ...reviewedDocuments, ...(analysis?.documents ?? []),
  ].map((document) => [document.id, document])).values());
  const reviewAnalysis = analysis ? { ...analysis, documents: evidenceDocuments } : null;
  const sourceExpectations = expectations.filter((item) => item.source_correspondent_id === source.correspondent_id);
  const sourceLevelExpectations = sourceExpectations.filter((item) => !item.series_id);
  const linkedSignals = signals.filter((item) => item.relationship?.source_correspondent_id === source.correspondent_id);
  const documentCount = sourceDocumentCount(source.correspondent_id, series);
  const reviewedIds = new Set(sourceSeries.flatMap((item) => item.document_ids));
  const candidateSuggestions = analysis?.suggestions
    .filter((suggestion) => !suggestion.statement_series_id)
    .map((suggestion) => ({ ...suggestion,
      suggestion_key: `${suggestion.suggestion_key}:${suggestion.document_ids.join('-')}`,
      document_ids: suggestion.document_ids.filter((id) => !reviewedIds.has(id)),
    }))
    .filter((suggestion) => suggestion.document_ids.length > 0) ?? [];
  const visibleSuggestions = showAllCandidates ? candidateSuggestions : candidateSuggestions.slice(0, 12);
  const combinedCandidates = candidateSuggestions.filter((item) => selectedCandidates.includes(item.suggestion_key));
  const sameKind = new Set(combinedCandidates.map((item) => item.kind)).size === 1;
  const combinedSuggestion: SeriesAnalysisSuggestion | null = combinedCandidates.length > 1 && sameKind
    ? { ...combinedCandidates[0], suggestion_key: 'combined', series_discriminator: `${source.current_name} ${combinedCandidates[0].kind} series`,
      document_ids: Array.from(new Set(combinedCandidates.flatMap((item) => item.document_ids))),
      evidence: { reason_codes: ['manual_candidate_override'], sample_size: 0 } }
    : null;

  useEffect(() => {
    setShowAllCandidates(false);
    setSelectedCandidates([]);
    setPreview(null);
  }, [analysis?.analyzed_at, source.correspondent_id]);

  useEffect(() => {
    let active = true;
    setReviewedDocuments([]);
    setEvidenceError(null);
    setEvidenceLoading(hasReviewedSeries);
    if (hasReviewedSeries) {
      endpoints.documentSources.documents(source.correspondent_id)
        .then((result) => { if (active) setReviewedDocuments(result as SourceDocument[]); })
        .catch((error: unknown) => { if (active) setEvidenceError(errorMessage(error)); })
        .finally(() => { if (active) setEvidenceLoading(false); });
    }
    return () => { active = false; };
  }, [source.correspondent_id, hasReviewedSeries]);

  return (
    <section className="source-evidence" aria-label="Selected source evidence">
      <header className="source-evidence-header">
        <div>
          <span>Paperless correspondent #{source.correspondent_id}</span>
          <h2>{source.current_name}</h2>
        </div>
        <dl>
          <div><dt>Series documents</dt><dd>{documentCount}</dd></div>
          <div><dt>Reviewed series</dt><dd>{sourceSeries.length}</dd></div>
          <div><dt>Tyrion context</dt><dd>{linkedSignals.length}</dd></div>
        </dl>
      </header>
      <div className="source-evidence-scroll">
        <div className="source-reason">
          <AlertTriangle aria-hidden="true" />
          <div>
            <strong>{source.review_state === 'needs_review' ? 'Why this source needs review' : 'Durable source decision'}</strong>
            <p>{source.review_state === 'needs_review'
              ? `${sourceReason(source)}. Review the observed series and choose one durable source outcome.`
              : `${humanize(source.disposition ?? 'not reviewed')} was recorded ${formatDate(source.last_reviewed_at)}.`}</p>
          </div>
          {source.review_state === 'resolved' ? <Button disabled={reopening} onClick={onReopen}>
            {reopening ? <LoaderCircle className="spin" /> : null} Reopen review
          </Button> : null}
        </div>
        <section className="source-section">
          <header>
            <div>
              <h3>Linked accounts and obligations</h3>
              <p>Tyrion provides context only. A source link never creates or selects an expectation.</p>
            </div>
          </header>
          {linkedSignals.length > 0 ? (
            <div className="source-relationships">
              {linkedSignals.map((signal) => (
                <article key={signal.id}>
                  <span>Tyrion {signal.kind === 'accountStatementCandidate' ? 'account' : 'obligation'}</span>
                  <strong>{signal.relationship?.safe_label || signal.display_hint}</strong>
                  <small>{signal.relationship?.expectation_ids.length
                    ? `Scoped to ${signal.relationship.expectation_ids.length} specific expectation${signal.relationship.expectation_ids.length === 1 ? '' : 's'}`
                    : 'Source-level context only · no expectation selected'}</small>
                  <div className="source-relationship-actions">
                    <Button onClick={() => onAnalyze(signal.id)}>
                      <FolderSearch /> Find historical docs
                    </Button>
                    <Button variant="primary" onClick={() => onConfigure(undefined, undefined, signal.id)}>
                      <Plus /> Set up expectation
                    </Button>
                  </div>
                </article>
              ))}
            </div>
          ) : <div className="source-inline-empty"><Unlink /> No Tyrion relationship is required for this source.</div>}
        </section>
        <section className="source-section">
          <header className="source-series-heading">
            <div>
              <h3>Reviewed document series</h3>
              <p>Analyze history, confirm which documents belong together, then create expectation policy separately.</p>
            </div>
            <div className="source-series-actions">
              <Button disabled={analyzing} onClick={() => onAnalyze()}>
                {analyzing ? <LoaderCircle className="spin" /> : <Sparkles />} {analysis ? 'Analyze again' : 'Analyze history'}
              </Button>
              <Button
                variant="primary"
                onClick={() => onConfigure()}
              >
                <Plus /> Create expectation
              </Button>
            </div>
          </header>
          {sourceLevelExpectations.length > 0 ? (
            <div className="source-level-expectations">
              <strong>Expectations without a reviewed series</strong>
              {sourceLevelExpectations.map((expectation) => (
                <article key={expectation.id}>
                  <div>
                    <span>{humanize(expectation.kind)} · {humanize(expectation.expectation_mode)}</span>
                    <h4>{expectation.name}</h4>
                    <p>{expectation.status === 'confirmed'
                      ? 'Active source-defined policy. Attach a reviewed series when matching documents are identified.'
                      : 'Draft policy. Confirm it when the schedule and recognition rules are ready.'}</p>
                  </div>
                  <Button variant={expectation.status === 'confirmed' ? 'default' : 'primary'} onClick={() => onConfigure(undefined, expectation.id)}>
                    {expectation.status === 'confirmed' ? 'Review expectation' : 'Continue setup'} <ChevronRight />
                  </Button>
                </article>
              ))}
            </div>
          ) : null}
          {analysis && reviewAnalysis ? (
            <div className="source-analysis-results" role="status">
              <div className="source-analysis-summary">
                <Sparkles aria-hidden="true" />
                <span>
                  <strong>{candidateSuggestions.length} candidate series found</strong>
                  <small>
                    Analyzed {analysis.observed_summary.document_count} Paperless {analysis.observed_summary.document_count === 1 ? 'document' : 'documents'}
                    {analysis.signal_label ? ` for ${analysis.signal_label}` : ''}. Confirming creates membership only, never an expectation.
                  </small>
                </span>
              </div>
              <p className="source-analysis-low-evidence">Select groups to review and confirm them as one series, or choose an existing destination on any candidate. Account evidence comes from stored metadata and existing OCR; no individual Analyze run is needed.</p>
              {combinedCandidates.length > 1 && !sameKind ? <p role="alert">Select groups of the same document kind to combine. Different kinds need separate series.</p> : null}
              {combinedSuggestion ? <AnalysisCandidate
                key={`${analysis.analyzed_at}-${combinedSuggestion.document_ids.join('-')}`}
                suggestion={combinedSuggestion} analysis={reviewAnalysis} sourceName={source.current_name}
                busy={analyzing || creatingSeriesKey !== null || dismissingSeriesKey !== null}
                creating={creatingSeriesKey === 'combined'} dismissing={false}
                onConfirm={onCreateSeries} onDismiss={onDismissSeries}
                series={sourceSeries} onPreview={setPreview} combined
              /> : null}
              {analysis.low_evidence_document_count > 0 ? (
                <p className="source-analysis-low-evidence">
                  {analysis.low_evidence_document_count} isolated {analysis.low_evidence_document_count === 1 ? 'document was' : 'documents were'} not promoted to candidate series.
                  Single documents remain available in Paperless but do not create review noise.
                </p>
              ) : null}
              {visibleSuggestions.map((suggestion) => (
                <AnalysisCandidate
                  key={`${analysis.analyzed_at}-${suggestion.suggestion_key}-${suggestion.document_ids.join('-')}`}
                  suggestion={suggestion}
                  analysis={reviewAnalysis}
                  series={sourceSeries}
                  onPreview={setPreview}
                  selected={selectedCandidates.includes(suggestion.suggestion_key)}
                  onSelect={() => setSelectedCandidates((current) => current.includes(suggestion.suggestion_key)
                    ? current.filter((key) => key !== suggestion.suggestion_key) : [...current, suggestion.suggestion_key])}
                  sourceName={source.current_name}
                  busy={analyzing || creatingSeriesKey !== null || dismissingSeriesKey !== null}
                  creating={creatingSeriesKey === suggestion.suggestion_key}
                  dismissing={dismissingSeriesKey === suggestion.suggestion_key}
                  onConfirm={onCreateSeries}
                  onDismiss={onDismissSeries}
                />
              ))}
              {!showAllCandidates && candidateSuggestions.length > visibleSuggestions.length ? (
                <Button onClick={() => setShowAllCandidates(true)}>
                  Show {candidateSuggestions.length - visibleSuggestions.length} more candidates
                </Button>
              ) : null}
              {analysis.suggestions.length === 0 ? (
                <p className="source-analysis-empty">No repeatable grouping was found. Use “Waiting for more history” or “No series expected,” then revisit when evidence changes.</p>
              ) : null}
            </div>
          ) : null}
          {sourceSeries.length > 0 ? (
            <div className="source-series-list">
              {evidenceLoading ? <p role="status">Loading reviewed document evidence…</p> : null}
              {evidenceError ? <p role="alert">{evidenceError}</p> : null}
              {sourceSeries.map((item) => {
                const policies = sourceExpectations.filter((candidate) => candidate.series_id === item.id);
                const samples = item.document_ids.slice(0, 4).flatMap((id) => {
                  const document = evidenceDocuments.find((document) => document.id === id);
                  return document ? [document] : [];
                });
                return (
                  <article className="source-series-card" key={item.id}>
                    <div className="source-series-copy">
                      <div>
                        <span>{humanize(item.kind)} · membership revision {item.membership_revision}</span>
                        <h4>{item.name}</h4>
                        <p>{item.document_ids.length} reviewed {item.document_ids.length === 1 ? 'document' : 'documents'}{item.discriminator ? ` · ${item.discriminator}` : ''}</p>
                      </div>
                      <span className={`source-series-status ${policies.some((policy) => policy.status === 'confirmed') ? 'confirmed' : ''}`}>
                        {policies.length ? `${policies.length} ${policies.length === 1 ? 'schedule' : 'schedules'}` : 'Needs policy'}
                      </span>
                    </div>
                    <div className="source-document-strip" aria-label={`Representative Paperless evidence for ${item.name}`}>
                      <SourceDocumentList documents={samples} onPreview={setPreview} />
                      {!evidenceLoading && !evidenceError && samples.length < Math.min(4, item.document_ids.length)
                        ? <p role="alert">Some reviewed documents are unavailable in this source. Check membership or Paperless.</p> : null}
                    </div>
                    <footer>
                      <span>Series revisions do not rewrite expectation policy.</span>
                      <div className="source-series-footer-actions">
                        <Link to={`/coverage/series/${item.id}`}>Edit membership</Link>
                        {policies.length ? policies.map((policy) => (
                          <Button key={policy.id} onClick={() => onConfigure(item.id, policy.id)}>
                            Review {policy.name} ({humanize(policy.status)}) <ChevronRight />
                          </Button>
                        )) : <Button variant="primary" onClick={() => onConfigure(item.id)}>
                          Configure expectation <ChevronRight />
                        </Button>}
                      </div>
                    </footer>
                  </article>
                );
              })}
            </div>
          ) : (
            <div className="source-inline-empty source-series-empty">
              <FileText />
              <span>
                <strong>No reviewed series yet</strong>
                <small>Create an expectation now if you already know what should arrive, or analyze Paperless history to find candidate groupings and attach evidence.</small>
              </span>
            </div>
          )}
        </section>
        <section className="source-section source-history">
          <header><div><h3>Review history</h3><p>Current evidence and durable decision timestamps.</p></div></header>
          <ol>
            <li><time>{formatDate(source.updated_at)}</time><span>Source record updated from canonical Paperless identity.</span></li>
            {source.last_evidence_at ? <li><time>{formatDate(source.last_evidence_at)}</time><span>Material source evidence changed.</span></li> : null}
            {source.last_reviewed_at ? <li><time>{formatDate(source.last_reviewed_at)}</time><span>Operator recorded a durable disposition.</span></li> : null}
          </ol>
        </section>
      </div>
      {preview ? <SourceDocumentInspector document={preview} documents={evidenceDocuments}
        onChange={setPreview} onClose={() => setPreview(null)} /> : null}
    </section>
  );
}

function DispositionPanel({
  source,
  expectationCount,
  onSave,
  saving,
}: {
  source: DocumentSource;
  expectationCount: number;
  onSave: (disposition: SourceDisposition, revisitDate: string, notes: string) => Promise<void>;
  saving: boolean;
}) {
  const [disposition, setDisposition] = useState<SourceDisposition>(source.disposition ?? 'no_series_expected');
  const [revisitDate, setRevisitDate] = useState(source.waiting_revisit_date ?? '');
  const [notes, setNotes] = useState(source.notes ?? '');

  const configuredInvalid = disposition === 'expectations_configured' && expectationCount === 0;
  const waitingInvalid = disposition === 'waiting_for_history' && !revisitDate;

  return (
    <aside className="source-decision" aria-label="Complete source review">
      <header>
        <SlidersHorizontal aria-hidden="true" />
        <div><h3>Complete source review</h3><p>Choose a durable source-level outcome. Needs review remains workflow-only.</p></div>
      </header>
      <div className="source-disposition-options">
        {DISPOSITIONS.map((item) => (
          <label
            className={disposition === item.value ? 'active' : ''}
            key={item.value}
          >
            <input
              type="radio"
              name="source-disposition"
              value={item.value}
              checked={disposition === item.value}
              onChange={() => setDisposition(item.value)}
            />
            <span>{disposition === item.value ? <Check /> : null}</span>
            <strong>{item.label}</strong>
            <small>{item.description}</small>
          </label>
        ))}
      </div>
      {disposition === 'waiting_for_history' ? (
        <label>
          Revisit date
          <input type="date" value={revisitDate} onChange={(event) => setRevisitDate(event.target.value)} />
          <small>New material evidence can reopen the source before this date.</small>
        </label>
      ) : null}
      <label>
        Review note
        <textarea rows={4} value={notes} onChange={(event) => setNotes(event.target.value)} placeholder="Record the evidence behind this durable decision." />
      </label>
      {configuredInvalid ? <p className="source-form-error" role="alert">Confirm at least one expectation before marking this source configured.</p> : null}
      {waitingInvalid ? <p className="source-form-error" role="alert">Choose a revisit date before waiting for more history.</p> : null}
      <Button
        variant="primary"
        disabled={saving || configuredInvalid || waitingInvalid}
        onClick={() => void onSave(disposition, revisitDate, notes)}
      >
        {saving ? <LoaderCircle className="spin" /> : <Check />} Save disposition
      </Button>
    </aside>
  );
}

export function SignalWorkspace({
  signal,
  sources,
  series,
  expectations,
  onSave,
  saving,
  scopedSourceId,
}: {
  signal: ExternalSignal;
  sources: DocumentSource[];
  series: DocumentSeries[];
  expectations: DocumentExpectation[];
  onSave: (body: {
    source_correspondent_id: number | null;
    series_ids: string[];
    expectation_ids: string[];
    resolution: 'linked' | 'not_expected' | 'deferred';
    safe_label: string | null;
    revisit_date: string | null;
  }) => Promise<void>;
  saving: boolean;
  scopedSourceId?: number;
}) {
  const [sourceId, setSourceId] = useState(signal.relationship?.source_correspondent_id?.toString() ?? '');
  const [seriesIds, setSeriesIds] = useState<string[]>(signal.relationship?.series_ids ?? []);
  const [expectationIds, setExpectationIds] = useState<string[]>(signal.relationship?.expectation_ids ?? []);
  const [resolution, setResolution] = useState<'linked' | 'not_expected' | 'deferred'>(
    signal.relationship?.resolution === 'linked' || signal.relationship?.resolution === 'not_expected' || signal.relationship?.resolution === 'deferred'
      ? signal.relationship.resolution
      : 'linked',
  );
  const [revisitDate, setRevisitDate] = useState(signal.relationship?.revisit_date ?? '');
  const selectedSourceId = sourceId ? Number(sourceId) : null;
  const availableSeries = series.filter((item) => item.source_correspondent_id === selectedSourceId);
  const availableExpectations = expectations.filter((item) => item.source_correspondent_id === selectedSourceId);
  const currentSourceId = signal.relationship?.source_correspondent_id ?? null;
  const currentSeriesIds = signal.relationship?.series_ids ?? [];
  const currentExpectationIds = signal.relationship?.expectation_ids ?? [];

  useEffect(() => {
    setSourceId(signal.relationship?.source_correspondent_id?.toString() ?? '');
    setSeriesIds(signal.relationship?.series_ids ?? []);
    setExpectationIds(signal.relationship?.expectation_ids ?? []);
    setResolution(
      signal.relationship?.resolution === 'linked' || signal.relationship?.resolution === 'not_expected' || signal.relationship?.resolution === 'deferred'
        ? signal.relationship.resolution
        : 'linked',
    );
    setRevisitDate(signal.relationship?.revisit_date ?? '');
  }, [signal]);

  const changeSource = (nextSourceId: string) => {
    if (nextSourceId !== sourceId) {
      setSeriesIds([]);
      setExpectationIds([]);
    }
    setSourceId(nextSourceId);
  };

  const canSave = resolution === 'not_expected'
    || (resolution === 'deferred' && Boolean(revisitDate))
    || (resolution === 'linked' && selectedSourceId !== null);
  const proposedSourceId = scopedSourceId ?? (resolution === 'linked' ? selectedSourceId : null);
  const proposedSeriesIds = resolution === 'linked' ? seriesIds : [];
  const proposedExpectationIds = resolution === 'linked' ? expectationIds : [];
  const sourceName = (id: number | null) =>
    id === null ? 'No correspondent' : sources.find((source) => source.correspondent_id === id)?.current_name ?? `Correspondent #${id}`;
  const seriesName = (id: string) => series.find((item) => item.id === id)?.name ?? `Series ${id}`;
  const expectationName = (id: string) => expectations.find((item) => item.id === id)?.name ?? `Expectation ${id}`;
  const changes = [
    ...(currentSourceId !== proposedSourceId ? [`Correspondent: ${sourceName(currentSourceId)} → ${sourceName(proposedSourceId)}`] : []),
    ...proposedSeriesIds.filter((id) => !currentSeriesIds.includes(id)).map((id) => `Add series link: ${seriesName(id)}`),
    ...currentSeriesIds.filter((id) => !proposedSeriesIds.includes(id)).map((id) => `Remove series link: ${seriesName(id)}`),
    ...proposedExpectationIds.filter((id) => !currentExpectationIds.includes(id)).map((id) => `Add expectation link: ${expectationName(id)}`),
    ...currentExpectationIds.filter((id) => !proposedExpectationIds.includes(id)).map((id) => `Remove expectation link: ${expectationName(id)}`),
  ];
  const currentResolution = signal.relationship?.resolution ?? 'unresolved';
  const label = scopedSourceId ? relationshipLabel(signal) : signal.display_hint;
  const suffix = accountSuffix(signal);
  if (currentResolution !== resolution) changes.unshift(`Resolution: ${humanize(currentResolution)} → ${humanize(resolution)}`);

  return (
    <section className="signal-workspace" aria-label={`Reconcile ${label}`}>
      <header>
        <div>
          <span>Tyrion {signal.kind === 'accountStatementCandidate' ? 'account signal' : 'obligation signal'}</span>
          <h2>{label}</h2>
          <p>This evidence is advisory. Review any correspondent and series links separately; nothing here creates a series or turns on monitoring.</p>
        </div>
        <span className="signal-state">{signal.active ? humanize(currentResolution) : 'Inactive evidence'}</span>
      </header>
      <div className="signal-evidence">
        <section>
          <h3>Signal evidence</h3>
          <dl>
            <div><dt>System of record</dt><dd>Tyrion / Monarch</dd></div>
            <div><dt>Confidence</dt><dd>{Math.round(signal.confidence * 100)}%</dd></div>
            <div><dt>Institution</dt><dd>{signal.institution_name ?? 'Not supplied'}</dd></div>
            <div><dt>Account display</dt><dd>{suffix ? `Ending ${suffix} · evidence only` : scopedSourceId ? 'No suffix supplied' : signal.account_name ?? 'Not supplied'}</dd></div>
            <div><dt>Tyrion evidence updated</dt><dd>{formatDate(signal.source_as_of)}</dd></div>
          </dl>
          <div className="signal-basis">
            <strong>Why Tyrion proposed it</strong>
            <ul>{signal.basis.map((basis) => <li key={basis}>{humanize(basis)}</li>)}</ul>
          </div>
        </section>
        <section>
          <h3>Relationship invariant</h3>
          <div className="source-invariant">
            <Link2 />
            <p><strong>Accounts are not payees.</strong> A financial account can be linked to a Paperless correspondent only after review. A correspondent link does not create or change a series, expectation, or monitoring policy.</p>
          </div>
          <p className="signal-activity-note">Payment and completed-action activity is not included in this Tyrion signal feed.</p>
        </section>
      </div>
      <aside className="signal-resolution">
        <h3>Resolve the signal</h3>
        <div className="signal-resolution-options">
          <button type="button" className={resolution === 'linked' ? 'active' : ''} onClick={() => setResolution('linked')}>
            <Link2 /><span><strong>Link document relationship</strong><small>Choose a correspondent and optionally one or more existing series.</small></span>
          </button>
          <button type="button" className={resolution === 'not_expected' ? 'active' : ''} onClick={() => { setResolution('not_expected'); setSourceId(''); setSeriesIds([]); setExpectationIds([]); }}>
            <Unlink /><span><strong>No document relationship</strong><small>{scopedSourceId ? 'Save a decision for this signal only, not the whole correspondent.' : 'Resolve this signal without creating an expectation.'}</small></span>
          </button>
          <button type="button" className={resolution === 'deferred' ? 'active' : ''} onClick={() => setResolution('deferred')}>
            <LoaderCircle /><span><strong>Defer</strong><small>Keep the evidence unresolved until a chosen date.</small></span>
          </button>
        </div>
        {resolution === 'linked' ? (
          <>
            {!scopedSourceId ? <SourceTypeahead signal={signal} sources={sources} sourceId={sourceId} onChange={changeSource} /> : null}
            {!scopedSourceId && selectedSourceId ? <Link to={`/correspondents-home/${selectedSourceId}`}>Open correspondent workspace</Link> : null}
            <fieldset disabled={!sourceId || !signal.active}>
              <legend>Existing series <span>Optional · multiple allowed</span></legend>
              {sourceId && availableSeries.length === 0 ? <p>No reviewed series exist for this correspondent. Linking will not create one.</p> : null}
              {availableSeries.map((item) => (
                <label className="signal-check" key={item.id}>
                  <input
                    type="checkbox"
                    checked={seriesIds.includes(item.id)}
                    onChange={(event) => setSeriesIds((current) => event.target.checked ? [...current, item.id] : current.filter((id) => id !== item.id))}
                  />
                  <span><strong>{item.name}</strong><small>{humanize(item.kind)} · {item.document_ids.length} reviewed members</small></span>
                </label>
              ))}
            </fieldset>
            <fieldset disabled={!sourceId || !signal.active}>
              <legend>Specific expectations <span>Optional</span></legend>
              {sourceId && availableExpectations.length === 0 ? <p>No expectations exist for this correspondent. Linking will not create one.</p> : null}
              {availableExpectations.map((expectation) => (
                <label className="signal-check" key={expectation.id}>
                  <input
                    type="checkbox"
                    checked={expectationIds.includes(expectation.id)}
                    onChange={(event) => setExpectationIds((current) => event.target.checked ? [...current, expectation.id] : current.filter((id) => id !== expectation.id))}
                  />
                  <span><strong>{expectation.name}</strong><small>{humanize(expectation.expectation_mode)} · {humanize(expectation.status)}</small></span>
                </label>
              ))}
            </fieldset>
            <div className="source-invariant compact">
              <Check />
              <p>This saves only the selected relationship links. Existing series and expectation policies are not edited, created, or enabled.</p>
            </div>
          </>
        ) : null}
        {resolution === 'deferred' ? (
          <label>Revisit date<input type="date" value={revisitDate} onChange={(event) => setRevisitDate(event.target.value)} /></label>
        ) : null}
        <section className="signal-impact" aria-live="polite">
          <h3>Impact preview</h3>
          {changes.length ? <ul>{changes.map((change) => <li key={change}>{change}</li>)}</ul> : <p>No existing relationship links will change.</p>}
          {currentSeriesIds.length || currentExpectationIds.length ? <p>Removing a relationship link does not delete its series or expectation policy.</p> : null}
        </section>
        <Button
          variant="primary"
          disabled={!canSave || saving || !signal.active}
          onClick={() => void onSave({
            source_correspondent_id: proposedSourceId,
            series_ids: proposedSeriesIds,
            expectation_ids: proposedExpectationIds,
            resolution,
            safe_label: scopedSourceId ? label.slice(0, 200) : resolution === 'linked' ? signal.display_hint : null,
            revisit_date: resolution === 'deferred' ? revisitDate : null,
          })}
        >
          {saving ? <LoaderCircle className="spin" /> : <Check />} Save relationship review
        </Button>
        {!signal.active ? <p role="status">This signal is inactive and shown for reference only.</p> : null}
      </aside>
    </section>
  );
}

export default function DocumentSources({ initialMode = 'review' }: { initialMode?: SourceMode }) {
  const navigate = useNavigate();
  const params = useParams();
  const routeSourceId = params.correspondentId ? Number(params.correspondentId) : null;
  const [mode, setMode] = useState<SourceMode>(initialMode);
  const [signalFilter, setSignalFilter] = useState('open');
  const [sources, setSources] = useState<DocumentSource[]>([]);
  const [series, setSeries] = useState<DocumentSeries[]>([]);
  const [expectations, setExpectations] = useState<DocumentExpectation[]>([]);
  const [signals, setSignals] = useState<ExternalSignal[]>([]);
  const [selectedSourceId, setSelectedSourceId] = useState<number | null>(routeSourceId);
  const [selectedSignalId, setSelectedSignalId] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysis, setAnalysis] = useState<SeriesAnalysisResult | null>(null);
  const [creatingSeriesKey, setCreatingSeriesKey] = useState<string | null>(null);
  const [dismissingSeriesKey, setDismissingSeriesKey] = useState<string | null>(null);
  const [reopening, setReopening] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setNotification] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);
  const [titleHandoff, setTitleHandoff] = useState<{ sourceId: number; seriesId: string; message: string } | null>(null);
  const setToast = useCallback((message: string | null, tone: 'success' | 'error' = 'success') => {
    setNotification(message ? { message, tone } : null);
  }, []);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [sourceData, seriesData, expectationData, signalData] = await Promise.all([
        endpoints.documentSources.list() as Promise<DocumentSource[]>,
        endpoints.documentSources.series() as Promise<DocumentSeries[]>,
        endpoints.documentSources.expectations() as Promise<DocumentExpectation[]>,
        endpoints.documentSources.externalSignals(false) as Promise<ExternalSignal[]>,
      ]);
      setSources(sourceData);
      setSeries(seriesData);
      setExpectations(expectationData);
      setSignals(signalData);
      const requested = routeSourceId && sourceData.some((source) => source.correspondent_id === routeSourceId) ? routeSourceId : null;
      const fallback = sourceData.find((source) => source.review_state === 'needs_review')?.correspondent_id ?? sourceData[0]?.correspondent_id ?? null;
      setSelectedSourceId((current) => requested ?? (current && sourceData.some((source) => source.correspondent_id === current) ? current : fallback));
      setSelectedSignalId((current) => current && signalData.some((signal) => signal.id === current)
        ? current
        : signalData.find((signal) => signal.active && ['unresolved', 'deferred'].includes(signal.relationship?.resolution ?? 'unresolved'))?.id
          ?? signalData[0]?.id
          ?? null);
    } catch (loadError) {
      setError(errorMessage(loadError));
    } finally {
      setLoading(false);
    }
  }, [routeSourceId]);

  useEffect(() => { void load(); }, [load]);

  const selectedSource = sources.find((source) => source.correspondent_id === selectedSourceId) ?? null;
  const selectedSignal = signals.find((signal) => signal.id === selectedSignalId) ?? null;
  const confirmedExpectationCount = expectations.filter(
    (item) => item.source_correspondent_id === selectedSourceId && item.status === 'confirmed',
  ).length;

  useEffect(() => {
    if (!selectedSourceId) {
      setAnalysis(null);
      return;
    }
    let active = true;
    setAnalysis(null);
    endpoints.documentSources.getSeriesAnalysis(selectedSourceId)
      .then((result) => {
        if (active) setAnalysis(result as SeriesAnalysisResult | null);
      })
      .catch((analysisError) => {
        if (active) setToast(errorMessage(analysisError), 'error');
      });
    return () => {
      active = false;
    };
  }, [selectedSourceId, setToast]);

  const selectSource = (id: number) => {
    setDetailLoading(true);
    setSelectedSourceId(id);
    navigate(`/sources/${id}`, { replace: true });
    window.setTimeout(() => setDetailLoading(false), 100);
  };

  const analyzeSelectedSource = async (signalId?: string) => {
    if (!selectedSource) return;
    setAnalyzing(true);
    try {
      const result = await endpoints.documentSources.analyzeSeries(selectedSource.correspondent_id, signalId) as SeriesAnalysisResult;
      setAnalysis(result);
      setToast(result.suggestions.length
        ? `Found ${result.suggestions.length} candidate ${result.suggestions.length === 1 ? 'series' : 'series'} for ${selectedSource.current_name}.`
        : `No repeatable series found for ${selectedSource.current_name}.`);
    } catch (analysisError) {
      setToast(errorMessage(analysisError), 'error');
    } finally {
      setAnalyzing(false);
    }
  };

  const createSeriesFromSuggestion = async (suggestion: SeriesAnalysisSuggestion, targetId?: string) => {
    if (!selectedSource) return;
    setCreatingSeriesKey(suggestion.suggestion_key);
    try {
      const created = await (targetId
        ? endpoints.documentSources.addSeriesMembers(targetId, suggestion.document_ids)
        : endpoints.documentSources.createSeries({
        source_correspondent_id: selectedSource.correspondent_id,
        name: suggestion.series_discriminator === 'default'
          ? `${selectedSource.current_name} documents`
          : humanize(suggestion.series_discriminator),
        kind: suggestion.kind,
        discriminator: suggestion.series_discriminator,
        document_ids: suggestion.document_ids,
      })) as DocumentSeries;
      setSeries((current) => [...current.filter((item) => item.id !== created.id), created]);
      setAnalysis((current) => current ? {
        ...current,
        suggestions: current.suggestions.map((item) => ({
          ...item, document_ids: item.document_ids.filter((id) => !suggestion.document_ids.includes(id)),
        })).filter((item) => item.document_ids.length > 0),
      } : current);
      setTitleHandoff(targetId ? { sourceId: selectedSource.correspondent_id, seriesId: created.id, message: created.title_addition?.message ?? 'Titles were not changed.' } : null);
      setToast(targetId ? `Documents added to ${created.name}. Existing membership and expectation policy were preserved.`
        : `${created.name} confirmed as a reviewed series. You can now create its expectation.`);
    } catch (createError) {
      setToast(errorMessage(createError), 'error');
    } finally {
      setCreatingSeriesKey(null);
    }
  };

  const dismissSeriesSuggestion = async (suggestion: SeriesAnalysisSuggestion) => {
    if (!selectedSource) return;
    setDismissingSeriesKey(suggestion.suggestion_key);
    try {
      await endpoints.documentSources.dismissSeriesCandidate(
        selectedSource.correspondent_id,
        suggestion.document_ids,
      );
      setAnalysis((current) => current ? {
        ...current,
        observed_summary: {
          ...current.observed_summary,
          candidate_series_count: Math.max(0, current.observed_summary.candidate_series_count - 1),
        },
        suggestions: current.suggestions.filter((item) => !item.document_ids.every((id) => suggestion.document_ids.includes(id))),
      } : current);
      setToast('All documents in this candidate were marked as not belonging to a recurring series.');
    } catch (dismissError) {
      setToast(errorMessage(dismissError), 'error');
    } finally {
      setDismissingSeriesKey(null);
    }
  };

  const reopenSelectedSource = async () => {
    if (!selectedSource) return;
    setReopening(true);
    try {
      const updated = await endpoints.documentSources.reopen(selectedSource.correspondent_id, {
        reason: 'manual',
        detail: 'Operator reopened source review.',
      }) as DocumentSource;
      setSources((current) => current.map((source) => source.correspondent_id === updated.correspondent_id ? updated : source));
      setToast(`${updated.current_name} was reopened for review.`);
    } catch (reopenError) {
      setToast(errorMessage(reopenError), 'error');
    } finally {
      setReopening(false);
    }
  };

  const saveDisposition = async (disposition: SourceDisposition, revisitDate: string, notes: string) => {
    if (!selectedSource) return;
    setSaving(true);
    try {
      const updated = await endpoints.documentSources.setDisposition(selectedSource.correspondent_id, {
        disposition,
        waiting_revisit_date: disposition === 'waiting_for_history' ? revisitDate : null,
        aliases: selectedSource.aliases,
        notes: notes.trim() || null,
      }) as DocumentSource;
      setSources((current) => current.map((source) => source.correspondent_id === updated.correspondent_id ? updated : source));
      setToast(`${updated.current_name} review completed.`);
      if (mode === 'review') {
        const next = sources.find((source) => source.correspondent_id !== updated.correspondent_id && source.review_state === 'needs_review');
        if (next) selectSource(next.correspondent_id);
      }
    } catch (saveError) {
      setToast(errorMessage(saveError), 'error');
    } finally {
      setSaving(false);
    }
  };

  const syncSources = async () => {
    setSyncing(true);
    try {
      const result = await endpoints.documentSources.sync() as { created: number; updated: number; orphaned: number };
      await load();
      setToast(`Paperless sync complete: ${result.created} new, ${result.updated} updated, ${result.orphaned} orphaned.`);
    } catch (syncError) {
      setToast(errorMessage(syncError), 'error');
    } finally {
      setSyncing(false);
    }
  };

  const saveSignal = async (body: Parameters<typeof SignalWorkspace>[0] extends never ? never : {
    source_correspondent_id: number | null;
    series_ids: string[];
    expectation_ids: string[];
    resolution: 'linked' | 'not_expected' | 'deferred';
    safe_label: string | null;
    revisit_date: string | null;
  }) => {
    if (!selectedSignal) return;
    setSaving(true);
    try {
      const relationship = await endpoints.documentSources.setExternalSignalRelationship(selectedSignal.id, body);
      setSignals((current) => current.map((signal) => signal.id === selectedSignal.id ? { ...signal, relationship } : signal));
      setToast('Relationship review saved. No series or expectation policy was created or enabled.');
      const next = signals.find((signal) => signal.active && signal.id !== selectedSignal.id && ['unresolved', 'deferred'].includes(signal.relationship?.resolution ?? 'unresolved'));
      if (next) setSelectedSignalId(next.id);
    } catch (saveError) {
      setToast(errorMessage(saveError), 'error');
    } finally {
      setSaving(false);
    }
  };

  if (error && !loading) {
    return (
      <div className="sources-page-state" role="alert">
        <AlertTriangle />
        <h1>{initialMode === 'signals' ? 'Tyrion relationships could not load' : 'Document Sources could not load'}</h1>
        <p>{error}</p>
        <Button onClick={() => void load()}>Try again</Button>
      </div>
    );
  }

  return (
    <div className="sources-workspace">
      <SourceRail
        mode={mode}
        signalFilter={signalFilter}
        onSignalFilterChange={setSignalFilter}
        onModeChange={(nextMode) => setMode(nextMode)}
        sources={sources}
        signals={signals}
        series={series}
        selectedSourceId={selectedSourceId}
        selectedSignalId={selectedSignalId}
        onSelectSource={selectSource}
        onSelectSignal={setSelectedSignalId}
        onSync={() => void syncSources()}
        syncing={syncing}
        loading={loading}
      />
      {loading ? (
        <div className="sources-detail-loading" role="status"><LoaderCircle className="spin" /> Loading source evidence…</div>
      ) : mode === 'signals' ? (
        selectedSignal ? <SignalWorkspace signal={selectedSignal} sources={sources} series={series} expectations={expectations} onSave={saveSignal} saving={saving} /> : <WorkspaceEmpty />
      ) : selectedSource ? (
        <>
          <div className={detailLoading ? 'sources-detail is-loading' : 'sources-detail'}>
            <SourceEvidence
              source={selectedSource}
              series={series}
              expectations={expectations}
              signals={signals}
              onConfigure={(seriesId, expectationId, signalId) => {
                const query = new URLSearchParams();
                if (seriesId) query.set('series', seriesId);
                if (expectationId) query.set('expectation', expectationId);
                if (signalId) query.set('signal', signalId);
                navigate(`/sources/${selectedSource.correspondent_id}/expectations/new${query.size ? `?${query}` : ''}`);
              }}
              onAnalyze={(signalId) => void analyzeSelectedSource(signalId)}
              onCreateSeries={(suggestion, targetId) => void createSeriesFromSuggestion(suggestion, targetId)}
              onDismissSeries={(suggestion) => void dismissSeriesSuggestion(suggestion)}
              onReopen={() => void reopenSelectedSource()}
              analysis={analysis}
              analyzing={analyzing}
              creatingSeriesKey={creatingSeriesKey}
              dismissingSeriesKey={dismissingSeriesKey}
              reopening={reopening}
            />
            {titleHandoff?.sourceId === selectedSource.correspondent_id ? <p role="status">
              {titleHandoff.message} <Link to={`/coverage/series/${encodeURIComponent(titleHandoff.seriesId)}`}>Review titles in this series</Link>
            </p> : null}
            <DispositionPanel
              key={selectedSource.correspondent_id}
              source={selectedSource}
              expectationCount={confirmedExpectationCount}
              onSave={saveDisposition}
              saving={saving}
            />
          </div>
        </>
      ) : <WorkspaceEmpty />}
      {toast ? <Toast message={toast.message} tone={toast.tone} onDismiss={() => setToast(null)} /> : null}
    </div>
  );
}

function WorkspaceEmpty() {
  return (
    <div className="sources-page-state">
      <FileText />
      <h1>Nothing is selected</h1>
      <p>Choose a source or external signal from the queue.</p>
    </div>
  );
}
