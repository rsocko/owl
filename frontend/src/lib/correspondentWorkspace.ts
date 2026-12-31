import { useCallback, useEffect, useState } from 'react';
import { endpoints } from './api';
import type { CoverageOccurrence, DocumentSeries, DocumentSource, SeriesSchedule } from './documentSources';

export type CorrespondentData = {
  sources: DocumentSource[];
  series: DocumentSeries[];
  occurrences: CoverageOccurrence[];
  coverageLoading?: boolean;
};

let inventoryRequest: Promise<Pick<CorrespondentData, 'sources' | 'series'>> | null = null;
const coverageRequests = new Map<string, Promise<CoverageOccurrence[]>>();

function loadInventory(fresh = false) {
  if (!fresh && inventoryRequest) return inventoryRequest;
  const request = Promise.all([
    endpoints.documentSources.list() as Promise<DocumentSource[]>,
    endpoints.documentSources.series() as Promise<DocumentSeries[]>,
  ]).then(([sources, series]) => {
    if (!Array.isArray(sources) || !Array.isArray(series)) {
      throw new Error('Correspondent or series data was not returned in the expected format.');
    }
    return { sources, series };
  }).finally(() => {
    if (inventoryRequest === request) inventoryRequest = null;
  });
  inventoryRequest = request;
  return request;
}

function loadCoverage(end: string, start: string, fresh = false) {
  const key = `${end}:${start}`;
  let request = fresh ? undefined : coverageRequests.get(key);
  if (!request) {
    request = (endpoints.coverage.list(end, start) as Promise<CoverageOccurrence[]>)
      .then((occurrences) => {
        if (!Array.isArray(occurrences)) throw new Error('Coverage data was not returned in the expected format.');
        return occurrences;
      })
      .finally(() => {
        if (coverageRequests.get(key) === request) coverageRequests.delete(key);
      });
    coverageRequests.set(key, request);
  }
  return request;
}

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
    const coverage = loadCoverage(end, start, revision > 0)
      .then((occurrences) => ({ occurrences, error: null }))
      .catch((reason: unknown) => ({ occurrences: [], error: reason instanceof Error ? reason.message : 'Coverage could not be loaded.' }));
    const inventory = loadInventory(revision > 0).then(
      (result) => {
        if (active) setData({ ...result, occurrences: [], coverageLoading: true });
        return result;
      },
      (reason: unknown) => {
        if (active) setError(reason instanceof Error ? reason.message : 'Correspondents could not be loaded.');
        return null;
      },
    ).finally(() => { if (active) setLoading(false); });
    void Promise.all([inventory, coverage]).then(([inventoryResult, result]) => {
      if (!active || !inventoryResult) return;
      setData((current) => current ? { ...current, occurrences: result.occurrences, coverageLoading: false } : current);
      setCoverageError(result.error);
    });
    return () => { active = false; };
  }, [revision]);
  const retry = useCallback(() => setRevision((value) => value + 1), []);
  const replaceSource = useCallback((source: DocumentSource) => {
    setData((current) => current ? { ...current, sources: current.sources.map((item) => item.correspondent_id === source.correspondent_id ? source : item) } : current);
  }, []);
  return { data, error, coverageError, coverageLoading: data?.coverageLoading ?? true, loading, retry, replaceSource };
}

export function isActionable(item: CoverageOccurrence) {
  return item.state === 'missing' || item.state === 'due_soon'
    || item.state === 'unverified' || item.pending_document_id != null || Boolean(item.confirmation_review_required);
}

export function isActiveSchedule(item: SeriesSchedule | null | undefined) {
  return item?.status === 'confirmed';
}

export function needsScheduleReview(series: DocumentSeries) {
  return Boolean(series.migration_review_required || series.schedule_review_required || series.schedule?.status === 'suggested');
}

export function sourceMonitoringEnabled(source: DocumentSource) {
  return source.lifecycle === 'active' && (source.disposition === 'expectations_configured'
    || (source.disposition === 'waiting_for_history' && Boolean(source.waiting_monitoring_enabled)));
}

