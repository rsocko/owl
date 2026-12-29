import type { LinkType } from '../../lib/api';
import type { MetadataState } from './comparisonRows';

export const LINK_LABELS: Record<LinkType, string> = {
  duplicate: 'Duplicate',
  supersedes: 'Newer version',
  follows: 'Follow-up notice',
  supports: 'Supporting document',
  related: 'Related',
  none: 'Not related',
};

/** Types where which document is which matters. */
export const isDirected = (type: LinkType) => type !== 'related' && type !== 'none';

export function roleLabel(type: LinkType, isSource: boolean, otherId: number) {
  switch (type) {
    case 'duplicate': return isSource ? 'Primary' : 'Duplicate';
    case 'supersedes': return isSource ? `Newer: replaces #${otherId}` : 'Older: replaced';
    case 'follows': return isSource ? `Follow-up to #${otherId}` : 'Original';
    case 'supports': return isSource ? `Supports #${otherId}` : 'Supported';
    case 'related': return 'Related';
    default: return 'Not related';
  }
}

const RECEIPT = /\b(receipts?|payment (?:received|confirmation|confirmed|completed)|paid in full|proof of payment)\b/i;
const INVOICE = /\b(invoice|bill|amount due|balance due)\b/i;

function created(state: MetadataState | undefined) {
  return state?.status === 'ready' ? state.core.document.created?.slice(0, 10) ?? null : null;
}

function isReceipt(state: MetadataState | undefined) {
  if (state?.status !== 'ready') return false;
  const { document, taxonomies } = state.core;
  const type = taxonomies?.document_types.find((item) => item.id === document.document_type)?.name ?? '';
  if (type.toLowerCase() === 'check - paid') return true;
  if (type.toLowerCase() === 'check - received') return false;
  if (RECEIPT.test(document.title)) return true;
  if (INVOICE.test(document.title)) return false;
  const tags = (taxonomies?.tags ?? []).filter((item) => document.tags?.includes(item.id)).map((item) => item.name);
  return RECEIPT.test([type, ...tags].join(' '));
}

/**
 * Which document would be the primary, newer, follow-up, or supporting one.
 * `id` is null when nothing about the documents points either way.
 */
export function suggestSource(
  type: LinkType,
  ids: [number, number],
  metadata: Record<number, MetadataState>,
  preferredPrimaryId?: number | null,
): number | null {
  const [first, second] = ids;
  if (type === 'supports') {
    const receipts = ids.filter((id) => isReceipt(metadata[id]));
    return receipts.length === 1 ? receipts[0] : null;
  }
  if (type === 'duplicate' && preferredPrimaryId != null && ids.includes(preferredPrimaryId)) return preferredPrimaryId;
  const a = created(metadata[first]);
  const b = created(metadata[second]);
  if (!a || !b || a === b) return null;
  const earlier = a < b ? first : second;
  if (type === 'duplicate') return earlier;
  return earlier === first ? second : first;
}
