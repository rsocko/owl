// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentProposalEvidence } from '../../lib/documentActions';
import ProposalPaymentEvidence from './ProposalPaymentEvidence';

const { summary, search } = vi.hoisted(() => ({ summary: vi.fn(), search: vi.fn() }));
vi.mock('../../lib/api', () => ({
  endpoints: { actionQueue: { paymentReviewSummary: summary, searchProposalPayment: search } },
}));

const action = { id: 7, title: 'Pay water bill', action_type: 'PAY', origin: 'analysis_proposal' as const };

function proposal(overrides: Partial<PaymentProposalEvidence>): PaymentProposalEvidence {
  return {
    action_id: 7, title: 'Pay water bill', scope: 'proposal', state: 'unchecked', needs_review: false,
    search_scheduled: false, reason: null, criteria: null, candidates: [], search_context: null, checked_at: null,
    ...overrides,
  };
}

function respond(...proposals: PaymentProposalEvidence[]) {
  summary.mockResolvedValue({ document: { state: 'unchecked', needs_review: false }, actions: [], proposals });
}

describe('ProposalPaymentEvidence', () => {
  beforeEach(() => summary.mockReset());

  it.each([
    [proposal({ state: 'checking' }), /searching transaction records/i],
    [proposal({ search_scheduled: true }), /search is scheduled/i],
    [proposal({ reason: 'missing_amount', search_scheduled: true }), /suggestion has no amount/i],
    [proposal({ reason: 'tyrion_not_configured' }), /source is unavailable/i],
    [proposal({ state: 'source_unavailable' }), /source is unavailable/i],
    [proposal({ state: 'no_match' }), /no transactions matched/i],
  ])('describes the proposal search state %#', async (value, message) => {
    respond(value);
    render(<ProposalPaymentEvidence documentId={42} actions={[action]} />);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Suggestion: Pay water bill' })).toBeTruthy();
  });

  it('shows each suggestion separately with read-only candidates', async () => {
    respond(
      proposal({
        state: 'posted_match',
        candidates: [{
          id: 't1', payee: 'City Water', amount: 40, currency: 'USD', transaction_date: '2026-01-05',
          status: 'posted', recorded: false, rejected: true, can_confirm: false, can_reject: false,
        }],
      }),
      proposal({ action_id: 8, title: 'Pay gas bill', state: 'no_match' }),
    );
    render(<ProposalPaymentEvidence documentId={42} actions={[action]} />);
    expect(await screen.findByText('City Water')).toBeTruthy();
    expect(screen.getByText('Dismissed')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Suggestion: Pay gas bill' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /confirm|reject/i })).toBeNull();
  });

  it('searches one suggestion again and reloads its result', async () => {
    const criteria = { payee: 'City Water', amount_minor: 4000, currency: 'USD' };
    respond(proposal({ state: 'no_match', criteria }));
    search.mockResolvedValue({ status: 'queued' });
    render(<ProposalPaymentEvidence documentId={42} actions={[action]} />);
    const button = await screen.findByRole('button', { name: 'Search again for Pay water bill' });
    respond(proposal({ state: 'checking', criteria }));
    fireEvent.click(button);
    expect(await screen.findByText(/searching transaction records/i)).toBeTruthy();
    expect(search).toHaveBeenCalledWith(42, 7);
    expect(screen.queryByRole('button', { name: /search again/i })).toBeNull();
  });

  it('backs off while a search stays scheduled', async () => {
    vi.useFakeTimers();
    try {
      respond(proposal({ state: 'source_unavailable', search_scheduled: true }));
      render(<ProposalPaymentEvidence documentId={42} />);
      await act(() => vi.advanceTimersByTimeAsync(0));
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(summary).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(summary).toHaveBeenCalledTimes(2);
      await act(() => vi.advanceTimersByTimeAsync(5000));
      expect(summary).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('offers retry only when a held payment suggestion is known', async () => {
    summary.mockRejectedValue(new Error('down'));
    const other = render(<ProposalPaymentEvidence documentId={42} />);
    await waitFor(() => expect(summary).toHaveBeenCalled());
    expect(other.container.textContent).toBe('');
    other.unmount();
    render(<ProposalPaymentEvidence documentId={42} actions={[action]} />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    respond(proposal({ state: 'no_match' }));
    fireEvent.click(retry);
    expect(await screen.findByText(/no transactions matched/i)).toBeTruthy();
  });
});
