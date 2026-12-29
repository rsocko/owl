import { humanize, type SeriesAcquisition } from '../lib/documentSources';

const channels = ['paperless_mail', 'email_manual', 'direct_api', 'portal_manual', 'snail_mail', 'linked_storage', 'unknown'];

export default function SeriesAcquisitionFields({ acquisition, notes, onChange }: {
  acquisition: SeriesAcquisition | null;
  notes: string;
  onChange: (acquisition: SeriesAcquisition | null, notes: string) => void;
}) {
  return <>
    <label>How do you receive this document?
      <select value={acquisition?.channel ?? ''} onChange={(event) => {
        const channel = event.target.value;
        if (!channel) { onChange(null, notes); return; }
        const delivery_mode = channel === 'snail_mail' ? 'physical'
          : ['portal_manual', 'email_manual', 'direct_api', 'linked_storage'].includes(channel) ? 'pull' : 'push';
        onChange({ ...acquisition, channel, delivery_mode, instructions: acquisition?.instructions ?? null, portal_url: acquisition?.portal_url ?? null }, notes);
      }}>
        <option value="">Not configured</option>
        {channels.map((channel) => <option key={channel} value={channel}>{humanize(channel)}</option>)}
      </select>
    </label>
    {acquisition ? <>
      <label>Portal URL (optional)<input type="url" value={acquisition.portal_url ?? ''} onChange={(event) => onChange({ ...acquisition, portal_url: event.target.value || null }, notes)} /></label>
      {acquisition.instructions != null ? <label>Additional retrieval instructions<textarea rows={2} maxLength={2000} value={acquisition.instructions} onChange={(event) => onChange({ ...acquisition, instructions: event.target.value }, notes)} /></label> : null}
    </> : null}
    <label>Retrieval guidance<textarea rows={3} maxLength={4000} value={notes} onChange={(event) => onChange(acquisition, event.target.value)} /></label>
  </>;
}
