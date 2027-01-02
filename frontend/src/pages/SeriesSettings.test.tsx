import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api, endpoints } from '../lib/api';
import type { DocumentSeries, SeriesSchedule } from '../lib/documentSources';
import SeriesSettings, { SeriesSettingsPanel } from './SeriesSettings';
import { TagCatalogContext } from '../components/tags/tagCatalog';
import { pickTag } from '../components/tags/testUtils';

vi.mock('../lib/api', () => ({
  api: { get: vi.fn().mockResolvedValue({ custom_fields: [] }) },
  endpoints: { documentSources: { series: vi.fn(), documents: vi.fn(), acquisitionSources: vi.fn(), annualPeriodResetPreview: vi.fn(), updateSeriesSchedule: vi.fn(), updateSeriesScheduleGuarded: vi.fn(), createSeriesSchedule: vi.fn(), createAcquisitionSource: vi.fn(), completeSeriesMigrationReview: vi.fn(), discardMigratedSeries: vi.fn(), externalSignals: vi.fn(), updateSeries: vi.fn(), paidFromSuggestion: vi.fn(), matchOptions: vi.fn() } },
}));

const series: DocumentSeries = {
  id: 'series-1', source_correspondent_id: 41, name: 'Checking', kind: 'statement', schedule_updated_at: '2026-12-28T00:00:00Z',
  document_ids: [1, 2], membership_revision: 3, created_at: '', updated_at: '',
};
const first: SeriesSchedule = {
  expectation_mode: 'recurring', status: 'confirmed',
  cadence: { frequency: 'monthly', expected_day: 15, availability_delay_days: 4, grace_period_days: 9 },
  importance: 'important', monitoring_mode: 'presence', grace_period_days: 7,
  fulfillment_rule: { match_series: true, match_kind: true, match_calendar_period: true, required_tag_ids: [42], required_document_type_id: 12 },
  acquisition: { channel: 'portal_manual', delivery_mode: 'pull', instructions: null, portal_url: null }, acquisition_notes: 'Download securely',
  evidence: { source: 'user', reason_codes: ['reviewed'], sample_size: 2 },
};
const second: SeriesSchedule = { ...first, cadence: { ...first.cadence!, frequency: 'annual' } };
let initialSettingsTabReady = false;

function renderPage(path = '/settings/series-1#schedule-monitoring') {
  return render(<TagCatalogContext.Provider value={[{ id: 1, name: 'Tax Form' }]}><MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/settings/:seriesId" element={<SeriesSettings />} />
    <Route path="/coverage/series/:seriesId" element={<p>Series membership</p>} />
  </Routes></MemoryRouter></TagCatalogContext.Provider>);
}

async function openSettingsSection(name: string) {
  await screen.findByLabelText('Series name');
  if (!initialSettingsTabReady) {
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Monitoring' })).toHaveAttribute('aria-selected', 'true'));
    initialSettingsTabReady = true;
  }
  fireEvent.click(screen.getByRole('tab', { name: new RegExp(name, 'i') }));
  await waitFor(() => expect(screen.getByRole('tab', { name: new RegExp(name, 'i') })).toHaveAttribute('aria-selected', 'true'));
}

beforeEach(() => {
  initialSettingsTabReady = false;
  vi.resetAllMocks();
  vi.mocked(api.get).mockResolvedValue({ custom_fields: [] });
  vi.mocked(endpoints.documentSources.updateSeriesScheduleGuarded).mockImplementation((_seriesId, _expectedUpdatedAt, update) =>
    endpoints.documentSources.updateSeriesSchedule(_seriesId, update));
  vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: first }]);
  vi.mocked(endpoints.documentSources.documents).mockResolvedValue([]);
  vi.mocked(endpoints.documentSources.annualPeriodResetPreview).mockResolvedValue({ revision: 'r', schedule_assignments: 0, legacy_assignments: 0, dismissed_suggestions: 0, period_selections: 0, blocked: false });
  vi.mocked(endpoints.documentSources.acquisitionSources).mockResolvedValue([{ id: 'portal', channel: 'portal_manual', delivery_mode: 'pull' }]);
  vi.mocked(endpoints.documentSources.externalSignals).mockResolvedValue([{ id: 'account-1', active: true, kind: 'accountStatementCandidate', account_name: 'Checking', account_last_four: '1234' }]);
  vi.mocked(endpoints.documentSources.matchOptions).mockResolvedValue({
    payees: [{ payee_ref: 'payee-1', name: 'City Power' }], categories: [{ id: 'cat-1', name: 'Gas & Electric', group: 'Bills' }],
    categories_error: null, tags: [], document_types: [], paperless_error: null, mappings: [],
  });
});

