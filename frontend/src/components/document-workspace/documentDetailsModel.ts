import type { AccountIdentifierClass } from '../../lib/accountIdentifier';

export type Disposition = 'save' | 'file_only' | 'confirm_and_file';
export type TaxonomyKind = 'tag' | 'correspondent' | 'document_type' | 'storage_path';
export interface TaxonomyValue {
  id: number;
  name: string;
  colour?: string | null;
  color?: string | null;
  data_type?: string | null;
  extra_data?: { select_options?: Array<{ id: number | string; label: string }> } | null;
}

export interface DetailGroup {
  id: string;
  name: string;
  field_ids: number[];
  visible: boolean;
}

export interface DetailLayoutSettings {
  detail_default: DetailGroup[];
  detail_default_configured: boolean;
  detail_document_types: Array<{ subject_id: number; groups: DetailGroup[] }>;
}

export interface Suggestion {
  field: 'title' | 'created' | 'correspondent' | 'document_type' | 'storage_path' | 'tags' | 'custom_fields';
  source: 'paperless_ml' | 'paperless_ai' | 'check_extraction' | 'correspondent_category';
  id?: number | null;
  name: string;
  value?: string;
  create?: boolean;
  possible_match?: boolean;
  label?: string;
}

export function suggestionKey(suggestion: Suggestion): string {
  if (suggestion.field === 'custom_fields') {
    return JSON.stringify([suggestion.field, suggestion.id, suggestion.value]);
  }
  if (suggestion.field === 'title' || suggestion.field === 'created') {
    return JSON.stringify([suggestion.field, suggestion.value || suggestion.name]);
  }
  return JSON.stringify([suggestion.field, suggestion.id ?? suggestion.name.trim().toLowerCase()]);
}

export function trackSuggestionSelection(
  selections: NonNullable<IntakeSavePayload['suggestion_selections']>,
  suggestion: Suggestion,
): NonNullable<IntakeSavePayload['suggestion_selections']> {
  const key = suggestionKey(suggestion);
  if (suggestion.field === 'custom_fields' || key.length > 4096) return selections;
  return [...selections.filter((item) => item.key !== key).slice(-99), { source: suggestion.source, key }];
}

export interface CheckExtractionResult {
  document_id: number;
  source_modified: string;
  suggestions: Suggestion[];
  recognized_correspondent?: string | null;
  warnings: string[];
  direction: 'issued' | 'received' | 'unknown';
  page: number;
}

export interface ReviewField {
  field: number;
  field_key?: string | null;
  name: string;
  value: unknown;
  stored_value?: unknown;
  identifier_class?: AccountIdentifierClass | null;
  recovered_from_document?: boolean;
  data_type?: string | null;
  options?: Array<{ id: number | string; label: string }>;
  editable: boolean;
  audit: boolean;
}

export interface IntakeCore {
  document: {
    id: number;
    title: string;
    created?: string | null;
    page_count?: number | null;
    modified: string;
    correspondent?: number | null;
    document_type?: number | null;
    storage_path?: number | null;
    tags?: number[];
    review_fields?: ReviewField[];
    custom_fields?: Array<{ field: number; value: unknown }>;
  };
  taxonomies: {
    tags: TaxonomyValue[];
    correspondents: TaxonomyValue[];
    document_types: TaxonomyValue[];
    storage_paths: TaxonomyValue[];
    custom_fields: TaxonomyValue[];
  };
  preview_url: string;
  paperless_url?: string | null;
  write_enabled: boolean;
  analysis: AnalysisFreshness;
}

export interface AnalysisFreshness {
  status: 'fresh' | 'stale' | 'reanalyzing' | 'failed' | 'not_analyzed';
  available: boolean;
  reasons: string[];
  reason?: string | null;
  analyzer_version: string;
  current_source_fingerprint: string;
  evaluated_source_fingerprint?: string | null;
  evaluated_at?: string | null;
  requested_at?: string | null;
  due_at?: string | null;
  last_error_code?: string | null;
}

export interface MetadataDraft {
  title: string;
  created: string;
  correspondent: string;
  document_type: string;
  storage_path: string;
  tags: string[];
  customFields: Record<string, string>;
}

export function isUnappliedSuggestion(
  suggestion: Suggestion,
  core: IntakeCore,
  metadata: MetadataDraft,
  dismissedSuggestions: readonly string[],
): boolean {
  if (dismissedSuggestions.includes(suggestionKey(suggestion))) return false;
  if (suggestion.field === 'custom_fields') {
    return suggestion.id == null || suggestion.value == null
      || metadata.customFields[String(suggestion.id)] !== suggestion.value;
  }
  if (suggestion.field === 'title' || suggestion.field === 'created') {
    return metadata[suggestion.field] !== (suggestion.value || suggestion.name);
  }
  const catalog = suggestion.field === 'tags' ? core.taxonomies.tags
    : suggestion.field === 'correspondent' ? core.taxonomies.correspondents
      : suggestion.field === 'document_type' ? core.taxonomies.document_types : core.taxonomies.storage_paths;
  const selected = suggestion.field === 'tags' ? metadata.tags : [metadata[suggestion.field]];
  if (suggestion.id != null) return !selected.includes(String(suggestion.id));
  return !selected.some((id) => catalog.some((item) => String(item.id) === id
    && item.name.trim().toLowerCase() === suggestion.name.trim().toLowerCase()));
}

