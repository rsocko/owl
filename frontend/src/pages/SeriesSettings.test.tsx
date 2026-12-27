import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import type { DocumentExpectation, DocumentSeries } from '../lib/documentSources';
import SeriesSettings from './SeriesSettings';

vi.mock('../lib/api', () => ({
  endpoints: { documentSources: { series: vi.fn(), expectations: vi.fn(), acquisitionSources: vi.fn(), updateExpectation: vi.fn(), externalSignals: vi.fn(), updateSeries: vi.fn() } },
}));

const series: DocumentSeries = {
  id: 'series-1', source_correspondent_id: 41, name: 'Checking', kind: 'statement',
  document_ids: [1, 2], membership_revision: 3, created_at: '', updated_at: '',
};
const first: DocumentExpectation = {
  id: 'first', source_correspondent_id: 41, series_id: 'series-1', name: 'Monthly statement',
  kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
  cadence: { frequency: 'monthly', expected_day: 15, availability_delay_days: 4, grace_period_days: 9 },
  importance: 'important', monitoring_mode: 'presence', grace_period_days: 7,
  fulfillment_rule: { match_series: true, match_kind: true, match_calendar_period: true, required_tag_ids: [42], required_document_type_id: 12 },
  acquisition_source_id: 'portal', acquisition_notes: 'Download securely',
  evidence: { source: 'user', reason_codes: ['reviewed'], sample_size: 2 },
};
const second: DocumentExpectation = { ...first, id: 'second', name: 'Annual statement', cadence: { ...first.cadence!, frequency: 'annual' }, schedule_review_required: true };

function renderPage() {
  return render(<MemoryRouter initialEntries={['/settings/series-1']}><Routes>
    <Route path="/settings/:seriesId" element={<SeriesSettings />} />
    <Route path="/coverage/series/:seriesId" element={<p>Series membership</p>} />
  </Routes></MemoryRouter>);
}

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(endpoints.documentSources.series).mockResolvedValue([series]);
  vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([first, second]);
  vi.mocked(endpoints.documentSources.acquisitionSources).mockResolvedValue([{ id: 'portal', channel: 'portal_manual', delivery_mode: 'pull' }]);
  vi.mocked(endpoints.documentSources.externalSignals).mockResolvedValue([{ id: 'account-1', active: true, kind: 'accountStatementCandidate', account_name: 'Checking', account_last_four: '1234' }]);
});

