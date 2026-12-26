import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import type { DocumentExpectation, DocumentSeries, DocumentSource } from '../lib/documentSources';
import ExpectationSetup from './ExpectationSetup';

vi.mock('../lib/api', () => ({
  endpoints: {
    documentSources: {
      get: vi.fn(),
      series: vi.fn(),
      acquisitionSources: vi.fn(),
      externalSignals: vi.fn(),
      createSeriesSchedule: vi.fn(),
      updateSeriesSchedule: vi.fn(),
      setExternalSignalRelationship: vi.fn(),
      setDisposition: vi.fn(),
    },
  },
}));

const source: DocumentSource = {
  correspondent_id: 41,
  current_name: 'Harbor Bank',
  review_state: 'needs_review',
  disposition: null,
  lifecycle: 'active',
  reopen_reasons: ['repeatable_pattern_detected'],
  aliases: [],
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-10-18T00:00:00Z',
};

const series: DocumentSeries = {
  id: 'series-1',
  source_correspondent_id: 41,
  name: 'Checking ending 4821',
  kind: 'statement',
  discriminator: '4821',
  document_ids: [101, 102, 103],
  membership_revision: 4,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-10-18T00:00:00Z',
};

function mockSetupData() {
  vi.mocked(endpoints.documentSources.get).mockResolvedValue(source);
  vi.mocked(endpoints.documentSources.series).mockResolvedValue([series]);
  vi.mocked(endpoints.documentSources.acquisitionSources).mockResolvedValue([{
    id: 'acq-1',
    channel: 'portal_manual',
    delivery_mode: 'pull',
    instructions: 'Download from portal',
  }]);
  vi.mocked(endpoints.documentSources.externalSignals).mockResolvedValue([{
    id: 'signal-1',
    display_hint: 'Harbor Bank checking •••• 4821',
    relationship: { source_correspondent_id: 41, series_ids: ['series-1'] },
  }]);
}

function renderSetup(path = '/sources/41/expectations/new?series=series-1') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/sources/:correspondentId/expectations/new" element={<ExpectationSetup />} />
        <Route path="/correspondents-home/:correspondentId/schedule-policy" element={<ExpectationSetup />} />
        <Route path="/sources/:correspondentId" element={<div>Source saved</div>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockSetupData();
});

