import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { SourceDocumentInspector, SourceDocumentList } from './SourceDocumentEvidence';
import type { SourceDocument } from '../lib/documentSources';

vi.mock('../lib/api', () => ({
  endpoints: {
    documents: {
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
      metadata: () => Promise.resolve({ paperless_url: null }),
    },
    statements: {
      documentPreview: (id: string) => `/preview/${id}`,
      documentThumb: (id: string) => `/thumb/${id}`,
    },
  },
}));
vi.mock('./document-workspace/DocumentPreviewPane', () => ({
  default: ({ previewUrl }: { previewUrl: string }) => <div data-testid="pdf-preview">{previewUrl}</div>,
}));

const documents: SourceDocument[] = [
  { id: 1, title: 'First', created: '2026-01-01', document_type: 'Statement', tags: [] },
  { id: 2, title: 'Second', created: '2026-02-01', document_type: 'Statement', tags: [] },
  { id: 3, title: 'Third', created: '2026-03-01', document_type: 'Statement', tags: [] },
];

function Example() {
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const [selected, setSelected] = useState<number[]>([]);
  return <>
    <SourceDocumentList documents={documents} selected={selected}
      onToggle={(id) => setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id])}
      onPreview={setPreview} />
    {preview ? <SourceDocumentInspector document={preview} documents={documents} onChange={setPreview} onClose={() => setPreview(null)} /> : null}
  </>;
}

describe('Source document preview', () => {
  it('opens the shared viewer, navigates within its supplied scope, and retains side-by-side selection', () => {
    render(<MemoryRouter><Example /></MemoryRouter>);
    const trigger = screen.getByRole('button', { name: 'View document: First' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'First' });
    expect(screen.getByRole('button', { name: 'Close document preview' })).toHaveFocus();
    expect(within(dialog).getByRole('link', { name: 'Open in OWL in new tab' })).toHaveAttribute('href', '/document-views/1');
    expect(within(dialog).getByRole('link', { name: 'Open in OWL in new tab' })).toHaveAttribute('target', '_blank');
    fireEvent.click(within(dialog).getByRole('button', { name: 'More OWL open options' }));
    expect(within(dialog).getByRole('link', { name: 'Open in OWL here (leaves this page)' })).not.toHaveAttribute('target');
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(within(dialog).queryByText(/Monarch/)).not.toBeInTheDocument();
    expect(within(dialog).getByLabelText('Preview navigation')).toHaveTextContent('1 of 3');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('dialog', { name: 'Second' })).toBeInTheDocument();
    expect(screen.getByTestId('pdf-preview')).toHaveTextContent('/preview/2');
    fireEvent.click(screen.getByRole('button', { name: 'View side by side' }));
    expect(screen.getByRole('complementary', { name: 'Document preview' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select First' }));
    fireEvent.click(screen.getByRole('button', { name: 'Open centered preview' }));
    expect(screen.getByRole('dialog', { name: 'Second' })).toBeInTheDocument();
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.getByRole('checkbox', { name: 'Select First' })).toBeChecked();
    expect(trigger).toHaveFocus();
  });

  it('selects a range using checkboxes and modifier-clicked previews', () => {
    render(<MemoryRouter><Example /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'View First' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Third' }), { shiftKey: true });
    expect(screen.getByRole('checkbox', { name: 'Select First' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Second' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Third' })).toBeChecked();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
  });
});
