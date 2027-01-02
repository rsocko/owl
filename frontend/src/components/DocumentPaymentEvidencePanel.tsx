import { Check, ChevronDown, RefreshCw, X } from 'lucide-react';
import { useAutoAnimate } from '@formkit/auto-animate/react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { endpoints } from '../lib/api';
import type { QuickTriageReviewSummary } from '../lib/quickTriage';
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
  category_name?: string | null;
  confidence: string;
  score: number | null;
  match_reasons: string[];
  recorded: boolean;
  rejected: boolean;
  can_confirm: boolean;
  can_reject: boolean;
}

interface DocumentPaymentCheck {
  state: string;
  revision: number;
  search_error_code?: string | null;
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
  notice?: string | null;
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

interface PendingSingleReview {
  action: 'confirm' | 'reject';
  transaction_ref: string;
  revision: number;
  idempotency_key: string;
}

interface PendingBatchReview {
  action: 'reject_all' | 'undo_reject';
  transaction_refs: string[];
  rejection_key?: string;
  revision: number;
  idempotency_key: string;
}

type PendingReview = PendingSingleReview | PendingBatchReview;

function readPendingReview(storageKey: string): PendingReview | 'unavailable' | null {
  try {
    const saved = sessionStorage.getItem(storageKey);
    if (!saved) return null;
    const value: unknown = JSON.parse(saved);
    if (typeof value === 'object' && value !== null
      && 'revision' in value && typeof value.revision === 'number'
      && 'idempotency_key' in value && typeof value.idempotency_key === 'string'
      && 'action' in value) {
      if ((value.action === 'confirm' || value.action === 'reject')
        && 'transaction_ref' in value && typeof value.transaction_ref === 'string') return value as PendingSingleReview;
      if ((value.action === 'reject_all' || value.action === 'undo_reject')
        && 'transaction_refs' in value && Array.isArray(value.transaction_refs)
        && value.transaction_refs.every((ref: unknown) => typeof ref === 'string')
        && (value.action !== 'undo_reject' || ('rejection_key' in value && typeof value.rejection_key === 'string'))) return value as PendingBatchReview;
    }
  } catch {
    return 'unavailable';
  }
  return 'unavailable';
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
  compact = false,
  onReviewSummary,
}: {
  documentId: number;
  seed?: Partial<LookupCriteria>;
  compact?: boolean;
  onReviewSummary?: (summary: QuickTriageReviewSummary) => void;
}) {
  const [paymentCheck, setPaymentCheck] = useState<DocumentPaymentCheck | null>(null);
  const [criteria, setCriteria] = useState<LookupCriteria>(() => initialCriteria(seed));
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const onReviewSummaryRef = useRef(onReviewSummary);
  onReviewSummaryRef.current = onReviewSummary;
  const [transactionListRef] = useAutoAnimate<HTMLOListElement>({ duration: 180, easing: 'ease-out' });
  const storageKey = `owl:document-payment-review:${documentId}`;
  const undoStorageKey = `owl:document-payment-batch-undo:${documentId}`;
  const [pendingReview, setPendingReview] = useState<PendingReview | 'unavailable' | null>(() => readPendingReview(storageKey));
  const [undoKey, setUndoKey] = useState<string | null>(null);
  const currentDocumentId = useRef(documentId);
  currentDocumentId.current = documentId;
  const { priority, priorityError } = useSeriesPaymentPriority(paymentCheck?.candidates.length ? documentId : undefined);
  const candidates = paymentCheck?.candidates ?? [];
  const savedCandidates: DocumentPaymentCandidate[] = (paymentCheck?.confirmed_evidence ?? [])
    .filter((item) => !candidates.some((candidate) => candidate.id === item.transaction_ref))
    .map((item) => ({
      id: item.transaction_ref, payee: item.candidate.payee, amount: item.candidate.amountMinor / 100,
      currency: item.candidate.currency, transaction_date: item.candidate.transactionDate,
      status: item.candidate.transactionState, account_display_name: '', confidence: '', score: null,
      match_reasons: [], recorded: true, rejected: false, can_confirm: false, can_reject: true,
    }));
  const displayCandidates = [...candidates, ...savedCandidates].sort((a, b) => {
    const rank = (candidate: DocumentPaymentCandidate) => candidate.recorded ? 0 : candidate.rejected ? 2 : 1;
    return rank(a) - rank(b) || (priority ? Number(priority(b)) - Number(priority(a)) : 0);
  });
  const reviewSummary = useMemo<QuickTriageReviewSummary>(() => {
    const linked = new Set([
      ...(paymentCheck?.confirmed_evidence ?? []).map((item) => item.transaction_ref),
      ...candidates.filter((candidate) => candidate.recorded).map((candidate) => candidate.id),
    ]).size;
    const suggested = candidates.filter((candidate) => !candidate.recorded && !candidate.rejected).length;
    const searchLimited = /(?:limit|broad|trunc)/i.test(paymentCheck?.search_error_code || '')
      || /(?:incomplete|truncated|limit)/i.test(paymentCheck?.notice || '');
    let state: QuickTriageReviewSummary['state'];
    if (loading) state = 'loading';
    else if (busy || paymentCheck?.state === 'checking') state = 'checking';
    else if (paymentCheck?.state === 'unchecked' || !paymentCheck && !error) state = 'unchecked';
    else if (searchLimited) state = 'limited';
    else if (error || paymentCheck?.state === 'source_unavailable') state = 'unavailable';
    else state = 'ready';
    return { linked, suggested, state };
  }, [busy, error, loading, paymentCheck]);

  useEffect(() => {
    onReviewSummaryRef.current?.(reviewSummary);
  }, [reviewSummary]);

  useEffect(() => {
    setPendingReview(readPendingReview(storageKey));
    try {
      setUndoKey(sessionStorage.getItem(undoStorageKey));
    } catch {
      setUndoKey(null);
      setError('Browser storage is unavailable; transaction review cannot be safely recovered.');
    }
  }, [storageKey, undoStorageKey]);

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
    setBusy(false);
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
    let timer: number;
    const poll = async () => {
      try {
        const response = await endpoints.actionQueue.documentPaymentCheck(documentId);
        if (!cancelled) setPaymentCheck((response as { document_payment_check: DocumentPaymentCheck }).document_payment_check);
      } catch (reason) {
        if (!cancelled) setError(reason instanceof Error ? reason.message : 'Could not refresh payment status.');
      }
      if (!cancelled) timer = window.setTimeout(() => void poll(), 5_000);
    };
    timer = window.setTimeout(() => void poll(), 5_000);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [documentId, paymentCheck?.state]);

  const runCheck = async () => {
    if (pendingReview) return;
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

  const submitReview = async (review: PendingReview) => {
    const sourceId = documentId;
    setBusy(true);
    setError('');
    try {
      const response = await ('transaction_refs' in review
        ? endpoints.actionQueue.reviewDocumentPaymentBatch(sourceId, review)
        : endpoints.actionQueue.reviewDocumentPayment(sourceId, review)) as { document_payment_check: DocumentPaymentCheck };
      if (review.action === 'reject_all') sessionStorage.setItem(undoStorageKey, review.idempotency_key);
      if (review.action === 'undo_reject') sessionStorage.removeItem(undoStorageKey);
      sessionStorage.removeItem(storageKey);
      if (currentDocumentId.current !== sourceId) return;
      setPaymentCheck(response.document_payment_check);
      setPendingReview(null);
      if (review.action === 'reject_all') setUndoKey(review.idempotency_key);
      if (review.action === 'undo_reject') setUndoKey(null);
    } catch (reason) {
      if (currentDocumentId.current === sourceId) setError(`${reason instanceof Error ? reason.message : 'Could not save the transaction review.'} The result is unconfirmed. Retry the same decision or check it before clearing.`);
    } finally {
      if (currentDocumentId.current === sourceId) setBusy(false);
      notifyPaymentReviewChanged(sourceId);
    }
  };

  const reviewBatch = async (action: 'reject_all' | 'undo_reject', selectedRefs?: string[]) => {
    if (!paymentCheck || paymentCheck.state === 'checking' || pendingReview || busy) return;
    const refs = action === 'reject_all'
      ? candidates.filter((candidate) => candidate.can_reject && !candidate.recorded && !candidate.rejected
        && (!selectedRefs || selectedRefs.includes(candidate.id))).map((candidate) => candidate.id)
      : [];
    if ((action === 'reject_all' && !refs.length) || (action === 'undo_reject' && !undoKey)) return;
    let review: PendingBatchReview;
    try {
      review = {
        action, transaction_refs: refs, revision: paymentCheck.revision,
        idempotency_key: `owl-document-payment-batch:${crypto.randomUUID()}`,
        ...(action === 'undo_reject' && undoKey ? { rejection_key: undoKey } : {}),
      };
      sessionStorage.setItem(storageKey, JSON.stringify(review));
    } catch {
      setError('Cannot safely track this review in browser storage. Nothing was submitted.');
      return;
    }
    setPendingReview(review);
    await submitReview(review);
  };

  const reviewCandidate = async (candidate: DocumentPaymentCandidate, action: 'confirm' | 'reject') => {
    if (!paymentCheck || paymentCheck.state === 'checking' || pendingReview || busy) return;
    const review: PendingReview = {
      action,
      transaction_ref: candidate.id,
      revision: paymentCheck.revision,
      idempotency_key: `owl-document-payment-${action}:${documentId}:${paymentCheck.revision}:${candidate.id}`,
    };
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(review));
    } catch {
      setError('Cannot safely track this review in browser storage. Nothing was submitted.');
      return;
    }
    setPendingReview(review);
    await submitReview(review);
  };

  const change = (key: keyof LookupCriteria, value: string) => {
    setCriteria((current) => ({ ...current, [key]: value }));
  };

  const searchCriteria = <>
      <div className="payment-document-criteria">
        <label>Payee<input value={criteria.payee} onChange={(event) => change('payee', event.target.value)} maxLength={120} /></label>
        <label>Transaction amount<input type="number" min="0.01" step="0.01" value={criteria.amount} onChange={(event) => change('amount', event.target.value)} /></label>
        <label>Currency<input value={criteria.currency} onChange={(event) => change('currency', event.target.value.toUpperCase())} maxLength={3} /></label>
        <label>Document date<input type="date" value={criteria.billDate} onChange={(event) => change('billDate', event.target.value)} /></label>
        <label>Due date<input type="date" value={criteria.dueDate} onChange={(event) => change('dueDate', event.target.value)} /></label>
        <label>Reference<input value={criteria.reference} onChange={(event) => change('reference', event.target.value)} maxLength={160} /></label>
      </div>
  </>;

  return (
    <section className={`payment-check-card payment-evidence${compact ? ' payment-evidence-compact' : ''}`} aria-label="Document payment evidence" tabIndex={-1}>
      <div className="payment-evidence-heading">
        <h3>Payment evidence for this document</h3>
        <div className="payment-check-controls">
          {compact ? (
            <details className="payment-find-more">
              <summary>Search details</summary>
              {searchCriteria}
            </details>
          ) : null}
          <Button size="sm" disabled={loading || busy || Boolean(pendingReview) || paymentCheck?.state === 'checking'} onClick={() => void runCheck()}>
            <RefreshCw size={15} className={busy || paymentCheck?.state === 'checking' ? 'spin' : ''} />
            {busy || paymentCheck?.state === 'checking' ? 'Checking…' : paymentCheck?.state === 'unchecked' ? 'Check transactions' : 'Check again'}
          </Button>
          {paymentCheck?.checked_at ? <small>Last checked {new Date(paymentCheck.checked_at).toLocaleString()}</small> : null}
        </div>
      </div>
      <p>Search transaction records without creating a PAY action or obligation. Confirming a result records an evidence link only; it never marks an action done.</p>
      {!compact ? searchCriteria : null}
      {loading ? <p role="status">Loading payment status…</p> : null}
      {!loading && paymentCheck?.state === 'unchecked' ? <p role="status">Transactions have not been checked.</p> : null}
      {paymentCheck?.state === 'checking' ? <p role="status">Still searching transaction records…</p> : null}
      {error || paymentCheck?.message ? <p role="alert">{error || paymentCheck?.message}</p> : null}
      {pendingReview ? <div role="status">
        <p>A transaction review is unconfirmed. The original request may still complete.</p>
        {pendingReview !== 'unavailable' ? <Button size="sm" disabled={busy} onClick={() => void submitReview(pendingReview)}>Retry same decision</Button> : null}
        <Button size="sm" disabled={busy} onClick={() => {
          if (!window.confirm('Only clear this after checking the saved evidence and ensuring the previous request is no longer running. Clear it?')) return;
          try { sessionStorage.removeItem(storageKey); setPendingReview(null); setError(''); void refresh().catch((reason: unknown) => setError(reason instanceof Error ? reason.message : 'Could not refresh payment status.')); }
          catch { setError('Could not clear the pending review from browser storage.'); }
        }}>Clear after checking</Button>
      </div> : null}
      {paymentCheck?.state === 'source_unavailable' ? <p role="status">The transaction source is unavailable. Retry the check when it is available.</p> : null}
      {undoKey ? <Button size="sm" disabled={busy || Boolean(pendingReview) || !paymentCheck || paymentCheck.state === 'checking'}
        onClick={() => void reviewBatch('undo_reject')}>Undo dismissal</Button> : null}
      {paymentCheck && displayCandidates.length ? (
        <section className="payment-candidate-results" aria-label="Document payment candidates">
          <strong>{paymentCheck.state === 'multiple_matches' ? 'Candidates requiring review' : 'Transaction candidates'}</strong>
          <div className="payment-receipt-actions">
            {candidates.some((candidate) => candidate.can_reject && !candidate.recorded && !candidate.rejected) ? <Button size="sm"
              disabled={busy || Boolean(pendingReview) || paymentCheck.state === 'checking'} onClick={() => void reviewBatch('reject_all')}>Dismiss all suggestions</Button> : null}
          </div>
          {priorityError ? <p role="status">Series payment settings are unavailable; transactions retain Tyrion&apos;s order.</p> : null}
          {priority && displayCandidates.some(priority) ? <p>Paid From account details are shown first as a hint, not proof of account identity. Tyrion&apos;s scores and suggestions are unchanged.</p> : null}
          <ol className="document-payment-cards" ref={transactionListRef}>
            {displayCandidates.map((candidate) => (
              <li key={candidate.id}>
                <div className="payment-receipt-content payment-transaction-row">
                  <div className="payment-transaction-payee">
                    <strong>{candidate.payee}</strong>
                    <span className={`payment-receipt-status${candidate.recorded ? ' linked' : ''}`}>
                      {candidate.recorded ? <Check size={14} aria-hidden="true" /> : null}
                      {candidate.recorded ? 'Confirmed evidence' : candidate.rejected ? 'Dismissed' : 'Possible match'}
                    </span>
                  </div>
                  <strong className="document-payment-amount">{amountLabel(candidate.amount, candidate.currency)}</strong>
                  <div className="payment-transaction-secondary payment-transaction-date">
                    <span><PaymentTransactionDate value={candidate.transaction_date} dueDate={paymentCheck.criteria?.due_date} documentDate={paymentCheck.criteria?.bill_date} /></span>
                    <span>{candidate.status === 'pending' ? 'Pending transaction' : 'Posted transaction'}</span>
                  </div>
                  <div className="payment-transaction-secondary payment-transaction-account">
                    {candidate.account_display_name ? <span>{candidate.account_display_name}{candidate.account_last_four ? ` · •••• ${candidate.account_last_four}` : ''}</span> : null}
                    {candidate.category_name ? <span>{candidate.category_name}</span> : null}
                  </div>
                  <div className="payment-transaction-controls">
                    {candidate.score != null ? <details className={`document-payment-reasons related-confidence ${candidate.score >= 80 ? 'high' : candidate.score >= 60 ? 'medium' : 'low'}`}>
                      <summary title="Show match details" aria-label={`Match details, ${candidate.score.toFixed(0)} percent score`}>{candidate.score.toFixed(0)}% <ChevronDown size={11} aria-hidden="true" /></summary>
                      <div>{candidate.match_reasons.length ? <ul>{candidate.match_reasons.map((reason) => <li key={reason}>{reason.replaceAll('_', ' ')}</li>)}</ul> : 'No match signals recorded.'}</div>
                    </details> : null}
                    {candidate.can_confirm ? <Button size="sm" variant="primary" aria-label="Confirm evidence" title="Confirm evidence" disabled={busy || Boolean(pendingReview) || paymentCheck.state === 'checking'} onClick={() => void reviewCandidate(candidate, 'confirm')}><Check size={16} /></Button> : null}
                    {candidate.can_reject ? <Button size="sm" aria-label={candidate.recorded ? 'Remove confirmed evidence' : 'Not a match'} title={candidate.recorded ? 'Remove confirmed evidence' : 'Not a match'} disabled={busy || Boolean(pendingReview) || ['checking', 'source_unavailable'].includes(paymentCheck.state)} onClick={() => void (candidate.recorded ? reviewCandidate(candidate, 'reject') : reviewBatch('reject_all', [candidate.id]))}><X size={16} /></Button> : null}
                  </div>
                  {candidate.status === 'pending' ? <p className="payment-candidate-warning">Pending transactions are not posted payment.</p> : null}
                </div>
              </li>
            ))}
          </ol>
        </section>
      ) : paymentCheck?.state === 'no_match' ? <p>No transactions met the match threshold.</p> : null}
      {paymentCheck?.notice ? <p role="note">{paymentCheck.notice}</p> : null}
    </section>
  );
}
