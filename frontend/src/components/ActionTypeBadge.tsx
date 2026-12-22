import { normalizeDocumentActionType } from '../lib/documentActions';

export default function ActionTypeBadge({ type }: { type?: string | null }) {
  const normalized = normalizeDocumentActionType(type);
  return <span className="action-type-badge" data-action-type={normalized}>{normalized}</span>;
}
