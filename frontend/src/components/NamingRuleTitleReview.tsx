import { Undo2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { namingRules, type NamingReview, type NamingRule } from '../lib/namingRules';
import DocumentViewerModal from './DocumentViewerModal';
import { Button } from './ui';
import TitleChoicePicker, { resolvedTitle } from './TitleChoicePicker';
import '../styles/document-coverage.css';

export default function NamingRuleTitleReview({ rule, onClose }: { rule: NamingRule; onClose: () => void }) {
  const [review, setReview] = useState<NamingReview | null>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [drafts, setDrafts] = useState<Record<number, string>>({});
  const [selected, setSelected] = useState<Record<number, boolean>>({});
  const [titleChoices, setTitleChoices] = useState<Record<number, Record<string, string>>>({});
  const [editing, setEditing] = useState<number | null>(null);
  const [preview, setPreview] = useState<{ id: number; title: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const request = useRef(0);
  const reviewRef = useRef<NamingReview | null>(null);
  useEffect(() => () => { request.current += 1; }, []);

  const load = useCallback(async (nextCursor: string | null, preserve = false) => {
    const active = ++request.current;
    setBusy(true);
    setError('');
    try {
      const result = await namingRules.review(rule.id, nextCursor);
      if (request.current !== active) return;
      const previousFindings = reviewRef.current?.findings ?? [];
      const unchanged = (id: number, previewId: string | null | undefined) => preserve && Boolean(previewId)
        && previousFindings.some(item => item.document_id === id && item.preview_id === previewId);
      reviewRef.current = result;
      setCursor(nextCursor);
      setReview(result);
      setTitleChoices(previous => Object.fromEntries(result.findings.filter(item => item.document_id !== null && item.status === 'needs_choice' && unchanged(item.document_id, item.preview_id)).map(item => [item.document_id!, previous[item.document_id!] ?? {}])));
      setDrafts(previous => Object.fromEntries(result.findings.filter(item => item.document_id !== null && (item.status === 'ready' || item.status === 'needs_choice')).map(item => {
        const id = item.document_id!;
        return [id, unchanged(id, item.preview_id) && id in previous ? previous[id] : item.proposed_title ?? ''];
      })));
      setSelected(previous => Object.fromEntries(result.findings.filter(item => item.document_id !== null && (item.status === 'ready' || item.status === 'needs_choice')).map(item => {
        const id = item.document_id!;
        return [id, unchanged(id, item.preview_id) ? Boolean(previous[id]) : !preserve && item.status === 'ready' && result.rule.mode !== 'manual'];
      })));
      setEditing(null);
    } catch (reason) {
      if (request.current === active) setError(reason instanceof Error ? reason.message : 'Title review could not be loaded.');
    } finally { if (request.current === active) setBusy(false); }
  }, [rule.id]);
  useEffect(() => { void load(null); }, [load]);

  const ready = review?.findings.filter(item => item.document_id !== null && item.preview_id && (item.status === 'ready'
    || (item.status === 'needs_choice' && item.title_resolution && resolvedTitle(item.title_resolution, titleChoices[item.document_id] ?? {})))) ?? [];
  const activeRule = review?.rule ?? rule;
  const chosen = ready.filter(item => selected[item.document_id!]);
  const changed = Object.values(titleChoices).some(choices => Object.values(choices).some(Boolean))
    || ready.some(item => Boolean(selected[item.document_id!]) !== (item.status === 'ready' && review?.rule.mode !== 'manual') || (item.status === 'ready' && drafts[item.document_id!] !== item.proposed_title));
  const invalid = chosen.some(item => !drafts[item.document_id!]?.trim() || Array.from(drafts[item.document_id!] ?? '').length > 128);
  const writesBlocked = !!review && !review.writes_enabled && chosen.some(item => drafts[item.document_id!]?.trim() !== item.current_title);

  async function apply() {
    if (!review || !chosen.length || invalid || writesBlocked) return;
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const result = await namingRules.applyReview(review.rule, chosen.map(item => ({
        document_id: item.document_id!, preview_id: item.preview_id!, title: drafts[item.document_id!].trim(),
        ...(item.status === 'needs_choice' ? { title_choices: titleChoices[item.document_id!] } : {}),
      })));
      const succeeded = new Set(result.results.filter(item => item.status === 'succeeded').map(item => item.document_id));
      setSelected(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !succeeded.has(Number(id)))));
      setDrafts(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !succeeded.has(Number(id)))));
      setMessage(`${succeeded.size} reviewed. ${result.results.filter(item => item.status === 'failed').map(item => `Document #${item.document_id}: ${item.message}`).join(' ')}`.trim());
      await load(cursor, true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Title changes could not be applied.');
      setBusy(false);
    }
  }
  async function reopen(documentId: number) {
    setBusy(true);
    setError('');
    try {
      await namingRules.reopenException(rule.id, documentId);
      setMessage(`Document #${documentId} is available for title review again.`);
      await load(cursor, true);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Variation could not be reopened.');
      setBusy(false);
    }
  }

  return <section aria-label={`Review titles for ${rule.name}`} className="series-title-schedule">
    <h3>Review titles for {rule.name}</h3>
    <p>Pattern: <code>{activeRule.convention.template}</code>. {activeRule.mode === 'manual' ? 'Choose documents for a one-time application, including documents in a series.' : 'Series and more specific rules take precedence.'} Review up to 100 documents per page.</p>
    {error && <p role="alert">{error} <Button size="sm" onClick={() => void load(cursor, true)}>Retry</Button></p>}
    {message && <p role="status">{message}</p>}
    {busy && !review && <p>Loading title review...</p>}
    {review && <>
      <p>{review.total} documents in the scanned scope. Only selected titles change. Paperless may rename stored files if its storage path uses the title.</p>
      <div className="series-title-table-scroll"><table className="series-title-table">
        <thead><tr><th scope="col">Select</th><th scope="col">Current title</th><th scope="col">Proposed title</th><th scope="col">Status</th></tr></thead>
        <tbody>{review.findings.map((item, index) => {
          const id = item.document_id;
          const checked = id !== null && !!selected[id] && ready.includes(item);
          const draft = id === null ? '' : drafts[id] ?? item.proposed_title ?? '';
          return <tr key={id ?? `invalid-${index}`} className={item.status === 'ready' && !checked ? 'series-title-unselected' : undefined}>
            <td>{(item.status === 'ready' || item.status === 'needs_choice') && id !== null ? <input type="checkbox" aria-label={`Select document ${id}`} checked={checked} disabled={busy || !ready.includes(item)} onChange={event => { setSelected(current => ({ ...current, [id]: event.target.checked })); setEditing(null); }} /> : null}</td>
            <td>{id !== null ? <button type="button" className="coverage-text-link" onClick={() => setPreview({ id, title: item.current_title })}>{item.current_title || `Document #${id}`}</button> : item.current_title}<small>{id !== null ? `Document #${id}` : 'Unavailable document'}</small></td>
            <td>{item.status === 'needs_choice' && id !== null && item.title_resolution ? <TitleChoicePicker disabled={busy} resolution={item.title_resolution} selected={titleChoices[id] ?? {}} onChange={next => {
              const title = resolvedTitle(item.title_resolution!, next);
              setTitleChoices(current => ({ ...current, [id]: next }));
              setDrafts(current => ({ ...current, [id]: title ?? '' }));
              if (!title) setSelected(current => ({ ...current, [id]: false }));
            }} /> : item.status === 'ready' && id !== null ? <div className="series-title-edit">{editing === id && checked ?
              <input autoFocus aria-label={`Proposed title for document ${id}`} maxLength={128} value={draft} onChange={event => setDrafts(current => ({ ...current, [id]: event.target.value }))} onBlur={() => setEditing(null)} onKeyDown={event => { if (event.key === 'Enter' || event.key === 'Escape') { event.preventDefault(); event.currentTarget.blur(); } }} /> :
              <button type="button" className="series-title-label" disabled={!checked || busy} onClick={() => setEditing(id)} aria-label={`Edit proposed title for document ${id}: ${draft}`}>{draft || 'Enter a title'}</button>}
              {checked && draft !== item.proposed_title && <button type="button" className="series-title-undo" aria-label={`Revert proposed title for document ${id}`} onClick={() => setDrafts(current => ({ ...current, [id]: item.proposed_title ?? '' }))}><Undo2 aria-hidden="true" /></button>}
            </div> : item.proposed_title ?? item.reason ?? '—'}</td>
            <td>{item.status === 'accepted' && id !== null ? <>Accepted variation <Button size="sm" disabled={busy} onClick={() => void reopen(id)}>Reopen</Button></> : item.status === 'ready' || (item.status === 'needs_choice' && ready.includes(item)) ? checked ? 'Ready' : 'Not selected' : item.status.replaceAll('_', ' ')}</td>
          </tr>;
        })}</tbody>
      </table></div>
      <p>{activeRule.mode === 'manual' ? 'Custom titles are applied once; no ongoing assignment or variation is recorded.' : 'To keep a current title, enter it as the proposed title. Custom titles are recorded as accepted variations.'}</p>
      {invalid && <p role="alert">Enter a title of at most 128 characters for each selected document.</p>}
      {writesBlocked && <p role="status">Paperless writes are disabled.{activeRule.mode !== 'manual' && ' You may still accept existing titles.'}</p>}
      <Button variant="primary" disabled={busy || !chosen.length || invalid || writesBlocked} onClick={() => void apply()}>Apply {chosen.length} selected</Button>{' '}
      {changed && <Button disabled={busy} onClick={() => void load(cursor)}>Discard page edits</Button>}{' '}
      <Button disabled={busy || changed || cursor === null} onClick={() => void load(null)}>First page</Button>{' '}
      <Button disabled={busy || changed || !review.next_cursor} onClick={() => void load(review.next_cursor)}>Next page</Button>
      {changed && review.next_cursor && <p>Apply or discard edits before changing pages.</p>}
    </>}
    <p><Button disabled={busy} onClick={onClose}>Close title review</Button></p>
    {preview && <DocumentViewerModal documentId={preview.id} title={preview.title} onClose={() => setPreview(null)} showMonarchDelivery={false} />}
  </section>;
}
