import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import QuickTriageGroups from './QuickTriageGroups';

const mocks = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), bulkEdit: vi.fn(), bulkEditTask: vi.fn(), documentCore: vi.fn() }));
vi.mock('../../lib/api', () => ({
  ApiError: class extends Error { status = 400; },
  endpoints: {
    documentGroups: { list: mocks.list, create: mocks.create },
    documentViews: { bulkEdit: mocks.bulkEdit, bulkEditTask: mocks.bulkEditTask },
    intake: { documentCore: mocks.documentCore },
  },
}));

const open = { tag_id: 8, name: 'Renovation', path: ['Projects', 'Renovation'], status: 'open', tag_available: true, revision: 1 };
const closed = { tag_id: 9, name: 'Old project', path: ['Projects', 'Old project'], status: 'closed', tag_available: true, revision: 1 };
const renderGroups = (onAdded = vi.fn(), onPendingChange = vi.fn()) => render(<QuickTriageGroups
  documentId={42} tagIds={[]} writesEnabled disabled={false} onAdded={onAdded} onPendingChange={onPendingChange}
/>);

beforeEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
  mocks.list.mockResolvedValue({ groups: [open, closed], tags: [], root_tag_id: 1 });
});

it('adds an open group explicitly without assigning closed groups', async () => {
  mocks.bulkEdit.mockResolvedValue({ status: 'completed' });
  const onAdded = vi.fn();
  renderGroups(onAdded);
  expect(await screen.findByText('Projects › Renovation')).toBeInTheDocument();
  expect(screen.queryByText('Projects › Old project')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Add' }));
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith(42, 8, 'Renovation'));
  expect(mocks.bulkEdit).toHaveBeenCalledWith({ document_ids: [42], method: 'add_tag', value: 8 });
  expect(sessionStorage.getItem('owl:quick-triage-group:42')).toBeNull();
});

it('suggests open groups supported by other documents without adding them automatically', async () => {
  mocks.list.mockImplementation((correspondentId?: number) => Promise.resolve({
    groups: correspondentId ? [{ ...open, local_count: 2 }, { ...closed, local_count: 1 }] : [open, closed],
    tags: [], root_tag_id: 1,
  }));
  mocks.bulkEdit.mockResolvedValue({ status: 'completed' });
  const onAdded = vi.fn();
  render(<QuickTriageGroups documentId={42} correspondentId={7} tagIds={[]} writesEnabled disabled={false}
    onAdded={onAdded} onPendingChange={vi.fn()} />);
  expect(await screen.findByText(/2 related documents/)).toBeInTheDocument();
  expect(mocks.list).toHaveBeenCalledWith(7, 42);
  expect(mocks.bulkEdit).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Add suggested group' }));
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith(42, 8, 'Renovation'));
});

it('shows unavailable suggestions without blocking the group picker', async () => {
  mocks.list.mockImplementation((correspondentId?: number) => correspondentId
    ? Promise.reject(new Error('offline'))
    : Promise.resolve({ groups: [open], tags: [], root_tag_id: 1 }));
  render(<QuickTriageGroups documentId={42} correspondentId={7} tagIds={[]} writesEnabled disabled={false}
    onAdded={vi.fn()} onPendingChange={vi.fn()} />);
  expect(await screen.findByText(/Related group suggestions are unavailable/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled();
});

it('keeps an uncertain addition across remounts until the document is checked', async () => {
  mocks.bulkEdit.mockRejectedValue(new Error('Connection lost'));
  const first = renderGroups();
  fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
  expect(await screen.findByText(/may have been submitted/)).toBeInTheDocument();
  first.unmount();
  const onAdded = vi.fn();
  mocks.documentCore.mockResolvedValue({ document: { tags: [8] } });
  renderGroups(onAdded);
  expect(await screen.findByText(/change for Renovation is unconfirmed/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Check document' }));
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith(42, 8, 'Renovation'));
  expect(mocks.bulkEdit).toHaveBeenCalledTimes(1);
});

it('tracks an asynchronous task and only reports membership when it succeeds', async () => {
  let resolve!: (value: { status: 'success' }) => void;
  mocks.bulkEdit.mockResolvedValue({ task_id: 'task-8' });
  mocks.bulkEditTask.mockImplementation(() => new Promise((done) => { resolve = done; }));
  const onAdded = vi.fn();
  renderGroups(onAdded);
  fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
  expect(await screen.findByText(/Adding to Renovation in Paperless/)).toBeInTheDocument();
  await waitFor(() => expect(mocks.bulkEditTask).toHaveBeenCalledWith('task-8'));
  expect(onAdded).not.toHaveBeenCalled();
  resolve({ status: 'success' });
  await waitFor(() => expect(onAdded).toHaveBeenCalledWith(42, 8, 'Renovation'));
});

it('keeps a failed Paperless task unconfirmed rather than resubmitting it', async () => {
  mocks.bulkEdit.mockResolvedValue({ task_id: 'task-8' });
  mocks.bulkEditTask.mockResolvedValue({ status: 'failure' });
  const onAdded = vi.fn();
  renderGroups(onAdded);
  fireEvent.click(await screen.findByRole('button', { name: 'Add' }));
  expect(await screen.findByText(/Paperless did not confirm the change/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add' })).toBeDisabled();
  expect(onAdded).not.toHaveBeenCalled();
  expect(mocks.bulkEdit).toHaveBeenCalledTimes(1);
  expect(JSON.parse(sessionStorage.getItem('owl:quick-triage-group:42')!)).toEqual({ tagId: 8, name: 'Renovation' });
});

it('keeps uncertain group creation blocked after reopening', async () => {
  mocks.create.mockRejectedValue(new Error('Connection lost'));
  const first = renderGroups();
  fireEvent.click(await screen.findByText('New group'));
  fireEvent.change(screen.getByLabelText('Group name'), { target: { value: 'Roof' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
  expect(await screen.findByText(/Check the group list and Paperless/)).toBeInTheDocument();
  first.unmount();
  renderGroups();
  fireEvent.click(await screen.findByText('New group'));
  expect(screen.getByText(/Creation may have reached Paperless/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Group name'), { target: { value: 'Roof' } });
  expect(screen.getByRole('button', { name: 'Create group' })).toBeDisabled();
});
