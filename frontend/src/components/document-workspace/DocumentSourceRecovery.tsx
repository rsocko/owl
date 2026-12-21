import { useState } from 'react';
import { endpoints, type PaperlessDocumentMetadata } from '../../lib/api';
import { replacementDocumentId } from '../../lib/documentActions';
import { Button } from '../ui';

export default function DocumentSourceRecovery({
  action,
  documentId,
  paperlessUrl,
  pendingActions,
  disabled,
  onReplace,
  onDismiss,
}: {
  action: { id: number; title?: string | null };
  documentId: number;
  paperlessUrl?: string | null;
  pendingActions: Array<{ id: number; title?: string | null }>;
  disabled: boolean;
  onReplace: (documentId: number) => Promise<void>;
  onDismiss: () => Promise<void>;
}) {
  const [linking, setLinking] = useState(false);
  const [input, setInput] = useState('');
  const [candidate, setCandidate] = useState<PaperlessDocumentMetadata | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (operation: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save the change. Try again.');
    } finally {
      setBusy(false);
    }
  };
  const blocked = busy || disabled;

  return (
    <section className="document-source-recovery" aria-label="Source document recovery">
      <p>A missing source does not cancel the work. Link replacement evidence, or mark actions won&apos;t do if the work is no longer needed.</p>
      <div className="document-recovery-buttons">
        <Button disabled={blocked} onClick={() => { setLinking(true); setConfirmDiscard(false); }}>Link replacement</Button>
        {pendingActions.length ? (
          <Button disabled={blocked} onClick={() => { setConfirmDiscard(true); setLinking(false); }}>
            Mark all pending actions as won&apos;t do
          </Button>
        ) : null}
      </div>
      {linking ? (
        <form onSubmit={(event) => {
          event.preventDefault();
          void run(async () => {
            const id = replacementDocumentId(input, paperlessUrl);
            if (id === documentId) throw new Error('Choose a different document from the missing source.');
            const metadata = await endpoints.documents.metadata(id);
            setCandidate(metadata);
          });
        }}>
          <label htmlFor={`replacement-${action.id}`}>Paperless URL or document ID</label>
          <input id={`replacement-${action.id}`} value={input} disabled={blocked} required onChange={(event) => {
            setInput(event.target.value);
            setCandidate(null);
            setError(null);
          }} />
          <p>This replaces the source only for <strong>{action.title || `Action #${action.id}`}</strong>. Other actions and history are unchanged.</p>
          <Button type="submit" disabled={blocked || !input.trim()}>Check document</Button>
          {candidate ? (
            <div className="document-replacement-confirmation">
              <p><strong>{candidate.title || `Document #${candidate.id}`}</strong> · Paperless #{candidate.id}</p>
              {candidate.paperless_url ? <a href={candidate.paperless_url} target="_blank" rel="noopener noreferrer">Inspect in Paperless</a> : null}
              <Button type="button" disabled={blocked} onClick={() => void run(() => onReplace(candidate.id))}>Use as source for this action</Button>
            </div>
          ) : null}
          <Button type="button" disabled={blocked} onClick={() => { setLinking(false); setCandidate(null); setError(null); }}>Cancel</Button>
        </form>
      ) : null}
      {confirmDiscard ? (
        <section aria-label="Confirm pending action dismissal">
          <h3>Mark these {pendingActions.length} pending actions as won&apos;t do?</h3>
          <p>Confirm that the source was removed and this work is no longer needed. Removing a document alone doesn&apos;t cancel its actions. History will be preserved.</p>
          <ul>{pendingActions.map((item) => <li key={item.id}>{item.title || `Action #${item.id}`}</li>)}</ul>
          <p>Reason: Source document removed; work no longer needed.</p>
          <div className="document-recovery-buttons">
            <Button disabled={blocked} onClick={() => { setConfirmDiscard(false); setError(null); }}>Cancel</Button>
            <Button disabled={blocked} onClick={() => void run(onDismiss)}>Confirm won&apos;t do</Button>
          </div>
        </section>
      ) : null}
      {busy ? <p role="status">Working...</p> : null}
      {error ? <p role="alert">{error}</p> : null}
    </section>
  );
}
