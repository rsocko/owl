import { ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Download, Hand, MoveHorizontal, Printer, RotateCw, Scan, Search, X, ZoomIn, ZoomOut } from 'lucide-react';
import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent, type PointerEvent } from 'react';
// The legacy build supports older browsers. The viewer module reads the core from a global, so import the core first.
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { EventBus, LinkTarget, PDFFindController, PDFLinkService, PDFViewer } from 'pdfjs-dist/legacy/web/pdf_viewer.mjs';
import workerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import 'pdfjs-dist/legacy/web/pdf_viewer.css';
import '../../styles/pdf-js-viewer.css';
import { attachZoomGestures } from './pdfZoomGestures';
import { movePdfToPosition, readPdfScrollPosition, type PdfScrollHandle, type PdfScrollSync } from './pdfScrollSync';

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

// Copied into the build by the pdfjsAssets plugin in vite.config.ts.
const ASSETS = '/assets/pdfjs/';

const ZOOM_PRESETS = [
  { value: 'page-width', label: 'Fit width' },
  { value: 'page-fit', label: 'Fit page' },
  { value: '1', label: '100%' },
  { value: '1.5', label: '150%' },
  { value: '2', label: '200%' },
];

function initialScale(params: URLSearchParams) {
  const zoom = Number(params.get('zoom')?.split(',')[0]);
  if (zoom > 0) return String(zoom / 100);
  return params.get('view') === 'Fit' ? 'page-fit' : 'page-width';
}

interface PasswordRequest {
  submit: (password: string) => void;
  incorrect: boolean;
}

