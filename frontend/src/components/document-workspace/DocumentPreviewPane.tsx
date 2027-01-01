import { AlertTriangle, ExternalLink, Maximize2 } from 'lucide-react';
import { lazy, Suspense, useEffect, useState, type ReactNode } from 'react';
import { endpoints } from '../../lib/api';
import LoadingSkeleton from '../LoadingSkeleton';
import { useViewerSettings, type PdfViewer } from './ViewerSettings';
import type { PdfScrollSync } from './pdfScrollSync';

// Loaded only when the OWL viewer is chosen, so browser-viewer users never download PDF.js.
const PdfJsRenderer = lazy(() => import('./PdfJsRenderer').catch(() => ({
  default: FailedRenderer as typeof import('./PdfJsRenderer').default,
})));

function FailedRenderer({ onError }: { onError: () => void }) {
  useEffect(onError, [onError]);
  return <></>;
}

export type PreviewAvailability = 'loading' | 'available' | 'source_unavailable' | 'preview_unavailable';

interface PreviewState {
  url: string;
  blobUrl?: string;
  availability: PreviewAvailability;
  message?: string;
}

export default function DocumentPreviewPane({
  title,
  previewUrl,
  onExpand,
  paperlessUrl,
  recovery,
  onAvailabilityChange,
  iframeTitle,
  requireOwlViewer,
  scrollSync,
  onSyncUnavailable,
}: {
  title: string;
  previewUrl: string;
  onExpand?: () => void;
  paperlessUrl?: string | null;
  recovery?: ReactNode;
  onAvailabilityChange?: (availability: PreviewAvailability) => void;
  iframeTitle?: string;
  requireOwlViewer?: boolean;
  scrollSync?: PdfScrollSync;
  onSyncUnavailable?: () => void;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PreviewState>({ url: previewUrl, availability: 'loading' });
  const current = state.url === previewUrl ? state : { url: previewUrl, availability: 'loading' as const };
  const { defaultViewer } = useViewerSettings();
  const [override, setOverride] = useState<PdfViewer | null>(null);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const viewer = requireOwlViewer ? 'owl' : override ?? defaultViewer;
  const failed = failedUrl === previewUrl;
  const useOwlViewer = viewer === 'owl' && !failed;

  useEffect(() => {
    if (requireOwlViewer) {
      setFailedUrl(null);
      setOverride('owl');
    }
  }, [requireOwlViewer]);

  useEffect(() => {
    const controller = new AbortController();
    let blobUrl: string | undefined;
    const load = async () => {
      setState({ url: previewUrl, availability: 'loading' });
      try {
        const response = await fetch(previewUrl.split('#')[0], { signal: controller.signal });
        if (!response.ok) {
          const payload = await response.json().catch(() => null) as {
            error?: { code?: string; message?: string };
          } | null;
          if (!controller.signal.aborted) {
            setState({
              url: previewUrl,
              availability: payload?.error?.code === 'paperless_document_unavailable'
                ? 'source_unavailable' : 'preview_unavailable',
              message: payload?.error?.message || 'The preview could not be loaded. Try again or check in Paperless.',
            });
          }
          return;
        }
        const contentType = response.headers.get('content-type') || '';
        if (!contentType.toLowerCase().includes('application/pdf')) {
          throw new Error('Paperless did not return a PDF preview. Check the document in Paperless.');
        }
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        blobUrl = URL.createObjectURL(blob);
        setState({ url: previewUrl, blobUrl, availability: 'available' });
      } catch (error) {
        if (!controller.signal.aborted) {
          setState({
            url: previewUrl,
            availability: 'preview_unavailable',
            message: error instanceof Error ? error.message : 'The preview could not be loaded. Try again.',
          });
        }
      }
    };
    void load();
    return () => {
      controller.abort();
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [previewUrl, attempt]);

  useEffect(() => {
    onAvailabilityChange?.(current.availability);
  }, [current.availability, onAvailabilityChange]);

  if (current.availability === 'loading' || (current.availability === 'available' && viewer === null)) {
    return <div className="document-preview-recovery" aria-busy="true"><LoadingSkeleton label="Loading document preview..." variant="preview" /></div>;
  }
  if (current.availability !== 'available') {
    return (
      <div className="document-preview-recovery">
        <div role="status">
          <AlertTriangle size={24} aria-hidden="true" />
          <h2>{current.availability === 'source_unavailable' ? 'Source document unavailable' : 'Preview unavailable'}</h2>
          <p>{current.message}</p>
        </div>
        <div className="document-recovery-buttons">
          <button type="button" className="btn" title="Try loading the preview again" onClick={() => setAttempt((value) => value + 1)}>Retry preview</button>
          {paperlessUrl ? <a className="btn ghost" title="Open this document in Paperless in a new tab" href={paperlessUrl} target="_blank" rel="noopener noreferrer">Check in Paperless</a> : null}
        </div>
        {current.availability === 'source_unavailable' ? recovery : null}
      </div>
    );
  }
  const fragmentParams = new URLSearchParams(previewUrl.split('#')[1] || '');
  if (!fragmentParams.has('zoom') && !fragmentParams.has('view')) fragmentParams.set('view', 'FitH');
  const fragment = `#${fragmentParams.toString()}`;
  const label = iframeTitle ?? `Preview of ${title}`;
  const sourceUrl = previewUrl.split('#')[0];
  const documentId = sourceUrl.match(/\/documents\/(\d+)\/preview/)?.[1];
  const switchViewer = () => {
    setFailedUrl(null);
    setOverride(useOwlViewer ? 'browser' : 'owl');
    if (requireOwlViewer && useOwlViewer) onSyncUnavailable?.();
  };
  const frame = <iframe title={label} src={`${current.blobUrl}${fragment}`} />;
  return (
    <>
      {useOwlViewer ? (
        <Suspense fallback={<div className="document-preview-recovery" aria-busy="true"><LoadingSkeleton label="Loading OWL viewer..." variant="preview" /></div>}>
          <PdfJsRenderer
            key={current.blobUrl}
            url={current.blobUrl!}
            fragment={fragment}
            label={label}
            downloadUrl={documentId ? endpoints.documents.downloadUrl(documentId) : undefined}
            printUrl={`${sourceUrl}${fragment}`}
            scrollSync={scrollSync}
            onError={() => {
              setFailedUrl(previewUrl);
              if (requireOwlViewer) onSyncUnavailable?.();
            }}
          />
        </Suspense>
      ) : frame}
      <div className="document-workspace-preview-tools">
        {viewer === 'owl' && failed ? (
          <span role="status">OWL viewer could not open this file. Showing the browser viewer.</span>
        ) : null}
        <button type="button" onClick={switchViewer}
          title={useOwlViewer ? "Show this preview in your browser's PDF viewer" : "Show this preview in OWL's PDF viewer"}>
          {useOwlViewer ? 'Use browser viewer' : failed ? 'Retry OWL viewer' : 'Use OWL viewer'}
        </button>
        {onExpand ? (
          <button type="button" title="Expand the preview" onClick={onExpand}>
            <Maximize2 size={15} /> Expand
          </button>
        ) : null}
        <a href={`${previewUrl.split('#')[0]}${fragment}`} title="Open the preview in a new tab" target="_blank" rel="noopener noreferrer">
          <ExternalLink size={15} /> Open preview
        </a>
      </div>
    </>
  );
}
