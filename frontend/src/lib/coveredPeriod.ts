import type { DocumentExpectation } from './documentSources';

function parseDate(value: string): Date | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) return null;
  const date = new Date(`${value}T00:00:00Z`);
  return Number.isNaN(date.valueOf()) || date.toISOString().slice(0, 10) !== value ? null : date;
}

function addMonths(date: Date, count: number): Date {
  const first = new Date(date);
  first.setUTCDate(1);
  first.setUTCMonth(first.getUTCMonth() + count);
  const last = new Date(first);
  last.setUTCMonth(first.getUTCMonth() + 1, 0);
  const lastDay = last.getUTCDate();
  first.setUTCDate(Math.min(date.getUTCDate(), lastDay));
  return first;
}

export function suggestCoveredPeriod(
  expectation: DocumentExpectation, coveredStart: string, coveredEnd: string,
): string | null {
  const cadence = expectation.cadence;
  const convention = expectation.covered_period_convention;
  if (!cadence || !convention || convention === 'ask_me' || expectation.calendar_rule
      || (cadence.frequency !== 'monthly' && !cadence.anchor)) return null;
  const start = parseDate(coveredStart);
  const end = parseDate(coveredEnd);
  if (!start || !end || start > end) return null;
  const cycleMonths = cadence.frequency === 'monthly' ? 1 : cadence.frequency === 'quarterly' ? 3 : 12;
  if (end >= addMonths(start, cycleMonths)) return null;
  const selected = convention === 'start_date' ? start : end;
  const year = selected.getUTCFullYear();
  const month = selected.getUTCMonth() + 1;
  return cadence.frequency === 'monthly' ? `${year}-${String(month).padStart(2, '0')}`
    : cadence.frequency === 'quarterly' ? `${year}-Q${Math.ceil(month / 3)}`
      : String(year);
}
