import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../../lib/api';
import DocumentDetailsEditor from './DocumentDetailsEditor';
import type { CheckExtractionResult } from './documentDetailsModel';
import { CheckExtractionFailure } from '../../lib/checkExtraction';

vi.mock('../../lib/api', () => ({
  endpoints: { documentViews: { fieldSettings: vi.fn() }, intake: {
    documentCore: vi.fn(), documentSuggestions: vi.fn(), changeSuggestionDismissals: vi.fn(), extractCheck: vi.fn(), savedCheckExtraction: vi.fn(),
    saveDocument: vi.fn(), createTaxonomy: vi.fn(), refresh: vi.fn(), correspondentCommonTags: vi.fn(),
  } },
}));

const core = {
  document: { id: 42, title: 'Old title', created: '2024-11-26', modified: 'v1',
    correspondent: 1, document_type: 2, review_fields: [
      { field: 11, field_key: 'document_amount', name: 'Document Amount',
        value: null, data_type: 'float', editable: true, audit: false },
      { field: 12, name: 'Check Number', value: null, data_type: 'string', editable: true, audit: false },
    ] },
  taxonomies: { tags: [], storage_paths: [], custom_fields: [],
    correspondents: [{ id: 1, name: 'Bank' }, { id: 4, name: 'Example Clinic' }],
    document_types: [{ id: 2, name: 'Letter' }] },
  preview_url: '/preview/42', write_enabled: true, analysis: { status: 'fresh' },
};

const extraction: CheckExtractionResult = {
  document_id: 42, source_modified: 'v1', page: 1, direction: 'issued',
  warnings: ['The handwritten check date differs from the current document date.'],
  suggestions: [
    { field: 'title', source: 'check_extraction', name: 'Example Clinic - Check #1596',
      value: 'Example Clinic - Check #1596' },
    { field: 'correspondent', source: 'check_extraction', name: 'Example Clinic', id: 4 },
    { field: 'created', source: 'check_extraction', name: '2018-06-10', value: '2018-06-10' },
    { field: 'custom_fields', source: 'check_extraction', id: 11, name: '175.00', value: '175.00', label: 'Document Amount' },
    { field: 'custom_fields', source: 'check_extraction', id: 12, name: '1596', value: '1596', label: 'Check Number' },
  ],
};

const checkExtractionStorage = new Map<string, string>();

beforeEach(() => {
  vi.resetAllMocks();
  window.sessionStorage.clear();
  checkExtractionStorage.clear();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => checkExtractionStorage.get(key) ?? null,
      setItem: (key: string, value: string) => checkExtractionStorage.set(key, value),
      removeItem: (key: string) => checkExtractionStorage.delete(key),
      clear: () => checkExtractionStorage.clear(),
    },
  });
  vi.mocked(endpoints.intake.documentCore).mockResolvedValue(core);
  vi.mocked(endpoints.documentViews.fieldSettings).mockResolvedValue({
    detail_default: [], detail_default_configured: false, detail_document_types: [],
  });
  vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValue({
    suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Paperless title', value: 'Paperless title' }],
    suggestion_sources: {}, dismissed_suggestions: [], cached: false,
  });
  vi.mocked(endpoints.intake.changeSuggestionDismissals).mockResolvedValue({ dismissed_suggestions: [], added_suggestions: [] });
  vi.mocked(endpoints.intake.extractCheck).mockResolvedValue(extraction);
  vi.mocked(endpoints.intake.savedCheckExtraction).mockResolvedValue({ result: null, stale: false });
  vi.mocked(endpoints.intake.correspondentCommonTags).mockResolvedValue({ tags: [] });
  vi.mocked(endpoints.intake.saveDocument).mockResolvedValue({});
  vi.mocked(endpoints.intake.refresh).mockResolvedValue({ core });
});

