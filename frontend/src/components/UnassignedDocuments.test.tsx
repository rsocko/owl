import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import UnassignedDocuments from './UnassignedDocuments';
import { ApiError } from '../lib/api';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), add: vi.fn(), suggestions: vi.fn(), confirm: vi.fn(), dismiss: vi.fn() }));
vi.mock('../lib/api', () => ({
  api: { get: mocks.get, post: mocks.post, delete: mocks.delete },
  ApiError: class ApiError extends Error {
    status: number;
    constructor(message: string, status: number) { super(message); this.status = status; }
  },
  endpoints: { documentSources: { addSeriesMembers: mocks.add, seriesSuggestions: mocks.suggestions, confirmSeriesSuggestion: mocks.confirm, dismissSeriesSuggestion: mocks.dismiss }, statements: { documentThumb: (id: string) => `/thumb/${id}` } },
}));

const documents = [
  { id: 1, title: 'Reviewed statement', created: '2026-01-01', document_type: 'Statement', tags: [] },
  { id: 2, title: 'Notice', created: '2026-02-01', document_type: 'Notice', tags: [] },
];
const series = [{ id: 's1', source_correspondent_id: 7, name: 'Checking', kind: 'statement' as const, document_ids: [1], membership_revision: 1, created_at: '', updated_at: '' }];
const base = '/api/sources/7/series-analysis/document-exclusions';

function renderReview(onChanged = vi.fn(), onPreview = vi.fn()) {
  render(<MemoryRouter><UnassignedDocuments correspondentId={7} documents={documents} series={series} onChanged={onChanged} onPreview={onPreview} /></MemoryRouter>);
  return { onChanged, onPreview };
}

beforeEach(() => {
  mocks.get.mockReset().mockImplementation((path: string) => Promise.resolve(path.endsWith('/exclusion-rules') ? { rules: [], suggestions: [], missing_added: false } : []));
  mocks.post.mockReset().mockResolvedValue(undefined);
  mocks.delete.mockReset().mockResolvedValue({ restored: 1 });
  mocks.add.mockReset().mockResolvedValue({});
  mocks.suggestions.mockReset().mockResolvedValue({ candidates: [], limited: false });
  mocks.confirm.mockReset().mockResolvedValue({});
  mocks.dismiss.mockReset().mockResolvedValue(undefined);
});

