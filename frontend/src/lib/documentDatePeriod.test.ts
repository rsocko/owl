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

  it('maps annual dates to the year the document follows', () => {
    expect(documentDatePeriod('2026-01-28', 'annual', true)).toBe('2025');
    expect(documentDatePeriod('2026-11-30', 'annual')).toBe('2025');
    expect(documentDatePeriod('2025-12-31', 'annual')).toBe('2025');
  });

  it('maps annual subscription dates to the year in which the period starts', () => {
    expect(documentDatePeriod('2026-07-12', 'annual', false, 7)).toBe('2026');
    expect(documentDatePeriod('2027-06-30', 'annual', false, 7)).toBe('2026');
    expect(documentDatePeriod('2027-07-01', 'annual', false, 7)).toBe('2027');
  });

  it('maps semiannual dates to H1 and H2', () => {
    expect(documentDatePeriod('2026-01-01', 'semi_annual')).toBe('2026-H1');
    expect(documentDatePeriod('2026-06-30', 'semi_annual')).toBe('2026-H1');
    expect(documentDatePeriod('2026-07-01', 'semi_annual')).toBe('2026-H2');
    expect(documentDatePeriod('2026-12-31', 'semi_annual')).toBe('2026-H2');
  });

  it('maps dates to the nearest configured twice-monthly payday', () => {
    const cadence = { expected_days: [1, 15] as [number, number] };
    expect(documentDatePeriod('2026-01-16', 'semi_monthly', false, undefined, cadence)).toBe('2026-01-15');
    expect(documentDatePeriod('2026-01-30', 'semi_monthly', false, undefined, cadence)).toBe('2026-02-01');
    expect(documentDatePeriod('2026-02-27', 'semi_monthly', false, undefined, { expected_days: [15, 31] as [number, number] })).toBe('2026-02-28');
    expect(documentDatePeriod('2026-01-16', 'semi_monthly')).toBeNull();
  });

  it('maps biweekly document dates to the nearest payday from the selected anchor', () => {
    const cadence = { start_date: '2026-01-02' };
    expect(documentDatePeriod('2026-01-15', 'biweekly', false, undefined, cadence)).toBe('2026-01-16');
    expect(documentDatePeriod('2026-01-01', 'biweekly', false, undefined, cadence)).toBeNull();
    expect(documentDatePeriod('2026-01-15', 'biweekly')).toBeNull();
  });

  it.each([
    ['2024-03-01', '2024-02'],
    ['2021-03-01', '2021-02'],
    ['2025-01-01', '2024-12'],
    ['2024-03-31', '2024-03'],
    ['2024-04-02', '2024-04'],
  ])('optionally suggests the previous month for a statement dated %s', (date, period) => {
    expect(documentDatePeriod(date, 'monthly', true)).toBe(period);
  });

  it('does not shift quarterly dates or dates outside the supported years', () => {
    expect(documentDatePeriod('2024-04-01', 'quarterly', true)).toBe('2024-Q2');
    expect(documentDatePeriod('0001-01-01', 'monthly', true)).toBeNull();
    expect(documentDatePeriod('2024-03-01', 'monthly')).toBe('2024-03');
  });
});
