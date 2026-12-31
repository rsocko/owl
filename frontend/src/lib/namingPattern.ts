import type { CustomFieldBinding, SubjectBinding, TagBinding } from './namingRules';

export type NamingPattern = {
  template: string;
  tag_bindings: TagBinding[];
  custom_field_bindings: CustomFieldBinding[];
  subject_binding?: SubjectBinding | null;
};

export type PatternField = {
  key: string;
  start: number;
  end: number;
  format?: string;
  error?: string;
  configurable?: 'tag' | 'custom';
};

export const documentTitleFields = [
  { key: 'document_date', label: 'Document date' },
  { key: 'correspondent', label: 'Correspondent' },
  { key: 'document_type', label: 'Document type' },
];

export const seriesTitleFields = [
  ...documentTitleFields,
  { key: 'period', label: 'Covered period' },
  { key: 'series', label: 'Series' },
  { key: 'kind', label: 'Document kind' },
  { key: 'subject', label: 'Subject' },
];

export function inspectNamingPattern(pattern: NamingPattern, allowSeries: boolean, allowEmpty = false) {
  const { template, tag_bindings: tags, custom_field_bindings: custom } = pattern;
  const names = new Set((allowSeries ? seriesTitleFields : documentTitleFields).map(field => field.key));
  const fields: PatternField[] = [];
  let syntaxError: string | null = null;
  for (let index = 0; index < template.length;) {
    const character = template[index];
    if ((character === '{' || character === '}') && template[index + 1] === character) { index += 2; continue; }
    if (character === '}') { syntaxError = 'Use matching braces around each field.'; break; }
    if (character !== '{') { index++; continue; }
    const end = template.indexOf('}', index + 1);
    if (end < 0 || template.slice(index + 1, end).includes('{')) {
      syntaxError = 'Use matching braces around each field.';
      break;
    }
    const [key, ...formats] = template.slice(index + 1, end).split('|');
    const field: PatternField = { key, start: index, end: end + 1, format: formats[0] };
    if (formats.length > 1 || (formats.length && (formats[0].match(/%s/g) ?? []).length !== 1)) {
      field.error = 'Optional fields need exactly one %s.';
    } else if (key.startsWith('tag_') && /^tag_[a-z][a-z0-9_]{0,31}$/.test(key)) {
      if (!tags.some(tag => tag.name === key.slice(4) && tag.parent.trim())) {
        field.error = `Configure {${key}}.`;
        field.configurable = 'tag';
      }
    } else if (key.startsWith('custom_') && /^custom_[a-z][a-z0-9_]{0,31}$/.test(key)) {
      if (!custom.some(binding => binding.name === key.slice(7) && binding.field_id > 0)) {
        field.error = `Configure {${key}}.`;
        field.configurable = 'custom';
      }
    } else if (!names.has(key)) {
      field.error = `Unknown field {${key}}.`;
    }
    fields.push(field);
    index = end + 1;
  }
  const invalidTags = tags.some(tag => !/^[a-z][a-z0-9_]{0,31}$/.test(tag.name) || !tag.parent.trim())
    || new Set(tags.map(tag => tag.name)).size !== tags.length || tags.length > 4;
  const invalidCustom = custom.some(binding => !/^[a-z][a-z0-9_]{0,31}$/.test(binding.name) || binding.field_id <= 0)
    || new Set(custom.map(binding => binding.name)).size !== custom.length || custom.length > 20;
  const empty = !template.trim();
  const error = (Array.from(template).length > 256 ? 'The title pattern cannot exceed 256 characters.' : null)
    ?? syntaxError ?? fields.find(field => field.error)?.error
    ?? (invalidTags ? 'Complete each tag field configuration.' : null)
    ?? (invalidCustom ? 'Complete each custom field configuration.' : null)
    ?? (!fields.length && !(empty && allowEmpty) ? 'Include at least one field.' : null);
  return { fields, syntaxError, error };
}
