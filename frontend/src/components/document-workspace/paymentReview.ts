import { useEffect, useRef, useState } from 'react';
import { endpoints } from '../../lib/api';
import type { PaymentReviewSummary } from '../../lib/documentActions';

const POLL_MS = 5000;
const MAX_SCHEDULED_POLL_MS = 5 * 60 * 1000;

export function notifyPaymentReviewChanged(documentId: number) {
  window.dispatchEvent(new CustomEvent('owl-payment-review-changed', { detail: { documentId } }));
}

export function usePaymentReview(documentId: number, enabled: boolean, actionRevision: string) {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{ documentId: number; result: PaymentReviewSummary | null; error: boolean }>({
    documentId, result: null, error: false,
  });
  const scheduledPolls = useRef(0);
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
      if ((event as CustomEvent<{ documentId: number }>).detail.documentId !== documentId) return;
      scheduledPolls.current = 0;
      load();
    };
    load();
    window.addEventListener('owl-payment-review-changed', changed);
    return () => { controller.abort(); window.removeEventListener('owl-payment-review-changed', changed); };
  }, [documentId, enabled, revision, actionRevision]);
  const result = state.documentId === documentId ? state.result : null;
  const checking = Boolean(result && (result.document.state === 'checking' || result.actions.some((action) => action.state === 'checking')
    || result.proposals?.some((proposal) => proposal.state === 'checking')));
  const scheduled = Boolean(result?.proposals?.some((proposal) => proposal.search_scheduled));
  useEffect(() => { scheduledPolls.current = 0; }, [documentId, actionRevision]);
  useEffect(() => {
    if (!enabled || (!checking && !scheduled)) {
      scheduledPolls.current = 0;
      return;
    }
    // Scheduled work can sit behind an unavailable source for a long time, so back off.
    const delay = checking ? POLL_MS : Math.min(POLL_MS * 2 ** scheduledPolls.current, MAX_SCHEDULED_POLL_MS);
    const timer = window.setTimeout(() => {
      scheduledPolls.current = checking ? 0 : scheduledPolls.current + 1;
      setRevision((value) => value + 1);
    }, delay);
    return () => window.clearTimeout(timer);
  }, [enabled, checking, scheduled, state]);
  return { result, error: state.documentId === documentId && state.error, retry: () => setRevision((value) => value + 1) };
}
