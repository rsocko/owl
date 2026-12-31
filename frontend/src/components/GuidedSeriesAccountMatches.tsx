import { useMemo, useState } from 'react';
import { type SourceDocument } from '../lib/documentSources';
import { Button } from './ui';
import { SourceDocumentInspector, SourceDocumentList } from './SourceDocumentEvidence';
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
  documents, selected, onToggle, priority,
}: {
  documents: SourceDocument[];
  selected: number[];
  onToggle: (id: number) => void;
  priority: (document: SourceDocument) => number;
}) {
  const [search, setSearch] = useState('');
  const [excludedAccounts, setExcludedAccounts] = useState<string[]>([]);
  const [limit, setLimit] = useState(20);
  const [preview, setPreview] = useState<SourceDocument | null>(null);

  const accountOptions = useMemo(() => {
    const counts = new Map<string, number>();
    documents.forEach((document) => {
      const key = accountKey(document);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    });
    return [...counts.entries()].sort(([a], [b]) =>
      a === UNRESOLVED ? 1 : b === UNRESOLVED ? -1 : accountLabel(a).localeCompare(accountLabel(b)));
  }, [documents]);

  const matches = documents.filter((document) => !excludedAccounts.includes(accountKey(document))
    && [document.title, document.created, document.document_type, document.account_identifier_display, ...document.tags, String(document.id)]
      .filter(Boolean).join(' ').toLowerCase().includes(search.trim().toLowerCase()));
  const visible = matches.slice(0, limit);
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

  return <>
    <label>Find documents<input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setLimit(20); }} placeholder="Title, date, kind, tag, account or ID" /></label>
    <fieldset className="guided-account-filters">
      <legend>Filter by account evidence</legend>
      <p>Choose which evidence to show. Filtering does not select or link documents. A shared suffix does not prove the same account.</p>
      <div className="guided-account-options">
        {accountOptions.map(([key, count]) => <label key={key} className="guided-account-option">
          <input type="checkbox" checked={!excludedAccounts.includes(key)} onChange={(event) => {
            setExcludedAccounts((current) => event.target.checked ? current.filter((item) => item !== key) : [...current, key]);
            setLimit(20);
          }} /> {accountLabel(key)} ({count})
        </label>)}
      </div>
    </fieldset>
    <p className="guided-series-hint">Showing unassigned documents by document type, newest first within each evidence group. Documents already in a series can be managed in its membership editor.</p>
    {[...groups.entries()].map(([groupKey, group]) => <section key={groupKey} className="guided-account-group">
      <h3>{group.priority === 0 ? 'Matching document type' : group.priority === 2 ? 'Receipts and other lower-priority documents' : 'Other document types'} · {accountLabel(group.key)}</h3>
      <SourceDocumentList documents={group.documents} selected={selected} onToggle={onToggle} onPreview={setPreview} selectOnRowClick />
    </section>)}
    {!matches.length ? <p>No unassigned documents match the search and account filters. Change the filters or create an empty series and add documents later.</p> : null}
    {visible.length < matches.length ? <Button onClick={() => setLimit((value) => value + 20)}>Show more documents</Button> : null}
    <p>{selected.length} selected · {matches.length} matching documents</p>
    {hiddenSelected ? <p className="guided-series-warning">{hiddenSelected} selected {hiddenSelected === 1 ? 'document is' : 'documents are'} not currently shown. Changing filters or showing more does not change your selection.</p> : null}
    {preview ? <SourceDocumentInspector document={preview} documents={visibleDocuments} onChange={setPreview} onClose={() => setPreview(null)} /> : null}
  </>;
}
