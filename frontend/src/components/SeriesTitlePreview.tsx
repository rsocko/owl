import { Undo2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { Button } from './ui';
import { endpoints } from '../lib/api';
import type { DocumentExpectation, SourceDocument } from '../lib/documentSources';

type TitleFinding = {
  preview_id: string;
  operation: { document_id: number; expected: { title: string } };
  proposed: { title: string };
  violations: string[];
  unresolved_violations: string[];
  missing_title_fields: string[];
};

type TitleReview = {
  matched_document_count: number;
  findings: TitleFinding[];
  accepted_exceptions: TitleFinding[];
  expectation_updated_at: string;
  membership_revision: number;
  writes_enabled: boolean;
};

type ApplyResult = {
  results: { document_id: number; status: 'succeeded' | 'failed'; message: string }[];
};

const MAX_SELECTIONS = 100;

export default function SeriesTitlePreview({
  schedule, seriesName, documents, memberCount, onPreview, onApplied, autoOpen = false,
}: {
  schedule: DocumentExpectation;
  seriesName: string;
  documents: SourceDocument[];
  memberCount: number;
  onPreview: (document: SourceDocument) => void;
  onApplied?: () => void;
  autoOpen?: boolean;
}) {
  const [result, setResult] = useState<TitleReview | null>(null);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [selected, setSelected] = useState<Record<number, boolean>>({});
  const [editing, setEditing] = useState<number | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const request = useRef(0);
  const selectAll = useRef<HTMLInputElement>(null);
  useEffect(() => () => { request.current += 1; }, []);
  useEffect(() => {
    const available = result?.findings.filter((item) => !item.unresolved_violations.length).slice(0, MAX_SELECTIONS) ?? [];
    const count = available.filter((item) => selected[item.operation.document_id]).length;
    if (selectAll.current) selectAll.current.indeterminate = count > 0 && count < available.length;
  }, [result, selected]);

  const previewTitles = useCallback(async (preserve = false) => {
    const current = ++request.current;
    setLoading(true);
    setError('');
    try {
      const response = await endpoints.documentSources.previewTitleReview(schedule.id) as TitleReview;
      if (request.current !== current) return;
      setResult(response);
      setDrafts((existing) => Object.fromEntries(response.findings.map((item) => {
        const id = item.operation.document_id;
        return [id, preserve && id in existing ? existing[id] : item.proposed.title];
      })));
      setSelected((existing) => {
        let count = 0;
        return Object.fromEntries(response.findings.map((item) => {
          const id = item.operation.document_id;
          const checked = !item.unresolved_violations.length
            && (preserve ? Boolean(existing[id]) : count < MAX_SELECTIONS);
          if (checked) count += 1;
          return [id, checked];
        }));
      });
    } catch (reason) {
      if (request.current === current) {
        setResult(null);
        setError(reason instanceof Error ? reason.message : 'Title review could not be loaded.');
      }
    } finally {
      if (request.current === current) setLoading(false);
    }
  }, [schedule.id]);
  useEffect(() => {
    if (autoOpen) void previewTitles();
  }, [autoOpen, previewTitles]);
  const chosen = result?.findings.filter((item) => selected[item.operation.document_id] && !item.unresolved_violations.length) ?? [];
  const firstAvailable = result?.findings.filter((item) => !item.unresolved_violations.length).slice(0, MAX_SELECTIONS) ?? [];
  const invalid = chosen.some((item) => !drafts[item.operation.document_id]?.trim() || Array.from(drafts[item.operation.document_id]).length > 128);
  const writesBlocked = Boolean(result && !result.writes_enabled && chosen.some((item) =>
    drafts[item.operation.document_id]?.trim() !== item.operation.expected.title));

  const apply = async () => {
    if (!result || !chosen.length || chosen.length > MAX_SELECTIONS || invalid || writesBlocked) return;
    setLoading(true);
    setError('');
    setMessage('');
    try {
      const response = await endpoints.documentSources.applyTitleReview(schedule.id, {
        expectation_updated_at: result.expectation_updated_at,
        membership_revision: result.membership_revision,
        selections: chosen.map((item) => ({
          document_id: item.operation.document_id, preview_id: item.preview_id,
          title: drafts[item.operation.document_id].trim(),
        })),
      }) as ApplyResult;
      const succeeded = response.results.filter((item) => item.status === 'succeeded');
      const failed = response.results.filter((item) => item.status === 'failed');
      setDrafts((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !succeeded.some((item) => item.document_id === Number(id)))));
      setSelected((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !succeeded.some((item) => item.document_id === Number(id)))));
      setMessage(`${succeeded.length} reviewed. ${failed.map((item) => `Document #${item.document_id}: ${item.message}`).join(' ')}`.trim());
      await previewTitles(true);
      if (succeeded.length) onApplied?.();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Title changes could not be applied.');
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
      <Button disabled={loading} onClick={() => { setMessage(''); void previewTitles(); }}>{loading ? 'Loading title review…' : autoOpen ? 'Refresh title review' : 'Review title differences'}</Button>
      {error ? <p role="alert">{error}</p> : null}
      {message ? <p role="status">{message}</p> : null}
      {result ? (
        <div>
          <p>Review {result.matched_document_count} available series documents. Only selected titles change; periods must be confirmed. Paperless may rename stored files if its storage path uses the title.</p>
          {result.matched_document_count < memberCount ? <p role="status">Only {result.matched_document_count} of {memberCount} series documents were available for this preview. Check Paperless and the correspondent before relying on these results.</p> : null}
          {result.findings.length ? (
            <><label><input ref={selectAll} type="checkbox" disabled={loading || !firstAvailable.length} checked={firstAvailable.length > 0 && firstAvailable.every((item) => selected[item.operation.document_id])} onChange={(event) => {
              const checked = event.target.checked;
              let count = 0;
              setSelected(Object.fromEntries(result.findings.map((item) => {
                const next = checked && !item.unresolved_violations.length && count < MAX_SELECTIONS;
                if (next) count += 1;
                return [item.operation.document_id, next];
              })));
              setEditing(null);
            }} /> Select first 100 available changes</label>
            <div className="series-title-table-scroll">
              <table className="series-title-table">
                <thead><tr><th scope="col">Select</th><th scope="col">Current title</th><th scope="col">Proposed title</th><th scope="col">Status</th></tr></thead>
                <tbody>{result.findings.map((item) => {
                  const id = item.operation.document_id;
                  const unresolved = item.unresolved_violations.length > 0;
                  const checked = Boolean(selected[id]);
                  const draft = drafts[id] ?? item.proposed.title;
                  return <tr key={id} className={!checked && !unresolved ? 'series-title-unselected' : undefined}>
                    <td><input type="checkbox" aria-label={`Select document ${id}`} checked={checked} disabled={loading || unresolved} onChange={(event) => { setSelected((current) => ({ ...current, [id]: event.target.checked })); setEditing(null); }} /></td>
                    <td>{currentTitle(item)}</td>
                    <td>{unresolved ? (item.missing_title_fields.length ? `Missing: ${item.missing_title_fields.join(', ')}` : 'Suggested title exceeds the maximum length.') :
                      <div className="series-title-edit">{editing === id && checked ?
                        <input autoFocus aria-label={`Proposed title for document ${id}`} maxLength={128} value={draft} onChange={(event) => setDrafts((current) => ({ ...current, [id]: event.target.value }))} onBlur={() => setEditing(null)} onKeyDown={(event) => { if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); event.currentTarget.blur(); } }} /> :
                        <button type="button" className="series-title-label" disabled={!checked || loading} aria-label={`Edit proposed title for document ${id}: ${draft}`} onClick={() => setEditing(id)}>{draft || 'Enter a title'}</button>}
                        {checked && draft !== item.proposed.title ? <button type="button" className="series-title-undo" aria-label={`Revert proposed title for document ${id}`} onClick={() => setDrafts((current) => ({ ...current, [id]: item.proposed.title }))}><Undo2 aria-hidden="true" /></button> : null}
                      </div>}</td>
                    <td>{unresolved ? 'Needs review' : !checked ? 'Not selected — no change' : draft === item.proposed.title ? 'Ready' : 'Edited'}</td>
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
