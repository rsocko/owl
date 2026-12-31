import { Check, Pencil, Plus, RefreshCw, Search, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import CurrencyInput from '../CurrencyInput';
import { ACCOUNT_IDENTIFIER_CLASSES, type AccountIdentifierClass } from '../../lib/accountIdentifier';
import { formatDocumentCurrency } from '../../lib/currency';
import { endpoints } from '../../lib/api';
import { useCurrencySettings } from '../CurrencySettings';
import '../../styles/document-workspace-inbox.css';

import type { DetailLayoutSettings, IntakeCore, MetadataDraft, ReviewField, Suggestion, TaxonomyKind, TaxonomyValue } from './documentDetailsModel';
import { suggestionKey } from './documentDetailsModel';
import { TagList } from '../tags/TagPill';
import TagSelect from '../tags/TagSelect';

export type MetadataCheck = 'ml' | 'ai' | 'paperless' | 'owl' | 'both';

function InlineField({ label, value, disabled, children, preview }: {
  label: string;
  value: string;
  disabled: boolean;
  children: ReactNode;
  preview?: ReactNode;
}) {
  const [editing, setEditing] = useState(false);
  const editor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (editing) editor.current?.querySelector<HTMLElement>('input, select, textarea')?.focus();
  }, [editing]);
  return (
    <div className="intake-inline-field">
      {!editing ? (
        <button type="button" className="intake-inline-value" disabled={disabled}
          aria-label={`Edit ${label}: ${value || 'Not set'}`} onClick={() => setEditing(true)}>
          <span>{label}</span>
          <strong>{preview || value || 'Not set'}</strong>
          {!disabled ? <Pencil aria-hidden="true" size={13} /> : null}
        </button>
      ) : null}
      <div ref={editor} hidden={!editing}>{children}</div>
    </div>
  );
}

function SuggestionLinks({
  field,
  suggestions,
  busy,
  onApply,
  onDismiss,
  dismissalDisabled,
  customFieldId,
}: {
  field: Suggestion['field'];
  suggestions: Suggestion[];
  busy: boolean;
  onApply: (suggestion: Suggestion) => void;
  onDismiss?: (keys: string[]) => void;
  dismissalDisabled: boolean;
  customFieldId?: number;
}) {
  const matches = suggestions.filter((suggestion) => suggestion.field === field
    && (field !== 'custom_fields' || suggestion.id === customFieldId));
  if (!matches.length) return null;
  return (
    <div className="intake-field-suggestions" aria-label={`Suggestions for ${field === 'custom_fields' ? matches[0].label || 'document field' : field.replace('_', ' ')}`}>
      <span>Suggested:</span>
      {matches.map((suggestion) => (
        <span className="intake-suggestion" key={`${suggestion.source}-${suggestion.id ?? suggestion.name}`}>
          <button type="button" disabled={busy} onClick={() => onApply(suggestion)}
            title={suggestion.source === 'check_extraction' ? 'OWL check extraction suggestion'
              : suggestion.source === 'correspondent_category' ? 'Linked correspondent category tag'
                : suggestion.source === 'paperless_ai' ? 'Paperless AI suggestion' : 'Paperless suggestion'}>
            {suggestion.name}{suggestion.create ? ' (new)' : suggestion.possible_match ? ' (possible match)' : ''}
          </button>
          <small>{suggestion.source === 'paperless_ml' ? 'Paperless ML'
            : suggestion.source === 'paperless_ai' ? 'Paperless AI'
              : suggestion.source === 'correspondent_category' ? 'Correspondent'
                : 'OWL'}</small>
          {onDismiss ? <button type="button" className="intake-dismiss-suggestion" disabled={dismissalDisabled}
            aria-label={`Dismiss ${suggestion.name} suggestion for ${field === 'custom_fields' ? suggestion.label || 'document field' : field.replace('_', ' ')}`}
            onClick={() => onDismiss([suggestionKey(suggestion)])}>
            <X size={14} aria-hidden="true" />
          </button> : null}
        </span>
      ))}
    </div>
  );
}

