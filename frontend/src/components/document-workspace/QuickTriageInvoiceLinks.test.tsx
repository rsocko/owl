import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import QuickTriageInvoiceLinks from './QuickTriageInvoiceLinks';

const { candidates, paymentLinks, createPaymentEvidence } = vi.hoisted(() => ({
  candidates: vi.fn(), paymentLinks: vi.fn(), createPaymentEvidence: vi.fn(),
}));
vi.mock('../../lib/api', () => ({
  ApiError: class extends Error { details?: unknown; },
  endpoints: {
    intake: { relationshipCandidates: candidates },
    relationships: { paymentLinks, createPaymentEvidence },
    documents: { thumbnailUrl: (id: number) => `/thumbnail/${id}` },
  },
}));
vi.mock('../../lib/relationshipOperations', () => {
  const operations: never[] = [];
  return {
    relationshipOperations: { subscribe: () => () => {}, snapshot: () => operations },
    trackRelationshipOperation: (_context: unknown, request: () => Promise<unknown>) => request(),
  };
});
vi.mock('../DocumentViewerModal', () => ({ default: () => null }));

const action = (id: number) => ({ id, title: `Payment ${id}`, status: 'pending', amount: 25, currency: 'USD', due_date: null });
const candidate = {
  document: { id: 8, title: 'Water bill', document_date: '2026-01-01', amount: 50, currency: 'USD' },
  recommendation: { reason_codes: ['correspondent_match'] },
  pay_actions: [action(11), action(12)],
};

beforeEach(() => {
  candidates.mockReset().mockResolvedValue({ candidates: [candidate] });
  paymentLinks.mockReset().mockResolvedValue({ links: [] });
  createPaymentEvidence.mockReset().mockResolvedValue({ relationship: { id: 'saved' }, projection: { synced: true } });
});

