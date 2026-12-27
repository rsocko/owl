import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import SeriesPeriodReview from './SeriesPeriodReview';

const { periods, confirm, recognition } = vi.hoisted(() => ({ periods: vi.fn(), confirm: vi.fn(), recognition: vi.fn() }));
vi.mock('../../lib/api', () => ({ endpoints: { coverage: { seriesPeriods: periods, confirmPeriod: confirm, recognitionWithDocumentDate: recognition } } }));

beforeEach(() => {
  periods.mockReset().mockResolvedValue([{
    id: 'period-1', period_key: '2026-10', series_id: 's1', schedule_name: 'Monthly bill', due_end: '2026-10-31', state: 'fulfilled',
    fulfilled_document_id: 7, period_document_ids: [7],
  }]);
  confirm.mockReset().mockResolvedValue({
    id: 'period-1', period_key: '2026-10', schedule_name: 'Monthly bill',
    fulfilled_document_id: 7,
  });
  recognition.mockReset().mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
});

it('requires an explicit primary for an occupied period and keeps both documents', async () => {
  const compare = vi.fn();
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={compare} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  expect(screen.getByRole('button', { name: 'Review period match' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Compare document #7' }));
  expect(compare).toHaveBeenCalledWith(7, '2026-10');
  fireEvent.click(screen.getByLabelText('Keep document #7 as primary'));
  fireEvent.click(screen.getByRole('button', { name: 'Review period match' }));
  fireEvent.click(await screen.findByLabelText('I confirm document #1 for this schedule and period'));
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('I confirm document #7 for this schedule and period'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('period-1', 1, 7, 7, [7],
    { 1: { conflicts: [], unverified: ['covered_period'] }, 7: { conflicts: [], unverified: ['covered_period'] } },
    { 1: [], 7: [] }));
  expect(await screen.findByText(/All documents are retained/)).toBeInTheDocument();
});

it('requires choosing a primary when older overlapping documents have none', async () => {
  periods.mockResolvedValue([{
    id: 'period-1', period_key: '2026-10', series_id: 's1', schedule_name: 'Monthly bill', due_end: '2026-10-31', state: 'missing',
    fulfilled_document_id: null, period_document_ids: [1, 7, 8],
  }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  expect(screen.getByRole('button', { name: 'Review period match' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Make document #8 primary'));
  fireEvent.click(screen.getByRole('button', { name: 'Review period match' }));
  fireEvent.click(await screen.findByLabelText('I confirm document #1 for this schedule and period'));
  fireEvent.click(screen.getByLabelText('I confirm document #8 for this schedule and period'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('period-1', 1, 8, null, [1, 7, 8], expect.any(Object), expect.any(Object)));
});

it('surfaces conflicting updates without reporting success', async () => {
  confirm.mockRejectedValue(new Error('Period changed; refresh.'));
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  fireEvent.click(screen.getByLabelText('Make this document primary'));
  fireEvent.click(screen.getByRole('button', { name: 'Review period match' }));
  fireEvent.click(await screen.findByLabelText('I confirm document #1 for this schedule and period'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Period changed');
  expect(screen.queryByText(/Period confirmed/)).not.toBeInTheDocument();
});

it('navigates periods without selecting one or offering a schedule selector', async () => {
  periods.mockResolvedValue([
    ...Array.from({ length: 8 }, (_, index) => ({
      id: `p${index}`, period_key: `2026-0${index + 1}`, series_id: 's1',
      schedule_name: 'Monthly bill', due_end: `2026-0${index + 1}-28`,
      state: 'missing', period_document_ids: [], fulfilled_document_id: null,
    })),
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-01-10" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  expect(await screen.findByRole('radio', { name: /2026-01.*missing/i })).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
  expect(screen.getByRole('radio', { name: /2026-08.*missing/i })).toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Review period match' })).not.toBeInTheDocument();
});

it('reports when the requested period is unavailable without selecting a different period', async () => {
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    initialPeriodId="missing-period" initialPeriodKey="2026-10" onCompare={() => {}} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('The requested period is not available');
  expect(screen.getByRole('radio', { name: /2026-10/ })).not.toBeChecked();
  expect(screen.queryByRole('button', { name: 'Review period match' })).not.toBeInTheDocument();
});

it('requires explicit acknowledgment for each document conflict', async () => {
  recognition.mockResolvedValue({
    conflicts: [{ code: 'document_type', expected: 2, actual: 3 }], unverified: ['covered_period'],
  });
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  fireEvent.click(screen.getByLabelText('Make this document primary'));
  fireEvent.click(screen.getByRole('button', { name: 'Review period match' }));
  fireEvent.click(await screen.findByLabelText('I confirm document #1 for this schedule and period'));
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Override these conflicts for document #1'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
});

it('shows date-based suggestions and period states without assigning a period', async () => {
  periods.mockResolvedValue([
    { id: 'oct', period_key: '2026-10', series_id: 'e1', schedule_name: 'Monthly bill',
      due_end: '2026-10-31', state: 'fulfilled', fulfilled_document_id: 7, period_document_ids: [7] },
    { id: 'nov', period_key: '2026-11', series_id: 'e1', schedule_name: 'Monthly bill',
      due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    { id: 'dec', period_key: '2026-12', series_id: 'e1', schedule_name: 'Monthly bill',
      due_end: '2026-12-31', state: 'upcoming', fulfilled_document_id: null, period_document_ids: [] },
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-11-27" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  expect(await screen.findByText(/May match 2026-11/)).toBeInTheDocument();
  expect(screen.getByText(/based on the document date/)).toHaveTextContent('not an assignment');
  expect(screen.getByRole('radio', { name: /2026-10.*Covered by #7/ })).not.toBeChecked();
  expect(screen.getByRole('radio', { name: /2026-11.*missing.*Possible match/ })).not.toBeChecked();
  expect(screen.getByRole('radio', { name: /2026-12.*upcoming/ })).not.toBeChecked();
  expect(confirm).not.toHaveBeenCalled();
});

it('shows a candidate series timeline without allowing a period selection', async () => {
  periods.mockResolvedValue([{
    id: 'nov', period_key: '2026-11', series_id: 'e1', schedule_name: 'Monthly bill',
    due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [],
  }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-11-27" seriesId="s1" isMember={false}
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  expect(await screen.findByText(/May match 2026-11/)).toBeInTheDocument();
  expect(screen.getByText(/Confirm series membership before assigning/)).toBeInTheDocument();
  expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  expect(confirm).not.toHaveBeenCalled();
});

it('reports an existing assignment instead of suggesting another month', async () => {
  periods.mockResolvedValue([
    { id: 'oct', period_key: '2026-10', series_id: 'e1', schedule_name: 'Monthly bill',
      due_end: '2026-10-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] },
    { id: 'nov', period_key: '2026-11', series_id: 'e1', schedule_name: 'Monthly bill',
      due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-11-27" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  expect(await screen.findByText(/assigned to 2026-10/)).toBeInTheDocument();
  expect(screen.queryByText(/May match/)).not.toBeInTheDocument();
});

it('shows coverage without suggesting a period when the document date is invalid', async () => {
  render(<SeriesPeriodReview documentId={1} documentDate="2026-02-30" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  expect(await screen.findByRole('radio', { name: /2026-10/ })).toBeInTheDocument();
  expect(screen.getByText(/showing periods near today without a date-based suggestion/)).toBeInTheDocument();
  expect(screen.queryByText(/May match/)).not.toBeInTheDocument();
});