function CreatableCombobox({
  label,
  value,
  values,
  disabled,
  onChange,
  onCreate,
}: {
  label: string;
  value: string;
  values: TaxonomyValue[];
  disabled: boolean;
  onChange: (value: string) => void;
  onCreate: (name: string) => Promise<void>;
}) {
  const listboxId = useId();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const selected = values.find((item) => String(item.id) === value);
  const filtered = values
    .filter((item) => item.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    .slice(0, 30);
  const exact = values.some((item) => item.name.trim().toLocaleLowerCase() === query.trim().toLocaleLowerCase());
  const canCreate = Boolean(query.trim() && !exact);
  const optionCount = filtered.length + Number(canCreate);
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const chooseValue = (item: TaxonomyValue) => {
    onChange(String(item.id));
    setQuery('');
    setActiveIndex(-1);
    setOpen(false);
  };
  const createValue = () => {
    if (creating || !canCreate) return;
    setCreating(true);
    void onCreate(query.trim()).finally(() => {
      setCreating(false);
      setOpen(false);
      setQuery('');
      setActiveIndex(-1);
    });
  };
  return (
    <div className="intake-field intake-combobox">
      <label>
        <span>{label}</span>
        <div className="intake-combobox-input">
          <Search aria-hidden="true" size={16} />
          <input
            role="combobox"
            aria-label={label}
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={open && activeIndex >= 0 ? optionId(activeIndex) : undefined}
            aria-expanded={open}
            aria-haspopup="listbox"
            value={open ? query : selected?.name || ''}
            placeholder={`Search ${label.toLowerCase()}…`}
            disabled={disabled}
            onFocus={() => {
              setQuery('');
              setActiveIndex(-1);
              setOpen(true);
            }}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(-1);
              setOpen(true);
            }}
            onBlur={(event) => {
              const input = event.currentTarget;
              window.setTimeout(() => {
                if (document.activeElement !== input) {
                  setOpen(false);
                  setActiveIndex(-1);
                }
              }, 120);
            }}
            onClick={() => setOpen(true)}
            onKeyDown={(event) => {
              if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && open && optionCount) {
                event.preventDefault();
                const direction = event.key === 'ArrowDown' ? 1 : -1;
                setActiveIndex((current) => {
                  if (current < 0) return direction > 0 ? 0 : optionCount - 1;
                  return (current + direction + optionCount) % optionCount;
                });
              } else if (
                event.key === 'Enter'
                && open
                && !creating
                && optionCount
                && (query.trim() || activeIndex >= 0)
              ) {
                event.preventDefault();
                let index = activeIndex;
                if (index < 0) index = filtered.length ? 0 : canCreate ? filtered.length : -1;
                if (index >= 0 && index < filtered.length) chooseValue(filtered[index]);
                else if (index === filtered.length && canCreate) createValue();
              } else if (event.key === 'Escape' && open) {
                event.preventDefault();
                setOpen(false);
                setQuery('');
                setActiveIndex(-1);
              }
            }}
          />
          {value ? (
            <button
              type="button"
              aria-label={`Clear ${label.toLowerCase()}`}
              disabled={disabled}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChange('')}
            >
              <X size={15} />
            </button>
          ) : null}
        </div>
      </label>
      {open ? (
        <div className="intake-combobox-menu" id={listboxId} role="listbox">
          {filtered.map((item, index) => (
            <button
              type="button"
              role="option"
              id={optionId(index)}
              aria-selected={activeIndex === index}
              className={activeIndex === index ? 'is-active' : undefined}
              key={item.id}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => chooseValue(item)}
            >
              <span>{item.name}</span>
              {String(item.id) === value ? <Check size={16} /> : null}
            </button>
          ))}
          {query.trim() && !exact ? (
            <button
              type="button"
              id={optionId(filtered.length)}
              role="option"
              aria-selected={activeIndex === filtered.length}
              className={`intake-create-option${activeIndex === filtered.length ? ' is-active' : ''}`}
              disabled={creating}
              onMouseDown={(event) => event.preventDefault()}
              onClick={createValue}
            >
              <Plus size={16} />
              {creating ? 'Creating…' : `Create “${query.trim()}”`}
            </button>
          ) : null}
          {!filtered.length && (!query.trim() || exact) ? <p>No matching values</p> : null}
        </div>
      ) : null}
    </div>
  );
}

