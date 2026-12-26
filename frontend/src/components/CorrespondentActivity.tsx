import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../lib/api';
import { formatDate, humanize, type CorrespondentActivity as Activity } from '../lib/documentSources';
import { Button } from './ui';

export default function CorrespondentActivity({ correspondentId }: { correspondentId: number }) {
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

  if (error) return <div role="alert">Action and payment evidence unavailable: {error} <Button onClick={() => setRevision((value) => value + 1)}>Retry activity</Button></div>;
  if (!activity) return <p role="status">Loading action and payment evidence…</p>;

  const actionLine = (label: string, action: Activity['action']) => action
    ? <p>{label}: <Link to={`/actions/${action.action_id}`}>{action.title}</Link> · {humanize(action.action_type)} · {humanize(action.status)} · {formatDate(action.observed_at)} · document #{action.document_id}</p>
    : <p>{label}: no dated evidence returned.</p>;
  const paymentLine = (label: string, payment: Activity['possible_payment']) => payment
    ? <p>{label}: {payment.status === 'paid' || payment.status === 'posted' ? 'Posted transaction' : payment.status === 'pending' ? 'Pending transaction' : 'Transaction status unavailable'} · transaction date {formatDate(payment.transaction_date)} · {label === 'Possible payment' ? 'observed' : 'recorded'} {formatDate(payment.observed_at)} · {payment.source === 'action_payment_check' ? 'action payment check' : 'document payment check'} · document #{payment.document_id}{payment.action_id ? <> · <Link to={`/actions/${payment.action_id}`}>Review action</Link></> : null}</p>
    : <p>{label}: no evidence returned.</p>;

  return <>
    {actionLine('Latest action update', activity.action)}
    {actionLine('Latest completed action', activity.completed_action)}
    {paymentLine('Possible payment', activity.possible_payment)}
    {paymentLine('Recorded payment match', activity.recorded_payment)}
    {activity.paid_tag ? <p>Cached Paperless PAID tag: document #{activity.paid_tag.document_id} · last checked {formatDate(activity.paid_tag.observed_at)}{activity.paid_tag.refresh_failed ? ' · latest refresh failed' : ''}</p> : <p>Cached Paperless PAID tag: no evidence returned.</p>}
    <p>Evidence is limited to current Paperless documents and their direct actions or payment checks. Possible matches and PAID tags are advisory; recorded matches do not complete an action. Times reflect the latest update, observation or recording, not necessarily when a payment occurred. Check availability and freshness are not evaluated here; evidence may be stale and other activity may exist.</p>
  </>;
}
