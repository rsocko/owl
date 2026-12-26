import { useState } from 'react';
import { api, ApiError } from '../lib/api';
import ConfirmModal from './ConfirmModal';
import { Button } from './ui';

type Kind = 'payee' | 'attachment';
type Outcome = 'attached' | 'not_attached' | 'applied' | 'not_applied';
interface Operation {
  id: string;
  evidence_id: string;
  document_id: number;
  kind: Kind;
  state: string;
  error_code: string | null;
  reconciliation_outcome: Outcome | null;
  reconciliation_basis: string | null;
  status_message?: string | null;
}
interface Options {
  enabled: boolean;
  transactions: {
    id: string;
    payee: string | null;
    amount_minor: number | null;
    currency: string | null;
    date: string | null;
    account: string | null;
    account_last_four: string | null;
  }[];
  documents: { id: number; title: string | null }[];
  operations: Operation[];
}
interface Preview {
  snapshot_token: string;
  current_payee: string;
  proposed_payee: string | null;
  transaction_date: string;
  amount_minor: number;
  currency: string | null;
  account: string | null;
  account_last_four: string | null;
  attachment_count: number;
  document_title: string;
}

function message(error: unknown): string {
  if (error instanceof ApiError && typeof (error.details as { detail?: unknown })?.detail === 'string') {
    return (error.details as { detail: string }).detail;
  }
  return error instanceof Error ? error.message : 'The request could not be completed.';
}

function amount(value: number | null, currency: string | null): string {
  return value == null ? 'Amount unavailable' : `${(value / 100).toFixed(2)} ${currency || ''}`.trim();
}

