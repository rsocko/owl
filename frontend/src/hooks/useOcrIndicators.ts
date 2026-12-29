import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import { ocrNeedsAttention, type OcrDocumentIndicator } from './useOcrSummary';

export function useOcrIndicators(documentIds: number[]) {
  const [attention, setAttention] = useState<Set<number>>(new Set());
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const idsKey = JSON.stringify(documentIds);

  useEffect(() => {
    let active = true;
    const ids = JSON.parse(idsKey) as number[];
    const updated = new Map<number, OcrDocumentIndicator>();
    setAttention(new Set());
    const onAssessmentUpdated = (event: Event) => {
      const assessment = (event as CustomEvent<OcrDocumentIndicator>).detail;
      if (!ids.includes(assessment.document_id)) return;
      updated.set(assessment.document_id, assessment);
      setAttention((current) => {
        const next = new Set(current);
        if (ocrNeedsAttention(assessment) && !assessment.review_cleared) next.add(assessment.document_id);
        else next.delete(assessment.document_id);
        return next;
      });
    };
    window.addEventListener('owl-ocr-assessment-updated', onAssessmentUpdated);
    setError(false);
    if (ids.length) {
      const batches = Array.from({ length: Math.ceil(ids.length / 100) }, (_, index) =>
        ids.slice(index * 100, (index + 1) * 100));
      void Promise.all(batches.map((batch) => endpoints.ocrQuality.indicators(batch)))
        .then((responses) => {
          if (active) {
            const assessments = responses.flatMap((response) =>
              response.assessments as OcrDocumentIndicator[]);
            const next = new Set<number>();
            assessments.forEach((assessment) => {
              if (ocrNeedsAttention(assessment) && !assessment.review_cleared) {
                next.add(assessment.document_id);
              }
            });
            updated.forEach((assessment, id) => {
              if (assessment.review_cleared) next.delete(id);
              else if (ocrNeedsAttention(assessment)) next.add(id);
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

  return {
    attention,
    error,
    retry: () => setRevision((value) => value + 1),
  };
}
