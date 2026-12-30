import { useCallback, useMemo, useRef, useState } from 'react';
import Select, { type MultiValueProps, type Props as SelectProps, type SelectInstance, type StylesConfig } from 'react-select';
import CreatableSelect from 'react-select/creatable';
import { indexTags, tagAncestors, tagColour, tagTree, type PaperlessTag } from '../../lib/tags';
import { useTagIndex } from './tagCatalog';
import { TagPill } from './TagPill';
import './tags.css';

interface TagOption {
  value: string;
  label: string;
  depth: number;
  tag?: PaperlessTag;
  /** Parent names, root first. */
  parents: string[];
  catalog: PaperlessTag[];
  locked?: boolean;
  __isNew__?: boolean;
}

interface CommonProps {
  /** Tags the caller already loaded; merged with the shared catalog. */
  catalog?: PaperlessTag[];
  /** Limit the choices to these values (IDs, or names when `valueKey` is `name`). */
  only?: string[];
  valueKey?: 'id' | 'name';
  inputId?: string;
  ariaLabel?: string;
  placeholder?: string;
  disabled?: boolean;
  loading?: boolean;
}

export type TagSelectProps = CommonProps & ({
  multi: true;
  value: string[];
  onChange: (values: string[]) => void;
  onCreate?: (name: string) => Promise<void>;
  minimumSelections?: number;
} | {
  multi?: false;
  value: string;
  onChange: (value: string) => void;
  /** Label of the empty choice, for filters and optional fields. */
  emptyLabel?: string;
  /** Accept typed text that isn't one of the choices. */
  onCreate?: (name: string) => void;
  createLabel?: (name: string) => string;
  /** Shown as the selection when `value` is empty, for text accepted through `onCreate`. */
  customValue?: string;
});

function MultiTag({ data, removeProps, selectProps }: MultiValueProps<TagOption, boolean>) {
  return (
    <TagPill
      tag={data.tag ?? data.label}
      catalog={data.catalog}
      size="md"
      disabled={selectProps.isDisabled || data.locked}
      onRemove={() => removeProps.onClick?.(undefined as never)}
    />
  );
}

const styles: StylesConfig<TagOption, boolean> = { menuPortal: (base) => ({ ...base, zIndex: 10000 }) };

