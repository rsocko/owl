import { afterEach, expect, it, vi } from 'vitest';
import { checkRelationshipOperation, relationshipOperations, trackRelationshipOperation } from './relationshipOperations';

const { paymentLinks, list } = vi.hoisted(() => ({ paymentLinks: vi.fn(), list: vi.fn() }));
vi.mock('./api', () => ({ endpoints: { relationships: { paymentLinks, list } } }));

afterEach(() => {
  for (const operation of relationshipOperations.snapshot()) relationshipOperations.dismiss(operation.id, true);
  vi.resetAllMocks();
});

it('does not confirm an uncertain posted decision from an older scheduled link', async () => {
  const context = {
    documentId: 1, documentTitle: 'Notice', otherId: 2, otherTitle: 'Bill', verb: 'Link' as const,
    paymentEvidence: { paymentDocumentId: 1, invoiceDocumentId: 2, status: 'posted' as const, actionId: 3 },
  };
  await expect(trackRelationshipOperation(context, () => Promise.reject(new Error('Connection lost')))).rejects.toThrow();
  const id = relationshipOperations.snapshot()[0].id;
  const link = { relationship_id: 'r', payment_document_id: 1, invoice_document_id: 2,
    evidence_status: 'scheduled', counted_action_ids: [], needs_review: false };
  paymentLinks.mockResolvedValue({ links: [link] });
  await checkRelationshipOperation(id);
  expect(relationshipOperations.snapshot()[0].state).toBe('unknown');
  expect(list).not.toHaveBeenCalled();

  paymentLinks.mockResolvedValue({ links: [{ ...link, evidence_status: 'posted', counted_action_ids: [3] }] });
  list.mockResolvedValue({ relationships: [{ id: 'r', paperless_projection_enabled: true, paperless_synced: true }] });
  await checkRelationshipOperation(id);
  expect(relationshipOperations.snapshot()[0].state).toBe('saved');
});
