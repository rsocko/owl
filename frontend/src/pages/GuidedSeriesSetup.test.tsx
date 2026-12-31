import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../lib/api';
import GuidedSeriesSetup from './GuidedSeriesSetup';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), series: vi.fn(), documents: vi.fn(), acquisitionSources: vi.fn(), createAcquisitionSource: vi.fn(), setupSeries: vi.fn(), getSeriesSetup: vi.fn(), checkSeriesSetup: vi.fn(),
  externalSignals: vi.fn(), expectations: vi.fn(), cancelSeriesSetup: vi.fn(),
  catalogGet: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  ApiError: class ApiError extends Error {
    status: number; details?: unknown;
    constructor(message: string, status: number, details?: unknown) { super(message); this.status = status; this.details = details; }
  },
  api: { get: mocks.catalogGet },
  endpoints: {
    documents: {
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
      metadata: () => Promise.resolve({ paperless_url: null }),
    },
    documentSources: mocks,
    statements: { documentPreview: (id: string) => `/preview/${id}`, documentThumb: (id: string) => `/thumb/${id}` },
  },
}));

function renderSetup(search = '') {
  return render(<MemoryRouter initialEntries={[`/sources/41/series/new${search}`]}>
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
  mocks.expectations.mockResolvedValue([]);
  mocks.cancelSeriesSetup.mockResolvedValue(undefined);
  mocks.setupSeries.mockResolvedValue({ series: { id: 'new-series' } });
  mocks.catalogGet.mockResolvedValue({ custom_fields: [{ id: 12, name: 'Invoice number' }] });
});

const reviewedAccount = {
  id: 'account/1', kind: 'accountStatementCandidate', active: true, display_hint: 'Checking 123456789',
  account_last_four: '4821',
  relationship: { signal_id: 'account/1', source_correspondent_id: 41, resolution: 'linked', series_ids: [] },
};
const rejectedSetup = () => new ApiError('Membership changed', 409, { error: { code: 'series_setup_rejected' } });

