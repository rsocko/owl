import { Plus } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from 'react';
import { api } from '../lib/api';
import { documentTitleFields, inspectNamingPattern, seriesTitleFields, type NamingPattern, type PatternField } from '../lib/namingPattern';
import type { PaperlessTag } from '../lib/tags';
import { Button } from './ui';
import TagSelect from './tags/TagSelect';
import './NamingPatternEditor.css';

type CustomField = { id: number; name: string };
type Choice = { key: string; label: string; group: string; customId?: number };
type Editing = { field?: PatternField; choice: Choice; start: number; end: number };

function variableName(value: string) {
  const name = value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');
  return (/^[a-z]/.test(name) ? name : `field_${name}`).slice(0, 32);
}

function uniqueName(value: string, existing: string[]) {
  const base = variableName(value) || 'field';
  let name = base, suffix = 2;
  while (existing.includes(name)) {
    const tail = `_${suffix++}`;
    name = `${base.slice(0, 32 - tail.length)}${tail}`;
  }
  return name;
}

export default function NamingPatternEditor({
  id, label, value, onChange, allowSeries = false, allowEmpty = false, tags,
}: {
  id: string;
  label: string;
  value: NamingPattern;
  onChange: (value: NamingPattern) => void;
  allowSeries?: boolean;
  allowEmpty?: boolean;
  tags?: PaperlessTag[];
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const highlightRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const issuesId = useId();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const [range, setRange] = useState({ start: 0, end: 0 });
  const [editing, setEditing] = useState<Editing | null>(null);
  const [context, setContext] = useState<PatternField | null>(null);
  const [contextLeft, setContextLeft] = useState(0);
  const [blurred, setBlurred] = useState(false);
  const [customFields, setCustomFields] = useState<CustomField[] | null>(null);
  const [customError, setCustomError] = useState('');
  const [customLoading, setCustomLoading] = useState(false);
  const [retry, setRetry] = useState(0);
  const [parent, setParent] = useState('');
  const [mode, setMode] = useState<'leaf' | 'full_path'>('leaf');
  const [customId, setCustomId] = useState(0);
  const [subjects, setSubjects] = useState<number[]>([]);
  const [multiple, setMultiple] = useState<'ask' | 'join'>('ask');
  const [separator, setSeparator] = useState(' & ');
  const [optional, setOptional] = useState(false);
  const [prefix, setPrefix] = useState(' - ');
  const [suffix, setSuffix] = useState('');
  const inspection = inspectNamingPattern(value, allowSeries, allowEmpty);
  const visibleError = (!value.template.trim() || inspection.syntaxError) && !blurred ? null : inspection.error;

  useEffect(() => {
    if (!open || customFields || customError) return;
    let activeRequest = true;
    setCustomLoading(true);
    void api.get<{ custom_fields: CustomField[] }>('/api/document-views/browse/custom-fields').then(result => {
      if (!Array.isArray(result.custom_fields)) throw new Error('Invalid custom field catalog.');
      if (activeRequest) setCustomFields(result.custom_fields);
    }).catch((error: unknown) => {
      if (activeRequest) setCustomError(error instanceof Error ? error.message : 'Please try again.');
    }).finally(() => { if (activeRequest) setCustomLoading(false); });
    return () => { activeRequest = false; };
  }, [open, customFields, customError, retry]);

  useEffect(() => {
    const outside = (event: PointerEvent) => {
      const target = event.target as Element;
      if (!rootRef.current?.contains(target) && !target.closest?.('.tag-select__menu-portal')) {
        setOpen(false);
        setContext(null);
      }
    };
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, []);

  const choices = useMemo<Choice[]>(() => [
    ...(allowSeries ? seriesTitleFields : documentTitleFields).map(field => ({ ...field, group: field.key === 'subject' ? 'Series' : 'Document' })),
    { key: 'tag', label: 'Tag', group: 'Tags' },
    ...(customFields ?? []).map(field => ({ key: 'custom', label: field.name, group: 'Custom fields', customId: field.id })),
  ].filter(choice => `${choice.key} ${choice.label} ${choice.group}`.toLowerCase().includes(query.toLowerCase())), [allowSeries, customFields, query]);

  function openPicker(start: number, end: number, nextQuery = '') {
    setRange({ start, end });
    setQuery(nextQuery);
    setActive(0);
    setEditing(null);
    setContext(null);
    setOpen(true);
  }

  function beginEdit(choice: Choice, field?: PatternField) {
    const tag = field?.key.startsWith('tag_') ? value.tag_bindings.find(item => item.name === field.key.slice(4)) : undefined;
    const custom = field?.key.startsWith('custom_') ? value.custom_field_bindings.find(item => item.name === field.key.slice(7)) : undefined;
    const subject = field?.key === 'subject' ? value.subject_binding : undefined;
    setParent(tag?.parent ?? '');
    setMode(tag?.mode ?? 'leaf');
    setCustomId(custom?.field_id ?? choice.customId ?? 0);
    setSubjects(subject?.tag_ids ?? []);
    setMultiple(tag?.multiple ?? subject?.multiple ?? 'ask');
    setSeparator(tag?.separator ?? subject?.separator ?? ' & ');
    setOptional(field?.format !== undefined);
    const parts = field?.format?.split('%s');
    setPrefix(parts?.[0] ?? ' - ');
    setSuffix(parts?.[1] ?? '');
    setEditing({ choice, field, start: field?.start ?? range.start, end: field?.end ?? range.end });
    setContext(null);
    setOpen(true);
  }

  function editField(field: PatternField) {
    if (field.error && !field.configurable) {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(field.start + 1, field.end - 1);
      setContext(null);
      return;
    }
    const builtin = seriesTitleFields.find(item => item.key === field.key);
    const choice: Choice = field.key.startsWith('tag_') ? { key: 'tag', label: 'Tag', group: 'Tags' }
      : field.key.startsWith('custom_') ? { key: 'custom', label: 'Custom field', group: 'Custom fields' }
        : { key: field.key, label: builtin?.label ?? field.key, group: 'Document' };
    setQuery('');
    beginEdit(choice, field);
  }

  function saveField() {
    if (!editing || !canSave) return;
    const { choice, field, start, end } = editing;
    let key = field?.key ?? choice.key;
    let tagBindings = value.tag_bindings;
    let customBindings = value.custom_field_bindings;
    let subjectBinding = value.subject_binding;
    if (choice.key === 'tag') {
      if (!parent) return;
      const name = field ? field.key.slice(4) : uniqueName(parent, tagBindings.map(item => item.name));
      key = `tag_${name}`;
      const previous = tagBindings.find(item => item.name === name);
      const binding = { name, parent, mode, multiple, separator };
      tagBindings = previous ? tagBindings.map(item => item.name === name ? binding : item) : [...tagBindings, binding];
    } else if (choice.key === 'custom') {
      if (!customId) return;
      const selected = customFields?.find(item => item.id === customId);
      const name = field ? field.key.slice(7) : uniqueName(selected?.name ?? choice.label, customBindings.map(item => item.name));
      key = `custom_${name}`;
      const binding = { name, field_id: customId };
      customBindings = customBindings.some(item => item.name === name)
        ? customBindings.map(item => item.name === name ? binding : item) : [...customBindings, binding];
    } else if (choice.key === 'subject') {
      if ((!subjects.length && !(field && !value.subject_binding)) || subjects.length > 100) return;
      if (subjects.length) subjectBinding = { tag_ids: subjects, multiple, separator };
    }
    const token = `{${key}${optional ? `|${prefix}%s${suffix}` : ''}}`;
    onChange({
      template: value.template.slice(0, start) + token + value.template.slice(end),
      tag_bindings: tagBindings, custom_field_bindings: customBindings, subject_binding: subjectBinding,
    });
    setOpen(false);
    setEditing(null);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(start + token.length, start + token.length);
    });
  }

  function showContext(field: PatternField | undefined) {
    if (!field || open || !inputRef.current) { setContext(null); return; }
    const input = inputRef.current;
    const canvas = document.createElement('canvas');
    const text = canvas.getContext('2d');
    if (!text) return;
    const style = getComputedStyle(input);
    text.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
    const offset = parseFloat(style.paddingLeft) + text.measureText(value.template.slice(0, field.start)).width - input.scrollLeft;
    setContextLeft(Math.max(0, Math.min(offset, input.clientWidth - 125)));
    setContext(field);
  }

  function updateAtCursor(input: HTMLInputElement) {
    const position = input.selectionStart ?? 0;
    if (input.selectionEnd !== position) { setContext(null); return; }
    showContext(inspection.fields.find(field => position > field.start && position < field.end));
  }

  const errorFields = inspection.fields.filter(field => field.error);
  const selectedChoice = editing?.choice;
  const needsTag = selectedChoice?.key === 'tag';
  const needsCustom = selectedChoice?.key === 'custom';
  const needsSubject = selectedChoice?.key === 'subject';
  const legacySubject = Boolean(needsSubject && editing?.field && !value.subject_binding);
  const atLimit = Boolean(editing && (
    (needsTag && value.tag_bindings.length >= 4 && !value.tag_bindings.some(binding => `tag_${binding.name}` === editing.field?.key))
    || (needsCustom && value.custom_field_bindings.length >= 20 && !value.custom_field_bindings.some(binding => `custom_${binding.name}` === editing.field?.key))
  ));
  const invalidFormat = optional && (/[{}|]/.test(prefix + suffix) || (prefix + suffix).includes('%s'));
  const projectedKey = editing?.field?.key ?? (needsTag
    ? `tag_${uniqueName(parent, value.tag_bindings.map(item => item.name))}`
    : needsCustom
      ? `custom_${uniqueName(customFields?.find(item => item.id === customId)?.name ?? editing?.choice.label ?? '', value.custom_field_bindings.map(item => item.name))}`
      : editing?.choice.key ?? '');
  const projectedToken = `{${projectedKey}${optional ? `|${prefix}%s${suffix}` : ''}}`;
  const tooLong = Boolean(editing && Array.from(
    value.template.slice(0, editing.start) + projectedToken + value.template.slice(editing.end),
  ).length > 256);
  const canSave = !atLimit && !invalidFormat && !tooLong && (!needsTag || !!parent) && (!needsCustom || customId > 0)
    && (!needsSubject || ((subjects.length > 0 || legacySubject) && subjects.length <= 100));
  const referenced = new Set(inspection.fields.map(field => field.key));
  const unusedTags = value.tag_bindings.filter(binding => !referenced.has(`tag_${binding.name}`));
  const unusedCustom = value.custom_field_bindings.filter(binding => !referenced.has(`custom_${binding.name}`));

  return <div className="naming-pattern" ref={rootRef}>
    <label htmlFor={id}>{label}</label>
    <div className="naming-pattern-anchor">
      <div className="naming-pattern-row">
        <div className="naming-pattern-input-wrap">
          <div className="naming-pattern-highlight" ref={highlightRef} aria-hidden="true">
            {(() => {
              let previous = 0;
              const elements: ReactNode[] = [];
              inspection.fields.forEach((field, index) => {
                elements.push(value.template.slice(previous, field.start));
                elements.push(<span key={field.start} className={field.error ? 'invalid' : index % 2 ? 'alternate' : 'token'}>{value.template.slice(field.start, field.end)}</span>);
                previous = field.end;
              });
              elements.push(value.template.slice(previous));
              return elements;
            })()}
          </div>
          <input id={id} ref={inputRef} value={value.template} maxLength={256}
            placeholder="Type { or use + to insert a field"
            title="Type { or press Ctrl+Space to insert a field"
            role="combobox" aria-autocomplete="list" aria-expanded={open} aria-controls={listId}
            aria-activedescendant={open && !editing && choices[active] ? `${listId}-option-${active}` : undefined}
            aria-invalid={Boolean(visibleError)} aria-describedby={visibleError ? issuesId : undefined}
            spellCheck={false}
            onChange={event => {
              const input = event.currentTarget;
              const template = input.value;
              const position = input.selectionStart ?? template.length;
              onChange({ ...value, template });
              setBlurred(false);
              const before = template.slice(0, position);
              const start = before.lastIndexOf('{');
              const after = template.slice(position);
              const nextClose = after.indexOf('}'), nextOpen = after.indexOf('{');
              const insideComplete = nextClose >= 0 && (nextOpen < 0 || nextClose < nextOpen);
              if (start >= 0 && !before.slice(start).includes('}') && !before.slice(start).includes('|')
                && !insideComplete) openPicker(start, position, before.slice(start + 1));
              else { setOpen(false); setContext(null); }
            }}
            onSelect={event => updateAtCursor(event.currentTarget)}
            onBlur={() => setBlurred(true)}
            onScroll={event => { if (highlightRef.current) highlightRef.current.scrollLeft = event.currentTarget.scrollLeft; }}
            onMouseMove={event => {
              const input = event.currentTarget;
              const canvas = document.createElement('canvas').getContext('2d');
              if (!canvas) return;
              const style = getComputedStyle(input);
              canvas.font = `${style.fontStyle} ${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
              const x = event.clientX - input.getBoundingClientRect().left - parseFloat(style.paddingLeft) + input.scrollLeft;
              showContext(inspection.fields.find(field => x >= canvas.measureText(value.template.slice(0, field.start)).width
                && x < canvas.measureText(value.template.slice(0, field.end)).width));
            }}
            onKeyDown={event => {
              if (event.ctrlKey && event.code === 'Space') {
                event.preventDefault();
                openPicker(event.currentTarget.selectionStart ?? 0, event.currentTarget.selectionEnd ?? 0);
              } else if (open && !editing && event.key === 'Escape') {
                event.preventDefault(); setOpen(false);
              } else if (open && !editing && event.key === 'ArrowDown' && choices.length) {
                event.preventDefault(); setActive((active + 1) % choices.length);
              } else if (open && !editing && event.key === 'ArrowUp' && choices.length) {
                event.preventDefault(); setActive((active + choices.length - 1) % choices.length);
              } else if (open && !editing && event.key === 'Enter' && choices[active]) {
                event.preventDefault(); beginEdit(choices[active]);
              } else if (open && editing && event.key === 'Enter') {
                event.preventDefault();
              }
            }} />
        </div>
        <button type="button" className="naming-pattern-add" aria-label="Insert field" title="Insert field" onClick={() => {
          const input = inputRef.current;
          openPicker(input?.selectionStart ?? value.template.length, input?.selectionEnd ?? value.template.length);
        }}><Plus size={18} aria-hidden="true" /></button>
      </div>
      {context && !open && <button type="button" className="naming-pattern-context" style={{ left: contextLeft }}
        onMouseDown={event => event.preventDefault()} onClick={() => editField(context)}>
        {context.configurable === 'tag' ? 'Configure tag' : context.configurable === 'custom' ? 'Configure field' : context.error ? 'Fix field' : 'Edit field'}
      </button>}
      {open && <div className="naming-pattern-popover" onKeyDown={event => {
        if (event.key === 'Enter' && event.target instanceof HTMLInputElement && !event.defaultPrevented) event.preventDefault();
        if (event.key === 'Escape' && !event.defaultPrevented) {
          event.preventDefault(); setEditing(null); setOpen(false); inputRef.current?.focus();
        }
      }}>
        <ul id={listId} role="listbox" aria-label="Available fields" className="naming-pattern-choices">
          {choices.map((choice, index) => <li key={`${choice.key}-${choice.customId ?? ''}`}>
            <button type="button" role="option" id={`${listId}-option-${index}`} aria-selected={index === active} onMouseDown={event => event.preventDefault()} onClick={() => { setActive(index); beginEdit(choice); }}>
              <span>{choice.label}</span><small>{choice.group}</small>
            </button>
          </li>)}
          {!choices.length && <li>No matching fields.</li>}
          {customLoading && <li>Loading custom fields…</li>}
          {customError && <li role="alert">Could not load custom fields: {customError} <button type="button" onClick={() => { setCustomError(''); setRetry(count => count + 1); }}>Retry</button></li>}
        </ul>
        {editing && <div className="naming-pattern-options">
          <strong>{editing.field ? `Edit ${editing.choice.label}` : editing.choice.label}</strong>
          {needsTag && <>
            <label htmlFor={`${id}-parent`}>Under parent tag</label>
            <TagSelect inputId={`${id}-parent`} catalog={tags} valueKey="name" emptyLabel="Choose a parent tag" value={parent} onChange={setParent} />
            <label htmlFor={`${id}-mode`}>Use in title</label>
            <select id={`${id}-mode`} value={mode} onChange={event => setMode(event.target.value === 'full_path' ? 'full_path' : 'leaf')}><option value="leaf">Tag name only</option><option value="full_path">Full tag path</option></select>
          </>}
          {needsCustom && <>
            <label htmlFor={`${id}-custom`}>Custom field</label>
            <select id={`${id}-custom`} value={customId || ''} onChange={event => setCustomId(Number(event.target.value))}>
              <option value="">Choose a custom field</option>
              {customId > 0 && !customFields?.some(field => field.id === customId) && <option value={customId}>Unavailable field {customId}</option>}
              {customFields?.map(field => <option key={field.id} value={field.id}>{field.name}</option>)}
            </select>
          </>}
          {needsSubject && <>
            <label htmlFor={`${id}-subject`}>Subject tags</label>
            <TagSelect inputId={`${id}-subject`} catalog={tags} multi value={subjects.map(String)} onChange={next => setSubjects(next.map(Number))} />
            {legacySubject && !subjects.length && <p>This field continues to use the existing metadata policy unless you choose naming tags.</p>}
            {subjects.length > 100 && <p role="status">Choose at most 100 subject tags.</p>}
          </>}
          {(needsTag || (needsSubject && subjects.length > 0)) && <div className="naming-pattern-multiple">
            <label>When multiple match<select value={multiple} onChange={event => setMultiple(event.target.value === 'join' ? 'join' : 'ask')}><option value="ask">Ask me</option><option value="join">Join all</option></select></label>
            {multiple === 'join' && <label>Separator<input maxLength={32} value={separator} onChange={event => setSeparator(event.target.value)} /></label>}
          </div>}
          <label className="naming-pattern-check"><input type="checkbox" checked={optional} onChange={event => setOptional(event.target.checked)} /> Only include when present</label>
          {optional && <div className="naming-pattern-multiple"><label>Text before<input value={prefix} onChange={event => setPrefix(event.target.value)} /></label><label>Text after<input value={suffix} onChange={event => setSuffix(event.target.value)} /></label></div>}
          {invalidFormat && <p role="status">Text around a field cannot contain braces, |, or %s.</p>}
          {atLimit && <p role="status">Remove an unused field before adding another.</p>}
          {tooLong && <p role="status">The title pattern cannot exceed 256 characters.</p>}
          <div className="naming-pattern-actions"><Button type="button" variant="primary" size="sm" disabled={!canSave} onClick={saveField}>{editing.field ? 'Save field' : 'Insert field'}</Button><Button type="button" size="sm" onClick={() => { setEditing(null); setOpen(false); inputRef.current?.focus(); }}>Cancel</Button></div>
        </div>}
      </div>}
    </div>
    {visibleError && <div className="naming-pattern-error" id={issuesId} role="status">
      {errorFields.length ? errorFields.map(field => <div key={field.start}><span>{field.error}</span> <Button type="button" size="sm" onClick={() => editField(field)}>{field.configurable === 'tag' ? 'Configure tag' : field.configurable === 'custom' ? 'Configure field' : 'Fix field'}</Button></div>) : <span>{visibleError}</span>}
    </div>}
    {(unusedTags.length > 0 || unusedCustom.length > 0) && <details className="naming-pattern-unused">
      <summary>Unused field settings</summary>
      {unusedTags.map(binding => <div key={`tag_${binding.name}`}><code>{`{tag_${binding.name}}`}</code>{' '}<Button type="button" size="sm" onClick={() => onChange({ ...value, tag_bindings: value.tag_bindings.filter(item => item !== binding) })}>Remove</Button></div>)}
      {unusedCustom.map(binding => <div key={`custom_${binding.name}`}><code>{`{custom_${binding.name}}`}</code>{' '}<Button type="button" size="sm" onClick={() => onChange({ ...value, custom_field_bindings: value.custom_field_bindings.filter(item => item !== binding) })}>Remove</Button></div>)}
    </details>}
  </div>;
}
