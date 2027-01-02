import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { endpoints } from '../../lib/api';
import QuickTriagePanel from './QuickTriagePanel';
import type { QuickTriageReviewSummary } from '../../lib/quickTriage';
import { SeriesReviewContext, type SeriesReview } from './seriesReview';
import useQuickTriage from './useQuickTriage';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    ...actual,
    endpoints: {
      intake: {
        quickTriage: vi.fn(), saveQuickTriage: vi.fn(), quickTriageReviews: vi.fn(),
        reviewQuickTriageDecision: vi.fn(), reviewQuickTriageSuggestions: vi.fn(),
        reopenQuickTriageSuggestions: vi.fn(),
      },
      documentSources: {
        seriesContext: vi.fn(), seriesSuggestions: vi.fn(), confirmSeriesSuggestion: vi.fn(),
        previewSeriesCorrection: vi.fn(), applySeriesCorrection: vi.fn(), dismissSeriesSuggestion: vi.fn(),
        addSeriesMembers: vi.fn(), markNotSeries: vi.fn(), clearNotSeries: vi.fn(),
      },
    },
  };
});

function Panel({ review, onRelated = vi.fn(), proposal = false, reviewSummary }: { review?: SeriesReview; onRelated?: () => void; proposal?: boolean; reviewSummary?: Partial<Record<'payment' | 'related' | 'invoice' | 'actions', QuickTriageReviewSummary>> }) {
  const quick = useQuickTriage(42);
  return <SeriesReviewContext.Provider value={review ?? {
    status: 'ready', result: { candidates: [], limited: false }, error: '', refresh: vi.fn(),
  }}>
    <QuickTriagePanel documentId={42} sourceRevision="" quick={quick}
      onRelated={onRelated} onSeriesChanged={vi.fn()}
      actionReview={null} actionReviewDirty={false} relatedReview={null} groupReview={null} groupPending={false} paymentEvidence={null}
      invoiceReview={<div>Invoice review</div>} proposalEvidence={proposal ? <div key={42}>Proposal evidence</div> : null}
      reviewSummary={reviewSummary} />
  </SeriesReviewContext.Provider>;
}

beforeEach(() => {
  vi.mocked(endpoints.intake.quickTriageReviews).mockReset().mockResolvedValue([]);
  vi.mocked(endpoints.intake.reviewQuickTriageDecision).mockReset();
  vi.mocked(endpoints.intake.reviewQuickTriageSuggestions).mockReset();
  vi.mocked(endpoints.intake.quickTriage).mockReset()
    .mockResolvedValue({ answers: ['series'], note: '', revision: 1 });
  vi.mocked(endpoints.documentSources.seriesContext).mockReset();
  vi.mocked(endpoints.documentSources.seriesSuggestions).mockReset()
    .mockResolvedValue({ candidates: [], limited: false });
  vi.mocked(endpoints.documentSources.previewSeriesCorrection).mockReset();
  vi.mocked(endpoints.documentSources.applySeriesCorrection).mockReset();
  vi.mocked(endpoints.documentSources.addSeriesMembers).mockReset();
  vi.mocked(endpoints.documentSources.markNotSeries).mockReset();
  vi.mocked(endpoints.documentSources.clearNotSeries).mockReset();
});

it('collapses choices without changing decisions and reopens the selected choice', async () => {
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ correspondent_id: 1, series: [] });
  render(<Panel />);
  const choice = await screen.findByRole('button', { name: 'Series' });
  expect(choice).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(screen.getByRole('button', { name: 'Collapse triage choices' }));
  expect(choice).not.toBeVisible();
  const summary = screen.getByRole('button', { name: 'Edit triage choices: Belongs with, Series' });
  expect(summary).toBeVisible();
  fireEvent.click(summary);
  expect(choice).toBeVisible();
  expect(choice).toHaveAttribute('aria-pressed', 'true');
  expect(endpoints.intake.saveQuickTriage).not.toHaveBeenCalled();
});

