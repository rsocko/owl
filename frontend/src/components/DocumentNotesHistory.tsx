import { useCallback, useEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { api } from '../lib/api';
import { formatApiDateTime } from '../lib/dateTime';
import { Button } from './ui';
import '../styles/document-notes-history.css';

type HistoryEvent = {
  id: string;
  source: 'paperless' | 'owl';
  kind: 'note' | 'action';
  created_at: string | null;
  text?: string;
  action_title?: string;
  event_type?: string;
  previous_status?: string | null;
  new_status?: string | null;
  actor?: string;
  details?: { previous_document_id?: number; document_id?: number };
};

type Projection = { id: string; action_title: string; state: string; last_error: string | null };
type History = { events: HistoryEvent[]; completion_notes: Projection[] };

/** Shared document notes and recorded history, independent of any selected action. */
export default function DocumentNotesHistory({ documentId, onDirtyChange }: { documentId: number; onDirtyChange?: (dirty: boolean) => void }) {
  const [open, setOpen] = useState(false);
  const [history, setHistory] = useState<History | null>(null);
  const [note, setNote] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const activeDocument = useRef(documentId);
  activeDocument.current = documentId;

  useEffect(() => {
    onDirtyChange?.(Boolean(note) || busy);
  }, [note, busy, onDirtyChange]);
  useEffect(() => () => onDirtyChange?.(false), [onDirtyChange]);

  const load = useCallback(async () => {
    try {
      const result = await api.get<History>(`/api/queue/documents/${documentId}/history`);
      if (activeDocument.current !== documentId) return;
      setHistory(result);
      setError('');
    } catch {
      if (activeDocument.current === documentId) setError('Could not load document history. Try again.');
    }
  }, [documentId]);

  useEffect(() => {
    setOpen(false);
    setHistory(null);
    setNote('');
    setError('');
    setBusy(false);
  }, [documentId]);

  const save = async () => {
    setBusy(true);
    setError('');
    try {
      await api.post(`/api/queue/documents/${documentId}/notes`, { note });
      if (activeDocument.current !== documentId) return;
      setNote('');
      setOpen(true);
      await load();
    } catch {
      if (activeDocument.current === documentId) setError('Could not confirm the note was saved. Check Paperless before trying again.');
    } finally {
      if (activeDocument.current === documentId) setBusy(false);
    }
  };

  return (
    <section className="document-notes-history" aria-label="Document notes and history">
      <label htmlFor={`document-note-${documentId}`}>Add a shared document note</label>
      <p>Shared across actions and visible in Paperless.</p>
      <textarea id={`document-note-${documentId}`} rows={2} value={note}
        placeholder="Add context or an update…" onChange={(event) => setNote(event.target.value)} />
      <div><Button size="sm" disabled={busy || !note.trim()} onClick={() => void save()}>Save to Paperless</Button></div>
      {error ? <p role="alert">{error}</p> : null}
      <details className="action-disclosure" open={open} onToggle={(event) => {
        const next = event.currentTarget.open;
        setOpen(next);
        if (next && !history) void load();
      }}>
        <summary>Document history <ChevronDown size={16} aria-hidden="true" /></summary>
        <p>Paperless notes and recorded OWL action events. Other Paperless audit history is not shown.</p>
        {open && !history && !error ? <p>Loading document history…</p> : null}
        {open && error ? <Button size="sm" onClick={() => void load()}>Retry loading history</Button> : null}
        {history?.completion_notes.map((item) => (
          <p key={item.id}>
            Paperless completion note for “{item.action_title}”: {item.state}.
            {item.state === 'uncertain' ? ' Check Paperless before retrying; the earlier write may have succeeded.' : ''}
            {item.state === 'uncertain' ? (
              <Button size="sm" onClick={() => {
                if (!window.confirm('Have you checked Paperless and confirmed this completion note is missing?')) return;
                void api.post(`/api/queue/completion-notes/${item.id}/retry`, { confirmed_missing: true })
                  .then(load).catch(() => setError('Could not queue the completion note for retry.'));
              }}>Retry missing note</Button>
            ) : null}
          </p>
        ))}
        {history?.events.length ? (
          <ol>{history.events.map((event) => (
            <li key={event.id}>
              <strong>{event.source === 'paperless' ? 'Paperless note' : 'OWL action'}</strong>
              {event.created_at ? <time> {formatApiDateTime(event.created_at)}</time> : null}
              {event.kind === 'note' ? <p style={{ whiteSpace: 'pre-wrap' }}>{event.text}</p> : (
                <p>{event.action_title}: {event.event_type === 'source_replaced'
                  ? `source replaced from Paperless #${event.details?.previous_document_id} to #${event.details?.document_id}`
                  : event.previous_status && event.new_status
                    ? `${event.previous_status} → ${event.new_status}` : event.event_type}
                  {event.actor ? ` (${event.actor})` : ''}</p>
              )}
            </li>
          ))}</ol>
        ) : history ? <p>No recorded document history.</p> : null}
      </details>
    </section>
  );
}
