export function documentDatePeriod(value: string | null | undefined, frequency: 'monthly' | 'quarterly', priorMonthOnFirst = false): string | null {
  const date = value?.slice(0, 10);
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date) || date.startsWith('0000-')) return null;
  const parsed = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(parsed.valueOf()) || parsed.toISOString().slice(0, 10) !== date) return null;
  if (frequency === 'monthly' && priorMonthOnFirst && parsed.getUTCDate() === 1) {
    parsed.setUTCDate(0);
    if (parsed.getUTCFullYear() < 1) return null;
    return parsed.toISOString().slice(0, 7);
  }
  return frequency === 'monthly' ? date.slice(0, 7) : `${date.slice(0, 4)}-Q${Math.floor(parsed.getUTCMonth() / 3) + 1}`;
}
