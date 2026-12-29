import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import { Badge, Button, Card } from './ui';
import '../styles/relationship-maintenance.css';

type MetadataSchemaReadiness = {
  status: 'ready' | 'missing' | 'incompatible' | 'write_disabled'
    | 'not_configured' | 'permission_denied' | 'endpoint_unavailable';
  can_setup: boolean;
  ready_count: number;
  total_count: number;
  fields: Array<{
    key: string;
    name: string;
    type: string;
    options: string[];
    status: 'ready' | 'missing' | 'incompatible';
  }>;
};

export default function PaperlessMetadataSchema({ active }: { active: boolean }) {
  const [readiness, setReadiness] = useState<MetadataSchemaReadiness | null>(null);
  const [busy, setBusy] = useState<'check' | 'setup' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    setBusy('check');
    setError(null);
    void endpoints.actionQueue.checkMetadataSchema()
      .then((result) => {
        if (!cancelled) setReadiness(result as MetadataSchemaReadiness);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setReadiness(null);
          setError(err instanceof Error ? err.message : 'Metadata schema could not be checked.');
        }
      })
      .finally(() => {
        if (!cancelled) setBusy(null);
      });
    return () => { cancelled = true; };
  }, [active]);

  const run = async (operation: 'check' | 'setup') => {
    setBusy(operation);
    setError(null);
    setMessage(null);
    try {
      const result = operation === 'check'
        ? await endpoints.actionQueue.checkMetadataSchema()
        : await endpoints.actionQueue.setupMetadataSchema();
      const next = result as MetadataSchemaReadiness;
      setReadiness(next);
      setMessage(operation === 'check'
        ? 'Paperless metadata schema checked.'
        : next.status === 'ready'
          ? 'Complete Paperless metadata schema is ready.'
          : 'Metadata setup completed. Review the field status below.');
    } catch (err) {
      if (operation === 'check') setReadiness(null);
      setError(err instanceof Error ? err.message : 'Metadata schema operation failed.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Card title="Paperless metadata schema">
      <p className="text-muted">
        Validate every active OWL field, including durable document metadata, action status,
        and relationship projections. Setup creates missing fields, renames approved aliases,
        and adds required select choices.
      </p>
      {error && <p role="alert" className="relationship-maintenance__warning">{error}</p>}
      {message && <p role="status">{message}</p>}
      <div className="settings-schema-list" aria-live="polite">
        <div className="settings-schema-row">
          <span>Schema</span>
          <Badge tone={readiness?.status === 'ready' ? 'success' : readiness?.status === 'incompatible' ? 'danger' : 'warning'}>
            {readiness?.status.replaceAll('_', ' ') ?? (error ? 'Check failed' : 'Checking…')}
          </Badge>
        </div>
        <div className="settings-schema-row">
          <span>Ready fields</span>
          <span>{readiness ? `${readiness.ready_count} of ${readiness.total_count}` : '—'}</span>
        </div>
      </div>
      {readiness?.fields.length ? (
        <details>
          <summary>Review field status</summary>
          <div className="settings-schema-list">
            {readiness.fields.map((field) => (
              <div className="settings-schema-row" key={field.key}>
                <span>
                  {field.name}
                  <span className="text-muted">
                    {' · '}{field.type}
                    {field.options.length ? ` · ${field.options.join(', ')}` : ''}
                  </span>
                </span>
                <Badge tone={field.status === 'ready' ? 'success' : field.status === 'incompatible' ? 'danger' : 'warning'}>
                  {field.status}
                </Badge>
              </div>
            ))}
          </div>
        </details>
      ) : null}
      {readiness?.status === 'incompatible' && (
        <p className="relationship-maintenance__warning" role="alert">
          Resolve duplicate or incorrectly typed fields in Paperless before setup. OWL did not
          change the schema.
        </p>
      )}
      {readiness?.status === 'write_disabled' && (
        <p className="text-muted">Enable Paperless writeback before setting up metadata fields.</p>
      )}
      <div className="btn-group">
        <Button onClick={() => void run('check')} disabled={busy !== null}>
          {busy === 'check' ? 'Checking schema…' : 'Check metadata schema'}
        </Button>
        {readiness?.can_setup && (
          <Button variant="primary" onClick={() => void run('setup')} disabled={busy !== null}>
            {busy === 'setup' ? 'Setting up schema…' : 'Set up complete metadata schema'}
          </Button>
        )}
      </div>
    </Card>
  );
}
