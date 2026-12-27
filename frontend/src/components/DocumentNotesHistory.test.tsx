import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DocumentNotesHistory from './DocumentNotesHistory';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ api: { get, post } }));

beforeEach(() => {
  get.mockReset();
  post.mockReset();
});

it('saves a shared note to Paperless and shows recorded sources', async () => {
  post.mockResolvedValue({});
  get.mockResolvedValue({
    events: [
      { id: 'paperless-1', source: 'paperless', kind: 'note', text: 'Called today' },
      { id: 'owl-1', source: 'owl', kind: 'action', action_title: 'Call', previous_status: 'pending', new_status: 'completed' },
    ],
    completion_notes: [],
  });
  render(<DocumentNotesHistory documentId={42} />);
  fireEvent.change(screen.getByLabelText('Add a shared document note'), { target: { value: 'Called today' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save to Paperless' }));
  await waitFor(() => expect(post).toHaveBeenCalledWith('/api/queue/documents/42/notes', { note: 'Called today' }));
  expect(await screen.findByText('Paperless note')).toBeInTheDocument();
  expect(screen.getByText('OWL action')).toBeInTheDocument();
});

it('warns against retrying a note whose save outcome is unknown', async () => {
  post.mockRejectedValue(new Error('timeout'));
  render(<DocumentNotesHistory documentId={42} />);
  fireEvent.change(screen.getByLabelText('Add a shared document note'), { target: { value: 'Follow up' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save to Paperless' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Check Paperless before trying again');
  expect(screen.getByLabelText('Add a shared document note')).toHaveValue('Follow up');
});

it('reports unsaved note drafts to its host until saved', async () => {
  const onDirtyChange = vi.fn();
  post.mockResolvedValue({});
  get.mockResolvedValue({ events: [], completion_notes: [] });
  render(<DocumentNotesHistory documentId={42} onDirtyChange={onDirtyChange} />);
  fireEvent.change(screen.getByLabelText('Add a shared document note'), { target: { value: 'Follow up' } });
  expect(onDirtyChange).toHaveBeenLastCalledWith(true);
  fireEvent.click(screen.getByRole('button', { name: 'Save to Paperless' }));
  await waitFor(() => expect(onDirtyChange).toHaveBeenLastCalledWith(false));
});

it('separates Paperless notes from the combined action history', async () => {
  get.mockResolvedValue({
    events: [
      { id: 'n1', source: 'paperless', kind: 'note', text: 'Called today' },
      { id: 'a1', source: 'owl', kind: 'action', action_title: 'Call', event_type: 'completed' },
    ],
    completion_notes: [],
  });
  const { rerender } = render(<DocumentNotesHistory documentId={42} mode="notes" />);
  expect(await screen.findByText('Called today')).toBeInTheDocument();
  expect(screen.queryByText('OWL action')).not.toBeInTheDocument();
  rerender(<DocumentNotesHistory documentId={42} mode="history" />);
  expect(await screen.findByText('OWL action')).toBeInTheDocument();
  expect(screen.queryByLabelText('Add a shared document note')).not.toBeInTheDocument();
});

it('keeps the compact note entry free of old notes', async () => {
  const onOpenNotes = vi.fn();
  post.mockResolvedValue({});
  render(<DocumentNotesHistory documentId={42} mode="entry" onOpenNotes={onOpenNotes} />);
  fireEvent.change(screen.getByLabelText('Add a shared document note'), { target: { value: 'Follow up' } });
  fireEvent.click(screen.getByRole('button', { name: 'Save to Paperless' }));
  await waitFor(() => expect(post).toHaveBeenCalledOnce());
  expect(get).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'View notes' }));
  expect(onOpenNotes).toHaveBeenCalledOnce();
});

it('shows notes and history without write controls in read-only mode', async () => {
  get.mockResolvedValue({
    events: [{ id: 'n1', source: 'paperless', kind: 'note', text: 'Called today' }],
    completion_notes: [{ id: 'p1', action_title: 'Pay', state: 'uncertain', last_error: null }],
  });
  const { rerender } = render(<DocumentNotesHistory documentId={42} mode="notes" readOnly />);
  expect(await screen.findByText('Called today')).toBeInTheDocument();
  expect(screen.queryByLabelText('Add a shared document note')).not.toBeInTheDocument();
  rerender(<DocumentNotesHistory documentId={42} mode="history" readOnly />);
  expect(await screen.findByText(/Check Paperless before retrying/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Retry missing note' })).not.toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
});
