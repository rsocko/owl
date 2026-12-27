import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentSeriesDetail from './DocumentSeriesDetail';

const mocks = vi.hoisted(() => ({
  series: vi.fn(),
  expectations: vi.fn(),
  updateSeries: vi.fn(),
  createSeries: vi.fn(),
  updateExpectation: vi.fn(),
  documents: vi.fn(),
  addSeriesMembers: vi.fn(),
  previewSeriesCorrection: vi.fn(),
  applySeriesCorrection: vi.fn(),
  previewPolicy: vi.fn(),
  applyPolicy: vi.fn(),
  previewTitleReview: vi.fn(),
  applyTitleReview: vi.fn(),
  reopenTitleException: vi.fn(),
  periods: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  endpoints: {
    documents: {
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
      metadata: () => Promise.resolve({ paperless_url: null }),
    },
    documentSources: mocks,
    coverage: { seriesPeriods: mocks.periods },
    statements: {
      documentPreview: (id: string) => `/preview/${id}`,
      documentThumb: (id: string) => `/thumb/${id}`,
    },
  },
}));
vi.mock('../components/document-workspace/DocumentPreviewPane', () => ({
  default: ({ title, previewUrl }: { title: string; previewUrl: string }) => <iframe title={`Preview of ${title}`} src={previewUrl.split('#')[0]} />,
}));

