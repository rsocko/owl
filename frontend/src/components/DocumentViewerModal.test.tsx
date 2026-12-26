import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentViewerModal from './DocumentViewerModal';

const metadata = vi.hoisted(() => vi.fn());

vi.mock('../lib/api', () => ({
  endpoints: {
    documents: {
      metadata,
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
    },
  },
}));
vi.mock('./MonarchDeliveryAction', () => ({ default: () => null }));
vi.mock('./document-workspace/DocumentPreviewPane', () => ({ default: () => null }));

function renderViewer(paperlessUrl?: string) {
  return render(
    <MemoryRouter initialEntries={['/source']}>
      <Routes>
        <Route path="/source" element={<DocumentViewerModal documentId={42} paperlessUrl={paperlessUrl} onClose={() => {}} />} />
        <Route path="/document-views/:documentId" element={<div>OWL document details</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('DocumentViewerModal navigation', () => {
  beforeEach(() => { metadata.mockReset(); });

  it('opens the document in OWL or in a new tab, separately from the PDF and Paperless', async () => {
    metadata.mockResolvedValue({ paperless_url: 'https://paperless.test/documents/42/details' });
    renderViewer();

    expect(await screen.findByRole('link', { name: 'Open in Paperless' })).toHaveAttribute(
      'href', 'https://paperless.test/documents/42/details',
    );
    expect(screen.queryByRole('link', { name: 'Open in OWL in new tab' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'More OWL open options' }));
    expect(screen.getByRole('link', { name: 'Open in OWL in new tab' })).toHaveAttribute('href', '/document-views/42');
    expect(screen.getByRole('link', { name: 'Open in OWL in new tab' })).toHaveAttribute('target', '_blank');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('link', { name: 'Open in OWL in new tab' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'PDF in new tab' })).toHaveAttribute('href', '/preview/42#page=1&view=FitH');
    fireEvent.click(screen.getByRole('link', { name: 'Open in OWL' }));
    expect(screen.getByText('OWL document details')).toBeInTheDocument();
  });

  it('uses the supplied Paperless link without a metadata request', () => {
    renderViewer('https://paperless.test/documents/42/details');
    expect(screen.getByRole('link', { name: 'Open in Paperless' })).toHaveAttribute(
      'href', 'https://paperless.test/documents/42/details',
    );
    expect(metadata).not.toHaveBeenCalled();
  });

  it('reports an unavailable Paperless link without hiding OWL navigation', async () => {
    metadata.mockImplementation(() => Promise.reject(new Error('Unavailable')));
    renderViewer();
    expect(await screen.findByText('Could not load Paperless link')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toBeInTheDocument();
  });

  it('names the dialog, focuses close, and returns focus to the opener on dismissal', async () => {
    metadata.mockResolvedValue({ paperless_url: null });
    const trigger = document.createElement('button');
    document.body.appendChild(trigger);
    trigger.focus();
    const onClose = vi.fn();
    const { unmount } = render(<MemoryRouter><DocumentViewerModal documentId={42} title="Statement" onClose={onClose} /></MemoryRouter>);
    const dialog = screen.getByRole('dialog', { name: 'Statement' });
    expect(screen.getByRole('button', { name: 'Close document preview' })).toHaveFocus();
    await screen.findByText('Paperless link unavailable');
    fireEvent(dialog, new Event('cancel', { cancelable: true }));
    expect(onClose).toHaveBeenCalledOnce();
    unmount();
    expect(trigger).toHaveFocus();
    trigger.remove();
  });
});
