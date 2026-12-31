import { useEffect, useMemo, useState } from 'react';
import { type SourceDocument } from '../lib/documentSources';
import { Button } from './ui';
import BrowserPagination from './BrowserPagination';
import { SourceDocumentInspector, SourceDocumentList } from './SourceDocumentEvidence';
import { useDocumentRangeSelection } from '../hooks/useDocumentRangeSelection';
import './guided-series-account-matches.css';

const UNRESOLVED = 'unresolved';

function accountKey(document: SourceDocument) {
  const display = document.account_identifier_display?.trim();
  return display && document.account_identifier_source !== 'extraction_failed'
    ? `evidence:${display}` : UNRESOLVED;
}

function accountLabel(key: string) {
  return key === UNRESOLVED ? 'Unresolved or ambiguous account evidence' : `Account evidence: ${key.slice('evidence:'.length)}`;
}

export default function GuidedSeriesAccountMatches({
  documents, selected, onSelectionChange, priority, selectionError,
}: {
  documents: SourceDocument[];
  selected: number[];
  onSelectionChange: (ids: number[]) => void;
  priority: (document: SourceDocument) => number;
  selectionError?: string | null;
}) {
  const [search, setSearch] = useState('');
  const [excludedAccounts, setExcludedAccounts] = useState<string[]>([]);
  const [pageSize, setPageSize] = useState(25);
  const [page, setPage] = useState(1);
  const [reviewSelected, setReviewSelected] = useState(false);
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const selectRange = useDocumentRangeSelection<number>();

  const accountOptions = useMemo(() => {
    const counts = new Map<string, number>();
    documents.forEach((document) => {
      const key = accountKey(document);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    });
    return [...counts.entries()].sort(([a], [b]) =>
      a === UNRESOLVED ? 1 : b === UNRESOLVED ? -1 : accountLabel(a).localeCompare(accountLabel(b)));
  }, [documents]);

  const selectedIds = new Set(selected);
  const matches = documents.filter((document) => reviewSelected ? selectedIds.has(document.id) : !excludedAccounts.includes(accountKey(document))
    && [document.title, document.created, document.document_type, document.account_identifier_display, ...document.tags, String(document.id)]
      .filter(Boolean).join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const totalPages = Math.ceil(matches.length / pageSize);
  const boundedPage = Math.max(1, Math.min(page, totalPages || 1));
  useEffect(() => { if (page !== boundedPage) setPage(boundedPage); }, [page, boundedPage]);
  const visible = matches.slice((boundedPage - 1) * pageSize, boundedPage * pageSize);
  const groups = new Map<string, { key: string; priority: number; documents: SourceDocument[] }>();
  visible.forEach((document) => {
    const key = accountKey(document);
    const rank = priority(document);
    const groupKey = JSON.stringify([rank, key]);
    const group = groups.get(groupKey) ?? { key, priority: rank, documents: [] };
    group.documents.push(document);
    groups.set(groupKey, group);
  });
  const visibleDocuments = [...groups.values()].flatMap((group) => group.documents);
  const visibleIds = new Set(visibleDocuments.map((document) => document.id));
  const hiddenSelected = selected.filter((id) => !visibleIds.has(id)).length;
  const eligibleIds = new Set(documents.map((document) => document.id));
  const unavailableSelected = selected.filter((id) => !eligibleIds.has(id));
  const updatePageSelection = (select: boolean) => {
    const next = new Set(selected);
    visible.forEach((document) => { if (select) next.add(document.id); else next.delete(document.id); });
    onSelectionChange([...next]);
  };

  return <>
    <label>Find documents<input type="search" disabled={reviewSelected} value={search} onChange={(event) => { setSearch(event.target.value); setPage(1); }} placeholder="Title, date, kind, tag, account or ID" /></label>
    <fieldset className="guided-account-filters" disabled={reviewSelected}>
      <legend>Filter by account evidence</legend>
      <p>Choose which evidence to show. Filtering does not select or link documents. A shared suffix does not prove the same account.</p>
      <div className="guided-account-options">
        {accountOptions.map(([key, count]) => <label key={key} className="guided-account-option">
          <input type="checkbox" checked={!excludedAccounts.includes(key)} onChange={(event) => {
            setExcludedAccounts((current) => event.target.checked ? current.filter((item) => item !== key) : [...current, key]);
            setPage(1);
          }} /> {accountLabel(key)} ({count})
        </label>)}
      </div>
      {selectionError ? <p className="guided-series-error" role="alert">{selectionError}</p> : null}
    </fieldset>
    <p className="guided-series-hint">Showing unassigned documents by document type, newest first within each evidence group. Documents already in a series can be managed in its membership editor.</p>
    <div className="guided-account-toolbar">
      <label>Rows per page<select value={pageSize} onChange={(event) => { setPageSize(Number(event.target.value)); setPage(1); }}>
        <option value={25}>25</option><option value={50}>50</option><option value={100}>100</option>
      </select></label>
      <Button size="sm" onClick={() => { setReviewSelected((value) => !value); setPage(1); }}>{reviewSelected ? 'Show matching documents' : 'Review selected'}</Button>
      <Button size="sm" disabled={!selected.length} onClick={() => onSelectionChange([])}>Clear all</Button>
      <Button size="sm" disabled={!visible.some((document) => !selectedIds.has(document.id))} onClick={() => updatePageSelection(true)}>Select this page</Button>
      <Button size="sm" disabled={!visible.some((document) => selectedIds.has(document.id))} onClick={() => updatePageSelection(false)}>Deselect this page</Button>
    </div>
    {reviewSelected ? <p className="guided-series-hint">Reviewing selected eligible documents across all filters. Return to matching documents to use your filters again.</p> : null}
    <p aria-live="polite"><span>{selected.length} selected · {matches.length} matching documents</span> · {matches.length ? `Showing ${(boundedPage - 1) * pageSize + 1}–${Math.min(boundedPage * pageSize, matches.length)}` : 'Showing 0'}</p>
    {[...groups.entries()].map(([groupKey, group]) => <section key={groupKey} className="guided-account-group">
      <h3>{group.priority === 0 ? 'Matching document type' : group.priority === 2 ? 'Receipts and other lower-priority documents' : 'Other document types'} · {accountLabel(group.key)}</h3>
      <SourceDocumentList documents={group.documents} selected={selected} onSelect={(id, checked, event) => {
        onSelectionChange([...selectRange(id, checked, event, visibleDocuments.map((document) => document.id), selectedIds)]);
      }} onPreview={setPreview} selectOnRowClick />
    </section>)}
    {!matches.length ? <p>{reviewSelected ? 'No selected eligible documents to review.' : 'No unassigned documents match the search and account filters. Change the filters or create an empty series and add documents later.'}</p> : null}
    <BrowserPagination pageNumber={boundedPage} totalPages={totalPages} onChange={setPage} label="Wizard document pages" />
    {hiddenSelected ? <p className="guided-series-warning">{hiddenSelected} selected {hiddenSelected === 1 ? 'document is' : 'documents are'} not currently shown. Changing filters or pages does not change your selection.</p> : null}
    {unavailableSelected.length ? <p className="guided-series-warning">Selected document IDs no longer available for review: {unavailableSelected.join(', ')}. Clear all and select eligible documents again.</p> : null}
    {preview ? <SourceDocumentInspector document={preview} documents={visibleDocuments} onChange={setPreview} onClose={() => setPreview(null)} /> : null}
  </>;
}
