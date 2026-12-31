import { formatDocumentCurrency } from '../../lib/currency';
import type { AcquisitionSource, ActivityBill, CorrespondentActivity, CorrespondentDesk, CoverageOccurrence, SourceDocument } from '../../lib/documentSources';
import { coverageTimelineEvidence } from '../../lib/coverageTimeline';

export type PeriodTone = 'matched' | 'upcoming' | 'due' | 'missing' | 'off';

/** Colour says where a period stands in time; `possible` says a document might already cover it. */
export function periodState(item: CoverageOccurrence): { tone: PeriodTone; text: string; possible: boolean; multiple: boolean } {
  const { possible, multiple, count } = coverageTimelineEvidence(item);
  const [tone, text]: [PeriodTone, string] = item.state === 'fulfilled' ? ['matched', 'Matched']
    : item.state === 'fulfilled_late' ? ['matched', 'Matched late']
      : item.state === 'missing' ? ['missing', 'Missing']
        : item.state === 'due_soon' ? ['due', 'Available now']
          : item.state === 'unverified' ? ['due', 'Unverified']
            : item.state === 'upcoming' ? ['upcoming', 'Upcoming']
              : ['off', item.state === 'skipped' ? 'Skipped' : 'Not evaluated'];
  return { tone, text: `${text}${multiple ? ` · ${count} documents to review` : possible ? ' · possible match' : ''}`, possible, multiple };
}

export function recentPeriods(occurrences: CoverageOccurrence[], count: number) {
  return [...occurrences]
    .sort((a, b) => a.due_start.localeCompare(b.due_start) || a.period_key.localeCompare(b.period_key))
    .slice(-count);
}

export function monthLabel(value: string, withYear = false) {
  const match = /^(\d{4})-(0[1-9]|1[0-2])/.exec(value);
  if (!match) return value;
  return new Intl.DateTimeFormat(undefined, { month: 'short', ...(withYear ? { year: 'numeric' } : {}), timeZone: 'UTC' })
    .format(new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1)));
}

export function periodLabel(item: CoverageOccurrence) {
  return /^\d{4}-\d{2}$/.test(item.period_key) ? monthLabel(item.period_key) : item.period_key;
}

export function periodDocumentId(item: CoverageOccurrence) {
  return item.fulfilled_document_id ?? item.pending_document_id ?? null;
}

export function isReceipt(document: SourceDocument) {
  return /receipt/i.test(document.document_type ?? '');
}

export function amountValue(document: SourceDocument): number | null {
  const raw = document.document_amount?.replace(/[,$\s]/g, '');
  if (!raw) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function money(value: number, currency: string | null, defaultCurrency: string | null) {
  const code = currency?.trim().toUpperCase() || defaultCurrency;
  return formatDocumentCurrency(value, code, defaultCurrency) ?? value.toLocaleString();
}

export type AmountInfo =
  | { kind: 'amount'; value: number; text: string }
  | { kind: 'unread' | 'check' | 'none' };

export function amountInfo(document: SourceDocument, desk: CorrespondentDesk | null, defaultCurrency: string | null): AmountInfo | null {
  const value = amountValue(document);
  if (value != null) return { kind: 'amount', value, text: money(value, document.document_currency ?? null, defaultCurrency) };
  // Without the desk state we can't tell "never read" from "no amount".
  if (!desk) return null;
  const state = desk.amount_states[String(document.id)];
  return { kind: state === 'suggested' ? 'check' : state === 'none' ? 'none' : 'unread' };
}

export function sameAmount(receipt: SourceDocument, bill: ActivityBill) {
  const value = amountValue(receipt);
  if (value == null || bill.amount == null || Math.abs(value - bill.amount) >= 0.005) return false;
  const currency = receipt.document_currency?.trim().toUpperCase();
  return !currency || !bill.currency || currency === bill.currency.toUpperCase();
}

export function isOpenBill(bill: ActivityBill) {
  return bill.status !== 'completed';
}

/** The bill to show on a document: an open one first, otherwise the paid one. */
export function billFor(bills: ActivityBill[], documentId: number) {
  const own = bills.filter((bill) => bill.document_id === documentId);
  return own.find(isOpenBill) ?? own[0];
}

export function paymentLinks(activity: CorrespondentActivity | null, documentId: number) {
  const possible = activity?.payment_reviews?.find((item) => item.document_id === documentId)
    ?? (activity?.possible_payment?.document_id === documentId ? activity.possible_payment : null);
  const recorded = activity?.recorded_payment?.document_id === documentId ? activity.recorded_payment : null;
  const target = (actionId: number | null) => actionId != null ? `/actions/${actionId}` : `/document-views/${documentId}?reviewPayment=1`;
  return [
    ...(possible ? [{ to: target(possible.action_id), label: 'Possible payment · unconfirmed' }] : []),
    ...(recorded ? [{ to: target(recorded.action_id), label: 'Recorded payment match' }] : []),
  ];
}

/** How to get an expected statement, going by the series' recorded acquisition source. */
export function statementDirective(source: Pick<AcquisitionSource, 'channel' | 'delivery_mode'>) {
  if (source.delivery_mode === 'pull' && source.channel === 'portal_manual') return 'Ready to download';
  if (source.delivery_mode === 'pull' && source.channel === 'email_manual') return 'Check email';
  if (source.delivery_mode === 'physical' && source.channel === 'snail_mail') return 'Waiting for mail';
  return 'In receipt window';
}
