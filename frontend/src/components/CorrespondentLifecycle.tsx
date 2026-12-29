import { useState } from 'react';
import { endpoints } from '../lib/api';
import { humanize, type DocumentSource } from '../lib/documentSources';
import { Button } from './ui';
import { type Decision, type useCorrespondentDecision } from './useCorrespondentDecision';

export default function CorrespondentLifecycle({ source, draft, disabled, onReopened, onReopeningChange, onReload }: {
  source: DocumentSource;
  draft: ReturnType<typeof useCorrespondentDecision>;
  disabled: boolean;
  onReopened: (source: DocumentSource, message: string) => void;
  onReopeningChange: (busy: boolean) => void;
  onReload: () => void;
}) {
  const [confirmReopen, setConfirmReopen] = useState(false);
  const [reopening, setReopening] = useState(false);
  const [reopenError, setReopenError] = useState<string | null>(null);
  const { decision, preview } = draft;
  const historical = source.disposition === 'historical_only';
  const clearsDecision = source.disposition === 'no_series_expected' || historical;

  async function reopen() {
    setReopening(true);
    onReopeningChange(true);
    setReopenError(null);
    try {
      const updated = await endpoints.documentSources.reopen(source.correspondent_id, {
        reason: 'manual', detail: 'Operator reopened source review.',
        clear_no_series_expected: source.disposition === 'no_series_expected',
        ...(historical ? { clear_historical_only: true } : {}),
      }) as DocumentSource;
      draft.reset();
      setConfirmReopen(false);
      onReopened(updated, clearsDecision ? 'Correspondent decision cleared and review reopened. Monitoring remains off until configured.' : 'Correspondent review reopened. Monitoring is unchanged.');
    } catch (reason) {
      setReopenError(reason instanceof Error ? reason.message : 'Review could not be reopened.');
    } finally { setReopening(false); onReopeningChange(false); }
  }

  return <section className="correspondent-lifecycle" aria-label="Correspondent decision">
    <h3>Correspondent decision</h3>
    <p>{source.disposition ? humanize(source.disposition) : 'No disposition recorded'} · {source.review_state === 'needs_review' ? 'Review needed' : 'Review completed'}</p>
    {source.disposition === 'waiting_for_history' && source.waiting_revisit_date ? <p>Revisit on {source.waiting_revisit_date}. {source.waiting_monitoring_enabled ? 'Existing monitoring remains active where eligible.' : 'Monitoring remains off until configured.'}</p> : null}
    {source.notes ? <p>Review note: {source.notes}</p> : null}
    <div className="lifecycle-form">
      <label>Decision<select value={decision} disabled={disabled || reopening || confirmReopen} onChange={(event) => draft.setDecision(event.target.value as Decision | '')}>
        <option value="">Keep current decision</option><option value="no_series_expected">No series expected</option><option value="historical_only">Historical only — no future series expected</option><option value="waiting_for_history">Waiting for more history</option><option value="expectations_configured">Expectations configured</option>
      </select></label>
      {decision === 'waiting_for_history' ? <label>Revisit date<input type="date" required disabled={disabled} value={draft.revisit} onChange={(event) => draft.setRevisit(event.target.value)} /></label> : null}
      {decision ? <label>Review note<textarea maxLength={4000} rows={3} disabled={disabled} value={draft.notes} onChange={(event) => draft.setNotes(event.target.value)} /></label> : null}
      {draft.loading ? <p role="status">Loading decision impact…</p> : null}
      {preview && decision ? <div className="lifecycle-preview" aria-label="Decision impact preview">
        {decision === 'no_series_expected' || decision === 'historical_only' ? <p>{preview.eligibleIds.length} currently eligible {preview.eligibleIds.length === 1 ? 'schedule will' : 'schedules will'} stop monitoring. All schedule settings and documents remain intact.</p> : decision === 'waiting_for_history' ? <p>Existing monitoring stays {preview.source.disposition === 'expectations_configured' || preview.source.waiting_monitoring_enabled ? 'active where eligible' : 'off until configured'}; no schedule settings change.</p> : <p>Confirmed schedules with monitoring enabled can become eligible again; review each schedule before saving.</p>}
        {preview.schedules.length ? <ul>{preview.schedules.map((item, index) => <li key={item.id}><strong>{item.name}</strong> · {humanize(item.schedule.expectation_mode)} · {humanize(item.schedule.status)} · {humanize(item.schedule.monitoring_mode)} monitoring · {preview.eligibleIds.includes(index) ? 'Eligible now' : 'Not eligible now'}</li>)}</ul> : <p>No series have schedule policies configured.</p>}
        {decision === 'expectations_configured' && !preview.schedules.some((item) => item.schedule.status === 'confirmed' && item.schedule.expectation_mode !== 'not_expected') ? <p role="alert">Confirm at least one schedule before choosing expectations configured.</p> : null}
      </div> : null}
      {draft.error ? <div role="alert"><p>{draft.error}</p><div className="correspondent-lifecycle-actions"><Button type="button" disabled={disabled} onClick={draft.reload}>Reload impact</Button><Button type="button" disabled={disabled} onClick={onReload}>Reload correspondent (discard draft)</Button></div></div> : null}
    </div>
    {source.review_state === 'resolved' || clearsDecision ? !confirmReopen
      ? <div className="correspondent-lifecycle-actions"><Button type="button" disabled={disabled || reopening || Boolean(decision)} onClick={() => setConfirmReopen(true)}>{historical ? 'Clear historical-only decision' : clearsDecision ? 'Clear no-series decision' : 'Reopen review'}</Button></div>
      : <div className="lifecycle-preview"><p>{clearsDecision ? `Clear “${historical ? 'Historical only' : 'No series expected'}” and reopen review. Schedules and documents remain unchanged; monitoring stays off until explicitly configured.` : 'Reopen correspondent review. The disposition, schedules and monitoring remain unchanged.'} This takes effect immediately.</p>
        <div className="correspondent-lifecycle-actions"><Button type="button" variant="primary" disabled={disabled || reopening} onClick={() => void reopen()}>{reopening ? 'Reopening…' : 'Confirm reopen'}</Button><Button type="button" disabled={disabled || reopening} onClick={() => setConfirmReopen(false)}>Cancel reopen</Button></div></div> : null}
    {reopenError ? <p role="alert">{reopenError}</p> : null}
  </section>;
}
