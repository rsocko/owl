import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CorrespondentAnalysis from './CorrespondentAnalysis';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), add: vi.fn() }));
vi.mock('../lib/api', () => ({
  api: { get: mocks.get, post: mocks.post },
  endpoints: {
    documentSources: { addSeriesMembers: mocks.add },
    statements: { documentThumb: (id: string) => `/thumb/${id}` },
  },
}));
const documents = [
  { id: 1, title: 'Reviewed statement', created: '2026-01-01', document_type: 'Statement', tags: [] },
  { id: 2, title: 'Unassigned statement', created: '2026-02-01', document_type: 'Statement', tags: [] },
];
const series = [{ id: 's1', source_correspondent_id: 7, name: 'Checking', kind: 'statement' as const, document_ids: [1], membership_revision: 1, created_at: '', updated_at: '' }];
const aiResult = {
  groups: [{ name: 'Suggested checking', kind: 'statement', document_ids: [1, 2], evidence: [], uncertainty: 'Uncertain' }],
  unassigned_document_ids: [], truncated_document_ids: [], review_required: true,
};
const scopedResult = {
  scope: 'selected', scope_document_ids: [2], recent_limit: null, suggestions: [{
    suggestion_key: 'candidate', kind: 'statement', series_discriminator: 'Checking',
    document_ids: [2], evidence: { reason_codes: ['metadata_match'], sample_size: 1 },
  }],
};
function renderAnalysis(onSaved = vi.fn()) {
  return render(<StrictMode><MemoryRouter><CorrespondentAnalysis correspondentId={7} documents={documents} series={series} onPreview={vi.fn()} onSaved={onSaved} /></MemoryRouter></StrictMode>);
}
beforeEach(() => {
  sessionStorage.clear();
  mocks.get.mockReset().mockResolvedValue({ disclosure: 'Selected OCR excerpts are sent externally.' });
  mocks.post.mockReset();
  mocks.add.mockReset().mockResolvedValue({});
});

