import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DocumentPaymentEvidencePanel from './DocumentPaymentEvidencePanel';

const mocks = vi.hoisted(() => ({ documentPaymentCheck: vi.fn(), reviewDocumentPayment: vi.fn(), checkDocumentPayment: vi.fn(), updateAction: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: { actionQueue: mocks } }));
vi.mock('./useSeriesPaymentPriority', () => ({ useSeriesPaymentPriority: () => ({ priority: null, priorityError: '' }) }));

beforeEach(() => vi.resetAllMocks());
const check = (state: string, candidates: unknown[] = []) => ({
  document_payment_check: { state, revision: 1, candidates, confirmed_evidence: [] },
});

it.each([
  ['unchecked', 'Transactions have not been checked.'],
  ['checking', 'Still searching transaction records…'],
  ['no_match', 'No transactions met the match threshold.'],
  ['source_unavailable', 'The transaction source is unavailable. Retry the check when it is available.'],
])('distinguishes transaction check state %s', async (state, expected) => {
  mocks.documentPaymentCheck.mockResolvedValue(check(state));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  expect(await screen.findByText(expected)).toBeInTheDocument();
});

it('records a transaction as evidence without completing an action', async () => {
  const candidate = {
    id: 'txn-1', payee: 'Example', amount: 25, currency: 'USD', transaction_date: '2026-10-10',
    status: 'posted', account_display_name: 'Checking', confidence: 'possible', score: 80,
    match_reasons: [], recorded: false, rejected: false, can_confirm: true, can_reject: true,
  };
  mocks.documentPaymentCheck.mockResolvedValue(check('multiple_matches', [candidate]));
  mocks.reviewDocumentPayment.mockResolvedValue(check('multiple_matches', [{ ...candidate, recorded: true, can_confirm: false }]));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm evidence' }));
  await waitFor(() => expect(mocks.reviewDocumentPayment).toHaveBeenCalledWith(42, expect.objectContaining({
    action: 'confirm', transaction_ref: 'txn-1', revision: 1,
  })));
  expect(mocks.updateAction).not.toHaveBeenCalled();
  expect(await screen.findByText('Confirmed evidence link')).toBeInTheDocument();
});

it('explains incomplete transaction search criteria', async () => {
  mocks.documentPaymentCheck.mockResolvedValue(check('unchecked'));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check transactions' }));
  expect(await screen.findByText(/Enter a payee, positive amount/)).toBeInTheDocument();
  expect(mocks.checkDocumentPayment).not.toHaveBeenCalled();
});
