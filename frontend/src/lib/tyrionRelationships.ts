import { humanize, type DocumentExpectation, type DocumentSeries, type DocumentSource, type ExternalSignal, type SourceDocument } from './documentSources';
import { correspondentTarget } from './routeTargets';

export function relationshipTarget(sourceId: number, signalId?: string) {
  return `${correspondentTarget(sourceId)}/relationships${signalId ? `?${new URLSearchParams({ signal: signalId })}` : ''}`;
}

export function accountSeriesSetupTarget(sourceId: number, signalId: string) {
  return `/sources/${sourceId}/series/new?${new URLSearchParams({ signal: signalId })}`;
}

export function accountSuffix(signal: ExternalSignal) {
  const suffix = signal.account_last_four;
  return suffix && /^[0-9]{4}$/.test(suffix) ? suffix : null;
}

export function relationshipLabel(signal: ExternalSignal) {
  const suffix = accountSuffix(signal);
  const label = [signal.relationship?.safe_label, signal.account_name, signal.display_hint]
    .map((value) => value?.trim().replace(/\d(?:[ -]?\d){4,}/g, '[redacted]'))
    .find(Boolean) || (signal.kind === 'accountStatementCandidate'
      ? signal.account_type ? humanize(signal.account_type) : 'Tyrion account'
      : 'Tyrion obligation');
  return suffix && !label.includes(suffix) ? `${label} · ending ${suffix}` : label;
}

export function matchingAccountSuffix(document: SourceDocument, suffix: string) {
  return document.account_identifier_source !== 'extraction_failed'
    && document.account_identifier_display?.trim().match(/^(?:(?:bank account |card )?ending\s+|[•*]+\s*)([0-9]{4})$/i)?.[1] === suffix;
}

export function relationshipContext(
  signal: ExternalSignal, source: DocumentSource, series: DocumentSeries[], policies: DocumentExpectation[],
) {
  const relationship = signal.relationship?.source_correspondent_id === source.correspondent_id
    && signal.relationship.signal_id === signal.id ? signal.relationship : null;
  const linkedPolicies = policies.filter((policy) => policy.source_correspondent_id === source.correspondent_id
    && relationship?.expectation_ids.includes(policy.id));
  const targetIds = new Set([
    ...(relationship?.series_ids ?? []),
    ...linkedPolicies.filter((policy) => policy.status === 'confirmed' && policy.series_id).map((policy) => policy.series_id),
  ]);
  const linkedSeries = series.filter((item) => item.source_correspondent_id === source.correspondent_id && targetIds.has(item.id));
  const standalone = linkedPolicies.filter((policy) => policy.status === 'confirmed' && !policy.series_id && policy.expectation_mode !== 'not_expected');
  const scheduleOptOut = linkedPolicies.some((policy) => policy.status === 'confirmed' && policy.expectation_mode === 'not_expected');
  const missingLinks = Boolean(relationship && (relationship.expectation_ids.some((id) => !linkedPolicies.some((policy) => policy.id === id))
    || [...targetIds].some((id) => !linkedSeries.some((item) => item.id === id))));
  const canStart = signal.active && signal.kind === 'accountStatementCandidate' && relationship?.resolution === 'linked'
    && source.lifecycle === 'active' && source.disposition !== 'no_series_expected' && source.disposition !== 'ignored_retired'
    && !linkedSeries.length && !standalone.length && !scheduleOptOut && !missingLinks;
  const status = !signal.active ? 'Inactive' : relationship?.resolution === 'not_expected' ? 'No documents expected'
    : relationship?.resolution === 'linked' ? 'Linked'
      : relationship?.resolution === 'deferred' ? 'Deferred' : 'Suggested';
  const context = !signal.active ? 'Historical Tyrion evidence'
    : relationship?.resolution === 'not_expected' ? 'Saved decision for this signal'
      : missingLinks ? 'Some saved links are unavailable'
        : linkedSeries.length ? (linkedSeries.length === 1 ? 'Linked to a reviewed series' : `Linked to ${linkedSeries.length} reviewed series`)
          : standalone.length ? 'Linked to a reviewed schedule without a series'
            : scheduleOptOut ? 'Linked schedule marked not expected'
              : canStart ? 'No reviewed series linked yet'
                : relationship?.resolution === 'linked' && source.disposition === 'no_series_expected' ? 'Correspondent marked no series expected'
                  : relationship?.resolution === 'deferred' ? 'Relationship review deferred'
                    : relationship?.resolution === 'linked' ? 'Correspondent link only'
                      : `Tyrion ${signal.kind === 'accountStatementCandidate' ? 'account' : 'obligation'} evidence needs review`;
  return { linkedSeries, standalone, canStart, status, context, tone: signal.active ? relationship?.resolution ?? 'unresolved' : 'inactive' };
}
