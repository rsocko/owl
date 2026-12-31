import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Correspondents from './Correspondents';
import { operations } from '../lib/operations';

const mocks = vi.hoisted(() => ({ list: vi.fn(), series: vi.fn(), expectations: vi.fn(), coverage: vi.fn(), sync: vi.fn(), setCategory: vi.fn(), setDisposition: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: {
  documentSources: { list: mocks.list, series: mocks.series, expectations: mocks.expectations, sync: mocks.sync, setCategory: mocks.setCategory, setDisposition: mocks.setDisposition },
  coverage: { list: mocks.coverage },
} }));

const sources = [
  { correspondent_id: 1, current_name: 'Harbor Bank', category: 'Financial', lifecycle: 'active', review_state: 'needs_review', disposition: 'expectations_configured', aliases: [], reopen_reasons: ['new_document'], last_evidence_at: '2026-10-01' },
  { correspondent_id: 2, current_name: 'Old Shop', review_state: 'resolved', disposition: 'no_series_expected', aliases: [], reopen_reasons: [], last_evidence_at: null },
];
const expectations = [
  { id: 'p1', source_correspondent_id: 1, series_id: 's1', name: 'Monthly statement', kind: 'statement', importance: 'routine', status: 'confirmed', monitoring_mode: 'presence', expectation_mode: 'recurring', cadence: { frequency: 'monthly' } },
  { id: 'p2', source_correspondent_id: 1, series_id: 's1', name: 'Annual statement', kind: 'statement', importance: 'important', status: 'suggested', monitoring_mode: 'none' },
  { id: 'p3', source_correspondent_id: 1, series_id: null, name: 'Standalone notice', kind: 'record', importance: 'routine', status: 'confirmed', monitoring_mode: 'presence' },
];
const series = [{ id: 's1', source_correspondent_id: 1, name: 'Checking', discriminator: '4821', kind: 'statement', schedule: expectations[0] }];
const occurrences = [
  { id: 'o1', series_id: 's1', source_correspondent_id: 1, source_name: 'Harbor Bank', series_name: 'Monthly statement', state: 'missing', kind: 'statement', importance: 'routine', period_key: '2026-10', due_start: '2026-10-01', due_end: '2026-10-31' },
  { id: 'o2', series_id: 's1', source_correspondent_id: 1, source_name: 'Harbor Bank', series_name: 'Monthly statement', state: 'fulfilled', kind: 'statement', importance: 'routine', period_key: '2026-09', due_start: '2026-09-01', due_end: '2026-09-30' },
];
beforeEach(() => {
  for (const notice of operations.snapshot()) operations.dismiss(notice.id);
  mocks.list.mockReset().mockResolvedValue(sources);
  mocks.series.mockReset().mockResolvedValue(series);
  mocks.expectations.mockReset().mockResolvedValue(expectations);
  mocks.coverage.mockReset().mockResolvedValue(occurrences);
  mocks.sync.mockReset().mockResolvedValue({});
  mocks.setCategory.mockReset().mockResolvedValue(sources[0]);
  mocks.setDisposition.mockReset().mockResolvedValue(sources[0]);
});

