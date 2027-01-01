import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { useState } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import DocumentSeriesDetail from './DocumentSeriesDetail';
import type { DocumentSeries } from '../lib/documentSources';

const mocks = vi.hoisted(() => ({
  series: vi.fn(),
  acquisitionSources: vi.fn(),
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
  seriesAssignments: vi.fn(),
  seriesCoveredDateStatus: vi.fn(),
  rescanSeriesCoveredDates: vi.fn(),
  completeSeriesMigrationReview: vi.fn(),
  seriesDeletionPreview: vi.fn(),
  deleteSeries: vi.fn(),
  dismissPeriodSuggestion: vi.fn(),
  detail: vi.fn(),
  recognition: vi.fn(),
  confirmPeriod: vi.fn(),
  skip: vi.fn(),
  browseCatalog: vi.fn(),
  browseSeriesDocuments: vi.fn(),
  browseIndicators: vi.fn(),
  ocrIndicators: vi.fn(),
  core: vi.fn(),
  get: vi.fn(),
  post: vi.fn(),
}));
vi.mock('./SeriesSettings', () => ({
  SeriesSettingsPanel: function SettingsPanel({ onSeriesChanged }: {
    onSeriesChanged?: (saved: DocumentSeries) => void;
  }) {
    const [draft, setDraft] = useState('');
    return <div>
      <label>Settings draft<input value={draft} onChange={(event) => setDraft(event.target.value)} /></label>
      <button onClick={async () => {
        const items = await mocks.series();
        onSeriesChanged?.({ ...items[0], name: 'Saved series name', document_ids: [1], membership_revision: 2 });
      }}>Save settings response</button>
    </div>;
  },
}));

