import { isActionable, needsScheduleReview, type CorrespondentData } from './correspondentWorkspace';
import { stateLabel } from './coverageReview';
import { humanize, type SeriesAssignmentHistory } from './documentSources';
import { correspondentTarget } from './routeTargets';

export interface ContextReviewItem {
  id: string;
  item_type: 'source_coverage';
  priority: number;
  status: 'pending';
  source: 'source_coverage';
  target_type: 'correspondent' | 'series' | 'occurrence' | 'member_review';
  target_id: string;
  reason: string;
  metadata: null;
  deferred_until: null;
  resolved_at: null;
  resolved_action: null;
  created_at: null;
  contextReview: {
    kind: ContextReviewItem['target_type'];
    title: string;
    correspondent: string;
    href: string;
    action: string;
    seriesHref?: string;
  };
}

export function incompleteAssignmentHistory(data: CorrespondentData, histories: SeriesAssignmentHistory[]): boolean {
  const bySeries = new Map(histories.map((history) => [history.series_id, history.assignments]));
  return data.series.some((series) => {
    const assignments = bySeries.get(series.id);
    if (!assignments) return true;
    return series.document_ids.some((id) => !assignments.some((item) => item.document_id === id && item.is_member));
  });
}

export function buildContextReviews(data: CorrespondentData, histories: SeriesAssignmentHistory[] = []): ContextReviewItem[] {
  const items = new Map<string, ContextReviewItem>();
  const sourceName = (id: number) => data.sources.find((source) => source.correspondent_id === id)?.current_name ?? `Correspondent #${id}`;
  const add = (kind: ContextReviewItem['target_type'], id: string, title: string, correspondent: string, reason: string, href: string, action: string, seriesHref?: string) => {
    const key = `context:${kind}:${id}`;
    items.set(key, {
      id: key, item_type: 'source_coverage', priority: 0, status: 'pending',
      source: 'source_coverage', target_type: kind, target_id: id, reason, metadata: null,
      deferred_until: null, resolved_at: null, resolved_action: null, created_at: null,
      contextReview: { kind, title, correspondent, href, action, seriesHref },
    });
  };
  for (const source of data.sources) {
    if (source.review_state !== 'needs_review') continue;
    const reason = source.reopen_reasons.length ? source.reopen_reasons.map(humanize).join(', ') : 'Correspondent decision needs review';
    add('correspondent', String(source.correspondent_id), source.current_name, source.current_name, reason,
      `${correspondentTarget(source.correspondent_id)}?section=decision`, 'Review correspondent');
  }
  for (const series of data.series) {
    if (!needsScheduleReview(series)) continue;
    const reasons = [
      series.migration_review_required ? 'Series migration needs review' : '',
      series.schedule_review_required ? 'Schedule needs review' : '',
      series.schedule?.status === 'suggested' ? 'Suggested schedule needs review' : '',
    ].filter(Boolean);
    if (!reasons.length) continue;
    const seriesHref = `/coverage/series/${encodeURIComponent(series.id)}`;
    add('series', series.id, series.name, sourceName(series.source_correspondent_id), reasons.join(' · '),
      `${seriesHref}/settings`, 'Review series settings', seriesHref);
  }
  for (const occurrence of data.occurrences) {
    if (!isActionable(occurrence)) continue;
    const series = data.series.find((item) => item.id === occurrence.series_id
      && item.source_correspondent_id === occurrence.source_correspondent_id);
    if (series?.migration_review_required && occurrence.pending_document_id == null && !occurrence.confirmation_review_required) continue;
    const reasons = [
      !series?.migration_review_required && (occurrence.state === 'missing' || occurrence.state === 'due_soon' || occurrence.state === 'unverified') ? stateLabel(occurrence.state) : '',
      occurrence.pending_document_id != null ? 'Potential document needs review' : '',
      occurrence.confirmation_review_required ? 'Confirmation evidence needs review' : '',
    ].filter(Boolean);
    add('occurrence', occurrence.id, `${series?.name ?? occurrence.series_name} · ${occurrence.period_key}`,
      occurrence.source_name, Array.from(new Set(reasons)).join(' · '),
      `/coverage?occurrence=${encodeURIComponent(occurrence.id)}`, 'Review period',
      series ? `/coverage/series/${encodeURIComponent(series.id)}` : undefined);
  }
  const historyBySeries = new Map(histories.map((history) => [history.series_id, history.assignments]));
  for (const series of data.series) {
    const assignments = historyBySeries.get(series.id);
    if (!assignments) continue;
    const occurrences = data.occurrences.filter((occurrence) => occurrence.source_correspondent_id === series.source_correspondent_id
      && occurrence.series_id === series.id);
    const pendingCovered = (documentId: number, occurrenceId: string | null) => occurrenceId !== null && occurrences.some((occurrence) =>
      occurrence.id === occurrenceId && occurrence.pending_document_id === documentId && isActionable(occurrence));
    const confirmationCovered = (documentId: number, occurrenceId: string | null) => occurrenceId !== null && occurrences.some((occurrence) =>
      occurrence.id === occurrenceId && occurrence.fulfilled_document_id === documentId && occurrence.confirmation_review_required);
    const activePolicy = series.schedule?.status === 'confirmed';
    const needingReview = assignments.filter((assignment) => assignment.is_member && series.document_ids.includes(assignment.document_id) && (
      assignment.pending.some((item) => !pendingCovered(assignment.document_id, item.occurrence_id))
      || assignment.candidates.some((item) => !pendingCovered(assignment.document_id, item.occurrence_id))
      || assignment.confirmed.some((item) => item.review_required && !confirmationCovered(assignment.document_id, item.occurrence_id))
      || (assignment.confirmed.length === 0 && assignment.legacy_period !== null)
      || (assignment.confirmed.length === 0 && assignment.pending.length === 0 && assignment.candidates.length === 0
        && assignment.legacy_period === null && activePolicy)
    ));
    if (!needingReview.length) continue;
    const seriesHref = `/coverage/series/${encodeURIComponent(series.id)}`;
    add('member_review', series.id, series.name, sourceName(series.source_correspondent_id),
      `${needingReview.length} series member${needingReview.length === 1 ? ' needs' : 's need'} period review`,
      `${seriesHref}?section=member-period-review`, 'Review series members');
  }
  return Array.from(items.values());
}
