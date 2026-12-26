import type { DocumentSeries, ExternalSignal } from './documentSources';

type AccountEvidence = { account_display_name?: string | null; account_last_four?: string | null };
const normalized = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();

export function paidFromPriority(
  documentId: number,
  series: DocumentSeries[],
  signals: ExternalSignal[],
): ((candidate: AccountEvidence) => boolean) | null {
  const memberships = series.filter((item) => item.document_ids.includes(documentId));
  if (memberships.length !== 1 || !memberships[0].paid_from_account_id) return null;
  const accounts = signals.filter((item) => item.kind === 'accountStatementCandidate');
  const selected = accounts.find((item) => item.id === memberships[0].paid_from_account_id && item.active);
  if (!selected?.account_name || !selected.account_last_four) return null;
  const name = normalized(selected.account_name);
  const lastFour = selected.account_last_four;
  if (accounts.filter((item) => item.account_name && normalized(item.account_name) === name && item.account_last_four === lastFour).length !== 1) return null;
  return (candidate) => Boolean(candidate.account_display_name && normalized(candidate.account_display_name) === name && candidate.account_last_four === lastFour);
}