describe('payment to invoice review', () => {
  it('only links a posted proof when the operator chooses status and the payment action', async () => {
    render(<QuickTriageInvoiceLinks documentId={1} documentTitle="Payment proof" refreshKey="" />);
    const card = (await screen.findByText('Water bill')).closest('article')!;
    expect(within(card).getByText('Possible invoice')).toBeInTheDocument();
    expect(within(card).getByRole('button', { name: 'View Water bill' })).toBeInTheDocument();
    fireEvent.click(within(card).getByText('Review link'));
    expect(createPaymentEvidence).not.toHaveBeenCalled();
    expect(within(card).getByRole('button', { name: 'Link invoice' })).toBeDisabled();
    fireEvent.change(within(card).getByLabelText('Payment status for Water bill'), { target: { value: 'posted' } });
    fireEvent.change(within(card).getByLabelText('Payment action for Water bill'), { target: { value: '12' } });
    fireEvent.click(within(card).getByRole('checkbox', { name: /separate payment/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Link invoice' }));
    await waitFor(() => expect(createPaymentEvidence).toHaveBeenCalledWith({
      left_document_id: 1, right_document_id: 8, payment_document_id: 1,
      evidence_status: 'posted', action_id: 12, confirm_distinct_payment: true,
    }));
  });

  it('finds an invoice manually and records a scheduled notice without a payment action', async () => {
    candidates.mockResolvedValueOnce({ candidates: [] }).mockResolvedValueOnce({ candidates: [candidate] });
    render(<QuickTriageInvoiceLinks documentId={1} documentTitle="Payment notice" refreshKey="" />);
    expect(await screen.findByText(/No invoice suggestions found/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Find another invoice'));
    fireEvent.change(screen.getByLabelText('Search invoices or documents'), { target: { value: 'Water' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const card = (await screen.findByText('Water bill')).closest('article')!;
    fireEvent.click(within(card).getByText('Review link'));
    fireEvent.change(within(card).getByLabelText('Payment status for Water bill'), { target: { value: 'scheduled' } });
    expect(within(card).queryByLabelText('Payment action for Water bill')).not.toBeInTheDocument();
    fireEvent.click(within(card).getByRole('button', { name: 'Link invoice' }));
    await waitFor(() => expect(createPaymentEvidence).toHaveBeenCalledWith({
      left_document_id: 1, right_document_id: 8, payment_document_id: 1,
      evidence_status: 'scheduled', confirm_distinct_payment: false,
    }));
    expect(candidates).toHaveBeenCalledWith(1, 'Water', {}, { purpose: 'invoice', signal: expect.any(AbortSignal) });
  });

  it('does not offer linking if the payment actions could not be checked', async () => {
    candidates.mockResolvedValue({ candidates: [candidate], pay_actions_unavailable: true });
    render(<QuickTriageInvoiceLinks documentId={1} documentTitle="Proof" refreshKey="" />);
    expect(await screen.findByText(/Payment actions could not be checked/)).toBeInTheDocument();
    const card = screen.getByText('Water bill').closest('article')!;
    fireEvent.click(within(card).getByText('Review link'));
    expect(within(card).getByLabelText('Payment status for Water bill')).toBeDisabled();
    expect(createPaymentEvidence).not.toHaveBeenCalled();
  });

  it('lets the operator confirm a distinct payment after a duplicate warning', async () => {
    createPaymentEvidence.mockRejectedValueOnce(new Error('This payment already has other proof.'))
      .mockResolvedValueOnce({ relationship: { id: 'saved' }, counted: true });
    render(<QuickTriageInvoiceLinks documentId={1} documentTitle="Proof" refreshKey="" />);
    const card = (await screen.findByText('Water bill')).closest('article')!;
    fireEvent.click(within(card).getByText('Review link'));
    fireEvent.change(within(card).getByLabelText('Payment status for Water bill'), { target: { value: 'posted' } });
    fireEvent.change(within(card).getByLabelText('Payment action for Water bill'), { target: { value: '11' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Link invoice' }));
    expect(await within(card).findByText('This payment already has other proof.')).toBeInTheDocument();
    fireEvent.click(within(card).getByRole('checkbox', { name: /separate payment/ }));
    fireEvent.click(within(card).getByRole('button', { name: 'Link invoice' }));
    await waitFor(() => expect(createPaymentEvidence).toHaveBeenLastCalledWith(expect.objectContaining({
      confirm_distinct_payment: true, action_id: 11,
    })));
  });

  it('shows a saved scheduled notice as not counted and requires an explicit posted decision', async () => {
    candidates.mockResolvedValue({ candidates: [] });
    paymentLinks.mockResolvedValue({ links: [{
      relationship_id: 'r1', payment_document_id: 1, invoice_document_id: 8,
      evidence_status: 'scheduled', counted: false, counted_action_ids: [], pay_actions: [action(11)], needs_review: false,
    }] });
    render(<QuickTriageInvoiceLinks documentId={1} documentTitle="Notice" refreshKey="" />);
    expect(await screen.findByText(/Linked · scheduled · Not counted/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Review payment decision'));
    expect(screen.getByRole('button', { name: 'Save payment decision' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Payment status for Invoice #8'), { target: { value: 'posted' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save payment decision' }));
    await waitFor(() => expect(createPaymentEvidence).toHaveBeenCalledWith(expect.objectContaining({ evidence_status: 'posted' })));
  });

  it('keeps saved payment links visible when suggestions fail', async () => {
    candidates.mockRejectedValue(new Error('Search unavailable'));
    paymentLinks.mockResolvedValue({ links: [{
      relationship_id: 'r1', payment_document_id: 1, invoice_document_id: 8,
      evidence_status: 'posted', counted: true, counted_action_ids: [11], pay_actions: [action(11)], needs_review: false,
    }] });
    render(<QuickTriageInvoiceLinks documentId={1} documentTitle="Proof" refreshKey="" />);
    expect(await screen.findByText(/Invoice suggestions unavailable: Search unavailable/)).toBeInTheDocument();
    expect(screen.getByText('Invoice #8')).toBeInTheDocument();
    expect(screen.getByText(/Recorded as evidence for a payment action/)).toBeInTheDocument();
  });
});
