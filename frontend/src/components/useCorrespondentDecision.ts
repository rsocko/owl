import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import { type DocumentSeries, type DocumentSource, type SeriesSchedule, type SourceDisposition } from '../lib/documentSources';

export type Decision = Extract<SourceDisposition, 'no_series_expected' | 'historical_only' | 'waiting_for_history' | 'expectations_configured'>;
type ScheduledSeries = DocumentSeries & { schedule: SeriesSchedule; schedule_updated_at: string };
type Preview = { source: DocumentSource; schedules: ScheduledSeries[]; eligibleIds: number[] };

export function useCorrespondentDecision(source: DocumentSource) {
  const [decision, setDecisionValue] = useState<Decision | ''>('');
  const [notes, setNotes] = useState(source.notes ?? '');
  const [revisit, setRevisit] = useState(source.waiting_revisit_date ?? '');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setPreview(null);
    setError(null);
    if (!decision) { setLoading(false); return; }
    setLoading(true);
    void (async () => {
      try {
        const [current, series] = await Promise.all([
          endpoints.documentSources.get(source.correspondent_id) as Promise<DocumentSource>,
          endpoints.documentSources.series(source.correspondent_id) as Promise<DocumentSeries[]>,
        ]);
        if (!current.updated_at || series.some((item) => item.source_correspondent_id !== source.correspondent_id || (item.schedule && !item.schedule_updated_at))) {
          throw new Error('Source or schedule revisions are unavailable; the impact cannot be checked.');
        }
        if (current.updated_at !== source.updated_at) {
          throw new Error('The correspondent changed. Reload the correspondent before saving.');
        }
        const schedules = series.filter((item): item is ScheduledSeries => Boolean(item.schedule && item.schedule_updated_at));
        const statuses = await Promise.all(schedules.map((item) => endpoints.documentSources.seriesScheduleCoverageEligibility(item.id)));
        if (active) setPreview({ source: current, schedules, eligibleIds: statuses.flatMap((status, index) => status.eligible ? [index] : []) });
      } catch (reason) {
        if (active) setError(reason instanceof Error ? reason.message : 'Impact could not be loaded.');
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => { active = false; };
  }, [decision, source.correspondent_id, source.updated_at, revision]);

  function setDecision(value: Decision | '') {
    setPreview(null);
    setError(null);
    setDecisionValue(value);
  }

  const valid = !decision || Boolean(preview && preview.source.updated_at === source.updated_at && !loading && (decision !== 'waiting_for_history' || revisit)
    && (decision !== 'expectations_configured' || preview.schedules.some((item) => item.schedule.status === 'confirmed' && item.schedule.expectation_mode !== 'not_expected')));

  async function save(): Promise<DocumentSource | null> {
    if (!decision || !preview || !valid) return null;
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
      setDecision('');
      setPreview(null);
      return updated;
    } catch (reason) {
      setPreview(null);
      setError(`${reason instanceof Error ? reason.message : 'The decision could not be saved.'} Reload the impact before retrying.`);
      throw reason;
    }
  }

  function reset() {
    setDecision('');
    setNotes(source.notes ?? '');
    setRevisit(source.waiting_revisit_date ?? '');
    setPreview(null);
    setError(null);
  }

  return { decision, setDecision, notes, setNotes, revisit, setRevisit, preview, loading, error, valid, save, reset, reload: () => setRevision((value) => value + 1) };
}
