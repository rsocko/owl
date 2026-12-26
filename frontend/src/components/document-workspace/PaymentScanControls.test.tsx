import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import PaymentScanControls from './PaymentScanControls';

const { preview, start, latest, status } = vi.hoisted(() => ({
  preview: vi.fn(),
  start: vi.fn(),
  latest: vi.fn(),
  status: vi.fn(),
}));

vi.mock('../../lib/api', () => ({
  endpoints: {
    actionQueue: {
      previewPaymentScan: preview,
      startPaymentScan: start,
      latestPaymentScan: latest,
      paymentScan: status,
    },
  },
}));

beforeEach(() => {
  vi.clearAllMocks();
  latest.mockResolvedValue({ run: null });
  preview.mockResolvedValue({
    preview_digest: 'preview',
    eligible_count: 2,
    requested_count: null,
    source: 'tyrion_bill_match',
    batch_size: 5,
    message: 'Recorded decisions remain unchanged.',
  });
  start.mockResolvedValue({
    run_id: 'run-1',
    status: 'completed',
    counts: { total: 2, completed: 1, failed: 1, skipped: 0, pending: 0, running: 0 },
    retry_after: null,
    failures: [{ action_id: 2, status: 'failed', code: 'payment_source_unavailable' }],
  });
});

it('previews the chosen scope before starting and reports partial failures', async () => {
  render(<PaymentScanControls selectedPaymentId={42} />);
  fireEvent.click(screen.getByText('Payment scans'));
  fireEvent.click(screen.getByRole('button', { name: 'Preview selected payment' }));
  expect(await screen.findByText(/2 eligible payments/)).toBeInTheDocument();
  expect(preview).toHaveBeenCalledWith([42]);
  expect(start).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Start scan' }));
  await waitFor(() => expect(start).toHaveBeenCalledWith([42], 'preview'));
  expect(await screen.findByText(/1 of 2 checked/)).toHaveTextContent('1 failed');
});

it('previews all payments without requiring a selected payment', async () => {
  render(<PaymentScanControls selectedPaymentId={null} />);
  fireEvent.click(screen.getByText('Payment scans'));
  expect(screen.getByRole('button', { name: 'Preview selected payment' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Preview all open payments' }));
  await waitFor(() => expect(preview).toHaveBeenCalledWith(null));
});
