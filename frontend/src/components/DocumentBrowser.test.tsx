import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, endpoints } from '../lib/api';
import DocumentBrowser from './DocumentBrowser';
import ViewGroupSettings from './ViewGroupSettings';

vi.mock('../lib/api', () => ({
  ApiError: class ApiError extends Error {
    status: number;
    details: unknown;
    constructor(message: string, status: number, details?: unknown) {
      super(message);
      this.status = status;
      this.details = details;
    }
  },
  endpoints: {
    documentViews: { browseCatalog: vi.fn(), browseDocuments: vi.fn(), browseIndicators: vi.fn(), groups: vi.fn(), saveGroups: vi.fn(), previewView: vi.fn(), createView: vi.fn(), updateView: vi.fn() },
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
    vi.mocked(endpoints.documentViews.browseIndicators).mockResolvedValue({ needs_attention: [42] });
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill', correspondent: 3 }], count: 21, next_page: 2,
    });
  });

  it('browses a view, submits refinements, pages, and links to the existing document and correspondent workflows', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Bill' })).toHaveAttribute('href', '/document-views/42');
    expect(await screen.findByText('Needs attention · Open OWL action')).toBeInTheDocument();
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
    render(<ViewGroupSettings />);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Invoices' }));
    await waitFor(() => expect(endpoints.documentViews.saveGroups).toHaveBeenCalledWith({ groups: [{ id: 'one', name: 'Household', view_ids: [] }] }));
    expect(await screen.findByText('Could not save groups')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Invoices' })).toBeChecked();
  });

  it('does not allow group edits if saved groups could not be loaded', async () => {
    vi.mocked(endpoints.documentViews.groups).mockRejectedValueOnce(new Error('Groups unavailable'));
    render(<ViewGroupSettings />);
    expect(await screen.findByText('Groups unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry loading groups' })).toBeEnabled();
    expect(endpoints.documentViews.saveGroups).not.toHaveBeenCalled();
  });

  it('switches presentation and clears an individual refinement', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    expect(screen.getByRole('link', { name: 'Manage view groups in Settings' })).toHaveAttribute('href', '/settings#view-groups');
    fireEvent.click(screen.getByRole('button', { name: 'Switch to list view' }));
    expect(screen.getByRole('button', { name: 'Switch to grid view' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Correspondent' }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear correspondent: Energy' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith(''));
  });

  it('shows a Paperless paid tag instead of the due date without asserting payment', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [], correspondents: [], document_types: [], tags: [{ id: 8, name: 'PAID', colour: '#228855' }],
    });
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill', tags: [8], display_fields: [{ label: 'Due date', value: '2026-03-20' }] }],
      count: 1, next_page: null,
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByText('PAID tag in Paperless')).toBeInTheDocument();
    expect(screen.queryByText('Due date: 2026-03-20')).not.toBeInTheDocument();
  });

  it('shows an explicit fallback when a document thumbnail fails', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    const preview = await screen.findByRole('link', { name: 'Open Bill in document review' });
    const image = preview.querySelector('img');
    expect(image).not.toBeNull();
    fireEvent.error(image!);
    expect(screen.getByText('Preview unavailable')).toBeInTheDocument();
  });

  it('previews and creates a view from the active refinements', async () => {
    vi.mocked(endpoints.documentViews.previewView).mockResolvedValue({
      source_id: null, revision: null, can_update: null, writes_enabled: true,
      filter_rules: [{ rule_type: 20, value: 'electric' }], sort_field: 'created', sort_reverse: true,
    });
    vi.mocked(endpoints.documentViews.createView).mockResolvedValue({ id: 8, name: 'Electric' });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search all documents' }), { target: { value: 'electric' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), { target: { value: '-created' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save as view' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'View name' }), { target: { value: 'Electric' } });
    expect(endpoints.documentViews.previewView).toHaveBeenCalledWith({ search: 'electric', ordering: '-created' });
    fireEvent.click(screen.getByRole('button', { name: 'Create view' }));
    await waitFor(() => expect(endpoints.documentViews.createView).toHaveBeenCalledWith({ search: 'electric', ordering: '-created', name: 'Electric' }));
    expect(await screen.findByText('Saved "Electric" in Paperless.')).toBeInTheDocument();
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('saved_view=8'));
  });

  it('requires confirmed permission and a revision before updating a view', async () => {
    vi.mocked(endpoints.documentViews.previewView).mockResolvedValueOnce({
      source_id: 7, revision: 'revision', can_update: false, writes_enabled: true, filter_rules: [], sort_field: 'created', sort_reverse: true,
    }).mockResolvedValueOnce({
      source_id: 7, revision: 'revision', can_update: true, writes_enabled: true, filter_rules: [], sort_field: 'created', sort_reverse: true,
    });
    vi.mocked(endpoints.documentViews.updateView).mockRejectedValue(new ApiError('The Paperless view changed; preview it again before saving', 409, { error: { code: 'saved_view_changed' } }));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Invoices' }));
    fireEvent.click(screen.getByRole('button', { name: 'Update view' }));
    expect(await screen.findByText('Paperless did not confirm permission to update this view.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save updates' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Update view' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save updates' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Save updates' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The Paperless view changed');
    expect(endpoints.documentViews.updateView).toHaveBeenCalledWith(7, { expected_revision: 'revision' });
    expect(screen.getByRole('button', { name: 'Save updates' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Preview again' })).toBeEnabled();
  });

  it('prevents an immediate retry after an unconfirmed write', async () => {
    vi.mocked(endpoints.documentViews.previewView).mockResolvedValue({
      source_id: null, revision: null, can_update: null, writes_enabled: true, filter_rules: [], sort_field: 'created', sort_reverse: true,
    });
    vi.mocked(endpoints.documentViews.createView).mockRejectedValue(new ApiError('Write unconfirmed.', 502, { error: { code: 'paperless_write_unconfirmed' } }));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Save as view' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'View name' }), { target: { value: 'Bills' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create view' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Check Paperless before trying again.');
    expect(screen.getByRole('button', { name: 'Create view' })).toBeDisabled();
  });
});
