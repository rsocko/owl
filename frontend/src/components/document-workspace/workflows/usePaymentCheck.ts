import { useEffect, useRef, useState } from 'react';
import { endpoints } from '../../../lib/api';

const POLL_MS = 3000;
const MAX_POLLS = 100;

/** Runs a payment scan for specific actions and reports when results are ready. */
export default function usePaymentCheck(onFinished: () => void | Promise<void>) {
  const [checking, setChecking] = useState(false);
  const [message, setMessage] = useState('');
  const mounted = useRef(true);
  const finished = useRef(onFinished);
  finished.current = onFinished;
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const check = async (actionIds: number[]) => {
    setChecking(true);
    setMessage('Checking for payments…');
    try {
      const preview = await endpoints.actionQueue.previewPaymentScan(actionIds);
      if (!preview.eligible_count) {
        setMessage(preview.message || 'No eligible payments to check.');
        return;
      }
      let run = await endpoints.actionQueue.startPaymentScan(actionIds, preview.preview_digest);
      for (let poll = 0; poll < MAX_POLLS && (run.status === 'queued' || run.status === 'running'); poll += 1) {
        await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        if (!mounted.current) return;
        run = await endpoints.actionQueue.paymentScan(run.run_id);
      }
      const { completed, total, skipped, failed } = run.counts;
      setMessage(run.status === 'completed'
        ? `Checked ${completed} of ${total} payments${skipped ? ` · ${skipped} skipped` : ''}${failed ? ` · ${failed} failed` : ''}.`
        : `Payment check is still in progress (${completed} of ${total}). See Payment scans.`);
      await finished.current();
    } catch (reason) {
      setMessage(reason instanceof Error ? reason.message : 'Could not check for payments.');
    } finally {
      setChecking(false);
    }
  };

  return { check, checking, message };
}
