import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, ApiError, endpoints } from '../lib/api';
import type { DocumentSeries, SourceDocument } from '../lib/documentSources';
import { useSeriesReview } from './document-workspace/seriesReview';
import { SourceDocumentList } from './SourceDocumentEvidence';
import { Button } from './ui';

type Exclusion = { document_id: number; origin: 'source' | 'legacy'; updated_at: string };
type Filter = 'all' | 'review' | 'excluded';
type ExclusionRules = {
  rules: { id: string; example_title: string; created_at: string }[];
  suggestions: { document_id: number; rule_id: string; example_title: string }[];
  dismissed: { document_id: number; rule_id: string; example_title: string }[];
  missing_added: boolean;
};

function SuggestedSeriesReview({ document, documents, series, onPreview, onChanged, busy, setBusy, onFailure }: {
  document: SourceDocument;
  documents: SourceDocument[];
  series: DocumentSeries[];
  onPreview: (document: SourceDocument) => void;
  onChanged: (saved: boolean, documentIds?: number[], seriesId?: string, titleMessage?: string) => void;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onFailure: (message: string) => void;
}) {
  const review = useSeriesReview(document.id, true);

  async function decide(seriesId: string, fingerprint: string, confirm: boolean) {
    if (busy) return;
    setBusy(true);
    try {
      if (confirm) {
        const updated = await endpoints.documentSources.confirmSeriesSuggestion(document.id, seriesId, fingerprint);
        onChanged(true, [document.id], seriesId, updated?.title_addition?.message ?? 'Titles were not changed.');
      } else {
        await endpoints.documentSources.dismissSeriesSuggestion(document.id, seriesId, fingerprint);
        review.refresh();
      }
    } catch (reason) {
      onFailure(`The decision could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Refresh the correspondent before trying again.`);
    } finally { setBusy(false); }
  }

  return <section className="unassigned-suggestions" aria-label={`Series suggestions for ${document.title}`}>
    <h4>Possible series for {document.title}</h4>
    <p>Review the evidence before confirming membership. Membership does not confirm a coverage period.</p>
    {busy ? <p role="status">Saving decision…</p> : null}
    {review.status === 'loading' ? <p role="status">Checking series suggestions…</p> : null}
    {review.status === 'unavailable' ? <p role="alert">Series suggestions unavailable: {review.error} <Button onClick={review.refresh}>Retry suggestions</Button></p> : null}
    {review.result?.limited ? <p role="status">The check was limited; other matches may exist.</p> : null}
    {review.status === 'ready' && review.result && !review.result.candidates.length && !review.result.limited ? <p>No series suggestion identified for this document.</p> : null}
    {review.result?.candidates.map((candidate) => {
      const match = series.find((item) => item.id === candidate.series_id);
      const evidence = documents.find((item) => item.id === candidate.evidence_document.id)
        ?? { ...candidate.evidence_document, tags: [] };
      return <div className="unassigned-suggestion" key={candidate.series_id}>
        <h5>{match?.name ?? 'Series unavailable'}</h5>
        <p>{candidate.reasons.join(' · ')}</p>
        {candidate.possible_overlap ? <p>These documents share an invoice number and may be duplicates.</p> : null}
        <SourceDocumentList documents={[evidence]} onPreview={onPreview} getStatus={() => 'Compared evidence'} />
        {!match ? <p>Refresh the correspondent to review this series.</p> : null}
        <div className="unassigned-actions">
          <Button disabled={busy || !match} onClick={() => void decide(candidate.series_id, candidate.fingerprint, true)}>Confirm membership</Button>
          <Button disabled={busy || !match} onClick={() => void decide(candidate.series_id, candidate.fingerprint, false)}>Dismiss suggestion</Button>
        </div>
      </div>;
    })}
  </section>;
}

