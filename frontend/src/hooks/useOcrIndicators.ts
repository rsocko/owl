import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import { ocrNeedsAttention } from './useOcrSummary';

export function useOcrIndicators(documentIds: number[]) {
  const [attention, setAttention] = useState<Set<number>>(new Set());
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const idsKey = JSON.stringify(documentIds);

  useEffect(() => {
    let active = true;
    const ids = JSON.parse(idsKey) as number[];
    const updated = new Map<number, boolean>();
    const onAssessmentUpdated = (event: Event) => {
      const assessment = (event as CustomEvent<import('./useOcrSummary').OcrIndicatorAssessment>).detail;
      if (!ids.includes(assessment.document_id)) return;
      const needsAttention = ocrNeedsAttention(assessment);
      updated.set(assessment.document_id, needsAttention);
      setAttention((current) => {
        const next = new Set(current);
        if (needsAttention) next.add(assessment.document_id);
        else next.delete(assessment.document_id);
        return next;
      });
    };
    window.addEventListener('owl-ocr-assessment-updated', onAssessmentUpdated);
    setAttention(new Set());
    setError(false);
    if (ids.length) {
      const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) =>
        ids.slice(index * 100, (index + 1) * 100));
      void Promise.all(batches.map((batch) => endpoints.ocrQuality.indicators(batch)))
        .then((responses) => {
          if (active) {
            const next = new Set(responses.flatMap((response) =>
              response.assessments.filter(ocrNeedsAttention).map((assessment) => assessment.document_id)));
            updated.forEach((needsAttention, id) => {
              if (needsAttention) next.add(id);
              else next.delete(id);
            });
            setAttention(next);
          }
        })
        .catch(() => { if (active) setError(true); });
    }
    return () => {
      active = false;
      window.removeEventListener('owl-ocr-assessment-updated', onAssessmentUpdated);
    };
  }, [idsKey, revision]);

  return { attention, error, retry: () => setRevision((value) => value + 1) };
}
