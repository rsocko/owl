import { describe, expect, it } from 'vitest';
import { documentActionDraft, documentActionMutation, formatActionPhone, sortDocumentActionsByUrgency } from './documentActions';

describe('urgency correction', () => {
  it('keeps an explicitly cleared payment currency in the mutation', () => {
    const action = { id: 1, action_type: 'PAY', title: 'Pay bill', amount: 100, currency: 'USD' };
    expect(documentActionMutation({ ...documentActionDraft(action), currency: '' }, action))
      .toHaveProperty('currency', null);
  });

  it('sends urgency only when explicitly changed on an existing action', () => {
    const action = { id: 1, title: 'Review', urgency: 'HIGH' };
    const draft = documentActionDraft(action);
    expect(documentActionMutation(draft, action)).not.toHaveProperty('urgency');
    expect(documentActionMutation({ ...draft, urgency: 'LOW' }, action)).toEqual({ urgency: 'LOW' });
    expect(documentActionMutation({ ...draft, urgency: 'LOW', title: 'Updated' }, action)).not.toHaveProperty('amount');
    expect(documentActionMutation(documentActionDraft())).not.toHaveProperty('urgency');
    expect(documentActionMutation(documentActionDraft({ ...action, urgency: null }), { ...action, urgency: null })).not.toHaveProperty('urgency');
  });
});

describe('sortDocumentActionsByUrgency', () => {
  it('sorts highest urgency first, keeps ties stable, and leaves the input unchanged', () => {
    const actions = [
      { id: 1, urgency: 'LOW' },
      { id: 2, urgency: 'HIGH' },
      { id: 3, urgency: 'CRITICAL' },
      { id: 4, urgency: 'HIGH' },
      { id: 5, urgency: null },
    ];

    expect(sortDocumentActionsByUrgency(actions).map(({ id }) => id)).toEqual([3, 2, 4, 1, 5]);
    expect(actions.map(({ id }) => id)).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('formatActionPhone', () => {
  it.each([
    ['5551234567', '555-123-4567'],
    ['(555) 123-4567', '555-123-4567'],
    ['15551234567', '1-555-123-4567'],
    ['+1 555 123 4567 ext. 42', '+1-555-123-4567 ext. 42'],
    ['5551234567 x42', '555-123-4567 x42'],
    ['+44 20 7946 0958', '+44 20 7946 0958'],
    ['5551234', '5551234'],
    ['1-800-FLOWERS', '1-800-FLOWERS'],
    ['555123456789', '555123456789'],
  ])('formats %s as %s', (input, expected) => {
    expect(formatActionPhone(input)).toBe(expected);
  });
});
