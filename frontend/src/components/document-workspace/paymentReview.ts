import { useEffect, useState } from 'react';
import { endpoints } from '../../lib/api';
import type { PaymentProposalEvidence, PaymentReviewSummary } from '../../lib/documentActions';

export function isProposalSearching(proposal: PaymentProposalEvidence) {
  return proposal.state === 'checking' || proposal.state === 'searching' || Boolean(proposal.search_scheduled);
}

export function notifyPaymentReviewChanged(documentId: number) {
  window.dispatchEvent(new CustomEvent('owl-payment-review-changed', { detail: { documentId } }));
}

export function usePaymentReview(documentId: number, enabled: boolean, actionRevision: string) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ documentId: number; result: PaymentReviewSummary | null; error: boolean }>({
    documentId, result: null, error: false,
  });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let request = 0;
    const load = () => {
      const current = ++request;
      void Promise.resolve().then(() => endpoints.actionQueue.paymentReviewSummary(documentId, controller.signal))
        .then((result) => {
          if (!controller.signal.aborted && request === current) setState({ documentId, result, error: false });
        })
        .catch(() => {
          if (!controller.signal.aborted && request === current) setState({ documentId, result: null, error: true });
        });
    };
    const changed = (event: Event) => {
      if ((event as CustomEvent<{ documentId: number }>).detail.documentId === documentId) load();
    };
    load();
    window.addEventListener('owl-payment-review-changed', changed);
    return () => { controller.abort(); window.removeEventListener('owl-payment-review-changed', changed); };
  }, [documentId, enabled, revision, actionRevision]);
  const result = state.documentId === documentId ? state.result : null;
  const checking = result && (result.document.state === 'checking' || result.actions.some((action) => action.state === 'checking')
    || Object.values(result.proposals ?? {}).some(isProposalSearching));
  useEffect(() => {
    if (!enabled || !checking) return;
    const timer = window.setInterval(() => setRevision((value) => value + 1), 5000);
    return () => window.clearInterval(timer);
  }, [enabled, checking]);
  return { result, error: state.documentId === documentId && state.error, retry: () => setRevision((value) => value + 1) };
}
