import type { DocumentAction, PaymentProposalEvidence } from '../../lib/documentActions';
import { formatApiDateTime, formatTransactionDate } from '../../lib/dateTime';
import { Button } from '../ui';
import { isProposalSearching, usePaymentReview } from './paymentReview';

type ProposalAction = Pick<DocumentAction, 'id' | 'title' | 'action_type' | 'origin' | 'version'>;

function money(amount: number, currency?: string | null) {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: currency || 'USD' }).format(amount);
}

function statusMessage(proposal: PaymentProposalEvidence) {
  if (isProposalSearching(proposal)) return 'Searching transaction records…';
  if (proposal.state === 'source_unavailable' || proposal.state === 'unavailable') {
    return 'The transaction source is unavailable, so this suggestion has no search result.';
  }
  if (proposal.state === 'no_match') return 'No transactions matched this suggestion.';
  const missingAmount = proposal.state === 'missing_amount' || proposal.reason?.includes('amount')
    || (proposal.criteria && proposal.criteria.amount_minor == null);
  if (proposal.state === 'unchecked' || proposal.state === 'missing_amount') {
    return missingAmount
      ? 'Not checked: the suggestion has no amount. Add one during action review.'
      : 'Transactions have not been checked for this suggestion.';
  }
  return proposal.candidates.length ? '' : 'No transaction candidates are available.';
}

/** Read-only transaction search results for PAY suggestions that still await approval. */
export default function ProposalPaymentEvidence({ documentId, actions = [] }: {
  documentId: number;
  actions?: ProposalAction[];
}) {
  const held = actions.filter((action) => action.origin === 'analysis_proposal' && action.action_type?.toUpperCase() === 'PAY');
  const revision = actions.map((action) => `${action.id}:${action.version ?? ''}:${action.origin ?? ''}`).join(',');
  const { result, error, retry } = usePaymentReview(documentId, true, revision);
  const proposals = Object.entries(result?.proposals ?? {}).filter(([, proposal]) => proposal.scope === 'proposal');

  if (!proposals.length && !(error && held.length)) return null;

  return (
    <section className="payment-check-card payment-evidence proposal-payment-evidence" aria-label="Suggested payment transaction search">
      <div className="payment-evidence-heading">
        <h3>Transaction search for suggested payments</h3>
      </div>
      <p>These results belong to suggestions that are not approved yet. Nothing is linked or marked paid. Review the suggestion before confirming any transaction.</p>
      {error ? <div role="alert">
        <p>Suggested payment evidence is unavailable.</p>
        <Button size="sm" onClick={retry}>Retry</Button>
      </div> : null}
      {proposals.map(([actionId, proposal]) => {
        const title = actions.find((action) => String(action.id) === actionId)?.title || `Suggested action #${actionId}`;
        const criteria = proposal.criteria;
        const message = statusMessage(proposal);
        return (
          <section key={actionId} className="payment-candidate-results" aria-label={`Suggestion: ${title}`}>
            <strong>Suggestion: {title}</strong>
            <div className="payment-receipt-meta">
              {criteria?.payee ? <span>{criteria.payee}</span> : null}
              {criteria?.amount_minor != null ? <span>{money(criteria.amount_minor / 100, criteria.currency)}</span> : null}
              {criteria?.due_date ? <span>Due {formatTransactionDate(criteria.due_date)}</span> : null}
              {proposal.checked_at ? <span>Checked {formatApiDateTime(proposal.checked_at)}</span> : null}
            </div>
            {message ? <p role="status">{message}</p> : null}
            {proposal.candidates.length ? (
              <ol className="document-payment-cards">
                {proposal.candidates.map((candidate) => (
                  <li key={candidate.id}>
                    <div className="payment-receipt-content">
                      <div className="payment-receipt-heading">
                        <strong className="document-payment-amount">{money(candidate.amount, candidate.currency)} · {formatTransactionDate(candidate.transaction_date)}</strong>
                        <span className="payment-receipt-status">Possible match</span>
                      </div>
                      <div className="payment-receipt-meta">
                        <span>{candidate.payee}</span>
                        {candidate.account_display_name ? <span>{candidate.account_display_name}{candidate.account_last_four ? ` · •••• ${candidate.account_last_four}` : ''}</span> : null}
                        <span>{candidate.status === 'pending' ? 'Pending transaction' : 'Posted transaction'}</span>
                      </div>
                      {candidate.match_reasons?.length ? <p>{candidate.match_reasons.map((reason) => reason.replaceAll('_', ' ')).join(', ')}</p> : null}
                    </div>
                  </li>
                ))}
              </ol>
            ) : null}
          </section>
        );
      })}
    </section>
  );
}
