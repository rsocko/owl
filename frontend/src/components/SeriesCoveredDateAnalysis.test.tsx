import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import SeriesCoveredDateAnalysis from './SeriesCoveredDateAnalysis';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ api: mocks }));

const documents = [
  { id: 1, title: 'First statement', created: '2024-03-01', document_type: 'Statement', tags: [] },
  { id: 2, title: 'Second statement', created: '2024-03-31', document_type: 'Statement', tags: [] },
];
const result = (id: number, start: string, end: string, stale = false) => ({
  document_id: id, status: 'conclusive', candidates: [{ start_date: start, end_date: end, source: 'ocr', confidence: 'high', evidence: 'Statement period' }],
  analyzed_at: '2024-04-01', input_revision: 'a', source_revision: 'b', ai_status: 'not_needed', ocr_truncated: false, model_input_truncated: false, stale,
});

beforeEach(() => {
  mocks.get.mockReset().mockResolvedValue(null);
  mocks.post.mockReset();
});

it('previews and analyzes selected documents, then reports overlapping fresh ranges', async () => {
  const onEvidence = vi.fn();
  mocks.post.mockImplementation(async (path: string) => {
    if (path.endsWith('/preview')) return { documents: [{ id: 1 }, { id: 2 }], truncated: false };
    mocks.get.mockImplementation(async (url: string) => url.endsWith('/1')
      ? result(1, '2024-02-01', '2024-03-01') : result(2, '2024-03-01', '2024-03-31'));
    return { results: [result(1, '2024-02-01', '2024-03-01'), result(2, '2024-03-01', '2024-03-31')], failures: [], retry_document_ids: [], complete: true };
  });
  render(<SeriesCoveredDateAnalysis correspondentId={42} selected={[1, 2]} documents={documents} onEvidence={onEvidence} />);
  fireEvent.click(screen.getByRole('button', { name: 'Review documents for analysis' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Analyze covered dates' }));
  expect(await screen.findByText(/Possible covered-date overlaps among loaded evidence/)).toBeInTheDocument();
  expect(screen.getByText(/First statement \(#1\).*Second statement \(#2\)/)).toHaveTextContent('2024-03-01');
  expect(mocks.post).toHaveBeenLastCalledWith('/api/covered-date-evidence/analyze', { correspondent_id: 42, document_ids: [1, 2] });
  await waitFor(() => expect(onEvidence).toHaveBeenCalledWith(expect.objectContaining({ 1: expect.objectContaining({ stale: false }) })));
});

it('does not present stale ranges as overlaps', async () => {
  mocks.get.mockImplementation(async (url: string) => url.endsWith('/1')
    ? result(1, '2024-02-01', '2024-03-01', true) : result(2, '2024-03-01', '2024-03-31'));
  render(<SeriesCoveredDateAnalysis correspondentId={42} selected={[1, 2]} documents={documents} onEvidence={vi.fn()} />);
  await screen.findByText('First statement (#1) · Evidence available');
  expect(screen.queryByText(/Possible covered-date overlaps/)).not.toBeInTheDocument();
});

it('reports an evidence retrieval failure without claiming there is no evidence', async () => {
  mocks.get.mockRejectedValue(new Error('Unavailable'));
  render(<SeriesCoveredDateAnalysis correspondentId={42} selected={[1]} documents={documents} onEvidence={vi.fn()} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Could not load evidence for #1');
  expect(screen.queryByText(/No saved evidence/)).not.toBeInTheDocument();
});

it('shows gaps only between loaded conclusive ranges', async () => {
  mocks.get.mockImplementation(async (url: string) => url.endsWith('/1')
    ? result(1, '2024-01-01', '2024-01-31') : result(2, '2024-03-01', '2024-03-31'));
  render(<SeriesCoveredDateAnalysis correspondentId={42} selected={[1, 2]} documents={documents} onEvidence={vi.fn()} />);
  expect(await screen.findByText(/Possible gaps between loaded evidence/)).toBeInTheDocument();
  expect(screen.getByText(/Between First statement/)).toHaveTextContent('2024-01-31');
});

it('discards a preview when the selection changes while it loads', async () => {
  let resolvePreview: (value: unknown) => void = () => {};
  mocks.post.mockReturnValue(new Promise((resolve) => { resolvePreview = resolve; }));
  const onEvidence = vi.fn();
  const { rerender } = render(<SeriesCoveredDateAnalysis correspondentId={42} selected={[1]} documents={documents} onEvidence={onEvidence} />);
  fireEvent.click(screen.getByRole('button', { name: 'Review documents for analysis' }));
  rerender(<SeriesCoveredDateAnalysis correspondentId={42} selected={[2]} documents={documents} onEvidence={onEvidence} />);
  resolvePreview({ documents: [{ id: 1 }], truncated: false });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Review documents for analysis' })).toBeEnabled());
  expect(screen.queryByRole('button', { name: 'Analyze covered dates' })).not.toBeInTheDocument();
});
