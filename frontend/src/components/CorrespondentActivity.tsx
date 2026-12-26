import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../lib/api';
import { formatDate, humanize, type CorrespondentActivity as Activity, type SourceDocument } from '../lib/documentSources';
import { Button } from './ui';

export default function CorrespondentActivity({ correspondentId, sourceEvidenceAt, documents, latestDocument, documentsLoading, documentsError, onRetryDocuments, onPreview }: {
  correspondentId: number;
  sourceEvidenceAt?: string | null;
  documents: SourceDocument[];
  latestDocument?: SourceDocument;
  documentsLoading: boolean;
  documentsError: string | null;
  onRetryDocuments: () => void;
  onPreview: (document: SourceDocument) => void;
}) {
  const [activity, setActivity] = useState<Activity | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setActivity(null);
    setError(null);
    void endpoints.documentSources.activity(correspondentId).then((result) => {
      if (active) setActivity(result);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Activity could not be loaded.');
    });
    return () => { active = false; };
  }, [correspondentId, revision]);

  const actionRow = (label: string, action: Activity['action'], dateLabel: string) => <div className="activity-entry">
    <dt>{label}</dt>
    <dd>{action ? <>
      <Link to={`/actions/${action.action_id}`}>{action.title}</Link>
      <span className="activity-meta">{humanize(action.action_type)}{dateLabel === 'Completed' && action.status === 'completed' ? '' : ` · ${humanize(action.status)}`} · {dateLabel} {formatDate(action.observed_at)} · document #{action.document_id}</span>
    </> : <span className="activity-meta">No evidence returned</span>}</dd>
  </div>;
  const documentLink = (documentId: number, label: string) => {
    const document = documents.find((item) => item.id === documentId);
    return document ? <> · <button type="button" className="activity-document-link" aria-label={`View document #${documentId} for ${label}`} onClick={() => onPreview(document)}>View document</button></> : null;
  };
  const paymentRow = (label: string, payment: Activity['possible_payment'], dateLabel: string) => <div className="activity-entry">
    <dt>{label}</dt>
    <dd>{payment ? <>
      <span>{payment.status === 'paid' || payment.status === 'posted' ? 'Posted transaction' : payment.status === 'pending' ? 'Pending transaction' : 'Transaction status unavailable'}</span>
      {payment.action_id ? <> · <Link to={`/actions/${payment.action_id}`}>Review action</Link></> : null}
      {documentLink(payment.document_id, label.toLowerCase())}
      <span className="activity-meta">Transaction date {formatDate(payment.transaction_date)} · {dateLabel} {formatDate(payment.observed_at)} · {payment.source === 'action_payment_check' ? 'action payment check' : 'document payment check'} · document #{payment.document_id}</span>
    </> : <span className="activity-meta">No evidence returned</span>}</dd>
  </div>;

  return <>
    <div className="activity-header">
      <h2>Latest activity</h2>
      <span>Payment evidence is advisory and may be stale · Activity may be incomplete</span>
    </div>
    <div className="activity-grid">
      <section className="activity-group" aria-labelledby="activity-documents">
        <h3 id="activity-documents">Documents</h3>
        <dl>
          <div className="activity-entry">
            <dt>Latest by document date</dt>
            <dd>{documentsLoading ? <span role="status">Loading documents…</span> : documentsError ? <span role="alert">Documents unavailable: {documentsError} <Button onClick={onRetryDocuments}>Retry documents</Button></span> : latestDocument ? <>
              <button type="button" className="activity-document-link" onClick={() => onPreview(latestDocument)}>View {latestDocument.title}</button>
              <span className="activity-meta">Document date {formatDate(latestDocument.created)} · Paperless #{latestDocument.id}</span>
            </> : <span className="activity-meta">No documents returned</span>}</dd>
          </div>
          <div className="activity-entry"><dt>Source evidence recorded</dt><dd>{formatDate(sourceEvidenceAt)}</dd></div>
        </dl>
      </section>
      <section className="activity-group" aria-labelledby="activity-actions">
        <h3 id="activity-actions">Actions</h3>
        {error ? <div role="alert">Action and payment evidence unavailable: {error} <Button onClick={() => setRevision((value) => value + 1)}>Retry activity</Button></div> : !activity ? <p role="status">Loading action and payment evidence…</p> : <dl>
          {actionRow('Latest update', activity.action, 'Updated')}
          {actionRow('Latest completed', activity.completed_action, 'Completed')}
        </dl>}
      </section>
      <section className="activity-group" aria-labelledby="activity-payments">
        <h3 id="activity-payments">Payment evidence</h3>
        {error ? <p>Unavailable; retry in Actions.</p> : !activity ? <p>Loading…</p> : <dl>
          {paymentRow('Possible payment', activity.possible_payment, 'Observed')}
          {paymentRow('Recorded match', activity.recorded_payment, 'Recorded')}
          <div className="activity-entry">
            <dt>Cached Paperless PAID tag</dt>
            <dd>{activity.paid_tag ? <>Document #{activity.paid_tag.document_id}{documentLink(activity.paid_tag.document_id, 'PAID tag')}<span className="activity-meta">Last checked {formatDate(activity.paid_tag.observed_at)}{activity.paid_tag.refresh_failed ? ' · latest refresh failed' : ''}</span></> : <span className="activity-meta">No evidence returned</span>}</dd>
          </div>
        </dl>}
      </section>
    </div>
    <details className="activity-details">
      <summary>About this evidence</summary>
      <p>Evidence is limited to current Paperless documents and their direct actions or payment checks. Possible matches and PAID tags are advisory; recorded matches do not complete an action. Times reflect the latest update, observation or recording, not necessarily when a payment occurred. Document date is not necessarily the arrival date. Check availability and freshness are not evaluated here; evidence may be stale and other activity may exist.</p>
    </details>
  </>;
}
