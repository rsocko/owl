import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentRelationshipsPanel from './DocumentRelationshipsPanel';
import RelationshipOperationNotices from './RelationshipOperationNotices';
import { relationshipOperations } from '../lib/relationshipOperations';

const { linked, candidates, create, createPaymentEvidence, paymentLinks, reviewLegacyReceipt, relationshipMetadata, duplicateSuggestions, seriesContext, searchOptions, dismissals, dismissBatch, getBatch, undoBatch } = vi.hoisted(() => ({
  linked: vi.fn(), candidates: vi.fn(), create: vi.fn(), createPaymentEvidence: vi.fn(), paymentLinks: vi.fn(), reviewLegacyReceipt: vi.fn(), relationshipMetadata: vi.fn(), duplicateSuggestions: vi.fn(), seriesContext: vi.fn(), searchOptions: vi.fn(), dismissals: vi.fn(), dismissBatch: vi.fn(), getBatch: vi.fn(), undoBatch: vi.fn(),
}));
vi.mock('../lib/api', () => ({ endpoints: {
  intake: { documentRelationships: linked, relationshipCandidates: candidates,
    relationshipMetadata, relationshipDismissals: dismissals, duplicateSuggestions,
    dismissRelationshipBatch: dismissBatch, relationshipDismissalBatch: getBatch, undoRelationshipDismissalBatch: undoBatch,
    relationshipSearchOptions: searchOptions },
  documentSources: { seriesContext },
  relationships: { create, createPaymentEvidence, paymentLinks },
  actionQueue: { reviewLegacyReceipt },
  documents: { thumbnailUrl: (id: number) => `/thumb/${id}`, previewUrl: (id: number) => `/preview/${id}` },
} }));

const current = { id: 101, title: 'Invoice', document_type_name: 'Invoice', document_date: '2026-03-02', amount: 50 };
const other = (id: number, type = 'Receipt') => ({ id, title: `${type} ${id}`, document_type_name: type,
  amount: '50.00', document_date: '2026-01-01', thumbnail_url: '/thumb', preview_url: '/preview' });
const candidate = (id: number) => ({ document: other(id), suggested: true,
  recommendation: { source_document_id: 101, target_document_id: id, relationship_type: 'related',
    confidence: .9, reason_codes: ['amount_match'], priority_adjustment: 0, priority_explanation: '' } });
const relationship = (id: number, type = 'Receipt') => ({ id: `r${id}`, source_document_id: 101, target_document_id: id,
  relationship_type: 'related', provenance: 'user', reason_codes: [], direction: 'outgoing', related_document: other(id, type) });

beforeEach(() => {
  sessionStorage.clear();
  dismissals.mockResolvedValue({ document_ids: [], related_only_document_ids: [], payment_document_ids: [] });
  linked.mockResolvedValue({ relationships: [] });
  candidates.mockResolvedValue({ candidates: [] });
  relationshipMetadata.mockResolvedValue({ amount: null });
  duplicateSuggestions.mockResolvedValue({ matches: null, fetched_at: null, stale: false, limited: false });
  seriesContext.mockResolvedValue({ correspondent_id: null, series: [] });
  searchOptions.mockResolvedValue({ correspondents: [], document_types: [], series: [] });
  create.mockResolvedValue({ relationship: { id: 'saved' }, projection: { synced: true } });
  createPaymentEvidence.mockResolvedValue({ relationship: { id: 'saved' }, projection: { synced: true }, counted: true });
  paymentLinks.mockResolvedValue({ document_id: 101, count: 0, links: [], pay_actions: [] });
});
afterEach(() => {
  for (const operation of relationshipOperations.snapshot()) relationshipOperations.dismiss(operation.id);
  vi.clearAllMocks();
});

