import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { SourceSeriesAIAnalysis, type SourceSeriesAIResult } from './SourceSeriesAIAnalysis';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ api: mocks }));

const documents = [
  { id: 1, title: 'Synthetic statement', created: '2026-01-03', document_type: 'Statement', tags: [] },
  { id: 2, title: 'Synthetic receipt', created: '2026-02-03', document_type: 'Receipt', tags: [] },
  { id: 3, title: 'Synthetic record', created: '2026-03-03', document_type: 'Record', tags: [] },
];
const proposal = {
  name: 'Possible statement series',
  kind: 'statement' as const,
  document_ids: [1, 2],
  evidence: [{ document_ids: [1], observation: 'Similar synthetic content' }],
  uncertainty: 'The account identity is uncertain.',
};
const receiptProposal = {
  name: 'Possible receipt group',
  kind: 'receipt' as const,
  document_ids: [2],
  evidence: [{ document_ids: [2], observation: 'Receipt type' }],
  uncertainty: 'A separate group may not be needed.',
};
const result: SourceSeriesAIResult = {
  groups: [proposal],
  unassigned_document_ids: [3],
  truncated_document_ids: [2],
  review_required: true,
};

describe('SourceSeriesAIAnalysis', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.get.mockResolvedValue({
      disclosure: 'Selected OCR excerpts may be sent to an external provider.',
    });
  });

  it('requires disclosure, selection and explicit consent; reviews each proposal without applying it', async () => {
    const review = vi.fn();
    mocks.post.mockResolvedValue({
      ...result,
      groups: [{ ...proposal, document_ids: [1] }, receiptProposal],
    });
    render(<SourceSeriesAIAnalysis correspondentId={42} documents={documents} onReviewProposal={review} />);

    expect(await screen.findByText(/Selected OCR excerpts may be sent/)).toBeInTheDocument();
    const analyze = screen.getByRole('button', { name: 'Analyze selected documents' });
    expect(analyze).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Synthetic statement/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Synthetic receipt/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Synthetic record/ }));
    expect(analyze).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(analyze);

    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith(
      '/api/sources/42/series-analysis/ai',
      { document_ids: [1, 2, 3], consent_to_send: true },
    ));
    expect(await screen.findByText(/Model-generated suggestions are unverified/)).toBeInTheDocument();
    expect(screen.getByText(/Only part of the OCR was sent for/)).toHaveTextContent('Synthetic receipt');
    expect(screen.getByText(/Not grouped:/)).toHaveTextContent('Synthetic record');
    expect(review).not.toHaveBeenCalled();

    const group = screen.getByText('Possible statement series').closest('details')!;
    fireEvent.click(within(group).getByText('Possible statement series'));
    expect(within(group).getByText('Model-generated evidence')).toBeVisible();
    expect(within(group).getByText('Model-generated uncertainty')).toBeVisible();
    expect(within(group).getByText('The account identity is uncertain.')).toBeVisible();
    fireEvent.click(within(group).getByRole('button', { name: 'Review this proposal' }));
    expect(review).toHaveBeenCalledOnce();
    expect(review).toHaveBeenCalledWith({ ...proposal, document_ids: [1] });
    const receipt = screen.getByText('Possible receipt group').closest('details')!;
    fireEvent.click(within(receipt).getByText('Possible receipt group'));
    fireEvent.click(within(receipt).getByRole('button', { name: 'Review this proposal' }));
    expect(review).toHaveBeenLastCalledWith(receiptProposal);
    expect(mocks.post).toHaveBeenCalledTimes(1);
    expect(analyze).toBeDisabled();
  });

  it('clears consent and stale results when selection changes', async () => {
    mocks.post.mockResolvedValue(result);
    render(<SourceSeriesAIAnalysis correspondentId={42} documents={documents} initialSelectedDocumentIds={[1, 2, 3]} />);
    await screen.findByText(/Selected OCR excerpts/);
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze selected documents' }));
    await screen.findByText('Possible statement series');
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Synthetic record/ }));
    expect(screen.queryByText('Possible statement series')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /I agree to send/ })).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Analyze selected documents' })).toBeDisabled();
  });

  it('shows gateway failure and requires renewed consent to retry', async () => {
    mocks.post.mockRejectedValue(new Error('The configured LLM could not produce an analysis.'));
    render(<SourceSeriesAIAnalysis correspondentId={42} documents={documents} initialSelectedDocumentIds={[1]} />);
    await screen.findByText(/Selected OCR excerpts/);
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze selected documents' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The configured LLM could not produce an analysis.');
    expect(screen.getByRole('button', { name: 'Analyze selected documents' })).toBeDisabled();
    expect(screen.queryByText('Proposals for review')).not.toBeInTheDocument();
  });

  it('explains excluded selections and how to restore or deselect them', async () => {
    const error = Object.assign(new Error('Excluded'), {
      details: { error: {
        code: 'series_analysis_documents_excluded',
        details: { exclusions: [
          { document_id: 1, origin: 'source' },
          { document_id: 1, origin: 'legacy' },
        ] },
      } },
    });
    mocks.post.mockRejectedValue(error);
    render(<SourceSeriesAIAnalysis correspondentId={42} documents={documents} initialSelectedDocumentIds={[1, 2]} />);
    await screen.findByText(/Selected OCR excerpts/);
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze selected documents' }));
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('No documents were sent');
    expect(alert).toHaveTextContent('Restore all exclusions');
    expect(alert).toHaveTextContent('Existing series membership is unchanged');
    expect(within(alert).getAllByText('Synthetic statement (#1)')).toHaveLength(1);
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Synthetic statement/ }));
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /I agree to send/ })).not.toBeChecked();
  });

  it('blocks sending if disclosure fails and allows it to be reloaded', async () => {
    mocks.get.mockRejectedValueOnce(new Error('Unavailable'));
    render(<SourceSeriesAIAnalysis correspondentId={42} documents={documents} initialSelectedDocumentIds={[1]} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the data-sharing disclosure');
    expect(screen.getByRole('button', { name: 'Analyze selected documents' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Retry disclosure' }));
    expect(await screen.findByText(/Selected OCR excerpts/)).toBeInTheDocument();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('blocks selections above the gateway limit', async () => {
    const many = Array.from({ length: 21 }, (_, index) => ({
      id: index + 1, title: `Synthetic ${index + 1}`, created: '2026-01-03', tags: [],
    }));
    render(<SourceSeriesAIAnalysis correspondentId={42} documents={many} initialSelectedDocumentIds={many.map((item) => item.id)} />);
    await screen.findByText(/Selected OCR excerpts/);
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    expect(screen.getByRole('alert')).toHaveTextContent('Select at most 20 documents');
    expect(screen.getByRole('button', { name: 'Analyze selected documents' })).toBeDisabled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('discards an in-flight response when the source changes', async () => {
    let resolve!: (value: SourceSeriesAIResult) => void;
    mocks.post.mockReturnValue(new Promise((done) => { resolve = done; }));
    const { rerender } = render(<SourceSeriesAIAnalysis correspondentId={42} documents={documents} initialSelectedDocumentIds={[1]} />);
    await screen.findByText(/Selected OCR excerpts/);
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze selected documents' }));
    expect(screen.getByRole('checkbox', { name: /Select Synthetic statement/ })).toBeDisabled();
    rerender(<SourceSeriesAIAnalysis correspondentId={43} documents={documents} initialSelectedDocumentIds={[1]} />);
    resolve(result);
    await screen.findByText(/Selected OCR excerpts/);
    expect(screen.queryByText('Possible statement series')).not.toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /I agree to send/ })).not.toBeChecked();
  });
});