describe('DocumentSeriesDetail', () => {
  beforeEach(() => {
    mocks.series.mockReset().mockResolvedValue([
      { id: 'series-a', source_correspondent_id: 42, name: 'Checking', kind: 'statement', document_ids: [1, 2], membership_revision: 3, created_at: '2026-01-01', updated_at: '2026-01-01' },
      { id: 'series-b', source_correspondent_id: 42, name: 'Savings', kind: 'statement', document_ids: [3], membership_revision: 1, created_at: '2026-01-01', updated_at: '2026-01-01' },
    ]);
    mocks.expectations.mockReset().mockResolvedValue([
      { id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking', kind: 'statement', expectation_mode: 'recurring', status: 'confirmed', importance: 'important', monitoring_mode: 'presence', grace_period_days: 3, evidence: { source: 'user', reason_codes: [], sample_size: 1 } },
    ]);
    mocks.updateSeries.mockReset().mockResolvedValue({});
    mocks.createSeries.mockReset().mockResolvedValue({});
    mocks.updateExpectation.mockReset();
    mocks.documents.mockReset().mockResolvedValue([
      { id: 1, title: 'January checking statement', created: '2026-01-31', document_type: 'Statement', tags: ['Finance'] },
      { id: 2, title: 'February checking statement', created: '2026-02-28', document_type: 'Statement', tags: [] },
      { id: 3, title: 'Savings statement', created: '2026-01-31', document_type: 'Statement', tags: [] },
      { id: 4, title: 'March checking statement', created: '2026-03-31', document_type: 'Statement', tags: ['Finance'], account_identifier_display: 'ending 1234', account_identifier_source: 'extracted' },
    ]);
    mocks.addSeriesMembers.mockReset().mockResolvedValue({});
    mocks.previewSeriesCorrection.mockReset().mockImplementation(async (_id, correction) => ({
      correction,
      source: { id: 'series-a', name: 'Checking' },
      target: null,
      source_members: [{ document_id: 1, period_key: null }, { document_id: 2, period_key: null }],
      target_members: [],
      expectations: [],
      affected_matches: [],
      affected_schedule_matches: [],
      can_apply: true,
    }));
    mocks.applySeriesCorrection.mockReset().mockResolvedValue({});
    mocks.previewPolicy.mockReset();
    mocks.applyPolicy.mockReset();
    mocks.previewTitleReview.mockReset();
    mocks.applyTitleReview.mockReset();
    mocks.reopenTitleException.mockReset();
    mocks.periods.mockReset().mockResolvedValue([]);
  });

  it('shows a schedule convention and previews title differences without writing', async () => {
    mocks.expectations.mockResolvedValue([{
      id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period} - {series}', example: '2026-01 - Checking', date_basis: 'period' },
    }]);
    mocks.previewTitleReview.mockResolvedValue({
      matched_document_count: 2,
      expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3, writes_enabled: true, accepted_exceptions: [],
      findings: [
        { preview_id: 'a', operation: { document_id: 1, expected: { title: 'January checking statement' } }, proposed: { title: '2026-01 - Checking' }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [] },
        { preview_id: 'b', operation: { document_id: 2, expected: { title: 'February checking statement' } }, proposed: { title: 'February checking statement' }, violations: ['title_missing_fields'], unresolved_violations: ['title_missing_fields'], missing_title_fields: ['period'] },
      ],
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByText('{period} - {series}')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review title differences' }));
    expect(await screen.findByRole('button', { name: /Edit proposed title for document 1/ })).toHaveTextContent('2026-01 - Checking');
    expect(screen.getByText('Missing: period')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Preview January checking statement' }));
    expect(screen.getByTitle('Preview of January checking statement')).toBeInTheDocument();
    expect(mocks.applyPolicy).not.toHaveBeenCalled();
  });

  it('reports a title preview failure and allows retry', async () => {
    mocks.expectations.mockResolvedValue([{
      id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period}', date_basis: 'period' },
    }]);
    mocks.previewTitleReview.mockRejectedValueOnce(new Error('Paperless unavailable'))
      .mockResolvedValueOnce({ matched_document_count: 2, findings: [], accepted_exceptions: [] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review title differences' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Review title differences' }));
    expect(await screen.findByText('No title changes require review in the available documents.')).toBeInTheDocument();
  });

  it('does not imply unavailable members were checked', async () => {
    mocks.expectations.mockResolvedValue([{
      id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period}', date_basis: 'period' },
    }]);
    mocks.previewTitleReview.mockResolvedValue({ matched_document_count: 0, findings: [], accepted_exceptions: [] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review title differences' }));
    expect(await screen.findByText(/Only 0 of 2 series documents were available/)).toBeInTheDocument();
    expect(screen.getByText('No series documents were available to evaluate.')).toBeInTheDocument();
    expect(screen.queryByText('No title changes require review in the available documents.')).not.toBeInTheDocument();
  });

  it('preserves unchecked drafts and applies only selected titles', async () => {
    mocks.expectations.mockResolvedValue([{
      id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period}', date_basis: 'period', example: '2026-01' },
    }]);
    const item = { preview_id: 'token', operation: { document_id: 1, expected: { title: 'January checking statement' } }, proposed: { title: '2026-01' }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [] };
    mocks.previewTitleReview.mockResolvedValueOnce({
      matched_document_count: 2, findings: [item], accepted_exceptions: [],
      expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3, writes_enabled: true,
    }).mockResolvedValueOnce({
      matched_document_count: 2, findings: [], accepted_exceptions: [item],
      expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3, writes_enabled: true,
    });
    mocks.applyTitleReview.mockResolvedValue({ results: [{ document_id: 1, status: 'succeeded', message: 'Applied' }] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review title differences' }));
    fireEvent.click(await screen.findByRole('button', { name: /Edit proposed title for document 1/ }));
    fireEvent.change(screen.getByLabelText('Proposed title for document 1'), { target: { value: '2026-01 for Avery' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select document 1' }));
    expect(screen.getByRole('button', { name: /Edit proposed title for document 1/ })).toBeDisabled();
    expect(screen.getByText('Not selected — no change')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select document 1' }));
    expect(screen.getByRole('button', { name: /Edit proposed title for document 1/ })).toHaveTextContent('2026-01 for Avery');
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected' }));
    await waitFor(() => expect(mocks.applyTitleReview).toHaveBeenCalledWith('policy', {
      expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3,
      selections: [{ document_id: 1, preview_id: 'token', title: '2026-01 for Avery' }],
    }));
    expect(await screen.findByText('Accepted variations')).toBeInTheDocument();
  });

  it('limits each bulk review to 100 selections', async () => {
    mocks.expectations.mockResolvedValue([{
      id: 'policy', series_id: 'series-a', name: 'Monthly checking',
      expectation_mode: 'recurring', status: 'confirmed', title_convention: { template: '{series}' },
    }]);
    mocks.previewTitleReview.mockResolvedValue({
      matched_document_count: 101, expectation_updated_at: '2026-01-01T00:00:00Z',
      membership_revision: 3, writes_enabled: true, accepted_exceptions: [],
      findings: Array.from({ length: 101 }, (_, index) => ({
        preview_id: `token-${index + 1}`,
        operation: { document_id: index + 1, expected: { title: `Old ${index + 1}` } },
        proposed: { title: 'Checking' }, violations: ['title_mismatch'],
        unresolved_violations: [], missing_title_fields: [],
      })),
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review title differences' }));
    expect(await screen.findByRole('button', { name: 'Apply 100 selected' })).toBeEnabled();
    expect(screen.getByRole('checkbox', { name: 'Select document 101' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select document 101' }));
    expect(screen.getByRole('button', { name: 'Apply 101 selected' })).toBeDisabled();
    expect(screen.getByText(/Select at most 100 documents/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select first 100 available changes' }));
    expect(screen.getByRole('button', { name: 'Apply 0 selected' })).toBeDisabled();
    expect(mocks.applyTitleReview).not.toHaveBeenCalled();
  });

  it('allows accepting the current title when Paperless writes are disabled', async () => {
    mocks.expectations.mockResolvedValue([{
      id: 'policy', series_id: 'series-a', name: 'Monthly checking',
      expectation_mode: 'recurring', status: 'confirmed', title_convention: { template: '{series}' },
    }]);
    mocks.previewTitleReview.mockResolvedValue({
      matched_document_count: 1, expectation_updated_at: '2026-01-01T00:00:00Z',
      membership_revision: 3, writes_enabled: false, accepted_exceptions: [],
      findings: [{
        preview_id: 'token', operation: { document_id: 1, expected: { title: 'January checking statement' } },
        proposed: { title: 'Checking' }, violations: ['title_mismatch'],
        unresolved_violations: [], missing_title_fields: [],
      }],
    });
    mocks.applyTitleReview.mockResolvedValue({ results: [{ document_id: 1, status: 'succeeded', message: 'Accepted' }] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review title differences' }));
    expect(await screen.findByRole('button', { name: 'Apply 1 selected' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Edit proposed title for document 1/ }));
    fireEvent.change(screen.getByLabelText('Proposed title for document 1'), { target: { value: 'January checking statement' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected' }));
    await waitFor(() => expect(mocks.applyTitleReview).toHaveBeenCalledWith('policy', expect.objectContaining({
      selections: [{ document_id: 1, preview_id: 'token', title: 'January checking statement' }],
    })));
  });

  it('previews removal before applying it without rewriting expectation policy', async () => {
    render(
      <MemoryRouter initialEntries={['/coverage/series/series-a']}>
        <Routes><Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click((await screen.findAllByRole('button', { name: 'Preview removal' }))[0]);
    expect(await screen.findByText('Review membership change')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Membership correction preview' })).toHaveFocus();
    expect(mocks.applySeriesCorrection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply reviewed change' }));
    await waitFor(() => expect(mocks.applySeriesCorrection).toHaveBeenCalledOnce());
    expect(mocks.updateExpectation).not.toHaveBeenCalled();
    expect(screen.getByText(/Membership and policy are separate/)).toBeInTheDocument();
  });

  it('requires an explicit resolution for each affected period match', async () => {
    mocks.previewSeriesCorrection.mockResolvedValue({
      correction: { operation: 'remove', document_ids: [1] },
      source: { id: 'series-a', name: 'Checking' }, target: null,
      source_members: [{ document_id: 1, period_key: '2026-01' }, { document_id: 2, period_key: null }],
      target_members: [], expectations: [],
      affected_matches: [{ document_id: 1, document_date: '2026-01-31', period_key: '2026-01' }],
      affected_schedule_matches: [
        { expectation_id: 'p1', expectation_name: 'Monthly', expectation_status: 'confirmed', document_id: 1, document_date: '2026-01-31', period_key: '2026-01' },
        { expectation_id: 'p2', expectation_name: 'Retired policy', expectation_status: 'retired', document_id: 1, document_date: '2026-01-31', period_key: '2026-01' },
      ],
      can_apply: true,
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click((await screen.findAllByRole('button', { name: 'Preview removal' }))[0]);
    expect(await screen.findByText(/Resolve each affected schedule match/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply reviewed change' })).toBeDisabled();
    fireEvent.change(screen.getByRole('combobox', { name: /January checking statement · 2026-01/ }), { target: { value: 'unmatch' } });
    expect(screen.getByRole('button', { name: 'Apply reviewed change' })).toBeDisabled();
    fireEvent.change(screen.getByRole('combobox', { name: /Monthly \(confirmed\)/ }), { target: { value: 'unmatch' } });
    expect(screen.getByRole('button', { name: 'Apply reviewed change' })).toBeDisabled();
    fireEvent.change(screen.getByRole('combobox', { name: /Retired policy \(retired\)/ }), { target: { value: 'unmatch' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply reviewed change' }));
    await waitFor(() => expect(mocks.applySeriesCorrection).toHaveBeenCalledWith(
      'series-a', expect.objectContaining({ resolutions: [
        { document_id: 1, action: 'unmatch' },
        { document_id: 1, expectation_id: 'p1', period_key: '2026-01', action: 'unmatch' },
        { document_id: 1, expectation_id: 'p2', period_key: '2026-01', action: 'unmatch' },
      ] }),
    ));
    expect(await screen.findByText('Membership updated. Unaffected period matches and monitoring policies were preserved.')).toBeInTheDocument();
  });

  it('finds and previews unassigned documents by evidence before appending membership', async () => {
    render(
      <MemoryRouter initialEntries={['/coverage/series/series-a']}>
        <Routes><Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} /></Routes>
      </MemoryRouter>,
    );
    expect(await screen.findByText('January checking statement')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Find documents'), { target: { value: '1234' } });
    expect(screen.getByText('March checking statement')).toBeInTheDocument();
    expect(screen.queryByText('Savings statement')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View document: March checking statement' }));
    expect(screen.getByTitle('Preview of March checking statement')).toHaveAttribute('src', '/preview/4');
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByTitle('Preview of March checking statement')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select March checking statement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 selected documents' }));
    await waitFor(() => expect(mocks.addSeriesMembers).toHaveBeenCalledWith('series-a', [4]));
    const reviewTitles = await screen.findByRole('button', { name: 'Review titles in this series' });
    fireEvent.click(reviewTitles);
    expect(screen.getByRole('region', { name: 'Document title conventions' })).toHaveFocus();
    expect(mocks.updateExpectation).not.toHaveBeenCalled();
  });

  it('shows actual period document counts with links to coverage and filtered documents', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', expectation_name: 'Monthly checking', due_start: '2026-01-01', state: 'missing', period_document_ids: [] },
      { id: 'period-2', period_key: '2026-02', expectation_name: 'Monthly checking', due_start: '2026-02-01', state: 'fulfilled', period_document_ids: [1, 2] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const period = await screen.findByRole('link', { name: /2026-02.*2 associated documents/ });
    expect(period).toHaveAttribute('href', '/coverage?occurrence=period-2');
    expect(screen.getByRole('link', { name: /2026-01.*missing.*0 associated documents/i })).toHaveAttribute('href', '/coverage?occurrence=period-1');
    expect(screen.getByRole('link', { name: 'View all documents in this series' })).toHaveAttribute('href', '/document-views?correspondent=42&series=series-a');
  });
});
