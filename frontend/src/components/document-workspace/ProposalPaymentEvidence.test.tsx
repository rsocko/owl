// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PaymentProposalEvidence } from '../../lib/documentActions';
import ProposalPaymentEvidence from './ProposalPaymentEvidence';

const { summary } = vi.hoisted(() => ({ summary: vi.fn() }));
vi.mock('../../lib/api', () => ({ endpoints: { actionQueue: { paymentReviewSummary: summary } } }));

const action = { id: 7, title: 'Pay water bill', action_type: 'PAY', origin: 'analysis_proposal' as const };

function proposal(overrides: Partial<PaymentProposalEvidence>): PaymentProposalEvidence {
  return { scope: 'proposal', state: 'unchecked', candidates: [], ...overrides };
}

function respond(proposals: Record<string, PaymentProposalEvidence>) {
  summary.mockResolvedValue({ document: { state: 'unchecked', needs_review: false }, actions: [], proposals });
}

describe('ProposalPaymentEvidence', () => {
  beforeEach(() => summary.mockReset());

  it.each([
    [proposal({ criteria: { amount_minor: null } }), /suggestion has no amount/i],
    [proposal({ state: 'searching', search_scheduled: true }), /searching transaction records/i],
    [proposal({ state: 'source_unavailable' }), /source is unavailable/i],
    [proposal({ state: 'no_match' }), /no transactions matched/i],
  ])('describes the proposal search state %#', async (value, message) => {
    respond({ 7: value });
    render(<ProposalPaymentEvidence documentId={42} actions={[action]} />);
    expect(await screen.findByText(message)).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Suggestion: Pay water bill' })).toBeTruthy();
  });

  it('shows each suggestion separately with read-only candidates', async () => {
    respond({
      7: proposal({
        state: 'posted_match',
        candidates: [{
          id: 't1', payee: 'City Water', amount: 40, currency: 'USD', transaction_date: '2026-01-05',
          status: 'posted', recorded: false, can_confirm: false, can_reject: false,
        }],
      }),
      8: proposal({ state: 'no_match' }),
    });
    render(<ProposalPaymentEvidence documentId={42} actions={[action]} />);
    expect(await screen.findByText('City Water')).toBeTruthy();
    expect(screen.getByRole('region', { name: 'Suggestion: Suggested action #8' })).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('offers retry only when a held payment suggestion is known', async () => {
    summary.mockRejectedValue(new Error('down'));
    const other = render(<ProposalPaymentEvidence documentId={42} />);
    await waitFor(() => expect(summary).toHaveBeenCalled());
    expect(other.container.textContent).toBe('');
    other.unmount();
    render(<ProposalPaymentEvidence documentId={42} actions={[action]} />);
    const retry = await screen.findByRole('button', { name: 'Retry' });
    respond({ 7: proposal({ state: 'no_match' }) });
    fireEvent.click(retry);
    expect(await screen.findByText(/no transactions matched/i)).toBeTruthy();
  });
});