export default function CheckWritebackPanel({ actionId }: { actionId: number }) {
  const base = `/api/payment-reconciliation/v2/actions/${actionId}/check-writeback`;
  const [options, setOptions] = useState<Options | null>(null);
  const [evidenceId, setEvidenceId] = useState('');
  const [documentId, setDocumentId] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [payee, setPayee] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [confirm, setConfirm] = useState<
    { type: 'write'; kind: Kind } | { type: 'reconcile'; operation: Operation; outcome: Outcome } | null
  >(null);

  const refresh = async () => {
    const data = await api.get<Options>(base);
    setOptions(data);
    return data;
  };
  const open = async () => {
    setBusy(true);
    setError('');
    try { await refresh(); } catch (reason) { setError(message(reason)); }
    finally { setBusy(false); }
  };
  const review = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const data = await api.get<Preview>(`${base}/preview?${new URLSearchParams({
        evidence_id: evidenceId, document_id: documentId,
      })}`);
      setPreview(data);
      setPayee(data.proposed_payee || '');
    } catch (reason) { setPreview(null); setError(message(reason)); }
    finally { setBusy(false); }
  };
  const run = async () => {
    if (!confirm) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (confirm.type === 'reconcile') {
        await api.post(`${base}/operations/${confirm.operation.id}/reconcile`, {
          confirmed: true, outcome: confirm.outcome,
        });
        setNotice('Your assertion was recorded; it is not independent verification.');
      } else {
        if (!preview) return;
        const id = crypto.randomUUID();
        const body = {
          evidence_id: evidenceId,
          document_id: Number(documentId),
          snapshot_token: preview.snapshot_token,
          kind: confirm.kind,
          merchant_name: confirm.kind === 'payee' ? payee.trim() : null,
          confirmed: true,
        };
        const prepared = await api.post<Operation>(`${base}/operations/${id}/prepare`, body);
        if (prepared.state !== 'preparing') throw new Error('The operation was already processed.');
        const result = await api.post<Operation>(`${base}/operations/${id}/submit`, body);
        setNotice(result.state === 'succeeded' || result.state === 'unchanged'
          ? 'Tyrion confirmed the update.'
          : 'The outcome needs review below. Do not start a replacement write.');
        setPreview(null);
      }
      await refresh();
    } catch (reason) {
      setPreview(null);
      setError(`${message(reason)} Refresh the operation list before attempting another write.`);
      try { await refresh(); } catch { setOptions(null); }
    } finally {
      setBusy(false);
      setConfirm(null);
    }
  };
  const checkStatus = async (operation: Operation) => {
    setBusy(true);
    setError('');
    try {
      const result = await api.post<Operation>(`${base}/operations/${operation.id}/status`);
      setNotice(result.status_message || (result.state === 'unknown' || result.state === 'submitting'
        ? 'The outcome remains unknown. Inspect Monarch before recording an assertion.'
        : 'Operation status refreshed.'));
      await refresh();
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(false); }
  };
  const abandon = async (operation: Operation) => {
    setBusy(true);
    setError('');
    try {
      await api.post(`${base}/operations/${operation.id}/abandon`, { confirmed: true });
      setNotice('The prepared operation was cancelled before submission.');
      await refresh();
    } catch (reason) { setError(message(reason)); }
    finally { setBusy(false); }
  };
  const blocked = options?.operations.some((item) => item.evidence_id === evidenceId
    && ['preparing', 'submitting', 'unknown'].includes(item.state));
  const attachmentSent = options?.operations.some((item) => item.evidence_id === evidenceId
    && item.document_id === Number(documentId) && item.kind === 'attachment'
    && ['succeeded', 'asserted_attached'].includes(item.state));

  return <details className="action-disclosure" onToggle={(event) => {
    if (event.currentTarget.open) void open();
  }}>
    <summary>Update Tyrion transaction from a paid check</summary>
    <p>Choose an already recorded transaction and a paid check linked as payment evidence.
      These actions do not complete the PAY action.</p>
    {busy ? <p role="status">Loading or processing…</p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {!options && !busy ? <Button size="sm" onClick={() => void open()}>Refresh operations</Button> : null}
    {options ? <>
      {!options.enabled ? <p>Check transaction write-back is disabled in OWL.</p> : null}
      {options.operations.length ? <div aria-label="Check write-back operations">
        <h4>Write-back history</h4>
        {options.operations.map((operation) => <div key={operation.id}>
          <p>{operation.kind === 'payee' ? 'Payee' : 'Attachment'} · document #{operation.document_id}
            {' · '}{operation.state.replaceAll('_', ' ')} · {operation.id}
            {operation.reconciliation_basis === 'operator_asserted' ? ' · operator assertion, not verified' : ''}
            {operation.error_code ? ` · ${operation.error_code.replaceAll('_', ' ')}` : ''}
          </p>
          {operation.state === 'preparing' ? <Button size="sm" disabled={busy}
            onClick={() => void abandon(operation)}>Cancel unsubmitted preparation</Button> : null}
          {['submitting', 'unknown'].includes(operation.state) ? <>
            <p>The write may have happened or may still be in flight. Do not submit a replacement;
              inspect Monarch and ensure the original request is no longer processing.</p>
            <Button size="sm" disabled={busy} onClick={() => void checkStatus(operation)}>Check status</Button>
            {options.enabled ? (operation.kind === 'attachment'
              ? (['attached', 'not_attached'] as Outcome[])
              : (['applied', 'not_applied'] as Outcome[])
            ).map((outcome) => <Button key={outcome} size="sm" disabled={busy}
              onClick={() => setConfirm({ type: 'reconcile', operation, outcome })}>
              Assert {outcome.replaceAll('_', ' ')}
            </Button>) : null}
          </> : null}
        </div>)}
      </div> : null}
      {options.enabled ? <>
        <label>Recorded transaction
          <select value={evidenceId} disabled={busy} onChange={(event) => {
            setEvidenceId(event.target.value); setPreview(null);
          }}>
            <option value="">Select a transaction</option>
            {options.transactions.map((item) => <option value={item.id} key={item.id}>
              {item.payee || 'Unnamed'} · {amount(item.amount_minor, item.currency)} · {item.date || 'date unavailable'}
              {item.account ? ` · ${item.account}` : ''}{item.account_last_four ? ` · ${item.account_last_four}` : ''}
            </option>)}
          </select>
        </label>
        <label>Linked paid check
          <select value={documentId} disabled={busy} onChange={(event) => {
            setDocumentId(event.target.value); setPreview(null);
          }}>
            <option value="">Select a paid check</option>
            {options.documents.map((item) => <option value={item.id} key={item.id}>
              {item.title || `Document #${item.id}`}
            </option>)}
          </select>
        </label>
        {!options.transactions.length || !options.documents.length
          ? <p>Record a posted transaction and link a paid check as payment evidence first.</p> : null}
        {blocked ? <p>Resolve the existing transaction write before starting another.</p> : null}
        <Button size="sm" disabled={busy || !evidenceId || !documentId || blocked}
          onClick={() => void review()}>Review transaction and check</Button>
        {preview ? <div>
          <p>Transaction: {preview.current_payee} · {amount(preview.amount_minor, preview.currency)}
            {' · '}{preview.transaction_date}</p>
          <p>Recorded account: {preview.account || 'Unavailable'}
            {preview.account_last_four ? ` · ${preview.account_last_four}` : ''} (may be out of date)</p>
          <p>Check: {preview.document_title} · {preview.attachment_count} existing attachments</p>
          <p>Tyrion checks for changes before writing, but Monarch does not provide an atomic conflict guard.</p>
          <label>New Monarch payee
            <input value={payee} maxLength={120} onChange={(event) => setPayee(event.target.value)} />
          </label>
          <Button size="sm" disabled={busy || blocked || !payee.trim()}
            onClick={() => setConfirm({ type: 'write', kind: 'payee' })}>Review payee update</Button>
          <Button size="sm" disabled={busy || blocked || attachmentSent}
            onClick={() => setConfirm({ type: 'write', kind: 'attachment' })}>Review check attachment</Button>
          {attachmentSent ? <p>This check has already been attached or asserted attached.</p> : null}
        </div> : null}
      </> : null}
    </> : null}
    <ConfirmModal open={confirm !== null} title={confirm?.type === 'reconcile'
      ? 'Record your inspection?' : confirm?.type === 'write' && confirm.kind === 'payee'
        ? 'Update Monarch payee?' : 'Attach check to Monarch transaction?'}
      description={confirm?.type === 'reconcile'
        ? `You are asserting ${confirm.outcome.replaceAll('_', ' ')} after independently inspecting Monarch and ensuring the original request is no longer processing. This is not verified by OWL and cannot be changed.`
        : <div>
          <p>Transaction: {preview?.current_payee} · {amount(preview?.amount_minor ?? null, preview?.currency ?? null)}
            {' · '}{preview?.transaction_date}</p>
          <p>Recorded account: {preview?.account || 'Unavailable'}
            {preview?.account_last_four ? ` · ${preview.account_last_four}` : ''} (may be out of date)</p>
          <p>Paid check: {preview?.document_title}</p>
          {confirm?.type === 'write' && confirm.kind === 'payee'
            ? <p>Change the Monarch payee to “{payee.trim()}”. This may affect its categorization or rules.</p>
            : <p>Attach this file directly to the transaction. PDF, JPEG, or PNG only; maximum 2 MiB.
              Paperless remains the original.</p>}
          <p>Monarch does not provide an atomic conflict guard; another edit could race this update.</p>
        </div>}
      confirmLabel={confirm?.type === 'reconcile' ? 'Record assertion' : 'Confirm update'}
      confirmVariant="primary" busy={busy} onConfirm={() => void run()} onCancel={() => setConfirm(null)} />
  </details>;
}
