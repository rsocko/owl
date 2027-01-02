import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ApiError, endpoints } from '../../lib/api';
import { relationshipOperations, trackRelationshipOperation, type RelationshipOperationResponse } from '../../lib/relationshipOperations';
import DocumentViewerModal from '../DocumentViewerModal';
import { Button } from '../ui';
import { Link2, Search, X } from 'lucide-react';
import type { QuickTriageReviewSummary } from '../../lib/quickTriage';

type Status = 'posted' | 'pending' | 'scheduled';
type PaymentLink = Awaited<ReturnType<typeof endpoints.relationships.paymentLinks>>['links'][number];
type PayAction = PaymentLink['pay_actions'][number];
type Candidate = {
  document: {
    id: number; title: string; document_type_name?: string | null; correspondent_name?: string | null;
    document_date?: string | null; amount?: number | string | null; currency?: string | null;
  };
  recommendation: { reason_codes: string[] };
  pay_actions: PayAction[];
};
type CandidateResponse = {
  candidates: Candidate[]; pay_actions_unavailable?: boolean;
  scan_truncated?: boolean; results_truncated?: boolean;
  current_document?: { amount?: number | string | null; currency?: string | null; document_date?: string | null };
};
type PaymentResult = RelationshipOperationResponse & { counted?: boolean; count_reason?: string | null };
const countMessage = (result: PaymentResult) => {
  if (result.counted) return 'Payment evidence recorded for the action. Review its coverage in Actions.';
  switch (result.count_reason) {
    case 'expected_payment': return 'Notice linked; it is not counted as paid.';
    case 'no_payment_action': return 'Invoice linked; there is no payment action to count it against.';
    case 'multiple_payment_actions': return 'Invoice linked but not counted. Choose the payment action to allocate this proof.';
    case 'already_counted_elsewhere': return 'Invoice linked but not counted again; this proof is already counted elsewhere.';
    case 'payment_document_has_action': return 'Invoice linked but not counted against an action on the payment document.';
    default: return 'Invoice linked; review whether the payment is counted.';
  }
};

