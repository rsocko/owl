import { describe, expect, it } from 'vitest';
import { movePdfToPosition, readPdfScrollPosition } from './pdfScrollSync';

function documentPane(heights: number[], viewportHeight = 100) {
  const container = document.createElement('div');
  const viewer = document.createElement('div');
  viewer.className = 'pdfViewer';
  container.append(viewer);
  Object.defineProperties(container, {
    clientHeight: { value: viewportHeight },
    scrollHeight: { value: heights.reduce((total, height) => total + height, 0) },
  });
  let offset = 0;
  for (const height of heights) {
    const page = document.createElement('div');
    page.className = 'page';
    const pageOffset = offset;
    page.getBoundingClientRect = () => ({
      top: pageOffset - container.scrollTop,
      bottom: pageOffset + height - container.scrollTop,
      height,
    } as DOMRect);
    viewer.append(page);
    offset += height;
  }
  return container;
}

describe('PDF scroll positions', () => {
  it('maps the same page and fractional position across different page heights', () => {
    const left = documentPane([200, 400, 200]);
    const right = documentPane([300, 200, 500]);
    left.scrollTop = 300;
    const position = readPdfScrollPosition(left);
    expect(position).toEqual({ page: 2, fraction: 0.25 });
    expect(movePdfToPosition(right, position!)).toBe(350);
    expect(readPdfScrollPosition(right)).toEqual(position);
  });

  it('stops at the end of the shorter document, without preventing further scrolling in the longer one', () => {
    const short = documentPane([200, 200]);
    const long = documentPane([200, 200, 200, 200]);
    long.scrollTop = 650;
    expect(movePdfToPosition(short, readPdfScrollPosition(long)!)).toBe(300);
    expect(long.scrollTop).toBe(650);
    short.scrollTop = 100;
    expect(movePdfToPosition(long, readPdfScrollPosition(short)!)).toBe(100);
  });

  it('does not navigate before pages exist', () => {
    const empty = documentPane([]);
    expect(readPdfScrollPosition(empty)).toBeNull();
    expect(movePdfToPosition(empty, { page: 1, fraction: 0 })).toBeNull();
  });
});