export default function UnassignedDocuments({ correspondentId, documents, series, onPreview, onChanged }: {
  correspondentId: number;
  documents: SourceDocument[];
  series: DocumentSeries[];
  onPreview: (document: SourceDocument) => void;
  onChanged: (saved: boolean, documentIds?: number[], seriesId?: string, titleMessage?: string) => void;
}) {
  const [exclusions, setExclusions] = useState<Exclusion[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [refreshRequired, setRefreshRequired] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<number[]>([]);
  const [target, setTarget] = useState('');
  const [filter, setFilter] = useState<Filter>('review');
  const [reviewedId, setReviewedId] = useState<number | null>(null);
  const [revision, setRevision] = useState(0);
  const [createRule, setCreateRule] = useState(false);
  const [rules, setRules] = useState<ExclusionRules | null>(null);
  const [rulesError, setRulesError] = useState('');
  const base = `/api/sources/${correspondentId}/series-analysis/document-exclusions`;
  const rulesBase = `/api/sources/${correspondentId}/series-analysis/exclusion-rules`;
  const assigned = useMemo(() => new Set(series.flatMap((item) => item.document_ids)), [series]);
  const excludedIds = useMemo(() => new Set(exclusions?.map((item) => item.document_id) ?? []), [exclusions]);
  const unassigned = documents.filter((document) => !assigned.has(document.id));
  const visible = unassigned.filter((document) => filter === 'all' || (filter === 'excluded'
    ? excludedIds.has(document.id) : !excludedIds.has(document.id)));
  const reviewedDocument = unassigned.find((document) => document.id === reviewedId);

  const load = useCallback(async () => api.get<Exclusion[]>(base), [base]);
  useEffect(() => {
    let active = true;
    setExclusions(null);
    setError(null);
    void load().then((items) => { if (active) setExclusions(items); })
      .catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Decisions could not be loaded.'); });
    return () => { active = false; };
  }, [load, revision]);

  useEffect(() => {
    let active = true;
    setRules(null);
    setRulesError('');
    void api.get<ExclusionRules>(rulesBase).then((value) => { if (active) setRules(value); })
      .catch((reason: unknown) => { if (active) setRulesError(reason instanceof Error ? reason.message : 'Rules could not be loaded.'); });
    return () => { active = false; };
  }, [rulesBase, revision]);

  async function markNotRecurring() {
    if (!selected.length || selected.length > 500 || busy || !exclusions) return;
    setBusy(true); setError(null); setMessage(null);
    try {
      await api.post(base, { document_ids: selected, ...(createRule && selected.length === 1 ? { create_rule: true } : {}) });
      setSelected([]);
      setCreateRule(false);
      setMessage('Selected documents marked not recurring for evidence-based analysis.');
      setRevision((value) => value + 1);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 422) {
        setError(`${reason.message} No decision was saved. You can uncheck the rule option and try again.`);
        return;
      }
      setError(`Decision outcome could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload decisions before trying again.`);
      setSelected([]);
      setExclusions(null);
    } finally { setBusy(false); }
  }

  async function deleteRule(id: string) {
    if (busy) return;
    setBusy(true); setRulesError('');
    try {
      await api.delete(`${rulesBase}/${encodeURIComponent(id)}`);
      setRevision((value) => value + 1);
    } catch (reason) {
      setRules(null);
      setRulesError(`Rule removal could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload rules before trying again.`);
    } finally { setBusy(false); }
  }

  async function changeSuggestion(ruleId: string, documentId: number, restore: boolean) {
    if (busy) return;
    setBusy(true); setRulesError('');
    const path = `${rulesBase}/${encodeURIComponent(ruleId)}/dismiss/${documentId}`;
    try {
      if (restore) await api.delete(path);
      else await api.post(path);
      setRevision((value) => value + 1);
    } catch (reason) {
      setRules(null);
      setRulesError(`Suggestion decision could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload rules before trying again.`);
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
      const updated = await endpoints.documentSources.addSeriesMembers(target, selected);
      setSelected([]);
      onChanged(true, selected, target, updated?.title_addition?.message ?? 'Titles were not changed.');
    } catch (reason) {
      setError(`Assignment outcome could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Refresh the correspondent before trying again.`);
      setExclusions(null);
      setRefreshRequired(true);
    } finally { setBusy(false); }
  }

  function changeFilter(next: Filter) { setFilter(next); setSelected([]); setReviewedId(null); setCreateRule(false); }

  return <section className="unassigned-review" aria-label="Documents not assigned to a series">
    <h3>Documents not assigned to a series</h3>
    <p>Review and assign documents, or mark individual documents not recurring. These decisions do not change schedules or confirm coverage.</p>
    {error ? <p role="alert">{error} <Button disabled={busy} onClick={() => refreshRequired ? onChanged(false) : setRevision((value) => value + 1)}>{refreshRequired ? 'Refresh correspondent' : 'Retry decisions'}</Button></p> : null}
    {message ? <p role="status">{message}</p> : null}
    {!exclusions && !error ? <p role="status">Loading saved decisions…</p> : null}
    {exclusions ? <>
      <div className="unassigned-filters" role="group" aria-label="Unassigned document filter">
        {([['review', 'Unassigned'], ['excluded', 'Marked not recurring'], ['all', 'All']] as const).map(([value, label]) =>
          <button type="button" key={value} disabled={busy} aria-pressed={filter === value} onClick={() => changeFilter(value)}>{label}</button>)}
      </div>
      {visible.length ? <SourceDocumentList documents={visible} selected={selected} disabled={busy}
        onToggle={(id) => { setReviewedId(null); setCreateRule(false); setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]); }}
        onPreview={onPreview} getStatus={(document) => {
          if (excludedIds.has(document.id)) return 'Marked not recurring';
          const suggestion = rules?.suggestions.find((item) => item.document_id === document.id);
          return suggestion ? `Suggested not recurring: same document type and title pattern as ${suggestion.example_title}. Review before deciding.` : undefined;
        }} /> : <p>No documents in this filter.</p>}
      <div className="unassigned-actions">
        <label>Assign selected to <select value={target} onChange={(event) => setTarget(event.target.value)} disabled={busy}>
          <option value="">Choose a series</option>{series.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
        </select></label>
        <Button disabled={busy || !target || !selected.length} onClick={() => void assign()}>Assign selected</Button>
        <Button disabled={busy || !selected.length || selected.length > 500} onClick={() => void markNotRecurring()}>Mark selected not recurring</Button>
        <Button disabled={busy || selected.length !== 1 || !series.length} onClick={() => setReviewedId(selected[0])}>Check possible series</Button>
      </div>
      <label><input type="checkbox" checked={createRule} disabled={busy || selected.length !== 1}
        onChange={(event) => setCreateRule(event.target.checked)} /> Suggest not recurring for future documents with the same document type and title pattern</label>
      <p>Suggestions are not decisions. A rule needs a document title and type; review each future match before marking it not recurring.</p>
      {rulesError ? <p role="alert">Not-recurring rules unavailable: {rulesError} <Button disabled={busy} onClick={() => setRevision((value) => value + 1)}>Reload rules</Button></p> : null}
      {rules?.missing_added ? <p>Some documents lack an arrival date and could not be checked against these rules.</p> : null}
      {rules?.suggestions.filter((item) => unassigned.some((document) => document.id === item.document_id) && !excludedIds.has(item.document_id)).map((item) => <div className="unassigned-restore" key={`${item.rule_id}:${item.document_id}`}>
        <span>Suggested not recurring: {documents.find((document) => document.id === item.document_id)?.title} · similar to {item.example_title}</span>
        <Button disabled={busy} onClick={() => void changeSuggestion(item.rule_id, item.document_id, false)}>Dismiss suggestion</Button>
      </div>)}
      {rules?.rules.length ? <details><summary>Manage not-recurring rules ({rules.rules.length})</summary>
        <p>Removing a rule does not undo decisions already made on documents.</p>
        {rules.rules.map((rule) => <div className="unassigned-restore" key={rule.id}><span>Example: {rule.example_title}</span>
          <Button disabled={busy} onClick={() => void deleteRule(rule.id)}>Remove rule</Button></div>)}
        {rules.dismissed?.map((item) => <div className="unassigned-restore" key={`${item.rule_id}:${item.document_id}`}>
          <span>Dismissed for {documents.find((document) => document.id === item.document_id)?.title ?? `document #${item.document_id}`} · example {item.example_title}</span>
          <Button disabled={busy} onClick={() => void changeSuggestion(item.rule_id, item.document_id, true)}>Restore suggestion</Button>
        </div>)}
      </details> : null}
      {reviewedDocument && selected.length === 1 && selected[0] === reviewedId ? <SuggestedSeriesReview key={reviewedId}
        document={reviewedDocument} documents={documents} series={series} onPreview={onPreview} onChanged={onChanged}
        busy={busy} setBusy={setBusy} onFailure={(text) => { setError(text); setExclusions(null); setRefreshRequired(true); }} /> : null}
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
