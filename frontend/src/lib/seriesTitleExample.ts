import { humanize, type DocumentKind } from './documentSources';

export const DEFAULT_SERIES_TITLE_TEMPLATE = '{period} - {series}';

const TITLE_FIELDS = new Set(['period', 'series', 'correspondent', 'kind', 'document_type', 'document_date', 'subject']);

export function titlePlaceholderNames(template: string): string[] {
  const fields: string[] = [];
  for (let i = 0; i < template.length; i++) {
    if ((template[i] === '{' || template[i] === '}') && template[i + 1] === template[i]) { i++; continue; }
    if (template[i] !== '{') continue;
    const end = template.indexOf('}', i + 1);
    if (end < 0) break;
    fields.push(template.slice(i + 1, end).split('|')[0]);
    i = end;
  }
  return fields;
}

export function seriesSetupTitleError(template: string, customNames: string[] = []): string | null {
  if (!template.trim()) return null;
  let hasField = false;
  for (let i = 0; i < template.length; i++) {
    const character = template[i];
    if (character !== '{' && character !== '}') continue;
    if (template[i + 1] === character) { i++; continue; }
    if (character === '}') return 'Use matching braces around each placeholder.';
    const end = template.indexOf('}', i + 1);
    if (end === -1) return 'Use matching braces around each placeholder.';
    const raw = template.slice(i + 1, end);
    const [field, ...optional] = raw.split('|');
    if (!TITLE_FIELDS.has(field) && !(field.startsWith('custom_') && customNames.includes(field.slice(7)))) return `Unsupported placeholder: {${field}}. Choose a field from Available placeholders.`;
    if (optional.length && (optional.length !== 1 || (optional[0].match(/%s/g) ?? []).length !== 1)) return 'Optional placeholders must contain exactly one %s.';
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
    if (!field) return placeholder;
    const [name, optional] = field.split('|');
    const value = values[name] ?? (name.startsWith('tag_') || name.startsWith('custom_') ? 'Example' : undefined);
    return value === undefined ? placeholder : optional === undefined ? value : optional.replace('%s', value);
  }).trim();
}
