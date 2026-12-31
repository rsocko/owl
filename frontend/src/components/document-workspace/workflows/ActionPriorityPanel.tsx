import { useState } from 'react';
import { AlertTriangle, CircleHelp, Clock } from 'lucide-react';
import { PRIORITY_TIERS, type ActionPriority, type PaymentState } from '../../../lib/actionPriority';
import { Button } from '../../ui';

const PAYMENT_LABELS: Record<PaymentState, string> = {
  possible: 'Possible payment found',
  none: 'No payment found',
  unchecked: 'Payment not confirmed either way',
};

export function PriorityReason({ reason }: { reason: ActionPriority['reason'] }) {
  const Icon = reason.tone === 'hot' ? AlertTriangle : reason.tone === 'check' ? CircleHelp : Clock;
  return (
    <span className={`action-priority-reason ${reason.tone}`}>
      <Icon size={13} aria-hidden="true" />
      {reason.text}
    </span>
  );
}

export default function ActionPriorityPanel({
  priority,
  payment,
  checking,
  onCheck,
}: {
  priority: ActionPriority;
  /** Omitted for actions that are not payments. */
  payment?: PaymentState;
  checking: boolean;
  onCheck: () => void;
}) {
  const [showScore, setShowScore] = useState(false);
  const tier = PRIORITY_TIERS.find(({ key }) => key === priority.tier)!;
  return (
    <>
      {payment ? (
        <div className="action-priority-payment">
          <span>{PAYMENT_LABELS[payment]}</span>
          <Button size="sm" disabled={checking} onClick={onCheck}>{checking ? 'Checking…' : 'Check for payment'}</Button>
        </div>
      ) : null}
      <section className="action-priority-box" aria-label="Priority">
        <h3>{tier.label}{showScore ? ` · ${priority.score} points` : ''}</h3>
        <ul>
          {priority.factors.map((factor) => (
            <li key={factor.label}>
              <span>{factor.label}</span>
              <span>{showScore
                ? `${factor.points < 0 ? '−' : '+'}${Math.abs(factor.points)}`
                : factor.points < 0 ? 'lowers' : factor.points >= 22 ? 'raises a lot' : factor.points ? 'raises' : 'no effect'}</span>
            </li>
          ))}
        </ul>
        <button type="button" onClick={() => setShowScore((current) => !current)}>{showScore ? 'Hide score' : 'Show score'}</button>
      </section>
    </>
  );
}

export function PriorityHelp({ onClose }: { onClose: () => void }) {
  return (
    <div className="workspace-dialog-backdrop">
      <section role="dialog" aria-modal="true" aria-labelledby="priority-help-title" className="workspace-dialog"
        onKeyDown={(event) => { if (event.key === 'Escape') onClose(); }}>
        <h2 id="priority-help-title">How priority works</h2>
        <p>Points are recalculated each day.</p>
        <table className="action-priority-help">
          <tbody>
            <tr><td>Due today or 1–7 days overdue</td><td>35</td></tr>
            <tr><td>Due in 1–3 / 4–7 / 8–14 / 15–30 days / later</td><td>30 / 24 / 16 / 12 / 3</td></tr>
            <tr><td>Overdue 8–30 / 31–90 days</td><td>32 / 18</td></tr>
            <tr><td>No due date</td><td>8</td></tr>
            <tr><td>Amount (grows slowly with size)</td><td>up to 10</td></tr>
            <tr><td>Past-due or final notice received</td><td>+12</td></tr>
            <tr><td>Possible payment found</td><td>−25</td></tr>
          </tbody>
        </table>
        <p>
          <b>Act now</b> is 40 or more, or due within 3 days with no possible payment. <b>Do soon</b> is 20–39, or
          overdue with an unconfirmed payment. <b>No rush</b> is under 20. <b>Backlog to clear</b> holds items over
          90 days overdue with no new notice. Priority never completes an action.
        </p>
        <div><Button autoFocus onClick={onClose}>Close</Button></div>
      </section>
    </div>
  );
}
