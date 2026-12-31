import type { TitleResolution } from '../lib/namingRules';

export function resolvedTitle(resolution: TitleResolution, selected: Record<string, string>): string | null {
  if (Object.entries(resolution.choices).some(([field, options]) => !options.includes(selected[field]))) return null;
  const values = { ...resolution.values, ...selected };
  const title = resolution.template.replace(/\{\{|\}\}|\{([^{}]+)\}/g, (token, field: string | undefined) => {
    if (token === '{{') return '{';
    if (token === '}}') return '}';
    if (!field) return token;
    const [key, format] = field.split('|');
    const value = values[key];
    return value ? format === undefined ? value : format.replace('%s', value) : '';
  });
  return title.trim() && Array.from(title).length <= 128 ? title : null;
}

export default function TitleChoicePicker({ resolution, selected, onChange, disabled = false }: {
  resolution: TitleResolution;
  selected: Record<string, string>;
  onChange: (selected: Record<string, string>) => void;
  disabled?: boolean;
}) {
  const title = resolvedTitle(resolution, selected);
  return <div>
    {Object.entries(resolution.choices).map(([field, options]) => <label key={field}>
      Choose {field.replace(/^tag_/, 'tag ').replace(/^custom_/, 'field ').replaceAll('_', ' ')}
      <select disabled={disabled} value={selected[field] ?? ''} onChange={event => onChange({ ...selected, [field]: event.target.value })}>
        <option value="">Choose a value</option>
        {options.map(option => <option key={option} value={option}>{option}</option>)}
      </select>
    </label>)}
    {title && <p>Suggested title: <strong>{title}</strong></p>}
  </div>;
}
