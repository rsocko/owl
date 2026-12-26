import { describe, expect, it } from 'vitest';
import { matchesActionDueFilter } from './actionDueDates';

describe('action due date windows', () => {
  const today = new Date(2026, 2, 7, 15, 30);

  it('uses local calendar dates and inclusive rolling-window boundaries', () => {
    expect(matchesActionDueFilter('2026-03-06', 'overdue', today)).toBe(true);
    expect(matchesActionDueFilter('2026-03-07', 'overdue', today)).toBe(false);
    expect(matchesActionDueFilter('2026-03-07', 'today', today)).toBe(true);
    expect(matchesActionDueFilter('2026-03-07', 'next7days', today)).toBe(true);
    expect(matchesActionDueFilter('2026-03-14', 'next7days', today)).toBe(true);
    expect(matchesActionDueFilter('2026-03-15', 'next7days', today)).toBe(false);
    expect(matchesActionDueFilter('2026-03-15', 'later', today)).toBe(true);
  });

  it('keeps missing and invalid dates distinct from dated actions', () => {
    expect(matchesActionDueFilter(null, 'no_date', today)).toBe(true);
    expect(matchesActionDueFilter(null, 'overdue', today)).toBe(false);
    expect(matchesActionDueFilter('2026-02-30', 'later', today)).toBe(false);
    expect(matchesActionDueFilter('invalid', 'no_date', today)).toBe(false);
  });

  it('reclassifies dates as the local day advances', () => {
    expect(matchesActionDueFilter('2026-03-07', 'today', today)).toBe(true);
    expect(matchesActionDueFilter('2026-03-07', 'overdue', new Date(2026, 2, 8))).toBe(true);
  });
});
