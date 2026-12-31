import type { CadenceFrequency, SeriesSchedule } from './documentSources';

/** Schedules with enough explicit timing information to suggest a period from the document date. */
export function anchoredSuggestionFrequency(
  schedule: Pick<SeriesSchedule, 'cadence' | 'calendar_rule'> | null | undefined,
): CadenceFrequency | null {
  const cadence = schedule?.cadence;
  if (!cadence || schedule?.calendar_rule) return null;
  if (cadence.frequency === 'monthly' || cadence.frequency === 'semi_monthly' || cadence.frequency === 'biweekly') return cadence.frequency;
  if (!cadence.anchor) return null;
  if (cadence.frequency === 'quarterly' || cadence.frequency === 'annual') return cadence.frequency;
  return null;
}

export function documentDatePeriod(
  value: string | null | undefined,
  frequency: CadenceFrequency,
  priorMonthOnFirst = false,
  annualStartMonth?: number,
  cadence?: Pick<NonNullable<SeriesSchedule['cadence']>, 'expected_days' | 'start_date'> | null,
): string | null {
  const date = value?.slice(0, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) return null;
  if (frequency === 'semi_monthly') {
    const expectedDays = cadence?.expected_days;
    if (!expectedDays || expectedDays.length !== 2) return null;
    const expectedDates = [-1, 0, 1].flatMap((monthOffset) => {
      const month = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth() + monthOffset, 1));
      if (month.getUTCFullYear() < 1) return [];
      const daysInMonth = new Date(Date.UTC(month.getUTCFullYear(), month.getUTCMonth() + 1, 0)).getUTCDate();
      const prefix = `${String(month.getUTCFullYear()).padStart(4, '0')}-${String(month.getUTCMonth() + 1).padStart(2, '0')}-`;
      return expectedDays.map((day) => `${prefix}${String(Math.min(day, daysInMonth)).padStart(2, '0')}`);
    });
    return expectedDates.reduce((closest, candidate) =>
      Math.abs(Date.parse(`${candidate}T00:00:00Z`) - parsed.valueOf())
        < Math.abs(Date.parse(`${closest}T00:00:00Z`) - parsed.valueOf()) ? candidate : closest);
  }
  if (frequency === 'biweekly') {
    const anchor = cadence?.start_date?.slice(0, 10);
    if (!anchor || !/^\d{4}-\d{2}-\d{2}$/.test(anchor)) return null;
    const anchorDate = new Date(`${anchor}T00:00:00Z`);
    if (Number.isNaN(anchorDate.valueOf()) || anchorDate.toISOString().slice(0, 10) !== anchor) return null;
    const daysFromAnchor = Math.floor((parsed.valueOf() - anchorDate.valueOf()) / 86400000);
    if (daysFromAnchor < 0) return null;
    const occurrence = Math.round(daysFromAnchor / 14);
    return new Date(anchorDate.valueOf() + occurrence * 14 * 86400000).toISOString().slice(0, 10);
  }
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
