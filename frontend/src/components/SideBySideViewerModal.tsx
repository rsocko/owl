import { useCallback, useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import '../styles/document-preview.css';
import DocumentPreviewPane from './document-workspace/DocumentPreviewPane';
import QuickTriageDialog from './document-workspace/QuickTriageDialog';

export interface DocumentPane {
  documentId: number;
  title?: string;
  paperlessUrl?: string | null;
}

export interface SideBySideViewerModalProps {
  /** Modal heading — defaults to "Compare Documents" */
  heading?: string;
  left: DocumentPane;
  right: DocumentPane;
  onClose: () => void;
}

/**
 * Full-screen modal with two PDF previews side-by-side, each independently scrollable.
 * Generic and reusable for any two-document comparison workflow
 * (e.g. EOB ↔ Bill, Receipt ↔ Order, Statement ↔ Invoice).
 */
export default function SideBySideViewerModal({
  heading = 'Compare Documents',
  left,
  right,
  onClose,
}: SideBySideViewerModalProps) {
  const [quickDocument, setQuickDocument] = useState<number | null>(null);
  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape' && quickDocument === null) {
        e.stopPropagation();
        onClose();
      }
    },
    [onClose, quickDocument],
  );

  useEffect(() => {
    document.addEventListener('keydown', handleKeyDown, true);
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      document.body.style.overflow = prev;
    };
  }, [handleKeyDown]);

  const handleOverlayClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (e.target === e.currentTarget) {
      e.stopPropagation();
      onClose();
    }
  };

  return (
    <div className="doc-viewer-overlay" onClick={handleOverlayClick}>
      <div className="doc-sbs-container">
        <div className="doc-sbs-header">
          <div className="doc-viewer-title">{heading}</div>
          <button className="doc-viewer-close-btn" onClick={onClose} title="Close (Esc)">
            ✕
          </button>
        </div>
        <div className="doc-sbs-body">
          <PdfPane {...left} onQuickTriage={setQuickDocument} />
          <div className="doc-sbs-divider" />
          <PdfPane {...right} onQuickTriage={setQuickDocument} />
        </div>
        {quickDocument !== null ? <QuickTriageDialog documentId={quickDocument} onClose={() => setQuickDocument(null)} /> : null}
      </div>
    </div>
  );
}

function PdfPane({ documentId, title, paperlessUrl, onQuickTriage }: DocumentPane & { onQuickTriage: (id: number) => void }) {
  const previewSrc = endpoints.documents.previewUrl(documentId);
  const downloadUrl = endpoints.documents.downloadUrl(documentId);

  return (
    <div className="doc-sbs-pane">
      <div className="doc-sbs-pane-header">
        <span className="doc-sbs-pane-title">{title ?? `Document #${documentId}`}</span>
        <div className="doc-sbs-pane-actions">
          <button type="button" onClick={() => onQuickTriage(documentId)} aria-label={`Quick triage ${title ?? `document ${documentId}`}`}>Quick triage</button>
          {paperlessUrl && (
            <a href={paperlessUrl} target="_blank" rel="noreferrer" title="View in Paperless">
              📄
            </a>
          )}
          <a href={downloadUrl} download title="Download">
            ⬇
          </a>
          <a href={previewSrc} target="_blank" rel="noreferrer" title="Open in new tab">
            ↗
          </a>
        </div>
      </div>
      <div className="doc-sbs-pane-preview">
        <DocumentPreviewPane
          title={title ?? `document #${documentId}`}
          iframeTitle={title ?? 'Document preview'}
          previewUrl={previewSrc}
          paperlessUrl={paperlessUrl}
        />
      </div>
    </div>
  );
}
