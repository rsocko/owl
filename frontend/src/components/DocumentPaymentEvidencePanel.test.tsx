import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DocumentPaymentEvidencePanel from './DocumentPaymentEvidencePanel';

const mocks = vi.hoisted(() => ({ documentPaymentCheck: vi.fn(), reviewDocumentPayment: vi.fn(), reviewDocumentPaymentBatch: vi.fn(), checkDocumentPayment: vi.fn(), updateAction: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: { actionQueue: mocks } }));
vi.mock('./useSeriesPaymentPriority', () => ({ useSeriesPaymentPriority: () => ({ priority: null, priorityError: '' }) }));

beforeEach(() => { vi.resetAllMocks(); sessionStorage.clear(); });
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
  expect(await screen.findByText('Confirmed evidence')).toBeInTheDocument();
});

it('keeps confirmed evidence in the list when a later search omits it and allows removal', async () => {
  mocks.documentPaymentCheck.mockResolvedValue({
    document_payment_check: {
      state: 'no_match', revision: 3, candidates: [], confirmed_evidence: [{
        transaction_ref: 'saved-transaction',
        candidate: { payee: 'Saved payee', amountMinor: 2500, currency: 'USD', transactionDate: '2026-10-10', transactionState: 'posted' },
      }],
    },
  });
  mocks.reviewDocumentPayment.mockResolvedValue(check('no_match'));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  expect(await screen.findByText('Saved payee')).toBeInTheDocument();
  expect(screen.getByText('Confirmed evidence')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Remove confirmed evidence' }));
  await waitFor(() => expect(mocks.reviewDocumentPayment).toHaveBeenCalledWith(42, expect.objectContaining({
    action: 'reject', transaction_ref: 'saved-transaction', revision: 3,
  })));
});

it('shows pending transaction status and keeps match details in a disclosure', async () => {
  mocks.documentPaymentCheck.mockResolvedValue(check('multiple_matches', [{
    id: 'txn-2', payee: 'Example', amount: 25, currency: 'USD', transaction_date: '2026-10-10',
    status: 'pending', account_display_name: 'Checking', account_last_four: '1234', confidence: 'possible',
    score: 80, match_reasons: ['amount_match'], recorded: false, rejected: false, can_confirm: true, can_reject: true,
  }]));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  expect(await screen.findByText('Possible match')).toBeInTheDocument();
  expect(screen.getByText('Pending transaction')).toBeInTheDocument();
  expect(screen.getByText('Pending transactions are not posted payment.')).toBeInTheDocument();
  const details = screen.getByTitle('Show match details').closest('details');
  expect(details).not.toHaveAttribute('open');
  expect(screen.getByText('amount match')).toBeInTheDocument();
});

it('keeps transaction results visible while search criteria are collapsed in compact mode', async () => {
  mocks.documentPaymentCheck.mockResolvedValue(check('multiple_matches', [{
    id: 'txn-2', payee: 'Example', amount: 25, currency: 'USD', transaction_date: '2026-10-10',
    status: 'pending', account_display_name: 'Checking', confidence: 'possible',
    score: 80, match_reasons: [], recorded: false, rejected: false, can_confirm: true, can_reject: true,
  }]));
  render(<DocumentPaymentEvidencePanel documentId={42} compact />);
  expect(await screen.findByText('Pending transaction')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Confirm evidence' })).toBeVisible();
  const disclosure = screen.getByText('Search details').closest('details');
  expect(disclosure).not.toHaveAttribute('open');
  fireEvent.click(screen.getByText('Search details'));
  expect(screen.getByRole('button', { name: 'Check again' })).toBeVisible();
});

it('reports actual document evidence counts and does not mark an incomplete search clean', async () => {
  const onReviewSummary = vi.fn();
  mocks.documentPaymentCheck.mockResolvedValue({
    document_payment_check: {
      state: 'multiple_matches',
      revision: 2,
      candidates: [
        { id: 'confirmed', payee: 'Saved', amount: 25, currency: 'USD', transaction_date: '2026-10-10', status: 'posted', account_display_name: 'Checking', confidence: 'high', score: 90, match_reasons: [], recorded: true, rejected: false, can_confirm: false, can_reject: true },
        { id: 'suggested', payee: 'Possible', amount: 25, currency: 'USD', transaction_date: '2026-10-10', status: 'posted', account_display_name: 'Checking', confidence: 'medium', score: 70, match_reasons: [], recorded: false, rejected: false, can_confirm: true, can_reject: true },
        { id: 'dismissed', payee: 'Dismissed', amount: 25, currency: 'USD', transaction_date: '2026-10-10', status: 'posted', account_display_name: 'Checking', confidence: 'low', score: 50, match_reasons: [], recorded: false, rejected: true, can_confirm: false, can_reject: false },
      ],
      confirmed_evidence: [{
        transaction_ref: 'confirmed',
        candidate: { payee: 'Saved', amountMinor: 2500, currency: 'USD', transactionDate: '2026-10-10', transactionState: 'posted' },
      }],
    },
  });
  render(<DocumentPaymentEvidencePanel documentId={42} onReviewSummary={onReviewSummary} />);

  expect(onReviewSummary).toHaveBeenCalledWith({ linked: 0, suggested: 0, state: 'loading' });
  await waitFor(() => expect(onReviewSummary).toHaveBeenLastCalledWith({
    linked: 1, suggested: 1, state: 'ready',
  }));
});

it('reports a limited source separately from an unchecked search', async () => {
  const onReviewSummary = vi.fn();
  mocks.documentPaymentCheck.mockResolvedValue({
    document_payment_check: {
      state: 'source_unavailable', revision: 1, search_error_code: 'transaction_search_limit_exceeded',
      candidates: [{
        id: 'retained', payee: 'Saved', amount: 25, currency: 'USD', transaction_date: '2026-10-10',
        status: 'posted', account_display_name: 'Checking', confidence: 'high', score: 90,
        match_reasons: [], recorded: true, rejected: false, can_confirm: false, can_reject: true,
      }], confirmed_evidence: [],
    },
  });
  render(<DocumentPaymentEvidencePanel documentId={42} onReviewSummary={onReviewSummary} />);

  await waitFor(() => expect(onReviewSummary).toHaveBeenLastCalledWith({
    linked: 1, suggested: 0, state: 'limited',
  }));
});

it('retains an uncertain review across remounts and retries the identical decision', async () => {
  const candidate = {
    id: 'txn-1', payee: 'Example', amount: 25, currency: 'USD', transaction_date: '2026-10-10',
    status: 'posted', account_display_name: 'Checking', confidence: 'possible', score: 80,
    match_reasons: [], recorded: false, rejected: false, can_confirm: true, can_reject: true,
  };
  mocks.documentPaymentCheck.mockResolvedValue(check('multiple_matches', [candidate]));
  mocks.reviewDocumentPayment.mockRejectedValue(new Error('Connection lost'));
  const first = render(<DocumentPaymentEvidencePanel documentId={42} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm evidence' }));
  expect(await screen.findByText(/The result is unconfirmed/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Confirm evidence' })).toBeDisabled();
  const original = mocks.reviewDocumentPayment.mock.calls[0];
  first.unmount();
  mocks.reviewDocumentPayment.mockResolvedValue(check('multiple_matches', [{ ...candidate, recorded: true, can_confirm: false }]));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  expect(await screen.findByText(/original request may still complete/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry same decision' }));
  expect(await screen.findByText('Confirmed evidence')).toBeInTheDocument();
  expect(mocks.reviewDocumentPayment).toHaveBeenCalledTimes(2);
  expect(mocks.reviewDocumentPayment.mock.calls[1]).toEqual(original);
  expect(sessionStorage.getItem('owl:document-payment-review:42')).toBeNull();
});

it('dismisses only unconfirmed transaction suggestions and can undo the batch', async () => {
  const candidate = {
    id: 'txn-1', payee: 'Example', amount: 25, currency: 'USD', transaction_date: '2026-10-10',
    status: 'posted', account_display_name: 'Checking', confidence: 'possible', score: 80,
    match_reasons: [], recorded: false, rejected: false, can_confirm: true, can_reject: true,
  };
  const confirmed = { ...candidate, id: 'txn-2', recorded: true, can_confirm: false };
  mocks.documentPaymentCheck.mockResolvedValue(check('multiple_matches', [candidate, confirmed]));
  mocks.reviewDocumentPaymentBatch
    .mockResolvedValueOnce({ document_payment_check: { ...check('multiple_matches', [{ ...candidate, rejected: true, can_reject: false }, confirmed]).document_payment_check, revision: 2 } })
    .mockResolvedValueOnce({ document_payment_check: { ...check('multiple_matches', [candidate, confirmed]).document_payment_check, revision: 3 } });
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all suggestions' }));
  const undo = await screen.findByRole('button', { name: 'Undo dismissal' });
  const sent = mocks.reviewDocumentPaymentBatch.mock.calls[0][1];
  expect(sent).toMatchObject({ action: 'reject_all', transaction_refs: ['txn-1'], revision: 1 });
  fireEvent.click(undo);
  await waitFor(() => expect(mocks.reviewDocumentPaymentBatch).toHaveBeenCalledWith(42, expect.objectContaining({
    action: 'undo_reject', rejection_key: sent.idempotency_key, revision: 2,
  })));
  expect(await screen.findByText('Possible match')).toBeInTheDocument();
  expect(screen.getByText('Confirmed evidence')).toBeInTheDocument();
  expect(mocks.updateAction).not.toHaveBeenCalled();
});

it('retries an uncertain bulk dismissal with the same operation after remount', async () => {
  const candidate = {
    id: 'txn-1', payee: 'Example', amount: 25, currency: 'USD', transaction_date: '2026-10-10',
    status: 'posted', account_display_name: 'Checking', confidence: 'possible', score: 80,
    match_reasons: [], recorded: false, rejected: false, can_confirm: true, can_reject: true,
  };
  mocks.documentPaymentCheck.mockResolvedValue(check('multiple_matches', [candidate]));
  mocks.reviewDocumentPaymentBatch.mockRejectedValueOnce(new Error('Connection lost'));
  const first = render(<DocumentPaymentEvidencePanel documentId={42} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all suggestions' }));
  expect(await screen.findByText(/The result is unconfirmed/)).toBeInTheDocument();
  const original = mocks.reviewDocumentPaymentBatch.mock.calls[0];
  first.unmount();
  mocks.reviewDocumentPaymentBatch.mockResolvedValue(check('multiple_matches', [{ ...candidate, rejected: true, can_reject: false }]));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry same decision' }));
  expect(await screen.findByRole('button', { name: 'Undo dismissal' })).toBeInTheDocument();
  expect(mocks.reviewDocumentPaymentBatch.mock.calls[1]).toEqual(original);
});

it('does not send a review when its recovery state cannot be saved', async () => {
  mocks.documentPaymentCheck.mockResolvedValue(check('multiple_matches', [{
    id: 'txn-1', payee: 'Example', amount: 25, currency: 'USD', transaction_date: '2026-10-10',
    status: 'posted', account_display_name: 'Checking', confidence: 'possible', score: 80,
    match_reasons: [], recorded: false, rejected: false, can_confirm: true, can_reject: true,
  }]));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  const button = await screen.findByRole('button', { name: 'Confirm evidence' });
  vi.stubGlobal('sessionStorage', { setItem: () => { throw new Error('unavailable'); } });
  fireEvent.click(button);
  expect(await screen.findByText(/Nothing was submitted/)).toBeInTheDocument();
  expect(mocks.reviewDocumentPayment).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('explains incomplete transaction search criteria', async () => {
  mocks.documentPaymentCheck.mockResolvedValue(check('unchecked'));
  render(<DocumentPaymentEvidencePanel documentId={42} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Check transactions' }));
  expect(await screen.findByText(/Enter a payee, positive amount/)).toBeInTheDocument();
  expect(mocks.checkDocumentPayment).not.toHaveBeenCalled();
});
