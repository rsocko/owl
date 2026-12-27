import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MetadataOnlyBatchExtraction from './MetadataOnlyBatchExtraction';

const mocks = vi.hoisted(() => ({ post: vi.fn() }));
vi.mock('../lib/api', () => ({ api: mocks }));

const documents = [
  { id: 1, title: 'January invoice', created: '2026-01-31', document_type: 'Invoice', tags: [] },
  { id: 2, title: 'February invoice', created: '2026-02-28', document_type: 'Invoice', tags: [] },
];
const suggestions = {
  document_id: 1,
  title: 'January invoice',
  source_modified: '2026-01-02T00:00:00Z',
  completed_at: '2026-04-01T10:00:00Z',
  fields: [{
    field_name: 'invoice_number',
    value: 'INV-42',
    confidence: 98,
    evidence: 'Invoice number: INV-42',
    existing_value: null,
    has_existing_value: false,
    has_human_correction: false,
  }],
};

beforeEach(() => {
  vi.resetAllMocks();
});

describe('metadata-only batch extraction', () => {
  it('previews a correspondent, extracts suggestions, and applies only explicitly selected fields', async () => {
    mocks.post
      .mockResolvedValueOnce({
        documents: [{ id: 1, title: 'January invoice', created: '2026-01-31', latest_run: null }],
        truncated: false,
      })
      .mockResolvedValueOnce({ results: [suggestions], failures: [] })
      .mockResolvedValueOnce({
        results: [{
          field_name: 'invoice_number',
          status: 'saved',
          saved_to_owl: true,
          saved_to_paperless: true,
          value: 'INV-42',
        }],
      });
    render(<MetadataOnlyBatchExtraction correspondentId={7} documents={documents} />);

    fireEvent.click(screen.getByRole('button', { name: 'Preview metadata scope' }));
    await screen.findByText('Review extraction scope');
    expect(mocks.post).toHaveBeenCalledWith('/api/metadata-extraction/preview', { correspondent_id: 7 });

    fireEvent.click(screen.getByRole('button', { name: 'Extract metadata for 1' }));
    await screen.findByText('Evidence: Invoice number: INV-42');
    expect(mocks.post).toHaveBeenLastCalledWith('/api/metadata-extraction/run', {
      correspondent_id: 7,
      document_ids: [1],
    });

    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected field' }));
    await screen.findByText(/Saved to OWL · Saved to Paperless/);
    expect(mocks.post).toHaveBeenLastCalledWith('/api/metadata-extraction/apply', {
      document_id: 1,
      field_names: ['invoice_number'],
      expected_modified: '2026-01-02T00:00:00Z',
    });
    expect(mocks.post).toHaveBeenCalledTimes(3);
  });

  it('does not offer existing or human-corrected values for application', async () => {
    mocks.post
      .mockResolvedValueOnce({
        documents: [{ id: 1, title: 'January invoice', created: '2026-01-31', latest_run: null }],
        truncated: false,
      })
      .mockResolvedValueOnce({
        results: [{
          ...suggestions,
          fields: [
            { ...suggestions.fields[0], has_existing_value: true, existing_value: 'INV-OLD' },
            { ...suggestions.fields[0], field_name: 'patient_name', has_human_correction: true },
          ],
        }],
        failures: [],
      });
    render(<MetadataOnlyBatchExtraction correspondentId={7} documents={documents} />);
    fireEvent.click(screen.getByRole('button', { name: 'Preview metadata scope' }));
    await screen.findByText('Review extraction scope');
    fireEvent.click(screen.getByRole('button', { name: 'Extract metadata for 1' }));

    expect(await screen.findByText(/Existing Paperless value: INV-OLD/)).toBeInTheDocument();
    expect(screen.getByText('A human correction exists. Not selected for overwrite.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Apply/ })).not.toBeInTheDocument();
    await waitFor(() => expect(mocks.post).toHaveBeenCalledTimes(2));
  });
});
