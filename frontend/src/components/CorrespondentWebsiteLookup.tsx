import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import type { DocumentSource, WebsiteLookup } from '../lib/documentSources';
import { Button } from './ui';

export default function CorrespondentWebsiteLookup({ source, disabled, disabledReason, onSaved, onReload, onBusyChange }: {
  source: DocumentSource;
  disabled: boolean;
  disabledReason?: string;
  onSaved: (source: DocumentSource) => void;
  onReload: () => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [lookup, setLookup] = useState<WebsiteLookup | null>(null);
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [settingsError, setSettingsError] = useState('');
  const [locked, setLocked] = useState(false);
  const [logo, setLogo] = useState<{ image: string; correspondentId: number; website: string; revision: string } | null>(null);
  const [logoError, setLogoError] = useState('');
  const [logoSearching, setLogoSearching] = useState(false);

  useEffect(() => { onBusyChange?.(busy); }, [busy, onBusyChange]);

  useEffect(() => { setLogo(null); setLogoError(''); }, [source.correspondent_id, source.website_url, source.updated_at]);

  useEffect(() => {
    let active = true;
    void endpoints.documentSources.websiteLookupSettings().then((result) => {
      if (active) { setEnabled(result.enabled); setSettingsError(''); }
    }).catch((reason: unknown) => {
      if (active) setSettingsError(reason instanceof Error ? reason.message : 'Setting unavailable.');
    });
    return () => { active = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setError('');
    void endpoints.documentSources.websiteLookup(source.correspondent_id).then((result) => {
      if (active) setLookup(result);
    }).catch((reason: unknown) => {
      if (active) { setLookup(null); setError(reason instanceof Error ? reason.message : 'Lookup unavailable.'); }
    });
    return () => { active = false; };
  }, [source.correspondent_id, source.updated_at, revision]);

  useEffect(() => {
    if (lookup?.status !== 'pending') return undefined;
    const timer = window.setTimeout(() => setRevision((value) => value + 1), 2000);
    return () => window.clearTimeout(timer);
  }, [lookup]);

  async function changeSetting(value: boolean) {
    setBusy(true); setSettingsError('');
    try { setEnabled((await endpoints.documentSources.setWebsiteLookupSettings(value)).enabled); }
    catch (reason) { setEnabled(null); setSettingsError(`${reason instanceof Error ? reason.message : 'Setting could not be saved.'} Reload the page to check it.`); }
    finally { setBusy(false); }
  }

  async function start() {
    setBusy(true); setError('');
    try {
      await endpoints.documentSources.startWebsiteLookup(source.correspondent_id);
      setRevision((value) => value + 1);
    } catch (reason) {
      setError(`${reason instanceof Error ? reason.message : 'Lookup could not be started.'} Refresh the lookup before retrying.`);
    } finally { setBusy(false); }
  }

  async function apply(useIcon: boolean) {
    if (!lookup) return;
    setBusy(true); setError('');
    try {
      const saved = await endpoints.documentSources.applyWebsiteLookup(source.correspondent_id, {
        lookup_id: lookup.id, expected_updated_at: source.updated_at, use_icon: useIcon, use_category: !useIcon,
      });
      onSaved(saved);
      setRevision((value) => value + 1);
    } catch (reason) {
      setLocked(true);
      setError(`${reason instanceof Error ? reason.message : 'Suggestion could not be applied.'} Reload the correspondent before retrying.`);
    } finally { setBusy(false); }
  }

  async function searchLogo() {
    if (!source.website_url) return;
    setBusy(true); setLogoSearching(true); setLogoError(''); setLogo(null);
    try {
      const result = await endpoints.documentSources.searchLogo(source.correspondent_id);
      setLogo({ image: result.image, correspondentId: source.correspondent_id, website: source.website_url, revision: source.updated_at });
    } catch (reason) {
      setLogoError(reason instanceof Error ? reason.message : 'Logo search failed.');
    } finally { setBusy(false); setLogoSearching(false); }
  }

  async function saveLogo() {
    if (!logo || logo.correspondentId !== source.correspondent_id || logo.website !== source.website_url || logo.revision !== source.updated_at) return;
    setBusy(true); setLogoError('');
    try {
      const bytes = Uint8Array.from(atob(logo.image), (character) => character.charCodeAt(0));
      const saved = await endpoints.documentSources.uploadCustomIcon(
        source.correspondent_id, source.updated_at, new File([bytes], 'logo.png', { type: 'image/png' }),
      );
      setLogo(null);
      onSaved(saved);
    } catch (reason) {
      setLocked(true);
      setLogoError(`${reason instanceof Error ? reason.message : 'Logo could not be saved.'} Reload the correspondent before retrying.`);
    } finally { setBusy(false); }
  }

  return <details className="correspondent-website-lookup">
    <summary>Website metadata lookup and logo search</summary>
    {disabledReason ? <p>{disabledReason}</p> : null}
    <p>Logo.dev searches the saved website domain. The domain is sent to Logo.dev and the lookup may use API credits.</p>
    <Button disabled={disabled || busy || locked || !source.website_url} onClick={() => void searchLogo()}>Search Logo.dev</Button>
    {logoSearching ? <p role="status">Searching Logo.dev...</p> : null}
    {logoError ? <p role="alert">{logoError}</p> : null}
    {logo && logo.correspondentId === source.correspondent_id && logo.website === source.website_url && logo.revision === source.updated_at ? <div className="correspondent-icon-choice">
      <img className="correspondent-uploaded-icon" alt="Logo.dev suggestion" src={`data:image/png;base64,${logo.image}`} />
      <Button disabled={disabled || busy || locked || Boolean(source.icon)} onClick={() => void saveLogo()}>Use Logo.dev logo</Button>
      {source.icon ? <span>Your existing icon will not be replaced.</span> : null}
    </div> : null}
    <p>Lookup contacts the saved website and its advertised icon host. Suggestions are never applied automatically.</p>
    <label className="correspondent-settings-check"><input type="checkbox" checked={enabled ?? false} disabled={disabled || busy || enabled === null}
      onChange={(event) => void changeSetting(event.target.checked)} /> Automatically look up new or changed websites for all correspondents</label>
    <p>This setting saves immediately and is off by default. Automatic lookup is skipped when an icon is already set.</p>
    {settingsError ? <p role="alert">Lookup setting unavailable: {settingsError}</p> : null}
    <Button disabled={disabled || busy || locked || !source.website_url} onClick={() => void start()}>{lookup?.status === 'pending' ? 'Restart lookup' : 'Look up saved website'}</Button>
    {!source.website_url ? <p>Save a website first.</p> : null}
    {error ? <p role="alert">Website lookup: {error} <Button disabled={busy} onClick={() => setRevision((value) => value + 1)}>Refresh lookup</Button></p> : null}
    {locked ? <Button onClick={onReload}>Reload correspondent</Button> : null}
    {lookup?.status === 'pending' ? <p role="status">Looking up {lookup.website_url}. If the server restarted, restart the lookup.</p> : null}
    {lookup?.status === 'failed' ? <p role="alert">{lookup.error} Retry the lookup.</p> : null}
    {lookup?.status === 'ready' ? <div>
      <p>Suggestions from {lookup.website_url}{lookup.site_title ? ` · ${lookup.site_title}` : ''}</p>
      {lookup.warning ? <p>{lookup.warning}</p> : null}
      {lookup.category ? <p>Category: {lookup.category} <Button disabled={disabled || busy || locked} onClick={() => void apply(false)}>Use suggested category</Button></p> : null}
      {lookup.has_icon ? <div className="correspondent-icon-choice"><img className="correspondent-uploaded-icon" alt="Suggested website icon"
        src={`/api/sources/${source.correspondent_id}/website-lookup/${encodeURIComponent(lookup.id)}/icon`} />
        <Button disabled={disabled || busy || locked || Boolean(source.icon)} onClick={() => void apply(true)}>Use website icon</Button>
        {source.icon ? <span>Your existing icon will not be replaced.</span> : null}</div> : null}
      {!lookup.category && !lookup.has_icon ? <p>No usable category or icon was found.</p> : null}
    </div> : null}
  </details>;
}
