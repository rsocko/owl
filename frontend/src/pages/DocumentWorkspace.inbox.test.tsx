import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentDetailsEditor from '../components/document-workspace/DocumentDetailsEditor';
import { ApiError, endpoints } from '../lib/api';

let DocumentWorkspace: typeof import('./DocumentWorkspace').default;

const readBlobText = (blob: Blob) => new Promise<string>((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = reject;
  reader.readAsText(blob);
});
const namingPreviewMock = vi.hoisted(() => vi.fn());
vi.mock('../lib/namingRules', () => ({ namingRules: { preview: namingPreviewMock } }));

vi.mock('../lib/relationshipOperations', () => {
  const empty: unknown[] = [];
  return {
    relationshipOperations: { subscribe: () => () => {}, snapshot: () => empty },
    trackRelationshipOperation: async (_context: unknown, request: () => Promise<unknown>) => request(),
  };
});

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(
    new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }),
  )));
});

vi.mock('../components/OcrFocusInspector', () => ({
  default: ({ documentId, onReturn }: { documentId: number; onReturn?: () => void }) => (
    <section aria-label="OCR focus inspector">
      Focus document {documentId}
      <button type="button" onClick={onReturn}>Return to review</button>
    </section>
  ),
}));

const {
  documentsMock,
  documentCoreMock,
  documentSuggestionsMock,
  documentActionsMock,
  documentOcrMock,
  ocrDocumentDetailMock,
  ocrCandidatesMock,
  ocrIndicatorsMock,
  triageResolveMock,
  documentRelationshipsMock,
  relationshipCandidatesMock,
  relationshipDismissalsMock,
  seriesContextMock,
  seriesSuggestionsMock,
  confirmSeriesSuggestionMock,
  recentSeriesDocumentsMock,
  seriesPeriodsMock,
  periodRecognitionMock,
  confirmPeriodMock,
  addSeriesMembersMock,
  previewTitleReviewMock,
  dismissRelationshipMock,
  restoreRelationshipMock,
  createRelationshipMock,
  createPaymentEvidenceMock,
  paymentLinksMock,
  removeRelationshipMock,
  saveDocumentMock,
  refreshMock,
  createTaxonomyMock,
  createActionMock,
  deleteActionMock,
  updateActionMock,
  paymentReviewSummaryMock,
  paymentCheckMock,
  quickTriageMock,
  saveQuickTriageMock,
} = vi.hoisted(() => ({
  documentsMock: vi.fn(),
  documentCoreMock: vi.fn(),
  documentSuggestionsMock: vi.fn(),
  documentActionsMock: vi.fn(),
  documentOcrMock: vi.fn(),
  ocrDocumentDetailMock: vi.fn(),
  ocrCandidatesMock: vi.fn(),
  ocrIndicatorsMock: vi.fn(),
  triageResolveMock: vi.fn(),
  documentRelationshipsMock: vi.fn(),
  relationshipCandidatesMock: vi.fn(),
  relationshipDismissalsMock: vi.fn(),
  seriesContextMock: vi.fn(),
  seriesSuggestionsMock: vi.fn(),
  confirmSeriesSuggestionMock: vi.fn(),
  recentSeriesDocumentsMock: vi.fn(),
  seriesPeriodsMock: vi.fn().mockResolvedValue([]),
  periodRecognitionMock: vi.fn().mockResolvedValue({ conflicts: [], unverified: [] }),
  confirmPeriodMock: vi.fn(),
  addSeriesMembersMock: vi.fn(),
  previewTitleReviewMock: vi.fn(),
  dismissRelationshipMock: vi.fn(),
  restoreRelationshipMock: vi.fn(),
  createRelationshipMock: vi.fn(),
  createPaymentEvidenceMock: vi.fn(),
  paymentLinksMock: vi.fn(),
  removeRelationshipMock: vi.fn(),
  saveDocumentMock: vi.fn(),
  refreshMock: vi.fn(),
  createTaxonomyMock: vi.fn(),
  createActionMock: vi.fn(),
  deleteActionMock: vi.fn(),
  updateActionMock: vi.fn(),
  paymentReviewSummaryMock: vi.fn(),
  paymentCheckMock: vi.fn(),
  quickTriageMock: vi.fn(),
  saveQuickTriageMock: vi.fn(),
}));

vi.mock('../lib/api', async (importOriginal) => ({
  ApiError: (await importOriginal<typeof import('../lib/api')>()).ApiError,
  api: { get: vi.fn().mockResolvedValue({ events: [], completion_notes: [] }), post: vi.fn() },
  endpoints: {
    documentViews: { fieldSettings: vi.fn().mockResolvedValue({
      detail_default: [], detail_default_configured: false, detail_document_types: [],
    }) },
    documentSources: { seriesContext: seriesContextMock, seriesSuggestions: seriesSuggestionsMock, confirmSeriesSuggestion: confirmSeriesSuggestionMock, recentSeriesDocuments: recentSeriesDocumentsMock, addSeriesMembers: addSeriesMembersMock, previewTitleReview: previewTitleReviewMock, dismissSeriesSuggestion: vi.fn(), seriesAssignments: vi.fn().mockResolvedValue([{ document_id: 1, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [], dismissed_period_suggestions: [] }]) },
    coverage: { seriesPeriods: seriesPeriodsMock, recognitionWithDocumentDate: periodRecognitionMock, confirmPeriod: confirmPeriodMock },
    intake: {
      quickTriage: quickTriageMock,
      saveQuickTriage: saveQuickTriageMock,
      quickTriageReviews: vi.fn().mockResolvedValue([]),
      reviewQuickTriageDecision: vi.fn(),
      documents: documentsMock,
      documentCore: documentCoreMock,
      documentSuggestions: documentSuggestionsMock,
      changeSuggestionDismissals: vi.fn().mockResolvedValue({ dismissed_suggestions: [], added_suggestions: [] }),
      savedCheckExtraction: vi.fn().mockResolvedValue({ result: null, stale: false }),
      documentActions: documentActionsMock,
      documentOcr: documentOcrMock,
      documentRelationships: documentRelationshipsMock,
      relationshipCandidates: relationshipCandidatesMock,
      relationshipSearchOptions: vi.fn().mockResolvedValue({ correspondents: [], document_types: [], series: [] }),
      relationshipDismissals: relationshipDismissalsMock,
      duplicateSuggestions: vi.fn().mockResolvedValue({ matches: null, fetched_at: null, stale: false, limited: false, last_check_failed: false }),
      dismissRelationship: dismissRelationshipMock,
      restoreRelationship: restoreRelationshipMock,
      saveDocument: saveDocumentMock,
      refresh: refreshMock,
      createTaxonomy: createTaxonomyMock,
      createAction: createActionMock,
      deleteAction: deleteActionMock,
    },
    ocrQuality: {
      indicators: ocrIndicatorsMock,
      documentDetail: ocrDocumentDetailMock,
      candidates: {
        list: ocrCandidatesMock,
      },
    },
    triage: { resolve: triageResolveMock },
    actionQueue: {
      updateAction: updateActionMock,
      documentPaymentCheck: vi.fn().mockResolvedValue({
        document_payment_check: { state: 'not_checked', revision: 0, candidates: [], confirmed_evidence: [] },
      }),
      paymentReviewSummary: paymentReviewSummaryMock,
      paymentCheck: paymentCheckMock,
      refreshPaymentTag: vi.fn().mockResolvedValue({
        payment_tag: { state: 'fresh', suggested: false, dismissed: false, checked_at: null },
      }),
    },
    relationships: {
      create: createRelationshipMock,
      createPaymentEvidence: createPaymentEvidenceMock,
      paymentLinks: paymentLinksMock,
      remove: removeRelationshipMock,
    },
    documents: {
      metadata: (id: number) => Promise.resolve({ paperless_url: `https://paperless.test/documents/${id}/details` }),
      previewUrl: (id: number) => `/api/statements/documents/${id}/preview`,
      thumbnailUrl: (id: number) => `/api/statements/documents/${id}/thumb`,
      downloadUrl: (id: number) => `/api/documents/${id}/download`,
      monarchDelivery: {
        status: vi.fn().mockResolvedValue(null),
        send: vi.fn(),
        retry: vi.fn(),
        reconcile: vi.fn(),
      },
    },
  },
}));

function core(id: number) {
  return {
    document: {
      id,
      title: `Document ${id}`,
      created: '2026-10-14',
      modified: `revision-${id}`,
      correspondent: 1,
      document_type: 1,
      storage_path: 1,
      tags: [1],
      review_fields: [],
    },
    taxonomies: {
      tags: [{ id: 1, name: 'Inbox' }],
      correspondents: [{ id: 1, name: 'Example Co' }],
      document_types: [{ id: 1, name: 'Bill' }],
      storage_paths: [{ id: 1, name: 'Household' }],
      custom_fields: [],
    },
    preview_url: `/preview/${id}`,
    paperless_url: `https://paperless.test/documents/${id}/details`,
    write_enabled: true,
    analysis: {
      status: 'fresh',
      available: true,
      reasons: [],
      analyzer_version: 'action-queue-analyzer-v3',
      current_source_fingerprint: `source-${id}`,
      evaluated_source_fingerprint: `source-${id}`,
      evaluated_at: '2026-10-14T10:00:00Z',
    },
  };
}

