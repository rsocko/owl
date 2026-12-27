import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import { MetadataMultiTypeahead } from './MetadataTypeahead';
import { Button, Card } from './ui';

type Tag = { id: number; name: string };
type TagSettings = { tag_ids: number[]; tags: Tag[]; available: boolean; error?: string };

export default function CorrespondentCategoryTagSettings() {
  const [settings, setSettings] = useState<TagSettings | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  useEffect(() => {
    let active = true;
    void endpoints.sourceCategoryTags.get().then((result) => {
      if (!active) return;
      const next = result as TagSettings;
      setSettings(next);
      setSelectedIds(next.tag_ids.map(String));
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Could not load Paperless tags.');
    }).finally(() => {
      if (active) setLoading(false);
    });
    return () => { active = false; };
  }, []);

  const save = async () => {
    setSaving(true);
    setError('');
    setNotice('');
    try {
      const result = await endpoints.sourceCategoryTags.update(selectedIds.map(Number)) as TagSettings;
      setSettings(result);
      setSelectedIds(result.tag_ids.map(String));
      setNotice('Curated category tags saved.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save curated category tags.');
    } finally {
      setSaving(false);
    }
  };

  const options = [
    ...(settings?.tags ?? []).map((tag) => ({ value: String(tag.id), label: tag.name })),
    ...(settings?.tag_ids ?? [])
      .filter((id) => !(settings?.tags ?? []).some((tag) => tag.id === id))
      .map((id) => ({ value: String(id), label: `Unavailable Paperless tag #${id}` })),
  ];

  return (
    <Card title="Correspondent category tags">
      <p className="text-muted">
        Use existing Paperless tags as optional correspondent category links. An empty curated list offers all Paperless tags.
        OWL-only categories remain available, and linked tags are only suggested during document review.
      </p>
      {loading ? <p role="status">Loading Paperless tags…</p> : (
        <>
          {!settings?.available ? <p role="alert">{settings?.error ?? (error || 'Paperless tags are unavailable.')}</p> : null}
          <MetadataMultiTypeahead
            ariaLabel="Curated correspondent category tags"
            options={options}
            values={selectedIds}
            disabled={!settings?.available || saving}
            onChange={(values) => setSelectedIds(values)}
          />
          {settings?.available ? (
            <p className="text-muted">Select tags to limit choices; clear the list to offer every Paperless tag.</p>
          ) : null}
          {error && settings?.available ? <p role="alert">{error}</p> : null}
          {notice ? <p role="status">{notice}</p> : null}
          <Button variant="primary" onClick={() => void save()}
            disabled={!settings?.available || saving || JSON.stringify(selectedIds) === JSON.stringify(settings?.tag_ids.map(String) ?? [])}>
            {saving ? 'Saving…' : 'Save curated tags'}
          </Button>
        </>
      )}
    </Card>
  );
}
