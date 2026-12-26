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

  it('labels anchored quarterly and annual periods without changing their anchors', () => {
    const cadence = { ...expectation.cadence!, frequency: 'quarterly' as const, anchor: { version: 1 as const, month: 2 } };
    expect(suggestCoveredPeriod({ ...expectation, cadence, covered_period_convention: 'end_date' }, '2026-02-01', '2026-04-30')).toBe('2026-Q2');
    expect(suggestCoveredPeriod({ ...expectation, cadence: { ...cadence, frequency: 'annual' }, covered_period_convention: 'end_date' }, '2025-03-01', '2026-02-28')).toBe('2026');
  });
});
