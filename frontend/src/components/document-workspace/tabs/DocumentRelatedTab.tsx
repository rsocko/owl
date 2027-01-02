import { Eye } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { endpoints, type DocumentSummaryModel } from '../../../lib/api';
import DocumentViewerModal from '../../DocumentViewerModal';
import { EmptyState } from '../../ui';
import CurrentDocumentAmount from '../../CurrentDocumentAmount';

export interface RelatedDocument {
  document_id: number;
  action_id?: number;
  action_title?: string;
  role?: string | null;
  title?: string | null;
  correspondent?: string | null;
  source?: string | null;
  payment_evidence_id?: string | null;
  payment_evidence_state?: 'active' | 'proposed' | 'rejected' | 'removed' | 'replaced' | null;
  payment_evidence_manual_precedence?: boolean;
  payment_evidence_case_id?: string | null;
  payment_evidence_case_revision?: number | null;
  amount?: number | string | null;
  document_date?: string | null;
  document_type?: string | null;
  thumbnail_url?: string | null;
  preview_url?: string | null;
  document_summary?: DocumentSummaryModel;
}

export default function DocumentRelatedTab({
  documents,
  refreshKey,
  emptyDescription = 'No other documents are linked to this action.',
  children,
}: {
  documents?: RelatedDocument[];
  refreshKey?: number | string;
  emptyDescription?: string;
  children?: ReactNode;
}) {
  const [preview, setPreview] = useState<RelatedDocument | null>(null);

  if (children) {
    return <div className="document-workspace-related-tab">{children}</div>;
  }

  const relatedDocuments = documents ?? [];
  return (
    <div className="workspace-related document-workspace-related-tab">
      <div className="workspace-panel-heading">
        <div>
          <h3>Other documents for this action</h3>
          <p>These documents are linked to the same obligation as this action.</p>
        </div>
      </div>
      {relatedDocuments.length ? relatedDocuments.map((document) => {
        const summary = document.document_summary;
        return (
          <button
            type="button"
            key={document.document_id}
            onClick={() => setPreview(document)}
          >
            <img
              src={document.thumbnail_url || endpoints.documents.thumbnailUrl(document.document_id)}
              alt=""
            />
            <span>
              <strong>{summary?.title || document.title || `Document #${document.document_id}`}</strong>
              <small>
                {[document.role, summary?.correspondent || document.correspondent || 'Unknown correspondent']
                  .filter(Boolean)
                  .join(' · ')}
              </small>
              <small><CurrentDocumentAmount documentId={document.document_id} refreshKey={refreshKey} /></small>
            </span>
            <span className="workspace-related-preview"><Eye size={16} aria-hidden="true" /> View</span>
          </button>
        );
      }) : <EmptyState title="No other documents" desc={emptyDescription} />}
      {preview ? (
        <DocumentViewerModal
          documentId={preview.document_id}
          title={preview.document_summary?.title || preview.title || `Document #${preview.document_id}`}
          summary={preview.document_summary}
          onClose={() => setPreview(null)}
        />
      ) : null}
    </div>
  );
}
