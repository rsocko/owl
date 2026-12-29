import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import type { SourceDocument } from '../lib/documentSources';
import { PeriodEvidenceDetails, type AnalysisResponse, type PeriodEvidence } from './PeriodEvidenceDetails';
import { Button } from './ui';

const base = '/api/covered-date-evidence';

export default function SeriesCoveredDateAnalysis({ correspondentId, selected, documents, onEvidence, showWorkspace = true }: {
  correspondentId: number;
  selected: number[];
  documents: SourceDocument[];
  onEvidence: (results: Record<number, PeriodEvidence | null>) => void;
  showWorkspace?: boolean;
}) {
  const [results, setResults] = useState<Record<number, PeriodEvidence | null>>({});
  const [loadingIds, setLoadingIds] = useState<number[]>([]);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [previewIds, setPreviewIds] = useState<number[] | null>(null);
  const [revision, setRevision] = useState(0);
  const selectedKey = selected.join(',');
  const currentSelection = useRef(selectedKey);
  currentSelection.current = selectedKey;
  const mounted = useRef(true);
  const loadedIds = useRef(new Set<number>());

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => { setPreviewIds(null); setError(''); }, [selectedKey]);
  useEffect(() => {
    let active = true;
    const selection = selectedKey ? selectedKey.split(',').map(Number) : [];
    for (const id of loadedIds.current) if (!selection.includes(id)) loadedIds.current.delete(id);
    if (!selection.length || selection.length > 50 || busy) {
      setLoadingIds([]);
      return () => { active = false; };
    }
    const ids = selection.filter((id) => !loadedIds.current.has(id));
    if (!ids.length) {
      setLoadingIds([]);
      return () => { active = false; };
    }
    setLoadingIds(ids);
    onEvidence(Object.fromEntries(ids.map((id) => [id, null])));
    setResults((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(Number(id)))));
    void Promise.allSettled(ids.map((id) => api.get<PeriodEvidence | null>(`${base}/${id}`))).then((responses) => {
      if (!active) return;
      const next: Record<number, PeriodEvidence | null> = {};
      const evidence: Record<number, PeriodEvidence | null> = {};
      const failed: number[] = [];
      responses.forEach((response, index) => {
        if (response.status === 'fulfilled') {
          loadedIds.current.add(ids[index]);
          next[ids[index]] = evidence[ids[index]] = response.value;
        }
        else { evidence[ids[index]] = null; failed.push(ids[index]); }
      });
      setResults((current) => ({ ...current, ...next }));
      setLoadingIds([]);
      onEvidence(evidence);
      if (failed.length) setError(`Could not load evidence for ${failed.map((id) => `#${id}`).join(', ')}. Retry loading evidence.`);
    });
    return () => { active = false; };
  }, [selectedKey, revision, onEvidence, busy]);

  const selectedDocuments = selected.map((id) => documents.find((document) => document.id === id));
  const canAnalyze = selected.length > 0 && selected.length <= 50 && selectedDocuments.every(Boolean);
  const intervals = (selected.length <= 50 ? selected : []).map((id) => results[id]).filter((result): result is PeriodEvidence =>
    Boolean(result && result.stale === false && result.status === 'conclusive' && result.candidates.length));
  const overlaps = intervals.flatMap((first, index) => intervals.slice(index + 1).flatMap((second) => {
    const a = first.candidates[0];
    const b = second.candidates[0];
    return a.start_date && a.end_date && b.start_date && b.end_date
      && a.start_date <= b.end_date && b.start_date <= a.end_date ? [{ first, second, a, b }] : [];
  }));
  const sorted = intervals.slice().sort((a, b) => (a.candidates[0].start_date ?? '').localeCompare(b.candidates[0].start_date ?? ''));
  const gaps: { first: PeriodEvidence; second: PeriodEvidence }[] = [];
  let latest: PeriodEvidence | undefined;
  for (const item of sorted) {
    const start = item.candidates[0].start_date;
    const end = item.candidates[0].end_date;
    if (!start || !end) continue;
    const latestEnd = latest?.candidates[0].end_date;
    if (latest && latestEnd) {
      const next = new Date(`${latestEnd}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      if (next.toISOString().slice(0, 10) < start) gaps.push({ first: latest, second: item });
    }
    if (!latestEnd || end > latestEnd) latest = item;
  }
  const label = (id: number) => `${documents.find((document) => document.id === id)?.title ?? 'Document'} (#${id})`;

  if (!showWorkspace) return null;

  async function preview() {
    const requestedKey = selectedKey;
    setBusy(true);
    setError('');
    try {
      const response = await api.post<{ documents: { id: number }[]; truncated: boolean }>(`${base}/preview`, {
        correspondent_id: correspondentId, document_ids: selected,
      });
      if (!mounted.current || currentSelection.current !== requestedKey) return;
      if (response.truncated || response.documents.length !== selected.length
          || selected.some((id) => !response.documents.some((document) => document.id === id))) {
        throw new Error('Some selected documents were not returned. Refresh the series and try again.');
      }
      setPreviewIds([...selected]);
    } catch (reason) {
      if (mounted.current && currentSelection.current === requestedKey) setError(reason instanceof Error ? reason.message : 'Could not preview analysis.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function analyze() {
    if (!previewIds) return;
    const ids = previewIds;
    setBusy(true);
    setError('');
    ids.forEach((id) => loadedIds.current.delete(id));
    onEvidence(Object.fromEntries(ids.map((id) => [id, null])));
    setResults((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(Number(id)))));
    try {
      const response = await api.post<AnalysisResponse>(`${base}/analyze`, {
        correspondent_id: correspondentId, document_ids: ids,
      });
      if (!mounted.current) return;
      if (!Array.isArray(response.results) || !Array.isArray(response.failures)
          || !Array.isArray(response.retry_document_ids) || typeof response.complete !== 'boolean') {
        throw new Error('The server returned an unsupported analysis response.');
      }
      const missing = ids.filter((id) => !response.results.some((item) => item.document_id === id)
        && !response.failures.some((item) => item.document_id === id));
      if (!response.complete || response.failures.length || missing.length) {
        setError(`Analysis incomplete. ${response.failures.map((failure) => `#${failure.document_id}: ${failure.message}`).join(' ')}${missing.length ? ` Missing results: ${missing.map((id) => `#${id}`).join(', ')}.` : ''}${response.retry_document_ids.length ? ` Retry: ${response.retry_document_ids.map((id) => `#${id}`).join(', ')}.` : ''} Saved evidence may predate this attempt.`);
      }
    } catch (reason) {
      if (mounted.current) setError(`${reason instanceof Error ? reason.message : 'Analysis did not complete.'} Some results may have been saved; reload evidence to check.`);
    } finally {
      if (mounted.current) {
        setBusy(false);
        setPreviewIds(null);
        setRevision((value) => value + 1);
      }
    }
  }

  return <section aria-label="Statement period evidence">
    <h3>Statement period evidence</h3>
    <p>Select series documents to load saved evidence or analyze their covered dates. Suggestions and overlaps require review.</p>
    {selected.length > 50 ? <p role="alert">Select at most 50 documents for analysis.</p> : null}
    {selected.length > 0 && !selectedDocuments.every(Boolean) ? <p role="alert">Some selected document details are unavailable. Refresh the series before analysis.</p> : null}
    <Button size="sm" disabled={!canAnalyze || busy} onClick={() => void preview()}>Review documents for analysis</Button>{' '}
    <Button size="sm" disabled={!canAnalyze || busy} onClick={() => {
      setError('');
      selected.forEach((id) => loadedIds.current.delete(id));
      setRevision((value) => value + 1);
    }}>Reload evidence</Button>
    {previewIds ? <div>
      <p>Analyze {previewIds.length} selected document{previewIds.length === 1 ? '' : 's'}: {previewIds.map(label).join(', ')}.</p>
      <Button size="sm" disabled={busy} onClick={() => void analyze()}>{busy ? 'Analyzing…' : 'Analyze covered dates'}</Button>{' '}
      <Button size="sm" disabled={busy} onClick={() => setPreviewIds(null)}>Cancel</Button>
    </div> : null}
    {error ? <p role="alert">{error}</p> : null}
    {loadingIds.length ? <p role="status">Loading saved evidence…</p> : null}
    {selected.map((id) => Object.hasOwn(results, id) ? <details key={id}>
      <summary>{label(id)} · {results[id] ? 'Evidence available' : 'No saved evidence'}</summary>
      {results[id] ? <PeriodEvidenceDetails result={results[id]} /> : null}
    </details> : null)}
    {overlaps.length ? <div>
      <p>Possible covered-date overlaps among loaded evidence; this does not establish a duplicate.</p>
      <ul>{overlaps.map(({ first, second, a, b }) => <li key={`${first.document_id}:${second.document_id}`}>
        {label(first.document_id)} ({a.start_date} – {a.end_date}) and {label(second.document_id)} ({b.start_date} – {b.end_date})
      </li>)}</ul>
    </div> : null}
    {gaps.length ? <div>
      <p>Possible gaps between loaded evidence; other documents may cover these dates.</p>
      <ul>{gaps.map(({ first, second }) => <li key={`${first.document_id}:${second.document_id}`}>
        Between {label(first.document_id)} (ends {first.candidates[0].end_date}) and {label(second.document_id)} (starts {second.candidates[0].start_date})
      </li>)}</ul>
    </div> : null}
  </section>;
}
