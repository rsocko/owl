import { Check, ChevronRight, Pencil, Plus, RefreshCw, Search, X } from 'lucide-react';
import { useEffect, useId, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import CurrencyInput from '../CurrencyInput';
import { ACCOUNT_IDENTIFIER_CLASSES, type AccountIdentifierClass } from '../../lib/accountIdentifier';
import { formatDocumentCurrency } from '../../lib/currency';
import { endpoints } from '../../lib/api';
import { useCurrencySettings } from '../CurrencySettings';
import '../../styles/document-workspace-inbox.css';

import type { DetailLayoutSettings, IntakeCore, MetadataDraft, ReviewField, Suggestion, TaxonomyKind, TaxonomyValue } from './documentDetailsModel';
import { contrastText, normalizeTagColour } from './documentDetailsModel';

export type MetadataCheck = 'paperless' | 'owl' | 'both';

function tagHierarchy(name: string): { parents: string[]; leaf: string } {
  const parts = name.split(/\s*(?:::|\/|>|›)\s*/).filter(Boolean);
  return { parents: parts.slice(0, -1), leaf: parts.at(-1) || name };
}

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
  customFieldId,
}: {
  field: Suggestion['field'];
  suggestions: Suggestion[];
  busy: boolean;
  onApply: (suggestion: Suggestion) => void;
  customFieldId?: number;
}) {
  const matches = suggestions.filter((suggestion) => suggestion.field === field
    && (field !== 'custom_fields' || suggestion.id === customFieldId));
  if (!matches.length) return null;
  return (
    <div className="intake-field-suggestions" aria-label={`Suggestions for ${field === 'custom_fields' ? matches[0].label || 'document field' : field.replace('_', ' ')}`}>
      <span>Suggested:</span>
      {matches.map((suggestion) => (
        <button
          type="button"
          key={`${suggestion.source}-${suggestion.id ?? suggestion.name}`}
          disabled={busy}
          onClick={() => onApply(suggestion)}
          title={suggestion.source === 'check_extraction' ? 'OWL check extraction suggestion'
            : suggestion.source === 'correspondent_category' ? 'Linked correspondent category tag'
              : suggestion.source === 'paperless_ai' ? 'Paperless AI suggestion' : 'Paperless suggestion'}
        >
          {suggestion.name}{suggestion.create ? ' (new)' : suggestion.possible_match ? ' (possible match)' : ''}
        </button>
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

function TagPicker({
  selectedIds,
  values,
  disabled,
  onChange,
  onCreate,
}: {
  selectedIds: string[];
  values: TaxonomyValue[];
  disabled: boolean;
  onChange: (values: string[]) => void;
  onCreate: (name: string) => Promise<void>;
}) {
  const listboxId = useId();
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [creating, setCreating] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  const available = values
    .filter((tag) => !selectedIds.includes(String(tag.id)))
    .filter((tag) => tag.name.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    .slice(0, 40);
  const exact = values.some((tag) => tag.name.trim().toLocaleLowerCase() === query.trim().toLocaleLowerCase());
  const canCreate = Boolean(query.trim() && !exact);
  const optionCount = available.length + Number(canCreate);
  const optionId = (index: number) => `${listboxId}-option-${index}`;
  const chooseTag = (tag: TaxonomyValue) => {
    onChange([...selectedIds, String(tag.id)]);
    setQuery('');
    setActiveIndex(-1);
  };
  const createTag = () => {
    if (creating || !canCreate) return;
    setCreating(true);
    void onCreate(query.trim()).finally(() => {
      setCreating(false);
      setOpen(false);
      setQuery('');
      setActiveIndex(-1);
    });
  };
  const renderOption = (tag: TaxonomyValue, index?: number) => {
    const hierarchy = tagHierarchy(tag.name);
    const colour = normalizeTagColour(tag);
    return (
      <button
        type="button"
        role="option"
        id={index == null ? undefined : optionId(index)}
        aria-selected={index != null && activeIndex === index}
        className={index != null && activeIndex === index ? 'is-active' : undefined}
        key={tag.id}
        onMouseDown={(event) => event.preventDefault()}
        onClick={() => chooseTag(tag)}
      >
        <i style={{ backgroundColor: colour || undefined }} />
        <span className="intake-tag-option">
          {hierarchy.parents.length ? <small>{hierarchy.parents.join(' / ')}</small> : null}
          <strong>{hierarchy.leaf}</strong>
        </span>
        {hierarchy.parents.length ? <ChevronRight size={15} /> : null}
      </button>
    );
  };
  const roots = [...new Set(available.map((tag) => tagHierarchy(tag.name).parents[0]).filter(Boolean))];
  return (
    <section className="intake-tags">
      <div className="intake-field-label">Tags</div>
      <div className="intake-combobox intake-tag-combobox">
        <div className="intake-tag-control">
          {selectedIds.map((tagId) => {
            const tag = values.find((item) => String(item.id) === tagId);
            if (!tag) return null;
            const colour = normalizeTagColour(tag);
            return (
              <span
                className="intake-tag-pill"
                key={tagId}
                title={tag.name}
                style={{
                  backgroundColor: colour || undefined,
                  borderColor: colour || undefined,
                  color: contrastText(colour),
                }}
              >
                {tagHierarchy(tag.name).leaf}
                <button
                  type="button"
                  aria-label={`Remove ${tag.name}`}
                  disabled={disabled}
                  onClick={() => onChange(selectedIds.filter((value) => value !== tagId))}
                >
                  <X size={13} />
                </button>
              </span>
            );
          })}
          <Search aria-hidden="true" size={16} />
          <input
            role="combobox"
            aria-label="Add tag"
            aria-autocomplete="list"
            aria-controls={listboxId}
            aria-activedescendant={open && query.trim() && activeIndex >= 0 ? optionId(activeIndex) : undefined}
            aria-expanded={open}
            value={query}
            placeholder="Find or create a tag…"
            disabled={disabled}
            onFocus={() => setOpen(true)}
            onChange={(event) => {
              setQuery(event.target.value);
              setActiveIndex(-1);
              setOpen(true);
            }}
            onBlur={(event) => {
              const input = event.currentTarget;
              window.setTimeout(() => { if (document.activeElement !== input) setOpen(false); }, 120);
            }}
            onClick={() => setOpen(true)}
            onKeyDown={(event) => {
              if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && query.trim() && optionCount) {
                event.preventDefault();
                const direction = event.key === 'ArrowDown' ? 1 : -1;
                setActiveIndex((current) => {
                  if (current < 0) return direction > 0 ? 0 : optionCount - 1;
                  return (current + direction + optionCount) % optionCount;
                });
              } else if (event.key === 'Enter' && query.trim()) {
                event.preventDefault();
                let index = activeIndex;
                if (index < 0) index = available.length ? 0 : canCreate ? available.length : -1;
                if (index >= 0) {
                  if (index < available.length) chooseTag(available[index]);
                  else createTag();
                }
              } else if (event.key === 'Escape' && open) {
                event.preventDefault();
                setOpen(false);
                setActiveIndex(-1);
              }
            }}
          />
        </div>
        {open ? (
          <div className="intake-combobox-menu" id={listboxId} role="listbox">
            {query.trim() ? available.map(renderOption) : (
              <>
                {available.filter((tag) => !tagHierarchy(tag.name).parents.length).map((tag) => renderOption(tag))}
                {roots.map((root) => (
                  <details key={root} onMouseDown={(event) => event.preventDefault()}>
                    <summary>{root}</summary>
                    {available.filter((tag) => tagHierarchy(tag.name).parents[0] === root).map((tag) => renderOption(tag))}
                  </details>
                ))}
              </>
            )}
            {canCreate ? (
              <button
                type="button"
                id={optionId(available.length)}
                role="option"
                aria-selected={activeIndex === available.length}
                className={`intake-create-option${activeIndex === available.length ? ' is-active' : ''}`}
                disabled={creating}
                onMouseDown={(event) => event.preventDefault()}
                onClick={createTag}
              >
                <Plus size={16} />
                {creating ? 'Creating…' : `Create “${query.trim()}”`}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </section>
  );
}

export default function DocumentDetailsFields({
  core, metadata, setMetadata, accountIdentifierClass, setAccountIdentifierClass,
  suggestions, recognizedCorrespondent, checkDirection, suggestionSources, suggestionsCached, suggestionsAvailable, suggestionsStale, loadingSuggestions, suggestionError,
  busyKey, createTaxonomy, applySuggestion, onRefreshSuggestions, metadataCheckNotice, detailLayout, additionalFields = [], draftReset = 0,
}: {
  core: IntakeCore;
  metadata: MetadataDraft;
  setMetadata: Dispatch<SetStateAction<MetadataDraft | null>>;
  accountIdentifierClass: AccountIdentifierClass;
  setAccountIdentifierClass: Dispatch<SetStateAction<AccountIdentifierClass>>;
  suggestions: Suggestion[];
  recognizedCorrespondent?: string | null;
  checkDirection?: 'issued' | 'received' | 'unknown';
  suggestionSources: Record<string, { available: boolean; error?: string | null }>;
  suggestionsCached: boolean;
  suggestionsAvailable: boolean;
  suggestionsStale: boolean;
  loadingSuggestions: boolean;
  suggestionError: string;
  busyKey: string;
  createTaxonomy: (kind: TaxonomyKind, name: string) => Promise<void>;
  applySuggestion: (suggestion: Suggestion) => Promise<void>;
  onRefreshSuggestions?: (check: MetadataCheck) => void;
  metadataCheckNotice?: ReactNode;
  detailLayout?: DetailLayoutSettings | null;
  additionalFields?: ReviewField[];
  draftReset?: number;
}) {
  const { defaultCurrency } = useCurrencySettings();
  const [addedFields, setAddedFields] = useState<string[]>([]);
  const [check, setCheck] = useState<MetadataCheck>('both');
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
  const historicalTags = tagHistory?.key === historyKey && metadata.correspondent
    && metadata.correspondent !== String(core.document.correspondent || '') ? tagHistory : null;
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
                        </div> : null}
                        {busyKey === 'refresh' ? <div className="intake-inline-state" role="status">
                          Checking metadata. This may take a while; wait for the result before editing.
                        </div> : metadataCheckNotice}
                        {loadingSuggestions ? <div className="intake-inline-state" role="status"><RefreshCw className="intake-spin" size={15} aria-hidden="true" /> Loading Paperless suggestions…</div> : null}
                        {suggestionError ? <div className="intake-inline-error" role="alert">Suggestions unavailable: {suggestionError}</div> : null}
                        {!loadingSuggestions && !suggestionError && !suggestionsAvailable ? (
                          <div className="intake-inline-state">No saved Paperless suggestions. Select Paperless and re-check metadata to get suggestions.</div>
                        ) : null}
                        {!loadingSuggestions && !suggestionError && suggestionsAvailable && suggestionsCached ? (
                          <div className="intake-inline-state">
                            {suggestionsStale ? 'Saved Paperless suggestions may be out of date. Re-check metadata to update them.' : 'Showing saved Paperless suggestions.'}
                          </div>
                        ) : null}
                        {!loadingSuggestions && !suggestionError && suggestionsAvailable && !suggestions.length ? (
                          <div className="intake-inline-state">
                            No unapplied suggestions.
                          </div>
                        ) : null}
                        {!loadingSuggestions && !suggestionError && Object.values(suggestionSources).some((state) => !state.available)
                          ? <div className="intake-inline-state">One or more suggestion services are unavailable.</div> : null}

                        <div className="intake-form-grid">
                          <div>
                            <InlineField label="Title" value={metadata.title} disabled={!core.write_enabled}>
                              <label className="intake-field"><span>Title</span>
                                <input value={metadata.title} disabled={!core.write_enabled} onChange={(event) => setMetadata({ ...metadata, title: event.target.value })} />
                              </label>
                            </InlineField>
                            <SuggestionLinks field="title" suggestions={titleSuggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} />
                          </div>
                          <div>
                            <InlineField label="Document type" value={nameFor(core.taxonomies.document_types, metadata.document_type)} disabled={!core.write_enabled}>
                            <CreatableCombobox label="Document type" value={metadata.document_type} values={core.taxonomies.document_types} disabled={!core.write_enabled} onChange={(value) => setMetadata({ ...metadata, document_type: value })} onCreate={(name) => createTaxonomy('document_type', name)} />
                            </InlineField>
                            <SuggestionLinks field="document_type" suggestions={suggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} />
                          </div>
                          <div>
                            <InlineField label="Document date" value={metadata.created} disabled={!core.write_enabled}>
                              <label className="intake-field"><span>Document date</span>
                                <input type="date" value={metadata.created} disabled={!core.write_enabled} onChange={(event) => setMetadata({ ...metadata, created: event.target.value })} />
                              </label>
                            </InlineField>
                            <SuggestionLinks field="created" suggestions={suggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} />
                          </div>
                          <div>
                            <InlineField label="Correspondent" value={nameFor(core.taxonomies.correspondents, metadata.correspondent)} disabled={!core.write_enabled}>
                            <CreatableCombobox label="Correspondent" value={metadata.correspondent} values={core.taxonomies.correspondents} disabled={!core.write_enabled} onChange={(value) => setMetadata({ ...metadata, correspondent: value })} onCreate={(name) => createTaxonomy('correspondent', name)} />
                            </InlineField>
                            {recognizedCorrespondent ? <div className="intake-field-suggestions"><span>Read from check: {recognizedCorrespondent}</span></div> : null}
                            <SuggestionLinks field="correspondent" suggestions={suggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} />
                          </div>
                        </div>
                        <details className="intake-storage-path">
                          <summary>Storage path</summary>
                          <InlineField label="Storage path" value={nameFor(core.taxonomies.storage_paths, metadata.storage_path)} disabled={!core.write_enabled}>
                            <CreatableCombobox label="Storage path" value={metadata.storage_path} values={core.taxonomies.storage_paths} disabled={!core.write_enabled} onChange={(value) => setMetadata({ ...metadata, storage_path: value })} onCreate={(name) => createTaxonomy('storage_path', name)} />
                          </InlineField>
                          <SuggestionLinks field="storage_path" suggestions={suggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} />
                        </details>

                        <InlineField label="Tags" value={metadata.tags.map((id) => nameFor(core.taxonomies.tags, id)).filter(Boolean).join(', ')} disabled={!core.write_enabled}
                          preview={metadata.tags.length ? metadata.tags.map((id) => {
                            const tag = core.taxonomies.tags.find((item) => String(item.id) === id);
                            if (!tag) return null;
                            const colour = normalizeTagColour(tag);
                            return <span className="intake-tag-pill" key={id} title={tag.name}
                              style={{ backgroundColor: colour || undefined, borderColor: colour || undefined, color: contrastText(colour) }}>
                              {tagHierarchy(tag.name).leaf}
                            </span>;
                          }) : undefined}>
                          <TagPicker selectedIds={metadata.tags} values={core.taxonomies.tags} disabled={!core.write_enabled} onChange={(tags) => setMetadata({ ...metadata, tags })} onCreate={(name) => createTaxonomy('tag', name)} />
                        </InlineField>
                        <SuggestionLinks field="tags" suggestions={correspondentChanged
                          ? suggestions.filter((item) => item.source !== 'correspondent_category') : suggestions}
                          busy={!core.write_enabled || busyKey.startsWith('suggestion-')} onApply={(suggestion) => void applySuggestion(suggestion)} />
                        {metadata.correspondent && correspondentChanged && !historicalTags
                          ? <p role="status" className="text-muted">Checking common tags…</p> : null}
                        {historicalTags?.error ? <p role="alert">Common tags unavailable: {historicalTags.error}{' '}
                          <button type="button" onClick={() => setTagHistoryRetry((value) => value + 1)}>Retry</button>
                        </p> : null}
                        {historicalTags?.tags?.filter((item) => {
                          const tag = core.taxonomies.tags.find((value) => value.id === item.id);
                          return tag && tag.name.trim().toLowerCase() !== 'inbox'
                            && !metadata.tags.includes(String(item.id))
                            && !suggestions.some((suggestion) => suggestion.field === 'tags' && suggestion.id === item.id
                              && !(correspondentChanged && suggestion.source === 'correspondent_category'));
                        }).slice(0, 5).map((item) => {
                          const tag = core.taxonomies.tags.find((value) => value.id === item.id)!;
                          return <div className="intake-field-suggestions" key={item.id}>
                            <span>{item.same_type_count
                              ? `Used on ${item.same_type_count} ${item.same_type_count === 1 ? 'document' : 'documents'} of this type:`
                              : `Used on ${item.count} ${item.count === 1 ? 'document' : 'documents'} for this correspondent:`}</span>
                            <button type="button" disabled={!core.write_enabled} onClick={() => setMetadata((current) => current
                              ? { ...current, tags: Array.from(new Set([...current.tags, String(item.id)])) } : current)}>{tag.name}</button>
                          </div>;
                        })}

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
                                suggestions={suggestions} busy={!core.write_enabled || busyKey.startsWith('suggestion-')}
                                onApply={(suggestion) => void applySuggestion(suggestion)} />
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
