import { parseApiDate } from '../lib/dateTime';
import { useCallback, useEffect, useState } from 'react';
import {
  Button,
  Card,
  EmptyState,
  ErrorState,
  FilterPills,
  PageHeader,
  SkeletonLoader,
  Toast,
} from '../components/ui';
import { endpoints } from '../lib/api';
import { getToastDuration } from '../lib/toast';
import '../styles/dashboard-view.css';  // shared tab bar styles
import '../styles/correction-history.css';

// ------------------------------------------------------------------
// Types
// ------------------------------------------------------------------

interface CorrectionEvent {
  id: string;
  event_type: string;
  target_type: string;
  target_id: string;
  payload: Record<string, unknown>;
  paperless_synced: boolean;
  paperless_synced_at: string | null;
  undone: boolean;
  undone_at: string | null;
  created_at: string | null;
  created_by: string;
}

interface CorrectionsResponse {
  items: CorrectionEvent[];
  count: number;
  offset: number;
  limit: number;
  paperless_trash_url?: string | null;
}

// ------------------------------------------------------------------
// Helpers
// ------------------------------------------------------------------

function formatDateTime(isoStr: string | null): string {
  if (!isoStr) return '';
  const d = parseApiDate(isoStr);
  if (Number.isNaN(d.getTime())) return isoStr;
  const now = new Date();
  const diffMs = now.getTime() - d.getTime();
  const hours = Math.floor(diffMs / 3600000);
  if (hours < 1) return `${Math.max(1, Math.floor(diffMs / 60000))}m ago`;
  if (hours < 24) return `Today, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  if (hours < 48) return `Yesterday, ${d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

const EVENT_TYPE_MAP: Record<string, { icon: string; label: string; iconClass: string }> = {
  triage_confirm: { icon: '✅', label: 'Confirmed EOB ↔ Bill Match', iconClass: 'match' },
  triage_bulk_confirm_threshold: { icon: '✅', label: 'Bulk Auto-Confirm', iconClass: 'match' },
  triage_reject: { icon: '❌', label: 'Rejected EOB ↔ Bill Match', iconClass: 'reject' },
  triage_defer: { icon: '⏸', label: 'Deferred Item', iconClass: 'orphan' },
  triage_dismissed: { icon: '🗑', label: 'Dismissed', iconClass: 'meta' },
  triage_manual_link: { icon: '🔗', label: 'Manually Linked', iconClass: 'merge' },
};

function getEventDisplay(eventType: string) {
  return EVENT_TYPE_MAP[eventType] || { icon: '📝', label: eventType.replace('triage_', '').replace(/_/g, ' '), iconClass: 'meta' };
}

const FILTER_OPTIONS = [
  { key: 'all', label: 'All' },
  { key: 'match', label: 'Match changes' },
  { key: 'metadata', label: 'Metadata fixes' },
  { key: 'merge', label: 'Merges' },
  { key: 'orphan', label: 'Orphan resolutions' },
  { key: 'series', label: 'Series changes' },
  { key: 'deletions', label: 'Document deletions' },
];

function filterToEventTypes(filter: string): string | undefined {
  switch (filter) {
    case 'match': return 'triage_confirm';  // includes confirm + bulk_confirm
    case 'metadata': return 'triage_metadata_correction';
    case 'merge': return 'triage_manual_link';
    case 'orphan': return 'triage_defer';
    case 'series': return 'triage_series_split';
    case 'deletions': return 'document_deleted';
    default: return undefined;  // 'all' — no filter
  }
}

// ------------------------------------------------------------------
// Diff display component
// ------------------------------------------------------------------

function DiffView({ payload }: { payload: Record<string, unknown> }) {
  const changes = (payload.changes || payload.diff || payload) as Record<string, unknown>;

  // Look for before/after or old/new patterns in payload
  const diffEntries: Array<{ label: string; oldVal: string; newVal: string }> = [];

  if (typeof changes === 'object' && changes !== null) {
    for (const [key, value] of Object.entries(changes)) {
      if (key === 'min_confidence' || key === 'score_pct') continue;
      if (Array.isArray(value) && value.length === 2) {
        diffEntries.push({ label: key, oldVal: String(value[0] ?? ''), newVal: String(value[1] ?? '') });
      } else if (typeof value === 'object' && value !== null) {
        const v = value as Record<string, unknown>;
        if ('before' in v && 'after' in v) {
          diffEntries.push({ label: key, oldVal: String(v.before ?? ''), newVal: String(v.after ?? '') });
        } else if ('old' in v && 'new' in v) {
          diffEntries.push({ label: key, oldVal: String(v.old ?? ''), newVal: String(v.new ?? '') });
        }
      }
    }
  }

  if (diffEntries.length === 0) return null;

  return (
    <div className="ch-diff">
      {diffEntries.map((d) => (
        <div key={d.label} className="ch-diff-row">
          <span className="ch-diff-label">{d.label}:</span>
          <span className="ch-diff-old">{d.oldVal || '(empty)'}</span>
          <span className="ch-diff-arrow">→</span>
          <span className="ch-diff-new">{d.newVal || '(empty)'}</span>
        </div>
      ))}
    </div>
  );
}

// ------------------------------------------------------------------
// Main Component
// ------------------------------------------------------------------

export default function CorrectionHistory() {
  const [items, setItems] = useState<CorrectionEvent[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState('all');
  const [toast, setToast] = useState<{ message: string; tone: 'success' | 'error' } | null>(null);
  const [undoingId, setUndoingId] = useState<string | null>(null);
  const [offset, setOffset] = useState(0);
  const [trashUrl, setTrashUrl] = useState<string | null>(null);

  const loadCorrections = useCallback(async (activeFilter: string, pageOffset: number) => {
    setLoading(true);
    setError(null);
    try {
      const eventType = filterToEventTypes(activeFilter);
      const params = new URLSearchParams();
      if (eventType) params.set('event_type', eventType);
      params.set('limit', '50');
      params.set('offset', String(pageOffset));
      params.set('include_undone', 'true');
      const result = await endpoints.dashboard.corrections(params.toString()) as CorrectionsResponse;
      if (!Array.isArray(result.items)) throw new Error('Correction history returned an invalid response.');
      setItems(result.items);
      setTrashUrl(result.paperless_trash_url ?? null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load corrections');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadCorrections(filter, offset);
  }, [filter, offset, loadCorrections]);

  useEffect(() => {
    if (!toast) return undefined;
    const duration = getToastDuration(toast.tone);
    if (duration <= 0) return undefined;
    const timeout = window.setTimeout(() => setToast(null), duration);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const handleUndo = useCallback(async (eventId: string) => {
    if (!window.confirm('Undo this correction? The triage item will be reverted to pending.')) return;
    setUndoingId(eventId);
    try {
      await endpoints.dashboard.undoCorrection(eventId);
      setItems((prev) => prev.filter((item) => item.id !== eventId));
      setToast({ message: 'Correction undone successfully.', tone: 'success' });
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Undo failed', tone: 'error' });
    } finally {
      setUndoingId(null);
    }
  }, []);

  const handleRestore = useCallback(async (eventId: string) => {
    if (!window.confirm('Restore this document in Paperless? OWL series and period assignments and review work are not restored.')) return;
    setUndoingId(eventId);
    try {
      await endpoints.documents.restoreDeletion(eventId);
      await loadCorrections(filter, offset);
      setToast({ message: 'Restored in Paperless. Review OWL series and period assignments separately.', tone: 'success' });
    } catch (err) {
      setToast({ message: err instanceof Error ? err.message : 'Restore could not be confirmed. Check Paperless.', tone: 'error' });
      await loadCorrections(filter, offset);
    } finally {
      setUndoingId(null);
    }
  }, [filter, offset, loadCorrections]);

  return (
    <>
      <PageHeader
        title="Correction History"
        desc="Chronological record of all triage corrections, with before/after diffs and Paperless sync status."
        actions={
          <Button onClick={() => void loadCorrections(filter, offset)} disabled={loading}>Refresh</Button>
        }
      />

      <div className="ch-integration-note">
        OWL records its correction and deletion attempts here. Paperless maintains its own history
        separately. An interrupted or unconfirmed attempt requires checking Paperless before retrying.
      </div>

      <div className="section">
        <Card>
          <FilterPills
            active={filter}
            onChange={(value) => { setOffset(0); setFilter(value); }}
            options={FILTER_OPTIONS}
          />
        </Card>
      </div>

      {loading && items.length === 0 ? (
        <div className="section"><SkeletonLoader variant="cards" /></div>
      ) : error ? (
        <ErrorState message={error} onRetry={() => void loadCorrections(filter, offset)} />
      ) : items.length === 0 ? (
        <EmptyState title="No correction events" desc="Corrections will appear here as triage items are resolved." />
      ) : (
        <div className="ch-list section">
          {items.map((item) => {
            const display = getEventDisplay(item.event_type);
            const deletion = item.event_type === 'document_deleted';
            const status = typeof item.payload.status === 'string' ? item.payload.status : 'legacy';
            return (
              <div key={item.id} className="ch-entry">
                <div className="ch-header">
                  <div className={`ch-icon ${display.iconClass}`}>{display.icon}</div>
                  <div className="ch-title">{display.label}</div>
                  <time className="ch-time" dateTime={item.created_at ?? undefined} title={item.created_at ?? undefined}>{formatDateTime(item.created_at)}</time>
                </div>
                <div className="ch-body">
                  <div className="ch-detail">
                    {item.target_type === 'eob_match' ? 'EOB match' : item.target_type.replace(/_/g, ' ')}:{' '}
                    <strong>{item.target_id}</strong>
                  </div>

                  <DiffView payload={item.payload} />

                  {deletion ? <>
                    {typeof item.payload.title === 'string' ? <p>{item.payload.title}</p> : null}
                    <p>Status: {status.replaceAll('_', ' ')}. Source: {item.payload.source === 'paperless' ? 'Paperless cleanup' : item.payload.source === 'owl' ? 'OWL' : 'unknown'}.</p>
                    {typeof item.payload.origin === 'string' ? <p>Initiated from: {item.payload.origin.replaceAll('_', ' ')}.</p> : null}
                    {item.undone ? <p>This history entry was previously marked undone; that did not restore the Paperless document.</p> : null}
                    {status === 'legacy' ? <p>This older entry cannot be restored automatically. Check Paperless trash.</p> : null}
                    {Array.isArray(item.payload.periods) && item.payload.periods.length > 0
                      ? <p>Periods affected: {item.payload.periods.map((period: { series_name: string; period_key: string }) => `${period.series_name} · ${period.period_key}`).join(', ')}</p> : null}
                    <details>
                      <summary>Operation details</summary>
                      {item.created_at ? <p>Started: {parseApiDate(item.created_at).toLocaleString()}</p> : null}
                      {Object.entries(item.payload).filter(([key, value]) => key.endsWith('_at') && typeof value === 'string').map(([key, value]) =>
                        <p key={key}>{key.replace(/_at$/, '').replaceAll('_', ' ')}: {parseApiDate(value as string).toLocaleString()}</p>)}
                      {typeof item.payload.reason === 'string' ? <p>Result detail: {item.payload.reason}</p> : null}
                    </details>
                    <p>Restoring in Paperless does not restore OWL series, period assignments or review work.</p>
                    {trashUrl ? <a href={trashUrl} target="_blank" rel="noopener noreferrer">Open current Paperless trash</a> : null}
                  </> : <div className="ch-sync-row">
                    {item.paperless_synced ? (
                      <span className="ch-sync-badge synced">✅ Synced to Paperless</span>
                    ) : (
                      <span className="ch-sync-badge pending">⏳ Pending sync</span>
                    )}
                    {item.paperless_synced_at && (
                      <span className="ch-sync-time">{formatDateTime(item.paperless_synced_at)}</span>
                    )}
                  </div>}

                  <div className="ch-actions">
                    {deletion ? (status === 'completed' || (status === 'cleanup_failed' && item.payload.paperless_deleted_at)) && item.payload.source === 'owl' && item.payload.deployment_id ? <button
                      className="ch-undo" onClick={() => void handleRestore(item.id)} disabled={undoingId === item.id}>
                      {undoingId === item.id ? 'Restoring…' : 'Restore in Paperless'}
                    </button> : null : <button
                      className="ch-undo"
                      onClick={() => void handleUndo(item.id)}
                      disabled={undoingId === item.id}
                    >
                      {undoingId === item.id ? 'Undoing…' : '↩ Undo'}
                    </button>}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
      <div className="ch-actions">
        <Button size="sm" disabled={loading || offset === 0} onClick={() => setOffset(Math.max(0, offset - 50))}>Previous</Button>{' '}
        <Button size="sm" disabled={loading || items.length < 50} onClick={() => setOffset(offset + 50)}>Next</Button>
      </div>

      {toast ? <Toast message={toast.message} tone={toast.tone} onDismiss={() => setToast(null)} /> : null}
    </>
  );
}