vi.mock('../lib/api', () => ({
  ApiError: class MockApiError extends Error {
    status: number;
    constructor(message: string, status: number) { super(message); this.status = status; }
  },
  api: { get: mocks.get, post: mocks.post },
  endpoints: {
    documents: {
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
      metadata: () => Promise.resolve({ paperless_url: null }),
    },
    documentSources: mocks,
    documentViews: { browseCatalog: mocks.browseCatalog, browseSeriesDocuments: mocks.browseSeriesDocuments, browseIndicators: mocks.browseIndicators },
    ocrQuality: { indicators: mocks.ocrIndicators },
    coverage: { seriesPeriods: mocks.periods, detail: mocks.detail, recognitionWithDocumentDate: mocks.recognition, confirmPeriod: mocks.confirmPeriod, skip: mocks.skip },
    intake: { documentCore: mocks.core },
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
  default: ({ documentId, otherId, onClose, suggestionIds, onDismissSuggestion }: {
    documentId: number; otherId: number; onClose: () => void;
    suggestionIds?: number[]; onDismissSuggestion?: (id: number) => Promise<void>;
  }) => <div role="dialog">Comparing {documentId} with {otherId}<button onClick={onClose}>Close comparison</button>
    {suggestionIds?.includes(otherId) && onDismissSuggestion ? <button onClick={() => void onDismissSuggestion(otherId)}>Not in this period</button> : null}
  </div>,
}));

function LocationControls() {
  const location = useLocation();
  const navigate = useNavigate();
  return <div><output data-testid="location">{location.pathname}{location.search}</output>
    <button onClick={() => navigate(-1)}>Browser back</button>
    <button onClick={() => navigate(1)}>Browser forward</button>
  </div>;
}

function setNamingSchedule(schedule: object, migrationReviewRequired = false) {
  mocks.series.mockResolvedValue([
    { id: 'series-a', source_correspondent_id: 42, name: 'Checking', kind: 'statement', document_ids: [1, 2], schedule, migration_review_required: migrationReviewRequired, membership_revision: 3, created_at: '2026-01-01', updated_at: '2026-01-01' },
    { id: 'series-b', source_correspondent_id: 42, name: 'Savings', kind: 'statement', document_ids: [3], schedule: null, membership_revision: 1, created_at: '2026-01-01', updated_at: '2026-01-01' },
  ]);
}

async function openSeriesDocuments(filter = 'all') {
  const tab = await screen.findByRole('tab', { name: 'Series documents' });
  await act(async () => { fireEvent.click(tab); });
  if (filter !== 'all') await act(async () => {
    fireEvent.change(screen.getByRole('combobox', { name: 'Period review' }), { target: { value: filter } });
  });
  return screen.getByRole('tabpanel', { name: 'Series documents' });
}

describe('DocumentSeriesDetail', () => {
  beforeEach(() => {
    mocks.get.mockReset().mockResolvedValue(null);
    mocks.post.mockReset();
    mocks.series.mockReset().mockResolvedValue([
      { id: 'series-a', source_correspondent_id: 42, name: 'Checking', kind: 'statement', document_ids: [1, 2], schedule: { status: 'confirmed' }, membership_revision: 3, created_at: '2026-01-01', updated_at: '2026-01-01' },
      { id: 'series-b', source_correspondent_id: 42, name: 'Savings', kind: 'statement', document_ids: [3], schedule: null, membership_revision: 1, created_at: '2026-01-01', updated_at: '2026-01-01' },
    ]);
    mocks.browseSeriesDocuments.mockReset().mockImplementation(async (_seriesId: string, page: number, options?: { documentIds?: number[] }) => {
      const rows = [
        { id: 1, title: 'January checking statement', created: '2026-01-31', document_type: 1, tags: [] },
        { id: 2, title: 'February checking statement', created: '2026-02-28', document_type: 1, tags: [] },
      ].filter((row) => options?.documentIds === undefined || options.documentIds.includes(row.id));
      return {
      results: page === 1 ? rows : [],
      count: rows.length,
      next_page: null,
      series_membership: { total: 2, matching: rows.length, unavailable: 0, revision: 3 },
      };
    });
    mocks.acquisitionSources.mockReset().mockResolvedValue([]);
    mocks.expectations.mockReset().mockResolvedValue([
      { id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking', kind: 'statement', expectation_mode: 'recurring', status: 'confirmed', importance: 'important', monitoring_mode: 'presence', grace_period_days: 3, evidence: { source: 'user', reason_codes: [], sample_size: 1 } },
    ]);
    mocks.updateSeries.mockReset().mockResolvedValue({});
    mocks.createSeries.mockReset().mockResolvedValue({});
    mocks.updateExpectation.mockReset();
    mocks.documents.mockReset().mockResolvedValue([
      { id: 1, title: 'January checking statement', created: '2026-01-31', document_type: 'Statement', tags: ['Finance'], document_amount: '123.45', document_currency: 'USD' },
      { id: 2, title: 'February checking statement', created: '2026-02-28', document_type: 'Statement', tags: [], document_amount: '0', document_currency: 'USD' },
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
    mocks.previewPolicy.mockReset();
    mocks.applyPolicy.mockReset();
    mocks.previewTitleReview.mockReset().mockResolvedValue({ matched_document_count: 2, findings: [], accepted_exceptions: [] });
    mocks.applyTitleReview.mockReset();
    mocks.reopenTitleException.mockReset();
    mocks.periods.mockReset().mockResolvedValue([]);
    mocks.seriesAssignments.mockReset().mockResolvedValue([]);
    mocks.seriesCoveredDateStatus.mockReset().mockResolvedValue({ items: [] });
    mocks.rescanSeriesCoveredDates.mockReset().mockImplementation(async (_id: string, documentIds: number[]) => ({ queued_document_ids: documentIds }));
    mocks.completeSeriesMigrationReview.mockReset().mockResolvedValue({ migration_review_required: false });
    mocks.seriesDeletionPreview.mockReset().mockResolvedValue({
      series_id: 'series-a', member_document_ids: [1, 2], revision: 'rev-1',
      impact: { members: 2, occurrences: 0, recognition_pending: 0, recognition_events: 0, matches: 0, match_documents: 0, match_events: 0, signal_links: 0, aliases: 0 },
    });
    mocks.deleteSeries.mockReset().mockResolvedValue(undefined);
    mocks.browseCatalog.mockReset().mockResolvedValue({ tags: [{ name: 'Finance', colour: '#228855' }] });
    mocks.browseIndicators.mockReset().mockResolvedValue({ needs_attention: [] });
    mocks.ocrIndicators.mockReset().mockResolvedValue({ assessments: [] });
    mocks.detail.mockReset().mockImplementation(async (id: string) => ({
      occurrence: { id, state: 'missing' },
      series: { id: 'series-a', name: 'Checking', schedule: { importance: 'routine', monitoring_mode: 'presence' } },
      recent_document_ids: [],
    }));
    mocks.recognition.mockReset().mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
    mocks.core.mockReset().mockImplementation(async (id: number) => ({
      document: { id, title: id === 1 ? 'January checking statement' : `Statement ${id}`, created: '2026-01-31', modified: 'rev1', tags: [] },
      taxonomies: { tags: [], document_types: [] }, write_enabled: true,
    }));
    mocks.skip.mockReset().mockResolvedValue({});
    mocks.confirmPeriod.mockReset().mockResolvedValue({
      id: 'period-1', period_key: '2026-01', series_name: 'Monthly', state: 'fulfilled', fulfilled_document_id: 1,
    });
    mocks.dismissPeriodSuggestion.mockReset().mockResolvedValue({});
    mocks.seriesAssignments.mockReset().mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2025-01', document_date: null, schedule_status: 'retired', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [{ period_key: '2025-02', document_date: null, schedule_status: 'confirmed', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
    ]);
  });

  it('shows the member document date range and series context in the header', async () => {
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'First', created: '2021-05-01', tags: [] },
      { id: 2, title: 'Last', created: '2026-10-31', tags: [] },
      { id: 4, title: 'Not a member', created: '1999-01-01', tags: [] },
    ]);
    setNamingSchedule({ status: 'confirmed', cadence: { frequency: 'monthly' } });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const header = (await screen.findByRole('heading', { name: 'Checking' })).closest('header')!;
    await waitFor(() => expect(header).toHaveTextContent('Document dates: May 2021 – Oct 2026'));
    expect(header).toHaveTextContent('Monthly · 2 members');
    expect(header).toHaveTextContent('Member dates, not continuous coverage');
    expect(header).not.toHaveTextContent('1999');
  });

  it('shows the timeline and member dates while complete account evidence loads', async () => {
    let finishEnrichment!: (value: unknown) => void;
    const enrichment = new Promise((resolve) => { finishEnrichment = resolve; });
    const lightDocuments = [
      { id: 1, title: 'First', created: '2000-01-01', tags: [] },
      { id: 2, title: 'Last', created: '2026-10-31', tags: [] },
      { id: 4, title: 'Available document', created: '2026-11-01', tags: [] },
    ];
    mocks.documents.mockImplementation((_id: number, includeOcr?: boolean) =>
      includeOcr === false ? Promise.resolve(lightDocuments) : enrichment);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);

    expect(await screen.findByText(/Document dates: Jan 2000 – Oct 2026/)).toBeInTheDocument();
    expect(screen.getByText('Loading complete account evidence…')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add documents' }));
    expect(screen.getByLabelText('Loading complete document evidence…')).toBeInTheDocument();
    await act(async () => { finishEnrichment(lightDocuments); });
    expect(screen.queryByText('Loading complete account evidence…')).not.toBeInTheDocument();
    expect(await screen.findByText('Available document')).toBeInTheDocument();
  });

  it('keeps metadata visible and reports an enrichment failure without showing incomplete account filters', async () => {
    mocks.documents.mockImplementation((_id: number, includeOcr?: boolean) =>
      includeOcr === false
        ? Promise.resolve([{ id: 1, title: 'First', created: '2000-01-01', tags: [] }])
        : Promise.reject(new Error('OCR offline')));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByText(/Complete account evidence could not be loaded: OCR offline/)).toBeInTheDocument();
    expect(screen.getByText(/Document dates: Jan 2000 \(incomplete\)/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add documents' }));
    expect(screen.queryByRole('combobox', { name: /account/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry account evidence' })).toBeInTheDocument();
  });

  it('groups unscheduled series members by Paperless document month without implying coverage', async () => {
    const [checking, savings] = await mocks.series();
    const now = new Date();
    const month = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
    mocks.series.mockResolvedValue([
      { ...checking, schedule: null, document_ids: [1, 2, 3] },
      savings,
    ]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'First document', created: `${month}-05`, tags: [] },
      { id: 2, title: 'Second document', created: `${month}-20`, tags: [] },
      { id: 3, title: 'Undated document', created: '', tags: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);

    expect(await screen.findByRole('heading', { name: 'Timeline' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: `${month}: 2 documents, grouped by document date` })).toBeInTheDocument();
    const groups = screen.getByRole('list', { name: 'Documents grouped by assumed month' });
    expect(within(groups).getByText('First document')).toBeInTheDocument();
    expect(within(groups).getByText('Second document')).toBeInTheDocument();
    expect(within(groups).getByText('Multiple documents share this assumed month. This grouping does not identify duplicates.')).toBeInTheDocument();
    expect(within(groups).getByText('Undated document')).toBeInTheDocument();
    expect(screen.queryByRole('list', { name: 'Coverage periods' })).not.toBeInTheDocument();
    expect(screen.getByText(/not a coverage match or a missing-document check/)).toBeInTheDocument();
  });

  it('marks incomplete member dates and reports document loading failures', async () => {
    mocks.documents.mockResolvedValueOnce([
      { id: 1, title: 'First', created: '2021-05-01', tags: [] },
      { id: 2, title: 'Invalid', created: '2021-02-30', tags: [] },
    ]).mockRejectedValueOnce(new Error('Offline'));
    const firstRender = render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const header = (await screen.findByRole('heading', { name: 'Checking' })).closest('header')!;
    await waitFor(() => expect(header).toHaveTextContent('Document dates: May 2021 (incomplete)'));
    firstRender.unmount();
    mocks.documents.mockRejectedValueOnce(new Error('Offline'));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const failedHeader = (await screen.findByRole('heading', { name: 'Checking' })).closest('header')!;
    await waitFor(() => expect(failedHeader).toHaveTextContent('Document dates unavailable'));
  });

  it('shows an empty state for a series without members', async () => {
    mocks.series.mockResolvedValue([{ id: 'series-a', source_correspondent_id: 42, name: 'Checking', kind: 'statement', document_ids: [], schedule: null, membership_revision: 3 }]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const header = (await screen.findByRole('heading', { name: 'Checking' })).closest('header')!;
    expect(header).toHaveTextContent('No cadence · 0 members');
    expect(header).toHaveTextContent('No documents');
  });

  it('keeps settings drafts when switching main tabs without mounting settings before the first visit', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await screen.findByRole('button', { name: 'Add documents' });
    expect(screen.queryByLabelText('Settings draft')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Schedule & settings' }));
    fireEvent.change(screen.getByLabelText('Settings draft'), { target: { value: 'Keep this draft' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Series documents' }));
    expect(screen.queryByRole('textbox', { name: 'Settings draft' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Schedule & settings' }));
    expect(screen.getByRole('textbox', { name: 'Settings draft' })).toHaveValue('Keep this draft');
  });

  it('refreshes coverage and stops earlier navigation after a schedule start date is saved', async () => {
    const now = new Date();
    const start = `${now.getFullYear()}-${String(Math.floor(now.getMonth() / 6) * 6 + 1).padStart(2, '0')}-01`;
    let updated = false;
    mocks.periods.mockImplementation(async () => updated ? [] : [{
      id: 'old', period_key: '2020-01', series_name: 'Checking',
      due_start: '2020-01-01', due_end: '2020-01-31', state: 'missing', period_document_ids: [],
    }]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Jump to oldest missing/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Earlier periods' })).toBeEnabled();
    const existing = await mocks.series();
    updated = true;
    mocks.series.mockResolvedValue([{ ...existing[0], schedule: {
      ...existing[0].schedule, expectation_mode: 'recurring', cadence: { frequency: 'monthly', start_date: start },
    } }, existing[1]]);
    fireEvent.click(screen.getByRole('tab', { name: 'Schedule & settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings response' }));
    await screen.findByRole('heading', { name: 'Saved series name' });
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    expect(await screen.findByText('No missing periods in the last three years.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Earlier periods' })).toBeDisabled();
    expect(await screen.findByText(/No evaluated periods in this window/)).toBeInTheDocument();
  });

  it('allows an earlier window when a delayed expected date can fall after the start', async () => {
    const now = new Date();
    const start = `${now.getFullYear()}-${String(Math.floor(now.getMonth() / 6) * 6 + 1).padStart(2, '0')}-01`;
    const existing = await mocks.series();
    mocks.series.mockResolvedValue([{ ...existing[0], schedule: {
      ...existing[0].schedule, expectation_mode: 'recurring',
      cadence: { frequency: 'monthly', start_date: start, availability_delay_days: 7 },
    } }, existing[1]]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const earlier = await screen.findByRole('button', { name: 'Earlier periods' });
    expect(earlier).toBeEnabled();
    fireEvent.click(earlier);
    await waitFor(() => expect(earlier).toBeDisabled());
  });

  it('keeps calendar-only document dates on their recorded day in the series browser', async () => {
    const documents = await mocks.documents();
    mocks.documents.mockResolvedValue(documents.map((item: { id: number }) => item.id === 1 ? { ...item, created: '2026-03-01' } : item));
    const page = await mocks.browseSeriesDocuments('series-a', 1);
    mocks.browseSeriesDocuments.mockResolvedValue({
      ...page, results: page.results.map((item: { id: number }) => item.id === 1 ? { ...item, created: '2026-03-01' } : item),
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Series documents' }));
    expect(await screen.findByText('Mar 1, 2026')).toBeInTheDocument();
  });

  it('does not roll back newer membership when settings returns an older series snapshot', async () => {
    mocks.seriesAssignments.mockResolvedValue([1, 2].map((id) => ({
      document_id: id, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [],
    })));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await screen.findByRole('link', { name: 'Review 2 members' });
    mocks.browseSeriesDocuments.mockImplementation(() => new Promise(() => {}));
    fireEvent.click(screen.getByRole('tab', { name: 'Schedule & settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save settings response' }));
    await screen.findByRole('heading', { name: 'Saved series name', level: 1 });
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    expect(await screen.findByRole('link', { name: 'Review 2 members' })).toBeInTheDocument();
  });

  it.each([false, true])('handles a title review deep link with migration review %s', async (migrationRequired) => {
    setNamingSchedule({
      name: 'Monthly checking', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period}', example: '2026-01', date_basis: 'period' },
    }, migrationRequired);
    mocks.previewTitleReview.mockResolvedValue({ matched_document_count: 2, findings: [], accepted_exceptions: [] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a?titleReview=1']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    if (migrationRequired) {
      expect(await screen.findByRole('heading', { name: 'Review the migrated series' })).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Mark migration review complete' })).toBeInTheDocument();
      expect(mocks.previewTitleReview).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(mocks.previewTitleReview).toHaveBeenCalledWith('series-a'));
      expect(await screen.findByText('No title changes require review in the available documents.')).toBeInTheDocument();
    }
  });

  it('opens the inline document picker from the header and coverage without adding documents', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add documents' }));
    expect(screen.getByRole('tab', { name: /Add from/ })).toHaveAttribute('aria-selected', 'true');
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add documents to this series' }));
    expect(screen.getByRole('tab', { name: /Add from/ })).toHaveAttribute('aria-selected', 'true');
    expect(mocks.addSeriesMembers).not.toHaveBeenCalled();
  });

  it('opens filtered Documents from migration links without replacing the application hash', async () => {
    const items = await mocks.series();
    mocks.series.mockResolvedValue([{ ...items[0], migration_review_required: true }, items[1]]);
    mocks.seriesAssignments.mockResolvedValue([1, 2].map((id) => ({
      document_id: id, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [],
    })));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByText('Review migration signals'));
    expect(fireEvent.click(await screen.findByRole('link', { name: 'Review document #1' }))).toBe(false);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Series documents' })).toHaveFocus());
    expect(screen.getByRole('tab', { name: 'Series documents' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('searchbox', { name: 'Search series documents' })).toHaveValue('1');
    expect(fireEvent.click(screen.getByRole('link', { name: 'Review migrated series' }))).toBe(false);
    expect(screen.getByRole('region', { name: 'Migration review' })).toHaveFocus();
  });

  it('shows a schedule convention and previews title differences without writing', async () => {
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period} - {series}', example: '2026-01 - Checking', date_basis: 'period' },
    });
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
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
    expect(await screen.findByText('{period} - {series}')).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: /Edit proposed title for document 1/ })).toHaveTextContent('2026-01 - Checking');
    expect(screen.getByText('Missing: period')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Preview January checking statement' }));
    expect(screen.getByTitle('Preview of January checking statement')).toBeInTheDocument();
    expect(mocks.applyPolicy).not.toHaveBeenCalled();
  });

  it('reports a title preview failure and allows retry', async () => {
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period}', date_basis: 'period' },
    });
    mocks.previewTitleReview.mockResolvedValueOnce({ matched_document_count: 2, findings: [], accepted_exceptions: [] })
      .mockRejectedValueOnce(new Error('Paperless unavailable'))
      .mockResolvedValueOnce({ matched_document_count: 2, findings: [], accepted_exceptions: [] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh title review' }));
    expect(await screen.findByText('No title changes require review in the available documents.')).toBeInTheDocument();
  });

  it('does not imply unavailable members were checked', async () => {
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period}', date_basis: 'period' },
    });
    mocks.previewTitleReview.mockResolvedValue({ matched_document_count: 0, findings: [], accepted_exceptions: [] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
    expect(await screen.findByText(/Only 0 of 2 series documents were available/)).toBeInTheDocument();
    expect(screen.getByText('No series documents were available to evaluate.')).toBeInTheDocument();
    expect(screen.queryByText('No title changes require review in the available documents.')).not.toBeInTheDocument();
  });

  it('preserves unchecked drafts and applies only selected titles', async () => {
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', source_correspondent_id: 42, name: 'Monthly checking',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      title_convention: { template: '{period}', date_basis: 'period', example: '2026-01' },
    });
    const item = { preview_id: 'token', operation: { document_id: 1, expected: { title: 'January checking statement' } }, proposed: { title: '2026-01' }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [] };
    mocks.previewTitleReview.mockResolvedValueOnce({
      matched_document_count: 2, findings: [item], accepted_exceptions: [],
      expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3, writes_enabled: true,
    }).mockResolvedValueOnce({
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
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
    fireEvent.click(await screen.findByRole('button', { name: /Edit proposed title for document 1/ }));
    fireEvent.change(screen.getByLabelText('Proposed title for document 1'), { target: { value: '2026-01 for Avery' } });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select document 1' }));
    expect(screen.getByRole('button', { name: /Edit proposed title for document 1/ })).toBeDisabled();
    expect(screen.getByText('Not selected — no change')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select document 1' }));
    expect(screen.getByRole('button', { name: /Edit proposed title for document 1/ })).toHaveTextContent('2026-01 for Avery');
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected' }));
    await waitFor(() => expect(mocks.applyTitleReview).toHaveBeenCalledWith('series-a', {
      expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3,
      selections: [{ document_id: 1, preview_id: 'token', title: '2026-01 for Avery' }],
    }));
    expect(await screen.findByText('Accepted variations')).toBeInTheDocument();
  });

  it('shows confirmed per-document progress and retains completed rows after refresh', async () => {
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', name: 'Monthly checking',
      expectation_mode: 'recurring', status: 'confirmed', title_convention: { template: '{period}' },
    });
    const findings = [1, 2].map((id) => ({
      preview_id: `token-${id}`, operation: { document_id: id, expected: { title: `Old ${id}` } },
      proposed: { title: `New ${id}` }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [],
    }));
    const review = { matched_document_count: 2, findings, accepted_exceptions: [], expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3, writes_enabled: true };
    mocks.previewTitleReview.mockResolvedValueOnce(review).mockResolvedValueOnce(review)
      .mockResolvedValue({ ...review, findings: [] });
    let finishFirst!: (result: object) => void;
    let finishSecond!: (result: object) => void;
    mocks.applyTitleReview.mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockImplementationOnce(() => new Promise((resolve) => { finishSecond = resolve; }));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 2 selected' }));
    expect(screen.getByText('Updating…')).toBeInTheDocument();
    expect(screen.getByText('Waiting')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Title review progress' })).toHaveValue(0);
    expect(screen.getByRole('button', { name: 'Close' })).toBeDisabled();
    await act(async () => finishFirst({ results: [{ document_id: 1, status: 'succeeded', message: 'Renamed' }] }));
    expect(mocks.applyTitleReview).toHaveBeenCalledTimes(2);
    expect(mocks.applyTitleReview.mock.calls[1][1].selections).toEqual([{ document_id: 2, preview_id: 'token-2', title: 'New 2' }]);
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByRole('progressbar', { name: 'Title review progress' })).toHaveValue(1);
    await act(async () => finishSecond({ results: [{ document_id: 2, status: 'succeeded', message: 'Renamed' }] }));
    expect(await screen.findByText('Finished: 2 succeeded.')).toBeInTheDocument();
    expect(screen.getAllByText('Done')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Close' })).toBeEnabled();
  });

  it('stops after an uncertain result and distinguishes unattempted documents', async () => {
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', name: 'Monthly checking',
      expectation_mode: 'recurring', status: 'confirmed', title_convention: { template: '{period}' },
    });
    const findings = [1, 2].map((id) => ({
      preview_id: `token-${id}`, operation: { document_id: id, expected: { title: `Old ${id}` } },
      proposed: { title: `New ${id}` }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [],
    }));
    mocks.previewTitleReview.mockResolvedValue({ matched_document_count: 2, findings, accepted_exceptions: [], expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3, writes_enabled: true });
    mocks.applyTitleReview.mockRejectedValue(new Error('Connection lost'));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 2 selected' }));
    expect(await screen.findByText('Outcome unknown: Connection lost')).toBeInTheDocument();
    expect(screen.getByText('Not attempted')).toBeInTheDocument();
    expect(screen.getByText(/Stopped after 0 of 2 confirmed results/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select document 1' })).toBeDisabled();
    expect(mocks.applyTitleReview).toHaveBeenCalledTimes(1);
  });

  it('keeps individual failures visible and selectable after a partial review', async () => {
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', name: 'Monthly checking',
      expectation_mode: 'recurring', status: 'confirmed', title_convention: { template: '{period}' },
    });
    const findings = [1, 2].map((id) => ({
      preview_id: `token-${id}`, operation: { document_id: id, expected: { title: `Old ${id}` } },
      proposed: { title: `New ${id}` }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [],
    }));
    const review = { matched_document_count: 2, findings, accepted_exceptions: [], expectation_updated_at: '2026-01-01T00:00:00Z', membership_revision: 3, writes_enabled: true };
    mocks.previewTitleReview.mockResolvedValueOnce(review).mockResolvedValueOnce(review)
      .mockResolvedValue({ ...review, findings: [findings[1]] });
    mocks.applyTitleReview.mockResolvedValueOnce({ results: [{ document_id: 1, status: 'succeeded', message: 'Renamed' }] })
      .mockResolvedValueOnce({ results: [{ document_id: 2, status: 'failed', message: 'Paperless unavailable' }] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply 2 selected' }));
    expect(await screen.findByText('Finished: 1 succeeded, 1 failed.')).toBeInTheDocument();
    expect(screen.getByText('Done')).toBeInTheDocument();
    expect(screen.getByText('Failed: Paperless unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply 1 selected' })).toBeEnabled();
  });

  it('limits each bulk review to 100 selections', async () => {
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', name: 'Monthly checking',
      expectation_mode: 'recurring', status: 'confirmed', title_convention: { template: '{series}' },
    });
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
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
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
    setNamingSchedule({
      id: 'policy', series_id: 'series-a', name: 'Monthly checking',
      expectation_mode: 'recurring', status: 'confirmed', title_convention: { template: '{series}' },
    });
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
    fireEvent.click(await screen.findByRole('button', { name: 'Review titles' }));
    expect(await screen.findByRole('button', { name: 'Apply 1 selected' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Edit proposed title for document 1/ }));
    fireEvent.change(screen.getByLabelText('Proposed title for document 1'), { target: { value: 'January checking statement' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected' }));
    await waitFor(() => expect(mocks.applyTitleReview).toHaveBeenCalledWith('series-a', expect.objectContaining({
      selections: [{ document_id: 1, preview_id: 'token', title: 'January checking statement' }],
    })));
  });

  it('previews removal before applying it without rewriting expectation policy', async () => {
    mocks.periods.mockResolvedValue([{ id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] }]);
    render(
      <MemoryRouter initialEntries={['/coverage/series/series-a']}>
        <Routes><Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select January checking statement, document 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Manage selected' }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview removal' }));
    expect(await screen.findByText('Review membership change')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Membership correction preview' })).toHaveFocus();
    expect(mocks.applySeriesCorrection).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply reviewed change' }));
    await waitFor(() => expect(mocks.applySeriesCorrection).toHaveBeenCalledOnce());
    expect(mocks.updateExpectation).not.toHaveBeenCalled();
    expect(screen.getByText(/Membership and policy are separate/)).toBeInTheDocument();
  });

  it('requires an explicit resolution for each affected period match', async () => {
    mocks.periods.mockResolvedValue([{ id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] }]);
    mocks.previewSeriesCorrection.mockResolvedValue({
      correction: { operation: 'remove', document_ids: [1] },
      source: { id: 'series-a', name: 'Checking' }, target: null,
      source_members: [{ document_id: 1, period_key: '2026-01' }, { document_id: 2, period_key: null }],
      target_members: [], schedules: [],
      affected_matches: [{ document_id: 1, document_date: '2026-01-31', period_key: '2026-01' }],
      affected_schedule_matches: [
        { series_id: 'series-a', series_name: 'Monthly', schedule_status: 'confirmed', document_id: 1, document_date: '2026-01-31', period_key: '2026-01' },
        { series_id: 'series-b', series_name: 'Retired policy', schedule_status: 'retired', document_id: 1, document_date: '2026-01-31', period_key: '2026-01' },
      ],
      can_apply: true,
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select January checking statement, document 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Manage selected' }));
    fireEvent.click(screen.getByRole('button', { name: 'Preview removal' }));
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
    setNamingSchedule({ id: 'policy', status: 'confirmed', expectation_mode: 'recurring', title_convention: { template: '{series}' } });
    render(
      <MemoryRouter initialEntries={['/coverage/series/series-a']}>
        <Routes><Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} /></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('tab', { name: 'Add from correspondent' }));
    fireEvent.change(screen.getByLabelText('Search correspondent documents'), { target: { value: '1234' } });
    expect(screen.getByText('March checking statement')).toBeInTheDocument();
    expect(screen.queryByText('Savings statement')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Preview March checking statement' }));
    expect(screen.getByTitle('Preview of March checking statement')).toHaveAttribute('src', '/preview/4');
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.queryByTitle('Preview of March checking statement')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('March checking statement'));
    expect(screen.getByRole('checkbox', { name: 'Select March checking statement' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Preview March checking statement' }));
    expect(screen.getByTitle('Preview of March checking statement')).toBeInTheDocument();
    fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
    expect(screen.getByRole('checkbox', { name: 'Select March checking statement' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Grid view' }));
    fireEvent.click(screen.getByText('March checking statement'));
    expect(screen.getByRole('checkbox', { name: 'Select March checking statement' })).not.toBeChecked();
    fireEvent.click(screen.getByText('March checking statement'));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 selected' }));
    await waitFor(() => expect(mocks.addSeriesMembers).toHaveBeenCalledWith('series-a', [4]));
    const reviewTitles = await screen.findByRole('button', { name: 'Review titles in this series' });
    fireEvent.click(reviewTitles);
    expect(await screen.findByRole('dialog', { name: 'Review document titles' })).toBeInTheDocument();
    expect(mocks.updateExpectation).not.toHaveBeenCalled();
  });

  it('shows chronological period details and review actions without leaving the series', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly checking', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
      { id: 'period-2', period_key: '2026-02', series_name: 'Monthly checking', due_start: '2026-02-01', due_end: '2026-02-28', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1, 2] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const markers = await screen.findByRole('list', { name: 'Coverage periods' });
    expect(within(markers).getAllByRole('button').map((button) => button.querySelector('strong')?.textContent)).toEqual(['Jan', 'Feb']);
    const rows = await screen.findByRole('list', { name: 'Period details' });
    fireEvent.click(within(rows).getByRole('button', { name: 'Move January checking statement to another period' }));
    const moveDialog = await screen.findByRole('dialog', { name: 'Match document to period' });
    expect(moveDialog).toHaveTextContent('January checking statement');
    fireEvent.click(within(moveDialog).getByRole('button', { name: 'Close' }));
    fireEvent.click(screen.getByRole('button', { name: 'Inspect period 2026-02' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Period 2026-02');
    fireEvent.click(screen.getByText('Other period actions and evidence'));
    expect(await screen.findByRole('button', { name: /Inspect near matches/ })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Open full period review in Coverage' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open this series in Documents' })).toHaveAttribute('href', '/document-views?series=series-a');
  });

  it('supports shift selection in coverage period details', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-02', series_name: 'Monthly checking', due_start: '2026-02-01', due_end: '2026-02-28', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1, 2] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select January checking statement, document 1' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select February checking statement, document 2' }), { shiftKey: true });
    expect(screen.getByText('2 members selected')).toBeInTheDocument();
  });

  it('counts missing periods across history and jumps to the oldest one', async () => {
    const formatDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const now = new Date();
    const currentStart = new Date(now.getFullYear(), Math.floor(now.getMonth() / 6) * 6, 1);
    const oldestDate = new Date(now.getFullYear(), now.getMonth() - 18, 1);
    const targetStart = new Date(oldestDate.getFullYear(), Math.floor(oldestDate.getMonth() / 6) * 6, 1);
    const targetEnd = new Date(targetStart.getFullYear(), targetStart.getMonth() + 6, 0);
    const periodKey = `${oldestDate.getFullYear()}-${String(oldestDate.getMonth() + 1).padStart(2, '0')}`;
    const oldestMissing = {
      id: 'oldest-missing', period_key: periodKey, series_name: 'Monthly checking',
      due_start: `${periodKey}-01`, due_end: `${periodKey}-${String(new Date(oldestDate.getFullYear(), oldestDate.getMonth() + 1, 0).getDate()).padStart(2, '0')}`,
      state: 'missing', period_document_ids: [],
    };
    const currentReceived = {
      id: 'current-received', period_key: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`,
      series_name: 'Monthly checking', due_start: formatDate(now), due_end: formatDate(now),
      state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1],
    };
    mocks.periods.mockImplementation((_seriesId: string, _asOf: string, horizonStart: string) => Promise.resolve(
      horizonStart < formatDate(currentStart) ? [oldestMissing] : [currentReceived],
    ));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);

    const missingSummary = await screen.findByRole('group', { name: 'Missing periods' });
    expect(missingSummary).toHaveClass('series-review-prompt--danger');
    expect(missingSummary.parentElement).toHaveClass('series-review-prompts');
    expect(screen.getByRole('group', { name: 'Members needing period review' }).parentElement).toBe(missingSummary.parentElement);
    expect(screen.getByRole('group', { name: 'Document titles' }).parentElement).toBe(missingSummary.parentElement);
    await waitFor(() => expect(screen.getByRole('group', { name: 'Members needing period review' }))
      .toHaveClass('series-review-prompt--success'));
    expect(screen.getByRole('group', { name: 'Document titles' })).toHaveClass('series-review-prompt--neutral');
    expect(missingSummary).toHaveTextContent(/1 missing period in the last three years/);
    fireEvent.click(screen.getByRole('button', { name: /Jump to oldest missing/ }));
    await waitFor(() => expect(mocks.periods).toHaveBeenCalledWith(
      'series-a', formatDate(targetEnd), formatDate(targetStart), expect.any(String),
    ));
    expect(await screen.findByRole('button', { name: `Inspect period ${periodKey}` })).toBeInTheDocument();
    await waitFor(() => expect(document.getElementById('series-period-oldest-missing')).toHaveFocus());
  });

  it.each([
    [null, 'In receipt window'],
    [{ id: 'portal', channel: 'portal_manual', delivery_mode: 'pull' }, 'Ready to download'],
    [{ id: 'email', channel: 'email_manual', delivery_mode: 'pull' }, 'Check email'],
    [{ id: 'mail', channel: 'snail_mail', delivery_mode: 'physical' }, 'Waiting for mail'],
  ])('uses an actionable receipt-window label for acquisition source %s', async (source, expectedLabel) => {
    const original = await mocks.series();
    const acquisitionSource = source as { id: string; channel: string; delivery_mode: string } | null;
    mocks.series.mockResolvedValue([{
      ...original[0],
      schedule: { status: 'confirmed', acquisition: acquisitionSource },
    }, original[1]]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly checking', due_start: '2026-01-01', due_end: '2026-01-31', state: 'due_soon', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findAllByText(expectedLabel)).not.toHaveLength(0);
    expect(screen.queryByText('Due Soon')).not.toBeInTheDocument();
  });

  it('explains when a configured acquisition method cannot be resolved', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{
      ...original[0],
      schedule: { status: 'confirmed', acquisition_source_id: 'missing' },
    }, original[1]]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly checking', due_start: '2026-01-01', due_end: '2026-01-31', state: 'due_soon', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('The previous acquisition method is unavailable');
    expect(screen.getAllByText('In receipt window')).not.toHaveLength(0);
  });

  it('keeps migrated unmonitored status consistent in period details', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], migration_review_required: true }, original[1]]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly checking', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect period 2026-01' }));
    expect(await screen.findByRole('dialog')).toHaveTextContent('Unmonitored');
  });

  it('explains why migrated members cannot yet be matched and links to the review', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], migration_review_required: true }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([1, 2].map((id) => ({
      document_id: id, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [],
    })));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByText(/No evaluated periods in this window. Complete the series migration review/)).toBeInTheDocument();
    const review = await openSeriesDocuments();
    expect(await within(review).findByText(/Period matching is paused until migration review is complete/)).toBeInTheDocument();
    expect(within(review).getByRole('link', { name: 'Review migrated series' }))
      .toHaveAttribute('href', '#series-migration-review');
    expect(within(review).queryByRole('button', { name: /Assign period/ })).not.toBeInTheDocument();
  });

  it('uses complete series browse metadata while correspondent document details load', async () => {
    let resolveDocuments!: (documents: object[]) => void;
    mocks.documents.mockReturnValue(new Promise((resolve) => { resolveDocuments = resolve; }));
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 4, period_document_ids: [1] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const periodRows = await screen.findByRole('list', { name: 'Period details' });
    expect(within(periodRows).getByRole('status', { name: 'Loading document #4' })).toBeInTheDocument();
    expect(await within(periodRows).findByText('January checking statement')).toBeInTheDocument();
    expect(periodRows.querySelectorAll('.series-period-thumb-placeholder .skeleton-line')).toHaveLength(1);
    expect(within(periodRows).queryByText(/unavailable|not found/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Inspect period 2026-01' }));
    const dialog = screen.getByRole('dialog', { name: /Period 2026-01/ });
    expect(within(dialog).getByRole('status', { name: 'Loading document #4' })).toBeInTheDocument();
    expect(within(dialog).getByText('January checking statement')).toBeInTheDocument();
    expect(dialog.querySelectorAll('.series-period-thumb-placeholder .skeleton-line')).toHaveLength(1);
    expect(mocks.documents).toHaveBeenCalledTimes(1);
    expect(mocks.documents).toHaveBeenCalledWith(42, false);
    await act(async () => resolveDocuments([
      { id: 1, title: 'January checking statement', created: '2026-01-31', tags: [] },
    ]));
    const refreshedRows = await screen.findByRole('list', { name: 'Period details' });
    expect(await within(refreshedRows).findByText('January checking statement')).toBeInTheDocument();
    expect(within(refreshedRows).getByText('Document #4 not found in this source')).toBeInTheDocument();
    expect(within(dialog).getByText('Document #4 not found in this source')).toBeInTheDocument();
    expect(refreshedRows.querySelector('.series-period-thumb-placeholder')).not.toBeInTheDocument();
    expect(dialog.querySelector('.series-period-thumb-placeholder')).not.toBeInTheDocument();
  });

  it('reports a document lookup failure and allows retry', async () => {
    mocks.documents.mockRejectedValueOnce(new Error('Paperless offline'));
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await within(await screen.findByRole('list', { name: 'Period details' })).findByText('January checking statement')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('tab', { name: 'Add from correspondent' }));
    expect(await screen.findByText(/Correspondent documents could not be loaded: Paperless offline/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry document details' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    expect(await within(screen.getByRole('list', { name: 'Period details' })).findByText('January checking statement')).toBeInTheDocument();
    expect(screen.queryByText(/Document details could not be loaded/)).not.toBeInTheDocument();
    expect(mocks.documents).toHaveBeenCalledTimes(3);
  });

  it('distinguishes current, associated and potential documents and preserves gaps when filtering', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'missing', period_key: '2026-03', series_name: 'Monthly', due_start: '2026-03-01', due_end: '2026-03-31', state: 'missing', period_document_ids: [] },
      { id: 'received', period_key: '2026-02', series_name: 'Monthly', due_start: '2026-02-01', due_end: '2026-02-28', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 4, confirmed_by_user: true, period_document_ids: [1, 2] },
      { id: 'older', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const periodRows = await screen.findByRole('list', { name: 'Period details' });
    expect(await within(periodRows).findByText('January checking statement')).toBeInTheDocument();
    expect(within(periodRows).getByText('Current · primary · #1')).toBeInTheDocument();
    expect(within(periodRows).getByText('Also assigned · not primary · #2')).toBeInTheDocument();
    expect(within(periodRows).getByText(/Jan 31, 2026 · Outside expected window/)).toHaveClass('series-date-outside');
    expect(within(periodRows).getByText(/Feb 28, 2026 · Within expected window/)).toHaveClass('series-date-within');
    expect(within(periodRows).getByText('Document amount: $123.45')).toBeInTheDocument();
    expect(within(periodRows).getByText('Document amount: $0.00')).toBeInTheDocument();
    expect(within(periodRows).getByText('March checking statement')).toBeInTheDocument();
    expect(within(periodRows).getByText('Potential match · not confirmed · #4')).toBeInTheDocument();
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
      { id: 'missing', period_key: '2026-03', series_name: 'Monthly', due_start: '2026-03-01', due_end: '2026-03-31', state: 'missing', period_document_ids: [] },
      { id: 'review', period_key: '2026-02', series_name: 'Monthly', due_start: '2026-02-01', due_end: '2026-02-28', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 4, period_document_ids: [1] },
      { id: 'received', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 2, period_document_ids: [2] },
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
    expect(screen.getByText('Potential match · not confirmed · #4')).toBeInTheDocument();
    expect(screen.queryByText('No confirmed document')).not.toBeInTheDocument();
    fireEvent.change(filter, { target: { value: 'review_or_missing' } });
    expect(screen.getByText('No confirmed document')).toBeInTheDocument();
    expect(screen.getByText('Potential match · not confirmed · #4')).toBeInTheDocument();
    expect(screen.queryByText('Current · February checking statement · Paperless #2')).not.toBeInTheDocument();
  });

  it('finds and opens an older period with assigned and suggested documents', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'Current statement', created: '2022-08-12', document_type: 'Statement', tags: [] },
      { id: 2, title: 'Possible statement', created: '2022-08-12', document_type: 'Statement', tags: [] },
    ]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2022-08', schedule_status: 'confirmed', review_required: false }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    const older = { id: 'old', period_key: '2022-08', series_name: 'Monthly', due_start: '2022-08-01', due_end: '2022-08-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] };
    const current = { id: 'current', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] };
    mocks.periods.mockImplementation(async (_id: string, _end: string, start: string) =>
      start === '2021-01-01' || start === '2022-07-01' ? [older] : [current]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><LocationControls /><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByText(/Find periods with multiple documents/));
    const link = await screen.findByRole('link', { name: '2022-08 · 2 documents' });
    expect(link).toHaveAttribute('href', '/coverage/series/series-a?period=2022-08&period_filter=multiple');
    fireEvent.click(link);
    expect(await screen.findByRole('button', { name: 'Inspect period 2022-08' })).toBeInTheDocument();
    expect(screen.getByLabelText('Show periods')).toHaveValue('multiple');
    expect(screen.getByText('Possible match · not assigned · #2')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Compare with #1' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Comparing 1 with 2');
    expect(screen.getByTestId('location')).toHaveTextContent('period=2022-08&period_filter=multiple&period_due=2022-08-01&period_window=2022-07-01');
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
  });

  it('loads moved members on demand to find possible overlaps', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.documents.mockResolvedValue([{ id: 1, title: 'Current statement', created: '2022-08-12', document_type: 'Statement', tags: [] }]);
    mocks.browseSeriesDocuments.mockImplementation(async (_seriesId: string, _page: number, options?: { documentIds?: number[] }) => {
      const rows = [
        { id: 1, title: 'Current statement', created: '2022-08-12', tags: [] },
        { id: 2, title: 'Moved statement', created: '2022-08-12', tags: [] },
      ].filter((row) => options?.documentIds?.includes(row.id) && (row.id !== 2 || options.documentIds.length === 1));
      return { results: rows, count: rows.length, next_page: null, series_membership: { total: 2, matching: rows.length, unavailable: 0, revision: 3 } };
    });
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2022-08', schedule_status: 'confirmed', review_required: false }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([{ id: 'old', period_key: '2022-08', series_name: 'Monthly', due_start: '2022-08-01', due_end: '2022-08-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] }]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByText(/Find periods with multiple documents/));
    expect(await screen.findByRole('link', { name: '2022-08 · 2 documents' })).toBeInTheDocument();
    expect(mocks.browseSeriesDocuments).toHaveBeenCalledWith('series-a', 1, expect.objectContaining({ documentIds: [2] }));
  });

  it('reports incomplete comparison evidence and retries unavailable members', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.documents.mockResolvedValue([{ id: 1, title: 'Current statement', created: '2022-08-12', tags: [] }]);
    let available = false;
    mocks.browseSeriesDocuments.mockImplementation(async (_seriesId: string, _page: number, options?: { documentIds?: number[] }) => {
      const rows = options?.documentIds?.length === 1 && options.documentIds[0] === 2
        ? [available ? { id: 2, title: 'Moved statement', created: '2022-08-12', tags: [] } : { id: 2, series_member_unavailable: true }]
        : [{ id: 1, title: 'Current statement', created: '2022-08-12', tags: [] }];
      return { results: rows, count: rows.length, next_page: null, series_membership: { total: 2, matching: rows.length, unavailable: 0, revision: 3 } };
    });
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2022-08', schedule_status: 'confirmed', review_required: false }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([{ id: 'old', period_key: '2022-08', series_name: 'Monthly', due_start: '2022-08-01', due_end: '2022-08-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] }]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByText(/Find periods with multiple documents/));
    expect(await screen.findByText(/Some member details are unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('No periods with multiple documents found in the available evidence.')).not.toBeInTheDocument();
    available = true;
    fireEvent.click(screen.getByRole('button', { name: 'Retry comparison evidence' }));
    expect(await screen.findByRole('link', { name: '2022-08 · 2 documents' })).toBeInTheDocument();
  });

  it('filters by distinct documents rather than counting a repeated pending document twice', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'single', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 1, period_document_ids: [1] },
      { id: 'multiple', period_key: '2026-02', series_name: 'Monthly', due_start: '2026-02-01', due_end: '2026-02-28', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 2, period_document_ids: [1] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const filter = await screen.findByRole('combobox', { name: 'Show periods' });
    await screen.findByRole('button', { name: 'Inspect period 2026-02' });
    fireEvent.change(filter, { target: { value: 'multiple' } });
    expect(screen.getByRole('button', { name: 'Inspect period 2026-02' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Inspect period 2026-01' })).not.toBeInTheDocument();
  });

  it('explains when a historical comparison period can no longer be located', async () => {
    mocks.seriesAssignments.mockResolvedValue([1, 2].map((id) => ({
      document_id: id, is_member: true, legacy_period: null,
      confirmed: [{ period_key: '2022-08', schedule_status: 'confirmed', review_required: false }],
      candidates: [], pending: [],
    })));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByText(/Find periods with multiple documents/));
    fireEvent.click(await screen.findByRole('link', { name: '2022-08 · 2 documents' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Period 2022-08 is not available in the active coverage schedule.');
    expect(screen.getByLabelText('Show periods')).toHaveValue('multiple');
  });

  it('restores linked periods and follows browser back and forward', async () => {
    const older = { id: 'old', period_key: '2022-08', series_name: 'Monthly', due_start: '2022-08-01', due_end: '2022-08-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] };
    const newer = { id: 'new', period_key: '2023-02', series_name: 'Monthly', due_start: '2023-02-01', due_end: '2023-02-28', state: 'fulfilled', fulfilled_document_id: 2, period_document_ids: [2] };
    mocks.periods.mockImplementation(async (_id: string, _end: string, start: string) =>
      start === '2022-07-01' ? [older] : start === '2023-01-01' ? [newer] : [older, newer]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a?period=2022-08&period_due=2022-08-01&source=review']}><LocationControls /><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const oldMarker = await screen.findByRole('button', { name: /2022-08, Received/ });
    await waitFor(() => expect(oldMarker).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
    const newMarker = await screen.findByRole('button', { name: /2023-02, Received/ });
    fireEvent.click(newMarker);
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('source=review&period=2023-02&period_due=2023-02-01'));
    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    await waitFor(() => expect(screen.getByTestId('location')).toHaveTextContent('?source=review'));
    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /2022-08, Received/ })).toHaveAttribute('aria-pressed', 'true'));
    fireEvent.click(screen.getByRole('button', { name: 'Browser forward' }));
    fireEvent.click(screen.getByRole('button', { name: 'Browser forward' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /2023-02, Received/ })).toHaveAttribute('aria-pressed', 'true'));
  });

  it('reports an invalid period due date without navigating to a different window', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a?period=2022-08&period_due=2022-02-30']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('The linked period has an invalid due date.');
  });

  it('finds a period when its due date falls in the next coverage window', async () => {
    const period = { id: 'june', period_key: '2022-06', series_name: 'Monthly', due_start: '2022-07-02', due_end: '2022-07-05', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] };
    mocks.periods.mockImplementation(async (_id: string, _end: string, start: string) =>
      start === '2022-01-01' ? [period] : []);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a?period=2022-06&period_due=2022-07-02']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const marker = await screen.findByRole('button', { name: /2022-06, Received/ });
    await waitFor(() => expect(marker).toHaveAttribute('aria-pressed', 'true'));
    expect(screen.queryByText(/not available in this coverage window/)).not.toBeInTheDocument();
  });

  it('links one-off comparison periods using their scheduled due date', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: {
      status: 'confirmed', calendar_rule: { rule_type: 'one_off', occurrence_id: 'special-period', due_start: '2022-08-01', due_end: '2022-08-31' },
    } }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([1, 2].map((id) => ({
      document_id: id, is_member: true, legacy_period: null,
      confirmed: [{ period_key: 'special-period', schedule_status: 'confirmed', review_required: false }],
      candidates: [], pending: [],
    })));
    const period = { id: 'one-off', period_key: 'special-period', series_name: 'One off', due_start: '2022-08-01', due_end: '2022-08-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1, 2] };
    mocks.periods.mockImplementation(async (_id: string, _end: string, start: string) => start === '2022-07-01' ? [period] : []);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByText(/Find periods with multiple documents/));
    const link = await screen.findByRole('link', { name: 'special-period · 2 documents' });
    expect(link).toHaveAttribute('href', '/coverage/series/series-a?period=special-period&period_due=2022-08-01&period_filter=multiple');
    fireEvent.click(link);
    expect(await screen.findByRole('button', { name: 'Inspect period special-period' })).toBeInTheDocument();
  });

  it('finds a period delayed by up to a year after its coverage window', async () => {
    const period = { id: 'late', period_key: '2022-05', series_name: 'Monthly', due_start: '2023-05-01', due_end: '2023-05-05', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] };
    mocks.periods.mockImplementation(async (_id: string, _end: string, start: string) =>
      start === '2022-01-01' ? [period] : []);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a?period=2022-05&period_due=2023-05-01']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const marker = await screen.findByRole('button', { name: /2022-05, Received/ });
    await waitFor(() => expect(marker).toHaveAttribute('aria-pressed', 'true'));
  });

  it('resolves tax-year links using the schedule offset rather than the label year', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: {
      status: 'confirmed', calendar_rule: { rule_type: 'tax_year', expected_month: 4, tax_year_offset: -2 },
    } }, original[1]]);
    const period = { id: 'tax', period_key: '2022', series_name: 'Tax', due_start: '2024-04-01', due_end: '2024-04-30', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] };
    mocks.periods.mockImplementation(async (_id: string, end: string, start: string) =>
      start <= period.due_start && end >= period.due_end ? [period] : []);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a?period=2022']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const marker = await screen.findByRole('button', { name: /2022, Received/ });
    await waitFor(() => expect(marker).toHaveAttribute('aria-pressed', 'true'));
  });

  it('suggests a monthly period from an unassigned member date without confirming it, then reviews and confirms in place', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [{ period_key: '2026-02', document_date: null, schedule_status: 'confirmed', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    let rows = await screen.findByRole('list', { name: 'Period details' });
    expect(await within(rows).findByText('Possible match · not assigned · #1')).toBeInTheDocument();
    const marker = within(screen.getByRole('list', { name: 'Coverage periods' })).getByRole('button', { name: /Possible match · review/ });
    expect(marker).toHaveClass('has-review');
    expect(within(marker).getByText('Possible match · review')).not.toHaveClass('series-timeline-marker-review--multiple');
    expect(within(rows).getByText(/Jan 31, 2026 · Within expected window/)).toHaveClass('series-date-within');
    expect(within(rows).getByText('Document amount: $123.45')).toBeInTheDocument();
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
    const members = await openSeriesDocuments('review');
    expect(members).toHaveTextContent('Possible 2026-01 period based on the document date; not assigned.');
    expect(within(members).getByRole('button', { name: 'Preview January checking statement' }).querySelector('img')).toHaveAttribute('src', '/thumb/1');
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    rows = screen.getByRole('list', { name: 'Period details' });
    fireEvent.change(screen.getByLabelText('Show periods'), { target: { value: 'review' } });
    expect(within(rows).getByText('Possible match · not assigned · #1')).toBeInTheDocument();
    fireEvent.click(within(rows).getByRole('button', { name: 'Review suggestion for January checking statement, document 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Match document to period' });
    expect(await within(dialog).findByRole('radio', { name: /2026-01/ })).toBeChecked();
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
    const thumbnail = within(dialog).getByRole('button', { name: 'Preview January checking statement' });
    expect(thumbnail.querySelector('img')).toHaveAttribute('src', '/thumb/1');
    fireEvent.click(thumbnail);
    expect(await screen.findByTitle('Preview of January checking statement')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close document preview' }));
    expect(within(dialog).getByRole('radio', { name: /2026-01/ })).toBeChecked();
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Confirm period match' }));
    await waitFor(() => expect(mocks.confirmPeriod).toHaveBeenCalledWith(
      'period-1', 1, 1, null, [], expect.any(Object), expect.any(Object),
    ));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Match document to period' })).not.toBeInTheDocument());
    expect(mocks.seriesAssignments).toHaveBeenCalledTimes(3);
  });

  it.each(['missing', 'review'])('keeps the %s coverage filter when a reviewed period no longer matches it', async (filter) => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    const missing = { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] };
    const other = { id: 'period-2', period_key: '2026-02', series_name: 'Monthly', due_start: '2026-02-01', due_end: '2026-02-28', state: 'missing', period_document_ids: [] };
    mocks.periods.mockResolvedValue([missing, other]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.confirmPeriod.mockImplementation(async () => {
      const fulfilled = { ...missing, state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] };
      mocks.periods.mockResolvedValue([fulfilled, other]);
      mocks.seriesAssignments.mockResolvedValue([
        { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2026-01', schedule_status: 'confirmed', review_required: false }], candidates: [], pending: [] },
        { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
      ]);
      return fulfilled;
    });
    const { unmount } = render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><LocationControls /><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const review = await screen.findByRole('button', { name: 'Review suggestion for January checking statement, document 1' });
    fireEvent.change(screen.getByLabelText('Show periods'), { target: { value: filter } });
    fireEvent.click(review);
    const dialog = await screen.findByRole('dialog', { name: 'Match document to period' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Confirm period match' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Match document to period' })).not.toBeInTheDocument());
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Inspect period 2026-01' })).not.toBeInTheDocument());
    expect(screen.getByLabelText('Show periods')).toHaveValue(filter);
    expect(screen.getByRole('button', { name: 'Inspect period 2026-02' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Browser back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Browser forward' }));
    await waitFor(() => expect(screen.getByLabelText('Show periods')).toHaveValue(filter));
    expect(screen.getByRole('button', { name: 'Inspect period 2026-02' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Inspect period 2026-01' })).not.toBeInTheDocument();
    const location = screen.getByTestId('location').textContent!;
    unmount();
    render(<MemoryRouter initialEntries={[location]}><LocationControls /><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByLabelText('Show periods')).toHaveValue(filter);
    expect(await screen.findByRole('button', { name: 'Inspect period 2026-02' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Inspect period 2026-01' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show periods'), { target: { value: 'all' } });
    expect(screen.getByTestId('location')).not.toHaveTextContent('period_filter');
  });

  it('lets a member be matched to a different period without covered-date analysis', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [{ period_key: '2026-02', schedule_status: 'confirmed', review_required: false }], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
      { id: 'period-2', period_key: '2026-02', series_name: 'Monthly', due_start: '2026-02-01', due_end: '2026-02-28', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await openSeriesDocuments('review');
    fireEvent.click(await screen.findByRole('button', { name: 'Assign period for January checking statement, document 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Match document to period' });
    fireEvent.click(await within(dialog).findByRole('radio', { name: /2026-02/ }));
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Confirm period match' }));
    await waitFor(() => expect(mocks.confirmPeriod).toHaveBeenCalledWith(
      'period-2', 1, 1, null, [], expect.any(Object), expect.any(Object),
    ));
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('uses the previous month for a first-day statement and prefers fresh covered-date evidence', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' }, covered_period_convention: 'end_date' } }, original[1]]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'March statement', created: '2024-03-01', document_type: 'Statement', tags: [] },
    ]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'feb', period_key: '2024-02', series_name: 'Monthly', due_start: '2024-02-01', due_end: '2024-02-29', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
      { id: 'mar', period_key: '2024-03', series_name: 'Monthly', due_start: '2024-03-01', due_end: '2024-03-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    ]);
    mocks.get.mockResolvedValue({
      document_id: 1, stale: false, status: 'conclusive', candidates: [{ start_date: '2024-03-01', end_date: '2024-03-31', source: 'structured', confidence: 'high', evidence: 'Paperless date fields' }],
      analyzed_at: '2024-04-01', input_revision: 'a', source_revision: 'b', ai_status: 'not_needed', ocr_truncated: false, model_input_truncated: false,
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await waitFor(() => expect(document.getElementById('series-period-feb')).toHaveTextContent('Possible match · not assigned · #1'));
    const members = await openSeriesDocuments('review');
    fireEvent.click(within(members).getByRole('checkbox', { name: /Select March statement/ }));
    expect(await within(members).findByText(/Possible 2024-03 period based on covered dates/)).toBeInTheDocument();
    fireEvent.click(within(members).getByRole('button', { name: 'Assign period for March statement, document 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Match document to period' });
    await waitFor(() => expect(within(dialog).getByRole('radio', { name: /2024-03/ })).toBeChecked());
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
  });

  it('flags documents suggesting the same month without treating them as duplicates', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'First statement', created: '2024-04-01', document_type: 'Statement', tags: [] },
      { id: 2, title: 'Earlier statement', created: '2024-03-31', document_type: 'Statement', tags: [] },
    ]);
    mocks.seriesAssignments.mockResolvedValue([1, 2].map((id) => ({
      document_id: id, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [],
    })));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const members = await openSeriesDocuments('review');
    expect(await within(members).findByText(/Other documents may match this period: #2/)).toBeInTheDocument();
    expect(within(members).getByText(/Other documents may match this period: #1/)).toHaveTextContent('not a duplicate finding');
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
  });

  it('counts and compares multiple suggestions without assigning them', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'First invoice', created: '2026-01-10', document_type: 'Invoice', tags: [], document_amount: '100.00', document_currency: 'USD' },
      { id: 2, title: 'Second invoice', created: '2026-01-11', document_type: 'Invoice', tags: [], document_amount: '100.0', document_currency: 'USD' },
    ]);
    mocks.seriesAssignments.mockResolvedValue([1, 2].map((id) => ({
      document_id: id, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [],
    })));
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const timeline = await screen.findByRole('list', { name: 'Coverage periods' });
    const marker = await within(timeline).findByRole('button', { name: /2 documents · review/ });
    expect(marker).toHaveClass('missing');
    expect(marker).toHaveClass('has-review');
    expect(within(marker).getByText('2 documents · review')).toHaveClass('series-timeline-marker-review--multiple');
    const rows = screen.getByRole('list', { name: 'Period details' });
    expect(within(rows).getByText('Compared with #1: Different document dates · Same amount · Same type')).toBeInTheDocument();
    fireEvent.click(within(rows).getByRole('button', { name: 'Compare with #1' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Comparing 1 with 2');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Not in this period' })); });
    await waitFor(() => expect(mocks.dismissPeriodSuggestion).toHaveBeenCalledWith('series-a', 2, '2026-01'));
    fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect period 2026-01' }));
    const dialog = screen.getByRole('dialog', { name: 'Period 2026-01' });
    expect(within(dialog).getByText(/similarities do not establish duplicates/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Review suggestion for Second invoice, document 2' })).toHaveTextContent('Review match');
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
  });

  it('counts distinct assigned and suggested documents and does not compare different currencies', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], kind: 'invoice', schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'Current invoice', created: '2026-01-10', document_type: 'Invoice', tags: [], document_amount: '100', document_currency: 'USD' },
      { id: 2, title: 'Other invoice', created: '2026-01-10', document_type: 'Notice', tags: [], document_amount: '100', document_currency: 'EUR' },
    ]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2026-01', schedule_status: 'confirmed' }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, pending_document_id: 1, period_document_ids: [1] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const timeline = await screen.findByRole('list', { name: 'Coverage periods' });
    const marker = await within(timeline).findByRole('button', { name: /2 documents · review/ });
    expect(marker).toHaveClass('fulfilled');
    expect(within(marker).getByText('2 documents · review')).toHaveClass('series-timeline-marker-review--multiple');
    const rows = screen.getByRole('list', { name: 'Period details' });
    expect(within(rows).getByText('Compared with #1: Same document date · Different types')).toBeInTheDocument();
  });

  it('keeps the calendar month for first-day documents in non-statement series', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], kind: 'invoice', schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.documents.mockResolvedValue([{ id: 1, title: 'Invoice', created: '2024-03-01', document_type: 'Invoice', tags: [] }]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await openSeriesDocuments('review');
    expect(await screen.findByText('Possible 2024-03 period based on the document date; not assigned.')).toBeInTheDocument();
  });

  it('suggests the calendar quarter containing a member date', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', monitoring_mode: 'presence', cadence: { frequency: 'quarterly', anchor: { version: 1, month: 2 } } } }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'period-q1', period_key: '2026-Q1', series_name: 'Quarterly', due_start: '2026-02-01', due_end: '2026-02-15', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const rows = await screen.findByRole('list', { name: 'Period details' });
    fireEvent.click(await within(rows).findByRole('button', { name: 'Review suggestion for January checking statement, document 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Match document to period' });
    await waitFor(() => expect(within(dialog).getByRole('radio', { name: /2026-Q1/ })).toBeChecked());
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
  });

  it('dismisses one date suggestion without hiding another or assigning either document', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'monthly' } } }, original[1]]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'Not a statement', created: '2026-01-10', document_type: 'Notice', tags: [] },
      { id: 2, title: 'Real statement', created: '2026-01-20', document_type: 'Statement', tags: [] },
    ]);
    mocks.seriesAssignments.mockImplementation(async () => [1, 2].map((id) => ({
      document_id: id, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [],
      dismissed_period_suggestions: id === 1 && mocks.dismissPeriodSuggestion.mock.calls.length ? ['2026-01'] : [],
    })));
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const rows = await screen.findByRole('list', { name: 'Period details' });
    fireEvent.click(await within(rows).findByRole('button', { name: 'Review suggestion for Not a statement, document 1' }));
    const dialog = await screen.findByRole('dialog', { name: 'Match document to period' });
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Dismiss January 2026 suggestion' }));
    await waitFor(() => expect(mocks.dismissPeriodSuggestion).toHaveBeenCalledWith('series-a', 1, '2026-01'));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Match document to period' })).not.toBeInTheDocument());
    await waitFor(() => expect(within(rows).queryByText('Possible match · not assigned · #1')).not.toBeInTheDocument());
    expect(await within(rows).findByText('Possible match · not assigned · #2')).toBeInTheDocument();
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
    await openSeriesDocuments('review');
    expect(screen.getByRole('button', { name: 'Assign period for Not a statement, document 1' })).toBeInTheDocument();
  });

  it('lets an operator skip a missing period without leaving the series', async () => {
    const missing = { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] };
    const skipped = { ...missing, state: 'skipped' };
    mocks.periods.mockImplementation(() => Promise.resolve(mocks.skip.mock.calls.length ? [skipped] : [missing]));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const missingSummary = await screen.findByRole('group', { name: 'Missing periods' });
    expect(missingSummary).toHaveTextContent(/1 missing period in the last three years/);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect period 2026-01' }));
    fireEvent.click(screen.getByText('Other period actions and evidence'));
    fireEvent.click(await screen.findByRole('button', { name: 'Skip this period' }));
    await waitFor(() => expect(mocks.skip).toHaveBeenCalledWith('period-1'));
    expect(await screen.findByText('This period was skipped. It is not counted as a received document.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: /Period 2026-01/ })).not.toBeInTheDocument();
    expect(await within(missingSummary).findByText('No missing periods in the last three years.')).toBeInTheDocument();
  });

  it('does not invent date-based monthly suggestions for another cadence or unknown assignment history', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], schedule: { status: 'confirmed', cadence: { frequency: 'annual' } } }, original[1]]);
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Annual', due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const members = await openSeriesDocuments();
    await waitFor(() => expect(members).toHaveTextContent('Assignment status is unknown for 1 member'));
    expect(members).not.toHaveTextContent('Possible 2026-01 period');
    expect(screen.queryByText(/Possible match · not assigned/)).not.toBeInTheDocument();
  });

  it('pages annual series three calendar years at a time and suggests a member by document year', async () => {
    setNamingSchedule({ status: 'confirmed', cadence: { frequency: 'annual', anchor: '2026-01-28' } });
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([
      { id: 'annual', period_key: '2025', series_name: 'Annual', due_start: '2026-01-28', due_end: '2026-01-28', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const rows = await screen.findByRole('list', { name: 'Period details' });
    expect(await within(rows).findByText('Possible match · not assigned · #1')).toBeInTheDocument();
    const year = new Date().getFullYear();
    expect(mocks.periods.mock.calls.at(-1)?.slice(1, 3)).toEqual([`${year}-12-31`, `${year - 2}-01-01`]);
    fireEvent.click(screen.getByRole('button', { name: 'Earlier periods' }));
    await waitFor(() => expect(mocks.periods.mock.calls.at(-1)?.slice(1, 3)).toEqual([`${year - 3}-12-31`, `${year - 5}-01-01`]));
  });

  it('loads earlier periods without leaving a gap between windows', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const earlierButton = await screen.findByRole('button', { name: 'Earlier periods' });
    const laterButton = screen.getByRole('button', { name: 'Later periods' });
    expect(earlierButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(laterButton.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
    expect(earlierButton.parentElement).toHaveClass('series-timeline-window--earlier');
    expect(laterButton.parentElement).toHaveClass('series-timeline-window--later');
    expect(screen.getByText(/^Evaluated /).parentElement).toHaveClass('series-timeline-period');
    const pageCalls = () => mocks.periods.mock.calls.filter((call) => {
      const start = new Date(`${call[2]}T12:00:00`);
      const end = new Date(`${call[1]}T12:00:00`);
      return (end.getFullYear() - start.getFullYear()) * 12 + end.getMonth() - start.getMonth() + 1 === 6;
    });
    const first = pageCalls()[0];
    const firstStart = new Date(`${first[2]}T12:00:00`);
    const firstEnd = new Date(`${first[1]}T12:00:00`);
    expect((firstEnd.getFullYear() - firstStart.getFullYear()) * 12 + firstEnd.getMonth() - firstStart.getMonth() + 1).toBe(6);
    fireEvent.click(screen.getByRole('button', { name: 'Earlier periods' }));
    await waitFor(() => expect(pageCalls()).toHaveLength(2));
    const earlier = pageCalls().at(-1)!;
    const dayAfterEnd = new Date(`${earlier[1]}T00:00:00Z`);
    dayAfterEnd.setUTCDate(dayAfterEnd.getUTCDate() + 1);
    expect(dayAfterEnd.toISOString().slice(0, 10)).toBe(first[2]);
    expect(earlier[3]).toBe(first[3]);
    fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
    await waitFor(() => expect(pageCalls()).toHaveLength(3));
    expect(pageCalls().at(-1)).toEqual(first);
  });

  it('preserves the visible timeline height while changing period windows, including on failure', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await screen.findByText(/No evaluated periods in this window/);
    const earlier = screen.getByRole('button', { name: 'Earlier periods' });
    const shell = earlier.closest('.series-timeline-shell') as HTMLDivElement;
    const bounds = vi.spyOn(shell, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 100, 900, 1400));
    let resolvePeriods!: (periods: never[]) => void;
    mocks.periods.mockImplementationOnce(() => new Promise<never[]>((resolve) => { resolvePeriods = resolve; }));

    fireEvent.click(earlier);
    expect(shell).toHaveStyle({ minHeight: `${Math.min(1400, window.innerHeight - 100)}px` });
    expect(await screen.findByText('Loading coverage periods…')).toBeInTheDocument();
    await act(async () => { resolvePeriods([]); });
    expect(await screen.findByText(/No evaluated periods in this window/)).toBeInTheDocument();
    expect(shell).toHaveStyle({ minHeight: `${Math.min(1400, window.innerHeight - 100)}px` });

    bounds.mockReturnValue(new DOMRect(0, -200, 900, 1000));
    mocks.periods.mockRejectedValueOnce(new Error('Network error'));
    fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Coverage unavailable: Network error');
    expect(shell).toHaveStyle({ minHeight: `${Math.min(1000, window.innerHeight + 200)}px` });
  });

  it('keeps selected members across period windows and previews a split without a duplicate member list', async () => {
    const period = (id: string, key: string, documentId: number) => ({
      id, period_key: key, series_name: 'Monthly', due_start: `${key}-01`, due_end: `${key}-28`,
      state: 'fulfilled', fulfilled_document_id: documentId, period_document_ids: [documentId],
    });
    const now = new Date();
    const formatDate = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    const currentStart = formatDate(new Date(now.getFullYear(), Math.floor(now.getMonth() / 6) * 6, 1));
    const earlierDate = new Date(now.getFullYear(), now.getMonth() - 6, 1);
    const earlierStart = formatDate(new Date(earlierDate.getFullYear(), Math.floor(earlierDate.getMonth() / 6) * 6, 1));
    mocks.periods.mockImplementation((_seriesId: string, _asOf: string, horizonStart: string) => Promise.resolve(
      horizonStart === currentStart ? [period('later', '2026-02', 2)]
        : horizonStart === earlierStart ? [period('earlier', '2026-01', 1)] : [],
    ));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select February checking statement, document 2' }));
    fireEvent.click(screen.getByRole('button', { name: 'Earlier periods' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select January checking statement, document 1' }));
    expect(screen.getByText('2 members selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
    expect(await screen.findByRole('checkbox', { name: 'Select February checking statement, document 2' })).toBeChecked();
    expect(screen.queryByRole('heading', { name: 'Documents in series' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Manage selected' }));
    fireEvent.click(screen.getByRole('button', { name: 'Split selected' }));
    fireEvent.change(screen.getByLabelText('New series name'), { target: { value: 'New series' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview split' }));
    await waitFor(() => expect(mocks.previewSeriesCorrection).toHaveBeenCalledWith('series-a', {
      operation: 'split', document_ids: [2, 1], new_series_name: 'New series',
    }));
    expect(mocks.applySeriesCorrection).not.toHaveBeenCalled();
  });

  it('shows real tag colors and document review signals, and opens title review directly', async () => {
    setNamingSchedule({ id: 'policy', status: 'confirmed', expectation_mode: 'recurring', title_convention: { template: '{series}' } });
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] },
    ]);
    mocks.previewTitleReview.mockResolvedValue({
      matched_document_count: 2, expectation_updated_at: '2026-01-01', membership_revision: 3, writes_enabled: true, accepted_exceptions: [],
      findings: [{ preview_id: 'p', operation: { document_id: 1, expected: { title: 'January checking statement' } },
        proposed: { title: 'Checking' }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [] }],
    });
    mocks.browseIndicators.mockResolvedValue({ needs_attention: [1] });
    mocks.ocrIndicators.mockResolvedValue({ assessments: [{ document_id: 1, review_status: 'REVIEW_RECOMMENDED' }] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const rows = await screen.findByRole('list', { name: 'Period details' });
    const tag = await within(rows).findByText('Finance');
    await waitFor(() => expect(tag.closest('.tag-pill')).toHaveStyle({ backgroundColor: '#228855' }));
    expect(within(rows).getByText('#1')).toBeInTheDocument();
    expect(within(rows).queryByText(/Current · primary/)).not.toBeInTheDocument();
    expect(await within(rows).findByRole('link', { name: 'Review actions for January checking statement' })).toHaveAttribute('href', '/inbox/1?tab=actions');
    expect(await within(rows).findByRole('link', { name: 'Review OCR for January checking statement' })).toHaveAttribute('href', '/ocr-quality/documents/1');
    fireEvent.click(await within(rows).findByRole('button', { name: 'Review suggested title for January checking statement' }));
    const dialog = await screen.findByRole('dialog', { name: 'Review document titles' });
    expect(await within(dialog).findByRole('button', { name: /Edit proposed title for document 1/ })).toBeInTheDocument();
  });

  it('keeps years when an expected window falls outside its period year', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-12', series_name: 'Monthly', due_start: '2027-01-06', due_end: '2027-01-13', state: 'missing', period_document_ids: [] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByText('Expected Jan 6, 2027 – Jan 13, 2027')).toBeInTheDocument();
  });

  it('reports unavailable document indicators and allows retry', async () => {
    mocks.periods.mockResolvedValue([
      { id: 'period-1', period_key: '2026-01', series_name: 'Monthly', due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] },
    ]);
    mocks.browseIndicators.mockRejectedValueOnce(new Error('Action service offline'))
      .mockResolvedValue({ needs_attention: [1] });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    expect(await screen.findByText(/Action indicators unavailable: Action service offline/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Review actions for January checking statement' })).toBeInTheDocument();
  });

  it('uses complete assignment history and excludes nonmembers from period review', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], document_ids: [1, 2, 7] }, original[1]]);
    mocks.browseSeriesDocuments.mockImplementation(async (_seriesId: string, _page: number, options?: { documentIds?: number[] }) => {
      const rows = [
        { id: 1, title: 'January checking statement', created: '2026-01-31', tags: [] },
        { id: 2, title: 'February checking statement', created: '2026-02-28', tags: [] },
        { id: 7, title: 'Document #7', series_member_unavailable: true, tags: [] },
      ].filter((row) => options?.documentIds === undefined || options.documentIds.includes(row.id));
      return { results: rows, count: rows.length, next_page: null,
        series_membership: { total: 3, matching: rows.length, unavailable: 1, revision: 3 } };
    });
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ period_key: '2020-01', document_date: null, schedule_status: 'retired', is_primary: true, provenance: null, review_required: false }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: { period_key: '2026-01', document_date: null }, confirmed: [], candidates: [], pending: [{ occurrence_id: 'period-2026-02', period_key: '2026-02', document_date: null, schedule_status: 'confirmed' }] },
      { document_id: 4, is_member: false, legacy_period: null, confirmed: [], candidates: [], pending: [{ period_key: '2026-03', document_date: null, schedule_status: 'confirmed' }] },
    ]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const review = await openSeriesDocuments('review');
    await waitFor(() => expect(review).toHaveTextContent('February checking statement'));
    expect(review).toHaveTextContent('Legacy period hint: 2026-01; not confirmation.');
    expect(review).toHaveTextContent('Potential match: 2026-02 (schedule: Confirmed); not confirmed.');
    expect(within(review).getByRole('button', { name: 'Review proposal for February checking statement, document 2' })).toBeInTheDocument();
    expect(within(review).getByRole('button', { name: 'Preview February checking statement' }).querySelector('img')).toHaveAttribute('src', '/thumb/2');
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
    await openSeriesDocuments();
    expect(screen.getAllByRole('alert').some((alert) => alert.textContent?.includes('History offline'))).toBe(true);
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
    const review = await openSeriesDocuments('review');
    await waitFor(() => expect(review).toHaveTextContent('Confirmation for 2024-01 needs evidence review (schedule: Retired).'));
    expect(review).toHaveTextContent('This schedule is not active');
    expect(review).toHaveTextContent('January checking statement');
    expect(review).not.toHaveTextContent('February checking statement');
  });

  it('opens filtered Series documents from a queue deep link', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a?section=member-period-review']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const documentsTab = await screen.findByRole('tab', { name: 'Series documents' });
    await waitFor(() => expect(documentsTab).toHaveFocus());
    expect(documentsTab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('combobox', { name: 'Period review' })).toHaveValue('review');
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
    expect(await screen.findByText('No schedule configured; schedules are optional.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('group', { name: 'Members needing period review' })).toHaveClass('series-review-prompt--neutral'));
    fireEvent.click(screen.getByRole('tab', { name: 'Schedule & settings' }));
    expect(screen.getByRole('tabpanel', { name: 'Schedule & settings' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Series documents' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select January checking statement' }));
    expect(await screen.findAllByText(/Covered dates: Not analyzed/)).not.toHaveLength(0);
    fireEvent.click(screen.getByRole('button', { name: 'Manage selected' }));
    expect(screen.getByRole('button', { name: 'Split selected' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Manage selected' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    const link = screen.getByRole('link', { name: 'Review 0 members' });
    expect(fireEvent.click(link)).toBe(false);
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Series documents' })).toHaveFocus());
    expect(screen.getByRole('combobox', { name: 'Period review' })).toHaveValue('review');
    expect(screen.queryByRole('region', { name: 'Members needing period review' })).not.toBeInTheDocument();
  });

  it('compares selected series documents without changing membership or selection', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Series documents' }));
    const compare = await screen.findByRole('button', { name: 'Compare selected' });
    expect(compare).toBeDisabled();
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select January checking statement' }));
    expect(compare).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select February checking statement' }));
    fireEvent.click(compare);
    expect(screen.getByRole('dialog')).toHaveTextContent('Comparing 1 with 2');
    fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
    expect(screen.getByRole('checkbox', { name: 'Select January checking statement' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select February checking statement' })).toBeChecked();
    expect(mocks.addSeriesMembers).not.toHaveBeenCalled();
  });

  it('filters complete membership before pagination and preserves selection across filters and tabs', async () => {
    const original = await mocks.series();
    const memberIds = Array.from({ length: 26 }, (_, index) => index + 1);
    mocks.series.mockResolvedValue([{ ...original[0], document_ids: memberIds, membership_revision: 9 }, original[1]]);
    const documents = memberIds.slice(0, 25).map((id) => ({
      id, title: `Checking statement ${id}`, created: '2026-01-31', document_type: 'Statement', tags: [],
    }));
    mocks.documents.mockResolvedValue(documents);
    mocks.browseSeriesDocuments.mockImplementation(async (_seriesId: string, page: number, options: { pageSize: number; availability?: string }) => {
      const rows = options.availability === 'unavailable' ? [{ id: 26, series_member_unavailable: true }]
        : [...documents, { id: 26, series_member_unavailable: true }];
      const start = (page - 1) * options.pageSize;
      return {
        results: rows.slice(start, start + options.pageSize), count: rows.length,
        next_page: start + options.pageSize < rows.length ? page + 1 : null,
        series_membership: { total: 26, matching: rows.length, unavailable: 1, revision: 9 },
      };
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Series documents' }));
    expect(await screen.findByText('26 matching · 26 total')).toBeInTheDocument();
    expect(mocks.browseSeriesDocuments).toHaveBeenCalledTimes(1);
    expect(mocks.browseSeriesDocuments).toHaveBeenCalledWith('series-a', 1, expect.objectContaining({ pageSize: 25 }));
    expect(screen.getByRole('navigation', { name: 'Series document pages, top' })).toBeInTheDocument();
    expect(screen.getByRole('navigation', { name: 'Series document pages' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select this page' }));
    expect(screen.getByText('25 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next page, top' }));
    const unavailableRow = (await screen.findByText('Document #26 · unavailable')).closest('article');
    expect(unavailableRow).not.toBeNull();
    expect(within(unavailableRow!).getByText('Title status unknown')).toBeInTheDocument();
    fireEvent.change(screen.getByRole('combobox', { name: 'Availability' }), { target: { value: 'unavailable' } });
    expect(await screen.findByText('1 matching · 26 total')).toBeInTheDocument();
    expect(screen.getByText('25 selected · 25 on other pages or outside filters')).toBeInTheDocument();
    expect(screen.getByText('Unavailable', { selector: '.coverage-status' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    fireEvent.click(screen.getByRole('tab', { name: 'Series documents' }));
    expect(await screen.findByText(/25 selected/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Re-scan selected covered dates' }));
    await waitFor(() => expect(mocks.rescanSeriesCoveredDates).toHaveBeenCalledWith('series-a', expect.arrayContaining(memberIds.slice(0, 25))));
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
  });

  it('keeps compact migration and review status above every workspace tab', async () => {
    setNamingSchedule({ status: 'confirmed' }, true);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const migration = await screen.findByRole('region', { name: 'Migration review' });
    expect(migration.querySelector('details')).not.toHaveAttribute('open');
    expect(within(screen.getByRole('group', { name: 'Document titles' })).getByText('Review paused')).toBeInTheDocument();
    for (const name of ['Series documents', 'Add from', 'Schedule & settings', 'Timeline']) {
      fireEvent.click(screen.getByRole('tab', { name: name === 'Add from' ? /Add from/ : name }));
      const status = screen.getByRole('region', { name: 'Series review actions' });
      const tabs = screen.getByRole('tablist', { name: 'Series workspace' });
      expect(migration.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      expect(status.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
      expect(screen.queryByRole('region', { name: 'Members needing period review' })).not.toBeInTheDocument();
    }
    await act(async () => {});
  });

  it('routes period review to Documents and keeps review-required confirmations actionable', async () => {
    mocks.seriesAssignments.mockResolvedValue([
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ occurrence_id: 'period-1', period_key: '2026-01', schedule_status: 'confirmed', review_required: true }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
    ]);
    mocks.periods.mockResolvedValue([{ id: 'period-1', period_key: '2026-01', series_name: 'Monthly',
      due_start: '2026-01-01', due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] }]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('link', { name: 'Review 2 members' }));
    const tab = screen.getByRole('tab', { name: 'Series documents' });
    await waitFor(() => expect(tab).toHaveFocus());
    expect(tab).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('combobox', { name: 'Period review' })).toHaveValue('review');
    const documents = screen.getByRole('tabpanel', { name: 'Series documents' });
    expect(await within(documents).findByText('Confirmation for 2026-01 needs evidence review (schedule: Confirmed).')).toBeInTheDocument();
    expect(within(documents).getByRole('button', { name: 'Assign period for February checking statement, document 2' })).toBeInTheDocument();
    fireEvent.click(within(documents).getByRole('button', { name: 'Review proposal for January checking statement, document 1' }));
    expect(await screen.findByRole('dialog', { name: 'Match document to period' })).toBeInTheDocument();
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
    expect(screen.queryByRole('region', { name: 'Members needing period review' })).not.toBeInTheDocument();
  });

  it.each(['move', 'split'])('opens and previews %s from Documents without switching to Coverage', async (operation) => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const documents = await openSeriesDocuments();
    fireEvent.click(within(documents).getByRole('checkbox', { name: 'Select January checking statement' }));
    fireEvent.click(within(documents).getByRole('button', { name: 'Manage selected' }));
    fireEvent.click(screen.getByRole('button', { name: operation === 'move' ? 'Move selected' : 'Split selected' }));
    const form = screen.getByRole('region', { name: operation === 'move' ? 'Move selected documents' : 'Split selected documents' });
    await waitFor(() => expect(form).toHaveFocus());
    expect(screen.getByRole('tab', { name: 'Series documents' })).toHaveAttribute('aria-selected', 'true');
    if (operation === 'move') fireEvent.change(within(form).getByRole('combobox', { name: 'Target series' }), { target: { value: 'series-b' } });
    else fireEvent.change(within(form).getByRole('textbox', { name: 'New series name' }), { target: { value: 'New series' } });
    fireEvent.click(within(form).getByRole('button', { name: `Preview ${operation}` }));
    await waitFor(() => expect(mocks.previewSeriesCorrection).toHaveBeenCalledWith('series-a',
      operation === 'move' ? { operation, document_ids: [1], target_series_id: 'series-b' }
        : { operation, document_ids: [1], new_series_name: 'New series' }));
    expect(mocks.applySeriesCorrection).not.toHaveBeenCalled();
  });

  it('previews a whole-series merge without requiring document selection', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const documents = await openSeriesDocuments();
    expect(within(documents).getByRole('button', { name: 'Manage selected' })).toBeDisabled();
    fireEvent.click(within(documents).getByRole('button', { name: 'Merge entire series' }));
    const form = screen.getByRole('region', { name: 'Merge entire series' });
    fireEvent.change(within(form).getByRole('combobox', { name: 'Target series' }), { target: { value: 'series-b' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Preview merge of all members' }));
    await waitFor(() => expect(mocks.previewSeriesCorrection).toHaveBeenCalledWith('series-a',
      { operation: 'merge', document_ids: [1, 2], target_series_id: 'series-b' }));
    expect(mocks.applySeriesCorrection).not.toHaveBeenCalled();
    expect(screen.getByRole('tab', { name: 'Series documents' })).toHaveAttribute('aria-selected', 'true');
  });

  it('changes document layout without reloading metadata or clearing selection', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    const documents = await openSeriesDocuments();
    fireEvent.click(within(documents).getByRole('checkbox', { name: 'Select January checking statement' }));
    const requests = mocks.browseSeriesDocuments.mock.calls.length;
    await act(async () => { fireEvent.click(within(documents).getByRole('button', { name: 'Grid view' })); });
    expect(within(documents).getByRole('button', { name: 'Grid view' })).toHaveAttribute('aria-pressed', 'true');
    expect(within(documents).getByRole('checkbox', { name: 'Select January checking statement' })).toBeChecked();
    expect(mocks.browseSeriesDocuments).toHaveBeenCalledTimes(requests);
    await act(async () => { fireEvent.click(within(documents).getByRole('button', { name: 'List view' })); });
    expect(mocks.browseSeriesDocuments).toHaveBeenCalledTimes(requests);
  });

  it('requires a fresh preview after a stale deletion revision and never repeats the delete automatically', async () => {
    mocks.deleteSeries.mockRejectedValueOnce(new ApiError('Stale deletion preview', 409));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
      <Route path="/series" element={<div>Series list</div>} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Schedule & settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Review deletion' }));
    const dialog = await screen.findByRole('dialog', { name: 'Delete Checking?' });
    expect(await within(dialog).findByText(/All 2 stored member IDs are included/)).toBeInTheDocument();
    const deleteButton = within(dialog).getByRole('button', { name: 'Delete series' });
    expect(deleteButton).toBeDisabled();
    fireEvent.click(within(dialog).getByRole('checkbox', { name: /I reviewed all member IDs/ }));
    fireEvent.click(deleteButton);
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('Load a fresh preview');
    expect(mocks.deleteSeries).toHaveBeenCalledTimes(1);
    expect(mocks.deleteSeries).toHaveBeenCalledWith('series-a', 'rev-1');
    expect(screen.queryByText('Series list')).not.toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Load fresh preview' }));
    expect(await within(dialog).findByText(/All 2 stored member IDs are included/)).toBeInTheDocument();
    expect(mocks.seriesDeletionPreview).toHaveBeenCalledTimes(2);
    expect(mocks.deleteSeries).toHaveBeenCalledTimes(1);
  });

  it('removes the migration hold without changing membership or confirming periods', async () => {
    setNamingSchedule({ status: 'confirmed' }, true);
    const [series] = await mocks.series();
    mocks.completeSeriesMigrationReview.mockResolvedValue({ ...series, migration_review_required: false });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Mark migration review complete' }));
    expect(await screen.findByText(/The hold was removed; membership and period assignments were not changed/)).toBeInTheDocument();
    expect(mocks.completeSeriesMigrationReview).toHaveBeenCalledWith('series-a');
    expect(mocks.addSeriesMembers).not.toHaveBeenCalled();
    expect(mocks.confirmPeriod).not.toHaveBeenCalled();
  });

  it('distinguishes unavailable members from an outage and does not count unknown titles as clear', async () => {
    mocks.documents.mockResolvedValue([]);
    mocks.browseSeriesDocuments.mockResolvedValue({
      results: [{ id: 1, series_member_unavailable: true }, { id: 2, series_member_unavailable: true }],
      count: 2,
      next_page: null,
      series_metadata_unavailable: true,
      series_metadata_error: { code: 'paperless_unavailable', message: 'Paperless metadata is temporarily unavailable.', retryable: true },
      series_membership: { total: 2, matching: 2, unavailable: null, revision: 3 },
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Series documents' }));
    expect(await screen.findByText('Paperless metadata is temporarily unavailable.')).toBeInTheDocument();
    const heading = await screen.findByText('Document #1 · details unavailable');
    const row = heading.closest('article');
    expect(row).not.toBeNull();
    expect(within(row!).getByText('Availability unknown')).toBeInTheDocument();
    expect(within(row!).getByText('Title status unknown')).toBeInTheDocument();
    expect(within(row!).queryByText('Title clear')).not.toBeInTheDocument();
    mocks.browseSeriesDocuments.mockRejectedValue(new ApiError('Metadata unavailable for filtering', 502));
    fireEvent.change(screen.getByRole('combobox', { name: 'Title review' }), { target: { value: 'clear' } });
    expect(await screen.findByText('0 matching · 2 total')).toBeInTheDocument();
  });

  it('resets Add pagination when toggling assigned documents while preserving selection', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], document_ids: [] }, { ...original[1], document_ids: [28] }]);
    mocks.browseSeriesDocuments.mockResolvedValue({
      results: [], count: 0, next_page: null,
      series_membership: { total: 0, matching: 0, unavailable: 0, revision: 3 },
    });
    mocks.documents.mockResolvedValue(Array.from({ length: 28 }, (_, index) => ({
      id: index + 1, title: `Candidate ${index + 1}`, created: '2026-01-31', document_type: 'Statement', tags: [],
    })));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Add from correspondent' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Sort' }), { target: { value: 'id' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Candidate 26' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Hide documents assigned to other series/ }));
    expect(screen.getByText('Showing 1–25 of 28')).toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('checkbox', { name: 'Select Candidate 26' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Candidate 28' })).toBeEnabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Hide documents assigned to other series/ }));
    expect(screen.getByText('Showing 1–25 of 27')).toBeInTheDocument();
    expect(screen.getByText('1 selected')).toBeInTheDocument();
  });

  it('adds unassigned documents and moves assigned ones after reviewing the move', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([
      original[0],
      { ...original[1], kind: 'invoice' },
    ]);
    mocks.previewSeriesCorrection.mockImplementation(async (_id, correction) => ({
      correction, source: { id: 'series-b', name: 'Savings' }, target: { id: 'series-a', name: 'Checking' },
      source_members: [{ document_id: 3, period_key: null }], target_members: [], schedules: [],
      affected_matches: [], affected_schedule_matches: [], can_apply: true,
    }));
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Add from correspondent' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Hide documents assigned to other series/ }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Select Savings statement' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select March checking statement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add 1 and move 1 selected' }));

    await waitFor(() => expect(mocks.previewSeriesCorrection).toHaveBeenCalledWith('series-b',
      { operation: 'move', document_ids: [3], target_series_id: 'series-a' }));
    expect(mocks.addSeriesMembers).toHaveBeenCalledWith('series-a', [4]);
    expect(mocks.applySeriesCorrection).not.toHaveBeenCalled();
    const apply = await screen.findByRole('button', { name: 'Apply reviewed change' });
    await waitFor(() => expect(apply).toBeEnabled());
    fireEvent.click(apply);
    await waitFor(() => expect(mocks.applySeriesCorrection).toHaveBeenCalledWith('series-b', expect.anything()));
  });

  it('reconciles membership that advances between the Series and browse requests', async () => {
    const original = await mocks.series();
    mocks.browseSeriesDocuments.mockImplementation(async () => {
      mocks.series.mockResolvedValue([{ ...original[0], document_ids: [1, 2, 4], membership_revision: 4 }, original[1]]);
      return {
      results: [
        { id: 1, title: 'January checking statement', created: '2026-01-31', tags: [] },
        { id: 2, title: 'February checking statement', created: '2026-02-28', tags: [] },
        { id: 4, title: 'March checking statement', created: '2026-03-31', tags: [] },
      ],
      count: 3, next_page: null,
      series_membership: { total: 3, matching: 3, unavailable: 0, revision: 4 },
      };
    });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Series documents' }));
    expect(await screen.findByText('3 matching · 3 total')).toBeInTheDocument();
    expect(screen.getByText(/membership revision 4/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select March checking statement' }));
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    await waitFor(() => expect(mocks.seriesCoveredDateStatus).toHaveBeenCalledWith('series-a', expect.arrayContaining([1, 2, 4])));
  });

  it('does not replace newer Series membership with an older browse response', async () => {
    const original = await mocks.series();
    mocks.series.mockResolvedValue([{ ...original[0], document_ids: [1, 2, 4], membership_revision: 5 }, original[1]]);
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Series documents' }));
    expect(await screen.findByText(/Series documents could not be loaded: Series membership changed/)).toBeInTheDocument();
    expect(screen.getByText(/membership revision 5/)).toBeInTheDocument();
    expect(screen.getByText('3 matching · 3 total')).toBeInTheDocument();
  });

  it('ignores a browse response superseded by a newer saved Series', async () => {
    setNamingSchedule({ status: 'confirmed' }, true);
    const [original] = await mocks.series();
    mocks.completeSeriesMigrationReview.mockResolvedValue({
      ...original, document_ids: [1, 2, 4], membership_revision: 5, migration_review_required: false,
    });
    let finishOldBrowse!: (value: unknown) => void;
    mocks.browseSeriesDocuments.mockImplementationOnce(() => new Promise((resolve) => { finishOldBrowse = resolve; }))
      .mockResolvedValue({
        results: [
          { id: 1, title: 'January checking statement', tags: [] },
          { id: 2, title: 'February checking statement', tags: [] },
          { id: 4, title: 'March checking statement', tags: [] },
        ],
        count: 3, next_page: null,
        series_membership: { total: 3, matching: 3, unavailable: 0, revision: 5 },
      });
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Series documents' }));
    await waitFor(() => expect(mocks.browseSeriesDocuments).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('tab', { name: 'Timeline' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark migration review complete' }));
    await screen.findByText(/membership revision 5/);
    await act(async () => finishOldBrowse({
      results: [{ id: 1, title: 'Outdated title', tags: [] }],
      count: 1, next_page: null,
      series_membership: { total: 1, matching: 1, unavailable: 0, revision: 4 },
    }));
    fireEvent.click(screen.getByRole('tab', { name: 'Series documents' }));
    expect(await screen.findByText('3 matching · 3 total')).toBeInTheDocument();
    expect(screen.getByText('March checking statement')).toBeInTheDocument();
    expect(screen.queryByText('Outdated title')).not.toBeInTheDocument();
    expect(screen.getByText(/membership revision 5/)).toBeInTheDocument();
  });

  it('does not request another membership page after the Series view unmounts', async () => {
    let finishPage!: (value: unknown) => void;
    mocks.browseSeriesDocuments.mockImplementationOnce(() => new Promise((resolve) => { finishPage = resolve; }));
    const { unmount } = render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    fireEvent.click(await screen.findByRole('tab', { name: 'Series documents' }));
    await waitFor(() => expect(mocks.browseSeriesDocuments).toHaveBeenCalledTimes(1));
    const signal = mocks.browseSeriesDocuments.mock.calls[0][2].signal as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    await act(async () => finishPage({
      results: [{ id: 1, title: 'January checking statement', tags: [] }],
      count: 2, next_page: 2,
      series_membership: { total: 2, matching: 2, unavailable: 0, revision: 3 },
    }));
    expect(mocks.browseSeriesDocuments).toHaveBeenCalledTimes(1);
  });

  it('does not prefetch membership pages on Coverage without documents needing metadata', async () => {
    render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
      <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
    </Routes></MemoryRouter>);
    await screen.findByRole('heading', { name: 'Checking', level: 1 });
    await act(async () => {});
    expect(mocks.browseSeriesDocuments).not.toHaveBeenCalled();
  });

  it('keeps polling unchanged pending IDs until completion and refreshes their saved evidence', async () => {
    vi.useFakeTimers();
    try {
      let requests = 0;
      mocks.seriesCoveredDateStatus.mockImplementation(async (_id: string, ids: number[]) => ({
        items: ids.map((id) => ({ document_id: id, state: ++requests >= 7 ? 'complete' : 'pending', last_error: null })),
      }));
      mocks.get.mockResolvedValue({
        stale: false, status: 'conclusive',
        candidates: [{ start_date: '2026-01-01', end_date: '2026-01-31', source: 'structured' }],
      });
      render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
        <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
      </Routes></MemoryRouter>);
      await act(async () => {});
      fireEvent.click(screen.getByRole('tab', { name: 'Series documents' }));
      await act(async () => {});
      expect(mocks.seriesCoveredDateStatus).toHaveBeenCalledTimes(2);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(mocks.seriesCoveredDateStatus).toHaveBeenCalledTimes(3);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(mocks.seriesCoveredDateStatus).toHaveBeenCalledTimes(4);
      expect(screen.getAllByText('Covered dates: Dates found')).toHaveLength(2);
      const finishedCalls = mocks.seriesCoveredDateStatus.mock.calls.length;
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(mocks.seriesCoveredDateStatus).toHaveBeenCalledTimes(finishedCalls);
    } finally {
      vi.useRealTimers();
    }
  });

  it('debounces remote series searches instead of requesting every keystroke', async () => {
    vi.useFakeTimers();
    try {
      render(<MemoryRouter initialEntries={['/coverage/series/series-a']}><Routes>
        <Route path="/coverage/series/:seriesId" element={<DocumentSeriesDetail />} />
      </Routes></MemoryRouter>);
      await act(async () => {});
      fireEvent.click(screen.getByRole('tab', { name: 'Series documents' }));
      await act(async () => {});
      const search = screen.getByRole('searchbox', { name: 'Search series documents' });
      for (const value of ['stat', 'state', 'statement']) fireEvent.change(search, { target: { value } });
      await act(async () => { await vi.advanceTimersByTimeAsync(299); });
      expect(mocks.browseSeriesDocuments).toHaveBeenCalledTimes(1);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(mocks.browseSeriesDocuments).toHaveBeenCalledTimes(2);
      expect(mocks.browseSeriesDocuments).toHaveBeenLastCalledWith('series-a', 1, expect.objectContaining({ search: 'statement' }));
    } finally {
      vi.useRealTimers();
    }
  });
});
