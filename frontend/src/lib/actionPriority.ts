import { normalizeDocumentActionType } from './documentActions';

export type PaymentEvidence = Record<string, 'unknown' | 'evidence' | 'no_known_evidence'>;
export type PriorityTier = 'act_now' | 'do_soon' | 'no_rush' | 'backlog';
export type PaymentState = 'possible' | 'none' | 'unchecked';
export type PriorityTone = 'hot' | 'check' | 'plain';

export const PRIORITY_TIERS: ReadonlyArray<{ key: PriorityTier; label: string; hint: string }> = [
  { key: 'act_now', label: 'Act now', hint: 'Urgent' },
  { key: 'do_soon', label: 'Do soon', hint: 'Handle after those' },
  { key: 'no_rush', label: 'No rush', hint: 'Can wait' },
  { key: 'backlog', label: 'Backlog to clear', hint: 'Over 90 days overdue' },
];

export interface ActionPriority {
  score: number;
  tier: PriorityTier;
  days: number | null;
  factors: Array<{ label: string; points: number }>;
  reason: { tone: PriorityTone; text: string };
}

const NOTICE_RULES = new Set(['second_notice', 'past_due', 'final_notice', 'collections_or_disconnect']);
const NOTICE_TEXT = /\b(past[\s-]?due|final notice|second notice|2nd notice|collections? (notice|agency)|disconnect(ion)?|shut[\s-]?off)\b/i;

export function hasPastDueNotice(action: {
  title?: string | null;
  document_title?: string | null;
  relationship_rules?: string[] | null;
}) {
  return Boolean(action.relationship_rules?.some((rule) => NOTICE_RULES.has(rule)))
    || NOTICE_TEXT.test(`${action.title ?? ''} ${action.document_title ?? ''}`);
}

/** Undefined for actions that are not payments. */
export function paymentStateOf(
  action: { id: number; action_type?: string | null },
  evidence: PaymentEvidence,
): PaymentState | undefined {
  if (normalizeDocumentActionType(action.action_type) !== 'PAY') return undefined;
  const state = evidence[String(action.id)];
  return state === 'evidence' ? 'possible' : state === 'no_known_evidence' ? 'none' : 'unchecked';
}

/** Whole calendar days from today to the due date; negative when overdue. */
export function daysUntilDue(dueDate: string | null | undefined, today: Date): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(dueDate ?? '');
  if (!match) return null;
  const due = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return Math.round((due - Date.UTC(today.getFullYear(), today.getMonth(), today.getDate())) / 86_400_000);
}

function timing(days: number | null): [number, string] {
  if (days === null) return [8, 'No due date'];
  if (days < 0) {
    const overdue = -days;
    const points = overdue <= 7 ? 35 : overdue <= 30 ? 32 : overdue <= 90 ? 18 : 0;
    return [points, overdue > 730
      ? `${Math.floor(overdue / 365)} years overdue`
      : `${overdue} day${overdue === 1 ? '' : 's'} overdue`];
  }
  const points = days === 0 ? 35 : days <= 3 ? 30 : days <= 7 ? 24 : days <= 14 ? 16 : days <= 30 ? 12 : 3;
  return [points, days === 0 ? 'Due today' : days === 1 ? 'Due tomorrow' : `Due in ${days} days`];
}

export function actionPriority(
  input: { dueDate?: string | null; amount?: number | null; notice?: boolean; payment?: PaymentState },
  today: Date,
  formatAmount: (amount: number) => string = String,
): ActionPriority {
  const days = daysUntilDue(input.dueDate, today);
  const [timePoints, timeText] = timing(days);
  const factors = [{ label: timeText, points: timePoints }];
  if (input.amount && input.amount > 0) {
    factors.push({ label: formatAmount(input.amount), points: Math.min(10, Math.round(Math.log10(input.amount + 1) * 3)) });
  }
  if (input.notice) factors.push({ label: 'Past-due notice received', points: 12 });
  const possible = input.payment === 'possible';
  if (possible) factors.push({ label: 'Possible payment found', points: -25 });
  const score = Math.max(0, factors.reduce((total, factor) => total + factor.points, 0));

  let tier: PriorityTier;
  if (!input.notice && days !== null && days < -90) tier = 'backlog';
  else if (score >= 40 || (!possible && days !== null && days >= 0 && days <= 3)) tier = 'act_now';
  else if (score >= 20 || (possible && days !== null && days < 0)) tier = 'do_soon';
  else tier = 'no_rush';

  const lower = timeText.toLowerCase();
  const reason: ActionPriority['reason'] = possible
    ? { tone: 'check', text: `Possible payment found, confirm · ${lower}` }
    : input.notice
      ? { tone: 'hot', text: `Past-due notice · ${lower}` }
      : { tone: tier === 'act_now' ? 'hot' : 'plain', text: timeText };
  return { score, tier, days, factors, reason };
}

export function comparePriority(left: ActionPriority, right: ActionPriority) {
  const tier = (value: ActionPriority) => PRIORITY_TIERS.findIndex(({ key }) => key === value.tier);
  return tier(left) - tier(right)
    || right.score - left.score
    || (left.days ?? Number.MAX_SAFE_INTEGER) - (right.days ?? Number.MAX_SAFE_INTEGER);
}
