import { useEffect, useState } from 'react';
import { ApiError } from '../lib/api';
import { namingRules, type NamingMetadata, type NamingRule, type NamingRuleInput, type TagBinding } from '../lib/namingRules';
import { Button, Card } from './ui';
import NamingRuleTitleReview from './NamingRuleTitleReview';
import { TagPill } from './tags/TagPill';
import TagSelect from './tags/TagSelect';
import TitleCustomFieldBindings from './TitleCustomFieldBindings';

const emptyRule = (): NamingRuleInput => ({
  name: '', correspondent_id: null, document_type_id: null,
  convention: { template: '{document_date} - {document_type}', date_basis: 'document_date', example: '', tag_bindings: [] },
});
function errorMessage(error: unknown) {
  if (error instanceof ApiError && error.details && typeof error.details === 'object'
    && 'detail' in error.details && Array.isArray(error.details.detail)) {
    const messages = error.details.detail
      .filter((item): item is { msg: string } => item && typeof item === 'object' && typeof item.msg === 'string')
      .map(item => item.msg);
    if (messages.length) return messages.join(' ');
  }
  return error instanceof Error ? error.message : 'Please try again.';
}

export default function NamingRulesSettings({ reviewRuleId }: { reviewRuleId?: string | null }) {
  const [rules, setRules] = useState<NamingRule[] | null>(null);
  const [metadata, setMetadata] = useState<NamingMetadata | null>(null);
  const [draft, setDraft] = useState<NamingRuleInput | null>(null);
  const [editing, setEditing] = useState<NamingRule | null>(null);
  const [reviewing, setReviewing] = useState<NamingRule | null>(null);
  const [deleting, setDeleting] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function load() {
    setError('');
    try {
      const [nextRules, nextMetadata] = await Promise.all([namingRules.list(), namingRules.metadata()]);
      setRules(nextRules);
      setMetadata(nextMetadata);
    } catch (err) {
      setError(`Could not load naming rules. ${errorMessage(err)}`);
    }
  }
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (rules && reviewRuleId) {
      const rule = rules.find(item => item.id === reviewRuleId);
      if (rule) setReviewing(rule);
      else setError('This naming rule is no longer available. Refresh Needs Review.');
    }
  }, [rules, reviewRuleId]);

  function edit(rule: NamingRule) {
    setEditing(rule);
    setDraft({
      name: rule.name, correspondent_id: rule.correspondent_id, document_type_id: rule.document_type_id,
      mode: rule.mode, match_tag_id: rule.match_tag_id, match_tag_mode: rule.match_tag_mode,
      convention: { ...rule.convention, tag_bindings: rule.convention.tag_bindings.map(binding => ({ ...binding })) },
    });
    setDeleting(null);
    setError('');
    setNotice('');
  }
  function updateConvention(changes: Partial<NamingRuleInput['convention']>) {
    setDraft(current => current && ({ ...current, convention: { ...current.convention, ...changes } }));
  }
  function updateBinding(index: number, changes: Partial<TagBinding>) {
    if (!draft) return;
    updateConvention({ tag_bindings: draft.convention.tag_bindings.map((item, i) => i === index ? { ...item, ...changes } : item) });
  }
  async function save() {
    if (!draft) return;
    setBusy(true);
    setError('');
    setNotice('');
    try {
      if (editing) await namingRules.update(editing, draft);
      else await namingRules.create(draft);
      setDraft(null);
      setEditing(null);
      await load();
      setNotice('Naming rule saved. Existing titles have not been changed.');
    } catch (err) {
      setError(`Could not save naming rule. ${errorMessage(err)} If another session changed it, reload settings and try again.`);
    } finally { setBusy(false); }
  }
  async function remove(rule: NamingRule) {
    setBusy(true);
    setError('');
    setNotice('');
    try {
      await namingRules.remove(rule);
      setDeleting(null);
      if (editing?.id === rule.id) { setEditing(null); setDraft(null); }
      await load();
      setNotice('Naming rule deleted. Existing titles have not been changed.');
    } catch (err) {
      setError(`Could not delete naming rule. ${errorMessage(err)} If another session changed it, reload settings and try again.`);
    } finally { setBusy(false); }
  }

  return (
    <Card title="Document naming rules">
      <p className="text-muted">Match by correspondent, document type, and/or tag, or create a manual-only pattern. Series conventions take precedence; ambiguous matches require review. Rules never change existing titles automatically.</p>
      {error && <p role="alert">{error} <Button size="sm" onClick={() => void load()}>Reload</Button></p>}
      {notice && <p role="status">{notice}</p>}
      {rules === null && !error && <p>Loading naming rules...</p>}
      {rules && metadata && <>
        {rules.length === 0 ? <p>No reusable naming rules yet.</p> : (
          <ul>
            {rules.map(rule => <li key={rule.id}>
              <strong>{rule.name}</strong>{' '}
              <span className="text-muted">
                ({rule.mode === 'manual' ? 'Manual only' : <>
                  {metadata.correspondents.find(item => item.id === rule.correspondent_id)?.name ?? (rule.correspondent_id ? `Correspondent ${rule.correspondent_id}` : 'Any correspondent')}
                  {' / '}{metadata.document_types.find(item => item.id === rule.document_type_id)?.name ?? (rule.document_type_id ? `Type ${rule.document_type_id}` : 'Any type')}
                  {rule.match_tag_id ? <>{` / ${rule.match_tag_mode === 'descendant' ? 'Under ' : 'Tag '}`}<TagPill tag={rule.match_tag_id} catalog={metadata.tags} /></> : null}
                </>}) — {rule.convention.template}
              </span>{' '}
              <Button size="sm" onClick={() => edit(rule)} disabled={busy}>Edit</Button>{' '}
              <Button size="sm" onClick={() => setReviewing(rule)} disabled={busy}>{rule.mode === 'manual' ? 'Choose documents' : 'Review matching titles'}</Button>{' '}
              {deleting === rule.id ? <>
                <Button size="sm" onClick={() => void remove(rule)} disabled={busy}>Confirm delete</Button>{' '}
                <Button size="sm" onClick={() => setDeleting(null)} disabled={busy}>Cancel</Button>
              </> : <Button size="sm" onClick={() => setDeleting(rule.id)} disabled={busy}>Delete</Button>}
            </li>)}
          </ul>
        )}
        {reviewing && <NamingRuleTitleReview key={reviewing.id} rule={reviewing} onClose={() => setReviewing(null)} />}
        {!draft && <Button onClick={() => { setEditing(null); setDraft(emptyRule()); setError(''); setNotice(''); }}>Add naming rule</Button>}
        {draft && <form onSubmit={event => { event.preventDefault(); void save(); }}>
          <h3>{editing ? 'Edit naming rule' : 'New naming rule'}</h3>
          <div className="field"><label htmlFor="naming-rule-name">Rule name</label><input id="naming-rule-name" required value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} /></div>
          <div className="field"><label htmlFor="naming-rule-mode">Use pattern</label><select id="naming-rule-mode" value={draft.mode ?? 'matching'} onChange={event => setDraft({ ...draft, mode: event.target.value === 'manual' ? 'manual' : 'matching', correspondent_id: null, document_type_id: null, match_tag_id: null })}>
            <option value="matching">Match documents automatically</option><option value="manual">Choose documents manually</option>
          </select></div>
          {draft.mode !== 'manual' && <>
          <div className="field"><label htmlFor="naming-rule-correspondent">Correspondent</label><select id="naming-rule-correspondent" value={draft.correspondent_id ?? ''} onChange={event => setDraft({ ...draft, correspondent_id: event.target.value ? Number(event.target.value) : null })}>
            <option value="">Any correspondent</option>
            {draft.correspondent_id && !metadata.correspondents.some(item => item.id === draft.correspondent_id) && <option value={draft.correspondent_id}>Unavailable correspondent {draft.correspondent_id}</option>}
            {metadata.correspondents.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></div>
          <div className="field"><label htmlFor="naming-rule-type">Document type</label><select id="naming-rule-type" value={draft.document_type_id ?? ''} onChange={event => setDraft({ ...draft, document_type_id: event.target.value ? Number(event.target.value) : null })}>
            <option value="">Any document type</option>
            {draft.document_type_id && !metadata.document_types.some(item => item.id === draft.document_type_id) && <option value={draft.document_type_id}>Unavailable type {draft.document_type_id}</option>}
            {metadata.document_types.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></div>
          <div className="field"><label htmlFor="naming-rule-tag">Tag condition</label><TagSelect inputId="naming-rule-tag" catalog={metadata.tags} emptyLabel="Any tag"
            value={draft.match_tag_id ? String(draft.match_tag_id) : ''}
            onChange={value => setDraft({ ...draft, match_tag_id: value ? Number(value) : null })} /></div>
          {draft.match_tag_id && <div className="field"><label htmlFor="naming-rule-tag-mode">Tag matching</label><select id="naming-rule-tag-mode" value={draft.match_tag_mode ?? 'exact'} onChange={event => setDraft({ ...draft, match_tag_mode: event.target.value === 'descendant' ? 'descendant' : 'exact' })}><option value="exact">Exact tag</option><option value="descendant">Any tag under this parent</option></select></div>}
          <p className="text-muted">Choose at least one condition. All chosen conditions must match. Tag conditions select documents; tag placeholders supply title text.</p>
          </>}
          {draft.mode === 'manual' && <p className="text-muted">Choose documents at review time. Applying this pattern is a one-time change, not a persistent assignment.</p>}
          {draft.mode !== 'manual' && <label><input type="checkbox" checked={draft.convention.queue_enabled ?? true} onChange={event => updateConvention({ queue_enabled: event.target.checked })} /> Show title findings in Needs Review</label>}
          <div className="field"><label htmlFor="naming-rule-template">Title pattern</label><input id="naming-rule-template" required value={draft.convention.template} onChange={event => updateConvention({ template: event.target.value })} /></div>
          <p className="text-muted">Placeholders: {'{document_date}'}, {'{correspondent}'}, {'{document_type}'}, and named tag and custom field placeholders. Optional example: {'{custom_invoice| - %s}'} includes the prefix only when present. Missing required or ambiguous values require review.</p>
          <div className="field"><label htmlFor="naming-rule-example">Example title</label><input id="naming-rule-example" required value={draft.convention.example} onChange={event => updateConvention({ example: event.target.value })} /></div>
          <h4>Named tag placeholders</h4>
          {draft.convention.tag_bindings.map((binding, index) => <fieldset key={index}>
            <legend>Tag placeholder {index + 1}</legend>
            <div className="field"><label htmlFor={`naming-tag-name-${index}`}>Name (for example, form)</label><input id={`naming-tag-name-${index}`} required value={binding.name} onChange={event => updateBinding(index, { name: event.target.value })} /></div>
            <div className="field"><label htmlFor={`naming-tag-parent-${index}`}>Parent tag</label><TagSelect inputId={`naming-tag-parent-${index}`} valueKey="name" catalog={metadata.tags} emptyLabel="Choose a parent tag" value={binding.parent} onChange={parent => updateBinding(index, { parent })} /></div>
            <div className="field"><label htmlFor={`naming-tag-mode-${index}`}>Include</label><select id={`naming-tag-mode-${index}`} value={binding.mode} onChange={event => updateBinding(index, { mode: event.target.value === 'full_path' ? 'full_path' : 'leaf' })}><option value="leaf">Leaf tag</option><option value="full_path">Full tag path</option></select></div>
            <Button size="sm" onClick={() => updateConvention({ tag_bindings: draft.convention.tag_bindings.filter((_, i) => i !== index) })}>Remove placeholder</Button>
          </fieldset>)}
          {draft.convention.tag_bindings.length < 4 && <Button size="sm" onClick={() => updateConvention({ tag_bindings: [...draft.convention.tag_bindings, { name: '', parent: '', mode: 'leaf' }] })}>Add tag placeholder</Button>}
          <h4>Custom field placeholders</h4>
          <TitleCustomFieldBindings bindings={draft.convention.custom_field_bindings ?? []} onChange={custom_field_bindings => updateConvention({ custom_field_bindings })} />
          <div style={{ display: 'flex', gap: 8, marginTop: 16 }}>
            <Button type="submit" disabled={busy || draft.convention.tag_bindings.some(binding => !binding.parent) || (draft.mode !== 'manual' && !draft.correspondent_id && !draft.document_type_id && !draft.match_tag_id)}>Save rule</Button>
            <Button onClick={() => { setDraft(null); setEditing(null); setError(''); }} disabled={busy}>Cancel</Button>
          </div>
        </form>}
      </>}
    </Card>
  );
}
