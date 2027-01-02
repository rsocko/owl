import { useEffect, useMemo, useState, type ReactNode } from 'react';
import DocumentPaymentEvidencePanel from '../DocumentPaymentEvidencePanel';
import DocumentRelationshipsPanel from '../DocumentRelationshipsPanel';
import { quickMoneyAnswers, suggestedAnswersFromActions, toggleQuickAnswer } from '../../lib/quickTriage';
import type { DocumentAction } from '../../lib/documentActions';
import type { IntakeCore } from './documentDetailsModel';
import ProposalPaymentEvidence from './ProposalPaymentEvidence';
import QuickTriageGroups from './QuickTriageGroups';
import QuickTriageInvoiceLinks from './QuickTriageInvoiceLinks';
import QuickTriagePanel, { useQuickTriageReviewSummaries } from './QuickTriagePanel';
import useQuickTriage from './useQuickTriage';
import DocumentRelatedTab from './tabs/DocumentRelatedTab';

export default function SharedQuickTriage({ core, actions, actionsLoading, actionReview, actionReviewDirty,
  onRelated, onChanged, onDirtyChange, onToast }: {
  core: IntakeCore;
  actions: DocumentAction[];
  actionsLoading: boolean;
  actionReview: ReactNode;
  actionReviewDirty: boolean;
  onRelated: () => void;
  onChanged: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onToast: (message: string) => void;
}) {
  const [groupPending, setGroupPending] = useState(false);
  const [revision, setRevision] = useState(0);
  const documentId = core.document.id;
  const { reviewSummary, updateSummary } = useQuickTriageReviewSummaries(documentId);
  const paymentActionEvidence = useMemo(() => actions
    .filter((action) => action.action_type?.toUpperCase() === 'PAY')
    .flatMap((action) => (action.linked_documents ?? []).map((item) => ({
      ...item, action_id: action.id, action_title: action.title ?? undefined,
    }))), [actions]);
  const quick = useQuickTriage(documentId,
    core.analysis.status === 'fresh' && !actionsLoading ? suggestedAnswersFromActions(actions) : []);
  useEffect(() => {
    onDirtyChange(quick.unsaved || groupPending);
  }, [onDirtyChange, quick.unsaved, groupPending]);
  useEffect(() => () => onDirtyChange(false), [onDirtyChange]);
  useEffect(() => {
    const handleShortcut = (event: KeyboardEvent) => {
      const target = event.target;
      if (event.defaultPrevented || event.repeat || event.altKey || event.ctrlKey || event.metaKey
        || !(target instanceof HTMLElement) || target.isContentEditable
        || ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)
        || document.querySelector('[role="dialog"][aria-modal="true"]')
        || !quick.loaded || !/^[1-6]$/.test(event.key)) return;
      event.preventDefault();
      const answer = quickMoneyAnswers[Number(event.key) - 1];
      quick.changeAnswers((values) => toggleQuickAnswer(values, answer));
    };
    document.addEventListener('keydown', handleShortcut);
    return () => document.removeEventListener('keydown', handleShortcut);
  });

  return <QuickTriagePanel documentId={documentId} sourceRevision={`${core.document.modified}:${revision}`}
    reviewSummary={{ ...reviewSummary, actions: {
      linked: actions.filter((action) => action.action_confirmed !== false && (action.action_confirmed != null || action.origin !== 'analysis_proposal')).length,
      suggested: actions.filter((action) => action.action_confirmed === false || (action.action_confirmed == null && action.origin === 'analysis_proposal')).length,
      state: actionsLoading ? 'loading' : 'ready',
    } }}
    quick={quick} onRelated={onRelated}
    onSeriesChanged={() => { setRevision((value) => value + 1); onChanged(); }}
    actionReview={actionReview} actionReviewDirty={actionReviewDirty}
    groupPending={groupPending}
    paymentEvidence={<DocumentPaymentEvidencePanel key={documentId} documentId={documentId} compact
      onReviewSummary={(summary) => updateSummary('payment', summary)} />}
    paymentDocuments={<DocumentRelationshipsPanel key={`payment-${documentId}`}
      document={{ id: documentId, title: core.document.title, created: core.document.created }}
      paymentEvidenceOnly additionalEvidence={paymentActionEvidence} allowAutomaticReceiptLinking={false}
      onPaymentEvidenceSummary={(summary) => updateSummary('payment_documents', {
        linked: summary.linked, suggested: summary.possible, state: summary.status === 'unavailable' ? 'unavailable' : summary.status === 'limited' ? 'limited' : summary.status === 'loading' ? 'loading' : 'ready',
      })}
      onToast={onToast} refreshKey={revision} onChanged={async () => onChanged()} />}
    proposalEvidence={<ProposalPaymentEvidence key={documentId} documentId={documentId} actions={actions} />}
    invoiceReview={<QuickTriageInvoiceLinks key={documentId} documentId={documentId}
      onReviewSummary={(summary) => updateSummary('invoice', summary)}
      documentTitle={core.document.title} refreshKey={`${core.document.modified}:${revision}`} />}
    groupReview={<QuickTriageGroups key={documentId} documentId={documentId}
      correspondentId={core.document.correspondent} tagIds={core.document.tags ?? []}
      writesEnabled={core.write_enabled} disabled={false}
      onAdded={onChanged} onPendingChange={setGroupPending} />}
    relatedReview={<DocumentRelatedTab><DocumentRelationshipsPanel key={documentId}
      compact onReviewSummary={(summary) => updateSummary('related', summary)}
      document={{ id: documentId, title: core.document.title, created: core.document.created }}
      onToast={onToast} refreshKey={revision} allowAutomaticReceiptLinking={false}
    /></DocumentRelatedTab>}
  />;
}
