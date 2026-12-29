import { useState } from 'react';
import { endpoints } from '../../lib/api';
import type { RecognitionReview } from '../../lib/documentSources';
import { Button } from '../ui';

export interface ComparisonPeriod {
  occurrenceId: string;
  key: string;
  primaryId: number | null;
  /** Documents already assigned to this period. */
  documentIds: number[];
  /** Series members; only these can be newly assigned. */
  memberIds: number[];
}

const sorted = (ids: number[]) => [...new Set(ids)].sort((a, b) => a - b);

export default function PrimaryChoice({ period, candidates, currentId, onSaved }: {
  period: ComparisonPeriod;
  candidates: number[];
  currentId: number;
  onSaved?: () => void;
}) {
  const keep = candidates.filter((id) => period.memberIds.includes(id) || period.documentIds.includes(id));
  const [choice, setChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [conflicts, setConflicts] = useState<{ id: number; review: RecognitionReview }[]>([]);
  const [overrides, setOverrides] = useState<number[]>([]);
  // A saved or chosen primary can be deleted while the comparison is open.
  const available = (id: number | null) => (id !== null && keep.includes(id) ? id : null);
  const fallback = available(period.primaryId) ?? available(currentId) ?? keep[0] ?? null;
  const primary = available(choice) ?? fallback;

  const save = async () => {
    if (primary === null) return;
    setError('');
    setMessage('');
    const toAssign = keep.filter((id) => !period.documentIds.includes(id));
    if (!toAssign.length && primary === period.primaryId) {
      setMessage(`Already saved: #${primary} is primary and nothing needs assigning.`);
      return;
    }
    setBusy(true);
    const done: number[] = [];
    try {
      const ids = sorted([...toAssign, primary]);
      const reviews: Record<number, RecognitionReview> = {};
      for (const id of ids) reviews[id] = await endpoints.coverage.recognitionWithDocumentDate(period.occurrenceId, id);
      const conflicting = ids.filter((id) => reviews[id].conflicts.length).map((id) => ({ id, review: reviews[id] }));
      setConflicts(conflicting);
      if (conflicting.some((item) => !overrides.includes(item.id))) return;
      // Assign the primary first so later calls can keep it in place.
      const order = !toAssign.length ? [primary]
        : toAssign.includes(primary) ? [primary, ...toAssign.filter((id) => id !== primary)] : toAssign;
      let expectedPrimary = period.primaryId;
      let expectedIds = sorted(period.documentIds);
      for (const id of order) {
        const involved = sorted([id, primary]);
        const response = await endpoints.coverage.confirmPeriod(
          period.occurrenceId, id, primary, expectedPrimary, expectedIds,
          Object.fromEntries(involved.map((item) => [item, reviews[item]])),
          Object.fromEntries(involved.map((item) => [item, reviews[item].conflicts])),
        );
        done.push(id);
        expectedPrimary = response.fulfilled_document_id ?? primary;
        expectedIds = sorted([...expectedIds, id, primary]);
      }
      setConflicts([]);
      setMessage(`Saved. #${primary} is primary for ${period.key}; ${expectedIds.length} ${expectedIds.length === 1 ? 'document is' : 'documents are'} assigned.`);
      onSaved?.();
    } catch (reason) {
      const text = reason instanceof Error ? reason.message : 'The period could not be saved.';
      setError(done.length ? `Saved ${done.map((id) => `#${id}`).join(', ')}, then stopped: ${text}` : text);
      if (done.length) onSaved?.();
    } finally {
      setBusy(false);
    }
  };

  return <footer className="document-comparison-primary">
    <fieldset disabled={busy}>
      <legend>Primary for {period.key}:</legend>
      {candidates.map((id) => <label key={id} className="document-comparison-choice">
        <input type="radio" name="comparison-primary" checked={primary === id} disabled={!keep.includes(id)}
          onChange={() => { setChoice(id); setMessage(''); }} />
        #{id}{id === currentId ? ' (current)' : ''}{keep.includes(id) ? '' : ' — not a series member, can’t be assigned'}
      </label>)}
    </fieldset>
    <span className="text-muted">Does not decide whether they are duplicates.</span>
    <Button size="sm" variant="primary" disabled={busy || primary === null} onClick={() => void save()}>
      {busy ? 'Saving…' : keep.length > 2 ? `Keep all ${keep.length}` : keep.length === 2 ? 'Keep both' : 'Set primary'}
    </Button>
    {conflicts.map(({ id, review }) => <label key={id} className="document-comparison-choice document-comparison-conflict">
      <input type="checkbox" checked={overrides.includes(id)}
        onChange={(event) => setOverrides((current) => event.target.checked ? [...current, id] : current.filter((item) => item !== id))} />
      Override these conflicts for document #{id}: {review.conflicts.map((item) =>
        `${item.code === 'required_tags' ? 'required tags' : 'document type'} expected ${[item.expected].flat().join(', ')}, found ${[item.actual].flat().join(', ') || 'none'}`).join('; ')}
    </label>)}
    {message ? <p role="status">{message}</p> : null}
    {error ? <p role="alert">{error}</p> : null}
  </footer>;
}
