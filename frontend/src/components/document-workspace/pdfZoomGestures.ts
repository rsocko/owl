/** The parts of PDF.js's PDFViewer that gestures drive. */
export interface ZoomableViewer {
  currentScale: number;
  currentScaleValue: string;
  updateScale: (options: {
    scaleFactor: number;
    origin?: number[];
    pan?: number[];
    drawingDelay?: number;
  }) => void;
}

interface Point { x: number; y: number }

// Pages are stretched while a gesture is moving and redrawn once it pauses.
const REDRAW_DELAY = 400;
const DOUBLE_TAP_MS = 300;
const TAP_SLOP = 24;

const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

/** Adds pinch, Ctrl+scroll and double-tap zoom to the scrolling PDF container. */
export function attachZoomGestures(container: HTMLElement, viewer: ZoomableViewer, signal: AbortSignal) {
  const options = { passive: false, signal } as const;
  let pending = 1;

  const originAt = ({ x, y }: Point) => {
    const rect = container.getBoundingClientRect();
    return [x - rect.left + container.offsetLeft, y - rect.top + container.offsetTop];
  };
  const zoom = (factor: number, at: Point, pan?: number[]) => {
    pending *= factor;
    const scale = viewer.currentScale;
    // PDF.js rounds to whole percents, so save up small steps until they make a difference.
    const changes = Math.round(scale * pending * 100) !== Math.round(scale * 100);
    if (!changes && !pan) return;
    viewer.updateScale({ scaleFactor: changes ? pending : 1, origin: originAt(at), pan, drawingDelay: REDRAW_DELAY });
    if (changes) pending = 1;
  };

  // Chrome, Edge and Firefox report a trackpad pinch as a wheel event with ctrlKey set.
  container.addEventListener('wheel', (event) => {
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const pixels = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
    zoom(Math.exp(-Math.max(-25, Math.min(25, pixels)) / 100), { x: event.clientX, y: event.clientY });
  }, options);

  let touching = false;
  let pinch: { distance: number; middle: Point } | null = null;
  let tap: (Point & { time: number }) | null = null;
  let lastTap: (Point & { time: number }) | null = null;

  const points = (event: TouchEvent) => Array.from(event.touches, (touch) => ({ x: touch.clientX, y: touch.clientY }));
  const pinchState = ([a, b]: Point[]) => ({
    distance: distance(a, b),
    middle: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
  });

  container.addEventListener('touchstart', (event) => {
    touching = true;
    const current = points(event);
    if (current.length === 1) {
      tap = { ...current[0], time: event.timeStamp };
      return;
    }
    tap = lastTap = null;
    pinch = current.length === 2 ? pinchState(current) : null;
    pending = 1;
  }, options);

  container.addEventListener('touchmove', (event) => {
    const current = points(event);
    if (tap && distance(tap, current[0]) > TAP_SLOP) tap = null;
    if (!pinch || current.length !== 2) return;
    event.preventDefault();
    const next = pinchState(current);
    if (!pinch.distance || !next.distance) return;
    zoom(next.distance / pinch.distance, next.middle, [next.middle.x - pinch.middle.x, next.middle.y - pinch.middle.y]);
    pinch = next;
  }, options);

  const release = (event: TouchEvent) => {
    if (event.touches.length < 2) pinch = null;
    if (!event.touches.length) touching = false;
  };
  container.addEventListener('touchcancel', (event) => { tap = null; release(event); }, options);
  container.addEventListener('touchend', (event) => {
    release(event);
    if (!tap || event.touches.length || event.timeStamp - tap.time > DOUBLE_TAP_MS) {
      tap = null;
      return;
    }
    const current = { ...tap, time: event.timeStamp };
    tap = null;
    if (!lastTap || current.time - lastTap.time > DOUBLE_TAP_MS || distance(lastTap, current) > TAP_SLOP) {
      lastTap = current;
      return;
    }
    lastTap = null;
    event.preventDefault();
    if (viewer.currentScaleValue === 'page-width') {
      viewer.updateScale({ scaleFactor: 2, origin: originAt(current) });
    } else {
      viewer.currentScaleValue = 'page-width';
    }
  }, options);

  // Safari reports a trackpad pinch as gesture events. On touch screens the touch events above handle it.
  let gestureScale = 1;
  container.addEventListener('gesturestart', (event) => {
    event.preventDefault();
    gestureScale = 1;
    pending = 1;
  }, options);
  container.addEventListener('gesturechange', (event) => {
    event.preventDefault();
    const { scale, clientX, clientY } = event as Event & { scale: number; clientX: number; clientY: number };
    if (touching || !scale) return;
    zoom(scale / gestureScale, { x: clientX, y: clientY });
    gestureScale = scale;
  }, options);
}
