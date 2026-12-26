import { useEffect, useRef, useState } from 'react';
import { endpoints } from '../../lib/api';
import type { IntakeCore } from './documentDetailsModel';
import DocumentPreviewPane from './DocumentPreviewPane';
import { Button } from '../ui';

type MetadataState = { status: 'loading' } | { status: 'ready'; core: IntakeCore } | { status: 'unavailable'; message: string };

function field(core: IntakeCore, key: string): string {
  const value = core.document.review_fields?.find((item) => item.field_key === key)?.value;
  if (typeof value !== 'string' && typeof value !== 'number') return 'Not available';
  const text = String(value).trim();
  if (!text) return 'Not available';
  if (key !== 'account_identifier') return text;
  const ending = text.match(/(?:ending\s+|[*•xX]{2,})([a-zA-Z0-9]{2,8})$/i);
  return ending ? `Ending ${ending[1]}` : 'Not available';
}

export default function DocumentComparisonDialog({ documentId, otherId, otherPeriod, currentLabel = 'Current', onClose }: {
  documentId: number;
  otherId: number;
  otherPeriod?: string;
  currentLabel?: string;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [metadata, setMetadata] = useState<Record<number, MetadataState>>({});
  const [metadataRevision, setMetadataRevision] = useState(0);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    if (element && typeof element.showModal === 'function') element.showModal();
    else if (element) element.open = true;
    return () => {
      if (element?.open && typeof element.close === 'function') element.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  useEffect(() => {
    let active = true;
    setMetadata({});
    for (const id of [documentId, otherId]) {
      void endpoints.intake.documentCore(id)
        .then((result) => {
          if (active) setMetadata((current) => ({ ...current, [id]: { status: 'ready', core: result as IntakeCore } }));
        })
        .catch((reason: unknown) => {
          if (active) setMetadata((current) => ({
            ...current, [id]: { status: 'unavailable', message: reason instanceof Error ? reason.message : 'Try again.' },
          }));
        });
    }
    return () => { active = false; };
  }, [documentId, otherId, metadataRevision]);

  const value = (id: number, key: string) => {
    if (key === 'period') return id === otherId && otherPeriod ? otherPeriod : 'Not available';
    const state = metadata[id];
    if (!state || state.status === 'loading') return 'Loading…';
    if (state.status === 'unavailable') return 'Unavailable';
    if (key === 'title') return state.core.document.title || 'Not available';
    if (key === 'date') return state.core.document.created?.slice(0, 10) || 'Not available';
    return field(state.core, key);
  };
  return <dialog ref={dialog} className="document-comparison-dialog" aria-labelledby="document-comparison-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="document-comparison-header">
      <div><h2 id="document-comparison-title">Compare documents</h2>
        <p>Inspect the PDFs and available metadata. Comparison does not decide membership or remove either document.</p></div>
      <Button onClick={onClose}>Close comparison</Button>
    </header>
    <div className="document-comparison-previews">
      {[documentId, otherId].map((id, index) => <section key={id} aria-label={`${index === 0 ? currentLabel : 'Other'} document preview`}>
        <h3>{index === 0 ? currentLabel : 'Other'} · #{id}</h3>
        <div className="document-comparison-preview">
          <DocumentPreviewPane title={`document #${id}`} previewUrl={`${endpoints.documents.previewUrl(id)}#page=1&view=FitH`} />
        </div>
      </section>)}
    </div>
    <div className="document-comparison-metadata">
      <h3>Key metadata</h3>
      {Object.entries(metadata).map(([id, state]) => state.status === 'unavailable'
        ? <p role="status" key={id}>Metadata for document #{id} unavailable: {state.message}{' '}
          <button type="button" className="intake-series-link" onClick={() => setMetadataRevision((value) => value + 1)}>Retry metadata</button></p> : null)}
      <table>
        <thead><tr><th>Field</th><th>{currentLabel} · #{documentId}</th><th>Other · #{otherId}</th></tr></thead>
        <tbody>{[
          ['Title', 'title'], ['Document date', 'date'], ['Coverage period', 'period'], ['Account', 'account_identifier'],
          ['Invoice number', 'invoice_number'], ['Amount', 'document_amount'], ['Due date', 'document_due_date'],
        ].map(([label, key]) => <tr key={key}><th scope="row">{label}</th><td>{value(documentId, key)}</td><td>{value(otherId, key)}</td></tr>)}</tbody>
      </table>
    </div>
  </dialog>;
}
