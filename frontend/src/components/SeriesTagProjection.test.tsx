import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from '../lib/api';
import SeriesTagProjection from './SeriesTagProjection';

vi.mock('../lib/api', () => ({
  api: { get: vi.fn(), put: vi.fn(), post: vi.fn() },
}));

const config = {
  enabled: true,
  tag_id: 7,
  write_enabled: true,
  items: [
    { document_id: 10, tag_id: 7, status: 'failed', reason: 'Connection failed', task_id: 'task-1', generation: 3, can_retry: true, can_leave_unchanged: false, can_remove_tag: false, can_add_tag: false, observed_member: null, observed_tagged: null, updated_at: '2026-01-01' },
    { document_id: 11, tag_id: 7, status: 'ownership_uncertain', reason: 'Already present', task_id: null, generation: 4, can_retry: false, can_leave_unchanged: true, can_remove_tag: true, can_add_tag: false, observed_member: false, observed_tagged: true, updated_at: '2026-01-02' },
    { document_id: 12, tag_id: 7, status: 'conflict', reason: null, task_id: null, generation: 5, can_retry: false, can_leave_unchanged: false, can_remove_tag: false, can_add_tag: true, observed_member: true, observed_tagged: false, updated_at: '2026-01-03' },
  ],
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(api.get).mockImplementation(async (path) => path.endsWith('/tags') ? [{ id: 7, name: 'Series' }, { id: 8, name: 'Other' }] as never : config as never);
});

