import type { SeriesSchedule } from './documentSources';

/** Non-monthly schedules whose period keys can be suggested from the document date. */
export function anchoredSuggestionFrequency(
  schedule: Pick<SeriesSchedule, 'cadence' | 'calendar_rule'> | null | undefined,
): 'quarterly' | 'annual' | null {
  const cadence = schedule?.cadence;
  if (!cadence?.anchor || schedule?.calendar_rule) return null;
  return cadence.frequency === 'quarterly' || cadence.frequency === 'annual' ? cadence.frequency : null;
}

export function documentDatePeriod(value: string | null | undefined, frequency: 'monthly' | 'quarterly' | 'semi_annual' | 'annual', priorMonthOnFirst = false, annualStartMonth?: number): string | null {
  const date = value?.slice(0, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) return null;
  if (frequency === 'monthly' && priorMonthOnFirst && parsed.getUTCDate() === 1) {
    parsed.setUTCDate(0);
    if (parsed.getUTCFullYear() < 1) return null;
    return parsed.toISOString().slice(0, 7);
  }
  if (frequency === 'monthly') return date.slice(0, 7);
  if (frequency === 'annual') {
    const month = parsed.getUTCMonth() + 1;
    const offset = annualStartMonth ? Number(month < annualStartMonth) : Number(month !== 12);
    const year = parsed.getUTCFullYear() - offset;
    return year < 1 ? null : String(year).padStart(4, '0');
  }
  if (frequency === 'quarterly') return `${date.slice(0, 4)}-Q${Math.floor(parsed.getUTCMonth() / 3) + 1}`;
  return `${date.slice(0, 4)}-H${parsed.getUTCMonth() < 6 ? 1 : 2}`;
}
