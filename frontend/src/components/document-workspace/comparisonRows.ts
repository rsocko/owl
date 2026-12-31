import type { ComparisonAnalysis, ComparisonPageValues, ComparisonSaveField } from '../../lib/api';
import type { IntakeCore } from './documentDetailsModel';

export type MetadataState = { status: 'loading' } | { status: 'ready'; core: IntakeCore } | { status: 'unavailable'; message: string };
export type PageCountState = { status: 'loading' } | { status: 'ready'; count: number } | { status: 'unavailable'; message: string };

export interface ComparisonCell {
  /** Value stored on the document. */
  saved: string | null;
  /** Value found on the page by the analysis. */
  page: string | null;
  text: string | null;
  comparable: string | null;
  state?: 'loading' | 'unavailable';
  conflict: boolean;
}

export interface ComparisonRow {
  key: string;
  label: string;
  field?: ComparisonSaveField;
  cells: [ComparisonCell, ComparisonCell];
  result: 'match' | 'differs' | 'unknown';
  /** Informational result that is not counted as a match or difference. */
  note?: string;
}

const PAGE_KEYS: Record<ComparisonSaveField, keyof ComparisonPageValues> = {
  account_identifier: 'account_number',
  invoice_number: 'invoice_number',
  document_amount: 'amount',
  document_due_date: 'due_date',
  document_date: 'date',
};

const FIELDS: { key: string; label: string; field?: ComparisonSaveField }[] = [
  { key: 'title', label: 'Title' },
  { key: 'date', label: 'Document date', field: 'document_date' },
  { key: 'period', label: 'Coverage period' },
  { key: 'account', label: 'Account', field: 'account_identifier' },
  { key: 'amount', label: 'Amount', field: 'document_amount' },
  { key: 'due', label: 'Due date', field: 'document_due_date' },
  { key: 'invoice', label: 'Invoice number', field: 'invoice_number' },
  { key: 'pages', label: 'Pages' },
];

function reviewValue(core: IntakeCore, key: string): string | null {
  const value = core.document.review_fields?.find((item) => item.field_key === key)?.value;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  return String(value).trim() || null;
}

export function documentCurrency(core: IntakeCore): string | null {
  const field = core.document.review_fields?.find((item) => ['currency', 'currency code'].includes(item.name?.trim().toLowerCase()));
  const value = typeof field?.value === 'string' || typeof field?.value === 'number' ? String(field.value) : '';
  if (field?.data_type === 'select') return field.options?.find((option) => String(option.id) === value)?.label ?? null;
  return value || null;
}

function accountEnding(text: string): string | null {
  const clean = text.trim();
  const ending = clean.match(/(?:ending\s+|[*•xX]{2,})([a-zA-Z0-9]{2,8})$/i);
  if (ending) return `Ending ${ending[1]}`;
  const digits = clean.replace(/[\s-]/g, '');
  return /^\d{4,}$/.test(digits) ? `Ending ${digits.slice(-4)}` : null;
}

export function comparable(text: string | null, kind: string): string | null {
  const clean = text?.trim();
  if (!clean) return null;
  if (kind === 'date' || kind === 'due') {
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(clean) ? new Date(`${clean}T00:00:00Z`) : null;
    return parsed && !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === clean ? clean : null;
  }
  if (kind === 'amount') {
    const match = clean.replace(/^[A-Z]{3}\s*/, '').replace(/[$,]/g, '').match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
    if (!match) return null;
    const whole = match[2].replace(/^0+(?=\d)/, '');
    const fraction = (match[3] ?? '').replace(/0+$/, '');
    const sign = match[1] === '-' && (whole !== '0' || fraction) ? '-' : '';
    return `${sign}${whole}.${fraction}`;
  }
  return clean.replace(/\s+/g, ' ').toLocaleLowerCase();
}

// Masked identifiers of different lengths cannot show that two accounts differ.
function canCompare(kind: string, first: string | null, second: string | null): boolean {
  return first !== null && second !== null && (kind !== 'account' || first.length === second.length);
}

