import { useEffect, useMemo, useState, type KeyboardEvent } from 'react';
import { endpoints } from '../lib/api';
import type { DetailGroup } from './document-workspace/documentDetailsModel';
import './DocumentFieldSettings.css';

type Named = { id: number; name: string };
type Field = Named & { data_type?: string | null };
type Rule = { subject_id: number; field_ids: number[] };
type DetailRule = { subject_id: number; groups: DetailGroup[] };
type Settings = {
  document_types: Rule[];
  saved_views: Rule[];
  detail_default: DetailGroup[];
  detail_default_configured: boolean;
  detail_document_types: DetailRule[];
};
type Catalog = { document_types: Named[]; views: Named[] };
type FieldCatalog = { custom_fields: Field[] };
type BrowseScope = 'document_types' | 'saved_views';
type Tab = 'browse' | 'detail';

const EMPTY: Settings = {
  document_types: [],
  saved_views: [],
  detail_default: [],
  detail_default_configured: false,
  detail_document_types: [],
};
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Could not update display fields.';
const groupId = () => `group-${globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`}`;

function move<T>(items: T[], index: number, direction: -1 | 1) {
  const target = index + direction;
  if (target < 0 || target >= items.length) return items;
  const next = [...items];
  [next[index], next[target]] = [next[target], next[index]];
  return next;
}

export default function DocumentFieldSettings() {
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [fields, setFields] = useState<Field[]>([]);
  const [settings, setSettings] = useState<Settings>(EMPTY);
  const [tab, setTab] = useState<Tab>('browse');
  const [browseScope, setBrowseScope] = useState<BrowseScope>('document_types');
  const [subjectId, setSubjectId] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [detailSubject, setDetailSubject] = useState('default');
  const [detailGroups, setDetailGroups] = useState<DetailGroup[]>([]);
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
      setSettings({ ...EMPTY, ...(display as Partial<Settings>) });
    }).catch((reason: unknown) => {
      if (active) setError(errorMessage(reason));
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, []);

  const subjects = useMemo(() => browseScope === 'document_types'
    ? catalog?.document_types ?? []
    : catalog?.views ?? [], [catalog, browseScope]);
  const browseRules = settings[browseScope];
  const activeRule = browseRules.find((rule) => String(rule.subject_id) === subjectId);
  const activeDetailRule = settings.detail_document_types
    .find((rule) => String(rule.subject_id) === detailSubject);
  useEffect(() => {
    setSelected(activeRule?.field_ids ?? []);
  }, [activeRule, subjectId, browseScope]);

  useEffect(() => {
    setDetailGroups(detailSubject === 'default'
      ? settings.detail_default
      : activeDetailRule?.groups ?? settings.detail_default);
  }, [activeDetailRule, detailSubject, settings.detail_default]);

  const save = async (next: Settings, success: string) => {
    setBusy(true);
    setError('');
    setMessage('');
    try {
      const response = await endpoints.documentViews.saveFieldSettings(next) as Settings;
      const saved = { ...EMPTY, ...response };
      setSettings(saved);
      setMessage(success);
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setBusy(false);
    }
  };

  const updateBrowseScope = (next: BrowseScope) => {
    setBrowseScope(next);
    setSubjectId('');
    setSelected([]);
    setMessage('');
  };

  const saveBrowse = () => {
    if (!subjectId) return;
    const nextRules = [
      ...browseRules.filter((rule) => String(rule.subject_id) !== subjectId),
      { subject_id: Number(subjectId), field_ids: selected },
    ];
    void save({ ...settings, [browseScope]: nextRules }, 'Browse fields saved.');
  };

  const resetBrowse = () => {
    if (!subjectId) return;
    void save({
      ...settings,
      [browseScope]: browseRules.filter((rule) => String(rule.subject_id) !== subjectId),
    }, browseScope === 'saved_views' ? 'Saved-view override removed.' : 'Document-type defaults removed.');
  };

  const saveDetail = () => {
    if (detailSubject === 'default') {
      void save({
        ...settings,
        detail_default: detailGroups,
        detail_default_configured: true,
      }, 'Default detail layout saved.');
      return;
    }
    const nextRules = [
      ...settings.detail_document_types.filter((rule) => String(rule.subject_id) !== detailSubject),
      { subject_id: Number(detailSubject), groups: detailGroups },
    ];
    void save({ ...settings, detail_document_types: nextRules }, 'Document-type detail layout saved.');
  };

  const resetDetail = () => {
    if (detailSubject === 'default') {
      void save({
        ...settings,
        detail_default: [],
        detail_default_configured: false,
      }, 'Default detail layout reset.');
      return;
    }
    void save({
      ...settings,
      detail_document_types: settings.detail_document_types
        .filter((rule) => String(rule.subject_id) !== detailSubject),
    }, 'Document type now uses the default detail layout.');
  };

  const updateGroup = (id: string, update: (group: DetailGroup) => DetailGroup) => {
    setDetailGroups((groups) => groups.map((group) => group.id === id ? update(group) : group));
  };

  const assignField = (groupIdToUpdate: string, fieldId: number) => {
    setDetailGroups((groups) => groups.map((group) => ({
      ...group,
      field_ids: group.id === groupIdToUpdate
        ? [...group.field_ids, fieldId]
        : group.field_ids.filter((id) => id !== fieldId),
    })));
  };

  const changeTab = (next: Tab) => {
    setTab(next);
    setMessage('');
  };
  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const next: Tab = tab === 'browse' ? 'detail' : 'browse';
    changeTab(next);
    document.getElementById(next === 'browse' ? 'browse-fields-tab' : 'detail-layout-tab')?.focus();
  };

  if (loading) return <p role="status">Loading Paperless fields…</p>;
  if (!catalog) return <p role="alert">{error || 'Paperless field settings are unavailable.'}</p>;

  const browseLabel = browseScope === 'document_types' ? 'document type' : 'saved view';
  const availableFields = fields.filter((field) => !detailGroups.some((group) => group.field_ids.includes(field.id)));

  return <section className="document-field-settings" aria-label="Document display fields">
    <p className="document-field-settings-intro">
      Configure the fields shown while browsing, then arrange the editable detail form separately. These settings affect layout only;
      they never change Paperless field definitions or values.
    </p>
    <div className="document-field-settings-tabs" role="tablist" aria-label="Display field settings">
      <button type="button" role="tab" id="browse-fields-tab" aria-controls="browse-fields-panel"
        aria-selected={tab === 'browse'} tabIndex={tab === 'browse' ? 0 : -1}
        onKeyDown={handleTabKeyDown} onClick={() => changeTab('browse')}>
        Browse fields
      </button>
      <button type="button" role="tab" id="detail-layout-tab" aria-controls="detail-layout-panel"
        aria-selected={tab === 'detail'} tabIndex={tab === 'detail' ? 0 : -1}
        onKeyDown={handleTabKeyDown} onClick={() => changeTab('detail')}>
        Detail layout
      </button>
    </div>

    <div role="tabpanel" id="browse-fields-panel" aria-labelledby="browse-fields-tab" tabIndex={0}
      hidden={tab !== 'browse'} className="document-field-settings-panel">
      <h3>Grid, List, and Split queue</h3>
      <p>Use one field selection across Grid, List, and the Split queue. A saved-view selection replaces document-type defaults for every document in that view.</p>
      <div className="document-field-settings-selectors">
        <label>Configure
          <select value={browseScope} disabled={busy} onChange={(event) => updateBrowseScope(event.target.value as BrowseScope)}>
            <option value="document_types">Document-type defaults</option>
            <option value="saved_views">Saved-view override</option>
          </select>
        </label>
        <label>{browseScope === 'document_types' ? 'Document type' : 'Saved view'}
          <select value={subjectId} disabled={busy} onChange={(event) => { setSubjectId(event.target.value); setMessage(''); }}>
            <option value="">Select a {browseLabel}</option>
            {subjects.map((subject) => <option key={subject.id} value={subject.id}>{subject.name}</option>)}
          </select>
        </label>
      </div>
      {subjectId ? <>
        <p className="document-field-settings-hint">
          {browseScope === 'saved_views'
            ? 'This saved-view selection applies to every document in the view. Without an override, document-type defaults apply.'
            : 'These fields are used when no saved-view override applies. Unconfigured types keep today’s built-in fields.'}
        </p>
        <fieldset className="document-field-settings-fields" disabled={busy}>
          <legend>Shown fields <span>Document title stays pinned.</span></legend>
          {fields.length ? <ol>
            {[...selected, ...fields.map((field) => field.id).filter((id) => !selected.includes(id))]
              .map((fieldId) => {
                const field = fields.find((item) => item.id === fieldId);
                if (!field) return null;
                const order = selected.indexOf(fieldId);
                return <li key={field.id} className={order < 0 ? 'is-unselected' : undefined}>
                  <label>
                    <input type="checkbox" checked={order >= 0} onChange={(event) => {
                      setSelected((current) => event.target.checked
                        ? [...current, field.id]
                        : current.filter((id) => id !== field.id));
                    }} />
                    <span>{field.name}{field.data_type ? ` · ${field.data_type}` : ''}</span>
                  </label>
                  {order >= 0 ? <span className="document-field-settings-order">
                    <button type="button" className="btn" aria-label={`Move ${field.name} up`} disabled={order === 0}
                      onClick={() => setSelected((current) => move(current, order, -1))}>↑</button>
                    <button type="button" className="btn" aria-label={`Move ${field.name} down`} disabled={order === selected.length - 1}
                      onClick={() => setSelected((current) => move(current, order, 1))}>↓</button>
                  </span> : null}
                </li>;
              })}
          </ol> : <p>No Paperless custom fields are available.</p>}
        </fieldset>
        <div className="document-field-settings-actions">
          <button type="button" className="btn primary" disabled={busy || fields.length === 0} onClick={saveBrowse}>Save browse fields</button>
          {activeRule ? <button type="button" className="btn" disabled={busy} onClick={resetBrowse}>
            {browseScope === 'saved_views' ? 'Use document-type defaults' : 'Use built-in defaults'}
          </button> : null}
        </div>
      </> : null}
    </div>

    <div role="tabpanel" id="detail-layout-panel" aria-labelledby="detail-layout-tab" tabIndex={0}
      hidden={tab !== 'detail'} className="document-field-settings-panel">
      <h3>Document detail groups</h3>
      <p>Arrange editable fields by document type. Populated fields outside visible groups appear in “Other fields.”</p>
      <label>Detail document type
        <select value={detailSubject} disabled={busy} onChange={(event) => { setDetailSubject(event.target.value); setMessage(''); }}>
          <option value="default">All document types (default)</option>
          {catalog.document_types.map((type) => <option key={type.id} value={type.id}>{type.name}</option>)}
        </select>
      </label>
      {detailSubject !== 'default' && !activeDetailRule ? <p className="document-field-settings-hint">
        This type currently inherits the default detail layout. Saving creates an override for this type.
      </p> : null}
      {!fields.length ? <p>No Paperless custom fields are available.</p> : <>
        <ol className="document-field-settings-groups">
          {detailGroups.map((group, index) => <li key={group.id}>
            <div className="document-field-settings-group">
              <div className="document-field-settings-group-heading">
                <label>Group name
                  <input value={group.name} disabled={busy} maxLength={120}
                    aria-label={`Group name for ${group.name || 'unnamed group'}`}
                    onChange={(event) => updateGroup(group.id, (current) => ({ ...current, name: event.target.value }))} />
                </label>
                <label className="document-field-settings-visible">
                  <input type="checkbox" checked={group.visible} disabled={busy}
                    aria-label={`Show ${group.name || 'unnamed'} group`}
                    onChange={(event) => updateGroup(group.id, (current) => ({ ...current, visible: event.target.checked }))} />
                  Show group
                </label>
                <span className="document-field-settings-order">
                  <button type="button" className="btn" aria-label={`Move ${group.name || 'group'} up`} disabled={busy || index === 0}
                    onClick={() => setDetailGroups((current) => move(current, index, -1))}>↑</button>
                  <button type="button" className="btn" aria-label={`Move ${group.name || 'group'} down`} disabled={busy || index === detailGroups.length - 1}
                    onClick={() => setDetailGroups((current) => move(current, index, 1))}>↓</button>
                </span>
                <button type="button" className="btn" aria-label={`Remove ${group.name || 'unnamed'} group`} disabled={busy} onClick={() => {
                  setDetailGroups((current) => current.filter((item) => item.id !== group.id));
                }}>Remove group</button>
              </div>
              <ol className="document-field-settings-group-fields">
                {group.field_ids.map((fieldId, fieldIndex) => {
                  const field = fields.find((item) => item.id === fieldId);
                  if (!field) return null;
                  return <li key={fieldId}>
                    <span>{field.name}</span>
                    <span className="document-field-settings-order">
                      <button type="button" className="btn" aria-label={`Move ${field.name} up in ${group.name}`}
                        disabled={busy || fieldIndex === 0}
                        onClick={() => updateGroup(group.id, (current) => ({ ...current, field_ids: move(current.field_ids, fieldIndex, -1) }))}>↑</button>
                      <button type="button" className="btn" aria-label={`Move ${field.name} down in ${group.name}`}
                        disabled={busy || fieldIndex === group.field_ids.length - 1}
                        onClick={() => updateGroup(group.id, (current) => ({ ...current, field_ids: move(current.field_ids, fieldIndex, 1) }))}>↓</button>
                    </span>
                    <button type="button" className="btn" aria-label={`Remove ${field.name} from ${group.name || 'group'}`} disabled={busy} onClick={() => updateGroup(group.id, (current) => ({
                      ...current, field_ids: current.field_ids.filter((id) => id !== fieldId),
                    }))}>Remove field</button>
                  </li>;
                })}
              </ol>
              <label className="document-field-settings-add-field">Add field to group
                <select disabled={busy || !availableFields.length} value="" onChange={(event) => {
                  const value = Number(event.target.value);
                  if (value) assignField(group.id, value);
                }} aria-label={`Add field to ${group.name || 'unnamed group'}`}>
                  <option value="">Select a field</option>
                  {availableFields.map((field) => <option key={field.id} value={field.id}>{field.name}</option>)}
                </select>
              </label>
            </div>
          </li>)}
        </ol>
        <div className="document-field-settings-other">
          <strong>Other fields · {availableFields.length} unassigned</strong>
          <p>Populated fields appear here automatically, including fields added to Paperless later. Empty fields can be added when needed.</p>
        </div>
        <button type="button" className="btn" disabled={busy} onClick={() => {
          setDetailGroups((current) => [...current, { id: groupId(), name: 'New group', field_ids: [], visible: true }]);
        }}>Add detail group</button>
      </>}
      <p className="document-field-settings-hint">
        {detailSubject === 'default'
          ? 'This default applies to all document types without a specific layout.'
          : `Hidden groups for ${catalog.document_types.find((type) => String(type.id) === detailSubject)?.name || 'this type'} do not show empty fields. Populated fields remain visible in Other fields.`}
      </p>
      <div className="document-field-settings-actions">
        <button type="button" className="btn primary" disabled={busy} onClick={saveDetail}>Save detail layout</button>
        {detailSubject === 'default'
          ? settings.detail_default_configured ? <button type="button" className="btn" disabled={busy} onClick={resetDetail}>Reset default layout</button> : null
          : activeDetailRule ? <button type="button" className="btn" disabled={busy} onClick={resetDetail}>Use default detail layout</button> : null}
      </div>
    </div>

    {error ? <p role="alert" className="document-field-settings-error">{error}</p> : null}
    {message ? <p role="status" className="document-field-settings-status">{message}</p> : null}
  </section>;
}