function renderPage(entry = '/inbox') {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route path="/inbox" element={<DocumentWorkspace mode="inbox" />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('DocumentWorkspace inbox mode', () => {
  beforeEach(async () => {
    vi.resetModules();
    DocumentWorkspace = (await import('./DocumentWorkspace')).default;
    vi.clearAllMocks();
    quickTriageMock.mockResolvedValue({ answers: [], note: '', revision: 0 });
    saveQuickTriageMock.mockImplementation((_id, input) => Promise.resolve({
      answers: input.answers, note: input.note, revision: input.expected_revision + 1,
    }));
    namingPreviewMock.mockResolvedValue({ status: 'none' });
    ocrIndicatorsMock.mockResolvedValue({ assessments: [] });
    triageResolveMock.mockResolvedValue({});
    paymentReviewSummaryMock.mockResolvedValue({ document: { state: 'unchecked', needs_review: false }, actions: [] });
    paymentCheckMock.mockResolvedValue({ payment_check: { state: 'unchecked', candidates: [], revision: 'v1' } });
    paymentLinksMock.mockResolvedValue({ document_id: 1, count: 0, links: [], pay_actions: [] });
    window.sessionStorage.clear();
    const storage = new Map<string, string>();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => storage.set(key, value),
        removeItem: (key: string) => storage.delete(key),
        clear: () => storage.clear(),
      },
    });

    documentsMock.mockResolvedValue({
      documents: [
        { id: 1, title: 'Document 1', created: '2026-10-14', thumbnail_url: '/thumb/1', pending_action_count: 0 },
        { id: 2, title: 'Document 2', created: '2026-10-15', thumbnail_url: '/thumb/2', pending_action_count: 1 },
      ],
      total: 2,
      next_cursor: null,
      filter_counts: {
        all: 2,
        actions: 1,
        missing_type: 1,
      },
    });
    documentCoreMock.mockImplementation((id: number) => Promise.resolve(core(id)));
    documentSuggestionsMock.mockResolvedValue({
      suggestions: [],
      dismissed_suggestions: [],
      suggestion_sources: {
        paperless_ml: { available: true, stale: false },
        paperless_ai: { available: true },
      },
      cached: true,
      has_snapshot: true,
      stale: false,
    });
    documentActionsMock.mockResolvedValue({
      actions: [],
      analysis: { available: true },
      ocr_quality: { quality_score: 72, quality_band: 'red', poor_quality: true },
    });
    documentOcrMock.mockResolvedValue({
      quality_score: 72,
      quality_band: 'red',
      poor_quality: true,
      text: 'Searchable text',
    });
    ocrDocumentDetailMock.mockResolvedValue({
      document_id: 1,
      overlay_score: 72,
      machine_score: 68,
      review_status: 'REVIEW_RECOMMENDED',
      quality_scorer_version: '2.0.0',
      assessed_at: '2026-10-14T10:00:00Z',
      reasons: [],
      document_profile: { page_count: 1 },
    });
    ocrCandidatesMock.mockResolvedValue({ candidates: [] });
    documentRelationshipsMock.mockResolvedValue({
      relationships: [],
      count: 0,
    });
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [],
      query: '',
    });
    relationshipDismissalsMock.mockResolvedValue({ document_ids: [] });
    seriesContextMock.mockResolvedValue({ correspondent_id: null, series: [] });
    seriesSuggestionsMock.mockResolvedValue({ candidates: [], limited: false });
    recentSeriesDocumentsMock.mockResolvedValue([]);
    previewTitleReviewMock.mockReset().mockResolvedValue({ findings: [] });
    seriesPeriodsMock.mockResolvedValue([]);
    periodRecognitionMock.mockResolvedValue({ conflicts: [], unverified: [] });
    confirmPeriodMock.mockReset();
    dismissRelationshipMock.mockResolvedValue({ dismissed: true });
    restoreRelationshipMock.mockResolvedValue({ dismissed: false });
    saveDocumentMock.mockReset().mockResolvedValue({ document: { modified: 'revision-saved' }, filed: false });
  });

  it('flags existing OCR concerns in the inbox list separately from actions', async () => {
    vi.mocked(endpoints.ocrQuality.indicators).mockResolvedValue({
      assessments: [{ document_id: 2, review_status: 'FAILED' }],
    });
    render(<MemoryRouter><DocumentWorkspace mode="inbox" /></MemoryRouter>);
    const item = await screen.findByRole('button', { name: /Document 2/ });
    expect(await within(item).findByText('OCR needs review')).toBeInTheDocument();
    expect(within(item).getByText('Action needed · 1')).toBeInTheDocument();
  });

  it('opens a filed document from Needs Review without offering to file it again', async () => {
    renderPage('/inbox?document=42&tab=quick&from=needs-review');
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(42));
    expect(await screen.findByRole('link', { name: 'Back to Needs Review' })).toHaveAttribute('href', '/needs-review?type=quick_triage');
    expect(screen.queryByRole('button', { name: 'Save & file' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Defer & next' })).not.toBeInTheDocument();
  });

  it('does not offer filing controls for a direct link to a document outside Inbox', async () => {
    documentCoreMock.mockImplementation(async (id: number) => ({
      ...core(id), document: { ...core(id).document, tags: [] },
    }));
    renderPage('/inbox?document=42&tab=quick');
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(42));
    expect(await screen.findByText('What I need to do')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /file/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Defer & next/ })).not.toBeInTheDocument();
  });

  it('marks missing key metadata and unapplied suggestions on Details', async () => {
    documentCoreMock.mockImplementation((id: number) => {
      const result = core(id);
      return Promise.resolve({ ...result, document: { ...result.document, created: null, correspondent: null } });
    });
    documentSuggestionsMock.mockResolvedValue({
      suggestions: [
        { field: 'document_type', source: 'paperless_ml', id: 1, name: 'Bill' },
        { field: 'correspondent', source: 'paperless_ml', id: 2, name: 'New company' },
        { field: 'title', source: 'paperless_ml', name: 'Dismissed title' },
      ],
      dismissed_suggestions: [JSON.stringify(['title', 'Dismissed title'])],
      suggestion_sources: { paperless_ml: { available: true, stale: false } },
      cached: true, has_snapshot: true, stale: true,
    });

    renderPage();
    const tab = await screen.findByRole('tab', {
      name: 'Details, missing correspondent and document date, 1 metadata suggestion, suggestions may be stale',
    });
    expect(tab.querySelector('.is-missing')).toHaveTextContent('!');
    expect(tab.querySelector('.is-open')).toHaveTextContent('1');
  });

  it('does not imply suggestion status is clean when suggestions are unavailable', async () => {
    documentSuggestionsMock.mockRejectedValue(new Error('offline'));
    renderPage();
    const tab = await screen.findByRole('tab', { name: 'Details, suggestions unavailable' });
    expect(tab).toHaveTextContent('?');
  });

  it('stages an explicitly chosen naming suggestion and saves it through Inbox', async () => {
    namingPreviewMock.mockResolvedValue({ status: 'suggestion', rule_id: 'r', rule_name: 'Bills', title: '2026-10 - Bill' });
    renderPage();
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'My draft title' } });
    const useSuggestion = await screen.findByRole('button', { name: 'Use suggested title' });
    expect(title).toHaveValue('My draft title');
    expect(saveDocumentMock).not.toHaveBeenCalled();
    fireEvent.click(useSuggestion);
    expect(title).toHaveValue('2026-10 - Bill');
    expect(saveDocumentMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledWith(
      1, expect.objectContaining({ metadata: expect.objectContaining({ title: '2026-10 - Bill' }) }),
    ));
  });

  it('keeps unsaved notes when switching tabs in Inbox', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Document 1/ });
    fireEvent.click(await screen.findByRole('tab', { name: 'Notes' }));
    fireEvent.change(screen.getByLabelText('Add a shared document note'), { target: { value: 'Follow up' } });
    fireEvent.click(screen.getByRole('tab', { name: 'History' }));
    expect(screen.getByLabelText('Add a shared document note')).toHaveValue('Follow up');
  });

  it('saves and advances, remembers the choice, and switches back to save', async () => {
    renderPage();
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Updated title' } });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Choose save action' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(2));
    expect(saveDocumentMock).toHaveBeenCalledWith(1, expect.objectContaining({ disposition: 'save' }));
    expect(await screen.findByLabelText('Title')).toHaveValue('Document 2');

    fireEvent.click(screen.getByRole('button', { name: /Document 1/ }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save & next' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(3));
    expect(await screen.findByRole('button', { name: 'Save changes' })).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('Updated title');
  });

  it('prevents edits and document switches while save and next is in flight', async () => {
    let finishSave!: (value: { filed: boolean }) => void;
    saveDocumentMock.mockReturnValueOnce(new Promise((resolve) => { finishSave = resolve; }));
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderPage();
    const title = await screen.findByLabelText('Title');
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    await waitFor(() => expect(title).toBeDisabled());
    expect(screen.getByRole('button', { name: /Document 2/ })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: /Document 2/ }));
    expect(confirm).not.toHaveBeenCalled();
    expect(documentCoreMock).not.toHaveBeenCalledWith(2);
    finishSave({ filed: false });
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(2));
    expect(await screen.findByLabelText('Title')).toHaveValue('Document 2');
    expect(confirm).not.toHaveBeenCalled();
    confirm.mockRestore();
  });

  it('does not advance when an explicit save fails', async () => {
    saveDocumentMock.mockRejectedValueOnce(new Error('Save failed'));
    renderPage();
    await screen.findByLabelText('Title');
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    expect(await screen.findByText('Save failed')).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('Document 1');
    expect(documentCoreMock).not.toHaveBeenCalledWith(2);
  });

  it('continues save and next after resolving a source conflict', async () => {
    saveDocumentMock.mockRejectedValueOnce(Object.assign(new Error('Changed'), {
      details: { error: { code: 'source_revision_conflict', expected_modified: 'revision-1',
        current_modified: 'revision-2', conflicts: [] } },
    }));
    renderPage();
    await screen.findByLabelText('Title');
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Apply my changes' }));
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(2));
  });

  it('loads the next queue page when saving the last loaded document', async () => {
    documentsMock.mockImplementation(async ({ cursor }: { cursor?: string | null }) => cursor
      ? { documents: [{ id: 2, title: 'Document 2', thumbnail_url: '/thumb/2', pending_action_count: 0 }],
        total: 2, next_cursor: null, filter_counts: { all: 2, actions: 0, missing_type: 0 } }
      : { documents: [{ id: 1, title: 'Document 1', thumbnail_url: '/thumb/1', pending_action_count: 0 }],
        total: 2, next_cursor: 'page-2', filter_counts: { all: 2, actions: 0, missing_type: 0 } });
    renderPage();
    await screen.findByLabelText('Title');
    fireEvent.click(screen.getByRole('button', { name: 'Choose save action' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save & next' }));
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(2));
    expect(documentsMock).toHaveBeenCalledWith(expect.objectContaining({ cursor: 'page-2' }));
  });

  it('moves list focus without changing the active document until Enter', async () => {
    renderPage();

    const first = await screen.findByRole('button', { name: /Document 1/ });
    const second = screen.getByRole('button', { name: /Document 2/ });
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(1));

    first.focus();
    fireEvent.keyDown(first, { key: 'ArrowDown' });
    expect(second).toHaveFocus();
    expect(documentCoreMock).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(second, { key: 'Enter' });
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(2));
  });

  it('shows an OCR warning before the OCR tab is opened', async () => {
    renderPage();

    expect(await screen.findByRole('tab', { name: 'OCR, needs review' })).toBeInTheDocument();
    expect(screen.queryByText('Poor OCR can make metadata and action analysis stale or incomplete.')).not.toBeInTheDocument();
  });

  it('clears the OCR tab warning after marking the review complete', async () => {
    let reviewed = false;
    ocrIndicatorsMock.mockImplementation(async () => ({
      assessments: [{
        document_id: 1,
        assessment_id: 12,
        review_status: 'REVIEW_RECOMMENDED',
        assessed_at: '2026-10-14T10:00:00Z',
        review_item_id: reviewed ? null : 'ocr-review-1',
        review_cleared: reviewed,
      }],
    }));
    ocrDocumentDetailMock.mockImplementation(async () => ({
      document_id: 1,
      overlay_score: 72,
      machine_score: 68,
      review_status: 'REVIEW_RECOMMENDED',
      quality_scorer_version: '2.0.0',
      assessed_at: '2026-10-14T10:00:00Z',
      reasons: [],
      document_profile: { page_count: 1 },
      review_item_id: reviewed ? null : 'ocr-review-1',
      review_cleared: reviewed,
    }));
    triageResolveMock.mockImplementation(async () => {
      reviewed = true;
      return { status: 'resolved' };
    });
    renderPage('/inbox?document=1&tab=ocr');

    expect(await screen.findByRole('tab', { name: 'OCR, needs review' })).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Mark reviewed' }));

    await waitFor(() => expect(screen.getByRole('tab', { name: 'OCR' })).toBeInTheDocument());
    expect(triageResolveMock).toHaveBeenCalledWith('ocr-review-1', { action: 'mark_reviewed' });
    expect(screen.getByText('Reminder dismissed. Assessment details remain available below.')).toBeInTheDocument();
    expect(screen.getByText('Review Recommended')).toBeInTheDocument();
  });

  it('renders the authoritative shared OCR summary', async () => {
    renderPage('/inbox?document=1&tab=ocr');

    expect(await screen.findByRole('heading', { name: 'OCR assessment' })).toBeInTheDocument();
    expect(screen.getByText('Review Recommended')).toBeInTheDocument();
    expect(screen.getByText('Overlay / readability')).toBeInTheDocument();
    expect(screen.getByText('Machine extraction')).toBeInTheDocument();
    expect(screen.getByDisplayValue('Searchable text')).toBeInTheDocument();
    expect(screen.queryByText('OCR quality')).not.toBeInTheDocument();
  });

  it('opens OCR focus mode and returns to the same document and tab', async () => {
    renderPage('/inbox?document=1&tab=ocr');

    fireEvent.click(await screen.findByRole('button', { name: 'Inspect OCR' }));
    expect(screen.getByLabelText('OCR focus inspector')).toHaveTextContent('Focus document 1');
    expect(screen.getByRole('button', { name: /Document 1/ })).toHaveAttribute('aria-current', 'true');

    fireEvent.click(screen.getByRole('button', { name: 'Return to review' }));
    expect(await screen.findByRole('heading', { name: 'OCR assessment' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'OCR, needs review' })).toHaveAttribute('aria-selected', 'true');
  });

  it('selects a document and tab from the query string', async () => {
    renderPage('/inbox?document=2&tab=actions');

    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(2));
    expect(await screen.findByRole('tab', { name: /Actions/ })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Document 2', { selector: 'h2' })).toBeInTheDocument();
  });

  it('shows only fields relevant to a review action', async () => {
    documentActionsMock.mockResolvedValue({
      actions: [{
        id: 11,
        document_id: 1,
        action_type: 'REVIEW',
        title: 'Review policy changes',
        summary: 'Decide whether the new terms are acceptable.',
        payee_or_owner: 'Should not be shown',
        amount: 125,
        due_date: '2026-10-31',
        reference: 'Should not be shown',
        status: 'pending',
        version: 1,
        origin: 'inferred',
        confidence: 95,
      }],
      analysis: { available: true },
      ocr_quality: { quality_score: 90, quality_band: 'green', poor_quality: false },
    });

    renderPage('/inbox?document=1&tab=actions');

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Review policy changes' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Details' }));
    expect(screen.getByLabelText('Details')).toHaveValue(
      'Decide whether the new terms are acceptable.',
    );
    expect(screen.getByRole('button', { name: 'Edit Review by' })).toHaveTextContent('2026-10-31');
    const actionForm = screen.getByLabelText('Details').closest<HTMLElement>('.action-workspace-form');
    if (!actionForm) throw new Error('Action form not found');
    expect(within(actionForm).queryByLabelText('Amount')).not.toBeInTheDocument();
    expect(within(actionForm).queryByLabelText('Payee')).not.toBeInTheDocument();
    expect(within(actionForm).queryByLabelText('Invoice or reference')).not.toBeInTheDocument();
  });

  it('keeps action edits when changing tabs or documents', async () => {
    documentActionsMock.mockResolvedValue({
      actions: [{
        id: 11,
        document_id: 1,
        action_type: 'REVIEW',
        title: 'Review policy',
        summary: 'Original details',
        status: 'pending',
        version: 1,
        origin: 'inferred',
      }],
    });
    renderPage('/inbox?document=1&tab=actions');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Review policy' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Details' }));
    fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'Unsaved details' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    expect(screen.getByText('Save or discard action edits before switching tabs.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Document 2/ }));
    expect(screen.getByText('Save or discard action edits before opening another document.')).toBeInTheDocument();
    expect(screen.getByLabelText('Details')).toHaveValue('Unsaved details');
  });

  it('keeps failed payment edits and shows the save error in the action form', async () => {
    documentActionsMock.mockResolvedValue({
      actions: [{ id: 11, document_id: 1, action_type: 'PAY', title: 'Bill', amount: 50, status: 'pending', version: 1 }],
    });
    updateActionMock.mockRejectedValueOnce(new Error('Action changed elsewhere'));
    renderPage('/inbox?document=1&tab=actions');
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Bill' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Amount' }));
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '75' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));
    expect(await screen.findAllByText('Action changed elsewhere')).toHaveLength(2);
    expect(screen.getByLabelText('Amount')).toHaveValue('75');
    expect(screen.getByRole('button', { name: 'Discard action edits' })).toBeEnabled();
  });

  it('dismisses an action suggestion after preserving document details', async () => {
    const action = {
      id: 11, document_id: 1, action_type: 'PAY', title: 'Bill', amount: 50, status: 'pending', version: 1, origin: 'user',
      field_suggestions: [{ id: 'amount-80', field: 'amount', value: 80, current_value: 50, source: 'analysis', reason: 'New evidence' }],
    };
    documentActionsMock.mockResolvedValue({ actions: [action] });
    updateActionMock.mockResolvedValueOnce({ ...action, version: 2, field_suggestions: [] });
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderPage('/inbox?document=1&tab=metadata');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Unsaved document title' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole('button', { name: 'File only' })).toBeEnabled());
    fireEvent.click(screen.getByRole('tab', { name: /Actions/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Bill' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss 80 suggestion for Amount' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Dismiss 80 suggestion for Amount' })).not.toBeInTheDocument());
    expect(updateActionMock).toHaveBeenCalledWith('11', { version: 1, dismiss_suggestion_id: 'amount-80' });
    expect(confirm).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('tab', { name: 'Details' }));
    expect(screen.getByLabelText('Title')).toHaveValue('Unsaved document title');
    confirm.mockRestore();
  });

  it('opens the payment review for the chosen action and protects unsaved action edits', async () => {
      documentActionsMock.mockResolvedValue({ actions: [
        { id: 11, document_id: 1, action_type: 'REVIEW', title: 'Review policy', summary: 'Details', status: 'pending' },
        { id: 12, document_id: 1, action_type: 'PAY', title: 'Electric bill', obligation_id: 'o1', status: 'pending' },
      ] });
      paymentReviewSummaryMock.mockResolvedValue({
        document: { state: 'unchecked', needs_review: false },
        actions: [{ action_id: 12, title: 'Electric bill', state: 'posted_match', needs_review: true }],
      });
      renderPage('/inbox?document=1&tab=actions');
      fireEvent.click(await screen.findByRole('button', { name: 'Edit Review policy' }));
      fireEvent.click(await screen.findByRole('button', { name: 'Edit Details' }));
      fireEvent.change(screen.getByLabelText('Details'), { target: { value: 'Unsaved details' } });
      fireEvent.click(await screen.findByText('1 payment review'));
      fireEvent.click(screen.getByRole('button', { name: 'Review payment: Electric bill' }));
      expect(screen.getByText('Save or discard action edits before reviewing payment.')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Discard action edits' }));
      fireEvent.click(screen.getByRole('button', { name: 'Review payment: Electric bill' }));
      expect(await screen.findByLabelText('Payment check')).toHaveFocus();
      expect(paymentCheckMock).toHaveBeenCalledWith('12');
  });

  it('opens document-level payment evidence even when a PAY action is selected', async () => {
      documentActionsMock.mockResolvedValue({ actions: [
        { id: 12, document_id: 1, action_type: 'PAY', title: 'Electric bill', obligation_id: 'o1', status: 'pending' },
      ] });
      paymentReviewSummaryMock.mockResolvedValue({
        document: { state: 'posted_match', needs_review: true }, actions: [],
      });
      renderPage('/inbox?document=1');
      fireEvent.click(await screen.findByText('1 payment review'));
      fireEvent.click(screen.getByRole('button', { name: 'Review payment: Document payment evidence' }));
      expect(await screen.findByLabelText('Document payment evidence')).toHaveFocus();
  });

  it('retains a new action draft when creation fails', async () => {
    createActionMock.mockRejectedValueOnce(new Error('Creation failed'));
    renderPage('/inbox?document=1&tab=actions');
    fireEvent.click(await screen.findByRole('button', { name: 'Add action' }));
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'New task' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    expect(await screen.findByText('Creation failed')).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('New task');
  });

  it('creates independent payments from quick triage without carrying the first amount or loan ID', async () => {
    quickTriageMock.mockResolvedValue({ answers: ['pay'], touched_answers: ['pay'], note: '', revision: 1 });
    createActionMock
      .mockResolvedValueOnce({ id: 11, document_id: 1, action_type: 'PAY', title: 'First', status: 'pending' })
      .mockResolvedValueOnce({ id: 12, document_id: 1, action_type: 'PAY', title: 'Second', status: 'pending' });
    renderPage('/inbox?document=1&tab=quick');
    fireEvent.click(await screen.findByText('Actions'));
    fireEvent.click(await screen.findByRole('button', { name: 'Add action' }));
    await waitFor(() => expect(screen.queryByText('Loading document defaults…')).not.toBeInTheDocument());
    const form = screen.getByLabelText('Type').closest<HTMLElement>('.action-workspace-form');
    if (!form) throw new Error('New action form not found');
    fireEvent.change(within(form).getByLabelText('Type'), { target: { value: 'PAY' } });
    fireEvent.change(within(form).getByLabelText('Title'), { target: { value: 'First' } });
    fireEvent.change(within(form).getByLabelText('Payee'), { target: { value: 'Utility' } });
    fireEvent.change(within(form).getByLabelText('Amount'), { target: { value: '50' } });
    fireEvent.change(within(form).getByLabelText('Pay by'), { target: { value: '2027-02-01' } });
    fireEvent.change(within(form).getByLabelText('Loan/account ID'), { target: { value: 'A-1' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Save and add another payment' }));
    await waitFor(() => expect(createActionMock).toHaveBeenCalledWith(1, expect.objectContaining({
      amount: 50, due_date: '2027-02-01', item_identifier: 'A-1', payee_or_owner: 'Utility',
    })));
    await waitFor(() => expect(within(form).getByLabelText('Title')).toHaveValue(''));
    expect(within(form).getByLabelText('Payee')).toHaveValue('Utility');
    expect(within(form).getByLabelText('Amount')).toHaveValue('');
    expect(within(form).getByLabelText('Pay by')).toHaveValue('');
    expect(within(form).getByLabelText('Loan/account ID')).toHaveValue('');
    fireEvent.change(within(form).getByLabelText('Title'), { target: { value: 'Second' } });
    fireEvent.change(within(form).getByLabelText('Amount'), { target: { value: '75' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Add action' }));
    await waitFor(() => expect(createActionMock).toHaveBeenLastCalledWith(1, expect.objectContaining({
      amount: 75, due_date: null, payee_or_owner: 'Utility',
    })));
  });

  it('uses the canonical action lifecycle controls inside Inbox Review', async () => {
    documentActionsMock.mockResolvedValue({
      actions: [{
        id: 11,
        document_id: 1,
        action_type: 'REVIEW',
        title: 'Review policy changes',
        summary: 'Decide whether the new terms are acceptable.',
        due_date: '2026-10-31',
        status: 'pending',
        version: 1,
        origin: 'inferred',
        confidence: 95,
      }],
      analysis: { available: true },
      ocr_quality: { quality_score: 90, quality_band: 'green', poor_quality: false },
    });
    updateActionMock.mockResolvedValue({
      id: 11,
      document_id: 1,
      action_type: 'REVIEW',
      title: 'Review policy changes',
      status: 'snoozed',
      version: 2,
      origin: 'inferred',
    });

    const { container } = renderPage('/inbox?document=1&tab=actions');

    expect(container.querySelector('.document-workspace-frame.intake-review-page')).toBeInTheDocument();
    expect(container.querySelector('.document-workspace-document')).toBeInTheDocument();
    expect(container.querySelector('.document-workspace-frame-tab-content.intake-tab-content')).toBeNull();
    fireEvent.click(await screen.findByRole('button', { name: 'More outcomes for Review policy changes' }));
    expect(await screen.findByRole('button', { name: 'Mark done' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Remind later' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Not an action' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: "Won't do" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Remind later' }));
    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('11', expect.objectContaining({
      version: 1,
      status: 'snoozed',
      snoozed_until: expect.any(String),
    })));
  });

  it('clears fields that do not apply when an action type changes', async () => {
    const action = {
      id: 12,
      document_id: 1,
      action_type: 'PAY',
      title: 'Pay utility bill',
      summary: null,
      payee_or_owner: 'Utility Co',
      amount: 84.2,
      due_date: '2026-10-25',
      reference: 'INV-42',
      status: 'pending',
      version: 1,
      origin: 'inferred',
      confidence: 95,
    };
    documentActionsMock.mockResolvedValue({
      actions: [action],
      analysis: { available: true },
      ocr_quality: { quality_score: 90, quality_band: 'green', poor_quality: false },
    });
    updateActionMock.mockResolvedValue({
      ...action,
      action_type: 'REVIEW',
      summary: 'Check the disputed charge.',
      payee_or_owner: null,
      amount: null,
      reference: null,
      version: 2,
    });

    renderPage('/inbox?document=1&tab=actions');

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Pay utility bill' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Type' }));
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'REVIEW' } });
    fireEvent.click(screen.getByRole('button', { name: 'Edit Details' }));
    fireEvent.change(screen.getByLabelText('Details'), {
      target: { value: 'Check the disputed charge.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));

    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('12', {
      version: 1,
      action_type: 'REVIEW',
      title: 'Pay utility bill',
      summary: 'Check the disputed charge.',
      payee_or_owner: null,
      amount: null,
      due_date: '2026-10-25',
      reference: null,
    }));
  });

  it('shows the selected preview while metadata loads progressively', async () => {
    documentCoreMock.mockImplementation(() => new Promise(() => undefined));
    renderPage();

    const preview = await screen.findByTitle('Preview of Document 1');
    expect(preview).toHaveAttribute('src', expect.stringContaining('blob:'));
    expect(fetch).toHaveBeenCalledWith('/api/statements/documents/1/preview', expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(screen.getByText('Document 1', { selector: 'h2' })).toBeInTheDocument();
    expect(documentCoreMock).toHaveBeenCalledWith(1);
  });

  it('filters the queue by documents with pending actions', async () => {
    const { container } = renderPage();
    await screen.findByRole('button', { name: /Document 1/ });

    fireEvent.click(screen.getByRole('button', { name: 'Inbox view' }));
    expect(screen.getByRole('radio', { name: 'All documents 2' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Action needed 1' })).toBeInTheDocument();
    expect(screen.getByRole('radio', { name: 'Missing type 1' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('radio', { name: /Action needed/ }));
    const queue = within(container.querySelector('.intake-queue') as HTMLElement);
    expect(queue.queryByRole('button', { name: /Document 1/ })).not.toBeInTheDocument();
    expect(queue.getByRole('button', { name: /Document 2/ })).toBeInTheDocument();
  });

  it('searches the full inbox through the paged API', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Document 1/ });

    fireEvent.change(screen.getByRole('textbox', { name: 'Search intake documents' }), {
      target: { value: 'utility' },
    });

    await waitFor(() => expect(documentsMock).toHaveBeenLastCalledWith({
      pageSize: 100,
      cursor: null,
      search: 'utility',
      filter: 'all',
    }));
  });

  it('requests the selected queue sort from the intake API', async () => {
    renderPage();
    await screen.findByRole('button', { name: /Document 1/ });

    fireEvent.click(screen.getByRole('button', { name: 'Sort: Newest added first' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Oldest added first' }));

    await waitFor(() => expect(documentsMock).toHaveBeenLastCalledWith({
      pageSize: 100,
      cursor: null,
      search: '',
      filter: 'all',
      sort: 'oldest',
    }));
  });

  it('shows suggested related documents and opens their PDF without leaving the workspace', async () => {
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: {
          id: 7,
          title: 'September utility statement',
          created: '2026-09-14',
          correspondent_name: 'Example Co',
          document_type_name: 'Bill',
          thumbnail_url: '/thumb/7',
          preview_url: '/preview/7',
        },
        suggested: true,
        recommendation: {
          source_document_id: 1,
          target_document_id: 7,
          relationship_type: 'same_sequence',
          confidence: 0.58,
          reason_codes: ['correspondent_match', 'document_type_match'],
          priority_adjustment: 0,
          priority_explanation: 'No relationship priority adjustment',
        },
      }],
      query: '',
    });
    renderPage('/inbox?document=1&tab=related');

    expect(await screen.findByText('September utility statement')).toBeInTheDocument();
    expect(screen.getAllByText('Suggested')).toHaveLength(1);

    const suggested = screen.getByRole('heading', { name: 'Suggested' }).closest('section')!;
    expect(within(suggested).getByText('1 of 1', { selector: '.related-count' })).toBeInTheDocument();
    expect(within(suggested).getByRole('button', { name: 'Filter and sort suggestions' })).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'View September utility statement' }));
    expect(await screen.findByTitle('September utility statement')).toHaveAttribute(
      'src',
      expect.stringContaining('blob:'),
    );
    expect(fetch).toHaveBeenCalledWith('/api/statements/documents/7/preview', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  });

  it('orders related suggestions by evidence across quick and reference checks', async () => {
    const candidate = (id: number, rank: number) => ({
      document: { id, title: `Related record ${id}`, thumbnail_url: `/thumb/${id}`, preview_url: `/preview/${id}` },
      suggested: true, related_evidence_rank: rank, related_date_distance: 30,
      recommendation: { source_document_id: 1, target_document_id: id, relationship_type: 'same_sequence',
        confidence: 0.58, reason_codes: ['correspondent_match'], priority_adjustment: 0, priority_explanation: '' },
    });
    relationshipCandidatesMock.mockImplementation((_id, _query, _filters, options) => Promise.resolve({
      candidates: options.stage === 'quick' ? [candidate(7, 0)] : [candidate(8, 3)],
    }));
    renderPage('/inbox?document=1&tab=related');
    const stronger = await screen.findByText('Related record 8');
    const weaker = await screen.findByText('Related record 7');
    expect(stronger.compareDocumentPosition(weaker) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('shows quick results while reference search runs and ignores results after stopping', async () => {
    let finishReferences!: (value: unknown) => void;
    const pending = new Promise((resolve) => { finishReferences = resolve; });
    const candidate = {
      document: { id: 7, title: 'Quick result', thumbnail_url: '/thumb/7', preview_url: '/preview/7' },
      suggested: true,
      recommendation: {
        source_document_id: 1, target_document_id: 7, relationship_type: 'supports',
        confidence: 0.5, reason_codes: [], priority_adjustment: 0, priority_explanation: '',
      },
    };
    relationshipCandidatesMock.mockImplementation((_id, _query, _filters, options) => (
      options?.stage === 'references' ? pending : Promise.resolve({ candidates: [candidate] })
    ));
    renderPage('/inbox?document=1&tab=related');
    expect(await screen.findByText('Quick result')).toBeInTheDocument();
    expect(screen.getByText('No linked documents yet.')).toBeInTheDocument();
    expect(screen.getByText('Checking for related documents…')).toBeInTheDocument();
    const signal = relationshipCandidatesMock.mock.calls.find((call) => call[3]?.stage === 'references')?.[3]?.signal as AbortSignal;
    fireEvent.click(screen.getByRole('button', { name: 'Stop checking' }));
    expect(signal.aborted).toBe(true);
    await act(async () => finishReferences({ candidates: [{ ...candidate, document: { ...candidate.document, id: 8, title: 'Late result' } }] }));
    expect(screen.queryByText('Late result')).not.toBeInTheDocument();
    expect(screen.getByText('Quick result')).toBeInTheDocument();
  });

  it('dismisses and restores suggestions without removing search access', async () => {
    const candidate = {
      document: { id: 7, title: 'Suggested document', thumbnail_url: '/thumb/7', preview_url: '/preview/7' },
      suggested: true,
      recommendation: {
        source_document_id: 1, target_document_id: 7, relationship_type: 'supports',
        confidence: 0.5, reason_codes: [], priority_adjustment: 0, priority_explanation: '',
      },
    };
    relationshipCandidatesMock.mockResolvedValue({ candidates: [candidate] });
    renderPage('/inbox?document=1&tab=related');
    expect(await screen.findByText('Suggested document')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Not related: Suggested document' }));
    await waitFor(() => expect(dismissRelationshipMock).toHaveBeenCalledWith(1, 7, 'related'));
    expect(screen.queryByText('Suggested document')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show dismissed (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(restoreRelationshipMock).toHaveBeenCalledWith(1, 7, 'related'));
    expect(await screen.findByText('Suggested document')).toBeInTheDocument();
  });

  it('keeps links visible when a suggestion stage fails', async () => {
    documentRelationshipsMock.mockResolvedValue({
      relationships: [{
        id: 'r1', source_document_id: 1, target_document_id: 7,
        relationship_type: 'supports', direction: 'outgoing', reason_codes: [],
        related_document: { id: 7, title: 'Linked record', thumbnail_url: '/thumb/7' },
      }],
    });
    relationshipCandidatesMock.mockImplementation((_id, _query, _filters, options) => (
      options?.stage === 'references'
        ? Promise.reject(new Error('Reference service unavailable'))
        : Promise.resolve({ candidates: [] })
    ));
    renderPage('/inbox?document=1&tab=related');
    expect(await screen.findByText('Linked record')).toBeInTheDocument();
    expect(await screen.findByText(/Reference check failed/)).toBeInTheDocument();
    expect(screen.getByText('Linked record')).toBeInTheDocument();
  });

  it('shows missing links alongside available links and allows their removal', async () => {
    documentRelationshipsMock.mockResolvedValue({
      relationships: [
        {
          id: 'missing', source_document_id: 7, target_document_id: 1,
          relationship_type: 'follows', direction: 'incoming', reason_codes: [], related_document: null,
        },
        {
          id: 'available', source_document_id: 1, target_document_id: 8,
          relationship_type: 'related', direction: 'outgoing', reason_codes: [],
          related_document: { id: 8, title: 'Available record', thumbnail_url: '/thumb/8', preview_url: '/preview/8' },
        },
      ],
    });
    removeRelationshipMock.mockResolvedValue({ projection: null });
    renderPage('/inbox?document=1&tab=related');
    expect(await screen.findByText(/Linked document #7 was not found/)).toBeInTheDocument();
    expect(screen.getByText('Available record')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove relationship to document #7' }));
    await waitFor(() => expect(removeRelationshipMock).toHaveBeenCalledWith('missing'));
    await waitFor(() => expect(screen.queryByText(/Linked document #7 was not found/)).not.toBeInTheDocument());
    expect(screen.getByText('Available record')).toBeInTheDocument();
  });

  it('uses the same editable related-document lookup in Inbox', async () => {
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [],
      search_defaults: { correspondent: 'Example Co', amount: '82.45', created_after: '2026-09-14' },
    });
    renderPage('/inbox?document=1&tab=related');
    fireEvent.click(await screen.findByRole('button', { name: 'Find related' }));
    expect(await screen.findByLabelText('Search by correspondent')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Search Paperless documents'), {
      target: { value: 'https://paperless.example/documents/7/details' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() => expect(relationshipCandidatesMock).toHaveBeenLastCalledWith(
      1, 'https://paperless.example/documents/7/details',
      expect.objectContaining({ correspondentId: '', documentTypeId: '', amount: '' }),
      { signal: expect.any(AbortSignal) },
    ));
    expect(await screen.findByText(/No unlinked documents found/)).toBeInTheDocument();
  });

  it('reloads relationships when analysis is refreshed', async () => {
    refreshMock.mockResolvedValue({
      core: core(1),
      actions: {
        actions: [],
        ocr_quality: { quality_score: 90, quality_band: 'green', poor_quality: false },
      },
      suggestions: [],
      suggestion_sources: {
        paperless_ml: { available: true },
        paperless_ai: { available: true },
      },
    });
    renderPage('/inbox?document=1&tab=related');

    await waitFor(() => expect(documentRelationshipsMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Re-evaluate' }));

    await waitFor(() => expect(documentRelationshipsMock).toHaveBeenCalledTimes(2));
    expect(
      screen.getByText('Metadata, suggestions, actions, and relationships refreshed.'),
    ).toBeInTheDocument();
  });

  it('updates queue action badges and filter counts after analysis', async () => {
    refreshMock.mockResolvedValue({
      core: core(1),
      actions: { actions: [{ id: 11, document_id: 1, action_type: 'REVIEW', title: 'Review', status: 'pending', version: 1, origin: 'inferred' }] },
    });
    const { container } = renderPage('/inbox?document=1&tab=actions');
    const queue = within(container.querySelector('.intake-queue') as HTMLElement);
    expect(await queue.findByRole('button', { name: /Document 1/ })).not.toHaveTextContent('Action needed');

    documentsMock.mockResolvedValue({
      documents: [
        { id: 1, title: 'Document 1', created: '2026-10-14', thumbnail_url: '/thumb/1', pending_action_count: 1 },
        { id: 2, title: 'Document 2', created: '2026-10-15', thumbnail_url: '/thumb/2', pending_action_count: 1 },
      ],
      total: 2,
      next_cursor: null,
      filter_counts: { all: 2, actions: 2, missing_type: 1 },
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Re-evaluate' }));

    expect(await queue.findByRole('button', { name: /Document 1.*Action needed · 1/ })).toHaveAttribute('aria-current', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Inbox view' }));
    expect(screen.getByRole('radio', { name: 'Action needed 2' })).toBeInTheDocument();
  });

  it('refreshes the current queue view if the user navigates during analysis', async () => {
    let finishRefresh!: (value: unknown) => void;
    refreshMock.mockImplementationOnce(() => new Promise((resolve) => { finishRefresh = resolve; }));
    renderPage('/inbox?document=1');
    fireEvent.click(await screen.findByRole('button', { name: 'Re-evaluate' }));
    await waitFor(() => expect(refreshMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: /Document 2/ }));
    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledWith(2));
    fireEvent.change(screen.getByRole('textbox', { name: 'Search intake documents' }), { target: { value: 'Document 2' } });
    await waitFor(() => expect(documentsMock).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'Document 2' })));
    const callsBeforeRefresh = documentsMock.mock.calls.length;

    await act(async () => finishRefresh({ core: core(1), actions: { actions: [] } }));

    await waitFor(() => expect(documentsMock).toHaveBeenCalledTimes(callsBeforeRefresh + 1));
    expect(documentsMock).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'Document 2' }));
    expect(screen.getByRole('heading', { name: 'Document 2' })).toBeInTheDocument();
  });

  it('opens quick triage with Q and saves multiple answers without filing', async () => {
    renderPage();
    await screen.findByLabelText('Title');
    fireEvent.keyDown(document.body, { key: 'q' });
    const pay = await screen.findByRole('button', { name: 'Pay' });
    await waitFor(() => expect(pay).toBeEnabled());
    fireEvent.click(pay);
    await waitFor(() => expect(saveQuickTriageMock).toHaveBeenCalledWith(1, {
      answers: ['pay'], touched_answers: ['pay'], note: '', expected_revision: 0,
    }));
    fireEvent.keyDown(document.body, { key: '2' });
    await waitFor(() => expect(saveQuickTriageMock).toHaveBeenLastCalledWith(1, {
      answers: ['pay', 'statement'], touched_answers: ['pay', 'statement'], note: '', expected_revision: 1,
    }));
    expect(saveDocumentMock).not.toHaveBeenCalled();
  });

  it('reviews an invoice for a payment notice without creating a PAY action', async () => {
    relationshipCandidatesMock.mockImplementation((_id, _query, _filters, options) => Promise.resolve({
      candidates: options?.purpose === 'invoice' ? [{
        document: { id: 8, title: 'Water bill' }, recommendation: { reason_codes: ['correspondent_match'] }, pay_actions: [],
      }] : [],
    }));
    createPaymentEvidenceMock.mockResolvedValue({ relationship: { id: 'r1' }, counted: false, count_reason: 'expected_payment' });
    renderPage('/inbox?document=1&tab=quick');
    const notice = await screen.findByRole('button', { name: /^Payment notice/ });
    await waitFor(() => expect(notice).toBeEnabled());
    fireEvent.click(notice);
    const card = (await screen.findByText('Water bill')).closest('article')!;
    fireEvent.click(within(card).getByRole('button', { name: 'Link invoice' }));
    fireEvent.change(within(card).getByLabelText('Payment status for Water bill'), { target: { value: 'pending' } });
    fireEvent.click(within(card).getByRole('button', { name: 'Link invoice' }));
    await waitFor(() => expect(createPaymentEvidenceMock).toHaveBeenCalledWith(expect.objectContaining({
      payment_document_id: 1, right_document_id: 8, evidence_status: 'pending',
    })));
    expect(createActionMock).not.toHaveBeenCalled();
    expect(updateActionMock).not.toHaveBeenCalled();
  });

  it('shows stale analysis without blocking metadata editing', async () => {
    documentCoreMock.mockResolvedValue({
      ...core(1),
      analysis: {
        ...core(1).analysis,
        status: 'stale',
        reasons: ['metadata_changed'],
      },
    });

    renderPage();

    expect((await screen.findByText('Stale')).closest('[role="status"]')).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Re-evaluate' })).toBeEnabled();
  });

  it('moves to the next Inbox document without filing while analysis runs', async () => {
    documentCoreMock.mockImplementation((id: number) => Promise.resolve(id === 1
      ? { ...core(id), analysis: { ...core(id).analysis, status: 'reanalyzing' } }
      : core(id)));
    renderPage('/inbox?document=1');
    await screen.findByText('Reanalyzing');
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
    expect(saveDocumentMock).not.toHaveBeenCalled();
  });

  it('serializes metadata edits and allows cycling after they save', async () => {
    let finish!: (value: unknown) => void;
    saveDocumentMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ document: { modified: 'revision-3' }, filed: false });
    documentCoreMock.mockImplementation((id: number) => Promise.resolve(id === 1
      ? { ...core(id), analysis: { ...core(id).analysis, status: 'reanalyzing' } }
      : core(id)));
    renderPage('/inbox?document=1');
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'First edit' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    expect(screen.getByText('Saving metadata…')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled();
    fireEvent.change(title, { target: { value: 'Later edit' } });
    await act(async () => finish({ document: { modified: 'revision-2' }, filed: false }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(2));
    expect(saveDocumentMock).toHaveBeenLastCalledWith(1, expect.objectContaining({
      disposition: 'save', metadata: { title: 'Later edit' }, base_metadata: { title: 'First edit' },
    }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    expect(await screen.findByLabelText('Title')).toHaveValue('Document 2');
  });

  it('undoes a saved metadata edit through the same conflict-checked write path', async () => {
    renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Edited title' } });
    const undo = await screen.findByRole('button', { name: 'Undo metadata save' });
    fireEvent.click(undo);
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(2));
    expect(saveDocumentMock).toHaveBeenLastCalledWith(1, expect.objectContaining({
      disposition: 'save', metadata: { title: 'Document 1' }, base_metadata: { title: 'Edited title' },
    }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 1'));
  });

  it('retains original evidence during administrator recovery and requires a fresh conflict review', async () => {
    saveDocumentMock.mockRejectedValueOnce(new Error('Connection lost'));
    const first = renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Keep my draft' } });
    await screen.findByText('Connection lost', {}, { timeout: 3000 });
    const original = window.sessionStorage.getItem('owl:inbox-metadata-draft:1');
    fireEvent.click(screen.getByRole('button', { name: 'Administrator-assisted recovery' }));
    expect(screen.getByRole('button', { name: 'Retain draft for a new review' })).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Administrator recovery confirmation'), {
      target: { value: 'An administrator has stopped and drained all previous writes to this document.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retain draft for a new review' }));
    await screen.findByText(/Prior writes were manually declared drained/);
    expect(screen.getByLabelText('Title')).toHaveValue('Keep my draft');
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
    const evidenceKey = Object.keys(window.sessionStorage).find((key) => key.startsWith('owl:inbox-metadata-manual-recovery:1:'));
    expect(evidenceKey).toBeDefined();
    const evidence = JSON.parse(window.sessionStorage.getItem(evidenceKey!) || '{}');
    expect(evidence.original).toEqual(JSON.parse(original || '{}'));
    expect(JSON.parse(window.sessionStorage.getItem('owl:inbox-metadata-draft:1') || '{}').uncertain).toBeNull();
    first.unmount();
    documentCoreMock.mockResolvedValueOnce({ ...core(1), document: { ...core(1).document, title: 'External title', modified: 'v2' } });
    renderPage('/inbox?document=1');
    expect(await screen.findByLabelText('Title')).toHaveValue('Keep my draft');
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
    documentCoreMock.mockResolvedValueOnce({ ...core(1), document: { ...core(1).document, title: 'External title', modified: 'v2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Retry metadata save' }));
    await screen.findByText('Paperless changed while you were reviewing');
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
  });

  it('exports sensitive recovery evidence without unlocking or resubmitting an unknown save', async () => {
    saveDocumentMock.mockRejectedValueOnce(new Error('Connection lost'));
    renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Export this draft' } });
    await screen.findByText('Connection lost', {}, { timeout: 3000 });
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:recovery');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Download sensitive recovery evidence' }));
      const blob = createUrl.mock.calls[0][0] as Blob;
      const text = await readBlobText(blob);
      const exported = JSON.parse(text);
      expect(exported.documentId).toBe(1);
      expect(exported.snapshot.draft.title).toBe('Export this draft');
      expect(exported.snapshot.uncertain).not.toBeNull();
      expect(exported.evidence['owl:inbox-metadata-draft:1']).toContain('Export this draft');
      expect(exported.warning).toContain('unknown save is not successful');
      const anchor = click.mock.instances[0];
      expect(anchor).toBeInstanceOf(HTMLAnchorElement);
      if (!(anchor instanceof HTMLAnchorElement)) throw new Error('Recovery download did not create an anchor.');
      expect(anchor.download).toBe('owl-metadata-recovery-1.json');
      expect(screen.getByRole('button', { name: 'Save & file' })).toBeDisabled();
      expect(saveDocumentMock).toHaveBeenCalledTimes(1);
    } finally {
      click.mockRestore();
      createUrl.mockRestore();
    }
  });

  it('keeps archived recovery evidence accessible after a clean save, warning dismissal, and reload', async () => {
    saveDocumentMock.mockRejectedValueOnce(new Error('Connection lost'));
    const first = renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Recovered draft' } });
    await screen.findByText('Connection lost', {}, { timeout: 3000 });
    fireEvent.click(screen.getByRole('button', { name: 'Administrator-assisted recovery' }));
    fireEvent.change(screen.getByLabelText('Administrator recovery confirmation'), {
      target: { value: 'An administrator has stopped and drained all previous writes to this document.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retain draft for a new review' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Retry metadata save' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save & file' })).toBeEnabled());
    const archiveKey = Object.keys(window.sessionStorage).find((key) => key.startsWith('owl:inbox-metadata-manual-recovery:1:'));
    if (!archiveKey) throw new Error('Recovery archive was not retained.');
    const archived = window.sessionStorage.getItem(archiveKey);
    const warning = screen.getByText(/The previous save outcome is still unknown/);
    fireEvent.click(within(warning).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(window.sessionStorage.getItem('owl:inbox-metadata-draft:1')).toBeNull());
    expect(screen.getByRole('button', { name: 'Download sensitive recovery evidence' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem(archiveKey)).toBe(archived);
    const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:archive');
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      fireEvent.click(screen.getByRole('button', { name: 'Download sensitive recovery evidence' }));
      const exported = JSON.parse(await readBlobText(createUrl.mock.calls[0][0] as Blob));
      expect(exported.evidence[archiveKey]).toBe(archived);
    } finally {
      click.mockRestore();
      createUrl.mockRestore();
    }
    first.unmount();
    renderPage('/inbox?document=1');
    await screen.findByLabelText('Title');
    expect(screen.getByRole('button', { name: 'Download sensitive recovery evidence' })).toBeInTheDocument();
    expect(window.sessionStorage.getItem(archiveKey)).toBe(archived);
    expect(screen.queryByText(/a metadata draft needing attention/)).not.toBeInTheDocument();
  });

  it('preserves an unconfirmed draft when cycling and locks writes on return', async () => {
    saveDocumentMock.mockRejectedValueOnce(new Error('Connection lost'));
    renderPage('/inbox?document=1');
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'Keep my draft' } });
    expect(await screen.findByText('Connection lost', {}, { timeout: 3000 })).toBeInTheDocument();
    expect(title).toHaveValue('Keep my draft');
    expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled();
    const saved = window.sessionStorage.getItem('owl:inbox-metadata-draft:1');
    expect(saved).toContain('Keep my draft');
    expect(saved).toContain('"uncertain"');
    expect(screen.queryByRole('button', { name: 'Check metadata save' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
    expect(screen.getByText('Metadata draft needs attention')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Document 1/ }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Keep my draft'));
    expect(screen.getByRole('button', { name: 'Save & file' })).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    expect(screen.getByText(/Resolve the metadata save before making other changes/)).toBeInTheDocument();
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
  });

  it('allows correcting metadata after a definite validation rejection', async () => {
    saveDocumentMock.mockRejectedValueOnce(new ApiError('Invalid value', 422));
    renderPage('/inbox?document=1');
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'Invalid' } });
    expect(await screen.findByText('Invalid value')).toBeInTheDocument();
    fireEvent.change(title, { target: { value: 'Corrected' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(2), { timeout: 3000 });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled());
  });

  it('recovers a draft after leaving without silently resubmitting an uncertain write', async () => {
    saveDocumentMock.mockImplementationOnce(() => new Promise(() => {}));
    const first = renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Recover me' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    fireEvent(window, new Event('beforeunload', { cancelable: true }));
    first.unmount();
    renderPage('/inbox?document=1');
    expect(await screen.findByLabelText('Title')).toHaveValue('Recover me');
    expect(await screen.findByText(/Saving metadata|Metadata not saved/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled();
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
  });

  it('warns when the browser cannot retain an unsaved draft', async () => {
    const storage = window.sessionStorage;
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: { getItem: () => null, removeItem: () => {}, setItem: () => { throw new Error('Storage unavailable'); } },
    });
    try {
      saveDocumentMock.mockImplementationOnce(() => new Promise(() => {}));
      renderPage('/inbox?document=1');
      fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Draft title' } });
      expect(await screen.findByText(/Draft recovery is unavailable/)).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
      expect(await screen.findByText(/could not be preserved/)).toBeInTheDocument();
      expect(screen.getByLabelText('Title')).toHaveValue('Draft title');
    } finally {
      Object.defineProperty(window, 'sessionStorage', { configurable: true, value: storage });
    }
  });

  it('preserves later edits when an in-flight save completes after cycling away', async () => {
    let finish!: (value: unknown) => void;
    saveDocumentMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderPage('/inbox?document=1');
    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'First edit' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    fireEvent.change(title, { target: { value: 'Later edit' } });
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
    await act(async () => finish({ document: { modified: 'revision-2' }, filed: false }));
    expect(screen.getByLabelText('Title')).toHaveValue('Document 2');
    await waitFor(() => {
      const saved = JSON.parse(window.sessionStorage.getItem('owl:inbox-metadata-draft:1') || '{}');
      expect(saved.uncertain).toBeFalsy();
      expect(saved.draft.title).toBe('Later edit');
      expect(saved.storedBaseline.title).toBe('First edit');
    });

    fireEvent.click(screen.getByRole('button', { name: /Document 1/ }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Later edit'));
  });

  it('does not overwrite a changed recovery draft when navigating', async () => {
    saveDocumentMock.mockImplementationOnce(() => new Promise(() => {}));
    renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'My draft' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    const key = 'owl:inbox-metadata-draft:1';
    const competing = JSON.parse(window.sessionStorage.getItem(key) || '{}');
    competing.draft.title = 'Competing draft';
    const raw = JSON.stringify(competing);
    window.sessionStorage.setItem(key, raw);
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    expect(await screen.findByText(/could not be preserved/)).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toHaveValue('My draft');
    expect(window.sessionStorage.getItem(key)).toBe(raw);
  });

  it('clears the pending indicator after a definitive late save without further edits', async () => {
    let finish!: (value: unknown) => void;
    saveDocumentMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Saved while away' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
    await act(async () => finish({ document: { modified: 'revision-2' }, filed: false }));
    await waitFor(() => expect(window.sessionStorage.getItem('owl:inbox-metadata-draft:1')).toBeNull());
    expect(screen.queryByText('Metadata draft needs attention')).not.toBeInTheDocument();
  });

  it('keeps the draft after a definitive rejection arrives on another document', async () => {
    let reject!: (reason: unknown) => void;
    saveDocumentMock.mockImplementationOnce(() => new Promise((_resolve, rejectPromise) => { reject = rejectPromise; }));
    renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Needs correction' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
    await act(async () => reject(new ApiError('Invalid title', 422)));
    expect(screen.getByLabelText('Title')).toHaveValue('Document 2');
    fireEvent.click(screen.getByRole('button', { name: /Document 1/ }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Needs correction'));
    expect(await screen.findByText('Invalid title')).toBeInTheDocument();
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
  });

  it('retains divergent recovery versions and blocks writes after a reload', async () => {
    let finish!: (value: unknown) => void;
    saveDocumentMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const first = renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Sent title' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
    const key = 'owl:inbox-metadata-draft:1';
    const competing = JSON.parse(window.sessionStorage.getItem(key) || '{}');
    competing.draft.title = 'Competing draft';
    const raw = JSON.stringify(competing);
    window.sessionStorage.setItem(key, raw);
    await act(async () => finish({ document: { modified: 'revision-2' }, filed: false }));
    await waitFor(() => expect(window.sessionStorage.getItem('owl:inbox-metadata-lock:1')).not.toBeNull());
    expect(window.sessionStorage.getItem(key)).toBe(raw);
    first.unmount();
    renderPage('/inbox?document=1');
    await waitFor(() => expect(screen.getByText('Metadata recovery locked')).toBeInTheDocument());
    expect(await screen.findByLabelText('Title')).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save & file' })).toBeDisabled();
    expect(window.sessionStorage.getItem(key)).toBe(raw);
    expect(saveDocumentMock).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
  });

  it('prevents leaving a recovery lock until its evidence can be stored', async () => {
    let finish!: (value: unknown) => void;
    saveDocumentMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Sent title' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
    const key = 'owl:inbox-metadata-draft:1';
    const competing = JSON.parse(window.sessionStorage.getItem(key) || '{}');
    competing.draft.title = 'Competing draft';
    window.sessionStorage.setItem(key, JSON.stringify(competing));
    const storage = window.sessionStorage;
    const setItem = vi.fn((name: string, value: string) => {
      if (name === 'owl:inbox-metadata-lock:1') throw new Error('Storage unavailable');
      storage.setItem(name, value);
    });
    Object.defineProperty(window, 'sessionStorage', {
      configurable: true,
      value: {
        get length() { return storage.length; },
        getItem: (name: string) => storage.getItem(name),
        key: (index: number) => storage.key(index),
        removeItem: (name: string) => storage.removeItem(name),
        setItem,
      },
    });
    try {
      await act(async () => finish({ document: { modified: 'revision-2' }, filed: false }));
      await waitFor(() => expect(setItem).toHaveBeenCalledWith('owl:inbox-metadata-lock:1', expect.any(String)));
      expect(window.sessionStorage.getItem('owl:inbox-metadata-lock:1')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /Document 1/ }));
      await screen.findByText('Metadata recovery locked');
      await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Sent title'));
      expect(screen.getByLabelText('Title')).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Next document' })).toBeEnabled();
      fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
      expect(await screen.findByText(/Restore browser storage before moving/)).toBeInTheDocument();
    } finally {
      Object.defineProperty(window, 'sessionStorage', { configurable: true, value: storage });
    }
    fireEvent.click(screen.getByRole('button', { name: 'Next document' }));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
    expect(window.sessionStorage.getItem('owl:inbox-metadata-lock:1')).not.toBeNull();
  });

  it('keeps a document locked when its recovery evidence is unreadable', async () => {
    window.sessionStorage.setItem('owl:inbox-metadata-lock:1', 'invalid');
    renderPage('/inbox?document=1');
    expect(await screen.findByText(/Document metadata unavailable/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Delete' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Save & file' })).toBeDisabled();
    fireEvent.click(screen.getByRole('tab', { name: 'Related' }));
    expect(screen.getByText(/Resolve the metadata save before making other changes/)).toBeInTheDocument();
    expect(window.sessionStorage.getItem('owl:inbox-metadata-lock:1')).toBe('invalid');
  });

  it('ignores a late analysis refresh after moving to another document', async () => {
      let finish!: (value: ReturnType<typeof core>) => void;
      let calls = 0;
      documentCoreMock.mockImplementation((id: number) => {
        if (id !== 1) return Promise.resolve(core(id));
        calls += 1;
        if (calls === 1) return Promise.resolve({ ...core(1), analysis: { ...core(1).analysis, status: 'reanalyzing' } });
        return new Promise((resolve) => { finish = resolve; });
      });
      renderPage('/inbox?document=1');
      await screen.findByText('Reanalyzing');
      await waitFor(() => expect(calls).toBe(2), { timeout: 3000 });
      fireEvent.click(screen.getByRole('button', { name: /Document 2/ }));
      await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue('Document 2'));
      await act(async () => finish(core(1)));
      expect(screen.getByLabelText('Title')).toHaveValue('Document 2');
  });

  it('keeps the editor revision when analysis polling observes an external edit', async () => {
    let calls = 0;
    documentCoreMock.mockImplementation((id: number) => {
      calls += 1;
      if (calls === 1) return Promise.resolve({ ...core(id), analysis: { ...core(id).analysis, status: 'reanalyzing' } });
      return Promise.resolve({
        ...core(id),
        document: { ...core(id).document, title: 'External title', modified: 'revision-external' },
      });
    });
    renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'My title' } });
    await screen.findByText('Fresh', {}, { timeout: 3000 });
    expect(screen.getByLabelText('Title')).toHaveValue('My title');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledWith(1, expect.objectContaining({
      expected_modified: 'revision-1',
      base_metadata: { title: 'Document 1' },
      metadata: { title: 'My title' },
    })));
  });

  it('reports an analysis refresh failure and allows retry', async () => {
      let calls = 0;
      documentCoreMock.mockImplementation((id: number) => {
        calls += 1;
        if (calls === 1) return Promise.resolve({ ...core(id), analysis: { ...core(id).analysis, status: 'reanalyzing' } });
        if (calls === 2) return Promise.reject(new Error('Connection lost'));
        return Promise.resolve(core(id));
      });
      renderPage('/inbox?document=1');
      expect(await screen.findByText(/Could not check analysis: Connection lost/, {}, { timeout: 3000 })).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Retry analysis status' }));
      expect(await screen.findByText('Fresh', {}, { timeout: 3000 })).toBeInTheDocument();
  });

  it('labels the explicit control Analyze when no prior analysis exists', async () => {
    documentCoreMock.mockResolvedValue({
      ...core(1),
      analysis: {
        ...core(1).analysis,
        status: 'not_analyzed',
        available: false,
        evaluated_source_fingerprint: null,
        evaluated_at: null,
      },
    });

    renderPage();

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Analyze' })).toBeEnabled();
    });
    expect((await screen.findByText('Not analyzed')).closest('[role="status"]')).toBeInTheDocument();
  });

  it('finds an existing series member explicitly and adds both documents without a pairwise link', async () => {
    const series = { id: 'series-1', name: 'Monthly utility', document_ids: [7], source_correspondent_id: 1 };
    seriesPeriodsMock.mockResolvedValue([{
      id: 'oct', period_key: '2026-10', series_id: 'e1', series_name: 'Monthly utility',
      due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [],
    }]);
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    seriesSuggestionsMock.mockResolvedValue({ candidates: [{ series_id: 'series-1', fingerprint: 'f', reasons: ['Same document type and title pattern'], evidence_document: { id: 7, title: 'September utility statement', created: '2026-09-14' } }], limited: false });
    recentSeriesDocumentsMock.mockResolvedValue([{ id: 7, title: 'September utility statement', created: '2026-09-14' }]);
    addSeriesMembersMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: {
          id: 7,
          title: 'September utility statement',
          created: '2026-09-14',
          correspondent_name: 'Example Co',
          document_type_name: 'Bill',
          thumbnail_url: '/thumb/7',
          preview_url: '/preview/7',
        },
        suggested: true,
        recommendation: {
          source_document_id: 1,
          target_document_id: 7,
          relationship_type: 'same_sequence',
          confidence: 0.58,
          reason_codes: ['correspondent_match', 'document_type_match'],
          priority_adjustment: 0,
          priority_explanation: 'No relationship priority adjustment',
        },
      }],
      query: '',
    });
    renderPage('/inbox?document=1&tab=related');

    const suggestion = (await screen.findByText(/Possible series:/)).closest('.intake-series-suggestion') as HTMLElement;
    expect(suggestion).toHaveTextContent('Monthly utility');
    expect(within(suggestion).queryByRole('radio')).not.toBeInTheDocument();
    fireEvent.click(within(suggestion).getByText('Choose a period with membership'));
    expect(await within(suggestion).findByText('Date suggestion')).toBeInTheDocument();
    expect(within(suggestion).getByRole('radio', { name: /2026-10/ })).not.toBeChecked();
    const recent = await screen.findByLabelText('Recent series documents');
    expect(within(recent).getByRole('button', { name: /September utility statement/ })).toBeInTheDocument();
    expect(screen.getByLabelText('Relationship type for September utility statement')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Find related' }));
    fireEvent.change(screen.getByLabelText('Search Paperless documents'), { target: { value: 'September' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const search = screen.getByRole('region', { name: 'Add a related document' });
    await waitFor(() => expect(within(search).getByLabelText('Recurring series for September utility statement')).toHaveValue('series-1'));
    fireEvent.click(within(search).getByRole('button', { name: 'Add to series' }));
    await waitFor(() => expect(addSeriesMembersMock).toHaveBeenCalledWith('series-1', [1, 7]));
    expect(createRelationshipMock).not.toHaveBeenCalled();
    expect(await screen.findByRole('link', { name: 'Monthly utility' })).toHaveAttribute('href', '#/coverage/series/series-1');
  });

  it('keeps a newly added series member available for other relationships', async () => {
    const series = { id: 'series-1', name: 'Monthly utility', document_ids: [], source_correspondent_id: 1 };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    addSeriesMembersMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: { id: 7, title: 'Unassigned statement', created: '2026-09-14', thumbnail_url: '/thumb/7', preview_url: '/preview/7' },
        suggested: true,
        recommendation: {
          source_document_id: 1, target_document_id: 7, relationship_type: 'same_sequence',
          confidence: 0.58, reason_codes: ['correspondent_match'], priority_adjustment: 0, priority_explanation: '',
        },
      }],
    });
    renderPage('/inbox?document=1&tab=related');
    const type = await screen.findByLabelText('Relationship type for Unassigned statement');
    fireEvent.click(type);
    fireEvent.click(screen.getByRole('button', { name: 'Add to recurring series' }));
    fireEvent.change(screen.getByLabelText('Recurring series for Unassigned statement'), { target: { value: 'series-1' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add to series' }));
    await waitFor(() => expect(addSeriesMembersMock).toHaveBeenCalledWith('series-1', [1, 7]));
    expect(screen.getByLabelText('Relationship type for Unassigned statement')).toBeInTheDocument();
  });

  it('links an other related document without creating series membership', async () => {
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: { id: 7, title: 'Correspondence', thumbnail_url: '/thumb/7', preview_url: '/preview/7' },
        suggested: true,
        recommendation: {
          source_document_id: 1, target_document_id: 7, relationship_type: 'supports',
          confidence: 0.35, reason_codes: [], priority_adjustment: 0, priority_explanation: '',
        },
      }],
    });
    createRelationshipMock.mockResolvedValue({ created: true });
    renderPage('/inbox?document=1&tab=related');
    fireEvent.click(await screen.findByLabelText('Relationship type for Correspondence'));
    fireEvent.click(screen.getByRole('button', { name: 'Related document' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add link' }));
    await waitFor(() => expect(createRelationshipMock).toHaveBeenCalledWith(
      expect.objectContaining({ source_document_id: 1, target_document_id: 7, relationship_type: 'related' }),
    ));
    expect(addSeriesMembersMock).not.toHaveBeenCalled();
  });

  it('shows recent series members with a preview and excludes the current document', async () => {
    seriesPeriodsMock.mockResolvedValue([{
      id: 'oct', period_key: '2026-10', series_id: 'e1', series_name: 'Monthly utility',
      due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [],
    }]);
    seriesContextMock.mockResolvedValue({
      correspondent_id: 1,
      series: [{ id: 'series-1', name: 'Monthly utility', document_ids: [1, 7] }],
    });
    recentSeriesDocumentsMock.mockResolvedValue([
      { id: 1, title: 'Current statement', created: '2026-10-14' },
      { id: 7, title: 'Previous statement', created: '2026-09-14' },
      { id: 8, title: 'Undated statement', created: null },
    ]);
    renderPage('/inbox?document=1&tab=related');
    expect(await screen.findByText(/In series:/)).toHaveTextContent('Monthly utility');
    expect(await screen.findByRole('radio', { name: /2026-10.*missing.*Possible match/i })).not.toBeChecked();
    expect(screen.getByText('Recent documents (not coverage)')).toBeInTheDocument();
    const recent = await screen.findByLabelText('Recent series documents');
    expect(within(recent).queryByText(/Current statement/)).not.toBeInTheDocument();
    const previous = within(recent).getByRole('button', { name: /View Previous statement/ });
    expect(previous).toHaveTextContent(new Date('2026-09-14T00:00:00').toLocaleDateString());
    expect(previous).not.toHaveTextContent('Previous statement');
    expect(previous).toHaveAttribute('title', 'Previous statement');
    expect(within(recent).getByRole('button', { name: /View Undated statement/ })).toHaveTextContent('Undated #8');
    fireEvent.click(previous);
    await waitFor(() => expect(fetch).toHaveBeenCalledWith(
      '/api/statements/documents/7/preview', expect.objectContaining({ signal: expect.any(AbortSignal) }),
    ));
  });

  it('lets the user confirm the suggested series for the current document', async () => {
    const series = { id: 's1', name: 'Monthly utility', document_ids: [7] };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    seriesSuggestionsMock.mockResolvedValue({ candidates: [{ series_id: 's1', fingerprint: 'f', reasons: ['Matching masked account identifier'], evidence_document: { id: 7, title: 'Prior bill', created: '2026-09-14' } }], limited: false });
    addSeriesMembersMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    confirmSeriesSuggestionMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: { id: 7, title: 'Prior bill', created: '2026-09-14', thumbnail_url: '/thumb/7', preview_url: '/preview/7' },
        suggested: true,
        recommendation: {
          source_document_id: 1, target_document_id: 7, relationship_type: 'same_sequence',
          confidence: 0.6, reason_codes: ['correspondent_match'], priority_adjustment: 0, priority_explanation: '',
        },
      }],
    });
    renderPage('/inbox?document=1&tab=related');
    await screen.findByText(/Possible series:/);
    fireEvent.click(screen.getByRole('button', { name: 'Confirm membership in Monthly utility' }));
    await waitFor(() => expect(confirmSeriesSuggestionMock).toHaveBeenCalledWith(1, 's1', 'f'));
    expect(await screen.findByText(/In series:/)).toHaveTextContent('Monthly utility');
    expect(createRelationshipMock).not.toHaveBeenCalled();
    expect(previewTitleReviewMock).not.toHaveBeenCalled();
  });

  it.each(['suggested', 'chosen'])('shows a title suggestion after %s series membership without changing the title', async (path) => {
    const series = { id: 's1', name: 'Monthly utility', document_ids: [7],
      schedule: { status: 'confirmed', expectation_mode: 'recurring', title_convention: { template: '{series}' } } };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    seriesSuggestionsMock.mockResolvedValue({ candidates: [{ series_id: 's1', fingerprint: 'f', reasons: ['Same type'],
      evidence_document: { id: 7, title: 'Prior bill', created: '2026-09-14' } }], limited: false });
    confirmSeriesSuggestionMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    addSeriesMembersMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    previewTitleReviewMock.mockResolvedValue({ findings: [
      { operation: { document_id: 7 }, proposed: { title: 'Another title' }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [] },
      { operation: { document_id: 1 }, proposed: { title: 'Monthly utility - October' }, violations: ['title_mismatch'], unresolved_violations: [], missing_title_fields: [] },
    ] });
    renderPage('/inbox?document=1&tab=related');
    if (path === 'suggested') {
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership in Monthly utility' }));
    } else {
      fireEvent.click(await screen.findByText('Choose another series'));
      fireEvent.change(await screen.findByLabelText('Recurring series for current document'), { target: { value: 's1' } });
      fireEvent.click(screen.getByRole('button', { name: 'Confirm membership' }));
    }
    expect(await screen.findByText('Monthly utility - October')).toBeInTheDocument();
    expect(previewTitleReviewMock).toHaveBeenCalledWith('s1');
    expect(screen.getByText('Review titles in Monthly utility')).toHaveAttribute('href', '#/coverage/series/s1');
    expect(saveDocumentMock).not.toHaveBeenCalled();
  });

  it('refreshes an incomplete title suggestion after confirming the period', async () => {
    const series = { id: 's1', name: 'Monthly utility', document_ids: [7],
      schedule: { status: 'confirmed', expectation_mode: 'recurring', title_convention: { template: '{period}' } } };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    seriesSuggestionsMock.mockResolvedValue({ candidates: [{ series_id: 's1', fingerprint: 'f', reasons: ['Same type'],
      evidence_document: { id: 7, title: 'Prior bill', created: '2026-09-14' } }], limited: false });
    confirmSeriesSuggestionMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    const period = { id: 'oct', period_key: '2026-10', series_id: 's1', series_name: series.name,
      due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] };
    seriesPeriodsMock.mockResolvedValue([period]);
    confirmPeriodMock.mockResolvedValue(period);
    previewTitleReviewMock.mockResolvedValueOnce({ findings: [{
      operation: { document_id: 1 }, proposed: { title: 'Document 1' }, violations: ['title_missing_fields'],
      unresolved_violations: ['title_missing_fields'], missing_title_fields: ['period'],
    }] }).mockResolvedValue({ findings: [{
      operation: { document_id: 1 }, proposed: { title: '2026-10' }, violations: ['title_mismatch'],
      unresolved_violations: [], missing_title_fields: [],
    }] });
    renderPage('/inbox?document=1&tab=related');
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership in Monthly utility' }));
    expect(await screen.findByText(/Series title suggestion needs period/)).toBeInTheDocument();
    expect(await screen.findByText(/In series:/)).toHaveTextContent('Monthly utility');
    fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm period match' }));
    expect(await screen.findByText('2026-10', { selector: 'strong' })).toBeInTheDocument();
  });

  it('suggests the title after confirming membership and period together', async () => {
    const series = { id: 's1', name: 'Monthly utility', document_ids: [7],
      schedule: { status: 'confirmed', expectation_mode: 'recurring', title_convention: { template: '{period}' } } };
    const period = { id: 'oct', period_key: '2026-10', series_id: 's1', series_name: series.name,
      due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    seriesSuggestionsMock.mockResolvedValue({ candidates: [{ series_id: 's1', fingerprint: 'f', reasons: ['Same type'],
      evidence_document: { id: 7, title: 'Prior bill', created: '2026-09-14' } }], limited: false });
    confirmSeriesSuggestionMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    seriesPeriodsMock.mockResolvedValue([period]);
    confirmPeriodMock.mockResolvedValue(period);
    previewTitleReviewMock.mockResolvedValue({ findings: [{
      operation: { document_id: 1 }, proposed: { title: 'October utility' }, violations: ['title_mismatch'],
      unresolved_violations: [], missing_title_fields: [],
    }] });
    renderPage('/inbox?document=1&tab=related');
    fireEvent.click(await screen.findByText('Choose a period with membership'));
    fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership and period' }));
    expect(await screen.findByText('October utility')).toBeInTheDocument();
    expect(confirmPeriodMock).toHaveBeenCalledTimes(1);
    expect(previewTitleReviewMock).toHaveBeenCalledWith('s1');
  });

  it.each([false, true])('confirms membership and period and preserves retry when period fails: %s', async (failPeriod) => {
    const series = { id: 's1', name: 'Monthly utility', document_ids: [7] };
    const period = { id: 'oct', period_key: '2026-10', series_id: 's1', series_name: series.name,
      due_end: '2026-10-31', state: 'missing', fulfilled_document_id: null, period_document_ids: [] };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    seriesSuggestionsMock.mockResolvedValue({ candidates: [{ series_id: 's1', fingerprint: 'f', reasons: ['Same type'],
      evidence_document: { id: 7, title: 'Prior bill', created: '2026-09-14' } }], limited: false });
    confirmSeriesSuggestionMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    seriesPeriodsMock.mockResolvedValue([period]);
    if (failPeriod) confirmPeriodMock.mockRejectedValueOnce(new Error('Period changed.'));
    else confirmPeriodMock.mockResolvedValueOnce(period);
    renderPage('/inbox?document=1&tab=related');
    fireEvent.click(await screen.findByText('Choose a period with membership'));
    fireEvent.click(await screen.findByRole('radio', { name: /2026-10/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Confirm membership and period' }));
    await waitFor(() => expect(confirmPeriodMock).toHaveBeenCalledTimes(1));
    expect(await screen.findByText(/In series:/)).toHaveTextContent('Monthly utility');
    expect(confirmSeriesSuggestionMock).toHaveBeenCalledTimes(1);
    if (failPeriod) {
      expect(await screen.findByText(/Membership saved, but the period confirmation could not be verified/)).toHaveTextContent('Period changed.');
      expect(await screen.findByRole('radio', { name: /2026-10/ })).toBeChecked();
      confirmPeriodMock.mockResolvedValueOnce(period);
      fireEvent.click(await screen.findByRole('button', { name: 'Confirm period match' }));
      await waitFor(() => expect(confirmPeriodMock).toHaveBeenCalledTimes(2));
      expect(confirmSeriesSuggestionMock).toHaveBeenCalledTimes(1);
    } else {
      expect(await screen.findByText(/confirmed period 2026-10/)).toBeInTheDocument();
    }
  });

  it('surfaces and retries recent series history failures', async () => {
    seriesContextMock.mockResolvedValue({
      correspondent_id: 1,
      series: [{ id: 's1', name: 'Monthly utility', document_ids: [1, 7] }],
    });
    recentSeriesDocumentsMock.mockRejectedValueOnce(new Error('Paperless unavailable'))
      .mockResolvedValue([{ id: 7, title: 'Prior bill', created: '2026-09-14' }]);
    renderPage('/inbox?document=1&tab=related');
    expect(await screen.findByText(/Recent series documents unavailable: Paperless unavailable/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('button', { name: /Prior bill/ })).toBeInTheDocument();
  });

  it('does not suggest a series when matching documents belong to different series', async () => {
    seriesContextMock.mockResolvedValue({
      correspondent_id: 1,
      series: [
        { id: 's1', name: 'Account one', document_ids: [7] },
        { id: 's2', name: 'Account two', document_ids: [8] },
      ],
    });
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [7, 8].map((id) => ({
        document: { id, title: `Statement ${id}`, created: '2026-09-14', thumbnail_url: `/thumb/${id}`, preview_url: `/preview/${id}` },
        suggested: true,
        recommendation: {
          source_document_id: 1, target_document_id: id, relationship_type: 'same_sequence',
          confidence: 0.6, reason_codes: ['correspondent_match'], priority_adjustment: 0, priority_explanation: '',
        },
      })),
    });
    renderPage('/inbox?document=1&tab=related');
    expect(await screen.findByLabelText('Relationship type for Statement 7')).toBeInTheDocument();
    expect(screen.getByLabelText('Relationship type for Statement 8')).toBeInTheDocument();
    expect(screen.queryByText(/Possible series:/)).not.toBeInTheDocument();
    expect(recentSeriesDocumentsMock).not.toHaveBeenCalled();
  });

  it('does not suggest a recurring series for the same invoice number', async () => {
    seriesContextMock.mockResolvedValue({
      correspondent_id: 1,
      series: [{ id: 'series-1', name: 'Monthly utility', document_ids: [7] }],
    });
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: { id: 7, title: 'Invoice copy', created: '2026-09-14', thumbnail_url: '/thumb/7', preview_url: '/preview/7' },
        suggested: true,
        recommendation: {
          source_document_id: 1, target_document_id: 7, relationship_type: 'same_sequence',
          confidence: 0.7, reason_codes: ['invoice_number_match'], priority_adjustment: 0, priority_explanation: '',
        },
      }],
    });
    renderPage('/inbox?document=1&tab=related');
    fireEvent.click(await screen.findByRole('button', { name: 'Find related' }));
    fireEvent.change(screen.getByLabelText('Search Paperless documents'), { target: { value: 'Invoice copy' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    const search = screen.getByRole('region', { name: 'Add a related document' });
    expect(await within(search).findByRole('button', { name: 'Add link' })).toBeDisabled();
    fireEvent.click(await screen.findByText('Choose another series'));
    await screen.findByRole('link', { name: 'Open correspondent workspace' });
    expect(screen.queryByText(/Possible series:/)).not.toBeInTheDocument();
    expect(within(search).getByRole('button', { name: 'Add link' })).toBeDisabled();
  });

  it('surfaces a conflicting series membership without creating a relationship', async () => {
    seriesContextMock.mockResolvedValue({
      correspondent_id: 1,
      series: [{ id: 'series-1', name: 'Monthly utility', document_ids: [7] }],
    });
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: { id: 7, title: 'September statement', created: '2026-09-14', thumbnail_url: '/thumb/7', preview_url: '/preview/7' },
        suggested: true,
        recommendation: {
          source_document_id: 1, target_document_id: 7, relationship_type: 'same_sequence',
          confidence: 0.58, reason_codes: ['correspondent_match'], priority_adjustment: 0, priority_explanation: '',
        },
      }],
    });
    addSeriesMembersMock.mockRejectedValue(new Error('A selected document already belongs to another reviewed series.'));
    renderPage('/inbox?document=1&tab=related');
    fireEvent.click(await screen.findByRole('button', { name: 'Find related' }));
    fireEvent.change(screen.getByLabelText('Search Paperless documents'), { target: { value: 'September' } });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Add to series' }));
    expect(await screen.findByText(/already belongs to another reviewed series/)).toBeInTheDocument();
    expect(createRelationshipMock).not.toHaveBeenCalled();
  });

  it('lets an existing pairwise link be added to a reviewed series without removing it', async () => {
    const series = { id: 'series-1', name: 'Monthly utility', document_ids: [7] };
    seriesContextMock.mockResolvedValue({ correspondent_id: 1, series: [series] });
    addSeriesMembersMock.mockResolvedValue({ ...series, document_ids: [1, 7] });
    documentRelationshipsMock.mockResolvedValue({
      relationships: [{
        id: 'old-link', source_document_id: 1, target_document_id: 7,
        relationship_type: 'same_sequence', direction: 'outgoing', reason_codes: [],
        related_document: { id: 7, title: 'Linked statement', thumbnail_url: '/thumb/7' },
      }],
    });
    renderPage('/inbox?document=1&tab=related');
    expect(await screen.findByText(/Legacy pairwise link; not reviewed series membership/)).toBeInTheDocument();
    await waitFor(() => expect(screen.getByLabelText('Recurring series for linked Linked statement')).toHaveValue('series-1'));
    fireEvent.click(screen.getByRole('button', { name: 'Add both to series' }));
    await waitFor(() => expect(addSeriesMembersMock).toHaveBeenCalledWith('series-1', [1, 7]));
    expect(removeRelationshipMock).not.toHaveBeenCalled();
  });

  it('offers to complete an obligation after manually linking payment evidence', async () => {
    relationshipCandidatesMock.mockResolvedValue({
      candidates: [{
        document: {
          id: 7,
          title: 'Payment receipt 4826',
          created: '2026-09-14',
          correspondent_name: 'Example Co',
          document_type_name: 'Receipt',
          thumbnail_url: '/thumb/7',
          preview_url: '/preview/7',
        },
        suggested: true,
        recommendation: {
          source_document_id: 7,
          target_document_id: 1,
          relationship_type: 'supports',
          confidence: 0.9,
          reason_codes: ['payment_evidence', 'title_reference_match'],
          priority_adjustment: 0,
          priority_explanation: 'No relationship priority adjustment',
        },
      }],
      query: '',
    });
    createPaymentEvidenceMock.mockResolvedValue({
      completion_offer: {
        action_id: 12,
        action_title: 'Pay invoice 4826',
        action_version: 4,
        reason: 'Payment receipt #7 matches this obligation.',
      },
    });
    updateActionMock.mockResolvedValue({ id: 12, status: 'completed', version: 5 });
    renderPage('/inbox?document=1&tab=related');

    fireEvent.click(await screen.findByRole('button', { name: 'Add link' }));

    await waitFor(() => expect(createPaymentEvidenceMock).toHaveBeenCalledWith({
      left_document_id: 1,
      right_document_id: 7,
    }));
    expect(screen.getByText('Would you like to mark “Pay invoice 4826” done?')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Mark obligation done' }));
    await waitFor(() => expect(updateActionMock).toHaveBeenCalledWith('12', {
      version: 4,
      status: 'completed',
    }));
  });

  it('uses Paperless tag colors inside one combined tag control', async () => {
    documentCoreMock.mockResolvedValue({
      ...core(1),
      taxonomies: {
        ...core(1).taxonomies,
        tags: [{ id: 1, name: 'Inbox', colour: '#1f6feb' }],
      },
    });
    renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Edit Tags: Inbox' }));
    const tag = screen.getByText('Inbox');
    expect(tag.closest('.tag-pill')).toHaveStyle({ backgroundColor: '#1f6feb', color: '#ffffff' });
    expect(tag.closest('.tag-select')).not.toBeNull();
    expect(screen.getByRole('combobox', { name: 'Add tag' })).toBeInTheDocument();
  });

  it('formats document amounts as currency', async () => {
    documentCoreMock.mockResolvedValue({
      ...core(1),
      document: {
        ...core(1).document,
        review_fields: [{
          field: 10,
          name: 'Document Amount',
          value: 1234.5,
          data_type: 'float',
          editable: true,
          audit: false,
        }],
      },
    });
    renderPage();

    expect(await screen.findByLabelText('Document Amount')).toHaveValue('$1,234.50');
  });

  it('updates extracted metadata and the source revision after refreshing analysis', async () => {
    const refreshedCore = {
      ...core(1),
      document: {
        ...core(1).document,
        modified: 'revision-1-refreshed',
        review_fields: [{
          field: 10,
          field_key: 'document_amount',
          name: 'Document Amount',
          value: 520,
          data_type: 'float',
          editable: true,
          audit: false,
        }],
      },
    };
    refreshMock.mockResolvedValue({
      core: refreshedCore,
      actions: {
        actions: [],
        ocr_quality: { quality_score: 90, quality_band: 'green', poor_quality: false },
      },
      suggestions: [],
      suggestion_sources: {
        paperless_ml: { available: true },
        paperless_ai: { available: true },
      },
    });
    renderPage();

    const refresh = await screen.findByRole('button', { name: 'Re-evaluate' });
    await waitFor(() => expect(refresh).toBeEnabled());
    fireEvent.click(refresh);

    expect(await screen.findByLabelText('Document Amount')).toHaveValue('$520.00');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'Updated title' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledWith(
      1,
      expect.objectContaining({ expected_modified: 'revision-1-refreshed' }),
    ));
  });

  it('lets the operator select Paperless or OWL checks without losing edits or suggestions', async () => {
    renderPage();
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Unsaved title' } });
    const choice = screen.getByLabelText('Check with');
    fireEvent.change(choice, { target: { value: 'paperless' } });
    fireEvent.click(screen.getByRole('button', { name: 'Re-check metadata' }));
    await waitFor(() => expect(documentSuggestionsMock).toHaveBeenCalledWith(1, true));
    expect(screen.getByLabelText('Title')).toHaveValue('Unsaved title');
    expect(refreshMock).not.toHaveBeenCalled();

    fireEvent.change(choice, { target: { value: 'owl' } });
    fireEvent.click(screen.getByRole('button', { name: 'Re-check metadata' }));
    expect(refreshMock).not.toHaveBeenCalled();
    expect(await screen.findByText('Save or discard metadata changes before refreshing analysis.')).toBeInTheDocument();
  });

  it('runs Paperless AI independently without invoking OWL analysis', async () => {
    renderPage();
    await screen.findByLabelText('Title');
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'ai' } });
    fireEvent.click(screen.getByRole('button', { name: 'Re-check metadata' }));
    await waitFor(() => expect(documentSuggestionsMock).toHaveBeenCalledWith(1, true, 'ai'));
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('shows stale saved suggestions while requesting an independent ML refresh', async () => {
    documentSuggestionsMock.mockResolvedValue({
      suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Saved title', value: 'Saved title' }],
      suggestion_sources: { paperless_ai: { available: true } },
      cached: true, has_snapshot: true, stale: true,
    });

    renderPage();
    expect(await screen.findByText(/Saved Paperless suggestions may be out of date/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Saved title' })).toBeInTheDocument();
    expect(documentSuggestionsMock).toHaveBeenCalledWith(1);
    await waitFor(() => expect(documentSuggestionsMock).toHaveBeenCalledWith(1, true, 'ml', true));
  });

  it('keeps saved suggestions and editing available while ML runs, without requesting AI', async () => {
    let finish!: (value: unknown) => void;
    documentSuggestionsMock
      .mockResolvedValueOnce({
        suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Saved title', value: 'Saved title' }],
        dismissed_suggestions: [], suggestion_sources: { paperless_ai: { available: true, stale: false } },
        cached: true, has_snapshot: true, stale: false,
      })
      .mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    renderPage();
    expect(await screen.findByRole('button', { name: 'Saved title' })).toBeVisible();
    expect(await screen.findByText('Checking Paperless ML suggestions…')).toBeInTheDocument();
    expect(screen.getByLabelText('Title')).toBeEnabled();
    expect(documentSuggestionsMock).toHaveBeenCalledWith(1, true, 'ml', true);
    expect(refreshMock).not.toHaveBeenCalled();
    await act(async () => finish({
      suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Saved title', value: 'Saved title' }],
      dismissed_suggestions: [], suggestion_sources: {
        paperless_ml: { available: true, stale: false }, paperless_ai: { available: true, stale: false },
      }, cached: false, has_snapshot: true, stale: false,
    }));
    expect(screen.queryByText('Checking Paperless ML suggestions…')).not.toBeInTheDocument();
  });

  it('runs OWL alone without replacing Paperless suggestions', async () => {
    documentSuggestionsMock.mockResolvedValue({
      suggestions: [{ field: 'title', source: 'paperless_ai', name: 'Suggested title', value: 'Suggested title' }],
      suggestion_sources: { paperless_ai: { available: true } },
      cached: true,
      has_snapshot: true,
      stale: false,
    });
    refreshMock.mockResolvedValue({ core: core(1), actions: { actions: [] } });
    renderPage();
    expect(await screen.findByRole('button', { name: 'Suggested title' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'owl' } });
    fireEvent.click(screen.getByRole('button', { name: 'Re-check metadata' }));
    await waitFor(() => expect(refreshMock).toHaveBeenCalledWith(1, 'revision-1', false));
    expect(await screen.findByRole('button', { name: 'Suggested title' })).toBeInTheDocument();
  });

  it('marks saved suggestions stale when an OWL-only check changes the document', async () => {
    refreshMock.mockResolvedValue({
      core: { ...core(1), document: { ...core(1).document, modified: 'new-revision' } },
      actions: { actions: [] },
    });
    renderPage();
    expect(await screen.findByText('Showing saved Paperless suggestions.')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'owl' } });
    fireEvent.click(screen.getByRole('button', { name: 'Re-check metadata' }));
    expect(await screen.findByText(/Saved Paperless suggestions may be out of date/)).toBeInTheDocument();
    expect(documentSuggestionsMock).not.toHaveBeenCalledWith(1, true);
  });

  it('runs combined checks from the shared document details editor', async () => {
    const onSaved = vi.fn();
    refreshMock.mockResolvedValue({
      core: core(1),
      suggestions: [{ field: 'title', source: 'paperless_ai', name: 'New suggestion', value: 'New suggestion' }],
      suggestion_sources: { paperless_ai: { available: true } },
    });
    render(<DocumentDetailsEditor documentId={1} onDirtyChange={vi.fn()} onSaved={onSaved} />);
    const button = await screen.findByRole('button', { name: 'Re-check metadata' });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.change(screen.getByLabelText('Check with'), { target: { value: 'both' } });
    fireEvent.click(button);
    await waitFor(() => expect(refreshMock).toHaveBeenCalledWith(1, 'revision-1', true));
    expect(await screen.findByRole('button', { name: 'New suggestion' })).toBeInTheDocument();
    expect(onSaved).toHaveBeenCalled();
  });

  it('shows every warning when a save has multiple partial failures', async () => {
    saveDocumentMock.mockResolvedValueOnce({
      document: { modified: 'revision-2' },
      filed: false,
      warnings: [
        { message: 'Automatic reanalysis could not be scheduled.' },
        { message: 'Action Queue metadata could not be refreshed from Paperless.' },
      ],
    });
    renderPage();
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'New title' } });
    expect(await screen.findByText(/Automatic reanalysis could not be scheduled.*Action Queue metadata could not be refreshed/)).toBeInTheDocument();
  });

  it('shows and saves the full editable account identifier with its type', async () => {
    documentCoreMock.mockResolvedValue({
      ...core(1),
      document: {
        ...core(1).document,
        review_fields: [{
          field: 9,
          field_key: 'account_identifier',
          name: 'Account Identifier',
          value: 'ACCT-2025-8675309',
          data_type: 'string',
          editable: true,
          audit: false,
        }],
      },
    });
    renderPage();

    const identifier = await screen.findByLabelText('Account Identifier');
    expect(identifier).toHaveValue('ACCT-2025-8675309');
    fireEvent.change(identifier, { target: { value: 'ACCT-2025-1234567' } });
    fireEvent.change(screen.getByLabelText('Identifier type'), {
      target: { value: 'provider_account' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        metadata: expect.objectContaining({
          custom_fields: [{
            field: 9,
            value: 'ACCT-2025-1234567',
            identifier_class: 'provider_account',
          }],
        }),
      }),
    ));
  });

  it('restores a matching exact account identifier from document text and stages it for save', async () => {
    documentCoreMock.mockResolvedValue({
      ...core(1),
      document: {
        ...core(1).document,
        review_fields: [{
          field: 9,
          field_key: 'account_identifier',
          name: 'Account Identifier',
          value: 'DEMOACCOUNTXYZ9',
          stored_value: 'ending XYZ9',
          identifier_class: 'provider_account',
          recovered_from_document: true,
          data_type: 'string',
          editable: true,
          audit: false,
        }],
      },
    });
    renderPage();

    expect(await screen.findByLabelText('Account Identifier')).toHaveValue('DEMOACCOUNTXYZ9');
    expect(screen.getByLabelText('Identifier type')).toHaveValue('provider_account');
    expect(screen.getByText(
      'Recovered from document text. Save changes to replace the masked Paperless value.',
    )).toBeInTheDocument();
    expect(screen.getByText('Unsaved changes')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledWith(
      1,
      expect.objectContaining({
        metadata: {
          custom_fields: [{
            field: 9,
            value: 'DEMOACCOUNTXYZ9',
            identifier_class: 'provider_account',
          }],
        },
        base_metadata: {
          custom_fields: [{
            field: 9,
            value: 'ending XYZ9',
          }],
        },
      }),
    ));
  });

  it('does not automatically write a recovered identifier when another field changes or the document is filed', async () => {
    documentCoreMock.mockResolvedValue({
      ...core(1),
      document: { ...core(1).document, review_fields: [{
        field: 9, field_key: 'account_identifier', name: 'Account Identifier',
        value: 'RECOVERED123', stored_value: 'ending 123', identifier_class: 'provider_account',
        recovered_from_document: true, data_type: 'string', editable: true, audit: false,
      }] },
    });
    renderPage('/inbox?document=1');
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Edited title' } });
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    expect(saveDocumentMock.mock.calls[0][1].metadata).toEqual({ title: 'Edited title' });
    const file = screen.getByRole('button', { name: 'Save & file' });
    await waitFor(() => expect(file).toBeEnabled());
    fireEvent.click(file);
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(2));
    expect(saveDocumentMock.mock.calls[1][1].metadata).toEqual({});
  });

  it('does not discard a pending metadata save when deferred', async () => {
    let finish!: (value: unknown) => void;
    saveDocumentMock.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    renderPage();

    const title = await screen.findByLabelText('Title');
    fireEvent.change(title, { target: { value: 'Unsaved title' } });
    expect(screen.getByRole('button', { name: 'Defer & next' })).toBeDisabled();
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    expect(title).toHaveValue('Unsaved title');
    await act(async () => finish({ document: { modified: 'revision-2' }, filed: false }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Defer & next' })).toBeEnabled());
    fireEvent.click(screen.getByRole('button', { name: 'Defer & next' }));
    expect(await screen.findByLabelText('Title')).toHaveValue('Document 2');
  });

  it('keeps save actions disabled until the refreshed revision finishes loading', async () => {
    let resolveReload: ((value: ReturnType<typeof core>) => void) | undefined;
    documentCoreMock
      .mockResolvedValueOnce(core(1))
      .mockImplementationOnce(() => new Promise((resolve) => {
        resolveReload = resolve;
      }));
    renderPage();

    await screen.findByLabelText('Title');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));

    await waitFor(() => expect(documentCoreMock).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('button', { name: 'Save & file' })).toBeDisabled();

    resolveReload?.({
      ...core(1),
      document: { ...core(1).document, modified: 'revision-1-after-save' },
    });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save & file' })).toBeEnabled());
  });

  it('offers field-level resolution when Paperless changed after the document was opened', async () => {
    const conflict = Object.assign(new Error('This document changed in Paperless.'), {
      details: {
        error: {
          code: 'source_revision_conflict',
          message: 'Resolve the changed fields before saving.',
          expected_modified: 'revision-1',
          current_modified: 'revision-2',
          conflicts: [{
            field: 'title',
            label: 'Title',
            loaded_value: 'Document 1',
            paperless_value: 'External title',
            owl_value: 'Unsaved title',
          }],
        },
      },
    });
    saveDocumentMock.mockRejectedValueOnce(conflict);
    documentCoreMock.mockResolvedValueOnce(core(1)).mockResolvedValue({
      ...core(1),
      document: { ...core(1).document, title: 'External title', modified: 'revision-2' },
    });
    renderPage();

    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Unsaved title' } });

    expect(await screen.findByText('Paperless changed while you were reviewing')).toBeInTheDocument();
    expect(screen.getByText('External title')).toBeInTheDocument();
    expect(screen.getAllByText('Unsaved title')).not.toHaveLength(0);
    fireEvent.click(screen.getByRole('radio', { name: /Apply OWL/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Resolve & save' }));

    await waitFor(() => expect(saveDocumentMock).toHaveBeenLastCalledWith(
      1,
      expect.objectContaining({
        expected_modified: 'revision-2',
        metadata: { title: 'Unsaved title' },
      }),
    ));
  });

  it('opens the document preview full screen and exposes external links', async () => {
    renderPage();

    await screen.findByRole('link', { name: /Open in Paperless/ });
    fireEvent.click(await screen.findByRole('button', { name: 'Expand' }));
    expect(screen.getByRole('dialog', { name: 'Expanded preview of Document 1' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: /Paperless/ })[0]).toHaveAttribute(
      'href',
      'https://paperless.test/documents/1/details',
    );
    expect(screen.getAllByRole('link', { name: /New tab/ })[0]).toHaveAttribute(
      'href',
      expect.stringContaining('/preview/1'),
    );
  });

  it('keeps the active document selected after it stops matching the missing-type filter', async () => {
    documentsMock.mockImplementation(() => Promise.resolve(
      saveDocumentMock.mock.calls.length === 0 ? {
        documents: [
          { id: 1, title: 'Document 1', created: '2026-10-14', thumbnail_url: '/thumb/1', pending_action_count: 0 },
          { id: 2, title: 'Document 2', created: '2026-10-15', thumbnail_url: '/thumb/2', pending_action_count: 0 },
        ],
        total: 2,
        next_cursor: null,
        filter_counts: { all: 2, actions: 0, missing_type: 2 },
      } : {
        documents: [
          { id: 1, title: 'Document 1', created: '2026-10-14', thumbnail_url: '/thumb/1', pending_action_count: 0, document_type_name: 'Bill' },
          { id: 2, title: 'Document 2', created: '2026-10-15', thumbnail_url: '/thumb/2', pending_action_count: 0 },
        ],
        total: 2,
        next_cursor: null,
        filter_counts: { all: 2, actions: 0, missing_type: 1 },
      },
    ));
    documentCoreMock.mockImplementation((id: number) => Promise.resolve({
      ...core(id),
      document: { ...core(id).document, document_type: id === 1 ? null : 1 },
    }));
    documentSuggestionsMock.mockResolvedValue({
      suggestions: [{ field: 'document_type', source: 'paperless_ml', id: 1, name: 'Bill' }],
      suggestion_sources: { paperless_ml: { available: true }, paperless_ai: { available: true } },
      cached: true,
    });
    const { container } = renderPage();

    fireEvent.click(await screen.findByRole('button', { name: 'Inbox view' }));
    fireEvent.click(await screen.findByRole('radio', { name: /Missing type/ }));
    fireEvent.click(await screen.findByRole('button', { name: 'Bill' }));
    await waitFor(() => expect(saveDocumentMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(documentsMock).toHaveBeenCalledTimes(3));
    const queue = within(container.querySelector('.intake-queue') as HTMLElement);
    expect(await queue.findByRole('button', { name: /Document 1/ })).toHaveAttribute('aria-current', 'true');
    expect(screen.getByText('Document 1', { selector: 'h2' })).toBeInTheDocument();
    expect(queue.getByRole('button', { name: /Document 2/ })).toBeInTheDocument();
  });

  it('shows the full Paperless total and progressively loads another queue page', async () => {
    documentsMock
      .mockResolvedValueOnce({
        documents: [
          { id: 1, title: 'Document 1', created: '2026-10-14', thumbnail_url: '/thumb/1', pending_action_count: 0 },
        ],
        total: 213,
        next_cursor: '2',
        filter_counts: { all: 213, actions: 12, missing_type: 21 },
      })
      .mockResolvedValueOnce({
        documents: [
          { id: 2, title: 'Document 2', created: '2026-10-15', thumbnail_url: '/thumb/2', pending_action_count: 0 },
        ],
        total: 213,
        next_cursor: '3',
        filter_counts: { all: 213, actions: 12, missing_type: 21 },
      });

    renderPage();

    expect(await screen.findByText('213 awaiting review')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more (1 of 213 loaded)' }));

    expect(await screen.findByRole('button', { name: /Document 2/ })).toBeInTheDocument();
    expect(documentsMock).toHaveBeenNthCalledWith(2, {
      pageSize: 100,
      cursor: '2',
      search: '',
      filter: 'all',
    });
  });
});
