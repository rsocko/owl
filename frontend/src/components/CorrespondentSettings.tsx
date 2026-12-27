import { IconPicker } from '@rsocko/icon-picker/picker';
import { getIconUrl, parseIconValue, type ParsedIcon } from '@rsocko/icon-picker/core';
import { useEffect, useId, useRef, useState, type SyntheticEvent } from 'react';
import { Link } from 'react-router-dom';
import { brandAsset, brandAssetBase, CorrespondentIcon, splitIcon } from './CorrespondentIcon';
import { ApiError, endpoints } from '../lib/api';
import { correspondentTarget } from '../lib/routeTargets';
import { matchingAlgorithms, type DocumentSource, type PaperlessCorrespondentSettings } from '../lib/documentSources';
import { Button } from './ui';
import CorrespondentWebsiteLookup from './CorrespondentWebsiteLookup';
import CorrespondentLifecycle from './CorrespondentLifecycle';
import { useCorrespondentDecision } from './useCorrespondentDecision';

type LocalDraft = { category: string; categoryTagId: number | null; website: string; icon: string | null };
type CategoryTagSettings = {
  tag_ids: number[];
  tags: Array<{ id: number; name: string }>;
  available: boolean;
  error?: string;
};
type PaperlessDraft = Pick<PaperlessCorrespondentSettings, 'name' | 'match' | 'matching_algorithm' | 'is_insensitive'>;

function supportsColor(icon: ParsedIcon) {
  return icon.source !== 'emoji' && icon.source !== 'dash';
}

function withColor(icon: string, parsed: ParsedIcon, color?: string) {
  return color && supportsColor(parsed) ? `${icon}@${color}` : icon;
}

function recoverPickerBrand(event: SyntheticEvent) {
  const image = event.target;
  if (!(image instanceof HTMLImageElement)) return;
  const alternate = brandAsset(image.src);
  if (alternate) image.src = alternate;
  else if (image.src.startsWith(brandAssetBase)) image.dataset.unavailable = '';
}