describe('Unassigned document review', () => {
  it('previews and assigns unassigned documents without confirming a period', async () => {
    mocks.add.mockResolvedValue({ title_addition: { message: 'Automatically renamed 1 document.' } });
    const { onChanged, onPreview } = renderReview();
    const checkbox = await screen.findByRole('checkbox', { name: 'Select Notice' });
    expect(screen.queryByRole('checkbox', { name: 'Select Reviewed statement' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View Notice' }));
    expect(onPreview).toHaveBeenCalledWith(documents[1]);
    fireEvent.click(checkbox);
    fireEvent.change(screen.getByLabelText('Assign selected to'), { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Assign selected' }));
    await waitFor(() => expect(mocks.add).toHaveBeenCalledWith('s1', [2]));
    expect(onChanged).toHaveBeenCalledWith(true, [2], 's1', 'Automatically renamed 1 document.');
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('marks individual documents and restores only the chosen decision origin', async () => {
    let excluded = false;
    mocks.get.mockImplementation((path: string) => Promise.resolve(path.endsWith('/exclusion-rules') ? { rules: [], suggestions: [], missing_added: false } : excluded ? [
      { document_id: 2, origin: 'source' }, { document_id: 2, origin: 'legacy' },
    ] : []));
    mocks.post.mockImplementation(() => { excluded = true; return Promise.resolve(); });
    renderReview();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Notice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected not recurring' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(base, { document_ids: [2] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Marked not recurring' }));
    expect(screen.getByRole('button', { name: 'Marked not recurring' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('checkbox', { name: 'Select Notice' })).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Restore documents marked not recurring/));
    fireEvent.click(screen.getByRole('button', { name: 'Restore document #2 from legacy decision' }));
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith(base, { document_ids: [2], origin: 'legacy' }));
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('separates unassigned documents from those marked not recurring', async () => {
    mocks.get.mockImplementation((path: string) => Promise.resolve(path.endsWith('/exclusion-rules') ? { rules: [], suggestions: [], missing_added: false } : [{ document_id: 2, origin: 'source' }]));
    renderReview();
    expect(await screen.findByRole('button', { name: 'Unassigned' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.queryByRole('checkbox', { name: 'Select Notice' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Marked not recurring' }));
    expect(screen.getByRole('checkbox', { name: 'Select Notice' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByRole('checkbox', { name: 'Select Notice' })).toBeInTheDocument();
  });

  it('requires a correspondent refresh when assignment outcome is uncertain', async () => {
    mocks.add.mockRejectedValue(new Error('Connection lost'));
    const { onChanged } = renderReview();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Notice' }));
    fireEvent.change(screen.getByLabelText('Assign selected to'), { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Assign selected' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Assignment outcome could not be confirmed');
    expect(screen.queryByRole('button', { name: 'Assign selected' })).not.toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: 'Refresh correspondent' }));
    expect(onChanged).toHaveBeenCalledWith(false);
  });

  it('checks one document on demand, previews evidence, and confirms only membership', async () => {
    mocks.suggestions.mockResolvedValue({ candidates: [{
      series_id: 's1', fingerprint: 'reviewed-evidence', reasons: ['Same document type and title pattern'],
      evidence_document: { id: 1, title: 'Reviewed statement', created: '2026-01-01' },
    }], limited: true });
    const { onChanged, onPreview } = renderReview();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Notice' }));
    expect(mocks.suggestions).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Check possible series' }));
    expect(await screen.findByText('Same document type and title pattern')).toBeInTheDocument();
    expect(screen.getByText('The check was limited; other matches may exist.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View Reviewed statement' }));
    expect(onPreview).toHaveBeenCalledWith(documents[0]);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm membership' }));
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(2, 's1', 'reviewed-evidence'));
    expect(onChanged).toHaveBeenCalledWith(true, [2], 's1', 'Titles were not changed.');
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('dismisses suggestions and refreshes the evidence', async () => {
    mocks.suggestions.mockResolvedValueOnce({ candidates: [{
      series_id: 's1', fingerprint: 'f', reasons: ['Matching account'],
      evidence_document: { id: 42, title: 'Earlier statement', created: '2025-12-01' },
      possible_overlap: true,
    }], limited: false }).mockResolvedValue({ candidates: [], limited: false });
    const { onPreview } = renderReview();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Notice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check possible series' }));
    expect(await screen.findByText(/may be duplicates/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View Earlier statement' }));
    expect(onPreview).toHaveBeenCalledWith({ id: 42, title: 'Earlier statement', created: '2025-12-01', tags: [] });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss suggestion' }));
    await waitFor(() => expect(mocks.dismiss).toHaveBeenCalledWith(2, 's1', 'f'));
    expect(await screen.findByText('No series suggestion identified for this document.')).toBeInTheDocument();
  });

  it('requires refresh after an uncertain suggestion decision', async () => {
    mocks.suggestions.mockResolvedValue({ candidates: [{
      series_id: 's1', fingerprint: 'f', reasons: ['Matching account'],
      evidence_document: { id: 1, title: 'Reviewed statement', created: '2026-01-01' },
    }], limited: false });
    mocks.confirm.mockRejectedValue(new Error('Connection lost'));
    const { onChanged } = renderReview();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Notice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check possible series' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('The decision could not be confirmed');
    expect(screen.queryByRole('button', { name: 'Confirm membership' })).not.toBeInTheDocument();
    fireEvent.click(within(alert).getByRole('button', { name: 'Refresh correspondent' }));
    expect(onChanged).toHaveBeenCalledWith(false);
  });

  it('retries a failed suggestion lookup without changing membership', async () => {
    mocks.suggestions.mockRejectedValueOnce(new Error('Offline')).mockResolvedValue({ candidates: [], limited: false });
    renderReview();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Notice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Check possible series' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('Series suggestions unavailable: Offline');
    fireEvent.click(within(alert).getByRole('button', { name: 'Retry suggestions' }));
    expect(await screen.findByText('No series suggestion identified for this document.')).toBeInTheDocument();
    expect(mocks.confirm).not.toHaveBeenCalled();
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('creates an optional rule and presents future matches for review', async () => {
    let ruleCreated = false;
    mocks.get.mockImplementation((path: string) => Promise.resolve(path.endsWith('/exclusion-rules')
      ? { rules: ruleCreated ? [{ id: 'r1', example_title: 'Reviewed statement' }] : [], suggestions: ruleCreated ? [{ document_id: 2, rule_id: 'r1', example_title: 'Reviewed statement' }] : [], missing_added: false }
      : []));
    mocks.post.mockImplementation(() => { ruleCreated = true; return Promise.resolve(); });
    renderReview();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Notice' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Suggest not recurring for future documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected not recurring' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(base, { document_ids: [2], create_rule: true }));
    expect(await screen.findByText(/Suggested not recurring: same document type and title pattern/)).toBeInTheDocument();
    fireEvent.click(screen.getByText('Manage not-recurring rules (1)'));
    fireEvent.click(screen.getByRole('button', { name: 'Remove rule' }));
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith('/api/sources/7/series-analysis/exclusion-rules/r1'));
  });

  it('keeps the selection when rule evidence is rejected', async () => {
    mocks.post.mockRejectedValueOnce(new ApiError('A document type is required.', 422));
    renderReview();
    const selected = await screen.findByRole('checkbox', { name: 'Select Notice' });
    fireEvent.click(selected);
    fireEvent.click(screen.getByRole('checkbox', { name: /Suggest not recurring for future documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected not recurring' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No decision was saved');
    expect(selected).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: /Suggest not recurring for future documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected not recurring' }));
    await waitFor(() => expect(mocks.post).toHaveBeenLastCalledWith(base, { document_ids: [2] }));
  });

  it('dismisses and restores an individual advisory suggestion', async () => {
    let dismissed = false;
    const suggestion = { document_id: 2, rule_id: 'r1', example_title: 'Reviewed statement' };
    mocks.get.mockImplementation((path: string) => Promise.resolve(path.endsWith('/exclusion-rules')
      ? { rules: [{ id: 'r1', example_title: 'Reviewed statement' }], suggestions: dismissed ? [] : [suggestion], dismissed: dismissed ? [suggestion] : [], missing_added: false }
      : []));
    mocks.post.mockImplementation(() => { dismissed = true; return Promise.resolve(); });
    mocks.delete.mockImplementation(() => { dismissed = false; return Promise.resolve({ restored: 1 }); });
    renderReview();
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss suggestion' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/sources/7/series-analysis/exclusion-rules/r1/dismiss/2'));
    fireEvent.click(await screen.findByText('Manage not-recurring rules (1)'));
    fireEvent.click(await screen.findByRole('button', { name: 'Restore suggestion' }));
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith('/api/sources/7/series-analysis/exclusion-rules/r1/dismiss/2'));
    expect(await screen.findByRole('button', { name: 'Dismiss suggestion' })).toBeInTheDocument();
  });
});
