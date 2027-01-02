import type { DocumentAction } from './documentActions';

export type QuickTriageAnswer =
  | 'pay' | 'respond' | 'sign' | 'schedule' | 'renew_cancel' | 'review' | 'nothing'
  | 'bill_invoice' | 'statement' | 'eob_claim' | 'proof_of_payment' | 'payment_notice'
  | 'money_owed' | 'series' | 'group' | 'related_document' | 'reference' | 'tax_record'
  | 'warranty' | 'legal_identity' | 'duplicate' | 'junk' | 'other';

export interface QuickTriage {
  answers: QuickTriageAnswer[];
  touched_answers?: QuickTriageAnswer[];
  note: string;
  revision: number;
}

export interface QuickTriageReviewSummary {
  linked: number;
  suggested: number;
  state: 'loading' | 'checking' | 'ready' | 'unchecked' | 'unavailable' | 'limited';
}

export const actionAnswers: QuickTriageAnswer[] = [
  'pay', 'respond', 'sign', 'schedule', 'renew_cancel', 'review', 'nothing',
];

export const quickMoneyAnswers: QuickTriageAnswer[] = [
  'bill_invoice', 'statement', 'eob_claim', 'proof_of_payment', 'payment_notice', 'money_owed',
];

export function suggestedAnswersFromActions(actions: readonly DocumentAction[]): QuickTriageAnswer[] {
  const mapping: Record<string, QuickTriageAnswer | undefined> = {
    PAY: 'pay', RESPOND: 'respond', SIGN: 'sign', SCHEDULE: 'schedule',
    CANCEL: 'renew_cancel', RENEW: 'renew_cancel', REVIEW: 'review',
  };
  return [...new Set(actions.flatMap((action) => {
    if (!['inferred', 'analysis_proposal'].includes(action.origin ?? '') || action.status?.toLowerCase() !== 'pending'
      || (action.confidence ?? 0) < 70) return [];
    const answer = mapping[action.action_type?.toUpperCase() ?? ''];
    return answer ? [answer] : [];
  }))];
}

export function toggleQuickAnswer(answers: QuickTriageAnswer[], answer: QuickTriageAnswer): QuickTriageAnswer[] {
  if (answers.includes(answer)) return answers.filter((item) => item !== answer);
  if (answer === 'nothing') return [...answers.filter((item) => !actionAnswers.includes(item)), answer];
  if (actionAnswers.includes(answer)) return [...answers.filter((item) => item !== 'nothing'), answer];
  return [...answers, answer];
}