describe('document relationship UX', () => {
  it('dismisses only visible related suggestions and restores the batch', async () => {
    let active = false;
    candidates.mockResolvedValue({ candidates: [candidate(301), { ...candidate(302), document: other(302, 'Invoice') }] });
    dismissals.mockImplementation(async () => ({ document_ids: [], related_only_document_ids: active ? [301] : [], payment_document_ids: [] }));
    dismissBatch.mockImplementation(async () => { active = true; return {}; });
    getBatch.mockImplementation(async (_id: number, operationId: string) => ({
      operation_id: operationId, document_id: 101, scope: 'related', added_ids: [301], undone: !active,
    }));
    undoBatch.mockImplementation(async (_id: number, operationId: string) => {
      active = false;
      return { operation_id: operationId, document_id: 101, scope: 'related', added_ids: [301], undone: true };
    });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    await screen.findByRole('button', { name: 'View Receipt 301' });
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort suggestions' }));
    fireEvent.change(screen.getByLabelText('Filter suggestions by document type'), { target: { value: 'Receipt' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss visible' }));
    await screen.findByText(/Dismissed 1 related suggestion/);
    expect(dismissBatch).toHaveBeenCalledWith(101, { operation_id: expect.any(String), scope: 'related', document_ids: [301] });
    await waitFor(() => expect(screen.queryByRole('button', { name: 'View Receipt 301' })).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByRole('button', { name: 'View Receipt 301' })).toBeInTheDocument();
    expect(sessionStorage.getItem('owl:related-dismissal:101')).toBeNull();
  });

  it('recovers an uncertain save without repeating it', async () => {
    candidates.mockResolvedValue({ candidates: [candidate(301)] });
    dismissBatch.mockRejectedValueOnce(new Error('Connection lost'));
    getBatch.mockResolvedValue({ operation_id: 'unused', document_id: 101, scope: 'related', added_ids: [301], undone: false });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    await screen.findByRole('button', { name: 'View Receipt 301' });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss visible' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Check saved status' }));
    expect(await screen.findByText(/Dismissed 1 related suggestion/)).toBeInTheDocument();
    expect(dismissBatch).toHaveBeenCalledTimes(1);
    expect(getBatch).toHaveBeenCalledWith(101, sessionStorage.getItem('owl:related-dismissal:101'));
  });

  it('filters visible suggestions by correspondent and date before bulk dismissal', async () => {
    candidates.mockResolvedValue({ candidates: [
      { ...candidate(301), document: { ...other(301), correspondent_name: 'Acme', document_date: '2026-02-01' } },
      { ...candidate(302), document: { ...other(302), correspondent_name: 'Acme', document_date: '2025-01-01' } },
      { ...candidate(303), document: { ...other(303), correspondent_name: 'Other', document_date: '2026-02-01' } },
    ] });
    dismissBatch.mockResolvedValue({});
    getBatch.mockResolvedValue({ document_id: 101, scope: 'related', added_ids: [301], undone: false });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    await screen.findByRole('button', { name: 'View Receipt 301' });
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort suggestions' }));
    fireEvent.change(screen.getByLabelText('Filter suggestions by correspondent'), { target: { value: 'Acme' } });
    fireEvent.change(screen.getByLabelText('Filter suggestions on or after'), { target: { value: '2026-01-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss visible' }));
    await waitFor(() => expect(dismissBatch).toHaveBeenCalledWith(101,
      { operation_id: expect.any(String), scope: 'related', document_ids: [301] }));
  });

  it('recovers the stored operation when returning to the document', async () => {
    sessionStorage.setItem('owl:related-dismissal:101', 'stored-operation');
    getBatch.mockResolvedValue({ document_id: 101, scope: 'related', added_ids: [301], undone: false });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    expect(await screen.findByText(/Dismissed 1 related suggestion/)).toBeInTheDocument();
    expect(getBatch).toHaveBeenCalledWith(101, 'stored-operation');
    expect(dismissBatch).not.toHaveBeenCalled();
  });

  it('bulk dismisses payment document suggestions without touching confirmed links', async () => {
    const paymentCandidate = {
      ...candidate(301),
      recommendation: { ...candidate(301).recommendation, relationship_type: 'supports', reason_codes: ['payment_evidence'] },
    };
    candidates.mockResolvedValue({ candidates: [paymentCandidate] });
    linked.mockResolvedValue({ relationships: [{ ...relationship(302), relationship_type: 'supports', reason_codes: ['payment_evidence'] }] });
    dismissBatch.mockResolvedValue({});
    getBatch.mockResolvedValue({ document_id: 101, scope: 'payment', added_ids: [301], undone: false });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} paymentEvidenceOnly />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss document suggestions (1)' }));
    expect(await screen.findByText(/Dismissed 1 payment document suggestion/)).toBeInTheDocument();
    expect(dismissBatch).toHaveBeenCalledWith(101, {
      operation_id: expect.any(String), scope: 'payment', document_ids: [301],
    });

    expect(screen.getByText('Receipt 302')).toBeInTheDocument();
  });
  it('lets the operator select an eligible payment for a suggested receipt', async () => {
    candidates.mockResolvedValue({ candidates: [{
      ...candidate(301),
      recommendation: { ...candidate(301).recommendation, relationship_type: 'supports', reason_codes: ['payment_evidence'] },
    }] });
    paymentLinks.mockResolvedValue({ document_id: 101, count: 0, links: [], pay_actions: [
      { id: 11, title: 'First payment', status: 'pending', amount: 25, currency: 'USD', due_date: null },
      { id: 12, title: 'Second payment', status: 'pending', amount: 25, currency: 'USD', due_date: null },
    ] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} paymentEvidenceOnly />);
    fireEvent.change(await screen.findByLabelText('Payment action for Receipt 301'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Link receipt' }));
    await waitFor(() => expect(createPaymentEvidence).toHaveBeenCalledWith({
      left_document_id: 101, right_document_id: 301, action_id: 12,
    }));
  });
  it('searches for and links another payment document', async () => {
    candidates.mockImplementation(async (_id: number, query?: string) => ({
      candidates: query ? [{
        ...candidate(303),
        recommendation: { ...candidate(303).recommendation, confidence: .39, reason_codes: ['payment_date_far_before_invoice'] },
      }] : [],
      results_truncated: Boolean(query),
    }));
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} paymentEvidenceOnly />);
    fireEvent.click(await screen.findByRole('button', { name: 'Find more payment documents' }));
    fireEvent.change(screen.getByLabelText('Search payment documents'), { target: { value: 'Receipt 303' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByRole('heading', { name: /Search results/ })).toBeInTheDocument();
    expect(screen.getByText(/Only the top matches are shown/)).toBeInTheDocument();
    expect(screen.getByText(/Payment document predates the bill by more than 90 days/)).toBeInTheDocument();
    expect(screen.getByLabelText('Match confidence 39 percent')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Link receipt' }));
    await waitFor(() => expect(createPaymentEvidence).toHaveBeenCalledWith({
      left_document_id: 101, right_document_id: 303,
    }));
  });

  it('does not reintroduce a very old check through automatic check-number lookup', async () => {
    candidates.mockImplementation(async (_id: number, query?: string) => ({
      candidates: query ? [{
        ...candidate(303),
        document: other(303, 'Check - Paid'),
        recommendation: { ...candidate(303).recommendation, relationship_type: 'supports',
          reason_codes: ['check_number_match', 'payment_date_far_before_invoice'] },
      }] : [],
    }));
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} paymentEvidenceOnly checkNumbers={['123']} />);
    await waitFor(() => expect(candidates).toHaveBeenCalledWith(101, '123', {}, expect.anything()));
    await waitFor(() => expect(screen.queryByText('Checking for related documents…')).not.toBeInTheDocument());
    expect(screen.queryByText('Check - Paid 303')).not.toBeInTheDocument();
  });

  it('orders check-number suggestions by their adjusted payment rank', async () => {
    const oldCheck = {
      ...candidate(303), document: other(303, 'Check - Paid'), payment_evidence_rank: 40,
      recommendation: { ...candidate(303).recommendation, relationship_type: 'supports',
        reason_codes: ['check_number_match', 'payment_date_before_invoice_over_30_days'] },
    };
    const nearbyReceipt = {
      ...candidate(304), payment_evidence_rank: 50,
      recommendation: { ...candidate(304).recommendation, relationship_type: 'supports',
        reason_codes: ['possible_payment_receipt'] },
    };
    candidates.mockImplementation(async (_id: number, query?: string) => ({
      candidates: query ? [oldCheck] : [nearbyReceipt],
    }));
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} paymentEvidenceOnly checkNumbers={['123']} />);
    await screen.findByText('Check - Paid 303');
    const cards = screen.getAllByRole('article');
    expect(cards[0]).toHaveTextContent('Receipt 304');
    expect(cards[1]).toHaveTextContent('Check - Paid 303');
  });

  it('reviews separately scoped legacy cases for the same receipt', async () => {
    reviewLegacyReceipt.mockResolvedValue({});
    const receipt = {
      document_id: 202, role: 'receipt', source: 'receipt_match', title: 'Shared receipt',
      payment_evidence_state: 'proposed' as const, payment_evidence_case_revision: 3,
    };
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} paymentEvidenceOnly
      onChanged={vi.fn().mockResolvedValue(undefined)} additionalEvidence={[
        { ...receipt, action_id: 11, action_title: 'First payment', payment_evidence_case_id: 'case-11' },
        { ...receipt, action_id: 12, action_title: 'Second payment', payment_evidence_case_id: 'case-12' },
      ]} />);
    const second = (await screen.findByText('Payment: Second payment')).closest('article');
    expect(second).not.toBeNull();
    fireEvent.click(within(second!).getByRole('button', { name: 'Confirm receipt evidence' }));
    await waitFor(() => expect(reviewLegacyReceipt).toHaveBeenCalledWith(12, 202, {
      action: 'confirm', expected_revision: 3, idempotency_key: 'owl-legacy-receipt-confirm:12:202:3',
    }));
  });

  it('opens and focuses the full search from the suggestions section', async () => {
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Find more' }));
    expect(await screen.findByRole('textbox', { name: 'Search Paperless documents' })).toHaveFocus();
    expect(screen.getByRole('button', { name: 'Close search' })).toBeInTheDocument();
  });

  it('searches by selected series, document type, correspondent and date range', async () => {
    searchOptions.mockResolvedValue({
      correspondents: [{ id: 3, name: 'Acme' }],
      document_types: [{ id: 4, name: 'Statement' }],
      series: [{ id: 's1', name: 'Monthly statement', correspondent_id: 3 }],
    });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Find related' }));
    await waitFor(() => expect(screen.getByLabelText('Search by series')).not.toBeDisabled());
    fireEvent.keyDown(screen.getByLabelText('Search by series'), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'Monthly statement · Acme' }));
    fireEvent.keyDown(screen.getByLabelText('Search by correspondent'), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'Acme' }));
    fireEvent.keyDown(screen.getByLabelText('Search by document type'), { key: 'ArrowDown', code: 'ArrowDown' });
    fireEvent.click(screen.getByRole('option', { name: 'Statement' }));
    fireEvent.change(screen.getByLabelText('On or after'), { target: { value: '2026-01-01' } });
    fireEvent.change(screen.getByLabelText('On or before'), { target: { value: '2026-02-01' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(candidates).toHaveBeenLastCalledWith(101, '', {
      correspondentId: '3', documentTypeId: '4', seriesId: 's1', amount: '',
      createdAfter: '2026-01-01', createdBefore: '2026-02-01',
    }, { signal: expect.any(AbortSignal) }));
  });

  it('shows related suggestions while series membership is loading', async () => {
    let finish!: (value: unknown) => void;
    seriesContext.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    candidates.mockResolvedValue({ candidates: [candidate(301)] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'View Receipt 301' })).toBeInTheDocument();
    await act(async () => finish({ correspondent_id: 1, series: [{ id: 's1', name: 'Statements', document_ids: [301] }] }));
    expect(screen.getByRole('button', { name: 'View Receipt 301' })).toBeInTheDocument();
  });

  it('shows suggestions when series membership is unavailable', async () => {
    seriesContext.mockRejectedValueOnce(new Error('Series offline'));
    candidates.mockResolvedValue({ candidates: [candidate(301)] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    expect(await screen.findByText(/relationship suggestions remain visible/)).toBeInTheDocument();
    expect(screen.getByText(/Series unavailable: Series offline/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Receipt 301' })).toBeInTheDocument();
  });

  it('explains an OCR account hint and its possible series match', async () => {
    candidates.mockResolvedValue({
      ocr_account_hint: { name: 'Example card', last_four: '4827' },
      candidates: [{
        ...candidate(301),
        recommendation: { ...candidate(301).recommendation, reason_codes: ['ocr_payment_account_series_match'] },
      }],
    });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    expect(await screen.findByText(/OCR mentions Example card ending 4827/)).toHaveTextContent('not a confirmed link');
    expect(screen.getByText(/account linked to this document’s series/)).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it('explains date and recorded-balance signals without confirming a payment', async () => {
    candidates.mockResolvedValue({
      candidates: [{
        ...candidate(301),
        partial_payment_partner_ids: [302],
        recommendation: { ...candidate(301).recommendation,
          reason_codes: ['receipt_near_due_date', 'matches_recorded_payment_remainder'] },
      }],
    });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    expect(await screen.findByText(/Receipt date is near the document’s due date/)).toBeInTheDocument();
    expect(screen.getByText(/Check that this is a separate payment/)).toBeInTheDocument();
    expect(screen.getByText(/one of #302 add up to the balance/)).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it('shows series members in related and duplicate suggestions and keeps linked documents', async () => {
    seriesContext.mockResolvedValue({
      correspondent_id: 1,
      series: [{ id: 's1', name: 'Statements', document_ids: [301, 302, 305] }],
    });
    candidates.mockResolvedValue({ candidates: [candidate(301), candidate(303)] });
    linked.mockResolvedValue({ relationships: [relationship(305)] });
    duplicateSuggestions.mockResolvedValue({
      matches: [302, 304].map((id) => ({ document_id: id, title: `Copy ${id}`, document_date: '2026-01-01', reasons: ['Same content'], actions: [] })),
      fetched_at: null, stale: false, limited: false,
    });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    expect(await screen.findByRole('button', { name: 'View Receipt 303' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Copy 304' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Receipt 301' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Copy 302' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Receipt 305' })).toBeInTheDocument();
  });

  it('uses the refreshed Paperless amount for linked receipt evidence', async () => {
    relationshipMetadata.mockResolvedValueOnce({ amount: 0 }).mockResolvedValueOnce({ amount: 30, currency: 'EUR' });
    const receipt = {
      document_id: 202, role: 'receipt', source: 'user_link', title: 'Linked receipt',
      amount: 99, thumbnail_url: '/thumbnail', preview_url: '/preview',
    };
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} paymentEvidenceOnly
      additionalEvidence={[receipt]} />);
    await screen.findByText('1 linked · 0 suggested');
    expect(await screen.findByText('Amount: $0.00')).toBeInTheDocument();
    expect(screen.queryByText('Amount: $99.00')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh receipts' }));
    expect(await screen.findByText('Amount: €30.00')).toBeInTheDocument();
  });

  it('shows cached duplicate suggestions with their reasons and limitations', async () => {
    duplicateSuggestions.mockResolvedValue({
      matches: [{ document_id: 301, title: 'Copy', document_date: '2026-01-01', reasons: ['Same document content'], actions: [] }],
      fetched_at: '2026-01-01T12:00:00Z', stale: true, limited: true,
    });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    expect(await screen.findByText('Same document content')).toBeInTheDocument();
    expect(screen.getByText(/Background duplicate check may be out of date.*Search was limited/)).toBeInTheDocument();
  });
  it('filters linked items and suggestions independently, preserving groups and layouts', async () => {
    linked.mockResolvedValue({ relationships: [relationship(201), relationship(202), relationship(203, 'Invoice'), relationship(204),
      { ...relationship(205), related_document: null }] });
    candidates.mockResolvedValue({ candidates: [candidate(301), candidate(302), candidate(303), candidate(304)] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    await screen.findByRole('button', { name: 'View Receipt 201' });
    expect(screen.getByText(/Linked document #205 was not found/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort linked documents' }));
    fireEvent.change(screen.getByLabelText('Filter linked documents by document type'), { target: { value: 'Invoice' } });
    expect(screen.queryByRole('button', { name: 'View Receipt 201' })).not.toBeInTheDocument();
    expect(screen.queryByText(/Linked document #205 was not found/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Invoice 203' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Receipt 301' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort suggestions' }));
    expect(screen.getByLabelText('Filter suggestions by document type')).toHaveValue('');
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort linked documents, 1 active' }));
    fireEvent.change(screen.getByLabelText('Group linked documents'), { target: { value: 'document_type' } });
    expect(screen.getByRole('heading', { name: 'Invoice 1' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    expect(screen.getByLabelText('Sort linked documents')).toBeDisabled();
    expect(screen.getByLabelText('Group linked documents')).toBeDisabled();
    expect(screen.getByText('Current')).toBeInTheDocument();
  });

  it('keeps small collections compact and shows confidence, field checks and the severe date warning', async () => {
    candidates.mockResolvedValue({ candidates: [candidate(301)] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    const card = (await screen.findByRole('button', { name: 'View Receipt 301' })).closest('article')!;
    expect(screen.queryByLabelText('Filter suggestions by document type')).not.toBeInTheDocument();
    expect(within(card).getByText('Receipt', { selector: '.related-document-type' })).toBeInTheDocument();
    expect(within(card).getByLabelText('Amount matches current document')).toBeInTheDocument();
    expect(within(card).getByLabelText('Match confidence 90 percent')).toHaveTextContent('90%');
    expect(within(card).getByText('Before invoice:')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'About document suggestions' })).toBeInTheDocument();
  });

  it('reports actual related counts and omits duplicate section headings in compact triage', async () => {
    linked.mockResolvedValue({ relationships: [relationship(201)] });
    candidates.mockResolvedValue({ candidates: [candidate(301)] });
    const onReviewSummary = vi.fn();
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} compact onReviewSummary={onReviewSummary} />);

    await screen.findByRole('button', { name: 'View Receipt 301' });
    await waitFor(() => expect(onReviewSummary).toHaveBeenLastCalledWith({ linked: 1, suggested: 1, state: 'ready' }));
    expect(screen.queryByRole('heading', { name: 'Document relationships' })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Recurring series' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Linked' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Suggested' })).toBeInTheDocument();
  });

  it('keeps the full Related headings when compact mode is not requested', () => {
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    expect(screen.getByRole('heading', { name: 'Document relationships' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Recurring series' })).toBeInTheDocument();
  });

  it('orders linked and suggested documents before recurring series', async () => {
    linked.mockResolvedValue({ relationships: [relationship(201)] });
    candidates.mockResolvedValue({ candidates: [candidate(301)] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    await screen.findByRole('button', { name: 'View Receipt 301' });
    const linkedHeading = screen.getByRole('heading', { name: 'Linked' });
    const suggestedHeading = screen.getByRole('heading', { name: 'Suggested' });
    const seriesHeading = screen.getByRole('heading', { name: 'Recurring series' });
    expect(linkedHeading.compareDocumentPosition(suggestedHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(suggestedHeading.compareDocumentPosition(seriesHeading) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('puts repeated match explanations behind Match details but retains a currency warning', async () => {
    candidates.mockResolvedValue({ candidates: [{
      ...candidate(301),
      recommendation: { ...candidate(301).recommendation, reason_codes: ['ocr_payment_account_series_match', 'currency_mismatch'] },
    }] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    const card = (await screen.findByRole('button', { name: 'View Receipt 301' })).closest('article')!;
    expect(within(card).getByText('Currencies differ; matching amounts may not represent the same payment.')).toBeInTheDocument();
    const summary = within(card).getByText('Match details');
    expect(within(card).getByText(/receipt mentions an account linked/).closest('details')).not.toHaveAttribute('open');
    fireEvent.click(summary);
    expect(within(card).getByText(/receipt mentions an account linked/)).toBeInTheDocument();
  });

  it('explains a medical suggestion without presenting its score as link confidence', async () => {
    candidates.mockResolvedValue({ candidates: [{
      ...candidate(301),
      document: other(301, 'Statement'),
      medical_match: { score: 45, breakdown: { date: 100, amount: 100, provider: null } },
      recommendation: { ...candidate(301).recommendation, reason_codes: ['possible_medical_bill'] },
    }] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    const card = (await screen.findByRole('button', { name: 'View Statement 301' })).closest('article')!;
    expect(within(card).getByText('Possible medical bill')).toBeInTheDocument();
    expect(within(card).getByText('Medical match score 45% · review required')).toBeInTheDocument();
    expect(within(card).getByText('Provider: Unavailable (25%)')).toBeInTheDocument();
    expect(within(card).queryByLabelText('Match confidence 90 percent')).not.toBeInTheDocument();
  });

  it('shows a near-amount invoice receipt as suggested payment evidence without linking it', async () => {
    const paymentSuggestion = {
      ...candidate(302),
      document: { ...other(302), amount: '52', document_date: '2026-03-10' },
      recommendation: {
        ...candidate(302).recommendation,
        relationship_type: 'supports' as const,
        source_document_id: 302,
        target_document_id: 101,
        reason_codes: ['possible_payment_receipt', 'correspondent_match', 'amount_close'],
      },
    };
    candidates.mockResolvedValue({ candidates: [paymentSuggestion] });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);

    const card = (await screen.findByRole('button', { name: 'View Receipt 302' })).closest('article')!;
    expect(within(card).getByText('Suggested payment evidence')).toBeInTheDocument();
    expect(within(card).getByText('Similar amount')).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it('keeps active filters clearable after a refresh drops the collection below four items', async () => {
    linked.mockResolvedValue({ relationships: [relationship(201), relationship(202), relationship(203), relationship(204, 'Invoice')] });
    const { rerender } = render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} />);
    await screen.findByRole('button', { name: 'View Receipt 201' });
    fireEvent.click(screen.getByRole('button', { name: 'Filter and sort linked documents' }));
    fireEvent.change(screen.getByLabelText('Filter linked documents by document type'), { target: { value: 'Invoice' } });
    linked.mockResolvedValue({ relationships: [relationship(201), relationship(202), relationship(204, 'Invoice')] });
    rerender(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} refreshKey={1} />);
    await screen.findByRole('button', { name: 'View Invoice 204' });
    expect(screen.getByLabelText('Filter linked documents by document type')).toHaveValue('Invoice');
    expect(screen.queryByRole('button', { name: 'View Receipt 201' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear filters' }));
    expect(screen.getByRole('button', { name: 'View Receipt 201' })).toBeInTheDocument();
    expect(screen.getByLabelText('Filter linked documents by document type')).toHaveValue('');
  });

  it('shows historical automatic receipts as review suggestions, not linked evidence', async () => {
    const toast = vi.fn();
    const changed = vi.fn().mockResolvedValue(undefined);
    reviewLegacyReceipt.mockResolvedValue({});
    const receipt = {
      document_id: 202,
      role: 'receipt',
      source: 'receipt_match',
      title: 'Matched receipt',
      payment_evidence_state: 'proposed' as const,
      payment_evidence_case_id: 'review-case',
      payment_evidence_case_revision: 3,
      amount: 50,
      thumbnail_url: '/thumbnail',
      preview_url: '/preview',
      document_summary: { document_id: 202, title: 'Matched receipt' },
    };
    render(
      <DocumentRelationshipsPanel
        document={current}
        onToast={toast}
        onChanged={changed}
        paymentEvidenceOnly
        paymentActionId={17}
        additionalEvidence={[receipt]}
      />,
    );
    expect(await screen.findByRole('heading', { name: /Suggestions/ })).toBeInTheDocument();
    expect(screen.getByText('This existing receipt association is preserved but is not confirmed payment evidence.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm receipt evidence' }));
    await waitFor(() => expect(reviewLegacyReceipt).toHaveBeenCalledWith(17, 202, {
      action: 'confirm',
      expected_revision: 3,
      idempotency_key: 'owl-legacy-receipt-confirm:17:202:3',
    }));
    expect(toast).toHaveBeenCalledWith('Automatic receipt suggestion confirmed as payment evidence.', 'success');
    expect(changed).toHaveBeenCalledOnce();
  });

  it('dismisses and restores historical receipt suggestions with other payment documents', async () => {
    let active = false;
    const receipt = {
      document_id: 202, role: 'receipt', source: 'receipt_match', title: 'Matched receipt',
      payment_evidence_state: 'proposed' as const, payment_evidence_case_id: 'review-case',
      payment_evidence_case_revision: 3,
    };
    dismissals.mockImplementation(async () => ({
      document_ids: [], related_only_document_ids: [], payment_document_ids: active ? [202] : [],
    }));
    dismissBatch.mockImplementation(async () => { active = true; return {}; });
    getBatch.mockImplementation(async (_id: number, operationId: string) => ({
      operation_id: operationId, document_id: 101, scope: 'payment', added_ids: [202], undone: !active,
    }));
    undoBatch.mockImplementation(async (_id: number, operationId: string) => {
      active = false;
      return { operation_id: operationId, document_id: 101, scope: 'payment', added_ids: [202], undone: true };
    });
    render(<DocumentRelationshipsPanel document={current} onToast={vi.fn()} paymentEvidenceOnly
      paymentActionId={17} additionalEvidence={[receipt]} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss document suggestions (1)' }));
    await screen.findByText(/Dismissed 1 payment document suggestion/);
    expect(dismissBatch).toHaveBeenCalledWith(101, {
      operation_id: expect.any(String), scope: 'payment', document_ids: [202],
    });
    await waitFor(() => expect(screen.queryByText('Matched receipt')).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    expect(await screen.findByText('Matched receipt')).toBeInTheDocument();
    expect(reviewLegacyReceipt).not.toHaveBeenCalled();
  });

  it('waits for server acknowledgement and does not apply an old save or completion offer to a new document', async () => {
    let finish!: (value: unknown) => void;
    create.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    candidates.mockImplementation((id) => Promise.resolve({ candidates: id === 101 ? [candidate(301)] : [] }));
    const toast = vi.fn();
    const changed = vi.fn();
    const { rerender } = render(<><RelationshipOperationNotices /><DocumentRelationshipsPanel document={current} onToast={toast} onChanged={changed} /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Add link' }));
    expect(screen.getByRole('button', { name: 'View Receipt 301' })).toBeInTheDocument();
    expect(screen.getByText(/Switching documents will not cancel/)).toBeInTheDocument();
    rerender(<><RelationshipOperationNotices /><DocumentRelationshipsPanel document={{ ...current, id: 102, title: 'New invoice' }} onToast={toast} onChanged={changed} /></>);
    await waitFor(() => expect(candidates).toHaveBeenCalledWith(102, undefined, undefined, expect.anything()));
    await act(async () => finish({ relationship: { id: 'saved' }, projection: { synced: true },
      completion_offer: { action_id: 1, action_title: 'Old invoice payment', action_version: 1, reason: 'Receipt found' } }));
    expect(screen.getByText('Link saved.')).toBeInTheDocument();
    expect(screen.queryByText('Old invoice payment')).not.toBeInTheDocument();
    expect(toast).not.toHaveBeenCalled();
    expect(changed).not.toHaveBeenCalled();
    expect(create).toHaveBeenCalledTimes(1);
  });
});
