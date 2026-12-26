import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import UnassignedDocuments from './UnassignedDocuments';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), add: vi.fn() }));
vi.mock('../lib/api', () => ({
  api: { get: mocks.get, post: mocks.post, delete: mocks.delete },
  endpoints: { documentSources: { addSeriesMembers: mocks.add }, statements: { documentThumb: (id: string) => `/thumb/${id}` } },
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
  mocks.get.mockReset().mockResolvedValue([]);
  mocks.post.mockReset().mockResolvedValue(undefined);
  mocks.delete.mockReset().mockResolvedValue({ restored: 1 });
  mocks.add.mockReset().mockResolvedValue({});
});

describe('Unassigned document review', () => {
  it('previews and assigns unassigned documents without confirming a period', async () => {
    const { onChanged, onPreview } = renderReview();
    const checkbox = await screen.findByRole('checkbox', { name: 'Select Notice' });
    expect(screen.queryByRole('checkbox', { name: 'Select Reviewed statement' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View Notice' }));
    expect(onPreview).toHaveBeenCalledWith(documents[1]);
    fireEvent.click(checkbox);
    fireEvent.change(screen.getByLabelText('Assign selected to'), { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Assign selected' }));
    await waitFor(() => expect(mocks.add).toHaveBeenCalledWith('s1', [2]));
    expect(onChanged).toHaveBeenCalledWith(true);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('marks individual documents and restores only the chosen decision origin', async () => {
    let excluded = false;
    mocks.get.mockImplementation(() => Promise.resolve(excluded ? [
      { document_id: 2, origin: 'source' }, { document_id: 2, origin: 'legacy' },
    ] : []));
    mocks.post.mockImplementation(() => { excluded = true; return Promise.resolve(); });
    renderReview();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Notice' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected not recurring' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(base, { document_ids: [2] }));
    fireEvent.click(await screen.findByRole('button', { name: 'Not recurring' }));
    expect(screen.getByText('Marked not recurring')).toBeInTheDocument();
    fireEvent.click(screen.getByText(/Restore documents marked not recurring/));
    fireEvent.click(screen.getByRole('button', { name: 'Restore document #2 from legacy decision' }));
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith(base, { document_ids: [2], origin: 'legacy' }));
    expect(mocks.add).not.toHaveBeenCalled();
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
});
