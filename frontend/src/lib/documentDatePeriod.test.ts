import { describe, expect, it } from 'vitest';
import { documentDatePeriod } from './documentDatePeriod';

describe('documentDatePeriod', () => {
  it.each([
    ['2026-01-01', '2026-Q1'],
    ['2026-03-31', '2026-Q1'],
    ['2026-04-01', '2026-Q2'],
    ['2026-12-31', '2026-Q4'],
    ['2027-01-01', '2027-Q1'],
  ])('maps %s to %s', (date, period) => {
    expect(documentDatePeriod(date, 'quarterly')).toBe(period);
  });

  it('handles monthly dates and rejects invalid dates', () => {
    expect(documentDatePeriod('2024-02-29T12:00:00Z', 'monthly')).toBe('2024-02');
    expect(documentDatePeriod('2026-02-29', 'quarterly')).toBeNull();
    expect(documentDatePeriod('0000-01-01', 'monthly')).toBeNull();
    expect(documentDatePeriod(null, 'quarterly')).toBeNull();
  });
});
