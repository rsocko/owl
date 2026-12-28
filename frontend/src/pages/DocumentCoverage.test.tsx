import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentCoverage from './DocumentCoverage';

const mocks = vi.hoisted(() => ({
  list: vi.fn(),
  series: vi.fn(),
  sources: vi.fn(),
  updateSeriesSchedule: vi.fn(),
  detail: vi.fn(),
  nearMatches: vi.fn(),
  extendGrace: vi.fn(),
  reassign: vi.fn(),
  skip: vi.fn(),
  restore: vi.fn(),
  recognition: vi.fn(),
  discardRecognition: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  endpoints: {
    coverage: mocks,
    documentSources: {
      series: mocks.series,
      list: mocks.sources,
      updateSeriesSchedule: mocks.updateSeriesSchedule,
    },
  },
}));

vi.mock('../components/DocumentViewerModal', () => ({
  default: ({ documentId, title, onClose }: { documentId: number; title: string; onClose: () => void }) =>
    <div role="dialog" aria-label="Document viewer"><span>{title} (#{documentId})</span><button onClick={onClose}>Close viewer</button></div>,
}));

const rows = [
  {
    id: 'missing-tax',
    series_id: 'tax-series',
    source_correspondent_id: 1,
    source_name: 'County Tax Office',
    series_name: 'Annual assessment',
    kind: 'tax_document',
    period_key: '2026',
    due_start: '2026-02-01',
    due_end: '2026-02-15',
    importance: 'critical',
    grace_period_days: 3,
    grace_extended_until: null,
    state: 'missing',
    fulfilled_document_id: null,
    fulfilled_at: null,
    evaluated_at: '2026-10-18T12:00:00Z',
    schedule_review_required: false,
  },
  {
    id: 'statement',
    series_id: 'statement-series',
    source_correspondent_id: 2,
    source_name: 'Harbor Bank',
    series_name: 'Monthly checking',
    kind: 'statement',
    period_key: '2026-10',
    due_start: '2026-10-20',
    due_end: '2026-10-25',
    importance: 'routine',
    grace_period_days: 0,
    grace_extended_until: null,
    state: 'due_soon',
    fulfilled_document_id: null,
    fulfilled_at: null,
    evaluated_at: '2026-10-18T12:00:00Z',
    schedule_review_required: false,
  },
  {
    id: 'renewal',
    series_id: 'renewal-series',
    source_correspondent_id: 3,
    source_name: 'Pine Mutual',
    series_name: 'Homeowners renewal',
    kind: 'renewal',
    period_key: '2026',
    due_start: '2026-10-01',
    due_end: '2026-10-20',
    importance: 'important',
    grace_period_days: 0,
    grace_extended_until: null,
    state: 'fulfilled',
    fulfilled_document_id: 55,
    fulfilled_at: '2026-10-08',
    evaluated_at: '2026-10-18T12:00:00Z',
    schedule_review_required: false,
  },
  {
    id: 'invoice',
    series_id: 'invoice-series',
    source_correspondent_id: 4,
    source_name: 'Cedar Dental',
    series_name: 'Patient invoice',
    kind: 'invoice',
    period_key: 'arrival',
    due_start: '2026-10-01',
    due_end: '2026-10-31',
    importance: 'important',
    grace_period_days: 0,
    grace_extended_until: null,
    state: 'unmonitored',
    fulfilled_document_id: null,
    fulfilled_at: null,
    evaluated_at: '2026-10-18T12:00:00Z',
    schedule_review_required: false,
  },
];

describe('DocumentCoverage', () => {
  beforeEach(() => {
    mocks.list.mockReset().mockResolvedValue(rows);
    mocks.series.mockReset().mockResolvedValue([]);
    mocks.sources.mockReset().mockResolvedValue([
      { correspondent_id: 1, current_name: 'County Tax Office', icon: 'upload', updated_at: 'source-rev' },
      { correspondent_id: 2, current_name: 'Harbor Bank' },
      { correspondent_id: 3, current_name: 'Pine Mutual' },
      { correspondent_id: 4, current_name: 'Cedar Dental' },
    ]);
    mocks.updateSeriesSchedule.mockReset().mockResolvedValue({});
    mocks.detail.mockReset().mockResolvedValue({
      occurrence: rows[0],
      series: {
        id: 'tax-series',
        source_correspondent_id: 1,
        name: 'Property assessment',
        kind: 'tax_document',
        document_ids: [10],
        schedule: {
          name: 'Annual assessment', expectation_mode: 'recurring', status: 'confirmed',
          importance: 'critical', monitoring_mode: 'presence', grace_period_days: 3,
          acquisition_notes: 'Download the assessment from the county portal.',
          evidence: { source: 'user', reason_codes: ['user_confirmed'], sample_size: 1 },
        },
        membership_revision: 1,
        created_at: '2026-01-01',
        updated_at: '2026-01-01',
      },
      recent_document_ids: [10],
    });

    mocks.nearMatches.mockReset().mockResolvedValue([
      {
        document_id: 77,
        title: '2026 property assessment',
        document_date: '2026-02-18',
        document_type: 'Tax form',
        already_assigned: false,
      },
    ]);
    mocks.extendGrace.mockReset().mockResolvedValue({});
    mocks.reassign.mockReset().mockResolvedValue({});
    mocks.skip.mockReset().mockResolvedValue({});
    mocks.restore.mockReset().mockResolvedValue({});
    mocks.recognition.mockReset().mockResolvedValue({ conflicts: [], unverified: [] });
    mocks.discardRecognition.mockReset().mockResolvedValue({});
  });

  it('shows a coverage skeleton until the ledger loads', async () => {
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);
    const loading = screen.getByRole('status', { name: 'Evaluating confirmed schedules…' });
    expect(loading.querySelector('.skeleton-line')).toBeInTheDocument();
    expect((await screen.findAllByText('County Tax Office')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('status', { name: 'Evaluating confirmed schedules…' })).not.toBeInTheDocument();
  });

  it('shows a skeleton while occurrence evidence loads', async () => {
    mocks.detail.mockImplementation(() => new Promise(() => {}));
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);
    fireEvent.click((await screen.findAllByText('County Tax Office')).find((element) => element.tagName === 'STRONG')!);
    const loading = screen.getByRole('status', { name: 'Loading occurrence evidence…' });
    expect(loading.querySelector('.skeleton-line')).toBeInTheDocument();
  });

  it('opens a linked occurrence outside the current ledger window', async () => {
    const detail = await mocks.detail();
    const future = { ...rows[0], id: 'future', state: 'upcoming', period_key: '2027', due_start: '2027-01-01', due_end: '2027-01-15' };
    mocks.detail.mockResolvedValue({ ...detail, occurrence: future });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=future']}><DocumentCoverage /></MemoryRouter>);
    expect(await screen.findByRole('complementary', { name: 'Coverage detail for Annual assessment' })).toBeInTheDocument();
    expect(await screen.findByText('Schedule grace: 3 days after the expected window before a missing-document alert.')).toBeInTheDocument();
    expect(screen.getByText(/Expected windows exclude schedule grace days/)).toBeInTheDocument();
    expect(screen.queryByText(/could not be loaded/)).not.toBeInTheDocument();
    expect(mocks.detail).toHaveBeenCalledWith('future');
  });

  it('labels historical coverage as paused during series migration review', async () => {
    const detail = await mocks.detail();
    const historical = { ...rows[0], id: 'historical', state: 'missing' };
    mocks.detail.mockResolvedValue({ ...detail, occurrence: historical, series: { ...detail.series, id: 'series-a', migration_review_required: true } });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=historical']}><DocumentCoverage /></MemoryRouter>);
    expect(await screen.findByText('Monitoring paused for migration review')).toBeInTheDocument();
    expect(screen.getByText('Last recorded state: Missing. It may predate the pause.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review series settings' })).toHaveAttribute('href', '/coverage/series/series-a/settings');
    expect(screen.queryByRole('button', { name: 'Skip this period' })).not.toBeInTheDocument();
  });

  it('reports an unavailable linked occurrence rather than silently hiding it', async () => {
    mocks.detail.mockRejectedValue(new Error('Period unavailable'));
    render(<MemoryRouter initialEntries={['/coverage?occurrence=future']}><DocumentCoverage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Period unavailable');
  });

  it('still opens a linked occurrence when the ledger evaluation is unavailable', async () => {
    mocks.list.mockRejectedValue(new Error('Evaluation offline'));
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Evaluation offline');
    expect(await screen.findByRole('complementary', { name: 'Coverage detail for Annual assessment' })).toBeInTheDocument();
  });

  it('filters coverage across document kinds and states', async () => {
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);
    expect((await screen.findAllByText('County Tax Office')).length).toBeGreaterThan(0);
    expect(screen.getAllByText('Harbor Bank').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Pine Mutual').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Cedar Dental').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText('Document kind'), { target: { value: 'statement' } });
    expect(screen.getAllByText('Harbor Bank').length).toBeGreaterThan(0);
    expect(screen.queryAllByText('County Tax Office').some((element) => element.tagName === 'STRONG')).toBe(false);

    fireEvent.change(screen.getByLabelText('Coverage state'), { target: { value: 'missing' } });
    expect(screen.getByText('No occurrences match these filters')).toBeInTheDocument();
  });

  it('shows correspondent and series icons in coverage rows', async () => {
    mocks.series.mockResolvedValue([{
      id: 'tax-series',
      source_correspondent_id: 1,
      name: 'Annual assessment',
      kind: 'tax_document',
      icon: 'upload',
      updated_at: 'series-rev',
    }]);
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);
    await waitFor(() => expect(document.querySelector('.coverage-row')).toBeInTheDocument());
    const row = document.querySelector('.coverage-row')!;
    expect(row.querySelector('.coverage-row-correspondent .correspondent-icon img')).toHaveAttribute(
      'src', '/api/sources/1/custom-icon?revision=source-rev',
    );
    expect(row.querySelector('.coverage-row-series .correspondent-icon img')).toHaveAttribute(
      'src', '/api/series/tax-series/custom-icon?revision=series-rev',
    );
  });

  it('supports occurrence recovery without claiming connector fulfillment', async () => {
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);
    fireEvent.click((await screen.findAllByText('County Tax Office')).find((element) => element.tagName === 'STRONG')!);
    expect(await screen.findByText('Schedule and evidence')).toBeInTheDocument();
    expect(screen.getByText('Download the assessment from the county portal.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Inspect near matches' }));
    expect(await screen.findByText('2026 property assessment')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review document' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /I confirm this document was received/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm received by you' }));
    await waitFor(() => expect(mocks.reassign).toHaveBeenCalledWith('missing-tax', 77, '2026-02-18', [], { conflicts: [], unverified: [] }, { confirm_by_user: true, covered_start: null, covered_end: null }));
  });

  it('retires the owning series schedule rather than an expectation', async () => {
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Retire schedule' }));
    await waitFor(() => expect(mocks.updateSeriesSchedule).toHaveBeenCalledWith('tax-series', { status: 'retired' }));
  });

  it('shows advisory covered-date suggestions without changing the selected match', async () => {
    const detail = await mocks.detail();
    mocks.detail.mockResolvedValue({
      ...detail,
      series: { ...detail.series, schedule: {
        ...detail.series.schedule,
        cadence: { frequency: 'monthly', availability_delay_days: 0, grace_period_days: 0 },
        covered_period_convention: 'end_date',
      } },
    });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect near matches' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    expect(await screen.findByText(/document date is not evidence of coverage/i)).toBeInTheDocument();
    expect(screen.queryByText('Suggested period:')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Covered period starts'), { target: { value: '2026-01-12' } });
    fireEvent.change(screen.getByLabelText('Covered period ends'), { target: { value: '2026-02-11' } });
    expect(screen.getByText('2026-02')).toBeInTheDocument();
    expect(mocks.reassign).not.toHaveBeenCalled();
    expect(screen.getByText(/not saved if you leave a proposal unverified/i)).toBeInTheDocument();
  });

  it('requires manual period selection for anchored annual schedules', async () => {
    const detail = await mocks.detail();
    mocks.detail.mockResolvedValue({
      ...detail,
      series: { ...detail.series, schedule: {
        ...detail.series.schedule,
        cadence: {
          frequency: 'annual', anchor: { version: 1, month: 1 },
          availability_delay_days: 0, grace_period_days: 0,
        } },
        covered_period_convention: 'end_date',
      },
    });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect near matches' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    fireEvent.change(await screen.findByLabelText('Covered period starts'), { target: { value: '2025-01-01' } });
    fireEvent.change(screen.getByLabelText('Covered period ends'), { target: { value: '2025-12-31' } });
    expect(screen.getByText(/Choose the period manually for quarterly, six-month, or annual schedules/i)).toBeInTheDocument();
    expect(screen.queryByText(/Suggested period:/i)).not.toBeInTheDocument();
    expect(mocks.reassign).not.toHaveBeenCalled();
  });

  it('requires an explicit conflict override and keeps unavailable evidence unverified', async () => {
    const conflicts = [{ code: 'document_type', expected: 4, actual: 9 }];
    mocks.recognition.mockResolvedValue({ conflicts, unverified: ['covered_period'] });
    mocks.reassign.mockResolvedValue({ pending_document_id: 77 });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect near matches' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    const save = await screen.findByRole('button', { name: 'Save unverified proposal' });
    expect(save).toBeDisabled();
    expect(screen.getByText(/Cannot verify: covered period/i)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: /Override these specific conflicts/ }));
    fireEvent.click(save);
    await waitFor(() => expect(mocks.reassign).toHaveBeenCalledWith('missing-tax', 77, '2026-02-18', conflicts, { conflicts, unverified: ['covered_period'] }, undefined));
  });

  it('records an explicit human confirmation with covered dates', async () => {
    const conflicts = [{ code: 'document_type', expected: 4, actual: 9 }];
    mocks.recognition.mockResolvedValue({ conflicts, unverified: ['covered_period'] });
    mocks.reassign.mockResolvedValue({ confirmed_by_user: true });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect near matches' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: /I confirm this document was received/ }));
    fireEvent.change(screen.getByLabelText('Covered period starts'), { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getByLabelText('Covered period ends'), { target: { value: '2026-01-31' } });
    expect(screen.getByRole('button', { name: 'Confirm received by you' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /Override these specific conflicts/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm received by you' }));
    await waitFor(() => expect(mocks.reassign).toHaveBeenCalledWith(
      'missing-tax', 77, '2026-02-18', conflicts, { conflicts, unverified: ['covered_period'] },
      { confirm_by_user: true, covered_start: '2026-01-01', covered_end: '2026-01-31' },
    ));
  });

  it('summarizes saved evidence and previews the confirmed document', async () => {
    const detail = await mocks.detail();
    mocks.detail.mockResolvedValue({
      ...detail,
      occurrence: { ...detail.occurrence, confirmed_by_user: true, fulfilled_document_id: 77, confirmation_review_required: true },
      human_confirmation: {
        document_id: 77, covered_start: '2026-01-01', covered_end: '2026-01-31',
        review_required: true, updated_at: '2026-02-01',
        evidence: {
          rule: { match_series: true, match_kind: true, match_calendar_period: true, required_tag_ids: [3], required_document_type_id: 4 },
          paperless: { correspondent: 1, created_date: '2026-02-18', tags: [8], document_type: 9 },
          acknowledged_conflicts: [{ code: 'document_type', expected: 4, actual: 9 }],
          review: { conflicts: [{ code: 'document_type', expected: 4, actual: 9 }], unverified: ['covered_period'], evidence: {
            covered_dates: { input_revision: 'synthetic', freshness: 'stale', status: 'ambiguous', ocr_truncated: true, candidates: [
              { start_date: '2026-01-01', end_date: '2026-01-31', source: 'ocr', confidence: 'medium', evidence: 'Synthetic period' },
            ] },
          } },
        },
      },
    });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Evidence recorded with your confirmation'));
    expect(screen.getByText('2026-01-01 to 2026-01-31')).toBeInTheDocument();
    expect(screen.getByText(/Document Type: required 4, found 9/)).toBeInTheDocument();
    expect(screen.getByText(/Stale · Ambiguous/)).toHaveTextContent('Analysis used incomplete text');
    expect(screen.getByText(/Synthetic period/)).toBeInTheDocument();
    expect(screen.getByText(/Evidence has changed or is unavailable/)).toBeInTheDocument();
    expect(document.querySelector('pre')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Preview confirmed document' }));
    expect(within(screen.getByRole('dialog', { name: 'Document viewer' })).getByText('Paperless #77 (#77)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close viewer' }));
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(mocks.reassign).not.toHaveBeenCalled();
  });

  it('opens the selected document in the viewer without confirming it', async () => {
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect near matches' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Preview selected document' }));
    expect(within(screen.getByRole('dialog', { name: 'Document viewer' })).getByText('2026 property assessment (#77)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close viewer' }));
    expect(screen.getByRole('checkbox', { name: /I confirm this document was received/ })).not.toBeChecked();
    expect(mocks.reassign).not.toHaveBeenCalled();
  });

  it('distinguishes missing historical evidence from a clean review', async () => {
    const detail = await mocks.detail();
    mocks.detail.mockResolvedValue({
      ...detail,
      human_confirmation: {
        document_id: 77, covered_start: null, covered_end: null,
        review_required: false, updated_at: '2026-02-01', evidence: {},
      },
    });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByText('Evidence recorded with your confirmation'));
    expect(screen.getAllByText('Not recorded').length).toBeGreaterThan(1);
    expect(screen.queryByText('None recorded')).not.toBeInTheDocument();
  });

  it('only offers fresh extracted dates as an advisory choice', async () => {
    mocks.recognition.mockResolvedValue({
      conflicts: [], unverified: ['covered_period'],
      evidence: { covered_dates: {
        input_revision: 'synthetic', freshness: 'fresh', status: 'conclusive', ocr_truncated: true,
        candidates: [{ start_date: '2026-01-01', end_date: '2026-01-31', source: 'ocr', confidence: 'medium', evidence: 'Synthetic period' }],
      } },
    });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect near matches' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Use these dates' }));
    expect(screen.getByText(/Analysis used incomplete text/)).toBeInTheDocument();
    expect(screen.getByLabelText('Covered period starts')).toHaveValue('2026-01-01');
    expect(screen.getByLabelText('Covered period ends')).toHaveValue('2026-01-31');
    expect(mocks.reassign).not.toHaveBeenCalled();
  });

  it('does not offer stale extracted dates for selection', async () => {
    mocks.recognition.mockResolvedValue({
      conflicts: [], unverified: ['covered_period'],
      evidence: { covered_dates: {
        input_revision: 'stale', freshness: 'stale', status: 'conclusive',
        candidates: [{ start_date: '2026-01-01', end_date: '2026-01-31', source: 'ocr', confidence: 'medium', evidence: 'Synthetic period' }],
      } },
    });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect near matches' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document' }));
    expect(await screen.findByText(/Extracted dates are stale or unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Use these dates' })).not.toBeInTheDocument();
  });

  it('lets a pending proposal be reviewed again or discarded', async () => {
    const detail = await mocks.detail();
    mocks.detail.mockResolvedValue({
      ...detail,
      pending_match: {
        document_id: 77, document_date: '2026-02-18',
        recognition: { conflicts: [], unverified: ['covered_period'] },
      },
    });
    mocks.recognition.mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    expect(await screen.findByText(/Unverified proposal: Paperless #77/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review proposal again' }));
    expect(await screen.findByRole('button', { name: 'Save unverified proposal' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard proposal' }));
    await waitFor(() => expect(mocks.discardRecognition).toHaveBeenCalledWith('missing-tax'));
  });

  it('skips only a missing period and keeps it out of missing and fulfilled counts', async () => {
    const skippedRows = [{ ...rows[0], state: 'skipped' }, ...rows.slice(1)];
    mocks.list.mockReset().mockResolvedValueOnce(rows).mockResolvedValueOnce(skippedRows);
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);

    fireEvent.click((await screen.findAllByText('Pine Mutual')).find((element) => element.tagName === 'STRONG')!);
    expect(await screen.findByText('Schedule and evidence')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Skip this period|Restore missing warning/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Close coverage detail' })[0]);

    fireEvent.click((await screen.findAllByText('County Tax Office')).find((element) => element.tagName === 'STRONG')!);
    fireEvent.click(await screen.findByRole('button', { name: /Skip this period/ }));
    await waitFor(() => expect(mocks.skip).toHaveBeenCalledWith('missing-tax'));
    const summary = screen.getByRole('region', { name: 'Coverage summary' });
    expect(within(summary).getByRole('button', { name: /Skipped by operator\s*1/ })).toBeInTheDocument();
    expect(within(summary).getByRole('button', { name: /Missing\s*0/ })).toBeInTheDocument();
    expect(within(summary).getByRole('button', { name: /Fulfilled\s*1/ })).toBeInTheDocument();

    fireEvent.click(within(summary).getByRole('button', { name: /Missing\s*0/ }));
    expect(await screen.findByText('No occurrences match these filters')).toBeInTheDocument();
    expect(within(screen.getByRole('main')).queryByText('County Tax Office')).not.toBeInTheDocument();
  });

  it('restores a skipped period to the missing queue', async () => {
    const skippedRows = [{ ...rows[0], state: 'skipped' }, ...rows.slice(1)];
    mocks.list.mockReset().mockResolvedValueOnce(skippedRows).mockResolvedValueOnce(rows);
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);

    fireEvent.click((await screen.findAllByText('County Tax Office')).find((element) => element.tagName === 'STRONG')!);
    fireEvent.click(await screen.findByRole('button', { name: /Restore missing warning/ }));
    await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith('missing-tax'));
    const summary = screen.getByRole('region', { name: 'Coverage summary' });
    await waitFor(() => expect(within(summary).getByRole('button', { name: /Missing\s*1/ })).toBeInTheDocument());
  });

  it('shows schedule-review links even when the schedule has no coverage occurrence', async () => {
    mocks.series.mockResolvedValue([
      {
        id: 'quarterly-series',
        source_correspondent_id: 12,
        name: 'Quarterly employer statement',
        kind: 'statement',
        icon: 'upload',
        updated_at: 'quarterly-rev',
        status: 'confirmed',
        schedule_review_required: true,
      },
      {
        id: 'annual-series',
        source_correspondent_id: 13,
        name: 'Annual county assessment',
        kind: 'tax_document',
        status: 'confirmed',
        schedule_review_required: true,
      },
    ]);
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);

    expect(await screen.findByText('Schedules needing review')).toBeInTheDocument();
    expect(screen.getByText('Quarterly employer statement')).toBeInTheDocument();
    expect(screen.getByText('Annual county assessment')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review schedule for Quarterly employer statement' })
      .closest('li')?.querySelector('.coverage-review-series .correspondent-icon img')).toHaveAttribute(
        'src', '/api/series/quarterly-series/custom-icon?revision=quarterly-rev',
      );
    expect(screen.getByRole('link', { name: 'Review schedule for Quarterly employer statement' })).toHaveAttribute(
      'href',
      '/coverage/series/quarterly-series/settings',
    );
    expect(screen.getByRole('link', { name: 'Review schedule for Annual county assessment' })).toHaveAttribute(
      'href',
      '/coverage/series/annual-series/settings',
    );
  });

  it('keeps skip failures visible and recoverable', async () => {
    mocks.skip.mockRejectedValueOnce(new Error('Skip request was rejected'));
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);

    fireEvent.click((await screen.findAllByText('County Tax Office')).find((element) => element.tagName === 'STRONG')!);
    fireEvent.click(await screen.findByRole('button', { name: /Skip this period/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Skip request was rejected');
    expect(screen.getByRole('button', { name: /Skip this period/ })).toBeEnabled();
  });

  it('shows when schedule-review status cannot be loaded', async () => {
    mocks.series.mockRejectedValueOnce(new Error('Series service is unavailable'));
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Series service is unavailable');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  });

  it('shows a recoverable error state when coverage fails', async () => {
    mocks.list.mockRejectedValueOnce(new Error('Paperless is unavailable'));
    render(<MemoryRouter><DocumentCoverage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless is unavailable');
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled();
  });

  it('opens the requested occurrence and closes it without reopening', async () => {
    render(<MemoryRouter initialEntries={['/coverage?occurrence=missing-tax']}><DocumentCoverage /></MemoryRouter>);
    expect(await screen.findByText('Schedule and evidence')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Close coverage detail' })[0]);
    await waitFor(() => expect(screen.queryByText('Schedule and evidence')).not.toBeInTheDocument());
  });
});
