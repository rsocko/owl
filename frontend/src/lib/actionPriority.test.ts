import { describe, expect, it } from 'vitest';
import { actionPriority, comparePriority, hasPastDueNotice } from './actionPriority';

const today = new Date(2026, 5, 12);
const tierOf = (input: Parameters<typeof actionPriority>[0]) => actionPriority(input, today).tier;

describe('actionPriority', () => {
  it('puts imminent and recently overdue work in Act now', () => {
    expect(tierOf({ dueDate: '2026-06-13' })).toBe('act_now');
    expect(tierOf({ dueDate: '2026-06-05', amount: 186.4 })).toBe('act_now');
    expect(tierOf({ dueDate: '2026-06-30', amount: 3412 })).toBe('do_soon');
    expect(tierOf({ dueDate: null })).toBe('no_rush');
  });

  it('moves old items to the backlog unless a past-due notice arrived', () => {
    expect(tierOf({ dueDate: '2015-09-04', amount: 501 })).toBe('backlog');
    expect(tierOf({ dueDate: '2015-09-04', amount: 501, notice: true })).not.toBe('backlog');
  });

  it('lowers a possible payment without burying an overdue bill', () => {
    const unpaid = actionPriority({ dueDate: '2026-06-05', amount: 186.4 }, today);
    const maybePaid = actionPriority({ dueDate: '2026-06-05', amount: 186.4, payment: 'possible' }, today);
    expect(maybePaid.tier).toBe('do_soon');
    expect(maybePaid.reason).toEqual({ tone: 'check', text: 'Possible payment found, confirm · 7 days overdue' });
    expect(comparePriority(unpaid, maybePaid)).toBeLessThan(0);
    expect(tierOf({ dueDate: '2026-06-13', payment: 'possible' })).toBe('no_rush');
  });

  it('detects notices from relationship rules or titles, not ordinary collection wording', () => {
    expect(hasPastDueNotice({ relationship_rules: ['final_notice'] })).toBe(true);
    expect(hasPastDueNotice({ document_title: 'Past Due: water service' })).toBe(true);
    expect(hasPastDueNotice({ title: 'Trash collection invoice' })).toBe(false);
  });
});
