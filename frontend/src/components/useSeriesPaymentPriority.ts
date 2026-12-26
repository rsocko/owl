import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import type { DocumentSeries, ExternalSignal } from '../lib/documentSources';
import { paidFromPriority } from '../lib/seriesPaymentPriority';

export function useSeriesPaymentPriority(documentId?: number) {
  const [context, setContext] = useState<{ documentId: number; series: DocumentSeries[]; accounts: ExternalSignal[] } | null>(null);
  const [error, setError] = useState(false);
  useEffect(() => {
    let active = true;
    setContext(null);
    setError(false);
    if (!documentId) return () => { active = false; };
    void Promise.resolve().then(() => Promise.all([
      endpoints.documentSources.seriesContext(documentId),
      endpoints.documentSources.externalSignals(false),
    ])).then(([seriesContext, accounts]) => {
      if (active) setContext({ documentId, series: (seriesContext as { series: DocumentSeries[] }).series, accounts: accounts as ExternalSignal[] });
    }).catch(() => { if (active) setError(true); });
    return () => { active = false; };
  }, [documentId]);
  return {
    priority: context && documentId && context.documentId === documentId ? paidFromPriority(documentId, context.series, context.accounts) : null,
    priorityError: error,
  };
}
