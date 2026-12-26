import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, endpoints } from '../lib/api';
import type { DocumentSeries, SourceDocument } from '../lib/documentSources';
import { SourceDocumentList } from './SourceDocumentEvidence';
import { Button } from './ui';

type Exclusion = { document_id: number; origin: 'source' | 'legacy'; updated_at: string };
type Filter = 'all' | 'review' | 'excluded';

export default function UnassignedDocuments({ correspondentId, documents, series, onPreview, onChanged }: {
  correspondentId: number;
  documents: SourceDocument[];
  series: DocumentSeries[];
  onPreview: (document: SourceDocument) => void;
  onChanged: (saved: boolean) => void;
}) {
  const [exclusions, setExclusions] = useState<Exclusion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [target, setTarget] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [revision, setRevision] = useState(0);
  const base = `/api/sources/${correspondentId}/series-analysis/document-exclusions`;
  const assigned = useMemo(() => new Set(series.flatMap((item) => item.document_ids)), [series]);
  const excludedIds = useMemo(() => new Set(exclusions?.map((item) => item.document_id) ?? []), [exclusions]);
  const unassigned = documents.filter((document) => !assigned.has(document.id));
  const visible = unassigned.filter((document) => filter === 'all' || (filter === 'excluded'
    ? excludedIds.has(document.id) : !excludedIds.has(document.id)));

  const load = useCallback(async () => api.get<Exclusion[]>(base), [base]);
  useEffect(() => {
    let active = true;
    setExclusions(null);
    setError(null);
    void load().then((items) => { if (active) setExclusions(items); })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Decisions could not be loaded.'); });
    return () => { active = false; };
  }, [load, revision]);

  async function markNotRecurring() {
    if (!selected.length || selected.length > 500 || busy || !exclusions) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      await api.post(base, { document_ids: selected });
      setSelected([]);
      setMessage('Selected documents marked not recurring for evidence-based analysis.');
      setRevision((value) => value + 1);
    } catch (reason) {
      setError(`Decision outcome could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload decisions before trying again.`);
      setSelected([]);
      setExclusions(null);
    } finally { setBusy(false); }
  }

  async function restore(exclusion: Exclusion) {
    if (busy) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      const result = await api.delete<{ restored: number }>(base, { document_ids: [exclusion.document_id], origin: exclusion.origin });
      setMessage(result.restored
        ? `Removed the ${exclusion.origin === 'legacy' ? 'earlier source review' : 'correspondent analysis'} decision for document #${exclusion.document_id}. Other decisions may still apply.`
        : `No decision was removed for document #${exclusion.document_id}; the saved decisions have been refreshed.`);
      setRevision((value) => value + 1);
    } catch (reason) {
      setError(`Decision outcome could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload decisions before trying again.`);
      setSelected([]);
      setExclusions(null);
    } finally { setBusy(false); }
  }

  async function assign() {
    if (!target || !selected.length || busy || !series.some((item) => item.id === target)) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      await endpoints.documentSources.addSeriesMembers(target, selected);
      setSelected([]);
      onChanged(true);
    } catch (reason) {
      setError(`Assignment outcome could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Refresh the correspondent before trying again.`);
      setExclusions(null);
      setRefreshRequired(true);
    } finally { setBusy(false); }
  }

  function changeFilter(next: Filter) { setFilter(next); setSelected([]); }

  return <section className="unassigned-review" aria-label="Documents not assigned to a series">
    <h3>Documents not assigned to a series</h3>
    <p>Review and assign documents, or mark individual documents not recurring. These decisions do not change schedules or confirm coverage.</p>
    {error ? <p role="alert">{error} <Button disabled={busy} onClick={() => refreshRequired ? onChanged(false) : setRevision((value) => value + 1)}>{refreshRequired ? 'Refresh correspondent' : 'Retry decisions'}</Button></p> : null}
    {message ? <p role="status">{message}</p> : null}
    {!exclusions && !error ? <p role="status">Loading saved decisions…</p> : null}
    {exclusions ? <>
      <div className="unassigned-filters" role="group" aria-label="Unassigned document filter">
        {([['all', 'All'], ['review', 'To review'], ['excluded', 'Not recurring']] as const).map(([value, label]) =>
          <button type="button" key={value} aria-pressed={filter === value} onClick={() => changeFilter(value)}>{label}</button>)}
      </div>
      {visible.length ? <SourceDocumentList documents={visible} selected={selected}
        onToggle={(id) => setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id])}
        onPreview={onPreview} getStatus={(document) => excludedIds.has(document.id) ? 'Marked not recurring' : undefined} /> : <p>No documents in this filter.</p>}
      <div className="unassigned-actions">
        <label>Assign selected to <select value={target} onChange={(event) => setTarget(event.target.value)} disabled={busy}>
          <option value="">Choose a series</option>{series.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <Button disabled={busy || !target || !selected.length} onClick={() => void assign()}>Assign selected</Button>
        <Button disabled={busy || !selected.length || selected.length > 500} onClick={() => void markNotRecurring()}>Mark selected not recurring</Button>
      </div>
      {selected.length > 500 ? <p>Select at most 500 documents for one decision.</p> : null}
      <p>Reviewed membership takes precedence over a not-recurring mark; the saved mark remains if the document later leaves the series. <Link to={`/sources/${correspondentId}/series/new`}>Set up a new series</Link></p>
      {exclusions.length ? <details><summary>Restore documents marked not recurring ({exclusions.length} decisions)</summary>
        <p>Decisions from earlier source review and correspondent analysis are separate. Restore each decision that should no longer apply.</p>
        {exclusions.map((item) => <div className="unassigned-restore" key={`${item.origin}:${item.document_id}`}>
          <span>{documents.find((document) => document.id === item.document_id)?.title ?? `Document #${item.document_id}`} · {item.origin === 'legacy' ? 'Earlier source review' : 'Correspondent analysis'}</span>
          <Button disabled={busy} aria-label={`Restore document #${item.document_id} from ${item.origin} decision`} onClick={() => void restore(item)}>Undo not recurring</Button>
        </div>)}
      </details> : null}
    </> : null}
  </section>;
}
