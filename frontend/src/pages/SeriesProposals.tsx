import { Link } from 'react-router-dom';
import { Button } from '../components/ui';
import { humanize, type DocumentKind, type SourceDocument } from '../lib/documentSources';
import type { SeriesProposal } from './seriesProposalGrouping';

const kinds: DocumentKind[] = ['statement', 'tax_document', 'renewal', 'invoice', 'bill', 'record', 'receipt', 'paycheck', 'other'];

export default function SeriesProposals({ documents, groups, onChange, onReview, onBack }: {
  documents: SourceDocument[];
  groups: SeriesProposal[];
  onChange: (groups: SeriesProposal[]) => void;
  onReview: (id: string) => void;
  onBack: () => void;
}) {
  const update = (id: string, patch: Partial<SeriesProposal>) => onChange(groups.map((group) =>
    group.id === id ? { ...group, ...patch, reviewed: false } : group));
  const assign = (documentId: number, target: string) => onChange(groups.map((group) => {
    if (group.savedId) return group;
    const ids = group.documentIds.filter((id) => id !== documentId);
    if (group.id === target) ids.push(documentId);
    return ids.length === group.documentIds.length && ids.every((id, index) => id === group.documentIds[index])
      ? group : { ...group, documentIds: ids, reviewed: false };
  }));
  const unassigned = documents.filter((document) => !groups.some((group) => group.documentIds.includes(document.id)));

  return <>
    <h2>Propose separate new series</h2>
    <p>OWL suggests groups only where account and document type are available. These are clues, not proof; check every document. Nothing is created until you confirm each series.</p>
    <p className="guided-series-hint">Move documents between groups or leave uncertain documents unassigned. Each series has its own settings and confirmation.</p>
    {groups.map((group) => <section key={group.id} className="series-proposal" aria-label={`Proposal ${group.name || 'unnamed'}`}>
      {group.savedId ? <><h3>{group.name}</h3><p>Created · <Link to={`/coverage/series/${group.savedId}`}>View series</Link></p></> : <>
        <label>Series name<input value={group.name} maxLength={200} onChange={(event) => update(group.id, { name: event.target.value })} /></label>
        <label>Document kind<select value={group.kind} onChange={(event) => update(group.id, { kind: event.target.value as DocumentKind })}>{kinds.map((kind) => <option key={kind} value={kind}>{humanize(kind)}</option>)}</select></label>
        <label className="guided-series-check"><input type="checkbox" checked={group.reviewed} onChange={(event) => onChange(groups.map((item) => item.id === group.id ? { ...item, reviewed: event.target.checked } : item))} /> I reviewed this group and verified its documents belong together.</label>
        <Button disabled={!group.name.trim() || !group.documentIds.length || !group.reviewed} onClick={() => onReview(group.id)}>Review settings for {group.name || 'series'}</Button>
        {' '}<Button onClick={() => onChange(groups.filter((item) => item.id !== group.id))}>Remove group</Button>
      </>}
      <ul>{group.documentIds.map((id) => {
        const document = documents.find((item) => item.id === id);
        return <li key={id}>{document ? `${document.title} · ${document.account_identifier_display || 'Account unresolved'} · ${document.document_type || 'Type unresolved'}` : `Document #${id}`}</li>;
      })}</ul>
    </section>)}
    <div className="guided-series-actions"><Button onClick={() => onChange([...groups, { id: `manual:${Math.max(0, ...groups.map((group) => Number(group.id.startsWith('manual:') ? group.id.slice(7) : 0))) + 1}`, name: '', kind: 'other', documentIds: [], reviewed: false }])}>Add a group</Button></div>
    <h3>Assign documents</h3>
    {unassigned.length ? <p className="guided-series-warning">{unassigned.length} {unassigned.length === 1 ? 'document is' : 'documents are'} unassigned and will not be added to a series.</p> : null}
    {documents.filter((document) => !groups.some((group) => group.savedId && group.documentIds.includes(document.id))).map((document) => {
      const current = groups.find((group) => group.documentIds.includes(document.id));
      return <label key={document.id}>{document.title} · {document.account_identifier_display || 'Account unresolved'} · {document.document_type || 'Type unresolved'}
        <select value={current?.id || ''} onChange={(event) => assign(document.id, event.target.value)}>
          <option value="">Unassigned</option>
          {groups.filter((group) => !group.savedId).map((group) => <option key={group.id} value={group.id}>{group.name || 'Unnamed group'}</option>)}
        </select>
      </label>;
    })}
    <div className="guided-series-actions"><Button onClick={onBack}>{groups.some((group) => group.savedId) ? 'Return to correspondent' : 'Back to matches'}</Button></div>
    <p className="guided-series-hint">Leaving discards unfinished proposals; created series remain saved.</p>
  </>;
}
