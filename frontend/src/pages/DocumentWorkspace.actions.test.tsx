import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentWorkspace from './DocumentWorkspace';
import { ApiError } from '../lib/api';

vi.mock('./BrowseDocumentDetail', () => ({
  BrowseDocument: ({ documentId, onDirtyChange }: { documentId: number; onDirtyChange: (dirty: boolean) => void }) =>
    <div>Quick document {documentId}
      <button onClick={() => onDirtyChange(true)}>Start quick save</button>
      <button onClick={() => onDirtyChange(false)}>Finish quick save</button>
    </div>,
}));

vi.mock('../lib/relationshipOperations', () => {
  const empty: unknown[] = [];
  return {
    relationshipOperations: { subscribe: () => () => {}, snapshot: () => empty },
    trackRelationshipOperation: async (_context: unknown, request: () => Promise<unknown>) => request(),
  };
});

async function runDuplicateScan() {
  const section = (await screen.findByRole('heading', { name: 'Suggested' })).closest('section')!;
  const details = section.querySelector('details')!;
  if (!details.open) fireEvent.click(details.querySelector('summary')!);
  const more = within(section).getByText('More', { selector: 'summary' });
  if (!more.closest('details')!.open) fireEvent.click(more);
  fireEvent.click(within(section).getByRole('button', { name: 'Run duplicate scan' }));
}

vi.mock('../components/OcrFocusInspector', () => ({
  default: ({ documentId, onReturn }: { documentId: number; onReturn?: () => void }) => (
    <section aria-label="OCR focus inspector">
      Focus document {documentId}
      <button type="button" onClick={onReturn}>Return to review</button>
    </section>
  ),
}));

const {
  statusMock,
  actionsMock,
  todoDocumentsMock,
  clearTodoDocumentMock,
  createActionMock,
  updateActionMock,
  splitActionMock,
  bulkMock,
  feedbackMock,
  documentOcrMock,
  documentCoreMock,
  documentSuggestionsMock,
  saveDocumentMock,
  ocrDocumentDetailMock,
  ocrCandidatesMock,
  paymentCheckMock,
  paymentPriorityMock,
  checkPaymentMock,
  reviewPaymentCandidateMock,
  documentPaymentCheckMock,
  checkDocumentPaymentMock,
  reviewDocumentPaymentMock,
  documentRelationshipsMock,
  relationshipCandidatesMock,
  relationshipMetadataMock,
  relationshipDismissalsMock,
  seriesContextMock,
  externalSignalsMock,
  seriesSuggestionsMock,
  confirmSeriesSuggestionMock,
  recentSeriesDocumentsMock,
  addSeriesMembersMock,
  dismissRelationshipMock,
  restoreRelationshipMock,
  createPaymentEvidenceMock,
  paymentLinksMock,
  createRelationshipMock,
  refreshPaymentTagMock,
  dismissPaymentTagMock,
  checkDuplicatesMock,
  previewScanMock,
  startScanMock,
} = vi.hoisted(() => ({
  previewScanMock: vi.fn(),
  startScanMock: vi.fn(),
  statusMock: vi.fn(),
  actionsMock: vi.fn(),
  todoDocumentsMock: vi.fn(),
  clearTodoDocumentMock: vi.fn(),
  createActionMock: vi.fn(),
  updateActionMock: vi.fn(),
  splitActionMock: vi.fn(),
  bulkMock: vi.fn(),
  feedbackMock: vi.fn(),
  documentOcrMock: vi.fn(),
  documentCoreMock: vi.fn(),
  documentSuggestionsMock: vi.fn(),
  saveDocumentMock: vi.fn(),
  ocrDocumentDetailMock: vi.fn(),
  ocrCandidatesMock: vi.fn(),
  paymentCheckMock: vi.fn(),
  paymentPriorityMock: vi.fn(),
  checkPaymentMock: vi.fn(),
  reviewPaymentCandidateMock: vi.fn(),
  documentPaymentCheckMock: vi.fn(),
  checkDocumentPaymentMock: vi.fn(),
  reviewDocumentPaymentMock: vi.fn(),
  documentRelationshipsMock: vi.fn(),
  relationshipCandidatesMock: vi.fn(),
  relationshipMetadataMock: vi.fn().mockResolvedValue({ amount: null }),
  relationshipDismissalsMock: vi.fn(),
  seriesContextMock: vi.fn(),
  externalSignalsMock: vi.fn(),
  seriesSuggestionsMock: vi.fn(),
  confirmSeriesSuggestionMock: vi.fn(),
  recentSeriesDocumentsMock: vi.fn(),
  addSeriesMembersMock: vi.fn(),
  dismissRelationshipMock: vi.fn(),
  restoreRelationshipMock: vi.fn(),
  createPaymentEvidenceMock: vi.fn(),
  paymentLinksMock: vi.fn(),
  createRelationshipMock: vi.fn(),
  refreshPaymentTagMock: vi.fn(),
  dismissPaymentTagMock: vi.fn(),
  checkDuplicatesMock: vi.fn(),
}));

vi.mock('../lib/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../lib/api')>(),
  endpoints: {
    documentViews: { fieldSettings: vi.fn().mockResolvedValue({
      detail_default: [], detail_default_configured: false, detail_document_types: [],
    }) },
    documentSources: { seriesContext: seriesContextMock, externalSignals: externalSignalsMock, seriesSuggestions: seriesSuggestionsMock, confirmSeriesSuggestion: confirmSeriesSuggestionMock, recentSeriesDocuments: recentSeriesDocumentsMock, addSeriesMembers: addSeriesMembersMock, seriesAssignments: vi.fn().mockResolvedValue([{ document_id: 101, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [], dismissed_period_suggestions: [] }]) },
    coverage: { seriesPeriods: vi.fn().mockResolvedValue([]) },
    actionQueue: {
      status: statusMock,
      actions: actionsMock,
      todoDocuments: todoDocumentsMock,
      clearTodoDocument: clearTodoDocumentMock,
      updateAction: updateActionMock,
      splitAction: splitActionMock,
      bulk: bulkMock,
      feedback: feedbackMock,
      paymentCheck: paymentCheckMock,
      paymentPriority: paymentPriorityMock,
      documentPaymentCheck: documentPaymentCheckMock,
      checkPayment: checkPaymentMock,
      checkDocumentPayment: checkDocumentPaymentMock,
      reviewDocumentPayment: reviewDocumentPaymentMock,
      reviewPaymentCandidate: reviewPaymentCandidateMock,
      refreshPaymentTag: refreshPaymentTagMock,
      dismissPaymentTag: dismissPaymentTagMock,
      previewPaymentScan: previewScanMock,
      startPaymentScan: startScanMock,
    },
    intake: {
      documentOcr: documentOcrMock,
      documentCore: documentCoreMock,
      documentSuggestions: documentSuggestionsMock,
      savedCheckExtraction: vi.fn().mockResolvedValue({ result: null, stale: false }),
      saveDocument: saveDocumentMock,
      createAction: createActionMock,
      documentRelationships: documentRelationshipsMock,
      relationshipCandidates: relationshipCandidatesMock,
      relationshipSearchOptions: vi.fn().mockResolvedValue({ correspondents: [], document_types: [], series: [] }),
      relationshipMetadata: relationshipMetadataMock,
      relationshipDismissals: relationshipDismissalsMock,
      duplicateSuggestions: vi.fn().mockResolvedValue({ matches: null, fetched_at: null, stale: false, limited: false, last_check_failed: false }),
      dismissRelationship: dismissRelationshipMock,
      restoreRelationship: restoreRelationshipMock,
    },
    relationships: { createPaymentEvidence: createPaymentEvidenceMock, create: createRelationshipMock, paymentLinks: paymentLinksMock },
    duplicates: { checkSingle: checkDuplicatesMock },
    ocrQuality: {
      documentDetail: ocrDocumentDetailMock,
      candidates: {
        list: ocrCandidatesMock,
      },
    },
    statements: {
      documentThumb: (id: string) => `/thumb/${id}`,
    },
    documents: {
      metadata: vi.fn().mockResolvedValue({ paperless_url: 'https://paperless.test/documents/303/details' }),
      previewUrl: (id: number) => `/preview/${id}`,
      downloadUrl: (id: number) => `/download/${id}`,
      monarchDelivery: { status: vi.fn().mockResolvedValue({ state: 'not_submitted', can_send: false }) },
      thumbnailUrl: (id: number) => `/thumb/${id}`,
    },
  },
}));

const actions = [
  {
    id: 1,
    document_id: 101,
    document_title: 'Utility bill',
    action_type: 'PAY',
    title: 'Pay electric bill',
    summary: 'Pay the current balance.',
    payee_or_owner: 'City Utilities',
    reference: 'INV-101',
    due_date: '2026-10-20',
    amount: 82.45,
    confidence: 92,
    status: 'pending',
    correspondent: 'City Utilities',
    document_type: 'Invoice',
    document_date: '2026-10-10',
    version: 2,
    is_primary: true,
    linked_document_count: 2,
    linked_documents: [
      {
        document_id: 101,
        role: 'invoice',
        title: 'Utility bill',
        correspondent: 'City Utilities',
        thumbnail_url: '/thumb/101',
        preview_url: '/preview/101',
      },
      {
        document_id: 303,
        role: 'receipt',
        title: 'Payment receipt',
        correspondent: 'City Utilities',
        source: 'user_link',
        payment_evidence_state: 'active',
        payment_evidence_manual_precedence: true,
        thumbnail_url: '/thumb/303',
        preview_url: '/preview/303',
      },
    ],
    history: [],
  },
  {
    id: 2,
    document_id: 101,
    document_title: 'Utility bill',
    action_type: 'SIGN',
    title: 'Sign autopay authorization',
    due_date: '2026-10-22',
    confidence: 81,
    status: 'pending',
    correspondent: 'City Utilities',
    document_type: 'Invoice',
    document_date: '2026-10-10',
    version: 1,
    is_primary: false,
    linked_documents: [],
    history: [
      {
        id: 20,
        event_type: 'created',
        created_at: '2026-10-11T09:00:00Z',
      },
    ],
  },
  {
    id: 3,
    document_id: 202,
    document_title: 'Insurance renewal',
    action_type: 'REVIEW',
    title: 'Review renewal options',
    due_date: '2026-10-30',
    confidence: 88,
    status: 'pending',
    correspondent: 'Example Insurance',
    document_type: 'Policy',
    document_date: '2026-10-12',
    version: 1,
    is_primary: true,
    linked_documents: [],
    history: [],
  },
];

function renderWorkspace(path = '/actions') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <DocumentWorkspace mode="actions" />
    </MemoryRouter>,
  );
}

function openActionEditor(title = 'Pay electric bill') {
  fireEvent.click(screen.getByRole('button', { name: `Edit ${title}` }));
}

