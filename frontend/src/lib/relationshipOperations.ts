import { endpoints } from './api';

interface Projection {
  synced?: boolean;
  error?: string | null;
}

export interface RelationshipOperationResponse {
  relationship?: { id: string };
  projection?: Projection | null;
}

interface OperationContext {
  documentId: number;
  documentTitle: string;
  otherId: number;
  otherTitle: string;
  verb: 'Link' | 'Remove' | 'Sync';
  relationshipId?: string;
  relationshipType?: string;
  sourceDocumentId?: number;
  paymentEvidence?: {
    paymentDocumentId: number;
    invoiceDocumentId: number;
    status: 'posted' | 'pending' | 'scheduled';
    actionId?: number;
  };
}

export interface RelationshipOperation extends OperationContext {
  id: number;
  state: 'saving' | 'saved' | 'sync_failed' | 'sync_pending' | 'failed' | 'unknown';
  message: string;
}

let operations: RelationshipOperation[] = [];
let nextId = 0;
const listeners = new Set<() => void>();
const eventSource = {};
const statusChecks = new Map<number, object>();

function warnBeforeUnload(event: BeforeUnloadEvent) {
  event.preventDefault();
  event.returnValue = '';
}

function publish() {
  if (operations.some((item) => item.state === 'saving' || item.state === 'unknown')) {
    window.addEventListener('beforeunload', warnBeforeUnload);
  } else {
    window.removeEventListener('beforeunload', warnBeforeUnload);
  }
  for (const listener of listeners) listener();
}

function update(id: number, changes: Partial<RelationshipOperation>) {
  operations = operations.map((item) => item.id === id ? { ...item, ...changes } : item);
  publish();
}

function announce(context: OperationContext) {
  window.dispatchEvent(new CustomEvent('owl-relationship-changed', {
    detail: { pair: [context.documentId, context.otherId], source: eventSource },
  }));
}

export const relationshipOperations = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  snapshot: () => operations,
  dismiss(id: number, acknowledgeUnconfirmed = false) {
    statusChecks.delete(id);
    operations = operations.filter((item) => item.id !== id || item.state === 'saving'
      || (item.state === 'unknown' && !acknowledgeUnconfirmed));
    publish();
  },
};

// Requests belong to the app, not the document panel. Navigation never aborts them.
export async function trackRelationshipOperation<T extends RelationshipOperationResponse>(
  context: OperationContext, request: () => Promise<T>,
): Promise<T> {
  const id = ++nextId;
  operations = [...operations, { ...context, id, state: 'saving', message: `${context.verb === 'Sync' ? 'Syncing with Paperless' : 'Saving in OWL and syncing with Paperless'}… Switching documents will not cancel this request.` }];
  publish();
  try {
    const response = await request();
    if (!response.relationship?.id) throw new Error('OWL did not acknowledge the relationship. Check its status before retrying.');
    update(id, {
      relationshipId: response.relationship?.id || context.relationshipId,
      state: response.projection?.synced === false ? 'sync_failed' : 'saved',
      message: response.projection?.synced === false
        ? `${context.verb === 'Remove' ? 'Removed' : 'Saved'} in OWL. Paperless sync failed: ${response.projection.error || 'Retry sync.'}`
        : context.verb === 'Remove' ? 'Link removed.' : context.verb === 'Sync' ? 'Paperless sync confirmed.' : 'Link saved.',
    });
    announce(context);
    return response;
  } catch (reason) {
    const rejected = reason instanceof Error && 'status' in reason && typeof reason.status === 'number'
      && reason.status >= 400 && reason.status < 500 && reason.status !== 408;
    update(id, {
      state: context.verb === 'Sync' ? 'sync_failed' : rejected ? 'failed' : 'unknown',
      message: context.verb === 'Sync'
        ? `The OWL link is unchanged; Paperless sync could not be confirmed. ${reason instanceof Error ? reason.message : 'Retry sync.'}`
        : rejected ? `Save rejected: ${reason.message}`
          : `Save not confirmed. It may have reached OWL; check its status before retrying. ${reason instanceof Error ? reason.message : ''}`,
    });
    throw reason;
  }
}

