import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import type {
  DocumentExpectation,
  DocumentSeries,
  DocumentSource,
  ExternalSignal,
} from '../lib/documentSources';
import DocumentSources from './DocumentSources';
import TyrionRelationships from './TyrionRelationships';

vi.mock('../lib/api', () => ({
  endpoints: {
    documents: {
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
      metadata: () => Promise.resolve({ paperless_url: null }),
    },
    documentSources: {
      list: vi.fn(),
      series: vi.fn(),
      externalSignals: vi.fn(),
      sync: vi.fn(),
      setDisposition: vi.fn(),
      setExternalSignalRelationship: vi.fn(),
      getSeriesAnalysis: vi.fn(),
      analyzeSeries: vi.fn(),
      dismissSeriesCandidate: vi.fn(),
      createSeries: vi.fn(),
      documents: vi.fn(),
      addSeriesMembers: vi.fn(),
      reopen: vi.fn(),
    },
    statements: {
      documentPreview: (id: string) => `/preview/${id}`,
      documentThumb: (id: string) => `/thumb/${id}`,
    },
  },
}));
vi.mock('../components/document-workspace/DocumentPreviewPane', () => ({
  default: ({ title, previewUrl }: { title: string; previewUrl: string }) => <iframe title={`Preview of ${title}`} src={previewUrl.split('#')[0]} />,
}));

const sourceOne: DocumentSource = {
  correspondent_id: 41,
  current_name: 'Harbor Bank',
  review_state: 'needs_review',
  disposition: null,
  lifecycle: 'active',
  reopen_reasons: ['repeatable_pattern_detected'],
  aliases: ['Harbor Financial'],
  icon: 'upload',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-10-18T00:00:00Z',
  last_evidence_at: '2026-10-18T00:00:00Z',
};

const sourceTwo: DocumentSource = {
  correspondent_id: 88,
  current_name: 'Pine Mutual',
  review_state: 'resolved',
  disposition: 'no_series_expected',
  lifecycle: 'active',
  reopen_reasons: [],
  aliases: [],
  notes: 'One-off policy notices.',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-10-17T00:00:00Z',
  last_reviewed_at: '2026-10-17T00:00:00Z',
};

const series: DocumentSeries[] = [{
  id: 'series-1',
  source_correspondent_id: 41,
  name: 'Checking ending 4821',
  kind: 'statement',
  discriminator: '4821',
  document_ids: [101, 102, 103],
  membership_revision: 2,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-10-18T00:00:00Z',
}];

const expectation: DocumentExpectation = {
  id: 'expectation-1',
  source_correspondent_id: 41,
  series_id: 'series-1',
  name: 'Checking statement',
  kind: 'statement',
  expectation_mode: 'recurring',
  status: 'confirmed',
  cadence: {
    frequency: 'monthly',
    expected_day: 28,
    availability_delay_days: 0,
    grace_period_days: 7,
  },
  importance: 'routine',
  monitoring_mode: 'presence',
  grace_period_days: 7,
  evidence: {
    source: 'user',
    reason_codes: ['user_confirmed_series'],
    sample_size: 3,
  },
};

const signal: ExternalSignal = {
  id: 'signal-1',
  kind: 'accountStatementCandidate',
  active: true,
  display_hint: 'Harbor Bank checking •••• 4821',
  confidence: 0.94,
  basis: ['institution_name_match', 'account_suffix_match'],
  source_as_of: '2026-10-18T00:00:00Z',
  account_name: 'Checking',
  institution_name: 'Harbor Bank',
  account_type: 'checking',
  account_last_four: '4821',
  relationship: null,
};

function mockLoadedData({
  sources = [sourceOne, sourceTwo],
  sourceSeries = series,
  expectations = [expectation],
  signals = [signal],
}: {
  sources?: DocumentSource[];
  sourceSeries?: DocumentSeries[];
  expectations?: DocumentExpectation[];
  signals?: ExternalSignal[];
} = {}) {
  vi.mocked(endpoints.documentSources.list).mockResolvedValue(sources);
  vi.mocked(endpoints.documentSources.series).mockResolvedValue(sourceSeries.map((item) => ({
    ...item, schedule: expectations.find((policy) => policy.series_id === item.id) ?? item.schedule,
  })));
  vi.mocked(endpoints.documentSources.externalSignals).mockResolvedValue(signals);
}