function PaymentChoice({ documentId, documentTitle, invoiceId, invoiceTitle, actions, existing, disabled, onSaved, onCancel }: {
  documentId: number; documentTitle: string; invoiceId: number; invoiceTitle: string;
  actions: PayAction[]; existing?: PaymentLink; disabled: boolean; onSaved: (result: PaymentResult) => void;
  onCancel?: () => void;
}) {
  const [status, setStatus] = useState<Status | ''>('');
  const [actionId, setActionId] = useState('');
  const [distinct, setDistinct] = useState(false);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const operations = useSyncExternalStore(relationshipOperations.subscribe, relationshipOperations.snapshot);
  const blocked = operations.some((operation) => ['saving', 'unknown'].includes(operation.state)
    && [operation.documentId, operation.otherId].includes(documentId)
    && [operation.documentId, operation.otherId].includes(invoiceId));
  const actualStatus = status || (existing?.evidence_status === 'posted' ? 'posted' : '');

  const save = async () => {
    if (!actualStatus || blocked || disabled || saving) return;
    setError('');
    setSaving(true);
    try {
      const result = await trackRelationshipOperation({
        documentId, documentTitle, otherId: invoiceId, otherTitle: invoiceTitle,
        verb: 'Link', relationshipType: 'supports', sourceDocumentId: documentId,
        paymentEvidence: {
          paymentDocumentId: documentId, invoiceDocumentId: invoiceId, status: actualStatus,
          ...(actionId ? { actionId: Number(actionId) } : {}),
        },
      }, async () => await endpoints.relationships.createPaymentEvidence({
        left_document_id: documentId, right_document_id: invoiceId, payment_document_id: documentId,
        evidence_status: actualStatus, ...(actionId ? { action_id: Number(actionId) } : {}),
        confirm_distinct_payment: distinct,
      }) as PaymentResult);
      onSaved(result);
    } catch (reason) {
      const detail = reason instanceof ApiError && reason.details && typeof reason.details === 'object'
        && 'detail' in reason.details ? reason.details.detail : null;
      setError(typeof detail === 'string' ? detail
        : reason instanceof Error ? reason.message : 'The payment link could not be saved.');
    } finally {
      setSaving(false);
    }
  };

  return <div className="quick-triage-payment-choice">
    {!existing || existing.evidence_status !== 'posted' ? <label>
      Payment status
      <select aria-label={`Payment status for ${invoiceTitle}`} value={status} disabled={disabled || blocked}
        onChange={(event) => setStatus(event.target.value as Status | '')}>
        <option value="">Choose status</option>
        <option value="posted">Posted / paid</option>
        <option value="pending">Pending</option>
        <option value="scheduled">Scheduled</option>
      </select>
    </label> : null}
    {actualStatus === 'posted' && actions.length > 1 ? <label>
      Payment action
      <select aria-label={`Payment action for ${invoiceTitle}`} value={actionId} disabled={disabled || blocked}
        onChange={(event) => setActionId(event.target.value)}>
        <option value="">Link only; do not choose an action</option>
        {actions.map((action) => <option value={action.id} key={action.id}>
          {action.title}{action.amount != null ? ` · ${action.amount} ${action.currency || ''}` : ''}{action.due_date ? ` · ${action.due_date}` : ''}
        </option>)}
      </select>
    </label> : null}
    {actualStatus === 'posted' ? <label className="quick-triage-distinct">
      <input type="checkbox" checked={distinct} disabled={disabled || blocked}
        onChange={(event) => setDistinct(event.target.checked)} />
      <span>I checked that this is a separate payment, not another document for the same payment.</span>
    </label> : null}
    <Button size="sm" variant="primary" disabled={!actualStatus || disabled || blocked || saving}
      onClick={() => void save()}>{existing ? 'Save payment decision' : 'Link invoice'}</Button>
    {onCancel ? <Button size="sm" disabled={saving || blocked} onClick={onCancel}>Cancel</Button> : null}
    {blocked ? <p role="status">A link save is pending or unconfirmed. Check the document link notification before retrying.</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </div>;
}

export default function QuickTriageInvoiceLinks({ documentId, documentTitle, refreshKey, onReviewSummary }: {
  documentId: number; documentTitle: string; refreshKey: string;
  onReviewSummary?: (summary: QuickTriageReviewSummary) => void;
}) {
  const [links, setLinks] = useState<PaymentLink[]>([]);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [results, setResults] = useState<Candidate[] | null>(null);
  const [query, setQuery] = useState('');
  const [loading, setLoading] = useState(true);
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState('');
  const [searchError, setSearchError] = useState('');
  const [warning, setWarning] = useState('');
  const [feedback, setFeedback] = useState('');
  const [actionsAvailable, setActionsAvailable] = useState(true);
  const [searchActionsAvailable, setSearchActionsAvailable] = useState(true);
  const [linksAvailable, setLinksAvailable] = useState(false);
  const [revision, setRevision] = useState(0);
  const [preview, setPreview] = useState<{ id: number; title: string } | null>(null);
  const [paymentDocument, setPaymentDocument] = useState<CandidateResponse['current_document']>();
  const [reviewingId, setReviewingId] = useState<number | null>(null);
  const [dismissedIds, setDismissedIds] = useState<number[]>([]);
  const [dismissal, setDismissal] = useState<{ id: number; title: string; state: 'saving' | 'dismissed' | 'restoring' | 'failed'; error?: string } | null>(null);
  const searchController = useRef<AbortController | null>(null);
  const activeDocument = useRef(documentId);
  activeDocument.current = documentId;

  const refresh = useCallback(() => setRevision((value) => value + 1), []);
  useEffect(() => {
    activeDocument.current = documentId;
    searchController.current?.abort();
    setReviewingId(null);
    setLinks([]);
    setCandidates([]);
    setPaymentDocument(undefined);
    setFeedback('');
    setQuery('');
    setSearching(false);
    setSearchError('');
    setDismissedIds([]);
    setDismissal(null);
    setResults(null);
    return () => { activeDocument.current = -1; searchController.current?.abort(); };
  }, [documentId]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setError('');
    setWarning('');
    Promise.allSettled([
      endpoints.relationships.paymentLinks(documentId, controller.signal),
      endpoints.intake.relationshipCandidates(documentId, undefined, undefined, { purpose: 'invoice', signal: controller.signal }) as Promise<CandidateResponse>,
    ]).then(([saved, suggestions]) => {
      if (controller.signal.aborted) return;
      setLinksAvailable(saved.status === 'fulfilled');
      if (saved.status === 'fulfilled') {
        setLinks(saved.value.links.filter((link) => link.payment_document_id === documentId));
      }
      if (suggestions.status === 'fulfilled') {
        setCandidates(suggestions.value.candidates);
        setActionsAvailable(!suggestions.value.pay_actions_unavailable);
        setPaymentDocument(suggestions.value.current_document);
      } else {
        setCandidates([]);
      }
      setWarning([
        suggestions.status === 'fulfilled' && suggestions.value.pay_actions_unavailable ? 'Payment actions could not be checked; review them before linking.' : '',
        suggestions.status === 'fulfilled' && (suggestions.value.scan_truncated || suggestions.value.results_truncated) ? 'Suggestions are limited; search for other invoices.' : '',
      ].filter(Boolean).join(' '));
      setError([
        saved.status === 'rejected' ? `Saved payment links unavailable: ${saved.reason instanceof Error ? saved.reason.message : 'Try again.'}` : '',
        suggestions.status === 'rejected' ? `Invoice suggestions unavailable: ${suggestions.reason instanceof Error ? suggestions.reason.message : 'Try again.'}` : '',
      ].filter(Boolean).join(' '));
      setLoading(false);
    });
    return () => controller.abort();
  }, [documentId, refreshKey, revision]);
  useEffect(() => () => searchController.current?.abort(), []);
  const visibleCandidates = (results ?? candidates).filter((candidate) =>
    !dismissedIds.includes(candidate.document.id)
    && !links.some((link) => link.invoice_document_id === candidate.document.id));
  useEffect(() => {
    onReviewSummary?.({
      linked: links.filter((link) => !link.needs_review).length,
      suggested: visibleCandidates.length + links.filter((link) => link.needs_review).length,
      state: loading || searching ? 'loading' : error || searchError ? 'unavailable' : warning ? 'limited' : 'ready',
    });
  }, [onReviewSummary, links, visibleCandidates.length, loading, searching, error, searchError, warning]);

  const dismiss = async (id: number, title: string, restore = false) => {
    const sourceId = documentId;
    setDismissal({ id, title, state: restore ? 'restoring' : 'saving' });
    try {
      if (restore) await endpoints.intake.restoreRelationship(sourceId, id, 'payment');
      else await endpoints.intake.dismissRelationship(sourceId, id, 'payment');
      if (activeDocument.current !== sourceId) return;
      setDismissedIds((values) => restore ? values.filter((value) => value !== id) : [...new Set([...values, id])]);
      setDismissal(restore ? null : { id, title, state: 'dismissed' });
      if (!restore) setReviewingId(null);
      refresh();
    } catch (reason) {
      if (activeDocument.current !== sourceId) return;
      setDismissal({ id, title, state: 'failed',
        error: `${reason instanceof Error ? reason.message : 'The invoice suggestion decision could not be saved.'} Retry the same decision.` });
    }
  };

  const search = async () => {
    if (!query.trim()) return;
    searchController.current?.abort();
    const controller = new AbortController();
    searchController.current = controller;
    setSearching(true);
    setSearchError('');
    setResults(null);
    try {
      const response = await endpoints.intake.relationshipCandidates(documentId, query, {}, {
        purpose: 'invoice', signal: controller.signal,
      }) as CandidateResponse;
      if (!controller.signal.aborted) {
        setResults(response.candidates);
        setSearchActionsAvailable(!response.pay_actions_unavailable);
        if (response.pay_actions_unavailable) setSearchError('Payment actions could not be checked; review them before linking.');
      }
    } catch (reason) {
      if (!controller.signal.aborted) setSearchError(reason instanceof Error ? reason.message : 'Search failed.');
    } finally {
      if (!controller.signal.aborted) setSearching(false);
    }
  };
  const card = (candidate: Candidate, available: boolean) => <article className="payment-receipt quick-triage-invoice" key={candidate.document.id}>
    <button type="button" className="payment-receipt-thumb" aria-label={`View ${candidate.document.title}`}
      onClick={() => setPreview(candidate.document)}>
      <img src={endpoints.documents.thumbnailUrl(candidate.document.id)} alt="" loading="lazy" />
    </button>
    <div className="payment-receipt-content">
      <div className="payment-receipt-heading"><strong>{candidate.document.title}</strong><span className="payment-receipt-status">Possible invoice</span></div>
      <div className="payment-receipt-meta">
        <span>#{candidate.document.id}</span>
        {[candidate.document.document_type_name, candidate.document.correspondent_name,
          candidate.document.document_date, candidate.document.amount != null
            ? `${candidate.document.amount} ${candidate.document.currency || ''}` : null].filter(Boolean).map((value, index) => <span key={index}>{value}</span>)}
      </div>
      <details><summary>Why this document?</summary>
        <p>{candidate.recommendation.reason_codes.map((reason) => reason.replaceAll('_', ' ')).join(' · ') || 'Review this document before linking.'}</p>
        {candidate.pay_actions?.length ? <p>Payment actions: {candidate.pay_actions.map((action, index) =>
          <span key={action.id}>{index ? ' · ' : ''}<a href={`#/actions/${action.id}`}>{action.title}</a>
            {action.amount != null ? ` (${action.amount} ${action.currency || ''})` : ''}</span>)}</p>
          : <p>No payment action identified; the documents can still be linked.</p>}
      </details>
      <div className="payment-receipt-actions quick-triage-invoice-actions">
        {reviewingId !== candidate.document.id ? <Button size="sm" variant="primary"
          disabled={!available || !linksAvailable || loading || dismissal?.state === 'saving' || dismissal?.state === 'restoring'}
          onClick={() => setReviewingId(candidate.document.id)}><Link2 size={15} aria-hidden="true" /> Link invoice</Button> : null}
        <Button size="sm" variant="ghost" disabled={loading || Boolean(dismissal && dismissal.state !== 'dismissed')}
          onClick={() => void dismiss(candidate.document.id, candidate.document.title)}><X size={15} aria-hidden="true" /> Not a match</Button>
      </div>
      {reviewingId === candidate.document.id ? <div role="region" aria-label={`Review invoice link: ${candidate.document.title}`}>
        <PaymentChoice documentId={documentId} documentTitle={documentTitle} invoiceId={candidate.document.id}
          invoiceTitle={candidate.document.title} actions={candidate.pay_actions || []} disabled={!available || !linksAvailable || loading}
          onCancel={() => setReviewingId(null)}
          onSaved={(result) => {
            if (activeDocument.current !== documentId) return;
            setFeedback(countMessage(result)); setReviewingId(null); setResults(null); refresh();
          }} />
      </div> : null}
    </div>
  </article>;

  return <section className="quick-triage-suggestion quick-triage-evidence-money" aria-label="Link payment to an invoice">
    <div className="quick-triage-section-head"><h4><Link2 size={16} aria-hidden="true" /> Link payment to an invoice</h4></div>
    <p>Linking does not complete a Pay action or change its amount. Pending or scheduled notices are not counted as paid.</p>
    {paymentDocument ? <p>Payment document: {paymentDocument.amount != null
      ? `${paymentDocument.amount} ${paymentDocument.currency || ''}` : 'amount unavailable'}
      {paymentDocument.document_date ? ` · ${paymentDocument.document_date}` : ''}.</p> : null}
    <form className="quick-triage-payment-search" onSubmit={(event) => { event.preventDefault(); void search(); }}>
      <label>Search invoices or documents <input value={query} onChange={(event) => setQuery(event.target.value)}
        placeholder="Title, document ID, or Paperless URL" /></label>
      <Button size="sm" type="submit" disabled={searching || !query.trim()}><Search size={15} aria-hidden="true" />{searching ? 'Searching…' : 'Search'}</Button>
      {results !== null ? <Button size="sm" variant="ghost" disabled={searching} onClick={() => { setResults(null); setSearchError(''); }}>Clear search</Button> : null}
    </form>
    {loading ? <p role="status">Checking invoices and saved payment links…</p> : null}
    {error ? <div role="alert">{error} <Button size="sm" onClick={refresh}>Retry</Button></div> : null}
    {warning ? <p role="status">{warning}</p> : null}
    {feedback ? <p role="status">{feedback}</p> : null}
    {searchError ? <p role="alert">{searchError}</p> : null}
    {dismissal?.state === 'dismissed' ? <p role="status">Dismissed {dismissal.title}. <Button size="sm" variant="ghost"
      onClick={() => void dismiss(dismissal.id, dismissal.title, true)}>Undo</Button></p> : null}
    {dismissal?.state === 'saving' || dismissal?.state === 'restoring' ? <p role="status">Saving invoice suggestion decision…</p> : null}
    {dismissal?.state === 'failed' ? <p role="alert">{dismissal.error} <Button size="sm"
      onClick={() => void dismiss(dismissal.id, dismissal.title, dismissedIds.includes(dismissal.id))}>Retry decision</Button></p> : null}
    {links.length ? <h5 className="quick-triage-evidence-group">Linked documents · {links.length}</h5> : null}
    {links.map((link) => <article className={`payment-receipt quick-triage-invoice${link.needs_review ? '' : ' payment-receipt-linked'}`} key={link.relationship_id}>
      <button type="button" className="payment-receipt-thumb" aria-label={`View Invoice #${link.invoice_document_id}`}
        onClick={() => setPreview({ id: link.invoice_document_id, title: `Invoice #${link.invoice_document_id}` })}>
        <img src={endpoints.documents.thumbnailUrl(link.invoice_document_id)} alt="" loading="lazy" />
      </button>
      <div className="payment-receipt-content">
      <div className="payment-receipt-heading"><strong>Invoice #{link.invoice_document_id}</strong><span className="payment-receipt-status">{link.needs_review ? 'Review required' : 'Linked'}</span></div>
      <p>{link.needs_review ? 'Automatic suggestion · review required' : `Linked · ${link.evidence_status}`}
        {' · '}{link.counted ? 'Recorded as evidence for a payment action' : 'Not counted toward a payment action'}</p>
      {link.pay_actions.length ? <p>Review payment evidence: {link.pay_actions.map((action, index) =>
        <span key={action.id}>{index ? ' · ' : ''}<a href={`#/actions/${action.id}`}>{action.title}</a></span>)}</p> : null}
      {link.needs_review || link.evidence_status !== 'posted' || !link.counted
        ? <details><summary>Review payment decision</summary><PaymentChoice documentId={documentId} documentTitle={documentTitle} invoiceId={link.invoice_document_id}
          invoiceTitle={`Invoice #${link.invoice_document_id}`} actions={link.pay_actions} existing={link}
          disabled={loading || !linksAvailable} onSaved={(result) => {
            if (activeDocument.current !== documentId) return;
            setFeedback(countMessage(result)); refresh();
          }} /></details> : null}
      </div>
    </article>)}
    {!loading && !error && results === null && !visibleCandidates.length ? <p>No invoice suggestions found. Search for the invoice above.</p> : null}
    {results && !visibleCandidates.length && !searching ? <p>No documents found. Try another search or document ID.</p> : null}
    {visibleCandidates.length ? <h5 className="quick-triage-evidence-group">{results === null ? 'Possible invoices' : 'Search results'} · {visibleCandidates.length}</h5> : null}
    {visibleCandidates.map((candidate) => card(candidate, results === null ? actionsAvailable : searchActionsAvailable))}
    {preview ? <DocumentViewerModal documentId={preview.id} title={preview.title} onClose={() => setPreview(null)} /> : null}
  </section>;
}
