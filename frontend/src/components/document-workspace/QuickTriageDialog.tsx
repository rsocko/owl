import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Button, SkeletonLoader } from '../ui';
import '../../styles/document-preview.css';

const BrowseDocument = lazy(() => import('../../pages/BrowseDocumentDetail')
  .then((module) => ({ default: module.BrowseDocument })));

export default function QuickTriageDialog({ documentId, onClose }: {
  documentId: number;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [dirty, setDirty] = useState(false);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    if (element && typeof element.showModal === 'function') element.showModal();
    else if (element) element.open = true;
    return () => {
      if (element?.open && typeof element.close === 'function') element.close();
      if (previous instanceof HTMLElement && previous.isConnected) previous.focus();
    };
  }, []);
  return createPortal(<dialog ref={dialog} className="doc-viewer-overlay" aria-label="Quick triage"
    onCancel={(event) => {
      event.preventDefault();
      event.stopPropagation();
      if (!dirty) onClose();
    }}>
    <div className="doc-viewer-container">
      <div className="doc-viewer-header">
        <strong>Quick triage</strong>
        <Button disabled={dirty} onClick={onClose}>Return to document</Button>
        {dirty ? <span role="status">Save or resolve pending changes before returning.</span> : null}
      </div>
      <div className="doc-viewer-body">
        <Suspense fallback={<SkeletonLoader variant="detail-panel" />}>
          <BrowseDocument key={documentId} documentId={documentId} embedded initialTab="quick" onDirtyChange={setDirty} />
        </Suspense>
      </div>
    </div>
  </dialog>, document.body);
}