export function namingCustomFields(core: IntakeCore, metadata: MetadataDraft): Array<{ field: number; value: unknown }> | null {
  if (!core.document.custom_fields) return null;
  const values = new Map(core.document.custom_fields.map(item => [item.field, item.value]));
  for (const [id, value] of Object.entries(metadata.customFields)) {
    const field = Number(id);
    const stored = values.get(field);
    if (stored != null && !Array.isArray(stored) && typeof stored !== 'object' && String(stored) === value) continue;
    if (core.taxonomies.custom_fields.find(item => item.id === field)?.data_type === 'documentlink') {
      values.set(field, value ? [value] : null);
    } else {
      values.set(field, value);
    }
  }
  return Array.from(values, ([field, value]) => ({ field, value })).sort((a, b) => a.field - b.field);
}

export type ConflictChoice = 'paperless' | 'owl';

export interface WriteConflict {
  field: string;
  label: string;
  loaded_value: unknown;
  paperless_value: unknown;
  owl_value: unknown;
}

export interface SourceConflictDetails {
  code: 'source_revision_conflict';
  message: string;
  expected_modified: string;
  current_modified: string;
  conflicts: WriteConflict[];
}

export interface IntakeMetadataPatch {
  title?: string;
  created?: string | null;
  correspondent?: number | null;
  document_type?: number | null;
  storage_path?: number | null;
  tags?: number[];
  custom_fields?: Array<{
    field: number;
    value: string | number | boolean | number[] | null;
    identifier_class?: AccountIdentifierClass;
  }>;
}

export interface IntakeSavePayload {
  expected_modified: string;
  metadata: IntakeMetadataPatch;
  base_metadata: IntakeMetadataPatch;
  disposition: Disposition;
  action_versions: Record<number, number>;
  initiated_by: 'owl-intake-review' | 'owl-document-details';
  suggestion_selections?: Array<{ source: Suggestion['source']; key: string }>;
}

export interface PendingWriteConflict {
  details: SourceConflictDetails;
  payload: IntakeSavePayload;
  choices: Record<string, ConflictChoice>;
}

function reviewFieldValue(field: ReviewField, useStoredValue: boolean): string {
  const value = useStoredValue && field.recovered_from_document
    ? field.stored_value
    : field.value;
  if (field.data_type === 'documentlink' && Array.isArray(value)) return value.join(', ');
  return value == null ? '' : String(value);
}

export function initialMetadata(core: IntakeCore, useStoredValues = false): MetadataDraft {
  return {
    title: core.document.title || '',
    created: core.document.created?.slice(0, 10) || '',
    correspondent: core.document.correspondent?.toString() || '',
    document_type: core.document.document_type?.toString() || '',
    storage_path: core.document.storage_path?.toString() || '',
    tags: (core.document.tags || []).map(String),
    customFields: Object.fromEntries(
      (core.document.review_fields || []).map((field) => [
        String(field.field),
        reviewFieldValue(field, useStoredValues),
      ]),
    ),
  };
}

export function applyMetadataSuggestion(metadata: MetadataDraft, suggestion: Suggestion): MetadataDraft {
  if (suggestion.field === 'custom_fields') {
    if (suggestion.id == null || suggestion.value == null) return metadata;
    return {
      ...metadata,
      customFields: { ...metadata.customFields, [String(suggestion.id)]: suggestion.value },
    };
  }
  return {
    ...metadata,
    [suggestion.field]: suggestion.field === 'tags'
      ? Array.from(new Set([...metadata.tags, String(suggestion.id)]))
      : suggestion.id != null ? String(suggestion.id) : suggestion.value || suggestion.name,
  };
}

export function optionName(values: TaxonomyValue[], id: string): string {
  return values.find((value) => String(value.id) === id)?.name || 'Not set';
}

export function formatDate(value?: string | null): string {
  if (!value) return 'Date not set';
  const parsed = new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleDateString();
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'The operation failed.';
}

export function sourceConflictDetails(error: unknown): SourceConflictDetails | null {
  if (!(error instanceof Error) || !('details' in error)) return null;
  const details = (error as {
    details?: {
      detail?: SourceConflictDetails;
      error?: SourceConflictDetails;
    };
  }).details;
  const conflict = details?.detail || details?.error;
  return conflict?.code === 'source_revision_conflict' ? conflict : null;
}

