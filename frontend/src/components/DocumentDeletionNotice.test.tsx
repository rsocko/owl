import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import DocumentDeletionNotice from './DocumentDeletionNotice';

const { restoreDeletion } = vi.hoisted(() => ({ restoreDeletion: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: { documents: { restoreDeletion } } }));

it('keeps recovery accessible after navigation and reflects a restore elsewhere', async () => {
  restoreDeletion.mockResolvedValue({});
  render(<MemoryRouter><DocumentDeletionNotice /></MemoryRouter>);
  window.dispatchEvent(new CustomEvent('owl-document-deleted', {
    detail: { document_id: 42, deletion_event_id: 'evt' },
  }));
  const button = await screen.findByRole('button', { name: 'Restore in Paperless' });
  expect(screen.getByRole('link', { name: 'View history' })).toHaveAttribute('href', '/corrections');
  fireEvent.click(button);
  await waitFor(() => expect(restoreDeletion).toHaveBeenCalledWith('evt'));
  window.dispatchEvent(new CustomEvent('owl-document-restored', {
    detail: { document_id: 42, deletion_event_id: 'evt' },
  }));
  expect(await screen.findByText(/was restored in Paperless/)).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Restore in Paperless' })).not.toBeInTheDocument();
});
