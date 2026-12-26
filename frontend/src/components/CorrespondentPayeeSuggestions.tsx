import { useEffect, useRef, useState } from 'react';
import { endpoints } from '../lib/api';
import type { PayeeSuggestion } from '../lib/documentSources';
import { Button } from './ui';

type Decision = 'documents_expected' | 'no_documents_expected';

export default function CorrespondentPayeeSuggestions({ correspondentId, onCountChange }: {
  correspondentId: number;
  onCountChange: (count: number | null) => void;
}) {
  const [token, setToken] = useState('');
  const [suggestions, setSuggestions] = useState<PayeeSuggestion[] | null>(null);
  const [dismissed, setDismissed] = useState<Array<{ candidate_id: string; basis: 'name_only' | 'linked_account'; display_hint: string }>>([]);
  const [sourceUpdatedAt, setSourceUpdatedAt] = useState('');
  const [limited, setLimited] = useState(false);
  const [decisions, setDecisions] = useState<Record<string, Decision | ''>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const generation = useRef(0);

  useEffect(() => () => { generation.current += 1; }, []);

  function clear() {
    generation.current += 1;
    setToken(''); setSuggestions(null); setDismissed([]); setLimited(false); setSourceUpdatedAt(''); setDecisions({}); setError(''); setNotice('');
    setBusy(false); onCountChange(null);
  }

  async function load() {
    if (!token.trim() || busy) return;
    const request = ++generation.current;
    setBusy(true); setError(''); setNotice('');
    try {
      const result = await endpoints.documentSources.payeeSuggestions(correspondentId, token.trim());
      if (request !== generation.current) return;
      setSuggestions(result.suggestions); setDismissed(result.dismissed); setSourceUpdatedAt(result.source_updated_at);
      setLimited(result.limited); onCountChange(result.suggestions.length);
    } catch (reason) {
      if (request !== generation.current) return;
      setSuggestions(null); setDismissed([]); setLimited(false); onCountChange(null);
      setError(reason instanceof Error ? reason.message : 'Payee suggestions could not be loaded.');
    } finally { if (request === generation.current) setBusy(false); }
  }

  async function confirm(item: PayeeSuggestion) {
    const decision = item.document_decision === 'unknown' ? decisions[item.id] : null;
    if (busy || (item.document_decision === 'unknown' && !decision)) return;
    const request = ++generation.current;
    setBusy(true); setError(''); setNotice('');
    try {
      await endpoints.documentSources.confirmPayeeSuggestion(correspondentId, item.id, token.trim(), {
        source_as_of: item.source_as_of, reviewed_at: item.reviewed_at, source_updated_at: sourceUpdatedAt,
        basis: item.basis, document_decision: decision || null,
      });
      if (request !== generation.current) return;
      setSuggestions(null); setDismissed([]); setLimited(false); onCountChange(null);
      setNotice('Payee linked. Reload suggestions to review any others.');
    } catch (reason) {
      if (request !== generation.current) return;
      setSuggestions(null); setDismissed([]); setLimited(false); onCountChange(null);
      setError(`${reason instanceof Error ? reason.message : 'Confirmation could not be checked.'} Reload suggestions before trying again.`);
    } finally { if (request === generation.current) setBusy(false); }
  }

  async function changeDismissal(item: { candidate_id: string; basis: 'name_only' | 'linked_account'; display_hint: string }, restore: boolean) {
    if (busy) return;
    const request = ++generation.current;
    setBusy(true); setError(''); setNotice('');
    try {
      if (restore) await endpoints.documentSources.restorePayeeSuggestion(correspondentId, item.candidate_id, token.trim(), item.basis);
      else await endpoints.documentSources.dismissPayeeSuggestion(correspondentId, item.candidate_id, token.trim(), item.basis);
      if (request !== generation.current) return;
      const result = await endpoints.documentSources.payeeSuggestions(correspondentId, token.trim());
      if (request !== generation.current) return;
      setSuggestions(result.suggestions); setDismissed(result.dismissed); setSourceUpdatedAt(result.source_updated_at);
      setLimited(result.limited); onCountChange(result.suggestions.length);
    } catch (reason) {
      if (request !== generation.current) return;
      setSuggestions(null); setDismissed([]); setLimited(false); onCountChange(null);
      setError(`${reason instanceof Error ? reason.message : 'Payee review could not be updated.'} Reload suggestions before trying again.`);
    } finally { if (request === generation.current) setBusy(false); }
  }

  return <details onToggle={(event) => { if (!event.currentTarget.open) clear(); }}>
    <summary>Review Tyrion payee suggestions</summary>
    <p>Payee review uses the Mission Control API token. It stays in this browser tab until you close this section and is sent only to this OWL server.</p>
    <label>Mission Control API token <input type="password" autoComplete="off" value={token} disabled={busy}
      onChange={(event) => { setToken(event.target.value); setSuggestions(null); setDismissed([]); setLimited(false); setNotice(''); onCountChange(null); }} /></label>
    <Button disabled={busy || !token.trim()} onClick={() => void load()}>Load payee suggestions</Button>
    {token ? <Button disabled={busy} onClick={clear}>Clear access</Button> : null}
    {busy ? <p role="status">Loading or saving payee review…</p> : null}
    {error ? <p role="alert">Payee review unavailable: {error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {suggestions?.length === 0 ? <p>No matching payees found in the current Tyrion snapshot.</p> : null}
    {limited ? <p>Only the first 100 matches are shown. Narrow or review the Tyrion snapshot for additional candidates.</p> : null}
    {suggestions?.map((item) => <div className="correspondent-attention-line" key={item.id}>
      <div><strong>{item.display_hint}</strong> · {item.classification.replaceAll('-', ' ')}
        <p>{item.basis === 'name_only' ? 'Low confidence: name similarity only; verify before linking.' : 'Suggested from a reviewed payee mapping to a linked Tyrion account; verify before linking.'}</p>
        {item.document_decision === 'unknown' ? <label>Documents expected for {item.display_hint}
          <select value={decisions[item.id] ?? ''} disabled={busy} onChange={(event) => setDecisions({ ...decisions, [item.id]: event.target.value as Decision | '' })}>
            <option value="">Choose before linking</option><option value="documents_expected">Documents expected</option><option value="no_documents_expected">No documents expected</option>
          </select></label> : <p>Existing decision: {item.document_decision === 'documents_expected' ? 'Documents expected' : 'No documents expected'}.</p>}
      </div>
      <Button disabled={busy || (item.document_decision === 'unknown' && !decisions[item.id])} onClick={() => void confirm(item)}>Confirm payee link</Button>
      <Button disabled={busy} onClick={() => void changeDismissal({ candidate_id: item.id, basis: item.basis, display_hint: item.display_hint }, false)}>Not a match</Button>
    </div>)}
    {dismissed.length ? <details><summary>Dismissed suggestions ({dismissed.length})</summary>
      {dismissed.map((item) => <div className="correspondent-attention-line" key={`${item.candidate_id}:${item.basis}`}>
        <span>{item.display_hint} · {item.basis === 'name_only' ? 'name match' : 'linked-account evidence'}</span>
        <Button disabled={busy} onClick={() => void changeDismissal(item, true)}>Restore suggestion</Button>
      </div>)}
      <p>New linked-account evidence can still suggest a payee whose name-only match was dismissed.</p>
    </details> : null}
    <p>Linking does not create a schedule, assign documents, or confirm a covered period.</p>
  </details>;
}