function localDraft(source: DocumentSource): LocalDraft {
  return {
    category: source.category ?? '',
    categoryTagId: source.category_tag_id ?? null,
    website: source.website_url ?? '',
    icon: source.icon ?? null,
  };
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
  const [categoryTagSettings, setCategoryTagSettings] = useState<CategoryTagSettings | null>(null);
  const [tagName, setTagName] = useState('');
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
  const [pickerColor, setPickerColor] = useState<string>();
  const [pickerError, setPickerError] = useState('');
  const pickerDialog = useRef<HTMLDialogElement>(null);
  const pickerTrigger = useRef<HTMLButtonElement>(null);
  const pickerTitle = useId();
  const pickerHint = useId();
  const [iconError, setIconError] = useState('');
  const [syncFailed, setSyncFailed] = useState(false);
  const [iconFile, setIconFile] = useState<File | null>(null);

  useEffect(() => { onBusyChange?.(busy || lookupBusy || reopening); }, [busy, lookupBusy, reopening, onBusyChange]);

  useEffect(() => {
    const dialog = pickerDialog.current;
    const trigger = pickerTrigger.current;
    if (!pickerOpen || !dialog) return;
    if (typeof dialog.showModal === 'function') dialog.showModal();
    else dialog.open = true;
    return () => {
      if (dialog.open && typeof dialog.close === 'function') dialog.close();
      trigger?.focus();
    };
  }, [pickerOpen]);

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

  useEffect(() => {
    let active = true;
    void endpoints.sourceCategoryTags.get().then((result) => {
      if (active) setCategoryTagSettings(result as CategoryTagSettings);
    }).catch((reason: unknown) => {
      if (active) setCategoryTagSettings({
        tag_ids: [],
        tags: [],
        available: false,
        error: reason instanceof Error ? reason.message : 'Paperless tags could not be loaded.',
      });
    });
    return () => { active = false; };
  }, [source.correspondent_id]);

  function chooseIcon(value: string) {
    const parsed = parseIconValue(value);
    const icon = parsed ? withColor(value, parsed, pickerColor) : value;
    if (!parsed || icon.length > 120 || (parsed.source !== 'emoji' && !getIconUrl(parsed))) {
      setPickerError('This icon cannot be saved. Choose another icon.');
      return;
    }
    setIconError('');
    setLocal((current) => ({ ...current, icon }));
    setPickerOpen(false);
  }

  function changeIconColor(color: string) {
    setPickerColor(color || undefined);
    const { icon } = splitIcon(local.icon);
    if (!icon || icon === 'upload') return;
    const parsed = parseIconValue(icon);
    if (!parsed || !supportsColor(parsed)) return;
    const updated = withColor(icon, parsed, color);
    if (updated.length > 120) {
      setPickerError('This icon cannot be saved with a custom color.');
      return;
    }
    setPickerError('');
    setLocal((current) => ({ ...current, icon: updated }));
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

  async function createAndLinkTag() {
    const name = tagName.trim();
    if (!name || busy || reopening || !paperless?.writes_enabled) return;
    setBusy(true); setError(''); setNotice('');
    try {
      const response = await endpoints.intake.createTaxonomy('tag', name) as { value: { id: number; name: string } };
      const created = response.value;
      setCategoryTagSettings((current) => current ? {
        ...current,
        tags: [...current.tags.filter((tag) => tag.id !== created.id), created],
      } : current);
      setLocal((current) => ({
        ...current,
        category: current.category || created.name,
        categoryTagId: created.id,
      }));
      setTagName('');
      setNotice(`${created.name} was created in Paperless and linked in this draft. Save settings to keep the link.`);
    } catch (reason) {
      setError(`Could not create Paperless tag: ${reason instanceof Error ? reason.message : 'Unknown error'}.`);
    } finally {
      setBusy(false);
    }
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
    const localChanged = local.category.trim() !== (baseline.category ?? '')
      || local.categoryTagId !== (baseline.category_tag_id ?? null)
      || website !== (baseline.website_url ?? '') || local.icon !== (baseline.icon ?? null);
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
          category: local.category.trim() || null,
          category_tag_id: local.categoryTagId,
          website_url: website || null,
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
    setBusy(false); setEditing(false); setPickerOpen(false);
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
      <label>Category<input list={`category-tags-${source.correspondent_id}`} value={local.category} maxLength={80} onChange={(event) => setLocal({ ...local, category: event.target.value })} /></label>
      <datalist id={`category-tags-${source.correspondent_id}`}>
        {(categoryTagSettings?.tags ?? [])
          .filter((tag) => (categoryTagSettings?.tag_ids.length ?? 0) === 0
            || categoryTagSettings?.tag_ids.includes(tag.id))
          .map((tag) => <option key={tag.id} value={tag.name} />)}
      </datalist>
      <label>Linked Paperless tag
        <select
          value={local.categoryTagId ?? ''}
          disabled={!categoryTagSettings?.available}
          onChange={(event) => setLocal({
            ...local,
            categoryTagId: event.target.value ? Number(event.target.value) : null,
          })}
        >
          <option value="">No linked tag</option>
          {local.categoryTagId != null
            && !(categoryTagSettings?.tags ?? []).some((tag) => tag.id === local.categoryTagId)
            ? <option value={local.categoryTagId}>Unavailable Paperless tag #{local.categoryTagId}</option>
            : null}
          {(categoryTagSettings?.tags ?? [])
            .filter((tag) => (categoryTagSettings?.tag_ids.length ?? 0) === 0
              || categoryTagSettings?.tag_ids.includes(tag.id)
              || tag.id === local.categoryTagId)
            .map((tag) => <option key={tag.id} value={tag.id}>{tag.name}</option>)}
        </select>
      </label>
      {categoryTagSettings && !categoryTagSettings.available
        ? <p>{categoryTagSettings.error ?? 'Paperless tags are unavailable; the saved category and link are preserved.'}</p>
        : null}
      <div className="correspondent-create-category-tag">
        <label>New Paperless tag name<input value={tagName} maxLength={150}
          disabled={busy || reopening || !paperless?.writes_enabled || localLocked}
          onChange={(event) => setTagName(event.target.value)} /></label>
        <Button type="button" disabled={!tagName.trim() || busy || reopening || !paperless?.writes_enabled || localLocked}
          onClick={() => void createAndLinkTag()}>Create and link tag</Button>
      </div>
      <label>Website<input type="url" value={local.website} maxLength={2048} placeholder="https://example.com" onChange={(event) => setLocal({ ...local, website: event.target.value })} /></label>
      <div className="correspondent-icon-choice"><span>Icon</span><CorrespondentIcon value={local.icon} correspondentId={source.correspondent_id} revision={baseline.updated_at} /><Button ref={pickerTrigger} type="button" aria-haspopup="dialog" onClick={() => { setPickerColor(splitIcon(local.icon).color); setPickerError(''); setPickerOpen(true); }}>Choose icon</Button>{local.icon ? <Button type="button" onClick={() => setLocal({ ...local, icon: null })}>Clear icon</Button> : null}</div>
      <label>Custom icon <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { setIconFile(event.target.files?.[0] ?? null); setIconError(''); }} /></label>
      <p>PNG, JPEG, or WebP up to 1 MB. Uploading saves the icon immediately; other settings remain in this draft.</p>
      <Button type="button" disabled={!iconFile || busy || localLocked} onClick={() => void uploadIcon()}>Upload icon now</Button>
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
      <div className="correspondent-category-actions"><Button type="submit" variant="primary" disabled={busy || reopening || localLocked || remoteLocked || !decision.valid}>{busy ? 'Saving…' : 'Save settings'}</Button><Button type="button" disabled={busy || reopening || localLocked || remoteLocked} onClick={() => { decision.reset(); setEditing(false); setPickerOpen(false); setError(''); }}>Cancel</Button></div>
    </form> : null}
    {pickerOpen ? <dialog ref={pickerDialog} className="correspondent-icon-picker" aria-labelledby={pickerTitle} aria-describedby={pickerHint} onErrorCapture={recoverPickerBrand}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); setPickerOpen(false); }}>
      <header className="correspondent-settings-dialog-header">
        <h2 id={pickerTitle}>Choose an icon</h2>
        <Button type="button" onClick={() => setPickerOpen(false)}>Close</Button>
      </header>
      <p id={pickerHint} className="correspondent-settings-dialog-hint">Search can send terms to public icon providers. Do not enter private data.</p>
      <IconPicker value={local.icon === 'upload' ? null : splitIcon(local.icon).icon} onChange={chooseIcon} color={pickerColor} onColorChange={changeIconColor} />
      {pickerError ? <p role="alert">{pickerError}</p> : null}
    </dialog> : null}
    <CorrespondentWebsiteLookup source={source} disabled={editing || busy} onSaved={onSaved} onReload={onReload} onBusyChange={setLookupBusy} />
  </div>;
}
