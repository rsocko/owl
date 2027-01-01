import { expect, it } from 'vitest';
import { suggestedAnswersFromActions } from './quickTriage';

it('suggests only supported, current, high-confidence inferred actions', () => {
  expect(suggestedAnswersFromActions([
    { id: 1, origin: 'inferred', status: 'pending', action_type: 'PAY', confidence: 90 },
    { id: 2, origin: 'inferred', status: 'pending', action_type: 'PAY', confidence: 80 },
    { id: 3, origin: 'user', status: 'pending', action_type: 'SIGN', confidence: 100 },
    { id: 4, origin: 'inferred', status: 'dismissed', action_type: 'REVIEW', confidence: 90 },
    { id: 5, origin: 'analysis_proposal', status: 'pending', action_type: 'SCHEDULE', confidence: 60 },
    { id: 6, origin: 'inferred', status: 'pending', action_type: 'RENEW', confidence: 85 },
    { id: 7, origin: 'analysis_proposal', status: 'pending', action_type: 'RESPOND', confidence: 85 },
  ])).toEqual(['pay', 'renew_cancel', 'respond']);
});
