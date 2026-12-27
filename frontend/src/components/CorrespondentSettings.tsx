import { IconPicker } from '@rsocko/icon-picker';
import { parseIconValue } from '@rsocko/icon-picker/core';
import '@rsocko/icon-picker/styles.css';
import { Building2 } from 'lucide-react';
import { DynamicIcon, iconNames } from 'lucide-react/dynamic';
import { useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, endpoints } from '../lib/api';
import { correspondentTarget } from '../lib/routeTargets';
import { matchingAlgorithms, type DocumentSource, type PaperlessCorrespondentSettings } from '../lib/documentSources';
import { Button } from './ui';
import CorrespondentWebsiteLookup from './CorrespondentWebsiteLookup';
import CorrespondentLifecycle from './CorrespondentLifecycle';
import { useCorrespondentDecision } from './useCorrespondentDecision';

type LocalDraft = { category: string; website: string; icon: string | null };
type PaperlessDraft = Pick<PaperlessCorrespondentSettings, 'name' | 'match' | 'matching_algorithm' | 'is_insensitive'>;

export function CorrespondentIcon({ value, correspondentId, revision }: { value?: string | null; correspondentId?: number; revision?: string }) {
  if (value === 'upload' && correspondentId) return <img className="correspondent-uploaded-icon"
    src={`/api/sources/${correspondentId}/custom-icon?revision=${encodeURIComponent(revision ?? '')}`} alt="" />;
  const parsed = parseIconValue(value);
  if (parsed?.source === 'lucide') {
    const name = iconNames.find((item) => item === parsed.name);
    if (name) return <DynamicIcon name={name} size={24} aria-hidden="true" />;
  }
  if (parsed?.source === 'emoji') return <span aria-hidden="true">{parsed.name}</span>;
  return <Building2 size={24} aria-hidden="true" />;
}

function localDraft(source: DocumentSource): LocalDraft {
  return { category: source.category ?? '', website: source.website_url ?? '', icon: source.icon ?? null };
}
function paperlessDraft(settings: PaperlessCorrespondentSettings): PaperlessDraft {
  return { name: settings.name, match: settings.match, matching_algorithm: settings.matching_algorithm, is_insensitive: settings.is_insensitive };
}

