import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import HistoricalPeriodAnalysis from './HistoricalPeriodAnalysis';

const mocks = vi.hoisted(() => ({ post: vi.fn(), get: vi.fn() }));
vi.mock('../lib/api', () => ({
  api: mocks,
  endpoints: { statements: { documentThumb: (id: string) => `/thumb/${id}` } },
}));

const documents = [
  { id: 1, title: 'January statement', created: '2026-01-31', document_type: 'Statement', tags: [] },
  { id: 2, title: 'February statement', created: '2026-02-28', document_type: 'Statement', tags: [] },
  { id: 3, title: 'Receipt', created: '2026-03-01', document_type: 'Receipt', tags: [] },
];
const preview = { documents: documents.slice(0, 2), truncated: false };
const evidence = {
  document_id: 1,
  status: 'conclusive',
  candidates: [{ start_date: '2026-01-01', end_date: '2026-01-31', source: 'ocr', confidence: 'high', evidence: 'Statement period in OCR' }],
  analyzed_at: '2026-04-01T10:00:00Z',
  input_revision: 'v1',
  source_revision: 'v1',
  ai_status: 'not_needed',
  ocr_truncated: false,
  model_input_truncated: false,
};
const batch = (results: unknown[]) => ({ results, failures: [], retry_document_ids: [], complete: true });

function setup() {
  const onReviewSeries = vi.fn();
  render(<HistoricalPeriodAnalysis correspondentId={7} documents={documents} onPreview={vi.fn()} onReviewSeries={onReviewSeries} />);
  return { onReviewSeries };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.post.mockResolvedValue(preview);
});

describe('historical period analysis', () => {
  it('previews filters, analyzes only checked documents, and hands the same IDs to series review', async () => {
    const { onReviewSeries } = setup();
    fireEvent.change(screen.getByLabelText('Document type'), { target: { value: 'Statement' } });
    fireEvent.change(screen.getByLabelText('Document date from'), { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getByLabelText('Document date to'), { target: { value: '2026-02-28' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    await screen.findByText('Review scope');
    expect(mocks.post).toHaveBeenCalledWith('/api/covered-date-evidence/preview', {
      correspondent_id: 7, document_type: 'Statement', created_after: '2026-01-01', created_before: '2026-02-28',
    });
    fireEvent.click(screen.getByRole('checkbox', { name: /February statement/ }));
    mocks.post.mockResolvedValueOnce(batch([evidence]));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze 1 selected' }));
    await screen.findByText('Review period evidence');
    expect(mocks.post).toHaveBeenLastCalledWith('/api/covered-date-evidence/analyze', {
      correspondent_id: 7, document_type: 'Statement', created_after: '2026-01-01', created_before: '2026-02-28', document_ids: [1],
    });
    expect(screen.getByText('Statement period in OCR')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use these documents for series review' }));
    expect(onReviewSeries).toHaveBeenCalledWith([1]);
    expect(mocks.post).toHaveBeenCalledTimes(2);
  });

  it('retains explicit selections hidden by search and requires their complete preview', async () => {
    setup();
    fireEvent.change(screen.getByLabelText('Documents to preview'), { target: { value: 'selected' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select January statement' }));
    fireEvent.change(screen.getByLabelText('Find documents'), { target: { value: 'February' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select February statement' }));
    expect(screen.getByText(/2 selected, including selections hidden/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    await screen.findByText('Review scope');
    expect(mocks.post).toHaveBeenCalledWith('/api/covered-date-evidence/preview', { correspondent_id: 7, document_ids: [1, 2] });
  });

  it('refuses incomplete selection previews and identifies truncated filtered scopes', async () => {
    setup();
    fireEvent.change(screen.getByLabelText('Documents to preview'), { target: { value: 'selected' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select January statement' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select February statement' }));
    mocks.post.mockResolvedValueOnce({ documents: [documents[0]], truncated: true });
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Some selected documents were not returned');
    fireEvent.change(screen.getByLabelText('Documents to preview'), { target: { value: 'filtered' } });
    mocks.post.mockResolvedValueOnce({ ...preview, truncated: true });
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    expect(await screen.findByText(/Only the first 50 matches/)).toBeInTheDocument();
  });

  it('recovers partial persisted results without claiming batch success', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    await screen.findByText('Review scope');
    mocks.post.mockRejectedValueOnce(new Error('Content unavailable'));
    mocks.get.mockImplementation((path: string) => path.endsWith('/1')
      ? Promise.resolve({ ...evidence, stale: true }) : Promise.reject(new Error('offline')));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze 2 selected' }));
    expect(await screen.findByText(/Some results may have been saved/)).toBeInTheDocument();
    await waitFor(() => expect(mocks.get).toHaveBeenCalledTimes(2));
    const result = screen.getByRole('region', { name: 'Covered-period results' });
    expect(within(result).getByText(/Stale: source changed/)).toBeInTheDocument();
    expect(within(result).getByText(/Result unavailable/)).toBeInTheDocument();
    expect(within(result).getByText('Statement period in OCR')).toBeInTheDocument();
  });

  it('shows empty or unavailable evidence without implying confirmation', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    await screen.findByText('Review scope');
    mocks.post.mockResolvedValueOnce(batch([
      { ...evidence, status: 'unavailable', ai_status: 'disabled', ocr_truncated: true, model_input_truncated: true, candidates: [] },
      { ...evidence, document_id: 2, status: 'ambiguous', candidates: [{ ...evidence.candidates[0], start_date: null }] },
    ]));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze 2 selected' }));
    await screen.findByText('Review period evidence');
    expect(screen.getByText(/AI Disabled/)).toBeInTheDocument();
    expect(screen.getByText(/OCR scanning or candidate collection was truncated/)).toBeInTheDocument();
    expect(screen.getByText(/Not all OCR text was sent/)).toBeInTheDocument();
    expect(screen.getByText('No covered-period evidence was returned.')).toBeInTheDocument();
    expect(screen.getByText(/Start not provided/)).toBeInTheDocument();
    expect(screen.getByText(/Possible dates are not confirmed coverage/)).toBeInTheDocument();
  });

  it('shows typed partial failures and retries only eligible documents without losing other evidence', async () => {
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    await screen.findByText('Review scope');
    mocks.post.mockResolvedValueOnce({
      results: [evidence], failures: [{ document_id: 2, code: 'content_unavailable', message: 'Document fetch failed' }],
      retry_document_ids: [2], complete: false,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze 2 selected' }));
    expect(await screen.findByText(/Document fetch failed/)).toBeInTheDocument();
    expect(screen.getByText(/Analysis is incomplete/)).toBeInTheDocument();
    mocks.post.mockResolvedValueOnce(batch([{ ...evidence, document_id: 2, candidates: [] }]));
    fireEvent.click(screen.getByRole('button', { name: 'Retry 1 eligible document' }));
    await waitFor(() => expect(mocks.post).toHaveBeenLastCalledWith('/api/covered-date-evidence/analyze', { correspondent_id: 7, document_ids: [2] }));
    await waitFor(() => expect(screen.queryByText(/Document fetch failed/)).not.toBeInTheDocument());
    expect(screen.getByText('Statement period in OCR')).toBeInTheDocument();
    expect(screen.queryByText(/Analysis is incomplete/)).not.toBeInTheDocument();
  });
});
