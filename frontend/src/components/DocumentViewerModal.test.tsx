import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentViewerModal from './DocumentViewerModal';

const { metadata, documentCore, documentActions, documentRelationships, documentOcr, get } = vi.hoisted(() => ({
  metadata: vi.fn(), documentCore: vi.fn(), documentActions: vi.fn(), documentRelationships: vi.fn(), documentOcr: vi.fn(), get: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  api: { get },
  endpoints: {
    documents: {
      metadata,
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
    },
    intake: { documentCore, documentActions, documentRelationships, documentOcr },
  },
}));
vi.mock('./MonarchDeliveryAction', () => ({ default: () => null }));
vi.mock('./document-workspace/DocumentPreviewPane', () => ({ default: () => null }));
vi.mock('./document-workspace/QuickTriageDialog', () => ({
  default: ({ documentId, onClose }: { documentId: number; onClose: () => void }) =>
    <button onClick={onClose}>Return from triage {documentId}</button>,
}));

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
  beforeEach(() => {
    metadata.mockReset();
    documentCore.mockReset();
    documentActions.mockReset();
    documentRelationships.mockReset();
    documentOcr.mockReset();
    get.mockReset();
  });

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

  it('starts with just the PDF and preserves the selected tab when details are collapsed', async () => {
    documentCore.mockResolvedValue({
      document: { id: 42, title: 'Bill' },
      taxonomies: { correspondents: [], document_types: [] },
    });
    documentActions.mockResolvedValue({ actions: [{ id: 1, title: 'Pay bill', status: 'pending', action_type: 'PAY', amount: 84.12 }] });
    renderViewer('https://paperless.test/documents/42/details');
    expect(screen.getByRole('button', { name: 'Show details' })).toHaveAttribute('aria-expanded', 'false');
    expect(documentCore).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(await screen.findByText('Bill')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Actions' }));
    expect(await screen.findByText('Pay bill')).toBeInTheDocument();
    expect(screen.getByText(/\$84\.12/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Hide details' }));
    expect(screen.queryByRole('tab', { name: 'Actions' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(screen.getByRole('tab', { name: 'Actions' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Pay bill')).toBeInTheDocument();
  });

  it('navigates related previews within one dialog and returns to the previous document', async () => {
    metadata.mockImplementation((id: number) => Promise.resolve({ paperless_url: `https://paperless.test/${id}` }));
    documentCore.mockImplementation((id: number) => Promise.resolve({
      document: { id, title: `Title ${id}` },
      taxonomies: { correspondents: [], document_types: [] },
    }));
    documentRelationships.mockImplementation((id: number) => Promise.resolve({
      relationships: id === 42 ? [{
        id: 'r1', source_document_id: 42, target_document_id: 43,
        relationship_type: 'supports', provenance: 'user', related_document: { id: 43, title: 'Receipt' },
      }] : [{
        id: 'r2', source_document_id: 43, target_document_id: 44,
        relationship_type: 'related', provenance: 'user', related_document: { id: 44, title: 'Statement' },
      }],
    }));
    renderViewer();
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    await screen.findByText('Title 42');
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Receipt' }));
    fireEvent.click(screen.getByRole('button', { name: 'Quick triage' }));
    fireEvent.click(screen.getByRole('button', { name: 'Return from triage 43' }));
    expect(screen.getAllByRole('dialog')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Back to previous document' })).toHaveFocus();
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/43');
    expect(screen.getByRole('link', { name: 'Download' })).toHaveAttribute('href', '/download/43');
    expect(await screen.findByRole('link', { name: 'Open in Paperless' })).toHaveAttribute('href', 'https://paperless.test/43');
    await screen.findByText('Title 43');
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Statement' }));
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/44');
    fireEvent.click(screen.getByRole('button', { name: 'Back to previous document' }));
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/43');
    expect(await screen.findByRole('button', { name: 'Statement' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back to previous document' }));
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/42');
    expect(await screen.findByRole('button', { name: 'Receipt' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide details' })).toHaveFocus();
  });

  it('reports and retries a failed details request', async () => {
    documentCore.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({
      document: { id: 42, title: 'Bill' }, taxonomies: { correspondents: [], document_types: [] },
    });
    renderViewer('https://paperless.test/documents/42/details');
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Bill')).toBeInTheDocument();
  });

  it('displays searchable OCR without triggering an assessment', async () => {
    documentCore.mockResolvedValue({
      document: { id: 42, title: 'Bill' }, taxonomies: { correspondents: [], document_types: [] },
    });
    documentOcr.mockResolvedValue({ text: 'Searchable source text' });
    renderViewer('https://paperless.test/documents/42/details');
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    await screen.findByText('Bill');
    fireEvent.click(screen.getByRole('tab', { name: 'OCR' }));
    expect(await screen.findByText('Searchable source text')).toBeInTheDocument();
    expect(documentOcr).toHaveBeenCalledWith(42);
  });

  it('clears related-document history when the host changes the root document', async () => {
    metadata.mockResolvedValue({ paperless_url: null });
    documentCore.mockImplementation((id: number) => Promise.resolve({
      document: { id, title: `Title ${id}` }, taxonomies: { correspondents: [], document_types: [] },
    }));
    documentRelationships.mockResolvedValue({ relationships: [{
      id: 'r1', source_document_id: 42, target_document_id: 43,
      relationship_type: 'supports', provenance: 'user', related_document: { id: 43, title: 'Receipt' },
    }] });
    const viewer = (id: number) => <MemoryRouter><DocumentViewerModal documentId={id} onClose={() => {}} /></MemoryRouter>;
    const { rerender } = render(viewer(42));
    fireEvent.click(screen.getByRole('button', { name: 'Show details' }));
    await screen.findByText('Title 42');
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Receipt' }));
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/43');
    rerender(viewer(45));
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/45');
    rerender(viewer(42));
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/42');
    expect(screen.queryByRole('button', { name: 'Back to previous document' })).not.toBeInTheDocument();
  });
});
