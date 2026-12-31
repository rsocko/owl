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

/** Held by the dialog so the choice survives switching which documents are compared. */
export function usePrimaryChoice(period: ComparisonPeriod | undefined, candidates: number[], currentId: number, onSaved?: () => void) {
  const keep = period ? candidates.filter((id) => period.memberIds.includes(id) || period.documentIds.includes(id)) : [];
  const [choice, setChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const [conflicts, setConflicts] = useState<{ id: number; review: RecognitionReview }[]>([]);
  const [overrides, setOverrides] = useState<number[]>([]);
  // A saved or chosen primary can be deleted while the comparison is open.
  const available = (id: number | null) => (id !== null && keep.includes(id) ? id : null);
  const fallback = available(period?.primaryId ?? null) ?? available(currentId) ?? keep[0] ?? null;
  const primary = available(choice) ?? fallback;

  const save = async () => {
    if (!period || primary === null) return;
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

  return {
    periodKey: period?.key, candidates, currentId, keep, primary, busy, message, error, conflicts, overrides, save,
    choose: (id: number) => { setChoice(id); setMessage(''); },
    override: (id: number, on: boolean) =>
      setOverrides((current) => on ? [...current, id] : current.filter((item) => item !== id)),
  };
}

/** The period's primary document, as a row of the comparison table. */
export default function PrimaryRows({ choice, ids }: {
  choice: ReturnType<typeof usePrimaryChoice>;
  ids: [number, number];
}) {
  const { periodKey, candidates, currentId, keep, primary, busy, message, error, conflicts, overrides } = choice;
  const radio = (id: number) => <label key={id} className="document-comparison-choice">
    <input type="radio" name="comparison-primary" checked={primary === id} disabled={busy || !keep.includes(id)}
      onChange={() => choice.choose(id)} />
    #{id}{id === currentId ? ' (current)' : ''}{keep.includes(id) ? '' : ' — not a series member, can’t be assigned'}
  </label>;
  const others = candidates.filter((id) => !ids.includes(id));
  return <>
    <tr className="document-comparison-linkrow">
      <th scope="row">Primary for {periodKey}</th>
      {ids.map((id) => <td key={id}>{candidates.includes(id) ? radio(id) : null}</td>)}
      <td><Button size="sm" variant="primary" disabled={busy || primary === null} onClick={() => void choice.save()}>
        {busy ? 'Saving…' : keep.length > 2 ? `Keep all ${keep.length}` : keep.length === 2 ? 'Keep both' : 'Set primary'}
      </Button></td>
    </tr>
    <tr className="document-comparison-linkrow document-comparison-linknote">
      <td colSpan={4}>
        {others.length ? <span>Also: {others.map(radio)} </span> : null}
        <span className="text-muted">Does not decide whether they are duplicates.</span>
        {conflicts.map(({ id, review }) => <label key={id} className="document-comparison-choice document-comparison-conflict">
          <input type="checkbox" checked={overrides.includes(id)} disabled={busy}
            onChange={(event) => choice.override(id, event.target.checked)} />
          Override these conflicts for document #{id}: {review.conflicts.map((item) =>
            `${item.code === 'required_tags' ? 'required tags' : 'document type'} expected ${[item.expected].flat().join(', ')}, found ${[item.actual].flat().join(', ') || 'none'}`).join('; ')}
        </label>)}
        {message ? <p role="status">{message}</p> : null}
        {error ? <p role="alert">{error}</p> : null}
      </td>
    </tr>
  </>;
}
