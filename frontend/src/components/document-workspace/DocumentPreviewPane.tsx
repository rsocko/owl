import { AlertTriangle, ExternalLink, Maximize2 } from 'lucide-react';
import { useEffect, useState, type ReactNode } from 'react';
import LoadingSkeleton from '../LoadingSkeleton';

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
}: {
  title: string;
  previewUrl: string;
  onExpand?: () => void;
  paperlessUrl?: string | null;
  recovery?: ReactNode;
  onAvailabilityChange?: (availability: PreviewAvailability) => void;
  iframeTitle?: string;
}) {
  const [attempt, setAttempt] = useState(0);
  const [state, setState] = useState<PreviewState>({ url: previewUrl, availability: 'loading' });
  const current = state.url === previewUrl ? state : { url: previewUrl, availability: 'loading' as const };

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

  if (current.availability === 'loading') {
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
          <button type="button" className="btn" onClick={() => setAttempt((value) => value + 1)}>Retry preview</button>
          {paperlessUrl ? <a className="btn ghost" href={paperlessUrl} target="_blank" rel="noopener noreferrer">Check in Paperless</a> : null}
        </div>
        {current.availability === 'source_unavailable' ? recovery : null}
      </div>
    );
  }
  const fragmentParams = new URLSearchParams(previewUrl.split('#')[1] || '');
  if (!fragmentParams.has('zoom') && !fragmentParams.has('view')) fragmentParams.set('view', 'FitH');
  const fragment = `#${fragmentParams.toString()}`;
  return (
    <>
      <iframe title={iframeTitle ?? `Preview of ${title}`} src={`${current.blobUrl}${fragment}`} />
      <div className="document-workspace-preview-tools">
        {onExpand ? (
          <button type="button" onClick={onExpand}>
            <Maximize2 size={15} /> Expand
          </button>
        ) : null}
        <a href={`${previewUrl.split('#')[0]}${fragment}`} target="_blank" rel="noopener noreferrer">
          <ExternalLink size={15} /> Open preview
        </a>
      </div>
    </>
  );
}