function savedValue(core: IntakeCore, key: string): { saved: string | null; comparable: string | null } {
  if (key === 'title') return { saved: core.document.title || null, comparable: comparable(core.document.title, key) };
  if (key === 'date') {
    const created = core.document.created?.slice(0, 10) ?? null;
    return { saved: created, comparable: comparable(created, key) };
  }
  if (key === 'account') {
    const raw = reviewValue(core, 'account_identifier');
    if (!raw) return { saved: null, comparable: null };
    const ending = accountEnding(raw);
    // Never display a full account number.
    return { saved: ending ?? 'On file', comparable: comparable(ending, key) };
  }
  const value = reviewValue(core, key === 'amount' ? 'document_amount' : key === 'due' ? 'document_due_date' : 'invoice_number');
  return { saved: value, comparable: comparable(value, key) };
}

export function buildRows({ ids, metadata, pageCounts, analysis, periodValue, edits = {} }: {
  ids: [number, number];
  metadata: Record<number, MetadataState>;
  pageCounts: Record<number, PageCountState>;
  analysis: ComparisonAnalysis | null;
  periodValue: (id: number) => { text: string; comparable: string | null } | null;
  edits?: Record<string, string>;
}): ComparisonRow[] {
  return FIELDS.map(({ key, label, field }) => {
    const cells = ids.map((id, index): ComparisonCell => {
      const empty: ComparisonCell = { saved: null, page: null, text: null, comparable: null, conflict: false };
      if (key === 'period') {
        const period = periodValue(id);
        return period ? { ...empty, text: period.text, comparable: period.comparable } : empty;
      }
      const state = key === 'pages' ? pageCounts[id] : metadata[id];
      if (!state || state.status !== 'ready') return { ...empty, state: state?.status === 'unavailable' ? 'unavailable' : 'loading' };
      if ('count' in state) return { ...empty, text: String(state.count), comparable: String(state.count) };
      const stored = savedValue(state.core, key);
      const found = field ? analysis?.result[index === 0 ? 'first' : 'second'][PAGE_KEYS[field]] ?? null : null;
      const edit = field ? edits[`${id}:${field}`] : undefined;
      const editedValue = edit !== undefined && key === 'account' ? maskEditedAccount(edit) : edit;
      const page = editedValue ?? found;
      const foundComparable = key === 'account' && page === 'On file' ? null : comparable(page, key);
      return {
        saved: stored.saved,
        page,
        text: editedValue ?? stored.saved ?? found,
        comparable: edit !== undefined ? foundComparable : stored.saved ? stored.comparable : foundComparable,
        conflict: Boolean(stored.saved) && canCompare(key, stored.comparable, foundComparable) && stored.comparable !== foundComparable,
      };
    }) as [ComparisonCell, ComparisonCell];
    const [first, second] = cells;
    const result = !canCompare(key, first.comparable, second.comparable) ? 'unknown'
      : first.comparable === second.comparable ? 'match' : 'differs';
    return { key, label, field, cells, result };
  });
}

function maskEditedAccount(value: string): string {
  const normalized = value.trim().replace(/\s+/g, '');
  const suffix = normalized.match(/([a-zA-Z0-9]{2,4})$/)?.[1];
  if (suffix) return `Ending ${suffix.toUpperCase()}`;
  const characters = normalized.replace(/[^a-zA-Z0-9]/g, '');
  return characters.length > 4 ? `Ending ${characters.slice(-4).toUpperCase()}` : 'On file';
}

function qualityBand(score: number) {
  return score >= 80 ? 'Good' : score >= 60 ? 'Uncertain' : score >= 35 ? 'Review' : 'Poor';
}

export function textQualityRow(ids: [number, number], scores: Record<number, number | null | undefined>): ComparisonRow {
  const cells = ids.map((id): ComparisonCell => {
    const score = scores[id];
    const text = score === undefined ? 'Checking…'
      : score === null ? 'Not checked' : `${Math.round(score)} · ${qualityBand(score)}`;
    return { saved: null, page: null, text, comparable: null, conflict: false };
  }) as [ComparisonCell, ComparisonCell];
  const first = scores[ids[0]];
  const second = scores[ids[1]];
  const note = first == null || second == null ? undefined
    : Math.round(first) === Math.round(second) ? 'Same' : `#${first > second ? ids[0] : ids[1]} better`;
  return { key: 'quality', label: 'Text quality', cells, result: 'unknown', note };
}
