import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import GuidedSeriesSetup from './GuidedSeriesSetup';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), series: vi.fn(), documents: vi.fn(), acquisitionSources: vi.fn(), setupSeries: vi.fn(), getSeriesSetup: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  ApiError: class ApiError extends Error { status: number; constructor(message: string, status: number) { super(message); this.status = status; } },
  endpoints: {
    documentSources: mocks,
    statements: { documentPreview: (id: string) => `/preview/${id}`, documentThumb: (id: string) => `/thumb/${id}` },
  },
}));

function renderSetup() {
  return render(<MemoryRouter initialEntries={['/sources/41/series/new']}>
    <Routes>
      <Route path="/sources/:correspondentId/series/new" element={<GuidedSeriesSetup />} />
      <Route path="/coverage/series/:seriesId" element={<div>Series saved</div>} />
    </Routes>
  </MemoryRouter>);
}

beforeEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
  mocks.get.mockResolvedValue({ correspondent_id: 41, current_name: 'Harbor Bank', lifecycle: 'active', disposition: 'expectations_configured' });
  mocks.series.mockResolvedValue([{ id: 'existing', name: 'Existing', document_ids: [2] }]);
  mocks.documents.mockResolvedValue([
    { id: 1, title: 'Checking statement', created: '2026-10-31', document_type: 'Statement', tags: [] },
    { id: 2, title: 'Assigned document', created: '2026-09-30', document_type: 'Statement', tags: [] },
  ]);
  mocks.acquisitionSources.mockResolvedValue([]);
  mocks.setupSeries.mockResolvedValue({ series: { id: 'new-series' } });
});

describe('Guided series setup', () => {
  it('reviews unassigned documents and saves membership separately from period confirmation', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Checking statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    expect(screen.getByText('Checking statement')).toBeInTheDocument();
    expect(screen.queryByText('Assigned document')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Checking statement' }));
    expect(screen.getByRole('button', { name: 'Continue to settings' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
    expect(screen.getByText(/cannot currently verify either requirement/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create series' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('How should a covered date range be labeled?'), { target: { value: 'start_date' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      series: expect.objectContaining({ source_correspondent_id: 41, document_ids: [1] }),
      expectation: expect.objectContaining({
        cadence: expect.objectContaining({ grace_period_days: 0 }),
        grace_period_days: 7,
        covered_period_convention: 'start_date',
      }),
    })));
    expect(mocks.setupSeries.mock.calls[0][0].expectation.cadence).not.toHaveProperty('anchor');
    expect(await screen.findByText('Series saved')).toBeInTheDocument();
  });

  it('supports an empty one-time series and retains choices after a failed save', async () => {
    mocks.setupSeries.mockRejectedValueOnce(new Error('Save failed'));
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Renewal' } });
    fireEvent.change(screen.getByLabelText('What should happen?'), { target: { value: 'one_off' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.change(screen.getByLabelText('Due window starts'), { target: { value: '2027-01-01' } });
    fireEvent.change(screen.getByLabelText('Due by'), { target: { value: '2027-01-31' } });
    fireEvent.change(screen.getByLabelText('How should a covered date range be labeled?'), { target: { value: 'ask_me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Save failed');
    expect(screen.getByRole('heading', { name: 'Check the setup result' })).toBeInTheDocument();
    expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      series: expect.objectContaining({ document_ids: [] }), expectation: expect.objectContaining({ expectation_mode: 'one_off' }),
    }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry the same request' }));
    await screen.findByText('Series saved');
    expect(mocks.setupSeries.mock.calls[1][0]).toEqual(mocks.setupSeries.mock.calls[0][0]);
  });

  it('creates an empty series without a schedule', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Records' } });
    fireEvent.change(screen.getByLabelText('What should happen?'), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    expect(screen.queryByText(/proposed period match remains unverified/i)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      series: expect.objectContaining({ document_ids: [] }), expectation: null,
    })));
  });

  it('requires an explicitly chosen annual month and source activation', async () => {
    mocks.get.mockResolvedValue({ correspondent_id: 41, current_name: 'Harbor Bank', lifecycle: 'active', disposition: 'no_series_expected' });
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.change(screen.getByLabelText('How often?'), { target: { value: 'annual' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    expect(screen.getByRole('button', { name: 'Create series' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Enable expectations for this correspondent/i }));
    expect(screen.getByRole('button', { name: 'Create series' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('First due month'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('How should a covered date range be labeled?'), { target: { value: 'end_date' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      disposition: 'expectations_configured',
      expectation: expect.objectContaining({ covered_period_convention: 'end_date', cadence: expect.objectContaining({ frequency: 'annual', anchor: { version: 1, month: 4 } }) }),
    })));
  });

  it('requires an anchor even without monitoring and submits quarterly timing', async () => {
    mocks.setupSeries.mockRejectedValueOnce(new Error('Connection lost'));
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.change(screen.getByLabelText('How often?'), { target: { value: 'quarterly' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Monitor for a missing document/i }));
    expect(screen.getByRole('button', { name: 'Create series' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('First due month'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('How should a covered date range be labeled?'), { target: { value: 'ask_me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      expectation: expect.objectContaining({ cadence: expect.objectContaining({ frequency: 'quarterly', anchor: { version: 1, month: 2 } }), monitoring_mode: 'none' }),
    })));
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
    fireEvent.click(screen.getByRole('button', { name: 'Retry the same request' }));
    await screen.findByText('Series saved');
    expect(mocks.setupSeries.mock.calls[1][0]).toEqual(mocks.setupSeries.mock.calls[0][0]);
  });

  it('recovers a previous uncertain save after reload without creating a duplicate', async () => {
    sessionStorage.setItem('guided-series-request:41', 'request-1');
    mocks.getSeriesSetup.mockResolvedValue({ series: { id: 'existing-result' } });
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByText('Series saved')).toBeInTheDocument();
    expect(mocks.getSeriesSetup).toHaveBeenCalledWith('request-1');
    expect(mocks.setupSeries).not.toHaveBeenCalled();
  });
});
