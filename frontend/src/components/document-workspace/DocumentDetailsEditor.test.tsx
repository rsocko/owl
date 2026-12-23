import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../../lib/api';
import DocumentDetailsEditor from './DocumentDetailsEditor';
import type { CheckExtractionResult } from './documentDetailsModel';

vi.mock('../../lib/api', () => ({
  endpoints: { intake: {
    documentCore: vi.fn(), documentSuggestions: vi.fn(), extractCheck: vi.fn(),
    saveDocument: vi.fn(), createTaxonomy: vi.fn(),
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

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(endpoints.intake.documentCore).mockResolvedValue(core);
  vi.mocked(endpoints.intake.documentSuggestions).mockResolvedValue({
    suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Paperless title', value: 'Paperless title' }],
    suggestion_sources: {}, cached: false,
  });
  vi.mocked(endpoints.intake.extractCheck).mockResolvedValue(extraction);
  vi.mocked(endpoints.intake.saveDocument).mockResolvedValue({});
});

async function openAndExtract() {
  render(<DocumentDetailsEditor documentId={42} onDirtyChange={vi.fn()} onSaved={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Extract check details' }));
  expect(endpoints.intake.extractCheck).not.toHaveBeenCalled();
  expect(screen.getByText(/including any sensitive information/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Send first page to AI' }));
  await waitFor(() => expect(endpoints.intake.extractCheck).toHaveBeenCalledWith(42, 'v1'));
}

describe('check extraction in Details', () => {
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
    fireEvent.click(await screen.findByRole('button', { name: 'Extract check details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(endpoints.intake.extractCheck).not.toHaveBeenCalled();
  });

  it('reports gateway failure and permits a retry', async () => {
    vi.mocked(endpoints.intake.extractCheck).mockRejectedValueOnce(new Error('Configure a vision model.'));
    await openAndExtract();
    expect(await screen.findByRole('alert')).toHaveTextContent('Configure a vision model.');
    expect(screen.getByRole('button', { name: 'Extract check details' })).toBeEnabled();
    expect(endpoints.intake.saveDocument).not.toHaveBeenCalled();
  });

  it('ignores results for a document that is no longer open', async () => {
    let resolve!: (value: CheckExtractionResult) => void;
    vi.mocked(endpoints.intake.extractCheck).mockReturnValue(new Promise((done) => { resolve = done; }));
    const onDirtyChange = vi.fn();
    const onSaved = vi.fn();
    const view = render(<DocumentDetailsEditor documentId={42} onDirtyChange={onDirtyChange} onSaved={onSaved} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Extract check details' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send first page to AI' }));
    await waitFor(() => expect(endpoints.intake.extractCheck).toHaveBeenCalled());
    vi.mocked(endpoints.intake.documentCore).mockResolvedValue({ ...core, document: { ...core.document, id: 43 } });
    view.rerender(<DocumentDetailsEditor documentId={43} onDirtyChange={onDirtyChange} onSaved={onSaved} />);
    resolve(extraction);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit Title: Old title' })).toBeInTheDocument());
    expect(screen.queryByRole('button', { name: 'Example Clinic - Check #1596' })).not.toBeInTheDocument();
  });
});
