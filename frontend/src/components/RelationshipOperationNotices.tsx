import { useEffect, useSyncExternalStore } from 'react';
import { checkRelationshipOperation, relationshipOperations, retryRelationshipOperation } from '../lib/relationshipOperations';
import { TOAST_DURATION } from '../lib/toast';
import { Button } from './ui';
import '../styles/document-workspace-inbox.css';

export default function RelationshipOperationNotices() {
  const operations = useSyncExternalStore(relationshipOperations.subscribe, relationshipOperations.snapshot);
  if (!operations.length) return null;
  return <aside className="relationship-operation-notices" aria-label="Document link notifications">
    {operations.map((operation) => <RelationshipOperationNotice key={operation.id} operation={operation} />)}
  </aside>;
}

function RelationshipOperationNotice({ operation }: {
  operation: ReturnType<typeof relationshipOperations.snapshot>[number];
}) {
  useEffect(() => {
    if (operation.state !== 'saved') return;
    const timer = window.setTimeout(
      () => relationshipOperations.dismiss(operation.id),
      TOAST_DURATION.success,
    );
    return () => window.clearTimeout(timer);
  }, [operation.id, operation.state]);

  const needsAttention = ['unknown', 'sync_pending', 'sync_failed', 'failed'].includes(operation.state);
  return <div
    className={`relationship-operation-notice is-${operation.state}`}
    role={needsAttention ? 'alert' : 'status'}
    aria-live={needsAttention ? 'assertive' : 'polite'}
  >
    <div>
      <strong>{operation.documentTitle} (#{operation.documentId}) → {operation.otherTitle} (#{operation.otherId})</strong>
      <span>{operation.message}</span>
    </div>
    <a href={`#/document-views/${operation.documentId}`}>View document</a>
    {operation.state === 'unknown' || operation.state === 'sync_pending'
      ? <Button size="sm" onClick={() => void checkRelationshipOperation(operation.id)}>Check status</Button> : null}
    {operation.state === 'sync_failed' && operation.relationshipId
      ? <Button size="sm" onClick={() => void retryRelationshipOperation(operation.id)}>Retry sync</Button> : null}
    {operation.state === 'unknown' ? <Button size="sm" variant="ghost" onClick={() => {
      if (window.confirm('This save is unconfirmed and may still finish. Review the document in OWL before retrying. Dismiss this warning anyway?')) {
        relationshipOperations.dismiss(operation.id, true);
      }
    }}>Dismiss warning</Button> : null}
    {operation.state !== 'saving' && operation.state !== 'unknown'
      ? <Button size="sm" variant="ghost" onClick={() => relationshipOperations.dismiss(operation.id)}>Dismiss</Button> : null}
  </div>;
}
