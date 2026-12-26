import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import HistoricalPaymentScanControls from './HistoricalPaymentScanControls';

const { preview, start, latest, status, review } = vi.hoisted(() => ({
  preview: vi.fn(), start: vi.fn(), latest: vi.fn(), status: vi.fn(), review: vi.fn(),
}));

vi.mock('../../lib/api', () => ({
  endpoints: {
    actionQueue: {
      previewHistoricalPaymentScan: preview,
      startHistoricalPaymentScan: start,
      latestHistoricalPaymentScan: latest,
      historicalPaymentScan: status,
      historicalPaymentScanReview: review,
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  latest.mockResolvedValue({ run: null });
  review.mockResolvedValue({ documents: [{ document_id: 1 }], next_after_id: null });
  preview.mockResolvedValue({
    preview_digest: 'preview',
    candidates: [{ document_id: 1, title: 'Utility invoice' }],
    examined_count: 100,
    skipped: { open_payment: 1, previous_check: 2, checking: 3, insufficient_metadata: 93 },
    has_more: true,
    next_after_id: 100,
  });
  start.mockResolvedValue({
    run_id: 'history-1',
    status: 'completed',
    scope: { created_after: '2025-01-01', created_before: '2025-12-31', currency: 'USD', after_id: null, next_after_id: 100 },
    counts: { total: 1, completed: 1, failed: 0, skipped: 0, pending: 0, running: 0 },
    retry_after: null,
    failures: [],
    documents: [{ document_id: 1, status: 'completed', needs_review: true }],
  });
});

it('requires explicit scope and currency, then previews, starts, and continues the scan', async () => {
  render(<MemoryRouter><HistoricalPaymentScanControls /></MemoryRouter>);
  fireEvent.click(screen.getByText('Historical document scan'));
  expect(screen.getByRole('button', { name: 'Preview historical scan' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Document date from'), { target: { value: '2025-01-01' } });
  fireEvent.change(screen.getByLabelText('Document date through'), { target: { value: '2025-12-31' } });
  fireEvent.change(screen.getByLabelText('Currency for every search'), { target: { value: 'usd' } });
  fireEvent.click(screen.getByRole('button', { name: 'Preview historical scan' }));
  expect(await screen.findByText(/Examined 100 documents/)).toHaveTextContent('1 eligible');
  expect(screen.getByText(/2 previously checked/)).toBeInTheDocument();
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Start historical scan' }));
  await waitFor(() => expect(start).toHaveBeenCalledWith(
    { created_after: '2025-01-01', created_before: '2025-12-31', currency: 'USD', after_id: null },
    'preview',
  ));
  expect(await screen.findByRole('link', { name: 'document 1' })).toHaveAttribute('href', '/document-views/1');
  fireEvent.click(screen.getByRole('button', { name: 'Preview next batch' }));
  await waitFor(() => expect(preview).toHaveBeenLastCalledWith({
    created_after: '2025-01-01', created_before: '2025-12-31', currency: 'USD', after_id: 100,
  }));
});
