import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { endpoints } from '../lib/api';
import type { DocumentSource, ExternalSignal } from '../lib/documentSources';
import { relationshipLabel } from '../lib/tyrionRelationships';
import { Button } from './ui';

export default function CorrespondentAccountPicker({ sourceId, sources, onAdded }: {
  sourceId: number;
  sources: DocumentSource[];
  onAdded: () => void;
}) {
  const [accounts, setAccounts] = useState<ExternalSignal[] | null>(null);
  const [search, setSearch] = useState('');
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setAccounts(null);
    setError(null);
    void endpoints.documentSources.externalSignals(false).then((signals) => {
      if (active) setAccounts((signals as ExternalSignal[]).filter((signal) => signal.kind === 'accountStatementCandidate'));
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Accounts could not be loaded.');
    });
    return () => { active = false; };
  }, [sourceId, revision]);

  const candidates = accounts?.filter((signal) =>
    signal.relationship?.source_correspondent_id !== sourceId
    && [relationshipLabel(signal), signal.institution_name, signal.account_last_four,
      sources.find((source) => source.correspondent_id === signal.relationship?.source_correspondent_id)?.current_name]
      .some((value) => value?.toLowerCase().includes(search.trim().toLowerCase())))
    .sort((a, b) => Number(a.relationship?.source_correspondent_id != null) - Number(b.relationship?.source_correspondent_id != null)) ?? [];

  async function addAccounts() {
    if (!selected.length || busy) return;
    setBusy(true);
    setError(null);
    setMessage(null);
    const added: string[] = [];
    try {
      const latest = await endpoints.documentSources.externalSignals(false) as ExternalSignal[];
      for (const id of selected) {
        const signal = latest.find((item) => item.id === id);
        if (!signal || !signal.active || signal.kind !== 'accountStatementCandidate' || signal.relationship) {
          throw new Error('An account changed since it was selected. Refresh the list and review it before adding.');
        }
        await endpoints.documentSources.setExternalSignalRelationship(id, {
          source_correspondent_id: sourceId, resolution: 'linked', series_ids: [],
          safe_label: null, revisit_date: null,
        });
        added.push(id);
      }
      setMessage(`${added.length} ${added.length === 1 ? 'account' : 'accounts'} added. No series or schedule was created.`);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Accounts could not be added.');
      if (added.length) setMessage(`${added.length} ${added.length === 1 ? 'account was' : 'accounts were'} added before the error.`);
    } finally {
      if (added.length) {
        setAccounts((current) => current?.filter((account) => !added.includes(account.id)) ?? null);
        setSelected((current) => current.filter((id) => !added.includes(id)));
        onAdded();
      }
      setBusy(false);
    }
  }

  return <div className="correspondent-account-picker">
    <p>Select unreviewed accounts to associate with this correspondent. Accounts already reviewed elsewhere must be changed in relationship review.</p>
    <label>Search accounts
      <input type="search" value={search} onChange={(event) => setSearch(event.target.value)} disabled={busy} />
    </label>
    {error ? <p role="alert">Accounts: {error} <Button disabled={busy} onClick={() => { setSelected([]); setRevision((value) => value + 1); }}>Refresh accounts</Button></p> : null}
    {message ? <p role="status">{message}</p> : null}
    {!accounts && !error ? <p role="status">Loading accounts…</p> : accounts && !candidates.length ? <p>No other accounts match.</p> : null}
    {candidates.length ? <ul className="correspondent-account-options">
      {candidates.map((signal) => {
        const assignedId = signal.relationship?.source_correspondent_id;
        const assigned = sources.find((source) => source.correspondent_id === assignedId);
        const eligible = signal.active && !signal.relationship;
        const detail = [
          assignedId ? `Associated with ${assigned?.current_name ?? `correspondent #${assignedId}`}`
            : signal.relationship ? 'Previously reviewed' : 'Not associated',
          !signal.active ? 'Inactive' : null,
        ].filter(Boolean).join(' · ');
        return <li key={signal.id}>
          <label>
            <input type="checkbox" disabled={!eligible || busy} checked={selected.includes(signal.id)}
              onChange={(event) => setSelected((current) => event.target.checked ? [...current, signal.id] : current.filter((id) => id !== signal.id))} />
            <span><strong>{relationshipLabel(signal)}</strong><small>{detail}</small></span>
          </label>
        </li>;
      })}
    </ul> : null}
    <div className="correspondent-account-picker-actions">
      <Button variant="primary" disabled={!selected.length || busy} onClick={() => void addAccounts()}>{busy ? 'Adding…' : `Add selected${selected.length ? ` (${selected.length})` : ''}`}</Button>
      <Link to="/tyrion-relationships">Review all relationships</Link>
    </div>
  </div>;
}
