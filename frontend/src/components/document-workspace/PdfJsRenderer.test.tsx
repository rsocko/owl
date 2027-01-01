import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import PdfJsRenderer from './PdfJsRenderer';
import type { PdfScrollHandle } from './pdfScrollSync';

vi.mock('pdfjs-dist/legacy/build/pdf.mjs', () => ({
  GlobalWorkerOptions: {},
  AnnotationMode: { ENABLE: 1 },
  AnnotationEditorType: { DISABLE: 0 },
  getDocument: () => ({ promise: Promise.resolve({}), destroy: vi.fn() }),
}));

vi.mock('pdfjs-dist/legacy/web/pdf_viewer.mjs', () => {
  class EventBus {
    listeners: Record<string, (event: { scale: number; presetValue: string }) => void> = {};
    on(name: string, handler: (event: { scale: number; presetValue: string }) => void) { this.listeners[name] = handler; }
    dispatch() {}
  }
  class PDFViewer {
    pagesCount = 1;
    scaleValue = '';
    get currentScaleValue() { return this.scaleValue; }
    set currentScaleValue(value: string) {
      this.scaleValue = value;
      this.eventBus.listeners.scalechanging?.({ scale: 1, presetValue: value });
    }
    firstPagePromise = Promise.resolve();
    eventBus: EventBus;
    constructor({ eventBus }: { eventBus: EventBus }) { this.eventBus = eventBus; }
    setDocument() { this.eventBus.listeners.pagesinit({ scale: 1, presetValue: '' }); }
  }
  class PDFLinkService {
    setViewer() {}
    setDocument() {}
  }
  return { EventBus, PDFViewer, PDFLinkService, PDFFindController: class {}, LinkTarget: { BLANK: 2 } };
});

function pointer(target: Element, type: string, values: Record<string, unknown> = {}) {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.entries({ pointerId: 1, pointerType: 'mouse', button: 0, clientX: 50, clientY: 50, ...values })
    .forEach(([key, value]) => Object.defineProperty(event, key, { value }));
  fireEvent(target, event);
}

async function setup() {
  const result = render(<PdfJsRenderer url="/test.pdf" fragment="" label="Document" printUrl="/print" onError={vi.fn()} />);
  const hand = screen.getByRole('button', { name: 'Hand tool' });
  await waitFor(() => expect(hand).toBeEnabled());
  const container = result.container.querySelector<HTMLDivElement>('.owl-pdf-container')!;
  Object.defineProperties(container, { clientWidth: { value: 300 }, clientHeight: { value: 300 } });
  container.setPointerCapture = vi.fn();
  container.hasPointerCapture = vi.fn().mockReturnValue(true);
  container.releasePointerCapture = vi.fn();
  return { ...result, hand, container };
}

describe('PDF viewer fit controls', () => {
  it('switches fit presets and keeps the zoom menu and active buttons in sync', async () => {
    await setup();
    const width = screen.getByRole('button', { name: 'Fit width' });
    const page = screen.getByRole('button', { name: 'Fit page' });
    const zoom = screen.getByRole('combobox', { name: 'Zoom' });
    expect(width).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(page);
    expect(zoom).toHaveValue('page-fit');
    expect(page).toHaveAttribute('aria-pressed', 'true');
    expect(width).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(width);
    expect(zoom).toHaveValue('page-width');
    expect(width).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(zoom, { target: { value: '2' } });
    expect(width).toHaveAttribute('aria-pressed', 'false');
    expect(page).toHaveAttribute('aria-pressed', 'false');
  });
});

it('does not echo programmatic scrolls back to the other pane', async () => {
  const handles: PdfScrollHandle[] = [];
  const onScroll = vi.fn();
  const register = (value: PdfScrollHandle | null) => { if (value) handles.push(value); };
  const { container } = render(<PdfJsRenderer url="/test.pdf" fragment="" label="Document" printUrl="/print" onError={vi.fn()}
    scrollSync={{ register, onScroll }} />);
  const stage = container.querySelector<HTMLDivElement>('.owl-pdf-container')!;
  Object.defineProperties(stage, { clientHeight: { value: 100 }, scrollHeight: { value: 500 } });
  const page = document.createElement('div');
  page.className = 'page';
  page.getBoundingClientRect = () => ({ top: -stage.scrollTop, bottom: 500 - stage.scrollTop, height: 500 } as DOMRect);
  stage.querySelector('.pdfViewer')!.append(page);
  await waitFor(() => expect(handles).toHaveLength(1));
  handles[0].move({ page: 1, fraction: 0.4 });
  expect(stage.scrollTop).toBe(200);
  fireEvent.scroll(stage);
  expect(onScroll).not.toHaveBeenCalled();
  stage.scrollTop = 250;
  fireEvent.scroll(stage);
  expect(onScroll).toHaveBeenCalledWith({ page: 1, fraction: 0.5 });
});

describe('PDF viewer hand tool', () => {
  it('toggles with the button or H, without intercepting typing or shortcuts', async () => {
    const { hand, container } = await setup();
    expect(hand).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(hand);
    expect(hand).toHaveAttribute('aria-pressed', 'true');
    fireEvent.keyDown(container, { key: 'h' });
    expect(hand).toHaveAttribute('aria-pressed', 'false');
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Page number' }), { key: 'h' });
    fireEvent.keyDown(container, { key: 'h', ctrlKey: true });
    fireEvent.keyDown(container, { key: 'h', repeat: true });
    expect(hand).toHaveAttribute('aria-pressed', 'false');
  });

  it('pans in both directions and stops on release, cancellation, or blur', async () => {
    const { hand, container } = await setup();
    container.scrollLeft = 100;
    container.scrollTop = 100;
    pointer(container, 'pointerdown');
    pointer(container, 'pointermove', { clientX: 70, clientY: 80 });
    expect(container.scrollLeft).toBe(100);
    fireEvent.click(hand);
    pointer(container, 'pointerdown');
    expect(container).toHaveClass('owl-pdf-dragging');
    pointer(container, 'pointermove', { clientX: 70, clientY: 80 });
    expect(container.scrollLeft).toBe(80);
    expect(container.scrollTop).toBe(70);
    pointer(container, 'pointerup', { pointerId: 2 });
    expect(container).toHaveClass('owl-pdf-dragging');
    pointer(container, 'pointerup');
    expect(container).not.toHaveClass('owl-pdf-dragging');
    pointer(container, 'pointerdown');
    pointer(container, 'pointercancel');
    expect(container).not.toHaveClass('owl-pdf-dragging');
    pointer(container, 'pointerdown');
    pointer(container, 'lostpointercapture');
    expect(container).not.toHaveClass('owl-pdf-dragging');
    pointer(container, 'pointerdown');
    fireEvent.blur(window);
    expect(container).not.toHaveClass('owl-pdf-dragging');
    pointer(container, 'pointerdown');
    fireEvent.click(hand);
    expect(container).not.toHaveClass('owl-pdf-dragging');
  });

  it('leaves touch, secondary buttons, links, and scrollbars alone', async () => {
    const { hand, container } = await setup();
    fireEvent.click(hand);
    const link = document.createElement('a');
    link.href = '#test';
    container.append(link);
    pointer(container, 'pointerdown', { pointerType: 'touch' });
    pointer(container, 'pointerdown', { button: 2 });
    pointer(link, 'pointerdown');
    pointer(container, 'pointerdown', { clientX: 305 });
    expect(container.setPointerCapture).not.toHaveBeenCalled();
  });
});
