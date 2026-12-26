import { useEffect, useState } from 'react';
import { api } from '../lib/api';
import { Badge, Button, Card } from './ui';
import './SeriesTagProjection.css';

type ProjectionItem = {
  document_id: number;
  tag_id: number;
  status: string;
  reason: string | null;
  task_id: string | null;
  generation: number;
  can_retry: boolean;
  can_leave_unchanged: boolean;
  can_remove_tag: boolean;
  can_add_tag: boolean;
  observed_member: boolean | null;
  observed_tagged: boolean | null;
  updated_at: string;
};

type ProjectionConfig = {
  enabled: boolean;
  tag_id: number | null;
  write_enabled: boolean;
  worker_error?: string | null;
  items: ProjectionItem[];
};

type Tag = { id: number; name: string };
type Preview = {
  preview_id: string;
  documents: { document_id: number; action: 'would_add' | 'already_tagged' | 'outside_series' }[];
};

const path = '/api/series-tag-projection';
const message = (error: unknown) => error instanceof Error ? error.message : 'Please try again.';

export default function SeriesTagProjection() {
  const [config, setConfig] = useState<ProjectionConfig | null>(null);
  const [tags, setTags] = useState<Tag[]>([]);
  const [enabled, setEnabled] = useState(false);
  const [tagId, setTagId] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [removeId, setRemoveId] = useState<number | null>(null);
  const [addId, setAddId] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [tagsLoading, setTagsLoading] = useState(true);
  const [tagsError, setTagsError] = useState('');
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const dirty = config !== null && (enabled !== config.enabled || tagId !== (config.tag_id?.toString() ?? ''));

  async function load() {
    setLoading(true);
    setError('');
    try {
      const next = await api.get<ProjectionConfig>(path);
      if (typeof next?.enabled !== 'boolean' || !Array.isArray(next.items)) {
        throw new Error('The server returned an invalid response.');
      }
      setConfig(next);
      setEnabled(next.enabled);
      setTagId(next.tag_id?.toString() ?? '');
      setRemoveId(null);
      setAddId(null);
    } catch (err) {
      setConfig(null);
      setError(`Could not load series tag settings. ${message(err)}`);
    } finally {
      setLoading(false);
    }
  }

  async function loadTags() {
    setTagsLoading(true);
    setTagsError('');
    try {
      const availableTags = await api.get<Tag[]>(`${path}/tags`);
      if (!Array.isArray(availableTags)) throw new Error('The server returned an invalid response.');
      setTags(availableTags);
    } catch (err) {
      setTags([]);
      setTagsError(`Could not load Paperless tags. ${message(err)}`);
    } finally {
      setTagsLoading(false);
    }
  }

  useEffect(() => { void load(); void loadTags(); }, []);

  async function save() {
    setBusy(true);
    setPreview(null);
    setError('');
    setNotice('');
    try {
      const next = await api.put<ProjectionConfig>(path, { enabled, tag_id: tagId ? Number(tagId) : null });
      setConfig(next);
      setEnabled(next.enabled);
      setTagId(next.tag_id?.toString() ?? '');
      setNotice('Series tag settings saved. Existing documents have not been backfilled.');
    } catch (err) {
      setError(`Could not save series tag settings. ${message(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function createPreview() {
    setBusy(true);
    setPreview(null);
    setError('');
    setNotice('');
    try {
      setPreview(await api.post<Preview>(`${path}/backfill/preview`));
    } catch (err) {
      setError(`Could not preview the backfill. ${message(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function applyPreview() {
    if (!preview) return;
    const previewId = preview.preview_id;
    setPreview(null);
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const result = await api.post<{ queued: number }>(`${path}/backfill/apply`, { preview_id: previewId });
      await load();
      setNotice(`Backfill queued for ${result.queued} document(s). Check the status list for progress.`);
    } catch (err) {
      setError(`Could not confirm the backfill. Refresh status and create a new preview before trying again. ${message(err)}`);
    } finally {
      setBusy(false);
    }
  }

  async function act(item: ProjectionItem, action: 'retry' | 'refresh' | 'leave_unchanged' | 'remove_tag' | 'add_tag') {
    if ((action === 'leave_unchanged' || action === 'remove_tag' || action === 'add_tag') && (typeof item.observed_member !== 'boolean' || typeof item.observed_tagged !== 'boolean')) return;
    setBusy(true);
    setPreview(null);
    setError('');
    setNotice('');
    setRemoveId(null);
    setAddId(null);
    try {
      if (action === 'retry' || action === 'refresh') {
        await api.post(`${path}/items/${item.document_id}/${action}`);
      } else {
        await api.post(`${path}/items/${item.document_id}/review`, {
          generation: item.generation, action,
          observed_member: item.observed_member, observed_tagged: item.observed_tagged,
        });
      }
      await load();
      setNotice(`Document ${item.document_id} updated. Review its current status below.`);
    } catch (err) {
      setConfig(null);
      setError(`Could not update document ${item.document_id}. Refresh its status before trying again. ${message(err)}`);
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card title="Paperless series tag">
      <div className="series-tag-projection">
        <p>Optionally mark confirmed series membership with one existing Paperless tag. OWL is authoritative; this tag does not indicate a period or payment status.</p>
        {loading && <p role="status">Loading series tag settings…</p>}
        {error && <p role="alert" className="series-tag-error">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {!loading && !config && <Button onClick={() => void load()}>Try loading again</Button>}
        {config && !loading && <>
          {!config.write_enabled && <p className="series-tag-warning" role="status">Paperless writes are disabled. No series tags can be written until writeback is enabled.</p>}
          {config.worker_error && <p className="series-tag-error" role="alert">Series tag worker error: {config.worker_error}</p>}
          <label className="series-tag-toggle">
            <input type="checkbox" checked={enabled} disabled={busy} onChange={(event) => {
              setEnabled(event.target.checked); setPreview(null); setNotice('');
            }} />
            Enable series tag projection
          </label>
          <p className="text-muted">Disabling stops new submissions but cannot cancel tasks already queued.</p>
          <div className="form-group">
            <label htmlFor="series-projection-tag">Existing Paperless tag</label>
            <select id="series-projection-tag" value={tagId} disabled={busy || tagsLoading || Boolean(tagsError)} onChange={(event) => {
              setTagId(event.target.value); setPreview(null); setNotice('');
            }}>
              <option value="">Select a tag</option>
              {tagId && !tags.some((tag) => String(tag.id) === tagId) && <option value={tagId}>Unavailable tag #{tagId}</option>}
              {tags.map((tag) => <option key={tag.id} value={tag.id}>{tag.name} (#{tag.id})</option>)}
            </select>
            <p className="text-muted">The tag cannot be changed after projection history exists.</p>
            {tagsLoading && <p role="status">Loading Paperless tags…</p>}
            {tagsError && <><p role="alert" className="series-tag-error">{tagsError}</p><Button disabled={busy} onClick={() => void loadTags()}>Retry loading tags</Button></>}
          </div>
          <div className="series-tag-actions">
            <Button variant="primary" disabled={busy || !dirty || (enabled && !tagId)} onClick={() => void save()}>Save series tag settings</Button>
            <Button disabled={busy || dirty} onClick={() => { setPreview(null); setNotice(''); void load(); }}>Refresh series tag status</Button>
          </div>
          {dirty && <p className="text-muted">Save your changes before previewing a backfill or updating status.</p>}

          <section aria-labelledby="series-tag-backfill">
            <h3 id="series-tag-backfill">Backfill existing memberships</h3>
            <p>Preview first. Only documents accessible to the Paperless connection are scanned. Documents already carrying this tag are not silently adopted or removed.</p>
            <p>A successful tag addition by OWL does not prove exclusive ownership. Any later removal requires review.</p>
            <Button disabled={busy || dirty || !config.enabled || !config.tag_id || !config.write_enabled} onClick={() => void createPreview()}>Preview backfill</Button>
            {preview && <div className="series-tag-preview">
              <p><strong>Backfill preview:</strong> {preview.documents.filter((doc) => doc.action === 'would_add').length} to add; {preview.documents.filter((doc) => doc.action === 'already_tagged').length} already tagged; {preview.documents.filter((doc) => doc.action === 'outside_series').length} outside confirmed series.</p>
              <p>Already-tagged documents outside confirmed OWL series will be queued for review, not removed.</p>
              {preview.documents.length > 0 ? <ul>
                {preview.documents.map((doc) => <li key={doc.document_id}>Document {doc.document_id}: {doc.action === 'would_add' ? 'would add tag' : doc.action === 'already_tagged' ? 'already tagged — ownership not assumed' : 'already tagged outside a confirmed OWL series — would queue for review, not remove'}</li>)}
              </ul> : <p>No documents to backfill.</p>}
              <Button variant="primary" disabled={busy || dirty || !config.write_enabled} onClick={() => void applyPreview()}>Confirm and queue backfill</Button>
              <Button disabled={busy} onClick={() => setPreview(null)}>Cancel preview</Button>
            </div>}
          </section>

          <section aria-labelledby="series-tag-status">
            <h3 id="series-tag-status">Projection status</h3>
            <p>Pending, failed, conflicting, or uncertain changes remain here until resolved. Refresh to see the latest status.</p>
            <p>Uncertain submissions remain blocked from retry because an earlier Paperless task may still run.</p>
            {config.items.length === 0 ? <p className="text-muted">No projection activity to show.</p> : <ul className="series-tag-items">
              {config.items.map((item) => <li key={item.document_id}>
                <div className="series-tag-item-heading"><strong>Document {item.document_id}</strong><Badge tone={item.status === 'failed' ? 'danger' : 'warning'}>{item.status.replaceAll('_', ' ')}</Badge></div>
                <p>Tag #{item.tag_id}{item.reason ? ` · ${item.reason}` : ''}</p>
                {(item.can_leave_unchanged || item.can_remove_tag || item.can_add_tag || item.status === 'conflict') && <p>
                  Observed: {typeof item.observed_member === 'boolean' ? (item.observed_member ? 'confirmed OWL series member' : 'not a confirmed OWL series member') : 'series membership unavailable'}; {typeof item.observed_tagged === 'boolean' ? (item.observed_tagged ? 'tag present in Paperless' : 'tag absent from Paperless') : 'Paperless tag state unavailable'}.
                </p>}
                {(item.can_leave_unchanged || item.can_remove_tag || item.can_add_tag) && (typeof item.observed_member !== 'boolean' || typeof item.observed_tagged !== 'boolean') && <p>Review is unavailable until both observations are known. Refresh status to check again.</p>}
                <p className="text-muted">Updated {item.updated_at}{item.task_id ? ` · Task ${item.task_id}` : ''}</p>
                <div className="series-tag-actions">
                  {item.status === 'conflict' && <Button disabled={busy || dirty} onClick={() => void act(item, 'refresh')}>Refresh evidence for document {item.document_id}</Button>}
                  {item.can_retry && <Button disabled={busy || dirty || !config.write_enabled} onClick={() => void act(item, 'retry')}>Retry document {item.document_id}</Button>}
                  {typeof item.observed_member === 'boolean' && typeof item.observed_tagged === 'boolean' && item.can_leave_unchanged && <Button disabled={busy || dirty} onClick={() => void act(item, 'leave_unchanged')}>Leave document {item.document_id} unchanged</Button>}
                  {typeof item.observed_member === 'boolean' && typeof item.observed_tagged === 'boolean' && item.can_add_tag && <Button disabled={busy || dirty || !config.write_enabled} onClick={() => { setRemoveId(null); setAddId(item.document_id); }}>Add tag to document {item.document_id}…</Button>}
                  {typeof item.observed_member === 'boolean' && typeof item.observed_tagged === 'boolean' && item.can_remove_tag && <Button disabled={busy || dirty || !config.write_enabled} onClick={() => { setAddId(null); setRemoveId(item.document_id); }}>Remove tag from document {item.document_id}…</Button>}
                </div>
                {addId === item.document_id && item.can_add_tag && typeof item.observed_member === 'boolean' && typeof item.observed_tagged === 'boolean' && <div className="series-tag-confirm">
                  <p>This will add the configured Paperless tag #{item.tag_id} to confirmed series member document {item.document_id}. It will not change unrelated tags, periods, or payments. Add it?</p>
                  <div className="series-tag-actions">
                    <Button disabled={busy || dirty || !config.write_enabled} onClick={() => void act(item, 'add_tag')}>Confirm tag addition</Button>
                    <Button disabled={busy} onClick={() => setAddId(null)}>Cancel addition</Button>
                  </div>
                </div>}
                {removeId === item.document_id && item.can_remove_tag && typeof item.observed_member === 'boolean' && typeof item.observed_tagged === 'boolean' && <div className="series-tag-confirm">
                  <p>This will remove tag #{item.tag_id} from Paperless document {item.document_id}, including a tag that may have been added outside OWL. It does not change OWL series membership. Remove it?</p>
                  <div className="series-tag-actions">
                    <Button disabled={busy || dirty || !config.write_enabled} onClick={() => void act(item, 'remove_tag')}>Confirm tag removal</Button>
                    <Button disabled={busy} onClick={() => setRemoveId(null)}>Cancel removal</Button>
                  </div>
                </div>}
              </li>)}
            </ul>}
          </section>
        </>}
      </div>
    </Card>
  );
}
