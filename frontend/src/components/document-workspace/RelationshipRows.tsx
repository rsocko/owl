import { useEffect, useState } from 'react';
import { endpoints, type DocumentLink, type LinkType } from '../../lib/api';
import { Button } from '../ui';
import type { MetadataState } from './comparisonRows';
import { isDirected, LINK_LABELS, roleLabel, suggestSource } from './relationshipSuggestion';

const errorText = (reason: unknown, fallback: string) => reason instanceof Error ? reason.message : fallback;

function effect(type: LinkType, source: number, target: number, link: DocumentLink, review: boolean) {
  switch (type) {
    case 'duplicate': return `#${target} is tagged duplicate-of:${source}. Its EOB matches move to #${source} and any extra open bill is folded into #${source}’s. Nothing is marked paid or deleted.`;
    case 'supersedes':
    case 'follows': return `Open bills combine under #${source}. EOB matches stay where they are. Nothing is marked paid.`;
    case 'supports': return `#${source} is kept as supporting evidence for #${target}. Bills are not changed.`;
    case 'related': return 'Links the two documents. Bills are not changed.';
    default:
      if (link.link_type === 'duplicate') return `Removes the link and the duplicate tag, and separates the bills. EOB matches stay on #${link.source_document_id}.`;
      if (link.link_type !== 'none') return 'Removes the link.';
      return review ? 'Records that these are not duplicates, so the pair is not flagged again.' : '';
  }
}

/** The relationship between the two compared documents, as the first rows of the comparison table. */
export default function RelationshipRows({ ids, metadata, preferredPrimaryId, review = false, onChanged, onDelete, onClose }: {
  ids: [number, number];
  metadata: Record<number, MetadataState>;
  /** The series period's primary, preferred when marking a duplicate. */
  preferredPrimaryId?: number | null;
  /** Opened from duplicate review: a duplicate is the starting suggestion. */
  review?: boolean;
  onChanged?: (link: DocumentLink) => void;
  onDelete: (id: number) => void;
  onClose: () => void;
}) {
  const [firstId, secondId] = ids;
  const [link, setLink] = useState<DocumentLink | null>(null);
  const [loadError, setLoadError] = useState('');
  const [attempt, setAttempt] = useState(0);
  const [typeChoice, setTypeChoice] = useState<LinkType | null>(null);
  const [sourceChoice, setSourceChoice] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    setLoadError('');
    void endpoints.duplicates.link(firstId, secondId)
      .then((result) => { if (active) setLink(result); })
      .catch((reason: unknown) => { if (active) setLoadError(errorText(reason, 'Try again.')); });
    return () => { active = false; };
  }, [firstId, secondId, attempt]);

  if (!link) {
    return <tr className="document-comparison-linkrow">
      <th scope="row">Relationship</th>
      <td colSpan={3}>{loadError
        ? <>Relationship unavailable: {loadError}{' '}
          <button type="button" className="intake-series-link" onClick={() => setAttempt((value) => value + 1)}>Retry relationship</button></>
        : <span className="text-muted">Loading…</span>}</td>
    </tr>;
  }

  const linked = link.link_type !== 'none';
  const type = typeChoice ?? (linked ? link.link_type : review ? 'duplicate' : 'none');
  const unchangedType = type === link.link_type;
  const suggestion = suggestSource(type, ids, metadata, preferredPrimaryId);
  const source = sourceChoice ?? (unchangedType ? link.source_document_id : suggestion) ?? firstId;
  const target = source === firstId ? secondId : firstId;
  const suggested = isDirected(type) && !unchangedType && sourceChoice === null && suggestion !== null;
  const pending = review && link.pair?.status === 'pending';
  const dirty = !unchangedType || (isDirected(type) && source !== link.source_document_id);
  const action = type === 'none'
    ? linked ? 'Remove link' : pending ? 'Close as not related' : null
    : dirty || pending ? (type === 'duplicate' ? 'Mark duplicate' : 'Save link') : null;
  const loading = ids.some((id) => !metadata[id] || metadata[id].status === 'loading');
  const note = effect(type, source, target, link, review);

  const save = async () => {
    setBusy(true);
    setError('');
    setSaved(false);
    try {
      const result = await endpoints.duplicates.setLink({
        first_id: firstId,
        second_id: secondId,
        link_type: type,
        ...(type === 'none' ? {} : { source_document_id: source }),
      });
      setLink(result);
      setTypeChoice(null);
      setSourceChoice(null);
      setSaved(true);
      onChanged?.(result);
      if (review && type === 'none') onClose();
    } catch (reason) {
      setError(errorText(reason, 'The relationship could not be saved.'));
    } finally {
      setBusy(false);
    }
  };

  const changed = () => { setSaved(false); setError(''); };
  return <>
    <tr className="document-comparison-linkrow">
      <th scope="row">
        <select aria-label="Relationship" value={type} disabled={busy}
          onChange={(event) => { setTypeChoice(event.target.value as LinkType); setSourceChoice(null); changed(); }}>
          {(Object.keys(LINK_LABELS) as LinkType[]).map((option) => <option key={option} value={option}>{LINK_LABELS[option]}</option>)}
        </select>
      </th>
      {ids.map((id) => <td key={id}>{roleLabel(type, id === source, id === firstId ? secondId : firstId)}
        {suggested && id === source ? <span className="document-comparison-tag">Suggested</span> : null}</td>)}
      <td>
        <div className="document-comparison-linkactions">
          {isDirected(type) ? <Button size="sm" aria-label="Swap direction" title="Swap direction" disabled={busy}
            onClick={() => { setSourceChoice(target); changed(); }}>⇄</Button> : null}
          {action ? <Button size="sm" variant={action === 'Remove link' ? 'danger' : 'primary'} disabled={busy || loading}
            onClick={() => void save()}>{busy ? 'Saving…' : action}</Button> : null}
        </div>
      </td>
    </tr>
    {note || saved || error ? <tr className="document-comparison-linkrow document-comparison-linknote">
      <td colSpan={4}>
        {saved ? <div role="status" className="document-comparison-linkdone">
          {link.link_type === 'duplicate' && !dirty ? <>
            <span>✓ #{source} is the primary copy. #{target} is still in Paperless.</span>
            <Button size="sm" variant="danger" onClick={() => onDelete(target)}>Delete #{target}…</Button>
          </> : <span>✓ {link.link_type === 'none' ? 'Link removed.' : 'Link saved.'}</span>}
          <Button size="sm" onClick={onClose}>Done</Button>
        </div> : <span className="text-muted">{note}</span>}
        {error ? <p role="alert">{error}</p> : null}
        {link.projection_error ? <p role="alert">Saved, but Paperless needs a retry: {link.projection_error}</p> : null}
      </td>
    </tr> : null}
  </>;
}