/** The single tag dropdown: type-ahead over tag and parent names, children indented under parents. */
export default function TagSelect(props: TagSelectProps) {
  const { only, valueKey = 'id', inputId, ariaLabel, placeholder, disabled, loading } = props;
  const index = useTagIndex(props.catalog);
  const [creating, setCreating] = useState(false);
  // A modal dialog paints above document.body, so a menu portalled there can't be seen or clicked.
  const [inDialog, setInDialog] = useState(false);
  const select = useRef<SelectInstance<TagOption, boolean> | null>(null);
  const attach = useCallback((instance: SelectInstance<TagOption, boolean> | null) => {
    select.current = instance;
    if (instance) setInDialog(Boolean(instance.controlRef?.closest('dialog')));
  }, []);
  const { options, catalog } = useMemo(() => {
    const named = valueKey === 'name' ? only ?? [] : [];
    const unknown = named.filter((name) => !index.byName.has(name)).map((name, position) => ({ id: -1 - position, name }));
    const full = unknown.length ? indexTags(index.tags, unknown) : index;
    const allowed = only ? new Set(only) : null;
    const list: TagOption[] = tagTree(full)
      .map(({ tag, depth }) => ({
        value: valueKey === 'name' ? tag.name : String(tag.id),
        label: tag.name,
        depth,
        tag,
        parents: tagAncestors(tag, full).map((parent) => parent.name),
        catalog: full.tags,
      }))
      .filter((option) => !allowed || allowed.has(option.value));
    return { options: list, catalog: full.tags };
  }, [index, only, valueKey]);

  const plain = (value: string, label: string): TagOption => ({ value, label, depth: 0, parents: [], catalog });
  const optionFor = (value: string) => options.find((option) => option.value === value)
    ?? plain(value, valueKey === 'name' ? value : `Tag #${value}`);
  const empty = !props.multi && props.emptyLabel ? plain('', props.emptyLabel) : null;

  const shared: SelectProps<TagOption, boolean> = {
    inputId,
    'aria-label': ariaLabel,
    className: 'tag-select',
    classNamePrefix: 'tag-select',
    unstyled: true,
    styles,
    menuPortalTarget: inDialog ? undefined : document.body,
    menuPlacement: 'auto',
    onKeyDown: (event) => {
      // Escape should close the open menu, not the dialog around it.
      if (inDialog && event.key === 'Escape' && (event.target as Element).getAttribute('aria-expanded') === 'true') {
        event.preventDefault();
        select.current?.onMenuClose();
      }
    },
    isDisabled: disabled || creating,
    isLoading: loading || creating,
    placeholder: placeholder ?? 'Find a tag…',
    options: empty ? [empty, ...options] : options,
    isMulti: Boolean(props.multi),
    isClearable: false,
    openMenuOnFocus: true,
    closeMenuOnSelect: !props.multi,
    value: props.multi
      ? props.value.map((value) => ({ ...optionFor(value), locked: props.value.length <= (props.minimumSelections ?? 0) }))
      : props.value ? optionFor(props.value)
        : props.customValue ? plain(`custom:${props.customValue}`, props.customValue) : empty,
    onChange: (next) => {
      if (!props.multi) {
        props.onChange((next as TagOption | null)?.value ?? '');
        return;
      }
      const values = (next as readonly TagOption[]).filter((option) => !option.__isNew__).map((option) => option.value);
      if (values.length >= Math.min(props.value.length, props.minimumSelections ?? 0)) props.onChange(values);
    },
    filterOption: ({ data }, input) => Boolean(data.__isNew__)
      || [...data.parents ?? [], data.label].join(' ').toLocaleLowerCase().includes(input.trim().toLocaleLowerCase()),
    formatOptionLabel: (option, meta) => {
      if (meta.context === 'value' || option.__isNew__) return option.label;
      const searching = Boolean(meta.inputValue);
      return (
        <span className="tag-option" style={{ paddingInlineStart: searching ? 0 : `${option.depth * 1.1}rem` }}>
          {option.tag ? <span className="tag-option-dot" aria-hidden="true" style={{ backgroundColor: tagColour(option.tag) ?? undefined }} /> : null}
          {option.label}
          {searching && option.parents.length ? <small>{option.parents.join(' › ')}</small> : null}
        </span>
      );
    },
    components: { MultiValue: MultiTag, IndicatorSeparator: null },
    noOptionsMessage: () => 'No matching tags',
  };

  if (!props.onCreate) return <Select<TagOption, boolean> ref={attach} {...shared} />;
  // Free text only has to differ from what can be picked; new tags must differ from every tag.
  const taken = props.multi ? index.tags.map((tag) => tag.name) : options.map((option) => option.label);
  const createLabel = (!props.multi && props.createLabel) || ((name: string) => `Create “${name}”`);
  return (
    <CreatableSelect<TagOption, boolean>
      ref={attach}
      {...shared}
      formatCreateLabel={(name) => createLabel(name.trim())}
      getNewOptionData={(name, label) => ({ ...plain(name, String(label)), __isNew__: true })}
      isValidNewOption={(input) => Boolean(input.trim())
        && !taken.some((name) => name.trim().toLocaleLowerCase() === input.trim().toLocaleLowerCase())}
      onCreateOption={(name) => {
        if (!props.multi) {
          props.onCreate?.(name.trim());
          return;
        }
        setCreating(true);
        void props.onCreate?.(name.trim()).finally(() => setCreating(false));
      }}
    />
  );
}