export default function CorrespondentSettings({ source, onSaved, onReload, onBusyChange, onDecisionChanged, initialEditing = false }: {
  source: DocumentSource;
  onSaved: (source: DocumentSource) => void;
  onReload: () => void;
  onBusyChange?: (busy: boolean) => void;
  onDecisionChanged?: (source: DocumentSource, message: string) => void;
  initialEditing?: boolean;
}) {
  const [baseline, setBaseline] = useState(source);
  const [local, setLocal] = useState(() => localDraft(source));
  const [paperless, setPaperless] = useState<PaperlessCorrespondentSettings | null>(null);
  const [paperlessValue, setPaperlessValue] = useState<PaperlessDraft | null>(null);
  const [paperlessError, setPaperlessError] = useState('');
  const [revision, setRevision] = useState(0);
  const [editing, setEditing] = useState(initialEditing);
  const [busy, setBusy] = useState(false);
  const [lookupBusy, setLookupBusy] = useState(false);
  const [reopening, setReopening] = useState(false);
  const decision = useCorrespondentDecision(baseline);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [localLocked, setLocalLocked] = useState(false);
  const [remoteLocked, setRemoteLocked] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerConsent, setPickerConsent] = useState(false);
  const [iconError, setIconError] = useState('');
  const [syncFailed, setSyncFailed] = useState(false);
  const [iconFile, setIconFile] = useState<File | null>(null);

  useEffect(() => { onBusyChange?.(busy || lookupBusy || reopening); }, [busy, lookupBusy, reopening, onBusyChange]);

  useEffect(() => {
    let active = true;
    setPaperlessError('');
    void endpoints.documentSources.paperlessSettings(source.correspondent_id).then((value) => {
      if (active) { setPaperless(value); setPaperlessValue(paperlessDraft(value)); setRemoteLocked(false); }
    }).catch((reason: unknown) => {
      if (active) { setPaperless(null); setPaperlessValue(null); setPaperlessError(reason instanceof Error ? reason.message : 'Settings could not be loaded.'); }
    });
    return () => { active = false; };
  }, [source.correspondent_id, revision]);

  function chooseIcon(value: string) {
    const parsed = parseIconValue(value);
    if (!parsed || (parsed.source !== 'emoji' && (parsed.source !== 'lucide' || !iconNames.some((name) => name === parsed.name)))) {
      setIconError('Choose an emoji or a Lucide icon available in OWL. Other icon sources require external loading.');
      return;
    }
    setIconError('');
    setLocal((current) => ({ ...current, icon: parsed.source === 'lucide' ? `lucide:${parsed.name}` : parsed.name }));
    setPickerOpen(false);
    setPickerConsent(false);
  }

  async function uploadIcon() {
    if (!iconFile || busy || reopening || localLocked) return;
    if (iconFile.size > 1024 * 1024) { setIconError('Choose an image no larger than 1 MB.'); return; }
    setBusy(true); setIconError(''); setError('');
    try {
      const saved = await endpoints.documentSources.uploadCustomIcon(source.correspondent_id, baseline.updated_at, iconFile);
      setBaseline(saved);
      setLocal((current) => ({ ...current, icon: 'upload' }));
      setIconFile(null);
      onSaved(saved);
      setNotice('Uploaded icon saved. Other changes still need to be saved.');
    } catch (reason) {
      if (reason instanceof ApiError && (reason.status === 413 || reason.status === 422)) {
        setIconError(reason.message);
      } else {
        setLocalLocked(true);
        setError(`Icon upload could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload the correspondent before trying again.`);
      }
    } finally { setBusy(false); }
  }

  async function save() {
    if (busy || reopening || localLocked || remoteLocked || !decision.valid) return;
    const website = local.website.trim();
    if (website) {
      try {
        const url = new URL(website);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error();
      } catch {
        setError('Enter a complete HTTP or HTTPS website URL without credentials.');
        return;
      }
    }
    const localChanged = local.category.trim() !== (baseline.category ?? '') || website !== (baseline.website_url ?? '') || local.icon !== (baseline.icon ?? null);
    const remoteChanged = paperless && paperlessValue && JSON.stringify(paperlessDraft(paperless)) !== JSON.stringify(paperlessValue);
    if (!localChanged && !remoteChanged && !decision.decision) { setEditing(false); return; }
    if (remoteChanged && !paperless?.writes_enabled) { setError('Paperless writes are disabled.'); return; }
    setBusy(true); setError(''); setNotice('');
    let currentBaseline = baseline;
    let decisionSaved = false;
    if (decision.decision) {
      try {
        const saved = await decision.save();
        if (!saved) { setBusy(false); return; }
        currentBaseline = saved;
        setBaseline(saved);
        onSaved(saved);
        onDecisionChanged?.(saved, 'Correspondent decision saved.');
        decisionSaved = true;
      } catch {
        setBusy(false);
        return;
      }
    }
    let localSaved = false;
    if (localChanged) {
      try {
        const saved = await endpoints.documentSources.setMetadata(source.correspondent_id, {
          category: local.category.trim() || null, website_url: website || null,
          icon: local.icon, expected_updated_at: currentBaseline.updated_at,
        });
        setBaseline(saved); onSaved(saved); localSaved = true;
      } catch (reason) {
        if (reason instanceof ApiError && reason.status === 422) {
          setError(`${decisionSaved ? 'The decision was saved. ' : ''}OWL rejected these settings: ${reason.message}. Correct the fields and try again.`);
        } else {
          setLocalLocked(true);
          setError(`${decisionSaved ? 'The decision was saved. ' : ''}OWL settings could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload the correspondent before trying again.`);
        }
        setBusy(false);
        return;
      }
    }
    if (remoteChanged && paperless && paperlessValue) {
      try {
        const updated = await endpoints.documentSources.updatePaperlessSettings(source.correspondent_id, { ...paperlessValue, expected_revision: paperless.revision });
        setPaperless(updated); setPaperlessValue(paperlessDraft(updated));
      } catch (reason) {
        const detail = reason instanceof ApiError ? reason.details as { detail?: { code?: string } } | undefined : undefined;
        if (detail?.detail?.code === 'paperless_saved_local_sync_failed') {
          setLocalLocked(true);
          setSyncFailed(true);
          setError(`${decisionSaved ? 'The decision was saved. ' : ''}${localSaved ? 'OWL metadata was saved. ' : ''}Paperless settings were saved, but OWL could not refresh the correspondent name. Sync sources before trying again.`);
        } else if (reason instanceof ApiError && (reason.status === 400 || reason.status === 422)) {
          setError(`${decisionSaved ? 'The decision was saved. ' : ''}${localSaved ? 'OWL settings were saved. ' : ''}Paperless rejected these settings: ${reason.message}. Correct the fields and try again.`);
        } else {
          setRemoteLocked(true);
          setError(`${decisionSaved ? 'The decision was saved. ' : ''}${localSaved ? 'OWL settings were saved. ' : ''}Paperless settings could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload Paperless settings before trying again.`);
        }
        setBusy(false);
        return;
      }
      try {
        const refreshed = await endpoints.documentSources.get(source.correspondent_id) as DocumentSource;
        setBaseline(refreshed); onSaved(refreshed);
      } catch (reason) {
        setLocalLocked(true);
        setError(`${decisionSaved ? 'The decision was saved. ' : ''}Paperless settings were saved, but OWL could not refresh the correspondent: ${reason instanceof Error ? reason.message : 'Unknown error'}. Reload the correspondent.`);
        setBusy(false);
        return;
      }
    }
    setBusy(false); setEditing(false); setPickerOpen(false); setPickerConsent(false);
    setNotice('Correspondent settings saved.');
  }

  return <div className="correspondent-settings-editor">
    <div className="correspondent-settings-heading"><div><h2>Correspondent settings</h2>
      <p>{source.category ?? 'Uncategorized'} · {paperless ? `Matching: ${matchingAlgorithms[paperless.matching_algorithm] ?? 'Unknown'}` : paperlessError ? 'Matching unavailable' : 'Loading matching settings…'}</p>
      {source.website_url ? <p><a href={source.website_url} target="_blank" rel="noreferrer">Open website</a></p> : null}
    </div>{!editing ? <Button onClick={() => { setBaseline(source); setLocal(localDraft(source)); setPaperlessValue(paperless ? paperlessDraft(paperless) : null); setEditing(true); setNotice(''); setError(''); setIconError(''); }}>Edit settings</Button> : null}</div>
    {paperlessError ? <p role="alert">Paperless settings unavailable: {paperlessError} <Button disabled={busy} onClick={() => setRevision((value) => value + 1)}>Retry Paperless settings</Button></p> : null}
    {paperless && paperless.name !== source.current_name ? <p>Paperless calls this correspondent “{paperless.name}”, but OWL has “{source.current_name}”. Use Sync Paperless in <Link to={correspondentTarget()}>Correspondents</Link> to update OWL.</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {editing ? <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <fieldset disabled={busy || reopening || localLocked}>
      <label>Category<input value={local.category} maxLength={80} onChange={(event) => setLocal({ ...local, category: event.target.value })} /></label>
      <label>Website<input type="url" value={local.website} maxLength={2048} placeholder="https://example.com" onChange={(event) => setLocal({ ...local, website: event.target.value })} /></label>
      <div className="correspondent-icon-choice"><span>Icon</span><CorrespondentIcon value={local.icon} correspondentId={source.correspondent_id} revision={baseline.updated_at} /><Button type="button" onClick={() => { setPickerOpen((value) => !value); setPickerConsent(false); }}>{pickerOpen ? 'Close icon picker' : 'Choose icon'}</Button>{local.icon ? <Button type="button" onClick={() => setLocal({ ...local, icon: null })}>Clear icon</Button> : null}</div>
      <label>Custom icon <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { setIconFile(event.target.files?.[0] ?? null); setIconError(''); }} /></label>
      <p>PNG, JPEG, or WebP up to 1 MB. Uploading saves the icon immediately; other settings remain in this draft.</p>
      <Button type="button" disabled={!iconFile || busy || localLocked} onClick={() => void uploadIcon()}>Upload icon now</Button>
      {pickerOpen ? <div className="correspondent-icon-picker"><p>Icon search contacts Iconify and other public icon providers. Search terms are sent to those providers; do not enter correspondent names or private data.</p>
        {!pickerConsent ? <Button type="button" onClick={() => setPickerConsent(true)}>Continue to external icon picker</Button> : <IconPicker value={local.icon} onChange={chooseIcon} />}</div> : null}
      {iconError ? <p role="alert">{iconError}</p> : null}
      </fieldset>
      <p>OWL stores the category, website, and selected icon locally.</p>
      {paperless && paperlessValue ? <fieldset disabled={busy || reopening || !paperless.writes_enabled || remoteLocked}>
        <legend>Filing and matching</legend>
        <label>Name<input value={paperlessValue.name} maxLength={500} required onChange={(event) => setPaperlessValue({ ...paperlessValue, name: event.target.value })} /></label>
        <label>Document matching<select value={paperlessValue.matching_algorithm} onChange={(event) => setPaperlessValue({ ...paperlessValue, matching_algorithm: Number(event.target.value) })}>{matchingAlgorithms.map((label, index) => <option value={index} key={label}>{label}</option>)}</select></label>
        <label>Match text<input value={paperlessValue.match} maxLength={255} onChange={(event) => setPaperlessValue({ ...paperlessValue, match: event.target.value })} /></label>
        <label className="correspondent-settings-check"><input type="checkbox" checked={paperlessValue.is_insensitive} onChange={(event) => setPaperlessValue({ ...paperlessValue, is_insensitive: event.target.checked })} /> Case-insensitive matching</label>
      </fieldset> : null}
      {paperless && !paperless.writes_enabled ? <p>Paperless writes are disabled; you can still save OWL settings.</p> : null}
      <p>Paperless settings affect future matching. OWL checks for changes before saving, but Paperless does not provide an atomic update.</p>
      <CorrespondentLifecycle source={baseline} draft={decision} disabled={busy || localLocked || remoteLocked} onReopeningChange={setReopening} onReload={onReload}
        onReopened={(updated, message) => { setBaseline(updated); onSaved(updated); onDecisionChanged?.(updated, message); }} />
      {error ? <p role="alert">{error}</p> : null}
      {localLocked && !syncFailed ? <Button type="button" onClick={onReload}>Reload correspondent (discard draft)</Button> : null}
      {syncFailed ? <Link to={correspondentTarget()}>Open Correspondents to sync</Link> : null}
      {remoteLocked ? <Button type="button" onClick={() => setRevision((value) => value + 1)}>Reload Paperless settings (discard Paperless draft)</Button> : null}
      <div className="correspondent-category-actions"><Button type="submit" variant="primary" disabled={busy || reopening || localLocked || remoteLocked || !decision.valid}>{busy ? 'Saving…' : 'Save settings'}</Button><Button type="button" disabled={busy || reopening || localLocked || remoteLocked} onClick={() => { decision.reset(); setEditing(false); setPickerOpen(false); setPickerConsent(false); setError(''); }}>Cancel</Button></div>
    </form> : null}
    <CorrespondentWebsiteLookup source={source} disabled={editing || busy} onSaved={onSaved} onReload={onReload} onBusyChange={setLookupBusy} />
  </div>;
}
