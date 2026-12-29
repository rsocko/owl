import { useEffect, useRef, useState } from 'react';
import { endpoints, type DocumentDeletionImpact } from '../../lib/api';
import { Button } from '../ui';
import '../../styles/document-workspace-inbox.css';

export default function DeleteDocumentConfirmation({ documentId, title, onDelete, onCancel }: {
  documentId: number;
  title?: string;
  onDelete: () => Promise<void>;
  onCancel: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [impact, setImpact] = useState<DocumentDeletionImpact | 'loading' | 'unavailable'>('loading');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    const element = dialog.current;
    if (element && typeof element.showModal === 'function') element.showModal();
    else if (element) element.open = true;
    return () => { if (element?.open && typeof element.close === 'function') element.close(); };
  }, []);
  useEffect(() => {
    let active = true;
    void endpoints.documents.deletionImpact(documentId)
      .then((result) => { if (active) setImpact(result); })
      .catch(() => { if (active) setImpact('unavailable'); });
    return () => { active = false; };
  }, [documentId]);

  const confirm = async () => {
    setBusy(true);
    setError('');
    try {
      await onDelete();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The document could not be deleted.');
      setBusy(false);
    }
  };

  // Keeps Escape from also closing the dialog underneath.
  return <dialog ref={dialog} className="document-delete-dialog" aria-labelledby="document-delete-title"
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); if (!busy) onCancel(); }}>
    <h3 id="document-delete-title">Delete document #{documentId}?</h3>
    <div className="document-delete-identity">
      <img src={endpoints.documents.thumbnailUrl(documentId)} alt="" />
      <strong>{title || 'Title unavailable'}</strong>
    </div>
    <p>This moves it to the Paperless trash, where you can restore it. OWL removes it from its series and periods and closes related review work.</p>
    {impact === 'loading' ? <p role="status">Checking where this document is used…</p> : null}
    {impact === 'unavailable' ? <p role="status">Series and period use could not be checked.</p> : null}
    {typeof impact === 'object' && impact.periods.length ? <ul>
      {impact.periods.map((item) => <li key={`${item.series_name}:${item.period_key}`}>
        {item.is_only ? 'The only document' : item.is_primary ? 'The primary document' : 'An additional document'}
        {' '}for {item.series_name} · {item.period_key}.
      </li>)}
    </ul> : null}
    {error ? <p role="alert">{error}</p> : null}
    <div className="document-delete-actions">
      <Button size="sm" disabled={busy} onClick={onCancel}>Cancel</Button>
      <Button size="sm" variant="danger" disabled={busy || impact === 'loading'} onClick={() => void confirm()}>
        {busy ? 'Deleting…' : 'Delete'}
      </Button>
    </div>
  </dialog>;
}
