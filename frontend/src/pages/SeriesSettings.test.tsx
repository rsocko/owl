import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import type { DocumentExpectation, DocumentSeries } from '../lib/documentSources';
import SeriesSettings from './SeriesSettings';

vi.mock('../lib/api', () => ({
  endpoints: { documentSources: { series: vi.fn(), expectations: vi.fn(), acquisitionSources: vi.fn(), updateExpectation: vi.fn() } },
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
const second: DocumentExpectation = { ...first, id: 'second', name: 'Annual statement', cadence: { ...first.cadence!, frequency: 'annual' } };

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
});

describe('Series settings', () => {
  it('loads source-scoped schedules independently and patches only edited fields', async () => {
    vi.mocked(endpoints.documentSources.updateExpectation).mockResolvedValue({
      ...second, cadence: { ...second.cadence!, expected_day: 20 },
      fulfillment_rule: { ...second.fulfillment_rule!, match_kind: false },
    });
    renderPage();
    expect(await screen.findByRole('heading', { name: 'Monthly statement' })).toBeInTheDocument();
    expect(endpoints.documentSources.expectations).toHaveBeenCalledWith(41);
    const annual = screen.getByRole('heading', { name: 'Annual statement' }).closest('form')!;
    fireEvent.change(within(annual).getByLabelText('Expected near day'), { target: { value: '20' } });
    fireEvent.click(within(annual).getByLabelText('Require document kind'));
    fireEvent.click(within(annual).getByRole('button', { name: 'Save this schedule' }));
    await waitFor(() => expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledWith('second', {
      cadence: { frequency: 'annual', expected_day: 20, availability_delay_days: 4, grace_period_days: 9 },
      fulfillment_rule: { match_series: true, match_kind: false, match_calendar_period: true, required_tag_ids: [42], required_document_type_id: 12 },
    }));
    expect(await within(annual).findByText('Schedule saved.')).toBeInTheDocument();
    expect(endpoints.documentSources.updateExpectation).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('link', { name: /back to series/i })).toHaveAttribute('href', '/coverage/series/series-1');
  });

  it('shows the empty state and links to setup without adopting other expectations', async () => {
    vi.mocked(endpoints.documentSources.expectations).mockResolvedValue([
      { ...first, series_id: 'other' }, { ...second, source_correspondent_id: 42 },
    ]);
    renderPage();
    expect(await screen.findByText('No schedules configured')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Configure monitoring policy' })).toHaveAttribute('href', '/sources/41/expectations/new?series=series-1');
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
    expect(within(form).getByRole('link', { name: 'Open full policy editor' })).toHaveAttribute('href', '/sources/41/expectations/new?expectation=first%2Fwith%3Fspecial');
    const secondForm = screen.getByRole('heading', { name: 'Annual statement' }).closest('form')!;
    expect(within(secondForm).getByRole('link', { name: 'Open full policy editor' })).toHaveAttribute('href', '/sources/41/expectations/new?expectation=second');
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
