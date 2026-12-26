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
    mocks.periods.mockReset().mockResolvedValue([]);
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
