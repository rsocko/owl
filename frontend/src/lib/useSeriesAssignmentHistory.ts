import { useEffect, useState } from 'react';
import { endpoints } from './api';
import type { SeriesAssignmentHistory } from './documentSources';

export function useSeriesAssignmentHistory() {
  const [data, setData] = useState<SeriesAssignmentHistory[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    setData(null);
    void endpoints.documentSources.allSeriesAssignments().then((result) => {
      if (!Array.isArray(result)) throw new Error('Assignment history was not returned in the expected format.');
      if (active) setData(result);
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Assignment history could not be loaded.');
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);

  return { data, loading, error, retry: () => setRevision((value) => value + 1) };
}
