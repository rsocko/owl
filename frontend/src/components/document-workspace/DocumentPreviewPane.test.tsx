import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentPreviewPane from './DocumentPreviewPane';

describe('DocumentPreviewPane', () => {
  const fetchMock = vi.fn();
  const revoke = vi.fn();
  beforeEach(() => {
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
    expect(availability).toHaveBeenCalledWith('available');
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

  it('shows a preview skeleton while the PDF is loading', () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    render(<DocumentPreviewPane title="Bill" previewUrl="/preview/1" />);
    const loading = screen.getByRole('status', { name: 'Loading document preview...' });
    expect(loading.querySelector('.loading-skeleton-paper')).toBeInTheDocument();
    expect(screen.queryByTitle('Preview of Bill')).not.toBeInTheDocument();
  });
});