function equalDraftValue(left: unknown, right: unknown): boolean {
  const normalize = (value: unknown) => (
    Array.isArray(value) ? [...value].map(String).sort() : value
  );
  return JSON.stringify(normalize(left)) === JSON.stringify(normalize(right));
}

function customFieldPatchValue(field: ReviewField, value: string): string | number | boolean | number[] | null {
  if (field.data_type === 'documentlink') {
    if (!value.trim()) return [];
    const parts = value.split(',').map((part) => part.trim());
    const ids = parts.map(Number);
    if (parts.some((part) => !/^\d+$/.test(part))
      || ids.some((id) => !Number.isSafeInteger(id) || id < 1)
      || new Set(ids).size !== ids.length) {
      throw new Error(`Enter distinct document IDs separated by commas for ${field.name}.`);
    }
    return ids;
  }
  if (!value) return null;
  if (field.data_type === 'boolean') return value === 'true';
  if (field.data_type === 'select') {
    const option = field.options?.find((item) => String(item.id) === value);
    if (!option) throw new Error(`Choose a valid option for ${field.name}.`);
    return option.id;
  }
  if (['float', 'integer'].includes(field.data_type || '')) {
    const number = Number(value);
    if (!Number.isFinite(number) || (field.data_type === 'integer' && !Number.isSafeInteger(number))) {
      throw new Error(`Enter a valid ${field.data_type === 'integer' ? 'whole number' : 'number'} for ${field.name}.`);
    }
    return number;
  }
  return value;
}

export function sparseMetadataPatch(
  metadata: MetadataDraft,
  baseline: MetadataDraft,
  core: IntakeCore,
  accountIdentifierClass: AccountIdentifierClass,
): { metadata: IntakeMetadataPatch; base_metadata: IntakeMetadataPatch } {
  const patch: IntakeMetadataPatch = {};
  const base: IntakeMetadataPatch = {};
  const nativeFields = [
    ['title', metadata.title, baseline.title],
    ['created', metadata.created || null, baseline.created || null],
    ['correspondent', metadata.correspondent ? Number(metadata.correspondent) : null,
      baseline.correspondent ? Number(baseline.correspondent) : null],
    ['document_type', metadata.document_type ? Number(metadata.document_type) : null,
      baseline.document_type ? Number(baseline.document_type) : null],
    ['storage_path', metadata.storage_path ? Number(metadata.storage_path) : null,
      baseline.storage_path ? Number(baseline.storage_path) : null],
    ['tags', metadata.tags.map(Number), baseline.tags.map(Number)],
  ] as const;
  for (const [field, value, loadedValue] of nativeFields) {
    if (!equalDraftValue(value, loadedValue)) {
      (patch as Record<string, unknown>)[field] = value;
      (base as Record<string, unknown>)[field] = loadedValue;
    }
  }

  const changedCustomFields = (core.document.review_fields || [])
    .filter((field) => field.editable)
    .filter((field) => !equalDraftValue(
      metadata.customFields[String(field.field)] || '',
      baseline.customFields[String(field.field)] || '',
    ));
  if (changedCustomFields.length) {
    patch.custom_fields = changedCustomFields.map((field) => ({
      field: field.field,
      value: customFieldPatchValue(field, metadata.customFields[String(field.field)] || ''),
      ...(field.field_key === 'account_identifier'
        ? { identifier_class: accountIdentifierClass }
        : {}),
    }));
    base.custom_fields = changedCustomFields.map((field) => ({
      field: field.field,
      value: field.data_type === 'documentlink' && field.value == null
        && !baseline.customFields[String(field.field)]
        ? null
        : customFieldPatchValue(field, baseline.customFields[String(field.field)] || ''),
    }));
  }
  return { metadata: patch, base_metadata: base };
}

export function omitConflictField(patch: IntakeMetadataPatch, field: string): IntakeMetadataPatch {
  const next = { ...patch };
  if (field.startsWith('custom_fields.')) {
    const fieldId = Number(field.split('.')[1]);
    next.custom_fields = next.custom_fields?.filter((item) => item.field !== fieldId);
    if (!next.custom_fields?.length) delete next.custom_fields;
  } else {
    delete (next as Record<string, unknown>)[field];
  }
  return next;
}

export function formatConflictValue(field: string, value: unknown, core: IntakeCore | null): string {
  if (value == null || value === '') return 'Not set';
  if (!core) return String(value);
  if (field === 'correspondent') {
    return optionName(core.taxonomies.correspondents, String(value));
  }
  if (field === 'document_type') {
    return optionName(core.taxonomies.document_types, String(value));
  }
  if (field === 'storage_path') {
    return optionName(core.taxonomies.storage_paths, String(value));
  }
  if (field === 'tags' && Array.isArray(value)) {
    return value.map((id) => optionName(core.taxonomies.tags, String(id))).join(', ') || 'No tags';
  }
  return String(value);
}