describe('Paperless series tag projection', () => {
  it('previews separately, invalidates a preview on edits, and applies only after confirmation', async () => {
    vi.mocked(api.post).mockResolvedValueOnce({ preview_id: 'preview-1', documents: [
      { document_id: 21, action: 'would_add' }, { document_id: 22, action: 'already_tagged' },
      { document_id: 23, action: 'outside_series' }, { document_id: 24, action: 'outside_series' },
    ] }).mockResolvedValueOnce({ preview_id: 'preview-2', documents: [{ document_id: 21, action: 'would_add' }] })
      .mockResolvedValueOnce({ queued: 1 });
    render(<SeriesTagProjection />);
    expect(await screen.findByText(/cannot cancel tasks already queued/)).toBeInTheDocument();
    expect(screen.getByText(/tag cannot be changed after projection history exists/i)).toBeInTheDocument();
    expect(screen.getByText(/successful tag addition by OWL does not prove exclusive ownership/i)).toHaveTextContent('Any later removal requires review.');
    expect(screen.getByText(/uncertain submissions remain blocked from retry/i)).toHaveTextContent('an earlier Paperless task may still run');
    fireEvent.click(await screen.findByRole('button', { name: 'Preview backfill' }));
    expect(await screen.findByText(/already tagged — ownership not assumed/)).toBeInTheDocument();
    expect(screen.getByText(/1 to add; 1 already tagged; 2 outside confirmed series/)).toBeInTheDocument();
    expect(screen.getByText(/outside confirmed OWL series will be queued for review, not removed/)).toBeInTheDocument();
    expect(screen.getByText(/Document 23: already tagged outside a confirmed OWL series — would queue for review, not remove/)).toBeInTheDocument();
    expect(screen.getByText(/Document 24: already tagged outside a confirmed OWL series — would queue for review, not remove/)).toBeInTheDocument();
    expect(api.post).toHaveBeenCalledTimes(1);
    fireEvent.change(screen.getByLabelText('Existing Paperless tag'), { target: { value: '8' } });
    expect(screen.queryByText(/Backfill preview:/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Preview backfill' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Existing Paperless tag'), { target: { value: '7' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview backfill' }));
    expect(await screen.findByText(/1 to add; 0 already tagged/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm and queue backfill' }));
    await waitFor(() => expect(api.post).toHaveBeenLastCalledWith('/api/series-tag-projection/backfill/apply', { preview_id: 'preview-2' }));
    expect(await screen.findByText(/Backfill queued for 1/)).toBeInTheDocument();
  });

  it('saves only the chosen existing tag and exposes write-disabled state', async () => {
    vi.mocked(api.get).mockImplementation(async (path) => path.endsWith('/tags') ? [{ id: 7, name: 'Series' }] as never : { ...config, enabled: false, write_enabled: false } as never);
    vi.mocked(api.put).mockResolvedValue({ ...config, write_enabled: false });
    render(<SeriesTagProjection />);
    expect(await screen.findByText(/Paperless writes are disabled/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Enable series tag projection' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save series tag settings' }));
    await waitFor(() => expect(api.put).toHaveBeenCalledWith('/api/series-tag-projection', { enabled: true, tag_id: 7 }));
    expect(screen.getByRole('button', { name: 'Preview backfill' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Retry document 10' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Add tag to document 12…' })).toBeDisabled();
  });

  it('honors action availability and requires explicit removal confirmation with generation', async () => {
    vi.mocked(api.post).mockResolvedValue(undefined);
    render(<SeriesTagProjection />);
    expect(await screen.findByText('ownership uncertain')).toBeInTheDocument();
    expect(screen.getByText('conflict')).toBeInTheDocument();
    expect(screen.getByText(/not a confirmed OWL series member; tag present in Paperless/)).toBeInTheDocument();
    expect(screen.getByText(/confirmed OWL series member; tag absent from Paperless/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry document 11' })).not.toBeInTheDocument();
    const conflict = screen.getByText('Document 12').closest('li')!;
    expect(within(conflict).getByRole('button', { name: 'Refresh evidence for document 12' })).toBeInTheDocument();
    expect(within(conflict).queryByRole('button', { name: /Leave|Remove|Retry/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove tag from document 11…' }));
    expect(screen.getByText(/may have been added outside OWL/)).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm tag removal' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/series-tag-projection/items/11/review', { generation: 4, action: 'remove_tag', observed_member: false, observed_tagged: true }));
  });

  it('reports failures and blocks stale item actions until refreshed', async () => {
    vi.mocked(api.post).mockRejectedValueOnce(new Error('Conflict'));
    render(<SeriesTagProjection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry document 10' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Conflict');
    expect(screen.queryByRole('button', { name: 'Retry document 10' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try loading again' }));
    expect(await screen.findByRole('button', { name: 'Retry document 10' })).toBeInTheDocument();
  });

  it('submits only server-authorized retry and leave-unchanged actions', async () => {
    vi.mocked(api.post).mockResolvedValue(undefined);
    render(<SeriesTagProjection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Retry document 10' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/series-tag-projection/items/10/retry'));
    fireEvent.click(await screen.findByRole('button', { name: 'Leave document 11 unchanged' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/series-tag-projection/items/11/review', { generation: 4, action: 'leave_unchanged', observed_member: false, observed_tagged: true }));
  });

  it('does not offer review actions if either observation is unavailable', async () => {
    vi.mocked(api.get).mockImplementation(async (path) => path.endsWith('/tags') ? [{ id: 7, name: 'Series' }] as never : {
      ...config, items: [{ ...config.items[1], can_add_tag: true, observed_member: null }, { ...config.items[1], document_id: 13, can_add_tag: true, observed_tagged: null }],
    } as never);
    render(<SeriesTagProjection />);
    expect(await screen.findAllByText(/Review is unavailable until both observations are known/)).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /Leave document .* unchanged/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Remove tag from document/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Add tag to document/ })).not.toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });

  it('requires explicit confirmation to add a tag after review', async () => {
    vi.mocked(api.post).mockResolvedValue(undefined);
    render(<SeriesTagProjection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add tag to document 12…' }));
    expect(screen.getByText(/will not change unrelated tags, periods, or payments/)).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel addition' }));
    expect(screen.queryByRole('button', { name: 'Confirm tag addition' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add tag to document 12…' }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm tag addition' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/series-tag-projection/items/12/review', {
      generation: 5, action: 'add_tag', observed_member: true, observed_tagged: false,
    }));
  });

  it('refreshes conflict evidence without changing tags and reloads status', async () => {
    vi.mocked(api.post).mockResolvedValue(undefined);
    render(<SeriesTagProjection />);
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh evidence for document 12' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledWith('/api/series-tag-projection/items/12/refresh'));
    await waitFor(() => expect(vi.mocked(api.get).mock.calls.filter(([path]) => path === '/api/series-tag-projection')).toHaveLength(2));
    expect(api.post).toHaveBeenCalledTimes(1);
    expect(await screen.findByText(/Document 12 updated/)).toBeInTheDocument();
  });

  it('keeps durable status visible when tags fail and allows retrying the tag list', async () => {
    let rejectTags!: (reason: Error) => void;
    vi.mocked(api.get).mockImplementation((path) => path.endsWith('/tags')
      ? new Promise((_, reject) => { rejectTags = reject; })
      : Promise.resolve(config as never));
    render(<SeriesTagProjection />);
    expect(await screen.findByText('failed')).toBeInTheDocument();
    expect(screen.getByText('ownership uncertain')).toBeInTheDocument();
    expect(screen.getByText(/Only documents accessible to the Paperless connection are scanned/)).toBeInTheDocument();
    expect(screen.getByLabelText('Existing Paperless tag')).toBeDisabled();
    rejectTags(new Error('Paperless offline'));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load Paperless tags. Paperless offline');
    expect(screen.getByText('failed')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry document 10' })).toBeEnabled();
    vi.mocked(api.get).mockImplementation(async (path) => path.endsWith('/tags') ? [{ id: 7, name: 'Series' }] as never : config as never);
    fireEvent.click(screen.getByRole('button', { name: 'Retry loading tags' }));
    await waitFor(() => expect(screen.getByLabelText('Existing Paperless tag')).toBeEnabled());
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByText('ownership uncertain')).toBeInTheDocument();
  });

  it('displays a durable worker-level failure with item status', async () => {
    vi.mocked(api.get).mockImplementation(async (path) => path.endsWith('/tags') ? [{ id: 7, name: 'Series' }] as never : { ...config, worker_error: 'Worker unavailable' } as never);
    render(<SeriesTagProjection />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Series tag worker error: Worker unavailable');
    expect(screen.getByText('failed')).toBeInTheDocument();
  });
});
