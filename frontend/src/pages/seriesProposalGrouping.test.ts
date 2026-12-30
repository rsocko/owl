import { describe, expect, it } from 'vitest';
import type { SourceDocument } from '../lib/documentSources';
import { proposeSeries } from './seriesProposalGrouping';

describe('proposeSeries', () => {
  it('groups known accounts by recognized type without assigning incomplete evidence', () => {
    const document = (id: number, account: string | null, type: string | null): SourceDocument =>
      ({ id, title: `Document ${id}`, created: '2026-01-01', tags: [], account_identifier_display: account, document_type: type });
    const groups = proposeSeries([
      document(1, '4821', 'Statement'), document(2, '4821', 'Statement'),
      document(3, '4821', 'Tax Document'), document(4, '1394', 'Statement'),
      document(5, null, 'Statement'), document(6, '4821', 'Bank statement'),
      document(8, '4821', 'Pay Stub'),
      { ...document(7, '4821', 'Statement'), account_identifier_source: 'extraction_failed' },
    ], 'Harbor');
    expect(groups.map(({ kind, documentIds }) => ({ kind, documentIds }))).toEqual([
      { kind: 'statement', documentIds: [1, 2] },
      { kind: 'tax_document', documentIds: [3] },
      { kind: 'statement', documentIds: [4] },
      { kind: 'paycheck', documentIds: [8] },
    ]);
    expect(groups.every((group) => !group.reviewed)).toBe(true);
  });
});
