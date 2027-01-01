import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentBrowser from '../components/DocumentBrowser';
import { WorkspaceNavigationProvider } from '../components/document-workspace/WorkspaceNavigationGuard';
import { endpoints } from '../lib/api';
import BrowseDocumentDetail from './BrowseDocumentDetail';

vi.mock('../lib/api', () => ({
  ApiError: class extends Error {},
  api: { get: vi.fn().mockResolvedValue({ events: [] }) },
  endpoints: {
    intake: {
      documentCore: vi.fn(), documentSuggestions: vi.fn(), documentActions: vi.fn(),
      savedCheckExtraction: vi.fn().mockResolvedValue({ result: null, stale: false }),
      documentRelationships: vi.fn().mockResolvedValue({ relationships: [] }), saveDocument: vi.fn(),
    },
    actionQueue: { updateAction: vi.fn() },
    documents: { previewUrl: (id: number) => `/preview/${id}`, thumbnailUrl: (id: number) => `/thumb/${id}` },
    documentViews: {
      browseDocuments: vi.fn(), browseCatalog: vi.fn(), browseIndicators: vi.fn(), groups: vi.fn(),
      fieldSettings: vi.fn().mockResolvedValue({ detail_default: [], detail_default_configured: false, detail_document_types: [] }),
    },
    ocrQuality: { indicators: vi.fn().mockResolvedValue({ assessments: [] }) },
  },
}));
vi.mock('../hooks/useOcrSummary', async (importOriginal) => ({
  ...await importOriginal<typeof import('../hooks/useOcrSummary')>(),
  useOcrSummary: () => ({}),
}));
vi.mock('../components/document-workspace/DocumentPreviewPane', () => ({ default: () => null }));

describe('document save and next navigation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: { getItem: () => null, setItem: vi.fn() },
    });
    let title = 'Document 42';
    vi.mocked(endpoints.intake.documentCore).mockImplementation(async (id) => ({
      document: { id, title: id === 42 ? title : `Document ${id}`, modified: id === 42 && title !== 'Document 42' ? 'v2' : 'v1', review_fields: [] },
      taxonomies: { correspondents: [], document_types: [], storage_paths: [], tags: [], custom_fields: [] },
      write_enabled: true, analysis: { status: 'fresh' },
    }));
    vi.mocked(endpoints.intake.saveDocument).mockImplementation(async (_id, body) => {
      title = (body as { metadata: { title: string } }).metadata.title;
      return { warnings: [] };
    });
    vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValue({
      suggestions: [], suggestion_sources: {}, dismissed_suggestions: [], cached: false, has_snapshot: false, stale: false,
    });
    vi.mocked(endpoints.intake.documentActions).mockResolvedValue({ actions: [] });
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [], correspondents: [], document_types: [], tags: [],
    });
    vi.mocked(endpoints.documentViews.groups).mockResolvedValue({ groups: [] });
    vi.mocked(endpoints.documentViews.browseIndicators).mockResolvedValue({ needs_attention: [] });
  });

  it.each(['same page', 'next page'])('saves and advances in split view on the %s without warning', async (where) => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockImplementation(async (query) => query.includes('page=2')
      ? { results: [{ id: 43, title: 'Document 43' }], count: 2, next_page: null }
      : { results: [{ id: 42, title: 'Document 42' }, ...(where === 'same page' ? [{ id: 43, title: 'Document 43' }] : [])], count: 2, next_page: where === 'next page' ? 2 : null });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const router = createMemoryRouter([{
      path: '/', element: <WorkspaceNavigationProvider><Outlet /></WorkspaceNavigationProvider>,
      children: [{ index: true, element: <DocumentBrowser /> }],
    }]);
    render(<RouterProvider router={router} />);
    await screen.findByRole('link', { name: 'Document 42' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Title: Document 42' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Saved title' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose save action' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    await screen.findByRole('button', { name: 'Edit Title: Document 43' }, { timeout: 5000 });
    expect(confirm).not.toHaveBeenCalled();
    expect(endpoints.intake.saveDocument).toHaveBeenCalledWith(42, expect.objectContaining({
      metadata: { title: 'Saved title' },
    }));
    confirm.mockRestore();
  }, 10000);

  it('saves and advances in the full document view without warning', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42 }, { id: 43 }], count: 2, next_page: null,
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const router = createMemoryRouter([{
      path: '/', element: <WorkspaceNavigationProvider><Outlet /></WorkspaceNavigationProvider>,
      children: [{ path: 'document-views/:documentId', element: <BrowseDocumentDetail /> }],
    }], { initialEntries: ['/document-views/42?browse_context=1'] });
    render(<RouterProvider router={router} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Title: Document 42' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Saved title' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose save action' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    await waitFor(() => expect(router.state.location.pathname).toBe('/document-views/43'), { timeout: 5000 });
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  }, 10000);
});
