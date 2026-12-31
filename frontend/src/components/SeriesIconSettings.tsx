import { getIconUrl, parseIconValue } from '@rsocko/icon-picker/core';
import { IconPicker } from '@rsocko/icon-picker/picker';
import { useEffect, useId, useRef, useState } from 'react';
import { ApiError, endpoints } from '../lib/api';
import type { DocumentSeries } from '../lib/documentSources';
import { splitIcon } from './CorrespondentIcon';
import { recoverPickerBrand, supportsColor, withColor } from '../lib/iconPicker';
import { SeriesIcon } from './SeriesIcon';
import { Button } from './ui';
import '../styles/correspondents.css';

export default function SeriesIconSettings({ series, saving, setSaving, onSaved, onReload, onDraftChange }: {
  series: DocumentSeries;
  saving: boolean;
  setSaving: (value: boolean) => void;
  onSaved: (series: DocumentSeries) => void;
  onReload: () => void;
  onDraftChange?: (dirty: boolean) => void;
}) {
  const [icon, setIcon] = useState(series.icon ?? null);
  const [file, setFile] = useState<File | null>(null);
  const [open, setOpen] = useState(false);
  const [color, setColor] = useState<string>();
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [locked, setLocked] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const title = useId();
  const hint = useId();
  const dirty = icon !== (series.icon ?? null);
  useEffect(() => { onDraftChange?.(dirty); }, [dirty, onDraftChange]);

  useEffect(() => {
    const element = dialog.current;
    const button = trigger.current;
    if (!open || !element) return;
    if (typeof element.showModal === 'function') element.showModal();
    else element.open = true;
    return () => {
      if (element.open && typeof element.close === 'function') element.close();
      button?.focus();
    };
  }, [open]);

  function chooseIcon(value: string) {
    const parsed = parseIconValue(value);
    const selected = parsed ? withColor(value, parsed, color) : value;
    if (!parsed || selected.length > 120 || (parsed.source !== 'emoji' && !getIconUrl(parsed))) {
      setError('This icon cannot be saved. Choose another icon.');
      return;
    }
    setIcon(selected); setError(''); setNotice(''); setOpen(false);
  }

  function changeColor(value: string) {
    setColor(value || undefined);
    const current = splitIcon(icon).icon;
    if (!current || current === 'upload') return;
    const parsed = parseIconValue(current);
    if (!parsed || !supportsColor(parsed)) return;
    const selected = withColor(current, parsed, value);
    if (selected.length > 120) { setError('This icon cannot be saved with a custom color.'); return; }
    setIcon(selected); setError(''); setNotice('');
  }

  async function save() {
    if (!dirty || saving || locked) return;
    setSaving(true); setError(''); setNotice('');
    try {
      const result = await endpoints.documentSources.updateSeries(series.id, { icon }) as DocumentSeries;
      setIcon(result.icon ?? null); onSaved(result); setNotice('Series icon saved.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Icon could not be saved.');
    } finally { setSaving(false); }
  }

  async function upload() {
    if (!file || saving || locked) return;
    if (file.size > 1024 * 1024) { setError('Choose an image no larger than 1 MB.'); return; }
    setSaving(true); setError(''); setNotice('');
    try {
      const result = await endpoints.documentSources.uploadSeriesIcon(series.id, series.updated_at, file);
      setIcon('upload'); setFile(null); onSaved(result); setNotice('Uploaded icon saved.');
    } catch (reason) {
      if (!(reason instanceof ApiError && (reason.status === 413 || reason.status === 422))) setLocked(true);
      setError(reason instanceof Error ? reason.message : 'Icon upload could not be confirmed.');
    } finally { setSaving(false); }
  }

  return <section className="series-settings-schedule">
    <header><h2>Series icon</h2></header>
    <fieldset disabled={saving || locked}>
      <div className="correspondent-icon-choice"><span>Icon</span><SeriesIcon series={series} value={icon} />
        <Button ref={trigger} type="button" aria-haspopup="dialog" onClick={() => { setColor(splitIcon(icon).color); setError(''); setOpen(true); }}>Choose icon</Button>
        {icon ? <Button type="button" onClick={() => { setIcon(null); setNotice(''); }}>Use default icon</Button> : null}
      </div>
      <label>Custom icon <input type="file" accept="image/png,image/jpeg,image/webp" onChange={(event) => { setFile(event.target.files?.[0] ?? null); setError(''); }} /></label>
      <p>PNG, JPEG, or WebP up to 1 MB. Uploading saves the icon immediately.</p>
      <Button type="button" disabled={!file} onClick={() => void upload()}>Upload icon now</Button>
      <div className="series-settings-actions">
        <Button type="button" variant="primary" disabled={!dirty} onClick={() => void save()}>Save series icon</Button>
        <Button type="button" disabled={!dirty} onClick={() => { setIcon(series.icon ?? null); setError(''); }}>Discard icon change</Button>
      </div>
    </fieldset>
    {notice ? <p role="status">{notice}</p> : null}
    {error ? <p role="alert">{error}{locked ? ' Reload the series before trying again.' : ''}</p> : null}
    {locked ? <Button type="button" onClick={onReload}>Reload series (discard draft)</Button> : null}
    {open ? <dialog ref={dialog} className="correspondent-icon-picker" aria-labelledby={title} aria-describedby={hint} onErrorCapture={recoverPickerBrand}
      onCancel={(event) => { event.preventDefault(); event.stopPropagation(); setOpen(false); }}>
      <header className="correspondent-settings-dialog-header"><h2 id={title}>Choose an icon</h2><Button type="button" onClick={() => setOpen(false)}>Close</Button></header>
      <p id={hint} className="correspondent-settings-dialog-hint">Search can send terms to public icon providers. Do not enter private data.</p>
      <div className="series-settings-actions">
        <Button type="button" onClick={() => chooseIcon('lucide:credit-card')}>Credit card icon</Button>
        <Button type="button" onClick={() => chooseIcon('lucide:house')}>Home icon</Button>
      </div>
      <IconPicker value={icon === 'upload' ? null : splitIcon(icon).icon} onChange={chooseIcon} color={color} onColorChange={changeColor} />
      {error ? <p role="alert">{error}</p> : null}
    </dialog> : null}
  </section>;
}
