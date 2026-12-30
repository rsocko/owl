import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import PaperlessImports from './PaperlessImports';
import type { PaperlessImport } from '../lib/paperlessImports';
import { ApiError } from '../lib/api';

const mocks = vi.hoisted(() => ({
  list: vi.fn(), detail: vi.fn(), sync: vi.fn(), dismiss: vi.fn(),
  restore: vi.fn(),
}));
vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/api')>();
  return { ...actual, endpoints: { imports: mocks } };
});

const item: PaperlessImport = {
  id: 'group-1', status: 'resolved', owl_status: 'resolved', kind: 'duplicate',
  duplicate_of: 42, document_title: 'Water bill', document_state: 'trash',
  task_count: 1, paperless_acknowledged: true, available: true,
  trash_url: 'https://paperless.example/trash',
  deleted_at: '2026-03-01T10:00:00Z', trash_delay: 14,
  created_at: '2026-03-01T10:00:00Z', resolved_at: '2026-03-02T10:00:00Z',
  last_synced_at: '2026-03-02T10:00:00Z',
  history: [{ action: 'dismiss', at: '2026-03-02T10:00:00Z' }],
  tasks: [{
    id: 3, task_id: 'task-3', status: 'failure', acknowledged: true,
    date_created: '2026-03-01T10:00:00Z', trigger_source: 'mail',
    input_data: { filename: 'bill.pdf', mime_type: 'application/pdf' },
    result_data: { duplicate_of: 42, duplicate_in_trash: true },
  }],
};
function show(path = '/imports') {
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/imports" element={<PaperlessImports />} />
    <Route path="/imports/:importId" element={<PaperlessImports />} />
  </Routes></MemoryRouter>);
}