describe('Expectation Setup', () => {
  it('uses progressive disclosure and explains that irregular series never create missing alerts', async () => {
    renderSetup();
    expect(await screen.findByRole('heading', { name: 'Identify the document' })).toBeInTheDocument();
    expect(screen.getByText(/membership revision 4/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /irregular/i }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    expect(screen.getByText(/Irregular policy does not create missing-document occurrences/i)).toBeInTheDocument();
    expect(screen.getByText('No missing-document monitoring')).toBeInTheDocument();
  });

  it('keeps Tyrion optional and saves recognition, filing, acquisition, and monitoring policy explicitly', async () => {
    vi.mocked(endpoints.documentSources.createSeriesSchedule).mockResolvedValue(series);
    vi.mocked(endpoints.documentSources.setDisposition).mockResolvedValue({
      ...source,
      review_state: 'resolved',
      disposition: 'expectations_configured',
    });
    renderSetup();
    await screen.findByRole('heading', { name: 'Identify the document' });

    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.change(screen.getByLabelText('Expected near day'), { target: { value: '27' } });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.change(screen.getByLabelText('Paperless title convention'), { target: { value: '{correspondent} - {period}' } });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));

    expect(screen.getByLabelText(/Specific Tyrion relationship/i)).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Acquisition source'), { target: { value: 'acq-1' } });
    fireEvent.change(screen.getByLabelText('Acquisition guidance'), { target: { value: 'Download after the monthly close.' } });
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));

    await waitFor(() => expect(endpoints.documentSources.createSeriesSchedule).toHaveBeenCalledWith('series-1', expect.objectContaining({
      expectation_mode: 'recurring',
      monitoring_mode: 'presence',
      cadence: expect.objectContaining({ expected_day: 27 }),
      title_convention: expect.objectContaining({ template: '{correspondent} - {period}' }),
      acquisition_source_id: 'acq-1',
      acquisition_notes: 'Download after the monthly close.',
    })));
    expect(endpoints.documentSources.setExternalSignalRelationship).not.toHaveBeenCalled();
    expect(endpoints.documentSources.setDisposition).toHaveBeenCalledWith(41, expect.objectContaining({
      disposition: 'expectations_configured',
    }));
    expect(await screen.findByText('Source saved')).toBeInTheDocument();
  });

  it('preserves existing series links when setup adds an expectation-scoped signal link', async () => {
    vi.mocked(endpoints.documentSources.createSeriesSchedule).mockResolvedValue(series);
    vi.mocked(endpoints.documentSources.setExternalSignalRelationship).mockResolvedValue({
      signal_id: 'signal-1',
      source_correspondent_id: 41,
      series_ids: ['series-1'],

      resolution: 'linked',
      updated_at: '2026-10-18T00:00:00Z',
    });
    vi.mocked(endpoints.documentSources.setDisposition).mockResolvedValue({
      ...source,
      review_state: 'resolved',
      disposition: 'expectations_configured',
    });
    renderSetup('/sources/41/expectations/new?series=series-1&signal=signal-1');
    await screen.findByRole('heading', { name: 'Identify the document' });

    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.change(screen.getByLabelText('Expected near day'), { target: { value: '27' } });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.change(screen.getByLabelText('Paperless title convention'), { target: { value: '{correspondent} - {period}' } });
    fireEvent.click(screen.getByRole('button', { name: /continue/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));

    await waitFor(() => expect(endpoints.documentSources.setExternalSignalRelationship).toHaveBeenCalledWith('signal-1', {
      source_correspondent_id: 41,
      series_ids: ['series-1'],

      resolution: 'linked',
      safe_label: 'Harbor Bank checking •••• 4821',
      revisit_date: null,
    }));
  });

  it('requires a series before creating a schedule', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([]);
    renderSetup('/sources/41/expectations/new');
    await screen.findByRole('heading', { name: 'Identify the document' });

    expect(screen.getByText(/create a series before configuring its schedule/i)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Expectation name'), { target: { value: 'Annual account tax form' } });
    expect(screen.getByRole('button', { name: /continue/i })).toBeDisabled();
    expect(screen.getByRole('button', { name: /save draft/i })).toBeDisabled();
    expect(screen.getByRole('link', { name: /guided series setup/i })).toBeInTheDocument();
    expect(endpoints.documentSources.createSeriesSchedule).not.toHaveBeenCalled();
  });

  it('loads a specific series schedule for editing', async () => {
    const existing: DocumentExpectation = {
      id: 'expectation-existing',
      source_correspondent_id: 41,
      series_id: 'series-1',
      name: 'Expected renewal notice',
      kind: 'renewal',
      expectation_mode: 'recurring',
      status: 'confirmed',
      cadence: { frequency: 'annual', expected_day: 10, availability_delay_days: 0, grace_period_days: 5 },
      importance: 'important',
      monitoring_mode: 'presence',
      grace_period_days: 5,
      fulfillment_rule: {
        match_series: false,
        match_kind: true,
        match_calendar_period: true,
        required_tag_ids: [],
        required_document_type_id: null,
      },
      title_convention: { template: '{correspondent} renewal {period}', date_basis: 'period' },
      acquisition_notes: 'Request it from the insurer portal.',
      evidence: { source: 'user', reason_codes: ['user_defined_without_series'], sample_size: 0 },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, kind: existing.kind, schedule: existing }]);
    renderSetup('/correspondents-home/41/schedule-policy?series=series-1');

    expect(await screen.findByRole('heading', { name: 'Edit expectation' })).toBeInTheDocument();
    expect(screen.getByText('Existing requirements are preserved')).toBeInTheDocument();
    expect(screen.getByLabelText('Expectation name')).toHaveValue('Expected renewal notice');
    expect(screen.getByLabelText('Document kind')).toHaveValue('renewal');
    expect(screen.getByLabelText('Document kind')).toBeDisabled();
    expect(screen.getByLabelText('Reviewed series')).toBeDisabled();
  });

  it('does not replace unedited policy, nulls, or relationships on confirmation', async () => {
    const existing = {
      id: 'existing', source_correspondent_id: 41, series_id: 'series-1', name: 'Monthly statement',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      cadence: { frequency: 'monthly', expected_day: null, availability_delay_days: 9, grace_period_days: 12 },
      importance: 'important', monitoring_mode: 'none', grace_period_days: 3,
      fulfillment_rule: { match_series: true, match_kind: false, match_calendar_period: false, required_tag_ids: [9], required_document_type_id: 42 },
      title_convention: null, acquisition_source_id: null, acquisition_notes: null,
      metadata_policy: { all_of: [9] }, escalation_policy: { max_overdue_reminders: 8 },
      evidence: { source: 'user', reason_codes: ['reviewed'], sample_size: 3 },
    } as DocumentExpectation;
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, kind: existing.kind, schedule: existing }]);
    vi.mocked(endpoints.documentSources.externalSignals).mockResolvedValue([{ id: 'signal-1', display_hint: 'Account', relationship: { source_correspondent_id: 41, series_ids: ['series-1'] } }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue(series);
    renderSetup('/sources/41/expectations/new?series=series-1');
    await screen.findByRole('heading', { name: 'Edit expectation' });
    fireEvent.click(screen.getByRole('button', { name: /record acquisition/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));
    expect(await screen.findByText('Source saved')).toBeInTheDocument();
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();
    expect(endpoints.documentSources.setExternalSignalRelationship).not.toHaveBeenCalled();
    expect(endpoints.documentSources.setDisposition).not.toHaveBeenCalled();
  });

  it('updates a name without altering untouched fields even when their displayed defaults differ', async () => {
    const existing: DocumentExpectation = {
      id: 'existing', source_correspondent_id: 41, series_id: 'series-1', name: 'Notice',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      cadence: { frequency: 'annual', expected_day: null, availability_delay_days: 4, grace_period_days: 9 },
      importance: 'important', monitoring_mode: 'none', grace_period_days: 2,
      title_convention: null, acquisition_notes: null,
      evidence: { source: 'user', reason_codes: ['reviewed'], sample_size: 1 },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, kind: existing.kind, schedule: existing }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue(series);
    renderSetup('/sources/41/expectations/new?series=series-1');
    await screen.findByRole('heading', { name: 'Edit expectation' });
    fireEvent.change(screen.getByLabelText('Expectation name'), { target: { value: 'New notice' } });
    fireEvent.click(screen.getByRole('button', { name: /record acquisition/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', { name: 'New notice' }));
    expect(endpoints.documentSources.setDisposition).not.toHaveBeenCalled();
  });

  it('blocks incompatible mode changes without changing policy or source disposition', async () => {
    const existing: DocumentExpectation = {
      id: 'existing', source_correspondent_id: 41, series_id: 'series-1', name: 'Monthly statement',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      cadence: { frequency: 'monthly', expected_day: 15, availability_delay_days: 4, grace_period_days: 9 },
      importance: 'routine', monitoring_mode: 'presence', grace_period_days: 2,
      evidence: { source: 'user', reason_codes: ['reviewed'], sample_size: 1 },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, kind: existing.kind, schedule: existing }]);
    renderSetup('/sources/41/expectations/new?series=series-1');
    await screen.findByRole('heading', { name: 'Edit expectation' });
    fireEvent.click(screen.getByRole('button', { name: /decide whether it returns/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Irregular/i }));
    fireEvent.click(screen.getByRole('button', { name: /record acquisition/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/would require clearing or replacing existing cadence, calendar, or monitoring settings/i);
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();
    expect(endpoints.documentSources.setDisposition).not.toHaveBeenCalled();
  });

  it('allows a lossless mode change without changing other policy or source disposition', async () => {
    const existing: DocumentExpectation = {
      id: 'existing', source_correspondent_id: 41, series_id: 'series-1', name: 'Statement',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      cadence: { frequency: 'monthly', expected_day: 15, availability_delay_days: 4, grace_period_days: 9 },
      importance: 'routine', monitoring_mode: 'presence', grace_period_days: 2,
      evidence: { source: 'user', reason_codes: [], sample_size: 1 },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, kind: existing.kind, schedule: existing }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue(series);
    renderSetup('/sources/41/expectations/new?series=series-1');
    await screen.findByRole('heading', { name: 'Edit expectation' });
    fireEvent.click(screen.getByRole('button', { name: /decide whether it returns/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Periodic/i }));
    fireEvent.click(screen.getByRole('button', { name: /record acquisition/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', { expectation_mode: 'periodic' }));
    expect(endpoints.documentSources.setDisposition).not.toHaveBeenCalled();
  });

  it('updates only deliberately edited cadence, grace, and title fields while preserving nested data', async () => {
    const existing: DocumentExpectation = {
      id: 'existing', source_correspondent_id: 41, series_id: 'series-1', name: 'Monthly statement',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      cadence: { frequency: 'monthly', expected_day: null, availability_delay_days: 9, grace_period_days: 12 },
      importance: 'important', monitoring_mode: 'presence', grace_period_days: 3,
      title_convention: { template: '{correspondent} - {period}', date_basis: 'document_date', example: 'Old example' },
      evidence: { source: 'user', reason_codes: ['reviewed'], sample_size: 3 },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, kind: existing.kind, schedule: existing }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue(series);
    renderSetup('/sources/41/expectations/new?series=series-1');
    await screen.findByRole('heading', { name: 'Edit expectation' });
    fireEvent.click(screen.getByRole('button', { name: /define when it is missing/i }));
    fireEvent.change(screen.getByLabelText('Expected near day'), { target: { value: '18' } });
    fireEvent.change(screen.getByLabelText('Grace period'), { target: { value: '6' } });
    fireEvent.click(screen.getByRole('button', { name: /set filing policy/i }));
    fireEvent.change(screen.getByLabelText('Paperless title convention'), { target: { value: '{kind} - {period}' } });
    fireEvent.click(screen.getByRole('button', { name: /record acquisition/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      cadence: { frequency: 'monthly', expected_day: 18, availability_delay_days: 9, grace_period_days: 12 },
      grace_period_days: 6,
      title_convention: { template: '{kind} - {period}', date_basis: 'document_date', example: 'Old example' },
    }));
  });

  it('requires frequency changes to be reviewed in Series settings', async () => {
    const existing: DocumentExpectation = {
      id: 'existing', source_correspondent_id: 41, series_id: 'series-1', name: 'Statement',
      kind: 'statement', expectation_mode: 'recurring', status: 'confirmed',
      cadence: { frequency: 'monthly', expected_day: 15, availability_delay_days: 4, grace_period_days: 9 },
      importance: 'routine', monitoring_mode: 'presence', grace_period_days: 2,
      evidence: { source: 'user', reason_codes: [], sample_size: 1 },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, schedule: existing }]);
    renderSetup('/correspondents-home/41/schedule-policy?series=series-1');
    await screen.findByRole('heading', { name: 'Edit expectation' });
    fireEvent.click(screen.getByRole('button', { name: /define when it is missing/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Annual' }));
    fireEvent.click(screen.getByRole('button', { name: /record acquisition/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/Change the frequency in Series settings/);
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();
  });

  it('preserves one-off occurrence identity and status when editing its due window', async () => {
    const existing: DocumentExpectation = {
      id: 'one-off', source_correspondent_id: 41, series_id: 'series-1', name: 'Renewal',
      kind: 'statement', expectation_mode: 'one_off', status: 'confirmed',
      calendar_rule: { rule_type: 'one_off', occurrence_id: 'original', due_start: '2026-01-01', due_end: '2026-01-31', occurrence_status: 'cancelled' },
      importance: 'routine', monitoring_mode: 'deadline', grace_period_days: 5,
      evidence: { source: 'user', reason_codes: [], sample_size: 0 },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, kind: existing.kind, schedule: existing }]);
    vi.mocked(endpoints.documentSources.updateSeriesSchedule).mockResolvedValue(series);
    renderSetup('/sources/41/expectations/new?series=series-1');
    await screen.findByRole('heading', { name: 'Edit expectation' });
    fireEvent.click(screen.getByRole('button', { name: /define when it is missing/i }));
    fireEvent.change(screen.getByLabelText('Due window ends'), { target: { value: '2026-02-28' } });
    fireEvent.click(screen.getByRole('button', { name: /record acquisition/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));
    await waitFor(() => expect(endpoints.documentSources.updateSeriesSchedule).toHaveBeenCalledWith('series-1', {
      calendar_rule: { rule_type: 'one_off', occurrence_id: 'original', due_start: '2026-01-01', due_end: '2026-02-28', occurrence_status: 'cancelled' },
    }));
  });

  it('does not replace a one-off calendar when changing to recurring mode', async () => {
    const existing: DocumentExpectation = {
      id: 'one-off', source_correspondent_id: 41, series_id: 'series-1', name: 'Renewal',
      kind: 'statement', expectation_mode: 'one_off', status: 'confirmed',
      calendar_rule: { rule_type: 'one_off', occurrence_id: 'original', due_start: '2026-01-01', due_end: '2026-01-31', occurrence_status: 'cancelled' },
      importance: 'routine', monitoring_mode: 'deadline', grace_period_days: 5,
      evidence: { source: 'user', reason_codes: [], sample_size: 0 },
    };
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ ...series, kind: existing.kind, schedule: existing }]);
    renderSetup('/sources/41/expectations/new?series=series-1');
    await screen.findByRole('heading', { name: 'Edit expectation' });
    fireEvent.click(screen.getByRole('button', { name: /decide whether it returns/i }));
    fireEvent.click(screen.getByRole('button', { name: /^Recurring/i }));
    fireEvent.click(screen.getByRole('button', { name: /record acquisition/i }));
    fireEvent.click(screen.getByRole('button', { name: /confirm policy/i }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/no changes were saved/i);
    expect(endpoints.documentSources.updateSeriesSchedule).not.toHaveBeenCalled();
    expect(endpoints.documentSources.setDisposition).not.toHaveBeenCalled();
  });

  it('saves a series draft without completing the source disposition', async () => {
    vi.mocked(endpoints.documentSources.createSeriesSchedule).mockResolvedValue(series);
    renderSetup();
    await screen.findByRole('heading', { name: 'Identify the document' });
    fireEvent.change(screen.getByLabelText('Expectation name'), { target: { value: 'Possible annual notice' } });
    expect(screen.getByLabelText('Document kind')).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /save draft/i }));

    await waitFor(() => expect(endpoints.documentSources.createSeriesSchedule).toHaveBeenCalledWith('series-1', expect.objectContaining({
      name: 'Possible annual notice',
      status: 'suggested',
    })));
    expect(endpoints.documentSources.setDisposition).not.toHaveBeenCalled();
  });
});