describe('Series settings', () => {
  it('creates a title convention for one schedule without rewriting documents', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([first]);
    const convention = { template: '{period} - {series}', date_basis: 'period', example: '2026-01 - Checking' };
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({ ...first, title_convention: convention });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Add title convention' }));
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: convention.example } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('first', { title_convention: convention }));
    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument();
  });

  it('removes a title convention only when the schedule is saved', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([{
      ...first, title_convention: { template: '{period}', date_basis: 'period', example: '2026-01' },
    }]);
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({ ...first, title_convention: null });
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove title convention' }));
    expect(endpoints.documentSources.updateExpectation).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('first', { title_convention: null }));
  });

  it('configures a tag placeholder and prevents saving an incomplete binding', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([{ ...first,
      title_convention: { template: '{period}', date_basis: 'period', example: '2026-01' },
    }]);
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue(first);
    renderPage();
    fireEvent.change(await screen.findByLabelText('Paperless title convention'), { target: { value: '{period} - {tag_form}' } });
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.click(screen.getByText('Tag-derived placeholders'));
    fireEvent.click(screen.getByRole('button', { name: 'Add tag placeholder' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'form' } });
    fireEvent.change(screen.getByLabelText('Parent tag path'), { target: { value: 'Tax Form' } });
    fireEvent.change(screen.getByLabelText('Insert'), { target: { value: 'full_path' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('first', {
      title_convention: {
        template: '{period} - {tag_form}', date_basis: 'period', example: '2026-01',
        tag_bindings: [{ name: 'form', parent: 'Tax Form', mode: 'full_path' }],
      },
    }));
  });

  it('renames only the series and retains the edit if saving fails', async () => {
    vi.mocked(endpoints.documentSources.updateSeries)
      .mockRejectedValueOnce(new Error('Offline'))
      .mockResolvedValueOnce({ ...series, name: 'Credit card' });
    renderPage();
    const name = await screen.findByLabelText('Series name');
    fireEvent.change(name, { target: { value: ' Credit card ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save series name' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    expect(name).toHaveValue(' Credit card ');
    fireEvent.click(screen.getByRole('button', { name: 'Save series name' }));
    expect(await screen.findByText('Series name saved.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Credit card' })).toBeInTheDocument();
    expect(endpoints.documentSources.updateSeries).toHaveBeenLastCalledWith('series-1', { name: 'Credit card' });
    expect(endpoints.documentSources.updateExpectation).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Monthly statement' })).toBeInTheDocument();
  });

  it('jumps to sections in the selected schedule without discarding edits', async () => {
    renderPage();
    const name = await screen.findByLabelText('Series name');
    fireEvent.change(name, { target: { value: 'New name' } });
    const target = document.getElementById('schedule-1-recognition')!;
    const scroll = vi.fn();
    target.scrollIntoView = scroll;
    fireEvent.click(screen.getByRole('button', { name: 'Annual statement: Recognition' }));
    expect(scroll).toHaveBeenCalledOnce();
    expect(name).toHaveValue('New name');
  });

  it('saves payment intent separately from schedule settings', async () => {
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue({ ...series, paid_from_account_id: 'account-1', expected_payment_mode: 'autopay' });
    renderPage();
    const paidFrom = await screen.findByLabelText('Paid From');
    await screen.findByRole('option', { name: /checking.*1234/i });
    fireEvent.change(paidFrom, { target: { value: 'account-1' } });
    fireEvent.change(screen.getByLabelText('Expected payment mode'), { target: { value: 'autopay' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', {
      paid_from_account_id: 'account-1', expected_payment_mode: 'autopay',
    }));
    expect(await screen.findByText('Payment settings saved.')).toBeInTheDocument();
    expect(endpoints.documentSources.updateExpectation).not.toHaveBeenCalled();
  });

  it('preserves a stale account and allows clearing it when discovery fails', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, paid_from_account_id: 'stale' }]);
    vi.mocked(endpoints.documentSources.externalSignals).mockRejectedValue(new Error('Offline'));
    vi.mocked(endpoints.documentSources.updateSeries).mockResolvedValue(series);
    renderPage();
    expect(await screen.findByText(/Tyrion accounts could not be loaded/)).toHaveTextContent('Offline');
    expect(screen.getByLabelText('Paid From')).toHaveValue('stale');
    fireEvent.change(screen.getByLabelText('Paid From'), { target: { value: '' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save payment settings' }));
    await waitFor(() => expect(endpoints.documentSources.updateSeries).toHaveBeenCalledWith('series-1', { paid_from_account_id: null }));
  });
  it('records a convention for one schedule without inferring one for the other', async () => {
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({
      ...second, covered_period_convention: 'end_date',
    });
    renderPage();
    const annual = (await screen.findByRole('heading', { name: 'Annual statement' })).closest('form')!;
    const monthly = screen.getByRole('heading', { name: 'Monthly statement' }).closest('form')!;
    expect(within(monthly).getByLabelText('How should a covered date range be labeled?')).toHaveValue('');
    fireEvent.change(within(annual).getByLabelText('How should a covered date range be labeled?'), { target: { value: 'end_date' } });
    fireEvent.click(within(annual).getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('second', {
      covered_period_convention: 'end_date',
    }));
    expect(within(monthly).getByLabelText('How should a covered date range be labeled?')).toHaveValue('');
  });

  it('loads source-scoped schedules independently and patches only edited fields', async () => {
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({
      ...second, cadence: { ...second.cadence!, expected_day: 20 },
      fulfillment_rule: { ...second.fulfillment_rule!, match_kind: false },
    });
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Monthly statement' })).toBeInTheDocument();
    expect(endpoints.documentSources.expectations).toHaveBeenCalledWith(41);
    const annual = screen.getByRole('heading', { name: 'Annual statement' }).closest('form')!;
    expect(within(annual).getByText(/Needs schedule review/)).toBeInTheDocument();
    expect(within(annual).getByLabelText('First due month')).toHaveValue('');
    fireEvent.change(within(annual).getByLabelText('Expected near day'), { target: { value: '20' } });
    expect(within(annual).getByText(/cannot currently verify document kind or covered period/i)).toBeInTheDocument();
    fireEvent.click(within(annual).getByLabelText('Require matching document kind'));
    fireEvent.click(within(annual).getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('second', {
      cadence: { frequency: 'annual', expected_day: 20, availability_delay_days: 4, grace_period_days: 9 },
      fulfillment_rule: { match_series: true, match_kind: false, match_calendar_period: true, required_tag_ids: [42], required_document_type_id: 12 },
    }));
    expect(await within(annual).findByText('Schedule saved.')).toBeInTheDocument();
    expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: /back to series/i })).toHaveAttribute('href', '/coverage/series/series-1');
  });

  it('requires an explicit anchor for a frequency change and preserves other cadence fields', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([first]);
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({
      ...first, cadence: { ...first.cadence!, frequency: 'quarterly', anchor: { version: 1, month: 5 } },
      schedule_review_required: false,
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Frequency'), { target: { value: 'quarterly' } });
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('First due month'), { target: { value: '5' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('first', {
      cadence: { ...first.cadence, frequency: 'quarterly', anchor: { version: 1, month: 5 } },
    }));
    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument();
  });

  it('confirms an unanchored legacy schedule without changing its other policy', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([second]);
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({
      ...second, cadence: { ...second.cadence!, anchor: { version: 1, month: 11 } }, schedule_review_required: false,
    });
    renderPage();
    expect(await screen.findByText(/Needs schedule review/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('First due month'), { target: { value: '11' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('second', {
      cadence: { ...second.cadence, anchor: { version: 1, month: 11 } },
    }));
    expect(await screen.findByText('Schedule saved.')).toBeInTheDocument();
    expect(screen.queryByText(/Needs schedule review/)).not.toBeInTheDocument();
  });

  it('restores a saved anchor when switching back to the original frequency', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([
      { ...second, cadence: { ...second.cadence!, anchor: { version: 1, month: 8 } }, schedule_review_required: false },
    ]);
    renderPage();
    const frequency = await screen.findByLabelText('Frequency');
    fireEvent.change(frequency, { target: { value: 'quarterly' } });
    expect(screen.getByLabelText('First due month')).toHaveValue('');
    fireEvent.change(frequency, { target: { value: 'annual' } });
    expect(screen.getByLabelText('First due month')).toHaveValue('8');
    expect(screen.getByRole('button', { name: 'Save this schedule' })).toBeDisabled();
  });

  it('does not offer anchor confirmation for a legacy quarter rule', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([
      { ...second, calendar_rule: { rule_type: 'quarter' } },
    ]);
    renderPage();
    expect(await screen.findByText(/legacy quarter rule needs review/i)).toBeInTheDocument();
    expect(screen.queryByLabelText('First due month')).not.toBeInTheDocument();
  });

  it('shows the empty state and links to setup without adopting other expectations', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([
      { ...first, series_id: 'other' }, { ...second, source_correspondent_id: 42 },
    ]);
    renderPage();
    expect(await screen.findByText('No schedules configured')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Configure a schedule' })).toHaveAttribute('href', '/correspondents-home/41/schedule-policy?series=series-1');
  });

  it('preserves other calendar rule fields when changing a tax-year schedule', async () => {
    const tax = { ...first, calendar_rule: { rule_type: 'tax_year', expected_month: 2, tax_year_offset: -1 }, acquisition_notes: null };
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([tax]);
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({ ...tax, calendar_rule: { ...tax.calendar_rule, expected_month: 3 } });
    renderPage();
    const month = await screen.findByLabelText('Expected month');
    expect(screen.getByText(/calendar rule sets the due window instead of using cadence grace/i)).toBeInTheDocument();
    fireEvent.change(month, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('first', {
      calendar_rule: { rule_type: 'tax_year', expected_month: 3, tax_year_offset: -1 },
    }));
  });

  it('edits only the title template, explains both grace values, and links to the exact policy', async () => {
    const titled = {
      ...first, id: 'first/with?special',
      title_convention: { template: '{correspondent} - {period}', date_basis: 'document_date', example: 'Original example', extra: 'preserve me' },
    };
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([titled, second]);
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({
      ...titled, title_convention: { ...titled.title_convention, template: '{kind} - {period}' },
    });
    renderPage();
    const form = (await screen.findByRole('heading', { name: 'Monthly statement' })).closest('form')!;
    expect(within(form).getByText(/stored cadence grace is 9 days; the schedule grace is 7 days/i)).toHaveTextContent(/adds cadence grace.*then adds schedule grace/i);
    expect(within(form).getByRole('link', { name: 'Open full policy editor' })).toHaveAttribute('href', '/correspondents-home/41/schedule-policy?expectation=first%2Fwith%3Fspecial&series=series-1');
    const secondForm = screen.getByRole('heading', { name: 'Annual statement' }).closest('form')!;
    expect(within(secondForm).getByRole('link', { name: 'Open full policy editor' })).toHaveAttribute('href', '/correspondents-home/41/schedule-policy?expectation=second&series=series-1');
    fireEvent.change(within(form).getByLabelText('Paperless title convention'), { target: { value: '{kind} - {period}' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('first/with?special', {
      title_convention: { template: '{kind} - {period}', date_basis: 'document_date', example: 'Original example', extra: 'preserve me' },
    }));
  });

  it('retries failed loading and retains failed edits for retry', async () => {
    vi.mocked(endpoints.documentSources.series).mockRejectedValueOnce(new Error('Offline'));
    vi.mocked(endpoints.documentSources.updateExpectation).mockRejectedValueOnce(new Error('Save failed')).mockResolvedValueOnce({ ...first, acquisition_notes: 'New guidance' });
    renderPage();
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    const form = (await screen.findByRole('heading', { name: 'Monthly statement' })).closest('form')!;
    fireEvent.change(within(form).getByLabelText('Retrieval guidance'), { target: { value: 'New guidance' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save this schedule' }));
    expect(await within(form).findByRole('alert')).toHaveTextContent('Save failed');
    expect(within(form).getByLabelText('Retrieval guidance')).toHaveValue('New guidance');
    fireEvent.click(within(form).getByRole('button', { name: 'Save this schedule' }));
    expect(await within(form).findByText('Schedule saved.')).toBeInTheDocument();
    expect(endpoints.documentSources.updateExpectation).toHaveBeenLastCalledWith('first', { acquisition_notes: 'New guidance' });
  });
});
