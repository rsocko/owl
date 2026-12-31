import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../lib/api';
import { formatDate, humanize, type CorrespondentActivity as Activity, type SourceDocument } from '../lib/documentSources';
import { Button } from './ui';
import LoadingSkeleton from './LoadingSkeleton';

export default function CorrespondentActivity({ correspondentId, sourceEvidenceAt, documents, onPreview, onActivity, refreshKey = 0 }: {
  correspondentId: number;
  /** Reloads in place, keeping the current evidence visible until the new result arrives. */
  refreshKey?: number;
  sourceEvidenceAt?: string | null;
  documents: SourceDocument[];
  onPreview: (document: SourceDocument) => void;
  onActivity?: (activity: Activity | null, error?: string | null) => void;
}) {
  const [activity, setActivity] = useState<Activity | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const onActivityRef = useRef(onActivity);
  onActivityRef.current = onActivity;

  const loadedFor = useRef('');

  useEffect(() => {
    let active = true;
    const key = `${correspondentId}:${revision}`;
    if (loadedFor.current !== key) {
      loadedFor.current = key;
      setActivity(null);
      onActivityRef.current?.(null);
    }
    setError(null);
    void endpoints.documentSources.activity(correspondentId).then((result) => {
      if (active) { setActivity(result); onActivityRef.current?.(result); }
    }).catch((reason: unknown) => {
      if (active) {
        const message = reason instanceof Error ? reason.message : 'Activity could not be loaded.';
        setError(message);
        onActivityRef.current?.(null, message);
      }
    });
    return () => { active = false; };
  }, [correspondentId, revision, refreshKey]);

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
      <h2>Recent activity</h2>
      <span>Action and payment events · Evidence may be stale or incomplete</span>
    </div>
    <div className="activity-grid">
      <section className="activity-group" aria-labelledby="activity-actions">
        <h3 id="activity-actions">Actions</h3>
        {error ? <div role="alert">Action and payment evidence unavailable: {error} <Button onClick={() => setRevision((value) => value + 1)}>Retry activity</Button></div> : !activity ? <LoadingSkeleton label="Loading action and payment evidence…" rows={2} /> : <dl>
          {actionRow('Latest update', activity.action, 'Updated')}
          {actionRow('Latest completed', activity.completed_action, 'Completed')}
        </dl>}
      </section>
      <section className="activity-group" aria-labelledby="activity-payments">
        <h3 id="activity-payments">Payment evidence</h3>
        {error ? <p>Unavailable; retry in Actions.</p> : !activity ? <LoadingSkeleton label="Loading payment evidence…" rows={2} /> : <dl>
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
      <p>Evidence is limited to current Paperless documents and their direct actions or payment checks. Possible matches and PAID tags are advisory; recorded matches do not complete an action. Times reflect the latest update, observation or recording, not necessarily when a payment occurred. Document date is not necessarily the arrival date. Source evidence last recorded: {formatDate(sourceEvidenceAt)}. Check availability and freshness are not evaluated here; evidence may be stale and other activity may exist.</p>
    </details>
  </>;
}