describe('Correspondent analysis integration', () => {
  it('requires consent, explicitly reviews a proposal and only appends checked unassigned documents', async () => {
    mocks.post.mockResolvedValue(aiResult);
    const saved = vi.fn();
    renderAnalysis(saved);
    await screen.findByText('Selected OCR excerpts are sent externally.');
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Reviewed statement \(#1\)/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Unassigned statement \(#2\)/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze selected documents' }));
    expect(await screen.findByText('Suggested checking')).toBeInTheDocument();
    expect(mocks.add).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Suggested checking'));
    fireEvent.click(screen.getByRole('button', { name: 'Review this proposal' }));
    const review = screen.getByRole('region', { name: 'Review selected proposal' });
    expect(within(review).getByText(/Already in a reviewed series/)).toBeInTheDocument();
    expect(within(review).queryByRole('checkbox', { name: /Select Reviewed statement/ })).not.toBeInTheDocument();
    fireEvent.click(within(review).getByRole('checkbox', { name: 'Select Unassigned statement' }));
    fireEvent.change(within(review).getByLabelText('Destination series'), { target: { value: 's1' } });
    expect(mocks.add).not.toHaveBeenCalled();
    fireEvent.click(within(review).getByRole('button', { name: 'Confirm 1 selected' }));
    await waitFor(() => expect(mocks.add).toHaveBeenCalledWith('s1', [2]));
    expect(saved).toHaveBeenCalledOnce();
  });

  it('sends selected deterministic scope and preserves it when retrying after failure', async () => {
    mocks.post.mockRejectedValueOnce(new Error('Unavailable')).mockResolvedValueOnce(scopedResult);
    renderAnalysis();
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'selected' } });
    const evidence = screen.getByRole('region', { name: 'Evidence-based analysis' });
    fireEvent.click(within(evidence).getByRole('checkbox', { name: 'Select Unassigned statement' }));
    fireEvent.change(within(evidence).getByLabelText('Find evidence-based documents'), { target: { value: 'Reviewed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    expect(await within(evidence).findByRole('alert')).toHaveTextContent('Unavailable');
    fireEvent.change(within(evidence).getByLabelText('Find evidence-based documents'), { target: { value: '' } });
    expect(within(evidence).getByRole('checkbox', { name: 'Select Unassigned statement' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    expect(await screen.findByText('Evidence-based suggestions')).toBeInTheDocument();
    expect(mocks.post).toHaveBeenLastCalledWith('/api/sources/7/series-analysis', { scope: 'selected', document_ids: [2] });
    fireEvent.click(screen.getByRole('button', { name: 'Review suggestion' }));
    expect(within(screen.getByRole('region', { name: 'Review selected proposal' })).getByText('Unassigned statement')).toBeInTheDocument();
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('sends recent scope and rejects invalid recent limits', async () => {
    mocks.post.mockResolvedValue({ ...scopedResult, scope: 'recent', recent_limit: 2 });
    renderAnalysis();
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'recent' } });
    fireEvent.change(screen.getByLabelText('Number of recent documents'), { target: { value: '0' } });
    expect(screen.getByRole('button', { name: 'Analyze evidence' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Number of recent documents'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/sources/7/series-analysis', { scope: 'recent', recent_limit: 2 }));
  });

  it('does not present an incompatible backend response as a scoped result', async () => {
    mocks.post.mockResolvedValue({ ...scopedResult, scope: 'full' });
    renderAnalysis();
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'recent' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('does not support scoped analysis');
  });

  it('discards proposal review when the AI selection changes', async () => {
    mocks.post.mockResolvedValue({ ...aiResult, groups: [{ ...aiResult.groups[0], document_ids: [2] }] });
    renderAnalysis();
    await screen.findByText('Selected OCR excerpts are sent externally.');
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Unassigned statement \(#2\)/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze selected documents' }));
    fireEvent.click(await screen.findByText('Suggested checking'));
    fireEvent.click(screen.getByRole('button', { name: 'Review this proposal' }));
    expect(screen.getByRole('region', { name: 'Review selected proposal' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Unassigned statement \(#2\)/ }));
    expect(screen.queryByRole('region', { name: 'Review selected proposal' })).not.toBeInTheDocument();
  });

  it('rejects a proposal containing a document outside the operator-selected AI scope', async () => {
    mocks.post.mockResolvedValue(aiResult);
    renderAnalysis();
    await screen.findByText('Selected OCR excerpts are sent externally.');
    fireEvent.click(screen.getByRole('checkbox', { name: /Select Unassigned statement \(#2\)/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /I agree to send/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze selected documents' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('outside the selected scope');
    expect(screen.queryByText('Suggested checking')).not.toBeInTheDocument();
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('recovers uncertain new-series creation with the same idempotent request after remount', async () => {
    mocks.post.mockResolvedValueOnce(scopedResult).mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValueOnce({ series: { id: 'new' }, expectation: null });
    const saved = vi.fn();
    const first = renderAnalysis(saved);
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'selected' } });
    fireEvent.click(within(screen.getByRole('region', { name: 'Evidence-based analysis' })).getByRole('checkbox', { name: 'Select Unassigned statement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review suggestion' }));
    const review = screen.getByRole('region', { name: 'Review selected proposal' });
    fireEvent.click(within(review).getByRole('checkbox', { name: 'Select Unassigned statement' }));
    fireEvent.change(within(review).getByLabelText('Destination series'), { target: { value: '__new__' } });
    fireEvent.change(within(review).getByLabelText('New series name'), { target: { value: 'New checking' } });
    fireEvent.click(within(review).getByRole('button', { name: 'Confirm 1 selected' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
    const original = mocks.post.mock.calls[1][1];
    expect(original).toMatchObject({ series: { source_correspondent_id: 7, name: 'New checking', kind: 'statement', document_ids: [2] }, expectation: null });
    expect(original.request_id).toMatch(/^[a-f0-9]{32}$/);
    first.unmount();
    renderAnalysis(saved);
    expect(screen.getByRole('region', { name: 'Series setup recovery' })).toHaveTextContent(original.request_id);
    fireEvent.click(screen.getByRole('button', { name: 'Retry same setup' }));
    await waitFor(() => expect(mocks.post).toHaveBeenLastCalledWith('/api/series/setup', original));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(sessionStorage.getItem('owl-series-proposal-setup:7')).toBeNull();
  });
});
