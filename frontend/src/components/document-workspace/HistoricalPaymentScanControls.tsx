import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import {
  endpoints,
  type HistoricalPaymentScanPreview,
  type HistoricalPaymentScanScope,
  type HistoricalPaymentScanStatus,
} from '../../lib/api';
import { Button } from '../ui';

type Preview = { scope: HistoricalPaymentScanScope; result: HistoricalPaymentScanPreview };

export default function HistoricalPaymentScanControls() {
  const [open, setOpen] = useState(false);
  const [startDate, setStartDate] = useState('');
  const [endDate, setEndDate] = useState('');
  const [currency, setCurrency] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [run, setRun] = useState<HistoricalPaymentScanStatus | null>(null);
  const [findings, setFindings] = useState<Array<{ document_id: number }>>([]);
  const [findingsCursor, setFindingsCursor] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const runId = run?.run_id;
  const runStatus = run?.status;
  const completedCount = run?.counts.completed;

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    endpoints.actionQueue.latestHistoricalPaymentScan().then(
      (result) => { if (active) setRun(result.run); },
      (reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Could not load historical scan progress.'); },
    );
    return () => { active = false; };
  }, [open]);

  useEffect(() => {
    if (!open || !runId || runStatus === 'completed') return undefined;
    let active = true;
    const timer = window.setInterval(() => {
      endpoints.actionQueue.historicalPaymentScan(runId).then(
        (result) => { if (active) setRun(result); },
        (reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Could not refresh historical scan progress.'); },
      );
    }, 5000);
    return () => { active = false; window.clearInterval(timer); };
  }, [open, runId, runStatus]);

  useEffect(() => {
    if (!open) return undefined;
    let active = true;
    endpoints.actionQueue.historicalPaymentScanReview().then(
      (result) => {
        if (active) {
          setFindings(result.documents);
          setFindingsCursor(result.next_after_id);
        }
      },
      (reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Could not load historical findings.'); },
    );
    return () => { active = false; };
  }, [open, runId, runStatus, completedCount]);

  const loadMoreFindings = async () => {
    if (findingsCursor == null) return;
    setBusy(true);
    try {
      const result = await endpoints.actionQueue.historicalPaymentScanReview(findingsCursor);
      setFindings((current) => [...current, ...result.documents]);
      setFindingsCursor(result.next_after_id);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not load more historical findings.');
    } finally {
      setBusy(false);
    }
  };

  const previewScope = async (scope: HistoricalPaymentScanScope) => {
    setBusy(true);
    setError('');
    setPreview(null);
    try {
      setPreview({ scope, result: await endpoints.actionQueue.previewHistoricalPaymentScan(scope) });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not preview the historical scan.');
    } finally {
      setBusy(false);
    }
  };

  const start = async () => {
    if (!preview) return;
    setBusy(true);
    setError('');
    try {
      setRun(await endpoints.actionQueue.startHistoricalPaymentScan(preview.scope, preview.result.preview_digest));
      setPreview(null);
    } catch (reason) {
      setPreview(null);
      setError(reason instanceof Error ? reason.message : 'Could not start the historical scan. Preview it again.');
    } finally {
      setBusy(false);
    }
  };

  const nextScope = preview
    ? preview.result.next_after_id ? { ...preview.scope, after_id: preview.result.next_after_id } : null
    : run?.status === 'completed' && run.scope.next_after_id
      ? { created_after: run.scope.created_after, created_before: run.scope.created_before, currency: run.scope.currency, after_id: run.scope.next_after_id }
      : null;
  const running = run != null && run.status !== 'completed';

  return (
    <details className="historical-payment-scan" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>Historical document scan</summary>
      <p>Find transaction suggestions for invoices and receipts without an open PAY action. Previously checked documents are left unchanged.</p>
      <div className="payment-document-criteria">
        <label>Document date from<input type="date" value={startDate} onChange={(event) => { setStartDate(event.target.value); setPreview(null); }} /></label>
        <label>Document date through<input type="date" value={endDate} onChange={(event) => { setEndDate(event.target.value); setPreview(null); }} /></label>
        <label>Currency for every search<input value={currency} onChange={(event) => { setCurrency(event.target.value.toUpperCase()); setPreview(null); }} maxLength={3} placeholder="e.g. USD" /></label>
      </div>
      <div className="payment-scan-buttons">
        <Button size="sm" disabled={busy || running || !startDate || !endDate || startDate > endDate || !/^[A-Z]{3}$/.test(currency)} onClick={() => void previewScope({ created_after: startDate, created_before: endDate, currency, after_id: null })}>Preview historical scan</Button>
      </div>
      {preview ? (
        <div role="region" aria-label="Historical scan preview">
          <p>Examined {preview.result.examined_count} documents; {preview.result.candidates.length} eligible for a {preview.scope.currency} transaction search. At most 100 documents are examined per batch.</p>
          <p>Skipped: {preview.result.skipped.open_payment} with open PAY actions, {preview.result.skipped.previous_check} previously checked, {preview.result.skipped.checking} being checked, {preview.result.skipped.insufficient_metadata} without suitable invoice or receipt metadata.</p>
          <p>Results are suggestions only. No action, obligation, confirmed payment, or relationship is created.</p>
          {preview.result.candidates.length ? <ul>{preview.result.candidates.map((candidate) => <li key={candidate.document_id}>{candidate.title || `Document ${candidate.document_id}`}</li>)}</ul> : null}
          <div className="payment-scan-buttons">
            <Button size="sm" disabled={busy || running || !preview.result.candidates.length} onClick={() => void start()}>Start historical scan</Button>
            <Button size="sm" disabled={busy} onClick={() => setPreview(null)}>Cancel preview</Button>
          </div>
        </div>
      ) : null}
      {run ? (
        <div role="status" aria-live="polite">
          <p>Historical scan {run.status}: {run.counts.completed} of {run.counts.total} checked{run.counts.skipped ? ` · ${run.counts.skipped} skipped` : ''}{run.counts.failed ? ` · ${run.counts.failed} failed` : ''}.</p>
          {run.status === 'waiting' && run.retry_after ? <p>Remaining checks retry after {new Date(run.retry_after).toLocaleString()}.</p> : null}
          {run.failures.length ? <ul>{run.failures.map((item) => <li key={item.document_id}>Document {item.document_id}: {item.status} ({(item.code || 'unknown reason').replaceAll('_', ' ')}).</li>)}</ul> : null}
        </div>
      ) : null}
      {nextScope ? <Button size="sm" disabled={busy || running} onClick={() => { setStartDate(nextScope.created_after); setEndDate(nextScope.created_before); setCurrency(nextScope.currency); void previewScope(nextScope); }}>{preview ? 'Skip to next batch' : 'Preview next batch'}</Button> : null}
      {findings.length ? <p>Review historical suggestions in {findings.map((document, index) => <span key={document.document_id}>{index ? ', ' : ''}<Link to={`/document-views/${document.document_id}`}>document {document.document_id}</Link></span>)} (Actions tab).</p> : null}
      {findingsCursor != null ? <Button size="sm" disabled={busy} onClick={() => void loadMoreFindings()}>Show more historical findings</Button> : null}
      {error ? <p role="alert">{error}</p> : null}
    </details>
  );
}
