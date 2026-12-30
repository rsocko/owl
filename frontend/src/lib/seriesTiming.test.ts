import { describe, expect, it } from 'vitest';
import { annualPeriodRange, quarterlyTimingExample, recurringExpectedMonths, suggestSeriesTiming } from './seriesTiming';

it('formats annual subscription periods across the year boundary', () => {
  expect(annualPeriodRange(2026, 7)).toBe('July 2026 – June 2027');
  expect(annualPeriodRange(2026, 1)).toBe('January 2026 – December 2026');
  expect(annualPeriodRange(2026, 12)).toBe('December 2026 – November 2027');
});

describe('recurringExpectedMonths', () => {
  it('shows all months in the selected cycle regardless of the chosen anchor', () => {
    expect(recurringExpectedMonths('quarterly', 12)).toBe('March, June, September, December');
    expect(recurringExpectedMonths('semi_annual', 12)).toBe('June, December');
    expect(recurringExpectedMonths('semi_annual', 1)).toBe('January, July');
    expect(recurringExpectedMonths('annual', 11)).toBe('November');
    expect(recurringExpectedMonths('quarterly', 0)).toBeNull();
  });
});

describe('quarterlyTimingExample', () => {
  it('shows the Q3 window start for each quarterly cycle and accounts for delays', () => {
    expect(quarterlyTimingExample(1, 31)).toContain('July 31, 2026');
    expect(quarterlyTimingExample(2, 31)).toContain('August 31, 2026');
    expect(quarterlyTimingExample(3, 31)).toContain('September 30, 2026');
    expect(quarterlyTimingExample(12, 31, 4)).toContain('October 4, 2026');
    expect(quarterlyTimingExample(3, null)).toContain('September 30, 2026');
    expect(quarterlyTimingExample(0, 31)).toBeNull();
  });
});

describe('suggestSeriesTiming', () => {
  it('requires three distinct periods and derives one median date per period', () => {
    expect(suggestSeriesTiming([
      { created: '2026-01-10' },
      { created: '2026-01-31' },
      { created: '2026-02-12' },
    ], 'monthly')).toBeNull();

    expect(suggestSeriesTiming([
      { created: '2026-01-10' },
      { created: '2026-01-31' },
      { created: '2026-02-12' },
      { created: '2026-03-14' },
    ], 'monthly')).toMatchObject({ expectedDay: 14, graceDays: 7, periodCount: 3 });
  });

  it('uses distinct quarterly and annual periods', () => {
    expect(suggestSeriesTiming([
      { created: '2024-01-31' },
      { created: '2024-04-30' },
      { created: '2024-07-31' },
    ], 'quarterly')).toMatchObject({ expectedDay: 31, graceDays: 7, periodCount: 3 });

    expect(suggestSeriesTiming([
      { created: '2022-02-28' },
      { created: '2023-03-31' },
      { created: '2024-02-29' },
    ], 'annual')).toMatchObject({ expectedDay: 29, graceDays: 7, periodCount: 3 });
  });

  it('counts six-month periods separately', () => {
    expect(suggestSeriesTiming([
      { created: '2025-02-15' },
      { created: '2025-08-16' },
      { created: '2026-02-15' },
    ], 'semi_annual')).toMatchObject({ expectedDay: 15, graceDays: 7, periodCount: 3 });
  });

  it('handles month-end and leap-day evidence without constructing invalid dates', () => {
    expect(suggestSeriesTiming([
      { created: '2024-02-29' },
      { created: '2024-03-31' },
      { created: '2024-04-30' },
    ], 'monthly')).toMatchObject({ expectedDay: 30, graceDays: 7 });

    expect(suggestSeriesTiming([
      { created: '2024-02-30' },
      { created: 'not-a-date' },
      { created: '2024-03-30' },
      { created: '2024-04-30' },
      { created: '2024-05-30' },
    ], 'monthly')).toMatchObject({ expectedDay: 30, graceDays: 7, periodCount: 3 });
  });

  it('retains observed late variation larger than the minimum buffer', () => {
    expect(suggestSeriesTiming([
      { created: '2026-01-10' },
      { created: '2026-02-10' },
      { created: '2026-03-22' },
    ], 'monthly')).toMatchObject({ expectedDay: 10, graceDays: 12 });
  });
});
