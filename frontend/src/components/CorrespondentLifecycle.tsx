import { useState } from 'react';
import { endpoints } from '../lib/api';
import { humanize, type DocumentSeries, type DocumentSource, type SeriesSchedule, type SourceDisposition } from '../lib/documentSources';
import { Button } from './ui';

type Decision = Extract<SourceDisposition, 'no_series_expected' | 'waiting_for_history' | 'expectations_configured'>;
type ScheduledSeries = DocumentSeries & { schedule: SeriesSchedule; schedule_updated_at: string };
type Preview = {
  source: DocumentSource;
  schedules: ScheduledSeries[];
  eligibleIds: number[];
};

export default function CorrespondentLifecycle({ source, onChanged }: {
  source: DocumentSource;
  onChanged: (source: DocumentSource, message: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [decision, setDecision] = useState<Decision | ''>('');
  const [notes, setNotes] = useState(source.notes ?? '');
  const [revisit, setRevisit] = useState(source.waiting_revisit_date ?? '');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirmReopen, setConfirmReopen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function loadPreview() {
    if (!decision || (decision === 'waiting_for_history' && !revisit)) return;
    setBusy(true);
    setError(null);
    setPreview(null);
    try {
      const [current, series] = await Promise.all([
        endpoints.documentSources.get(source.correspondent_id) as Promise<DocumentSource>,
        endpoints.documentSources.series(source.correspondent_id) as Promise<DocumentSeries[]>,
      ]);
      if (!current.updated_at || series.some((item) => item.source_correspondent_id !== source.correspondent_id || (item.schedule && !item.schedule_updated_at))) {
        throw new Error('Source or schedule revisions are unavailable; the impact cannot be confirmed.');
      }
      if (current.updated_at !== source.updated_at) {
        throw new Error('The correspondent changed. Refresh the workspace before making a decision.');
      }
      const schedules = series.filter((item): item is ScheduledSeries => Boolean(item.schedule && item.schedule_updated_at));
      const statuses = await Promise.all(schedules.map((item) => endpoints.documentSources.seriesScheduleCoverageEligibility(item.id)));
      setPreview({ source: current, schedules, eligibleIds: statuses.flatMap((status, index) => status.eligible ? [index] : []) });
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Impact could not be loaded.');
    } finally {
      setBusy(false);
    }
  }

  async function save() {
    if (!preview || !decision || busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await endpoints.documentSources.setDisposition(source.correspondent_id, {
        disposition: decision,
        waiting_revisit_date: decision === 'waiting_for_history' ? revisit : null,
        notes: notes.trim() || null,
        if_unchanged: {
          source_updated_at: preview.source.updated_at,
          schedules: preview.schedules.map((item) => ({ series_id: item.id, updated_at: item.schedule_updated_at })),
        },
      }) as DocumentSource;
      onChanged(updated, 'Correspondent decision saved.');
    } catch (reason) {
      setPreview(null);
      setError(`${reason instanceof Error ? reason.message : 'The decision could not be saved.'} Refresh and preview again before retrying.`);
    } finally {
      setBusy(false);
    }
  }

  async function reopen() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await endpoints.documentSources.reopen(source.correspondent_id, {
        reason: 'manual',
        detail: 'Operator reopened source review.',
        clear_no_series_expected: source.disposition === 'no_series_expected',
      }) as DocumentSource;
      onChanged(updated, source.disposition === 'no_series_expected' ? 'No-series decision cleared and review reopened. Monitoring remains off until configured.' : 'Correspondent review reopened. Monitoring is unchanged.');
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Review could not be reopened.');
    } finally {
      setBusy(false);
    }
  }

  return <section id="correspondent-decision" className="correspondent-lifecycle" aria-label="Correspondent decision">
    <h2>Correspondent decision</h2>
    <p>{source.disposition ? humanize(source.disposition) : 'No disposition recorded'} · {source.review_state === 'needs_review' ? 'Review needed' : 'Review completed'}</p>
    {source.disposition === 'waiting_for_history' && source.waiting_revisit_date ? <p>Revisit on {source.waiting_revisit_date}. {source.waiting_monitoring_enabled ? 'Existing monitoring remains active where eligible.' : 'Monitoring remains off until configured.'}</p> : null}
    {source.notes ? <p>Review note: {source.notes}</p> : null}
    {!editing && !confirmReopen ? <div className="correspondent-lifecycle-actions">
      <Button onClick={() => { setEditing(true); setNotes(source.notes ?? ''); setRevisit(source.waiting_revisit_date ?? ''); setError(null); }}>Review source decision</Button>
      {source.review_state === 'resolved' || source.disposition === 'no_series_expected' ? <Button onClick={() => { setConfirmReopen(true); setError(null); }}>{source.disposition === 'no_series_expected' ? 'Clear no-series decision' : 'Reopen review'}</Button> : null}
    </div> : null}
    {confirmReopen ? <div className="lifecycle-preview">
      <p>{source.disposition === 'no_series_expected' ? 'Clear “No series expected” and reopen review. Schedules and documents remain unchanged; monitoring stays off until explicitly configured.' : 'Reopen correspondent review. The disposition, schedules and monitoring remain unchanged.'}</p>
      <div className="correspondent-lifecycle-actions"><Button variant="primary" disabled={busy} onClick={() => void reopen()}>{busy ? 'Reopening…' : 'Confirm reopen'}</Button><Button disabled={busy} onClick={() => setConfirmReopen(false)}>Cancel</Button></div>
    </div> : null}
    {editing ? <div className="lifecycle-form">
      <label>Decision<select value={decision} disabled={busy} onChange={(event) => { setDecision(event.target.value as Decision | ''); setPreview(null); }}>
        <option value="">Choose a decision</option><option value="no_series_expected">No series expected</option><option value="waiting_for_history">Waiting for more history</option><option value="expectations_configured">Expectations configured</option>
      </select></label>
      {decision === 'waiting_for_history' ? <label>Revisit date<input type="date" disabled={busy} value={revisit} onChange={(event) => { setRevisit(event.target.value); setPreview(null); }} /></label> : null}
      <label>Review note<textarea maxLength={4000} rows={3} disabled={busy} value={notes} onChange={(event) => { setNotes(event.target.value); setPreview(null); }} /></label>
      <p>Waiting postpones review; it preserves existing monitoring. No-series expected stops monitoring after confirmation. Neither decision deletes schedules or documents.</p>
      <div className="correspondent-lifecycle-actions"><Button disabled={busy || !decision || (decision === 'waiting_for_history' && !revisit)} onClick={() => void loadPreview()}>{busy ? 'Loading…' : 'Preview impact'}</Button><Button disabled={busy} onClick={() => { setEditing(false); setPreview(null); setError(null); }}>Cancel</Button></div>
      {preview ? <div className="lifecycle-preview" aria-label="Decision impact preview">
        <h3>Impact before confirmation</h3>
        <p>Decision: <strong>{humanize(decision)}</strong>{decision === 'waiting_for_history' ? ` · Revisit ${revisit}` : ''}</p>
        {decision === 'no_series_expected' ? <p>{preview.eligibleIds.length} currently eligible {preview.eligibleIds.length === 1 ? 'schedule will' : 'schedules will'} stop monitoring. All schedule settings and documents remain intact.</p> : decision === 'waiting_for_history' ? <p>Existing monitoring stays {preview.source.disposition === 'expectations_configured' || preview.source.waiting_monitoring_enabled ? 'active where eligible' : 'off until configured'}; no schedule settings change.</p> : <p>Confirmed schedules with monitoring enabled can become eligible again; review each schedule before confirming.</p>}
        {preview.schedules.length ? <ul>{preview.schedules.map((item, index) => <li key={item.id}><strong>{item.name}</strong> · {humanize(item.schedule.expectation_mode)} · {humanize(item.schedule.status)} · {humanize(item.schedule.monitoring_mode)} monitoring · {preview.eligibleIds.includes(index) ? 'Eligible now' : 'Not eligible now'}</li>)}</ul> : <p>No series have schedule policies configured.</p>}
        <p>Review note: {notes.trim() || 'None'}</p>
        {decision === 'expectations_configured' && !preview.schedules.some((item) => item.schedule.status === 'confirmed' && item.schedule.expectation_mode !== 'not_expected') ? <p role="alert">Confirm at least one schedule before choosing expectations configured.</p> : null}
        <Button variant="primary" disabled={busy || (decision === 'expectations_configured' && !preview.schedules.some((item) => item.schedule.status === 'confirmed' && item.schedule.expectation_mode !== 'not_expected'))} onClick={() => void save()}>{busy ? 'Saving…' : 'Confirm decision'}</Button>
      </div> : null}
    </div> : null}
    {error ? <p role="alert">{error}</p> : null}
  </section>;
}