describe('Series settings', () => {
  it('shows impact counts before clearing period history and saving annual timing', async () => {
    const cadence = { ...second.cadence!, anchor: { version: 1 as const, month: 7 } };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: { ...second, cadence } }]);
    vi.mocked(endpoints.documentSources.annualPeriodResetPreview).mockResolvedValue({
      revision: 'impact-revision', schedule_assignments: 2, legacy_assignments: 1, dismissed_suggestions: 3, period_selections: 1, blocked: false,
    });
    vi.mocked(endpoints.documentSources.updateSeriesScheduleGuarded).mockResolvedValue({
      ...series, schedule: { ...second, cadence: { ...cadence, annual_period_timing: 'start' } },
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('What year does the annual document cover?'), { target: { value: 'start' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    expect(await screen.findByText(/2 schedule assignments, 1 legacy period assignment, 1 primary selection, and 3 dismissed suggestions/)).toBeInTheDocument();
    expect(endpoints.documentSources.updateSeriesScheduleGuarded).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Clear assignments and save schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenCalledWith(
      'series-1', series.schedule_updated_at, { cadence: { ...cadence, annual_period_timing: 'start' } }, 'impact-revision',
    ));
  });

  it('lets the operator cancel an annual reset without saving', async () => {
    const cadence = { ...second.cadence!, anchor: { version: 1 as const, month: 7 } };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: { ...second, cadence } }]);
    vi.mocked(endpoints.documentSources.annualPeriodResetPreview).mockResolvedValue({
      revision: 'r', schedule_assignments: 1, legacy_assignments: 0, dismissed_suggestions: 0, period_selections: 0, blocked: false,
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('What year does the annual document cover?'), { target: { value: 'start' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('button', { name: 'Clear assignments and save schedule' })).not.toBeInTheDocument();
    expect(endpoints.documentSources.updateSeriesScheduleGuarded).not.toHaveBeenCalled();
    expect(screen.getByLabelText('What year does the annual document cover?')).toHaveValue('start');
  });

  it('saves an annual subscription timing choice for an existing schedule', async () => {
    const cadence = { ...second.cadence!, anchor: { version: 1 as const, month: 7 } };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: { ...second, cadence } }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...second, cadence: { ...cadence, annual_period_timing: 'start' } },
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('What year does the annual document cover?'), { target: { value: 'start' } });
    expect(screen.getByText(/July 2026 – June 2027/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith(
      'series-1', { cadence: { ...cadence, annual_period_timing: 'start' } },
    ));
  });

  it('focuses the migration review when opened from period matching', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: first, migration_review_required: true }]);
    renderPage('/settings/series-1#series-migration-review');
    const heading = await screen.findByRole('heading', { name: 'Review migrated series' });
    await waitFor(() => expect(heading.closest('section')).toHaveFocus());
    expect(endpoints.documentSources.completeSeriesMigrationReview).not.toHaveBeenCalled();
  });

  it('shows a form skeleton while settings load', async () => {
    renderPage();
    const loading = screen.getByRole('status', { name: 'Loading series settings…' });
    expect(loading.querySelector('.loading-skeleton-input')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'Checking' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading series settings…' })).not.toBeInTheDocument();
  });

  it('renders settings before slow document history and updates suggestions without losing edits', async () => {
    let resolveHistory!: (documents: Array<{ id: number; title: string; created: string; document_type: string; tags: never[] }>) => void;
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: first, document_ids: [1, 2, 3] }]);
    vi.mocked(endpoints.documentSources.documents).mockReturnValue(new Promise((resolve) => { resolveHistory = resolve; }));
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Schedule settings' })).toBeInTheDocument();
    expect(screen.getByText('Loading document history for timing suggestions…')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Expected near day'), { target: { value: '12' } });
    await act(async () => resolveHistory([
      { id: 1, title: 'January', created: '2026-01-28', document_type: 'Statement', tags: [] },
      { id: 2, title: 'February', created: '2026-02-28', document_type: 'Statement', tags: [] },
      { id: 3, title: 'March', created: '2026-03-31', document_type: 'Statement', tags: [] },
    ]));
    expect(await screen.findByRole('region', { name: 'Advisory timing suggestion' })).toBeInTheDocument();
    expect(screen.getByLabelText('Expected near day')).toHaveValue(12);
    expect(screen.queryByText('Loading document history for timing suggestions…')).not.toBeInTheDocument();
  });

  it('reuses the series page data and receives its document history without duplicate requests', async () => {
    const history = { documents: [], loading: true, unavailable: false };
    const { rerender } = render(<MemoryRouter><SeriesSettingsPanel seriesId={series.id} embedded
      initialSeries={{ ...series, schedule: first }} documentHistory={history} /></MemoryRouter>);
    expect(await screen.findByLabelText('Series name')).toBeInTheDocument();
    expect(endpoints.documentSources.series).not.toHaveBeenCalled();
    expect(endpoints.documentSources.documents).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'Monitoring' }));
    expect(screen.getByText('Loading document history for timing suggestions…')).toBeInTheDocument();
    rerender(<MemoryRouter><SeriesSettingsPanel seriesId={series.id} embedded
      initialSeries={{ ...series, schedule: first }} documentHistory={{ ...history, loading: false, unavailable: true }} /></MemoryRouter>);
    expect(screen.getByText(/Timing suggestions are unavailable because document history could not be loaded/)).toBeInTheDocument();
    expect(endpoints.documentSources.documents).not.toHaveBeenCalled();
  });

  it('keeps schedule settings available when document history cannot be loaded', async () => {
    vi.mocked(endpoints.documentSources.documents).mockRejectedValue(new Error('Offline'));
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Schedule settings' })).toBeInTheDocument();
    expect(screen.getByText(/Timing suggestions are unavailable because document history could not be loaded/)).toBeInTheDocument();
  });

  it('suggests available member document dates without changing the schedule until saved', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: first, document_ids: [1, 2, 3] }]);
    vi.mocked(endpoints.documentSources.documents).mockResolvedValue([
      { id: 1, title: 'Newest', created: '2026-03-15', document_type: 'Statement', tags: [] },
      { id: 2, title: 'Oldest', created: '2025-01-05T12:00:00Z', document_type: 'Statement', tags: [] },
      { id: 3, title: 'Invalid', created: '2025-02-30', document_type: 'Statement', tags: [] },
      { id: 4, title: 'Not a member', created: '2000-01-01', document_type: 'Statement', tags: [] },
    ]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...first, cadence: { ...first.cadence!, start_date: '2025-01-05', end_date: '2026-03-15' } },
    });
    renderPage();
    const earliest = await screen.findByRole('button', { name: 'Earliest document · 2025-01-05' });
    const latest = screen.getByRole('button', { name: 'Latest document · 2026-03-15' });
    expect(screen.getByText(/Some member dates are unavailable/)).toBeInTheDocument();
    expect(screen.getByText(/latest document does not necessarily mean the series has ended/)).toBeInTheDocument();
    fireEvent.click(earliest);
    fireEvent.click(latest);
    expect(screen.getByLabelText('Series start date')).toHaveValue('2025-01-05');
    expect(screen.getByLabelText('Series end date')).toHaveValue('2026-03-15');
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      cadence: { ...first.cadence, start_date: '2025-01-05', end_date: '2026-03-15' },
    }));
  });

  it('shows a material timing change and requires applying and saving it explicitly', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{
      ...series, schedule: { ...first, grace_period_days: 2 }, document_ids: [1, 2, 3],
    }]);
    vi.mocked(endpoints.documentSources.documents).mockResolvedValue([
      { id: 1, title: 'January', created: '2026-01-28', document_type: 'Statement', tags: [] },
      { id: 2, title: 'February', created: '2026-02-28', document_type: 'Statement', tags: [] },
      { id: 3, title: 'March', created: '2026-03-31', document_type: 'Statement', tags: [] },
    ]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series,
      schedule: { ...first, cadence: { ...first.cadence!, expected_day: 28, grace_period_days: 0 }, grace_period_days: 7 },
    });
    renderPage();

    const suggestion = await screen.findByRole('region', { name: 'Advisory timing suggestion' });
    expect(suggestion).toHaveTextContent('day 28 with 7 extra days');
    expect(screen.getByLabelText('Expected near day')).toHaveValue(15);
    fireEvent.click(screen.getByRole('button', { name: 'Use timing suggestion' }));
    expect(screen.getByLabelText('Expected near day')).toHaveValue(28);
    expect(screen.getByLabelText('Schedule grace period (days)')).toHaveValue(7);
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      cadence: { ...first.cadence, expected_day: 28, grace_period_days: 0 },
      grace_period_days: 7,
    }));
  });

  it('creates a title convention for one schedule without rewriting documents', async () => {
    const convention = { template: '{period} - {series}', date_basis: 'period', example: '2026-01 - Checking' };
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({ ...series, schedule: { ...first, title_convention: convention } });
    renderPage();
    await openSettingsSection('Naming & filing');
    fireEvent.click(await screen.findByRole('button', { name: 'Add title convention' }));
    expect(screen.getByLabelText('Example title')).toHaveValue(convention.example);
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', { title_convention: convention }));
    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument();
  });

  it('removes a title convention only when the schedule is saved', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: {
      ...first, title_convention: { template: '{period}', date_basis: 'period', example: '2026-01' },
    } }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({ ...series, schedule: { ...first, title_convention: null } });
    renderPage();
    await openSettingsSection('Naming & filing');
    fireEvent.click(await screen.findByRole('button', { name: 'Remove title convention' }));
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', { title_convention: null }));
  });

  it('configures a tag placeholder and prevents saving an incomplete binding', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: { ...first,
      title_convention: { template: '{period}', date_basis: 'period', example: '2026-01' },
    } }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({ ...series, schedule: first });
    renderPage();
    await openSettingsSection('Naming & filing');
    fireEvent.change(await screen.findByLabelText('Paperless title convention'), { target: { value: '{period} - {tag_form}' } });
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Configure tag' }));
    pickTag('Under parent tag', 'Tax Form');
    fireEvent.change(screen.getByLabelText('Use in title'), { target: { value: 'full_path' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save field' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      title_convention: {
        template: '{period} - {tag_form}', date_basis: 'period', example: '2026-01 - Example',
        tag_bindings: [{ name: 'form', parent: 'Tax Form', mode: 'full_path', multiple: 'ask', separator: ' & ' }],
      },
    }));
  });

  it('renames only the series and retains the edit if saving fails', async () => {
    vi.mocked(endpoints.documentSources.updateSeries)
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ ...series, name: 'Credit card', schedule: first });
    renderPage();
    await openSettingsSection('General');
    const name = await screen.findByLabelText('Series name');
    fireEvent.change(name, { target: { value: ' Credit card ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save series name' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    expect(name).toHaveValue(' Credit card ');
    fireEvent.click(screen.getByRole('button', { name: 'Save series name' }));
    expect(await screen.findByText('Series name saved.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Credit card' })).toBeInTheDocument();
    expect(endpoints.documentSources.updateSeries).toHaveBeenLastCalledWith('series-1', { name: 'Credit card' });
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();
    await openSettingsSection('Monitoring');
    expect(screen.getByRole('heading', { name: 'Schedule settings' })).toBeInTheDocument();
  });

  it('jumps to sections in the selected schedule without discarding edits', async () => {
    renderPage();
    await openSettingsSection('Recognition');
    const convention = await screen.findByLabelText('How should a covered date range be labeled?');
    fireEvent.change(convention, { target: { value: 'end_date' } });
    await openSettingsSection('Monitoring');
    await openSettingsSection('Recognition');
    expect(screen.getByLabelText('How should a covered date range be labeled?')).toHaveValue('end_date');
    expect(screen.getByRole('tab', { name: /Recognition, unsaved changes/i })).toBeInTheDocument();
  });

  it('links a Tyrion payee and Monarch category to the series', async () => {
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue({
      ...series, tyrion_payee_ref: 'payee-1', tyrion_payee_name: 'City Power', monarch_category_id: 'cat-1', monarch_category_name: 'Gas & Electric',
    });
    renderPage();
    await openSettingsSection('Payment');
    await screen.findByRole('option', { name: 'City Power' });
    fireEvent.change(screen.getByLabelText('Tyrion payee'), { target: { value: 'payee-1' } });
    fireEvent.change(screen.getByLabelText('Monarch category'), { target: { value: 'cat-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', {
      tyrion_payee_ref: 'payee-1', monarch_category_id: 'cat-1', monarch_category_name: 'Gas & Electric',
    }));
    expect(await screen.findByText('Payment settings saved.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save payment settings' })).toBeDisabled();
  });

  it('saves payment intent separately from schedule settings', async () => {
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue({ ...series, paid_from_account_id: 'account-1', expected_payment_mode: 'autopay' });
    renderPage();
    await openSettingsSection('Payment');
    const paidFrom = await screen.findByLabelText('Paid From');
    await screen.findByRole('option', { name: /checking.*1234/i });
    fireEvent.change(paidFrom, { target: { value: 'account-1' } });
    fireEvent.change(screen.getByLabelText('Expected payment mode'), { target: { value: 'autopay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', {
      paid_from_account_id: 'account-1', expected_payment_mode: 'autopay',
    }));
    expect(await screen.findByText('Payment settings saved.')).toBeInTheDocument();
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();
  });

  it('suggests a recorded Paid From account and changes nothing until it is saved', async () => {
    vi.mocked(endpoints.documentSources.paidFromSuggestion).mockResolvedValue({
      accounts: [
        { account_id: 'account-1', account_display_name: 'Checking', account_last_four: '1234', transactions: [{ transaction_date: '2026-01-05', document_ids: [1] }] },
        { account_id: null, account_display_name: 'Old Card', account_last_four: null, transactions: [{ transaction_date: null, document_ids: [2] }] },
      ],
      unidentified_count: 0,
    });
    renderPage();
    await openSettingsSection('Payment');
    await screen.findByRole('option', { name: /checking.*1234/i });
    fireEvent.click(screen.getByRole('button', { name: 'Find from recorded payments' }));
    expect(await screen.findByText(/name more than one account/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Use Old Card/ })).not.toBeInTheDocument();
    expect(screen.getByLabelText('Paid From')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Use Checking · ending 1234' }));
    expect(screen.getByLabelText('Paid From')).toHaveValue('account-1');
    expect(screen.getByRole('button', { name: 'Save payment settings' })).toBeEnabled();
    expect(endpoints.documentSources.updateSeries).not.toHaveBeenCalled();
  });

  it('does not treat an empty recorded-payment lookup as proof of no payment', async () => {
    vi.mocked(endpoints.documentSources.paidFromSuggestion)
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ accounts: [], unidentified_count: 0 });
    renderPage();
    await openSettingsSection('Payment');
    const find = await screen.findByRole('button', { name: 'Find from recorded payments' });
    fireEvent.click(find);
    expect(await screen.findByText(/Recorded payments could not be checked: Offline/)).toBeInTheDocument();
    fireEvent.click(find);
    expect(await screen.findByText(/This does not mean nothing was paid/)).toBeInTheDocument();
  });

  it('saves not-applicable payment mode separately from an unset mode', async () => {
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue({
      ...series, expected_payment_mode: 'not_applicable',
    });
    renderPage();
    await openSettingsSection('Payment');
    fireEvent.change(await screen.findByLabelText('Expected payment mode'), { target: { value: 'not_applicable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', {
      expected_payment_mode: 'not_applicable',
    }));
    expect(await screen.findByText('Payment settings saved.')).toBeInTheDocument();
  });

  it('disables the payment source for not applicable and restores it before saving', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, paid_from_account_id: 'account-1', expected_payment_mode: 'manual' }]);
    vi.mocked(endpoints.documentSources.paidFromSuggestion).mockResolvedValue({
      accounts: [{ account_id: 'account-1', account_display_name: 'Checking', account_last_four: '1234', transactions: [] }],
      unidentified_count: 0,
    });
    renderPage();
    await openSettingsSection('Payment');
    const mode = await screen.findByLabelText('Expected payment mode');
    const paidFrom = screen.getByLabelText('Paid From');
    await screen.findByRole('option', { name: /checking.*1234/i });
    expect(mode.compareDocumentPosition(paidFrom) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Find from recorded payments' }));
    await screen.findByText('Selected in Paid From');

    fireEvent.change(mode, { target: { value: 'not_applicable' } });
    expect(paidFrom).toBeDisabled();
    expect(paidFrom).toHaveValue('');
    expect(paidFrom).toHaveAccessibleDescription(/No payment required/);
    expect(screen.getByRole('button', { name: 'Find from recorded payments' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Use Checking · ending 1234' })).toBeDisabled();
    fireEvent.change(mode, { target: { value: 'manual' } });
    expect(paidFrom).toBeEnabled();
    expect(paidFrom).toHaveValue('account-1');
    expect(screen.getByRole('button', { name: 'Save payment settings' })).toBeDisabled();
    expect(endpoints.documentSources.updateSeries).not.toHaveBeenCalled();
  });

  it('clears the saved payment source only when not applicable is saved', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, paid_from_account_id: 'account-1', expected_payment_mode: 'manual' }]);
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue({
      ...series, paid_from_account_id: null, expected_payment_mode: 'not_applicable',
    });
    renderPage();
    await openSettingsSection('Payment');
    const mode = await screen.findByLabelText('Expected payment mode');
    await screen.findByRole('option', { name: /checking.*1234/i });
    fireEvent.change(mode, { target: { value: 'not_applicable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Discard payment changes' }));
    expect(mode).toHaveValue('manual');
    expect(screen.getByLabelText('Paid From')).toHaveValue('account-1');

    fireEvent.change(mode, { target: { value: 'not_applicable' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', {
      expected_payment_mode: 'not_applicable', paid_from_account_id: null,
    }));
    expect(await screen.findByText('Payment settings saved.')).toBeInTheDocument();
    fireEvent.change(mode, { target: { value: 'manual' } });
    expect(screen.getByLabelText('Paid From')).toHaveValue('');
  });

  it('allows clearing a previously saved account when the mode is already not applicable', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, paid_from_account_id: 'account-1', expected_payment_mode: 'not_applicable' }]);
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue({
      ...series, paid_from_account_id: null, expected_payment_mode: 'not_applicable',
    });
    renderPage();
    await openSettingsSection('Payment');
    expect(await screen.findByLabelText('Paid From')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Discard payment changes' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save payment settings' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', { paid_from_account_id: null }));
  });

  it('preserves a stale account and allows clearing it when discovery fails', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, paid_from_account_id: 'stale' }]);
    vi.mocked(endpoints.documentSources.externalSignals).mockRejectedValue(new Error('Offline'));
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue(series);
    renderPage();
    await openSettingsSection('Payment');
    expect(await screen.findByText(/Tyrion accounts could not be loaded/)).toHaveTextContent('Offline');
    expect(screen.getByLabelText('Paid From')).toHaveValue('stale');
    fireEvent.change(screen.getByLabelText('Paid From'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', { paid_from_account_id: null }));
  });
  it('records a convention for the series schedule', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...first, covered_period_convention: 'end_date' },
    });
    renderPage();
    await openSettingsSection('Recognition');
    const form = document.getElementById('schedule-recognition')!;
    expect(within(form).getByLabelText('How should a covered date range be labeled?')).toHaveValue('');
    fireEvent.change(within(form).getByLabelText('How should a covered date range be labeled?'), { target: { value: 'end_date' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      covered_period_convention: 'end_date',
    }));
  });

  it.each(['suggested', 'retired'] as const)('explicitly confirms a %s schedule without changing its other policy', async (status) => {
    const schedule = { ...first, status };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule, migration_review_required: true }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...schedule, status: 'confirmed' }, migration_review_required: true,
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Schedule status'), { target: { value: 'confirmed' } });
    expect(screen.getByText(/can resume its configured monitoring/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', { status: 'confirmed' }));
    expect(await screen.findByText(/Monitoring is paused/)).toBeInTheDocument();
    expect(endpoints.documentSources.completeSeriesMigrationReview).not.toHaveBeenCalled();
  });

  it('requires a cadence to confirm an incomplete suggestion and retains edits after an error', async () => {
    const schedule = { ...first, status: 'suggested' as const, cadence: null };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule)
      .mockRejectedValueOnce(new Error('Schedule conflicts with a pending review'))
      .mockResolvedValueOnce({ ...series, schedule: { ...first, status: 'confirmed' } });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Schedule status'), { target: { value: 'confirmed' } });
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add cadence' }));
    fireEvent.change(screen.getByLabelText('Expected near day'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Schedule conflicts with a pending review');
    expect(screen.getByLabelText('Schedule status')).toHaveValue('confirmed');
    expect(screen.getByLabelText('Expected near day')).toHaveValue(12);
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument();
    expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenLastCalledWith('series-1', {
      status: 'confirmed',
      cadence: { frequency: 'monthly', expected_day: 12, availability_delay_days: 0, grace_period_days: 0 },
    });
  });

  it('requires an availability window to confirm an incomplete one-off suggestion', async () => {
    const schedule = { ...first, expectation_mode: 'one_off' as const, status: 'suggested' as const, cadence: null, calendar_rule: null, monitoring_mode: 'none' as const };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({ ...series, schedule });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Schedule status'), { target: { value: 'confirmed' } });
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add availability window' }));
    fireEvent.change(screen.getByLabelText('Availability window starts'), { target: { value: '2026-03-01' } });
    fireEvent.change(screen.getByLabelText('Availability window ends'), { target: { value: '2026-03-31' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      status: 'confirmed',
      calendar_rule: { rule_type: 'one_off', occurrence_id: 'series-1-one-off', due_start: '2026-03-01', due_end: '2026-03-31', occurrence_status: 'pending' },
    }));
  });

  it('loads the series schedule and patches only edited fields', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: second, schedule_review_required: true }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule)
      .mockResolvedValueOnce({
        ...series, schedule_updated_at: '2026-12-29T00:00:00Z',
        schedule: { ...second, cadence: { ...second.cadence!, expected_day: 20 } }, schedule_review_required: true,
      })
      .mockResolvedValueOnce({
        ...series, schedule_updated_at: '2026-12-30T00:00:00Z',
        schedule: { ...second, cadence: { ...second.cadence!, expected_day: 20 },
          fulfillment_rule: { ...second.fulfillment_rule!, match_kind: false } }, schedule_review_required: true,
      });
    renderPage();
    await screen.findByRole('heading', { name: 'Schedule settings' });
    const annual = document.getElementById('schedule-monitoring')!;
    expect(screen.getByText(/Needs schedule review/)).toBeInTheDocument();
    expect(within(annual).getByLabelText('One expected month')).toHaveValue('');
    fireEvent.change(within(annual).getByLabelText('Expected near day'), { target: { value: '20' } });
    fireEvent.click(within(annual).getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenNthCalledWith(1, 'series-1', series.schedule_updated_at, {
      cadence: { frequency: 'annual', expected_day: 20, availability_delay_days: 4, grace_period_days: 9 },
    }));
    await openSettingsSection('Recognition');
    const recognition = document.getElementById('schedule-recognition')!;
    expect(screen.getByText(/cannot currently verify document kind or covered period/i)).toBeInTheDocument();
    fireEvent.click(within(recognition).getByLabelText('Require matching document kind'));
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenNthCalledWith(2, 'series-1', '2026-12-29T00:00:00Z', {
      fulfillment_rule: { match_series: true, match_kind: false, match_calendar_period: true, required_tag_ids: [42], required_document_type_id: 12 },
    }));
    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument();
    expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('link', { name: /back to series/i })).toHaveAttribute('href', '/coverage/series/series-1');
  });

  it('requires an explicit anchor for a frequency change and preserves other cadence fields', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...first, cadence: { ...first.cadence!, frequency: 'quarterly', anchor: { version: 1, month: 5 } } },
      schedule_review_required: false,
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Frequency'), { target: { value: 'quarterly' } });
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      cadence: { ...first.cadence, frequency: 'quarterly', anchor: { version: 1, month: 5 } },
    }));
    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument();
  });

  it('explains and previews quarterly timing when correcting a saved schedule', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{
      ...series, schedule: { ...first, cadence: { ...first.cadence!, frequency: 'quarterly', expected_day: 31, availability_delay_days: 0, anchor: { version: 1, month: 1 } } },
    }]);
    renderPage();
    expect(await screen.findByText(/expected window starts July 31, 2026/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '3' } });
    expect(screen.getByText(/expected window starts September 30, 2026/)).toBeInTheDocument();
  });

  it('saves a six-month schedule with a confirmed expected month', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...first, cadence: { ...first.cadence!, frequency: 'semi_annual', anchor: { version: 1, month: 11 } } },
      schedule_review_required: false,
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Frequency'), { target: { value: 'semi_annual' } });
    expect(screen.getByText(/Calendar half-years end in June and December/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '11' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      cadence: { ...first.cadence, frequency: 'semi_annual', anchor: { version: 1, month: 11 } },
    }));
  });

  it('confirms an unanchored legacy schedule without changing its other policy', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: second, schedule_review_required: true }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...second, cadence: { ...second.cadence!, anchor: { version: 1, month: 11 } } }, schedule_review_required: false,
    });
    renderPage();
    expect(await screen.findByText(/Needs schedule review/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '11' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      cadence: { ...second.cadence, anchor: { version: 1, month: 11 } },
    }));
    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument();
    expect(screen.queryByText(/Needs schedule review/)).not.toBeInTheDocument();
  });

  it('restores a saved anchor when switching back to the original frequency', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([
      { ...series, schedule: { ...second, cadence: { ...second.cadence!, anchor: { version: 1, month: 8 } } }, schedule_review_required: false },
    ]);
    renderPage();
    const frequency = await screen.findByLabelText('Frequency');
    fireEvent.change(frequency, { target: { value: 'quarterly' } });
    expect(screen.getByLabelText('One expected month')).toHaveValue('');
    fireEvent.change(frequency, { target: { value: 'annual' } });
    expect(screen.getByLabelText('One expected month')).toHaveValue('8');
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
  });

  it('switches between annual subscription and twice-monthly timing without mixing their fields', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{
      ...series,
      schedule: { ...second, cadence: { ...second.cadence!, anchor: { version: 1, month: 8 }, annual_period_timing: 'start' } },
    }]);
    renderPage();
    const frequency = await screen.findByLabelText('Frequency');
    fireEvent.change(frequency, { target: { value: 'semi_monthly' } });
    expect(screen.getByLabelText('Expected payday 1')).toHaveValue(1);
    expect(screen.getByLabelText('Expected payday 2')).toHaveValue(15);
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenCalledWith(
      'series-1', series.schedule_updated_at,
      { cadence: { ...second.cadence, frequency: 'semi_monthly', expected_days: [1, 15] } },
    ));
  });

  it('does not offer anchor confirmation for a legacy quarter rule', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([
      { ...series, schedule: { ...second, calendar_rule: { rule_type: 'quarter' } }, schedule_review_required: true },
    ]);
    renderPage();
    expect(await screen.findByText(/legacy quarter rule is not used/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('One expected month')).not.toBeInTheDocument();
  });

  it('removes a legacy quarter rule only after selecting an explicit anchor', async () => {
    const schedule = { ...second, calendar_rule: { rule_type: 'quarter', expected_quarter: 1 } };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule, schedule_review_required: true }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...schedule, calendar_rule: null, cadence: { ...second.cadence!, anchor: { version: 1, month: 4 } } },
    });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove legacy quarter rule' }));
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '4' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      calendar_rule: null, cadence: { ...second.cadence, anchor: { version: 1, month: 4 } },
    }));
  });

  it('creates a schedule on an unscheduled series with monitoring off', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([series]);
    vi.mocked(endpoints.documentSources.createSeriesSchedule).mockResolvedValue({ ...series, schedule: first });
    renderPage();
    const monitoring = await screen.findByRole('tabpanel', { name: 'Monitoring' });
    expect(within(monitoring).getByText('No schedule configured')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(endpoints.documentSources.createSeriesSchedule).toHaveBeenCalledWith('series-1', expect.objectContaining({
      expectation_mode: 'recurring', monitoring_mode: 'none',
    })));
    expect(await screen.findByRole('heading', { name: 'Schedule settings' })).toBeInTheDocument();
  });

  it.each([
    ['quarterly', '3', 'March, June, September, December'],
    ['semi_annual', '6', 'June, December'],
  ])('defaults new %s schedules to calendar period ends', async (frequency, anchor, months) => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([series]);
    vi.mocked(endpoints.documentSources.createSeriesSchedule).mockResolvedValue({ ...series, schedule: first });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Frequency'), { target: { value: frequency } });
    expect(screen.getByLabelText('One expected month')).toHaveValue(anchor);
    expect(screen.getByText(`Expected months: ${months}.`, { exact: false })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(endpoints.documentSources.createSeriesSchedule).toHaveBeenCalledWith('series-1', expect.objectContaining({
      cadence: expect.objectContaining({ frequency, anchor: { version: 1, month: Number(anchor) } }),
    })));
  });

  it('creates twice-monthly schedules with two pay days', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([series]);
    vi.mocked(endpoints.documentSources.createSeriesSchedule).mockResolvedValue({ ...series, schedule: first });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Frequency'), { target: { value: 'semi_monthly' } });
    fireEvent.change(screen.getByLabelText('Expected payday 1'), { target: { value: '1' } });
    fireEvent.change(screen.getByLabelText('Expected payday 2'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(endpoints.documentSources.createSeriesSchedule).toHaveBeenCalledWith('series-1', expect.objectContaining({
      cadence: expect.objectContaining({ frequency: 'semi_monthly', expected_days: [1, 15] }),
    })));
  });

  it('creates biweekly schedules from a selected first payday', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([series]);
    vi.mocked(endpoints.documentSources.createSeriesSchedule).mockResolvedValue({ ...series, schedule: first });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Frequency'), { target: { value: 'biweekly' } });
    fireEvent.change(screen.getByLabelText('First expected payday'), { target: { value: '2026-01-02' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(endpoints.documentSources.createSeriesSchedule).toHaveBeenCalledWith('series-1', expect.objectContaining({
      cadence: expect.objectContaining({ frequency: 'biweekly', start_date: '2026-01-02' }),
    })));
  });

  it('creates a one-time schedule with an explicit availability window', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([series]);
    vi.mocked(endpoints.documentSources.createSeriesSchedule).mockResolvedValue({ ...series, schedule: first });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Schedule type'), { target: { value: 'one_off' } });
    fireEvent.change(screen.getByLabelText('Availability window starts'), { target: { value: '2026-03-01' } });
    fireEvent.change(screen.getByLabelText('Availability window ends'), { target: { value: '2026-03-31' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create schedule' }));
    await waitFor(() => expect(endpoints.documentSources.createSeriesSchedule).toHaveBeenCalledWith(
      'series-1', expect.objectContaining({
        expectation_mode: 'one_off',
        calendar_rule: expect.objectContaining({ due_start: '2026-03-01', due_end: '2026-03-31' }),
      }),
    ));
  });

  it('shows migration review errors and allows retry', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: first, migration_review_required: true }]);
    vi.mocked(endpoints.documentSources.completeSeriesMigrationReview)
      .mockRejectedValueOnce(new Error('Resolve nonmember matches'))
      .mockResolvedValueOnce({ ...series, schedule: first, migration_review_required: false });
    renderPage();
    expect(await screen.findByText(/Monitoring is paused/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Complete migration review' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Resolve nonmember matches');
    fireEvent.click(screen.getByRole('button', { name: 'Complete migration review' }));
    await waitFor(() => expect(screen.queryByText(/Monitoring is paused/)).not.toBeInTheDocument());
  });

  it('only deletes a migrated series after explicit confirmation', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: first, migration_review_required: true }]);
    vi.mocked(endpoints.documentSources.discardMigratedSeries).mockResolvedValue(undefined);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValueOnce(true);
    renderPage();
    const button = await screen.findByRole('button', { name: 'Delete migrated series' });
    fireEvent.click(button);
    expect(endpoints.documentSources.discardMigratedSeries).not.toHaveBeenCalled();
    fireEvent.click(button);
    await waitFor(() => expect(endpoints.documentSources.discardMigratedSeries).toHaveBeenCalledWith('series-1'));
    confirm.mockRestore();
  });

  it('preserves other calendar rule fields when changing a tax-year schedule', async () => {
    const tax = { ...first, calendar_rule: { rule_type: 'tax_year', expected_month: 2, tax_year_offset: -1 }, acquisition_notes: null };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: tax }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({ ...series, schedule: { ...tax, calendar_rule: { ...tax.calendar_rule, expected_month: 3 } } });
    renderPage();
    const month = await screen.findByLabelText('Expected month');
    expect(screen.getByText(/calendar rule sets the availability window instead of using cadence grace/i)).toBeInTheDocument();
    fireEvent.change(month, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      calendar_rule: { rule_type: 'tax_year', expected_month: 3, tax_year_offset: -1 },
    }));
  });

  it('updates the example when the title template changes and preserves other policy', async () => {
    const titled = {
      ...first,
      title_convention: { template: '{correspondent} - {period}', date_basis: 'document_date', example: 'Original example', extra: 'preserve me' },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: titled }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...titled, title_convention: { ...titled.title_convention, template: '{kind} - {period}', example: 'Statement - 2026-01' } },
    });
    renderPage();
    await openSettingsSection('Monitoring');
    expect(screen.getByText(/stored cadence grace is 9 days; the schedule grace is 7 days/i)).toHaveTextContent(/adds cadence grace.*then adds schedule grace/i);
    await openSettingsSection('Naming & filing');
    const form = document.getElementById('schedule-filing')!;
    expect(within(form).getByLabelText('Example title')).toHaveValue('Original example');
    fireEvent.change(within(form).getByLabelText('Paperless title convention'), { target: { value: '{kind} - {period}' } });
    expect(within(form).getByLabelText('Example title')).toHaveValue('Statement - 2026-01');
    fireEvent.click(within(form).getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      title_convention: { template: '{kind} - {period}', date_basis: 'document_date', example: 'Statement - 2026-01', extra: 'preserve me' },
    }));
  });

  it('saves optional recurring-series date bounds with the cadence', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: {
        ...first,
        cadence: { ...first.cadence!, start_date: '2026-03-10', end_date: '2026-04-05' },
      },
    });
    renderPage();
    await screen.findByRole('heading', { name: 'Schedule settings' });
    const form = document.getElementById('schedule-monitoring')!;
    expect(within(form).getByLabelText('Series start date')).toHaveValue('');
    expect(within(form).getByLabelText('Series end date')).toHaveValue('');
    fireEvent.change(within(form).getByLabelText('Series start date'), { target: { value: '2026-03-10' } });
    fireEvent.change(within(form).getByLabelText('Series end date'), { target: { value: '2026-04-05' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      cadence: { ...first.cadence, start_date: '2026-03-10', end_date: '2026-04-05' },
    }));
  });

  it('adds a missing title convention without touching other policy', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({ ...series, schedule: first });
    renderPage();
    await openSettingsSection('Naming & filing');
    fireEvent.click(await screen.findByRole('button', { name: 'Add title convention' }));
    fireEvent.change(screen.getByLabelText('Paperless title convention'), { target: { value: '{kind} - {period}' } });
    expect(screen.getByLabelText('Example title')).toHaveValue('Statement - 2026-01');
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: 'My example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      title_convention: { template: '{kind} - {period}', date_basis: 'period', example: 'My example' },
    }));
  });

  it('uses the year when adding and editing an annual title convention', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: second }]);
    renderPage();
    await openSettingsSection('Naming & filing');
    fireEvent.click(await screen.findByRole('button', { name: 'Add title convention' }));
    expect(screen.getByLabelText('Example title')).toHaveValue('2026 - Checking');
    fireEvent.change(screen.getByLabelText('Paperless title convention'), { target: { value: '{kind} - {period}' } });
    expect(screen.getByLabelText('Example title')).toHaveValue('Statement - 2026');
  });

  it('blocks an oversized generated example until corrected', async () => {
    renderPage();
    await openSettingsSection('Naming & filing');
    fireEvent.click(await screen.findByRole('button', { name: 'Add title convention' }));
    fireEvent.change(screen.getByLabelText('Paperless title convention'), { target: { value: `{period} ${'x'.repeat(125)}` } });
    expect(screen.getByRole('alert')).toHaveTextContent('exceeds 128 characters');
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: 'Short example' } });
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeEnabled();
  });

  it('uses the series name and has no separate schedule name field', async () => {
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Checking' })).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Monitoring' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.queryByLabelText('Schedule name')).not.toBeInTheDocument();
    expect(screen.queryByText('Monthly statement')).not.toBeInTheDocument();
  });

  it('retries failed loading and retains failed edits for retry', async () => {
    vi.mocked(endpoints.documentSources.series).mockRejectedValueOnce(new Error('Offline'));
    vi.mocked(endpoints.documentSources.updateSeriesScheduleGuarded).mockRejectedValueOnce(new Error('Save failed')).mockResolvedValueOnce({ ...series, schedule: { ...first, acquisition_notes: 'New guidance' } });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await openSettingsSection('Acquisition & retrieval');
    const form = document.getElementById('schedule-acquisition')!;
    fireEvent.change(within(form).getByLabelText('Retrieval guidance'), { target: { value: 'New guidance' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save this schedule' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Save failed');
    expect(within(form).getByLabelText('Retrieval guidance')).toHaveValue('New guidance');
    fireEvent.click(within(form).getByRole('button', { name: 'Save this schedule' }));
    expect(await within(form).findByText('Schedule saved.')).toBeInTheDocument();
    expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenLastCalledWith(
      'series-1', series.schedule_updated_at, { acquisition_notes: 'New guidance' },
    );
  });

  it('saves acquisition details on this series without creating a shared source', async () => {
    const acquisition = { channel: 'email_manual', delivery_mode: 'pull', instructions: null, portal_url: 'https://mail.example' };
    vi.mocked(endpoints.documentSources.updateSeriesScheduleGuarded).mockResolvedValueOnce({
      ...series, schedule: { ...first, acquisition },
    });
    renderPage();
    await openSettingsSection('Acquisition & retrieval');
    fireEvent.change(await screen.findByLabelText('How do you receive this document?'), { target: { value: 'email_manual' } });
    fireEvent.change(screen.getByLabelText('Portal URL (optional)'), { target: { value: 'https://mail.example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenCalledWith(
      'series-1', series.schedule_updated_at, { acquisition, acquisition_source_id: null },
    ));
    expect(endpoints.documentSources.createAcquisitionSource).not.toHaveBeenCalled();
  });

  it('saves only the active subsection and preserves an invalid filing draft', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...first, status: 'dismissed' },
    });
    renderPage();
    await openSettingsSection('Naming & filing');
    fireEvent.click(await screen.findByRole('button', { name: 'Add title convention' }));
    const title = screen.getByLabelText('Paperless title convention');
    fireEvent.change(title, { target: { value: '{period} - {tag_missing}' } });
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();

    await openSettingsSection('Monitoring');
    fireEvent.change(screen.getByLabelText('Schedule status'), { target: { value: 'dismissed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenCalledWith(
      'series-1', series.schedule_updated_at, { status: 'dismissed' },
    ));
    expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', { status: 'dismissed' });

    await openSettingsSection('Naming & filing');
    expect(screen.getByLabelText('Paperless title convention')).toHaveValue('{period} - {tag_missing}');
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
  });

  it('discards recognition edits without discarding acquisition drafts', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...first, acquisition_notes: 'Keep this retrieval note' },
    });
    renderPage();
    await openSettingsSection('Recognition');
    fireEvent.change(await screen.findByLabelText('How should a covered date range be labeled?'), { target: { value: 'end_date' } });
    await openSettingsSection('Acquisition & retrieval');
    const guidance = await screen.findByLabelText('Retrieval guidance');
    fireEvent.change(guidance, { target: { value: 'Keep this retrieval note' } });
    await openSettingsSection('Recognition');
    fireEvent.click(screen.getByRole('button', { name: 'Discard changes' }));
    expect(screen.getByLabelText('How should a covered date range be labeled?')).toHaveValue('');

    await openSettingsSection('Acquisition & retrieval');
    expect(screen.getByLabelText('Retrieval guidance')).toHaveValue('Keep this retrieval note');
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenCalledWith(
      'series-1', series.schedule_updated_at, { acquisition_notes: 'Keep this retrieval note' },
    ));
    expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', { acquisition_notes: 'Keep this retrieval note' });
  });

  it('keeps a series acquisition draft across a different subsection save', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...series, schedule: { ...first, status: 'dismissed' },
    });
    renderPage();
    await openSettingsSection('Acquisition & retrieval');
    const url = await screen.findByLabelText('Portal URL (optional)');
    fireEvent.change(url, { target: { value: 'not a URL' } });
    fireEvent.change(screen.getByLabelText('Retrieval guidance'), { target: { value: 'Keep this draft' } });
    await openSettingsSection('Monitoring');
    fireEvent.change(screen.getByLabelText('Schedule status'), { target: { value: 'dismissed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenCalledWith(
      'series-1', series.schedule_updated_at, { status: 'dismissed' },
    ));
    expect(endpoints.documentSources.createAcquisitionSource).not.toHaveBeenCalled();

    await openSettingsSection('Acquisition & retrieval');
    expect(screen.getByLabelText('Portal URL (optional)')).toHaveValue('not a URL');
    expect(screen.getByLabelText('Retrieval guidance')).toHaveValue('Keep this draft');
  });

  it('shows a schedule conflict without losing the draft', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockRejectedValueOnce(new Error('Schedule revision conflict'));
    renderPage();
    fireEvent.change(await screen.findByLabelText('Schedule status'), { target: { value: 'dismissed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Schedule revision conflict');
    expect(screen.getByLabelText('Schedule status')).toHaveValue('dismissed');
    expect(screen.getByRole('button', { name: 'Discard changes' })).toBeEnabled();
  });

  it('recovers a schedule conflict with the latest revision while keeping drafts in other sections', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockRejectedValueOnce(new Error('Schedule revision conflict'));
    renderPage();
    await openSettingsSection('Acquisition & retrieval');
    fireEvent.change(screen.getByLabelText('Retrieval guidance'), { target: { value: 'Keep my draft' } });
    await openSettingsSection('Monitoring');
    fireEvent.change(screen.getByLabelText('Schedule status'), { target: { value: 'dismissed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Schedule revision conflict');

    const latest = { ...series, schedule_updated_at: '2026-12-29T00:00:00Z',
      schedule: { ...first, status: 'retired' as const, grace_period_days: 12, acquisition_notes: 'Another saved note' } };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([latest]);
    fireEvent.click(screen.getByRole('button', { name: 'Reload saved schedule; keep drafts' }));
    expect(await screen.findByText(/All unsaved schedule edits were kept/)).toBeInTheDocument();
    expect(screen.getByLabelText('Schedule status')).toHaveValue('dismissed');
    expect(screen.getByLabelText('Schedule grace period (days)')).toHaveValue(12);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue({
      ...latest, schedule: { ...latest.schedule, status: 'dismissed' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenLastCalledWith(
      series.id, latest.schedule_updated_at, { status: 'dismissed' },
    ));
    await screen.findByText('Schedule saved.');
    await openSettingsSection('Acquisition & retrieval');
    expect(screen.getByLabelText('Retrieval guidance')).toHaveValue('Keep my draft');
  });

  it('leaves schedule drafts intact when reloading a conflict fails', async () => {
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockRejectedValueOnce(new Error('Conflict'));
    renderPage();
    fireEvent.change(await screen.findByLabelText('Schedule status'), { target: { value: 'dismissed' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await screen.findByRole('alert');
    vi.mocked(endpoints.documentSources.series).mockRejectedValue(new Error('Offline'));
    fireEvent.click(screen.getByRole('button', { name: 'Reload saved schedule; keep drafts' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    expect(screen.getByLabelText('Schedule status')).toHaveValue('dismissed');
    expect(endpoints.documentSources.updateSeriesScheduleGuarded).toHaveBeenCalledTimes(1);
  });

  it('allows changing the document kind after series creation', async () => {
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue({ ...series, kind: 'invoice' });
    renderPage();
    await openSettingsSection('General');
    fireEvent.change(screen.getByLabelText('Document kind'), { target: { value: 'invoice' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save series settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', {
      name: 'Checking',
      kind: 'invoice',
    }));
  });

  it('keeps the embedded panel free of standalone chrome and reports saved series changes', async () => {
    const onSeriesChanged = vi.fn();
    render(<MemoryRouter initialEntries={['/embedded']}><Routes>
      <Route path="/embedded" element={<SeriesSettingsPanel seriesId="series-1" embedded onSeriesChanged={onSeriesChanged} />} />
    </Routes></MemoryRouter>);
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue({ ...series, name: 'Renamed checking' });
    expect(await screen.findByLabelText('Series name')).toHaveValue('Checking');
    expect(screen.queryByRole('heading', { name: 'Checking' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /back to series/i })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Series name'), { target: { value: 'Renamed checking' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save series name' }));
    await waitFor(() => expect(onSeriesChanged).toHaveBeenCalledWith(expect.objectContaining({
      id: 'series-1', name: 'Renamed checking',
    })));
  });

  it('supports roving keyboard navigation between settings tabs', async () => {
    renderPage();
    const monitoring = await screen.findByRole('tab', { name: 'Monitoring' });
    await waitFor(() => expect(monitoring).toHaveAttribute('aria-selected', 'true'));
    act(() => monitoring.focus());
    fireEvent.keyDown(monitoring, { key: 'ArrowRight' });
    expect(screen.getByRole('tab', { name: 'Recognition' })).toHaveAttribute('aria-selected', 'true');
    expect(document.getElementById('settings-panel-monitoring')).toHaveAttribute('hidden');
  });
});
