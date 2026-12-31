import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentGroupDetail from './DocumentGroupDetail';

const mocks = vi.hoisted(() => ({
  detail: vi.fn(), status: vi.fn(), matching: vi.fn(), disableMatching: vi.fn(),
  browseDocuments: vi.fn(), bulkEdit: vi.fn(), bulkEditTask: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  ApiError: class extends Error { status = 400; },
  endpoints: {
    documentGroups: mocks,
    documentViews: mocks,
  },
}));

const group = {
  tag_id: 3, name: 'Kitchen', path: ['Groups', 'Kitchen'], tag_available: true,
  status: 'closed', revision: 2, writes_enabled: true,
  subgroups: [{ tag_id: 4, name: 'Cabinets', path: ['Groups', 'Kitchen', 'Cabinets'], status: 'open', revision: 1 }],
  documents: [
    { id: 10, title: 'Contract', created: '2026-01-01', correspondent_id: 7, correspondent_name: 'Builder', direct: true, matching_paths: [['Groups', 'Kitchen']] },
    { id: 11, title: 'Receipt', created: '2026-02-01', correspondent_id: 8, correspondent_name: 'Shop', direct: false, matching_paths: [['Groups', 'Kitchen', 'Cabinets']] },
  ],
};

function renderDetail() {
  return render(<MemoryRouter initialEntries={['/document-groups/3']}><Routes>
    <Route path="/document-groups/:tagId" element={<DocumentGroupDetail />} />
  </Routes></MemoryRouter>);
}

beforeEach(() => {
  sessionStorage.clear();
  vi.resetAllMocks();
  mocks.detail.mockResolvedValue(group);
});

describe('Document group detail', () => {
  it('distinguishes direct and child membership and warns before adding to a closed group', async () => {
    mocks.browseDocuments.mockResolvedValue({ results: [{ id: 12, title: 'Invoice' }], count: 1 });
    mocks.bulkEdit.mockResolvedValue({ status: 'completed' });
    renderDetail();
    expect(await screen.findByText('Builder')).toBeInTheDocument();
    expect(screen.getByText('Shop')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter by document or correspondent'), { target: { value: 'shop' } });
    expect(screen.queryByText('Contract')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Filter by document or correspondent'), { target: { value: '' } });
    fireEvent.click(screen.getByLabelText('Include child-tag documents'));
    expect(screen.queryByText('Receipt')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Search Paperless documents'), { target: { value: 'Invoice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByLabelText('Invoice · Unknown date'));
    const add = screen.getByRole('button', { name: 'Add selected to group' });
    expect(add).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I understand this group is closed/));
    fireEvent.click(add);
    await waitFor(() => expect(mocks.bulkEdit).toHaveBeenCalledWith({ document_ids: [12], method: 'add_tag', value: 3 }));
    expect(mocks.status).not.toHaveBeenCalled();
  });

  it('persists uncertain edits and requires checking Paperless before another write', async () => {
    mocks.bulkEdit.mockRejectedValue(new Error('Network failed'));
    const view = renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove direct tag' }));
    expect(await screen.findByText('Paperless edit unconfirmed')).toBeInTheDocument();
    view.unmount();
    renderDetail();
    expect(await screen.findByText('Paperless edit unconfirmed')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Remove direct tag' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'I checked Paperless' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Remove direct tag' })).toBeEnabled());
  });

  it('can select documents across searches for one Paperless edit', async () => {
    mocks.detail.mockResolvedValue({ ...group, status: 'open' });
    mocks.browseDocuments.mockResolvedValueOnce({ results: [{ id: 12, title: 'Invoice' }], count: 1 })
      .mockResolvedValueOnce({ results: [{ id: 13, title: 'Letter' }], count: 1 });
    mocks.bulkEdit.mockResolvedValue({ status: 'completed' });
    renderDetail();
    const search = await screen.findByLabelText('Search Paperless documents');
    fireEvent.change(search, { target: { value: 'Invoice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByLabelText('Invoice · Unknown date'));
    fireEvent.change(search, { target: { value: 'Letter' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByLabelText('Letter · Unknown date'));
    fireEvent.click(screen.getByRole('button', { name: 'Add selected to group' }));
    await waitFor(() => expect(mocks.bulkEdit).toHaveBeenCalledWith({ document_ids: [12, 13], method: 'add_tag', value: 3 }));
  });

  it('selects a visible range without losing selections from earlier searches', async () => {
    mocks.detail.mockResolvedValue({ ...group, status: 'open' });
    mocks.browseDocuments.mockResolvedValueOnce({ results: [{ id: 12, title: 'Earlier' }], count: 1 })
      .mockResolvedValueOnce({ results: [
        { id: 13, title: 'First' }, { id: 14, title: 'Middle' }, { id: 15, title: 'Last' },
      ], count: 3 });
    renderDetail();
    const search = await screen.findByLabelText('Search Paperless documents');
    fireEvent.change(search, { target: { value: 'Earlier' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByLabelText('Earlier · Unknown date'));
    fireEvent.change(search, { target: { value: 'Other' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByLabelText('First · Unknown date'));
    fireEvent.click(screen.getByLabelText('Last · Unknown date'), { shiftKey: true });
    expect(screen.getByLabelText('Middle · Unknown date')).toBeChecked();
    expect(screen.getByText('4 selected across searches (maximum 100).')).toBeInTheDocument();
  });

  it('resumes a queued Paperless task after remounting', async () => {
    sessionStorage.setItem('owl:group-edit:3', JSON.stringify({ taskId: 'task-1' }));
    mocks.bulkEditTask.mockResolvedValue({ status: 'success' });
    renderDetail();
    expect(await screen.findByText('Paperless completed the tag change.')).toBeInTheDocument();
    expect(mocks.bulkEditTask).toHaveBeenCalledWith('task-1');
    expect(mocks.bulkEdit).not.toHaveBeenCalled();
    expect(sessionStorage.getItem('owl:group-edit:3')).toBeNull();
  });

  it('closes only the subgroups selected by the user', async () => {
    mocks.detail.mockResolvedValue({ ...group, status: 'open' });
    mocks.status.mockResolvedValue({});
    renderDetail();
    fireEvent.click(await screen.findByRole('button', { name: 'Close group' }));
    fireEvent.click(screen.getByLabelText('Also close Groups › Kitchen › Cabinets'));
    fireEvent.click(screen.getByRole('button', { name: 'Close selected groups' }));
    await waitFor(() => expect(mocks.status).toHaveBeenCalledWith(3, 'closed', 2, [{ tag_id: 4, revision: 1 }]));
    expect(mocks.disableMatching).not.toHaveBeenCalled();
  });
});
