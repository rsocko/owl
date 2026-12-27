import { useEffect, useMemo, useState } from 'react';
import { endpoints } from '../lib/api';

type Named = { id: number; name: string };
type Field = Named & { data_type?: string | null };
type Rule = { subject_id: number; field_ids: number[] };
type Settings = { document_types: Rule[]; saved_views: Rule[] };
type Catalog = { document_types: Named[]; views: Named[] };
type FieldCatalog = { custom_fields: Field[] };
type Mode = 'document_types' | 'saved_views';

const EMPTY: Settings = { document_types: [], saved_views: [] };
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Could not update display fields.';

export default function DocumentFieldSettings() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [fields, setFields] = useState<Field[]>([]);
  const [settings, setSettings] = useState<Settings>(EMPTY);
  const [mode, setMode] = useState<Mode>('document_types');
  const [subjectId, setSubjectId] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');

  useEffect(() => {
    let active = true;
    Promise.all([
      endpoints.documentViews.browseCatalog(),
      endpoints.documentViews.customFields(),
      endpoints.documentViews.fieldSettings(),
    ]).then(([browse, custom, display]) => {
      if (!active) return;
      setCatalog(browse as Catalog);
      setFields((custom as FieldCatalog).custom_fields);
      const next = display as Settings;
      setSettings(next);
    }).catch((reason: unknown) => {
      if (active) setError(errorMessage(reason));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const subjects = useMemo(() => mode === 'document_types' ? catalog?.document_types ?? [] : catalog?.views ?? [], [catalog, mode]);
  const rules = settings[mode];
  const activeRule = rules.find((rule) => String(rule.subject_id) === subjectId);

  useEffect(() => {
    setSelected(activeRule?.field_ids ?? []);
    setConfigured(Boolean(activeRule));
  }, [activeRule, subjectId, mode]);

  const save = async (next: Settings, success: string) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await endpoints.documentViews.saveFieldSettings(next) as Settings;
      setSettings(response);
      setMessage(success);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const updateMode = (nextMode: Mode) => {
    setMode(nextMode);
    setSubjectId('');
    setSelected([]);
    setConfigured(false);
    setMessage('');
  };

  if (loading) return <p role="status">Loading Paperless fields…</p>;
  if (!catalog) return <p role="alert">{error || 'Paperless field settings are unavailable.'}</p>;
  const subjectLabel = mode === 'document_types' ? 'document type' : 'saved view';
  const ruleExists = rules.some((rule) => String(rule.subject_id) === subjectId);

  return <section aria-label="Document display fields">
    <p>Choose existing Paperless custom fields for document cards and the split queue. These settings only control display; they never change Paperless field definitions or values.</p>
    <label>Configure
      <select value={mode} disabled={busy} onChange={(event) => updateMode(event.target.value as Mode)}>
        <option value="document_types">Document-type defaults</option>
        <option value="saved_views">Saved-view override</option>
      </select>
    </label>{' '}
    <label>{mode === 'document_types' ? 'Document type' : 'Saved view'}
      <select value={subjectId} disabled={busy} onChange={(event) => { setSubjectId(event.target.value); setMessage(''); }}>
        <option value="">Select a {subjectLabel}</option>
        {subjects.map((subject) => <option key={subject.id} value={subject.id}>{subject.name}</option>)}
      </select>
    </label>
    {subjectId ? <>
      {mode === 'saved_views'
        ? <p>A saved-view override replaces the type defaults for every document in this view. Without one, document-type defaults apply.</p>
        : <p>These fields are used when no saved-view override applies. Unconfigured types keep today’s default fields.</p>}
      <fieldset disabled={busy}>
        <legend>Paperless custom fields to display</legend>
        {fields.length ? fields.map((field) => <label key={field.id} style={{ display: 'block' }}>
          <input type="checkbox" checked={selected.includes(field.id)} onChange={(event) => {
            setSelected((current) => event.target.checked
              ? [...current, field.id]
              : current.filter((id) => id !== field.id));
          }} />
          {field.name}{field.data_type ? ` · ${field.data_type}` : ''}
        </label>) : <p>No Paperless custom fields are available.</p>}
      </fieldset>
      <button type="button" className="btn" disabled={busy || fields.length === 0} onClick={() => {
        const nextRules = [
          ...rules.filter((rule) => String(rule.subject_id) !== subjectId),
          { subject_id: Number(subjectId), field_ids: selected },
        ];
        void save({ ...settings, [mode]: nextRules }, 'Display fields saved.');
      }}>Save fields</button>{' '}
      {ruleExists ? <button type="button" className="btn" disabled={busy} onClick={() => {
        void save({
          ...settings,
          [mode]: rules.filter((rule) => String(rule.subject_id) !== subjectId),
        }, mode === 'saved_views' ? 'Saved-view override removed.' : 'Document-type defaults removed.');
      }}>{mode === 'saved_views' ? 'Use document-type defaults' : 'Use built-in defaults'}</button> : null}
    </> : null}
    {error ? <p role="alert">{error}</p> : null}
    {message ? <p role="status">{message}</p> : null}
    <p>Configured fields also appear in the document-details summary; all other fields remain available in the details editor. OWL indicators remain separate from Paperless metadata.</p>
    {!configured && subjectId ? <p role="status">No custom display rule is saved for this {subjectLabel}.</p> : null}
  </section>;
}
