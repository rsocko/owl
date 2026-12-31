import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SeriesList from './SeriesList';

const mocks = vi.hoisted(() => ({ list: vi.fn(), series: vi.fn(), assignments: vi.fn(), expectations: vi.fn(), coverage: vi.fn(), obligations: vi.fn(), documents: vi.fn(), acquisition: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: {
  documentSources: { list: mocks.list, series: mocks.series, allSeriesAssignments: mocks.assignments, expectations: mocks.expectations, documentDates: mocks.documents, acquisitionSources: mocks.acquisition },
  documentViews: { browseObligations: mocks.obligations },
  coverage: { list: mocks.coverage },
} }));

describe('SeriesList', () => {
  beforeEach(() => {
    mocks.documents.mockReset().mockResolvedValue([{ id: 1, created: '2021-05-01', title: 'Statement', tags: [] }]);
    mocks.acquisition.mockReset().mockResolvedValue([{ id: 'portal', channel: 'portal_manual', delivery_mode: 'pull' }]);
    mocks.obligations.mockReset().mockResolvedValue({ obligations: {} });
    mocks.assignments.mockReset().mockResolvedValue([
      { series_id: 's1', assignments: [{ document_id: 1, is_member: true, legacy_period: null, confirmed: [{ occurrence_id: null, review_required: false }], candidates: [], pending: [] }] },
      { series_id: 's2', assignments: [] },
    ]);
    mocks.list.mockResolvedValue([{ correspondent_id: 1, current_name: 'Harbor Bank', lifecycle: 'active', disposition: 'expectations_configured', aliases: [], icon: 'upload', updated_at: 'rev/1' }]);
    mocks.series.mockResolvedValue([
      { id: 's1', source_correspondent_id: 1, name: 'Checking', kind: 'statement', document_ids: [1], schedule: { status: 'confirmed', expectation_mode: 'recurring', monitoring_mode: 'presence', cadence: { frequency: 'monthly' } } },
      { id: 's2', source_correspondent_id: 1, name: 'Irregular records', kind: 'record', document_ids: [], schedule: null },
    ]);
    mocks.expectations.mockResolvedValue([
      { id: 'p1', source_correspondent_id: 1, series_id: 's1', name: 'Monthly', kind: 'statement', status: 'confirmed', expectation_mode: 'recurring', monitoring_mode: 'presence', cadence: 'monthly' },
      { id: 'p2', source_correspondent_id: 1, series_id: null, name: 'Standalone', kind: 'record', status: 'confirmed' },
    ]);
    mocks.coverage.mockResolvedValue([{ id: 'o1', series_id: 's1', state: 'missing' }]);
  });

  it('shows an accessible skeleton until the series are ready', async () => {
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    const loading = screen.getByRole('status', { name: 'Loading series and coverage…' });
    expect(loading.querySelectorAll('.skeleton-line').length).toBeGreaterThan(0);
    expect(screen.queryByText('Loading member assignment history…')).not.toBeInTheDocument();
    expect(await screen.findByRole('link', { name: 'Checking' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading series and coverage…' })).not.toBeInTheDocument();
  });

  it('loads inventory details before coverage and does not refetch them when coverage arrives', async () => {
    let resolveCoverage!: (value: Array<{ id: string; series_id: string; state: string }>) => void;
    mocks.coverage.mockReturnValueOnce(new Promise((resolve) => { resolveCoverage = resolve; }));
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    const article = (await screen.findByRole('link', { name: 'Checking' })).closest('article')!;
    await waitFor(() => expect(article).toHaveTextContent('Document dates: May 2021'));
    expect(article).toHaveTextContent('Loading coverage');
    expect(mocks.obligations).toHaveBeenCalledTimes(1);
    expect(mocks.documents).toHaveBeenCalledTimes(1);
    await act(async () => { resolveCoverage([{ id: 'o1', series_id: 's1', state: 'missing' }]); });
    await waitFor(() => expect(article).toHaveTextContent('1 missing'));
    expect(mocks.obligations).toHaveBeenCalledTimes(1);
    expect(mocks.documents).toHaveBeenCalledTimes(1);
    expect(article).not.toHaveTextContent('Loading coverage');
  });

  it('includes unscheduled series without treating them as attention', async () => {
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Checking' })).toHaveAttribute('href', '/coverage/series/s1');
    const checkingArticle = screen.getByRole('link', { name: 'Checking' }).closest('article');
    expect(checkingArticle?.querySelector('.correspondents-icon-line')).toBeInTheDocument();
    expect(checkingArticle?.querySelector('.series-list-heading .correspondent-icon img')).toHaveAttribute(
      'src', '/api/sources/1/custom-icon?revision=rev%2F1',
    );
    expect(screen.getByRole('link', { name: 'Irregular records' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'attention' } });
    expect(screen.getByRole('link', { name: 'Checking' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Irregular records' })).not.toBeInTheDocument();
    expect(mocks.expectations).not.toHaveBeenCalled();
  });

  it('shows member document dates and configured inventory details without suggesting continuous coverage', async () => {
    mocks.series.mockResolvedValue([
      { id: 's1', source_correspondent_id: 1, name: 'Checking', kind: 'statement', document_ids: [1, 2], schedule: { status: 'confirmed', cadence: { frequency: 'monthly', start_date: '2000-01-01' }, acquisition: { channel: 'portal_manual', delivery_mode: 'pull' } } },
      { id: 's2', source_correspondent_id: 1, name: 'Irregular records', kind: 'record', document_ids: [], schedule: null },
    ]);
    mocks.documents.mockResolvedValue([
      { id: 1, created: '2021-05-01' }, { id: 2, created: '2026-10-31' }, { id: 3, created: '1999-01-01' },
    ]);
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    const article = (await screen.findByRole('link', { name: 'Checking' })).closest('article')!;
    await waitFor(() => expect(article).toHaveTextContent('Document dates: May 2021 – Oct 2026'));
    expect(article).toHaveTextContent('Monthly · Portal Manual');
    expect(article.querySelector('.series-list-heading')).toContainElement(within(article).getByRole('link', { name: 'Harbor Bank' }));
    expect(screen.getByText(/not continuous coverage/)).toBeInTheDocument();
    expect(within(screen.getByRole('link', { name: 'Irregular records' }).closest('article')!).getByText(/No cadence.*No documents/)).toBeInTheDocument();
  });

  it('marks incomplete ranges and supports retrying failed inventory lookups', async () => {
    mocks.series.mockResolvedValue([{ id: 's1', source_correspondent_id: 1, name: 'Checking', kind: 'statement', document_ids: [1, 2], schedule: null }]);
    mocks.documents.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce([{ id: 1, created: '2021-05-01' }, { id: 2, created: 'invalid' }]);
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    expect(await screen.findByText(/Document dates unavailable/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry inventory details' }));
    expect(await screen.findByText(/Document dates: May 2021 \(incomplete\)/)).toBeInTheDocument();
  });

  it('includes series with members needing period review in attention', async () => {
    mocks.coverage.mockResolvedValue([]);
    mocks.assignments.mockResolvedValue([
      { series_id: 's1', assignments: [{ document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] }] },
      { series_id: 's2', assignments: [] },
    ]);
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: '1 series member needs period review' })).toHaveAttribute('href', '/coverage/series/s1?section=member-period-review');
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'attention' } });
    expect(screen.getByRole('link', { name: 'Checking' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Irregular records' })).not.toBeInTheDocument();
  });

  it('reports assignment-history failures while retaining the series inventory', async () => {
    mocks.assignments.mockRejectedValue(new Error('History offline'));
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('History offline');
    expect(await screen.findByRole('link', { name: 'Checking' })).toBeInTheDocument();
  });

  it('summarizes distinct linked obligations and keeps payment detected separate from settled', async () => {
    mocks.series.mockResolvedValue([
      { id: 's1', source_correspondent_id: 1, name: 'Checking', kind: 'statement', document_ids: [1, 2], schedule: null },
      { id: 's2', source_correspondent_id: 1, name: 'Irregular records', kind: 'record', document_ids: [], schedule: null },
    ]);
    mocks.obligations.mockResolvedValue({ obligations: {
      1: { a: 'settled', b: 'payment_detected' },
      2: { a: 'settled', c: 'open', d: 'unknown' },
    } });
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    const summary = await screen.findByText('Linked obligations: 1 settled · 1 payment detected · 1 open · 1 other status');
    expect(within(summary.closest('article')!).getByRole('link', { name: 'Checking' })).toBeInTheDocument();
    expect(mocks.obligations).toHaveBeenCalledWith([1, 2], expect.any(AbortSignal));
    expect(within(screen.getByRole('link', { name: 'Irregular records' }).closest('article')!).queryByText(/Linked obligations/)).not.toBeInTheDocument();
  });

  it('reports and retries unavailable obligation statuses', async () => {
    mocks.obligations.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ obligations: { 1: { a: 'settled' } } });
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Obligation statuses are unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry obligation statuses' }));
    expect(await screen.findByText('Linked obligations: 1 settled')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('cancels pending lookups on leaving so they do not delay the next page', async () => {
    mocks.documents.mockReturnValue(new Promise(() => {}));
    mocks.obligations.mockReturnValue(new Promise(() => {}));
    const view = render(<MemoryRouter><SeriesList /></MemoryRouter>);
    await waitFor(() => expect(mocks.documents).toHaveBeenCalled());
    const signals: AbortSignal[] = [mocks.documents.mock.calls[0][1], mocks.obligations.mock.calls[0][1]];
    expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
    view.unmount();
    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
  });

  it('loads large series in bounded batches', async () => {
    mocks.series.mockResolvedValue([
      { id: 's1', source_correspondent_id: 1, name: 'Checking', kind: 'statement', document_ids: Array.from({ length: 101 }, (_, index) => index + 1), schedule: null },
    ]);
    render(<MemoryRouter><SeriesList /></MemoryRouter>);
    await waitFor(() => expect(mocks.obligations).toHaveBeenCalledTimes(2));
    expect(mocks.obligations.mock.calls[0][0]).toHaveLength(100);
    expect(mocks.obligations.mock.calls[1][0]).toEqual([101]);
  });
});
