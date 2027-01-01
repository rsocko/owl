import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceNavigationProvider } from '../components/document-workspace/WorkspaceNavigationGuard';
import { endpoints } from '../lib/api';
import BrowseDocumentDetail, { BrowseDocument } from './BrowseDocumentDetail';

vi.mock('../lib/api', () => ({
  api: { get: vi.fn().mockResolvedValue({ events: [] }) },
  endpoints: {
    intake: { documentCore: vi.fn(), documentActions: vi.fn(), documentRelationships: vi.fn().mockResolvedValue({ relationships: [] }), createAction: vi.fn() },
    actionQueue: { updateAction: vi.fn() },
    documents: {
      previewUrl: (id: number) => `/preview/${id}`, thumbnailUrl: (id: number) => `/thumb/${id}`,
      deletionImpact: vi.fn().mockResolvedValue({ series: [], periods: [] }), delete: vi.fn().mockResolvedValue({}),
    },
    documentViews: { browseDocuments: vi.fn() },
  },
}));
vi.mock('../hooks/useOcrSummary', async (importOriginal) => ({
  ...await importOriginal<typeof import('../hooks/useOcrSummary')>(),
  useOcrSummary: () => ({}),
}));
vi.mock('../components/document-workspace/DocumentDetailsEditor', () => ({
  default: ({ onDirtyChange, onSaveAndNext, canSaveAndNext }: {
    onDirtyChange: (dirty: boolean) => void; onSaveAndNext?: () => void; canSaveAndNext?: boolean;
  }) => <>
    <button onClick={() => onDirtyChange(true)}>Edit details</button>
    {onSaveAndNext ? <button disabled={!canSaveAndNext} onClick={() => {
      onDirtyChange(false);
      onSaveAndNext();
    }}>Finish save and next</button> : null}
  </>,
}));
vi.mock('../components/document-workspace/tabs/DocumentActionsTab', () => ({
  default: ({ onDirtyChange }: { onDirtyChange: (dirty: boolean) => void }) =>
    <button onClick={() => onDirtyChange(true)}>Edit action</button>,
}));
vi.mock('../components/document-workspace/SharedQuickTriage', () => ({
  default: ({ core, onDirtyChange }: { core: { document: { id: number } }; onDirtyChange: (dirty: boolean) => void }) =>
    <div>Quick triage document {core.document.id}
      <button onClick={() => onDirtyChange(true)}>Pending quick save</button>
      <button onClick={() => onDirtyChange(false)}>Finish quick save</button>
    </div>,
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
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42 }], count: 1, next_page: null,
    });
  });

  it('opens quick triage in place and preserves the previous tab and browse context', async () => {
    const router = openDocument();
    await screen.findByText('Bill');
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    fireEvent.click(screen.getByRole('button', { name: /Quick triage/ }));
    expect(screen.getByText('Quick triage document 42')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Pending quick save'));
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    expect(screen.getByText('Quick triage document 42')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Finish quick save'));
    fireEvent.keyDown(document.body, { key: 'q' });
    expect(screen.getByText('Related content')).toBeInTheDocument();
    expect(router.state.location.search).toBe('?saved_view=7&page=2');
  });

  it('preserves browser state and exposes correspondent and workflow tabs', async () => {
    openDocument();
    expect(await screen.findByText('Bill')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to documents' })).toHaveAttribute('href', '/document-views?saved_view=7&page=2');
    const header = screen.getByRole('heading', { name: 'Bill' }).closest('header')!;
    expect(within(header).getByRole('link', { name: 'Back to documents' })).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: 'Previous document' })).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: 'Next document' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Energy' })).toHaveAttribute('href', '/correspondents-home/3');
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    expect(screen.getByText('Related content')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'OCR' }));
    expect(screen.getByText('OCR content')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Actions' }));
    expect(screen.getByText('Edit action')).toBeInTheDocument();
  });

  it('does not duplicate the editable fields as a read-only summary', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{
        id: 42,
        detail_fields_configured: true,
        detail_fields: [
          { label: 'Account number', value: '4821', group_id: 'account', group_name: 'Account' },
          { label: 'New field', value: 'Value', group_id: 'other', group_name: 'Other fields' },
        ],
      }],
      count: 1,
      next_page: null,
    });

    openDocument();

    expect(await screen.findByText('Edit details')).toBeInTheDocument();
    expect(screen.queryByRole('region', { name: 'Configured Paperless fields' })).not.toBeInTheDocument();
    expect(screen.queryByText('Account number')).not.toBeInTheDocument();
  });

  it('opens the related tab when following a period-review link', async () => {
    const router = createMemoryRouter([{
      path: '/document-views/:documentId', element: <WorkspaceNavigationProvider><BrowseDocumentDetail /></WorkspaceNavigationProvider>,
    }], { initialEntries: ['/document-views/42?tab=related'] });
    render(<RouterProvider router={router} />);
    expect(await screen.findByText('Related content')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Related' })).toHaveAttribute('aria-selected', 'true');
  });

  it.each([
    { path: '/document-views/42', results: [{ id: 42 }, { id: 43 }] },
    { path: '/document-views/42?tab=related', results: [{ id: 43 }] },
  ])('does not offer browse navigation for direct link $path', async ({ path, results }) => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({ results, count: results.length, next_page: null });
    const router = createMemoryRouter([{
      path: '/document-views/:documentId', element: <WorkspaceNavigationProvider><BrowseDocumentDetail /></WorkspaceNavigationProvider>,
    }], { initialEntries: [path] });
    render(<RouterProvider router={router} />);
    await screen.findByText('Bill');
    expect(endpoints.documentViews.browseDocuments).not.toHaveBeenCalled();
    expect(screen.queryByRole('navigation', { name: 'Document navigation' })).not.toBeInTheDocument();
    expect(screen.queryByText(/no longer on this results page/)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not require a browse lookup for a direct link', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockRejectedValue(new Error('Paperless unavailable'));
    const router = createMemoryRouter([{
      path: '/document-views/:documentId', element: <WorkspaceNavigationProvider><BrowseDocumentDetail /></WorkspaceNavigationProvider>,
    }], { initialEntries: ['/document-views/42'] });
    render(<RouterProvider router={router} />);
    await screen.findByText('Bill');
    expect(endpoints.documentViews.browseDocuments).not.toHaveBeenCalled();
    expect(screen.queryByRole('navigation', { name: 'Document navigation' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Navigation unavailable/)).not.toBeInTheDocument();
  });

  it('hides navigation when a browse result has no adjacent documents', async () => {
    const router = createMemoryRouter([{
      path: '/document-views/:documentId', element: <WorkspaceNavigationProvider><BrowseDocumentDetail /></WorkspaceNavigationProvider>,
    }], { initialEntries: ['/document-views/42?browse_context=1'] });
    render(<RouterProvider router={router} />);
    await screen.findByText('Bill');
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenCalledWith(''));
    expect(screen.queryByRole('navigation', { name: 'Document navigation' })).not.toBeInTheDocument();
    expect(screen.queryByText(/no longer on this results page/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to documents' })).toHaveAttribute('href', '/document-views');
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

  it('does not offer delete over unsaved edits', async () => {
    openDocument();
    fireEvent.click(await screen.findByText('Edit details'));
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
  });

  it('returns to the results once the document is deleted', async () => {
    const router = openDocument();
    await screen.findByText('Bill');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    expect(endpoints.documents.delete).not.toHaveBeenCalled();
    const dialog = screen.getByRole('dialog', { name: 'Delete document #42?' });
    const confirm = within(dialog).getByRole('button', { name: 'Delete' });
    await waitFor(() => expect(confirm).toBeEnabled());
    fireEvent.click(confirm);
    await waitFor(() => expect(router.state.location.pathname).toBe('/document-views'));
    expect(endpoints.documents.delete).toHaveBeenCalledWith(42, 'document_workspace');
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

  it('navigates through filtered results across pages and disables navigation for unsaved changes', async () => {
    vi.mocked(endpoints.intake.documentCore).mockImplementation(async (id) => ({
      document: { id, title: `Document ${id}` },
      taxonomies: { correspondents: [], document_types: [] },
    }));
    vi.mocked(endpoints.documentViews.browseDocuments).mockImplementation(async (query) => query.includes('page=3')
      ? { results: [{ id: 44 }, { id: 45 }], count: 4, next_page: null }
      : { results: [{ id: 42 }, { id: 43 }], count: 4, next_page: 3 });
    const router = openDocument();
    await screen.findByText('Document 42');
    const next = await screen.findByRole('button', { name: 'Next document' });
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    await waitFor(() => expect(router.state.location.pathname).toBe('/document-views/43'));
    expect(await screen.findByText('Document 43')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/document-views/44'));
    expect(router.state.location.search).toBe('?saved_view=7&page=3');
    await screen.findByText('Document 44');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Previous document' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Previous document' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/document-views/43'));
    await screen.findByText('Document 43');
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    expect(screen.getByRole('button', { name: 'Previous document' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next document' })).toBeDisabled();
  });

  it('advances across results pages after saved details clear the navigation guard', async () => {
    vi.mocked(endpoints.intake.documentCore).mockImplementation(async (id) => ({
      document: { id, title: `Document ${id}` },
      taxonomies: { correspondents: [], document_types: [] },
    }));
    vi.mocked(endpoints.documentViews.browseDocuments).mockImplementation(async (query) => query.includes('page=3')
      ? { results: [{ id: 43 }], count: 2, next_page: null }
      : { results: [{ id: 42 }], count: 2, next_page: 3 });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const router = openDocument();
    await screen.findByText('Document 42');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Finish save and next' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish save and next' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/document-views/43'));
    expect(router.state.location.search).toBe('?saved_view=7&page=3');
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('advances embedded results after the saved draft clears', async () => {
    const onNext = vi.fn();
    const router = createMemoryRouter([{
      path: '/', element: <WorkspaceNavigationProvider><BrowseDocument documentId={42} embedded
        onDirtyChange={vi.fn()} navigation={{ previous: false, next: true, onPrevious: vi.fn(), onNext }} /></WorkspaceNavigationProvider>,
    }]);
    render(<RouterProvider router={router} />);
    await screen.findByText('Bill');
    const header = screen.getByRole('heading', { name: 'Bill' }).closest('header')!;
    expect(within(header).getByRole('button', { name: 'Next document' })).toBeInTheDocument();
    expect(within(header).queryByRole('link', { name: 'Back to documents' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Finish save and next' }));
    await waitFor(() => expect(onNext).toHaveBeenCalledTimes(1));
  });

  it('reports when the document is missing from the current results page', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({ results: [], count: 0, next_page: null });
    openDocument();
    const notice = await screen.findByText(/This document is no longer on this results page/);
    expect(notice.closest('[role="status"]')).toBeInTheDocument();
    expect(notice).toHaveTextContent('no longer on this results page');
    expect(within(notice).getByRole('link', { name: 'Back to documents' })).toHaveAttribute('href', '/document-views?saved_view=7&page=2');
    expect(screen.queryByRole('navigation', { name: 'Document navigation' })).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('keeps explicit browse context across pages without passing it to the browse API', async () => {
    vi.mocked(endpoints.intake.documentCore).mockImplementation(async (id) => ({
      document: { id, title: `Document ${id}` },
      taxonomies: { correspondents: [], document_types: [] },
    }));
    vi.mocked(endpoints.documentViews.browseDocuments).mockImplementation(async (query) => query === 'page=2'
      ? { results: [{ id: 43 }], count: 2, next_page: null }
      : { results: [{ id: 42 }], count: 2, next_page: 2 });
    const router = createMemoryRouter([{
      path: '/document-views/:documentId', element: <WorkspaceNavigationProvider><BrowseDocumentDetail /></WorkspaceNavigationProvider>,
    }], { initialEntries: ['/document-views/42?browse_context=1'] });
    render(<RouterProvider router={router} />);
    const next = await screen.findByRole('button', { name: 'Next document' });
    fireEvent.click(next);
    await screen.findByText('Document 43');
    expect(router.state.location.search).toBe('?browse_context=1&page=2');
    expect(endpoints.documentViews.browseDocuments).toHaveBeenCalledWith('page=2');
    expect(screen.getByRole('link', { name: 'Back to documents' })).toHaveAttribute('href', '/document-views?page=2');
  });

  it('retries a failed results lookup', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockRejectedValueOnce(new Error('Paperless unavailable'))
      .mockResolvedValueOnce({ results: [{ id: 42 }, { id: 43 }], count: 2, next_page: null });
    openDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry navigation' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('retries the failed adjacent page rather than reloading the current page', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments)
      .mockResolvedValueOnce({ results: [{ id: 42 }], count: 2, next_page: 3 })
      .mockRejectedValueOnce(new Error('Paperless unavailable'))
      .mockResolvedValueOnce({ results: [{ id: 43 }], count: 2, next_page: null });
    const router = openDocument();
    await screen.findByText('Bill');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry navigation' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/document-views/43'));
    expect(router.state.location.search).toBe('?saved_view=7&page=3');
  });

  it('offers to return to results when an adjacent page is empty', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments)
      .mockResolvedValueOnce({ results: [{ id: 42 }], count: 2, next_page: 3 })
      .mockResolvedValueOnce({ results: [], count: 1, next_page: null });
    openDocument();
    await screen.findByText('Bill');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    const notice = await screen.findByText(/The adjacent results page is empty/);
    expect(within(notice).getByRole('link', { name: 'Back to documents' })).toHaveAttribute('href', '/document-views?saved_view=7&page=2');
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('does not navigate if edits begin while an adjacent page is loading', async () => {
    let finishPage!: (value: { results: { id: number }[]; count: number; next_page: null }) => void;
    vi.mocked(endpoints.documentViews.browseDocuments)
      .mockResolvedValueOnce({ results: [{ id: 42 }], count: 2, next_page: 3 })
      .mockReturnValueOnce(new Promise((resolve) => { finishPage = resolve; }));
    const router = openDocument();
    await screen.findByText('Bill');
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit details' }));
    finishPage({ results: [{ id: 43 }], count: 2, next_page: null });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next document' })).toBeDisabled());
    expect(router.state.location.pathname).toBe('/document-views/42');
  });
});
