import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, endpoints } from '../lib/api';
import { operations } from '../lib/operations';
import DocumentBrowser from './DocumentBrowser';
import { CurrencySettingsProvider } from './CurrencySettings';
import ViewGroupSettings from './ViewGroupSettings';
import { pickTag } from './tags/testUtils';

vi.mock('../pages/BrowseDocumentDetail', () => ({
  BrowseDocument: ({ documentId, onDirtyChange, navigation }: {
    documentId: number; onDirtyChange: (dirty: boolean) => void;
    navigation?: { previous: boolean; next: boolean; onPrevious: () => void; onNext: () => void };
  }) => <div>Document details {documentId}<button onClick={() => onDirtyChange(true)}>Edit document</button>
    <button disabled={!navigation?.previous} onClick={navigation?.onPrevious}>Previous document</button>
    <button disabled={!navigation?.next} onClick={navigation?.onNext}>Next document</button></div>,
}));

vi.mock('./document-workspace/DocumentComparisonDialog', () => ({
  default: ({ documentId, otherId, candidates, onDeleted, onClose }: {
    documentId: number; otherId: number; candidates: number[];
    onDeleted?: (id: number) => void; onClose: () => void;
  }) => <div role="dialog">Comparing {documentId} with {otherId}; choices {candidates.join(', ')}
    <button onClick={() => onDeleted?.(otherId)}>Delete compared document</button>
    <button onClick={onClose}>Close comparison</button></div>,
}));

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
    currencySettings: { get: vi.fn(), update: vi.fn() },
    documentViews: { browseCatalog: vi.fn(), browseDocuments: vi.fn(), browseIndicators: vi.fn(), browseGroupingValues: vi.fn(), browseStoragePaths: vi.fn(), bulkCustomFields: vi.fn(), bulkEdit: vi.fn(), bulkEditTask: vi.fn(), groups: vi.fn(), saveGroups: vi.fn(), previewView: vi.fn(), createView: vi.fn(), updateView: vi.fn() },
    ocrQuality: { indicators: vi.fn() },
    documentSources: { series: vi.fn(), addSeriesMembers: vi.fn() },
    intake: { documentSuggestions: vi.fn(), documentCore: vi.fn(), refresh: vi.fn(), extractCheck: vi.fn() },
    documents: { thumbnailUrl: (id: number) => `/thumb/${id}` },
  },
}));

