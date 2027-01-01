import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import * as Popover from '@radix-ui/react-popover';
import { ArrowLeft, ChevronDown, Download, ExternalLink, FileText, FolderOpen, PanelRightClose, PanelRightOpen, X } from 'lucide-react';
import { Link } from 'react-router-dom';
import { endpoints, type DocumentSummaryModel } from '../lib/api';
import DocumentSummary from './DocumentSummary';
import MonarchDeliveryAction from './MonarchDeliveryAction';
import DocumentPreviewPane from './document-workspace/DocumentPreviewPane';
import DocumentPreviewDetails from './document-workspace/DocumentPreviewDetails';
import QuickTriageDialog from './document-workspace/QuickTriageDialog';
import { documentSummaryLabel } from './documentSummaryFormat';
import '../styles/document-preview.css';

interface DocumentViewerModalProps {
  documentId: number;
  title?: string;
  summary?: DocumentSummaryModel;
  paperlessUrl?: string | null;
  onClose: () => void;
  navigation?: ReactNode;
  onSideBySide?: () => void;
  showMonarchDelivery?: boolean;
  preserveContext?: boolean;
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
  navigation,
  onSideBySide,
  showMonarchDelivery = true,
  preserveContext = false,
}: DocumentViewerModalProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const backRef = useRef<HTMLButtonElement>(null);
  const detailsToggleRef = useRef<HTMLButtonElement>(null);
  const navigationFocus = useRef(false);
  const titleId = useId();
  const detailsId = useId();
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [quickDocument, setQuickDocument] = useState<number | null>(null);
  const [detailsVisited, setDetailsVisited] = useState(false);
  const [initialTab, setInitialTab] = useState<'details' | 'related'>('details');
  const [history, setHistory] = useState<{ rootId: number; documents: Array<{ id: number; title: string }> }>({
    rootId: documentId, documents: [],
  });
  const documents = history.rootId === documentId ? history.documents : [];
  const nested = documents.at(-1);
  const currentId = nested?.id ?? documentId;
  const currentTitle = nested?.title ?? title;
  const currentSummary = nested ? undefined : summary;
  const currentPaperlessUrl = nested ? undefined : paperlessUrl;
  const previewSrc = `${endpoints.documents.previewUrl(currentId)}#page=1&view=FitH`;
  const downloadUrl = endpoints.documents.downloadUrl(currentId);
  const [openOptions, setOpenOptions] = useState(false);
  const [paperlessLookup, setPaperlessLookup] = useState<{
    documentId: number;
    url: string | null;
    failed: boolean;
  } | null>(null);
  const resolvedPaperlessUrl = currentPaperlessUrl || (paperlessLookup?.documentId === currentId ? paperlessLookup.url : null);

  useEffect(() => {
    setHistory({ rootId: documentId, documents: [] });
    setInitialTab('details');
  }, [documentId]);

  useEffect(() => {
    if (!navigationFocus.current) return;
    navigationFocus.current = false;
    if (nested) backRef.current?.focus();
    else detailsToggleRef.current?.focus();
  }, [currentId, nested]);

  useEffect(() => {
    if (currentPaperlessUrl) return;
    let cancelled = false;
    endpoints.documents.metadata(currentId)
      .then(
        (metadata) => {
          if (!cancelled) setPaperlessLookup({ documentId: currentId, url: metadata.paperless_url ?? null, failed: false });
        },
        () => {
          if (!cancelled) setPaperlessLookup({ documentId: currentId, url: null, failed: true });
        },
      );
    return () => { cancelled = true; };
  }, [currentId, currentPaperlessUrl]);

  useEffect(() => {
    const dialog = dialogRef.current;
    const trigger = document.activeElement;
    if (dialog && typeof dialog.showModal === 'function') dialog.showModal();
    else if (dialog) dialog.open = true;
    closeRef.current?.focus();
    const prev = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      if (dialog?.open && typeof dialog.close === 'function') dialog.close();
      document.body.style.overflow = prev;
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus();
    };
  }, []);

  const handleOverlayClick = (e: React.MouseEvent<HTMLDialogElement>) => {
    if (e.target === e.currentTarget) {
      e.stopPropagation();
      onClose();
    }
  };

  const previewRelated = (document: { id: number; title: string }) => {
    setOpenOptions(false);
    setInitialTab('details');
    navigationFocus.current = true;
    setHistory({ rootId: documentId, documents: [...documents, document] });
  };
  const goBack = () => {
    setOpenOptions(false);
    setInitialTab('related');
    navigationFocus.current = true;
    setHistory({ rootId: documentId, documents: documents.slice(0, -1) });
  };

  return (
    <dialog ref={dialogRef} className="doc-viewer-overlay" aria-labelledby={titleId}
      onClick={handleOverlayClick} onCancel={(event) => {
        event.preventDefault();
        if (openOptions) setOpenOptions(false);
        else onClose();
      }}>
      <div className={`doc-viewer-container${detailsOpen ? ' with-details' : ''}`}>
        <div className="doc-viewer-header">
          {nested ? <button ref={backRef} type="button" className="doc-viewer-back" onClick={goBack} aria-label="Back to previous document">
            <ArrowLeft size={16} aria-hidden="true" /> Back
          </button> : null}
          <div id={titleId} className="doc-viewer-title">
            {currentSummary ? <DocumentSummary summary={currentSummary} /> : currentTitle ?? `Document #${currentId}`}
          </div>
          <div className="doc-viewer-header-actions">
            <button type="button" onClick={() => setQuickDocument(currentId)}>Quick triage</button>
            <button ref={detailsToggleRef} type="button" aria-expanded={detailsOpen} aria-controls={detailsId} onClick={() => {
              setDetailsVisited(true);
              setDetailsOpen((value) => !value);
            }}>
              {detailsOpen ? <PanelRightClose size={15} aria-hidden="true" /> : <PanelRightOpen size={15} aria-hidden="true" />}
              {detailsOpen ? 'Hide details' : 'Show details'}
            </button>
            {showMonarchDelivery ? <MonarchDeliveryAction documentId={currentId} /> : null}
            <span className="doc-viewer-open-group">
              <Link className="doc-viewer-open-primary" to={`/document-views/${currentId}`}
                target={preserveContext ? '_blank' : undefined} rel={preserveContext ? 'noopener noreferrer' : undefined}>
                <FolderOpen size={15} aria-hidden="true" /> {preserveContext ? 'Open in OWL in new tab' : 'Open in OWL'}
              </Link>
              <Popover.Root open={openOptions} onOpenChange={setOpenOptions}>
                <Popover.Trigger asChild>
                  <button type="button" className="doc-viewer-open-toggle" aria-label="More OWL open options">
                    <ChevronDown size={15} aria-hidden="true" />
                  </button>
                </Popover.Trigger>
                <Popover.Portal container={dialogRef.current}>
                  <Popover.Content className="doc-viewer-open-menu" sideOffset={5} align="end" aria-label="OWL open options">
                    <Popover.Close asChild>
                      <Link to={`/document-views/${currentId}`} target={preserveContext ? undefined : '_blank'}
                        rel={preserveContext ? undefined : 'noopener noreferrer'}>
                        <ExternalLink size={15} aria-hidden="true" /> {preserveContext ? 'Open in OWL here (leaves this page)' : 'Open in OWL in new tab'}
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
            ) : paperlessLookup?.documentId === currentId ? (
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
          <button ref={closeRef} type="button" className="doc-viewer-close-btn" onClick={onClose} aria-label="Close document preview" title="Close (Esc)">
            <X size={18} aria-hidden="true" />
          </button>
        </div>
        {!nested && (navigation || onSideBySide) ? (
          <div className="doc-viewer-header-actions doc-viewer-browse-controls">
            {navigation}
            {onSideBySide ? <button type="button" onClick={onSideBySide}>View side by side</button> : null}
          </div>
        ) : null}
        <div className="doc-viewer-body">
          <div className="doc-viewer-preview">
            <DocumentPreviewPane
              previewUrl={previewSrc}
              title={currentSummary ? documentSummaryLabel(currentSummary) : currentTitle ?? 'Document preview'}
              iframeTitle={currentSummary ? documentSummaryLabel(currentSummary) : currentTitle ?? 'Document preview'}
              paperlessUrl={resolvedPaperlessUrl}
            />
          </div>
          <aside id={detailsId} className="doc-viewer-details" aria-label="Document details" hidden={!detailsOpen}>
            {detailsVisited ? <DocumentPreviewDetails key={currentId} documentId={currentId} initialTab={initialTab} onPreview={previewRelated} /> : null}
          </aside>
        </div>
      </div>
      {quickDocument !== null ? <QuickTriageDialog documentId={quickDocument} onClose={() => setQuickDocument(null)} /> : null}
    </dialog>
  );
}
