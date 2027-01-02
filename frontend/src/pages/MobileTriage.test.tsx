import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import MobileTriage from './MobileTriage';
import { triageItems, type MobileTriageResponse } from '../lib/mobileTriage';

const mocks = vi.hoisted(() => ({
  paymentPriority: vi.fn(),
  queue: vi.fn(),
  inbox: vi.fn(),
  dismiss: vi.fn(),
  restore: vi.fn(),
  link: vi.fn(),
  paymentLink: vi.fn(),
  paymentLinks: vi.fn(),
  update: vi.fn(),
  payment: vi.fn(),
  check: vi.fn(),
  refreshTag: vi.fn(),
  dismissTag: vi.fn(),
  reviewPayment: vi.fn(),
  seriesContext: vi.fn(),
  addSeriesMembers: vi.fn(),
  reviewQueue: vi.fn(),
  reviewStats: vi.fn(),
  series: vi.fn(),
  previewTitleReview: vi.fn(),
  applyTitleReview: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  endpoints: {
    intake: { mobileTriage: mocks.queue, documents: mocks.inbox, dismissRelationship: mocks.dismiss, restoreRelationship: mocks.restore },
    triage: { queue: mocks.reviewQueue, stats: mocks.reviewStats },
    relationships: { create: mocks.link, createPaymentEvidence: mocks.paymentLink, paymentLinks: mocks.paymentLinks },
    documentSources: {
      seriesContext: mocks.seriesContext,
      addSeriesMembers: mocks.addSeriesMembers,
      series: mocks.series,
      previewTitleReview: mocks.previewTitleReview,
      applyTitleReview: mocks.applyTitleReview,
    },
    actionQueue: {
      updateAction: mocks.update,
      paymentCheck: mocks.payment,
      paymentPriority: mocks.paymentPriority,
      checkPayment: mocks.check,
      refreshPaymentTag: mocks.refreshTag,
      dismissPaymentTag: mocks.dismissTag,
      reviewPaymentCandidate: mocks.reviewPayment,
    },
  },
}));

vi.mock('../components/DocumentViewerModal', () => ({
  default: ({ documentId, onClose }: { documentId: number; onClose: () => void }) => (
    <div role="dialog">Document {documentId}<button onClick={onClose}>Close</button></div>
  ),
}));

const related: MobileTriageResponse['related'][number] = {
  document: { id: 1, title: 'Bill', correspondent_name: 'Acme' },
  candidate: {
    document: { id: 2, title: 'Earlier bill' },
    recommendation: {
      source_document_id: 1, target_document_id: 2, relationship_type: 'same_sequence',
      confidence: 0.7, reason_codes: ['correspondent_match'], priority_adjustment: 0,
      priority_explanation: 'No adjustment',
    },
  },
  fetched_at: '2026-01-01T12:00:00Z', stale: false, limited: false, due_date: '2026-01-01',
};

const action = {
  id: 10, document_id: 1, document_title: 'Bill', action_type: 'PAY', title: 'Pay bill',
  correspondent: 'Acme', amount: 25, due_date: '2026-01-02', document_date: '2025-12-01',
  status: 'pending', version: 3, obligation_id: 'obligation',
  payment_tag: { state: 'fresh' as const, suggested: true, dismissed: false, checked_at: null },
};

