import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceNavigationProvider } from '../components/document-workspace/WorkspaceNavigationGuard';
import { endpoints } from '../lib/api';
import BrowseDocumentDetail, { BrowseDocument } from './BrowseDocumentDetail';

vi.mock('../lib/api', () => ({
  endpoints: {
    intake: { documentCore: vi.fn(), documentActions: vi.fn(), createAction: vi.fn() },
    actionQueue: { updateAction: vi.fn() },
    documents: { previewUrl: (id: number) => `/preview/${id}` },
  },
}));
vi.mock('../hooks/useOcrSummary', () => ({ useOcrSummary: () => ({}) }));
vi.mock('../components/document-workspace/DocumentDetailsEditor', () => ({
  default: ({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) =>
    <button onClick={() => onDirtyChange(true)}>Edit details</button>,
}));
vi.mock('../components/document-workspace/tabs/DocumentActionsTab', () => ({
  default: ({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) =>
    <button onClick={() => onDirtyChange(true)}>Edit action</button>,
}));
vi.mock('../components/document-workspace/tabs/DocumentOcrTab', () => ({ default: () => <p>OCR content</p> }));
vi.mock('../components/DocumentRelationshipsPanel', () => ({ default: () => <p>Related content</p> }));
vi.mock('../components/DocumentNotesHistory', () => ({
  default: ({ mode, onDirtyChange }: { mode: string; onDirtyChange?: (dirty: boolean) => void }) =>
    <button onClick={() => onDirtyChange?.(true)}>{mode === 'notes' ? 'Edit note' : 'History content'}</button>,
}));

function openDocument() {
  const router = createMemoryRouter([{
    path: '/', element: <WorkspaceNavigationProvider><BrowseDocumentDetail /></WorkspaceNavigationProvider>,
    children: [],
  }, {
    path: '/document-views/:documentId', element: <WorkspaceNavigationProvider><BrowseDocumentDetail /></WorkspaceNavigationProvider>,
  }, { path: '/document-views', element: <p>Browse results</p> }], {
    initialEntries: ['/document-views', '/document-views/42?saved_view=7&page=2'], initialIndex: 1,
  });
  render(<RouterProvider router={router} />);
  return router;
}

describe('BrowseDocumentDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({
      document: { id: 42, title: 'Bill', created: '2025-01-02', correspondent: 3, document_type: 4 },
      taxonomies: { correspondents: [{ id: 3, name: 'Energy' }], document_types: [{ id: 4, name: 'Invoice' }] },
    });
    vi.mocked(endpoints.intake.documentActions).mockResolvedValue({ actions: [] });
  });

  it('preserves browser state and exposes correspondent and workflow tabs', async () => {
    openDocument();
    expect(await screen.findByText('Bill')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to documents' })).toHaveAttribute('href', '/document-views?saved_view=7&page=2');
    expect(screen.getByRole('link', { name: 'Energy' })).toHaveAttribute('href', '/sources/3');
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    expect(screen.getByText('Related content')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'OCR' }));
    expect(screen.getByText('OCR content')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Actions' }));
    expect(screen.getByText('Edit action')).toBeInTheDocument();
  });

  it('prevents tab changes and browser Back while an editor is dirty', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const router = openDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit details' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Actions' }));
    expect(screen.getByText('Save or discard your changes before switching tabs.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit details' })).toBeInTheDocument();
    await router.navigate(-1);
    await waitFor(() => expect(confirm).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Edit details' })).toBeInTheDocument();
    confirm.mockRestore();
  });

  it('protects action drafts before switching tabs or leaving the document', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    openDocument();
    await screen.findByText('Bill');
    fireEvent.click(screen.getByRole('tab', { name: 'Actions' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit action' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getByRole('button', { name: 'Edit action' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Energy' }));
    expect(confirm).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Edit action' })).toBeInTheDocument();
    confirm.mockRestore();
  });

  it('provides separate notes and history tabs and protects note drafts', async () => {
    openDocument();
    await screen.findByText('Bill');
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.getByRole('button', { name: 'History content' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Notes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit note' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getByText('Save or discard your changes before switching tabs.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit note' })).toBeInTheDocument();
  });

  it('reports an embedded note draft to the split-view navigation guard', async () => {
    const onDirtyChange = vi.fn();
    const router = createMemoryRouter([{
      path: '/', element: <WorkspaceNavigationProvider><BrowseDocument documentId={42} embedded onDirtyChange={onDirtyChange} /></WorkspaceNavigationProvider>,
    }]);
    const { unmount } = render(<RouterProvider router={router} />);
    await screen.findByText('Bill');
    fireEvent.click(screen.getByRole('tab', { name: 'Notes' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit note' }));
    await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(true));
    unmount();
    expect(onDirtyChange).toHaveBeenLastCalledWith(false);
  });
});
