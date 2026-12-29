import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import CorrespondentAnalysis from './CorrespondentAnalysis';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), delete: vi.fn(), add: vi.fn() }));
vi.mock('../lib/api', () => ({
  ApiError: class ApiError extends Error {
    status: number; details?: unknown;
    constructor(message: string, status: number, details?: unknown) { super(message); this.status = status; this.details = details; }
  },
  api: { get: mocks.get, post: mocks.post, delete: mocks.delete },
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
  mocks.get.mockReset().mockImplementation((path: string) => Promise.resolve(path.includes('ai-disclosure') ? { disclosure: 'Selected OCR excerpts are sent externally.' } : []));
  mocks.post.mockReset();
  mocks.delete.mockReset();
  mocks.add.mockReset().mockResolvedValue({});
});

describe('Correspondent analysis integration', () => {
  it('restores a rejected setup after reload for an editable new request', async () => {
    const request = {
      request_id: 'rejected-request',
      series: { source_correspondent_id: 7, name: 'New checking', kind: 'statement', document_ids: [2] },
      schedule: null,
    };
    sessionStorage.setItem('owl-series-proposal-setup:7', JSON.stringify(request));
    mocks.post.mockRejectedValueOnce(new ApiError('Membership changed', 409, { error: { code: 'series_setup_rejected' } }))
      .mockResolvedValueOnce({ series: { id: 'new' } });
    const saved = vi.fn();
    renderAnalysis(saved);
    fireEvent.click(screen.getByRole('button', { name: 'Retry same setup' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No series was created');
    expect(sessionStorage.getItem('owl-series-proposal-setup:7')).toBeNull();
    const review = screen.getByRole('region', { name: 'Review selected proposal' });
    expect(within(review).getByRole('checkbox', { name: 'Select Unassigned statement' })).toBeChecked();
    expect(within(review).getByLabelText('New series name')).toHaveValue('New checking');
    fireEvent.change(within(review).getByLabelText('New series name'), { target: { value: 'Corrected checking' } });
    fireEvent.click(within(review).getByRole('button', { name: 'Confirm 1 selected' }));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    const retry = mocks.post.mock.calls.at(-1)?.[1];
    expect(retry.request_id).not.toBe(request.request_id);
    expect(retry.series.name).toBe('Corrected checking');
  });

  it('does not rewrite an older uncertain setup request during retry', async () => {
    const request = {
      request_id: 'older-request',
      series: { source_correspondent_id: 7, name: 'Old checking', kind: 'statement', document_ids: [2] },
      expectation: null,
    };
    sessionStorage.setItem('owl-series-proposal-setup:7', JSON.stringify(request));
    mocks.post.mockResolvedValueOnce({ series: { id: 'existing' } });
    const saved = vi.fn();
    renderAnalysis(saved);
    fireEvent.click(screen.getByRole('button', { name: 'Retry same setup' }));
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(mocks.post).toHaveBeenCalledWith('/api/series/setup', request);
    expect(sessionStorage.getItem('owl-series-proposal-setup:7')).toBeNull();
  });

  it('passes the historical selection into series review without starting analysis or changing membership', async () => {
    mocks.post.mockImplementation((path: string) => {
      if (path.endsWith('/preview')) return Promise.resolve({ documents, truncated: false });
      if (path.endsWith('/analyze')) return Promise.resolve({ results: [{
        document_id: 2, status: 'ambiguous', candidates: [], analyzed_at: '2026-03-01',
        input_revision: 'v1', source_revision: 'v1', ai_status: 'unavailable', ocr_truncated: false, model_input_truncated: false,
      }], failures: [], retry_document_ids: [2], complete: false });
      return Promise.resolve(scopedResult);
    });
    renderAnalysis();
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    await screen.findByText('Review scope');
    fireEvent.click(within(screen.getByRole('group', { name: 'Documents included in analysis' })).getByRole('checkbox', { name: /Reviewed statement/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze 1 selected' }));
    await screen.findByText('Review period evidence');
    fireEvent.click(screen.getByRole('button', { name: 'Use these documents for series review' }));
    expect(screen.getByLabelText('Analysis scope')).toHaveValue('selected');
    expect(within(screen.getByRole('region', { name: 'Evidence-based analysis' })).getByRole('checkbox', { name: 'Select Unassigned statement' })).toBeChecked();
    expect(mocks.post).toHaveBeenCalledTimes(2);
    expect(mocks.add).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/sources/7/series-analysis', { scope: 'selected', document_ids: [2] }));
  });

  it('does not replace the series scope while a series analysis is in flight', async () => {
    mocks.post.mockImplementation((path: string) => {
      if (path.endsWith('/preview')) return Promise.resolve({ documents, truncated: false });
      if (path.endsWith('/analyze')) return Promise.resolve({ results: [{
        document_id: 1, status: 'ambiguous', candidates: [], analyzed_at: '2026-03-01',
        input_revision: 'v1', source_revision: 'v1', ai_status: 'disabled', ocr_truncated: false, model_input_truncated: false,
      }], failures: [], retry_document_ids: [], complete: true });
      return new Promise(() => {});
    });
    renderAnalysis();
    fireEvent.click(screen.getByRole('button', { name: 'Preview scope' }));
    await screen.findByText('Review scope');
    fireEvent.click(screen.getByRole('button', { name: 'Analyze 2 selected' }));
    await screen.findByText('Review period evidence');
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    expect(screen.getByRole('button', { name: 'Use these documents for series review' })).toBeDisabled();
    expect(screen.getByText(/Finish the current series action/)).toBeInTheDocument();
  });

  it('dismisses only the original suggestion with its exact selected scope, then reanalyzes', async () => {
    let dismissed = false;
    mocks.get.mockImplementation((path: string) => Promise.resolve(path.includes('ai-disclosure') ? { disclosure: 'Disclosure' } : path.endsWith('candidate-dismissals') && dismissed ? [{ suggestion_key: 'candidate', kind: 'statement', series_discriminator: 'Checking', document_ids: [2] }] : []));
    mocks.post.mockImplementation((path: string) => {
      if (path.endsWith('candidate-dismissals')) { dismissed = true; return Promise.resolve(); }
      return Promise.resolve(dismissed ? { ...scopedResult, suggestions: [] } : scopedResult);
    });
    mocks.delete.mockImplementation(() => { dismissed = false; return Promise.resolve({ restored: 1 }); });
    renderAnalysis();
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'selected' } });
    const evidence = screen.getByRole('region', { name: 'Evidence-based analysis' });
    fireEvent.click(within(evidence).getByRole('checkbox', { name: 'Select Unassigned statement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss suggestion Checking' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/sources/7/series-analysis/candidate-dismissals', { suggestion_key: 'candidate', scope: 'selected', document_ids: [2] }));
    expect(await screen.findByText('No suggestions were returned for this scope.')).toBeInTheDocument();
    expect(mocks.post).toHaveBeenLastCalledWith('/api/sources/7/series-analysis', { scope: 'selected', document_ids: [2] });
    fireEvent.click(screen.getByText('Review saved analysis decisions'));
    fireEvent.click(screen.getByRole('button', { name: 'Restore suggestion Checking' }));
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith('/api/sources/7/series-analysis/candidate-dismissals/candidate'));
    expect(await screen.findByRole('button', { name: 'Dismiss suggestion Checking' })).toBeInTheDocument();
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('excludes selected unassigned documents and restores only the chosen origin', async () => {
    let excluded = false;
    mocks.get.mockImplementation((path: string) => Promise.resolve(path.includes('ai-disclosure') ? { disclosure: 'Disclosure' } : path.endsWith('document-exclusions') && excluded ? [{ document_id: 2, origin: 'source' }, { document_id: 2, origin: 'legacy' }] : []));
    mocks.post.mockImplementation((path: string) => {
      if (path.endsWith('document-exclusions')) { excluded = true; return Promise.resolve(); }
      return Promise.resolve(scopedResult);
    });
    mocks.delete.mockResolvedValue({ restored: 1 });
    renderAnalysis();
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'selected' } });
    const evidence = screen.getByRole('region', { name: 'Evidence-based analysis' });
    fireEvent.click(within(evidence).getByRole('checkbox', { name: 'Select Reviewed statement' }));
    expect(screen.getByRole('button', { name: 'Mark selected documents not recurring' })).toBeDisabled();
    fireEvent.click(within(evidence).getByRole('checkbox', { name: 'Select Reviewed statement' }));
    fireEvent.click(within(evidence).getByRole('checkbox', { name: 'Select Unassigned statement' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark selected documents not recurring' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Mark selected documents not recurring' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/sources/7/series-analysis/document-exclusions', { document_ids: [2] }));
    expect(await screen.findByText(/Selected documents marked not recurring/)).toBeInTheDocument();
    await screen.findByText('Evidence-based suggestions');
    fireEvent.click(screen.getByText('Review saved analysis decisions'));
    fireEvent.click(screen.getByRole('button', { name: 'Restore document #2 from legacy decision' }));
    await waitFor(() => expect(mocks.delete).toHaveBeenCalledWith('/api/sources/7/series-analysis/document-exclusions', { document_ids: [2], origin: 'legacy' }));
    expect(mocks.add).not.toHaveBeenCalled();
  });

  it('reports an uncertain decision failure without claiming it was saved', async () => {
    mocks.post.mockImplementation((path: string) => path.endsWith('candidate-dismissals') ? Promise.reject(new Error('Candidate changed')) : Promise.resolve(scopedResult));
    renderAnalysis();
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'selected' } });
    fireEvent.click(within(screen.getByRole('region', { name: 'Evidence-based analysis' })).getByRole('checkbox', { name: 'Select Unassigned statement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss suggestion Checking' }));
    expect(await screen.findByText(/Decision outcome could not be confirmed: Candidate changed/)).toBeInTheDocument();
    expect(screen.queryByText(/Suggestion dismissed\\./)).not.toBeInTheDocument();
    expect(screen.queryByText('Evidence-based suggestions')).not.toBeInTheDocument();
  });

  it('uses the original recent scope when dismissing a suggestion', async () => {
    mocks.post.mockImplementation((path: string) => path.endsWith('candidate-dismissals') ? Promise.resolve() : Promise.resolve({ ...scopedResult, scope: 'recent', recent_limit: 2 }));
    renderAnalysis();
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'recent' } });
    fireEvent.change(screen.getByLabelText('Number of recent documents'), { target: { value: '2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss suggestion Checking' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/sources/7/series-analysis/candidate-dismissals', { suggestion_key: 'candidate', scope: 'recent', recent_limit: 2 }));
    await waitFor(() => expect(mocks.post).toHaveBeenLastCalledWith('/api/sources/7/series-analysis', { scope: 'recent', recent_limit: 2 }));
  });

  it('keeps analysis available but prevents decision changes when the decision list is unavailable', async () => {
    mocks.get.mockImplementation((path: string) => path.includes('ai-disclosure') ? Promise.resolve({ disclosure: 'Disclosure' }) : Promise.reject(new Error('Decisions offline')));
    mocks.post.mockResolvedValue(scopedResult);
    renderAnalysis();
    expect(await screen.findByText(/Analysis decisions: Decisions offline/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Analysis scope'), { target: { value: 'selected' } });
    fireEvent.click(within(screen.getByRole('region', { name: 'Evidence-based analysis' })).getByRole('checkbox', { name: 'Select Unassigned statement' }));
    expect(screen.getByRole('button', { name: 'Mark selected documents not recurring' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Analyze evidence' }));
    expect(await screen.findByRole('button', { name: 'Dismiss suggestion Checking' })).toBeDisabled();
  });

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
    expect(original).toMatchObject({ series: { source_correspondent_id: 7, name: 'New checking', kind: 'statement', document_ids: [2] }, schedule: null });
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
