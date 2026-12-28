import { describe, expect, it } from 'vitest';
import { suggestCoveredPeriod } from './coveredPeriod';
import type { DocumentExpectation } from './documentSources';

const expectation = {
  cadence: { frequency: 'monthly', availability_delay_days: 0, grace_period_days: 0 },
  covered_period_convention: 'start_date',
} as DocumentExpectation;

describe('covered-period suggestions', () => {
  it('uses the explicit covered start or end, never document date', () => {
    expect(suggestCoveredPeriod(expectation, '2026-01-12', '2026-02-11')).toBe('2026-01');
    expect(suggestCoveredPeriod({ ...expectation, covered_period_convention: 'end_date' }, '2026-01-12', '2026-02-11')).toBe('2026-02');
  });

  it('declines incomplete, invalid, long, unconfigured, or unsupported evidence', () => {
    for (const [start, end] of [['', '2026-02-11'], ['2026-02-30', '2026-03-01'], ['2026-02-11', '2026-01-12'], ['2026-01-12', '2026-02-12']]) {
      expect(suggestCoveredPeriod(expectation, start, end)).toBeNull();
    }
    for (const convention of [null, 'ask_me'] as const) {
      expect(suggestCoveredPeriod({ ...expectation, covered_period_convention: convention }, '2026-01-12', '2026-02-11')).toBeNull();
    }
    expect(suggestCoveredPeriod({ ...expectation, calendar_rule: { rule_type: 'tax_year' } }, '2026-01-12', '2026-02-11')).toBeNull();
    expect(suggestCoveredPeriod({ ...expectation, cadence: { ...expectation.cadence!, frequency: 'annual' } }, '2026-01-12', '2026-02-11')).toBeNull();
  });

  it.each([
    ['quarterly', 2, '2026-02-01', '2026-04-30'],
    ['quarterly', 12, '2026-12-01', '2027-02-28'],
    ['semi_annual', 2, '2026-02-01', '2026-07-31'],
    ['annual', 1, '2025-01-01', '2025-12-31'],
    ['annual', 12, '2025-12-01', '2026-11-30'],
  ] as const)('does not guess %s cycles anchored in month %i', (frequency, month, start, end) => {
    const cadence = { ...expectation.cadence!, frequency, anchor: { version: 1 as const, month } };
    for (const convention of ['start_date', 'end_date'] as const) {
      expect(suggestCoveredPeriod({ ...expectation, cadence, covered_period_convention: convention }, start, end)).toBeNull();
    }
  });
});
