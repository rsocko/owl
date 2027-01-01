export type QuickTriageAnswer =
  | 'pay' | 'respond' | 'sign' | 'schedule' | 'renew_cancel' | 'review' | 'nothing'
  | 'bill_invoice' | 'statement' | 'eob_claim' | 'proof_of_payment' | 'payment_notice'
  | 'money_owed' | 'series' | 'group' | 'related_document' | 'reference' | 'tax_record'
  | 'warranty' | 'legal_identity' | 'duplicate' | 'junk' | 'other';

export interface QuickTriage {
  answers: QuickTriageAnswer[];
  note: string;
  revision: number;
}

export const actionAnswers: QuickTriageAnswer[] = [
  'pay', 'respond', 'sign', 'schedule', 'renew_cancel', 'review', 'nothing',
];

export const quickMoneyAnswers: QuickTriageAnswer[] = [
  'bill_invoice', 'statement', 'eob_claim', 'proof_of_payment', 'payment_notice', 'money_owed',
];

export function toggleQuickAnswer(answers: QuickTriageAnswer[], answer: QuickTriageAnswer): QuickTriageAnswer[] {
  if (answers.includes(answer)) return answers.filter((item) => item !== answer);
  if (answer === 'nothing') return [...answers.filter((item) => !actionAnswers.includes(item)), answer];
  if (actionAnswers.includes(answer)) return [...answers.filter((item) => item !== 'nothing'), answer];
  return [...answers, answer];
}