describe('configured detail layout', () => {
  it('shows populated unassigned fields without a configured layout', async () => {
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({
      ...core, document: { ...core.document, review_fields: [
        ...core.document.review_fields,
        { field: 15, name: 'Paperless field', value: 'Present', data_type: 'string', editable: true, audit: false },
      ] },
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const other = (await screen.findByText('Other fields')).closest('details')!;
    expect(other).toHaveAttribute('open');
    expect(within(other).getByRole('button', { name: 'Edit Paperless field: Present' })).toBeVisible();
  });

  it('orders editable fields, shows empty configured fields and preserves populated hidden and unassigned fields', async () => {
    vi.mocked(endpoints.documentViews.fieldSettings).mockResolvedValue({
      detail_default: [], detail_default_configured: false,
      detail_document_types: [{ subject_id: 2, groups: [
        { id: 'check', name: 'Check Details', visible: true, field_ids: [12, 11] },
        { id: 'hidden', name: 'Hidden', visible: false, field_ids: [13, 14] },
      ] }],
    });
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({
      ...core,
      document: { ...core.document, custom_fields: [{ field: 16, value: 'not_an_action' }], review_fields: [
        ...core.document.review_fields,
        { field: 13, name: 'Hidden flag', value: false, data_type: 'boolean', editable: true, audit: false },
        { field: 14, name: 'Hidden empty', value: null, data_type: 'string', editable: true, audit: false },
        { field: 15, name: 'Unassigned count', value: 0, data_type: 'integer', editable: true, audit: false },
        { field: 17, name: 'Available field', value: null, data_type: 'string', editable: true, audit: false },
      ] },
      taxonomies: { ...core.taxonomies, custom_fields: [{ id: 16, name: 'Action Status', data_type: 'string' }] },
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const group = (await screen.findByText('Check Details')).closest('details')!;
    const buttons = within(group).getAllByRole('button').map((button) => button.getAttribute('aria-label'));
    expect(buttons).toEqual(['Edit Check Number: Not set', 'Edit Document Amount: Not set']);
    const other = screen.getByText('Other fields').closest('details')!;
    expect(other).toHaveAttribute('open');
    expect(within(other).getByRole('button', { name: 'Edit Hidden flag: No' })).toBeInTheDocument();
    expect(within(other).getByRole('button', { name: 'Edit Unassigned count: 0' })).toBeInTheDocument();
    expect(within(other).queryByText('Action Status')).not.toBeInTheDocument();
    expect(within(other).queryByText('not_an_action')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Edit Hidden empty/ })).not.toBeInTheDocument();
    expect(within(other).getByRole('option', { name: 'Hidden empty' })).toBeInTheDocument();
    fireEvent.change(within(other).getByLabelText('Add field'), { target: { value: '17' } });
    expect(within(other).getByRole('button', { name: 'Edit Available field: Not set' })).toBeInTheDocument();
  });

  it('switches layouts with the draft document type without losing edited values', async () => {
    vi.mocked(endpoints.documentViews.fieldSettings).mockResolvedValue({
      detail_default: [{ id: 'default', name: 'Default fields', visible: true, field_ids: [11] }],
      detail_default_configured: true,
      detail_document_types: [{ subject_id: 2, groups: [{ id: 'check', name: 'Check fields', visible: true, field_ids: [12] }] }],
    });
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({
      ...core, taxonomies: { ...core.taxonomies, document_types: [
        { id: 2, name: 'Letter' }, { id: 3, name: 'Invoice' },
      ] },
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Check Number: Not set' }));
    fireEvent.change(screen.getByLabelText('Check Number'), { target: { value: '123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit Document type: Letter' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Document type' }), { target: { value: 'Invoice' } });
    fireEvent.click(screen.getByRole('option', { name: 'Invoice' }));
    expect(screen.getByText('Default fields')).toBeInTheDocument();
    const other = screen.getByText('Other fields').closest('details')!;
    expect(within(other).getByRole('button', { name: 'Edit Check Number: 123' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(endpoints.intake.saveDocument).toHaveBeenCalledWith(42, expect.objectContaining({
      metadata: expect.objectContaining({ document_type: 3, custom_fields: [{ field: 12, value: '123' }] }),
    })));
  });

  it('reports layout loading failures and retries without losing the document', async () => {
    vi.mocked(endpoints.documentViews.fieldSettings).mockRejectedValueOnce(new Error('Unavailable'))
      .mockResolvedValueOnce({ detail_default: [], detail_default_configured: true, detail_document_types: [] });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the detail layout: Unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry layout' }));
    await waitFor(() => expect(screen.queryByText(/Could not load the detail layout/)).not.toBeInTheDocument());
    expect(await screen.findByRole('button', { name: 'Edit Title: Old title' })).toBeInTheDocument();
  });
});

it('restores saved batch suggestions and never applies stale results', async () => {
  vi.mocked(endpoints.intake.savedCheckExtraction).mockResolvedValueOnce({ result: extraction, stale: false });
  const { unmount } = render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
  expect(await screen.findByRole('button', { name: 'About check details' })).toBeInTheDocument();
  expect(await screen.findByText('Example Clinic - Check #1596')).toBeInTheDocument();
  unmount();
  vi.mocked(endpoints.intake.savedCheckExtraction).mockResolvedValueOnce({ result: null, stale: true });
  render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
  expect(await screen.findByText(/Saved batch check suggestions are stale/)).toBeInTheDocument();
  expect(screen.queryByText('Example Clinic - Check #1596')).not.toBeInTheDocument();
});

it('allows retrying a failed saved-suggestions lookup before extracting', async () => {
  vi.mocked(endpoints.intake.savedCheckExtraction).mockRejectedValueOnce(new Error('Unavailable'));
  render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
  expect(await screen.findByText(/Could not load saved batch check suggestions/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Extract check details' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry saved suggestions' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Extract check details' })).toBeEnabled());
});

describe('metadata re-check feedback', () => {
  it.each(['both', 'owl'] as const)('shows progress until a %s check finishes, even when nothing changes', async (check) => {
    let finish!: (value: { core: typeof core }) => void;
    vi.mocked(endpoints.intake.refresh).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    const onSaved = vi.fn();
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={onSaved} />);
    const button = await screen.findByRole('button', { name: 'Re-check metadata' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: check } });
    fireEvent.click(button);

    expect(button).toHaveAccessibleName('Checking metadata…');
    expect(button).toHaveAttribute('aria-busy', 'true');
    expect(button).toBeDisabled();
    expect(button.querySelector('svg')).toHaveClass('intake-spin');
    expect(screen.getByText(/Checking metadata\. This may take a while/)).toHaveAttribute('role', 'status');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(endpoints.intake.refresh).toHaveBeenCalledWith(42, 'v1', check === 'both');
    expect(onSaved).not.toHaveBeenCalled();

    await act(async () => finish({ core }));
    expect(await screen.findByText('Metadata analysis refreshed. No pending metadata changes.')).toBeInTheDocument();
    expect(button).toHaveAccessibleName('Re-check metadata');
    expect(button).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(onSaved).toHaveBeenCalledOnce();
  });

  it('identifies recovered values after a refresh as pending changes, not saved metadata', async () => {
    vi.mocked(endpoints.intake.refresh).mockResolvedValueOnce({
      core: { ...core, document: { ...core.document, review_fields: [{
        ...core.document.review_fields[0], value: 45, stored_value: null, recovered_from_document: true,
      }] } },
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const button = await screen.findByRole('button', { name: 'Re-check metadata' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'both' } });
    fireEvent.click(button);
    expect(await screen.findByText('Metadata analysis refreshed. Review and save or discard the pending metadata changes.')).toBeInTheDocument();
    expect(screen.getByText(/Recovered from document text, not yet saved: Document Amount/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    expect(endpoints.intake.saveDocument).not.toHaveBeenCalled();
  });

  it('shows a refresh failure and lets the operator retry without losing the document', async () => {
    vi.mocked(endpoints.intake.refresh).mockRejectedValueOnce(new Error('AI gateway unavailable'));
    const onSaved = vi.fn();
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={onSaved} />);
    const button = await screen.findByRole('button', { name: 'Re-check metadata' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'both' } });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check metadata: AI gateway unavailable');
    expect(screen.getByRole('button', { name: 'Edit Title: Old title' })).toBeInTheDocument();
    expect(onSaved).not.toHaveBeenCalled();
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(await screen.findByText('Metadata analysis refreshed. No pending metadata changes.')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('explains recovered pending values and does not run OWL until they are discarded', async () => {
    vi.mocked(endpoints.intake.documentCore).mockResolvedValueOnce({
      ...core,
      document: { ...core.document, review_fields: [{
        ...core.document.review_fields[0], value: 45, stored_value: null, recovered_from_document: true,
      }] },
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const button = await screen.findByRole('button', { name: 'Re-check metadata' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'both' } });
    expect(screen.getByText(/Recovered from document text, not yet saved: Document Amount/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
    fireEvent.click(button);
    expect(screen.getByRole('alert')).toHaveTextContent('Metadata was not re-checked. Save or discard metadata changes before running OWL AI.');
    expect(endpoints.intake.refresh).not.toHaveBeenCalled();
    expect(button).toHaveAttribute('aria-busy', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.queryByText(/Recovered from document text, not yet saved/)).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() => expect(endpoints.intake.refresh).toHaveBeenCalledWith(42, 'v1', true));
  });

  it('shows Paperless-only progress and success without losing unsaved edits', async () => {
    let finish!: (value: unknown) => void;
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Paperless title' }));
    vi.mocked(endpoints.intake.documentSuggestions).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'paperless' } });
    fireEvent.click(screen.getByRole('button', { name: 'Re-check metadata' }));
    expect(screen.getByRole('button', { name: 'Checking metadata…' })).toBeDisabled();
    expect(endpoints.intake.refresh).not.toHaveBeenCalled();
    await act(async () => finish({
      suggestions: [], suggestion_sources: {}, dismissed_suggestions: [], cached: false, has_snapshot: true, stale: false,
    }));
    expect(await screen.findByText(/Paperless metadata checked\. Review suggestions below/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Title: Paperless title' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('announces a failed Paperless-only check instead of claiming success', async () => {
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const button = await screen.findByRole('button', { name: 'Re-check metadata' });
    await waitFor(() => expect(button).toBeEnabled());
    vi.mocked(endpoints.intake.documentSuggestions).mockRejectedValueOnce(new Error('Paperless unavailable'));
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'paperless' } });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('Suggestions unavailable: Paperless unavailable');
    expect(screen.queryByText(/Paperless metadata checked/)).not.toBeInTheDocument();
    expect(button).toBeEnabled();
  });
});

describe('saved Paperless suggestions', () => {
  it('dismisses suggestions without changing metadata, persists them, and supports undo', async () => {
    let dismissed: string[] = [];
    vi.mocked(endpoints.intake.documentSuggestions).mockImplementation(async () => ({
      suggestions: [
        { field: 'title', source: 'paperless_ai', name: 'Paperless title', value: 'Paperless title' },
        { field: 'title', source: 'check_extraction', name: 'OWL title', value: 'OWL title' },
      ],
      dismissed_suggestions: dismissed, suggestion_sources: {}, cached: true, has_snapshot: true, stale: false,
    }));
    vi.mocked(endpoints.intake.changeSuggestionDismissals).mockImplementation(async (_id, change) => {
      const added = (change.add || []).filter((key) => !dismissed.includes(key));
      dismissed = change.clear ? [] : [...new Set([...dismissed, ...(change.add || [])])]
        .filter((key) => !change.remove?.includes(key));
      return { dismissed_suggestions: dismissed, added_suggestions: added };
    });
    const view = render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const dismiss = await screen.findByRole('button', { name: 'Dismiss Paperless title suggestion for title' });
    await waitFor(() => expect(dismiss).toBeEnabled());
    expect(within(dismiss.closest('.intake-suggestion') as HTMLElement).queryByText(/Paperless AI|Paperless ML|Correspondent|OWL/i)).not.toBeInTheDocument();
    fireEvent.click(dismiss);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Paperless title' })).not.toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'OWL title' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Edit Title: Old title' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    view.unmount();
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'OWL title' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Paperless title' })).not.toBeInTheDocument();
    const dismissAll = screen.getByRole('button', { name: 'Dismiss all suggestions' });
    await waitFor(() => expect(dismissAll).toBeEnabled());
    fireEvent.click(dismissAll);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'OWL title' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('button', { name: 'OWL title' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Paperless title' })).not.toBeInTheDocument();
    expect(endpoints.intake.saveDocument).not.toHaveBeenCalled();
  });

  it('reports dismissal failures without hiding suggestions', async () => {
    vi.mocked(endpoints.intake.changeSuggestionDismissals).mockRejectedValueOnce(new Error('Unavailable'));
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const dismiss = await screen.findByRole('button', { name: 'Dismiss Paperless title suggestion for title' });
    await waitFor(() => expect(dismiss).toBeEnabled());
    fireEvent.click(dismiss);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not dismiss suggestions: Unavailable');
    expect(screen.getByRole('button', { name: 'Paperless title' })).toBeVisible();
  });

  it('dismisses all common tags, including suggestions beyond the visible five', async () => {
    const tags = Array.from({ length: 7 }, (_, index) => ({ id: index + 10, name: `Tag ${index + 1}` }));
    vi.mocked(endpoints.intake.documentCore).mockResolvedValueOnce({
      ...core, taxonomies: { ...core.taxonomies, tags },
    });
    vi.mocked(endpoints.intake.correspondentCommonTags).mockResolvedValueOnce({
      tags: tags.map((tag) => ({ id: tag.id, same_type_count: 1, count: 1 })),
    });
    vi.mocked(endpoints.intake.changeSuggestionDismissals).mockImplementation(async (_id, change) => ({
      dismissed_suggestions: change.add || [], added_suggestions: change.add || [],
    }));
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Correspondent: Bank' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Correspondent' }), { target: { value: 'Example Clinic' } });
    fireEvent.click(screen.getByRole('option', { name: 'Example Clinic' }));
    expect(await screen.findByRole('button', { name: 'Tag 1 (1)' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Tag 6 (1)' })).not.toBeInTheDocument();
    const dismissAll = screen.getByRole('button', { name: 'Dismiss all suggestions' });
    await waitFor(() => expect(dismissAll).toBeEnabled());
    fireEvent.click(dismissAll);
    await waitFor(() => expect(screen.queryByLabelText('Common tag suggestions')).not.toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Tag 6 (1)' })).not.toBeInTheDocument();
  });

  it('preserves dismissed suggestions after a successful metadata re-check', async () => {
    const key = JSON.stringify(['title', 'Paperless title']);
    vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValue({
      suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Paperless title', value: 'Paperless title' }],
      dismissed_suggestions: [key], suggestion_sources: { paperless_ai: { available: true } },
      cached: true, has_snapshot: true, stale: false,
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const recheck = await screen.findByRole('button', { name: 'Re-check metadata' });
    await waitFor(() => expect(recheck).toBeEnabled());
    expect(screen.queryByRole('button', { name: 'Paperless title' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'paperless' } });
    fireEvent.click(recheck);
    await waitFor(() => expect(screen.getByText(/Paperless metadata checked/)).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Paperless title' })).not.toBeInTheDocument();
    expect(endpoints.intake.changeSuggestionDismissals).not.toHaveBeenCalled();
  });

  it('keeps dismissals when all Paperless suggestion services fail', async () => {
    const key = JSON.stringify(['title', 'Paperless title']);
    vi.mocked(endpoints.intake.documentSuggestions)
      .mockResolvedValueOnce({
        suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Paperless title', value: 'Paperless title' }],
        dismissed_suggestions: [key], suggestion_sources: {}, cached: true, has_snapshot: true, stale: false,
      })
      .mockResolvedValueOnce({
        suggestions: [], dismissed_suggestions: [key],
        suggestion_sources: { paperless_ml: { available: false }, paperless_ai: { available: false } },
        cached: false, has_snapshot: true, stale: false,
      });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    const recheck = await screen.findByRole('button', { name: 'Re-check metadata' });
    await waitFor(() => expect(recheck).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'paperless' } });
    fireEvent.click(recheck);
    expect(await screen.findByRole('alert')).toHaveTextContent('Existing dismissals were kept');
    expect(endpoints.intake.changeSuggestionDismissals).not.toHaveBeenCalled();
  });

  it('hides suggestions matching the draft and restores them when changes are discarded', async () => {
    vi.mocked(endpoints.intake.documentCore).mockResolvedValueOnce({
      ...core, taxonomies: { ...core.taxonomies, tags: [{ id: 8, name: 'Claims' }] },
    });
    vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValueOnce({
      suggestions: [
        { field: 'title', source: 'paperless_ai', name: 'New title', value: 'New title' },
        { field: 'title', source: 'paperless_ml', name: 'New title', value: 'New title' },
        { field: 'correspondent', source: 'paperless_ml', name: 'Example Clinic', id: 4 },
        { field: 'tags', source: 'paperless_ml', name: 'Claims', id: 8 },
      ],
      suggestion_sources: {}, dismissed_suggestions: [], cached: true, has_snapshot: true, stale: false,
    });
    vi.mocked(endpoints.intake.savedCheckExtraction).mockResolvedValueOnce({ result: extraction, stale: false });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);

    fireEvent.click((await screen.findAllByRole('button', { name: 'New title' }))[0]);
    expect(screen.queryByRole('button', { name: 'New title' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Example Clinic - Check #1596' })).toBeVisible();
    fireEvent.click(within(screen.getByLabelText('Suggestions for correspondent')).getAllByRole('button', { name: 'Example Clinic' })[0]);
    expect(screen.queryByLabelText('Suggestions for correspondent')).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByLabelText('Suggestions for tags')).getByRole('button', { name: 'Claims' }));
    expect(screen.queryByLabelText('Suggestions for tags')).not.toBeInTheDocument();
    fireEvent.click(within(screen.getByLabelText('Suggestions for Document Amount')).getByRole('button', { name: '175.00' }));
    expect(screen.queryByLabelText('Suggestions for Document Amount')).not.toBeInTheDocument();
    expect(endpoints.intake.saveDocument).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getAllByRole('button', { name: 'New title' })).toHaveLength(2);
    expect(screen.getByLabelText('Suggestions for correspondent')).toBeInTheDocument();
    expect(screen.getByLabelText('Suggestions for tags')).toBeInTheDocument();
    expect(screen.getByLabelText('Suggestions for Document Amount')).toBeInTheDocument();
  });

  it.each([false, true])('shows a disabled saving state with split button %s', async (split) => {
    let finish!: (value: object) => void;
    vi.mocked(endpoints.intake.saveDocument).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()}
      onSaveAndNext={split ? vi.fn() : undefined} canSaveAndNext />);

    expect(await screen.findByRole('button', { name: 'Save changes' })).toBeDisabled();
    fireEvent.click(await screen.findByRole('button', { name: 'Paperless title' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    const saving = screen.getByRole('button', { name: 'Saving…' });
    expect(saving).toBeDisabled();
    expect(saving).toHaveAttribute('aria-busy', 'true');
    if (split) expect(screen.getByRole('button', { name: 'Choose save action' })).toBeDisabled();
    expect(endpoints.intake.saveDocument).toHaveBeenCalledOnce();
    expect(endpoints.intake.saveDocument).toHaveBeenCalledWith(42, expect.objectContaining({
      suggestion_selections: [{ source: 'paperless_ai', key: JSON.stringify(['title', 'Paperless title']) }],
    }));

    await act(async () => finish({}));
    expect(await screen.findByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(screen.getByText('Changes saved.')).toBeInTheDocument();
  });

  it('advances only after a successful save and retains the session choice', async () => {
    const advance = vi.fn();
    const view = render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()}
      onSaveAndNext={advance} canSaveAndNext />);
    fireEvent.click(await screen.findByRole('button', { name: 'Paperless title' }));
    vi.mocked(endpoints.intake.saveDocument).mockRejectedValueOnce(new Error('Save failed'));
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Could not save changes: Save failed Your edits remain in the form;',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss notification' }));
    expect(screen.getByText(/Could not save changes: Save failed/)).toHaveClass('intake-inline-error');
    expect(screen.getByRole('button', { name: 'Save & next' })).toBeEnabled();
    expect(advance).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    await waitFor(() => expect(advance).toHaveBeenCalledTimes(1));
    expect(screen.queryByText(/Could not save changes: Save failed/)).not.toBeInTheDocument();
    view.unmount();
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()}
      onSaveAndNext={advance} canSaveAndNext />);
    expect(await screen.findByRole('button', { name: 'Save & next' })).toBeInTheDocument();
  });

  it('keeps warnings visible instead of advancing after a save', async () => {
    const advance = vi.fn();
    vi.mocked(endpoints.intake.saveDocument).mockResolvedValueOnce({ warnings: [{ message: 'Check the metadata.' }] });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()}
      onSaveAndNext={advance} canSaveAndNext />);
    fireEvent.click(await screen.findByRole('button', { name: 'Paperless title' }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    expect(await screen.findByText(/Review the warnings before moving/)).toBeInTheDocument();
    expect(screen.getByText('Changes saved with warnings. Review the details below.').closest('.toast'))
      .toHaveClass('warning');
    expect(advance).not.toHaveBeenCalled();
  });

  it('shows a success toast after saving', async () => {
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Paperless title' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect((await screen.findByText('Changes saved.')).closest('.toast')).toHaveClass('success');
  });

  it('saves in place at the end without losing the remembered next choice', async () => {
    window.sessionStorage.setItem('owl_document_save_choice', 'next');
    const advance = vi.fn();
    const view = render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()}
      onSaveAndNext={advance} canSaveAndNext={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Paperless title' }));
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    expect(screen.getByRole('button', { name: 'Save & next' })).toBeDisabled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Save changes' })[0]);
    await waitFor(() => expect(endpoints.intake.saveDocument).toHaveBeenCalled());
    expect(advance).not.toHaveBeenCalled();
    view.unmount();
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()}
      onSaveAndNext={advance} canSaveAndNext />);
    expect(await screen.findByRole('button', { name: 'Save & next' })).toBeInTheDocument();
  });
  it('explains how to request suggestions when none are saved', async () => {
    vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValueOnce({
      suggestions: [], suggestion_sources: {}, dismissed_suggestions: [], cached: false, has_snapshot: false, stale: false,
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText(/No saved Paperless suggestions/)).toBeInTheDocument();
    expect(endpoints.intake.documentSuggestions).toHaveBeenCalledWith(42, false);

    vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValueOnce({
      suggestions: [], suggestion_sources: {}, dismissed_suggestions: [], cached: false, has_snapshot: true, stale: false,
    });
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'paperless' } });
    fireEvent.click(screen.getByRole('button', { name: 'Re-check metadata' }));
    await waitFor(() => expect(endpoints.intake.documentSuggestions).toHaveBeenCalledWith(42, true));
    expect(await screen.findByText('No unapplied suggestions.')).toBeInTheDocument();
  });

  it('shows stale saved suggestions with a warning', async () => {
    vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValueOnce({
      suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Saved title', value: 'Saved title' }],
      suggestion_sources: {}, dismissed_suggestions: [], cached: true, has_snapshot: true, stale: true,
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    expect(await screen.findByText(/Saved Paperless suggestions may be out of date/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Saved title' })).toBeInTheDocument();
  });

  it('reloads saved suggestions after saving metadata', async () => {
    vi.mocked(endpoints.intake.documentSuggestions)
      .mockResolvedValueOnce({
        suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Saved title', value: 'Saved title' }],
        suggestion_sources: {}, dismissed_suggestions: [], cached: true, has_snapshot: true, stale: false,
      })
      .mockResolvedValueOnce({
        suggestions: [], suggestion_sources: {}, dismissed_suggestions: [], cached: true, has_snapshot: true, stale: true,
      });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Saved title' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(await screen.findByText(/Saved Paperless suggestions may be out of date/)).toBeInTheDocument();
    expect(endpoints.intake.documentSuggestions).toHaveBeenCalledTimes(2);
    expect(endpoints.intake.documentSuggestions).not.toHaveBeenCalledWith(42, true);
  });
});

describe('tag picker keyboard support', () => {
  it('moves through matching tags with arrow keys and selects the active option with Enter', async () => {
    vi.mocked(endpoints.intake.documentCore).mockResolvedValueOnce({
      ...core,
      taxonomies: {
        ...core.taxonomies,
        tags: [{ id: 3, name: 'Insurance' }, { id: 4, name: 'Insurance::Home' }],
      },
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Tags: Not set' }));
    const input = await screen.findByRole('combobox', { name: 'Add tag' });
    fireEvent.change(input, { target: { value: 'Insurance' } });
    const options = within(document.querySelector<HTMLElement>('.tag-select__menu')!).getAllByRole('option');

    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(options[1]).toHaveClass('tag-select__option--is-focused');
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(screen.getByRole('button', { name: 'Remove Insurance::Home' })).toBeInTheDocument();
    expect(input).toHaveValue('');
  });

  it('lets Enter create a new tag from the keyboard', async () => {
    vi.mocked(endpoints.intake.createTaxonomy).mockResolvedValue({ value: { id: 9, name: 'Custom Tag' } });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Tags: Not set' }));
    const input = await screen.findByRole('combobox', { name: 'Add tag' });
    fireEvent.change(input, { target: { value: 'Custom Tag' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(endpoints.intake.createTaxonomy).toHaveBeenCalledWith('tag', 'Custom Tag'));
    expect(await screen.findByRole('button', { name: 'Remove Custom Tag' })).toBeInTheDocument();
  });
});

describe('taxonomy lookup keyboard support', () => {
  it('moves through document type, correspondent, and storage path options with arrow keys and Enter', async () => {
    vi.mocked(endpoints.intake.documentCore).mockResolvedValueOnce({
      ...core,
      taxonomies: {
        ...core.taxonomies,
        document_types: [{ id: 2, name: 'Letter' }, { id: 5, name: 'Invoice' }],
        correspondents: [{ id: 1, name: 'Bank' }, { id: 4, name: 'Example Clinic' }],
        storage_paths: [{ id: 6, name: 'Archive' }, { id: 7, name: 'Taxes' }],
      },
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);

    for (const [label, current, next] of [
      ['Document type', 'Letter', 'Invoice'],
      ['Correspondent', 'Bank', 'Example Clinic'],
    ]) {
      fireEvent.click(await screen.findByRole('button', { name: `Edit ${label}: ${current}` }));
      const input = screen.getByRole('combobox', { name: label });
      fireEvent.focus(input);
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      fireEvent.keyDown(input, { key: 'ArrowDown' });
      const options = within(input.closest('.intake-combobox')!).getAllByRole('option');
      expect(options[1]).toHaveAttribute('aria-selected', 'true');
      expect(input).toHaveAttribute('aria-activedescendant', options[1].id);
      fireEvent.keyDown(input, { key: 'Enter' });
      expect(input).toHaveValue(next);
    }

    fireEvent.click(screen.getByText('Storage path', { selector: 'summary' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Storage path: Not set' }));
    const pathInput = screen.getByRole('combobox', { name: 'Storage path' });
    fireEvent.focus(pathInput);
    fireEvent.keyDown(pathInput, { key: 'Escape' });
    expect(pathInput).toHaveAttribute('aria-expanded', 'false');
    fireEvent.focus(pathInput);
    fireEvent.keyDown(pathInput, { key: 'ArrowDown' });
    fireEvent.keyDown(pathInput, { key: 'ArrowDown' });
    fireEvent.keyDown(pathInput, { key: 'Enter' });
    expect(pathInput).toHaveValue('Taxes');
  });

  it('creates an unmatched correspondent with Enter', async () => {
    vi.mocked(endpoints.intake.createTaxonomy).mockResolvedValue({ value: { id: 9, name: 'New provider' } });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Correspondent: Bank' }));
    const input = screen.getByRole('combobox', { name: 'Correspondent' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'New provider' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    await waitFor(() => expect(endpoints.intake.createTaxonomy).toHaveBeenCalledWith('correspondent', 'New provider'));
    expect((await screen.findByText('New provider created.')).closest('.toast')).toHaveClass('success');
  });

  it('shows a persistent error toast when creating a correspondent fails', async () => {
    vi.mocked(endpoints.intake.createTaxonomy).mockRejectedValueOnce(new Error('Paperless unavailable'));
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Correspondent: Bank' }));
    const input = screen.getByRole('combobox', { name: 'Correspondent' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'New provider' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(await screen.findByRole('alert')).toHaveTextContent('Could not create value: Paperless unavailable');
    expect(screen.getByRole('button', { name: 'Dismiss notification' })).toBeInTheDocument();
    expect(input).toHaveValue('Bank');
  });
});

async function clickExtract() {
  const button = await screen.findByRole('button', { name: 'Extract check details' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
}

async function openAndExtract() {
  render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
  await clickExtract();
  expect(endpoints.intake.extractCheck).not.toHaveBeenCalled();
  expect(screen.getByText(/including any sensitive information/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Send first page to AI' }));
  await waitFor(() => expect(endpoints.intake.extractCheck).toHaveBeenCalledWith(
    42, 'v1', expect.any(Function), expect.any(AbortSignal),
  ));
}

describe('check extraction in Details', () => {
  it('shows the check reading and applies a possible existing correspondent without creating one', async () => {
    vi.mocked(endpoints.intake.extractCheck).mockResolvedValueOnce({
      ...extraction,
      recognized_correspondent: 'Example Clinc',
      suggestions: [
        { field: 'correspondent', source: 'check_extraction', name: 'Example Clinc', id: null, create: true },
        { field: 'correspondent', source: 'check_extraction', name: 'Example Clinic', id: 4, possible_match: true },
      ],
    });
    await openAndExtract();
    expect(await screen.findByText('Read from check: Example Clinc')).toBeVisible();
    const choices = screen.getByLabelText('Suggestions for correspondent');
    expect(within(choices).getByRole('button', { name: 'Example Clinc (new)' })).toBeVisible();
    fireEvent.click(within(choices).getByRole('button', { name: 'Example Clinic (possible match)' }));
    expect(screen.getByRole('button', { name: 'Edit Correspondent: Example Clinic' })).toBeVisible();
    expect(endpoints.intake.createTaxonomy).not.toHaveBeenCalled();
    expect(endpoints.intake.saveDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(endpoints.intake.saveDocument).toHaveBeenCalledWith(
      42, expect.objectContaining({ metadata: { correspondent: 4 } }),
    ));
  });

  it('updates the check title suggestion from the selected correspondent and edited number without extracting again', async () => {
      await openAndExtract();
      fireEvent.click(within(screen.getByLabelText('Suggestions for correspondent')).getByRole('button', { name: 'Example Clinic' }));
      expect(await screen.findByRole('button', { name: 'Example Clinic - Check #1596' })).toBeVisible();
      fireEvent.click(screen.getByRole('button', { name: 'Edit Check Number: Not set' }));
      fireEvent.change(screen.getByLabelText('Check Number'), { target: { value: '00123' } });
      expect(screen.getByRole('button', { name: 'Example Clinic - Check #00123' })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Example Clinic - Check #1596' })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Edit Title: Old title' })).toBeVisible();
      expect(endpoints.intake.extractCheck).toHaveBeenCalledTimes(1);
      fireEvent.click(screen.getByRole('button', { name: 'Example Clinic - Check #00123' }));
      expect(screen.getByRole('button', { name: 'Edit Title: Example Clinic - Check #00123' })).toBeVisible();
      fireEvent.change(screen.getByLabelText('Check Number'), { target: { value: '' } });
      expect(screen.queryByRole('button', { name: 'Example Clinic - Check #1596' })).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
      fireEvent.click(within(screen.getByLabelText('Suggestions for correspondent')).getByRole('button', { name: 'Example Clinic' }));
      expect(screen.getByRole('button', { name: 'Example Clinic - Check #1596' })).toBeVisible();
  });

  it('offers historical tags for the selected correspondent without applying them', async () => {
      vi.mocked(endpoints.intake.documentCore).mockResolvedValue({
        ...core, taxonomies: { ...core.taxonomies, tags: [
          { id: 2, name: 'Medical' }, { id: 3, name: 'Inbox' },
          { id: 4, name: 'Insurance' }, { id: 5, name: 'Claims' },
        ] },
      });
      vi.mocked(endpoints.intake.correspondentCommonTags).mockResolvedValue({
        tags: [
          { id: 2, same_type_count: 2, count: 30 }, { id: 3, same_type_count: 10, count: 10 },
          { id: 4, same_type_count: 5, count: 6 }, { id: 5, same_type_count: 0, count: 3 },
        ],
      });
      await openAndExtract();
      fireEvent.click(within(screen.getByLabelText('Suggestions for correspondent')).getByRole('button', { name: 'Example Clinic' }));
      const tag = await screen.findByRole('button', { name: 'Medical (2)' });
      const commonTags = screen.getByLabelText('Common tag suggestions');
      expect(within(commonTags).getAllByRole('button').filter((button) => button.textContent).map((button) => button.textContent))
        .toEqual(['Insurance (5)', 'Claims (3)', 'Medical (2)']);
      expect(tag).toHaveAttribute('title', 'Used on 2 documents of this type');
      expect(within(commonTags).getByRole('button', { name: 'Claims (3)' }))
        .toHaveAttribute('title', 'Used on 3 documents for this correspondent');
      expect(screen.queryByRole('button', { name: /Inbox/ })).not.toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Edit Tags: Not set' })).toBeVisible();
      fireEvent.click(tag);
      expect(screen.getByRole('button', { name: 'Edit Tags: Medical' })).toBeVisible();
  });

  it('suggests a paid-check title after editing an existing check without extraction', async () => {
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({
      ...core,
      document: { ...core.document, review_fields: [
        core.document.review_fields[0], { ...core.document.review_fields[1], value: '005' },
      ] },
      taxonomies: { ...core.taxonomies, document_types: [{ id: 2, name: 'Checks Paid' }] },
    });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Check Number: 005' }));
    fireEvent.change(screen.getByLabelText('Check Number'), { target: { value: '006' } });
    expect(screen.getByRole('button', { name: 'Bank - Check #006' })).toBeVisible();
    expect(endpoints.intake.extractCheck).not.toHaveBeenCalled();
  });

  it('ignores historical tag results for a previously selected correspondent', async () => {
    let resolveOld!: (value: { tags: { id: number; same_type_count: number; count: number }[] }) => void;
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({
      ...core, taxonomies: { ...core.taxonomies,
        correspondents: [...core.taxonomies.correspondents, { id: 5, name: 'Other Clinic' }],
        tags: [{ id: 2, name: 'Old tag' }, { id: 3, name: 'New tag' }],
      },
    });
    vi.mocked(endpoints.intake.correspondentCommonTags)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ tags: [{ id: 3, same_type_count: 1, count: 1 }] });
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Correspondent: Bank' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Correspondent' }), { target: { value: 'Example Clinic' } });
    fireEvent.click(screen.getByRole('option', { name: 'Example Clinic' }));
    await waitFor(() => expect(endpoints.intake.correspondentCommonTags).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByRole('combobox', { name: 'Correspondent' }), { target: { value: 'Other Clinic' } });
    fireEvent.click(screen.getByRole('option', { name: 'Other Clinic' }));
    expect(await screen.findByRole('button', { name: 'New tag (1)' })).toBeVisible();
    await act(async () => { resolveOld({ tags: [{ id: 2, same_type_count: 1, count: 1 }] }); });
    expect(screen.queryByRole('button', { name: 'Old tag (1)' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'New tag (1)' })).toBeVisible();
  });

  it('requires confirmation and leaves metadata unchanged until suggestions are chosen and saved', async () => {
    await openAndExtract();
    const title = await screen.findByRole('button', { name: 'Example Clinic - Check #1596' });
    expect(screen.getByRole('button', { name: 'Paperless title' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Title: Old title' })).toBeInTheDocument();
    expect(screen.getByText(/handwritten check date differs/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(endpoints.intake.saveDocument).not.toHaveBeenCalled();
    expect(within(screen.getByLabelText('Suggestions for Check Number')).getByRole('button', { name: '1596' })).toBeVisible();

    fireEvent.click(title);
    fireEvent.click(within(screen.getByLabelText('Suggestions for Document Amount')).getByRole('button', { name: '175.00' }));
    fireEvent.click(within(screen.getByLabelText('Suggestions for Check Number')).getByRole('button', { name: '1596' }));
    fireEvent.click(within(screen.getByLabelText('Suggestions for correspondent')).getByRole('button', { name: 'Example Clinic' }));
    fireEvent.click(screen.getByRole('button', { name: '2018-06-10' }));
    expect(screen.getByRole('button', { name: 'Edit Check Number: 1596' })).toBeVisible();
    expect(endpoints.intake.saveDocument).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(endpoints.intake.saveDocument).toHaveBeenCalledWith(42, expect.objectContaining({
      expected_modified: 'v1',
      metadata: {
        title: 'Example Clinic - Check #1596', created: '2018-06-10', correspondent: 4,
        custom_fields: [{ field: 11, value: 175 }, { field: 12, value: '1596' }],
      },
      disposition: 'save',
    })));
  });

  it('cancels without sending the image', async () => {
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    await clickExtract();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(endpoints.intake.extractCheck).not.toHaveBeenCalled();
  });

  it('remembers the trusted route only after sending and skips later confirmations', async () => {
    const firstView = render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    await clickExtract();
    fireEvent.click(screen.getByLabelText("Don't show this warning again on this device"));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(window.localStorage.getItem('owl_check_extraction_trusted_route')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Extract check details' }));
    fireEvent.click(screen.getByLabelText("Don't show this warning again on this device"));
    fireEvent.click(screen.getByRole('button', { name: 'Send first page to AI' }));
    await waitFor(() => expect(endpoints.intake.extractCheck).toHaveBeenCalledTimes(1));
    expect(window.localStorage.getItem('owl_check_extraction_trusted_route')).toBe('true');

    firstView.unmount();
    render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
    await clickExtract();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(endpoints.intake.extractCheck).toHaveBeenCalledTimes(2));
  });

  it('reports gateway failure and permits a retry', async () => {
    vi.mocked(endpoints.intake.extractCheck).mockRejectedValueOnce(new CheckExtractionFailure(
      'Bifrost rejected authentication. Verify LLM_API_KEY.', 'check_ai_access_denied',
      { model: 'gpt-4o-mini', gateway: 'gateway.test', upstream_status: 401, reference: 'test-reference' },
    ));
    await openAndExtract();
    expect(await screen.findByRole('alert')).toHaveTextContent('Bifrost rejected authentication.');
    fireEvent.click(screen.getByText('Diagnostic details'));
    expect(screen.getByText('check_ai_access_denied')).toBeVisible();
    expect(screen.getByText('test-reference')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Try extraction again' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Extract check details' })).toBeEnabled();
    expect(endpoints.intake.saveDocument).not.toHaveBeenCalled();
  });

  it('shows real progress stages and elapsed time while waiting', async () => {
    let finish!: (value: CheckExtractionResult) => void;
    vi.mocked(endpoints.intake.extractCheck).mockImplementation((_id, _revision, onProgress) => {
      onProgress?.({ stage: 'requesting_ai', message: "Waiting for model 'gpt-4o-mini' at gateway.test." });
      return new Promise((resolve) => { finish = resolve; });
    });
    await openAndExtract();
    expect(screen.getByText(/Waiting for model 'gpt-4o-mini'/)).toBeInTheDocument();
    expect(screen.getByText(/0s elapsed/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Extracting check details…' })).toBeDisabled();
    finish(extraction);
    await screen.findByRole('button', { name: 'Example Clinic - Check #1596' });
    expect(screen.queryByText(/elapsed/)).not.toBeInTheDocument();
  });

  it('ignores results for a document that is no longer open', async () => {
    let resolve!: (value: CheckExtractionResult) => void;
    vi.mocked(endpoints.intake.extractCheck).mockReturnValue(new Promise((done) => { resolve = done; }));
    const onDirtyChange = vi.fn();
    const onSaved = vi.fn();
    const view = render(<DocumentDetailsEditor documentId={42} onDirtyChange={onDirtyChange} onSaved={onSaved} />);
    await clickExtract();
    fireEvent.click(screen.getByRole('button', { name: 'Send first page to AI' }));
    await waitFor(() => expect(endpoints.intake.extractCheck).toHaveBeenCalled());
    const signal = vi.mocked(endpoints.intake.extractCheck).mock.calls[0][3];
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({ ...core, document: { ...core.document, id: 43 } });
    view.rerender(<DocumentDetailsEditor documentId={43} onDirtyChange={onDirtyChange} onSaved={onSaved} />);
    expect(signal?.aborted).toBe(true);
    resolve(extraction);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Title: Old title' })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Example Clinic - Check #1596' })).not.toBeInTheDocument();
  });
});
