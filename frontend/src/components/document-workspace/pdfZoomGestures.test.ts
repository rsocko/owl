import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { attachZoomGestures } from './pdfZoomGestures';

function touchEvent(type: string, touches: [number, number][]) {
  const event = new Event(type, { cancelable: true });
  Object.defineProperty(event, 'touches', { value: touches.map(([clientX, clientY]) => ({ clientX, clientY })) });
  return event;
}

describe('attachZoomGestures', () => {
  let container: HTMLDivElement;
  let controller: AbortController;
  const viewer = { currentScale: 1, currentScaleValue: 'page-width', updateScale: vi.fn() };

  beforeEach(() => {
    container = document.createElement('div');
    controller = new AbortController();
    viewer.currentScaleValue = 'page-width';
    viewer.updateScale.mockReset();
    attachZoomGestures(container, viewer, controller.signal);
  });
  afterEach(() => controller.abort());

  it('zooms around the pointer on Ctrl+wheel and leaves plain scrolling alone', () => {
    const scroll = new WheelEvent('wheel', { deltaY: -10, cancelable: true });
    container.dispatchEvent(scroll);
    expect(scroll.defaultPrevented).toBe(false);
    expect(viewer.updateScale).not.toHaveBeenCalled();

    const pinch = new WheelEvent('wheel', { deltaY: -10, ctrlKey: true, clientX: 40, clientY: 60, cancelable: true });
    container.dispatchEvent(pinch);
    expect(pinch.defaultPrevented).toBe(true);
    expect(viewer.updateScale).toHaveBeenCalledWith(expect.objectContaining({ origin: [40, 60] }));
    expect(viewer.updateScale.mock.calls[0][0].scaleFactor).toBeGreaterThan(1);
  });

  it('saves up steps too small to change the zoom percentage', () => {
    const wheel = () => container.dispatchEvent(new WheelEvent('wheel', { deltaY: -0.2, ctrlKey: true, cancelable: true }));
    wheel();
    expect(viewer.updateScale).not.toHaveBeenCalled();
    wheel();
    wheel();
    expect(viewer.updateScale).toHaveBeenCalledTimes(1);
  });

  it('zooms and pans with a two-finger pinch', () => {
    container.dispatchEvent(touchEvent('touchstart', [[0, 0], [100, 0]]));
    container.dispatchEvent(touchEvent('touchmove', [[0, 10], [200, 10]]));
    expect(viewer.updateScale).toHaveBeenCalledWith(expect.objectContaining({
      scaleFactor: 2, origin: [100, 10], pan: [50, 10],
    }));
  });

  it('toggles between fit width and a closer view on double tap', () => {
    const tap = () => {
      container.dispatchEvent(touchEvent('touchstart', [[30, 30]]));
      container.dispatchEvent(touchEvent('touchend', []));
    };
    tap();
    tap();
    expect(viewer.updateScale).toHaveBeenCalledWith({ scaleFactor: 2, origin: [30, 30] });

    viewer.currentScaleValue = '2';
    tap();
    tap();
    expect(viewer.currentScaleValue).toBe('page-width');
  });
});
