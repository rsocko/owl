import { humanize, type DocumentKind } from './documentSources';

export const DEFAULT_SERIES_TITLE_TEMPLATE = '{period} - {series}';

export function seriesTitleExample(template: string, seriesName: string, kind: DocumentKind, correspondentName = 'Correspondent', annual = false): string {
  const values: Record<string, string> = {
    correspondent: correspondentName,
    series: seriesName,
    kind: humanize(kind),
    document_type: 'Document type',
    period: annual ? '2026' : '2026-01',
    document_date: '2026-01-31',
    subject: 'Subject',
  };
  return template.replace(/\{\{|\}\}|\{([^{}]+)\}/g, (placeholder, field: string | undefined) => {
    if (placeholder === '{{') return '{';
    if (placeholder === '}}') return '}';
    return field ? values[field] ?? (field.startsWith('tag_') ? 'Example' : placeholder) : placeholder;
  }).trim();
}
