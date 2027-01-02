import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { endpoints } from '../../lib/api';
import type { DocumentAction } from '../../lib/documentActions';
import type { IntakeCore } from './documentDetailsModel';
import SharedQuickTriage from './SharedQuickTriage';

vi.mock('../../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../lib/api')>();
  return { ...actual, endpoints: { ...actual.endpoints, intake: {
    ...actual.endpoints.intake,
    quickTriage: vi.fn(), saveQuickTriage: vi.fn(), quickTriageReviews: vi.fn(),
  } } };
});
vi.mock('../DocumentPaymentEvidencePanel', () => ({ default: () => <div>Payment evidence</div> }));
vi.mock('../DocumentRelationshipsPanel', () => ({
  default: ({ allowAutomaticReceiptLinking, paymentEvidenceOnly, additionalEvidence }: {
    allowAutomaticReceiptLinking?: boolean; paymentEvidenceOnly?: boolean;
    additionalEvidence?: Array<{ document_id: number; action_id: number }>;
  }) => <div>
    Automatic linking: {String(allowAutomaticReceiptLinking)}
    {paymentEvidenceOnly ? additionalEvidence?.map((item) =>
      <span key={`${item.action_id}-${item.document_id}`}>Payment {item.action_id}: {item.document_id}</span>) : null}
  </div>,
}));
vi.mock('./QuickTriageGroups', () => ({ default: () => <div>Groups</div> }));
vi.mock('./QuickTriageInvoiceLinks', () => ({ default: () => <div>Invoice review</div> }));

beforeEach(() => {
  vi.mocked(endpoints.intake.quickTriage).mockReset().mockResolvedValue({ answers: [], note: '', revision: 0 });
  vi.mocked(endpoints.intake.quickTriageReviews).mockReset().mockResolvedValue([]);
  vi.mocked(endpoints.intake.saveQuickTriage).mockReset().mockResolvedValue({ answers: ['pay'], note: '', revision: 1 });
});

it.each([['Inbox', [1]], ['filed', []]] as const)(
  'keeps AI suggestions unaccepted for %s documents and disables automatic relationship linking',
  async (_label, tags) => {
    const core: IntakeCore = {
      document: { id: 42, title: 'Bill', modified: '1', tags: [...tags] },
      analysis: { status: 'fresh', available: true, reasons: [], analyzer_version: '1', current_source_fingerprint: '1' },
      taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
      preview_url: '', write_enabled: true,
    };
    const actions = [{ id: 1, action_type: 'PAY', origin: 'inferred', status: 'pending', confidence: 90,
      linked_documents: [{ document_id: 23, role: 'receipt' }] }] as DocumentAction[];
    render(<SharedQuickTriage core={core} actions={actions} actionsLoading={false}
      actionReview={<div>Action review</div>} actionReviewDirty={false}
      onRelated={vi.fn()} onChanged={vi.fn()} onDirtyChange={vi.fn()} onToast={vi.fn()} />);
    expect(await screen.findByText(/Suggested from existing actions/)).toBeInTheDocument();
    expect(endpoints.intake.saveQuickTriage).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Another document' }));
    expect((await screen.findAllByText(/Automatic linking: false/)).length).toBeGreaterThan(0);
    expect(screen.getByText('Payment 1: 23')).toBeInTheDocument();
    await waitFor(() => expect(endpoints.intake.saveQuickTriage).toHaveBeenCalledTimes(1));
    const payload = vi.mocked(endpoints.intake.saveQuickTriage).mock.calls[0][1];
    expect(payload.answers).toEqual(['related_document']);
  },
);

it('offers the invoice reviewer for payment notices without accepting a link', async () => {
  vi.mocked(endpoints.intake.quickTriage).mockResolvedValue({ answers: ['payment_notice'], note: '', revision: 1 });
  const core: IntakeCore = {
    document: { id: 42, title: 'Notice', modified: '1', tags: [] },
    analysis: { status: 'fresh', available: true, reasons: [], analyzer_version: '1', current_source_fingerprint: '1' },
    taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
    preview_url: '', write_enabled: true,
  };
  render(<SharedQuickTriage core={core} actions={[]} actionsLoading={false}
    actionReview={null} actionReviewDirty={false} onRelated={vi.fn()} onChanged={vi.fn()}
    onDirtyChange={vi.fn()} onToast={vi.fn()} />);
  expect(await screen.findByText('Invoice review')).toBeInTheDocument();
  expect(endpoints.intake.saveQuickTriage).not.toHaveBeenCalled();
});
