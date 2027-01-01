import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { endpoints } from '../../lib/api';
import QuickTriagePanel from './QuickTriagePanel';
import { SeriesReviewContext, type SeriesReview } from './seriesReview';
import useQuickTriage from './useQuickTriage';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return {
    ...actual,
    endpoints: {
      intake: { quickTriage: vi.fn(), saveQuickTriage: vi.fn() },
      documentSources: { seriesContext: vi.fn(), confirmSeriesSuggestion: vi.fn() },
    },
  };
});

function Panel({ review, onRelated = vi.fn() }: { review?: SeriesReview; onRelated?: () => void }) {
  const quick = useQuickTriage(42);
  return <SeriesReviewContext.Provider value={review ?? {
    status: 'ready', result: { candidates: [], limited: false }, error: '', refresh: vi.fn(),
  }}>
    <QuickTriagePanel documentId={42} sourceRevision="" quick={quick}
      onRelated={onRelated} onSeriesChanged={vi.fn()}
      actionReview={null} actionReviewDirty={false} relatedReview={null} groupReview={null} groupPending={false} paymentEvidence={null} />
  </SeriesReviewContext.Provider>;
}

beforeEach(() => {
  vi.mocked(endpoints.intake.quickTriage).mockReset()
    .mockResolvedValue({ answers: ['series'], note: '', revision: 1 });
  vi.mocked(endpoints.documentSources.seriesContext).mockReset();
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
  expect(screen.getByText(/may apply its automatic title rule/)).toBeTruthy();
  fireEvent.click(choose);
  expect(await screen.findByText(/Confirmed one automatic title change/)).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Review series period' }));
  expect(onRelated).toHaveBeenCalledOnce();
});
