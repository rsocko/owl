import type { ReactNode } from 'react';
import { useEffect, useState } from 'react';
import { api, endpoints } from '../../lib/api';
import type { DocumentAction } from '../../lib/documentActions';
import {
  DocumentWorkspaceBody,
  DocumentWorkspaceHeader,
  DocumentWorkspaceTabs,
  type DocumentWorkspaceTab,
} from '../DocumentWorkspace';
import DeleteDocumentConfirmation from './DeleteDocumentConfirmation';
import DocumentPreviewPane from './DocumentPreviewPane';
import { Button } from '../ui';
import { SeriesReviewContext, useSeriesReview } from './seriesReview';
import { usePaymentReview } from './paymentReview';

export interface DocumentWorkspaceIdentity {
  id: number;
  title: ReactNode;
  context?: ReactNode;
  date?: ReactNode;
  correspondent?: ReactNode;
  documentType?: ReactNode;
}

export interface DocumentWorkspaceContentTab extends DocumentWorkspaceTab {
  content?: ReactNode;
}

export default function DocumentWorkspaceDocumentView({
  document,
  activeTab,
  tabs,
  onTabChange,
  headerActions,
  previewUrl,
  preview,
  onExpandPreview,
  className = '',
  headerClassName = '',
  titleClassName = '',
  metadataClassName = '',
  actionsClassName = '',
  bodyClassName = '',
  previewClassName = '',
  panelClassName = '',
  tabsClassName = '',
  contentClassName = '',
  footer,
  children,
  countActions,
  relatedEvidence,
  seriesRevision,
  onReviewPayment,
  showCounts = false,
  onDeleted,
  deleteBlocked = false,
}: {
  document: DocumentWorkspaceIdentity;
  activeTab: string;
  tabs: DocumentWorkspaceContentTab[];
  onTabChange: (key: string) => void;
  headerActions?: ReactNode;
  previewUrl?: string | null;
  preview?: ReactNode;
  onExpandPreview?: () => void;
  className?: string;
  headerClassName?: string;
  titleClassName?: string;
  metadataClassName?: string;
  actionsClassName?: string;
  bodyClassName?: string;
  previewClassName?: string;
  panelClassName?: string;
  tabsClassName?: string;
  contentClassName?: string;
  footer?: ReactNode;
  children?: ReactNode;
  countActions?: readonly DocumentAction[];
  relatedEvidence?: readonly { document_id: number }[];
  seriesRevision?: string;
  onReviewPayment?: (actionId: number | null) => void;
  showCounts?: boolean;
  /** Offers Delete in the header; called once the document is gone so the workflow can move on. */
  onDeleted?: () => void | Promise<void>;
  /** Unsaved edits: deleting now would strand them. */
  deleteBlocked?: boolean;
}) {
  const [deletingId, setDeletingId] = useState<number | null>(null);
  const [counts, setCounts] = useState<{ documentId: number; related?: number[]; notes?: number; relatedError?: boolean; notesError?: boolean } | null>(null);
  const hasRelatedTab = tabs.some((tab) => tab.key === 'related');
  const hasNotesTab = tabs.some((tab) => tab.key === 'notes');
  const seriesReview = useSeriesReview(document.id, showCounts && hasRelatedTab, seriesRevision, false, true);
  const seriesNeedsReview = seriesReview.status === 'ready' && Boolean(seriesReview.result?.candidates.length);
  const actionRevision = JSON.stringify(countActions?.map((action) => [
    action.id, action.status, action.action_type, action.obligation_id, action.title, action.version,
  ]) ?? null);
  const paymentReview = usePaymentReview(document.id, showCounts && Boolean(onReviewPayment), actionRevision);
  const paymentItems = paymentReview.result ? [
    ...(paymentReview.result.document.needs_review || ['stale', 'source_unavailable'].includes(paymentReview.result.document.state)
      ? [{ actionId: null, title: 'Document payment evidence', state: paymentReview.result.document.state, needsReview: paymentReview.result.document.needs_review }] : []),
    ...paymentReview.result.actions.filter((item) => item.needs_review || ['stale', 'source_unavailable'].includes(item.state))
      .map((item) => ({ actionId: item.action_id, title: item.title, state: item.state, needsReview: item.needs_review })),
  ] : [];
  const paymentCount = paymentItems.filter((item) => item.needsReview).length;
  const reviewSummary = [
    ...(seriesNeedsReview ? ['1 series decision to review'] : []),
    ...(paymentCount ? [`${paymentCount} payment ${paymentCount === 1 ? 'review' : 'reviews'}`] : []),
    ...(!seriesNeedsReview && (seriesReview.status === 'unavailable' || seriesReview.result?.limited) ? ['Series check needs attention'] : []),
    ...(!paymentCount && (paymentItems.length > 0 || paymentReview.error) ? ['Payment status needs attention'] : []),
  ].join(' · ');
  useEffect(() => {
    if (!showCounts) return;
    const controller = new AbortController();
    let relatedRequest = 0;
    let notesRequest = 0;
    setCounts({ documentId: document.id });
    const loadRelated = () => {
      const request = ++relatedRequest;
      void Promise.resolve().then(() => endpoints.intake.documentRelationships(document.id, controller.signal))
        .then((result) => {
          if (!controller.signal.aborted && request === relatedRequest) {
            const relationships = (result as { relationships: Array<{ source_document_id: number; target_document_id: number }> }).relationships;
            const related = relationships.map((item) => item.source_document_id === document.id ? item.target_document_id : item.source_document_id);
            setCounts((current) => ({ ...current, documentId: document.id, related, relatedError: false }));
          }
        }).catch(() => {
          if (!controller.signal.aborted && request === relatedRequest) setCounts((current) => ({ ...current, documentId: document.id, related: undefined, relatedError: true }));
        });
    };
    const loadNotes = () => {
      const request = ++notesRequest;
      void Promise.resolve().then(() => api.get<{ events: Array<{ kind: string }> }>(`/api/queue/documents/${document.id}/history`, controller.signal))
        .then((result) => {
          if (!controller.signal.aborted && request === notesRequest) setCounts((current) => ({ ...current, documentId: document.id, notes: result.events.filter((event) => event.kind === 'note').length, notesError: false }));
        }).catch(() => {
          if (!controller.signal.aborted && request === notesRequest) setCounts((current) => ({ ...current, documentId: document.id, notes: undefined, notesError: true }));
        });
    };
    const relationshipChanged = (event: Event) => {
      if ((event as CustomEvent<{ pair: number[] }>).detail.pair.includes(document.id)) loadRelated();
    };
    const notesChanged = (event: Event) => {
      if ((event as CustomEvent<{ documentId: number }>).detail.documentId === document.id) loadNotes();
    };
    const retryCounts = (event: Event) => {
      const detail = (event as CustomEvent<{ documentId: number; tab: string }>).detail;
      if (detail.documentId !== document.id) return;
      if (detail.tab === 'related') loadRelated();
      if (detail.tab === 'notes') loadNotes();
    };
    if (hasRelatedTab) loadRelated();
    if (hasNotesTab) loadNotes();
    window.addEventListener('owl-relationship-changed', relationshipChanged);
    window.addEventListener('owl-document-notes-changed', notesChanged);
    window.addEventListener('owl-document-counts-retry', retryCounts);
    return () => {
      controller.abort();
      window.removeEventListener('owl-relationship-changed', relationshipChanged);
      window.removeEventListener('owl-document-notes-changed', notesChanged);
      window.removeEventListener('owl-document-counts-retry', retryCounts);
    };
  }, [document.id, showCounts, hasRelatedTab, hasNotesTab]);
  const currentCounts = counts?.documentId === document.id ? counts : null;
  const openActions = countActions?.filter((action) => !['completed', 'dismissed', 'not_an_action'].includes(action.status?.trim().toLowerCase() || '')).length ?? 0;
  const relatedCount = currentCounts?.related ? new Set([...currentCounts.related, ...(relatedEvidence ?? []).map((item) => item.document_id)]).size : undefined;
  const countedTabs = showCounts ? tabs.map((tab) => {
    const count = tab.key === 'actions' ? countActions?.length : tab.key === 'related' ? relatedCount : tab.key === 'notes' ? currentCounts?.notes : undefined;
    const unavailable = tab.key === 'related' ? currentCounts?.relatedError : tab.key === 'notes' ? currentCounts?.notesError : false;
    const review = tab.key === 'related' && seriesNeedsReview;
    const payment = tab.key === 'actions' ? paymentCount : 0;
    if (!count && !unavailable && !review && !payment) return tab.key === 'actions' ? { ...tab, label: 'Actions', className: '' } : tab;
    const label = tab.key === 'actions' ? 'Actions' : tab.key === 'related' ? 'Related' : 'Notes';
    const description = tab.key === 'actions' ? `${count} ${count === 1 ? 'action' : 'actions'}, ${openActions} open`
      : tab.key === 'related' ? `${count} linked ${count === 1 ? 'document' : 'documents'}`
        : `${count} ${count === 1 ? 'note' : 'notes'}`;
    return {
      ...tab,
      label: <>{label}{count || unavailable ? <span className={`document-workspace-tab-count${tab.key === 'actions' ? openActions ? ' is-open' : ' is-resolved' : ''}`} title={unavailable ? 'Count unavailable; open the tab to retry.' : undefined} aria-hidden="true">{unavailable ? '!' : count}</span> : null}{review ? <span className="document-workspace-tab-count is-open" title="1 series decision to review" aria-hidden="true">1</span> : null}{payment ? <span className="document-workspace-tab-count is-open" title={`${payment} payment ${payment === 1 ? 'review' : 'reviews'}`} aria-hidden="true">{payment} payment</span> : null}</>,
      ariaLabel: `${unavailable ? `${label}, count unavailable` : count ? `${label}, ${description}` : label}${review ? ', 1 series decision to review' : ''}${payment ? `, ${payment} payment ${payment === 1 ? 'review' : 'reviews'}` : ''}`,
      className: '',
    };
  }) : tabs;
  const activeContent = children
    ?? tabs.find((tab) => tab.key === activeTab)?.content
    ?? tabs[0]?.content;
  const sourcePreview = preview ?? (
    previewUrl ? (
      <DocumentPreviewPane
        title={typeof document.title === 'string' ? document.title : `Document #${document.id}`}
        previewUrl={previewUrl}
        onExpand={onExpandPreview}
      />
    ) : undefined
  );

  return (
    <SeriesReviewContext.Provider value={seriesReview}>
    <div className={`document-workspace-document${className ? ` ${className}` : ''}`}>
      <DocumentWorkspaceHeader
        className={headerClassName}
        titleClassName={titleClassName}
        metadataClassName={metadataClassName}
        actionsClassName={actionsClassName}
        context={document.context ?? `Document #${document.id}`}
        title={document.title}
        metadata={[
          { label: 'Date', value: document.date ?? 'Not set' },
          { label: 'Correspondent', value: document.correspondent ?? 'Not set' },
          { label: 'Type', value: document.documentType ?? 'Not set' },
        ]}
        actions={onDeleted ? <>
          {headerActions}
          <Button variant="danger" disabled={deleteBlocked} onClick={() => setDeletingId(document.id)}
            title={deleteBlocked ? 'Save or discard your changes before deleting.' : undefined}>
            Delete
          </Button>
        </> : headerActions}
      />
      {onDeleted && deletingId === document.id ? <DeleteDocumentConfirmation
        documentId={document.id}
        title={typeof document.title === 'string' ? document.title : undefined}
        onCancel={() => setDeletingId(null)}
        onDelete={async () => {
          await endpoints.documents.delete(document.id, 'document_workspace');
          setDeletingId(null);
          void onDeleted();
        }}
      /> : null}
      {showCounts && ((hasRelatedTab && (seriesNeedsReview || seriesReview.status === 'unavailable' || seriesReview.result?.limited)) || paymentItems.length > 0 || paymentReview.error) ? (
        <div className="document-workspace-review-summary">
          <strong>{reviewSummary}</strong>
          {seriesNeedsReview ? <button type="button" className="btn ghost" onClick={() => onTabChange('related')}>Review series suggestion</button> : null}
          <div className="document-workspace-review-details">
          {seriesReview.status === 'unavailable' ? <p role="status">Series suggestions unavailable. <button type="button" className="intake-series-link" onClick={seriesReview.refresh}>Retry</button></p> : null}
          {seriesReview.result?.limited ? <p role="status">The series check was limited; other matches may exist.</p> : null}
          {paymentItems.length || paymentReview.error ? <details><summary>Payment review details</summary>
          {paymentItems.map((item) => <p key={item.actionId ?? 'document'}>
            <button type="button" className="intake-series-link" onClick={() => onReviewPayment?.(item.actionId)}>
              {item.needsReview ? 'Review payment' : 'Open payment status'}: {item.title}
            </button>{' · '}{item.state === 'source_unavailable' ? 'Payment source unavailable' : item.state === 'stale' ? 'Results stale' : item.state.replaceAll('_', ' ')}
          </p>)}
          {paymentReview.error ? <p role="status">Payment review status unavailable. <button type="button" className="intake-series-link" onClick={paymentReview.retry}>Retry</button></p> : null}
          </details> : null}
          </div>
        </div>
      ) : null}
      <DocumentWorkspaceBody
        className={bodyClassName}
        previewClassName={previewClassName}
        panelClassName={panelClassName}
        preview={sourcePreview}
      >
        <DocumentWorkspaceTabs
          tabs={countedTabs}
          active={activeTab}
          onChange={(key) => {
            if (showCounts && ((key === 'related' && currentCounts?.relatedError) || (key === 'notes' && currentCounts?.notesError))) {
              window.dispatchEvent(new CustomEvent('owl-document-counts-retry', { detail: { documentId: document.id, tab: key } }));
            }
            onTabChange(key);
          }}
          className={tabsClassName}
          contentClassName={contentClassName}
          ariaLabel="Document workspace sections"
        >
          {activeContent}
        </DocumentWorkspaceTabs>
      </DocumentWorkspaceBody>
      {footer}
    </div>
    </SeriesReviewContext.Provider>
  );
}
