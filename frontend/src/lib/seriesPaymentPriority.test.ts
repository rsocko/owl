import { describe, expect, it } from 'vitest';
import type { DocumentSeries, ExternalSignal } from './documentSources';
import { paidFromPriority } from './seriesPaymentPriority';

const series = { id: 's', document_ids: [1], paid_from_account_id: 'a' } as DocumentSeries;
const account = { id: 'a', active: true, kind: 'accountStatementCandidate', account_name: 'Checking', account_last_four: '1234' } as ExternalSignal;
const candidates = [
  { account_display_name: 'Other', account_last_four: '4567' },
  { account_display_name: 'checking', account_last_four: '1234' },
];

describe('Paid From priority', () => {
  it('moves matching account details first without removing other candidates', () => {
    const priority = paidFromPriority(1, [series], [account])!;
    expect([...candidates].sort((a, b) => Number(priority(b)) - Number(priority(a)))).toEqual([candidates[1], candidates[0]]);
  });
  it('falls back for unset, ambiguous, inactive, incomplete, or unrelated evidence', () => {
    expect(paidFromPriority(1, [{ ...series, paid_from_account_id: null }], [account])).toBeNull();
    expect(paidFromPriority(1, [series, { ...series, id: 'other' }], [account])).toBeNull();
    expect(paidFromPriority(1, [series], [account, { ...account, id: 'other' }])).toBeNull();
    expect(paidFromPriority(1, [series], [{ ...account, active: false }])).toBeNull();
    expect(paidFromPriority(1, [series], [{ ...account, account_last_four: null }])).toBeNull();
    expect(paidFromPriority(2, [series], [account])).toBeNull();
  });
});
