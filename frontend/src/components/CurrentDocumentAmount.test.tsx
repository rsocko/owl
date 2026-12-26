import { render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import CurrentDocumentAmount from './CurrentDocumentAmount';

afterEach(() => vi.restoreAllMocks());

describe('current document amount', () => {
  it('reloads the amount after refresh and omits a cleared amount', async () => {
    const metadata = vi.spyOn(endpoints.intake, 'relationshipMetadata')
      .mockResolvedValueOnce({ id: 12, title: 'Receipt', amount: 25, currency: null })
      .mockResolvedValueOnce({ id: 12, title: 'Receipt', amount: 0, currency: 'EUR' })
      .mockResolvedValueOnce({ id: 12, title: 'Receipt', amount: null, currency: null });
    const { rerender } = render(<CurrentDocumentAmount documentId={12} refreshKey={0} />);
    expect(await screen.findByText('Amount: $25.00')).toBeInTheDocument();

    rerender(<CurrentDocumentAmount documentId={12} refreshKey={1} />);
    expect(await screen.findByText('Amount: €0.00')).toBeInTheDocument();

    rerender(<CurrentDocumentAmount documentId={12} refreshKey={2} />);
    await waitFor(() => expect(metadata).toHaveBeenCalledTimes(3));
    await waitFor(() => expect(screen.queryByText(/Amount:/)).not.toBeInTheDocument());
  });

  it('reports an unavailable Paperless lookup', async () => {
    vi.spyOn(endpoints.intake, 'relationshipMetadata').mockRejectedValue(new Error('offline'));
    render(<CurrentDocumentAmount documentId={12} />);
    expect(await screen.findByRole('status')).toHaveTextContent('could not be loaded');
  });
});
