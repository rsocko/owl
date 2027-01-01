import { useSyncExternalStore } from 'react';

export type PdfViewer = 'browser' | 'owl';

const STORAGE_KEY = 'owl:pdf-viewer';
const CHANGE_EVENT = 'owl:pdf-viewer-change';

function read(): PdfViewer {
  try {
    return window.localStorage.getItem(STORAGE_KEY) === 'owl' ? 'owl' : 'browser';
  } catch {
    return 'browser';
  }
}

export function setDefaultPdfViewer(viewer: PdfViewer) {
  try {
    window.localStorage.setItem(STORAGE_KEY, viewer);
  } catch {
    return;
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function subscribe(onChange: () => void) {
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener('storage', onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener('storage', onChange);
  };
}

export function useDefaultPdfViewer(): PdfViewer {
  return useSyncExternalStore(subscribe, read);
}
