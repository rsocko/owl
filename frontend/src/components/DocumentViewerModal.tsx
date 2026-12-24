import { useCallback, useEffect, useState } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { ChevronDown, Download, ExternalLink, FileText, FolderOpen, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { endpoints, type DocumentSummaryModel } from '../lib/api';
import DocumentSummary from './DocumentSummary';
import MonarchDeliveryAction from './MonarchDeliveryAction';
import DocumentPreviewPane from './document-workspace/DocumentPreviewPane';
import { documentSummaryLabel } from './documentSummaryFormat';
import '../styles/document-preview.css';

interface DocumentViewerModalProps {
  documentId: number;
  title?: string;
  summary?: DocumentSummaryModel;
  paperlessUrl?: string | null;
  onClose: () => void;
}

/**
 * Full-screen modal overlay with embedded PDF preview.
 * Falls back to a "View in new tab" link if the iframe fails.
 */
export default function DocumentViewerModal({
  documentId,
  title,
  summary,
  paperlessUrl,
  onClose,
}: DocumentViewerModalProps) {
  const previewSrc = `${endpoints.documents.previewUrl(documentId)}#page=1&zoom=page-width`;
  const downloadUrl = endpoints.documents.downloadUrl(documentId);
  const [openOptions, setOpenOptions] = useState(false);
  const [paperlessLookup, setPaperlessLookup] = useState<{
    documentId: number;
    url: string | null;
    failed: boolean;
  } | null>(null);
  const resolvedPaperlessUrl = paperlessUrl || (paperlessLookup?.documentId === documentId ? paperlessLookup.url : null);

  useEffect(() => {
    if (paperlessUrl) return;
    let cancelled = false;
    endpoints.documents.metadata(documentId)
      .then(
        (metadata) => {
          if (!cancelled) setPaperlessLookup({ documentId, url: metadata.paperless_url ?? null, failed: false });
        },
        () => {
          if (!cancelled) setPaperlessLookup({ documentId, url: null, failed: true });
        },
      );
    return () => { cancelled = true; };
  }, [documentId, paperlessUrl]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        if (openOptions) {
          e.preventDefault();
          setOpenOptions(false);
        } else {
          onClose();
        }
      }
    },
    [onClose, openOptions],
  );

  useEffect(() => {
    document.addEventListener('keydown', handleKeyDown, true);
    // Prevent background scrolling while modal is open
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
      <div className="doc-viewer-container">
        <div className="doc-viewer-header">
          <div className="doc-viewer-title">
            {summary ? <DocumentSummary summary={summary} /> : title ?? `Document #${documentId}`}
          </div>
          <div className="doc-viewer-header-actions">
            <MonarchDeliveryAction documentId={documentId} />
            <span className="doc-viewer-open-group">
              <Link className="doc-viewer-open-primary" to={`/document-views/${documentId}`}>
                <FolderOpen size={15} aria-hidden="true" /> Open in OWL
              </Link>
              <Popover.Root open={openOptions} onOpenChange={setOpenOptions}>
                <Popover.Trigger asChild>
                  <button type="button" className="doc-viewer-open-toggle" aria-label="More OWL open options">
                    <ChevronDown size={15} aria-hidden="true" />
                  </button>
                </Popover.Trigger>
                <Popover.Portal>
                  <Popover.Content className="doc-viewer-open-menu" sideOffset={5} align="end" aria-label="OWL open options">
                    <Popover.Close asChild>
                      <Link to={`/document-views/${documentId}`} target="_blank" rel="noopener noreferrer">
                        <ExternalLink size={15} aria-hidden="true" /> Open in OWL in new tab
                      </Link>
                    </Popover.Close>
                  </Popover.Content>
                </Popover.Portal>
              </Popover.Root>
            </span>
            {resolvedPaperlessUrl ? (
              <a className="doc-viewer-paperless" href={resolvedPaperlessUrl} target="_blank" rel="noopener noreferrer">
                <ExternalLink size={15} aria-hidden="true" /> Open in Paperless
              </a>
            ) : paperlessLookup?.documentId === documentId ? (
              <span className="doc-viewer-link-status" role="status">
                {paperlessLookup.failed ? 'Could not load Paperless link' : 'Paperless link unavailable'}
              </span>
            ) : null}
            <a href={downloadUrl} download>
              <Download size={15} aria-hidden="true" /> Download
            </a>
            <a href={previewSrc} target="_blank" rel="noreferrer">
              <FileText size={15} aria-hidden="true" /> PDF in new tab
            </a>
          </div>
          <button className="doc-viewer-close-btn" onClick={onClose} title="Close (Esc)">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        <div className="doc-viewer-preview">
          <DocumentPreviewPane
            previewUrl={previewSrc}
            title={summary ? documentSummaryLabel(summary) : title ?? 'Document preview'}
            iframeTitle={summary ? documentSummaryLabel(summary) : title ?? 'Document preview'}
            paperlessUrl={resolvedPaperlessUrl}
          />
        </div>
      </div>
    </div>
  );
}
