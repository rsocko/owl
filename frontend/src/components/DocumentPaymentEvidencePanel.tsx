import { Check, CircleDollarSign, RefreshCw, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import { formatTransactionDate } from '../lib/dateTime';
import { Button } from './ui';
import { notifyPaymentReviewChanged } from './document-workspace/paymentReview';
import PaymentTransactionDate from './PaymentTransactionDate';
import { useSeriesPaymentPriority } from './useSeriesPaymentPriority';

interface DocumentPaymentCandidate {
  id: string;
  payee: string;
  amount: number;
  currency: string;
  transaction_date: string;
  status: 'posted' | 'pending';
  account_display_name: string;
  account_last_four?: string | null;
  confidence: string;
  score: number;
  match_reasons: string[];
  recorded: boolean;
  rejected: boolean;
  can_confirm: boolean;
  can_reject: boolean;
}

interface DocumentPaymentCheck {
  state: string;
  revision: number;
  criteria?: {
    payee?: string | null;
    amount_minor?: number | null;
    currency?: string | null;
    bill_date?: string | null;
    due_date?: string | null;
    reference?: string | null;
  } | null;
  checked_at?: string | null;
  message?: string | null;
  candidates: DocumentPaymentCandidate[];
  confirmed_evidence: Array<{
    transaction_ref: string;
    candidate: {
      payee: string;
      amountMinor: number;
      currency: string;
      transactionDate: string;
      transactionState: 'posted' | 'pending';
    };
  }>;
}

interface LookupCriteria {
  payee: string;
  amount: string;
  currency: string;
  billDate: string;
  dueDate: string;
  reference: string;
}

export interface DocumentPaymentSeed {
  payee?: string;
  amount?: string;
  currency?: string;
  billDate?: string;
  dueDate?: string;
  reference?: string;
}

function initialCriteria(
  seed?: DocumentPaymentSeed,
  stored?: DocumentPaymentCheck['criteria'],
): LookupCriteria {
  return {
    payee: stored?.payee ?? seed?.payee ?? '',
    amount: stored?.amount_minor != null
      ? (stored.amount_minor / 100).toFixed(2)
      : seed?.amount ?? '',
    currency: stored?.currency ?? seed?.currency ?? 'USD',
    billDate: stored?.bill_date ?? seed?.billDate ?? '',
    dueDate: stored?.due_date ?? seed?.dueDate ?? '',
    reference: stored?.reference ?? seed?.reference ?? '',
  };
}

function amountLabel(amount: number, currency: string): string {
  return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(amount);
}

export default function DocumentPaymentEvidencePanel({
  documentId,
  seed,
}: {
  documentId: number;
  seed?: Partial<LookupCriteria>;
}) {
  const [paymentCheck, setPaymentCheck] = useState<DocumentPaymentCheck | null>(null);
  const [criteria, setCriteria] = useState<LookupCriteria>(() => initialCriteria(seed));
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const { priority, priorityError } = useSeriesPaymentPriority(paymentCheck?.candidates.length ? documentId : undefined);
  const candidates = paymentCheck?.candidates ?? [];
  const displayCandidates = priority
    ? [...candidates].sort((a, b) => Number(priority(b)) - Number(priority(a)))
    : candidates;

  const refresh = async () => {
    const response = await endpoints.actionQueue.documentPaymentCheck(documentId) as {
      document_payment_check: DocumentPaymentCheck;
    };
    setPaymentCheck(response.document_payment_check);
    if (response.document_payment_check.criteria) {
      setCriteria((current) => initialCriteria(current, response.document_payment_check.criteria));
    }
    return response.document_payment_check;
  };

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setPaymentCheck(null);
    setError('');
    void endpoints.actionQueue.documentPaymentCheck(documentId)
      .then((response) => {
        if (cancelled) return;
        const check = (response as { document_payment_check: DocumentPaymentCheck }).document_payment_check;
        setPaymentCheck(check);
        setCriteria((current) => initialCriteria(current, check.criteria));
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Payment status is unavailable.');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => { cancelled = true; };
  }, [documentId]);

  useEffect(() => {
    if (paymentCheck?.state !== 'checking') return;
    let cancelled = false;
    const timer = window.setInterval(() => {
      void endpoints.actionQueue.documentPaymentCheck(documentId)
        .then((response) => {
          if (!cancelled) setPaymentCheck((response as { document_payment_check: DocumentPaymentCheck }).document_payment_check);
        })
        .catch((reason: unknown) => {
          if (!cancelled) setError(reason instanceof Error ? reason.message : 'Could not refresh payment status.');
        });
    }, 5_000);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [documentId, paymentCheck?.state]);

  const runCheck = async () => {
    const amountMinor = Math.round(Number(criteria.amount) * 100);
    if (!criteria.payee.trim() || !Number.isSafeInteger(amountMinor) || amountMinor < 1
      || !/^[A-Z]{3}$/.test(criteria.currency) || (!criteria.billDate && !criteria.dueDate)) {
      setError('Enter a payee, positive amount, three-letter currency, and a document or due date.');
      return;
    }
    setBusy(true);
    setError('');
    try {
      const revision = paymentCheck?.revision ?? 1;
      const response = await endpoints.actionQueue.checkDocumentPayment(documentId, {
        revision,
        idempotency_key: `owl-document-payment-check:${documentId}:${revision}`,
        payee: criteria.payee.trim(),
        amount_minor: amountMinor,
        currency: criteria.currency,
        bill_date: criteria.billDate || null,
        due_date: criteria.dueDate || null,
        reference: criteria.reference.trim() || null,
      }) as { document_payment_check: DocumentPaymentCheck };
      setPaymentCheck(response.document_payment_check);
      setCriteria((current) => initialCriteria(current, response.document_payment_check.criteria));
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not check transactions.');
      try {
        await refresh();
      } catch {
        // Preserve the original request error; refresh can be retried from the panel.
      }
    } finally {
      setBusy(false);
      notifyPaymentReviewChanged(documentId);
    }
  };

  const reviewCandidate = async (candidate: DocumentPaymentCandidate, action: 'confirm' | 'reject') => {
    if (!paymentCheck) return;
    setBusy(true);
    setError('');
    try {
      const response = await endpoints.actionQueue.reviewDocumentPayment(documentId, {
        action,
        transaction_ref: candidate.id,
        revision: paymentCheck.revision,
        idempotency_key: `owl-document-payment-${action}:${documentId}:${paymentCheck.revision}:${candidate.id}`,
      }) as { document_payment_check: DocumentPaymentCheck };
      setPaymentCheck(response.document_payment_check);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save the transaction review.');
    } finally {
      setBusy(false);
      notifyPaymentReviewChanged(documentId);
    }
  };

  const change = (key: keyof LookupCriteria, value: string) => {
    setCriteria((current) => ({ ...current, [key]: value }));
  };

  return (
    <section className="payment-check-card payment-evidence" aria-label="Document payment evidence" tabIndex={-1}>
      <div className="payment-evidence-heading">
        <h3>Payment evidence for this document</h3>
      </div>
      <p>Search transaction records without creating a PAY action or obligation. Confirming a result records an evidence link only; it never marks an action done.</p>
      <div className="payment-document-criteria">
        <label>Payee<input value={criteria.payee} onChange={(event) => change('payee', event.target.value)} maxLength={120} /></label>
        <label>Transaction amount<input type="number" min="0.01" step="0.01" value={criteria.amount} onChange={(event) => change('amount', event.target.value)} /></label>
        <label>Currency<input value={criteria.currency} onChange={(event) => change('currency', event.target.value.toUpperCase())} maxLength={3} /></label>
        <label>Document date<input type="date" value={criteria.billDate} onChange={(event) => change('billDate', event.target.value)} /></label>
        <label>Due date<input type="date" value={criteria.dueDate} onChange={(event) => change('dueDate', event.target.value)} /></label>
        <label>Reference<input value={criteria.reference} onChange={(event) => change('reference', event.target.value)} maxLength={160} /></label>
      </div>
      <div className="payment-check-controls">
        <Button size="sm" disabled={loading || busy || paymentCheck?.state === 'checking'} onClick={() => void runCheck()}>
          <RefreshCw size={15} className={busy || paymentCheck?.state === 'checking' ? 'spin' : ''} />
          {busy || paymentCheck?.state === 'checking' ? 'Checking…' : paymentCheck?.state === 'unchecked' ? 'Check transactions' : 'Check again'}
        </Button>
        {paymentCheck?.checked_at ? <small>Last checked {new Date(paymentCheck.checked_at).toLocaleString()}</small> : null}
      </div>
      {loading ? <p role="status">Loading payment status…</p> : null}
      {!loading && paymentCheck?.state === 'unchecked' ? <p role="status">Transactions have not been checked.</p> : null}
      {paymentCheck?.state === 'checking' ? <p role="status">Still searching transaction records…</p> : null}
      {error || paymentCheck?.message ? <p role="alert">{error || paymentCheck?.message}</p> : null}
      {paymentCheck?.state === 'source_unavailable' ? <p role="status">The transaction source is unavailable. Retry the check when it is available.</p> : null}
      {paymentCheck?.candidates.length ? (
        <section className="payment-candidate-results" aria-label="Document payment candidates">
          <strong>{paymentCheck.state === 'multiple_matches' ? 'Candidates requiring review' : 'Transaction candidates'}</strong>
          {priorityError ? <p role="status">Series payment settings are unavailable; transactions retain Tyrion&apos;s order.</p> : null}
          {priority && displayCandidates.some(priority) ? <p>Paid From account details are shown first as a hint, not proof of account identity. Tyrion&apos;s scores and suggestions are unchanged.</p> : null}
          <ol>
            {displayCandidates.map((candidate) => (
              <li key={candidate.id}>
                <div className="payment-candidate">
                  <span>{candidate.payee}</span>
                  <span>{amountLabel(candidate.amount, candidate.currency)}</span>
                  <span><PaymentTransactionDate value={candidate.transaction_date} dueDate={paymentCheck.criteria?.due_date} documentDate={paymentCheck.criteria?.bill_date}> · {candidate.status}</PaymentTransactionDate></span>
                  <span>{candidate.account_display_name}{candidate.account_last_four ? ` · •••• ${candidate.account_last_four}` : ''}</span>
                  <span>{candidate.confidence} · {candidate.score.toFixed(0)}% match score</span>
                </div>
                <div className="payment-candidate-actions">
                  {candidate.can_reject ? <Button size="sm" variant="ghost" aria-label="Not a match" disabled={busy} onClick={() => void reviewCandidate(candidate, 'reject')}><X size={16} /> Not a match</Button> : null}
                  {candidate.can_confirm ? <Button size="sm" variant="primary" disabled={busy} onClick={() => void reviewCandidate(candidate, 'confirm')}><Check size={16} /> Confirm evidence</Button> : null}
                  {candidate.recorded ? <span className="payment-recorded">Confirmed evidence link</span> : null}
                  {candidate.rejected ? <span>Dismissed</span> : null}
                </div>
              </li>
            ))}
          </ol>
        </section>
      ) : paymentCheck?.state === 'no_match' ? <p>No transactions met the match threshold.</p> : null}
      {paymentCheck?.confirmed_evidence.length ? (
        <section className="payment-linked-evidence" aria-label="Confirmed document payment evidence">
          <strong>Confirmed evidence links</strong>
          <ul>
            {paymentCheck.confirmed_evidence.map((item) => (
              <li key={item.transaction_ref}>
                <CircleDollarSign size={15} aria-hidden="true" />
                {item.candidate.payee} · {amountLabel(item.candidate.amountMinor / 100, item.candidate.currency)}
                {' · '}{formatTransactionDate(item.candidate.transactionDate)} · {item.candidate.transactionState}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </section>
  );
}