describe('Correspondents', () => {
  it('renders the directory while coverage is pending without implying it is healthy', async () => {
    let resolveCoverage!: (value: typeof occurrences) => void;
    mocks.coverage.mockReturnValueOnce(new Promise<typeof occurrences>((resolve) => { resolveCoverage = resolve; }));
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Harbor Bank' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Loading coverage');
    expect(screen.queryByText('Schedule without evaluated periods')).not.toBeInTheDocument();
    expect(screen.queryByText('No actionable periods shown')).not.toBeInTheDocument();
    await act(async () => { resolveCoverage(occurrences); });
    expect(await screen.findByText('1 missing')).toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('keeps source reviews available when coverage fails after the directory loads', async () => {
    let rejectCoverage!: (reason: Error) => void;
    mocks.coverage.mockReturnValueOnce(new Promise((_, reject) => { rejectCoverage = reject; }));
    render(<MemoryRouter><Correspondents attention /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Review correspondent' })).toBeInTheDocument();
    expect(screen.queryByText('No items match these filters.')).not.toBeInTheDocument();
    await act(async () => { rejectCoverage(new Error('Paperless unavailable')); });
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless unavailable');
    expect(screen.getByRole('link', { name: 'Review correspondent' })).toBeInTheDocument();
  });

  it('shows an accessible directory skeleton until correspondents are ready', async () => {
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    const loading = screen.getByRole('status', { name: 'Loading correspondents and coverage…' });
    expect(loading).toHaveClass('correspondents-skeleton-directory');
    expect(loading.querySelectorAll('.skeleton-line').length).toBeGreaterThan(0);
    expect(await screen.findByRole('link', { name: 'Harbor Bank' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading correspondents and coverage…' })).not.toBeInTheDocument();
  });

  it('refreshes the directory after syncing Paperless', async () => {
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Harbor Bank' });
    mocks.list.mockResolvedValue([...sources, { ...sources[0], correspondent_id: 3, current_name: 'New Utility' }]);

    fireEvent.click(screen.getByRole('button', { name: 'Sync Paperless' }));

    expect(await screen.findByRole('link', { name: 'New Utility' })).toBeInTheDocument();
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('status')).toHaveTextContent('Paperless sync finished.');
  });

  it('sorts by latest activity or name without grouping correspondents by activity', async () => {
    mocks.list.mockResolvedValue([
      { ...sources[0], correspondent_id: 3, current_name: 'Beta', last_evidence_at: '2026-09-01' },
      { ...sources[0], correspondent_id: 4, current_name: 'Gamma', last_evidence_at: '2026-12-01' },
      { ...sources[0], correspondent_id: 5, current_name: 'Alpha', last_evidence_at: '2026-10-01' },
    ]);
    mocks.series.mockResolvedValue([]);
    mocks.expectations.mockResolvedValue([]);
    mocks.coverage.mockResolvedValue([]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);

    const getNames = () => Array.from(document.querySelectorAll('.correspondents-row .correspondents-name'), (link) => link.textContent);
    await screen.findByText('Gamma');
    expect(getNames()).toEqual(['Gamma', 'Alpha', 'Beta']);
    expect(screen.getByText(/not the newest document date/)).toHaveTextContent('missing counts do not affect the sort');
    expect(screen.queryByRole('heading', { level: 2, name: 'Correspondents' })).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Sort by'), { target: { value: 'name' } });
    expect(getNames()).toEqual(['Alpha', 'Beta', 'Gamma']);
    fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'review' } });
    expect(screen.getByRole('heading', { level: 2, name: 'Needs review' })).toBeInTheDocument();
  });

  it('groups and filters using OWL categories including uncategorized sources', async () => {
    mocks.list.mockResolvedValue([...sources, { ...sources[0], correspondent_id: 3, current_name: 'Water Works', category: null }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByText('Water Works');
    fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'category' } });
    expect(within(screen.getByRole('heading', { name: 'Financial' }).parentElement!).getByText('Harbor Bank')).toBeInTheDocument();
    expect(within(screen.getByRole('heading', { name: 'Uncategorized' }).parentElement!).getByText('Water Works')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'uncategorized' } });
    expect(screen.queryByText('Harbor Bank')).not.toBeInTheDocument();
    expect(screen.getByText('Water Works')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'category:Financial' } });
    expect(screen.getByText('Harbor Bank')).toBeInTheDocument();
    expect(screen.queryByText('Water Works')).not.toBeInTheDocument();
  });

  it('bulk edits correspondent categories and expectation decisions', async () => {
    mocks.list.mockResolvedValue([...sources]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Harbor Bank' });

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Harbor Bank' }));
    fireEvent.change(screen.getByLabelText('Assign category'), { target: { value: 'Utilities' } });
    fireEvent.change(screen.getByLabelText('Change expectations'), { target: { value: 'no_series_expected' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply bulk edit' }));

    expect(await screen.findByRole('status')).toHaveTextContent('Bulk edit applied');
    expect(mocks.setCategory).toHaveBeenCalledWith(1, 'Utilities');
    expect(mocks.setDisposition).toHaveBeenCalledWith(1, {
      disposition: 'no_series_expected',
      waiting_revisit_date: null,
      notes: null,
    });
  });

  it('reports progress and partial failures without claiming every change was rolled back', async () => {
    mocks.list.mockResolvedValue([
      sources[0],
      { ...sources[0], correspondent_id: 3, current_name: 'Water Works' },
    ]);
    let finish!: () => void;
    mocks.setCategory.mockImplementation((id: number) => id === 1
      ? new Promise((resolve) => { finish = () => resolve(sources[0]); })
      : Promise.reject(new Error('Unavailable')));
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Harbor Bank' });
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Harbor Bank' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Water Works' }));
    fireEvent.change(screen.getByLabelText('Assign category'), { target: { value: 'Utilities' } });
    fireEvent.click(screen.getByRole('button', { name: 'Apply bulk edit' }));
    await waitFor(() => expect(operations.snapshot().find((item) => item.title === 'Edit correspondents')).toMatchObject({
      state: 'running', progress: { current: 1, total: 2 },
    }));
    await act(async () => finish());
    await waitFor(() => expect(operations.snapshot().find((item) => item.title === 'Edit correspondents')).toMatchObject({
      state: 'attention', message: expect.stringContaining('#3; some changes may have been saved'),
    }));
  });

  it('offers historical correspondents in their own filter', async () => {
    mocks.list.mockResolvedValue([...sources, { ...sources[1], correspondent_id: 3, current_name: 'Closed Bank', disposition: 'historical_only' }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Harbor Bank' });
    expect(screen.queryByRole('link', { name: 'Closed Bank' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'historical_only' } });
    expect(screen.getByRole('link', { name: 'Closed Bank' })).toBeInTheDocument();
  });

  it('explains and filters unset correspondent decisions independently of existing series and review state', async () => {
    mocks.list.mockResolvedValue([
      { ...sources[0], disposition: null, review_state: 'resolved' },
      { ...sources[1], correspondent_id: 3, current_name: 'New Shop', disposition: null, review_state: 'needs_review' },
      { ...sources[0], correspondent_id: 4, current_name: 'Waiting Bank', disposition: 'waiting_for_history' },
      sources[1],
    ]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Harbor Bank' });

    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'unresolved' } });

    expect(screen.getByRole('option', { name: 'Correspondent decision not set' })).toBeInTheDocument();
    expect(screen.getByText(/This filter checks the correspondent-wide decision/)).toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'Harbor Bank' })).getByText('Correspondent decision not set')).toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'New Shop' })).getByText('Correspondent review needed')).toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'New Shop' })).getByText('Correspondent decision not set')).toBeInTheDocument();
    expect(screen.getByLabelText('Show correspondents')).toHaveValue('unresolved');
    expect(screen.getByRole('link', { name: 'Harbor Bank' })).toHaveAttribute('href', '/correspondents-home/1?show=unresolved');
    expect(screen.getByRole('link', { name: 'New Shop' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Waiting Bank' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Old Shop' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select all visible correspondents' }));
    expect(screen.getByText('2 selected')).toBeInTheDocument();
  });

  it('keeps directory filters in the URL and carries them into the correspondent workspace', async () => {
    render(<MemoryRouter initialEntries={['/correspondents-home?q=Harbor&sort=name&group=category&category=category%3AFinancial&show=review&activityDate=2026-10-01']}><Correspondents /></MemoryRouter>);

    const correspondent = await screen.findByRole('link', { name: 'Harbor Bank' });
    expect(screen.getByLabelText('Search correspondents or series')).toHaveValue('Harbor');
    expect(screen.getByLabelText('Sort by')).toHaveValue('name');
    expect(screen.getByLabelText('Group by')).toHaveValue('category');
    expect(screen.getByLabelText('Category')).toHaveValue('category:Financial');
    expect(screen.getByLabelText('Show correspondents')).toHaveValue('review');
    expect(screen.getByLabelText('Evidence recorded on or after')).toHaveValue('2026-10-01');
    expect(correspondent).toHaveAttribute('href', '/correspondents-home/1?q=Harbor&sort=name&group=category&category=category%3AFinancial&show=review&activityDate=2026-10-01');
  });

  it('shows saved correspondent icons in the directory and attention review entries', async () => {
    mocks.list.mockResolvedValue([{ ...sources[0], icon: 'upload', updated_at: 'rev/1' }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    const directoryRow = await screen.findByRole('article', { name: 'Harbor Bank' });
    expect(directoryRow.querySelector('.correspondent-icon img')).toHaveAttribute(
      'src', '/api/sources/1/custom-icon?revision=rev%2F1',
    );

    render(<MemoryRouter><Correspondents attention /></MemoryRouter>);
    const reviewLink = await screen.findByRole('link', { name: 'Review correspondent' });
    expect(reviewLink.closest('article')?.querySelector('.correspondent-icon img')).toHaveAttribute(
      'src', '/api/sources/1/custom-icon?revision=rev%2F1',
    );
    const attentionHeading = screen.getByRole('heading', { name: 'Checking · Harbor Bank' });
    expect(attentionHeading.querySelector('.correspondent-icon img')).toHaveAttribute(
      'src', '/api/sources/1/custom-icon?revision=rev%2F1',
    );
  });

  it('shows assigned and default series icons next to their names in the directory', async () => {
    mocks.series.mockResolvedValue([
      { ...series[0], icon: 'upload', updated_at: 'rev/1' },
      { ...series[0], id: 's2', name: 'Credit card', icon: 'lucide:credit-card@#3b82f6' },
      { ...series[0], id: 's3', name: 'Credit card default', icon: null },
      { ...series[0], id: 's4', name: 'Savings' },
    ]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);

    const checking = (await screen.findByRole('link', { name: 'Checking' })).closest('.correspondents-series')!;
    expect(checking.querySelector('.correspondent-icon img')).toHaveAttribute('src', '/api/series/s1/custom-icon?revision=rev%2F1');
    const creditCard = screen.getByRole('link', { name: 'Credit card' }).closest('.correspondents-series')!;
    await waitFor(() => expect(creditCard.querySelector('.correspondent-icon svg')).toHaveClass('lucide-credit-card'));
    const defaultCreditCard = screen.getByRole('link', { name: 'Credit card default' }).closest('.correspondents-series')!;
    const savings = screen.getByRole('link', { name: 'Savings' }).closest('.correspondents-series')!;
    await waitFor(() => {
      expect(defaultCreditCard.querySelector('.correspondent-icon svg')).toHaveClass('lucide-credit-card');
      expect(savings.querySelector('.correspondent-icon svg')).toHaveClass('lucide-landmark');
    });
  });

  it('keeps series settings reviewable and hides no-series-expected sources by default', async () => {
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByText('Checking')).toBeInTheDocument();
    expect(screen.getByText('1 missing')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review series settings for Checking' })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(mocks.expectations).not.toHaveBeenCalled();
    expect(screen.queryByText('Old Shop')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'not_expected' } });
    expect(screen.getByText('Old Shop')).toBeInTheDocument();
  });

  it('does not present stale missing periods as active while migration review pauses monitoring', async () => {
    mocks.series.mockResolvedValue([{ ...series[0], migration_review_required: true }]);
    mocks.expectations.mockResolvedValue([expectations[0]]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    const row = (await screen.findByText('Checking')).closest<HTMLElement>('.correspondents-series')!;
    expect(within(row).getByText('Monitoring paused for migration review')).toBeInTheDocument();
    expect(within(row).queryByText('1 missing')).not.toBeInTheDocument();
  });

  it('shows actionable coverage by default and exposes other states through filters', async () => {
    render(<MemoryRouter><Correspondents attention /></MemoryRouter>);
    const group = await screen.findByRole('heading', { name: 'Checking · Harbor Bank' });
    expect(within(group.parentElement!).getByText('2026-10', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText('2026-09', { exact: false })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review correspondent' })).toHaveAttribute('href', '/correspondents-home/1?section=decision');
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'all' } });
    expect(screen.getByText('2026-09', { exact: false })).toBeInTheDocument();
  });

  it('does not count an optional absent schedule as correspondent attention', async () => {
    mocks.list.mockResolvedValue([{ ...sources[0], review_state: 'resolved' }]);
    mocks.series.mockResolvedValue([{ ...series[0], schedule: null }]);
    mocks.coverage.mockResolvedValue([]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByText('Checking');
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'attention' } });
    expect(screen.queryByText('Harbor Bank')).not.toBeInTheDocument();
  });

  it('groups series reviews with their correspondent and preserves filters', async () => {
    mocks.list.mockResolvedValue([sources[0], { ...sources[0], correspondent_id: 3, current_name: 'Other Bank', review_state: 'resolved' }]);
    mocks.series.mockResolvedValue([
      { ...series[0], schedule_review_required: true },
      { id: 's2', source_correspondent_id: 1, name: 'Tax documents', kind: 'tax_document', schedule: null },
      { id: 's3', source_correspondent_id: 3, name: 'Checking', kind: 'statement', schedule_review_required: true, schedule: { ...expectations[0], importance: 'critical' } },
      { id: 's4', source_correspondent_id: 1, name: 'Old series', kind: 'record', schedule: { ...expectations[0], status: 'retired' } },
    ]);
    mocks.expectations.mockResolvedValue([
      { ...expectations[0], schedule_review_required: true },
      expectations[1], expectations[2],
      { ...expectations[0], id: 'p4', source_correspondent_id: 3, series_id: 's3', name: 'Other annual', schedule_review_required: true, importance: 'critical' },
      { ...expectations[0], id: 'p5', series_id: 's4', name: 'Retired policy', status: 'retired', kind: 'record' },
      { ...expectations[0], id: 'p6', series_id: 'missing', name: 'Orphan policy', kind: 'record' },
    ]);
    render(<MemoryRouter><Correspondents attention /></MemoryRouter>);
    const checking = (await screen.findByRole('heading', { name: 'Checking · Harbor Bank' })).parentElement!;
    expect(within(checking).getByText('Needs schedule review')).toBeInTheDocument();
    expect(within(checking).getByRole('link', { name: 'Review Checking' })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(within(checking).getByText(/2026-10/)).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Tax documents · Harbor Bank' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Old series · Harbor Bank' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Checking · Other Bank' })).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText('Correspondent'), { target: { value: '1' } });
    expect(screen.queryByRole('heading', { name: 'Checking · Other Bank' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Document kind'), { target: { value: 'tax_document' } });
    expect(screen.queryByRole('heading', { name: 'Tax documents · Harbor Bank' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Checking · Harbor Bank' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Importance'), { target: { value: 'critical' } });
    expect(screen.queryByRole('heading', { name: 'Tax documents · Harbor Bank' })).not.toBeInTheDocument();
    expect(screen.getByText('No items match these filters.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Document kind'), { target: { value: 'statement' } });
    fireEvent.change(screen.getByLabelText('Importance'), { target: { value: 'routine' } });
    const important = screen.getByRole('heading', { name: 'Checking · Harbor Bank' }).parentElement!;
    expect(within(important).getByRole('link', { name: 'Review Checking' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Importance'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Document kind'), { target: { value: 'tax_document' } });
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'missing' } });
    expect(screen.queryByRole('heading', { name: 'Tax documents · Harbor Bank' })).not.toBeInTheDocument();
  });

  it('retains review items when coverage is unavailable without claiming an empty result', async () => {
    mocks.series.mockResolvedValue([{ id: 's2', source_correspondent_id: 1, name: 'Tax documents', kind: 'tax_document', schedule: null, migration_review_required: true }]);
    mocks.expectations.mockResolvedValue([]);
    mocks.list.mockResolvedValue([{ ...sources[0], review_state: 'resolved' }]);
    mocks.coverage.mockRejectedValue(new Error('Evaluation offline'));
    render(<MemoryRouter><Correspondents attention /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Coverage is unavailable');
    expect(screen.getByRole('heading', { name: 'Tax documents · Harbor Bank' })).toBeInTheDocument();
    expect(screen.queryByText('No items match these filters.')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'missing' } });
    expect(screen.queryByRole('heading', { name: 'Tax documents · Harbor Bank' })).not.toBeInTheDocument();
    expect(screen.queryByText('No items match these filters.')).not.toBeInTheDocument();
  });

  it('does not present coverage as healthy when evaluation fails', async () => {
    mocks.coverage.mockRejectedValue(new Error('Evaluation unavailable'));
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Evaluation unavailable');
    expect(screen.getByText('Coverage unavailable')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'attention' } });
    expect(screen.getByText('Harbor Bank')).toBeInTheDocument();
    expect(screen.getByText(/Coverage warnings are unavailable/)).toBeInTheDocument();
  });

  it('filters by recorded evidence date without claiming document arrival', async () => {
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByText('Checking');
    fireEvent.change(screen.getByLabelText('Evidence recorded on or after'), { target: { value: '2026-11-01' } });
    expect(screen.getByText('No correspondents match these filters.')).toBeInTheDocument();
  });

  it('shows reopened sources in the default directory even when no-series was previously recorded', async () => {
    mocks.list.mockResolvedValue([...sources, { ...sources[1], correspondent_id: 3, current_name: 'Reopened', review_state: 'needs_review' }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByText('Reopened')).toBeInTheDocument();
    expect(screen.queryByText('Old Shop')).not.toBeInTheDocument();
  });

  it('distinguishes per-series coverage, setup, source monitoring, and missing evaluations', async () => {
    mocks.list.mockResolvedValue([{ ...sources[0], disposition: 'no_series_expected', review_state: 'needs_review' }]);
    mocks.series.mockResolvedValue([
      { ...series[0], schedule_review_required: true },
      { id: 's2', source_correspondent_id: 1, name: 'Savings', schedule: { ...expectations[0], monitoring_mode: 'none' } },
      { id: 's3', source_correspondent_id: 1, name: 'Tax', schedule: null },
    ]);
    mocks.expectations.mockResolvedValue([
      { ...expectations[0], expectation_mode: 'recurring', schedule_review_required: true },
      { ...expectations[0], id: 'p4', series_id: 's2', name: 'Savings schedule', expectation_mode: 'recurring', monitoring_mode: 'none' },
    ]);
    mocks.coverage.mockResolvedValue([...occurrences, { ...occurrences[0], id: 'o3', state: 'due_soon', pending_document_id: 101 }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    const checking = (await screen.findByText('Checking')).closest('.correspondents-series') as HTMLElement;
    expect(within(checking).getByText('1 missing')).toBeInTheDocument();
    expect(within(checking).getByText('1 available soon')).toBeInTheDocument();
    expect(within(checking).getByText('1 pending proposal')).toBeInTheDocument();
    expect(within(checking).getByText('Needs schedule review')).toBeInTheDocument();
    expect(within(checking).getByText('Source monitoring off')).toBeInTheDocument();
    const savings = screen.getByText('Savings').closest('.correspondents-series') as HTMLElement;
    expect(within(savings).getByText('Monitoring off')).toBeInTheDocument();
    expect(within(savings).queryByText('Schedule without evaluated periods')).not.toBeInTheDocument();
    const tax = screen.getByText('Tax').closest('.correspondents-series') as HTMLElement;
    expect(within(tax).getByText('No active schedule')).toBeInTheDocument();
    expect(within(tax).getByRole('link', { name: 'Configure schedule for Tax' })).toHaveAttribute('href', '/coverage/series/s3/settings');
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'monitored' } });
    expect(screen.queryByText('Harbor Bank')).not.toBeInTheDocument();
  });

  it('shows irregular series as intentionally unmonitored and warns about missing evaluations only for eligible schedules', async () => {
    mocks.list.mockResolvedValue([{ ...sources[0], review_state: 'resolved' }]);
    mocks.series.mockResolvedValue([
      { ...series[0], name: 'EOB', schedule: { ...expectations[0], expectation_mode: 'irregular', monitoring_mode: 'none', cadence: null } },
      { ...series[0], id: 's2', name: 'Monitored', schedule: expectations[0] },
      { ...series[0], id: 's3', name: 'Disabled', schedule: { ...expectations[0], monitoring_mode: 'none' } },
    ]);
    mocks.coverage.mockResolvedValue([]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);

    const eob = (await screen.findByText('EOB')).closest('.correspondents-series') as HTMLElement;
    expect(within(eob).getByText('Irregular · not monitored')).toBeInTheDocument();
    expect(within(eob).queryByText('Schedule without evaluated periods')).not.toBeInTheDocument();
    const monitored = screen.getByText('Monitored').closest('.correspondents-series') as HTMLElement;
    expect(within(monitored).getByText('Schedule without evaluated periods')).toBeInTheDocument();
    const disabled = screen.getByText('Disabled').closest('.correspondents-series') as HTMLElement;
    expect(within(disabled).getByText('Monitoring off')).toBeInTheDocument();
    expect(within(disabled).queryByText('Schedule without evaluated periods')).not.toBeInTheDocument();
  });

  it('includes anchor review in the attention filter', async () => {
    mocks.list.mockResolvedValue([{ ...sources[0], review_state: 'resolved' }]);
    mocks.series.mockResolvedValue([{ ...series[0], schedule_review_required: true }]);
    mocks.coverage.mockResolvedValue([]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByText('Checking');
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'attention' } });
    expect(screen.getByText('Harbor Bank')).toBeInTheDocument();
    expect(screen.getByText('Needs schedule review')).toBeInTheDocument();
  });

  it('only filters a waiting source as monitored when monitoring was preserved', async () => {
    mocks.list.mockResolvedValue([
      { ...sources[0], disposition: 'waiting_for_history', waiting_monitoring_enabled: true },
      { ...sources[0], correspondent_id: 3, current_name: 'Stopped source', disposition: 'waiting_for_history', waiting_monitoring_enabled: false },
    ]);
    mocks.expectations.mockResolvedValue([{ ...expectations[0], expectation_mode: 'recurring', cadence: { frequency: 'monthly' } }, { ...expectations[0], id: 'p4', source_correspondent_id: 3, series_id: 's3', expectation_mode: 'recurring', cadence: { frequency: 'monthly' } }]);
    mocks.series.mockResolvedValue([...series, { id: 's3', source_correspondent_id: 3, name: 'Stopped series', schedule: expectations[0] }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByText('Stopped source');
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'monitored' } });
    expect(screen.getByText('Harbor Bank')).toBeInTheDocument();
    expect(screen.queryByText('Stopped source')).not.toBeInTheDocument();
  });

  it('does not call an incomplete schedule monitored', async () => {
    mocks.series.mockResolvedValue([{ ...series[0], schedule: { ...expectations[0], cadence: null } }]);
    mocks.coverage.mockResolvedValue([]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByText('Monitoring not eligible')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'monitored' } });
    expect(screen.queryByText('Harbor Bank')).not.toBeInTheDocument();
  });

  it('distinguishes unverified coverage and an explicit not-expected schedule', async () => {
    mocks.series.mockResolvedValue([...series, { id: 's2', source_correspondent_id: 1, name: 'No statements', schedule: { ...expectations[0], expectation_mode: 'not_expected', monitoring_mode: 'none' } }]);
    mocks.expectations.mockResolvedValue([
      { ...expectations[0], expectation_mode: 'recurring', cadence: { frequency: 'monthly' } },
      { ...expectations[0], id: 'p4', series_id: 's2', expectation_mode: 'not_expected', monitoring_mode: 'none' },
    ]);
    mocks.coverage.mockResolvedValue([{ ...occurrences[0], state: 'unverified', pending_document_id: 102 }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    const checking = (await screen.findByText('Checking')).closest('.correspondents-series') as HTMLElement;
    expect(within(checking).getByText('1 unverified')).toBeInTheDocument();
    expect(within(checking).queryByText(/pending proposal/)).not.toBeInTheDocument();
    const notExpected = screen.getByText('No statements').closest('.correspondents-series') as HTMLElement;
    expect(within(notExpected).getByText('Not expected')).toBeInTheDocument();
    expect(within(notExpected).queryByText(/without evaluated periods/)).not.toBeInTheDocument();
  });

  it('keeps source evidence separate from series activity and removes duplicate correspondent links', async () => {
    mocks.list.mockResolvedValue([sources[0], { ...sources[0], correspondent_id: 3, current_name: 'No evidence', last_evidence_at: null }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    const bank = await screen.findByRole('article', { name: 'Harbor Bank' });
    expect(within(bank).getAllByRole('link', { name: 'Harbor Bank' })).toHaveLength(1);
    expect(within(bank).queryByRole('link', { name: 'Open workspace' })).not.toBeInTheDocument();
    expect(bank.querySelector('.correspondents-evidence time')).toHaveAttribute('datetime', '2026-10-01');
    expect(bank.querySelector('.correspondents-series time')).toBeNull();
    expect(screen.getByText(/Latest document and payment events are not available/)).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Latest evidence recorded' })).toBeInTheDocument();
    expect(within(screen.getByRole('article', { name: 'No evidence' })).getByText('Not recorded')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Evidence recorded on or after'), { target: { value: '2026-10-01' } });
    expect(screen.getByRole('article', { name: 'Harbor Bank' })).toBeInTheDocument();
    expect(screen.queryByRole('article', { name: 'No evidence' })).not.toBeInTheDocument();
    expect(mocks.list).toHaveBeenCalledTimes(1);
    expect(mocks.series).toHaveBeenCalledTimes(1);
    expect(mocks.expectations).not.toHaveBeenCalled();
    expect(mocks.coverage).toHaveBeenCalledTimes(1);
  });

  it('encodes series navigation and shows the series-owned schedule', async () => {
    mocks.series.mockResolvedValue([{ ...series[0], id: 'checking/a' }]);
    mocks.expectations.mockResolvedValue([
      { ...expectations[0], series_id: 'checking/a', name: 'Checking' },
      { ...expectations[1], series_id: 'missing-series' },
      expectations[2],
    ]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Checking' })).toHaveAttribute('href', '/coverage/series/checking%2Fa');
    expect(screen.getByRole('link', { name: 'Review series settings for Checking' })).toHaveAttribute('href', '/coverage/series/checking%2Fa/settings');
    expect(screen.getByText('Checking')).toBeInTheDocument();
    expect(screen.queryByText('Monthly statement')).not.toBeInTheDocument();
    expect(screen.queryByText('Standalone schedules / unavailable series')).not.toBeInTheDocument();
  });
});
