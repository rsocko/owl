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
import DocumentPreviewPane from './DocumentPreviewPane';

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
  showCounts = false,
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
  showCounts?: boolean;
}) {
  const [counts, setCounts] = useState<{ documentId: number; related?: number[]; notes?: number; relatedError?: boolean; notesError?: boolean } | null>(null);
  const hasRelatedTab = tabs.some((tab) => tab.key === 'related');
  const hasNotesTab = tabs.some((tab) => tab.key === 'notes');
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
    if (!count && !unavailable) return tab.key === 'actions' ? { ...tab, label: 'Actions', className: '' } : tab;
    const label = tab.key === 'actions' ? 'Actions' : tab.key === 'related' ? 'Related' : 'Notes';
    const description = tab.key === 'actions' ? `${count} ${count === 1 ? 'action' : 'actions'}, ${openActions} open`
      : tab.key === 'related' ? `${count} linked ${count === 1 ? 'document' : 'documents'}`
        : `${count} ${count === 1 ? 'note' : 'notes'}`;
    return {
      ...tab,
      label: <>{label}{count || unavailable ? <span className={`document-workspace-tab-count${tab.key === 'actions' ? openActions ? ' is-open' : ' is-resolved' : ''}`} title={unavailable ? 'Count unavailable; open the tab to retry.' : undefined} aria-hidden="true">{unavailable ? '!' : count}</span> : null}</>,
      ariaLabel: unavailable ? `${label}, count unavailable` : `${label}, ${description}`,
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
        actions={headerActions}
      />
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
  );
}