describe('mobile triage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.queue.mockResolvedValue({ related: [], payments: [], actions: [], prefetch_failures: 0 });
    mocks.inbox.mockResolvedValue({ documents: [], next_cursor: null, total: 1 });
    mocks.link.mockResolvedValue({ projection: { synced: true } });
    mocks.paymentLinks.mockResolvedValue({ links: [], pay_actions: [] });
    mocks.dismiss.mockResolvedValue({});
    mocks.restore.mockResolvedValue({});
    mocks.payment.mockResolvedValue({ payment_check: { state: 'posted_match', revision: 'r1', candidates: [] } });
    mocks.update.mockResolvedValue({});
    mocks.seriesContext.mockResolvedValue({ correspondent_id: 1, series: [] });
    mocks.reviewQueue.mockResolvedValue({ items: [] });
    mocks.reviewStats.mockResolvedValue({ pending: 2, by_type_status: { ocr_quality_review: { pending: 1 }, naming_review: { pending: 1 } } });
    mocks.series.mockResolvedValue([]);
    mocks.previewTitleReview.mockResolvedValue({ findings: [], matched_document_count: 0, writes_enabled: true });
  });

  it('shows a review skeleton while the queue loads', async () => {
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    const loading = screen.getByRole('status', { name: 'Loading review queue…' });
    expect(loading.querySelector('.skeleton-line')).toBeInTheDocument();
    expect(await screen.findByRole('heading', { name: 'No cards in this view' })).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: 'Loading review queue…' })).not.toBeInTheDocument();
  });

  it('reports an invalid queue response instead of rendering a false empty state', async () => {
    mocks.queue.mockResolvedValue({});
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    expect(await screen.findByRole('alert')).toHaveTextContent('invalid triage response');
    expect(screen.queryByText('No cards in this view')).not.toBeInTheDocument();
  });

  it('shows full queue totals and disables categories only when their count is zero', async () => {
    mocks.queue.mockResolvedValue({ related: [related], payments: [action], actions: [action], prefetch_failures: 0 });
    mocks.inbox.mockResolvedValue({ total: 0, documents: [], next_cursor: null });
    mocks.reviewStats.mockResolvedValue({ pending: 303, by_type_status: { ocr_quality_review: { pending: 300 }, action_classification: { pending: 3 } } });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('button', { name: /Inbox/ })).toBeDisabled());
    expect(screen.getByRole('button', { name: /^Actions/ })).toHaveTextContent('1 in queue');
    expect(screen.getByRole('button', { name: /Payment review/ })).toHaveTextContent('1 in queue');
    expect(screen.getByRole('button', { name: /Needs Review/ })).toHaveTextContent('303 in queue');
    fireEvent.click(screen.getByRole('button', { name: /Needs Review/ }));
    expect(screen.getByRole('button', { name: /^Actions/ })).toHaveTextContent('3 pending');
    expect(screen.getByRole('button', { name: /^OCR/ })).toHaveTextContent('300 pending');
    expect(screen.getByRole('button', { name: /^EOB/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    await waitFor(() => expect(mocks.reviewQueue).toHaveBeenCalledWith('status=pending&limit=200&offset=0&type=action_classification'));
  });

  it('links quick-triage follow-ups without counting them in the mobile cards', async () => {
    mocks.reviewStats.mockResolvedValue({
      pending: 3, by_type_status: { quick_triage: { pending: 2 }, naming_review: { pending: 1 } },
    });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('button', { name: /Needs Review/ })).toHaveTextContent('1 in queue'));
    expect(screen.getByRole('link', { name: 'Needs Review' })).toHaveAttribute('href', '/needs-review?type=quick_triage');
  });

  it('offers Paperless imports as a review subtype', async () => {
    mocks.reviewStats.mockResolvedValue({ pending: 1, by_type_status: { paperless_import: { pending: 1 } } });
    mocks.reviewQueue.mockResolvedValue({
      items: [{ id: 'import-1', item_type: 'paperless_import', priority: 50, status: 'pending', target_type: 'import', target_id: '1', reason: 'Duplicate', metadata: { latest_filename: 'bill.pdf' }, created_at: null }],
      total: 1,
    });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    await waitFor(() => expect(screen.getByRole('button', { name: /Needs Review/ })).toHaveTextContent('1 in queue'));
    fireEvent.click(screen.getByRole('button', { name: /Needs Review/ }));
    fireEvent.click(screen.getByRole('button', { name: /^Imports/ }));
    expect(await screen.findByRole('heading', { name: 'bill.pdf' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open review' })).toHaveAttribute('href', '/needs-review?type=paperless_import&item=import-1');
  });

  it('keeps categories accessible and allows retry when a count cannot be loaded', async () => {
    mocks.reviewStats.mockRejectedValueOnce(new Error('Service unavailable'))
      .mockResolvedValue({ pending: 0, by_type_status: {} });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Service unavailable');
    expect(screen.getByRole('button', { name: /Needs Review/ })).toBeEnabled();
    expect(screen.getByRole('button', { name: /Needs Review/ })).toHaveTextContent('Count unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry counts' }));
    await waitFor(() => expect(screen.getByRole('button', { name: /Needs Review/ })).toBeDisabled());
  });

  it('uses stored suggestions, opens both documents, and requires an unknown relationship type', async () => {
    mocks.queue.mockResolvedValue({ related: [related], payments: [], actions: [], prefetch_failures: 0 });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    expect(await screen.findByRole('heading', { name: 'Acme' })).toBeInTheDocument();
    expect(mocks.inbox).toHaveBeenCalledWith({ pageSize: 1 });
    expect(mocks.inbox).not.toHaveBeenCalledWith({ pageSize: 50, cursor: null });
    expect(mocks.check).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Link documents' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Earlier bill/ }));
    expect(screen.getByRole('dialog')).toHaveTextContent('Document 2');
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    fireEvent.change(screen.getByLabelText('Relationship type'), { target: { value: 'related' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link documents' }));
    await waitFor(() => expect(mocks.link).toHaveBeenCalledWith(expect.objectContaining({
      source_document_id: 1, target_document_id: 2, relationship_type: 'related',
    })));
    expect(await screen.findByText('Documents linked.')).toBeInTheDocument();
  });

  it('shows duplicate evidence in a stored suggestion without linking automatically', async () => {
    mocks.queue.mockResolvedValue({
      related: [{ ...related, candidate: { ...related.candidate, duplicate_reasons: ['Same document content'],
        recommendation: { ...related.candidate.recommendation, relationship_type: 'possible_duplicate' } }, limited: true }],
      payments: [], actions: [], prefetch_failures: 0,
    });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    expect(await screen.findByText(/Same document content/)).toBeInTheDocument();
    expect(screen.getByText(/Search was limited/)).toBeInTheDocument();
    expect(screen.getByLabelText('Relationship type')).toHaveValue('possible_duplicate');
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it('shows existing payment evidence without initiating checks and uses action versions', async () => {
    mocks.queue.mockResolvedValue({ related: [], payments: [action], actions: [action], prefetch_failures: 0 });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Payment review/ }));
    expect(await screen.findByRole('heading', { name: 'Acme' })).toBeInTheDocument();
    await waitFor(() => expect(mocks.payment).toHaveBeenCalledWith('10'));
    expect(mocks.check).not.toHaveBeenCalled();
    expect(mocks.refreshTag).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: /check for payment/i })).not.toBeInTheDocument();
    expect(screen.getByText('Dec 1, 2025')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Mark action done' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith('10', { version: 3, status: 'completed' }));
  });

  it('protects unsaved action edits before moving to another card', async () => {
    mocks.queue.mockResolvedValue({ related: [], payments: [action], actions: [action], prefetch_failures: 0 });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Payment review/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Pay bill' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Title' }));
    fireEvent.change(screen.getByDisplayValue('Pay bill'), { target: { value: 'Corrected bill' } });
    expect(screen.getByRole('button', { name: 'Skip for now' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Change category' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Mark action done' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith('10', expect.objectContaining({
      version: 3, title: 'Corrected bill',
    })));
  });

  it('refreshes the queue after rejecting an existing transaction', async () => {
    mocks.queue.mockResolvedValueOnce({ related: [], payments: [action], actions: [action], prefetch_failures: 0 })
      .mockResolvedValue({ related: [], payments: [], actions: [action], prefetch_failures: 0 });
    mocks.payment.mockResolvedValue({
      payment_check: {
        state: 'posted_match', revision: 'r1',
        candidates: [{ id: 'evidence-1', payee: 'Acme', amount: 25, currency: 'USD', status: 'posted' }],
      },
    });
    mocks.reviewPayment.mockResolvedValue({ payment_check: { state: 'no_match', revision: 'r2', candidates: [] } });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Payment review/ }));
    fireEvent.click(await screen.findByText('Review 1 transaction'));
    fireEvent.click(screen.getByRole('button', { name: 'Not a match' }));
    await waitFor(() => expect(mocks.reviewPayment).toHaveBeenCalledWith('10', expect.objectContaining({
      action: 'reject', revision: 'r1', evidence_id: 'evidence-1',
    })));
    const progress = () => document.querySelector('.mobile-triage-progress');
    await waitFor(() => expect(progress()).toHaveTextContent('1 decision this session'));
    expect(await screen.findByText('No cards in this view')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(mocks.reviewPayment).toHaveBeenCalledWith('10', expect.objectContaining({
      action: 'undo_reject', revision: 'r2', rejection_key: 'owl-review-payment:reject:10:r1:evidence-1',
    })));
    await waitFor(() => expect(progress()).toHaveTextContent('0 decisions this session'));
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it('prefills a supported suggested relationship type', async () => {
    mocks.queue.mockResolvedValue({
      related: [{ ...related, candidate: { ...related.candidate, recommendation: { ...related.candidate.recommendation, relationship_type: 'follows' } } }],
      payments: [], actions: [], prefetch_failures: 0,
    });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    expect(await screen.findByLabelText('Relationship type')).toHaveValue('related');
    expect(screen.getByRole('button', { name: 'Link documents' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Link documents' }));
    await waitFor(() => expect(mocks.link).toHaveBeenCalledWith(expect.objectContaining({ relationship_type: 'follows' })));
  });

  it('uses the simplified relationship choices and adds both documents to a reviewed series', async () => {
    mocks.queue.mockResolvedValue({ related: [related], payments: [], actions: [], prefetch_failures: 0 });
    mocks.seriesContext.mockResolvedValue({ correspondent_id: 1, series: [{ id: 's1', name: 'Monthly bills', document_ids: [1] }] });
    mocks.addSeriesMembers.mockResolvedValue({ id: 's1', name: 'Monthly bills', document_ids: [1, 2] });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    const type = await screen.findByLabelText('Relationship type');
    expect(within(type).getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Choose a relationship', 'Payment receipt / evidence', 'Add to recurring series',
      'Possible duplicate', 'Related document',
    ]);
    fireEvent.change(type, { target: { value: 'series_membership' } });
    await waitFor(() => expect(screen.getByLabelText('Recurring series')).toHaveValue('s1'));
    fireEvent.click(screen.getByRole('button', { name: 'Add to series' }));
    await waitFor(() => expect(mocks.addSeriesMembers).toHaveBeenCalledWith('s1', [1, 2]));
    expect(await screen.findByRole('link', { name: 'Review titles in this series' }))
      .toHaveAttribute('href', '/coverage/series/s1');
    expect(mocks.link).not.toHaveBeenCalled();
  });

  it('shows a supersedes suggestion as related while retaining its direction', async () => {
    mocks.queue.mockResolvedValue({
      related: [{ ...related, candidate: { ...related.candidate, recommendation: {
        ...related.candidate.recommendation, source_document_id: 2, target_document_id: 1,
        relationship_type: 'supersedes',
      } } }],
      payments: [], actions: [], prefetch_failures: 0,
    });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    const type = await screen.findByLabelText('Relationship type');
    expect(type).toHaveValue('related');
    expect(within(type).queryByRole('option', { name: /supersedes/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Link documents' }));
    await waitFor(() => expect(mocks.link).toHaveBeenCalledWith(expect.objectContaining({
      source_document_id: 2, target_document_id: 1, relationship_type: 'supersedes',
    })));
  });

  it('uses the receipt workflow for a suggested payment and preserves an explicitly changed type', async () => {
    const suggestion = {
      ...related,
      candidate: { ...related.candidate, recommendation: { ...related.candidate.recommendation, relationship_type: 'supports', reason_codes: ['payment_evidence'] } },
    };
    mocks.queue.mockResolvedValue({ related: [suggestion], payments: [], actions: [], prefetch_failures: 0 });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    const type = await screen.findByLabelText('Relationship type');
    expect(type).toHaveValue('payment_evidence');
    fireEvent.change(type, { target: { value: 'related' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link documents' }));
    await waitFor(() => expect(mocks.link).toHaveBeenCalledWith(expect.objectContaining({ relationship_type: 'related' })));
    expect(mocks.paymentLink).not.toHaveBeenCalled();
  });

  it('can undo a dismissed suggestion without reversing unrelated actions', async () => {
    mocks.queue.mockResolvedValue({ related: [related], payments: [], actions: [], prefetch_failures: 0 });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Related documents/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Not related' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo dismissal' }));
    await waitFor(() => expect(mocks.restore).toHaveBeenCalledWith(1, 2));
    expect(await screen.findByRole('button', { name: 'Not related' })).toBeInTheDocument();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('loads Inbox only after choosing its category', async () => {
    mocks.inbox.mockResolvedValue({ documents: [{ id: 9, title: 'Letter', correspondent_name: 'Northlight' }], next_cursor: null, total: 1 });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    expect(mocks.inbox).toHaveBeenCalledWith({ pageSize: 1 });
    expect(mocks.inbox).not.toHaveBeenCalledWith({ pageSize: 50, cursor: null });
    fireEvent.click(screen.getByRole('button', { name: /Inbox/ }));
    expect(await screen.findByText('Northlight')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review and file' })).toHaveAttribute('href', '/inbox?document=9');
  });

  it('includes payment cards in Actions without duplicating them and filters by action type', async () => {
    mocks.queue.mockResolvedValue({
      related: [], payments: [action],
      actions: [action, { ...action, id: 11, action_type: 'RESPOND', title: 'Respond', correspondent: 'Other' }],
      prefetch_failures: 0,
    });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    expect(await screen.findByText('2 cards loaded')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Action type'), { target: { value: 'PAY' } });
    expect(screen.getByText('1 card loaded')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Acme' })).toBeInTheDocument();
  });

  it('puts the most important action first and filters by priority level', async () => {
    const day = (offset: number) => {
      const date = new Date();
      date.setDate(date.getDate() + offset);
      return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
    };
    mocks.queue.mockResolvedValue({
      related: [], payments: [], actions: [
        { ...action, id: 11, due_date: day(-400), correspondent: 'Ancient' },
        { ...action, id: 12, due_date: day(1), correspondent: 'Urgent' },
      ], prefetch_failures: 0,
    });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    expect(await screen.findByRole('heading', { name: 'Urgent' })).toBeInTheDocument();
    expect(screen.getByText('Act now', { selector: 'strong' })).toBeInTheDocument();
    expect(mocks.paymentPriority).toHaveBeenCalledWith([11, 12]);

    fireEvent.change(screen.getByLabelText('Sort loaded cards'), { target: { value: 'due' } });
    expect(screen.getByRole('heading', { name: 'Ancient' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Priority level'), { target: { value: 'act_now' } });
    expect(screen.getByText('1 card loaded')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Urgent' })).toBeInTheDocument();
  });

  it('sorts loaded action cards by document date when requested', async () => {
    mocks.queue.mockResolvedValue({
      related: [], payments: [], actions: [
        { ...action, id: 11, due_date: '2026-01-01', document_date: '2025-01-01', correspondent: 'Earlier' },
        { ...action, id: 12, due_date: '2026-01-02', document_date: '2025-12-01', correspondent: 'Later' },
      ], prefetch_failures: 0,
    });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    expect(await screen.findByRole('heading', { name: 'Earlier' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Sort loaded cards'), { target: { value: 'newest' } });
    expect(screen.getByRole('heading', { name: 'Later' })).toBeInTheDocument();
  });

  it('loads pending Needs Review candidates only after selecting the category', async () => {
    mocks.reviewQueue.mockResolvedValue({ items: [{
      id: 'review-1', item_type: 'duplicate_document', priority: 50, status: 'pending',
      target_type: 'document', target_id: '9', reason: 'Possible duplicate', metadata: null, created_at: null,
    }] });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    expect(mocks.reviewQueue).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Needs Review/ }));
    fireEvent.click(screen.getByRole('button', { name: /All pending reviews/ }));
    expect(await screen.findByRole('heading', { name: 'Possible duplicate' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open review' })).toHaveAttribute(
      'href', '/needs-review?type=duplicate_document&item=review-1',
    );
    expect(mocks.reviewQueue).toHaveBeenCalledWith('status=pending&limit=200&offset=0');
  });

  it('filters pending Needs Review candidates by subtype', async () => {
    mocks.reviewQueue.mockResolvedValue({ items: [
      {
        id: 'ocr-review-1', item_type: 'ocr_quality_review', priority: 90, status: 'pending',
        target_type: 'document', target_id: '9', reason: 'OCR failed', metadata: null, created_at: null,
      },
      {
        id: 'title-review-1', item_type: 'naming_review', priority: 50, status: 'pending',
        target_type: 'series', target_id: 's1', reason: 'Title mismatch', metadata: { name: 'Monthly bills' }, created_at: null,
      },
    ] });
    mocks.series.mockResolvedValue([{
      id: 's1', name: 'Monthly bills', document_ids: [1], schedule: { title_convention: { template: '{name} {date}' } },
    }]);
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Needs Review/ }));
    fireEvent.click(screen.getByRole('button', { name: /All pending reviews/ }));
    const subtype = await screen.findByLabelText('Needs Review subtype');
    fireEvent.change(subtype, { target: { value: 'ocr_quality_review' } });
    expect(await screen.findByRole('heading', { name: 'OCR failed' })).toBeInTheDocument();
    await waitFor(() => expect(mocks.reviewQueue).toHaveBeenCalledWith('status=pending&limit=200&offset=0&type=ocr_quality_review'));
  });

  it('loads additional review pages for the selected subtype', async () => {
    const item = { id: 'one', item_type: 'ocr_quality_review', priority: 1, status: 'pending', target_type: 'document', target_id: '1', reason: 'First review', metadata: null, created_at: null };
    mocks.reviewQueue.mockImplementation(async (query: string) => query.includes('offset=1')
      ? { items: [{ ...item, id: 'two', reason: 'Second review' }], total: 2 }
      : { items: [item], total: 2 });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Needs Review/ }));
    fireEvent.click(screen.getByRole('button', { name: /All pending reviews/ }));
    fireEvent.change(screen.getByLabelText('Needs Review subtype'), { target: { value: 'ocr_quality_review' } });
    fireEvent.click(await screen.findByRole('button', { name: 'Load more reviews' }));
    await waitFor(() => expect(mocks.reviewQueue).toHaveBeenCalledWith('status=pending&limit=200&offset=1&type=ocr_quality_review'));
    expect(await screen.findByText('2 cards loaded')).toBeInTheDocument();
  });

  it('opens a series title review inline from a Needs Review candidate', async () => {
    mocks.reviewQueue.mockResolvedValue({ items: [{
      id: 'title-1', item_type: 'naming_review', priority: 50, status: 'pending',
      target_type: 'series', target_id: 's1', reason: 'Title convention mismatch',
      metadata: { name: 'Monthly bills' }, created_at: null,
    }] });
    mocks.series.mockResolvedValue([{
      id: 's1', name: 'Monthly bills', document_ids: [1], schedule: {
        title_convention: { template: '{name} {date}' },
      },
    }]);
    mocks.previewTitleReview.mockResolvedValueOnce({
      matched_document_count: 1, findings: [{
        preview_id: 'p1', operation: { document_id: 1, expected: { title: 'Bill 2026-01' } },
        proposed: { title: 'Bill January 2026' }, violations: [], unresolved_violations: [], missing_title_fields: [],
      }], accepted_exceptions: [],
      expectation_updated_at: 'now', membership_revision: 1, writes_enabled: true,
    }).mockResolvedValue({
      matched_document_count: 1, findings: [], accepted_exceptions: [],
      expectation_updated_at: 'now', membership_revision: 1, writes_enabled: true,
    });
    mocks.applyTitleReview.mockResolvedValue({ results: [{ document_id: 1, status: 'succeeded', message: 'Renamed.' }] });
    render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Needs Review/ }));
    fireEvent.click(screen.getByRole('button', { name: /All pending reviews/ }));
    expect(await screen.findByRole('button', { name: 'Apply 1 selected' })).toBeInTheDocument();
    expect(mocks.previewTitleReview).toHaveBeenCalledWith('s1');
    fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected' }));
    await waitFor(() => expect(mocks.applyTitleReview).toHaveBeenCalledWith('s1', {
      expectation_updated_at: 'now', membership_revision: 1,
      selections: [{ document_id: 1, preview_id: 'p1', title: 'Bill January 2026' }],
    }));
    expect(await screen.findByText('Document titles reviewed.')).toBeInTheDocument();
  });

  it('scopes session progress to the selected category and action type', async () => {
    const respond = { ...action, id: 11, action_type: 'RESPOND', title: 'Respond', correspondent: 'Other', due_date: '2026-01-03' };
    mocks.queue.mockResolvedValue({ related: [], payments: [], actions: [action, respond], prefetch_failures: 0 });
    const { container } = render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    const progress = () => container.querySelector('.mobile-triage-progress')?.textContent;
    fireEvent.click(screen.getByRole('button', { name: /^Actions/ }));
    const bar = await screen.findByRole('group', { name: 'Decision actions' });
    expect(progress()).toBe('0 decisions this session · 2 remaining');
    fireEvent.click(within(bar).getByRole('button', { name: 'Mark action done' }));
    await waitFor(() => expect(progress()).toBe('1 decision this session · 1 remaining'));
    fireEvent.click(screen.getByRole('button', { name: 'Skip for now' }));
    expect(progress()).toBe('1 decision this session · 0 remaining · 1 skipped');
    fireEvent.change(screen.getByLabelText('Action type'), { target: { value: 'RESPOND' } });
    expect(progress()).toBe('0 decisions this session · 0 remaining · 1 skipped');
    fireEvent.click(screen.getByRole('button', { name: 'Change category' }));
    expect(progress()).toBe('1 decision this session');
  });

  it('counts remaining reviews from the server total rather than the loaded page', async () => {
    mocks.reviewQueue.mockResolvedValue({ total: 250, items: [{
      id: 'one', item_type: 'ocr_quality_review', priority: 1, status: 'pending',
      target_type: 'document', target_id: '1', reason: 'First review', metadata: null, created_at: null,
    }] });
    const { container } = render(<MemoryRouter><MobileTriage /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Needs Review/ }));
    fireEvent.click(screen.getByRole('button', { name: /All pending reviews/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Skip for now' }));
    expect(container.querySelector('.mobile-triage-progress')).toHaveTextContent('249 remaining · 1 skipped');
  });

  it('orders dated cards first and prioritizes evidence on ties', () => {
    const data: MobileTriageResponse = {
      related: [{ ...related, due_date: '2026-01-02' }],
      payments: [action],
      actions: [action, { ...action, id: 11, due_date: '2026-01-01' }],
      prefetch_failures: 0,
    };
    expect(triageItems(data, [], true).map((item) => item.key)).toEqual([
      'action:11', 'payment:10', 'related:1:2',
    ]);
    expect(triageItems(data, [], false).some((item) => item.kind === 'review')).toBe(false);
  });
});
