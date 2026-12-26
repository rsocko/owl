import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
  periods: vi.fn(),
  seriesAssignments: vi.fn(),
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
vi.mock('../components/document-workspace/DocumentComparisonDialog', () => ({
  default: ({ documentId, otherId, onClose }: { documentId: number; otherId: number; onClose: () => void }) =>
    <div role="dialog">Comparing {documentId} with {otherId}<button onClick={onClose}>Close comparison</button></div>,
}));

describe('DocumentSeriesDetail', () => {
  beforeEach(() => {
    mocks.series.mockReset().mockResolvedValue([
      { id: 'series-a', source_correspondent_id: 42, name: 'Checking', kind: 'statement', document_ids: [1, 2], schedule: { status: 'confirmed' }, membership_revision: 3, created_at: '2026-01-01', updated_at: '2026-01-01' },
      { id: 'series-b', source_correspondent_id: 42, name: 'Savings', kind: 'statement', document_ids: [3], schedule: null, membership_revision: 1, created_at: '2026-01-01', updated_at: '2026-01-01' },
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
      schedules: [],
      affected_matches: [],
      affected_schedule_matches: [],
      can_apply: true,
    }));
    mocks.applySeriesCorrection.mockReset().mockResolvedValue({});
    mocks.periods.mockReset().mockResolvedValue([]);
    mocks.seriesAssignments.mockReset().mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2025-01', document_date: null, schedule_status: 'retired', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [{ period_key: '2025-02', document_date: null, schedule_status: 'confirmed', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
    ]);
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
      target_members: [], schedules: [],
      affected_matches: [{ document_id: 1, document_date: '2026-01-31', period_key: '2026-01' }],
      affected_schedule_matches: [
        { series_id: 'series-a', schedule_name: 'Monthly', schedule_status: 'confirmed', document_id: 1, document_date: '2026-01-31', period_key: '2026-01' },
        { series_id: 'series-b', schedule_name: 'Retired policy', schedule_status: 'retired', document_id: 1, document_date: '2026-01-31', period_key: '2026-01' },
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
        { document_id: 1, series_id: 'series-a', period_key: '2026-01', action: 'unmatch' },
        { document_id: 1, series_id: 'series-b', period_key: '2026-01', action: 'unmatch' },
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
    expect(mocks.updateExpectation).not.toHaveBeenCalled();
  });

  it('shows actual period document counts with links to coverage and filtered documents', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', schedule_name: 'Monthly checking', due_start: '2026-01-01', state: 'missing', period_document_ids: [] },
      { id: 'period-2', period_key: '2026-02', schedule_name: 'Monthly checking', due_start: '2026-02-01', state: 'fulfilled', period_document_ids: [1, 2] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const period = await screen.findByRole('link', { name: /2026-02.*2 associated documents/ });
    expect(period).toHaveAttribute('href', '/coverage?occurrence=period-2');
    expect(screen.getByRole('link', { name: /2026-01.*missing.*0 associated documents/i })).toHaveAttribute('href', '/coverage?occurrence=period-1');
    expect(screen.getByRole('link', { name: 'View all documents in this series' })).toHaveAttribute('href', '/document-views?correspondent=42&series=series-a');
  });

  it('distinguishes current, associated and potential documents and preserves gaps when filtering', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'missing', period_key: '2026-03', schedule_name: 'Monthly', due_start: '2026-03-01', state: 'missing', period_document_ids: [] },
      { id: 'received', period_key: '2026-02', schedule_name: 'Monthly', due_start: '2026-02-01', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 4, confirmed_by_user: true, period_document_ids: [1, 2] },
      { id: 'older', period_key: '2026-01', schedule_name: 'Monthly', due_start: '2026-01-01', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByText('Current · January checking statement')).toBeInTheDocument();
    expect(screen.getByText('Associated · February checking statement')).toBeInTheDocument();
    expect(screen.getByText(/Potential · March checking statement/)).toBeInTheDocument();
    expect(screen.getByText('Receipt confirmed by you.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Compare potential with current' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Comparing 1 with 4');
    fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview potential document' }));
    expect(screen.getByTitle('Preview of March checking statement')).toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'Escape' });
    fireEvent.change(screen.getByLabelText('Show periods'), { target: { value: 'missing' } });
    expect(screen.getByText(/1 filtered period hidden/)).toBeInTheDocument();
    expect(screen.queryByText('Current · January checking statement')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show all periods' }));
    expect(screen.getByText('Current · January checking statement')).toBeInTheDocument();
  });

  it('loads earlier periods without leaving a gap between windows', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await screen.findByRole('button', { name: 'Earlier periods' });
    const first = mocks.periods.mock.calls.at(-1)!;
    fireEvent.click(screen.getByRole('button', { name: 'Earlier periods' }));
    await waitFor(() => expect(mocks.periods).toHaveBeenCalledTimes(2));
    const earlier = mocks.periods.mock.calls.at(-1)!;
    const dayAfterEnd = new Date(`${earlier[1]}T00:00:00Z`);
    dayAfterEnd.setUTCDate(dayAfterEnd.getUTCDate() + 1);
    expect(dayAfterEnd.toISOString().slice(0, 10)).toBe(first[2]);
    expect(earlier[3]).toBe(first[3]);
    fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
    await waitFor(() => expect(mocks.periods).toHaveBeenCalledTimes(3));
    expect(mocks.periods.mock.calls.at(-1)).toEqual(first);
  });

  it('uses complete assignment history and excludes nonmembers from period review', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], document_ids: [1, 2, 7] }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2020-01', document_date: null, schedule_status: 'retired', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: { period_key: '2026-01', document_date: null }, confirmed: [], candidates: [], pending: [{ occurrence_id: 'period-2026-02', period_key: '2026-02', document_date: null, schedule_status: 'confirmed' }] },
      { document_id: 4, is_member: false, legacy_period: null, confirmed: [], candidates: [], pending: [{ period_key: '2026-03', document_date: null, schedule_status: 'confirmed' }] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const review = await screen.findByRole('region', { name: 'Members needing period review' });
    expect(review).toHaveTextContent('February checking statement');
    expect(review).toHaveTextContent('Legacy period hint: 2026-01; not confirmation.');
    expect(review).toHaveTextContent('Potential match: 2026-02 (schedule: Confirmed); not confirmed.');
    expect(within(review).getByRole('link', { name: 'Review period 2026-02' })).toHaveAttribute('href', '/coverage?occurrence=period-2026-02');
    expect(review).toHaveTextContent('Assignment status is unknown for 1 member');
    expect(review).not.toHaveTextContent('January checking statement');
    expect(review).not.toHaveTextContent('March checking statement');
    expect(screen.getByRole('link', { name: /assignment unknown/ })).toBeInTheDocument();
  });

  it('reports assignment history failures instead of calling members unassigned', async () => {
    mocks.seriesAssignments.mockRejectedValue(new Error('History offline'));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('History offline');
    expect(screen.queryByText('No members currently need period review.')).not.toBeInTheDocument();
  });

  it('shows stored period associations whose evidence still needs review', async () => {
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ occurrence_id: 'historical', period_key: '2024-01', document_date: null, schedule_status: 'retired', is_primary: true, provenance: null, review_required: true }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [{ period_key: '2024-02', document_date: null, schedule_status: 'confirmed', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const review = await screen.findByRole('region', { name: 'Members needing period review' });
    await waitFor(() => expect(review).toHaveTextContent('Confirmation for 2024-01 needs evidence review (schedule: Retired).'));
    expect(within(review).getByRole('link', { name: 'Review period 2024-01' })).toHaveAttribute('href', '/coverage?occurrence=historical');
    expect(review).toHaveTextContent('January checking statement');
    expect(review).not.toHaveTextContent('February checking statement');
  });

  it('opens the member-review section from a queue deep link', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a?section=member-period-review']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const review = await screen.findByRole('region', { name: 'Members needing period review' });
    await waitFor(() => expect(review).toHaveFocus());
  });

  it('does not require a period assignment when the series has no schedule', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: null }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByText('No schedule configured; schedules are optional')).toBeInTheDocument();
    expect(await screen.findByText('No members currently need period review.')).toBeInTheDocument();
  });
});