it.each([
  ['stale', /Re-evaluate it/],
  ['unverified', /could not be checked/],
] as const)('keeps %s AI suggestions listed but not reviewable until verified', async (freshness, explanation) => {
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ correspondent_id: 1, series: [] });
  vi.mocked(endpoints.intake.quickTriage).mockResolvedValue({ answers: [], note: '', revision: 0 });
  const review = (state: 'fresh' | 'stale' | 'unverified') => [{
    status: 'pending' as const,
    reason: 'AI suggestions',
    metadata: {
      decision: 'suggestions', triage_revision: 0, suggestion_signature: 'a'.repeat(64),
      suggested_labels: ['Pay'], freshness: state,
    },
  }];
  vi.mocked(endpoints.intake.quickTriageReviews).mockResolvedValue(review(freshness));
  render(<Panel />);
  expect(await screen.findByText(explanation)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeDisabled();
  vi.mocked(endpoints.intake.reviewQuickTriageSuggestions).mockResolvedValue({ decision: 'suggestions', signature: 'a'.repeat(64) });
  const closed = review(freshness)[0];
  vi.mocked(endpoints.intake.quickTriageReviews).mockResolvedValue([
    { ...closed, status: 'resolved' as 'pending', metadata: { ...closed.metadata, outcome: 'set_aside' } as typeof closed.metadata },
  ]);
  fireEvent.click(screen.getByRole('button', { name: 'Set aside' }));
  expect(await screen.findByText(/set aside, not accepted/)).toBeInTheDocument();
  expect(endpoints.intake.reviewQuickTriageSuggestions).toHaveBeenLastCalledWith(expect.any(Number), 'a'.repeat(64), 'set_aside');
  vi.mocked(endpoints.intake.reopenQuickTriageSuggestions).mockResolvedValue({ decision: 'suggestions', signature: 'a'.repeat(64) });
  vi.mocked(endpoints.intake.quickTriageReviews).mockResolvedValue(review(freshness));
  fireEvent.click(screen.getByRole('button', { name: 'Reopen' }));
  expect(await screen.findByText(explanation)).toBeInTheDocument();
  vi.mocked(endpoints.intake.quickTriageReviews).mockResolvedValue(review('fresh'));
  fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeEnabled());
});

it('shows late AI suggestions as unaccepted follow-ups and marks only their review state', async () => {
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ correspondent_id: 1, series: [] });
  vi.mocked(endpoints.intake.quickTriage).mockResolvedValue({ answers: [], note: '', revision: 0 });
  vi.mocked(endpoints.intake.quickTriageReviews).mockResolvedValue([{
    status: 'pending',
    reason: 'Review AI suggestions',
    metadata: {
      decision: 'suggestions',
      triage_revision: 0,
      suggestion_signature: 'a'.repeat(64),
      suggested_labels: ['Pay'],
      freshness: 'fresh',
    },
  }]);
  vi.mocked(endpoints.intake.reviewQuickTriageSuggestions).mockResolvedValue({
    decision: 'suggestions',
    signature: 'a'.repeat(64),
  });
  render(<Panel />);
  expect(await screen.findByText('Review AI suggestions · Pay')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Mark reviewed' }));
  await waitFor(() => expect(endpoints.intake.reviewQuickTriageSuggestions).toHaveBeenCalledWith(
    42,
    'a'.repeat(64),
  ));
  expect(endpoints.intake.saveQuickTriage).not.toHaveBeenCalled();
});

it.each(['proof_of_payment', 'payment_notice'] as const)('shows invoice review for %s', async (answer) => {
  vi.mocked(endpoints.intake.quickTriage).mockResolvedValue({ answers: [answer], note: '', revision: 1 });
  render(<Panel />);
  expect(await screen.findByText('Invoice review')).toBeInTheDocument();
});