export async function checkRelationshipOperation(id: number) {
  const operation = operations.find((item) => item.id === id);
  if (!operation || operation.state === 'saving') return;
  const check = {};
  statusChecks.set(id, check);
  try {
    if (operation.paymentEvidence) {
      const expected = operation.paymentEvidence;
      const result = await endpoints.relationships.paymentLinks(operation.documentId);
      if (statusChecks.get(id) !== check) return;
      const link = result.links.find((item) =>
        item.payment_document_id === expected.paymentDocumentId
        && item.invoice_document_id === expected.invoiceDocumentId
        && item.evidence_status === expected.status
        && !item.needs_review
        && (expected.actionId == null || item.counted_action_ids.includes(expected.actionId)),
      );
      if (link) {
        const saved = await endpoints.relationships.list(operation.documentId) as {
          relationships: Array<{ id: string; paperless_synced?: boolean; paperless_projection_enabled?: boolean; projection_error?: string | null }>;
        };
        if (statusChecks.get(id) !== check) return;
        const relationship = saved.relationships.find((item) => item.id === link.relationship_id);
        const pending = !relationship || (relationship.paperless_projection_enabled && !relationship.paperless_synced);
        update(id, { relationshipId: link.relationship_id,
          state: pending ? relationship?.projection_error ? 'sync_failed' : 'sync_pending' : 'saved',
          message: pending ? `Payment link confirmed in OWL. ${relationship?.projection_error || 'Paperless sync is not yet confirmed.'}` : 'Payment link confirmed in OWL.' });
      } else {
        update(id, { message: 'The requested payment decision is still unconfirmed. Check the document before retrying; an earlier request may still finish.' });
      }
      announce(operation);
      return;
    }
    const response = await endpoints.relationships.list(operation.documentId) as {
      relationships: Array<{ id: string; source_document_id: number; target_document_id: number;
        relationship_type: string; paperless_synced?: boolean; paperless_projection_enabled?: boolean;
        projection_error?: string | null }>;
    };
    if (statusChecks.get(id) !== check) return;
    const relationship = response.relationships.find((item) => operation.relationshipId
      ? item.id === operation.relationshipId
      : [item.source_document_id, item.target_document_id].includes(operation.otherId)
        && (!operation.relationshipType || item.relationship_type === operation.relationshipType)
        && (!['follows', 'supersedes'].includes(item.relationship_type)
          || item.source_document_id === operation.sourceDocumentId));
    if (operation.verb === 'Remove' && !relationship) {
      update(id, { state: 'saved', message: 'Removal confirmed in OWL. Paperless sync status is available in Settings → Relationship sync.' });
    } else if (relationship && operation.verb !== 'Remove') {
      update(id, { relationshipId: relationship.id,
        state: relationship.paperless_projection_enabled && !relationship.paperless_synced
          ? relationship.projection_error ? 'sync_failed' : 'sync_pending' : 'saved',
        message: relationship.paperless_projection_enabled && !relationship.paperless_synced
          ? `Saved in OWL. ${relationship.projection_error || 'Paperless sync is not yet confirmed.'}` : 'Link confirmed in OWL.',
      });
    } else {
      update(id, { message: 'Save is still unconfirmed. Check the document before retrying; an earlier request may still finish.' });
    }
    announce(operation);
  } catch (reason) {
    if (statusChecks.get(id) !== check) return;
    update(id, { message: `Status check failed; no changes were made. ${reason instanceof Error ? reason.message : 'Try again.'}` });
  }
}

export async function retryRelationshipOperation(id: number) {
  const operation = operations.find((item) => item.id === id);
  if (!operation?.relationshipId || operation.state !== 'sync_failed') return;
  statusChecks.delete(id);
  update(id, { state: 'saving', message: 'Retrying Paperless sync; the OWL link is already saved…' });
  try {
    const response = await endpoints.relationships.retryProjection(operation.relationshipId) as RelationshipOperationResponse;
    if (!response.relationship?.id || typeof response.projection?.synced !== 'boolean') {
      throw new Error('Paperless sync was not acknowledged. Check its status before retrying.');
    }
    update(id, {
      state: response.projection?.synced === false ? 'sync_failed' : 'saved',
      message: response.projection?.synced === false ? `Saved in OWL. Paperless sync failed: ${response.projection.error || 'Try again.'}` : 'Paperless sync confirmed.',
    });
    announce(operation);
  } catch (reason) {
    update(id, { state: 'sync_failed', message: `The OWL link is unchanged; sync could not be confirmed. ${reason instanceof Error ? reason.message : 'Try again.'}` });
  }
}
