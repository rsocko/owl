import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import DocumentBrowser from './DocumentBrowser';

vi.mock('../lib/api', () => ({
  endpoints: {
    documentViews: { browseCatalog: vi.fn(), browseDocuments: vi.fn(), groups: vi.fn(), saveGroups: vi.fn() },
    documents: { thumbnailUrl: (id: number) => `/thumb/${id}` },
  },
}));

describe('DocumentBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [{ id: 7, name: 'Invoices' }],
      correspondents: [{ id: 3, name: 'Energy' }], document_types: [], tags: [],
    });
    vi.mocked(endpoints.documentViews.groups).mockResolvedValue({ groups: [{ id: 'one', name: 'Household', view_ids: [7] }] });
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill', correspondent: 3 }], count: 21, next_page: 2,
    });
  });

  it('browses a view, submits refinements, pages, and links to the existing document and correspondent workflows', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Bill' })).toHaveAttribute('href', '/document-views/42');
    expect(screen.getByRole('link', { name: 'Energy' })).toHaveAttribute('href', '/sources/3');
    fireEvent.click(await screen.findByRole('button', { name: 'Invoices' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('saved_view=7'));
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search within Invoices' }), { target: { value: 'electric' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('saved_view=7&search=electric'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('saved_view=7&search=electric&page=2'));
  });

  it('reports unsupported refinements instead of displaying stale results', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValueOnce({
      results: [{ id: 42, title: 'Bill' }], count: 1, next_page: null,
    }).mockRejectedValueOnce(new Error('This combination is not supported.'));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(await screen.findByRole('button', { name: 'Invoices' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('This combination is not supported.');
    expect(screen.queryByRole('link', { name: 'Bill' })).not.toBeInTheDocument();
  });

  it('persists view group membership and retains errors', async () => {
    vi.mocked(endpoints.documentViews.saveGroups).mockRejectedValueOnce(new Error('Could not save groups'));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Manage view groups' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Invoices' }));
    await waitFor(() => expect(endpoints.documentViews.saveGroups).toHaveBeenCalledWith({ groups: [{ id: 'one', name: 'Household', view_ids: [] }] }));
    expect(await screen.findByText('Could not save groups')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Invoices' })).toBeChecked();
  });

  it('does not allow group edits if saved groups could not be loaded', async () => {
    vi.mocked(endpoints.documentViews.groups).mockRejectedValueOnce(new Error('Groups unavailable'));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByText('View groups: Groups unavailable')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Manage view groups' })).toBeDisabled();
    expect(endpoints.documentViews.saveGroups).not.toHaveBeenCalled();
  });

  it('shows an explicit fallback when a document thumbnail fails', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    const preview = await screen.findByRole('link', { name: 'Open Bill in document review' });
    const image = preview.querySelector('img');
    expect(image).not.toBeNull();
    fireEvent.error(image!);
    expect(screen.getByText('Preview unavailable')).toBeInTheDocument();
  });
});