it('places one review checklist after the evidence and opens the relevant area', async () => {
  vi.mocked(endpoints.intake.quickTriage).mockResolvedValue({ answers: ['related_document'], note: '', revision: 1 });
  vi.mocked(endpoints.intake.quickTriageReviews).mockResolvedValue([{
    status: 'pending', reason: 'Review related documents', metadata: { decision: 'related', triage_revision: 1 },
  }]);
  render(<Panel />);
  const checklist = await screen.findByRole('region', { name: 'Review progress' });
  await within(checklist).findByText('Review related documents');
  expect(screen.getAllByRole('region', { name: 'Review progress' })).toHaveLength(1);
  const related = screen.getByRole('heading', { name: 'Related documents' }).closest('section')!;
  expect(related.compareDocumentPosition(checklist) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  fireEvent.click(within(checklist).getByRole('button', { name: 'View Review related documents' }));
  expect(related).toHaveFocus();
  expect(within(checklist).getByRole('button', { name: 'Mark reviewed' })).toBeEnabled();
});

it('shows actual evidence counts and focuses the review area without saving choices', async () => {
  vi.mocked(endpoints.intake.quickTriage).mockResolvedValue({ answers: ['proof_of_payment'], note: '', revision: 1 });
  render(<Panel reviewSummary={{
    payment: { linked: 1, suggested: 2, state: 'ready' },
    invoice: { linked: 0, suggested: 3, state: 'limited' },
    related: { linked: 0, suggested: 0, state: 'unavailable' },
  }} />);
  const nav = await screen.findByRole('navigation', { name: 'Jump to review' });
  expect(within(nav).getByRole('button', { name: 'Transactions: 1 linked · 2 suggested' })).toHaveAttribute('data-state', 'linked');
  expect(within(nav).getByRole('button', { name: 'Related documents: Unavailable' })).toBeVisible();
  fireEvent.click(within(nav).getByRole('button', { name: 'Invoice links: 3 suggested · limited' }));
  expect(screen.getByText('Invoice review').parentElement).toHaveFocus();
  expect(endpoints.intake.saveQuickTriage).not.toHaveBeenCalled();
});

it('keeps the review checklist distinct from keyed proposal evidence', async () => {
  const errors = vi.spyOn(console, 'error').mockImplementation(() => {});
  try {
    vi.mocked(endpoints.intake.quickTriage).mockResolvedValue({ answers: [], note: '', revision: 0 });
    render(<Panel proposal />);
    await screen.findByText('No quick-triage follow-ups need review.');
    expect(screen.getAllByRole('region', { name: 'Review progress' })).toHaveLength(1);
    expect(errors.mock.calls.flat().join(' ')).not.toContain('same key');
  } finally {
    errors.mockRestore();
  }
});

it('marks a saved decision reviewed and checks status after an uncertain write', async () => {
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ correspondent_id: 1, series: [] });
  vi.mocked(endpoints.intake.quickTriageReviews).mockResolvedValue([{
    status: 'pending', reason: 'Review series', metadata: { decision: 'series', triage_revision: 1 },
  }]);
  vi.mocked(endpoints.intake.reviewQuickTriageDecision).mockRejectedValue(new Error('Connection lost'));
  render(<Panel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));
  expect(await screen.findByText(/Check review status before trying again/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Mark reviewed' })).toBeDisabled();
  vi.mocked(endpoints.intake.quickTriageReviews).mockResolvedValue([{
    status: 'resolved', reason: 'Review series', metadata: { decision: 'series', triage_revision: 1 },
  }]);
  fireEvent.click(screen.getByRole('button', { name: 'Check review status' }));
  expect(await screen.findByText('No quick-triage follow-ups need review.')).toBeInTheDocument();
  expect(endpoints.intake.reviewQuickTriageDecision).toHaveBeenCalledOnce();
  expect(endpoints.intake.reviewQuickTriageDecision).toHaveBeenCalledWith(42, 'series', 1);
});

it('records and can reconsider an evidence-scoped not-a-series decision', async () => {
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ correspondent_id: 1, series: [] });
  vi.mocked(endpoints.documentSources.markNotSeries).mockResolvedValue(undefined);
  vi.mocked(endpoints.documentSources.clearNotSeries).mockResolvedValue(undefined);
  vi.mocked(endpoints.documentSources.seriesSuggestions)
    .mockResolvedValueOnce({ candidates: [], limited: false, decision_fingerprint: 'fp', not_series: true })
    .mockResolvedValueOnce({ candidates: [], limited: false, decision_fingerprint: 'fp', not_series: false });
  render(<Panel review={{
    status: 'ready', result: { candidates: [], limited: false, decision_fingerprint: 'fp', not_series: false },
    error: '', refresh: vi.fn(),
  }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Not a series' }));
  expect(await screen.findByText(/New evidence or series changes can reopen this/)).toBeInTheDocument();
  expect(endpoints.documentSources.markNotSeries).toHaveBeenCalledWith(42, 'fp');
  fireEvent.click(screen.getByRole('button', { name: 'Reconsider series' }));
  expect(await screen.findByRole('button', { name: 'Not a series' })).toBeEnabled();
  expect(endpoints.documentSources.clearNotSeries).toHaveBeenCalledWith(42);
});

