import { useCallback, useEffect, useState } from 'react';
import { endpoints } from './api';
import { schedulePolicyTarget } from './routeTargets';
import type { CoverageOccurrence, DocumentExpectation, DocumentSeries, DocumentSource } from './documentSources';

export type CorrespondentData = {
  sources: DocumentSource[];
  series: DocumentSeries[];
  expectations: DocumentExpectation[];
  occurrences: CoverageOccurrence[];
};

function coverageDates() {
  const end = new Date();
  const start = new Date(end);
  start.setMonth(start.getMonth() - 12);
  return [end.toISOString().slice(0, 10), start.toISOString().slice(0, 10)] as const;
}

export function useCorrespondentData() {
  const [data, setData] = useState<CorrespondentData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [coverageError, setCoverageError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setCoverageError(null);
    const [end, start] = coverageDates();
    void Promise.all([
      endpoints.documentSources.list() as Promise<DocumentSource[]>,
      endpoints.documentSources.series() as Promise<DocumentSeries[]>,
      endpoints.documentSources.expectations() as Promise<DocumentExpectation[]>,
      (endpoints.coverage.list(end, start) as Promise<CoverageOccurrence[]>)
        .then((occurrences) => ({ occurrences, error: null }))
        .catch((reason: unknown) => ({ occurrences: [], error: reason instanceof Error ? reason.message : 'Coverage could not be loaded.' })),
    ]).then(([sources, series, expectations, coverage]) => {
      if (!active) return;
      setData({ sources, series, expectations, occurrences: coverage.occurrences });
      setCoverageError(coverage.error);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Correspondents could not be loaded.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);
  const retry = useCallback(() => setRevision((value) => value + 1), []);
  const replaceSource = useCallback((source: DocumentSource) => {
    setData((current) => current ? { ...current, sources: current.sources.map((item) => item.correspondent_id === source.correspondent_id ? source : item) } : current);
  }, []);
  return { data, error, coverageError, loading, retry, replaceSource };
}

export function isActionable(item: CoverageOccurrence) {
  return item.state === 'missing' || item.state === 'due_soon'
    || item.state === 'unverified' || item.pending_document_id != null || Boolean(item.confirmation_review_required);
}

export function isActiveSchedule(item: DocumentExpectation) {
  return item.status === 'suggested' || item.status === 'confirmed';
}

export function needsScheduleReview(item: DocumentExpectation, series: DocumentSeries[]) {
  return series.some((candidate) => candidate.id === item.series_id && candidate.migration_review_required)
    || isActiveSchedule(item) && (
    item.status === 'suggested' || Boolean(item.schedule_review_required)
    || !item.series_id || !series.some((candidate) => candidate.id === item.series_id)
  );
}

export function sourceMonitoringEnabled(source: DocumentSource) {
  return source.lifecycle === 'active' && (source.disposition === 'expectations_configured'
    || (source.disposition === 'waiting_for_history' && Boolean(source.waiting_monitoring_enabled)));
}

export function scheduleMonitoringEligible(source: DocumentSource, item: DocumentExpectation, migrationReviewRequired = false) {
  if (migrationReviewRequired || !sourceMonitoringEnabled(source) || item.status !== 'confirmed' || item.monitoring_mode === 'none') return false;
  if (item.expectation_mode === 'recurring' || item.expectation_mode === 'periodic') return Boolean(item.cadence);
  return item.expectation_mode === 'one_off' && item.monitoring_mode === 'deadline'
    && item.calendar_rule?.rule_type === 'one_off'
    && (item.calendar_rule.occurrence_status === 'pending' || item.calendar_rule.occurrence_status === 'overdue');
}

export function seriesHealth(source: DocumentSource, schedules: DocumentExpectation[], occurrences: CoverageOccurrence[], coverageError: string | null, migrationReviewRequired = false) {
  const active = schedules.filter(isActiveSchedule);
  const labels: { text: string; tone: string }[] = [];
  if (migrationReviewRequired) labels.push({ text: 'Migration review required', tone: 'review' });
  if (!active.length) labels.push({ text: 'No active schedule', tone: 'review' });
  if (active.some((item) => item.status === 'suggested')) labels.push({ text: 'Setup needs review', tone: 'review' });
  if (active.some((item) => item.schedule_review_required)) labels.push({ text: 'Needs schedule review', tone: 'review' });
  if (active.some((item) => item.status === 'confirmed' && item.expectation_mode === 'not_expected')) labels.push({ text: 'Not expected', tone: 'unmonitored' });
  if (active.some((item) => item.status === 'confirmed' && item.expectation_mode !== 'not_expected' && item.monitoring_mode === 'none')) labels.push({ text: 'Monitoring off', tone: 'unmonitored' });
  if (!sourceMonitoringEnabled(source) && active.some((item) => item.status === 'confirmed' && item.expectation_mode !== 'not_expected' && item.monitoring_mode !== 'none')) {
    labels.push({ text: 'Source monitoring off', tone: 'unmonitored' });
  }
  if (sourceMonitoringEnabled(source) && active.some((item) => item.status === 'confirmed' && item.expectation_mode !== 'not_expected' && item.monitoring_mode !== 'none' && !scheduleMonitoringEligible(source, item, migrationReviewRequired))) {
    labels.push({ text: 'Monitoring not eligible', tone: 'unmonitored' });
  }
  if (coverageError) {
    labels.push({ text: 'Coverage unavailable', tone: 'review' });
  } else {
    for (const [state, label] of [['missing', 'missing'], ['due_soon', 'due soon'], ['unverified', 'unverified']] as const) {
      if (migrationReviewRequired && (state === 'missing' || state === 'due_soon')) continue;
      const count = occurrences.filter((item) => item.state === state).length;
      if (count) labels.push({ text: `${count} ${label}`, tone: state });
    }
    const proposals = occurrences.filter((item) => item.pending_document_id != null && item.state !== 'unverified').length;
    if (proposals) labels.push({ text: `${proposals} pending ${proposals === 1 ? 'proposal' : 'proposals'}`, tone: 'unverified' });
    const changed = occurrences.filter((item) => item.confirmation_review_required).length;
    if (changed) labels.push({ text: `${changed} confirmation ${changed === 1 ? 'needs' : 'need'} review`, tone: 'review' });
    const withoutPeriods = active.filter((item) => item.expectation_mode !== 'not_expected' && !occurrences.some((period) => period.expectation_id === item.id)).length;
    if (withoutPeriods) labels.push({ text: `${withoutPeriods} ${withoutPeriods === 1 ? 'schedule' : 'schedules'} without evaluated periods`, tone: 'unmonitored' });
    if (!labels.length) labels.push({ text: 'No actionable periods shown', tone: 'neutral' });
  }
  return labels;
}

export function scheduleLink(sourceId: number, expectation: DocumentExpectation, linkedSeriesAvailable = true) {
  if (expectation.series_id) {
    return linkedSeriesAvailable
      ? `/coverage/series/${encodeURIComponent(expectation.series_id)}/settings`
      : schedulePolicyTarget(sourceId, `?expectation=${encodeURIComponent(expectation.id)}&missingSeries=1`);
  }
  return `/sources/${sourceId}/series/review/${encodeURIComponent(expectation.id)}`;
}
