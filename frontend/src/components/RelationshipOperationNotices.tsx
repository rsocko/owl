import { useSyncExternalStore } from 'react';
import { checkRelationshipOperation, relationshipOperations, retryRelationshipOperation } from '../lib/relationshipOperations';
import { Button } from './ui';
import '../styles/document-workspace-inbox.css';

export default function RelationshipOperationNotices() {
  const operations = useSyncExternalStore(relationshipOperations.subscribe, relationshipOperations.snapshot);
  if (!operations.length) return null;
  return <aside className="relationship-operation-notices" aria-label="Document link saves" aria-live="polite">
    {operations.map((operation) => <div key={operation.id} className={`relationship-operation-notice is-${operation.state}`}>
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
    </div>)}
  </aside>;
}