it('checks the saved decision before another write after an uncertain result', async () => {
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ correspondent_id: 1, series: [] });
  vi.mocked(endpoints.documentSources.markNotSeries).mockRejectedValue(new Error('Connection lost'));
  vi.mocked(endpoints.documentSources.seriesSuggestions).mockResolvedValue({
    candidates: [], limited: false, decision_fingerprint: 'fp', not_series: true,
  });
  render(<Panel review={{
    status: 'ready', result: { candidates: [], limited: false, decision_fingerprint: 'fp', not_series: false },
    error: '', refresh: vi.fn(),
  }} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Not a series' }));
  expect(await screen.findByText(/Check its saved status before trying again/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Not a series' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Check saved series decision' }));
  expect(await screen.findByRole('button', { name: 'Reconsider series' })).toBeEnabled();
  expect(endpoints.documentSources.markNotSeries).toHaveBeenCalledTimes(1);
});

it('can find and explicitly choose a series when there is no suggestion', async () => {
  const series = {
    id: 's1', source_correspondent_id: 1, name: 'Monthly statement', kind: 'statement' as const,
    document_ids: [2], membership_revision: 1, created_at: '', updated_at: '',
  };
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ correspondent_id: 1, series: [series] });
  vi.mocked(endpoints.documentSources.addSeriesMembers).mockResolvedValue(series);
  render(<Panel />);
  fireEvent.click(await screen.findByText('Find a series'));
  fireEvent.change(screen.getByLabelText("Search this correspondent's series"), { target: { value: 'monthly' } });
  expect(screen.getByRole('link', { name: 'Set up a new series' })).toHaveAttribute('href', '#/sources/1/series/new');
  fireEvent.click(screen.getByRole('button', { name: 'Choose series' }));
  await waitFor(() => expect(endpoints.documentSources.addSeriesMembers).toHaveBeenCalledWith('s1', [42]));
});

it('previews an alternative series before moving a confirmed member', async () => {
  const source = {
    id: 's1', source_correspondent_id: 1, name: 'Current', kind: 'statement' as const,
    document_ids: [42], membership_revision: 1, created_at: '', updated_at: '',
  };
  const target = { ...source, id: 's2', name: 'Alternative', document_ids: [2] };
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ series: [source, target] });
  vi.mocked(endpoints.documentSources.seriesSuggestions).mockResolvedValue({
    candidates: [{ series_id: 's2', fingerprint: 'fp', reasons: ['Same source'],
      evidence_document: { id: 2, title: 'Statement', created: '' } }], limited: false,
  });
  const correction = { operation: 'move', document_ids: [42], target_series_id: 's2' };
  const preview = { source, target, correction, affected_matches: [], affected_schedule_matches: [], can_apply: true };
  vi.mocked(endpoints.documentSources.previewSeriesCorrection).mockResolvedValue(preview);
  vi.mocked(endpoints.documentSources.applySeriesCorrection).mockResolvedValue({});
  render(<Panel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review switch' }));
  expect(await screen.findByText(/current membership will be replaced/)).toBeTruthy();
  expect(endpoints.documentSources.applySeriesCorrection).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Confirm switch' }));
  await waitFor(() => expect(endpoints.documentSources.applySeriesCorrection).toHaveBeenCalledWith(
    's1', { correction, preview, resolutions: [] },
  ));
});

it('requires the membership editor when a switch affects period assignments', async () => {
  const source = {
    id: 's1', source_correspondent_id: 1, name: 'Current', kind: 'statement' as const,
    document_ids: [42], membership_revision: 1, created_at: '', updated_at: '',
  };
  const target = { ...source, id: 's2', name: 'Alternative', document_ids: [2] };
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ series: [source, target] });
  vi.mocked(endpoints.documentSources.seriesSuggestions).mockResolvedValue({
    candidates: [{ series_id: 's2', fingerprint: 'fp', reasons: ['Same source'],
      evidence_document: { id: 2, title: 'Statement', created: '' } }], limited: false,
  });
  vi.mocked(endpoints.documentSources.previewSeriesCorrection).mockResolvedValue({
    source, target, correction: { operation: 'move', document_ids: [42], target_series_id: 's2' },
    affected_matches: [{ document_id: 42, period_key: '2026-01' }], affected_schedule_matches: [], can_apply: true,
  });
  render(<Panel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review switch' }));
  expect(await screen.findByRole('link', { name: 'Open series membership editor' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Confirm switch' })).toBeNull();
  expect(endpoints.documentSources.applySeriesCorrection).not.toHaveBeenCalled();
});

it('does not blindly retry a series switch when its result is uncertain', async () => {
  const source = {
    id: 's1', source_correspondent_id: 1, name: 'Current', kind: 'statement' as const,
    document_ids: [42], membership_revision: 1, created_at: '', updated_at: '',
  };
  const target = { ...source, id: 's2', name: 'Alternative', document_ids: [2] };
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ series: [source, target] });
  vi.mocked(endpoints.documentSources.seriesSuggestions).mockResolvedValue({
    candidates: [{ series_id: 's2', fingerprint: 'fp', reasons: ['Same source'],
      evidence_document: { id: 2, title: 'Statement', created: '' } }], limited: false,
  });
  vi.mocked(endpoints.documentSources.previewSeriesCorrection).mockResolvedValue({
    source, target, correction: { operation: 'move', document_ids: [42], target_series_id: 's2' },
    affected_matches: [], affected_schedule_matches: [], can_apply: true,
  });
  vi.mocked(endpoints.documentSources.applySeriesCorrection).mockRejectedValue(new Error('Connection lost'));
  render(<Panel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Review switch' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Confirm switch' }));
  expect(await screen.findByText(/Check series membership before attempting another change/)).toBeInTheDocument();
  expect(screen.getAllByRole('button', { name: 'Review switch' }).every((button) => button.hasAttribute('disabled'))).toBe(true);
  expect(endpoints.documentSources.applySeriesCorrection).toHaveBeenCalledTimes(1);
});

