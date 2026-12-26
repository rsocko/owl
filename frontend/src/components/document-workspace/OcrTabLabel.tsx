import { CircleAlert } from 'lucide-react';
import { ocrNeedsAttention, type OcrIndicatorAssessment } from '../../hooks/useOcrSummary';

export function ocrTab(assessment: OcrIndicatorAssessment | null | undefined) {
  const attention = ocrNeedsAttention(assessment);
  return {
    key: 'ocr',
    ariaLabel: attention ? 'OCR, needs review' : 'OCR',
    label: <>OCR {attention ? <span className="document-workspace-tab-alert"><CircleAlert size={13} aria-hidden="true" /> Review</span> : null}</>,
  };
}
