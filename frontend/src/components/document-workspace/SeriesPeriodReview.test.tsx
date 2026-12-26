import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import SeriesPeriodReview from './SeriesPeriodReview';

const { periods, confirm } = vi.hoisted(() => ({ periods: vi.fn(), confirm: vi.fn() }));
vi.mock('../../lib/api', () => ({ endpoints: { coverage: { seriesPeriods: periods, confirmPeriod: confirm } } }));

beforeEach(() => {
  periods.mockReset().mockResolvedValue([{
    id: 'period-1', period_key: '2026-10', expectation_id: 'e1', expectation_name: 'Monthly bill', due_end: '2026-10-31', state: 'fulfilled',
    fulfilled_document_id: 7, period_document_ids: [7],
  }]);
  confirm.mockReset().mockResolvedValue({
    id: 'period-1', period_key: '2026-10', expectation_name: 'Monthly bill',
    fulfilled_document_id: 7,
  });
});

it('requires an explicit primary for an occupied period and keeps both documents', async () => {
  const compare = vi.fn();
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={compare} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose period' }));
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Compare document #7' }));
  expect(compare).toHaveBeenCalledWith(7, '2026-10');
  fireEvent.click(screen.getByLabelText('Keep document #7 as primary'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('period-1', 1, 7, 7, [7]));
  expect(await screen.findByText(/All documents are retained/)).toBeInTheDocument();
});

it('requires choosing a primary when older overlapping documents have none', async () => {
  periods.mockResolvedValue([{
    id: 'period-1', period_key: '2026-10', expectation_id: 'e1', expectation_name: 'Monthly bill', due_end: '2026-10-31', state: 'missing',
    fulfilled_document_id: null, period_document_ids: [1, 7, 8],
  }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose period' }));
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Make document #8 primary'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('period-1', 1, 8, null, [1, 7, 8]));
});

it('surfaces conflicting updates without reporting success', async () => {
  confirm.mockRejectedValue(new Error('Period changed; refresh.'));
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose period' }));
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  fireEvent.click(screen.getByLabelText('Make this document primary'));
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Period changed');
  expect(screen.queryByText(/Period confirmed/)).not.toBeInTheDocument();
});

it('navigates periods and switches between expectations without selecting one', async () => {
  periods.mockResolvedValue([
    ...Array.from({ length: 8 }, (_, index) => ({
      id: `p${index}`, period_key: `2026-0${index + 1}`, expectation_id: 'e1',
      expectation_name: 'Monthly bill', due_end: `2026-0${index + 1}-28`,
      state: 'missing', period_document_ids: [], fulfilled_document_id: null,
    })),
    { id: 'year', period_key: '2026', expectation_id: 'e2', expectation_name: 'Annual statement',
      due_end: '2026-12-31', state: 'upcoming', period_document_ids: [], fulfilled_document_id: null },
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-01-10" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Choose period' }));
  expect(await screen.findByRole('radio', { name: /2026-01.*missing/i })).not.toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
  expect(screen.getByRole('radio', { name: /2026-08.*missing/i })).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Expectation'), { target: { value: 'e2' } });
  expect(screen.getByRole('radio', { name: /2026.*upcoming/i })).not.toBeChecked();
  expect(screen.queryByRole('button', { name: 'Confirm period match' })).not.toBeInTheDocument();
});