describe('Guided series setup', () => {
  it('creates a series with a named optional custom field', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Invoices' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByText('More options: filing and retrieval'));
    fireEvent.click(screen.getByText('Custom field placeholders'));
    fireEvent.click(screen.getByRole('button', { name: 'Add custom field placeholder' }));
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'invoice' } });
    await screen.findByRole('option', { name: 'Invoice number' });
    fireEvent.change(screen.getByLabelText('Paperless field'), { target: { value: '12' } });
    fireEvent.change(screen.getByLabelText('Paperless title convention'), { target: { value: '{series}{custom_invoice| - %s}' } });
    expect(screen.getByText('Example title: Invoices - Example')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ title_convention: expect.objectContaining({
        template: '{series}{custom_invoice| - %s}', custom_field_bindings: [{ name: 'invoice', field_id: 12 }],
      }) }),
    })));
  });
  it('returns to editable choices after a proven no-write rejection and uses a new request ID', async () => {
    mocks.setupSeries.mockRejectedValueOnce(rejectedSetup()).mockResolvedValueOnce({ series: { id: 'new-series' } });
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Checking statement' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
    fireEvent.change(screen.getByLabelText('Expected near day of the month'), { target: { value: '15' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No series was created');
    expect(screen.getByLabelText('Expected near day of the month')).toHaveValue(15);
    expect(sessionStorage.getItem('guided-series-request:41')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('checkbox', { name: 'Select Checking statement' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ })).toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Checking statement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await screen.findByText('Series saved');
    expect(mocks.setupSeries.mock.calls[0][0].request_id).not.toBe(mocks.setupSeries.mock.calls[1][0].request_id);
    expect(mocks.setupSeries.mock.calls[1][0].series.document_ids).toEqual([]);
  });

  it('restores a saved draft when a lost rejection is discovered after reload', async () => {
    mocks.setupSeries.mockRejectedValueOnce(new Error('Connection lost'));
    mocks.checkSeriesSetup.mockRejectedValueOnce(rejectedSetup());
    const { unmount } = renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Checking statement' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
    fireEvent.change(screen.getByLabelText('Expected near day of the month'), { target: { value: '19' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    expect(await screen.findByRole('button', { name: 'Check saved result' })).toBeInTheDocument();
    unmount();
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('No series was created');
    expect(screen.getByLabelText('Expected near day of the month')).toHaveValue(19);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('checkbox', { name: 'Select Checking statement' })).toBeChecked();
    expect(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ })).toBeChecked();
    expect(sessionStorage.getItem('guided-series-request:41')).toBeNull();
  });

  it('cancels a stranded invalid request and restores the draft for editing', async () => {
    const body = {
      request_id: 'invalid-title', series: { source_correspondent_id: 41, name: 'Invoices', kind: 'invoice', document_ids: [] },
      schedule: { expectation_mode: 'recurring', title_convention: { template: '{invoice_number}' } },
    };
    sessionStorage.setItem('guided-series-request:41', JSON.stringify({ requestId: 'invalid-title', body }));
    mocks.checkSeriesSetup.mockRejectedValueOnce(new ApiError('Invalid request payload.', 422, { error: { code: 'validation_error' } }));
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Invalid request payload');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel request and edit' }));
    expect(await screen.findByLabelText('Paperless title convention')).toHaveValue('{invoice_number}');
    expect(screen.getByRole('button', { name: 'Create series' })).toBeDisabled();
    expect(mocks.cancelSeriesSetup).toHaveBeenCalledWith('invalid-title');
    expect(sessionStorage.getItem('guided-series-request:41')).toBeNull();
    const options = screen.getByText('More options: filing and retrieval').closest('details');
    await waitFor(() => expect(options).toHaveAttribute('open'));
    await new Promise((resolve) => setTimeout(resolve));
    fireEvent.change(screen.getByLabelText('Paperless title convention'), { target: { value: '{period} - {series}' } });
    expect(options).toHaveAttribute('open');
    expect(screen.getByRole('button', { name: 'Create series' })).toBeEnabled();
  });

  it('keeps recovery open if the pending request was already saved', async () => {
    const body = { request_id: 'saved', series: { source_correspondent_id: 41, name: 'Invoices', kind: 'invoice', document_ids: [] } };
    sessionStorage.setItem('guided-series-request:41', JSON.stringify({ requestId: 'saved', body }));
    mocks.cancelSeriesSetup.mockRejectedValueOnce(new ApiError('This setup was already saved.', 409));
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel request and edit' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already saved');
    expect(sessionStorage.getItem('guided-series-request:41')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Check saved result' })).toBeInTheDocument();
  });

  it.each([
    new ApiError('Request ID reused', 409, { error: { code: 'policy_conflict' } }),
    new ApiError('Unclassified rejection', 400),
  ])('retains the same request for unproven rejections', async (failure) => {
    mocks.setupSeries.mockRejectedValueOnce(failure).mockResolvedValueOnce({ series: { id: 'new-series' } });
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('save result is unknown');
    expect(sessionStorage.getItem('guided-series-request:41')).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry the same request' }));
    await screen.findByText('Series saved');
    expect(mocks.setupSeries.mock.calls[0][0]).toEqual(mocks.setupSeries.mock.calls[1][0]);
  });

  it('keeps recovery open when checking a reused request ID fails payload verification', async () => {
    const body = { request_id: 'reused', series: { source_correspondent_id: 41, name: 'Other', kind: 'statement', document_ids: [] } };
    sessionStorage.setItem('guided-series-request:41', JSON.stringify({ requestId: 'reused', body }));
    mocks.checkSeriesSetup.mockRejectedValueOnce(new ApiError('Request ID reused', 409, { error: { code: 'policy_conflict' } }));
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not check the saved result');
    expect(mocks.checkSeriesSetup).toHaveBeenCalledWith('reused', body);
    expect(sessionStorage.getItem('guided-series-request:41')).not.toBeNull();
    expect(screen.getByRole('button', { name: 'Retry the same request' })).toBeInTheDocument();
  });

  it('restores saved request fields from an older verified rejection', async () => {
    const body = {
      request_id: 'older', series: { source_correspondent_id: 41, name: 'Statements', kind: 'statement', document_ids: [1] },
      schedule: { expectation_mode: 'recurring', cadence: { frequency: 'monthly', expected_day: 17 }, monitoring_mode: 'none', grace_period_days: 4 },
    };
    sessionStorage.setItem('guided-series-request:41', JSON.stringify({ requestId: 'older', body }));
    mocks.checkSeriesSetup.mockRejectedValueOnce(new ApiError('Source no longer exists', 404, { error: { code: 'series_setup_rejected' } }));
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('did not include a complete draft');
    expect(screen.getByLabelText('Expected near day of the month')).toHaveValue(17);
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('checkbox', { name: 'Select Checking statement' })).toBeChecked();
    expect(sessionStorage.getItem('guided-series-request:41')).toBeNull();
  });

  it('preserves cross-page and filtered selections, and only selection changes invalidate review', async () => {
    mocks.documents.mockResolvedValue(Array.from({ length: 56 }, (_, index) => ({
      id: index + 1, title: `Document ${String(index + 1).padStart(2, '0')}`,
      created: '2026-01-01', document_type: 'Statement', tags: [],
    })));
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    expect(screen.queryByRole('checkbox', { name: 'Select Document 02' })).not.toBeInTheDocument();
    expect(screen.getByText(/Showing 1–25/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Select this page' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ }));
    fireEvent.click(within(screen.getByRole('navigation', { name: 'Wizard document pages' })).getByRole('button', { name: 'Next' }));
    expect(screen.getByText(/25 selected · 55 matching documents/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Select this page' }));
    expect(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ }));
    fireEvent.change(screen.getByLabelText('Find documents'), { target: { value: 'Document 01' } });
    expect(screen.getByText(/50 selected · 1 matching documents/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Deselect this page' }));
    expect(screen.getByText(/49 selected · 1 matching documents/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ })).not.toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'Review selected' }));
    expect(screen.getByText(/49 selected · 49 matching documents/)).toBeInTheDocument();
    expect(screen.getByLabelText('Find documents')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '50' } });
    expect(screen.getByText(/Showing 1–49/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show matching documents' }));
    expect(screen.getByText(/49 selected · 1 matching documents/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear all' }));
    expect(screen.getByText(/0 selected · 1 matching documents/)).toBeInTheDocument();
  });

  it.each(['documents', 'series'] as const)('does not expose selection while %s loading fails', async (endpoint) => {
    let rejectDocuments!: (error: Error) => void;
    mocks[endpoint].mockReturnValue(new Promise((_resolve, reject) => { rejectDocuments = reject; }));
    renderSetup();
    expect(screen.queryByRole('button', { name: 'Select this page' })).not.toBeInTheDocument();
    rejectDocuments(new Error('Documents unavailable'));
    expect(await screen.findByText('Documents unavailable')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Select this page' })).not.toBeInTheDocument();
  });

  it('offers a reviewed-date timing suggestion without changing settings until applied', async () => {
    mocks.series.mockResolvedValue([]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'January statement', created: '2026-01-30', document_type: 'Statement', tags: [] },
      { id: 2, title: 'February statement', created: '2026-02-28', document_type: 'Statement', tags: [] },
      { id: 3, title: 'March statement', created: '2026-03-31', document_type: 'Statement', tags: [] },
    ]);
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    screen.getAllByRole('checkbox', { name: /^Select / }).forEach((checkbox) => fireEvent.click(checkbox));
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));

    expect(await screen.findByRole('region', { name: 'Advisory timing suggestion' }))
      .toHaveTextContent('day 30 with 7 extra days');
    expect(screen.getByLabelText('Expected near day of the month')).toHaveValue(28);
    fireEvent.click(screen.getByRole('button', { name: 'Use timing suggestion' }));
    expect(screen.getByLabelText('Expected near day of the month')).toHaveValue(30);
    expect(screen.getByLabelText('Extra days before alert')).toHaveValue(7);
    expect(mocks.setupSeries).not.toHaveBeenCalled();
    expect(screen.getByText(/may not be when it was available or received/i)).toBeInTheDocument();
  });

  it('saves manually entered timing without dismissing or applying the suggestion', async () => {
    mocks.series.mockResolvedValue([]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'January', created: '2026-01-10', document_type: 'Statement', tags: [] },
      { id: 2, title: 'February', created: '2026-02-10', document_type: 'Statement', tags: [] },
      { id: 3, title: 'March', created: '2026-03-10', document_type: 'Statement', tags: [] },
    ]);
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    screen.getAllByRole('checkbox', { name: /^Select / }).forEach((checkbox) => fireEvent.click(checkbox));
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
    expect(screen.getByRole('region', { name: 'Advisory timing suggestion' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Expected near day of the month'), { target: { value: '20' } });
    fireEvent.change(screen.getByLabelText('Extra days before alert'), { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ cadence: expect.objectContaining({ expected_day: 20 }), grace_period_days: 0 }),
    })));
  });

  it.each(['recurring', 'one_off'])('preserves %s grace when monitoring is off', async (mode) => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    if (mode === 'one_off') fireEvent.change(screen.getByLabelText('What should happen?'), { target: { value: mode } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Monitor for a missing document' }));
    if (mode === 'one_off') {
      fireEvent.change(screen.getByLabelText('Availability window starts'), { target: { value: '2026-01-01' } });
      fireEvent.change(screen.getByLabelText('Availability window ends'), { target: { value: '2026-01-15' } });
    }
    fireEvent.change(screen.getByLabelText('Extra days before alert'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ monitoring_mode: 'none', grace_period_days: 12 }),
    })));
  });

  it('saves acquisition details directly on the series', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Checking statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByText('More options: filing and retrieval'));

    fireEvent.change(screen.getByLabelText('How do you receive this document?'), { target: { value: 'portal_manual' } });
    fireEvent.change(screen.getByLabelText('Portal URL (optional)'), { target: { value: 'https://bank.example' } });
    fireEvent.change(screen.getByLabelText('Retrieval guidance'), { target: { value: 'Download the monthly statement' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({
        acquisition: { channel: 'portal_manual', delivery_mode: 'pull', instructions: null, portal_url: 'https://bank.example' },
        acquisition_notes: 'Download the monthly statement',
      }),
    })));
    expect(mocks.createAcquisitionSource).not.toHaveBeenCalled();
  });

  it('shows and saves a live example for the selected title convention', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Checking' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByText('More options: filing and retrieval'));
    const template = screen.getByLabelText('Paperless title convention');
    expect(template).toHaveValue('{period} - {series}');
    expect(screen.getByText('Example title: 2026-01 - Checking')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Available placeholders'));
    for (const field of ['period', 'series', 'correspondent', 'kind', 'document_type', 'document_date', 'subject']) {
      expect(screen.getByText(`{${field}}`)).toBeVisible();
    }
    expect(screen.getByText('{custom_invoice}')).toBeVisible();
    expect(screen.getByText(/Tag-derived placeholders can be configured later/)).toBeVisible();
    fireEvent.change(template, { target: { value: '{invoice_number}' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Unsupported placeholder: {invoice_number}');
    expect(screen.getByRole('button', { name: 'Create series' })).toBeDisabled();
    fireEvent.change(template, { target: { value: '{correspondent}: {series} ({document_date})' } });
    expect(screen.getByText('Example title: Harbor Bank: Checking (2026-01-31)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ title_convention: {
        template: '{correspondent}: {series} ({document_date})',
        date_basis: 'period',
        example: 'Harbor Bank: Checking (2026-01-31)',
      } }),
    })));
  });

  it('updates and saves the example when the cadence changes to annual', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Annual statement' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByText('More options: filing and retrieval'));
    expect(screen.getByText('Example title: 2026-01 - Annual statement')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    fireEvent.change(screen.getByLabelText('How often?'), { target: { value: 'annual' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByText('More options: filing and retrieval'));
    expect(screen.getByText('Example title: 2026 - Annual statement')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ title_convention: expect.objectContaining({ example: '2026 - Annual statement' }) }),
    })));
  });

  it('uses the scoped account to prioritize real document evidence without selecting or activating anything', async () => {
    mocks.externalSignals.mockResolvedValue([reviewedAccount]);
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'Other account newer', created: '2026-11-01', document_type: 'Statement', tags: [], account_identifier_display: 'ending 1394', account_identifier_source: 'stored' },
      { id: 3, title: 'Checking possible match', created: '2026-10-30', document_type: 'Statement', tags: [], account_identifier_display: 'ending 4821', account_identifier_source: 'stored' },
      { id: 4, title: 'Same suffix, unknown account', created: '2026-10-29', document_type: 'Statement', tags: [], account_identifier_display: 'ending 4821', account_identifier_source: 'extracted' },
    ]);
    renderSetup('?signal=account%2F1');
    const context = await screen.findByRole('link', { name: 'Checking [redacted] · ending 4821' });
    expect(context).toHaveAttribute('href', '/correspondents-home/41/relationships?signal=account%2F1');
    expect(screen.queryByText(/123456789/)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('What document do you expect?'), { target: { value: 'Checking statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    const candidates = screen.getAllByRole('checkbox', { name: /^Select / });
    expect(candidates.map((checkbox) => checkbox.getAttribute('aria-label'))).toEqual([
      'Select Checking possible match', 'Select Same suffix, unknown account', 'Select Other account newer',
    ]);
    candidates.forEach((checkbox) => expect(checkbox).not.toBeChecked());
    expect(screen.getByText(/A shared ending does not identify an account/)).toBeInTheDocument();
    fireEvent.click(candidates[0]);
    expect(screen.getByRole('button', { name: 'Continue to settings' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
    expect(screen.getByRole('checkbox', { name: 'Monitor for a missing document' })).not.toBeChecked();
    expect(mocks.setupSeries).not.toHaveBeenCalled();
  });

  it('saves an account-scoped series with the selected relationship', async () => {
    mocks.externalSignals.mockResolvedValue([reviewedAccount]);
    renderSetup('?signal=account%2F1');
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Checking' } });
    expect(screen.getByText(/Each series created here will be linked to this account/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('What should happen?'), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      signal_id: 'account/1',
      series: expect.objectContaining({ source_correspondent_id: 41 }),
    })));
    expect(await screen.findByText('Series saved')).toBeInTheDocument();
  });

  it('recovers an account setup after the saved series makes the account ineligible for a new setup', async () => {
    sessionStorage.setItem('guided-series-request:41', JSON.stringify({
      requestId: 'account-request',
      body: { request_id: 'account-request', signal_id: 'account/1', series: { source_correspondent_id: 41, name: 'Checking', kind: 'statement', document_ids: [] } },
    }));
    mocks.externalSignals.mockResolvedValue([{
      ...reviewedAccount, relationship: { ...reviewedAccount.relationship, series_ids: ['new-series'] },
    }]);
    mocks.series.mockResolvedValue([{ id: 'new-series', source_correspondent_id: 41, name: 'Checking', document_ids: [] }]);
    mocks.checkSeriesSetup.mockResolvedValue({ series: { id: 'new-series' } });
    renderSetup('?signal=account%2F1');
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByText('Series saved')).toBeInTheDocument();
    expect(mocks.checkSeriesSetup).toHaveBeenCalledWith('account-request', expect.objectContaining({ signal_id: 'account/1' }));
  });

  it.each([
    { active: false },
    { relationship: { ...reviewedAccount.relationship, source_correspondent_id: 42 } },
    { relationship: { ...reviewedAccount.relationship, resolution: 'not_expected' } },
    { relationship: { ...reviewedAccount.relationship, resolution: 'unresolved' } },
  ])('rejects a direct setup URL for a signal that is no longer eligible (%j)', async (change) => {
    mocks.externalSignals.mockResolvedValue([{ ...reviewedAccount, ...change }]);
    renderSetup('?signal=account%2F1');
    expect(await screen.findByRole('alert')).toHaveTextContent('This Tyrion account is not available for series setup');
    expect(screen.queryByLabelText('What document do you expect?')).not.toBeInTheDocument();
    expect(screen.queryByText(/4821/)).not.toBeInTheDocument();
    expect(mocks.setupSeries).not.toHaveBeenCalled();
  });

  it('keeps a saved correspondent-wide no-series decision separate from the account review', async () => {
    mocks.externalSignals.mockResolvedValue([reviewedAccount]);
    mocks.get.mockResolvedValue({ correspondent_id: 41, current_name: 'Harbor Bank', lifecycle: 'active', disposition: 'no_series_expected', review_state: 'needs_review' });
    renderSetup('?signal=account%2F1');
    expect(await screen.findByRole('alert')).toHaveTextContent('This Tyrion account is not available for series setup');
    expect(mocks.setupSeries).not.toHaveBeenCalled();
  });

  it('reviews unassigned documents and saves membership separately from period confirmation', async () => {
    renderSetup();
    const name = await screen.findByLabelText('What document do you expect?');
    expect(name).toHaveAccessibleDescription(/series name.*correspondent is shown separately/i);
    fireEvent.change(name, { target: { value: 'Checking statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    expect(screen.getByText('Checking statement')).toBeInTheDocument();
    expect(screen.queryByText('Assigned document')).not.toBeInTheDocument();
    fireEvent.click(screen.getByText('Checking statement'));
    expect(screen.getByRole('checkbox', { name: 'Select Checking statement' })).toBeChecked();
    expect(screen.getByRole('button', { name: 'Continue to settings' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
    expect(screen.getByText(/cannot currently verify either requirement/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Create series' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      series: expect.objectContaining({ source_correspondent_id: 41, document_ids: [1] }),
      schedule: expect.objectContaining({
        cadence: expect.objectContaining({ grace_period_days: 0 }),
        grace_period_days: 7,
        covered_period_convention: null,
        title_convention: expect.objectContaining({
          template: '{period} - {series}',
          example: '2026-01 - Checking statements',
        }),
      }),
    })));
    expect(mocks.setupSeries.mock.calls[0][0].schedule.cadence).not.toHaveProperty('anchor');
    expect(mocks.setupSeries.mock.calls[0][0]).not.toHaveProperty('signal_id');
    expect(await screen.findByText('Series saved')).toBeInTheDocument();
  });

  it('filters evidence groups without changing selection and saves only explicitly selected documents', async () => {
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'Checking statement', created: '2026-10-31', document_type: 'Statement', tags: [], account_identifier_display: '•••• 4821', account_identifier_source: 'stored' },
      { id: 3, title: 'Savings statement', created: '2026-10-30', document_type: 'Statement', tags: [], account_identifier_display: '•••• 1394', account_identifier_source: 'extracted' },
      { id: 4, title: 'Unknown statement', created: '2026-10-29', document_type: 'Statement', tags: [], account_identifier_source: 'extraction_failed' },
      { id: 5, title: 'Deposit receipt', created: '2026-11-01', document_type: 'Receipt', tags: [], account_identifier_display: '•••• 4821', account_identifier_source: 'extracted' },
    ]);
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    expect(screen.getByRole('heading', { name: /Matching document type · Account evidence: •••• 4821/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Matching document type · Unresolved or ambiguous/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: /Receipts and other lower-priority documents/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Checking statement' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Account evidence: •••• 4821 \(2\)/ }));
    expect(screen.queryByText('Checking statement')).not.toBeInTheDocument();
    expect(screen.getByText(/1 selected document is not currently shown/)).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Select Savings statement' })).not.toBeChecked();
    fireEvent.click(screen.getByRole('checkbox', { name: /Account evidence: •••• 4821 \(2\)/ }));
    expect(screen.getByRole('checkbox', { name: 'Select Checking statement' })).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: 'View document: Savings statement' }));
    expect(screen.getByRole('dialog', { name: 'Savings statement' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close document preview' }));
    fireEvent.change(screen.getByLabelText('Find documents'), { target: { value: 'Savings' } });
    expect(screen.getByText(/1 selected document is not currently shown/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/i }));
    fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
    fireEvent.change(screen.getByLabelText('How should a covered date range be labeled?'), { target: { value: 'start_date' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      series: expect.objectContaining({ document_ids: [1] }),
    })));
  });

  it('allows showing several or no account evidence groups without selecting documents', async () => {
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'First', created: '2026-10-01', document_type: 'Statement', tags: [], account_identifier_display: 'ending 1234' },
      { id: 3, title: 'Second', created: '2026-10-02', document_type: 'Statement', tags: [], account_identifier_display: 'ending 5678' },
      { id: 4, title: 'Unresolved', created: '2026-10-03', document_type: 'Statement', tags: [] },
    ]);
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Account evidence: ending 1234 \(1\)/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Account evidence: ending 5678 \(1\)/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Unresolved or ambiguous account evidence \(1\)/ }));
    expect(screen.getByText(/No unassigned documents match the search and account filters/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Account evidence: ending 1234 \(1\)/ }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Account evidence: ending 5678 \(1\)/ }));
    expect(screen.getByRole('checkbox', { name: 'Select First' })).not.toBeChecked();
    expect(screen.getByRole('checkbox', { name: 'Select Second' })).not.toBeChecked();
    expect(screen.getByText('0 selected · 2 matching documents')).toBeInTheDocument();
    expect(mocks.setupSeries).not.toHaveBeenCalled();
  });

  it('supports an empty one-time series and retains choices after a failed save', async () => {
    mocks.setupSeries.mockRejectedValueOnce(new Error('Save failed'));
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Renewal' } });
    fireEvent.change(screen.getByLabelText('What should happen?'), { target: { value: 'one_off' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.change(screen.getByLabelText('Availability window starts'), { target: { value: '2027-01-01' } });
    fireEvent.change(screen.getByLabelText('Availability window ends'), { target: { value: '2027-01-31' } });
    fireEvent.change(screen.getByLabelText('Importance'), { target: { value: 'important' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Save failed');
    expect(screen.getByRole('heading', { name: 'Check the setup result' })).toBeInTheDocument();
    expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      series: expect.objectContaining({ document_ids: [] }), schedule: expect.objectContaining({ expectation_mode: 'one_off' }),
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
      series: expect.objectContaining({ document_ids: [] }), schedule: null,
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
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('What year does the annual document cover?'), { target: { value: 'start' } });
    expect(screen.getByText(/April 2026 – March 2027/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      disposition: 'expectations_configured',
      schedule: expect.objectContaining({ cadence: expect.objectContaining({ frequency: 'annual', annual_period_timing: 'start', anchor: { version: 1, month: 4 } }) }),
    })));
  });

  it('creates a paycheck series with two configured monthly pay days', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Tracy Paycheck' } });
    fireEvent.change(screen.getByLabelText('Document kind'), { target: { value: 'paycheck' } });
    fireEvent.change(screen.getByLabelText('How often?'), { target: { value: 'semi_monthly' } });
    fireEvent.change(screen.getByLabelText('Expected payday 1'), { target: { value: '7' } });
    fireEvent.change(screen.getByLabelText('Expected payday 2'), { target: { value: '22' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      series: expect.objectContaining({ name: 'Tracy Paycheck', kind: 'paycheck' }),
      schedule: expect.objectContaining({ cadence: expect.objectContaining({ frequency: 'semi_monthly', expected_days: [7, 22] }) }),
    })));
  });

  it('anchors a biweekly paycheck schedule to its first expected payday', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Tracy Paycheck' } });
    fireEvent.change(screen.getByLabelText('Document kind'), { target: { value: 'paycheck' } });
    fireEvent.change(screen.getByLabelText('How often?'), { target: { value: 'biweekly' } });
    fireEvent.change(screen.getByLabelText('First expected payday'), { target: { value: '2026-01-02' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      series: expect.objectContaining({ kind: 'paycheck' }),
      schedule: expect.objectContaining({ cadence: expect.objectContaining({ frequency: 'biweekly', start_date: '2026-01-02' }) }),
    })));
  });

  it('defaults quarterly timing to the last month of each quarter and allows changing it', async () => {
    mocks.setupSeries.mockRejectedValueOnce(new Error('Connection lost'));
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.change(screen.getByLabelText('How often?'), { target: { value: 'quarterly' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Monitor for a missing document/i }));
    expect(screen.getByLabelText('One expected month')).toHaveValue('3');
    fireEvent.change(screen.getByLabelText('Expected near day of the month'), { target: { value: '31' } });
    expect(screen.getByText(/expected window starts September 30, 2026/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '1' } });
    expect(screen.getByText(/expected window starts July 31, 2026/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ cadence: expect.objectContaining({ frequency: 'quarterly', expected_day: 31, anchor: { version: 1, month: 3 } }), monitoring_mode: 'none' }),
    })));
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
    fireEvent.click(screen.getByRole('button', { name: 'Retry the same request' }));
    await screen.findByText('Series saved');
    expect(mocks.setupSeries.mock.calls[1][0]).toEqual(mocks.setupSeries.mock.calls[0][0]);
  });

  it('defaults six-month schedules to June and December and allows a different cycle', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.change(screen.getByLabelText('How often?'), { target: { value: 'semi_annual' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    expect(screen.getByLabelText('One expected month')).toHaveValue('6');
    expect(screen.getByText(/Expected months: June, December/)).toBeInTheDocument();
    expect(screen.queryByText(/OWL can suggest the calendar quarter/i)).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('One expected month'), { target: { value: '1' } });
    expect(screen.getByText(/Expected months: January, July/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ cadence: expect.objectContaining({ frequency: 'semi_annual', anchor: { version: 1, month: 1 } }) }),
    })));
  });

  it('submits the default six-month cycle when unchanged', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.change(screen.getByLabelText('How often?'), { target: { value: 'semi_annual' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue without history' }));
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
      schedule: expect.objectContaining({ cadence: expect.objectContaining({ frequency: 'semi_annual', anchor: { version: 1, month: 6 } }) }),
    })));
  });

  it('does not claim an unverifiable legacy request belongs to a saved series', async () => {
    sessionStorage.setItem('guided-series-request:41', 'request-1');
    mocks.getSeriesSetup.mockResolvedValue({ series: { id: 'existing-result' } });
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByRole('link', { name: 'Inspect the saved series' })).toHaveAttribute('href', '/coverage/series/existing-result');
    expect(screen.getByRole('alert')).toHaveTextContent('no request to compare');
    expect(sessionStorage.getItem('guided-series-request:41')).toBe('request-1');
    expect(mocks.getSeriesSetup).toHaveBeenCalledWith('request-1');
    expect(mocks.setupSeries).not.toHaveBeenCalled();
  });

  it('does not release an unverifiable legacy request after another payload was rejected', async () => {
    sessionStorage.setItem('guided-series-request:41', 'request-1');
    mocks.getSeriesSetup.mockRejectedValueOnce(rejectedSetup());
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('no request to compare');
    expect(sessionStorage.getItem('guided-series-request:41')).toBe('request-1');
    expect(screen.getByRole('button', { name: 'Check saved result' })).toBeInTheDocument();
  });

  it('proposes groups, leaves uncertain evidence unassigned, and saves each series separately', async () => {
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'Checking', created: '2026-10-31', document_type: 'Statement', tags: [], account_identifier_display: '4821' },
      { id: 3, title: 'Savings', created: '2026-10-30', document_type: 'Statement', tags: [], account_identifier_display: '1394' },
      { id: 4, title: 'Unclear', created: '2026-10-29', document_type: null, tags: [] },
    ]);
    mocks.setupSeries.mockResolvedValueOnce({ series: { id: 'checking' } }).mockRejectedValueOnce(new Error('Connection lost')).mockResolvedValueOnce({ series: { id: 'savings' } });
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.change(screen.getByLabelText('What should happen?'), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    for (const title of ['Checking', 'Savings', 'Unclear']) fireEvent.click(screen.getByRole('checkbox', { name: `Select ${title}` }));
    fireEvent.click(screen.getByRole('button', { name: 'Propose separate series' }));
    expect(screen.getByText(/1 document is unassigned/)).toBeInTheDocument();
    const checking = screen.getByRole('region', { name: 'Proposal Harbor Bank Statement 4821' });
    expect(within(checking).getByRole('button', { name: /Review settings/ })).toBeDisabled();
    fireEvent.click(within(checking).getByRole('checkbox'));
    fireEvent.click(within(checking).getByRole('button', { name: /Review settings/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    expect(await screen.findByText('Created ·')).toBeInTheDocument();
    expect(mocks.setupSeries).toHaveBeenCalledTimes(1);
    expect(mocks.setupSeries.mock.calls[0][0].series).toEqual(expect.objectContaining({ name: 'Harbor Bank Statement 4821', document_ids: [1] }));
    const savings = screen.getByRole('region', { name: 'Proposal Harbor Bank Statement 1394' });
    fireEvent.click(within(savings).getByRole('checkbox'));
    fireEvent.click(within(savings).getByRole('button', { name: /Review settings/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Connection lost');
    fireEvent.click(screen.getByRole('button', { name: 'Retry the same request' }));
    await waitFor(() => expect(screen.getAllByText('Created ·')).toHaveLength(2));
    expect(mocks.setupSeries.mock.calls[1][0]).toEqual(mocks.setupSeries.mock.calls[2][0]);
    expect(mocks.setupSeries.mock.calls[1][0].series.document_ids).toEqual([3]);
  });

  it('allows manual assignment and invalidates group review when membership changes', async () => {
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Records' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Checking statement' }));
    fireEvent.click(screen.getByRole('button', { name: 'Propose separate series' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add a group' }));
    fireEvent.change(screen.getByLabelText('Series name'), { target: { value: 'My records' } });
    fireEvent.change(screen.getByLabelText(/Checking statement · Account unresolved/), { target: { value: 'manual:1' } });
    fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed this group/ }));
    expect(screen.getByRole('button', { name: 'Review settings for My records' })).toBeEnabled();
    fireEvent.change(screen.getByLabelText(/Checking statement · Account unresolved/), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Review settings for My records' })).toBeDisabled();
  });

  it('recovers an uncertain proposal save with remaining groups intact', async () => {
    sessionStorage.setItem('guided-series-request:41', JSON.stringify({
      requestId: 'request-1', body: { request_id: 'request-1', series: { source_correspondent_id: 41, name: 'One', kind: 'statement', document_ids: [1] } },
      proposal: { groupId: 'one', selected: [1], sourceActivated: false, groups: [
        { id: 'one', name: 'One', kind: 'statement', documentIds: [1], reviewed: true },
        { id: 'two', name: 'Two', kind: 'statement', documentIds: [], reviewed: false },
      ] },
    }));
    mocks.checkSeriesSetup.mockResolvedValue({ series: { id: 'saved-one' } });
    renderSetup();
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved result' }));
    expect(await screen.findByRole('link', { name: 'View series' })).toHaveAttribute('href', '/coverage/series/saved-one');
    expect(screen.getByRole('region', { name: 'Proposal Two' })).toBeInTheDocument();
    expect(mocks.setupSeries).not.toHaveBeenCalled();
  });

  it('keeps already created groups visible after a later save is rejected', async () => {
    mocks.documents.mockResolvedValue([
      { id: 1, title: 'Checking', created: '2026-10-31', document_type: 'Statement', tags: [], account_identifier_display: '4821' },
      { id: 3, title: 'Savings', created: '2026-10-30', document_type: 'Statement', tags: [], account_identifier_display: '1394' },
    ]);
    mocks.setupSeries.mockResolvedValueOnce({ series: { id: 'checking' } }).mockRejectedValueOnce(rejectedSetup());
    renderSetup();
    fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
    fireEvent.change(screen.getByLabelText('What should happen?'), { target: { value: 'none' } });
    fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Checking' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Savings' }));
    fireEvent.click(screen.getByRole('button', { name: 'Propose separate series' }));
    for (const account of ['4821', '1394']) {
      const group = screen.getByRole('region', { name: `Proposal Harbor Bank Statement ${account}` });
      fireEvent.click(within(group).getByRole('checkbox'));
      fireEvent.click(within(group).getByRole('button', { name: /Review settings/ }));
      fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
      if (account === '4821') await screen.findByText('Created ·');
    }
    expect(await screen.findByRole('alert')).toHaveTextContent('Membership changed');
    fireEvent.click(screen.getByRole('button', { name: 'Back' }));
    expect(screen.getByRole('link', { name: 'View series' })).toHaveAttribute('href', '/coverage/series/checking');
    expect(screen.getByRole('region', { name: 'Proposal Harbor Bank Statement 1394' })).toBeInTheDocument();
  });
});
