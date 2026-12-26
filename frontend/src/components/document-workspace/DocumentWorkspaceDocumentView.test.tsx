import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DocumentWorkspaceDocumentView from './DocumentWorkspaceDocumentView';

const { get, relationships, seriesSuggestions, paymentSummary } = vi.hoisted(() => ({ get: vi.fn(), relationships: vi.fn(), seriesSuggestions: vi.fn(), paymentSummary: vi.fn() }));
vi.mock('../../lib/api', () => ({ api: { get }, endpoints: { intake: { documentRelationships: relationships }, documentSources: { seriesSuggestions }, actionQueue: { paymentReviewSummary: paymentSummary } } }));

const tabs = [
  { key: 'actions', label: 'Actions' },
  { key: 'related', label: 'Related' },
  { key: 'notes', label: 'Notes' },
];

beforeEach(() => {
  get.mockReset().mockResolvedValue({ events: [{ kind: 'note' }, { kind: 'action' }] });
  relationships.mockReset().mockResolvedValue({ relationships: [
    { source_document_id: 1, target_document_id: 2 },
    { source_document_id: 3, target_document_id: 1 },
  ] });
  seriesSuggestions.mockReset().mockResolvedValue({ candidates: [], limited: false });
  paymentSummary.mockReset().mockResolvedValue({ document: { state: 'unchecked', needs_review: false }, actions: [] });
});

it('navigates to the specific payment review and refreshes after decisions', async () => {
  paymentSummary.mockResolvedValue({
    document: { state: 'unchecked', needs_review: false },
    actions: [{ action_id: 7, title: 'Electric bill', state: 'posted_match', needs_review: true }],
  });
  const review = vi.fn();
  render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="related"
    tabs={tabs} onTabChange={() => {}} onReviewPayment={review} showCounts countActions={[{ id: 7, status: 'pending' }]} />);
  expect(await screen.findByRole('tab', { name: 'Actions, 1 action, 1 open, 1 payment review' })).toBeInTheDocument();
  fireEvent.click(screen.getByText('1 payment review'));
  fireEvent.click(screen.getByRole('button', { name: 'Review payment: Electric bill' }));
  expect(review).toHaveBeenCalledWith(7);
  paymentSummary.mockResolvedValue({ document: { state: 'unchecked', needs_review: false }, actions: [] });
  fireEvent(window, new CustomEvent('owl-payment-review-changed', { detail: { documentId: 1 } }));
  await waitFor(() => expect(screen.queryByText('1 payment review')).not.toBeInTheDocument());
});

it('shows unavailable payment status without claiming no match', async () => {
  paymentSummary.mockRejectedValue(new Error('offline'));
  render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="related"
    tabs={tabs} onTabChange={() => {}} onReviewPayment={() => {}} showCounts countActions={[]} />);
  fireEvent.click(await screen.findByText('Payment status needs attention'));
  expect(screen.getByText(/Payment review status unavailable/)).toBeInTheDocument();
});

it('refreshes payment review after an action status changes', async () => {
  const review = vi.fn();
  paymentSummary.mockResolvedValue({
    document: { state: 'unchecked', needs_review: false },
    actions: [{ action_id: 7, title: 'Bill', state: 'posted_match', needs_review: true }],
  });
  const { rerender } = render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }}
    activeTab="actions" tabs={tabs} onTabChange={() => {}} onReviewPayment={review}
    showCounts countActions={[{ id: 7, status: 'pending', version: 1 }]} />);
  await screen.findByText('1 payment review');
  paymentSummary.mockResolvedValue({ document: { state: 'unchecked', needs_review: false }, actions: [] });
  rerender(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }}
    activeTab="actions" tabs={tabs} onTabChange={() => {}} onReviewPayment={review}
    showCounts countActions={[{ id: 7, status: 'completed', version: 2 }]} />);
  await waitFor(() => expect(screen.queryByText('1 payment review')).not.toBeInTheDocument());
});

it('shows one distinct series decision across tabs, even for multiple candidate series', async () => {
  seriesSuggestions.mockResolvedValue({ candidates: [{ series_id: 'a' }, { series_id: 'b' }], limited: false });
  const changeTab = vi.fn();
  render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="actions"
    tabs={tabs} onTabChange={changeTab} showCounts countActions={[]} />);
  expect(await screen.findByRole('tab', { name: 'Related, 2 linked documents, 1 series decision to review' })).toBeInTheDocument();
  fireEvent.click(screen.getByText('1 series decision to review'));
  fireEvent.click(screen.getByRole('button', { name: 'Review series suggestion' }));
  expect(changeTab).toHaveBeenCalledWith('related');
});

it('shows an unavailable series check instead of claiming no suggestions', async () => {
  seriesSuggestions.mockRejectedValue(new Error('offline'));
  render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts countActions={[]} />);
  expect(await screen.findByText('Series check needs attention')).toBeInTheDocument();
  fireEvent.click(screen.getByText('Series check needs attention'));
  expect(screen.getByText(/Series suggestions unavailable/)).toBeInTheDocument();
});

it('shows total actions, linked relationships, and notes, with action status', async () => {
  const { rerender } = render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts relatedEvidence={[{ document_id: 2 }, { document_id: 4 }]}
    countActions={[{ id: 1, status: 'pending' }, { id: 2, status: 'completed' }]} />);
  const actionTab = screen.getByRole('tab', { name: 'Actions, 2 actions, 1 open' });
  expect(actionTab.querySelector('.is-open')).toHaveTextContent('2');
  expect(await screen.findByRole('tab', { name: 'Related, 3 linked documents' })).toBeInTheDocument();
  expect(await screen.findByRole('tab', { name: 'Notes, 1 note' })).toBeInTheDocument();

  rerender(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts countActions={[{ id: 1, status: 'completed' }]} />);
  expect(screen.getByRole('tab', { name: 'Actions, 1 action, 0 open' }).querySelector('.is-resolved')).toHaveTextContent('1');
});

it('refreshes counts after changes and does not show stale counts when switching documents', async () => {
  const { rerender } = render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts countActions={[]} />);
  await screen.findByRole('tab', { name: 'Related, 2 linked documents' });
  relationships.mockResolvedValue({ relationships: [{ source_document_id: 1, target_document_id: 2 }] });
  get.mockResolvedValue({ events: [{ kind: 'note' }, { kind: 'note' }] });
  fireEvent(window, new CustomEvent('owl-relationship-changed', { detail: { pair: [1, 2] } }));
  fireEvent(window, new CustomEvent('owl-document-notes-changed', { detail: { documentId: 1 } }));
  await screen.findByRole('tab', { name: 'Related, 1 linked document' });
  await screen.findByRole('tab', { name: 'Notes, 2 notes' });

  relationships.mockRejectedValue(new Error('offline'));
  get.mockRejectedValue(new Error('offline'));
  rerender(<DocumentWorkspaceDocumentView document={{ id: 2, title: 'Other' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts countActions={[]} />);
  expect(screen.queryByRole('tab', { name: 'Related, 1 linked document' })).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Related, count unavailable' })).toHaveTextContent('!'));
  expect(await screen.findByRole('tab', { name: 'Notes, count unavailable' })).toHaveTextContent('!');
});
