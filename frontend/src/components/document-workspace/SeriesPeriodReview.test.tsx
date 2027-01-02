import { act, fireEvent, render as renderBase, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import SeriesPeriodReview from './SeriesPeriodReview';

function render(ui: Parameters<typeof renderBase>[0]) {
  const result = renderBase(ui);
  fireEvent.click(screen.getByText(/^Review periods/));
  return result;
}

const { periods, confirm, recognition, core, save, assignments, dismiss } = vi.hoisted(() => ({ periods: vi.fn(), confirm: vi.fn(), recognition: vi.fn(), core: vi.fn(), save: vi.fn(), assignments: vi.fn(), dismiss: vi.fn() }));
vi.mock('../../lib/api', () => ({ endpoints: { documentSources: { seriesAssignments: assignments, dismissPeriodSuggestion: dismiss }, coverage: { seriesPeriods: periods, confirmPeriod: confirm, recognitionWithDocumentDate: recognition }, intake: { documentCore: core, saveDocument: save }, statements: { documentThumb: (id: string) => `/thumb/${id}` } } }));

beforeEach(() => {
  periods.mockReset().mockResolvedValue([{
    id: 'period-1', period_key: '2026-10', series_id: 's1', series_name: 'Monthly bill', due_end: '2026-10-31', state: 'fulfilled',
    fulfilled_document_id: 7, period_document_ids: [7],
  }]);
  confirm.mockReset().mockResolvedValue({
    id: 'period-1', period_key: '2026-10', series_name: 'Monthly bill',
    fulfilled_document_id: 7,
  });

  recognition.mockReset().mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
  core.mockReset().mockImplementation(async (id: number) => ({
    document: { id, title: `Statement ${id}`, created: '2026-10-14', modified: 'rev1', tags: [1], document_type: 3 },
    taxonomies: { tags: [{ id: 1, name: 'Existing', colour: '#123456' }, { id: 2, name: 'Finance', colour: '#abcdef' }], document_types: [{ id: 2, name: 'Invoice' }, { id: 3, name: 'Statement' }] },
    write_enabled: true,
  }));
  save.mockReset().mockResolvedValue({});
  assignments.mockReset().mockResolvedValue([{ document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [], dismissed_period_suggestions: [] }]);
  dismiss.mockReset().mockResolvedValue({});
});

it('marks period evidence for review without treating repeated IDs as multiple documents', async () => {
  periods.mockResolvedValue([
    { id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31', state: 'fulfilled', fulfilled_document_id: 7, pending_document_id: 8, period_document_ids: [7] },
    { id: 'b', period_key: '2026-11', series_name: 'Monthly', due_end: '2026-11-30', state: 'fulfilled', fulfilled_document_id: 9, period_document_ids: [9] },
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-11-14" seriesId="s1" showDateSuggestion={false} onCompare={() => {}} />);
  const multiple = await screen.findByRole('radio', { name: /2026-10.*2 documents to review/ });
  expect(multiple.closest('label')).toHaveClass('fulfilled', 'has-review');
  const single = screen.getByRole('radio', { name: /2026-11.*Covered by #9/ });
  expect(single.closest('label')).not.toHaveClass('has-review');
  expect(screen.getByText(/Possible matches and multiple documents/)).toHaveTextContent('not necessarily duplicates');
});

it('dismisses only the date suggestion and permits manual assignment after reload', async () => {
  const period = { id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] };
  periods.mockResolvedValue([period]);
  const { unmount } = render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss October 2026 suggestion' }));
  expect(await screen.findByRole('status')).toHaveTextContent('document remains in the series');
  expect(dismiss).toHaveBeenCalledWith('s1', 1, '2026-10');
  expect(confirm).not.toHaveBeenCalled();
  unmount();
  assignments.mockResolvedValue([{ document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [], dismissed_period_suggestions: ['2026-10'] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" preselectSuggestion onCompare={() => {}} />);
  const periodChoice = await screen.findByRole('radio', { name: /2026-10/ });
  await waitFor(() => expect(assignments).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole('button', { name: 'Dismiss October 2026 suggestion' })).not.toBeInTheDocument();
  expect(periodChoice).not.toBeChecked();
  fireEvent.click(periodChoice);
  expect(await screen.findByRole('button', { name: 'Confirm period match' })).toBeEnabled();
});

it('keeps the suggestion visible when dismissal fails', async () => {
  dismiss.mockRejectedValue(new Error('Please refresh.'));
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss October 2026 suggestion' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Please refresh.');
  expect(screen.getByRole('button', { name: 'Dismiss October 2026 suggestion' })).toBeEnabled();
});

it('groups dismissal with confirmation and retains the suggested period when selecting another', async () => {
  periods.mockResolvedValue([
    { id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    { id: 'b', period_key: '2026-11', series_name: 'Monthly', due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" preselectSuggestion onCompare={() => {}} />);
  const dismissButton = await screen.findByRole('button', { name: 'Dismiss October 2026 suggestion' });
  const confirmButton = await screen.findByRole('button', { name: 'Confirm period match' });
  expect(dismissButton.parentElement).toBe(confirmButton.parentElement);
  fireEvent.click(screen.getByRole('radio', { name: /2026-11/ }));
  expect(await screen.findByRole('button', { name: 'Confirm period match' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss October 2026 suggestion' }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith('s1', 1, '2026-10'));
});

it('suggests the subscription year and shows its month-level coverage', async () => {
  periods.mockResolvedValue([
    { id: 'a', period_key: '2025', series_name: 'Subscription', due_start: '2025-07-01', due_end: '2025-07-31', state: 'missing', period_document_ids: [] },
    { id: 'b', period_key: '2026', series_name: 'Subscription', due_start: '2026-07-01', due_end: '2026-07-31', state: 'missing', period_document_ids: [] },
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-07-10" seriesId="s1"
    dateSuggestionFrequency="annual" annualStartMonth={7} preselectSuggestion onCompare={() => {}} />);
  const option = await screen.findByRole('radio', { name: /2026.*July 2026.*June 2027/ });
  await waitFor(() => expect(option).toBeChecked());
});

it('allows dismissing the suggestion when period evidence fails to load', async () => {
  recognition.mockRejectedValue(new Error('Evidence unavailable'));
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" preselectSuggestion onCompare={() => {}} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('Evidence unavailable');
  fireEvent.click(screen.getByRole('button', { name: 'Dismiss October 2026 suggestion' }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith('s1', 1, '2026-10'));
});

it('suggests and dismisses the calendar quarter containing the document date without confirming it', async () => {
  periods.mockResolvedValue([
    { id: 'q1', period_key: '2026-Q1', series_name: 'Quarterly', due_end: '2026-02-15', state: 'missing', period_document_ids: [] },
    { id: 'q2', period_key: '2026-Q2', series_name: 'Quarterly', due_end: '2026-05-15', state: 'missing', period_document_ids: [] },
  ]);
  const { unmount } = render(<SeriesPeriodReview documentId={1} documentDate="2026-03-31" seriesId="s1" dateSuggestionFrequency="quarterly" preselectSuggestion onCompare={() => {}} />);
  await waitFor(() => expect(screen.getByRole('radio', { name: /2026-Q1/ })).toBeChecked());
  expect(screen.getByRole('radio', { name: /2026-Q2/ })).not.toBeChecked();
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole('button', { name: 'Dismiss 2026-Q1 suggestion' }));
  expect(dismiss).toHaveBeenCalledWith('s1', 1, '2026-Q1');
  unmount();
  assignments.mockResolvedValue([{ document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [], dismissed_period_suggestions: ['2026-Q1'] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-03-31" seriesId="s1" dateSuggestionFrequency="quarterly" preselectSuggestion onCompare={() => {}} />);
  const choice = await screen.findByRole('radio', { name: /2026-Q1/ });
  await waitFor(() => expect(assignments).toHaveBeenCalledTimes(2));
  expect(choice).not.toBeChecked();
  expect(screen.queryByRole('button', { name: 'Dismiss 2026-Q1 suggestion' })).not.toBeInTheDocument();
});

it.each([
  ['2026-Q1', 'Jan 1 – Mar 31'],
  ['2026-H1', 'Jan 1 – Jun 30'],
  ['2026-H2', 'Jul 1 – Dec 31'],
])('shows the covered date range beneath the selected period %s', async (periodKey, dateRange) => {
  const period = {
    id: 'selected', period_key: periodKey, series_name: 'Periodic statement',
    due_start: '2026-02-01', due_end: '2026-02-15', state: 'missing', period_document_ids: [],
  };
  periods.mockResolvedValue([period]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-02-10" seriesId="s1"
    initialPeriodId="selected" initialPeriodKey={periodKey} onCompare={() => {}} />);
  expect(await screen.findByText(dateRange)).toBeInTheDocument();
});

it('does not suggest an unavailable or review-required quarter', async () => {
  periods.mockResolvedValue([{ id: 'q1', period_key: '2026-Q1', series_name: 'Quarterly', due_end: '2026-02-15', state: 'missing', period_document_ids: [], schedule_review_required: true }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-03-31" seriesId="s1" dateSuggestionFrequency="quarterly" onCompare={() => {}} />);
  await screen.findByRole('radio', { name: /2026-Q1/ });
  expect(screen.queryByText('Date suggestion')).not.toBeInTheDocument();
});

async function confirmDocuments(..._ids: number[]) {
  await screen.findByRole('button', { name: 'Confirm period match' });
}

it('opens the document from its thumbnail and keeps the action available if the thumbnail fails', async () => {
  const preview = vi.fn();
  render(<SeriesPeriodReview documentId={1} seriesId="s1" onPreview={preview} onCompare={() => {}} />);
  const thumbnail = screen.getByRole('button', { name: 'Preview document #1' });
  const image = thumbnail.querySelector('img')!;
  expect(image).toHaveAttribute('src', '/thumb/1');
  fireEvent.click(thumbnail);
  expect(preview).toHaveBeenCalledTimes(1);
  fireEvent.error(image);
  expect(thumbnail).toHaveTextContent('No preview');
  fireEvent.click(thumbnail);
  expect(preview).toHaveBeenCalledTimes(2);
  await screen.findByText('Statement 1');
});

it('requires an explicit primary for an occupied period and keeps both documents', async () => {
  const compare = vi.fn();
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={compare} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  expect(screen.queryByRole('button', { name: 'Confirm period match' })).not.toBeInTheDocument();
  expect(screen.getByText(/Both this document and the existing documents will stay assigned/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Compare document #7' }));
  expect(compare).toHaveBeenCalledWith(7, '2026-10');
  fireEvent.click(screen.getByLabelText('Keep document #7 as primary'));
  await confirmDocuments(1, 7);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('period-1', 1, 7, 7, [7],
    { 1: { conflicts: [], unverified: ['covered_period'] }, 7: { conflicts: [], unverified: ['covered_period'] } },
    { 1: [], 7: [] }));
  expect(await screen.findByText(/All documents are retained/)).toBeInTheDocument();
});

it('allows a later invoice to be added to an earlier quarterly period as primary', async () => {
  periods.mockResolvedValue([{
    id: 'quarter', period_key: '2026-Q1', series_name: 'Quarterly', due_start: '2026-01-01',
    due_end: '2026-01-31', state: 'fulfilled', fulfilled_document_id: 7, period_document_ids: [7],
  }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-02-28" seriesId="s1"
    initialPeriodId="quarter" initialPeriodKey="2026-Q1" onCompare={() => {}} />);
  expect(await screen.findByText('Outside expected window', { selector: '.period-window strong' })).toBeInTheDocument();
  fireEvent.click(await screen.findByLabelText('Make this document primary'));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('quarter', 1, 1, 7, [7], expect.any(Object), expect.any(Object)));
});

it('requires choosing a primary when older overlapping documents have none', async () => {
  periods.mockResolvedValue([{
    id: 'period-1', period_key: '2026-10', series_id: 's1', series_name: 'Monthly bill', due_end: '2026-10-31', state: 'missing',
    fulfilled_document_id: null, period_document_ids: [1, 7, 8],
  }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  expect(screen.queryByRole('button', { name: 'Confirm period match' })).not.toBeInTheDocument();
  fireEvent.click(screen.getByLabelText('Make document #8 primary'));
  await confirmDocuments(1, 8);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('period-1', 1, 8, null, [1, 7, 8], expect.any(Object), expect.any(Object)));
});

it('surfaces conflicting updates without reporting success', async () => {
  confirm.mockRejectedValue(new Error('Period changed; refresh.'));
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  fireEvent.click(screen.getByLabelText('Make this document primary'));
  await confirmDocuments(1);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm period match' }));
  const alert = await screen.findByRole('alert');
  expect(alert).toHaveTextContent('Period match could not be confirmed. Period changed');
  expect(alert.nextElementSibling).toContainElement(screen.getByRole('button', { name: 'Confirm period match' }));
  expect(screen.queryByText(/Period confirmed/)).not.toBeInTheDocument();
});

it('requires explicit acknowledgment to move a confirmed non-primary assignment', async () => {
  assignments.mockResolvedValue([{ document_id: 1, is_member: true, legacy_period: null,
    confirmed: [{ period_key: '2025-12', schedule_status: 'confirmed', is_primary: false }],
    candidates: [], pending: [], dismissed_period_suggestions: [] }]);
  periods.mockResolvedValue([{ id: 'target', period_key: '2026-10', series_name: 'Monthly',
    due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  confirm.mockResolvedValue({ id: 'target', period_key: '2026-10', fulfilled_document_id: 1 });
  render(<SeriesPeriodReview documentId={1} seriesId="s1" initialPeriodId="target" onCompare={() => {}} />);
  const consent = await screen.findByRole('checkbox', { name: /Move this document from 2025-12 to 2026-10/ });
  const button = await screen.findByRole('button', { name: 'Confirm period match' });
  expect(button).toBeDisabled();
  fireEvent.click(consent);
  expect(button).toBeEnabled();
  fireEvent.click(button);
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(
    'target', 1, 1, null, [], expect.any(Object), expect.any(Object), '2025-12',
  ));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'Moved from 2025-12 to 2026-10. The confirmed document for 2025-12 remains.',
  );
});

it('allows an explicitly acknowledged move of the confirmed primary assignment', async () => {
  assignments.mockResolvedValue([{ document_id: 1, is_member: true, legacy_period: null,
    confirmed: [{ period_key: '2025-12', schedule_status: 'confirmed', is_primary: true }],
    candidates: [], pending: [], dismissed_period_suggestions: [] }]);
  periods.mockResolvedValue([{ id: 'target', period_key: '2026-10', series_name: 'Monthly',
    due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  confirm.mockResolvedValue({ id: 'target', period_key: '2026-10', fulfilled_document_id: 1 });
  render(<SeriesPeriodReview documentId={1} seriesId="s1" initialPeriodId="target" onCompare={() => {}} />);
  const consent = await screen.findByRole('checkbox', { name: /Move this document from 2025-12 to 2026-10/ });
  const button = await screen.findByRole('button', { name: 'Confirm period match' });
  expect(button).toBeDisabled();
  fireEvent.click(consent);
  expect(button).toBeEnabled();
  fireEvent.click(button);
  await waitFor(() => expect(confirm).toHaveBeenCalledWith(
    'target', 1, 1, null, [], expect.any(Object), expect.any(Object), '2025-12',
  ));
  expect(await screen.findByRole('status')).toHaveTextContent(
    'Moved from 2025-12 to 2026-10. 2025-12 no longer has a confirmed document.',
  );
});

it('waits for assignment history before allowing confirmation', async () => {
  let resolveAssignments!: (value: unknown[]) => void;
  assignments.mockReturnValue(new Promise((resolve) => { resolveAssignments = resolve; }));
  periods.mockResolvedValue([{ id: 'target', period_key: '2026-10', series_name: 'Monthly',
    due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} seriesId="s1" initialPeriodId="target" onCompare={() => {}} />);
  const button = await screen.findByRole('button', { name: 'Confirm period match' });
  expect(button).toBeDisabled();
  await act(async () => resolveAssignments([{ document_id: 1, is_member: true, legacy_period: null,
    confirmed: [], candidates: [], pending: [], dismissed_period_suggestions: [] }]));
  expect(button).toBeEnabled();
});

it('explains that moving a primary assignment clears its previous match', async () => {
  assignments.mockResolvedValue([{ document_id: 1, is_member: true, legacy_period: null,
    confirmed: [{ period_key: '2025-12', schedule_status: 'confirmed', is_primary: true }],
    candidates: [], pending: [], dismissed_period_suggestions: [] }]);
  periods.mockResolvedValue([{ id: 'target', period_key: '2026-10', series_name: 'Monthly',
    due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} seriesId="s1" initialPeriodId="target" onCompare={() => {}} />);
  expect(await screen.findByText(/Moving it will clear its confirmed match for that period/)).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Confirm period match' })).toBeDisabled();
  expect(await screen.findByRole('checkbox', { name: /Move this document from 2025-12 to 2026-10/ })).toBeInTheDocument();
});

it('navigates periods without selecting one or offering a schedule selector', async () => {
  periods.mockResolvedValue([
    ...Array.from({ length: 8 }, (_, index) => ({
      id: `p${index}`, period_key: `2026-0${index + 1}`, series_id: 's1',
      series_name: 'Monthly bill', due_end: `2026-0${index + 1}-28`,
      state: 'missing', period_document_ids: [], fulfilled_document_id: null,
    })),
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-01-10" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  expect(await screen.findByRole('radio', { name: /2026-01.*missing/i })).not.toBeChecked();
  expect(screen.getAllByRole('radio')).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
  expect(screen.getByRole('radio', { name: /2026-04.*missing/i })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
  expect(screen.getByRole('radio', { name: /2026-08.*missing/i })).toBeInTheDocument();
  expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Confirm period match' })).not.toBeInTheDocument();
});

it('keeps document context available without expanding it by default', async () => {
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" onCompare={() => {}} />);
  const summary = await screen.findByText('Document context');
  const context = summary.closest('details');
  expect(context).not.toHaveAttribute('open');
  fireEvent.click(summary);
  expect(context).toHaveAttribute('open');
  expect(screen.getByText(/Account unresolved/).closest('details')).toBe(context);
});

it('reports when the requested period is unavailable without selecting a different period', async () => {
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    initialPeriodId="missing-period" initialPeriodKey="2026-10" onCompare={() => {}} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('The requested period is not available');
  expect(screen.getByRole('radio', { name: /2026-10/ })).not.toBeChecked();
  expect(screen.queryByRole('button', { name: 'Confirm period match' })).not.toBeInTheDocument();
});

it('requires explicit acknowledgment for each document conflict', async () => {
  recognition.mockResolvedValue({
    conflicts: [{ code: 'document_type', expected: 2, actual: 3 }], unverified: ['covered_period'],
  });
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  fireEvent.click(screen.getByLabelText('Make this document primary'));
  await screen.findByLabelText('Override these conflicts for document #1');
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Override these conflicts for document #1'));
  await confirmDocuments(1);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
});

it('requires conflict acknowledgment for both the new document and an existing primary', async () => {
  recognition.mockResolvedValue({
    conflicts: [{ code: 'document_type', expected: 2, actual: 3 }], unverified: [],
  });
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  fireEvent.click(screen.getByLabelText('Keep document #7 as primary'));
  fireEvent.click(await screen.findByLabelText('Override these conflicts for document #1'));
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Override these conflicts for document #7'));
  await confirmDocuments(1, 7);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalled());
});

it('ignores stale evidence when the selected period changes', async () => {
  let resolveFirst!: (value: { conflicts: never[]; unverified: string[] }) => void;
  const firstReview = new Promise<{ conflicts: never[]; unverified: string[] }>((resolve) => { resolveFirst = resolve; });
  periods.mockResolvedValue([
    { id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    { id: 'b', period_key: '2026-11', series_name: 'Monthly', due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
  ]);
  recognition.mockImplementation((id: string) => id === 'a'
    ? firstReview : Promise.resolve({ conflicts: [], unverified: ['document_type'] }));
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  await waitFor(() => expect(recognition).toHaveBeenCalledWith('a', 1));
  fireEvent.click(screen.getByRole('radio', { name: /2026-11/ }));
  expect(await screen.findByText(/Not automatically verified: Document Type/)).toBeInTheDocument();
  await act(async () => { resolveFirst({ conflicts: [], unverified: ['covered_period'] }); await firstReview; });
  expect(screen.queryByText(/Not automatically verified: Covered Period/)).not.toBeInTheDocument();
  await confirmDocuments(1);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('b', 1, 1, null, [], expect.any(Object), expect.any(Object)));
});

it('allows retrying failed evidence before confirming', async () => {
  recognition.mockRejectedValueOnce(new Error('Evidence unavailable'))
    .mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Evidence unavailable');
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry evidence' }));
  await screen.findByRole('button', { name: 'Confirm period match' });
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeEnabled();
  await confirmDocuments(1);
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeEnabled();
  expect(confirm).not.toHaveBeenCalled();
});

it('refreshes periods and retries when a selected occurrence is stale', async () => {
  recognition.mockRejectedValueOnce(new Error('coverage occurrence not found'))
    .mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
  periods.mockResolvedValue([{
    id: 'period-1', period_key: '2026-10', series_id: 's1', series_name: 'Monthly bill',
    due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [],
  }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  await waitFor(() => expect(periods).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(recognition).toHaveBeenCalledTimes(2));
  await screen.findByRole('button', { name: 'Confirm period match' });
  expect(periods).toHaveBeenCalledTimes(2);
  expect(recognition).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});

it('stops automatic recovery after one refresh and lets the operator retry', async () => {
  let rejectRetry!: (reason: Error) => void;
  recognition.mockRejectedValueOnce(new Error('coverage occurrence not found'))
    .mockImplementationOnce(() => new Promise((_, reject) => { rejectRetry = reject; }))
    .mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
  periods.mockResolvedValue([{
    id: 'period-1', period_key: '2026-10', series_name: 'Monthly bill',
    due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [],
  }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
  await waitFor(() => expect(recognition).toHaveBeenCalledTimes(2));
  await act(async () => { rejectRetry(new Error('coverage occurrence not found')); });
  expect(periods).toHaveBeenCalledTimes(2);
  expect(recognition).toHaveBeenCalledTimes(2);
  expect(screen.getByRole('alert')).toHaveTextContent('coverage occurrence not found');
  expect(screen.getByRole('radio', { name: /2026-10/ })).toBeChecked();
  expect(screen.getByRole('button', { name: 'Refresh periods' })).toBeEnabled();
  fireEvent.click(screen.getByRole('button', { name: 'Retry evidence' }));
  await screen.findByRole('button', { name: 'Confirm period match' });
  expect(recognition).toHaveBeenCalledTimes(3);
  expect(confirm).not.toHaveBeenCalled();
});

it('recovers a replaced period ID while retaining the chosen existing primary', async () => {
  const original = {
    id: 'period-1', period_key: '2026-10', series_name: 'Monthly bill',
    due_end: '2026-10-31', state: 'fulfilled', fulfilled_document_id: 7, period_document_ids: [7],
  };
  periods.mockResolvedValueOnce([original]).mockResolvedValue([{ ...original, id: 'replacement' }]);
  recognition.mockRejectedValueOnce(new Error('coverage occurrence not found'))
    .mockResolvedValue({ conflicts: [], unverified: ['covered_period'] });
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    initialPeriodId="period-1" initialPeriodKey="2026-10" onCompare={() => {}} />);
  fireEvent.click(await screen.findByLabelText('Keep document #7 as primary'));
  await confirmDocuments(1, 7);
  expect(screen.getByRole('radio', { name: /2026-10/ })).toBeChecked();
  expect(screen.getByLabelText('Keep document #7 as primary')).toBeChecked();
  expect(recognition).toHaveBeenCalledWith('replacement', 1);
  expect(recognition).toHaveBeenCalledWith('replacement', 7);
  fireEvent.click(screen.getByRole('button', { name: 'Confirm period match' }));
  await waitFor(() => expect(confirm).toHaveBeenCalledWith('replacement', 1, 7, 7, [7],
    expect.any(Object), expect.any(Object)));
});

it('reports a removed selected period without falling back to the initially requested period', async () => {
  const initial = {
    id: 'initial', period_key: '2026-10', series_name: 'Monthly bill',
    due_end: '2026-10-31', state: 'fulfilled', fulfilled_document_id: 7, period_document_ids: [7],
  };
  const chosen = {
    ...initial, id: 'chosen', period_key: '2026-11', due_end: '2026-11-30',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [],
  };
  periods.mockResolvedValueOnce([initial, chosen]).mockResolvedValue([initial]);
  recognition.mockRejectedValue(new Error('coverage occurrence not found'));
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    initialPeriodId="initial" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-11/ }));
  expect(await screen.findByRole('alert')).toHaveTextContent('The selected period is no longer available');
  expect(screen.getByRole('radio', { name: /2026-10/ })).not.toBeChecked();
  expect(recognition).toHaveBeenCalledTimes(1);
  expect(periods).toHaveBeenCalledTimes(2);
  expect(confirm).not.toHaveBeenCalled();
});

it('shows date-based suggestions and period states without assigning a period', async () => {
  periods.mockResolvedValue([
    { id: 'oct', period_key: '2026-10', series_id: 'e1', series_name: 'Monthly bill',
      due_end: '2026-10-31', state: 'fulfilled', fulfilled_document_id: 7, period_document_ids: [7] },
    { id: 'nov', period_key: '2026-11', series_id: 'e1', series_name: 'Monthly bill',
      due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] },
    { id: 'dec', period_key: '2026-12', series_id: 'e1', series_name: 'Monthly bill',
      due_end: '2026-12-31', state: 'upcoming', fulfilled_document_id: null, period_document_ids: [] },
  ]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-11-27" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  expect(await screen.findByText('Date suggestion')).toBeInTheDocument();
  expect(screen.getByText('Suggested period')).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: /2026-10.*Covered by #7/ })).not.toBeChecked();
  expect(screen.getByRole('radio', { name: /2026-11.*missing/i })).not.toBeChecked();
  expect(screen.getByRole('radio', { name: /2026-12.*upcoming/i })).not.toBeChecked();
  expect(confirm).not.toHaveBeenCalled();
});

it('shows a candidate series timeline without allowing a period selection', async () => {
  periods.mockResolvedValue([{
    id: 'nov', period_key: '2026-11', series_id: 'e1', series_name: 'Monthly bill',
    due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [],
  }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-11-27" seriesId="s1" isMember={false}
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  expect(await screen.findByText('Date suggestion')).toBeInTheDocument();
  expect(screen.getByText(/Confirm series membership before assigning/)).toBeInTheDocument();
  expect(screen.queryByRole('radio')).not.toBeInTheDocument();
  expect(confirm).not.toHaveBeenCalled();
});

it('confirms a selected period after confirming membership', async () => {
  periods.mockResolvedValue([{ id: 'nov', period_key: '2026-11', series_name: 'Monthly bill',
    due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  const member = { id: 's1', name: 'Monthly bill', document_ids: [1] };
  const addMember = vi.fn().mockResolvedValue(member);
  const finished = vi.fn();
  render(<SeriesPeriodReview documentId={1} documentDate="2026-11-27" seriesId="s1" isMember={false}
    onConfirmMembership={addMember} onMembershipFinished={finished} onCompare={() => {}} />);
  const choice = await screen.findByRole('radio', { name: /2026-11/ });
  expect(choice).not.toBeChecked();
  expect(addMember).not.toHaveBeenCalled();
  fireEvent.click(choice);
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership and period' }));
  await waitFor(() => expect(finished).toHaveBeenCalledWith(member, { id: 'nov', key: '2026-11' }));
  expect(addMember.mock.invocationCallOrder[0]).toBeLessThan(confirm.mock.invocationCallOrder[0]);
  expect(confirm).toHaveBeenCalledWith('nov', 1, 1, null, [], { 1: { conflicts: [], unverified: ['covered_period'] } }, { 1: [] });
});

it('reports a partial save when period confirmation fails after membership', async () => {
  periods.mockResolvedValue([{ id: 'nov', period_key: '2026-11', series_name: 'Monthly bill',
    due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  confirm.mockRejectedValue(new Error('Period changed.'));
  const member = { id: 's1', name: 'Monthly bill', document_ids: [1] };
  const finished = vi.fn();
  render(<SeriesPeriodReview documentId={1} seriesId="s1" isMember={false}
    onConfirmMembership={vi.fn().mockResolvedValue(member)} onMembershipFinished={finished} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-11/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership and period' }));
  await waitFor(() => expect(finished).toHaveBeenCalledWith(member, { id: 'nov', key: '2026-11' }, 'Period changed.'));
});

it('does not confirm a period if membership cannot be saved', async () => {
  periods.mockResolvedValue([{ id: 'nov', period_key: '2026-11', series_name: 'Monthly bill',
    due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} seriesId="s1" isMember={false}
    onConfirmMembership={vi.fn().mockRejectedValue(new Error('Suggestion expired.'))} onMembershipFinished={vi.fn()} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-11/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership and period' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Suggestion expired.');
  expect(confirm).not.toHaveBeenCalled();
});

it('stops after membership if an assignment appeared before period confirmation', async () => {
  periods.mockResolvedValue([{ id: 'nov', period_key: '2026-11', series_name: 'Monthly bill',
    due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  assignments.mockResolvedValue([{ document_id: 1, is_member: true, legacy_period: null, confirmed: [],
    candidates: [], pending: [{ period_key: '2026-10' }] }]);
  const member = { id: 's1', name: 'Monthly bill', document_ids: [1] };
  const finished = vi.fn();
  render(<SeriesPeriodReview documentId={1} seriesId="s1" isMember={false}
    onConfirmMembership={vi.fn().mockResolvedValue(member)} onMembershipFinished={finished} onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('radio', { name: /2026-11/ }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership and period' }));
  await waitFor(() => expect(finished).toHaveBeenCalledWith(member, { id: 'nov', key: '2026-11' }, expect.stringContaining('assignments changed')));
  expect(confirm).not.toHaveBeenCalled();
});

it('reports an existing assignment instead of suggesting another month', async () => {
  periods.mockResolvedValue([
    { id: 'oct', period_key: '2026-10', series_id: 'e1', series_name: 'Monthly bill',
      due_end: '2026-10-31', state: 'fulfilled', fulfilled_document_id: 1, period_document_ids: [1] },
    { id: 'nov', period_key: '2026-11', series_id: 'e1', series_name: 'Monthly bill',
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

it.each([
  ['2026-01-01', 'Within expected window'],
  ['2026-01-31', 'Within expected window'],
  ['2026-02-01', 'Outside expected window'],
  ['2026-03-02', 'Outside expected window'],
  ['2026-03-03', 'Far outside expected window'],
  ['2026-02-30', 'Expected window unavailable'],
])('compares document date %s with the expected window', async (date, status) => {
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-01', series_name: 'Monthly',
    due_start: '2026-01-01', due_end: '2026-01-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate={date} seriesId="s1" initialPeriodId="a" onCompare={() => {}} />);
  expect(await screen.findByText(status)).toBeInTheDocument();
  expect(screen.getAllByText('January 2026')).toHaveLength(2);
});

it('reports an unavailable expected window instead of assuming calendar boundaries', async () => {
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-01', series_name: 'Monthly',
    due_start: null, due_end: '2026-01-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-01-15" seriesId="s1" initialPeriodId="a" onCompare={() => {}} />);
  expect(await screen.findByText('Expected window unavailable')).toBeInTheDocument();
});

it('preselects an eligible suggestion without assigning it', async () => {
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" preselectSuggestion onCompare={() => {}} />);
  await waitFor(() => expect(screen.getByRole('radio', { name: /2026-10/ })).toBeChecked());
  expect(await screen.findByRole('button', { name: 'Confirm period match' })).toBeEnabled();
  expect(screen.queryByRole('checkbox')).not.toBeInTheDocument();
  expect(confirm).not.toHaveBeenCalled();
});

it('does not replace an unavailable requested period with a date suggestion', async () => {
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1"
    initialPeriodId="removed" preselectSuggestion onCompare={() => {}} />);
  expect(await screen.findByRole('alert')).toHaveTextContent('The requested period is not available');
  expect(screen.getByRole('radio', { name: /2026-10/ })).not.toBeChecked();
  expect(confirm).not.toHaveBeenCalled();
});

it('adds a missing tag without dropping existing tags and reloads recognition', async () => {
  let tags = [1];
  core.mockImplementation(async (id: number) => ({
    document: { id, title: 'Bill', created: '2026-10-14', modified: 'rev1', tags, document_type: 3 },
    taxonomies: { tags: [{ id: 1, name: 'Existing', colour: '#123456' }, { id: 2, name: 'Finance', colour: '#abcdef' }],
      document_types: [{ id: 3, name: 'Statement' }] }, write_enabled: true,
  }));
  recognition.mockImplementation(async () => ({
    conflicts: tags.includes(2) ? [] : [{ code: 'required_tags', expected: [2], actual: [1] }], unverified: [],
  }));
  save.mockImplementation(async () => { tags = [1, 2]; return {}; });
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" initialPeriodId="a" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add Finance tag' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(1, {
    expected_modified: 'rev1', metadata: { tags: [1, 2] }, base_metadata: { tags: [1] },
    disposition: 'save', action_versions: {}, initiated_by: 'owl-document-details',
  }));
  expect(await screen.findByRole('button', { name: 'Confirm period match' })).toBeEnabled();
  expect(screen.getByText('Finance').closest('.tag-pill')).toHaveStyle({ backgroundColor: '#abcdef' });
  expect(recognition.mock.calls.length).toBeGreaterThanOrEqual(3);
  expect(confirm).not.toHaveBeenCalled();
});

it('does not save a tag if document metadata changed since recognition', async () => {
  recognition.mockResolvedValue({ conflicts: [{ code: 'required_tags', expected: [2], actual: [1] }], unverified: [] });
  core.mockImplementation(async (id: number) => ({
    document: { id, title: 'Bill', modified: 'rev2', tags: [1, 9] },
    taxonomies: { tags: [{ id: 2, name: 'Finance' }], document_types: [] }, write_enabled: true,
  }));
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" initialPeriodId="a" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add Finance tag' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Document metadata changed');
  expect(save).not.toHaveBeenCalled();
});

it('does not edit metadata after the schedule conflict changes', async () => {
  recognition.mockResolvedValueOnce({ conflicts: [{ code: 'required_tags', expected: [2], actual: [1] }], unverified: [] })
    .mockResolvedValue({ conflicts: [], unverified: [] });
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" initialPeriodId="a" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add Finance tag' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('schedule or document evidence changed');
  expect(save).not.toHaveBeenCalled();
});

it('surfaces metadata save failures and refreshes the evidence', async () => {
  recognition.mockResolvedValue({ conflicts: [{ code: 'required_tags', expected: [2], actual: [1] }], unverified: [] });
  save.mockRejectedValue(new Error('Paperless revision conflict'));
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" initialPeriodId="a" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add Finance tag' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Paperless revision conflict');
  await waitFor(() => expect(recognition.mock.calls.length).toBeGreaterThanOrEqual(3));
  expect(screen.queryByText(/Metadata saved/)).not.toBeInTheDocument();
});

it('saves an explicitly chosen document type with its original value', async () => {
  let documentType = 3;
  core.mockImplementation(async (id: number) => ({
    document: { id, title: 'Bill', modified: 'rev1', tags: [1], document_type: documentType },
    taxonomies: { tags: [], document_types: [{ id: 2, name: 'Invoice' }, { id: 3, name: 'Statement' }] }, write_enabled: true,
  }));
  recognition.mockImplementation(async () => ({
    conflicts: documentType === 2 ? [] : [{ code: 'document_type', expected: 2, actual: 3 }], unverified: [],
  }));
  save.mockImplementation(async () => { documentType = 2; return { warnings: [{ message: 'Review warning' }] }; });
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" initialPeriodId="a" onCompare={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit document type' }));
  expect(screen.getByLabelText('Document type')).toHaveValue('2');
  fireEvent.click(screen.getByRole('button', { name: 'Save document type' }));
  await waitFor(() => expect(save).toHaveBeenCalledWith(1, {
    expected_modified: 'rev1', metadata: { document_type: 2 }, base_metadata: { document_type: 3 },
    disposition: 'save', action_versions: {}, initiated_by: 'owl-document-details',
  }));
  expect(await screen.findByText(/Review warning/)).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Confirm period match' })).toBeEnabled();
});

it('shows actual and required document types and respects disabled metadata writes', async () => {
  recognition.mockResolvedValue({ conflicts: [{ code: 'document_type', expected: 2, actual: 3 }], unverified: [] });
  core.mockImplementation(async (id: number) => ({
    document: { id, title: 'Bill', modified: 'rev1', tags: [1], document_type: 3 },
    taxonomies: { tags: [], document_types: [{ id: 2, name: 'Invoice' }, { id: 3, name: 'Statement' }] }, write_enabled: false,
  }));
  periods.mockResolvedValue([{ id: 'a', period_key: '2026-10', series_name: 'Monthly', due_end: '2026-10-31',
    state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" initialPeriodId="a" onCompare={() => {}} />);
  expect(await screen.findByText('Document metadata editing is disabled.')).toBeInTheDocument();
  expect(screen.getByText('Invoice')).toBeInTheDocument();
  expect(screen.getAllByText('Statement').length).toBeGreaterThan(0);
  expect(screen.queryByRole('button', { name: 'Edit document type' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Confirm period match' })).toBeDisabled();
});

it('shows identifying details for the existing primary choice', async () => {
  core.mockImplementation(async (id: number) => ({
    document: { id, title: `Statement ${id}`, created: '2026-10-14', modified: 'rev1', tags: [], document_type: 3,
      review_fields: [{ field_key: 'account_identifier', value: 'ending 1234' }] },
    taxonomies: { tags: [], document_types: [{ id: 3, name: 'Statement' }] }, write_enabled: true,
  }));
  render(<SeriesPeriodReview documentId={1} documentDate="2026-10-14" seriesId="s1" initialPeriodId="period-1" onCompare={() => {}} />);
  const choice = await screen.findByLabelText('Keep document #7 as primary');
  await waitFor(() => expect(choice).toHaveAccessibleDescription(/Statement 7.*Statement.*Account ending 1234.*#7/));
});

it('shows three nearby periods with the selected period in view', async () => {
  periods.mockResolvedValue(Array.from({ length: 8 }, (_, index) => ({
    id: `p${index}`, period_key: `2026-0${index + 1}`, series_name: 'Monthly', due_end: `2026-0${index + 1}-28`,
    state: 'missing', fulfilled_document_id: null, period_document_ids: [],
  })));
  render(<SeriesPeriodReview documentId={1} documentDate="2026-05-10" seriesId="s1" initialPeriodId="p4" onCompare={() => {}} />);
  const selected = await screen.findByRole('radio', { name: /2026-05/ });
  expect(selected).toBeChecked();
  expect(selected).toHaveAccessibleDescription('Date suggestion');
  expect(screen.getAllByRole('radio')).toHaveLength(3);
  expect(document.querySelectorAll('.intake-period-hint')).toHaveLength(3);
  fireEvent.click(screen.getByRole('button', { name: 'Earlier periods' }));
  expect(screen.getByRole('radio', { name: /2026-03/ })).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Later periods' }));
  expect(screen.getByRole('radio', { name: /2026-05/ })).toBeChecked();
});

it('keeps period review collapsed until requested while leaving a clear disclosure control', async () => {
  periods.mockResolvedValue([{ id: 'nov', period_key: '2026-11', series_name: 'Monthly bill',
    due_end: '2026-11-30', state: 'missing', fulfilled_document_id: null, period_document_ids: [] }]);
  renderBase(<SeriesPeriodReview documentId={1} documentDate="2026-11-27" seriesId="s1"
    onCheckDuplicates={() => {}} onCompare={() => {}} />);
  const disclosure = await screen.findByText(/Review periods · November 2026/);
  expect(disclosure.closest('details')).not.toHaveAttribute('open');
  fireEvent.click(disclosure);
  expect(await screen.findByRole('radio', { name: /2026-11.*missing/i })).toBeInTheDocument();
});