describe('DocumentWorkspace actions mode', () => {
  it('uses the approved inline action editor in the Actions workspace', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    const edit = await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    const row = edit.closest<HTMLElement>('.action-set-row')!;

    expect(row.querySelector('.action-set-row-status')).toHaveTextContent('pending');
    expect(row.querySelector('.action-set-row-status')).toHaveTextContent(/\d+% confidence/);
    expect(within(row).getByRole('button', { name: 'Mark done' })).toBeInTheDocument();
    expect(screen.queryByText('Manual or split action')).not.toBeInTheDocument();
    expect(screen.queryByText('Why OWL suggested this')).not.toBeInTheDocument();
    expect(screen.queryByText('Action history')).not.toBeInTheDocument();
    fireEvent.click(edit);

    expect(within(row).getByRole('button', { name: 'Save action' })).toBeInTheDocument();
    expect(row.querySelector('.action-set-row-editor')).toBeInTheDocument();
    expect(screen.getByText('Inferred')).toBeInTheDocument();
    expect(screen.getByText('Why OWL suggested this')).toBeInTheDocument();
    expect(screen.getByText('Action history')).toBeInTheDocument();
  });

  it('omits the action confidence when no score is available', async () => {
    actionsMock.mockResolvedValue({ actions: [{ ...actions[0], confidence: null }], total: 1 });
    renderWorkspace();
    const edit = await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    const row = edit.closest<HTMLElement>('.action-set-row')!;
    expect(row.querySelector('.action-set-row-status')).not.toHaveTextContent('0% confidence');
  });

  it('opens action history inside the inline editor from the outcomes menu', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'More outcomes for Pay electric bill' });
    fireEvent.click(screen.getByRole('button', { name: 'More outcomes for Pay electric bill' }));
    fireEvent.click(await screen.findByRole('button', { name: 'View history' }));
    await waitFor(() => expect(document.querySelector<HTMLDetailsElement>('#selected-action-history')?.open).toBe(true));
    expect(screen.getByRole('button', { name: 'Close editor for Pay electric bill' })).toBeInTheDocument();
  });

  it('returns to the selected action after quick triage and blocks return while saving', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Quick triage' }));
    expect(screen.getByText('Quick document 101')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Start quick save'));
    expect(screen.getByRole('button', { name: 'Back to action review' })).toBeDisabled();
    fireEvent.click(screen.getByText('Finish quick save'));
    fireEvent.click(screen.getByRole('button', { name: 'Back to action review' }));
    expect(await screen.findByRole('heading', { name: 'Utility bill' })).toBeInTheDocument();
  });

  it('shows actions while TODO documents are still loading', async () => {
    let finishTodo!: (value: { documents: Array<{ id: number; title: string; created: null }> }) => void;
    todoDocumentsMock.mockImplementationOnce(() => new Promise((resolve) => { finishTodo = resolve; }));

    renderWorkspace();

    expect(await screen.findByRole('button', { name: /Utility bill/ })).toBeInTheDocument();
    expect(screen.getByText('Loading TODO documents...')).toBeInTheDocument();
    await act(async () => {
      finishTodo({ documents: [{ id: 404, title: 'Unclassified TODO', created: null }] });
    });
    expect(await screen.findByRole('button', { name: /Unclassified TODO/ })).toBeInTheDocument();
    expect(screen.queryByText('Loading TODO documents...')).not.toBeInTheDocument();
  });

  it('renders the page while actions load, without waiting for status', async () => {
    let finishActions!: (value: { actions: typeof actions; total: number }) => void;
    actionsMock.mockImplementationOnce(() => new Promise((resolve) => { finishActions = resolve; }));
    statusMock.mockImplementationOnce(() => new Promise(() => {}));

    renderWorkspace();

    expect(screen.getByText('Loading actions...')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Action status' })).toBeInTheDocument();
    expect(screen.queryByText(/0 documents/)).not.toBeInTheDocument();
    await act(async () => {
      finishActions({ actions, total: actions.length });
    });
    expect(await screen.findByRole('button', { name: /Utility bill/ })).toBeInTheDocument();
    expect(screen.queryByText('Loading actions...')).not.toBeInTheDocument();
  });

  it('reports a TODO loading failure without hiding actions', async () => {
    todoDocumentsMock.mockRejectedValueOnce(new Error('Paperless unavailable'));

    renderWorkspace();

    expect(await screen.findByRole('button', { name: /Utility bill/ })).toBeInTheDocument();
    expect(await screen.findByText(/TODO documents unavailable: Paperless unavailable/)).toBeInTheDocument();
  });

  it.each([
    ['completed', 'Resolved'],
    ['dismissed', 'Resolved'],
    ['not_an_action', 'Resolved'],
    ['snoozed', 'Remind later'],
  ])('opens a linked %s action in its lifecycle view', async (status, label) => {
    actionsMock.mockResolvedValue({
      actions: [actions[0], { ...actions[2], status }],
      total: 2,
    });
    renderWorkspace(`/actions?action=3&status=${status}`);
    expect(await screen.findByRole('button', { name: /Insurance renewal/ })).toBeInTheDocument();
    openActionEditor('Review renewal options');
    expect(screen.getByRole('button', { name: 'Edit Title' })).toHaveTextContent('Review renewal options');
    expect(screen.getByRole('button', { name: 'Action status' })).toHaveTextContent(label);
  });

  it('selects the requested sibling action instead of the primary action', async () => {
    renderWorkspace('/actions?action=2&status=pending');
    await screen.findByRole('button', { name: 'Edit Sign autopay authorization' });
    openActionEditor('Sign autopay authorization');
    expect(await screen.findByRole('button', { name: 'Edit Title' })).toHaveTextContent('Sign autopay authorization');
  });

  it('uses the action’s current status if the linked status is stale', async () => {
    actionsMock.mockResolvedValue({
      actions: [actions[0], { ...actions[2], status: 'completed' }],
      total: 2,
    });
    renderWorkspace('/actions?action=3&status=pending');
    await screen.findByRole('button', { name: 'Edit Review renewal options' });
    openActionEditor('Review renewal options');
    expect(await screen.findByRole('button', { name: 'Edit Title' })).toHaveTextContent('Review renewal options');
    expect(screen.getByRole('button', { name: 'Action status' })).toHaveTextContent('Resolved');
  });

  it('explains when a linked action is unavailable rather than opening another action', async () => {
    renderWorkspace('/actions?action=999&status=pending');
    expect(await screen.findByRole('alert')).toHaveTextContent('Action #999 is unavailable');
    expect(screen.getByRole('link', { name: 'Open Action Queue' })).toBeInTheDocument();
    expect(screen.queryByText('Pay electric bill')).not.toBeInTheDocument();
  });

  it('shows a shared document amount once for sibling actions', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.slice(0, 2).map((action) => ({
        ...action, amount: 82.45, document_amount: 82.45,
      })),
      total: 2,
    });
    renderWorkspace();
    const item = await screen.findByRole('button', { name: /Utility bill/ });
    expect(within(item).getByText('$82.45')).toBeInTheDocument();
    expect(within(item).queryByText('$164.90')).not.toBeInTheDocument();
  });

  it('adds an ordinary boolean field from Other fields without touching unrelated data', async () => {
    documentCoreMock.mockResolvedValue({
      document: {
        id: 101, title: 'Utility bill', modified: 'rev-1', tags: [],
        review_fields: [{ field: 20, name: 'Verified', value: null, data_type: 'boolean', editable: true, audit: false }],
      },
      taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
      preview_url: '/preview/101', write_enabled: true, analysis: { status: 'fresh' },
    });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Details' }));
    fireEvent.click(await screen.findByText('Other fields'));
    fireEvent.change(screen.getByLabelText('Add field'), { target: { value: '20' } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit Verified: Not set' }));
    fireEvent.change(screen.getByLabelText('Verified'), { target: { value: 'false' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledWith(101, expect.objectContaining({
      metadata: { custom_fields: [{ field: 20, value: false }] },
      base_metadata: { custom_fields: [{ field: 20, value: null }] },
    })));
  });

  it('edits document details without filing and protects unsaved changes', async () => {
    const core = {
      document: { id: 101, title: 'Utility bill', created: '2026-10-10', modified: 'rev-1', tags: [1], review_fields: [] },
      taxonomies: { tags: [{ id: 1, name: 'Inbox' }], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
      preview_url: '/preview/101', write_enabled: true, analysis: { status: 'fresh' },
    };
    documentCoreMock.mockResolvedValue(core);
    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Details' }));
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Updated bill' } });

    fireEvent.click(screen.getByRole('tab', { name: /Actions/ }));
    expect(await screen.findByText('Save or discard details edits before switching tabs.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledWith(101, expect.objectContaining({
      expected_modified: 'rev-1',
      metadata: { title: 'Updated bill' },
      base_metadata: { title: 'Utility bill' },
      disposition: 'save',
      action_versions: {},
    })));
    expect(await screen.findByText('Changes saved.')).toBeInTheDocument();
  });

  it('resolves a Paperless revision conflict in document details', async () => {
    documentCoreMock.mockResolvedValue({
      document: { id: 101, title: 'Utility bill', modified: 'rev-1', tags: [], review_fields: [] },
      taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
      preview_url: '/preview/101', write_enabled: true, analysis: { status: 'fresh' },
    });
    saveDocumentMock.mockRejectedValueOnce(Object.assign(new Error('Conflict'), {
      details: { error: {
        code: 'source_revision_conflict', current_modified: 'rev-2',
        conflicts: [{ field: 'title', label: 'Title', loaded_value: 'Utility bill', paperless_value: 'External', owl_value: 'Updated' }],
      } },
    }));
    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Details' }));
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Keep Paperless/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & save' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenLastCalledWith(101, expect.objectContaining({
      expected_modified: 'rev-2', metadata: {}, base_metadata: {}, disposition: 'save',
    })));
  });

  it('prevents further edits and document changes while details are saving', async () => {
    let finishSave: ((value: { filed: boolean }) => void) | undefined;
    documentCoreMock.mockResolvedValue({
      document: { id: 101, title: 'Utility bill', modified: 'rev-1', tags: [], review_fields: [] },
      taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
      preview_url: '/preview/101', write_enabled: true, analysis: { status: 'fresh' },
    });
    saveDocumentMock.mockImplementation(() => new Promise((resolve) => { finishSave = resolve; }));
    renderWorkspace();
    fireEvent.click(await screen.findByRole('tab', { name: 'Details' }));
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Updated' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(screen.getByLabelText('Title')).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: /Actions/ }));
    expect(screen.getByRole('tab', { name: 'Details' })).toHaveAttribute('aria-selected', 'true');
    await act(async () => { finishSave?.({ filed: false }); });
    await screen.findByText('Changes saved.');
  });

  it('shows TODO documents without an action and allows adding one', async () => {
    todoDocumentsMock.mockResolvedValue({ documents: [
      { id: 101, title: 'Utility bill', created: '2026-10-10' },
      { id: 404, title: 'Letter to review', created: '2026-10-10' },
    ] });
    createActionMock.mockResolvedValue({ id: 99 });
    renderWorkspace();

    expect(await screen.findAllByRole('button', { name: /Utility bill/ })).toHaveLength(1);
    fireEvent.click(await screen.findByRole('button', { name: /Letter to review/ }));
    expect(screen.getByText('TODO · Needs action details')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Call the office' } });
    expect(screen.getByRole('button', { name: 'Remove TODO tag' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    await waitFor(() => expect(createActionMock).toHaveBeenCalledWith(
      404, expect.objectContaining({ title: 'Call the office', action_type: 'TASK' }),
    ));
  });

  it('lets a TODO document review and confirm a series suggestion', async () => {
    const series = { id: 's1', name: 'Monthly letters', document_ids: [202] };
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 404, title: 'Letter to review', created: '2026-10-10' }] });
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    seriesSuggestionsMock.mockImplementation((id: number) => Promise.resolve({
      candidates: id === 404 ? [{
        series_id: 's1', fingerprint: 'reviewed-evidence', reasons: ['Same document type'],
        evidence_document: { id: 202, title: 'Previous letter', created: '2026-09-10' },
      }] : [],
      limited: false,
    }));
    confirmSeriesSuggestionMock.mockResolvedValue({ ...series, document_ids: [202, 404] });
    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: /Letter to review/ }));
    expect(await screen.findByText('1 series decision to review')).toBeInTheDocument();
    expect(confirmSeriesSuggestionMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review series suggestion' }));
    expect(await screen.findByRole('link', { name: 'Monthly letters' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm membership in Monthly letters' }));
    await waitFor(() => expect(confirmSeriesSuggestionMock).toHaveBeenCalledWith(404, 's1', 'reviewed-evidence'));
    expect(await screen.findByRole('link', { name: 'Review titles in Monthly letters' }))
      .toHaveAttribute('href', '#/coverage/series/s1');
  });

  it('protects unsaved TODO action edits when opening Related', async () => {
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 404, title: 'Letter to review', created: null }] });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Letter to review/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Call the office' } });
    fireEvent.click(screen.getByRole('tab', { name: /^Related/ }));
    expect(await screen.findByText('Save or discard action edits before switching tabs.')).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('Call the office');
  });

  it('checks and confirms payment evidence on a document with no action', async () => {
    todoDocumentsMock.mockResolvedValue({
      documents: [{ id: 404, title: 'Statement to review', created: '2026-10-10' }],
    });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Statement to review/ }));
    expect(await screen.findByRole('region', { name: 'Document payment evidence' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Payee'), { target: { value: 'City Utilities' } });
    fireEvent.change(screen.getByLabelText('Transaction amount'), { target: { value: '82.45' } });
    fireEvent.change(screen.getByLabelText('Document date'), { target: { value: '2026-10-10' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check transactions' }));
    await waitFor(() => expect(checkDocumentPaymentMock).toHaveBeenCalledWith(404, expect.objectContaining({
      payee: 'City Utilities',
      amount_minor: 8245,
      bill_date: '2026-10-10',
      idempotency_key: 'owl-document-payment-check:404:1',
    })));
    expect(await screen.findByText('8 days after document date')).toBeInTheDocument();
    expect(screen.getByText('8 days after document date').parentElement).toHaveTextContent('10/18/2026');
    fireEvent.change(screen.getByLabelText('Document date'), { target: { value: '2026-10-17' } });
    expect(screen.getByText('8 days after document date')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm evidence' }));
    await waitFor(() => expect(reviewDocumentPaymentMock).toHaveBeenCalledWith(404, expect.objectContaining({
      action: 'confirm',
      transaction_ref: 'transaction-document-only',
      revision: 2,
    })));
    const evidenceRow = (await screen.findByText('Confirmed evidence')).closest<HTMLLIElement>('li');
    if (!evidenceRow) throw new Error('Confirmed evidence row not found');
    expect(within(evidenceRow).getByText('$82.45')).toBeInTheDocument();
    expect(within(evidenceRow).getByText('City Utilities')).toBeInTheDocument();
    expect(within(evidenceRow).getByText('Posted transaction')).toBeInTheDocument();
    expect(createActionMock).not.toHaveBeenCalled();
  });

  it('removes a TODO tag only when explicitly requested', async () => {
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 404, title: 'Letter', created: null }] });
    clearTodoDocumentMock.mockResolvedValue({});
    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: /Letter/ }));
    expect(clearTodoDocumentMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Remove TODO tag' }));
    await waitFor(() => expect(clearTodoDocumentMock).toHaveBeenCalledWith(404));
  });

  it.each(['Done', "Won't do"])('offers TODO removal after %s resolves the last action', async (outcome) => {
    actionsMock.mockResolvedValue({ actions: [actions[2]], total: 1 });
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 202, title: 'Insurance renewal', created: null }] });
    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: outcome }));
    expect(await screen.findByRole('button', { name: 'Remove TODO tag' })).toBeInTheDocument();
    expect(clearTodoDocumentMock).not.toHaveBeenCalled();
  });

  it('keeps the TODO document selected after its last action resolves in a multi-document queue', async () => {
    const queue = [
      { ...actions[2], id: 11, document_id: 111, document_title: 'TODO document', due_date: '2026-10-01' },
      { ...actions[2], id: 12, document_id: 112, document_title: 'Next document', due_date: '2026-10-02' },
    ];
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 111, title: 'TODO document', created: null }] });
    actionsMock.mockImplementation(async () => ({ actions: queue.map((action) => ({ ...action })), total: queue.length }));
    updateActionMock.mockImplementation(async () => { queue[0].status = 'completed'; });
    renderWorkspace();

    await screen.findByRole('heading', { name: 'TODO document' });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    expect(await screen.findByRole('button', { name: 'Remove TODO tag' })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'TODO document' })).toBeInTheDocument();
    expect(clearTodoDocumentMock).not.toHaveBeenCalled();
  });

  it('does not resurface a TODO document while its action is snoozed', async () => {
    actionsMock.mockResolvedValue({ actions: [{ ...actions[2], status: 'snoozed' }], total: 1 });
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 202, title: 'Insurance renewal', created: null }] });
    renderWorkspace();

    await screen.findByText('No matching documents');
    expect(screen.queryByRole('button', { name: /Insurance renewal/ })).not.toBeInTheDocument();
  });

  it('preserves unknown action details when editing resolved TODO history', async () => {
    actionsMock.mockResolvedValue({
      actions: [{ ...actions[2], action_type: 'FUTURE_ACTION', status: 'completed', amount: 25 }],
      total: 1,
    });
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 202, title: 'Insurance renewal', created: null }] });
    renderWorkspace('/actions?action=3&status=completed');

    await screen.findByRole('heading', { name: 'Insurance renewal' });
    await screen.findByRole('button', { name: 'Edit Review renewal options' });
    openActionEditor('Review renewal options');
    fireEvent.click(screen.getByRole('button', { name: 'Edit Title' }));
    fireEvent.change(screen.getByDisplayValue('Review renewal options'), { target: { value: 'Reviewed renewal' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));
    await waitFor(() => expect(updateActionMock).toHaveBeenCalled());
    const payload = updateActionMock.mock.calls[0][1];
    expect(payload).toMatchObject({ title: 'Reviewed renewal' });
    expect(payload).not.toHaveProperty('action_type');
    expect(payload).not.toHaveProperty('amount');
  });

  it('saves an urgency correction without resubmitting unchanged document facts', async () => {
    actionsMock.mockResolvedValue({
      actions: [{ ...actions[2], urgency: 'LOW' }],
      total: 1,
    });
    renderWorkspace();

    await screen.findByRole('button', { name: 'Edit Review renewal options' });
    openActionEditor('Review renewal options');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Urgency' }));
    fireEvent.change(screen.getByRole('combobox', { name: 'Urgency' }), { target: { value: 'HIGH' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));

    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith(
      '3', { version: 1, urgency: 'HIGH' },
    ));
  });

  it('shows document dates and sorts the action queue by due date or recency', async () => {
    const queue = [
      {
        ...actions[0],
        id: 21,
        document_id: 301,
        document_title: 'Newest document',
        document_date: '2026-10-30',
        due_date: '2026-10-20',
        created_at: '2026-10-30T09:00:00Z',
      },
      {
        ...actions[2],
        id: 22,
        document_id: 302,
        document_title: 'Oldest document',
        document_date: '2026-10-10',
        due_date: '2026-10-30',
        created_at: '2026-10-10T09:00:00Z',
      },
      {
        ...actions[2],
        id: 23,
        document_id: 303,
        document_title: 'Undated document',
        document_date: null,
        due_date: '2026-10-01',
        created_at: '2026-10-05T09:00:00Z',
      },
    ];
    actionsMock.mockResolvedValue({ actions: queue, total: queue.length });
    const { container } = renderWorkspace();

    const oldestCard = await screen.findByRole('button', { name: /Oldest document/ });
    expect(oldestCard.querySelector('time[title="Created date"]')).toHaveAttribute('datetime', '2026-10-10');
    expect(oldestCard.querySelector('[title="Action due date"]')).toHaveTextContent('Oct 30, 2026');

    fireEvent.click(screen.getByRole('button', { name: 'Group by: Priority' }));
    fireEvent.click(screen.getByRole('radio', { name: 'None' }));
    const titles = () => Array.from(container.querySelectorAll('.document-workspace-queue-item > span > strong'))
      .map((title) => title.textContent);
    fireEvent.click(screen.getByRole('button', { name: /^Sort: / }));
    fireEvent.click(screen.getByRole('radio', { name: 'Due soonest' }));
    expect(titles()).toEqual(['Undated document', 'Newest document', 'Oldest document']);

    fireEvent.click(screen.getByRole('button', { name: 'Sort: Due soonest' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Recently added' }));
    expect(titles()).toEqual(['Newest document', 'Oldest document', 'Undated document']);
  });

  const dateOffset = (days: number) => {
    const value = new Date();
    value.setDate(value.getDate() + days);
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  };
  const payment = (id: number, title: string, days: number) => ({
    ...actions[0], id, document_id: 300 + id, document_title: title, due_date: dateOffset(days), linked_documents: [],
  });

  it('orders by priority and keeps stale items in a collapsed backlog', async () => {
    const queue = [
      payment(21, 'Stale bill', -200),
      payment(22, 'Later bill', 30),
      payment(23, 'Likely paid bill', -2),
      payment(24, 'Due soon bill', 2),
    ];
    actionsMock.mockResolvedValue({ actions: queue, total: queue.length });
    paymentPriorityMock.mockResolvedValue({
      states: { 21: 'unknown', 22: 'no_known_evidence', 23: 'evidence', 24: 'no_known_evidence' },
    });
    const { container } = renderWorkspace();
    const titles = () => Array.from(container.querySelectorAll('.document-workspace-queue-item > span > strong'))
      .map((title) => title.textContent);

    await waitFor(() => expect(titles()).toEqual(['Due soon bill', 'Likely paid bill', 'Later bill']));
    fireEvent.click(screen.getByRole('button', { name: 'Backlog to clear' }));
    expect(titles()).toEqual(['Due soon bill', 'Likely paid bill', 'Later bill', 'Stale bill']);
  });

  it('marks selected list rows done in bulk and can undo', async () => {
    bulkMock.mockResolvedValue({ affected: 2, action: 'complete' });
    renderWorkspace();
    await screen.findByRole('button', { name: /Utility bill/ });
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Utility bill' }));
    fireEvent.click(screen.getByRole('button', { name: 'Mark done' }));

    await waitFor(() => expect(bulkMock).toHaveBeenCalledWith(expect.objectContaining({
      action_ids: [1, 2], action: 'complete',
    })));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(bulkMock).toHaveBeenLastCalledWith(expect.objectContaining({
      action_ids: [1, 2], action: 'reopen',
    })));
  });

  it('checks the selected payment without completing it', async () => {
    previewScanMock.mockResolvedValue({ eligible_count: 1, preview_digest: 'digest' });
    startScanMock.mockResolvedValue({
      run_id: 'run-1', status: 'completed', counts: { completed: 1, total: 1, skipped: 0, failed: 0 },
    });
    renderWorkspace();
    await screen.findByRole('button', { name: /Utility bill/ });
    fireEvent.click(await screen.findByRole('button', { name: 'Check for payment' }));

    expect(await screen.findByText('Checked 1 of 1 payments.')).toBeInTheDocument();
    expect(startScanMock).toHaveBeenCalledWith([1], 'digest');
    expect(bulkMock).not.toHaveBeenCalled();
  });

  beforeEach(() => {
    vi.clearAllMocks();
    documentCoreMock.mockReset();
    paymentCheckMock.mockReset();
    statusMock.mockResolvedValue({
      database: { pending: 3, snoozed: 0, completed: 0, dismissed: 0, not_an_action: 0 },
      read_only: false,
    });
    actionsMock.mockResolvedValue({ actions: actions.map((action) => ({ ...action })), total: actions.length });
    todoDocumentsMock.mockResolvedValue({ documents: [] });
    documentCoreMock.mockImplementation(() => new Promise(() => {}));
    documentSuggestionsMock.mockResolvedValue({ suggestions: [], suggestion_sources: {}, cached: false });
    saveDocumentMock.mockResolvedValue({ filed: false });
    documentRelationshipsMock.mockResolvedValue({ relationships: [] });
    relationshipCandidatesMock.mockResolvedValue({ candidates: [] });
    relationshipMetadataMock.mockResolvedValue({ amount: null });
    relationshipDismissalsMock.mockResolvedValue({ document_ids: [] });
    seriesContextMock.mockResolvedValue({ correspondent_id: null, series: [] });
    externalSignalsMock.mockResolvedValue([]);
    seriesSuggestionsMock.mockResolvedValue({ candidates: [], limited: false });
    recentSeriesDocumentsMock.mockResolvedValue([]);
    dismissRelationshipMock.mockResolvedValue({});
    restoreRelationshipMock.mockResolvedValue({});
    createPaymentEvidenceMock.mockResolvedValue({ completion_offer: null });
    paymentLinksMock.mockResolvedValue({ document_id: 101, count: 0, links: [], pay_actions: [] });
    createRelationshipMock.mockResolvedValue({ projection: null });
    documentOcrMock.mockResolvedValue({ text: 'Extracted document text', quality_score: 86 });
    ocrDocumentDetailMock.mockImplementation((documentId: number) => Promise.resolve({
      document_id: documentId,
      overlay_score: 86,
      machine_score: 82,
      review_status: 'GOOD',
      quality_scorer_version: '2.0.0',
      assessed_at: '2026-10-17T10:00:00Z',
      reasons: [],
      document_profile: { page_count: 1 },
    }));
    ocrCandidatesMock.mockResolvedValue({ candidates: [] });
    updateActionMock.mockResolvedValue({});
    splitActionMock.mockResolvedValue({ ...actions[1], id: 4 });
    bulkMock.mockResolvedValue({ affected: 2, action: 'complete' });
    feedbackMock.mockResolvedValue({});
    refreshPaymentTagMock.mockResolvedValue({
      payment_tag: { state: 'fresh', suggested: false, checked_at: '2026-10-18T12:00:00Z' },
    });
    dismissPaymentTagMock.mockResolvedValue({
      payment_tag: { state: 'fresh', suggested: false, dismissed: true, checked_at: '2026-10-18T12:00:00Z' },
    });
    paymentCheckMock.mockResolvedValue({
      payment_check: {
        state: 'unchecked',
        checked_at: null,
        stale_after: null,
        source: 'tyrion_bill_match',
        revision: 'v1:2:1',
        message: 'Payment has not been checked.',
        candidates: [],
      },
    });
    documentPaymentCheckMock.mockResolvedValue({
      document_payment_check: {
        state: 'unchecked', revision: 1, candidates: [], confirmed_evidence: [],
      },
    });
    checkDocumentPaymentMock.mockResolvedValue({
      document_payment_check: {
        state: 'posted_match',
        revision: 2,
        criteria: { bill_date: '2026-10-10' },
        candidates: [{
          id: 'transaction-document-only',
          payee: 'City Utilities',
          amount: 82.45,
          currency: 'USD',
          transaction_date: '2026-10-18',
          status: 'posted',
          account_display_name: 'Checking',
          confidence: 'high',
          score: 95,
          match_reasons: ['amount_exact'],
          recorded: false,
          rejected: false,
          can_confirm: true,
          can_reject: true,
        }],
        confirmed_evidence: [],
      },
    });
    reviewDocumentPaymentMock.mockResolvedValue({
      document_payment_check: {
        state: 'posted_match',
        revision: 3,
        criteria: { bill_date: '2026-10-10' },
        candidates: [{
          id: 'transaction-document-only',
          payee: 'City Utilities',
          amount: 82.45,
          currency: 'USD',
          transaction_date: '2026-10-18',
          status: 'posted',
          account_display_name: 'Checking',
          confidence: 'high',
          score: 95,
          match_reasons: ['amount_exact'],
          recorded: true,
          rejected: false,
          can_confirm: false,
          can_reject: true,
        }],
        confirmed_evidence: [{
          transaction_ref: 'transaction-document-only',
          candidate: {
            payee: 'City Utilities',
            amountMinor: 8245,
            currency: 'USD',
            transactionDate: '2026-10-18',
            transactionState: 'posted',
          },
        }],
      },
    });

    checkPaymentMock.mockResolvedValue({
      payment: {
        state: 'posted_match',
        checked_at: '2026-10-18T12:01:00Z',
        stale_after: '2026-10-25T12:00:00Z',
        source: 'tyrion_bill_match',
        revision: 'v1:2:3',
        message: 'A posted payment candidate requires confirmation.',
        search_context: {
          window_start: '2026-10-11',
          window_end: '2026-10-18',
          amount_tolerance: 1.65,
          date_tolerance_days: 7,
          eligible_account_count: 3,
          candidate_pool_size: 18,
        },
        candidates: [{
          id: 'evidence-1',
          payee: 'City Utilities',
          amount: 82.45,
          currency: 'USD',
          transaction_date: '2026-10-18',
          status: 'posted',
          account_display_name: 'Household checking',
          account_last_four: '1234',
          confidence: 'high',
          score: 96,
          match_reasons: ['amount_exact', 'date_strong'],
        }],
      },
    });
    reviewPaymentCandidateMock.mockResolvedValue({
      payment_check: {
        state: 'no_match',
        revision: 'v1:2:3',
        message: 'You rejected all suggested transactions.',
        candidates: [],
      },
    });
  });

  it('shows and dismisses Paperless payment evidence without completing the action', async () => {
    refreshPaymentTagMock.mockResolvedValue({
      payment_tag: { state: 'fresh', suggested: true, checked_at: '2026-10-18T12:00:00Z' },
    });
    renderWorkspace();
    expect(await screen.findByText('Tagged in Paperless')).toBeInTheDocument();
    const evidence = screen.getByRole('region', { name: 'Payment evidence' });
    expect(within(evidence).getByText('PAID')).toBeInTheDocument();
    fireEvent.click(within(evidence).getByRole('button', { name: 'Dismiss suggestion' }));
    await waitFor(() => expect(dismissPaymentTagMock).toHaveBeenCalledWith('1'));
    await waitFor(() => expect(screen.queryByText('Tagged in Paperless')).not.toBeInTheDocument());
    expect(screen.getByText('Suggestion dismissed')).toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('summarizes possible and recorded evidence without completing the action', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });

    refreshPaymentTagMock.mockResolvedValue({ payment_tag: { state: 'fresh', suggested: true, dismissed: false } });
    relationshipCandidatesMock.mockResolvedValue({ candidates: [{
      document: { id: 404, title: 'Possible receipt', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
      recommendation: { relationship_type: 'supports', reason_codes: ['possible_payment_receipt'], confidence: 0.9 },
    }] });
    paymentCheckMock.mockResolvedValue({ payment_check: { state: 'multiple_matches', revision: 'v1', candidates: [
      { id: 'recorded', recorded: true },
      { id: 'possible', recorded: false, can_reject: true },
    ] } });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect(await within(summary).findByLabelText('Paperless: PAID tag')).toHaveClass('present');
    expect((await within(summary).findByText('Receipts: 1 linked · 1 possible')).parentElement).toHaveClass('present');
    expect((await within(summary).findByText('TRX: 1 matched · 1 possible')).parentElement).toHaveClass('review');
    fireEvent.click(screen.getByRole('button', { name: 'Not payment evidence' }));
    expect((await within(summary).findByText('Receipts: 1 linked')).parentElement).toHaveClass('present');
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('prioritizes Paid From details in the visible list without changing the advisory candidate', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [{ id: 's', document_ids: [101], paid_from_account_id: 'a' }] });
    externalSignalsMock.mockResolvedValue([{ id: 'a', active: true, kind: 'accountStatementCandidate', account_name: 'Checking', account_last_four: '1234' }]);
    paymentCheckMock.mockResolvedValue({ payment_check: { state: 'multiple_matches', revision: 'v1', candidates: [
      { id: 'first', payee: 'Tyrion suggestion', advisory: true, account_display_name: 'Other', account_last_four: '9999', can_reject: true },
      { id: 'second', payee: 'Paid From candidate', account_display_name: 'Checking', account_last_four: '1234', can_reject: true },
    ] } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 2 transactions'));
    const region = screen.getByRole('region', { name: 'Payment candidates' });
    const rows = () => region.querySelectorAll(':scope > ol > li');
    await waitFor(() => expect(rows()[0]).toHaveTextContent('Paid From candidate'));
    expect(rows()[1]).toHaveTextContent('Tyrion suggestion');
    expect(within(region).getByText('Suggested · advisory')).toBeInTheDocument();
    expect(within(region).getByText('Recording a match leaves the action open.')).toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('distinguishes unavailable sources from unchecked and absent evidence', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    refreshPaymentTagMock.mockRejectedValue(new Error('Paperless unavailable'));
    relationshipCandidatesMock.mockRejectedValue(new Error('Search unavailable'));
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect(await within(summary).findByLabelText('Paperless: Unavailable')).toHaveClass('unavailable');
    expect((await within(summary).findByText('Receipts: Unavailable')).parentElement).toHaveClass('unavailable');
    expect((await within(summary).findByText('TRX: Not checked')).parentElement).toHaveClass('neutral');
  });

  it('does not report missing receipts while suggestions are still loading', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, linked_documents: [] } : action),
      total: actions.length,
    });
    const resolveCandidates: Array<(value: { candidates: never[] }) => void> = [];
    relationshipCandidatesMock.mockImplementation(() => new Promise((resolve) => { resolveCandidates.push(resolve); }));
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect(await within(summary).findByText('Receipts: Checking')).toBeInTheDocument();
    await waitFor(() => expect(resolveCandidates).toHaveLength(2));
    await act(async () => {
      resolveCandidates.forEach((resolve) => resolve({ candidates: [] }));
    });
    expect((await within(summary).findByText('Receipts: None found')).parentElement).toHaveClass('neutral');
    expect(await within(summary).findByLabelText('Paperless: No PAID tag')).toHaveClass('neutral');
  });

  it('keeps an empty limited receipt count gray while warning that suggestions are incomplete', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, linked_documents: [] } : action),
      total: actions.length,
    });
    relationshipCandidatesMock.mockResolvedValue({ candidates: [], scan_truncated: true });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect((await within(summary).findByText('Receipts: 0 linked · 0 possible')).parentElement).toHaveClass('neutral');
    expect(await screen.findByText('Receipt suggestions may be incomplete. Search Related for more.')).toBeInTheDocument();
  });

  it('reports an unavailable linked receipt without hiding other suggestions', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, linked_documents: [] } : action),
      total: actions.length,
    });
    documentRelationshipsMock.mockResolvedValue({ relationships: [{
      id: 'missing', source_document_id: 101, target_document_id: 303,
      relationship_type: 'supports', provenance: 'user', reason_codes: ['payment_evidence'],
      direction: 'outgoing', related_document: null,
    }] });
    relationshipCandidatesMock.mockResolvedValue({ candidates: [{
      document: { id: 404, title: 'Possible receipt', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
      recommendation: { relationship_type: 'supports', reason_codes: ['possible_payment_receipt'], confidence: 0.9 },
    }] });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect((await within(summary).findByText('Receipts: Unavailable')).parentElement).toHaveClass('unavailable');
    expect(screen.getByText(/Linked document #303 was not found/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'View Possible receipt' })).toBeInTheDocument();
  });

  it('keeps a linked receipt green when the separate suggestion search is limited', async () => {
    relationshipCandidatesMock.mockResolvedValue({ candidates: [], scan_truncated: true });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect((await within(summary).findByText('Receipts: 1 linked')).parentElement).toHaveClass('present');
    expect(await screen.findByText('Receipt suggestions may be incomplete. Search Related for more.')).toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('keeps the assigned receipt green when possible receipts and a search limit coexist', async () => {
    relationshipCandidatesMock.mockResolvedValue({ results_truncated: true, candidates: [{
      document: { id: 404, title: 'Possible receipt', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
      recommendation: { relationship_type: 'supports', reason_codes: ['possible_payment_receipt'], confidence: 0.9 },
    }] });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect((await within(summary).findByText('Receipts: 1 linked · 1 possible')).parentElement).toHaveClass('present');
    expect(await screen.findByText('Receipt suggestions may be incomplete. Search Related for more.')).toBeInTheDocument();
  });

  it('keeps possible receipts amber when none is linked', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, linked_documents: [] } : action),
      total: actions.length,
    });
    relationshipCandidatesMock.mockResolvedValue({ candidates: [{
      document: { id: 404, title: 'Possible receipt', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
      recommendation: { relationship_type: 'supports', reason_codes: ['possible_payment_receipt'], confidence: 0.9 },
    }] });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect((await within(summary).findByText('Receipts: 1 possible')).parentElement).toHaveClass('review');
  });

  it.each([
    ['no_match', [{ id: 'closest' }], '1 possible', 'review'],
    ['no_match', [], 'No matches', 'neutral'],
    ['confirmed', [{ id: 'recorded', recorded: true }, { id: 'candidate' }], '1 matched · 1 possible', 'review'],
    ['posted_match', [{ id: 'candidate' }], '1 possible', 'review'],
    ['posted_match', [{ id: 'recorded', recorded: true }], '1 matched', 'present'],
    ['stale', [], 'Stale', 'review'],
    ['source_unavailable', [], 'Unavailable', 'unavailable'],
  ])('summarizes transaction state %s', async (state, candidates, label, tone) => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: { state, revision: 'v1', candidates } });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect((await within(summary).findByText(`TRX: ${label}`)).parentElement).toHaveClass(tone);
  });

  it('only completes the selected payment when the user confirms the PAID suggestion', async () => {
    refreshPaymentTagMock.mockResolvedValue({
      payment_tag: { state: 'fresh', suggested: true, checked_at: '2026-10-18T12:00:00Z' },
    });
    renderWorkspace();
    const evidence = await screen.findByRole('region', { name: 'Payment evidence' });
    await screen.findByText('Tagged in Paperless');
    fireEvent.click(within(evidence).getByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('1', {
      status: 'completed', dry_run: false, version: 2,
    }));
    expect(updateActionMock).toHaveBeenCalledTimes(1);
  });

  it('checks transactions even when refreshing the Paperless tag fails', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    refreshPaymentTagMock.mockRejectedValue(new Error('Paperless unavailable'));
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: 'Find transactions' }));
    expect(await screen.findByText('Posted payment found')).toBeInTheDocument();
    expect(screen.getByText('Paperless tags are unavailable. Try refreshing.')).toBeInTheDocument();
    expect(refreshPaymentTagMock).toHaveBeenCalledTimes(2);
  });

  it('shows advisory mapping evidence and submits advanced discovery criteria', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'posted_match',
      revision: 'v1:2:1',
      candidates: [{
        id: 'advisory-transaction',
        payee: 'City Utilities',
        amount: 82.45,
        currency: 'GBP',
        transaction_date: '2026-10-18',
        status: 'posted',
        advisory: true,
        reviewed_payee_match: true,
        can_reject: true,
        can_confirm: true,
      }],
      search_context: {
        mode: 'check', due_date: '2026-10-20',
        search_amount: 125.5, search_amount_tolerance: 2.5, scoring_amount: 82.45,
      },
    } });
    checkPaymentMock.mockResolvedValue({
      payment: { state: 'no_match', revision: 'v1:2:2', candidates: [], search_context: { mode: 'discovery' } },
    });

    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 1 transaction'));
    expect(screen.getByText('Leading suggestion is advisory; it is not recorded payment evidence.')).toBeInTheDocument();
    expect(screen.getByText('Reviewed mapping')).toBeInTheDocument();
    expect(screen.getByText('Suggested · advisory')).toBeInTheDocument();
    expect(screen.getByText('2 days before due date')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Search details'));
    const scope = screen.getByLabelText('Payment search scope');
    expect(scope).toHaveTextContent(new Intl.NumberFormat(undefined, { style: 'currency', currency: 'GBP' }).format(125.5));
    expect(scope).toHaveTextContent(new Intl.NumberFormat(undefined, { style: 'currency', currency: 'GBP' }).format(82.45));
    fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-08-01' } });
    fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-10-20' } });
    fireEvent.change(screen.getByLabelText('Search amount (optional)'), { target: { value: '125.50' } });
    fireEvent.change(screen.getByLabelText('Search tolerance (optional)'), { target: { value: '2.50' } });
    fireEvent.change(screen.getByLabelText('Maximum results'), { target: { value: '25' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search with these criteria' }));

    await waitFor(() => expect(checkPaymentMock).toHaveBeenCalledWith('1', expect.objectContaining({
      search: {
        mode: 'discovery',
        start_date: '2026-08-01',
        end_date: '2026-10-20',
        amount_minor: 12_550,
        amount_tolerance_minor: 250,
        candidate_limit: 25,
      },
    })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it.each(['tyrion_bill_match_query_too_broad', 'tyrion_bill_match_search_limit_exceeded'])(
    'allows refining a failed v3 search without response context: %s', async (code) => {
      actionsMock.mockResolvedValue({
        actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
        total: actions.length,
      });
      const failedPayment = {
        state: 'source_unavailable', revision: 'v1:2:1', candidates: [],
        search_context: null, discovery_available: true, search_error_code: code,
        message: 'Tyrion could not complete this transaction search within its limits.',
      };
      paymentCheckMock.mockResolvedValue({ payment_check: failedPayment });
      checkPaymentMock.mockResolvedValue({ payment: { ...failedPayment, revision: 'v1:2:2' } });
      renderWorkspace();
      expect(await screen.findByText('Payment search incomplete')).toBeInTheDocument();
      expect(screen.getByRole('button', { name: 'Search details' })).toHaveAttribute('aria-expanded', 'true');
      expect(screen.queryByRole('button', { name: 'Find more' })).not.toBeInTheDocument();
      fireEvent.change(screen.getByLabelText('Start date'), { target: { value: '2026-10-01' } });
      fireEvent.change(screen.getByLabelText('End date'), { target: { value: '2026-10-20' } });
      fireEvent.change(screen.getByLabelText('Search amount (optional)'), { target: { value: '82.45' } });
      fireEvent.click(screen.getByRole('button', { name: 'Search with these criteria' }));
      await waitFor(() => expect(checkPaymentMock).toHaveBeenCalledWith('1', expect.objectContaining({
        search: { mode: 'discovery', start_date: '2026-10-01', end_date: '2026-10-20',
          amount_minor: 8245, candidate_limit: 50 },
      })));
      expect(screen.getByLabelText('Start date')).toHaveValue('2026-10-01');
      expect(screen.getByLabelText('Search amount (optional)')).toHaveValue(82.45);
      fireEvent.click(screen.getByRole('button', { name: 'Retry search' }));
      await waitFor(() => expect(checkPaymentMock).toHaveBeenCalledTimes(2));
      expect(checkPaymentMock.mock.calls[1][1].search).toEqual(
        checkPaymentMock.mock.calls[0][1].search,
      );
      expect(updateActionMock).not.toHaveBeenCalled();
    },
  );

  it('keeps unsupported discovery hidden after a legacy search failure', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'source_unavailable', revision: 'v1:2:1', candidates: [],
      discovery_available: false, search_error_code: 'tyrion_bill_match_query_too_broad',
      search_context: { mode: 'check' },
      mapping_notice: 'Find more requires a Tyrion upgrade.',
    } });
    renderWorkspace();
    expect(await screen.findByText('Payment search incomplete')).toBeInTheDocument();
    expect(screen.getByText('Find more requires a Tyrion upgrade.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Find more' })).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Start date')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry search' })).toBeInTheDocument();
  });

  it('explains that edits to dismissed transactions are not detected', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'no_match', revision: 'v1:2:1', candidates: [],
      dismissed_edits_notice: 'Dismissed transactions remain hidden. OWL cannot automatically detect changes to them; restore a dismissal to review it again.',
    } });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: 'Search details' }));
    expect(await screen.findByText(/OWL cannot automatically detect changes to them/)).toBeInTheDocument();
  });

  it('offers unmapped discovery without requiring payee connector setup', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'no_match', revision: 'v1:2:1', candidates: [],
      discovery_available: true,
      message: 'You rejected all suggested transactions.',
      mapping_notice: 'Reviewed payee mappings were not used. Payment search and Find more do not require mapping setup.',
    } });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: 'Search details' }));
    expect(await screen.findByText('Reviewed payee mappings were not used. Payment search and Find more do not require mapping setup.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Find transactions' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Find more' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Find more' }));
    await waitFor(() => expect(checkPaymentMock).toHaveBeenCalledWith('1', expect.objectContaining({
      search: { mode: 'discovery', candidate_limit: 50 },
    })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it.each([
    { state: 'unchecked', discovery_available: false, checked_at: null, label: 'Find transactions', discovery: false },
    { state: 'posted_match', discovery_available: true, checked_at: null, label: 'Find more', discovery: true },
    { state: 'no_match', discovery_available: true, checked_at: '2026-10-18T12:00:00Z', label: 'Find more', discovery: true },
    { state: 'no_match', discovery_available: false, checked_at: '2026-10-18T12:00:00Z', label: 'Find transactions', discovery: false },
  ])('uses one search button for $state with discovery=$discovery', async ({ state, discovery_available, checked_at, label, discovery }) => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state, discovery_available, checked_at, revision: 'v1:2:1', candidates: [],
    } });
    renderWorkspace();
    const button = await screen.findByRole('button', { name: label });
    await screen.findByRole('region', { name: 'Payment check' });
    await waitFor(() => expect(screen.getAllByRole('button', { name: label })).toHaveLength(1));
    expect(screen.queryByRole('button', { name: 'Check again' })).not.toBeInTheDocument();
    fireEvent.click(button);
    await waitFor(() => expect(checkPaymentMock).toHaveBeenCalled());
    expect(checkPaymentMock.mock.calls[0][1].search).toEqual(
      discovery ? { mode: 'discovery', candidate_limit: 50 } : undefined,
    );
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('retries persisted discovery criteria after reloading a failed search', async () => {
    const search = {
      mode: 'discovery', start_date: '2026-08-01', end_date: '2026-10-20',
      amount_minor: 12550, amount_tolerance_minor: 250, candidate_limit: 25,
    };
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'source_unavailable', discovery_available: true, revision: 'v1:2:1',
      candidates: [], last_search: search,
    } });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: 'Retry search' }));
    await waitFor(() => expect(checkPaymentMock).toHaveBeenCalledWith('1', expect.objectContaining({ search })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('shows linked and suggested receipts, respects dismissals, and opens the actual document', async () => {
    const receipt = (id: number) => ({
      document: { id, title: `Receipt ${id}`, thumbnail_url: `/thumb/${id}`, preview_url: `/preview/${id}` },
      suggested: true,
      recommendation: { source_document_id: id, target_document_id: 101, relationship_type: 'supports',
        confidence: 0.9, reason_codes: ['possible_payment_receipt'], priority_adjustment: 0, priority_explanation: '' },
    });
    documentRelationshipsMock.mockResolvedValue({ relationships: [{
      id: 'linked', source_document_id: 303, target_document_id: 101, relationship_type: 'supports',
      provenance: 'user', reason_codes: ['payment_evidence'], direction: 'incoming',
      related_document: { id: 303, title: 'Linked receipt', invoice_number: '1048', amount: '24.50', thumbnail_url: '/thumb/303', preview_url: '/preview/303' },
    }] });
    relationshipCandidatesMock.mockResolvedValue({ candidates: [receipt(404), receipt(405)] });
    relationshipDismissalsMock.mockResolvedValue({ document_ids: [405] });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    expect(seriesContextMock).not.toHaveBeenCalled();
    expect(screen.getByText('Linked receipt')).toBeInTheDocument();
    expect(screen.getByText('Receipt 404')).toBeInTheDocument();
    const linkedCard = screen.getByText('Linked receipt').closest('article')!;
    const suggestedCard = screen.getByText('Receipt 404').closest('article')!;
    expect(linkedCard).toHaveClass('payment-receipt-linked');
    expect(suggestedCard).not.toHaveClass('payment-receipt-linked');
    expect(within(linkedCard).getByText('Linked')).toBeInTheDocument();
    expect(within(linkedCard).getByText('1048')).toBeInTheDocument();
    expect(within(linkedCard).getByText('$24.50')).toBeInTheDocument();
    expect(screen.queryByText(/Receipts are supporting evidence/)).not.toBeInTheDocument();
    expect(screen.queryByText('Receipt 405')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'View Linked receipt' }));
    expect(screen.getByRole('link', { name: 'PDF in new tab' })).toHaveAttribute('href', '/preview/303#page=1&view=FitH');
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/303');
    expect(await screen.findByRole('link', { name: 'Open in Paperless' })).toHaveAttribute(
      'href', 'https://paperless.test/documents/303/details',
    );
    fireEvent.click(screen.getByTitle('Close (Esc)'));
    fireEvent.click(screen.getByRole('button', { name: 'Not payment evidence' }));
    await waitFor(() => expect(dismissRelationshipMock).toHaveBeenCalledWith(101, 404, 'payment'));
    fireEvent.click(screen.getByText('Show dismissed payment evidence (1)'));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(restoreRelationshipMock).toHaveBeenCalledWith(101, 404, 'payment'));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('shows available invoice numbers and amounts for possible receipts, including zero', async () => {
    const receipt = (id: number, amount?: string | number | null) => ({
      document: { id, title: `Receipt ${id}`, invoice_number: id === 404 ? 'INV-42' : null, amount, thumbnail_url: `/thumb/${id}`, preview_url: `/preview/${id}` },
      suggested: true,
      recommendation: { source_document_id: id, target_document_id: 101, relationship_type: 'supports',
        confidence: 0.9, reason_codes: ['possible_payment_receipt'], priority_adjustment: 0, priority_explanation: '' },
    });
    relationshipCandidatesMock.mockResolvedValue({ candidates: [receipt(404, '24.50'), receipt(405, 0), receipt(406, null)] });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    const card = (title: string) => screen.getByText(title).closest('article')!;
    expect(within(card('Receipt 404')).getByText('INV-42')).toBeInTheDocument();
    expect(within(card('Receipt 406')).queryByText(/Invoice:/)).not.toBeInTheDocument();
    expect(within(card('Receipt 404')).getByText('$24.50')).toBeInTheDocument();
    expect(within(card('Receipt 405')).getByText('$0.00')).toBeInTheDocument();
    expect(within(card('Receipt 406')).queryByText(/Amount:/)).not.toBeInTheDocument();
  });

  it('keeps linked receipts visually distinct after reopening the document', async () => {
    documentRelationshipsMock.mockResolvedValue({ relationships: [{
      id: 'linked', source_document_id: 303, target_document_id: 101, relationship_type: 'supports',
      provenance: 'user', reason_codes: ['payment_evidence'], direction: 'incoming',
      related_document: { id: 303, title: 'Linked receipt', thumbnail_url: '/thumb/303', preview_url: '/preview/303' },
    }] });
    const workspace = renderWorkspace();
    expect((await screen.findByText('Linked receipt')).closest('article')).toHaveClass('payment-receipt-linked');
    workspace.unmount();
    renderWorkspace();
    const card = (await screen.findByText('Linked receipt')).closest('article')!;
    expect(card).toHaveClass('payment-receipt-linked');
    expect(within(card).getByText('Linked')).toBeInTheDocument();
  });

  it('orders receipt evidence across checks and shows its document date', async () => {
    const receipt = (id: number, rank: number, date: string) => ({
      document: { id, title: `Receipt ${id}`, document_date: date, created: '2026-01-01', thumbnail_url: `/thumb/${id}`, preview_url: `/preview/${id}` },
      suggested: true, payment_evidence_rank: rank,
      recommendation: { source_document_id: id, target_document_id: 101, relationship_type: 'supports',
        confidence: 0.35, reason_codes: ['possible_payment_receipt'], priority_adjustment: 0, priority_explanation: '' },
    });
    relationshipCandidatesMock.mockImplementation((_id, _query, _filters, options) => Promise.resolve({
      candidates: options.stage === 'quick' ? [receipt(404, 5, '2025-01-01')] : [receipt(405, 100, '2025-12-20')],
    }));
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    const cards = screen.getAllByRole('button', { name: /View Receipt 40/ }).map((button) => button.closest('article')!);
    expect(within(cards[0]).getByText('Receipt 405')).toBeInTheDocument();
    expect(within(cards[0]).getByText('Date').parentElement).toHaveTextContent('2025');
    expect(relationshipCandidatesMock).toHaveBeenCalledWith(
      101, undefined, undefined, expect.objectContaining({ stage: 'quick', purpose: 'payment' }),
    );
  });

  it('links a suggested receipt without completing the payment', async () => {
    relationshipCandidatesMock.mockResolvedValue({ candidates: [{
      document: { id: 404, title: 'Receipt 404', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
      suggested: true, recommendation: { source_document_id: 404, target_document_id: 101, relationship_type: 'supports',
        confidence: 0.9, reason_codes: ['possible_payment_receipt'], priority_adjustment: 0, priority_explanation: '' },
    }] });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    await screen.findByRole('button', { name: 'Link receipt' });
    openActionEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Details' }));
    fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'Unsaved details' } });
    expect(screen.getByRole('button', { name: 'Link receipt' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Discard action edits' }));
    expect(screen.getByRole('button', { name: 'Link receipt' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Link receipt' }));
    await waitFor(() => expect(createPaymentEvidenceMock).toHaveBeenCalledWith({ left_document_id: 101, right_document_id: 404 }));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('records a user-linked receipt type as evidence but does not promote other related documents', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, linked_documents: [] } : action),
      total: actions.length,
    });
    const relationships = [
      {
        id: 'receipt-link', source_document_id: 101, target_document_id: 404,
        relationship_type: 'related', provenance: 'user', reason_codes: [], direction: 'outgoing',
        related_document: { id: 404, title: 'Payment record', document_type_name: 'Receipt', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
      },
      {
        id: 'other-link', source_document_id: 101, target_document_id: 405,
        relationship_type: 'related', provenance: 'user', reason_codes: [], direction: 'outgoing',
        related_document: { id: 405, title: 'Receipt mentioned', document_type_name: 'Letter', thumbnail_url: '/thumb/405', preview_url: '/preview/405' },
      },
    ];
    documentRelationshipsMock.mockResolvedValue({ relationships });
    createPaymentEvidenceMock.mockImplementation(async () => {
      documentRelationshipsMock.mockResolvedValue({ relationships: [
        { ...relationships[0], relationship_type: 'supports', reason_codes: ['payment_evidence'] },
        relationships[1],
      ] });
      return { completion_offer: null };
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    await waitFor(() => expect(createPaymentEvidenceMock).toHaveBeenCalledWith({
      left_document_id: 101, right_document_id: 404, existing_relationship_only: true,
    }));
    expect(await screen.findByText(/Receipts: 1 linked/)).toBeInTheDocument();
    expect(createPaymentEvidenceMock).toHaveBeenCalledTimes(1);
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('does not automatically promote a payment-dismissed linked receipt', async () => {
    relationshipDismissalsMock.mockResolvedValue({ document_ids: [], payment_document_ids: [404] });
    documentRelationshipsMock.mockResolvedValue({ relationships: [{
      id: 'receipt-link', source_document_id: 101, target_document_id: 404,
      relationship_type: 'related', provenance: 'user', reason_codes: [], direction: 'outgoing',
      related_document: { id: 404, title: 'Payment record', document_type_name: 'Receipt', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
    }] });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    await waitFor(() => expect(relationshipDismissalsMock).toHaveBeenCalled());
    expect(createPaymentEvidenceMock).not.toHaveBeenCalled();
  });

  it('suggests a Paperless check for a numbered transaction without linking it automatically', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'conflict', revision: 'v1', candidates: [
        { id: 'check', payee: 'CHECK # 1978', amount: 82.45, currency: 'USD', status: 'posted' },
      ],
    } });
    relationshipCandidatesMock.mockImplementation((_id, query) => Promise.resolve({ candidates: query === '1978' ? [{
      document: { id: 404, title: 'Check 1978', document_type_name: 'Check - Paid', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
      suggested: false, recommendation: { source_document_id: 404, target_document_id: 101, relationship_type: 'supports',
        confidence: 0.35, reason_codes: ['check_number_match'], priority_adjustment: 0, priority_explanation: '' },
    }] : [] }));
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    await screen.findByText('Possible check');
    expect(createPaymentEvidenceMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Link check' }));
    await waitFor(() => expect(createPaymentEvidenceMock).toHaveBeenCalledWith({
      left_document_id: 101, right_document_id: 404,
    }));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('does not suggest received or untyped checks as outgoing payment evidence', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'conflict', revision: 'v1', candidates: [
        { id: 'check', payee: 'Check #1978', amount: 82.45, currency: 'USD', status: 'posted' },
      ],
    } });
    relationshipCandidatesMock.mockImplementation((_id, query) => Promise.resolve({ candidates: query === '1978'
      ? ['Check - Received', null].map((document_type_name, index) => ({
        document: { id: 404 + index, title: `Check ${index}`, document_type_name, thumbnail_url: '/thumb', preview_url: '/preview' },
        suggested: false, recommendation: { source_document_id: 404 + index, target_document_id: 101, relationship_type: 'supports',
          confidence: 0.35, reason_codes: ['check_number_match'], priority_adjustment: 0, priority_explanation: '' },
      })) : [] }));
    renderWorkspace();
    await waitFor(() => expect(relationshipCandidatesMock).toHaveBeenCalledWith(
      101, '1978', {}, expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh receipts' })).toBeEnabled());
    expect(screen.queryByText('Possible check')).not.toBeInTheDocument();
    expect(createPaymentEvidenceMock).not.toHaveBeenCalled();
  });

  it('uses a bank-description check indicator even when the payee has been renamed', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'conflict', revision: 'v1', candidates: [
        { id: 'check', payee: 'Utility Company', check_number_indicator: '001978', amount: 82.45, currency: 'USD', status: 'posted' },
      ],
    } });
    renderWorkspace();
    await waitFor(() => expect(relationshipCandidatesMock).toHaveBeenCalledWith(
      101, '001978', {}, expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    expect(createPaymentEvidenceMock).not.toHaveBeenCalled();
  });

  it('flags a transaction matching a confirmed paid-check number without recording it', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? {
        ...action,
        obligation_id: 'obligation-1',
        linked_documents: [{
          document_id: 404, title: 'Utility - Check #001978', document_type: 'Check - Paid',
          role: 'receipt', payment_evidence_state: 'active', payment_evidence_manual_precedence: true,
        }],
      } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'conflict', revision: 'v1', candidates: [
        { id: 'check', payee: 'Utility Company', check_number_indicator: '001978', amount: 82.45, currency: 'USD', status: 'posted' },
      ],
    } });
    renderWorkspace();
    expect(await screen.findByText(/Same check number as a linked paid check/)).toBeInTheDocument();
    expect(reviewPaymentCandidateMock).not.toHaveBeenCalled();
  });

  it('does not use a received or unconfirmed check as a transaction signal', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? {
        ...action,
        obligation_id: 'obligation-1',
        linked_documents: [
          { document_id: 404, title: 'Check #001978', document_type: 'Check - Received',
            role: 'receipt', payment_evidence_state: 'active', payment_evidence_manual_precedence: true },
          { document_id: 405, title: 'Check #001978', document_type: 'Check - Paid',
            role: 'receipt', payment_evidence_state: 'proposed', payment_evidence_manual_precedence: false },
        ],
      } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'conflict', revision: 'v1', candidates: [
        { id: 'check', payee: 'Utility Company', check_number_indicator: '001978', amount: 82.45, currency: 'USD', status: 'posted' },
      ],
    } });
    renderWorkspace();
    expect(await screen.findByText('Utility Company')).toBeInTheDocument();
    expect(screen.queryByText(/Same check number as a linked paid check/)).not.toBeInTheDocument();
  });

  it('refreshes receipt suggestions and check-number searches without completing payment', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'conflict', revision: 'v1', candidates: [
        { id: 'check', payee: 'Check #1978', amount: 82.45, currency: 'USD', status: 'posted' },
      ],
    } });
    renderWorkspace();
    const refresh = await screen.findByRole('button', { name: 'Refresh receipts' });
    await waitFor(() => expect(refresh).toBeEnabled());
    await waitFor(() => expect(relationshipCandidatesMock).toHaveBeenCalledWith(
      101, '1978', {}, expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    relationshipCandidatesMock.mockClear();
    fireEvent.click(refresh);
    await waitFor(() => expect(relationshipCandidatesMock).toHaveBeenCalledWith(
      101, undefined, undefined, expect.objectContaining({ stage: 'quick', purpose: 'payment' }),
    ));
    expect(relationshipCandidatesMock).toHaveBeenCalledWith(
      101, undefined, undefined, expect.objectContaining({ stage: 'references', purpose: 'payment' }),
    );
    await waitFor(() => expect(relationshipCandidatesMock).toHaveBeenCalledWith(
      101, '1978', {}, expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('shows an old tag check time without implying an absent tag is present', async () => {
    refreshPaymentTagMock.mockResolvedValue({ payment_tag: { state: 'stale', suggested: false, dismissed: false, checked_at: '2020-01-01T00:00:00Z' } });
    renderWorkspace();
    expect(await screen.findByText('No payment tag')).toBeInTheDocument();
    const evidence = screen.getByRole('region', { name: 'Payment evidence' });
    expect(within(evidence).queryByText('PAID')).not.toBeInTheDocument();
    expect(within(evidence).queryByText(/evidence is stale/i)).not.toBeInTheDocument();
    expect(within(evidence).getByText(/Checked/)).toBeInTheDocument();
  });

  it.each(['partial_payment', 'possible_double_payment'])(
    'shows %s transactions without offering a disposition',
    async (state) => {
      actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
      paymentCheckMock.mockResolvedValue({ payment_check: { state, revision: 'v1', message: 'Review the evidence.', candidates: [{
        id: 'evidence-1', payee: 'City Utilities', amount: 40, currency: 'USD', status: 'posted', confidence: 'low', score: 42, match_reasons: ['amount_partial', 'payee_exact'],
        confirm_block_reason: 'OWL has no active review record for this transaction. Check again to refresh the results.',
      }] } });
      renderWorkspace();
      fireEvent.click(await screen.findByText('Review 1 transaction'));
      expect(within(screen.getByRole('region', { name: 'Payment candidates' })).getByText('City Utilities')).toBeInTheDocument();
      expect(screen.getByLabelText('Exact payee')).toBeInTheDocument();
      expect(screen.queryByLabelText('Exact amount')).not.toBeInTheDocument();
      fireEvent.click(screen.getByLabelText(/Match reasons for City Utilities/));
      expect(screen.getByText('Amount: partial')).toBeVisible();
      expect(screen.getByRole('button', { name: 'Find transactions' })).toBeVisible();
      expect(screen.queryByRole('button', { name: 'Confirm match' })).not.toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Not a match' })).not.toBeInTheDocument();
      expect(within(screen.getByRole('region', { name: 'Payment candidates' })).getByText(/no active review record/)).toBeInTheDocument();
      expect(reviewPaymentCandidateMock).not.toHaveBeenCalled();
    },
  );

  it.each([
    ['payee_strong', 'Similar payee (strong)', 'Vendor: similar (strong)'],
    ['payee_partial', 'Similar payee (partial)', 'Vendor: similar (partial)'],
    ['payee_none', null, 'Vendor: no match'],
    ['payee_notprovided', null, 'Vendor: not used'],
    ['correspondent_payee_mapping', null, 'Correspondent: confirmed payee mapping'],
  ])('distinguishes %s payees from exact matches', async (reason, iconLabel, explanation) => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'multiple_matches', revision: 'v1', candidates: [{
        id: 'lima', payee: 'Lima Brothers Irrigat', amount: 95, currency: 'USD',
        status: 'pending', confidence: 'medium', score: 83, match_reasons: [reason, 'amount_exact'],
      }],
    } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 1 transaction'));
    const candidates = within(screen.getByRole('region', { name: 'Payment candidates' }));
    expect(candidates.queryByLabelText('Exact payee')).not.toBeInTheDocument();
    if (iconLabel) {
      expect(candidates.getByRole('img', { name: iconLabel })).toBeInTheDocument();
    } else {
      expect(candidates.queryByRole('img', { name: /Similar payee/ })).not.toBeInTheDocument();
    }
    expect(candidates.getByLabelText('Exact amount')).toBeInTheDocument();
    fireEvent.click(candidates.getByLabelText(/Match reasons for Lima Brothers Irrigat/));
    expect(candidates.getByText(explanation)).toBeVisible();
    expect(candidates.getByText('83%')).toBeInTheDocument();
    expect(bulkMock).not.toHaveBeenCalled();
  });

  it('formats transaction dates and expands long account names without hiding pending status', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    const accountName = 'Example Financial Cooperative Rewards Credit Card';
    paymentCheckMock.mockResolvedValue({ payment_check: { state: 'partial_payment', revision: 'v1', search_context: { due_date: '2026-11-17', bill_date: '2026-10-01' }, candidates: [
      { id: 'posted', payee: 'Posted purchase', transaction_date: '2026-12-17', status: 'posted', account_display_name: accountName, account_last_four: '0000' },
      { id: 'pending', payee: 'Pending purchase', transaction_date: '2026-01-02', status: 'pending', account_display_name: 'Checking' },
      { id: 'missing', payee: 'Unknown purchase', status: null },
    ] } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 3 transactions'));
    const results = screen.getByRole('region', { name: 'Payment candidates' });
    expect(within(results).getByText('12/17/2026')).toBeInTheDocument();
    expect(within(results).getByText('30 days after due date')).toHaveClass('caution');
    expect(within(results).queryByText('posted')).not.toBeInTheDocument();
    expect(within(results).getByText(/1\/2\/2026/)).toHaveTextContent('pending');
    expect(within(results).getByText(/unknown/)).toHaveTextContent('Not provided');
    expect(within(results).getByText('•••• 0000')).toBeVisible();
    expect(within(results).getByText('Checking')).toBeVisible();
    const account = within(results).getByText('Example Financial Coop…');
    expect(within(results).getByText(accountName)).not.toBeVisible();
    fireEvent.click(account);
    expect(within(results).getByText(accountName)).toBeVisible();
  });

  it('allows confirming a transaction linked to another action with a warning', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, amount: 200, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: { state: 'conflict', revision: 'v1', message: 'Payment evidence conflicts with another obligation.', candidates: [
      { id: 'conflicting', payee: 'First transaction', amount: 82.45, currency: 'USD', status: 'posted', can_reject: true, can_confirm_conflict: true, can_confirm: true, confirm_warning: 'This transaction is already linked to another obligation. Confirming here will link it to both obligations.', allocated_actions: [{ action_id: 17, document_id: 45, document_title: 'Other invoice', action_title: 'Pay other invoice' }] },
      { id: 'other', payee: 'Second transaction', amount: 82.45, currency: 'USD', status: 'posted', can_reject: true, can_confirm_conflict: true },
      { id: 'unreviewable', payee: 'Third transaction', amount: 82.45, currency: 'USD', status: 'posted', can_reject: false },
    ] } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 3 transactions'));
    const results = screen.getByRole('region', { name: 'Payment candidates' });
    expect(within(results).getByText(/Confirming here will link it to both obligations./)).toBeInTheDocument();
    expect(within(results).getByRole('link', { name: 'Pay other invoice' })).toHaveAttribute('href', '/actions/17');
    expect(within(results).getByText(/Other invoice/)).toBeInTheDocument();
    expect(within(results).getAllByRole('button', { name: 'Not a match' })).toHaveLength(2);
    expect(within(results).getAllByRole('button', { name: 'Confirm match' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Dismiss all' })).toBeInTheDocument();
    reviewPaymentCandidateMock.mockResolvedValue({
      payment_check: { state: 'conflict', revision: 'v2', candidates: [] },
    });
    fireEvent.click(within(results).getAllByRole('button', { name: 'Confirm match' })[0]);
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', expect.objectContaining({ action: 'confirm', evidence_id: 'conflicting', revision: 'v1' })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('does not present unrecorded partial evidence as a recorded payment', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'partial_payment', revision: 'v1', checked_at: '2026-10-18T16:14:53Z',
      message: 'Posted evidence covers only part of the obligation.',
      candidates: [],
    } });
    renderWorkspace();
    expect(await screen.findByText('Transactions need review')).toBeInTheDocument();
    const button = screen.getByRole('button', { name: 'Find transactions' });
    expect(within(button.parentElement as HTMLElement).getByText(/Last checked/)).toBeInTheDocument();
    expect(screen.getByText('Posted evidence covers only part of the obligation.')).toBeVisible();
  });

  it('identifies recorded partial coverage', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'partial_payment', revision: 'v1', candidates: [],
      message: 'Posted evidence covers only part of the obligation.',
      coverage: { recorded_amount: 40, expected_amount: 100, currency: 'USD', covers_total: false },
    } });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    expect(await screen.findByText('Partial payment recorded')).toBeInTheDocument();
    expect(screen.getByLabelText('TRX: Partial')).toHaveAttribute(
      'title', 'Recorded posted payments: $40.00 of $100.00.',
    );
  });

  it.each(['unchecked', 'checking', 'source_unavailable', 'partial_payment'])(
    'shows linked evidence independently of %s transaction search results',
    async (state) => {
      actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
      paymentCheckMock.mockResolvedValue({ payment_check: {
        state, revision: 'v1', candidates: [],
        linked_evidence: [
          { id: 'receipt', kind: 'receipt', payee: 'Utility', amount: 95, allocated_amount: 50, currency: null, date: '2026-12-17', status: 'paid', account_display_name: null, account_last_four: null, link_origin: 'user', document_id: 987, document_title: 'Utility receipt' },
          { id: 'transaction', kind: 'transaction', payee: 'Other merchant', amount: 20, allocated_amount: 20, currency: 'USD', date: null, status: 'pending', account_display_name: 'Checking', account_last_four: '1234', link_origin: 'automatic', document_id: null, document_title: null },
        ],
      } });
      renderWorkspace();
      const evidence = await screen.findByRole('region', { name: 'Linked payment evidence' });
      const results = screen.getByRole('region', { name: 'Payment candidates' });
      expect(within(evidence).getByText('Links are evidence, not proof of payment.')).toBeVisible();
      expect(within(evidence).getByRole('button', { name: 'Utility receipt' })).toBeVisible();
      expect(within(evidence).getByText(/\$95\.00 \(assumed\).*Linked amount: \$50\.00 \(assumed\).*User-linked.*Source status: paid/)).toBeVisible();
      expect(within(results).getByText(/Other merchant/)).toBeVisible();
      const linkedTransaction = within(results).getByText('Other merchant').closest('li')!;
      expect(linkedTransaction).toHaveTextContent('$20.00');
      expect(linkedTransaction).toHaveTextContent('Date · pending');
      expect(linkedTransaction).toHaveTextContent('Checking');
      expect(linkedTransaction).toHaveTextContent('1234');
      if (state === 'partial_payment') {
        fireEvent.click(within(evidence).getByRole('button', { name: 'Utility receipt' }));
        expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/987');
      }
    },
  );

  it('shows material candidate warnings and permits review when explicitly allowed', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'stale', revision: 'v1', candidates: [{
        id: 'linked', payee: 'City Utilities', amount: 40, currency: 'USD', status: 'posted', can_reject: true, can_confirm: true,
        confirm_warning: 'This transaction is already linked to another obligation.',
        allocated_actions: [{ action_id: 17, document_id: 45, document_title: 'Other invoice', action_title: 'Pay other invoice' }],
      }],
    } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 1 transaction'));
    const results = screen.getByRole('region', { name: 'Payment candidates' });
    expect(within(results).getByText(/This transaction is already linked to another obligation/)).toBeVisible();
    expect(within(results).getByRole('link', { name: 'Pay other invoice' })).toHaveAttribute('href', '/actions/17');
    fireEvent.click(within(results).getByRole('button', { name: 'Confirm match' }));
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', expect.objectContaining({ action: 'confirm', evidence_id: 'linked' })));
  });

  it('records a partial match without claiming the action will be completed', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: { state: 'partial_payment', revision: 'v1', candidates: [
      { id: 'recorded', payee: 'First payment', amount: 20, currency: 'USD', status: 'posted', recorded: true, can_reject: false, can_confirm: false },
      { id: 'partial', payee: 'Second payment', amount: 30, currency: 'USD', status: 'posted', can_reject: true, can_confirm: true, covers_total: false, confirm_warning: 'Linked evidence above has no currency recorded, so OWL cannot compare it with this bill.' },
    ] } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 2 transactions'));
    const results = screen.getByRole('region', { name: 'Payment candidates' });
    expect(within(results).getByText('Recorded')).toBeInTheDocument();
    expect(within(results).getByText('Recording a match leaves the action open.')).toBeInTheDocument();
    expect(within(results).getByText(/Linked evidence above has no currency recorded/)).toBeInTheDocument();
    fireEvent.click(within(results).getByRole('button', { name: 'Confirm match' }));
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', expect.objectContaining({ action: 'confirm', evidence_id: 'partial' })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it.each([
    ['possible_double_payment', 'Payment evidence indicates a possible additional payment.'],
    ['stale', 'These payment results are stale; check again if possible.'],
  ])('allows recording a reviewable transaction when the result is %s', async (state, warning) => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: { state, revision: 'v1', candidates: [
      { id: 'candidate', payee: 'City Utilities', amount: 40, currency: 'USD', status: 'posted', can_reject: true, can_confirm: true, confirm_warning: warning },
    ] } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 1 transaction'));
    const results = screen.getByRole('region', { name: 'Payment candidates' });
    expect(within(results).getByText(warning)).toBeInTheDocument();
    fireEvent.click(within(results).getByRole('button', { name: 'Confirm match' }));
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', expect.objectContaining({ action: 'confirm', evidence_id: 'candidate', revision: 'v1' })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('shows recorded coverage and leaves completion to the user', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: {
      state: 'posted_match', revision: 'v1', candidates: [],
      coverage: { recorded_amount: 82.45, expected_amount: 82.45, currency: 'USD', covers_total: true },
    } });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    expect(await screen.findByLabelText('TRX: Coverage')).toHaveAttribute(
      'title',
      'Recorded posted payments: $82.45 of $82.45.',
    );
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('offers both decisions for a reviewable pending match and hides them after review', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: { state: 'pending_match', revision: 'v1', candidates: [
      { id: 'pending-1', payee: 'City Utilities', amount: 82.45, currency: 'USD', status: 'pending', can_reject: true },
      { id: 'reviewed', payee: 'Already reviewed', amount: 82.45, currency: 'USD', status: 'pending', can_reject: false },
    ] } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 2 transactions'));
    const results = screen.getByRole('region', { name: 'Payment candidates' });
    expect(within(results).getAllByRole('button', { name: 'Not a match' })).toHaveLength(1);
    fireEvent.click(within(results).getByRole('button', { name: 'Confirm pending match' }));
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', expect.objectContaining({ action: 'confirm', evidence_id: 'pending-1' })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('records a pending candidate without claiming it completes the obligation', async () => {
    actionsMock.mockResolvedValue({ actions: actions.map((action) => action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : action), total: actions.length });
    paymentCheckMock.mockResolvedValue({ payment_check: { state: 'multiple_matches', revision: 'v1', candidates: [{
      id: 'pending-1', payee: 'City Utilities', amount: 82.45, currency: 'USD', status: 'pending',
      confidence: 'medium', score: 72, match_reasons: ['amount_exact'],
    }] } });
    renderWorkspace();
    fireEvent.click(await screen.findByText('Review 1 transaction'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm pending match' }));
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', expect.objectContaining({ action: 'confirm', evidence_id: 'pending-1' })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('shows each document once while exposing every action on the selected document', async () => {
    const { container } = renderWorkspace();

    const utilityRows = await screen.findAllByRole('button', { name: /Utility bill/ });
    expect(container.querySelector('.document-workspace-frame.action-document-workspace')).toBeInTheDocument();
    expect(container.querySelector('.document-workspace-document')).toBeInTheDocument();
    expect(utilityRows).toHaveLength(1);
    expect(screen.getByRole('tab', { name: /^Actions, 2 actions/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('button', { name: /PAY · Pay electric bill/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /SIGN · Sign autopay authorization/ })).toBeInTheDocument();
    expect(utilityRows[0]).toHaveTextContent('2 actions · PAY + SIGN');
  });

  it('clears the action queue search and returns focus to the search field', async () => {
    renderWorkspace();

    const search = await screen.findByRole('textbox', { name: 'Search action documents' });
    fireEvent.change(search, { target: { value: 'insurance' } });
    await waitFor(() => expect(search).toHaveValue('insurance'));

    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));

    await waitFor(() => expect(search).toHaveValue(''));
    expect(search).toHaveFocus();
    expect(screen.queryByRole('button', { name: 'Clear search' })).not.toBeInTheDocument();
  });

  it('explains other obligation documents and previews them in OWL', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(null, { status: 404 }));
    renderWorkspace();

    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));

    expect(await screen.findByRole('heading', { name: 'Other documents for this action' })).toBeInTheDocument();
    expect(screen.getByText('These documents are linked to the same obligation as this action.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Utility bill.*invoice/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Payment receipt/ }));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith('/preview/303', expect.anything()));
    expect(screen.getByRole('link', { name: 'Open in OWL' })).toHaveAttribute('href', '/document-views/303');
    fetchMock.mockRestore();
  });

  it('adds an Action Review document to a reviewed series', async () => {
    const series = { id: 's1', name: 'Utility statements', document_ids: [202] };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    addSeriesMembersMock.mockResolvedValue({ ...series, document_ids: [101, 202] });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    fireEvent.click(await screen.findByText('Choose another series'));
    fireEvent.change(await screen.findByLabelText('Recurring series for current document'), { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm membership' }));
    await waitFor(() => expect(addSeriesMembersMock).toHaveBeenCalledWith('s1', [101]));
    expect(await screen.findByRole('link', { name: 'Utility statements' })).toHaveAttribute('href', '#/coverage/series/s1');
  });

  it('checks for possible duplicate documents and actions without changing them', async () => {
    checkDuplicatesMock.mockResolvedValue({
      document_id: 101,
      matches: [{
        document_id: 202,
        title: 'Bill copy',
        document_date: '2026-10-10',
        reasons: ['Same correspondent and reference'],
        actions: [{ action_id: 8, action_type: 'PAY', title: 'Pay electric bill', status: 'pending' }],
      }],
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    await runDuplicateScan();
    expect(await screen.findByRole('button', { name: 'View Bill copy' })).toBeInTheDocument();
    expect(screen.getByText('Possible duplicate', { selector: '.related-relationship-badge' })).toBeInTheDocument();
    expect(screen.getByText('Same correspondent and reference')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'PAY: Pay electric bill' })).toHaveAttribute('href', '/actions/8');
    expect(screen.getByLabelText('Relationship type for Bill copy').closest('.related-relationship-split')).toHaveTextContent('Duplicate');
    expect(checkDuplicatesMock).toHaveBeenCalledWith({ document_id: 101 });
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('reports a duplicate check failure and allows a retry', async () => {
    checkDuplicatesMock.mockRejectedValueOnce(new Error('Paperless is unavailable'));
    checkDuplicatesMock.mockResolvedValueOnce({ document_id: 101, matches: [] });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    await runDuplicateScan();
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless is unavailable');
    await runDuplicateScan();
    expect(await screen.findByText('No possible matches found with the available document evidence.')).toBeInTheDocument();
  });

  it('links a duplicate only when the user confirms the candidate', async () => {
    checkDuplicatesMock.mockResolvedValue({
      document_id: 101,
      matches: [{ document_id: 202, title: 'Bill copy', document_date: null,
        reasons: ['Same correspondent and reference'], actions: [] }],
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    await runDuplicateScan();
    await screen.findByRole('button', { name: 'View Bill copy' });
    fireEvent.click(screen.getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(createRelationshipMock).toHaveBeenCalledWith(expect.objectContaining({
      source_document_id: 101, target_document_id: 202, relationship_type: 'possible_duplicate', provenance: 'user',
    })));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('annotates an existing suggestion once and preserves its other relationship choices', async () => {
    const candidate = {
      document: { id: 202, title: 'Bill copy', thumbnail_url: '/thumb/202', preview_url: '/preview/202' },
      suggested: true,
      recommendation: {
        source_document_id: 101, target_document_id: 202, relationship_type: 'same_sequence',
        confidence: 0.8, reason_codes: ['correspondent_match'], priority_adjustment: 0, priority_explanation: '',
      },
    };
    relationshipCandidatesMock.mockResolvedValue({ candidates: [candidate] });
    checkDuplicatesMock.mockResolvedValue({
      document_id: 101,
      matches: [{ document_id: 202, title: 'Bill copy', document_date: null,
        reasons: ['Same correspondent and reference'], actions: [] }],
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    await screen.findByRole('button', { name: 'View Bill copy' });
    await runDuplicateScan();
    expect(await screen.findByText('Possible duplicate', { selector: '.related-relationship-badge' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'View Bill copy' })).toHaveLength(1);
    expect(screen.getByText('correspondent match')).toBeInTheDocument();
    expect(screen.getByText('Same correspondent and reference')).toBeInTheDocument();
    const relationshipType = screen.getByLabelText('Relationship type for Bill copy');
    expect(relationshipType.closest('.related-relationship-split')).toHaveTextContent('Duplicate');
    fireEvent.click(relationshipType);
    fireEvent.click(screen.getByRole('button', { name: 'Related document' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(createRelationshipMock).toHaveBeenCalledWith(expect.objectContaining({
      relationship_type: 'related',
    })));
  });

  it.each(['follows', 'supersedes'])('offers simplified choices and preserves inferred %s direction', async (inferredType) => {
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: { id: 202, title: 'Later notice', created: '2026-10-20', thumbnail_url: '/thumb/202', preview_url: '/preview/202' },
        suggested: true,
        recommendation: {
          source_document_id: 202, target_document_id: 101, relationship_type: inferredType,
          confidence: 0.9, reason_codes: ['notice_stage_progression'], priority_adjustment: 12,
          priority_explanation: 'Later notice.',
        },
      }],
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));

    const relationshipType = await screen.findByLabelText('Relationship type for Later notice');
    expect(relationshipType.closest('.related-relationship-split')).toHaveTextContent('Related');
    fireEvent.click(relationshipType);
    expect(within(screen.getByRole('group', { name: 'Choose relationship for Later notice' })).getAllByRole('button').map((option) => option.textContent)).toEqual([
      'Payment receipt / evidence',
      'Add to recurring series',
      'Possible duplicate',
      'Related document',
    ]);
    fireEvent.keyDown(screen.getByRole('group', { name: 'Choose relationship for Later notice' }), { key: 'Escape', code: 'Escape' });

    fireEvent.click(screen.getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(createRelationshipMock).toHaveBeenCalledWith(expect.objectContaining({
      source_document_id: 202,
      target_document_id: 101,
      relationship_type: inferredType,
    })));
  });

  it('lets a duplicate candidate be explicitly added to a reviewed series instead', async () => {
    const series = { id: 's1', name: 'Utility statements', document_ids: [] };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    addSeriesMembersMock.mockResolvedValue({ ...series, document_ids: [101, 202] });
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: { id: 202, title: 'Prior bill', created: '2026-09-10', thumbnail_url: '/thumb/202', preview_url: '/preview/202' },
        suggested: true,
        recommendation: {
          source_document_id: 101, target_document_id: 202, relationship_type: 'same_sequence',
          confidence: 0.8, reason_codes: ['correspondent_match'], priority_adjustment: 0, priority_explanation: '',
        },
      }],
    });
    checkDuplicatesMock.mockResolvedValue({
      document_id: 101,
      matches: [{ document_id: 202, title: 'Prior bill', document_date: '2026-09-10', reasons: ['Same content'], actions: [] }],
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    await runDuplicateScan();
    const type = await screen.findByLabelText('Relationship type for Prior bill');
    await waitFor(() => expect(type.closest('.related-relationship-split')).toHaveTextContent('Duplicate'));
    fireEvent.click(type);
    fireEvent.click(screen.getByRole('button', { name: 'Add to recurring series' }));
    fireEvent.change(screen.getByLabelText('Recurring series for Prior bill'), { target: { value: 's1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to series' }));
    await waitFor(() => expect(addSeriesMembersMock).toHaveBeenCalledWith('s1', [101, 202]));
    expect(createRelationshipMock).not.toHaveBeenCalled();
  });

  it('allows a duplicate link for a document already related in another way', async () => {
    documentRelationshipsMock.mockResolvedValue({
      relationships: [{
        id: 'r1', source_document_id: 101, target_document_id: 202,
        relationship_type: 'supports', provenance: 'user', reason_codes: [], direction: 'outgoing',
        related_document: { id: 202, title: 'Bill copy', thumbnail_url: '/thumb/202', preview_url: '/preview/202' },
      }],
    });
    checkDuplicatesMock.mockResolvedValue({
      document_id: 101,
      matches: [{ document_id: 202, title: 'Bill copy', document_date: null, reasons: ['Same content'], actions: [] }],
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    await runDuplicateScan();
    expect(await screen.findByText('Already related')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(createRelationshipMock).toHaveBeenCalledWith(expect.objectContaining({
      relationship_type: 'possible_duplicate', source_document_id: 101, target_document_id: 202,
    })));
  });

  it('does not resurface dismissed or already confirmed duplicate suggestions', async () => {
    relationshipDismissalsMock.mockResolvedValue({ document_ids: [202] });
    documentRelationshipsMock.mockResolvedValue({
      relationships: [{
        id: 'r1', source_document_id: 101, target_document_id: 303,
        relationship_type: 'possible_duplicate', provenance: 'user', reason_codes: [], direction: 'outgoing',
        related_document: { id: 303, title: 'Confirmed copy', thumbnail_url: '/thumb/303', preview_url: '/preview/303' },
      }],
    });
    checkDuplicatesMock.mockResolvedValue({
      document_id: 101,
      matches: [
        { document_id: 202, title: 'Dismissed copy', document_date: null, reasons: ['Same content'], actions: [] },
        { document_id: 303, title: 'Confirmed copy', document_date: null, reasons: ['Same content'], actions: [] },
      ],
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    await runDuplicateScan();
    expect(await screen.findByText('Duplicate check complete. New matches appear below.')).toBeInTheDocument();
    const suggested = screen.getByRole('heading', { name: 'Suggested' }).closest('section')!;
    expect(within(suggested).queryByRole('button', { name: 'View Dismissed copy' })).not.toBeInTheDocument();
    expect(within(suggested).queryByRole('button', { name: 'View Confirmed copy' })).not.toBeInTheDocument();
  });

  it('shows a confirmed duplicate in related documents', async () => {
    documentRelationshipsMock.mockResolvedValue({
      relationships: [{
        id: 'r1', source_document_id: 101, target_document_id: 202,
        relationship_type: 'possible_duplicate', provenance: 'user', reason_codes: [],
        direction: 'outgoing',
        related_document: { id: 202, title: 'Bill copy', thumbnail_url: '/thumb/202', preview_url: '/preview/202' },
      }],
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    expect(await screen.findByText('Possible duplicate')).toBeInTheDocument();
    expect(screen.getByText('Bill copy')).toBeInTheDocument();
  });

  it('shows a completed related payment in payment evidence without completing until asked', async () => {
    relationshipMetadataMock.mockResolvedValue({ amount: 82.45 });
    documentRelationshipsMock.mockResolvedValue({ relationships: [{
      id: 'r1', source_document_id: 101, target_document_id: 202,
      relationship_type: 'related', provenance: 'user', reason_codes: [], direction: 'outgoing',
      related_document: { id: 202, title: 'Bill copy', in_inbox: true, thumbnail_url: '/thumb/202', preview_url: '/preview/202' },
    }] });
    refreshPaymentTagMock.mockResolvedValue({
      payment_tag: { state: 'fresh', suggested: false, dismissed: false, checked_at: null },
      related_payment_evidence: [{
        document_id: 202, paid: true, tag_state: 'fresh', checked_at: '2026-10-18T12:00:00Z',
        title: 'Bill copy', amount: 82.45, open_action: false, obligation_settled: true,
        recorded_payments: [], completed_actions: [{ id: 8, title: 'Pay prior bill', amount: 82.45, completed_at: '2026-10-18T12:00:00Z' }],
      }],
    });
    renderWorkspace();
    const evidence = await screen.findByRole('region', { name: 'Payment evidence' });
    const summary = within(evidence).getByRole('group', { name: 'Evidence summary' });
    expect(await within(summary).findByLabelText('Related')).toHaveClass('present');
    expect(await within(evidence).findByText('In Inbox · review metadata')).toBeInTheDocument();
    expect(within(evidence).getByRole('link', { name: /PAY action done/ })).toHaveAttribute('href', '/actions/8');
    expect(within(evidence).getByText(/Bill copy/)).toBeInTheDocument();
    expect(await within(evidence).findByText('· $82.45')).toBeInTheDocument();
    expect(within(evidence).queryByText(/PAID tag ·/)).not.toBeInTheDocument();
    expect(within(evidence).queryByText('Obligation settled')).not.toBeInTheDocument();
    fireEvent.click(within(evidence).getByRole('button', { name: 'View Bill copy' }));
    expect(await screen.findByRole('link', { name: 'PDF in new tab' })).toHaveAttribute('href', '/preview/202#page=1&view=FitH');
    fireEvent.click(screen.getByTitle('Close (Esc)'));
    expect(updateActionMock).not.toHaveBeenCalled();
    fireEvent.click(within(evidence).getByRole('button', { name: 'Mark done' }));
    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('1', expect.objectContaining({ status: 'completed' })));
  });

  it('highlights an inbox-tagged related document without suggesting it was paid', async () => {
    documentRelationshipsMock.mockResolvedValue({ relationships: [
      {
        id: 'r1', source_document_id: 101, target_document_id: 202,
        relationship_type: 'related', provenance: 'user', reason_codes: [], direction: 'outgoing',
        related_document: { id: 202, title: 'Inbox bill', in_inbox: true, thumbnail_url: '/thumb/202', preview_url: '/preview/202' },
      },
      {
        id: 'r2', source_document_id: 101, target_document_id: 203,
        relationship_type: 'related', provenance: 'user', reason_codes: [], direction: 'outgoing',
        related_document: { id: 203, title: 'Filed bill', in_inbox: false, thumbnail_url: '/thumb/203', preview_url: '/preview/203' },
      },
    ] });
    renderWorkspace();
    const evidence = await screen.findByRole('region', { name: 'Payment evidence' });
    const card = (await within(evidence).findByText('Inbox bill')).closest('article')!;
    expect(within(card).getByText('In Inbox · review metadata')).toBeInTheDocument();
    expect(within(card).getByText('No known payment evidence · Review in Related')).toBeInTheDocument();
    expect(within(card).queryByRole('button', { name: 'Mark done' })).not.toBeInTheDocument();
    expect(within(evidence).queryByText('Filed bill')).not.toBeInTheDocument();
    expect(within(evidence).getByLabelText('Related')).toHaveClass('review');
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('highlights an inbox-tagged receipt in Receipts rather than claiming no payment evidence', async () => {
    documentRelationshipsMock.mockResolvedValue({ relationships: [{
      id: 'r1', source_document_id: 101, target_document_id: 303,
      relationship_type: 'supports', provenance: 'user', reason_codes: ['payment_evidence'], direction: 'outgoing',
      related_document: { id: 303, title: 'Payment receipt', in_inbox: true, thumbnail_url: '/thumb/303', preview_url: '/preview/303' },
    }] });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect((await within(summary).findByText('Receipts: 1 linked')).parentElement).toHaveClass('present');
    expect(await screen.findByText('In Inbox · review metadata')).toBeInTheDocument();
    expect(screen.queryByText('No known payment evidence · Review in Related')).not.toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('shows lesser related payment evidence in amber without implying completion', async () => {
    refreshPaymentTagMock.mockResolvedValue({
      payment_tag: { state: 'fresh', suggested: false, dismissed: false, checked_at: null },
      related_payment_evidence: [{
        document_id: 202, title: 'Related bill', amount: null, paid: true, tag_state: 'stale',
        checked_at: '2026-10-18T12:00:00Z', completed_actions: [], open_action: true,
        obligation_settled: false, recorded_payments: [],
      }],
    });
    renderWorkspace();
    const summary = await screen.findByRole('group', { name: 'Evidence summary' });
    expect(await within(summary).findByLabelText('Related')).toHaveClass('review');
    expect(screen.getByText('PAY action open')).toBeInTheDocument();
    expect(screen.getByText('PAID tag · stale')).toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('finds and links payment evidence from the action without completing it', async () => {
    const receipt = {
      document: { id: 404, title: 'Receipt 404', created: '2026-10-12', thumbnail_url: '/thumb/404', preview_url: '/preview/404' },
      suggested: false,
      recommendation: {
        source_document_id: 404, target_document_id: 101, relationship_type: 'supports',
        confidence: 0.9, reason_codes: ['payment_evidence'], priority_adjustment: 0,
        priority_explanation: '',
      },
    };
    const secondReceipt = {
      ...receipt,
      document: { ...receipt.document, id: 405, title: 'Receipt 405' },
      recommendation: { ...receipt.recommendation, source_document_id: 405 },
    };
    relationshipCandidatesMock.mockImplementation((_id, query) => Promise.resolve({
      candidates: query ? [receipt, secondReceipt] : [],
    }));
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Find related' }));
    expect(await screen.findByLabelText('Search by correspondent')).toHaveValue('');
    expect(screen.getByLabelText('Amount')).toHaveValue(null);
    expect(screen.getByLabelText('On or after')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Search Paperless documents'), { target: { value: '404' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(await screen.findByText('Receipt 404')).toBeInTheDocument();
    expect(relationshipCandidatesMock).toHaveBeenCalledWith(101, '404', {
      correspondentId: '', documentTypeId: '', seriesId: '', amount: '', createdAfter: '', createdBefore: '',
    }, { signal: expect.any(AbortSignal) });
    expect(screen.getByRole('button', { name: 'Relationship type for Receipt 404' }).closest('.related-relationship-split')).toHaveTextContent('Payment');
    fireEvent.click(screen.getAllByRole('button', { name: 'Add link' })[0]);
    await waitFor(() => expect(createPaymentEvidenceMock).toHaveBeenCalledWith({
      left_document_id: 101, right_document_id: 404,
    }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add link' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(createPaymentEvidenceMock).toHaveBeenCalledWith({
      left_document_id: 101, right_document_id: 405,
    }));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('filters action types from the compact filter popover', async () => {
    renderWorkspace();

    await screen.findByRole('button', { name: /Utility bill/ });
    fireEvent.click(screen.getByRole('button', { name: 'Filter actions' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Pay 1' }));

    expect(screen.getByRole('button', { name: /Utility bill/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Insurance renewal/ })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remove Pay filter' })).toBeInTheDocument();
  });

  it('filters action deadlines by lifecycle and identifies the matching sibling', async () => {
    const dateAt = (offset: number) => {
      const date = new Date();
      date.setDate(date.getDate() + offset);
      return [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, '0'),
        String(date.getDate()).padStart(2, '0'),
      ].join('-');
    };
    const queue = [
      { ...actions[0], due_date: dateAt(8) },
      { ...actions[1], due_date: dateAt(0) },
      { ...actions[2], due_date: dateAt(-1) },
      { ...actions[2], id: 4, document_id: 303, document_title: 'Week boundary', due_date: dateAt(7) },
      { ...actions[2], id: 5, document_id: 404, document_title: 'Later notice', due_date: dateAt(8) },
      { ...actions[2], id: 6, document_id: 505, document_title: 'Undated notice', due_date: null },
      { ...actions[2], id: 7, document_id: 606, document_title: 'Snoozed notice', due_date: dateAt(0), status: 'snoozed' },
    ];
    actionsMock.mockResolvedValue({ actions: queue, total: queue.length });
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 707, title: 'Unclassified TODO', created: null }] });
    renderWorkspace();

    await screen.findByRole('button', { name: /Utility bill/ });
    fireEvent.click(screen.getByRole('button', { name: 'Filter actions' }));
    expect(screen.getByRole('checkbox', { name: 'Overdue 1' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Due today 1' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Next 7 days 2' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'Later 2' })).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: 'No due date 1' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('checkbox', { name: 'Next 7 days 2' }));

    expect(screen.getByText('2 documents · 2 pending actions')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Week boundary/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Insurance renewal/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Snoozed notice/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unclassified TODO/ })).not.toBeInTheDocument();
    const card = screen.getByRole('button', { name: /Utility bill/ });
    expect(within(card).getByText('Matching action: Sign autopay authorization')).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector('.action-set-row button.active'))
      .toHaveTextContent('Sign autopay authorization'));

    fireEvent.click(screen.getByRole('button', { name: 'Remove Next 7 days filter' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'No due date 1' }));
    expect(screen.getByRole('button', { name: /Undated notice/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unclassified TODO/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove No due date filter' }));
    fireEvent.click(screen.getByRole('button', { name: 'Action status' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Remind later 1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Filter actions' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Due today 1' }));
    expect(screen.getByRole('button', { name: /Snoozed notice/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Utility bill/ })).not.toBeInTheDocument();
  });

  it('updates deadline filters when the local date changes while the page is open', async () => {
    const now = new Date();
    const today = [
      now.getFullYear(),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    ].join('-');
    actionsMock.mockResolvedValue({ actions: [{ ...actions[0], due_date: today }], total: 1 });
    renderWorkspace();
    await screen.findByRole('button', { name: /Utility bill/ });
    fireEvent.click(screen.getByRole('button', { name: 'Filter actions' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Due today 1' }));

    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59));
      fireEvent.focus(window);
      act(() => vi.advanceTimersByTime(1050));
      expect(screen.queryByRole('button', { name: /Utility bill/ })).not.toBeInTheDocument();
      expect(screen.getByRole('checkbox', { name: 'Overdue 1' })).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('filters correspondents across action and TODO documents and clears the filter', async () => {
    todoDocumentsMock.mockResolvedValue({ documents: [
      { id: 404, title: 'Utility letter', created: '2026-10-15', correspondent: 'City Utilities' },
      { id: 405, title: 'Unassigned letter', created: null, correspondent: null },
    ] });
    renderWorkspace();

    await screen.findByRole('button', { name: /Utility bill/ });
    fireEvent.click(screen.getByRole('button', { name: 'Filter actions' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'City Utilities 2' }));
    expect(screen.getByRole('button', { name: /Utility bill/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Utility letter/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Insurance renewal/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Unassigned letter/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove City Utilities filter' }));
    expect(screen.getByRole('button', { name: /Unassigned letter/ })).toBeInTheDocument();
  });

  it('groups documents by correspondent and sorts dates within each group', async () => {
    const queue = [
      { ...actions[0], document_title: 'Later utility bill', document_date: '2026-10-20' },
      { ...actions[2], document_title: 'Insurance notice', document_date: '2026-10-12' },
      { ...actions[2], id: 4, document_id: 303, document_title: 'Unassigned notice', correspondent: null },
    ];
    actionsMock.mockResolvedValue({ actions: queue, total: queue.length });
    todoDocumentsMock.mockResolvedValue({ documents: [
      { id: 404, title: 'Earlier utility letter', created: '2026-10-01', correspondent: 'City Utilities' },
    ] });
    const { container } = renderWorkspace();

    await screen.findByRole('button', { name: /Later utility bill/ });
    fireEvent.click(screen.getByRole('button', { name: 'Group by: Priority' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Correspondent' }));
    fireEvent.click(screen.getByRole('button', { name: 'Sort: Priority' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Due soonest' }));

    const queueItems = Array.from(container.querySelectorAll('.action-queue-group-heading button, .document-workspace-queue-item > span > strong'))
      .map((element) => element.textContent?.replace(/\d+$/, ''));
    expect(queueItems).toEqual([
      'City Utilities', 'Later utility bill', 'Earlier utility letter',
      'Example Insurance', 'Insurance notice', 'Correspondent not set', 'Unassigned notice',
    ]);
    fireEvent.click(screen.getByRole('button', { name: 'Filter actions' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Correspondent not set 1' }));
    expect(screen.getByRole('button', { name: /Unassigned notice/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Insurance notice/ })).not.toBeInTheDocument();
  });

  it('updates correspondent grouping and filtering when document metadata refreshes', async () => {
    let finish!: (value: unknown) => void;
    documentCoreMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderWorkspace();
    await screen.findByRole('button', { name: /Utility bill/ });
    fireEvent.click(screen.getByRole('button', { name: 'Group by: Priority' }));
    fireEvent.click(screen.getByRole('radio', { name: 'Correspondent' }));
    await act(async () => finish({
      document: { id: 101, title: 'Utility bill', correspondent_value: { name: 'Updated supplier' } },
      analysis: { status: 'fresh' },
    }));
    expect(await screen.findByRole('heading', { name: 'Updated supplier' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Filter actions' }));
    expect(screen.getByRole('checkbox', { name: 'Updated supplier 1' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox', { name: /City Utilities/ })).not.toBeInTheDocument();
  });

  it.each(['RENEW', 'DISPUTE', 'CANCEL', 'FUTURE_ACTION'])(
    'shows and filters %s actions without grouping them under Task',
    async (type) => {
      const special = {
        ...actions[2],
        id: 4,
        document_id: 303,
        document_title: 'Special action document',
        action_type: type,
        title: 'Special action',
      };
      actionsMock.mockResolvedValue({ actions: [...actions, special], total: 4 });
      renderWorkspace();

      expect(await screen.findByRole('button', { name: /Special action document/ })).toHaveTextContent(type);
      fireEvent.click(screen.getByRole('button', { name: 'Filter actions' }));
      const label = (type.charAt(0) + type.slice(1).toLowerCase()).replaceAll('_', ' ');
      fireEvent.click(await screen.findByRole('checkbox', { name: `${label} 1` }));

      expect(screen.getByRole('button', { name: /Special action document/ })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: /Utility bill/ })).not.toBeInTheDocument();
    },
  );

  it.each(['RENEW', 'FUTURE_ACTION'])(
    'preserves a %s action and its amount when editing its title',
    async (type) => {
      const special = {
        ...actions[0],
        action_type: type,
        title: 'Original special action',
      };
      actionsMock.mockResolvedValue({ actions: [special], total: 1 });
      renderWorkspace();

      await screen.findByRole('button', { name: 'Edit Original special action' });
      openActionEditor('Original special action');
      fireEvent.click(await screen.findByRole('button', { name: 'Edit Title' }));
      fireEvent.change(screen.getByDisplayValue('Original special action'), {
        target: { value: 'Updated special action' },
      });
      expect(screen.getByRole('button', { name: 'Edit Type' })).toHaveTextContent(type);
      fireEvent.click(screen.getByRole('button', { name: 'Save action' }));

      await waitFor(() => expect(updateActionMock).toHaveBeenCalled());
      const payload = updateActionMock.mock.calls[0][1];
      expect(payload.title).toBe('Updated special action');
      expect(payload).not.toHaveProperty('amount');
      if (type === 'FUTURE_ACTION') expect(payload).not.toHaveProperty('action_type');
      else expect(payload.action_type).toBe(type);
    },
  );

  it('does not save an invalid amount on a renewal', async () => {
    const renewal = { ...actions[0], action_type: 'RENEW', title: 'Renew policy' };
    actionsMock.mockResolvedValue({ actions: [renewal], total: 1 });
    renderWorkspace();

    await screen.findByRole('button', { name: 'Edit Renew policy' });
    openActionEditor('Renew policy');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Amount' }));
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '.' } });
    expect(screen.getByRole('button', { name: 'Save action' })).toBeDisabled();
  });

  it('requires an explicit save for action edits', async () => {
    renderWorkspace();

    await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    openActionEditor();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Title' }));
    const title = screen.getByDisplayValue('Pay electric bill');
    expect(screen.getByRole('button', { name: 'Edit Amount' })).toHaveTextContent('82.45');
    fireEvent.change(title, { target: { value: 'Pay utility balance' } });

    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));

    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('1', expect.objectContaining({
      version: 2,
      action_type: 'PAY',
      title: 'Pay utility balance',
      payee_or_owner: 'City Utilities',
      amount: 82.45,
      reference: 'INV-101',
    })));
  });

  it('discards inline edits and keeps document work links available', async () => {
    actionsMock.mockResolvedValue({
      actions: [{
        ...actions[0],
        ai_reasoning: 'A payment is due.',
        extracted_data: {
          payment_url: 'https://example.com/pay',
          phone: '5551234567',
          email: 'billing@example.com',
          links: [{ url: 'https://example.com/info', label: 'More information' }],
        },
        history: [{ id: 5, event_type: 'created', created_at: '2026-10-10' }],
      }],
      total: 1,
    });

    renderWorkspace();

    expect(await screen.findByText('Do the work')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Pay online/ })).toHaveAttribute('href', 'https://example.com/pay');
    expect(screen.getByRole('link', { name: /Call 555-123-4567/ })).toHaveAttribute('href', 'tel:5551234567');
    expect(screen.getByRole('link', { name: /Email billing@example.com/ })).toHaveAttribute('href', 'mailto:billing@example.com');
    expect(screen.getByRole('link', { name: /More information/ })).toHaveAttribute('href', 'https://example.com/info');
    expect(screen.queryByText('created')).not.toBeInTheDocument();
    await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    openActionEditor();
    expect(screen.getByText('A payment is due.')).toBeInTheDocument();
    expect(screen.getByText('created')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Details' }));
    fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'Changed details' } });
    fireEvent.click(screen.getByRole('button', { name: 'Discard action edits' }));
    expect(screen.getByLabelText('Details')).toHaveValue('Pay the current balance.');
    expect(screen.getByRole('button', { name: 'Save action' })).toBeDisabled();
  });

  it('deduplicates equivalent work URLs while distinguishing similarly labeled destinations', async () => {
    actionsMock.mockResolvedValue({
      actions: [{
        ...actions[0],
        recommended_cta: { id: 'pay-online', label: 'Pay Online', url: 'https://EXAMPLE.com:443' },
        extracted_data: {
          payment_url: 'https://example.com/',
          links: [
            { url: 'https://example.com', label: 'Payment' },
            { url: 'https://example.com/pay?account=1', label: 'Pay online' },
            { url: ' https://EXAMPLE.com:443/pay?account=1 ', label: 'Payment' },
            { url: 'https://example.com/pay?account=2', label: 'Pay Online' },
            { url: 'https://example.com/Pay', label: 'Pay online' },
            { url: 'http://example.com/', label: 'Pay online' },
            { url: 'https://example.com/help', label: 'Help' },
          ],
        },
      }],
      total: 1,
    });

    renderWorkspace();

    const section = (await screen.findByText('Do the work')).parentElement!;
    const links = within(section).getAllByRole('link');
    expect(links).toHaveLength(6);
    expect(links.map((link) => link.getAttribute('href'))).toEqual([
      'https://EXAMPLE.com:443',
      'https://example.com/pay?account=1',
      'https://example.com/pay?account=2',
      'https://example.com/Pay',
      'http://example.com/',
      'https://example.com/help',
    ]);
    expect(links[0]).toHaveTextContent('Pay Online https://EXAMPLE.com:443');
    expect(links[1]).toHaveTextContent('Pay online https://example.com/pay?account=1');
    expect(links[2]).toHaveTextContent('Pay Online https://example.com/pay?account=2');
    expect(links[5]).toHaveTextContent(/^Help$/);
  });

  it('keeps unsaved action edits when another tab is selected', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    openActionEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Details' }));
    fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'Unsaved details' } });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    expect(screen.getByText('Save or discard action edits before switching tabs.')).toBeInTheDocument();
    expect(screen.getByLabelText('Details')).toHaveValue('Unsaved details');
    fireEvent.click(screen.getByRole('button', { name: 'Discard action edits' }));
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    expect(screen.getByRole('tab', { name: /^Related(?:,|$)/ })).toHaveAttribute('aria-selected', 'true');
  });

  it('protects a new action draft until it is saved or cancelled', async () => {
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: 'Add action' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'New task' } });
    fireEvent.click(screen.getByRole('tab', { name: /^Related(?:,|$)/ }));
    expect(screen.getByText('Save or discard action edits before switching tabs.')).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('New task');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    expect(screen.getByLabelText('Title')).toHaveValue('');
  });

  it('captures another task on the document rather than splitting the selected action', async () => {
    createActionMock.mockResolvedValueOnce({ id: 99 });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: 'Add action' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Call the office' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));

    await waitFor(() => expect(createActionMock).toHaveBeenCalledWith(
      101, expect.objectContaining({ title: 'Call the office', action_type: 'TASK' }),
    ));
    expect(splitActionMock).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByLabelText('Title')).not.toBeInTheDocument());
  });

  it('retains a task draft if document action creation fails', async () => {
    createActionMock.mockRejectedValueOnce(new Error('Creation failed'));
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: 'Add action' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Call the office' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('Creation failed');
    expect(screen.getByLabelText('Title')).toHaveValue('Call the office');
  });

  it('retains the selected draft when filtering the queue', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    openActionEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Details' }));
    fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'Unsaved details' } });
    fireEvent.change(screen.getByRole('textbox', { name: 'Search action documents' }), {
      target: { value: 'Insurance' },
    });
    expect(await screen.findByRole('button', { name: /Insurance renewal/ })).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Utility bill' })).toBeInTheDocument();
    expect(screen.getByLabelText('Details')).toHaveValue('Unsaved details');
  });

  it('protects the selected draft from a sibling action outcome', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    openActionEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Details' }));
    fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'Unsaved details' } });
    fireEvent.click(screen.getByRole('button', { name: 'More outcomes for Sign autopay authorization' }));
    const notActionButtons = await screen.findAllByRole('button', { name: 'Not an action' });
    fireEvent.click(notActionButtons[notActionButtons.length - 1]);
    expect(screen.getByText('Save or discard action edits before choosing an outcome.')).toBeInTheDocument();
    expect(screen.getByLabelText('Details')).toHaveValue('Unsaved details');
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('refreshes current Paperless metadata without discarding an action draft', async () => {
    let finish!: (value: unknown) => void;
    documentCoreMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderWorkspace();
    await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    openActionEditor();
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Title' }));
    const title = screen.getByDisplayValue('Pay electric bill');
    fireEvent.change(title, { target: { value: 'My unsaved action' } });
    await act(async () => finish({
      document: {
        id: 101, title: 'Corrected bill', created: '2025-01-08',
        correspondent_value: { name: 'Updated supplier' }, document_type_value: { name: 'Statement' },
      },
      analysis: { status: 'stale' },
      action_versions: { '1': 3, '2': 3 },
    }));

    expect(await screen.findByRole('heading', { name: 'Corrected bill' })).toBeInTheDocument();
    expect(screen.getByText('Analysis is stale: source inputs changed.')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Re-evaluate in Inbox' })).toHaveAttribute('href', '#/inbox?document=101&tab=metadata');
    expect(screen.getByRole('button', { name: /Corrected bill/ })).toHaveTextContent('Updated supplier');
    expect(screen.getByLabelText('Created date: Jan 8, 2025')).toBeInTheDocument();
    expect(screen.getByDisplayValue('My unsaved action')).toBeInTheDocument();
    expect(documentCoreMock).toHaveBeenCalledWith(101, true);
    expect(updateActionMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));
    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('1', expect.objectContaining({
      version: 3,
      title: 'My unsaved action',
    })));
  });

  it('retains refreshed metadata in the queue after switching documents and on a failed revisit', async () => {
    const core = {
      document: {
        id: 101, title: 'Corrected bill', created: '2025-01-08',
        modified: 'rev-3', tags: [], correspondent: 7, document_type: 8,
        correspondent_value: { name: 'Updated supplier' }, document_type_value: { name: 'Statement' },
      },
      taxonomies: {
        tags: [], correspondents: [{ id: 7, name: 'Updated supplier' }],
        document_types: [{ id: 8, name: 'Statement' }], storage_paths: [], custom_fields: [],
      },
      preview_url: '/preview/101', write_enabled: true,
      analysis: { status: 'fresh' },
      action_versions: { '1': 3, '2': 3 },
    };
    documentCoreMock.mockResolvedValueOnce(core).mockResolvedValueOnce({
      document: { id: 202, title: 'Current renewal', created: null },
      analysis: { status: 'fresh' },
    }).mockRejectedValueOnce(new Error('Paperless unavailable')).mockResolvedValueOnce(core);
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Corrected bill' });
    fireEvent.click(screen.getByRole('button', { name: /Insurance renewal/ }));
    await screen.findByRole('heading', { name: 'Current renewal' });

    const bill = screen.getByRole('button', { name: /Corrected bill/ });
    expect(bill).toHaveTextContent('Updated supplier · Statement');
    expect(within(bill).getByLabelText('Created date: Jan 8, 2025')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Utility bill/ })).not.toBeInTheDocument();
    fireEvent.click(bill);
    await screen.findByText('Paperless refresh failed. Showing last available metadata.');
    expect(screen.getByRole('heading', { name: 'Corrected bill' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Corrected bill/ })).toHaveTextContent('Updated supplier · Statement');
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
    expect(await screen.findByRole('button', { name: 'Edit Title: Corrected bill' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Correspondent: Updated supplier' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Document type: Statement' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Document date: 2025-01-08' })).toBeInTheDocument();
    expect(documentCoreMock.mock.calls).toEqual([[101, true], [202, true], [101, true], [101]]);
    fireEvent.click(screen.getByRole('tab', { name: /^Actions, 2 actions/ }));
    await screen.findByRole('button', { name: 'Edit Pay electric bill' });
    openActionEditor();
    fireEvent.click(screen.getByRole('button', { name: 'Edit Title' }));
    fireEvent.change(screen.getByDisplayValue('Pay electric bill'), { target: { value: 'Updated action' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));
    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('1', expect.objectContaining({
      version: 3, title: 'Updated action',
    })));
  });

  it('retains refreshed TODO titles and cleared dates after selecting another item', async () => {
    todoDocumentsMock.mockResolvedValue({ documents: [
      { id: 404, title: 'Old letter', created: '2026-10-10' },
    ] });
    documentCoreMock.mockImplementation((documentId: number) => Promise.resolve({
      document: documentId === 404
        ? { id: 404, title: 'Corrected letter', created: null }
        : { id: 101, title: 'Utility bill', created: '2026-10-10' },
      analysis: { status: 'fresh' },
    }));
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Old letter/ }));
    await screen.findByRole('heading', { name: 'Corrected letter' });
    fireEvent.click(screen.getByRole('button', { name: /Utility bill/ }));
    await screen.findByRole('heading', { name: 'Utility bill' });
    const letter = screen.getByRole('button', { name: /Corrected letter/ });
    expect(within(letter).getByLabelText('Created date: Not set')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Old letter/ })).not.toBeInTheDocument();
    expect(createActionMock).not.toHaveBeenCalled();
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('searches refreshed titles for actions and TODO documents', async () => {
    todoDocumentsMock.mockResolvedValue({ documents: [{ id: 404, title: 'Old letter', created: null }] });
    documentCoreMock.mockImplementation((documentId: number) => Promise.resolve({
      document: { id: documentId, title: documentId === 404 ? 'Corrected letter' : 'Corrected bill', created: null },
      analysis: { status: 'fresh' },
    }));
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Corrected bill' });
    fireEvent.click(screen.getByRole('button', { name: /Old letter/ }));
    await screen.findByRole('heading', { name: 'Corrected letter' });
    fireEvent.change(screen.getByLabelText('Search action documents'), { target: { value: 'Corrected' } });
    expect(screen.getByRole('button', { name: /Corrected bill/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Corrected letter/ })).toBeInTheDocument();
  });

  it('keeps the header and PDF preview title current during a failed revisit', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(
      '%PDF', { headers: { 'content-type': 'application/pdf' } },
    ));
    documentCoreMock.mockResolvedValueOnce({
      document: { id: 101, title: 'Corrected bill', created: null },
      analysis: { status: 'fresh' },
    }).mockResolvedValueOnce({
      document: { id: 202, title: 'Current renewal', created: null },
      analysis: { status: 'fresh' },
    }).mockRejectedValueOnce(new Error('Paperless unavailable'));
    try {
      renderWorkspace();
      await screen.findByRole('heading', { name: 'Corrected bill' });
      expect(await screen.findByTitle('Preview of Corrected bill')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: /Insurance renewal/ }));
      await screen.findByRole('heading', { name: 'Current renewal' });
      fireEvent.click(screen.getByRole('button', { name: /Corrected bill/ }));
      await screen.findByText('Paperless refresh failed. Showing last available metadata.');
      expect(screen.getByRole('heading', { name: 'Corrected bill' })).toBeInTheDocument();
      expect(await screen.findByTitle('Preview of Corrected bill')).toBeInTheDocument();
      expect(screen.queryByTitle('Preview of Utility bill')).not.toBeInTheDocument();
    } finally {
      fetchMock.mockRestore();
    }
  });

  it('clears removed metadata everywhere after a refresh', async () => {
    documentCoreMock.mockResolvedValue({
      document: {
        id: 101, title: null, created: '2027-01-08', modified: 'rev-2', tags: [],
        correspondent: null, document_type: null, correspondent_value: null, document_type_value: null,
      },
      taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
      preview_url: '/preview/101', write_enabled: true,
      analysis: { status: 'fresh' },
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Document #101' });
    const card = screen.getByRole('button', { name: /Document #101/ });
    expect(card).toHaveTextContent('Correspondent not set · Type not set');
    expect(card).not.toHaveTextContent('City Utilities');
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
    expect(await screen.findByRole('button', { name: 'Edit Title: Not set' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Correspondent: Not set' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Document type: Not set' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Edit Document date: 2027-01-08' })).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('');
    expect(screen.getByLabelText('Correspondent')).toHaveValue('');
    expect(screen.getByLabelText('Document type')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Search action documents'), { target: { value: 'Utility bill' } });
    expect(screen.queryByRole('button', { name: /Document #101/ })).not.toBeInTheDocument();
  });

  it('uses refreshed titles for linked receipt evidence on another action', async () => {
    actionsMock.mockResolvedValue({ actions: [
      actions[0], actions[1],
      { ...actions[2], action_type: 'PAY', amount: 50, linked_documents: [
        { document_id: 101, role: 'receipt', title: 'Utility bill' },
      ] },
    ], total: 3 });
    documentCoreMock.mockResolvedValueOnce({
      document: { id: 101, title: 'Corrected bill', created: null },
      analysis: { status: 'fresh' },
    });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Corrected bill' });
    fireEvent.click(screen.getByRole('button', { name: /Insurance renewal/ }));
    expect(await screen.findByRole('button', { name: 'View Corrected bill' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'View Utility bill' })).not.toBeInTheDocument();
  });

  it('retains cached metadata on failure and lets the user retry', async () => {
    documentCoreMock.mockRejectedValueOnce(new Error('Paperless unavailable'))
      .mockResolvedValueOnce({
        document: { id: 101, title: 'Updated after retry', created: null },
        analysis: { status: 'fresh' },
      });
    renderWorkspace();
    expect(await screen.findByText('Paperless refresh failed. Showing last available metadata.')).toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Utility bill' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh metadata' }));
    expect(await screen.findByRole('heading', { name: 'Updated after retry' })).toBeInTheDocument();
  });

  it('ignores a late refresh after selecting another document', async () => {
    let finish!: (value: unknown) => void;
    documentCoreMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({
        document: { id: 202, title: 'Current renewal', created: null },
        analysis: { status: 'fresh' },
      });
    renderWorkspace();
    fireEvent.click(await screen.findByRole('button', { name: /Insurance renewal/ }));
    expect(await screen.findByRole('heading', { name: 'Current renewal' })).toBeInTheDocument();
    await act(async () => finish({
      document: { id: 101, title: 'Outdated response', created: null },
      analysis: { status: 'stale' },
    }));
    expect(screen.getByRole('heading', { name: 'Current renewal' })).toBeInTheDocument();
    expect(screen.queryByText('Outdated response')).not.toBeInTheDocument();
  });

  it('moves to the next document without changing action lifecycle', async () => {
    renderWorkspace();

    expect(await screen.findByRole('heading', { name: 'Utility bill' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next doc' }));

    expect(await screen.findByRole('heading', { name: 'Insurance renewal' })).toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();
    expect(feedbackMock).not.toHaveBeenCalled();
  });

  it.each([
    ['Done', 'completed'],
    ["Won't do", 'dismissed'],
  ])('selects the following document after %s removes the current one', async (outcome, status) => {
    const queue = [
      { ...actions[2], id: 11, document_id: 111, document_title: 'First document', due_date: dateOffset(1) },
      { ...actions[2], id: 12, document_id: 112, document_title: 'Middle document', due_date: dateOffset(2) },
      { ...actions[2], id: 13, document_id: 113, document_title: 'Next document', due_date: dateOffset(3) },
    ];
    actionsMock.mockImplementation(async () => ({ actions: queue.map((action) => ({ ...action })), total: queue.length }));
    updateActionMock.mockImplementation(async (_id: string, payload: { status: string }) => {
      queue[1].status = payload.status;
    });
    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: /Middle document/ }));
    fireEvent.click(screen.getByRole('button', { name: outcome }));

    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('12', expect.objectContaining({ status })));
    expect(await screen.findByRole('heading', { name: 'Next document' })).toBeInTheDocument();
  });

  it('selects the preceding document when the last matching document is completed', async () => {
    const queue = [
      { ...actions[2], id: 11, document_id: 111, document_title: 'First document', due_date: dateOffset(1) },
      { ...actions[2], id: 12, document_id: 112, document_title: 'Previous document', due_date: dateOffset(2) },
      { ...actions[2], id: 13, document_id: 113, document_title: 'Last document', due_date: dateOffset(3) },
    ];
    actionsMock.mockImplementation(async () => ({ actions: queue.map((action) => ({ ...action })), total: queue.length }));
    updateActionMock.mockImplementation(async () => { queue[2].status = 'completed'; });
    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: /Last document/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    expect(await screen.findByRole('heading', { name: 'Previous document' })).toBeInTheDocument();
  });

  it('keeps the document selected when another action still matches', async () => {
    const queue = actions.map((action) => ({ ...action }));
    actionsMock.mockImplementation(async () => ({ actions: queue.map((action) => ({ ...action })), total: queue.length }));
    updateActionMock.mockImplementation(async () => { queue[0].status = 'completed'; });
    renderWorkspace();

    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));

    await screen.findByRole('button', { name: 'Move back to Pending' });
    expect(screen.getByRole('button', { name: /Utility bill/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByRole('heading', { name: 'Utility bill' })).toBeInTheDocument();
  });

  it('flags OCR concerns on the action document tab', async () => {
    ocrDocumentDetailMock.mockResolvedValue({
      document_id: 101, review_status: 'FAILED', reasons: [],
    });
    renderWorkspace();
    expect(await screen.findByRole('tab', { name: 'OCR, needs review' })).toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('uses the shared authoritative OCR summary without changing action lifecycle', async () => {
    renderWorkspace();

    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: 'OCR' }));

    expect(await screen.findByRole('heading', { name: 'OCR assessment' })).toBeInTheDocument();
    expect(screen.getByText('Good')).toBeInTheDocument();
    expect(screen.getByText('Overlay / readability')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Extracted document text')).toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();
    expect(feedbackMock).not.toHaveBeenCalled();
  });

  it('opens OCR focus mode in the selected action context and returns without lifecycle changes', async () => {
    renderWorkspace();

    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('tab', { name: 'OCR' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Inspect OCR' }));

    expect(screen.getByLabelText('OCR focus inspector')).toHaveTextContent('Focus document 101');
    expect(screen.getByRole('button', { name: 'Expand action documents' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Return to review' }));

    expect(await screen.findByRole('heading', { name: 'OCR assessment' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'OCR' })).toHaveAttribute('aria-selected', 'true');
    expect(updateActionMock).not.toHaveBeenCalled();
    expect(feedbackMock).not.toHaveBeenCalled();
  });

  it('confirms classifier feedback before marking an item Not an action', async () => {
    renderWorkspace();

    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Not an action' }));

    const dialog = screen.getByRole('dialog', { name: 'Mark as Not an action?' });
    expect(within(dialog).getByText(/incorrectly identified work/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save feedback' }));

    await waitFor(() => expect(feedbackMock).toHaveBeenCalledWith('1', {
      feedback_type: 'not_an_action',
    }));
  });

  it('offers a confirmed bulk completion path for multi-action documents', async () => {
    renderWorkspace();

    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('button', { name: 'More completion options' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Mark all pending actions done…' }));

    const dialog = screen.getByRole('dialog', { name: 'Mark every pending action done?' });
    expect(within(dialog).getByText('Pay electric bill')).toBeInTheDocument();
    expect(within(dialog).getByText('Sign autopay authorization')).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Mark all done' }));

    await waitFor(() => expect(bulkMock).toHaveBeenCalledWith({
      action: 'complete',
      action_ids: [1, 2],
    }));
  });

  it('shows consistent review actions for a single posted payment match', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    renderWorkspace();

    expect(await screen.findByText('Ready to check')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Find transactions' }));

    expect(await screen.findByText('Posted payment found')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Review 1 transaction'));
    expect(screen.getByText('Household checking')).toBeInTheDocument();
    expect(screen.getByText('•••• 1234')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not a match' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Confirm match' })).toBeInTheDocument();
    expect(screen.getByText('Recording a match leaves the action open.')).toBeInTheDocument();
    expect(updateActionMock).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Confirm match' }));
    expect(screen.queryByRole('dialog', { name: 'Confirm this transaction?' })).not.toBeInTheDocument();

    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'confirm',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:confirm:1:v1:2:3:evidence-1',
      evidence_id: 'evidence-1',
    }));
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('lets the user reject a single posted payment match', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: 'Find transactions' }));
    fireEvent.click(await screen.findByText('Review 1 transaction'));
    fireEvent.click(await screen.findByRole('button', { name: 'Not a match' }));

    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'reject',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:reject:1:v1:2:3:evidence-1',
      evidence_id: 'evidence-1',
    }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'undo_reject',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:undo_reject:1:v1:2:3:all',
      rejection_key: 'owl-review-payment:reject:1:v1:2:3:evidence-1',
    }));
  });

  it('dismisses and restores all suggestions when there is only one', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: 'Find transactions' }));
    fireEvent.click(await screen.findByText('Review 1 transaction'));
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }));

    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'reject_all',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:reject_all:1:v1:2:3:all',
    }));
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'undo_reject',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:undo_reject:1:v1:2:3:all',
      rejection_key: 'owl-review-payment:reject_all:1:v1:2:3:all',
    }));
  });

  it('offers a confirmation action for each ranked posted transaction', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    checkPaymentMock.mockResolvedValue({
      payment: {
        state: 'posted_match',
        revision: 'v1:2:3',
        message: 'A posted payment candidate requires confirmation.',
        candidates: [
          {
            id: 'evidence-deposit',
            rank: 1,
            payee: 'Project Client',
            amount: 5000,
            currency: 'USD',
            transaction_date: '2026-09-04',
            status: 'posted',
            account_display_name: 'Business checking',
            account_last_four: '2468',
            confidence: 'high',
            score: 94,
            match_reasons: ['amount_exact', 'date_strong'],
          },
          {
            id: 'evidence-final',
            rank: 2,
            payee: 'Project Client',
            amount: 5000,
            currency: 'USD',
            transaction_date: '2026-08-03',
            status: 'posted',
            account_display_name: 'Business checking',
            account_last_four: '2468',
            confidence: 'low',
            score: 60,
            match_reasons: ['amount_exact', 'date_partial'],
          },
        ],
      },
    });
    renderWorkspace();

    fireEvent.click(await screen.findByRole('button', { name: 'Find transactions' }));

    expect(await screen.findAllByRole('button', { name: 'Confirm match' })).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Dismiss all' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Confirm payment and complete' })).not.toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Confirm match' })[1]);

    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'confirm',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:confirm:1:v1:2:3:evidence-final',
      evidence_id: 'evidence-final',
    }));
  });

  it('shows candidate review failures inline and allows retry', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({
      payment_check: {
        state: 'posted_match',
        revision: 'v1:2:3',
        message: 'A posted payment candidate requires confirmation.',
        candidates: [
          {
            id: 'evidence-1',
            rank: 1,
            payee: 'Project Client',
            amount: 5000,
            currency: 'USD',
            transaction_date: '2026-09-04',
            status: 'posted',
            confidence: 'high',
            score: 94,
          },
          {
            id: 'evidence-2',
            rank: 2,
            payee: 'Project Client',
            amount: 5000,
            currency: 'USD',
            transaction_date: '2026-08-03',
            status: 'posted',
            confidence: 'medium',
            score: 82,
          },
        ],
      },
    });
    reviewPaymentCandidateMock.mockRejectedValueOnce(
      new Error('Payment reconciliation request was rejected.'),
    );
    renderWorkspace();

    fireEvent.click(await screen.findByText('Review 2 transactions'));
    fireEvent.click((await screen.findAllByRole('button', { name: 'Confirm match' }))[0]);

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Payment reconciliation request was rejected.',
    );
    expect(screen.getAllByRole('button', { name: 'Confirm match' })[0]).toBeEnabled();
  });

  it('refreshes a stale payment check and retries once with the new revision', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock
      .mockResolvedValueOnce({ payment_check: { state: 'unchecked', revision: 'v1:2:1', candidates: [] } })
      .mockResolvedValueOnce({ payment_check: { state: 'unchecked', revision: 'v1:2:2', candidates: [] } });
    checkPaymentMock.mockRejectedValueOnce(new ApiError('stale', 409, {
      error: { code: 'payment_check_revision_conflict' },
    }));
    renderWorkspace();

    expect(await screen.findByText('Ready to check')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Find transactions' }));
    await waitFor(() => expect(checkPaymentMock).toHaveBeenLastCalledWith('1', {
      revision: 'v1:2:2',
      idempotency_key: 'owl-check-payment:1:v1:2:2',
    }));
    expect(checkPaymentMock).toHaveBeenCalledTimes(2);
    expect(await screen.findByText('Posted payment found')).toBeInTheDocument();
  });

  it('does not retry a stale payment check when a check is already running', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock
      .mockResolvedValueOnce({ payment_check: { state: 'unchecked', revision: 'v1:2:1', candidates: [] } })
      .mockResolvedValueOnce({ payment_check: { state: 'checking', revision: 'v1:2:2', candidates: [] } });
    checkPaymentMock.mockRejectedValueOnce(new ApiError('stale', 409, {
      error: { code: 'payment_check_revision_conflict' },
    }));
    renderWorkspace();

    expect(await screen.findByText('Ready to check')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Find transactions' }));
    expect(await screen.findByText('Checking accounts')).toBeInTheDocument();
    expect(checkPaymentMock).toHaveBeenCalledTimes(1);
  });

  it('stops retrying if the payment check conflicts again', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock
      .mockResolvedValueOnce({ payment_check: { state: 'unchecked', revision: 'v1:2:1', candidates: [] } })
      .mockResolvedValueOnce({ payment_check: { state: 'unchecked', revision: 'v1:2:2', candidates: [] } })
      .mockResolvedValueOnce({ payment_check: { state: 'unchecked', revision: 'v1:2:3', candidates: [] } });
    checkPaymentMock.mockRejectedValue(new ApiError('stale', 409, {
      error: { code: 'payment_check_revision_conflict' },
    }));
    renderWorkspace();

    expect(await screen.findByText('Ready to check')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Find transactions' }));
    expect(await screen.findByText('Payment details changed. Review the refreshed results and try again.')).toBeInTheDocument();
    expect(checkPaymentMock).toHaveBeenCalledTimes(2);
  });

  it('reports a failed refresh without retrying a stale payment check', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock
      .mockResolvedValueOnce({ payment_check: { state: 'unchecked', revision: 'v1:2:1', candidates: [] } })
      .mockRejectedValueOnce(new Error('Network unavailable'));
    checkPaymentMock.mockRejectedValueOnce(new ApiError('stale', 409, {
      error: { code: 'payment_check_revision_conflict' },
    }));
    renderWorkspace();

    expect(await screen.findByText('Ready to check')).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Find transactions' }));
    expect(await screen.findByText('Payment details changed, but could not be refreshed. Retry the payment check.')).toBeInTheDocument();
    expect(checkPaymentMock).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Retry search' })).toBeEnabled();
  });

  it('requires review of refreshed candidates after a stale match', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValueOnce({
      payment_check: {
        state: 'posted_match', revision: 'v1:2:3', candidates: [
          { id: 'old', payee: 'Old candidate', amount: 82.45, status: 'posted' },
        ],
      },
    }).mockResolvedValueOnce({
      payment_check: {
        state: 'posted_match', revision: 'v1:2:4', candidates: [
          { id: 'new', payee: 'New candidate', amount: 82.45, status: 'posted' },
        ],
      },
    });
    reviewPaymentCandidateMock.mockRejectedValueOnce(new ApiError('stale', 409, {
      error: { code: 'payment_reconciliation_revision_conflict' },
    }));
    renderWorkspace();

    fireEvent.click(await screen.findByText('Review 1 transaction'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm match' }));

    expect(await screen.findByText('Payment details changed. Review the refreshed results and try again.')).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(reviewPaymentCandidateMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Old candidate')).not.toBeInTheDocument();
    expect(await screen.findByText('New candidate')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm match' }));
    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenLastCalledWith('1', expect.objectContaining({
      revision: 'v1:2:4',
      evidence_id: 'new',
    })));
  });

  it('disables stale candidates when refreshing after a conflict fails', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValueOnce({
      payment_check: { state: 'posted_match', revision: 'v1:2:3', candidates: [
        { id: 'old', payee: 'Old candidate', amount: 82.45, status: 'posted' },
      ] },
    }).mockRejectedValueOnce(new Error('Network unavailable'));
    reviewPaymentCandidateMock.mockRejectedValueOnce(new ApiError('stale', 409, {
      error: { code: 'payment_check_revision_conflict' },
    }));
    renderWorkspace();

    fireEvent.click(await screen.findByText('Review 1 transaction'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm match' }));
    expect(await screen.findByText('Payment details changed, but could not be refreshed. Retry the payment check.')).toBeInTheDocument();
    expect(screen.queryByText('Old candidate')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry search' })).toBeEnabled();
  });

  it('explains the full ranked result set when no candidate meets the threshold', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({
      payment_check: {
        state: 'no_match',
        checked_at: '2026-10-18T12:01:00Z',
        stale_after: '2026-10-25T12:00:00Z',
        source: 'tyrion_bill_match',
        revision: 'v1:2:3',
        message: 'No matching transaction was found.',
        search_context: {
          window_start: '2026-10-11',
          window_end: '2026-10-18',
          amount_tolerance: 1.65,
          date_tolerance_days: 7,
          eligible_account_count: 3,
          candidate_pool_size: 18,
        },
        candidates: [
          {
            id: 'evidence-near-1',
            rank: 1,
            payee: 'Utility Payment Processor',
            amount: 82.45,
            currency: 'USD',
            transaction_date: '2026-10-18',
            status: 'posted',
            account_display_name: 'Household checking',
            confidence: 'low',
            score: 60,
            match_reasons: ['amount_exact', 'date_none', 'payee_none', 'account_notprovided'],
          },
          {
            id: 'evidence-near-2',
            rank: 2,
            payee: 'City Services',
            amount: 80.95,
            currency: 'USD',
            transaction_date: '2026-10-16',
            status: 'posted',
            account_display_name: 'Rewards card',
            account_last_four: '9876',
            confidence: 'low',
            score: 54,
            match_reasons: ['amount_partial', 'date_strong', 'payee_partial', 'account_notprovided'],
          },
        ],
      },
    });

    renderWorkspace();

    fireEvent.click(await screen.findByText('Review 2 transactions'));
    fireEvent.click(screen.getByRole('button', { name: 'Search details' }));
    expect(screen.getByText('3', { selector: '.payment-search-context dd' })).toBeInTheDocument();
    expect(screen.getByText('18', { selector: '.payment-search-context dd' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Search details' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByText('Utility Payment Processor')).toBeInTheDocument();
    expect(screen.getByText('City Services')).toBeInTheDocument();
    expect(screen.getByText('Amount: exact')).toBeInTheDocument();
    expect(screen.getByText('Vendor: no match')).toBeInTheDocument();
    expect(screen.getByText('Date: strong')).toBeInTheDocument();
    expect(screen.getAllByText('Account: not used')).toHaveLength(2);
    expect(screen.getByRole('button', { name: 'Search details' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByLabelText(/Match reasons for Utility Payment Processor/).closest('details')).not.toHaveAttribute('open');
    expect(screen.getAllByRole('button', { name: 'Not a match' })).toHaveLength(2);
    expect(screen.getAllByRole('button', { name: 'Confirm match' })).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Dismiss all' })).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('button', { name: 'Not a match' })[0]);

    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'reject',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:reject:1:v1:2:3:evidence-near-1',
      evidence_id: 'evidence-near-1',
    }));
  });

  it('lets the user select, discard, or reject all ambiguous candidates', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({
      payment_check: {
        state: 'multiple_matches',
        revision: 'v1:2:3',
        message: 'Multiple plausible payment candidates require review.',
        candidates: [
          {
            id: 'evidence-1',
            rank: 1,
            payee: 'City Utilities',
            amount: 82.45,
            currency: 'USD',
            transaction_date: '2026-10-18',
            status: 'posted',
            account_display_name: 'Household checking',
            confidence: 'high',
            score: 92,
            match_reasons: ['amount_exact', 'date_strong'],
          },
          {
            id: 'evidence-2',
            rank: 2,
            payee: 'City Services',
            amount: 82.45,
            currency: 'USD',
            transaction_date: '2026-10-17',
            status: 'pending',
            account_display_name: 'Rewards card',
            confidence: 'medium',
            score: 87,
            match_reasons: ['amount_exact', 'date_partial'],
          },
        ],
      },
    });
    reviewPaymentCandidateMock.mockResolvedValueOnce({
      payment_check: {
        state: 'confirmed',
        revision: 'v1:3:4',
        message: 'Payment was confirmed and the obligation was completed.',
        candidates: [],
      },
    });

    renderWorkspace();

    fireEvent.click(await screen.findByText('Review 2 transactions'));
    fireEvent.click(screen.getByRole('button', { name: 'Confirm match' }));

    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'confirm',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:confirm:1:v1:2:3:evidence-1',
      evidence_id: 'evidence-1',
    }));
  });

  it('dismisses all ambiguous candidates without a dialog', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({
      payment_check: {
        state: 'multiple_matches',
        revision: 'v1:2:3',
        message: 'Multiple plausible payment candidates require review.',
        candidates: [{
          id: 'evidence-1',
          rank: 1,
          payee: 'City Utilities',
          amount: 82.45,
          currency: 'USD',
          transaction_date: '2026-10-18',
          status: 'posted',
          confidence: 'high',
          score: 92,
          match_reasons: ['amount_exact'],
        }, {
          id: 'evidence-2',
          payee: 'City Services',
          amount: 82.45,
          currency: 'USD',
          status: 'posted',
        }],
      },
    });

    renderWorkspace();

    fireEvent.click(await screen.findByText('Review 2 transactions'));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss all' }));

    await waitFor(() => expect(reviewPaymentCandidateMock).toHaveBeenCalledWith('1', {
      action: 'reject_all',
      revision: 'v1:2:3',
      idempotency_key: 'owl-review-payment:reject_all:1:v1:2:3:all',
    }));
  });

  it('animates a restored in-progress payment check', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({
      payment_check: {
        state: 'checking',
        checked_at: '2026-10-18T16:14:08.398188',
        stale_after: null,
        source: 'tyrion_bill_match',
        revision: 'v1:2:2',
        message: 'Checking all financial accounts except any configured exclusions.',
        candidates: [],
      },
    });
    renderWorkspace();

    const button = await screen.findByRole('button', { name: 'Searching…' });
    expect(button).toBeDisabled();
    expect(button.querySelector('svg')).toHaveClass('spin');
    expect(screen.getByText('Checking all financial accounts except any configured exclusions.')).toBeInTheDocument();
  });

  it('allows another check after stale recovery', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    paymentCheckMock.mockResolvedValue({
      payment_check: {
        state: 'source_unavailable',
        checked_at: '2026-10-18T16:14:53.398188',
        stale_after: null,
        source: 'tyrion_bill_match',
        revision: 'v1:2:2',
        message: 'The payment source could not complete the check.',
        candidates: [{
          id: 'failure-audit-evidence',
          payee: 'Example Vendor',
          amount: 2598.22,
          currency: 'USD',
          transaction_date: null,
          status: null,
          account_display_name: null,
          account_last_four: null,
          confidence: null,
          score: null,
          rank: 1,
          score_gap_basis_points: null,
          match_reasons: ['tyrion_transport_unavailable'],
          receipt_association: null,
        }],
      },
    });
    renderWorkspace();

    expect(await screen.findByText('Payment source unavailable')).toBeInTheDocument();
    expect(screen.getByText(`Last checked ${new Date('2026-10-18T16:14:53.398188Z').toLocaleString()}`)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry search' })).toBeEnabled();
    expect(screen.queryByText('Matched transaction')).not.toBeInTheDocument();
    expect(screen.queryByText('Example Vendor')).not.toBeInTheDocument();
  });

  it('reloads missing payment status instead of rendering a dead check button', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    let resolveReload: ((value: unknown) => void) | undefined;
    paymentCheckMock
      .mockRejectedValueOnce(new Error('Payment status could not be loaded.'))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveReload = resolve;
      }));
    renderWorkspace();

    expect(await screen.findByText('Payment status unavailable')).toBeInTheDocument();
    expect(screen.getByText('Payment status could not be loaded.')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Retry search' }));

    const checkingButton = await screen.findByRole('button', { name: 'Searching…' });
    expect(checkingButton).toBeDisabled();
    expect(checkingButton.querySelector('svg')).toHaveClass('spin');

    await act(async () => {
      resolveReload?.({
        payment_check: {
          state: 'source_unavailable',
          checked_at: '2026-10-18T16:14:53.398188',
          stale_after: null,
          source: 'tyrion_bill_match',
          revision: 'v1:2:2',
          message: 'The payment source could not complete the check.',
          candidates: [],
        },
      });
    });

    await waitFor(() => expect(checkPaymentMock).toHaveBeenCalledWith('1', {
      revision: 'v1:2:2',
      idempotency_key: 'owl-check-payment:1:v1:2:2',
    }));
    expect(await screen.findByText('Posted payment found')).toBeInTheDocument();
  });

  it('ignores a late payment status response after switching documents', async () => {
    actionsMock.mockResolvedValue({
      actions: actions.map((action) => (
        action.id === 1 ? { ...action, obligation_id: 'obligation-1' } : { ...action }
      )),
      total: actions.length,
    });
    let resolvePaymentStatus: ((value: unknown) => void) | undefined;
    paymentCheckMock.mockImplementationOnce(() => new Promise((resolve) => {
      resolvePaymentStatus = resolve;
    }));
    renderWorkspace();

    await screen.findByRole('heading', { name: 'Utility bill' });
    fireEvent.click(screen.getByRole('button', { name: 'Next doc' }));
    expect(await screen.findByRole('heading', { name: 'Insurance renewal' })).toBeInTheDocument();

    await act(async () => {
      resolvePaymentStatus?.({
        payment_check: {
          state: 'checking',
          checked_at: '2026-10-18T16:14:08.398188',
          stale_after: null,
          source: 'tyrion_bill_match',
          revision: 'v1:2:2',
          message: 'Checking all financial accounts except any configured exclusions.',
          candidates: [],
        },
      });
    });

    expect(screen.queryByRole('region', { name: 'Payment check' })).not.toBeInTheDocument();
  });
});
