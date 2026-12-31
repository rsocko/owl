import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import DocumentDeletionNotice from './DocumentDeletionNotice';

const { restoreDeletion } = vi.hoisted(() => ({ restoreDeletion: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: { documents: { restoreDeletion } } }));

it('offers Undo in a toast and reflects a restore elsewhere', async () => {
  restoreDeletion.mockResolvedValue({});
  render(<MemoryRouter><DocumentDeletionNotice /></MemoryRouter>);
  window.dispatchEvent(new CustomEvent('owl-document-deleted', {
    detail: { document_id: 42, deletion_event_id: 'evt' },
  }));
  const button = await screen.findByRole('button', { name: 'Undo' });
  fireEvent.click(button);
  await waitFor(() => expect(restoreDeletion).toHaveBeenCalledWith('evt'));
  window.dispatchEvent(new CustomEvent('owl-document-restored', {
    detail: { document_id: 42, deletion_event_id: 'evt' },
  }));
  expect(await screen.findByText(/was restored in Paperless/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Restore in Paperless' })).not.toBeInTheDocument();
});

it('keeps the restore option available after the Undo toast expires', () => {
  vi.useFakeTimers();
  try {
    render(<MemoryRouter><DocumentDeletionNotice /></MemoryRouter>);
    act(() => {
      window.dispatchEvent(new CustomEvent('owl-document-deleted', {
        detail: { document_id: 42, deletion_event_id: 'evt' },
      }));
    });
    expect(screen.getByRole('button', { name: 'Undo' })).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(8_000); });
    expect(screen.getByRole('button', { name: 'Restore in Paperless' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View history' })).toHaveAttribute('href', '/corrections');
  } finally {
    vi.useRealTimers();
  }
});
