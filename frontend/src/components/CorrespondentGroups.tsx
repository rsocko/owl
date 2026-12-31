import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../lib/api';
import type { DocumentGroup } from '../lib/documentGroups';
import { Button } from './ui';
import { Paper } from './correspondent-desk/DocumentMarks';
import '../styles/document-groups.css';

export default function CorrespondentGroups({ correspondentId }: { correspondentId: number }) {
  const [groups, setGroups] = useState<DocumentGroup[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showClosed, setShowClosed] = useState(false);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setGroups(null);
    setError(null);
    void endpoints.documentGroups.list(correspondentId).then((result) => {
      if (active) setGroups(result.groups);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Groups are unavailable.');
    });
    return () => { active = false; };
  }, [correspondentId, revision]);

  const shown = groups?.filter((group) => showClosed || group.status === 'open') ?? [];
  return <section className="document-groups-section" aria-label="Document groups">
    <div className="correspondent-recent-heading"><div><h2>Document groups</h2><p>Documents brought together across correspondents.</p></div>
      <Link to="/document-groups">Manage groups</Link></div>
    <label className="document-groups-check"><input type="checkbox" checked={showClosed} onChange={(event) => setShowClosed(event.target.checked)} /> Show closed groups</label>
    {error ? <p role="alert">Groups unavailable: {error} <Button size="sm" onClick={() => setRevision((value) => value + 1)}>Retry</Button></p>
      : groups == null ? <p>Loading document groups…</p>
        : shown.length === 0 ? <p>No {showClosed ? '' : 'open '}groups contain documents from this correspondent.</p>
          : <div className="document-groups-stacks">{shown.map((group) => <article className="document-group-stack" key={group.tag_id}>
            <Link className="desk-stack" data-depth={2} to={`/document-groups/${group.tag_id}`} aria-label={`Open ${group.name ?? `group ${group.tag_id}`}`}>
              {Array.from({ length: 3 }, (_, index) => <span className="desk-sheet" key={index} aria-hidden="true" />)}
              {group.preview_document_id ? <Paper documentId={group.preview_document_id} showLoading /> : <span className="desk-ghost">No preview available</span>}
            </Link>
            <div><h3><Link to={`/document-groups/${group.tag_id}`}>{group.name}</Link></h3>
              <p>{group.local_count} here · {group.total_count} total</p>
              <p>{group.path.join(' › ')}{group.status === 'closed' ? ' · Closed' : ''}</p>
              <Link to={`/document-groups/${group.tag_id}`}>View all documents</Link></div>
          </article>)}</div>}
  </section>;
}
