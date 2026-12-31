import { useCallback, useEffect, useState } from 'react';
import { api } from '../lib/api';
import type { CustomFieldBinding } from '../lib/namingRules';
import { Button } from './ui';

type Field = { id: number; name: string; data_type?: string | null };

export default function TitleCustomFieldBindings({ bindings, onChange }: {
  bindings: CustomFieldBinding[];
  onChange: (bindings: CustomFieldBinding[]) => void;
}) {
  const [fields, setFields] = useState<Field[] | null>(null);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const result = await api.get<{ custom_fields: Field[] }>('/api/document-views/browse/custom-fields');
      setFields(result.custom_fields);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not load custom fields.');
    } finally { setLoading(false); }
  }, []);
  useEffect(() => {
    if (bindings.length && !fields && !error && !loading) void load();
  }, [bindings.length, fields, error, loading, load]);

  const update = (index: number, patch: Partial<CustomFieldBinding>) =>
    onChange(bindings.map((item, i) => i === index ? { ...item, ...patch } : item));

  return <div>
    <p>Bind a name to a Paperless custom field, then use {'{custom_name}'} in the pattern. Values may appear in titles and file paths. Complex values require review.</p>
    {error && <p role="alert">Could not load custom fields: {error} <Button type="button" onClick={() => void load()}>Retry</Button></p>}
    {bindings.map((binding, index) => <fieldset key={index}>
      <legend>Custom field placeholder {index + 1}</legend>
      <label>Name <input required value={binding.name} maxLength={32} placeholder="invoice" onChange={event => update(index, { name: event.target.value })} /></label>
      <label>Paperless field <select required value={binding.field_id || ''} disabled={loading} onChange={event => update(index, { field_id: Number(event.target.value) })}>
        <option value="">Choose a custom field</option>
        {binding.field_id > 0 && !fields?.some(field => field.id === binding.field_id) && <option value={binding.field_id}>Unavailable field {binding.field_id}</option>}
        {fields?.map(field => <option key={field.id} value={field.id}>{field.name}</option>)}
      </select></label>
      <Button type="button" onClick={() => onChange(bindings.filter((_, i) => i !== index))}>Remove custom field placeholder {index + 1}</Button>
    </fieldset>)}
    <Button type="button" disabled={loading || bindings.length >= 20} onClick={() => {
      onChange([...bindings, { name: '', field_id: 0 }]);
    }}>Add custom field placeholder</Button>
  </div>;
}
