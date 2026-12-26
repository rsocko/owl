import { useEffect, useState } from 'react';
import { endpoints, type PaymentScanPreview, type PaymentScanStatus } from '../../lib/api';
import { Button } from '../ui';
import HistoricalPaymentScanControls from './HistoricalPaymentScanControls';

type Preview = { result: PaymentScanPreview; actionIds: number[] | null };

export default function PaymentScanControls({ selectedPaymentId }: { selectedPaymentId: number | null }) {
  const [open, setOpen] = useState(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [run, setRun] = useState<PaymentScanStatus | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const runId = run?.run_id;
  const runStatus = run?.status;

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    endpoints.actionQueue.latestPaymentScan().then(
      (result) => { if (active) setRun(result.run); },
      (reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Could not load payment scan progress.'); },
    );
    return () => { active = false; };
  }, [open]);

  useEffect(() => {
    if (!open || !runId || runStatus === 'completed') return undefined;
    let active = true;
    const timer = window.setInterval(() => {
      endpoints.actionQueue.paymentScan(runId).then(
        (result) => { if (active) setRun(result); },
        (reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Could not refresh payment scan progress.'); },
      );
    }, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [open, runId, runStatus]);

  const previewScope = async (actionIds: number[] | null) => {
    setBusy(true);
    setError('');
    setPreview(null);
    try {
      const result = await endpoints.actionQueue.previewPaymentScan(actionIds);
      setPreview({ result, actionIds });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not preview the payment scan.');
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!preview) return;
    setBusy(true);
    setError('');
    try {
      const result = await endpoints.actionQueue.startPaymentScan(
        preview.actionIds,
        preview.result.preview_digest,
      );
      setRun(result);
      setPreview(null);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not start the payment scan.');
      setPreview(null);
    } finally {
      setBusy(false);
    }
  };

  return (
    <details className="payment-scan-controls" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Payment scans</summary>
      <div className="payment-scan-content">
        <p>Recheck Tyrion for eligible open payments, even if recently checked.</p>
        <div className="payment-scan-buttons">
          <Button size="sm" disabled={busy || selectedPaymentId == null} onClick={() => void previewScope(selectedPaymentId == null ? null : [selectedPaymentId])}>Preview selected payment</Button>
          <Button size="sm" disabled={busy} onClick={() => void previewScope(null)}>Preview all open payments</Button>
        </div>
        {preview ? (
          <div role="region" aria-label="Payment scan preview">
            <p>{preview.result.eligible_count} eligible {preview.result.eligible_count === 1 ? 'payment' : 'payments'} · Tyrion · batches of {preview.result.batch_size}.</p>
            <p>{preview.result.message}</p>
            <div className="payment-scan-buttons">
              <Button size="sm" disabled={busy || !preview.result.eligible_count} onClick={() => void start()}>Start scan</Button>
              <Button size="sm" disabled={busy} onClick={() => setPreview(null)}>Cancel</Button>
            </div>
          </div>
        ) : null}
        {run ? (
          <div role="status" aria-live="polite">
            <p>Scan {run.status}: {run.counts.completed} of {run.counts.total} checked
              {run.counts.skipped ? ` · ${run.counts.skipped} skipped` : ''}
              {run.counts.failed ? ` · ${run.counts.failed} failed` : ''}.
            </p>
            {run.status === 'waiting' && run.retry_after ? <p>Remaining checks retry after {new Date(run.retry_after).toLocaleString()}.</p> : null}
            {run.failures.length ? <>
              <p>Failed or skipped payments can be previewed and checked again.</p>
              <ul>{run.failures.map((item) => <li key={item.action_id}>Payment {item.action_id}: {item.status} ({(item.code || 'unknown reason').replaceAll('_', ' ')}).</li>)}</ul>
            </> : null}
          </div>
        ) : null}
        {error ? <p role="alert">{error}</p> : null}
        <HistoricalPaymentScanControls />
      </div>
    </details>
  );
}
