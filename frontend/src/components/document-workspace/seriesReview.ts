import { createContext, useEffect, useState } from 'react';
import { endpoints } from '../../lib/api';
import type { SeriesSuggestions } from '../../lib/documentSources';

export interface SeriesReview {
  status: 'loading' | 'ready' | 'unavailable';
  result: SeriesSuggestions | null;
  error: string;
  refresh: () => void;
}

export const SeriesReviewContext = createContext<SeriesReview | null>(null);

export function useSeriesReview(documentId: number, enabled: boolean, sourceRevision?: string, includeAlternatives = false, includeDecision = false): SeriesReview {
  const [revision, setRevision] = useState(0);
  const [state, setState] = useState<{
    documentId: number;
    sourceRevision?: string;
    status: SeriesReview['status'];
    result: SeriesSuggestions | null;
    error: string;
  }>({ documentId, sourceRevision, status: 'loading', result: null, error: '' });
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setState({ documentId, sourceRevision, status: 'loading', result: null, error: '' });
    void Promise.resolve()
      .then(() => includeDecision
        ? endpoints.documentSources.seriesSuggestions(documentId, controller.signal, includeAlternatives, true)
        : includeAlternatives
          ? endpoints.documentSources.seriesSuggestions(documentId, controller.signal, true)
          : endpoints.documentSources.seriesSuggestions(documentId, controller.signal))
      .then((result) => {
        if (!controller.signal.aborted) setState({ documentId, sourceRevision, status: 'ready', result, error: '' });
      })
      .catch((reason: unknown) => {
        if (!controller.signal.aborted) setState({
          documentId, sourceRevision, status: 'unavailable', result: null,
          error: reason instanceof Error ? reason.message : 'Series suggestions could not be loaded.',
        });
      });
    return () => controller.abort();
  }, [documentId, enabled, revision, sourceRevision, includeAlternatives, includeDecision]);
  return {
    ...(state.documentId === documentId && state.sourceRevision === sourceRevision ? state : { status: 'loading' as const, result: null, error: '' }),
    refresh: () => setRevision((value) => value + 1),
  };
}