function renderPage(path = '/sources') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/sources" element={<DocumentSources />} />
        <Route path="/sources/:correspondentId" element={<DocumentSources />} />
        <Route path="/tyrion-relationships" element={<DocumentSources initialMode="signals" />} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(endpoints.documentSources.getSeriesAnalysis).mockResolvedValue(null);
  vi.mocked(endpoints.documentSources.documents).mockResolvedValue([
    { id: 101, title: 'January checking statement', created: '2026-01-31', document_type: 'Statement', tags: ['Credit Card'] },
    { id: 102, title: 'February checking statement', created: '2026-02-28', document_type: 'Statement', tags: ['Credit Card'] },
    { id: 103, title: 'March checking statement', created: '2026-03-31', document_type: 'Statement', tags: ['Credit Card'] },
  ]);
});

describe('Tyrion relationships', () => {
  it('reviews an unassociated signal and explicitly links it to a correspondent', async () => {
    mockLoadedData();
    vi.mocked(endpoints.documentSources.setExternalSignalRelationship).mockResolvedValue({
      signal_id: signal.id, source_correspondent_id: 41, series_ids: [],
      resolution: 'linked', safe_label: signal.display_hint, revisit_date: null, updated_at: '2026-10-18T00:00:00Z',
    });
    render(<MemoryRouter><TyrionRelationships /></MemoryRouter>);
    const sourceInput = await screen.findByRole('combobox', { name: 'Document source' });
    expect(sourceInput).toHaveValue('');
    fireEvent.focus(sourceInput);
    fireEvent.click(screen.getByRole('option', { name: /Harbor Bank/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save relationship review' }));
    await waitFor(() => expect(endpoints.documentSources.setExternalSignalRelationship).toHaveBeenCalledWith(
      signal.id, expect.objectContaining({ source_correspondent_id: 41, resolution: 'linked', series_ids: [] }),
    ));
    expect(vi.mocked(endpoints.documentSources.setExternalSignalRelationship).mock.calls[0][1]).not.toHaveProperty('expectation_ids');
    expect(await screen.findByText(/Relationship review saved/)).toBeInTheDocument();
    expect(screen.getByText(/No signals match this view/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show relationships'), { target: { value: 'all' } });
    expect(screen.getByRole('heading', { name: signal.display_hint })).toBeInTheDocument();
  });

  it('reports load failures and retries', async () => {
    mockLoadedData();
    vi.mocked(endpoints.documentSources.externalSignals).mockRejectedValueOnce(new Error('Offline'));
    render(<MemoryRouter><TyrionRelationships /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('combobox', { name: 'Document source' })).toBeInTheDocument();
  });

  it('reviews existing series links without changing schedules and retains a draft across decisions', async () => {
    mockLoadedData();
    vi.mocked(endpoints.documentSources.setExternalSignalRelationship).mockResolvedValueOnce({
      signal_id: signal.id, source_correspondent_id: 41, series_ids: ['series-1'],
      resolution: 'linked', safe_label: signal.display_hint, revisit_date: null, updated_at: '2026-10-18T00:00:00Z',
    });
    render(<MemoryRouter><TyrionRelationships /></MemoryRouter>);
    fireEvent.focus(await screen.findByRole('combobox', { name: 'Document source' }));
    fireEvent.click(screen.getByRole('option', { name: /Harbor Bank/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Checking ending 4821/ }));
    fireEvent.click(screen.getByRole('button', { name: /No document relationship/ }));
    fireEvent.click(screen.getByRole('button', { name: /Link document relationship/ }));
    expect(screen.getByRole('checkbox', { name: /Checking ending 4821/ })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Save relationship review' }));
    await waitFor(() => expect(endpoints.documentSources.setExternalSignalRelationship).toHaveBeenCalledWith(
      signal.id, expect.objectContaining({ source_correspondent_id: 41, series_ids: ['series-1'], resolution: 'linked' }),
    ));
    expect(vi.mocked(endpoints.documentSources.setExternalSignalRelationship).mock.calls[0][1]).not.toHaveProperty('expectation_ids');
    expect(endpoints.documentSources.createSeries).not.toHaveBeenCalled();
  });

  it('filters reviewed and inactive signals and searches their labels', async () => {
    mockLoadedData({ signals: [
      signal,
      { ...signal, id: 'linked', display_hint: 'Pine account', account_name: 'Pine account', active: false, relationship: {
        signal_id: 'linked', source_correspondent_id: 88, series_ids: [],
        resolution: 'linked', updated_at: '2026-10-18T00:00:00Z',
      } },
    ] });
    render(<MemoryRouter><TyrionRelationships /></MemoryRouter>);
    await screen.findByRole('heading', { name: signal.display_hint });
    expect(screen.queryByRole('button', { name: /Pine account/ })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show relationships'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Search signals'), { target: { value: 'Pine' } });
    expect(screen.getByRole('button', { name: /Pine account.*Inactive evidence/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save relationship review' })).toBeDisabled();
  });
});

describe('Document Sources', () => {
  it('shows each series with its own schedule status', async () => {
    mockLoadedData({
      sourceSeries: [...series, { ...series[0], id: 'series-2', name: 'Savings' }],
      expectations: [expectation, { ...expectation, id: 'expectation-2', series_id: 'series-2', name: 'Annual statement', status: 'suggested' }],
    });
    renderPage('/sources/41');
    const settingsLinks = await screen.findAllByRole('link', { name: 'Series settings' });
    expect(settingsLinks.map((link) => link.getAttribute('href'))).toEqual([
      '/coverage/series/series-1/settings',
      '/coverage/series/series-2/settings',
    ]);
    expect(screen.getByText('Confirmed schedule')).toBeInTheDocument();
    expect(screen.getByText('Suggested schedule')).toBeInTheDocument();
  });

  it('keeps the queue visible while source data loads and shows useful evidence afterward', async () => {
    let resolveSources!: (value: DocumentSource[]) => void;
    vi.mocked(endpoints.documentSources.list).mockReturnValue(new Promise((resolve) => { resolveSources = resolve; }));
    vi.mocked(endpoints.documentSources.series).mockResolvedValue(series);
    vi.mocked(endpoints.documentSources.externalSignals).mockResolvedValue([signal]);

    renderPage();
    expect(screen.getByRole('status')).toHaveTextContent('Loading source evidence');
    expect(screen.getByRole('heading', { name: 'Document Sources' })).toBeInTheDocument();

    resolveSources([sourceOne, sourceTwo]);
    expect(await screen.findByRole('heading', { name: 'Harbor Bank' })).toBeInTheDocument();
    expect(screen.getByText('Documents and schedule settings belong to this series.')).toBeInTheDocument();
    expect(await screen.findAllByRole('button', { name: /view document: .* checking statement/i })).toHaveLength(3);
  });

  it('switches between review, external signal, and complete directory modes', async () => {
    mockLoadedData();
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bank' });

    fireEvent.click(screen.getByRole('button', { name: /Tyrion/ }));
    expect(await screen.findByRole('heading', { name: 'Harbor Bank checking •••• 4821' })).toBeInTheDocument();
    expect(screen.getByText(/does not create or change a series schedule or monitoring policy/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /all correspondents/i }));
    fireEvent.click(screen.getByRole('button', { name: /pine mutual/i }));
    expect(await screen.findByRole('heading', { name: 'Pine Mutual' })).toBeInTheDocument();
    expect(screen.getByText(/No Series Expected was recorded/i)).toBeInTheDocument();
  });

  it('filters the directory by disposition from the compact filter popover', async () => {
    mockLoadedData();
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    fireEvent.click(screen.getByRole('button', { name: /all correspondents/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Filter document sources' }));
    fireEvent.change(screen.getByLabelText('Disposition'), { target: { value: 'no_series_expected' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply filters' }));

    expect(screen.queryByRole('button', { name: /harbor bank/i })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /pine mutual/i })).toBeInTheDocument();
  });

  it('saves a durable source disposition without creating expectation policy', async () => {
    mockLoadedData({ expectations: [] });
    vi.mocked(endpoints.documentSources.setDisposition).mockResolvedValue({
      ...sourceOne,
      review_state: 'resolved',
      disposition: 'no_series_expected',
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bank' });

    expect(screen.getByRole('radio', { name: /Waiting for more history/i })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Review note'), { target: { value: 'Need another quarter of evidence.' } });
    fireEvent.click(screen.getByRole('button', { name: /save disposition/i }));

    await waitFor(() => expect(endpoints.documentSources.setDisposition).toHaveBeenCalledWith(41, {
      disposition: 'no_series_expected',
      waiting_revisit_date: null,
      aliases: ['Harbor Financial'],
      notes: 'Need another quarter of evidence.',
    }));
  });

  it('analyzes source history, confirms a reviewed series, and exposes series setup', async () => {
    mockLoadedData({ sourceSeries: [], expectations: [] });
    vi.mocked(endpoints.documentSources.analyzeSeries).mockResolvedValue({
      correspondent_id: 41,
      correspondent_name: 'Harbor Bank',
      analyzed_at: '2026-10-19T00:00:00Z',
      observed_summary: { document_count: 3, candidate_series_count: 1 },
      low_evidence_document_count: 0,
      documents: [
        { id: 101, title: 'January checking statement', created: '2026-01-31', document_type: 'Statement', tags: [] },
        { id: 102, title: 'February checking statement', created: '2026-02-28', document_type: 'Statement', tags: [] },
        { id: 103, title: 'March checking statement', created: '2026-03-31', document_type: 'Statement', tags: [] },
      ],
      suggestions: [{
        suggestion_key: 'checking',
        kind: 'statement',
        series_discriminator: 'checking_4821',
        statement_series_id: null,
        expectation_mode: 'recurring',
        document_ids: [101, 102, 103],
        sample_document_ids: [101, 102, 103],
        evidence: { confidence: 0.92, reason_codes: ['monthly_cadence'], sample_size: 3 },
      }],
    });
    vi.mocked(endpoints.documentSources.createSeries).mockResolvedValue(series[0]);
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bank' });

    expect(screen.getByRole('button', { name: /create series/i })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /analyze history/i }));
    expect(await screen.findByText(/1 candidate series found/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /inspect documents/i }));
    fireEvent.click(screen.getByRole('button', { name: /view document: january checking statement/i }));
    expect(screen.getByTitle('Preview of January checking statement')).toHaveAttribute('src', '/preview/101');
    fireEvent.click(screen.getByRole('button', { name: 'Close document preview' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /january checking statement/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm 2 selected/i }));

    await waitFor(() => expect(endpoints.documentSources.createSeries).toHaveBeenCalledWith({
      source_correspondent_id: 41,
      name: 'Checking 4821',
      kind: 'statement',
      discriminator: 'checking_4821',
      document_ids: [102, 103],
    }));
    expect(screen.getByRole('button', { name: /create series/i })).toBeEnabled();
  });

  it('restores persisted analysis when the source workspace is revisited', async () => {
    mockLoadedData({ sourceSeries: [], expectations: [] });
    vi.mocked(endpoints.documentSources.getSeriesAnalysis).mockResolvedValue({
      correspondent_id: 41,
      correspondent_name: 'Harbor Bank',
      analyzed_at: '2026-10-19T00:00:00Z',
      observed_summary: { document_count: 3, candidate_series_count: 1 },
      low_evidence_document_count: 0,
      documents: [
        { id: 101, title: 'January checking statement', created: '2026-01-31', document_type: 'Statement', tags: [] },
        { id: 102, title: 'February checking statement', created: '2026-02-28', document_type: 'Statement', tags: [] },
      ],
      suggestions: [{
        suggestion_key: 'checking',
        kind: 'statement',
        series_discriminator: 'checking_4821',
        statement_series_id: null,
        expectation_mode: 'recurring',
        document_ids: [101, 102],
        sample_document_ids: [101, 102],
        evidence: { confidence: 0.92, reason_codes: ['monthly_cadence'], sample_size: 2 },
      }],
    });

    renderPage('/sources/41');

    expect(await screen.findByText(/1 candidate series found/i)).toBeInTheDocument();
    expect(endpoints.documentSources.analyzeSeries).not.toHaveBeenCalled();
  });

  it('combines detected groups, excludes outliers, and saves one durable series', async () => {
      mockLoadedData({ sourceSeries: [], expectations: [] });
      vi.mocked(endpoints.documentSources.getSeriesAnalysis).mockResolvedValue({
        correspondent_id: 41, correspondent_name: 'Harbor Bank', analyzed_at: '2026-10-19',
        observed_summary: { document_count: 3, candidate_series_count: 2 },
        low_evidence_document_count: 0,
        documents: [
          { id: 201, title: 'Old card statement', created: '2026-01-01', tags: [] },
          { id: 202, title: 'New card statement', created: '2026-02-01', tags: [] },
          { id: 203, title: 'Annual summary', created: '2026-03-01', tags: [] },
        ],
        suggestions: [
          { suggestion_key: 'same-legacy-key', kind: 'statement', series_discriminator: 'Old card', expectation_mode: 'unknown',
            document_ids: [201], sample_document_ids: [201], evidence: { reason_codes: [], sample_size: 1 } },
          { suggestion_key: 'same-legacy-key', kind: 'statement', series_discriminator: 'New card', expectation_mode: 'unknown',
            document_ids: [202, 203], sample_document_ids: [202], evidence: { reason_codes: [], sample_size: 2 } },
        ],
      });
      vi.mocked(endpoints.documentSources.createSeries).mockResolvedValue({
        ...series[0], name: 'Card history', document_ids: [201, 202],
      });
      renderPage('/sources/41');
      await waitFor(() => expect(screen.getAllByRole('checkbox', { name: 'Include in combined review' })).toHaveLength(2));
      const groups = screen.getAllByRole('checkbox', { name: 'Include in combined review' });
      fireEvent.click(groups[0]);
      fireEvent.click(groups[1]);
      fireEvent.change(screen.getAllByLabelText('Series name')[0], { target: { value: 'Card history' } });
      fireEvent.click(screen.getByRole('checkbox', { name: 'Select Annual summary' }));
      const combined = screen.getByText('Harbor Bank Statement Series').closest('article')!;
      fireEvent.click(within(combined).getByRole('button', { name: 'Confirm 2 selected' }));
      await waitFor(() => expect(endpoints.documentSources.createSeries).toHaveBeenCalledWith({
        source_correspondent_id: 41, name: 'Card History', kind: 'statement',
        discriminator: 'Card history', document_ids: [201, 202],
      }));
      expect(await screen.findByText('1 candidate series found')).toBeInTheDocument();
    });

  it('adds a detected group to an existing series without replacing its members', async () => {
      mockLoadedData();
      vi.mocked(endpoints.documentSources.getSeriesAnalysis).mockResolvedValue({
        correspondent_id: 41, correspondent_name: 'Harbor Bank', analyzed_at: '2026-10-19',
        observed_summary: { document_count: 2, candidate_series_count: 1 }, low_evidence_document_count: 0,
        documents: [
          { id: 201, title: 'April statement', created: '2026-04-01', tags: [] },
          { id: 202, title: 'May statement', created: '2026-05-01', tags: [] },
        ],
        suggestions: [{
          suggestion_key: 'new', kind: 'statement', series_discriminator: 'New label', expectation_mode: 'unknown',
          document_ids: [201, 202], sample_document_ids: [201], evidence: { confidence: .25, reason_codes: [], sample_size: 2 },
        }],
      });
      vi.mocked(endpoints.documentSources.addSeriesMembers).mockResolvedValue({
        ...series[0], document_ids: [101, 102, 103, 201, 202],
      });
      renderPage('/sources/41');
      fireEvent.change(await screen.findByLabelText('Destination series'), { target: { value: 'series-1' } });
      expect(await screen.findAllByText('January checking statement')).not.toHaveLength(0);
      expect(screen.getByText(/25% cadence confidence/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Add 2 selected' }));
      await waitFor(() => expect(endpoints.documentSources.addSeriesMembers).toHaveBeenCalledWith('series-1', [201, 202]));
      expect(await screen.findByRole('link', { name: 'Review titles in this series' }))
        .toHaveAttribute('href', '/coverage/series/series-1');
      expect(endpoints.documentSources.createSeries).not.toHaveBeenCalled();
      expect(await screen.findByText('0 candidate series found')).toBeInTheDocument();
    });

  it('offers series setup and targeted history analysis for each linked Tyrion account', async () => {
    mockLoadedData({
      sourceSeries: [],
      expectations: [],
      signals: [{
        ...signal,
        relationship: {
          signal_id: signal.id,
          source_correspondent_id: 41,
          series_ids: [],
          resolution: 'linked',
          safe_label: signal.display_hint,
          revisit_date: null,
          updated_at: '2026-10-18T00:00:00Z',
        },
      }],
    });
    vi.mocked(endpoints.documentSources.analyzeSeries).mockResolvedValue({
      correspondent_id: 41,
      correspondent_name: 'Harbor Bank',
      analyzed_at: '2026-10-19T00:00:00Z',
      signal_id: signal.id,
      signal_label: signal.display_hint,
      observed_summary: { document_count: 0, candidate_series_count: 0 },
      low_evidence_document_count: 0,
      documents: [],
      suggestions: [],
    });
    renderPage('/sources/41');
    await screen.findByRole('heading', { name: 'Harbor Bank' });

    expect(screen.getByRole('button', { name: /set up series/i })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: /find historical docs/i }));

    await waitFor(() => expect(endpoints.documentSources.analyzeSeries).toHaveBeenCalledWith(41, signal.id));
    expect(await screen.findByText(/Analyzed 0 Paperless documents for Harbor Bank checking/)).toBeInTheDocument();
  });

  it('does not show an independent schedule when no series exists', async () => {
    mockLoadedData({
      sourceSeries: [],
      expectations: [{
        ...expectation,
        id: 'source-expectation',
        series_id: null,
        name: 'Annual account tax form',
        kind: 'tax_document',
      }],
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bank' });

    expect(screen.queryByText('Annual account tax form')).not.toBeInTheDocument();
  });

  it('dismisses a candidate series and keeps it out of the current analysis', async () => {
    mockLoadedData({ sourceSeries: [], expectations: [] });
    vi.mocked(endpoints.documentSources.analyzeSeries).mockResolvedValue({
      correspondent_id: 41,
      correspondent_name: 'Harbor Bank',
      analyzed_at: '2026-10-19T00:00:00Z',
      observed_summary: { document_count: 3, candidate_series_count: 1 },
      low_evidence_document_count: 0,
      documents: [
        { id: 101, title: 'January checking statement', created: '2026-01-31', document_type: 'Statement', tags: [] },
        { id: 102, title: 'February checking statement', created: '2026-02-28', document_type: 'Statement', tags: [] },
        { id: 103, title: 'March checking statement', created: '2026-03-31', document_type: 'Statement', tags: [] },
      ],
      suggestions: [{
        suggestion_key: 'checking',
        kind: 'statement',
        series_discriminator: 'checking_4821',
        statement_series_id: null,
        expectation_mode: 'recurring',
        document_ids: [101, 102, 103],
        sample_document_ids: [101, 102, 103],
        evidence: { confidence: 0.92, reason_codes: ['monthly_cadence'], sample_size: 3 },
      }],
    });
    vi.mocked(endpoints.documentSources.dismissSeriesCandidate).mockResolvedValue(undefined);
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    fireEvent.click(screen.getByRole('button', { name: /analyze history/i }));
    await screen.findByText(/1 candidate series found/i);
    fireEvent.click(screen.getByRole('button', { name: /^Not a series/i }));

    await waitFor(() => expect(endpoints.documentSources.dismissSeriesCandidate).toHaveBeenCalledWith(41, [101, 102, 103]));
    expect(screen.queryByRole('button', { name: /confirm 3 selected/i })).not.toBeInTheDocument();
  });

  it('manually reopens a resolved source for review', async () => {
    mockLoadedData();
    vi.mocked(endpoints.documentSources.reopen).mockResolvedValue({
      ...sourceTwo,
      review_state: 'needs_review',
      disposition: null,
      reopen_reasons: ['manual'],
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    fireEvent.click(screen.getByRole('button', { name: /all correspondents/i }));
    fireEvent.click(screen.getByRole('button', { name: /pine mutual/i }));
    fireEvent.click(await screen.findByRole('button', { name: /reopen review/i }));

    await waitFor(() => expect(endpoints.documentSources.reopen).toHaveBeenCalledWith(88, {
      reason: 'manual',
      detail: 'Operator reopened source review.',
    }));
  });

  it('saves a source-only relationship without inferring the source or creating policy', async () => {
    mockLoadedData({ expectations: [] });
    vi.mocked(endpoints.documentSources.setExternalSignalRelationship).mockResolvedValue({
      signal_id: 'signal-1',
      source_correspondent_id: 41,
      series_ids: [],
      resolution: 'linked',
      safe_label: signal.display_hint,
      revisit_date: null,
      updated_at: '2026-10-18T00:00:00Z',
    });
    renderPage('/tyrion-relationships');
    await screen.findByRole('heading', { name: signal.display_hint });

    const sourceInput = screen.getByRole('combobox', { name: 'Document source' });
    expect(sourceInput).toHaveValue('');
    expect(screen.getByText(/institution-name text match · verify before linking/i)).toBeInTheDocument();
    expect(screen.getByText(/ending 4821 · evidence only/i)).toBeInTheDocument();
    fireEvent.focus(sourceInput);
    fireEvent.click(screen.getByRole('option', { name: /Harbor Bank/ }));
    expect(screen.getByText(/does not create or change a series schedule or monitoring policy/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /save relationship review/i }));

    await waitFor(() => expect(endpoints.documentSources.setExternalSignalRelationship).toHaveBeenCalledWith('signal-1', {
      source_correspondent_id: 41,
      series_ids: [],
      resolution: 'linked',
      safe_label: signal.display_hint,
      revisit_date: null,
    }));
    expect(endpoints.documentSources).not.toHaveProperty('createExpectation.mock');
  });

  it('allows multiple series links and previews removals before saving', async () => {
    const secondSeries: DocumentSeries = {
      ...series[0],
      id: 'series-2',
      name: 'Savings statements',
      discriminator: null,
      document_ids: [201],
    };
    mockLoadedData({
      sourceSeries: [series[0], secondSeries],
      signals: [{
        ...signal,
        relationship: {
          signal_id: signal.id,
          source_correspondent_id: 41,
          series_ids: ['series-1'],
          resolution: 'linked',
          updated_at: '2026-10-18T00:00:00Z',
        },
      }],
    });
    vi.mocked(endpoints.documentSources.setExternalSignalRelationship).mockResolvedValue({
      signal_id: signal.id,
      source_correspondent_id: 41,
      series_ids: ['series-1', 'series-2'],
      resolution: 'linked',
      safe_label: signal.display_hint,
      revisit_date: null,
      updated_at: '2026-10-18T00:00:00Z',
    });
    renderPage('/tyrion-relationships');
    await screen.findByRole('heading', { name: signal.display_hint });

    const secondSeriesCheckbox = screen.getByRole('checkbox', { name: /Savings statements/ });
    fireEvent.click(secondSeriesCheckbox);
    expect(secondSeriesCheckbox).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /save relationship review/i }));
    await waitFor(() => expect(endpoints.documentSources.setExternalSignalRelationship).toHaveBeenCalledWith(signal.id, {
      source_correspondent_id: 41,
      series_ids: ['series-1', 'series-2'],
      resolution: 'linked',
      safe_label: signal.display_hint,
      revisit_date: null,
    }));
    expect(await screen.findByText('Relationship review saved. No series or schedule was created or enabled.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /no document relationship/i }));
    expect(screen.getByText(/Remove series link: Checking ending 4821/)).toBeInTheDocument();
  });

  it('filters active reconciliation items separately from resolved relationship history', async () => {
    mockLoadedData({
      signals: [
        signal,
        {
          ...signal,
          id: 'linked-signal',
          display_hint: 'Linked account',
          relationship: {
            signal_id: 'linked-signal',
            source_correspondent_id: 41,
            series_ids: [],
            resolution: 'linked',
            updated_at: '2026-10-18T00:00:00Z',
          },
        },
        {
          ...signal,
          id: 'unrelated-signal',
          display_hint: 'No document relationship account',
          relationship: {
            signal_id: 'unrelated-signal',
            source_correspondent_id: null,
            series_ids: [],
            resolution: 'not_expected',
            updated_at: '2026-10-18T00:00:00Z',
          },
        },
      ],
    });
    renderPage('/tyrion-relationships');
    await screen.findByRole('heading', { name: signal.display_hint });
    expect(screen.queryByRole('button', { name: /Linked account/ })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Show relationships'), { target: { value: 'all' } });
    expect(screen.getByRole('button', { name: /Linked account/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /No document relationship account/ })).toBeInTheDocument();
    expect(endpoints.documentSources.externalSignals).toHaveBeenCalledWith(false);
  });

  it('does not infer a correspondent from account-name or account-suffix text', async () => {
    mockLoadedData({
      signals: [{
        ...signal,
        display_hint: 'Harbor Bank • ending 4821',
        account_name: 'Harbor Bank',
        institution_name: null,
      }],
    });
    renderPage('/tyrion-relationships');
    await screen.findByRole('heading', { name: 'Harbor Bank • ending 4821' });
    expect(screen.queryByText(/Possible correspondent:/)).not.toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Document source' })).toHaveValue('');
  });

  it('filters Paperless correspondents as the operator types and selects an option', async () => {
    mockLoadedData();
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    fireEvent.click(screen.getByRole('button', { name: /Tyrion/ }));
    await screen.findByRole('heading', { name: signal.display_hint });

    const input = screen.getByRole('combobox', { name: 'Document source' });
    fireEvent.change(input, { target: { value: 'Pine' } });
    const pineOption = screen.getByRole('option', { name: /Pine Mutual/ });
    expect(pineOption).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: /Harbor Bank/ })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'Harbor' } });
    const harborOption = screen.getByRole('option', { name: /Harbor Bank/ });
    expect(harborOption.querySelector('.correspondent-icon img')).toHaveAttribute(
      'src', '/api/sources/41/custom-icon?revision=2026-10-18T00%3A00%3A00Z',
    );

    fireEvent.click(harborOption);
    expect(input).toHaveValue('Harbor Bank');
  });

  it('shows an institution-name suggestion without preselecting a correspondent', async () => {
    mockLoadedData({
      sources: [{ ...sourceOne, current_name: 'Harbor Bnk', aliases: [] }, sourceTwo],
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Harbor Bnk' });
    fireEvent.click(screen.getByRole('button', { name: /Tyrion/ }));
    await screen.findByRole('heading', { name: signal.display_hint });

    expect(screen.getByRole('combobox', { name: 'Document source' })).toHaveValue('');
    expect(screen.getByText(/Closest institution-name text match · verify before linking/)).toBeInTheDocument();
  });

  it('shows explicit empty and error states', async () => {
    mockLoadedData({ sources: [], sourceSeries: [], expectations: [], signals: [] });
    const { unmount } = renderPage();
    expect(await screen.findByRole('heading', { name: 'Nothing is selected' })).toBeInTheDocument();
    unmount();

    vi.mocked(endpoints.documentSources.list).mockRejectedValue(new Error('Paperless source sync is unavailable.'));
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([]);
    vi.mocked(endpoints.documentSources.externalSignals).mockResolvedValue([]);
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Document Sources could not load' })).toBeInTheDocument();
    expect(screen.getByText('Paperless source sync is unavailable.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeEnabled();
  });
});
