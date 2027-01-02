import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import type { CategoryMapping, MatchOptions } from '../lib/documentSources';
import { Button, Card } from './ui';

type Row = { source: string; category_id: string; category_name: string };

const toRow = (mapping: CategoryMapping): Row => ({
  source: `${mapping.source_kind}:${mapping.source_id}`,
  category_id: mapping.category_id,
  category_name: mapping.category_name,
});

const message = (reason: unknown) => reason instanceof Error ? reason.message : 'Request failed.';

export default function TyrionCategoryMappings({ active }: { active: boolean }) {
  const [visited, setVisited] = useState(active);
  const [attempt, setAttempt] = useState(0);
  const [options, setOptions] = useState<MatchOptions | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  if (active && !visited) setVisited(true);

  useEffect(() => {
    if (!visited) return;
    let current = true;
    setError('');
    void endpoints.documentSources.matchOptions().then((result) => {
      if (!current) return;
      setOptions(result);
      setRows(result.mappings.map(toRow));
    }).catch((reason: unknown) => {
      if (current) setError(`Could not load category mappings: ${message(reason)}`);
    });
    return () => { current = false; };
  }, [visited, attempt]);

  const change = (next: Row[]) => {
    setRows(next);
    setDirty(true);
    setNotice('');
  };
  const update = (index: number, patch: Partial<Row>) =>
    change(rows.map((row, position) => position === index ? { ...row, ...patch } : row));

  const save = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await endpoints.documentSources.replaceCategoryMappings(rows.map((row) => {
        const [kind, id] = row.source.split(':');
        return {
          source_kind: kind as CategoryMapping['source_kind'],
          source_id: Number(id),
          category_id: row.category_id,
          category_name: row.category_name,
        };
      }));
      setRows(result.mappings.map(toRow));
      setDirty(false);
      setNotice('Category mappings saved.');
    } catch (reason) {
      setError(`Could not save category mappings: ${message(reason)}`);
    } finally {
      setSaving(false);
    }
  };

  const sources = new Set([
    ...(options?.tags ?? []).map((tag) => `tag:${tag.id}`),
    ...(options?.document_types ?? []).map((type) => `document_type:${type.id}`),
  ]);

  return (
    <Card title="Monarch category mappings">
      <p className="text-muted">
        Link Paperless tags and document types to Monarch categories. Payment checks rank transactions in a linked category higher;
        other transactions are still shown. A category set on a series replaces these mappings for that series.
      </p>
      {!options && !error ? <p role="status">Loading category mappings…</p> : null}
      {options?.categories_error ? <p role="alert">{options.categories_error}</p> : null}
      {options?.paperless_error ? <p role="alert">{options.paperless_error}</p> : null}
      {error ? <p role="alert">{error}</p> : null}
      {options ? (
        <>
          {rows.map((row, index) => (
            <div className="form-row" key={index}>
              <div className="form-group">
                <select aria-label={`Mapping ${index + 1} tag or document type`} value={row.source} disabled={saving}
                  onChange={(event) => update(index, { source: event.target.value })}>
                  <option value="">Choose a tag or document type</option>
                  {row.source && !sources.has(row.source) ? <option value={row.source}>Unavailable ({row.source})</option> : null}
                  <optgroup label="Tags">
                    {options.tags.map((tag) => <option key={tag.id} value={`tag:${tag.id}`}>{tag.name}</option>)}
                  </optgroup>
                  <optgroup label="Document types">
                    {options.document_types.map((type) => <option key={type.id} value={`document_type:${type.id}`}>{type.name}</option>)}
                  </optgroup>
                </select>
              </div>
              <div className="form-group">
                <select aria-label={`Mapping ${index + 1} Monarch category`} value={row.category_id} disabled={saving}
                  onChange={(event) => update(index, {
                    category_id: event.target.value,
                    category_name: options.categories.find((item) => item.id === event.target.value)?.name ?? '',
                  })}>
                  <option value="">Choose a Monarch category</option>
                  {row.category_id && !options.categories.some((item) => item.id === row.category_id)
                    ? <option value={row.category_id}>{row.category_name}</option> : null}
                  {options.categories.map((item) => <option key={item.id} value={item.id}>{item.group ? `${item.group} · ` : ''}{item.name}</option>)}
                </select>
              </div>
              <Button aria-label={`Remove mapping ${index + 1}`} disabled={saving}
                onClick={() => change(rows.filter((_, position) => position !== index))}>Remove</Button>
            </div>
          ))}
          <div className="btn-group">
            <Button disabled={saving} onClick={() => change([...rows, { source: '', category_id: '', category_name: '' }])}>Add mapping</Button>
            <Button variant="primary" onClick={() => void save()}
              disabled={saving || !dirty || rows.some((row) => !row.source || !row.category_id)}>
              {saving ? 'Saving…' : 'Save category mappings'}
            </Button>
          </div>
          {notice ? <p role="status">{notice}</p> : null}
        </>
      ) : error ? <Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button> : null}
    </Card>
  );
}
