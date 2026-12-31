import type { CoverageOccurrence } from './documentSources';

export function coverageTimelineEvidence(period: CoverageOccurrence, suggestedIds: number[] = []) {
  const ids = new Set([
    ...(period.period_document_ids ?? []),
    ...(period.fulfilled_document_id == null ? [] : [period.fulfilled_document_id]),
    ...(period.pending_document_id == null ? [] : [period.pending_document_id]),
    ...suggestedIds,
  ]);
  return {
    count: ids.size,
    possible: period.pending_document_id != null || suggestedIds.length > 0,
    multiple: ids.size > 1,
  };
}