describe('Paperless imports', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.list.mockResolvedValue({ items: [item], total: 1, limit: 50, offset: 0, available: true, last_synced_at: item.last_synced_at, sources: ['mail', 'api'] });
    mocks.detail.mockResolvedValue(item);
    mocks.sync.mockResolvedValue({});
    mocks.restore.mockResolvedValue({ ...item, document_state: 'live' });
  });

  it('filters history and drills into a resolved item without dismissing it', async () => {
    show();
    fireEvent.change(await screen.findByLabelText('What happened'), { target: { value: 'trashed' } });
    fireEvent.change(screen.getByLabelText('Source'), { target: { value: 'mail' } });
    fireEvent.change(screen.getByLabelText('Status'), { target: { value: 'resolved' } });
    await waitFor(() => expect(mocks.list).toHaveBeenLastCalledWith(expect.stringContaining('kind=trashed')));
    expect(mocks.list.mock.lastCall?.[0]).toContain('source=mail');
    expect(mocks.list.mock.lastCall?.[0]).toContain('status=resolved');
    fireEvent.click(await screen.findByRole('link', { name: 'bill.pdf' }));
    expect(await screen.findByText('The matching document was in Trash when this file arrived.', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('task-3')).toBeInTheDocument();
    expect(screen.getByText('application/pdf')).toBeInTheDocument();
    expect(screen.getByText(/based on Paperless's 14-day retention setting/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore document' })).toBeEnabled();
    expect(screen.getByRole('link', { name: 'View in Paperless Trash' })).toHaveAttribute('href', 'https://paperless.example/trash');
    expect(screen.queryByRole('button', { name: /reopen|dismiss|review later/i })).not.toBeInTheDocument();
    expect(screen.getByText(/Paperless last reported this notice was cleared/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Refresh status' })).toBeEnabled();
    expect(mocks.dismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Full task record'));
    expect(screen.getByText(/"duplicate_in_trash": true/)).toBeInTheDocument();
  });

  it('sorts by newest attempt by default and resets pagination when priority is selected', async () => {
    mocks.list.mockResolvedValue({ items: [item], total: 100, limit: 50, offset: 0, available: true, sources: [] });
    show();
    expect(await screen.findByRole('link', { name: 'bill.pdf' })).toBeInTheDocument();
    expect(mocks.list.mock.lastCall?.[0]).toContain('sort=recent');
    expect(mocks.list.mock.lastCall?.[0]).toContain('status=pending');
    expect(screen.getByLabelText('Status')).toHaveValue('pending');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await waitFor(() => expect(mocks.list.mock.lastCall?.[0]).toContain('offset=50'));
    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'priority' } });
    await waitFor(() => {
      expect(mocks.list.mock.lastCall?.[0]).toContain('sort=priority');
      expect(mocks.list.mock.lastCall?.[0]).toContain('offset=0');
    });
  });

  it('shows complete failure messages for every grouped task', async () => {
    const text = 'A long import error: ' + 'detail '.repeat(30);
    mocks.detail.mockResolvedValue({ ...item, status: 'open', owl_status: 'pending', paperless_acknowledged: false, kind: 'failure', duplicate_of: null, document_state: 'unknown', tasks: [{ ...item.tasks[0], acknowledged: false, result_data: { error_message: text } }] });
    show('/imports/group-1');
    expect(await screen.findByText(text.trim())).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
  });

  it('shows a non-import task with its type and full error', async () => {
    mocks.detail.mockResolvedValue({ ...item, status: 'open', owl_status: 'pending', paperless_acknowledged: false, kind: 'failure', duplicate_of: null, document_state: 'unknown', tasks: [{ id: 8, task_type: 'mail_fetch', task_type_display: 'Mail Fetch', status: 'failure', acknowledged: false, input_data: {}, result_data: { error_message: 'Mailbox unavailable' } }] });
    show('/imports/group-1');
    expect(await screen.findByRole('heading', { name: 'Mail Fetch' })).toBeInTheDocument();
    expect(screen.getByText('Mailbox unavailable')).toBeInTheDocument();
    expect(screen.getByText('Task failed')).toBeInTheDocument();
  });

  it('offers dismissal for a task needing attention', async () => {
    mocks.detail.mockResolvedValue({ ...item, status: 'open', owl_status: 'pending', paperless_acknowledged: false, tasks: [{ ...item.tasks[0], acknowledged: false }] });
    show('/imports/group-1');
    expect(await screen.findByText('Needs attention')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /review later|reopen/i })).not.toBeInTheDocument();
  });

  it('does not retry an uncertain restore until status is refreshed', async () => {
    mocks.restore.mockRejectedValue(new Error('Acknowledgement failed'));
    show('/imports/group-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Restore document' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Acknowledgement failed');
    expect(screen.getByRole('button', { name: 'Restore document' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh status' }));
    await waitFor(() => expect(mocks.sync).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: 'Restore document' })).toBeEnabled();
    expect(mocks.restore).toHaveBeenCalledTimes(1);
  });

  it('distinguishes a confirmed restore from a failed acknowledgement', async () => {
    mocks.restore.mockRejectedValue(new ApiError('Acknowledgement unavailable', 502, {
      error: { details: { restore_confirmed: true } },
    }));
    show('/imports/group-1');
    fireEvent.click(await screen.findByRole('button', { name: 'Restore document' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The document was restored, but acknowledgment could not be confirmed');
    expect(screen.getByRole('button', { name: 'Restore document' })).toBeDisabled();
  });

  it('shows unavailable Paperless data without enabling remote mutations', async () => {
    mocks.detail.mockResolvedValue({ ...item, status: 'open', owl_status: 'pending', paperless_acknowledged: false, available: false, tasks: [{ ...item.tasks[0], acknowledged: false }] });
    show('/imports/group-1');
    expect(await screen.findByText(/Paperless is unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore document' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    expect(within(screen.getByRole('article')).getByText('task-3')).toBeInTheDocument();
  });

  it('labels missing tasks as last known and blocks actions requiring acknowledgment', async () => {
    mocks.detail.mockResolvedValue({ ...item, status: 'open', paperless_acknowledged: false, unavailable_task_count: 1, tasks: [{ ...item.tasks[0], acknowledged: false }] });
    show('/imports/group-1');
    expect(await screen.findByText('Last known: Needs attention')).toBeInTheDocument();
    expect(screen.getByText(/Paperless no longer returned one task/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Restore document' })).toBeDisabled();
  });
});