describe('DocumentBrowser', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    for (const notice of operations.snapshot()) operations.dismiss(notice.id);
    sessionStorage.clear();
    vi.mocked(endpoints.documentViews.bulkCustomFields).mockResolvedValue({ custom_fields: [] });
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [{ id: 7, name: 'Invoices' }],
      correspondents: [{ id: 3, name: 'Energy' }], document_types: [], tags: [],
      paperless_browser_url: 'https://paperless.test',
    });
    vi.mocked(endpoints.documentViews.groups).mockResolvedValue({ groups: [{ id: 'one', name: 'Household', view_ids: [7] }] });
    vi.mocked(endpoints.documentViews.browseIndicators).mockResolvedValue({ needs_attention: [42] });
    vi.mocked(endpoints.ocrQuality.indicators).mockResolvedValue({ assessments: [] });
    vi.mocked(endpoints.documentViews.browseGroupingValues).mockResolvedValue({ values: {} });
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([]);
    vi.mocked(endpoints.documentSources.addSeriesMembers).mockResolvedValue({} as never);
    vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValue({});
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({ document: { modified: '2025-01-01T00:00:00Z' } });
    vi.mocked(endpoints.intake.refresh).mockResolvedValue({});
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill', correspondent: 3 }], count: 21, next_page: 2,
    });
  });

  it('matches document loading placeholders to the selected layout', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(screen.getByRole('status', { name: 'Loading documents…' })).toHaveClass('loading-skeleton-cards');
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    expect(screen.getByRole('status', { name: 'Loading documents…' })).toHaveClass('loading-skeleton-documents');
  });

  it('shows OCR concerns separately from action indicators in grid, list, and split views', async () => {
    vi.mocked(endpoints.ocrQuality.indicators).mockResolvedValue({
      assessments: [{ document_id: 42, review_status: 'UNCERTAIN' }],
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByText('OCR needs review')).toBeInTheDocument();
    expect(screen.getByText('Needs attention · Open OWL action')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    expect(await screen.findByText('OCR needs review')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    expect(await screen.findByText('OCR needs review')).toBeInTheDocument();
  });

  it('reports an OCR indicator failure without hiding action indicators', async () => {
    vi.mocked(endpoints.ocrQuality.indicators).mockRejectedValueOnce(new Error('Unavailable'));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByText(/OCR indicators are unavailable/)).toBeInTheDocument();
    expect(await screen.findByText('Needs attention · Open OWL action')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry OCR indicators' }));
    await waitFor(() => expect(screen.queryByText(/OCR indicators are unavailable/)).not.toBeInTheDocument());
  });

  it('keeps a refreshed assessment when an older indicator request finishes later', async () => {
    let finish!: (value: { assessments: Array<{ document_id: number; review_status: string }> }) => void;
    vi.mocked(endpoints.ocrQuality.indicators).mockImplementationOnce(() => new Promise((resolve) => {
      finish = resolve;
    }));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    await waitFor(() => expect(endpoints.ocrQuality.indicators).toHaveBeenCalled());
    act(() => {
      window.dispatchEvent(new CustomEvent('owl-ocr-assessment-updated', {
        detail: { document_id: 42, review_status: 'FAILED' },
      }));
    });
    expect(await screen.findByText('OCR needs review')).toBeInTheDocument();
    await act(async () => finish({ assessments: [{ document_id: 42, review_status: 'GOOD' }] }));
    expect(screen.getByText('OCR needs review')).toBeInTheDocument();
    act(() => {
      window.dispatchEvent(new CustomEvent('owl-ocr-assessment-updated', {
        detail: { document_id: 42, review_status: 'GOOD' },
      }));
    });
    expect(screen.queryByText('OCR needs review')).not.toBeInTheDocument();
  });

  it('browses a view, submits refinements, pages, and links to the existing document and correspondent workflows', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Bill' })).toHaveAttribute('href', '/document-views/42?browse_context=1');
    expect(await screen.findByText('Needs attention · Open OWL action')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Energy' })).toHaveAttribute('href', '/correspondents-home/3');
    fireEvent.click(await screen.findByRole('button', { name: 'Invoices' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('saved_view=7'));
    expect(screen.getByRole('link', { name: 'Bill' })).toHaveAttribute('href', '/document-views/42?saved_view=7&browse_context=1');
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search within Invoices' }), { target: { value: 'electric' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('saved_view=7&search=electric'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('saved_view=7&search=electric&page=2'));
  });

  it('selects only the current list page and assigns its documents to a reviewed series', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [
        { id: 42, title: 'Bill', correspondent: 3 },
        { id: 43, title: 'Statement', correspondent: 3 },
      ], count: 21, next_page: 2,
    });
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{
      id: 'series-1', name: 'Checking', source_correspondent_id: 3, kind: 'statement',
      document_ids: [], membership_revision: 1, created_at: '', updated_at: '',
    }]);
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'List view' }));
    expect(await screen.findByRole('checkbox', { name: 'Select Bill' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select page' }));
    expect(await screen.findByRole('combobox', { name: 'Assign selected documents to series' })).toHaveValue('');
    fireEvent.change(screen.getByRole('combobox', { name: 'Assign selected documents to series' }), { target: { value: 'series-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Assign series' }));
    await waitFor(() => expect(endpoints.documentSources.addSeriesMembers).toHaveBeenCalledWith('series-1', [42, 43]));
    expect(await screen.findByRole('status')).toHaveTextContent('Added 2 documents to Checking.');
  });

  it('selects in grid and preserves the selection when switching to list', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    const checkbox = await screen.findByRole('checkbox', { name: 'Select Bill' });
    const grid = checkbox.closest('.browser-documents.grid');
    expect(grid).toBeInTheDocument();
    expect(grid).not.toHaveClass('has-selection');
    fireEvent.click(checkbox);
    expect(screen.getByText('1 selected on this page')).toBeInTheDocument();
    expect(grid).toHaveClass('has-selection');
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    expect(screen.getByRole('checkbox', { name: 'Select Bill' })).toBeChecked();
    expect(screen.queryByText('Select', { selector: 'label' })).not.toBeInTheDocument();
  });

  it('clears the current selection in grid and list views', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    const checkbox = await screen.findByRole('checkbox', { name: 'Select Bill' });
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(checkbox).not.toBeChecked();
    expect(screen.queryByRole('button', { name: 'Clear selection' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }));
    expect(screen.getByRole('checkbox', { name: 'Select Bill' })).not.toBeChecked();
  });

  it.each(['Grid', 'List'])('selects a visible range and toggles individual thumbnails in %s view', async (layout) => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Statement' }, { id: 44, title: 'Letter' }],
      count: 3, next_page: null,
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Open Bill in document review' });
    if (layout === 'List') fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    fireEvent.click(screen.getByRole('link', { name: 'Open Bill in document review' }), { ctrlKey: true });
    fireEvent.click(screen.getByRole('button', { name: 'Select Letter using thumbnail' }), { shiftKey: true });
    expect(screen.getByRole('checkbox', { name: 'Select Statement' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Letter' })).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Statement' }), { metaKey: true });
    expect(screen.getByRole('checkbox', { name: 'Select Statement' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Letter' }), { shiftKey: true });
    expect(screen.getByRole('checkbox', { name: 'Select Letter' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Bill' })).toBeChecked();
  });

  it('compares selected documents and retains the selection after closing', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Statement' }, { id: 44, title: 'Letter' }],
      count: 3, next_page: null,
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    const compare = await screen.findByRole('button', { name: 'Compare selected' });
    expect(compare).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Bill' }));
    expect(compare).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Statement' }));
    expect(compare).toBeEnabled();
    fireEvent.click(compare);
    expect(screen.getByRole('dialog')).toHaveTextContent('Comparing 42 with 43; choices 42, 43');
    fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Letter' }));
    fireEvent.click(compare);
    expect(screen.getByRole('dialog')).toHaveTextContent('Comparing 42 with 43; choices 42, 43, 44');
    fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
    expect(screen.getByRole('checkbox', { name: 'Select Bill' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Statement' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Letter' })).toBeChecked();
  });

  it('reloads the list and drops the selection when a compared document is deleted', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Statement' }], count: 2, next_page: null,
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Statement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Compare selected' }));
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill' }], count: 1, next_page: null,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Delete compared document' }));
    await waitFor(() => expect(screen.queryByRole('checkbox', { name: 'Select Statement' })).not.toBeInTheDocument());
    expect(screen.getByText('1 selected on this page')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
  });

  it.each(['Grid', 'List'])('toggles thumbnail selection in %s view and restores open behavior', async (layout) => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Statement' }], count: 2, next_page: null,
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Open Bill in document review' })).toHaveAttribute('href', '/document-views/42?browse_context=1');
    if (layout === 'List') fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Bill' }));
    expect(screen.getByRole('link', { name: 'Bill' })).toHaveAttribute('href', '/document-views/42?browse_context=1');
    const statement = screen.getByRole('button', { name: 'Select Statement using thumbnail' });
    expect(statement).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(statement);
    expect(screen.getByRole('checkbox', { name: 'Select Statement' })).toBeChecked();
    expect(statement).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Select Bill using thumbnail' }));
    expect(screen.getByRole('checkbox', { name: 'Select Bill' })).not.toBeChecked();
    statement.focus();
    fireEvent.click(statement);
    expect(screen.getByRole('link', { name: 'Open Statement in document review' })).toHaveFocus();
    expect(screen.getByText('0 selected on this page')).toBeInTheDocument();
  });

  it('warns about other document types and reports each batch result without blocking them', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [], correspondents: [], document_types: [{ id: 1, name: 'Check-Paid' }, { id: 2, name: 'Letter' }], tags: [],
    });
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Check', document_type: 1 }, { id: 43, title: 'Letter', document_type: 2 }],
      count: 2, next_page: null,
    });
    vi.mocked(endpoints.intake.documentCore).mockImplementation(async (id) => ({ document: { id, modified: 'v1' } }));
    vi.mocked(endpoints.intake.extractCheck).mockImplementation(async (id) => {
      if (id === 43) throw new Error('No check found');
      return { document_id: 42, source_modified: 'v1', page: 1, direction: 'unknown', suggestions: [], warnings: [] };
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check image analysis' }));
    expect(screen.getByText(/1 selected document is not classified as Check-Paid/)).toBeInTheDocument();
    expect(endpoints.intake.extractCheck).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Send first pages to AI' }));
    expect(await screen.findByRole('link', { name: 'Review Check' })).toHaveAttribute('href', '/document-views/42');
    expect(await screen.findByText(/No check found/)).toBeInTheDocument();
    expect(endpoints.intake.extractCheck).toHaveBeenCalledWith(42, 'v1', expect.any(Function), expect.any(AbortSignal), true);
    expect(endpoints.intake.extractCheck).toHaveBeenCalledTimes(2);
  });

  it('limits concurrent check extractions to two and cancels them on navigation', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [42, 43, 44].map((id) => ({ id, title: `Check ${id}` })), count: 3, next_page: null,
    });
    vi.mocked(endpoints.intake.documentCore).mockImplementation(async (id) => ({ document: { id, modified: 'v1' } }));
    let finish!: (value: Awaited<ReturnType<typeof endpoints.intake.extractCheck>>) => void;
    vi.mocked(endpoints.intake.extractCheck).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    const { unmount } = render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check image analysis' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send first pages to AI' }));
    await waitFor(() => expect(endpoints.intake.extractCheck).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(endpoints.intake.extractCheck).mock.calls;
    const second = calls[1][0];
    await act(async () => finish({ document_id: Number(second), source_modified: 'v1', page: 1, direction: 'unknown', suggestions: [], warnings: [] }));
    await waitFor(() => expect(endpoints.intake.extractCheck).toHaveBeenCalledTimes(3));
    const signal = calls[0][3];
    unmount();
    expect(signal?.aborted).toBe(true);
    expect(operations.snapshot().find((item) => item.title === 'Check image analysis')).toMatchObject({
      state: 'attention', message: expect.stringContaining('unfinished analyses were canceled'),
    });
  });

  it('reports partial analysis failures with actual finished counts', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Receipt' }], count: 2, next_page: null,
    });
    let finish!: () => void;
    vi.mocked(endpoints.intake.documentSuggestions)
      .mockImplementationOnce(() => new Promise((resolve) => { finish = () => resolve({}); }))
      .mockRejectedValueOnce(new Error('Unavailable'));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Select page' }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze metadata' }));
    expect(operations.snapshot().find((item) => item.title === 'Metadata analysis')).toMatchObject({
      state: 'running', progress: { current: 0, total: 2 },
    });
    await act(async () => finish());
    await waitFor(() => expect(operations.snapshot().find((item) => item.title === 'Metadata analysis')).toMatchObject({
      state: 'attention', progress: { current: 2, total: 2 }, message: expect.stringContaining('Could not analyze: Receipt'),
    }));
  });

  it('submits a Paperless tag edit and refreshes only after task completion', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [], correspondents: [], document_types: [], tags: [{ id: 8, name: 'Review' }],
    });
    vi.mocked(endpoints.documentViews.bulkEdit).mockResolvedValue({ task_id: 'task-1' });
    let finish!: (value: { status: 'success' }) => void;
    vi.mocked(endpoints.documentViews.bulkEditTask).mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.change(screen.getByLabelText('Paperless action'), { target: { value: 'add_tag' } });
    pickTag('Paperless action value', 'Review');
    fireEvent.click(screen.getByRole('button', { name: 'Apply Paperless action' }));
    await waitFor(() => expect(endpoints.documentViews.bulkEdit).toHaveBeenCalledWith({
      document_ids: [42], method: 'add_tag', value: 8,
    }));
    expect(await screen.findByText(/Waiting for completion/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select Bill' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Select Bill using thumbnail' })).toBeDisabled();
    await waitFor(() => expect(endpoints.documentViews.bulkEditTask).toHaveBeenCalledWith('task-1'));
    await act(async () => finish({ status: 'success' }));
    expect(await screen.findByText('Paperless completed the bulk edit.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select Bill' })).not.toBeChecked();
  });

  it('does not silently retry an unconfirmed Paperless write', async () => {
    vi.mocked(endpoints.documentViews.bulkEdit).mockRejectedValue(new ApiError('Timeout', 502));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.change(screen.getByLabelText('Paperless action value'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply Paperless action' }));
    expect(await screen.findByText(/may have been submitted/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply Paperless action' })).toBeDisabled();
    expect(endpoints.documentViews.bulkEdit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'I checked Paperless' }));
    expect(screen.getByRole('button', { name: 'Apply Paperless action' })).toBeEnabled();
  });

  it('handles synchronous bulk edits from older Paperless releases', async () => {
    vi.mocked(endpoints.documentViews.bulkEdit).mockResolvedValue({ status: 'completed' });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.change(screen.getByLabelText('Paperless action value'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply Paperless action' }));
    expect(await screen.findByText('Paperless completed the bulk edit.')).toBeInTheDocument();
    expect(await screen.findByRole('checkbox', { name: 'Select Bill' })).not.toBeChecked();
    expect(endpoints.documentViews.bulkEditTask).not.toHaveBeenCalled();
  });

  it('sets a boolean custom field to false and reports read-only fields', async () => {
    vi.mocked(endpoints.documentViews.bulkCustomFields).mockResolvedValue({ custom_fields: [
      { id: 8, name: 'Approved', data_type: 'boolean', editable: true, is_account_identifier: false, options: [] },
      { id: 9, name: 'Action Status', data_type: 'string', editable: false, is_account_identifier: false, options: [] },
    ] });
    vi.mocked(endpoints.documentViews.bulkEdit).mockResolvedValue({ task_id: 'task-custom' });
    vi.mocked(endpoints.documentViews.bulkEditTask).mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.change(screen.getByLabelText('Paperless action'), { target: { value: 'set_custom_field' } });
    expect(await screen.findByRole('option', { name: 'Action Status (read-only in OWL)' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Custom field'), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText('Custom field value'), { target: { value: 'false' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply Paperless action' }));
    await waitFor(() => expect(endpoints.documentViews.bulkEdit).toHaveBeenCalledWith({
      document_ids: [42], method: 'set_custom_field', value: 8, custom_value: false,
    }));
    expect(await screen.findByText(/Waiting for completion/)).toBeInTheDocument();
  });

  it('removes a custom field without sending a replacement value', async () => {
    vi.mocked(endpoints.documentViews.bulkCustomFields).mockResolvedValue({ custom_fields: [
      { id: 8, name: 'Note', data_type: 'string', editable: true, is_account_identifier: false, options: [] },
    ] });
    vi.mocked(endpoints.documentViews.bulkEdit).mockResolvedValue({ task_id: 'task-custom' });
    vi.mocked(endpoints.documentViews.bulkEditTask).mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.change(screen.getByLabelText('Paperless action'), { target: { value: 'remove_custom_field' } });
    await screen.findByRole('option', { name: 'Note' });
    fireEvent.change(screen.getByLabelText('Custom field'), { target: { value: '8' } });
    expect(screen.getByText(/removes the field and its value/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Apply Paperless action' }));
    await waitFor(() => expect(endpoints.documentViews.bulkEdit).toHaveBeenCalledWith({
      document_ids: [42], method: 'remove_custom_field', value: 8,
    }));
  });

  it('shows document links as unavailable for bulk editing', async () => {
    vi.mocked(endpoints.documentViews.bulkCustomFields).mockResolvedValue({ custom_fields: [
      { id: 8, name: 'Links', data_type: 'documentlink', editable: false, is_account_identifier: false, options: [] },
    ] });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.change(screen.getByLabelText('Paperless action'), { target: { value: 'set_custom_field' } });
    expect(await screen.findByRole('option', { name: 'Links (not available for bulk editing)' })).toBeDisabled();
  });

  it.each([
    ['monetary', 'USD12.30'],
    ['longtext', 'First line\nSecond line'],
  ])('sets a %s custom field', async (dataType, value) => {
    vi.mocked(endpoints.documentViews.bulkCustomFields).mockResolvedValue({ custom_fields: [
      { id: 8, name: 'Field', data_type: dataType, editable: true, is_account_identifier: false, options: [] },
    ] });
    vi.mocked(endpoints.documentViews.bulkEdit).mockResolvedValue({ task_id: 'task-custom' });
    vi.mocked(endpoints.documentViews.bulkEditTask).mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.change(screen.getByLabelText('Paperless action'), { target: { value: 'set_custom_field' } });
    await screen.findByRole('option', { name: 'Field' });
    fireEvent.change(screen.getByLabelText('Custom field'), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText('Custom field value'), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply Paperless action' }));
    await waitFor(() => expect(endpoints.documentViews.bulkEdit).toHaveBeenCalledWith({
      document_ids: [42], method: 'set_custom_field', value: 8, custom_value: value,
    }));
  });

  it('requires an identifier type when editing account identifiers', async () => {
    vi.mocked(endpoints.documentViews.bulkCustomFields).mockResolvedValue({ custom_fields: [
      { id: 8, name: 'Account Identifier', data_type: 'string', editable: true, is_account_identifier: true, options: [] },
    ] });
    vi.mocked(endpoints.documentViews.bulkEdit).mockResolvedValue({ task_id: 'task-custom' });
    vi.mocked(endpoints.documentViews.bulkEditTask).mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.change(screen.getByLabelText('Paperless action'), { target: { value: 'set_custom_field' } });
    await screen.findByRole('option', { name: 'Account Identifier' });
    fireEvent.change(screen.getByLabelText('Custom field'), { target: { value: '8' } });
    fireEvent.change(screen.getByLabelText('Custom field value'), { target: { value: 'ACCT-12345678' } });
    fireEvent.change(screen.getByLabelText('Identifier type'), { target: { value: 'bank_account' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply Paperless action' }));
    await waitFor(() => expect(endpoints.documentViews.bulkEdit).toHaveBeenCalledWith({
      document_ids: [42], method: 'set_custom_field', value: 8, custom_value: 'ACCT-12345678', identifier_class: 'bank_account',
    }));
  });

  it('resumes checking a queued task after remounting', async () => {
    sessionStorage.setItem('owl.document-browser.bulk-task', 'task-resume');
    vi.mocked(endpoints.documentViews.bulkEditTask).mockResolvedValue({ status: 'failure' });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByText(/bulk edit task task-resume failed or was revoked/)).toBeInTheDocument();
    expect(endpoints.documentViews.bulkEditTask).toHaveBeenCalledWith('task-resume');
    expect(sessionStorage.getItem('owl.document-browser.bulk-task')).toBeNull();
  });

  it('pauses Paperless task checks on navigation and resumes without resubmitting', async () => {
    sessionStorage.setItem('owl.document-browser.bulk-task', 'task-resume');
    vi.mocked(endpoints.documentViews.bulkEditTask)
      .mockImplementationOnce(() => new Promise(() => {}))
      .mockResolvedValueOnce({ status: 'success' });
    const browser = render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await waitFor(() => expect(endpoints.documentViews.bulkEditTask).toHaveBeenCalledTimes(1));
    expect(operations.get('paperless-bulk-edit')).toMatchObject({ state: 'running' });
    browser.unmount();
    expect(operations.get('paperless-bulk-edit')).toMatchObject({
      state: 'attention', message: expect.stringContaining('Status checking is paused'),
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await waitFor(() => expect(operations.get('paperless-bulk-edit')).toMatchObject({ state: 'success' }));
    expect(endpoints.documentViews.bulkEdit).not.toHaveBeenCalled();
  });

  it('shows and retries a task status check without resubmitting the edit', async () => {
    sessionStorage.setItem('owl.document-browser.bulk-task', 'task-resume');
    vi.mocked(endpoints.documentViews.bulkEditTask)
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ status: 'success' });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check the Paperless task');
    fireEvent.click(screen.getByRole('button', { name: 'Check task again' }));
    expect(await screen.findByText('Paperless completed the bulk edit.')).toBeInTheDocument();
    expect(endpoints.documentViews.bulkEdit).not.toHaveBeenCalled();
  });

  it('runs metadata and action analysis separately for selected list documents', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'List view' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze metadata' }));
    await waitFor(() => expect(endpoints.intake.documentSuggestions).toHaveBeenCalledWith(42, true));
    expect(await screen.findByRole('status')).toHaveTextContent('Review suggestions in each document; no metadata was changed.');
    fireEvent.click(screen.getByRole('button', { name: 'Analyze actions' }));
    await waitFor(() => expect(endpoints.intake.documentCore).toHaveBeenCalledWith(42));
    await waitFor(() => expect(endpoints.intake.refresh).toHaveBeenCalledWith(42, '2025-01-01T00:00:00Z', false));
    expect(await screen.findByRole('status')).toHaveTextContent('Action analysis completed for 1 document.');
  });

  it('does not assign a series from the previous correspondent after selection changes', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill', correspondent: 3 }, { id: 43, title: 'Letter', correspondent: 4 }],
      count: 2, next_page: null,
    });
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{
      id: 'series-1', name: 'Checking', source_correspondent_id: 3, kind: 'statement',
      document_ids: [], membership_revision: 1, created_at: '', updated_at: '',
    }]);
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    await screen.findByRole('option', { name: 'Checking' });
    fireEvent.change(await screen.findByRole('combobox', { name: 'Assign selected documents to series' }), { target: { value: 'series-1' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Letter' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Bill' }));
    expect(screen.getByRole('combobox', { name: 'Assign selected documents to series' })).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Assign series' })).toBeDisabled();
    expect(endpoints.documentSources.addSeriesMembers).not.toHaveBeenCalled();
  });

  it('clears selected documents when moving to another page', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'List view' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Bill' }));
    expect(screen.getByText('1 selected on this page')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('page=2'));
    expect(await screen.findByText('0 selected on this page')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select Bill' })).not.toBeChecked();
  });

  it('keeps the series filter visible and prevents saving it as a Paperless view', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ id: 's1', name: 'Checking' }]);
    render(<MemoryRouter initialEntries={['/?correspondent=3&series=s1']}><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: 'Clear series: Checking' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save as view' })).toBeDisabled();
    expect(screen.getByText(/cannot be saved in a Paperless view/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear series: Checking' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('correspondent=3'));
    expect(screen.getByRole('button', { name: 'Save as view' })).toBeEnabled();
    expect(endpoints.documentViews.previewView).not.toHaveBeenCalled();
  });

  it('clears the series filter when changing correspondent', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ id: 's1', name: 'Checking' }]);
    render(<MemoryRouter initialEntries={['/?correspondent=3&series=s1']}><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('button', { name: 'Clear series: Checking' });
    fireEvent.change(screen.getByLabelText('Correspondent'), { target: { value: '' } });
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith(''));
    expect(screen.queryByRole('button', { name: 'Clear series: Checking' })).not.toBeInTheDocument();
  });

  it('switches views from the breadcrumb picker when the navigation rail is collapsed', async () => {
    render(<MemoryRouter><DocumentBrowser viewMetadata={{
      7: {
        count: 12,
        availability: 'ready',
        checked_at: 'Count checked 12:04 PM',
      },
    }} /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    expect(screen.getByLabelText('12 documents')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Collapse saved views' }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose document view: All documents' }));

    const picker = screen.getByRole('dialog', { name: 'Choose a saved view' });
    fireEvent.change(within(picker).getByRole('searchbox', { name: 'Find a view' }), { target: { value: 'Invoice' } });
    expect(within(picker).getByText('Household')).toBeInTheDocument();
    expect(within(picker).getByLabelText('12 documents')).toBeInTheDocument();
    expect(within(picker).queryByRole('link', { name: /Paperless/ })).not.toBeInTheDocument();
    fireEvent.click(within(picker).getByRole('button', { name: /Invoices/ }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('saved_view=7'));
    expect(screen.getByRole('link', { name: 'Open in Paperless' })).toHaveAttribute('href', 'https://paperless.test/view/7');
  });

  it('formats document counts in the rail, view picker, and results', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill' }], count: 10828, next_page: 2,
    });
    render(<MemoryRouter><DocumentBrowser viewMetadata={{
      7: { count: 4984, availability: 'ready', checked_at: '12:04 PM' },
    }} /></MemoryRouter>);

    await screen.findByText('10,828 documents');
    const rail = screen.getByRole('complementary', { name: 'Document navigation' });
    expect(within(rail).getByLabelText('10,828 documents')).toHaveTextContent('10,828');
    expect(within(rail).getByLabelText('4,984 documents')).toHaveTextContent('4,984');

    fireEvent.click(screen.getByRole('button', { name: 'Choose document view: All documents' }));
    const picker = screen.getByRole('dialog', { name: 'Choose a saved view' });
    expect(within(picker).getByLabelText('10,828 documents')).toHaveTextContent('10,828');
    expect(within(picker).getByLabelText('4,984 documents')).toHaveTextContent('4,984');
    fireEvent.keyDown(picker, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    expect(await screen.findByText('Showing 1 of 10,828 documents')).toBeInTheDocument();
  });

  it('only shows the selected saved view link when the Paperless browser URL is configured', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    const rail = await screen.findByRole('complementary', { name: 'Document navigation' });
    expect(within(rail).queryByRole('link', { name: /Paperless/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open in Paperless' })).not.toBeInTheDocument();
    fireEvent.click(await within(rail).findByRole('button', { name: 'Invoices' }));
    expect(await screen.findByRole('link', { name: 'Open in Paperless' }))
      .toHaveAttribute('href', 'https://paperless.test/view/7');
  });

  it('omits the Paperless link when no browser URL is configured', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [{ id: 7, name: 'Invoices' }], correspondents: [], document_types: [], tags: [],
      paperless_browser_url: null,
    });
    render(<MemoryRouter initialEntries={['/?saved_view=7']}><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('heading', { name: 'Invoices' });
    expect(screen.queryByRole('link', { name: 'Open in Paperless' })).not.toBeInTheDocument();
  });

  it('uses the default currency unless the document specifies another', async () => {
    vi.mocked(endpoints.currencySettings.get).mockResolvedValue({ default_currency: 'EUR' });
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [
        { id: 42, title: 'Bill', display_fields: [{ label: 'Amount', value: 10 }] },
        { id: 43, title: 'US receipt', currency: 'USD', display_fields: [{ label: 'Amount', value: 12 }] },
      ], count: 2, next_page: null,
    });
    render(<MemoryRouter><CurrencySettingsProvider><DocumentBrowser /></CurrencySettingsProvider></MemoryRouter>);
    expect(await screen.findByText('Amount: €10.00')).toBeInTheDocument();
    expect(screen.getByText('Amount: $12.00')).toBeInTheDocument();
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
    const layouts = within(screen.getByRole('group', { name: 'Document layout' }));
    expect(layouts.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(layouts.getByRole('button', { name: 'List view' }));
    expect(layouts.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
    expect(layouts.getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(layouts.getByRole('button', { name: 'Split view' }));
    expect(layouts.getByRole('button', { name: 'Split view' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(layouts.getByRole('button', { name: 'List view' }));
    expect(layouts.getByRole('button', { name: 'List view' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.change(screen.getByRole('combobox', { name: 'Correspondent' }), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Clear correspondent: Energy' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith(''));
  });

  it('searches and selects tags without coloring the entire option', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [], correspondents: [], document_types: [],
      tags: [{ id: 8, name: 'Car: Atlas', colour: '#123456' }, { id: 9, name: 'Apartment', colour: '#abcdef' }],
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    const tag = screen.getByRole('combobox', { name: 'Tag' });
    fireEvent.focus(tag);
    fireEvent.change(tag, { target: { value: 'atlas' } });
    const option = await screen.findByRole('option', { name: 'Car: Atlas' });
    expect(screen.queryByRole('option', { name: 'Apartment' })).not.toBeInTheDocument();
    expect(option).not.toHaveStyle({ backgroundColor: '#123456' });
    expect(option.querySelector('.tag-option-dot')).toHaveStyle({ backgroundColor: '#123456' });
    fireEvent.keyDown(tag, { key: 'Enter', code: 'Enter' });
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('tag=8'));
    fireEvent.click(screen.getByRole('button', { name: 'Clear tag: Car: Atlas' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith(''));
    expect(screen.getByText('All tags')).toBeInTheDocument();
  });

  it('shows total pages using the requested page size, including empty results', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValueOnce({
      results: [{ id: 42, title: 'Bill' }], count: 21, next_page: 2,
    }).mockResolvedValueOnce({ results: [], count: 0, next_page: null });
    render(<MemoryRouter initialEntries={['/?page_size=10']}><DocumentBrowser /></MemoryRouter>);
    expect(await screen.findByText('21 documents')).toBeInTheDocument();
    expect(screen.getByText('Page 1 of 3')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Invoices' }));
    expect(await screen.findByText('0 documents')).toBeInTheDocument();
    expect(screen.getByText('No pages')).toBeInTheDocument();
  });

  it('moves between split documents across page boundaries', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockImplementation(async (query) => query.includes('page=2')
      ? { results: [{ id: 44, title: 'Receipt' }, { id: 45, title: 'Letter' }], count: 4, next_page: null }
      : { results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Statement' }], count: 4, next_page: 2 });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    expect(screen.getByText('Document details 43')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    expect(await screen.findByText('Document details 44')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous document' }));
    expect(await screen.findByText('Document details 43')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit document' }));
    fireEvent.click(screen.getByRole('button', { name: 'Previous document' }));
    expect(screen.getByText('Document details 43')).toBeInTheDocument();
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

  it('opens the first result in split view and navigates the filtered page', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill', correspondent: 3, created: '2026-01-02' }, { id: 43, title: 'Statement' }], count: 2, next_page: null,
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    expect(screen.getByRole('button', { name: 'Expand saved views' })).toHaveAttribute('aria-expanded', 'false');
    const bill = screen.getByRole('button', { name: /Bill/ });
    expect(bill.querySelector('img')).toHaveAttribute('src', '/thumb/42');
    expect(bill).toHaveTextContent('Energy · Type not set');
    expect(bill).toHaveTextContent('2026-01-02');
    fireEvent.error(bill.querySelector('img')!);
    expect(bill).toHaveTextContent('Thumbnail unavailable');
    expect(screen.getByText('Document details 42')).toBeInTheDocument();
    expect(bill).toHaveAttribute('aria-current', 'true');
    fireEvent.click(screen.getByRole('button', { name: /Statement/ }));
    expect(screen.getByText('Document details 43')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Statement/ })).toHaveAttribute('aria-current', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Expand saved views' }));
    expect(screen.getByRole('button', { name: 'Collapse saved views' })).toHaveAttribute('aria-expanded', 'true');
  });

  it('opens the first result after changing filters and clears the detail for no results', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValueOnce({
      results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Statement' }], count: 2, next_page: null,
    }).mockResolvedValueOnce({
      results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Statement' }], count: 2, next_page: null,
    }).mockResolvedValueOnce({ results: [], count: 0, next_page: null });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    fireEvent.click(screen.getByRole('button', { name: /Statement/ }));
    expect(screen.getByText('Document details 43')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand saved views' }));
    fireEvent.click(screen.getByRole('button', { name: 'Invoices' }));
    expect(await screen.findByText('Document details 42')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('textbox', { name: 'Search documents' }), { target: { value: 'nothing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('No documents match these criteria.')).toBeInTheDocument();
    expect(screen.queryByText(/Document details/)).not.toBeInTheDocument();
  });

  it('groups List results in their existing sort order without applying groups to Grid', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [
        { id: 42, title: 'A bill', correspondent: 4 },
        { id: 43, title: 'B bill', correspondent: 3 },
        { id: 44, title: 'C bill', correspondent: 3 },
        { id: 45, title: 'D bill' },
      ],
      count: 4, next_page: null,
    });
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [], correspondents: [{ id: 3, name: 'Energy' }, { id: 4, name: 'Water' }], document_types: [], tags: [],
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'A bill' });
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Group by' }), { target: { value: 'correspondent' } });
    const results = document.querySelector('.browser-documents');
    expect(results).toHaveTextContent('Energy2');
    expect(results).toHaveTextContent('Water1');
    const headings = [...results!.querySelectorAll('.browser-group-heading button span')].map((label) => label.textContent);
    expect(headings).toEqual(['Energy', 'Water', 'No correspondent']);
    const titles = [...results!.querySelectorAll('.browser-document-title')].map((link) => link.textContent);
    expect(titles).toEqual(['B bill', 'C bill', 'A bill', 'D bill']);
    fireEvent.click(screen.getByRole('button', { name: 'Collapse Energy' }));
    expect(screen.queryByRole('link', { name: 'C bill' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Expand Energy' }));
    expect(screen.getByRole('link', { name: 'C bill' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    expect(document.querySelector('.browser-group-heading')).not.toBeInTheDocument();
  });

  it.each([
    ['', ['January 2026', 'December 2025', 'February 2024', 'No date']],
    ['?ordering=created', ['February 2024', 'December 2025', 'January 2026', 'No date']],
  ])('orders month groups chronologically for %s', async (query, expected) => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [
        { id: 42, title: 'Old', created: '2024-02-01' },
        { id: 43, title: 'No date' },
        { id: 44, title: 'Recent', created: '2026-01-02' },
        { id: 45, title: 'Middle', created: '2025-12-01' },
        { id: 46, title: 'Invalid date', created: '2026-13-01' },
      ], count: 5, next_page: null,
    });
    render(<MemoryRouter initialEntries={[`/${query}`]}><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Old' });
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Group by' }), { target: { value: 'month' } });
    const headings = [...document.querySelectorAll('.browser-group-heading button span')].map((label) => label.textContent);
    expect(headings).toEqual(expected);
    expect(screen.getByRole('button', { name: 'Collapse No date' }).parentElement).toHaveTextContent('2');
  });

  it.each([
    ['series', 'No series'],
    ['obligation', 'No linked obligation'],
    ['review_state', 'No OWL action'],
  ])('sorts %s group labels alphabetically with missing values last', async (groupBy, missing) => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'First' }, { id: 43, title: 'Second' }, { id: 44, title: 'Third' }],
      count: 3, next_page: null,
    });
    vi.mocked(endpoints.documentViews.browseGroupingValues).mockResolvedValue({
      values: { 42: { key: 'z', label: 'Zulu' }, 43: { key: 'a', label: 'Alpha' } },
    });
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([
      { id: 'z', name: 'Zulu', document_ids: [42], source_correspondent_id: 3, kind: 'statement', membership_revision: 1, created_at: '', updated_at: '' },
      { id: 'a', name: 'Alpha', document_ids: [43], source_correspondent_id: 3, kind: 'statement', membership_revision: 1, created_at: '', updated_at: '' },
    ]);
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'First' });
    fireEvent.click(screen.getByRole('button', { name: 'List view' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Group by' }), { target: { value: groupBy } });
    await screen.findByRole('button', { name: `Collapse ${missing}` });
    const headings = [...document.querySelectorAll('.browser-group-heading button span')].map((label) => label.textContent);
    expect(headings).toEqual(['Alpha', 'Zulu', missing]);
  });

  it('groups Split results and navigates in the flattened grouped order', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'A bill' }, { id: 43, title: 'B bill' }, { id: 44, title: 'C bill' }],
      count: 3, next_page: null,
    });
    vi.mocked(endpoints.documentViews.browseGroupingValues).mockResolvedValue({
      values: {
        42: { key: 'obligation-2', label: 'Utilities' },
        43: { key: 'obligation-1', label: 'Mortgage' },
        44: { key: 'obligation-1', label: 'Mortgage' },
      },
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'A bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    fireEvent.click(screen.getByRole('button', { name: 'Group by: None' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Obligation' }));
    await waitFor(() => expect(endpoints.documentViews.browseGroupingValues)
      .toHaveBeenCalledWith([42, 43, 44], 'obligation'));
    expect(await screen.findByText('Document details 42')).toBeInTheDocument();
    const list = document.querySelector('.document-workspace-queue');
    expect(list).toHaveTextContent('Mortgage2');
    expect(list).toHaveTextContent('Utilities1');
    expect([...list!.querySelectorAll('.browser-group-heading button span')].map((label) => label.textContent))
      .toEqual(['Mortgage', 'Utilities']);
    fireEvent.click(screen.getByRole('button', { name: 'Previous document' }));
    expect(screen.getByText('Document details 44')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Previous document' }));
    expect(screen.getByText('Document details 43')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    expect(screen.getByText('Document details 44')).toBeInTheDocument();
  });

  it('removes the duplicate saved-view picker and continuously loads Split results', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockImplementation(async (query) => query.includes('page=2')
      ? { results: [{ id: 43, title: 'B bill' }], count: 2, next_page: null }
      : { results: [{ id: 42, title: 'A bill' }], count: 2, next_page: 2 });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'A bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    expect(screen.queryByRole('button', { name: 'Saved view' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Expand saved views' })).toBeInTheDocument();
    expect(screen.getByText('Showing 1 of 2 documents')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(await screen.findByText('Showing 2 of 2 documents')).toBeInTheDocument();
    expect(screen.queryByText(/Page \d+ of \d+/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    expect(screen.getByText('Document details 43')).toBeInTheDocument();
  });

  it('protects unsaved split-view edits when changing documents, views, filters, or layout', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill' }, { id: 43, title: 'Statement' }], count: 21, next_page: 2,
    });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit document' }));
    fireEvent.click(screen.getByRole('button', { name: /Statement/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Expand saved views' }));
    fireEvent.click(screen.getByRole('button', { name: 'Invoices' }));
    fireEvent.click(screen.getByRole('button', { name: 'Filter documents' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Energy' }));
    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    expect(confirm).toHaveBeenCalledTimes(4);
    expect(screen.getByRole('button', { name: 'Split view' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText('Document details 42')).toBeInTheDocument();
    expect(endpoints.documentViews.browseDocuments).toHaveBeenCalledTimes(1);
    confirm.mockRestore();
  });

  it('preserves Paperless evidence and OWL attention indicators in the split queue', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [], correspondents: [], document_types: [], tags: [{ id: 8, name: 'PAID', colour: '#228855' }],
    });
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{ id: 42, title: 'Bill', tags: [8], display_fields: [
        { label: 'Due date', value: '2026-03-20' }, { label: 'Amount', value: 42.5 },
      ] }], count: 1, next_page: null,
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    const bill = screen.getByRole('button', { name: /Bill/ });
    expect(await within(bill).findByText('Needs attention · Open OWL action')).toBeInTheDocument();
    expect(within(bill).getByText('PAID tag in Paperless')).toBeInTheDocument();
    expect(within(bill).getByText('Amount: $42.50')).toBeInTheDocument();
    expect(within(bill).queryByText(/Due date:/)).not.toBeInTheDocument();
  });

  it('shows explicitly configured fields despite legacy document-type visibility rules', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [], correspondents: [], document_types: [{ id: 9, name: 'Invoice' }], tags: [],
    });
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [{
        id: 42, title: 'Invoice', document_type: 9, display_fields_configured: true,
        display_fields: [{ label: 'Check number', value: 'C-123' }],
      }], count: 1, next_page: null,
    });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    const invoice = await screen.findByRole('article');
    expect(within(invoice).getByText('Check number: C-123')).toBeInTheDocument();
  });

  it('retries unavailable indicators without discarding the active document draft', async () => {
    vi.mocked(endpoints.documentViews.browseIndicators)
      .mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce({ needs_attention: [42] });
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit document' }));
    await screen.findByText(/OWL action indicators are unavailable/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByText('Needs attention · Open OWL action')).toBeInTheDocument();
    expect(screen.getByText('Document details 42')).toBeInTheDocument();
    expect(endpoints.documentViews.browseDocuments).toHaveBeenCalledTimes(1);
  });

  it('keeps an edit started while a view save is pending', async () => {
    let finishSave!: (value: { id: number; name: string }) => void;
    vi.mocked(endpoints.documentViews.previewView).mockResolvedValue({
      source_id: null, revision: null, can_update: null, writes_enabled: true, filter_rules: [], sort_field: 'created', sort_reverse: true,
    });
    vi.mocked(endpoints.documentViews.createView).mockReturnValue(new Promise((resolve) => { finishSave = resolve; }));
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save as view' }));
    fireEvent.change(await screen.findByRole('textbox', { name: 'View name' }), { target: { value: 'Bills' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create view' }));
    fireEvent.click(screen.getByRole('button', { name: 'Edit document' }));
    finishSave({ id: 8, name: 'Bills' });
    expect(await screen.findByText('Saved "Bills" in Paperless. Your document changes remain open.')).toBeInTheDocument();
    expect(screen.getByText('Document details 42')).toBeInTheDocument();
    expect(endpoints.documentViews.browseDocuments).toHaveBeenCalledTimes(1);
  });

  it('uses the Actions-style controls to refine and sort the split list', async () => {
    render(<MemoryRouter><DocumentBrowser /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Bill' });
    expect(screen.getByRole('option', { name: 'Created · newest (Default)' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Split view' }));
    fireEvent.click(screen.getByRole('button', { name: /Filter documents/ }));
    fireEvent.click(screen.getByRole('radio', { name: 'Energy' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('correspondent=3'));
    expect(screen.getByRole('button', { name: 'Remove Correspondent: Energy filter' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Filter documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Sort: Created · newest (Default)' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Created · newest' }));
    await waitFor(() => expect(endpoints.documentViews.browseDocuments).toHaveBeenLastCalledWith('correspondent=3&ordering=-created'));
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
