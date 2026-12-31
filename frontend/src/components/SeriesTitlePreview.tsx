import { Undo2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from './ui';
import { endpoints } from '../lib/api';
import type { DocumentExpectation, SeriesTitleFinding as TitleFinding, SeriesTitleReview as TitleReview, SourceDocument } from '../lib/documentSources';
import TitleChoicePicker, { resolvedTitle } from './TitleChoicePicker';

type ApplyResult = {
  results: { document_id: number; status: 'succeeded' | 'failed'; message: string }[];
};

type ApplyStatus = { state: 'queued' | 'updating' | 'succeeded' | 'failed' | 'unknown' | 'not_attempted'; message?: string };
type ApplyRun = { items: TitleFinding[]; titles: Record<number, string>; statuses: Record<number, ApplyStatus> };

const MAX_SELECTIONS = 100;

export default function SeriesTitlePreview({
  schedule, seriesName, documents, memberCount, onPreview, onApplied, onApplyingChange, autoOpen = false,
}: {
  schedule: DocumentExpectation;
  seriesName: string;
  documents: SourceDocument[];
  memberCount: number;
  onPreview: (document: SourceDocument) => void;
  onApplied?: (allSucceeded: boolean) => void;
  onApplyingChange?: (applying: boolean) => void;
  autoOpen?: boolean;
}) {
  const [result, setResult] = useState<TitleReview | null>(null);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [selected, setSelected] = useState<Record<number, boolean>>({});
  const [titleChoices, setTitleChoices] = useState<Record<number, Record<string, string>>>({});
  const [editing, setEditing] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [run, setRun] = useState<ApplyRun | null>(null);
  const [applying, setApplying] = useState(false);
  const request = useRef(0);
  const resultRef = useRef<TitleReview | null>(null);
  const selectAll = useRef<HTMLInputElement>(null);
  useEffect(() => () => { request.current += 1; }, []);
  useEffect(() => {
    const available = result?.findings.filter((item) => (!item.unresolved_violations.length
      || (item.title_resolution && resolvedTitle(item.title_resolution, titleChoices[item.operation.document_id] ?? {})))
      && !['succeeded', 'unknown'].includes(run?.statuses[item.operation.document_id]?.state ?? '')).slice(0, MAX_SELECTIONS) ?? [];
    const count = available.filter((item) => selected[item.operation.document_id]).length;
    if (selectAll.current) selectAll.current.indeterminate = count > 0 && count < available.length;
  }, [result, selected, run, titleChoices]);

  const previewTitles = useCallback(async (preserve = false) => {
    const current = ++request.current;
    setLoading(true);
    setError('');
    try {
      const response = await endpoints.documentSources.previewTitleReview(schedule.id);
      if (request.current !== current) return;
      const previousFindings = resultRef.current?.findings ?? [];
      const unchanged = (item: TitleFinding) => preserve && previousFindings.some(previous =>
        previous.operation.document_id === item.operation.document_id && previous.preview_id === item.preview_id);
      resultRef.current = response;
      setResult(response);
      setTitleChoices(existing => Object.fromEntries(response.findings.filter(unchanged).map(item =>
        [item.operation.document_id, existing[item.operation.document_id] ?? {}])));
      setDrafts((existing) => Object.fromEntries(response.findings.map((item) => {
        const id = item.operation.document_id;
        return [id, unchanged(item) && id in existing ? existing[id] : item.proposed.title];
      })));
      setSelected((existing) => {
        let count = 0;
        return Object.fromEntries(response.findings.map((item) => {
          const id = item.operation.document_id;
          const checked = unchanged(item) ? Boolean(existing[id]) : !preserve && !item.unresolved_violations.length && count < MAX_SELECTIONS;
          if (checked) count += 1;
          return [id, checked];
        }));
      });
    } catch (reason) {
      if (request.current === current) {
        if (!preserve) setResult(null);
        setError(reason instanceof Error ? reason.message : 'Title review could not be loaded.');
      }
    } finally {
      if (request.current === current) setLoading(false);
    }
  }, [schedule.id]);
  useEffect(() => {
    if (autoOpen) void previewTitles();
  }, [autoOpen, previewTitles]);
  const liveIds = new Set(result?.findings.map((item) => item.operation.document_id) ?? []);
  const canSelect = (item: TitleFinding) => liveIds.has(item.operation.document_id)
    && (!item.unresolved_violations.length || Boolean(item.title_resolution && resolvedTitle(item.title_resolution, titleChoices[item.operation.document_id] ?? {})))
    && !['succeeded', 'unknown'].includes(run?.statuses[item.operation.document_id]?.state ?? '');
  const chosen = result?.findings.filter((item) => selected[item.operation.document_id] && canSelect(item)) ?? [];
  const firstAvailable = result?.findings.filter(canSelect).slice(0, MAX_SELECTIONS) ?? [];
  const visibleFindings = result ? [
    ...result.findings,
    ...(run?.items.filter((item) => !result.findings.some((finding) => finding.operation.document_id === item.operation.document_id)) ?? []),
  ] : [];
  const invalid = chosen.some((item) => !drafts[item.operation.document_id]?.trim() || Array.from(drafts[item.operation.document_id]).length > 128);
  const writesBlocked = Boolean(result && !result.writes_enabled && chosen.some((item) =>
    drafts[item.operation.document_id]?.trim() !== item.operation.expected.title));

  const apply = async () => {
    if (!result || !chosen.length || chosen.length > MAX_SELECTIONS || invalid || writesBlocked) return;
    const current = ++request.current;
    const titles = Object.fromEntries(chosen.map((item) => [item.operation.document_id, drafts[item.operation.document_id].trim()]));
    const statuses: Record<number, ApplyStatus> = Object.fromEntries(chosen.map((item) => [item.operation.document_id, { state: 'queued' }]));
    setRun({ items: chosen, titles, statuses: { ...statuses } });
    setApplying(true);
    onApplyingChange?.(true);
    setLoading(true);
    setError('');
    setMessage('');
    let succeeded = 0;
    let failed = 0;
    let stopped = false;
    try {
      for (const [index, item] of chosen.entries()) {
        if (request.current !== current) return;
        const id = item.operation.document_id;
        statuses[id] = { state: 'updating' };
        setRun({ items: chosen, titles, statuses: { ...statuses } });
        try {
          const response = await endpoints.documentSources.applyTitleReview(schedule.id, {
            expectation_updated_at: result.expectation_updated_at,
            membership_revision: result.membership_revision,
            selections: [{ document_id: id, preview_id: item.preview_id, title: titles[id], ...(item.title_resolution ? { title_choices: titleChoices[id] } : {}) }],
          }) as ApplyResult;
          if (request.current !== current) return;
          const outcome = response.results.find((entry) => entry.document_id === id);
          if (!outcome) throw new Error('The server did not return a result for this document.');
          statuses[id] = { state: outcome.status, message: outcome.message };
          if (outcome.status === 'succeeded') succeeded += 1;
          else failed += 1;
        } catch (reason) {
          if (request.current !== current) return;
          statuses[id] = { state: 'unknown', message: reason instanceof Error ? reason.message : 'The request did not complete.' };
          for (const remaining of chosen.slice(index + 1)) statuses[remaining.operation.document_id] = { state: 'not_attempted' };
          stopped = true;
        }
        setRun({ items: chosen, titles, statuses: { ...statuses } });
        if (stopped) break;
      }
      setSelected((existing) => Object.fromEntries(Object.entries(existing).filter(([id]) => statuses[Number(id)]?.state !== 'succeeded')));
      setMessage(stopped
        ? `Stopped after ${succeeded + failed} of ${chosen.length} confirmed results. Check the unknown outcome and refresh before retrying.`
        : `Finished: ${succeeded} succeeded${failed ? `, ${failed} failed` : ''}.`);
      await previewTitles(true);
      if (succeeded) onApplied?.(!stopped && failed === 0);
    } finally {
      setApplying(false);
      onApplyingChange?.(false);
      setLoading(false);
    }
  };
  const reopen = async (id: number) => {
    setLoading(true);
    setError('');
    try {
      await endpoints.documentSources.reopenTitleException(schedule.id, id);
      setMessage(`Document #${id} is available for title review again.`);
      await previewTitles(true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'The variation could not be reopened.');
      setLoading(false);
    }
  };
  const currentTitle = (item: TitleFinding) => {
    const document = documents.find((candidate) => candidate.id === item.operation.document_id);
    const title = item.operation.expected.title;
    return <>{document ? <button type="button" className="coverage-text-link" aria-label={`Preview ${title}`} onClick={() => onPreview({ ...document, title })}>{title}</button> : title}<small>Document #{item.operation.document_id}</small></>;
  };

  return (
    <div className="series-title-schedule">
      <h3>{seriesName}</h3>
      <p>Pattern: <code>{schedule.title_convention?.template}</code></p>
      {schedule.title_convention?.example ? <p>Example: {schedule.title_convention.example}</p> : null}
      <Button disabled={loading} onClick={() => { setMessage(''); setRun(null); void previewTitles(); }}>{applying ? 'Applying title review…' : loading ? 'Loading title review…' : autoOpen ? 'Refresh title review' : 'Review title differences'}</Button>
      {error ? <p role="alert">{error}</p> : null}
      {applying && run ? <div>
        <p role="status">Applying title review: {Object.values(run.statuses).filter((status) => status.state === 'succeeded' || status.state === 'failed').length} of {run.items.length} confirmed. Keep this review open until it finishes.</p>
        <progress aria-label="Title review progress" value={Object.values(run.statuses).filter((status) => status.state === 'succeeded' || status.state === 'failed').length} max={run.items.length} />
      </div> : null}
      {message ? <p role="status">{message}</p> : null}
      {result ? (
        <div>
          <p>Review {result.matched_document_count} available series documents. Only selected titles change; periods must be confirmed. Paperless may rename stored files if its storage path uses the title.</p>
          {result.matched_document_count < memberCount ? <p role="status">Only {result.matched_document_count} of {memberCount} series documents were available for this preview. Check Paperless and the correspondent before relying on these results.</p> : null}
          {visibleFindings.length ? (
            <><label><input ref={selectAll} type="checkbox" disabled={loading || !firstAvailable.length} checked={firstAvailable.length > 0 && firstAvailable.every((item) => selected[item.operation.document_id])} onChange={(event) => {
              const checked = event.target.checked;
              let count = 0;
              setSelected(Object.fromEntries(result.findings.map((item) => {
                const next = checked && canSelect(item) && count < MAX_SELECTIONS;
                if (next) count += 1;
                return [item.operation.document_id, next];
              })));
              setEditing(null);
            }} /> Select first 100 available changes</label>
            <div className="series-title-table-scroll">
              <table className="series-title-table">
                <thead><tr><th scope="col">Select</th><th scope="col">Current title</th><th scope="col">Proposed title</th><th scope="col">Status</th></tr></thead>
                <tbody>{visibleFindings.map((item) => {
                  const id = item.operation.document_id;
                  const unresolved = item.unresolved_violations.length > 0;
                  const status = run?.statuses[id];
                  const checked = Boolean(selected[id]) && canSelect(item);
                  const draft = drafts[id] ?? run?.titles[id] ?? item.proposed.title;
                  return <tr key={id} className={!checked && !unresolved ? 'series-title-unselected' : undefined}>
                    <td><input type="checkbox" aria-label={`Select document ${id}`} checked={checked} disabled={loading || !canSelect(item)} onChange={(event) => { setSelected((current) => ({ ...current, [id]: event.target.checked })); setEditing(null); }} /></td>
                    <td>{currentTitle(item)}</td>
                    <td>{item.title_resolution ? <TitleChoicePicker disabled={loading} resolution={item.title_resolution} selected={titleChoices[id] ?? {}} onChange={next => {
                      const title = resolvedTitle(item.title_resolution!, next);
                      setTitleChoices(current => ({ ...current, [id]: next }));
                      setDrafts(current => ({ ...current, [id]: title ?? '' }));
                      if (!title) setSelected(current => ({ ...current, [id]: false }));
                    }} /> : unresolved ? (item.missing_title_fields.length ? `Missing: ${item.missing_title_fields.join(', ')}` : 'Suggested title exceeds the maximum length.') :
                      <div className="series-title-edit">{editing === id && checked ?
                        <input autoFocus aria-label={`Proposed title for document ${id}`} maxLength={128} value={draft} onChange={(event) => setDrafts((current) => ({ ...current, [id]: event.target.value }))} onBlur={() => setEditing(null)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); event.currentTarget.blur(); } }} /> :
                        <button type="button" className="series-title-label" disabled={!checked || loading} aria-label={`Edit proposed title for document ${id}: ${draft}`} onClick={() => setEditing(id)}>{draft || 'Enter a title'}</button>}
                        {checked && draft !== item.proposed.title ? <button type="button" className="series-title-undo" aria-label={`Revert proposed title for document ${id}`} onClick={() => setDrafts((current) => ({ ...current, [id]: item.proposed.title }))}><Undo2 aria-hidden="true" /></button> : null}
                      </div>}</td>
                    <td>{status?.state === 'queued' ? 'Waiting' : status?.state === 'updating' ? 'Updating…' : status?.state === 'succeeded' ? 'Done' : status?.state === 'failed' ? `Failed: ${status.message}` : status?.state === 'unknown' ? `Outcome unknown: ${status.message}` : status?.state === 'not_attempted' ? 'Not attempted' : unresolved && !canSelect(item) ? 'Needs review' : !checked ? 'Not selected — no change' : item.title_resolution || draft === item.proposed.title ? 'Ready' : 'Edited'}</td>
                  </tr>;
                })}</tbody>
              </table>
            </div></>
          ) : result.matched_document_count ? <p>No title changes require review in the available documents.</p> : <p>No series documents were available to evaluate.</p>}
          {result.findings.length ? <><p>To keep an existing title, enter it as the proposed title. Custom titles are recorded as accepted variations.</p>
            {writesBlocked ? <p role="status">Paperless writes are disabled. You may still accept an existing title.</p> : null}
            {chosen.length > MAX_SELECTIONS ? <p role="alert">Select at most 100 documents per review. Apply these in smaller groups.</p> : null}
            {invalid ? <p role="alert">Enter a title of at most 128 characters for each selected document.</p> : null}
            <Button variant="primary" disabled={loading || !chosen.length || chosen.length > MAX_SELECTIONS || invalid || writesBlocked} onClick={() => void apply()}>Apply {chosen.length} selected</Button>
          </> : null}
          {result.accepted_exceptions.length ? <div><h4>Accepted variations</h4><ul>{result.accepted_exceptions.map((item) => <li key={item.operation.document_id}>{currentTitle(item)} <Button disabled={loading} onClick={() => void reopen(item.operation.document_id)}>Reopen</Button></li>)}</ul></div> : null}
        </div>
      ) : null}
    </div>
  );
}
