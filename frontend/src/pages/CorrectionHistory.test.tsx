import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import CorrectionHistory from './CorrectionHistory';

const { corrections, restoreDeletion, undoCorrection } = vi.hoisted(() => ({
  corrections: vi.fn(), restoreDeletion: vi.fn(), undoCorrection: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  endpoints: {
    dashboard: { corrections, undoCorrection },
    documents: { restoreDeletion },
  },
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.spyOn(window, 'confirm').mockReturnValue(true);
  restoreDeletion.mockResolvedValue({});
});

it('shows deletion history and restores in Paperless rather than using correction undo', async () => {
  corrections.mockResolvedValue({
    items: [{
      id: 'evt', event_type: 'document_deleted', target_type: 'paperless_document', target_id: '42',
      payload: { status: 'completed', source: 'owl', deployment_id: 'deployment', title: 'Paystub', periods: [] },
      created_at: '2026-10-10T12:00:00Z', undone: false, paperless_synced: true,
    }],
    paperless_trash_url: 'https://paperless.test/trash',
  });
  render(<CorrectionHistory />);
  expect(await screen.findByText('Paystub')).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Open current Paperless trash' })).toHaveAttribute('href', 'https://paperless.test/trash');
  fireEvent.click(screen.getByRole('button', { name: 'Restore in Paperless' }));
  await waitFor(() => expect(restoreDeletion).toHaveBeenCalledWith('evt'));
  expect(undoCorrection).not.toHaveBeenCalled();
});

it('does not offer automatic restore for an unconfirmed deletion or legacy record', async () => {
  corrections.mockResolvedValue({
    items: ['delete_unconfirmed', 'legacy'].map((status, index) => ({
      id: `evt${index}`, event_type: 'document_deleted', target_type: 'paperless_document', target_id: `${index + 1}`,
      payload: { status, source: 'owl' }, created_at: '2026-10-10T12:00:00Z',
      undone: false, paperless_synced: false,
    })),
  });
  const { container } = render(<CorrectionHistory />);
  await screen.findByText(/Status: delete unconfirmed/);
  expect(within(container).queryByRole('button', { name: 'Restore in Paperless' })).not.toBeInTheDocument();
  expect(screen.getByText(/older entry cannot be restored automatically/)).toBeInTheDocument();
});

it('reports an invalid history response instead of crashing', async () => {
  corrections.mockResolvedValue({});
  render(<CorrectionHistory />);
  expect(await screen.findByText('Correction history returned an invalid response.')).toBeInTheDocument();
});