export default function PdfJsRenderer({
  url,
  fragment,
  label,
  downloadUrl,
  printUrl,
  onError,
  scrollSync,
}: {
  url: string;
  fragment: string;
  label: string;
  downloadUrl?: string;
  printUrl: string;
  onError: () => void;
  scrollSync?: PdfScrollSync;
}) {
  const containerRef = useRef<HTMLDivElement>(null);
  const pagesRef = useRef<HTMLDivElement>(null);
  const viewerRef = useRef<PDFViewer | null>(null);
  const eventBusRef = useRef<EventBus | null>(null);
  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;
  const scrollSyncRef = useRef(scrollSync);
  scrollSyncRef.current = scrollSync;
  const scrollHandleRef = useRef<PdfScrollHandle | null>(null);
  const [page, setPage] = useState(1);
  const [pageInput, setPageInput] = useState('1');
  const [pageCount, setPageCount] = useState(0);
  const [scale, setScale] = useState({ value: 'page-width', percent: 100 });
  const [query, setQuery] = useState('');
  const [findOpen, setFindOpen] = useState(false);
  const findInputRef = useRef<HTMLInputElement>(null);
  const [matches, setMatches] = useState<{ current: number; total: number } | null>(null);
  const [password, setPassword] = useState<PasswordRequest | null>(null);
  const passwordId = useId();
  const [handTool, setHandTool] = useState(false);
  const [dragging, setDragging] = useState(false);
  const dragRef = useRef<{ pointerId: number; x: number; y: number; left: number; top: number } | null>(null);

  const endDrag = () => {
    const drag = dragRef.current;
    dragRef.current = null;
    setDragging(false);
    const container = containerRef.current;
    if (drag && container?.hasPointerCapture(drag.pointerId)) container.releasePointerCapture(drag.pointerId);
  };

  useEffect(() => {
    window.addEventListener('blur', endDrag);
    return () => window.removeEventListener('blur', endDrag);
  }, []);

  useEffect(() => {
    if (!handTool) endDrag();
  }, [handTool]);

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!handTool || event.pointerType !== 'mouse' || event.button !== 0 || dragRef.current) return;
    const target = event.target as Element;
    if (target.closest('a, button, input, select, textarea, [contenteditable]:not([contenteditable="false"])')) return;
    const container = event.currentTarget;
    const rect = container.getBoundingClientRect();
    if (event.clientX >= rect.left + container.clientWidth || event.clientY >= rect.top + container.clientHeight) return;
    event.preventDefault();
    container.focus({ preventScroll: true });
    dragRef.current = { pointerId: event.pointerId, x: event.clientX, y: event.clientY, left: container.scrollLeft, top: container.scrollTop };
    container.setPointerCapture(event.pointerId);
    setDragging(true);
  };

  const moveDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag || drag.pointerId !== event.pointerId) return;
    event.currentTarget.scrollLeft = drag.left - (event.clientX - drag.x);
    event.currentTarget.scrollTop = drag.top - (event.clientY - drag.y);
  };
  const finishDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (dragRef.current?.pointerId === event.pointerId) endDrag();
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container || !scrollSync) return;
    let expectedScroll: number | null = null;
    const handle = {
      read: () => readPdfScrollPosition(container),
      move: (position: Parameters<typeof movePdfToPosition>[1]) => {
        expectedScroll = movePdfToPosition(container, position);
      },
    };
    scrollHandleRef.current = handle;
    if (viewerRef.current?.pagesCount && handle.read()) scrollSync.register(handle);
    const onScroll = () => {
      if (expectedScroll !== null && Math.abs(container.scrollTop - expectedScroll) < 1) {
        expectedScroll = null;
        return;
      }
      expectedScroll = null;
      const position = handle.read();
      if (position) scrollSyncRef.current?.onScroll(position);
    };
    container.addEventListener('scroll', onScroll);
    return () => {
      container.removeEventListener('scroll', onScroll);
      scrollHandleRef.current = null;
      scrollSync.register(null);
    };
  }, [scrollSync]);

  useEffect(() => {
    const container = containerRef.current;
    const pages = pagesRef.current;
    if (!container || !pages) return;
    let disposed = false;
    let loadingTask: ReturnType<typeof pdfjs.getDocument> | undefined;
    let resizeObserver: ResizeObserver | undefined;
    const listeners = new AbortController();
    const fail = (error: unknown) => {
      if (disposed) return;
      console.warn('PDF.js could not display the document', error);
      onErrorRef.current();
    };
    setPage(1);
    setPageInput('1');
    setPageCount(0);
    setQuery('');
    setFindOpen(false);
    setMatches(null);
    setPassword(null);

    try {
      const eventBus = new EventBus();
      const linkService = new PDFLinkService({
        eventBus,
        externalLinkTarget: LinkTarget.BLANK,
        externalLinkRel: 'noopener noreferrer nofollow',
      });
      const findController = new PDFFindController({ eventBus, linkService });
      // No scripting manager is supplied, so JavaScript embedded in a PDF never runs.
      const options = {
        container,
        viewer: pages,
        eventBus,
        linkService,
        findController,
        annotationMode: pdfjs.AnnotationMode.ENABLE,
        annotationEditorMode: pdfjs.AnnotationEditorType.DISABLE,
        // Removes the viewer's own listeners on cleanup; missing from the published types.
        abortSignal: listeners.signal,
      };
      const viewer = new PDFViewer(options);
      linkService.setViewer(viewer);
      viewerRef.current = viewer;
      eventBusRef.current = eventBus;
      attachZoomGestures(container, viewer, listeners.signal);

      const params = new URLSearchParams(fragment.replace(/^#/, ''));
      eventBus.on('pagesinit', () => {
        viewer.currentScaleValue = initialScale(params);
        const target = Number(params.get('page'));
        if (target > 1) viewer.currentPageNumber = Math.min(target, viewer.pagesCount);
        setPageCount(viewer.pagesCount);
        if (scrollHandleRef.current) scrollSyncRef.current?.register(scrollHandleRef.current);
      });
      eventBus.on('pagechanging', ({ pageNumber }: { pageNumber: number }) => {
        setPage(pageNumber);
        setPageInput(String(pageNumber));
      });
      eventBus.on('scalechanging', ({ scale: next, presetValue }: { scale: number; presetValue?: string }) => {
        setScale({ value: presetValue ?? String(next), percent: Math.round(next * 100) });
      });
      const updateMatches = ({ matchesCount }: { matchesCount: { current: number; total: number } }) => {
        setMatches(matchesCount);
      };
      eventBus.on('updatefindmatchescount', updateMatches);
      eventBus.on('updatefindcontrolstate', updateMatches);

      loadingTask = pdfjs.getDocument({
        url,
        cMapUrl: `${ASSETS}cmaps/`,
        standardFontDataUrl: `${ASSETS}standard_fonts/`,
        wasmUrl: `${ASSETS}wasm/`,
        iccUrl: `${ASSETS}iccs/`,
        enableXfa: false,
      });
      loadingTask.onPassword = (submit: (value: string) => void, reason: number) => {
        setPassword({ submit, incorrect: reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD });
      };
      loadingTask.promise.then((document) => {
        if (disposed) return;
        viewer.setDocument(document);
        linkService.setDocument(document, null);
        viewer.firstPagePromise?.catch(fail);
      }).catch(fail);

      if (typeof ResizeObserver !== 'undefined') {
        resizeObserver = new ResizeObserver(() => {
          // Setting a fit preset again recalculates it for the new size.
          const value = viewer.currentScaleValue;
          if (viewer.pagesCount && value?.startsWith('page-')) viewer.currentScaleValue = value;
        });
        resizeObserver.observe(container);
      }
    } catch (error) {
      fail(error);
    }

    return () => {
      disposed = true;
      resizeObserver?.disconnect();
      listeners.abort();
      viewerRef.current = null;
      eventBusRef.current = null;
      void loadingTask?.destroy();
      pages.replaceChildren();
    };
  }, [url, fragment]);

  const goToPage = (value: number) => {
    const viewer = viewerRef.current;
    if (!viewer || !pageCount) return;
    const next = Math.min(Math.max(Math.trunc(value) || page, 1), pageCount);
    viewer.currentPageNumber = next;
    setPageInput(String(next));
  };
  const find = (value: string, again = false, findPrevious = false) => {
    eventBusRef.current?.dispatch('find', {
      source: null,
      type: again ? 'again' : '',
      query: value,
      caseSensitive: false,
      entireWord: false,
      highlightAll: true,
      findPrevious,
      matchDiacritics: false,
    });
  };
  const submitPassword = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const value = new FormData(event.currentTarget).get('password');
    password?.submit(String(value ?? ''));
    setPassword(null);
  };
  const ready = pageCount > 0;
  const openFind = () => {
    setFindOpen(true);
    // Already open: focus now. Otherwise the input focuses itself when it appears.
    findInputRef.current?.select();
  };
  const closeFind = () => {
    setFindOpen(false);
    setQuery('');
    setMatches(null);
    eventBusRef.current?.dispatch('findbarclose', { source: null });
  };
  // The browser viewer's shortcuts, while focus is inside this viewer.
  const handleShortcut = (event: KeyboardEvent) => {
    const viewer = viewerRef.current;
    if (!viewer || !ready || event.altKey) return;
    const key = event.key.toLowerCase();
    const target = event.target as HTMLElement;
    if (key === 'h' && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.repeat
      && !target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"])')) {
      setHandTool((active) => !active);
      event.preventDefault();
      return;
    }
    if (!(event.ctrlKey || event.metaKey)) return;
    if (key === 'f') openFind();
    else if (key === '+' || key === '=') viewer.increaseScale();
    else if (key === '-') viewer.decreaseScale();
    else if (key === '0') viewer.currentScaleValue = 'page-width';
    else return;
    event.preventDefault();
  };

  return (
    <div className="owl-pdf-viewer" role="region" aria-label={label} onKeyDown={handleShortcut}>
      <div className="owl-pdf-toolbar" role="toolbar" aria-label="PDF controls">
        <div className="owl-pdf-group">
          <button type="button" className="owl-pdf-optional" aria-label="Previous page" title="Previous page" disabled={!ready || page <= 1} onClick={() => goToPage(page - 1)}><ChevronLeft size={16} /></button>
          <input aria-label="Page number" title="Page number (press Enter to go)" inputMode="numeric" value={pageInput} disabled={!ready}
            onChange={(event) => setPageInput(event.target.value)}
            onBlur={() => goToPage(Number(pageInput))}
            onKeyDown={(event) => { if (event.key === 'Enter') goToPage(Number(pageInput)); }} />
          <span>/ {pageCount || '–'}</span>
          <button type="button" className="owl-pdf-optional" aria-label="Next page" title="Next page" disabled={!ready || page >= pageCount} onClick={() => goToPage(page + 1)}><ChevronRight size={16} /></button>
        </div>
        <div className="owl-pdf-group">
          <button type="button" className="owl-pdf-optional" aria-label="Zoom out" title="Zoom out" disabled={!ready} onClick={() => viewerRef.current?.decreaseScale()}><ZoomOut size={16} /></button>
          <select aria-label="Zoom" title="Zoom level" value={scale.value} disabled={!ready}
            onChange={(event) => { if (viewerRef.current) viewerRef.current.currentScaleValue = event.target.value; }}>
            {ZOOM_PRESETS.map((preset) => <option key={preset.value} value={preset.value}>{preset.label}</option>)}
            {ZOOM_PRESETS.some((preset) => preset.value === scale.value) ? null : <option value={scale.value}>{scale.percent}%</option>}
          </select>
          <button type="button" className="owl-pdf-optional" aria-label="Zoom in" title="Zoom in" disabled={!ready} onClick={() => viewerRef.current?.increaseScale()}><ZoomIn size={16} /></button>
          <button type="button" aria-label="Fit width" title="Fit width" aria-pressed={scale.value === 'page-width'} disabled={!ready}
            onClick={() => { if (viewerRef.current) viewerRef.current.currentScaleValue = 'page-width'; }}><MoveHorizontal size={16} /></button>
          <button type="button" aria-label="Fit page" title="Fit page" aria-pressed={scale.value === 'page-fit'} disabled={!ready}
            onClick={() => { if (viewerRef.current) viewerRef.current.currentScaleValue = 'page-fit'; }}><Scan size={16} /></button>
          <button type="button" aria-label="Rotate" title="Rotate" disabled={!ready}
            onClick={() => { const viewer = viewerRef.current; if (viewer) viewer.pagesRotation = (viewer.pagesRotation + 90) % 360; }}>
            <RotateCw size={16} />
          </button>
        </div>
        <div className="owl-pdf-group">
          <button type="button" aria-label="Hand tool" title="Hand tool (H): drag to pan" aria-pressed={handTool} disabled={!ready}
            onClick={() => setHandTool((active) => !active)}><Hand size={16} /></button>
          <button type="button" aria-label="Find in document" title="Find in document" aria-expanded={findOpen} disabled={!ready}
            onClick={() => (findOpen ? closeFind() : openFind())}><Search size={16} /></button>
          {downloadUrl ? <a href={downloadUrl} download aria-label="Download" title="Download"><Download size={16} /></a> : null}
          <a href={printUrl} target="_blank" rel="noopener noreferrer" aria-label="Print in a new tab" title="Print in a new tab"><Printer size={16} /></a>
        </div>
      </div>
      {findOpen ? (
        <div className="owl-pdf-find" role="search">
          <input ref={findInputRef} type="search" aria-label="Search text" placeholder="Find in document" value={query} autoFocus
            onChange={(event) => { setQuery(event.target.value); setMatches(null); find(event.target.value); }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && query) find(query, true, event.shiftKey);
              if (event.key === 'Escape') {
                event.stopPropagation();
                closeFind();
              }
            }} />
          <span aria-live="polite">{query && matches ? `${matches.current} of ${matches.total}` : ''}</span>
          <button type="button" aria-label="Previous match" title="Previous match" disabled={!query} onClick={() => find(query, true, true)}><ChevronUp size={16} /></button>
          <button type="button" aria-label="Next match" title="Next match" disabled={!query} onClick={() => find(query, true)}><ChevronDown size={16} /></button>
          <button type="button" aria-label="Close find" title="Close find" onClick={closeFind}><X size={16} /></button>
        </div>
      ) : null}
      {password ? (
        <form className="owl-pdf-password" onSubmit={submitPassword}>
          <label htmlFor={passwordId}>{password.incorrect ? 'Incorrect password. Try again.' : 'This PDF is password protected.'}</label>
          <input id={passwordId} name="password" type="password" autoComplete="off" autoFocus />
          <button type="submit" title="Open with this password">Open</button>
        </form>
      ) : null}
      <div className="owl-pdf-stage">
        <div ref={containerRef} className={`owl-pdf-container${handTool ? ' owl-pdf-hand-tool' : ''}${dragging ? ' owl-pdf-dragging' : ''}`} tabIndex={0}
          onPointerDown={startDrag} onPointerMove={moveDrag}
          onPointerUp={finishDrag} onPointerCancel={finishDrag} onLostPointerCapture={finishDrag}>
          <div ref={pagesRef} className="pdfViewer" />
        </div>
      </div>
    </div>
  );
}
