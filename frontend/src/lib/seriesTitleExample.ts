import { humanize, type DocumentKind } from './documentSources';

export const DEFAULT_SERIES_TITLE_TEMPLATE = '{period} - {series}';

const TITLE_FIELDS = new Set(['period', 'series', 'correspondent', 'kind', 'document_type', 'document_date', 'subject']);

export function seriesSetupTitleError(template: string): string | null {
  if (!template.trim()) return null;
  let hasField = false;
  for (let i = 0; i < template.length; i++) {
    const character = template[i];
    if (character !== '{' && character !== '}') continue;
    if (template[i + 1] === character) { i++; continue; }
    if (character === '}') return 'Use matching braces around each placeholder.';
    const end = template.indexOf('}', i + 1);
    if (end === -1) return 'Use matching braces around each placeholder.';
    const field = template.slice(i + 1, end);
    if (!TITLE_FIELDS.has(field)) return `Unsupported placeholder: {${field}}. Choose a field from Available placeholders.`;
    hasField = true;
    i = end;
  }
  return hasField ? null : 'Include at least one available placeholder in the title convention.';
}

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
