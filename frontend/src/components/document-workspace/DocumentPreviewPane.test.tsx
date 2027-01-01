import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentPreviewPane from './DocumentPreviewPane';
import { endpoints } from '../../lib/api';
import { ViewerSettingsProvider } from './ViewerSettings';

// jsdom has no canvas, so PDF.js itself is replaced.
vi.mock('./PdfJsRenderer', () => ({
  default: ({ downloadUrl, onError }: { downloadUrl?: string; onError: () => void }) => (
    <div data-testid="owl-viewer">{downloadUrl}<button type="button" onClick={onError}>Fail viewer</button></div>
  ),
}));

const pdf = () => new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } });

describe('DocumentPreviewPane', () => {
  const fetchMock = vi.fn();
  const revoke = vi.fn();
  beforeEach(() => {
    localStorage.clear();
    fetchMock.mockReset();
    revoke.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:preview');
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(revoke);
  });
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

  it('replaces missing-document JSON with messaging and recovery, then retries', async () => {
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({
      error: { code: 'paperless_document_unavailable', message: 'Document not found or inaccessible.' },
    }), { status: 404 })).mockResolvedValueOnce(new Response('%PDF-1.4', {
      headers: { 'content-type': 'application/pdf' },
    }));
    const availability = vi.fn();
    const { unmount } = render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1#page=1"
      paperlessUrl="https://paperless.test/documents/1/details" recovery={<button>Link replacement</button>}
      onAvailabilityChange={availability} />);
    expect(await screen.findByText('Source document unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Link replacement' })).toBeInTheDocument();
    expect(screen.queryByTitle('Preview of Bill')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Check in Paperless' })).toHaveAttribute('href', 'https://paperless.test/documents/1/details');
    fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
    expect(await screen.findByTitle('Preview of Bill')).toHaveAttribute('src', 'blob:preview#page=1&view=FitH');
    expect(screen.getByRole('link', { name: 'Open preview' })).toHaveAttribute('href', '/preview/1#page=1&view=FitH');
    expect(fetchMock).toHaveBeenCalledWith('/preview/1', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    await waitFor(() => expect(availability).toHaveBeenCalledWith('available'));
    unmount();
    expect(revoke).toHaveBeenCalledWith('blob:preview');
  });

  it('does not offer source cleanup for permissions or broken previews', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({
      error: { code: 'paperless_access_denied', message: 'Paperless denied access.' },
    }), { status: 403 }));
    render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1" recovery={<button>Discard actions</button>} />);
    expect(await screen.findByText('Paperless denied access.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Discard actions' })).not.toBeInTheDocument();
  });

  it('rejects a success response that is not a PDF instead of embedding JSON', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { headers: { 'content-type': 'application/json' } }));
    render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1" />);
    expect(await screen.findByText(/did not return a PDF/)).toBeInTheDocument();
    expect(screen.queryByTitle('Preview of Bill')).not.toBeInTheDocument();
  });

  it('preserves an explicit PDF zoom setting', async () => {
    fetchMock.mockResolvedValue(new Response('%PDF-1.4', {
      headers: { 'content-type': 'application/pdf' },
    }));
    render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1#page=2&zoom=125" />);
    expect(await screen.findByTitle('Preview of Bill')).toHaveAttribute('src', 'blob:preview#page=2&zoom=125');
  });

  it('preserves an explicit PDF view setting', async () => {
    fetchMock.mockResolvedValue(new Response('%PDF-1.4', {
      headers: { 'content-type': 'application/pdf' },
    }));
    render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1#view=Fit" />);
    expect(await screen.findByTitle('Preview of Bill')).toHaveAttribute('src', 'blob:preview#view=Fit');
  });

  it('never shows a stale PDF when switching documents', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    const { rerender } = render(<DocumentPreviewPane title="Old" previewUrl="/preview/1" />);
    rerender(<DocumentPreviewPane title="New" previewUrl="/preview/2" />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(screen.queryByTitle('Preview of Old')).not.toBeInTheDocument();
    expect(fetchMock.mock.calls[0][1].signal.aborted).toBe(true);
  });

  it('switches one view to the OWL viewer without changing the saved default', async () => {
    fetchMock.mockImplementation(async () => pdf());
    render(<DocumentPreviewPane title="Bill" previewUrl="/api/statements/documents/7/preview" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use OWL viewer' }));
    expect(await screen.findByTestId('owl-viewer')).toHaveTextContent('/api/documents/7/download');
    expect(screen.queryByTitle('Preview of Bill')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use browser viewer' }));
    expect(screen.getByTitle('Preview of Bill')).toBeInTheDocument();
  });

  it('opens the saved default viewer without showing the browser viewer first', async () => {
    let resolve!: (value: { default_pdf_viewer: 'owl' }) => void;
    vi.spyOn(endpoints.viewerSettings, 'get').mockReturnValue(new Promise((done) => { resolve = done; }));
    fetchMock.mockImplementation(async () => pdf());
    render(<ViewerSettingsProvider><DocumentPreviewPane title="Bill" previewUrl="/preview/1" /></ViewerSettingsProvider>);
    await waitFor(() => expect(URL.createObjectURL).toHaveBeenCalled());
    expect(screen.queryByTitle('Preview of Bill')).not.toBeInTheDocument();
    resolve({ default_pdf_viewer: 'owl' });
    expect(await screen.findByTestId('owl-viewer')).toBeInTheDocument();
  });

  it('uses the browser viewer when the setting cannot be read', async () => {
    vi.spyOn(endpoints.viewerSettings, 'get').mockRejectedValue(new Error('offline'));
    fetchMock.mockImplementation(async () => pdf());
    render(<ViewerSettingsProvider><DocumentPreviewPane title="Bill" previewUrl="/preview/1" /></ViewerSettingsProvider>);
    expect(await screen.findByTitle('Preview of Bill')).toBeInTheDocument();
  });

  it('falls back to the browser viewer with a message when PDF.js fails', async () => {
    fetchMock.mockImplementation(async () => pdf());
    render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Use OWL viewer' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Fail viewer' }));
    expect(screen.getByTitle('Preview of Bill')).toHaveAttribute('src', 'blob:preview#view=FitH');
    expect(screen.getByRole('status')).toHaveTextContent('OWL viewer could not open this file');
    fireEvent.click(screen.getByRole('button', { name: 'Retry OWL viewer' }));
    expect(await screen.findByTestId('owl-viewer')).toBeInTheDocument();
  });

  it('retries the OWL viewer when sync is re-enabled after a failure', async () => {
    fetchMock.mockImplementation(async () => pdf());
    const unavailable = vi.fn();
    const { rerender } = render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1"
      requireOwlViewer onSyncUnavailable={unavailable} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Fail viewer' }));
    expect(unavailable).toHaveBeenCalledOnce();
    expect(screen.getByTitle('Preview of Bill')).toBeInTheDocument();
    rerender(<DocumentPreviewPane title="Bill" previewUrl="/preview/1"
      requireOwlViewer={false} onSyncUnavailable={unavailable} />);
    rerender(<DocumentPreviewPane title="Bill" previewUrl="/preview/1"
      requireOwlViewer onSyncUnavailable={unavailable} />);
    expect(await screen.findByTestId('owl-viewer')).toBeInTheDocument();
  });

  it('shows a preview skeleton while the PDF is loading', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1" />);
    const loading = screen.getByRole('status', { name: 'Loading document preview...' });
    expect(loading.querySelector('.loading-skeleton-paper')).toBeInTheDocument();
    expect(screen.queryByTitle('Preview of Bill')).not.toBeInTheDocument();
  });
});