it('blocks another choice after an uncertain suggested-series confirmation', async () => {
  const series = {
    id: 's1', source_correspondent_id: 1, name: 'Statements', kind: 'statement' as const,
    document_ids: [2], membership_revision: 1, created_at: '', updated_at: '',
  };
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ series: [series] });
  vi.mocked(endpoints.documentSources.seriesSuggestions).mockResolvedValue({
    candidates: [{ series_id: 's1', fingerprint: 'fp', reasons: ['Same source'],
      evidence_document: { id: 2, title: 'Statement', created: '' } }], limited: false,
  });
  vi.mocked(endpoints.documentSources.confirmSeriesSuggestion).mockRejectedValue(new Error('Connection lost'));
  render(<Panel />);
  fireEvent.click(await screen.findByRole('button', { name: 'Choose series' }));
  expect(await screen.findByText(/Check series membership before attempting another change/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Inspect series membership' })).toHaveAttribute('href', '#/coverage/series/s1');
  expect(screen.getAllByRole('button', { name: 'Choose series' }).every((button) => button.hasAttribute('disabled'))).toBe(true);
});

it('distinguishes loading and unavailable series details from no matches', async () => {
  let reject!: (reason: Error) => void;
  vi.mocked(endpoints.documentSources.seriesContext)
    .mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }))
    .mockResolvedValueOnce({ series: [] });
  render(<Panel />);
  expect(await screen.findByText(/Checking for series matches/)).toBeTruthy();
  expect(screen.queryByText('No series matches found.')).toBeNull();
  reject(new Error('Connection lost'));
  expect(await screen.findByText(/Series details unavailable/)).toBeTruthy();
  expect(screen.queryByText('No series matches found.')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(screen.getByText('No series matches found.')).toBeTruthy());
});

it('shows title-rule results and links to period review after choosing a series', async () => {
  const series = {
    id: 's1', source_correspondent_id: 1, name: 'Monthly statement', kind: 'statement' as const,
    document_ids: [], membership_revision: 1, created_at: '', updated_at: '',
    title_addition: { renamed: 1, review_needed: 0, message: 'Confirmed one automatic title change.' },
  };
  vi.mocked(endpoints.documentSources.seriesContext).mockResolvedValue({ series: [series] });
  vi.mocked(endpoints.documentSources.confirmSeriesSuggestion).mockResolvedValue(series);
  const onRelated = vi.fn();
  render(<Panel onRelated={onRelated} review={{
    status: 'ready', error: '', refresh: vi.fn(), result: {
      candidates: [{ series_id: 's1', fingerprint: 'fp', reasons: ['Same source'],
        evidence_document: { id: 2, title: 'Statement', created: '' } }],
      limited: false,
    },
  }} />);
  const choose = await screen.findByRole('button', { name: 'Choose series' });
  await waitFor(() => expect(choose.hasAttribute('disabled')).toBe(false));
  expect(screen.getAllByText(/may apply its automatic title rule/).length).toBeGreaterThan(0);
  fireEvent.click(choose);
  expect(await screen.findByText(/Confirmed one automatic title change/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Review series period' }));
  expect(onRelated).toHaveBeenCalledOnce();
});
