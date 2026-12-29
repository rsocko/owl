import { describe, expect, it } from 'vitest';
import type { DocumentSeries, DocumentSource, ExternalSignal } from './documentSources';
import { relationshipContext } from './tyrionRelationships';

const source = { correspondent_id: 1, lifecycle: 'active', disposition: null } as DocumentSource;
const series = [
  { id: 's1', source_correspondent_id: 1, name: 'Checking', schedule: null },
  { id: 'foreign', source_correspondent_id: 2, name: 'Foreign' },
] as DocumentSeries[];
const signal: ExternalSignal = {
  id: 'account', kind: 'accountStatementCandidate', active: true,
  display_hint: 'Checking', confidence: 1, basis: [], source_as_of: '2026-01-01',
  relationship: { signal_id: 'account', source_correspondent_id: 1, resolution: 'linked', series_ids: [], updated_at: '2026-01-01' },
};

describe('relationshipContext', () => {
  it('uses only reviewed series links, including unscheduled series', () => {
    const result = relationshipContext({
      ...signal, relationship: { ...signal.relationship!, series_ids: ['s1'] },
    }, source, series);
    expect(result.linkedSeries).toEqual([series[0]]);
    expect(result.canStart).toBe(false);
    expect(result.context).toBe('Linked to a reviewed series');
  });

  it('blocks setup for stale or foreign links without exposing foreign series', () => {
    const result = relationshipContext({
      ...signal, relationship: { ...signal.relationship!, series_ids: ['foreign', 'missing'] },
    }, source, series);
    expect(result.linkedSeries).toEqual([]);
    expect(result.context).toBe('Some saved links are unavailable');
    expect(result.canStart).toBe(false);
  });

  it('offers setup only for an active linked account on an eligible source', () => {
    expect(relationshipContext(signal, source, series).canStart).toBe(true);
    expect(relationshipContext({ ...signal, active: false }, source, series).canStart).toBe(false);
    expect(relationshipContext({ ...signal, kind: 'recurringDocumentCandidate' }, source, series).canStart).toBe(false);
    expect(relationshipContext(signal, { ...source, disposition: 'no_series_expected' }, series).canStart).toBe(false);
    expect(relationshipContext(signal, { ...source, disposition: 'historical_only' }, series).canStart).toBe(false);
    expect(relationshipContext({ ...signal, relationship: { ...signal.relationship!, signal_id: 'other' } }, source, series).canStart).toBe(false);
  });
});
