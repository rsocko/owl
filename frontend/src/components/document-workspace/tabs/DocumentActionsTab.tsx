import type { ComponentProps } from 'react';
import { useEffect, useRef } from 'react';
import DocumentActionsPanel from '../../DocumentActionsPanel';

export default function DocumentActionsTab({ paymentFocus, ...props }: ComponentProps<typeof DocumentActionsPanel> & {
  paymentFocus?: { actionId: number | null; revision: number } | null;
}) {
  const container = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!paymentFocus) return;
    const section = container.current?.querySelector<HTMLElement>(
      paymentFocus.actionId === null ? '[aria-label="Document payment evidence"]' : '[aria-label="Payment check"]',
    );
    section?.focus();
    section?.scrollIntoView?.({ block: 'nearest' });
  }, [paymentFocus, props.actions, props.selectedActionId, props.loading]);
  return (
    <div className="document-workspace-actions-tab" ref={container}>
      <DocumentActionsPanel {...props} showDocumentPayment={paymentFocus?.actionId === null} />
    </div>
  );
}
