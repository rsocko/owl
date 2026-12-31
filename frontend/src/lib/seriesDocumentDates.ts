export type DocumentDateLookup = { documents: Array<{ id: number; created: string | null }> } | { error: true };

export function memberDocumentDates(ids: number[], documents: Array<{ id: number; created: string | null }>): string[] {
  const byId = new Map(documents.map((document) => [document.id, document]));
  return ids.flatMap((id) => {
    const date = byId.get(id)?.created?.slice(0, 10);
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return [];
    const parsed = new Date(`${date}T00:00:00Z`);
    return !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === date ? [date] : [];
  }).sort();
}

export function documentDateRange(ids: number[], lookup: DocumentDateLookup | undefined): string {
  if (!ids.length) return 'No documents';
  if (!lookup) return 'Loading document dates…';
  if ('error' in lookup) return 'Document dates unavailable';
  const dates = memberDocumentDates(ids, lookup.documents);
  if (!dates.length) return 'Document dates unavailable';
  const format = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString(undefined, {
    month: 'short', year: 'numeric', timeZone: 'UTC',
  });
  const first = format(dates[0]);
  const last = format(dates[dates.length - 1]);
  return `Document dates: ${first === last ? first : `${first} – ${last}`}${dates.length < ids.length ? ' (incomplete)' : ''}`;
}
