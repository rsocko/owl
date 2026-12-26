import { useCallback, useEffect, useState } from 'react';
import { endpoints } from './api';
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
    || item.state === 'unverified' || item.pending_document_id != null;
}

export function scheduleLink(sourceId: number, expectation: DocumentExpectation) {
  if (expectation.series_id) {
    return `/coverage/series/${encodeURIComponent(expectation.series_id)}/settings`;
  }
  return `/sources/${sourceId}/series/review/${encodeURIComponent(expectation.id)}`;
}
