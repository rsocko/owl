/** Parse API timestamps as UTC when their offset is omitted; keep calendar dates local. */
export function parseApiDate(value: string): Date {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return new Date(`${value}T00:00:00`);
  const hasTime = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(value);
  const hasTimezone = /(?:Z|[+-]\d{2}:?\d{2})$/i.test(value);
  return new Date(hasTime && !hasTimezone ? `${value}Z` : value);
}

export function formatApiDateTime(value: string): string {
  const date = parseApiDate(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

export function formatTransactionDate(value?: string | null): string {
  if (!value) return 'Not provided';
  const date = parseApiDate(value);
  return Number.isNaN(date.getTime())
    ? value
    : date.toLocaleDateString('en-US', { month: 'numeric', day: 'numeric', year: 'numeric' });
}
