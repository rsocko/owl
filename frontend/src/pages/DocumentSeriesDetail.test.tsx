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
  detail: vi.fn(),
  recognition: vi.fn(),
  confirmPeriod: vi.fn(),
  skip: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  endpoints: {
    documents: {
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
      metadata: () => Promise.resolve({ paperless_url: null }),
    },
    documentSources: mocks,
    coverage: { seriesPeriods: mocks.periods, detail: mocks.detail, recognitionWithDocumentDate: mocks.recognition, confirmPeriod: mocks.confirmPeriod, skip: mocks.skip },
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
    mocks.detail.mockReset().mockImplementation(async (id: string) => ({
      occurrence: { id, state: 'missing' },
      series: { id: 'series-a', name: 'Checking', schedule: { importance: 'routine', monitoring_mode: 'presence' } },
      recent_document_ids: [],
    }));
    mocks.recognition.mockReset().mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
    mocks.skip.mockReset().mockResolvedValue({});
    mocks.confirmPeriod.mockReset().mockResolvedValue({
      id: 'period-1', period_key: '2026-01', schedule_name: 'Monthly', state: 'fulfilled', fulfilled_document_id: 1,
    });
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

  it('shows chronological period details and review actions without leaving the series', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', schedule_name: 'Monthly checking', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
      { id: 'period-2', period_key: '2026-02', schedule_name: 'Monthly checking', due_start: '2026-02-01', due_end: '2026-02-28', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1, 2] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const markers = await screen.findByRole('list', { name: 'Coverage periods' });
    expect(within(markers).getAllByRole('button').map((button) => button.querySelector('strong')?.textContent)).toEqual(['Jan', 'Feb']);
    fireEvent.click(screen.getByRole('button', { name: 'Inspect period 2026-02' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Period 2026-02');
    fireEvent.click(screen.getByText('Other period actions and evidence'));
    expect(await screen.findByRole('button', { name: /Inspect near matches/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open full period review in Coverage' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'View all documents in this series' })).toHaveAttribute('href', '/document-views?correspondent=42&series=series-a');
  });

  it('keeps migrated unmonitored status consistent in period details', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], migration_review_required: true }, original[1]]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', schedule_name: 'Monthly checking', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect period 2026-01' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Unmonitored');
  });

  it('distinguishes current, associated and potential documents and preserves gaps when filtering', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'missing', period_key: '2026-03', schedule_name: 'Monthly', due_start: '2026-03-01', due_end: '2026-03-31', state: 'missing', period_document_ids: [] },
      { id: 'received', period_key: '2026-02', schedule_name: 'Monthly', due_start: '2026-02-01', due_end: '2026-02-28', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 4, confirmed_by_user: true, period_document_ids: [1, 2] },
      { id: 'older', period_key: '2026-01', schedule_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const periodRows = await screen.findByRole('list', { name: 'Period details' });
    expect(await within(periodRows).findByText('January checking statement')).toBeInTheDocument();
    expect(within(periodRows).getByText('Current · primary · Paperless #1')).toBeInTheDocument();
    expect(within(periodRows).getByText('Also assigned · not primary · Paperless #2')).toBeInTheDocument();
    expect(within(periodRows).getByText('March checking statement')).toBeInTheDocument();
    expect(within(periodRows).getByText('Potential match · not confirmed · Paperless #4')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Compare potential with current' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Comparing 1 with 4');
    fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview March checking statement' }));
    expect(screen.getByTitle('Preview of March checking statement')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close document preview' }));
    fireEvent.change(screen.getByLabelText('Show periods'), { target: { value: 'missing' } });
    expect(within(periodRows).getByText(/1 filtered period/)).toBeInTheDocument();
    expect(within(periodRows).queryByText('January checking statement')).not.toBeInTheDocument();
    fireEvent.click(within(periodRows).getByRole('button', { name: 'Show all periods' }));
    expect(within(periodRows).getByText('January checking statement')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect period 2026-02' }));
    expect(await screen.findByRole('dialog', { name: /Period 2026-02/ })).toHaveTextContent('Receipt confirmed by you.');
  });

  it('adds the mockup review filters while preserving existing attention and skipped filters', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'missing', period_key: '2026-03', schedule_name: 'Monthly', due_start: '2026-03-01', due_end: '2026-03-31', state: 'missing', period_document_ids: [] },
      { id: 'review', period_key: '2026-02', schedule_name: 'Monthly', due_start: '2026-02-01', due_end: '2026-02-28', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 4, period_document_ids: [1] },
      { id: 'received', period_key: '2026-01', schedule_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 2, period_document_ids: [2] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const filter = await screen.findByRole('combobox', { name: 'Show periods' });
    expect(within(filter).getByRole('option', { name: 'Needs review' })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Missing or needs review' })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Needs attention' })).toBeInTheDocument();
    expect(within(filter).getByRole('option', { name: 'Skipped' })).toBeInTheDocument();
    fireEvent.change(filter, { target: { value: 'review' } });
    expect(screen.getByText('Potential match · not confirmed · Paperless #4')).toBeInTheDocument();
    expect(screen.queryByText('No confirmed document')).not.toBeInTheDocument();
    fireEvent.change(filter, { target: { value: 'review_or_missing' } });
    expect(screen.getByText('No confirmed document')).toBeInTheDocument();
    expect(screen.getByText('Potential match · not confirmed · Paperless #4')).toBeInTheDocument();
    expect(screen.queryByText('Current · February checking statement · Paperless #2')).not.toBeInTheDocument();
  });

  it('suggests a monthly period from an unassigned member date without confirming it, then reviews and confirms in place', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [{ period_key: '2026-02', document_date: null, schedule_status: 'confirmed', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', schedule_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const rows = await screen.findByRole('list', { name: 'Period details' });
    expect(await within(rows).findByText('Possible match based on document date · not assigned · Paperless #1')).toBeInTheDocument();
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
    const members = screen.getByRole('region', { name: 'Members needing period review' });
    expect(members).toHaveTextContent('Possible 2026-01 period based on the document date; not assigned.');
    expect(within(members).getByRole('button', { name: 'View January checking statement' }).querySelector('img')).toHaveAttribute('src', '/thumb/1');
    fireEvent.change(screen.getByLabelText('Show periods'), { target: { value: 'review' } });
    expect(within(rows).getByText('Possible match based on document date · not assigned · Paperless #1')).toBeInTheDocument();
    fireEvent.click(within(rows).getByRole('button', { name: 'Review suggestion for January checking statement, document 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Review period assignment' });
    expect(await within(dialog).findByRole('radio', { name: /2026-01/ })).toBeChecked();
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'View January checking statement' }));
    expect(await screen.findByTitle('Preview of January checking statement')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close document preview' }));
    expect(within(dialog).getByRole('radio', { name: /2026-01/ })).toBeChecked();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Review period match' }));
    fireEvent.click(await within(dialog).findByLabelText('I confirm document #1 for this schedule and period'));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Confirm period match' }));
    await waitFor(() => expect(mocks.confirmPeriod).toHaveBeenCalledWith(
      'period-1', 1, 1, null, [], expect.any(Object), expect.any(Object),
    ));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Review period assignment' })).not.toBeInTheDocument());
    expect(mocks.seriesAssignments).toHaveBeenCalledTimes(2);
  });

  it('lets an operator skip a missing period without leaving the series', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', schedule_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect period 2026-01' }));
    fireEvent.click(screen.getByText('Other period actions and evidence'));
    fireEvent.click(await screen.findByRole('button', { name: 'Skip this period' }));
    await waitFor(() => expect(mocks.skip).toHaveBeenCalledWith('period-1'));
    expect(await screen.findByText('This period was skipped. It is not counted as a received document.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /Period 2026-01/ })).not.toBeInTheDocument();
  });

  it('does not invent date-based monthly suggestions for another cadence or unknown assignment history', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'annual' } } }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', schedule_name: 'Annual', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const members = await screen.findByRole('region', { name: 'Members needing period review' });
    await waitFor(() => expect(members).toHaveTextContent('Assignment status is unknown for 1 member'));
    expect(members).not.toHaveTextContent('Possible 2026-01 period');
    expect(screen.queryByText(/Possible match based on document date/)).not.toBeInTheDocument();
  });

  it('loads earlier periods without leaving a gap between windows', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await screen.findByRole('button', { name: 'Earlier periods' });
    const first = mocks.periods.mock.calls.at(-1)!;
    const firstStart = new Date(`${first[2]}T12:00:00`);
    const firstEnd = new Date(`${first[1]}T12:00:00`);
    expect((firstEnd.getFullYear() - firstStart.getFullYear()) * 12 + firstEnd.getMonth() - firstStart.getMonth() + 1).toBe(6);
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
    expect(within(review).getByRole('button', { name: 'Review proposal for February checking statement, document 2' })).toBeInTheDocument();
    expect(within(review).getByRole('button', { name: 'View February checking statement' }).querySelector('img')).toHaveAttribute('src', '/thumb/2');
    expect(review).toHaveTextContent('Feb 28, 2026');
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
    expect(review).toHaveTextContent('This schedule is not active');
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
