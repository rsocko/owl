export interface PdfScrollPosition {
  page: number;
  fraction: number;
}

export interface PdfScrollHandle {
  read: () => PdfScrollPosition | null;
  move: (position: PdfScrollPosition) => void;
}

export interface PdfScrollSync {
  register: (handle: PdfScrollHandle | null) => void;
  onScroll: (position: PdfScrollPosition) => void;
}

function pagesIn(container: HTMLElement) {
  return Array.from(container.querySelectorAll<HTMLElement>('.pdfViewer > .page'));
}

export function readPdfScrollPosition(container: HTMLElement): PdfScrollPosition | null {
  const pages = pagesIn(container);
  const top = container.getBoundingClientRect().top + container.clientTop;
  const index = pages.findIndex((page) => page.getBoundingClientRect().bottom > top);
  const page = pages[index < 0 ? pages.length - 1 : index];
  if (!page) return null;
  const rect = page.getBoundingClientRect();
  if (!rect.height) return null;
  return { page: pages.indexOf(page) + 1, fraction: Math.max(0, Math.min(1, (top - rect.top) / rect.height)) };
}

export function movePdfToPosition(container: HTMLElement, position: PdfScrollPosition): number | null {
  const pages = pagesIn(container);
  const page = pages[Math.min(position.page, pages.length) - 1];
  if (!page) return null;
  const rect = page.getBoundingClientRect();
  const fraction = position.page > pages.length ? 1 : position.fraction;
  const top = container.getBoundingClientRect().top + container.clientTop;
  const target = container.scrollTop + rect.top + rect.height * fraction - top;
  container.scrollTop = Math.max(0, Math.min(container.scrollHeight - container.clientHeight, target));
  return container.scrollTop;
}