export function scheduleMonitoringEligible(source: DocumentSource, series: DocumentSeries) {
  const item = series.schedule;
  if (!sourceMonitoringEnabled(source) || series.migration_review_required || !item || item.status !== 'confirmed' || item.monitoring_mode === 'none') return false;
  if (item.expectation_mode === 'recurring' || item.expectation_mode === 'periodic') return Boolean(item.cadence);
  return item.expectation_mode === 'one_off' && item.monitoring_mode === 'deadline'
    && item.calendar_rule?.rule_type === 'one_off'
    && (item.calendar_rule.occurrence_status === 'pending' || item.calendar_rule.occurrence_status === 'overdue');
}

export function seriesHealth(source: DocumentSource, series: DocumentSeries, occurrences: CoverageOccurrence[], coverageError: string | null, coverageLoading = false) {
  const schedule = series.schedule;
  const labels: { text: string; tone: string }[] = [];
  if (!isActiveSchedule(schedule)) labels.push({ text: 'No active schedule', tone: 'neutral' });
  if (schedule?.status === 'suggested') labels.push({ text: 'Setup needs review', tone: 'review' });
  if (series.schedule_review_required) labels.push({ text: 'Needs schedule review', tone: 'review' });
  if (series.migration_review_required) labels.push({ text: 'Monitoring paused for migration review', tone: 'review' });
  if (schedule?.status === 'confirmed' && schedule.expectation_mode === 'not_expected') labels.push({ text: 'Not expected', tone: 'unmonitored' });
  if (schedule?.status === 'confirmed' && schedule.expectation_mode !== 'not_expected' && schedule.monitoring_mode === 'none') {
    labels.push({ text: schedule.expectation_mode === 'irregular' ? 'Irregular · not monitored' : 'Monitoring off', tone: 'unmonitored' });
  }
  if (!sourceMonitoringEnabled(source) && schedule?.status === 'confirmed' && schedule.expectation_mode !== 'not_expected' && schedule.monitoring_mode !== 'none') {
    labels.push({ text: 'Source monitoring off', tone: 'unmonitored' });
  }
  if (!series.migration_review_required && sourceMonitoringEnabled(source) && schedule?.status === 'confirmed' && schedule.expectation_mode !== 'not_expected' && schedule.monitoring_mode !== 'none' && !scheduleMonitoringEligible(source, series)) {
    labels.push({ text: 'Monitoring not eligible', tone: 'unmonitored' });
  }
  if (coverageLoading) {
    labels.push({ text: 'Loading coverage…', tone: 'neutral' });
  } else if (coverageError) {
    labels.push({ text: 'Coverage unavailable', tone: 'review' });
  } else if (!series.migration_review_required) {
    for (const [state, label] of [['missing', 'missing'], ['due_soon', 'available soon'], ['unverified', 'unverified']] as const) {
      const count = occurrences.filter((item) => item.state === state).length;
      if (count) labels.push({ text: `${count} ${label}`, tone: state });
    }
    const proposals = occurrences.filter((item) => item.pending_document_id != null && item.state !== 'unverified').length;
    if (proposals) labels.push({ text: `${proposals} pending ${proposals === 1 ? 'proposal' : 'proposals'}`, tone: 'unverified' });
    const changed = occurrences.filter((item) => item.confirmation_review_required).length;
    if (changed) labels.push({ text: `${changed} confirmation ${changed === 1 ? 'needs' : 'need'} review`, tone: 'review' });
    if (scheduleMonitoringEligible(source, series) && !occurrences.length) labels.push({ text: 'Schedule without evaluated periods', tone: 'unmonitored' });
    if (!labels.length) labels.push({ text: 'No actionable periods shown', tone: 'neutral' });
  }
  return labels;
}

export function scheduleLink(seriesId: string) {
  return `/coverage/series/${encodeURIComponent(seriesId)}/settings`;
}
