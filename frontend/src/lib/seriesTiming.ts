export type TimingFrequency = 'monthly' | 'quarterly' | 'semi_annual' | 'annual';

export type TimingEvidence = {
  created: string;
};

export type TimingSuggestion = {
  expectedDay: number;
  graceDays: number;
  periodCount: number;
  observedFrom: string;
  observedTo: string;
};

function median(values: number[]) {
  const ordered = [...values].sort((left, right) => left - right);
  const middle = Math.floor(ordered.length / 2);
  return ordered.length % 2
    ? ordered[middle]
    : (ordered[middle - 1] + ordered[middle]) / 2;
}

function parseDocumentDate(value: string) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (parsed.getUTCFullYear() !== year || parsed.getUTCMonth() !== month - 1 || parsed.getUTCDate() !== day) {
    return null;
  }
  return { year, month, day, value };
}

export function suggestSeriesTiming(
  documents: TimingEvidence[],
  frequency: TimingFrequency,
): TimingSuggestion | null {
  const periods = new Map<string, number[]>();
  const validDates = documents
    .map((document) => parseDocumentDate(document.created))
    .filter((date): date is NonNullable<typeof date> => date !== null);

  for (const date of validDates) {
    const period = frequency === 'monthly'
      ? `${date.year}-${date.month}`
      : frequency === 'quarterly'
        ? `${date.year}-${Math.floor((date.month - 1) / 3)}`
        : frequency === 'semi_annual'
          ? `${date.year}-${Math.floor((date.month - 1) / 6)}`
          : `${date.year}`;
    const days = periods.get(period) ?? [];
    days.push(date.day);
    periods.set(period, days);
  }

  if (periods.size < 3) return null;

  const periodDays = [...periods.values()].map(median);
  const expectedDay = Math.round(median(periodDays));
  const lateVariation = Math.max(0, ...periodDays.map((day) => day - expectedDay));
  const dates = validDates.map((date) => date.value).sort();

  return {
    expectedDay,
    graceDays: Math.min(90, Math.max(7, Math.ceil(lateVariation))),
    periodCount: periods.size,
    observedFrom: dates[0],
    observedTo: dates[dates.length - 1],
  };
}
