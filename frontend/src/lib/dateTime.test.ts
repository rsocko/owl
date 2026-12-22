import { describe, expect, it } from 'vitest';
import { formatApiDateTime, parseApiDate } from './dateTime';

describe('API dates', () => {
  it('interprets naive timestamps as UTC and honors explicit offsets', () => {
    const instant = '2026-12-22T00:35:48.000Z';
    expect(parseApiDate('2026-12-22T00:35:48').toISOString()).toBe(instant);
    expect(parseApiDate(instant).toISOString()).toBe(instant);
    expect(parseApiDate('2026-12-21T19:35:48-05:00').toISOString()).toBe(instant);
    expect(formatApiDateTime('2026-12-22T00:35:48')).toBe(new Date(instant).toLocaleString());
  });

  it('keeps date-only values on their calendar day and preserves invalid input', () => {
    const date = parseApiDate('2026-12-22');
    expect([date.getFullYear(), date.getMonth(), date.getDate()]).toEqual([2026, 11, 22]);
    expect(formatApiDateTime('invalid')).toBe('invalid');
  });
});