export default function DocumentDetailsFields({
  core, metadata, setMetadata, accountIdentifierClass, setAccountIdentifierClass,
  suggestions, recognizedCorrespondent, checkDirection, suggestionSources, suggestionsCached, suggestionsAvailable, suggestionsStale, loadingSuggestions, suggestionError,
  busyKey, createTaxonomy, applySuggestion, onRefreshSuggestions, metadataCheckNotice, detailLayout, additionalFields = [], draftReset = 0,
  dismissedSuggestions = [], dismissalDisabled = false, onDismissSuggestions,
}: {
  core: IntakeCore;
  metadata: MetadataDraft;
  setMetadata: Dispatch<SetStateAction<MetadataDraft | null>>;
  accountIdentifierClass: AccountIdentifierClass;
  setAccountIdentifierClass: Dispatch<SetStateAction<AccountIdentifierClass>>;
  suggestions: Suggestion[];
  recognizedCorrespondent?: string | null;
  checkDirection?: 'issued' | 'received' | 'unknown';
  suggestionSources: Record<string, { available: boolean; error?: string | null; stale?: boolean; fetched_at?: string }>;
  suggestionsCached: boolean;
  suggestionsAvailable: boolean;
  suggestionsStale: boolean;
  loadingSuggestions: boolean;
  suggestionError: string;
  busyKey: string;
  createTaxonomy: (kind: TaxonomyKind, name: string) => Promise<void>;
  applySuggestion: (suggestion: Suggestion) => Promise<void>;
  dismissedSuggestions?: string[];
  dismissalDisabled?: boolean;
  onDismissSuggestions?: (keys: string[]) => void;
  onRefreshSuggestions?: (check: MetadataCheck) => void;
  metadataCheckNotice?: ReactNode;
  detailLayout?: DetailLayoutSettings | null;
  additionalFields?: ReviewField[];
  draftReset?: number;
}) {
  const { defaultCurrency } = useCurrencySettings();
  const [addedFields, setAddedFields] = useState<string[]>([]);
  const [check, setCheck] = useState<MetadataCheck>('ml');
  const [tagHistory, setTagHistory] = useState<{
    key: string;
    tags?: { id: number; same_type_count: number; count: number }[];
    error?: string;
  } | null>(null);
  const [tagHistoryRetry, setTagHistoryRetry] = useState(0);
  const [checkNumberEdited, setCheckNumberEdited] = useState(false);
  useEffect(() => { setAddedFields([]); }, [core.document.id]);
  useEffect(() => { setCheckNumberEdited(false); }, [core.document.id, core.document.modified, draftReset]);
  const historyKey = `${core.document.id}:${metadata.correspondent}:${metadata.document_type}`;
  useEffect(() => {
    if (!metadata.correspondent || metadata.correspondent === String(core.document.correspondent || '')) return undefined;
    let active = true;
    setTagHistory(null);
    void Promise.resolve().then(() => endpoints.intake.correspondentCommonTags(
      metadata.correspondent, core.document.id, metadata.document_type,
    )).then((result) => {
      if (active) setTagHistory({ key: historyKey, tags: result.tags });
    }).catch((error: unknown) => {
      if (active) setTagHistory({ key: historyKey, error: error instanceof Error ? error.message : 'Please try again.' });
    });
    return () => { active = false; };
  }, [core.document.id, core.document.correspondent, metadata.correspondent, metadata.document_type, historyKey, tagHistoryRetry]);
  const fields = [...(core.document.review_fields || []), ...additionalFields]
    .filter((field) => field.name.trim().toLowerCase() !== 'action status');
  const currencyField = fields.find((field) => ['currency', 'currency code'].includes(field.name.trim().toLowerCase()));
  const currencyValue = currencyField ? metadata.customFields[String(currencyField.field)] : '';
  const documentCurrency = currencyField?.data_type === 'select'
    ? currencyField.options?.find((option) => String(option.id) === currencyValue)?.label || null
    : currencyValue || null;
  const documentType = core.taxonomies.document_types.find((item) => String(item.id) === metadata.document_type)?.name || '';
  const checkFields = fields.filter((field) => field.field_key === 'check_number'
    || /^(?:check|cheque)\s*(?:number|no\.?|#)$/i.test(field.name.trim()));
  const checkField = checkFields.length === 1 ? checkFields[0] : undefined;
  const checkFieldId = checkField ? String(checkField.field) : '';
  const draftCheckNumber = checkFieldId ? metadata.customFields[checkFieldId] || '' : '';
  const originalCheckNumber = checkField?.value == null ? '' : String(checkField.value);
  const extractedCheckNumber = suggestions.find((item) => item.source === 'check_extraction'
    && item.field === 'custom_fields' && item.id === checkField?.field)?.value;
  const extractedTitle = suggestions.find((item) => item.source === 'check_extraction' && item.field === 'title');
  const numberFromTitle = extractedTitle?.value?.match(/ - Check #(\S+)$/)?.[1];
  const checkNumberChanged = checkNumberEdited || draftCheckNumber !== originalCheckNumber;
  const correspondentChanged = metadata.correspondent !== String(core.document.correspondent || '');
  const checkNumber = checkNumberChanged ? draftCheckNumber : (draftCheckNumber || extractedCheckNumber || numberFromTitle || '');
  const correspondentName = core.taxonomies.correspondents.find((item) => String(item.id) === metadata.correspondent)?.name;
  const isPaidCheck = /\b(?:checks?|cheques?)\b.*\bpaid\b|\bpaid\b.*\b(?:checks?|cheques?)\b/i.test(documentType);
  const updateCheckTitle = (isPaidCheck || checkDirection === 'issued')
    && (correspondentChanged || checkNumberChanged);
  const checkTitle = updateCheckTitle && correspondentName && checkNumber
    ? `${correspondentName} - Check #${checkNumber}` : '';
  const titleSuggestions = updateCheckTitle
    ? [...suggestions.filter((item) => !(item.source === 'check_extraction' && item.field === 'title')),
      ...(checkTitle && checkTitle !== metadata.title
        ? [{ field: 'title' as const, source: 'check_extraction' as const, name: checkTitle, value: checkTitle }] : [])]
    : suggestions;
  const isUnapplied = (suggestion: Suggestion) => {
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
  };
  const visibleSuggestions = suggestions.filter(isUnapplied);
  const visibleTitleSuggestions = titleSuggestions.filter(isUnapplied);
  const historicalTags = tagHistory?.key === historyKey && metadata.correspondent
    && metadata.correspondent !== String(core.document.correspondent || '') ? tagHistory : null;
  const dismissibleHistoricalTags = historicalTags?.tags?.filter((item) => {
    const tag = core.taxonomies.tags.find((value) => value.id === item.id);
    return tag && tag.name.trim().toLowerCase() !== 'inbox'
      && !metadata.tags.includes(String(item.id))
      && !dismissedSuggestions.includes(suggestionKey({ field: 'tags', source: 'correspondent_category', id: item.id, name: tag.name }))
      && !suggestions.some((suggestion) => suggestion.field === 'tags' && suggestion.id === item.id
        && !(correspondentChanged && suggestion.source === 'correspondent_category'));
  }).sort((a, b) => (b.same_type_count || b.count) - (a.same_type_count || a.count));
  const visibleHistoricalTags = dismissibleHistoricalTags?.slice(0, 5);
  const dismissibleKeys = Array.from(new Set([
    ...suggestions,
    ...titleSuggestions,
  ].map(suggestionKey).concat((dismissibleHistoricalTags || []).map((item) =>
    suggestionKey({ field: 'tags', source: 'correspondent_category', id: item.id, name: '' })))));
  const hasVisibleSuggestions = visibleSuggestions.length > 0 || visibleTitleSuggestions.length > 0
    || Boolean(visibleHistoricalTags?.length);
  const financialDocument = /invoice|bill|statement|check|cheque/i.test(documentType);
  const medicalDocument = /eob|medical|insurance|hospital|provider/i.test(documentType);
  const isFocused = (field: typeof fields[number]) => field.field_key === 'account_identifier'
    || (financialDocument && ['document_amount', 'document_due_date', 'invoice_number'].includes(field.field_key || ''))
    || (medicalDocument && [
      'patient_name',
      'provider_name',
      'date_of_service',
      'date_of_service_end',
      'patient_responsibility',
      'claim_number',
    ].includes(field.field_key || ''))
    || (/\b(?:check|cheque)\b/i.test(documentType) && /\b(?:check|cheque)\s*(?:number|no\.?|#)/i.test(field.name));
  const hasStoredValue = (field: ReviewField) => field.value != null && field.value !== ''
    && (!Array.isArray(field.value) || field.value.length > 0);
  const visibleField = (field: typeof fields[number]) => isFocused(field)
    || Boolean(metadata.customFields[String(field.field)])
    || hasStoredValue(field)
    || suggestions.some((suggestion) => suggestion.field === 'custom_fields' && suggestion.id === field.field)
    || addedFields.includes(String(field.field));
  const configuredGroups = detailLayout?.detail_document_types.find(
    (rule) => String(rule.subject_id) === metadata.document_type,
  )?.groups ?? (detailLayout?.detail_default_configured ? detailLayout.detail_default : null);
  const assignedVisible = new Set(configuredGroups?.filter((group) => group.visible).flatMap((group) => group.field_ids) || []);
  const populatedOrRequested = (field: ReviewField) => Boolean(metadata.customFields[String(field.field)])
    || hasStoredValue(field)
    || suggestions.some((suggestion) => suggestion.field === 'custom_fields' && suggestion.id === field.field)
    || addedFields.includes(String(field.field));
  const otherFields = configuredGroups
    ? fields.filter((field) => !assignedVisible.has(field.field) && populatedOrRequested(field))
    : fields.filter((field) => !isFocused(field) && visibleField(field));
  const groups = configuredGroups
    ? configuredGroups.filter((group) => group.visible).map((group) => ({
      id: group.id,
      title: group.name,
      fields: group.field_ids.map((id) => fields.find((field) => field.field === id)).filter((field): field is ReviewField => Boolean(field)),
      open: true,
    }))
    : [{ id: 'focused', title: 'Document fields', fields: fields.filter((field) => isFocused(field)), open: true }];
  const addable = fields.filter((field) => field.editable && !(configuredGroups
    ? assignedVisible.has(field.field) || populatedOrRequested(field)
    : visibleField(field)));
  const nameFor = (values: TaxonomyValue[], id: string) => values.find((item) => String(item.id) === id)?.name || '';
  const customDisplay = (field: typeof fields[number]) => {
    const value = metadata.customFields[String(field.field)] || '';
    if (field.data_type === 'select') return field.options?.find((option) => String(option.id) === value)?.label || value;
    if (field.data_type === 'boolean') return value === 'true' ? 'Yes' : value === 'false' ? 'No' : '';
    if (field.field_key === 'document_amount' && value) return formatDocumentCurrency(value, documentCurrency, defaultCurrency) || value;
    return value;
  };
  return (
                      <div className="intake-metadata-panel">
                        {onRefreshSuggestions ? <div className="intake-metadata-check">
                          <label>Check with
                            <select value={check} disabled={loadingSuggestions || Boolean(busyKey)} onChange={(event) => setCheck(event.target.value as MetadataCheck)}>
                              <option value="ml">Paperless ML only</option>
                              <option value="ai">Paperless AI only</option>
                              <option value="both">Paperless AI/ML and OWL AI</option>
                              <option value="paperless">Paperless AI/ML only</option>
                              <option value="owl">OWL AI only</option>
                            </select>
                          </label>
                          <button type="button" className="btn intake-refresh-suggestions"
                            aria-busy={busyKey === 'refresh'}
                            disabled={loadingSuggestions || Boolean(busyKey)} onClick={() => onRefreshSuggestions(check)}>
                            <RefreshCw size={15} aria-hidden="true" className={busyKey === 'refresh' ? 'intake-spin' : undefined} />
                            {busyKey === 'refresh' ? 'Checking metadata…' : 'Re-check metadata'}
                          </button>
                          {onDismissSuggestions && hasVisibleSuggestions ? <button type="button" className="btn"
                            disabled={dismissalDisabled || Boolean(metadata.correspondent && correspondentChanged && !historicalTags)}
                            title="Dismiss suggestions without changing stored document values"
                            onClick={() => onDismissSuggestions(dismissibleKeys)}>
                            Dismiss all suggestions
                          </button> : null}
                        </div> : null}
                        {busyKey === 'refresh' ? <div className="intake-inline-state" role="status">
                          Checking metadata. This may take a while; wait for the result before editing.
                        </div> : metadataCheckNotice}
                        {loadingSuggestions ? <div className="intake-inline-state" role="status"><RefreshCw className="intake-spin" size={15} aria-hidden="true" /> Loading Paperless suggestions…</div> : null}
                        {suggestionError ? <div className="intake-inline-error" role="alert">Suggestions unavailable: {suggestionError}</div> : null}
                        {!loadingSuggestions && !suggestionError && !suggestionsAvailable ? (
                          <div className="intake-inline-state">No saved Paperless suggestions. Choose a source and re-check metadata.</div>
                        ) : null}
                        {!loadingSuggestions && !suggestionError && suggestionsAvailable && suggestionsCached ? (
                          <div className="intake-inline-state">
                            {suggestionsStale ? 'Saved Paperless suggestions may be out of date. Re-check metadata to update them.' : 'Showing saved Paperless suggestions.'}
                          </div>
                        ) : null}
                        {!loadingSuggestions && !suggestionError && suggestionsAvailable && !visibleSuggestions.length && !visibleTitleSuggestions.length ? (
                          <div className="intake-inline-state">
                            No unapplied suggestions.
                          </div>
                        ) : null}
                        {Object.entries(suggestionSources).filter(([, state]) => !state.available).map(([source, state]) =>
                          <div className="intake-inline-error" role="status" key={source}>
                            {source === 'paperless_ml' ? 'Paperless ML' : source === 'paperless_ai' ? 'Paperless AI' : source} unavailable: {state.error || 'Check the source and retry.'}
                          </div>)}
                        {Object.entries(suggestionSources).filter(([source, state]) =>
                          (source === 'paperless_ml' || source === 'paperless_ai') && state.available).map(([source, state]) =>
                          <div className="intake-inline-state" key={source}>
                            {source === 'paperless_ml' ? 'Paperless ML' : 'Paperless AI'}: {state.stale ? 'potentially out of date' : 'current'}
                            {state.fetched_at ? ` · checked ${new Date(`${state.fetched_at}Z`).toLocaleString()}` : ''}
                          </div>)}

                        <div className="intake-form-grid">
                          <div>
                            <InlineField label="Title" value={metadata.title} disabled={!core.write_enabled}>
                              <label className="intake-field"><span>Title</span>
                                <input value={metadata.title} disabled={!core.write_enabled} onChange={(event) => setMetadata({ ...metadata, title: event.target.value })} />
                              </label>
                            </InlineField>
                            <SuggestionLinks field="title" suggestions={visibleTitleSuggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} onDismiss={onDismissSuggestions} dismissalDisabled={dismissalDisabled} />
                          </div>
                          <div>
                            <InlineField label="Document type" value={nameFor(core.taxonomies.document_types, metadata.document_type)} disabled={!core.write_enabled}>
                            <CreatableCombobox label="Document type" value={metadata.document_type} values={core.taxonomies.document_types} disabled={!core.write_enabled} onChange={(value) => setMetadata({ ...metadata, document_type: value })} onCreate={(name) => createTaxonomy('document_type', name)} />
                            </InlineField>
                            <SuggestionLinks field="document_type" suggestions={visibleSuggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} onDismiss={onDismissSuggestions} dismissalDisabled={dismissalDisabled} />
                          </div>
                          <div>
                            <InlineField label="Document date" value={metadata.created} disabled={!core.write_enabled}>
                              <label className="intake-field"><span>Document date</span>
                                <input type="date" value={metadata.created} disabled={!core.write_enabled} onChange={(event) => setMetadata({ ...metadata, created: event.target.value })} />
                              </label>
                            </InlineField>
                            <SuggestionLinks field="created" suggestions={visibleSuggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} onDismiss={onDismissSuggestions} dismissalDisabled={dismissalDisabled} />
                          </div>
                          <div>
                            <InlineField label="Correspondent" value={nameFor(core.taxonomies.correspondents, metadata.correspondent)} disabled={!core.write_enabled}>
                            <CreatableCombobox label="Correspondent" value={metadata.correspondent} values={core.taxonomies.correspondents} disabled={!core.write_enabled} onChange={(value) => setMetadata({ ...metadata, correspondent: value })} onCreate={(name) => createTaxonomy('correspondent', name)} />
                            </InlineField>
                            {recognizedCorrespondent ? <div className="intake-field-suggestions"><span>Read from check: {recognizedCorrespondent}</span></div> : null}
                            <SuggestionLinks field="correspondent" suggestions={visibleSuggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} onDismiss={onDismissSuggestions} dismissalDisabled={dismissalDisabled} />
                          </div>
                        </div>
                        <details className="intake-storage-path">
                          <summary>Storage path</summary>
                          <InlineField label="Storage path" value={nameFor(core.taxonomies.storage_paths, metadata.storage_path)} disabled={!core.write_enabled}>
                            <CreatableCombobox label="Storage path" value={metadata.storage_path} values={core.taxonomies.storage_paths} disabled={!core.write_enabled} onChange={(value) => setMetadata({ ...metadata, storage_path: value })} onCreate={(name) => createTaxonomy('storage_path', name)} />
                          </InlineField>
                          <SuggestionLinks field="storage_path" suggestions={visibleSuggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} onDismiss={onDismissSuggestions} dismissalDisabled={dismissalDisabled} />
                        </details>

                        <InlineField label="Tags" value={metadata.tags.map((id) => nameFor(core.taxonomies.tags, id)).filter(Boolean).join(', ')} disabled={!core.write_enabled}
                          preview={metadata.tags.length ? <TagList tags={metadata.tags.map(Number)} catalog={core.taxonomies.tags} size="md" /> : undefined}>
                          <section className="intake-tags">
                            <div className="intake-field-label">Tags</div>
                            <TagSelect multi ariaLabel="Add tag" placeholder="Find or create a tag…" catalog={core.taxonomies.tags}
                              value={metadata.tags} disabled={!core.write_enabled}
                              onChange={(tags) => setMetadata({ ...metadata, tags })} onCreate={(name) => createTaxonomy('tag', name)} />
                          </section>
                        </InlineField>
                        <SuggestionLinks field="tags" suggestions={correspondentChanged
                          ? visibleSuggestions.filter((item) => item.source !== 'correspondent_category') : visibleSuggestions}
                          busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} onDismiss={onDismissSuggestions} dismissalDisabled={dismissalDisabled} />
                        {metadata.correspondent && correspondentChanged && !historicalTags
                          ? <p role="status" className="text-muted">Checking common tags…</p> : null}
                        {historicalTags?.error ? <p role="alert">Common tags unavailable: {historicalTags.error}{' '}
                          <button type="button" onClick={() => setTagHistoryRetry((value) => value + 1)}>Retry</button>
                        </p> : null}
                        {visibleHistoricalTags?.length ? (
                          <div className="intake-field-suggestions intake-tag-suggestions" aria-label="Common tag suggestions">
                            {visibleHistoricalTags.map((item) => {
                              const tag = core.taxonomies.tags.find((value) => value.id === item.id)!;
                              const count = item.same_type_count || item.count;
                              const context = item.same_type_count ? 'of this type' : 'for this correspondent';
                              return <span className="intake-suggestion" key={item.id}><button type="button" disabled={!core.write_enabled}
                                title={`Used on ${count} ${count === 1 ? 'document' : 'documents'} ${context}`}
                                onClick={() => setMetadata((current) => current
                                  ? { ...current, tags: Array.from(new Set([...current.tags, String(item.id)])) } : current)}>
                                {tag.name} ({count})
                              </button>{onDismissSuggestions ? <button type="button" className="intake-dismiss-suggestion" disabled={dismissalDisabled}
                                aria-label={`Dismiss ${tag.name} suggestion for tags`}
                                onClick={() => onDismissSuggestions([suggestionKey({ field: 'tags', source: 'correspondent_category', id: item.id, name: tag.name })])}>
                                <X size={14} aria-hidden="true" />
                              </button> : null}</span>;
                            })}
                          </div>
                        ) : null}

                        {fields.length ? (
                          <>
                          {[...groups, { id: 'other', title: 'Other fields', fields: otherFields, open: Boolean(otherFields.length && detailLayout !== undefined) }].map((group, index, allGroups) => (
                          <details className="intake-field-group" key={`${index}-${group.id}`}
                            open={group.open || group.fields.some((field) => suggestions.some(
                              (suggestion) => suggestion.field === 'custom_fields' && suggestion.id === field.field,
                            )) || undefined}>
                            <summary><span>{group.title}</span>
                            {index === allGroups.length - 1 && addable.length ? (
                              <label className="intake-add-field" onClick={(event) => event.stopPropagation()}>
                                <span>Add field </span>
                                <select value="" disabled={!core.write_enabled} onChange={(event) => {
                                  if (event.target.value) {
                                    setAddedFields((current) => [...current, event.target.value]);
                                    const group = event.currentTarget.closest('details');
                                    if (group) group.open = true;
                                  }
                                }}>
                                  <option value="">Choose an existing field…</option>
                                  {addable.map((field) => <option key={field.field} value={field.field}>{field.name}</option>)}
                                </select>
                              </label>
                            ) : null}
                            </summary>
                          <div className="intake-form-grid intake-review-fields">
                            {group.fields.map((field) => field.editable ? (
                              <div key={field.field}>
                              <InlineField label={field.name} value={customDisplay(field)} disabled={!core.write_enabled}>
                              {field.field_key === 'account_identifier' ? (
                                <div className="intake-field" key={field.field}>
                                  <label className="intake-field-label" htmlFor={`review-field-${field.field}`}>
                                    {field.name}
                                  </label>
                                  <input
                                    id={`review-field-${field.field}`}
                                    value={metadata.customFields[String(field.field)] || ''}
                                    disabled={!core.write_enabled}
                                    onChange={(event) => setMetadata({
                                      ...metadata,
                                      customFields: {
                                        ...metadata.customFields,
                                        [String(field.field)]: event.target.value,
                                      },
                                    })}
                                  />
                                  <label className="intake-field-label" htmlFor={`review-field-class-${field.field}`}>
                                    Identifier type
                                  </label>
                                  <select
                                    id={`review-field-class-${field.field}`}
                                    value={accountIdentifierClass}
                                    disabled={!core.write_enabled}
                                    onChange={(event) =>
                                      setAccountIdentifierClass(event.target.value as AccountIdentifierClass)
                                    }
                                  >
                                    {ACCOUNT_IDENTIFIER_CLASSES.map((option) => (
                                      <option key={option.value} value={option.value}>
                                        {option.label}
                                      </option>
                                    ))}
                                  </select>
                                  <small>
                                    {field.recovered_from_document
                                      ? 'Recovered from document text. Save changes to replace the masked Paperless value.'
                                      : 'The full value is stored exactly in Paperless.'}
                                  </small>
                                </div>
                              ) : (
                                <label className="intake-field" key={field.field}>
                                  <span>{field.name}</span>
                                  {field.name === 'Document Amount' ? (
                                    <CurrencyInput
                                      label={field.name}
                                      currency={documentCurrency}
                                      value={metadata.customFields[String(field.field)] || ''}
                                      disabled={!core.write_enabled}
                                      allowNegative
                                      className="intake-currency-input"
                                      onChange={(value) => setMetadata({ ...metadata, customFields: { ...metadata.customFields, [String(field.field)]: value } })}
                                    />
                                  ) : field.data_type === 'select' ? (
                                    <select value={metadata.customFields[String(field.field)] || ''} disabled={!core.write_enabled}
                                      onChange={(event) => setMetadata({ ...metadata, customFields: { ...metadata.customFields, [String(field.field)]: event.target.value } })}>
                                      <option value="">Not set</option>
                                      {(field.options || []).map((option) => <option key={String(option.id)} value={String(option.id)}>{option.label}</option>)}
                                    </select>
                                  ) : field.data_type === 'boolean' ? (
                                    <select value={metadata.customFields[String(field.field)] || ''} disabled={!core.write_enabled}
                                      onChange={(event) => setMetadata({ ...metadata, customFields: { ...metadata.customFields, [String(field.field)]: event.target.value } })}>
                                      <option value="">Not set</option>
                                      <option value="true">Yes</option>
                                      <option value="false">No</option>
                                    </select>
                                  ) : field.data_type === 'longtext' ? (
                                    <textarea value={metadata.customFields[String(field.field)] || ''} disabled={!core.write_enabled}
                                      onChange={(event) => setMetadata({ ...metadata, customFields: { ...metadata.customFields, [String(field.field)]: event.target.value } })} />
                                  ) : (
                                    <input
                                      type={field.data_type === 'date' ? 'date' : ['float', 'decimal', 'integer'].includes(field.data_type || '') ? 'number' : field.data_type === 'url' ? 'url' : 'text'}
                                      step={['float', 'decimal'].includes(field.data_type || '') ? 'any' : undefined}
                                      value={metadata.customFields[String(field.field)] || ''}
                                      disabled={!core.write_enabled}
                                      onChange={(event) => {
                                        if (field.field === checkField?.field) setCheckNumberEdited(true);
                                        setMetadata({ ...metadata, customFields: { ...metadata.customFields, [String(field.field)]: event.target.value } });
                                      }}
                                    />
                                  )}
                                  {field.data_type === 'documentlink' ? <small>Document IDs, separated by commas.</small> : null}
                                </label>
                              )}
                              </InlineField>
                              <SuggestionLinks field="custom_fields" customFieldId={field.field}
                                suggestions={visibleSuggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')}
                                onApply={(suggestion) => void applySuggestion(suggestion)} onDismiss={onDismissSuggestions} dismissalDisabled={dismissalDisabled} />
                              </div>
                            ) : (
                              <div className="intake-readonly-field" key={field.field}>
                                <span>{field.name}{field.audit ? ' · audit' : ''}</span>
                                <strong>{Array.isArray(field.value) ? field.value.join(', ') : String(field.value ?? 'Not set')}</strong>
                              </div>
                            ))}
                          </div>
                          </details>
                          ))}
                          </>
                        ) : null}
                      </div>
  );
}
