import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../lib/api';
import { Button } from './ui';

type Deletion = { document_id: number; deletion_event_id: string };

export default function DocumentDeletionNotice() {
  const [deletion, setDeletion] = useState<Deletion | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    const handle = (event: Event) => {
      setDeletion((event as CustomEvent<Deletion>).detail);
      setMessage('');
      setError('');
    };
    const handleRestore = (event: Event) => {
      const restored = (event as CustomEvent<Deletion>).detail;
      if (deletion?.deletion_event_id === restored.deletion_event_id) {
        setMessage(`Document #${restored.document_id} was restored in Paperless. OWL series, period assignments and review work must be reviewed separately.`);
      }
    };
    window.addEventListener('owl-document-deleted', handle);
    window.addEventListener('owl-document-restored', handleRestore);
    return () => {
      window.removeEventListener('owl-document-deleted', handle);
      window.removeEventListener('owl-document-restored', handleRestore);
    };
  }, [deletion?.deletion_event_id]);

  if (!deletion) return null;
  const restore = async () => {
    setBusy(true);
    setError('');
    try {
      await endpoints.documents.restoreDeletion(deletion.deletion_event_id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Restore could not be confirmed. Check Paperless.');
    } finally {
      setBusy(false);
    }
  };
  return <section aria-label="Document deletion" role="status">
    <p>{message || `Document #${deletion.document_id} was moved to the Paperless trash.`}{' '}
      {!message ? <Button size="sm" disabled={busy} onClick={() => void restore()}>
        {busy ? 'Restoring…' : 'Restore in Paperless'}
      </Button> : null}{' '}
      <Link to="/corrections">View history</Link>{' '}
      <Button size="sm" disabled={busy} onClick={() => setDeletion(null)}>Dismiss</Button>
    </p>
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
