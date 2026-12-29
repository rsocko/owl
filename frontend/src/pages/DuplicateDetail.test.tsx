import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DuplicateDetail from './DuplicateDetail';

const { getMock, linkMock } = vi.hoisted(() => ({
  getMock: vi.fn(),
  linkMock: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  endpoints: {
    duplicates: {
      get: getMock,
      link: linkMock,
    },
  },
}));

vi.mock('../components/document-workspace/DocumentComparisonDialog', () => ({
  default: ({ documentId, otherId, review, onLinkChanged, onClose }: {
    documentId: number; otherId: number; review?: { score: number };
    onLinkChanged: () => void; onClose: () => void;
  }) => <div role="dialog">
    Comparing {documentId} and {otherId} at {review?.score}
    <button type="button" onClick={onLinkChanged}>save link</button>
    <button type="button" onClick={onClose}>close</button>
  </div>,
}));

const pair = {
  id: 'pair-1',
  doc_a_id: 10,
  doc_b_id: 20,
  similarity_score: 0.9,
  breakdown: { invoice_number: 1 },
  status: 'pending',
  primary_doc_id: null,
  resolved_at: null,
  created_at: '2026-08-01T00:00:00Z',
  doc_a_metadata: { title: 'Original Bill', provider: 'Utility' },
  doc_b_metadata: { title: 'Second Notice', provider: 'Utility' },
  doc_a_summary: { document_id: 10, title: 'Original Bill', correspondent: 'Utility' },
  doc_b_summary: { document_id: 20, title: 'Second Notice', correspondent: 'Utility' },
  relationship_proposal: null,
};

beforeEach(() => {
  getMock.mockReset().mockResolvedValue(pair);
  linkMock.mockReset().mockResolvedValue({ link_type: 'follows', source_document_id: 20, pair: null });
});

describe('DuplicateDetail', () => {
  it('keeps both documents\' details and decides in the comparison view', async () => {
    const resolved = vi.fn();
    render(<DuplicateDetail pairId="pair-1" onResolved={resolved} />);

    fireEvent.click(await screen.findByRole('button', { name: 'Compare' }));
    expect(screen.getAllByText('Provider')).toHaveLength(2);
    expect(screen.queryByRole('button', { name: /True Duplicate/i })).not.toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('Comparing 10 and 20 at 0.9');

    getMock.mockResolvedValue({ ...pair, status: 'not_duplicate' });
    fireEvent.click(screen.getByRole('button', { name: 'save link' }));
    // The queue must not reload under the open comparison.
    expect(resolved).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'close' }));
    await waitFor(() => expect(resolved).toHaveBeenCalledOnce());
    expect(await screen.findByText('Follow-up notice')).toBeInTheDocument();
  });

  it('does not reload the queue when nothing was decided', async () => {
    const resolved = vi.fn();
    render(<DuplicateDetail pairId="pair-1" onResolved={resolved} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Compare' }));
    fireEvent.click(screen.getByRole('button', { name: 'close' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(resolved).not.toHaveBeenCalled();
  });
});
