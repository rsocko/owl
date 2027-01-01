import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import DocumentWorkspace from './DocumentWorkspace';
vi.mock('./BrowseDocumentDetail', () => ({
  BrowseDocument: ({ documentId, onDirtyChange }: { documentId: number; onDirtyChange: (dirty: boolean) => void }) =>
    <div>Quick document {documentId}
      <button onClick={() => onDirtyChange(true)}>Start quick save</button>
      <button onClick={() => onDirtyChange(false)}>Finish quick save</button>
    </div>,
}));
import { endpoints } from '../lib/api';
import { importOperations } from '../lib/importOperations';
import { buildContextReviews, incompleteAssignmentHistory } from '../lib/contextReviews';
import type { CorrespondentData } from '../lib/correspondentWorkspace';
import type { SeriesAssignmentHistory } from '../lib/documentSources';

const { queueMock, reviewQueueMock, statsMock, resolveMock, deferMock, dismissMock, bulkMock, undoMock, coreMock, suggestionsMock, saveMock, seriesSuggestionsMock, relationshipsMock, sourcesMock, seriesMock, allAssignmentsMock, expectationsMock, coverageMock, importDetailMock, importStatusMock, importDismissMock, importSyncMock, reviewQuickMock, reviewQuickSuggestionsMock } = vi.hoisted(() => ({
  queueMock: vi.fn(),
  reviewQueueMock: vi.fn(),
  statsMock: vi.fn(),
  resolveMock: vi.fn(),
  deferMock: vi.fn(),
  dismissMock: vi.fn(),
  bulkMock: vi.fn(),
  undoMock: vi.fn(),
  coreMock: vi.fn(),
  suggestionsMock: vi.fn(),
  saveMock: vi.fn(),
  seriesSuggestionsMock: vi.fn(),
  relationshipsMock: vi.fn(),
  sourcesMock: vi.fn(),
  seriesMock: vi.fn(),
  allAssignmentsMock: vi.fn(),
  expectationsMock: vi.fn(),
  coverageMock: vi.fn(),
  importDetailMock: vi.fn(),
  importStatusMock: vi.fn(),
  importDismissMock: vi.fn(),
  importSyncMock: vi.fn(),
  reviewQuickMock: vi.fn(),
  reviewQuickSuggestionsMock: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  endpoints: {
    documentViews: { fieldSettings: vi.fn().mockResolvedValue({ detail_default: [], detail_default_configured: false, detail_document_types: [] }) },
    imports: { detail: importDetailMock, status: importStatusMock, dismiss: importDismissMock, sync: importSyncMock },
    documentSources: { seriesSuggestions: seriesSuggestionsMock, list: sourcesMock, series: seriesMock, allSeriesAssignments: allAssignmentsMock, expectations: expectationsMock },
    coverage: { list: coverageMock },
    triage: {
      reviewQueue: reviewQueueMock,
      queue: (params?: string) => queueMock(params).then((response: { items: unknown[]; total?: number }) => ({
        ...response,
        total: response.total ?? response.items.length,
      })),
      stats: statsMock,
      resolve: resolveMock,
      defer: deferMock,
      dismiss: dismissMock,
      undo: undoMock,
      bulk: bulkMock,
      bulkConfirmThreshold: vi.fn(),
      populate: vi.fn(),
      scanNaming: vi.fn().mockResolvedValue({ items_created: 0, incomplete_groups: 0 }),
    },
    intake: {
      reviewQuickTriageDecision: reviewQuickMock,
      reviewQuickTriageSuggestions: reviewQuickSuggestionsMock,
      documentCore: coreMock,
      documentOcr: vi.fn().mockResolvedValue({ text: '' }),
      documentSuggestions: suggestionsMock,
      saveDocument: saveMock,
      documentRelationships: relationshipsMock,
      savedCheckExtraction: vi.fn().mockResolvedValue({ result: null, stale: false }),
    },
    ocrQuality: {
      documentDetail: vi.fn().mockResolvedValue({ document_id: 777, review_status: 'GOOD', reasons: [] }),
      candidates: { list: vi.fn().mockResolvedValue({ candidates: [] }) },
    },
    documents: {
      metadata: vi.fn().mockResolvedValue({ title: 'Uncertain bill' }),
      thumbnailUrl: vi.fn().mockReturnValue('/thumbnail/777'),
      previewUrl: vi.fn().mockReturnValue('/preview/777'),
      downloadUrl: vi.fn().mockReturnValue('/download/777'),
    },
  },
}));

vi.mock('../components/DocumentRelationshipsPanel', () => ({
  default: ({ document }: { document: { id: number } }) => <p>Related document {document.id}</p>,
}));

vi.mock('../components/OcrFocusInspector', () => ({
  default: ({ documentId }: { documentId: number }) => (
    <div aria-label="OCR focus inspector">OCR inspector for {documentId}</div>
  ),
}));

class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

beforeEach(() => {
  importOperations.reset();
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(
    new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }),
  )));
  queueMock.mockReset();
  reviewQueueMock.mockReset();
  statsMock.mockReset();
  resolveMock.mockReset();
  deferMock.mockReset();
  dismissMock.mockReset();
  bulkMock.mockReset();
  undoMock.mockReset();
  coreMock.mockReset();
  suggestionsMock.mockReset();
  saveMock.mockReset();
  seriesSuggestionsMock.mockReset();
  relationshipsMock.mockReset();
  vi.mocked(endpoints.triage.scanNaming).mockReset().mockResolvedValue({ items_created: 0, incomplete_groups: 0 });
  sourcesMock.mockReset().mockResolvedValue([]);
  seriesMock.mockReset().mockResolvedValue([]);
  allAssignmentsMock.mockReset().mockResolvedValue([]);
  expectationsMock.mockReset().mockResolvedValue([]);
  coverageMock.mockReset().mockResolvedValue([]);
  importDetailMock.mockReset();
  importStatusMock.mockReset().mockResolvedValue({ configured: true, available: true, last_synced_at: null });
  importDismissMock.mockReset().mockResolvedValue({});
  importSyncMock.mockReset().mockResolvedValue({});
  reviewQuickMock.mockReset();
  reviewQuickSuggestionsMock.mockReset().mockResolvedValue({});
  seriesSuggestionsMock.mockResolvedValue({ candidates: [], limited: false });
  relationshipsMock.mockResolvedValue({ relationships: [] });
  coreMock.mockResolvedValue({
    document: { id: 777, title: 'Uncertain bill', created: '2026-10-10', modified: 'rev-1', tags: [], review_fields: [] },
    taxonomies: { tags: [], correspondents: [], document_types: [], storage_paths: [], custom_fields: [] },
    preview_url: '/preview/777', write_enabled: true, analysis: { status: 'fresh' },
  });
  suggestionsMock.mockResolvedValue({ suggestions: [], suggestion_sources: {}, cached: false });
  saveMock.mockResolvedValue({});
  vi.stubGlobal('ResizeObserver', ResizeObserverStub);
  queueMock.mockResolvedValue({
    items: [{
      id: 'review-1',
      item_type: 'other',
      priority: 50,
      status: 'pending',
      source: 'auto_flag',
      target_type: 'other',
      target_id: 'target-1',
      reason: 'Uncertain system decision',
      metadata: null,
      deferred_until: null,
      resolved_at: null,
      resolved_action: null,
      created_at: '2026-08-10T12:00:00Z',
    }],
    count: 1,
    offset: 0,
    limit: 200,
  });
  reviewQueueMock.mockImplementation(async (raw: string) => {
    const params = new URLSearchParams(raw);
    const types = params.getAll('type');
    const results = await Promise.allSettled([
      types.length === 1 && types[0] === 'source_coverage'
        ? Promise.resolve({ items: [] }) : queueMock(raw),
      Promise.all([sourcesMock(), seriesMock()]),
      coverageMock(),
      allAssignmentsMock(),
    ]);
    const errors: Record<string, string> = {};
    for (const [index, key] of ['triage', 'inventory', 'coverage', 'assignments'].entries()) {
      const result = results[index];
      if (result.status === 'rejected') errors[key] = result.reason instanceof Error ? result.reason.message : 'Unavailable';
    }
    const inventory = results[1].status === 'fulfilled' ? results[1].value : [[], []];
    const coverage = results[2].status === 'fulfilled' ? results[2].value : [];
    if (!Array.isArray(coverage)) errors.coverage = 'Coverage data was not returned in the expected format';
    const history = (results[3].status === 'fulfilled' ? results[3].value : []) as SeriesAssignmentHistory[];
    const data = { sources: inventory[0], series: inventory[1], occurrences: Array.isArray(coverage) ? coverage : [] } as CorrespondentData;
    const contextual = buildContextReviews(data, history);
    if (!errors.assignments && incompleteAssignmentHistory(data, history)) {
      errors.assignments = 'Some series or members were missing from assignment history.';
    }
    const stored = results[0].status === 'fulfilled' ? results[0].value : { items: [] };
    type Row = {
      id: string; item_type: string; status: string; priority: number; target_id: string;
      reason: string | null; created_at: string | null; metadata: Record<string, unknown> | null;
      contextReview?: { title: string; correspondent: string };
    };
    let rows = [...stored.items as Row[], ...(params.get('status') === 'pending' ? contextual : [])];
    rows = rows.filter((row) => {
      if (types.length && !types.includes(row.item_type)) return false;
      const search = params.get('search')?.toLowerCase();
      if (search && !JSON.stringify(row).toLowerCase().includes(search)) return false;
      if (params.get('action_type') && row.metadata?.action_type !== params.get('action_type')) return false;
      if (params.get('ocr_review_status') && row.metadata?.review_status !== params.get('ocr_review_status')) return false;
      const due = row.item_type === 'action_classification' ? String(row.metadata?.due_date ?? '') : '';
      if (params.getAll('quick').includes('exclude-ocr') && row.item_type === 'ocr_quality_review') return false;
      if (params.getAll('quick').includes('overdue') && (!due || due >= params.get('today')! || row.status === 'resolved')) return false;
      return true;
    });
    const sort = params.get('sort');
    rows.sort((a, b) => {
      const overdue = (row: Row) => row.item_type === 'action_classification' && row.metadata?.due_date
        && String(row.metadata.due_date) < params.get('today')! ? 0 : 1;
      const title = (row: Row) => String(row.contextReview?.title ?? row.metadata?.title
        ?? row.metadata?.latest_filename ?? row.target_id);
      if (sort === 'priority') {
        return overdue(a) - overdue(b)
          || (types.length === 1 && types[0] === 'paperless_import' ? b.priority - a.priority : 0)
          || title(a).localeCompare(title(b)) || a.id.localeCompare(b.id);
      }
      return (a.created_at ?? '9999').localeCompare(b.created_at ?? '9999') || a.id.localeCompare(b.id);
    });
    const limit = Number(params.get('limit'));
    let page = Number(params.get('page'));
    const anchorIndex = rows.findIndex((row) => row.id === params.get('item'));
    if (anchorIndex >= 0) page = Math.floor(anchorIndex / limit);
    page = Math.min(page, Math.max(0, Math.ceil(rows.length / limit) - 1));
    return {
      items: rows.slice(page * limit, (page + 1) * limit), total: rows.length, page, limit,
      context_count: contextual.length, correspondents: [], errors,
    };
  });
  statsMock.mockResolvedValue({
    total: 1,
    by_type: { other: 1 },
    by_status: { pending: 1 },
    by_type_status: { other: { pending: 1 } },
    pending: 1,
  });
  resolveMock.mockResolvedValue({ action_ready: true, review_state: 'ready' });
  undoMock.mockResolvedValue({ status: 'pending' });
});

describe('Needs Review actions', () => {
  it('lists late AI suggestions as unverified and routes review to quick triage', async () => {
    reviewQueueMock.mockResolvedValue({
      items: [{
        id: 'quick:42:suggestions',
        item_type: 'quick_triage',
        priority: 0,
        status: 'pending',
        source: 'quick_triage',
        target_type: 'document',
        target_id: '42',
        reason: 'Review AI suggestions',
        metadata: {
          document_id: 42,
          decision: 'suggestions',
          triage_revision: 0,
          suggestion_signature: 'a'.repeat(64),
          suggested_answers: ['pay'],
          suggested_labels: ['Pay'],
        },
        created_at: null,
      }],
      total: 1,
      page: 0,
      limit: 50,
      context_count: 0,
      correspondents: [],
      errors: {},
    });
    render(
      <MemoryRouter initialEntries={['/needs-review?type=quick_triage&item=quick:42:suggestions']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/AI suggestions: Pay/)).toBeInTheDocument();
    expect(screen.getByText(/Freshness unverified/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Mark reviewed' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open quick triage' }));
    expect(screen.getByText('Quick document 42')).toBeInTheDocument();
    fireEvent.click(screen.getByText('Start quick save'));
    expect(screen.getByRole('button', { name: 'Back to review' })).toBeDisabled();
    fireEvent.click(screen.getByText('Finish quick save'));
    fireEvent.click(screen.getByRole('button', { name: 'Back to review' }));
    expect(screen.getByText(/Freshness unverified/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Set aside' }));
    await waitFor(() => expect(reviewQuickSuggestionsMock).toHaveBeenCalledWith(42, 'a'.repeat(64), 'set_aside'));
  });

  it('keeps grouped quick-triage decisions independent and out of generic shortcuts', async () => {
    const item = {
      id: 'quick:42', item_type: 'quick_triage', priority: 0, status: 'pending', source: 'quick_triage',
      target_type: 'document', target_id: '42', reason: 'Quick-triage decisions',
      metadata: { document_id: 42, decisions: [
        { decision: 'series', label: 'Review series', triage_revision: 4 },
        { decision: 'payment', label: 'Review payment evidence', triage_revision: 4 },
      ] }, created_at: null,
    };
    reviewQueueMock.mockResolvedValue({
      items: [item], total: 1, page: 0, limit: 50, context_count: 0, correspondents: [], errors: {},
    });
    reviewQuickMock.mockRejectedValue(new Error('Quick triage changed'));
    render(<MemoryRouter initialEntries={['/needs-review?type=quick_triage&quick_view=document']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByText('Review series')).toBeInTheDocument();
    expect(screen.getByText('Review payment evidence')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Open quick triage' })).toBeInTheDocument();
    expect(reviewQueueMock.mock.calls.some(([raw]) => new URLSearchParams(raw).get('quick_view') === 'document')).toBe(true);
    fireEvent.keyDown(window, { key: 'y' });
    fireEvent.keyDown(window, { key: 'd' });
    expect(resolveMock).not.toHaveBeenCalled();
    expect(deferMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getAllByRole('button', { name: 'Mark reviewed' })[0]);
    await screen.findByText(/Refresh the queue before trying again/);
    expect(reviewQuickMock).toHaveBeenCalledWith(42, 'series', 4);
    expect(screen.getAllByRole('button', { name: 'Mark reviewed' })[1]).toBeDisabled();
  });

  it('uses the server order and requests the next server page', async () => {
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));
    const row = (id: string) => ({
      id, item_type: 'orphan_document', priority: 50, status: 'pending', source: 'auto_flag',
      target_type: 'document', target_id: id, reason: id, metadata: null, created_at: null,
    });
    reviewQueueMock.mockImplementation(async (raw: string) => {
      const page = Number(new URLSearchParams(raw).get('page'));
      return {
        items: page === 0 ? [row('z'), row('a'), ...Array.from({ length: 48 }, (_, index) => row(`filler-${index}`))] : [row('page-two')],
        total: 51, page, limit: 50, context_count: 0, correspondents: [], errors: {},
      };
    });
    const { container } = render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findByText('Page 1 of 2 · 51 matching');
    expect([...container.querySelectorAll('.triage-item-title')].slice(0, 2).map((node) => node.textContent))
      .toEqual(['Orphan: Unknown provider (doc #z)', 'Orphan: Unknown provider (doc #a)']);
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    fireEvent.click(screen.getByLabelText('Select Orphan: Unknown provider (doc #z)'));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    await screen.findByText('Page 2 of 2 · 51 matching');
    expect(screen.getAllByText('Orphan: Unknown provider (doc #page-two)')).not.toHaveLength(0);
    expect(screen.getByText('Clear hidden items and select one review type at a time for bulk actions.')).toBeInTheDocument();
    expect(within(document.querySelector('.triage-bulk-bar') as HTMLElement).getByRole('button', { name: 'Accept' })).toBeDisabled();
    expect(reviewQueueMock.mock.calls.some(([raw]) => new URLSearchParams(raw).get('page') === '1')).toBe(true);
  });

  it('uses the server to locate a deep-linked review outside the first page', async () => {
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));
    const item = {
      id: 'later', item_type: 'other', priority: 50, status: 'pending', source: 'auto_flag',
      target_type: 'other', target_id: 'later', reason: 'Deep-linked review', metadata: null, created_at: null,
    };
    reviewQueueMock.mockResolvedValue({
      items: [item], total: 51, page: 1, limit: 50, context_count: 0, correspondents: [], errors: {},
    });
    render(<MemoryRouter initialEntries={['/needs-review?item=later']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByText('Page 2 of 2 · 51 matching')).toBeInTheDocument();
    expect((await screen.findAllByText('Deep-linked review')).length).toBeGreaterThan(0);
    expect(reviewQueueMock.mock.calls.some(([raw]) => new URLSearchParams(raw).get('item') === 'later')).toBe(true);
  });

  it('ignores a stale server response after the search changes', async () => {
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));
    const response = (id: string) => ({
      items: [{
        id, item_type: 'other', priority: 50, status: 'pending', source: 'auto_flag',
        target_type: 'other', target_id: id, reason: id, metadata: null, created_at: null,
      }],
      total: 1, page: 0, limit: 50, context_count: 0, correspondents: [], errors: {},
    });
    let finishOld!: (value: ReturnType<typeof response>) => void;
    reviewQueueMock.mockImplementation((raw: string) => {
      const search = new URLSearchParams(raw).get('search');
      if (search === 'old') return new Promise((resolve) => { finishOld = resolve; });
      return Promise.resolve(response(search === 'new' ? 'new-result' : 'initial-result'));
    });
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findAllByText('initial-result');
    fireEvent.change(screen.getByLabelText('Search review items'), { target: { value: 'old' } });
    await waitFor(() => expect(finishOld).toBeDefined());
    fireEvent.change(screen.getByLabelText('Search review items'), { target: { value: 'new' } });
    await screen.findAllByText('new-result');
    await act(async () => finishOld(response('old-result')));
    expect(screen.queryByText('old-result')).not.toBeInTheDocument();
    expect(screen.getAllByText('new-result').length).toBeGreaterThan(0);
  });

  it('coalesces rapid search edits into one server query', async () => {
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findAllByText('Uncertain system decision');
    const search = screen.getByLabelText('Search review items');
    fireEvent.change(search, { target: { value: 'a' } });
    fireEvent.change(search, { target: { value: 'ab' } });
    fireEvent.change(search, { target: { value: 'abc' } });
    await waitFor(() => expect(reviewQueueMock.mock.calls.some(([raw]) => new URLSearchParams(raw).get('search') === 'abc')).toBe(true));
    const searches = reviewQueueMock.mock.calls.map(([raw]) => new URLSearchParams(raw).get('search')).filter(Boolean);
    expect(searches).toEqual(['abc']);
  });

  it('does not stay loading when a blank search is entered', async () => {
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findAllByText('Uncertain system decision');
    const search = screen.getByLabelText('Search review items');
    fireEvent.change(search, { target: { value: '   ' } });
    await waitFor(() => expect(search).toHaveValue(''));
    expect(await screen.findAllByText('Uncertain system decision')).not.toHaveLength(0);
  });

  it('opens a non-document review from List without changing its type filter', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);
    render(<MemoryRouter initialEntries={['/needs-review?type=source_coverage']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findByRole('link', { name: 'Review correspondent' });
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    const table = screen.getByRole('table');
    expect(within(table).getByText('SERIES')).toBeInTheDocument();
    fireEvent.click(within(table).getByRole('button', { name: 'Example Bank' }));
    expect(screen.getByRole('button', { name: 'Split' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('link', { name: 'Review correspondent' })).toHaveAttribute('href', '/correspondents-home/8?section=decision');
    expect(queueMock).not.toHaveBeenCalled();
  });

  it('blocks bulk actions for a mixed review selection in List', async () => {
    const item = (id: string, item_type: string) => ({
      id, item_type, priority: 50, status: 'pending', source: 'auto_flag',
      target_type: 'other', target_id: id, reason: id, metadata: null, created_at: null,
    });
    queueMock.mockResolvedValue({ items: [item('one', 'orphan_document'), item('two', 'grouping_anomaly')], count: 2, total: 2, offset: 0, limit: 200 });
    statsMock.mockResolvedValue({ total: 2, pending: 2, by_type: {}, by_status: { pending: 2 }, by_type_status: {} });
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findByText('2 pending · 2 shown');
    fireEvent.click(screen.getByRole('button', { name: 'List' }));
    fireEvent.click(screen.getByLabelText('Select Orphan: Unknown provider (doc #one)'));
    fireEvent.click(screen.getByLabelText('Select Grouping: two'));
    expect(within(document.querySelector('.triage-bulk-bar') as HTMLElement).getByRole('button', { name: 'Accept' })).toBeDisabled();
    expect(screen.getByText('Clear hidden items and select one review type at a time for bulk actions.')).toBeInTheDocument();
    expect(bulkMock).not.toHaveBeenCalled();
  });

  it('reports a malformed paged review response', async () => {
    reviewQueueMock.mockResolvedValue({
      items: [{ id: 'one', item_type: 'other', priority: 50, status: 'pending', source: 'auto_flag', target_type: 'other', target_id: 'one', reason: 'One item', metadata: null, created_at: null }],
      count: 1, total: 201, offset: 0, limit: 200,
    });
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Review data was not returned in the expected format');
  });

  it('sorts the complete review set before paging, including late stored items', async () => {
    const rows = Array.from({ length: 205 }, (_, index) => ({
      id: `row-${index}`, item_type: 'orphan_document', priority: 50, status: 'pending',
      source: 'auto_flag', target_type: 'document', target_id: String(index),
      reason: `Review ${index}`, metadata: null as Record<string, unknown> | null, created_at: '2025-01-01T00:00:00Z',
    }));
    rows.push({
      id: 'urgent', item_type: 'action_classification', priority: 40, status: 'pending',
      source: 'action_analysis', target_type: 'action', target_id: 'urgent',
      reason: 'Unconfirmed action', metadata: { due_date: '2000-01-01', title: 'Urgent notice' },
      created_at: '2026-01-01T00:00:00Z',
    });
    queueMock.mockResolvedValue({ items: rows, count: 206, total: 206, offset: 0, limit: 206 });
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByText('Page 1 of 5 · 206 matching')).toBeInTheDocument();
    await waitFor(() => expect(document.querySelector('.triage-queue-list .triage-item')).toHaveTextContent('Urgent notice'));
    const first = document.querySelector('.triage-queue-list .triage-item');
    expect(first).toHaveTextContent('Inferred overdue · unconfirmed');
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(await screen.findByText('Page 2 of 5 · 206 matching')).toBeInTheDocument();
    await waitFor(() => {
      const pageItem = document.querySelector('.triage-queue-list .triage-item');
      expect(pageItem).toBeInTheDocument();
      expect(pageItem).not.toHaveTextContent('Urgent notice');
    });
    fireEvent.click(screen.getByRole('button', { name: 'Inferred overdue' }));
    expect((await screen.findAllByText('Urgent notice')).length).toBeGreaterThan(0);
    await waitFor(() => expect(screen.queryByRole('navigation', { name: 'Review pages' })).not.toBeInTheDocument());
  });

  it('combines review types and filters inferred urgency without treating missing dates as overdue', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);
    queueMock.mockResolvedValue({
      items: [
        { id: 'action-1', item_type: 'action_classification', priority: 40, status: 'pending', source: 'action_analysis', target_type: 'action', target_id: '1', reason: 'Confirm', metadata: { title: 'Dated action', due_date: '2000-01-01' }, created_at: null },
        { id: 'action-2', item_type: 'action_classification', priority: 90, status: 'pending', source: 'action_analysis', target_type: 'action', target_id: '2', reason: 'Confirm', metadata: { title: 'Undated action' }, created_at: null },
      ], count: 2, total: 2, offset: 0, limit: 2,
    });
    render(<MemoryRouter initialEntries={['/needs-review?type=action_classification,source_coverage']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Example Bank/ })).toBeInTheDocument();
    expect(screen.getAllByText('Undated action').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: 'Inferred overdue' }));
    await waitFor(() => expect(screen.queryByText('Undated action')).not.toBeInTheDocument());
    expect((await screen.findAllByText('Dated action')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: /Example Bank/ })).not.toBeInTheDocument();
  });

  it('reports malformed coverage independently and retains other reviews', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);
    coverageMock.mockResolvedValue({ detail: 'unavailable' });
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Coverage data was not returned in the expected format');
    expect(screen.getByRole('button', { name: /Example Bank/ })).toBeInTheDocument();
    expect(screen.getAllByText('Uncertain system decision').length).toBeGreaterThan(0);
  });

  it('does not classify a closed action review as needing action now', async () => {
    queueMock.mockResolvedValue({
      items: [{ id: 'closed', item_type: 'action_classification', priority: 90, status: 'resolved', source: 'action_analysis', target_type: 'action', target_id: '1', reason: 'Reviewed', metadata: { title: 'Closed action', due_date: '2000-01-01' }, created_at: null }],
      count: 1, total: 1, offset: 0, limit: 1,
    });
    render(<MemoryRouter initialEntries={['/needs-review?status=resolved&quick=overdue']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByText('No resolved items found.')).toBeInTheDocument();
    expect(screen.queryByText('Closed action')).not.toBeInTheDocument();
  });

  it('blocks import dismissal until Paperless availability has been checked', async () => {
    let finishStatus!: (status: { configured: boolean; available: boolean; last_synced_at: null }) => void;
    importStatusMock.mockReturnValue(new Promise((resolve) => { finishStatus = resolve; }));
    queueMock.mockResolvedValue({
      items: [{ id: 'import-1', item_type: 'paperless_import', priority: 60, status: 'pending', source: 'paperless', target_type: 'paperless_import', target_id: 'import-1', reason: 'Import', metadata: { latest_filename: 'bill.pdf' }, created_at: null }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    importDetailMock.mockResolvedValue({ id: 'import-1', status: 'open', owl_status: 'pending', kind: 'failure', duplicate_of: null, document_state: 'unknown', task_count: 1, paperless_acknowledged: false, available: true, history: [], tasks: [] });
    render(<MemoryRouter initialEntries={['/needs-review?type=paperless_import']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    const row = (await screen.findByRole('button', { name: 'bill.pdf' })).closest('article')!;
    expect(within(row).getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    finishStatus({ configured: true, available: true, last_synced_at: null });
    await waitFor(() => expect(within(row).getByRole('button', { name: 'Dismiss' })).toBeEnabled());
  });

  it('orders Imports by risk by default and warns if Paperless sync is unavailable', async () => {
    const makeImport = (id: string, priority: number, created_at: string) => ({
      id, item_type: 'paperless_import', priority, status: 'pending', source: 'paperless',
      target_type: 'paperless_import', target_id: id, reason: id,
      metadata: { latest_filename: id }, created_at,
    });
    queueMock.mockResolvedValue({ items: [
      makeImport('routine.pdf', 60, '2026-01-01T00:00:00Z'),
      makeImport('failure.pdf', 70, '2026-02-01T00:00:00Z'),
      makeImport('trash.pdf', 90, '2026-03-01T00:00:00Z'),
    ], count: 3, total: 3, offset: 0, limit: 200 });
    importStatusMock.mockResolvedValue({ configured: true, available: false, last_synced_at: null });
    importDetailMock.mockResolvedValue({ id: 'trash.pdf', status: 'open', owl_status: 'pending', kind: 'failure', duplicate_of: null, document_state: 'unknown', task_count: 1, paperless_acknowledged: false, available: false, history: [], tasks: [] });
    const { container } = render(<MemoryRouter initialEntries={['/needs-review?type=paperless_import']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findByText('Paperless task sync is unavailable. No successful sync has been recorded.', { exact: false });
    await screen.findAllByText('trash.pdf');
    expect([...container.querySelectorAll('.triage-item-title')].map((node) => node.textContent)).toEqual([
      'trash.pdf', 'failure.pdf', 'routine.pdf',
    ]);
    const row = screen.getByRole('button', { name: 'trash.pdf' }).closest('article')!;
    expect(within(row).getByRole('button', { name: 'Dismiss' })).toBeDisabled();
  });

  it('shows Paperless import details without offering generic resolve actions', async () => {
    queueMock.mockResolvedValue({
      items: [{ id: 'import-1', item_type: 'paperless_import', priority: 90, status: 'pending', source: 'paperless', target_type: 'paperless_import', target_id: 'import-1', reason: 'Duplicate', metadata: { latest_filename: 'bill.pdf' }, created_at: null }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    importDetailMock.mockResolvedValue({
      id: 'import-1', status: 'open', owl_status: 'pending', kind: 'duplicate', duplicate_of: 42,
      document_title: 'Water bill', document_state: 'trash', task_count: 1, paperless_acknowledged: false,
      available: true, history: [], tasks: [{ id: 1, task_id: 'task-1', status: 'failure', acknowledged: false, input_data: { filename: 'bill.pdf' }, result_data: { duplicate_of: 42, duplicate_in_trash: true } }],
    });
    render(<MemoryRouter initialEntries={['/needs-review?type=paperless_import']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByText('What Paperless reported')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Restore document' })).toBeInTheDocument();
    expect(screen.getAllByRole('button', { name: 'Dismiss' })).toHaveLength(2);
    expect(document.querySelector('.triage-keyboard-hint')).not.toHaveTextContent('Review later');
    fireEvent.keyDown(window, { key: 'y' });
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('offers row actions only for live matches and dismisses without selecting the row', async () => {
    const makeImport = (id: string, document_state: string, extra = {}) => ({
      id, item_type: 'paperless_import', priority: 60, status: 'pending', source: 'paperless',
      target_type: 'paperless_import', target_id: id, reason: 'Import', created_at: null,
      metadata: { latest_filename: id, kind: 'duplicate', duplicate_of: 42, document_state, ...extra },
    });
    const rows = [makeImport('live.pdf', 'live'), makeImport('trash.pdf', 'trash'), makeImport('missing.pdf', 'missing', { unavailable_task_count: 1 })];
    queueMock.mockResolvedValue({ items: rows, count: 3, total: 3, offset: 0, limit: 200 });
    importDetailMock.mockResolvedValue({
      id: 'live.pdf', status: 'open', owl_status: 'pending', kind: 'duplicate', duplicate_of: 42,
      document_title: 'Document', document_state: 'live', task_count: 1, paperless_acknowledged: false,
      available: true, history: [], tasks: [{ id: 1, status: 'failure', acknowledged: false, input_data: { filename: 'live.pdf' } }],
    });
    render(<MemoryRouter initialEntries={['/needs-review?type=paperless_import']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    const live = (await screen.findByRole('button', { name: 'live.pdf' })).closest('article')!;
    const trash = screen.getByRole('button', { name: 'trash.pdf' }).closest('article')!;
    const missing = screen.getByRole('button', { name: 'missing.pdf' }).closest('article')!;
    expect(within(live).getByRole('link', { name: 'Open document' })).toHaveAttribute('href', '/document-views/42');
    expect(within(trash).queryByRole('link', { name: 'Open document' })).not.toBeInTheDocument();
    expect(within(missing).getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    fireEvent.click(within(trash).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(importDismissMock).toHaveBeenCalledWith('trash.pdf'));
    expect(importDetailMock).not.toHaveBeenCalledWith('trash.pdf');
    await waitFor(() => expect(queueMock.mock.calls.length).toBeGreaterThan(1));
  });

  it('requires an explicit refresh after an uncertain row dismissal', async () => {
    queueMock.mockResolvedValue({
      items: [{ id: 'import-1', item_type: 'paperless_import', priority: 60, status: 'pending', source: 'paperless', target_type: 'paperless_import', target_id: 'import-1', reason: 'Import', metadata: { latest_filename: 'bill.pdf', kind: 'duplicate', document_state: 'live', duplicate_of: 42 }, created_at: null }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    importDetailMock.mockResolvedValue({
      id: 'import-1', status: 'open', owl_status: 'pending', kind: 'duplicate', duplicate_of: 42,
      document_title: 'Document', document_state: 'live', task_count: 1, paperless_acknowledged: false,
      available: true, history: [], tasks: [{ id: 1, status: 'failure', acknowledged: false, input_data: { filename: 'bill.pdf' } }],
    });
    importDismissMock.mockRejectedValue(new Error('Connection lost'));
    render(<MemoryRouter initialEntries={['/needs-review?type=paperless_import']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    const row = (await screen.findByRole('button', { name: 'bill.pdf' })).closest('article')!;
    fireEvent.click(within(row).getByRole('button', { name: 'Dismiss' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Dismissal could not be confirmed: Connection lost');
    const failedRow = screen.getByRole('button', { name: 'bill.pdf' }).closest('article')!;
    expect(within(failedRow).getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    expect(screen.getAllByRole('button', { name: 'Dismiss' }).every((button) => button.hasAttribute('disabled'))).toBe(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Refresh status' }));
    await waitFor(() => expect(importSyncMock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(within(failedRow).getByRole('button', { name: 'Dismiss' })).toBeEnabled());
    expect(importDismissMock).toHaveBeenCalledTimes(1);
  });

  it('blocks the row action when dismissal from the detail is uncertain', async () => {
    queueMock.mockResolvedValue({
      items: [{ id: 'import-1', item_type: 'paperless_import', priority: 60, status: 'pending', source: 'paperless', target_type: 'paperless_import', target_id: 'import-1', reason: 'Import', metadata: { latest_filename: 'bill.pdf', document_state: 'live', duplicate_of: 42 }, created_at: null }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    importDetailMock.mockResolvedValue({
      id: 'import-1', status: 'open', owl_status: 'pending', kind: 'duplicate', duplicate_of: 42,
      document_title: 'Document', document_state: 'live', task_count: 1, paperless_acknowledged: false,
      available: true, history: [], tasks: [{ id: 1, status: 'failure', acknowledged: false, input_data: { filename: 'bill.pdf' } }],
    });
    importDismissMock.mockRejectedValue(new Error('Connection lost'));
    render(<MemoryRouter initialEntries={['/needs-review?type=paperless_import']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findByText('What Paperless reported');
    const detail = screen.getByText('What Paperless reported').closest('article')!;
    fireEvent.click(within(detail).getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByRole('button', { name: 'bill.pdf' })).not.toBeInTheDocument();
    const failedRow = (await screen.findByRole('button', { name: 'bill.pdf' })).closest('article')!;
    expect(within(failedRow).getByRole('button', { name: 'Dismiss' })).toBeDisabled();
    expect(importDismissMock).toHaveBeenCalledTimes(1);
  });

  it('bulk-dismisses only shown duplicates confirmed in the library', async () => {
    const makeImport = (id: string, metadata: Record<string, unknown>) => ({
      id, item_type: 'paperless_import', priority: 60, status: 'pending', source: 'paperless',
      target_type: 'paperless_import', target_id: id, reason: 'Import', metadata, created_at: null,
    });
    queueMock.mockResolvedValue({
      items: [
        makeImport('live', { kind: 'duplicate', document_state: 'live' }),
        makeImport('trash', { kind: 'duplicate', document_state: 'trash' }),
        makeImport('unknown', { kind: 'duplicate', document_state: 'unknown' }),
      ], count: 3, total: 3, offset: 0, limit: 200,
    });
    importDetailMock.mockResolvedValue({
      id: 'live', status: 'open', owl_status: 'pending', kind: 'duplicate', duplicate_of: 42,
      document_title: 'Document', document_state: 'live', task_count: 1, paperless_acknowledged: false,
      available: true, history: [], tasks: [{ id: 1, status: 'failure', acknowledged: false, input_data: { filename: 'bill.pdf' }, result_data: { duplicate_of: 42 } }],
    });
    bulkMock.mockResolvedValue({ affected: 1, errors: [] });
    render(<MemoryRouter initialEntries={['/needs-review?type=paperless_import']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    fireEvent.click(await screen.findByRole('button', { name: 'Dismiss 1 shown routine duplicate' }));
    await waitFor(() => expect(bulkMock).toHaveBeenCalledWith({ action: 'dismiss', item_ids: ['live'], payload: { routine_only: true } }));
  });

  it('renders the workspace immediately and displays reviews without waiting for counts', async () => {
    let finishStats!: (value: unknown) => void;
    statsMock.mockReturnValue(new Promise((resolve) => { finishStats = resolve; }));
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));

    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);

    expect(screen.getByText('Needs Review')).toBeInTheDocument();
    expect(screen.getByLabelText('Search review items')).toBeInTheDocument();
    expect(await screen.findAllByText('Uncertain system decision')).not.toHaveLength(0);
    expect(screen.getByText(/Loading review counts/)).toBeInTheDocument();

    await act(async () => finishStats({
      total: 1, by_type: { other: 1 }, by_status: { pending: 1 },
      by_type_status: { other: { pending: 1 } }, pending: 1,
    }));
    expect(await screen.findByText('1 pending · 1 shown')).toBeInTheDocument();
  });

  it('shows loading rather than a false empty state while the combined queue is pending', async () => {
    queueMock.mockReturnValue(new Promise(() => {}));
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);

    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);

    expect(document.querySelector('.document-workspace-loading')).toBeInTheDocument();
    await screen.findByText('At least 1 pending · 0 shown');
    expect(screen.queryByText('Queue is empty')).not.toBeInTheDocument();
  });

  it('keeps reviews available and offers retry when counts fail', async () => {
    statsMock.mockRejectedValue(new Error('Counts are offline'));
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));

    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);

    expect(await screen.findAllByText('Uncertain system decision')).not.toHaveLength(0);
    expect(await screen.findByRole('alert')).toHaveTextContent('Counts are offline');
    statsMock.mockResolvedValue({
      total: 1, by_type: { other: 1 }, by_status: { pending: 1 },
      by_type_status: { other: { pending: 1 } }, pending: 1,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Retry review counts' }));
    expect(await screen.findByText('1 pending · 1 shown')).toBeInTheDocument();
  });

  it('does not reload global counts when changing filters', async () => {
    let finishStats!: (value: unknown) => void;
    statsMock.mockReturnValue(new Promise((resolve) => { finishStats = resolve; }));
    vi.mocked(endpoints.triage.scanNaming).mockReturnValue(new Promise(() => {}));

    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    await screen.findAllByText('Uncertain system decision');
    fireEvent.change(screen.getByLabelText('Search review items'), { target: { value: 'uncertain' } });
    await waitFor(() => expect(queueMock).toHaveBeenCalledTimes(2));
    expect(statsMock).toHaveBeenCalledTimes(1);
    await act(async () => finishStats({
      total: 7, by_type: { other: 7 }, by_status: { pending: 7 },
      by_type_status: { other: { pending: 7 } }, pending: 7,
    }));
    expect(await screen.findByText('7 pending · 1 shown')).toBeInTheDocument();
  });

  it('opens a grouped series title review without generic decision actions', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);
    queueMock.mockResolvedValue({
      items: [{
        id: 'naming-1', item_type: 'naming_review', priority: 20,
        status: 'pending', source: 'naming_scan', target_type: 'series', target_id: 'series 1',
        reason: '2 title finding(s).', metadata: { name: 'Checking', schedule_id: 'schedule 1' },
        deferred_until: null, resolved_at: null, resolved_action: null, created_at: null,
      }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    render(<MemoryRouter initialEntries={['/needs-review?item=naming-1']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Review series titles' }))
      .toHaveAttribute('href', '/coverage/series/series%201?titleReview=1');
    expect(await screen.findByRole('button', { name: /Example Bank/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^confirm/i })).not.toBeInTheDocument();
    fireEvent.keyDown(window, { key: 'y' });
    expect(resolveMock).not.toHaveBeenCalled();
  });

  it('reports incomplete title scans and allows a refresh', async () => {
    vi.mocked(endpoints.triage.scanNaming).mockResolvedValueOnce({ items_created: 0, incomplete_groups: 1 });
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('1 title checks could not finish');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh title checks' }));
    await waitFor(() => expect(endpoints.triage.scanNaming).toHaveBeenCalledTimes(2));
  });

  it('combines live context reviews with document tasks without applying triage actions to them', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: ['new_document'] }]);
    seriesMock.mockResolvedValue([
      { id: 's1', source_correspondent_id: 8, name: 'Monthly statement', document_ids: [], schedule: { status: 'confirmed' } },
      { id: 's2', source_correspondent_id: 8, name: 'Unscheduled archive', document_ids: [], schedule: null },
    ]);
    allAssignmentsMock.mockResolvedValue([{ series_id: 's1', assignments: [] }, { series_id: 's2', assignments: [] }]);
    expectationsMock.mockResolvedValue([{ id: 'p1', source_correspondent_id: 8, series_id: 's1', name: 'Statement schedule', status: 'confirmed' }]);
    coverageMock.mockResolvedValue([
      { id: 'o1', source_correspondent_id: 8, source_name: 'Example Bank', series_id: 's1', series_name: 'Statement schedule', period_key: '2026-03', state: 'missing' },
      { id: 'o2', source_correspondent_id: 8, source_name: 'Example Bank', series_id: 's1', series_name: 'Statement schedule', period_key: '2026-04', state: 'fulfilled' },
    ]);
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);

    expect(await screen.findByText('3 pending · 3 shown')).toBeInTheDocument();
    expect(screen.getAllByText('Uncertain system decision').length).toBeGreaterThan(0);
    expect(screen.queryByText('Unscheduled archive')).not.toBeInTheDocument();
    expect(screen.queryByText('Monthly statement · 2026-04')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Monthly statement · 2026-03/ }));
    expect(screen.getByRole('link', { name: 'Review period' })).toHaveAttribute('href', '/coverage?occurrence=o1');
    expect(screen.getByRole('link', { name: 'Open series timeline' })).toHaveAttribute('href', '/coverage/series/s1');
    fireEvent.keyDown(window, { key: 'y' });
    fireEvent.keyDown(window, { key: 'n' });
    fireEvent.keyDown(window, { key: 'd' });
    expect(resolveMock).not.toHaveBeenCalled();
    expect(dismissMock).not.toHaveBeenCalled();
    expect(deferMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByLabelText('Select visible'));
    expect(screen.getByText('1 selected')).toBeInTheDocument();
    bulkMock.mockResolvedValue({ affected: 1 });
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(bulkMock).toHaveBeenCalledWith({ action: 'confirm', item_ids: ['review-1'] }));
  });

  it('filters and deep-links a contextual review without fetching fake triage items', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);
    render(<MemoryRouter initialEntries={['/needs-review?type=source_coverage&item=context:correspondent:8']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Review correspondent' })).toHaveAttribute('href', '/correspondents-home/8?section=decision');
    expect(screen.queryByText('Uncertain system decision')).not.toBeInTheDocument();
    expect(queueMock).not.toHaveBeenCalled();
    expect(screen.queryByLabelText('Select visible')).not.toBeInTheDocument();
  });

  it('searches contextual reviews and excludes them from resolved items', async () => {
    sourcesMock.mockResolvedValue([
      { correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] },
      { correspondent_id: 9, current_name: 'Other Utility', review_state: 'needs_review', reopen_reasons: [] },
    ]);
    const { unmount } = render(<MemoryRouter initialEntries={['/needs-review?q=Bank']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('button', { name: /Example Bank/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Other Utility/ })).not.toBeInTheDocument();
    unmount();
    render(<MemoryRouter initialEntries={['/needs-review?status=resolved']}><DocumentWorkspace mode="review" /></MemoryRouter>);
    await waitFor(() => expect(reviewQueueMock.mock.calls.some(([raw]) => new URLSearchParams(raw).get('status') === 'resolved')).toBe(true));
    expect(screen.queryByRole('button', { name: /Example Bank/ })).not.toBeInTheDocument();
  });

  it('reports partial coverage failures and allows retry without hiding other reviews', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);
    coverageMock.mockRejectedValue(new Error('Coverage is offline'));
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Coverage is offline');
    expect(screen.getByText('At least 2 pending · 2 shown')).toBeInTheDocument();
    expect(screen.getAllByText('Uncertain system decision').length).toBeGreaterThan(0);
    coverageMock.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByText('2 pending · 2 shown')).toBeInTheDocument();
  });

  it('keeps series reviews available when document triage fails', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);
    queueMock.mockRejectedValue(new Error('Triage is offline'));
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Triage is offline');
    expect(await screen.findByText('At least 2 pending · 1 shown')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Example Bank/ })).toBeInTheDocument();
    queueMock.mockResolvedValue({ items: [], count: 0, offset: 0, limit: 200 });
    fireEvent.click(screen.getByRole('button', { name: 'Retry reviews' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('surfaces all-history member reviews without duplicating identified occurrence reviews', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'resolved', reopen_reasons: [] }]);
    seriesMock.mockResolvedValue([{ id: 's1', source_correspondent_id: 8, name: 'Monthly statement', document_ids: [1, 2, 3, 5], schedule: { status: 'confirmed' } }]);
    expectationsMock.mockResolvedValue([{ id: 'p1', source_correspondent_id: 8, series_id: 's1', name: 'Statement schedule', status: 'confirmed' }]);
    coverageMock.mockResolvedValue([{ id: 'o1', source_correspondent_id: 8, source_name: 'Example Bank', series_id: 's1', series_name: 'Statement schedule', period_key: '2026-03', state: 'unverified', pending_document_id: 3 }]);
    allAssignmentsMock.mockResolvedValue([{ series_id: 's1', assignments: [
      { document_id: 1, is_member: true, legacy_period: null, confirmed: [{ occurrence_id: null, period_key: '2019-01', review_required: false }], candidates: [], pending: [] },
      { document_id: 2, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [] },
      { document_id: 3, is_member: true, legacy_period: null, confirmed: [], candidates: [], pending: [{ occurrence_id: 'o1', period_key: '2026-03' }] },
      { document_id: 4, is_member: false, legacy_period: null, confirmed: [], candidates: [], pending: [{ occurrence_id: 'old', period_key: '2018-01' }] },
      { document_id: 5, is_member: true, legacy_period: null, confirmed: [{ occurrence_id: null, period_key: '2017-01', review_required: true }], candidates: [], pending: [] },
    ] }]);
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByText('3 pending · 3 shown')).toBeInTheDocument();
    expect(screen.getAllByText('2 series members need period review').length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole('button', { name: /2 series members need period review/ }));
    expect(screen.getByRole('link', { name: 'Review series members' })).toHaveAttribute('href', '/coverage/series/s1?section=member-period-review');
  });

  it('reports incomplete member assignment history instead of treating members as unassigned', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'resolved', reopen_reasons: [] }]);
    seriesMock.mockResolvedValue([{ id: 's1', source_correspondent_id: 8, name: 'Monthly statement', document_ids: [1] }]);
    allAssignmentsMock.mockResolvedValue([{ series_id: 's1', assignments: [] }]);
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Some series or members were missing from assignment history.');
    expect(screen.queryByText(/series member.*need period review/)).not.toBeInTheDocument();
    expect(screen.getByText('At least 1 pending · 1 shown')).toBeInTheDocument();
  });

  it('keeps other reviews visible when assignment history is unavailable', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'needs_review', reopen_reasons: [] }]);
    allAssignmentsMock.mockRejectedValue(new Error('History offline'));
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('History offline');
    expect(screen.getByText('At least 2 pending · 2 shown')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Example Bank/ })).toBeInTheDocument();
    allAssignmentsMock.mockResolvedValue([]);
    fireEvent.click(screen.getByRole('button', { name: 'Retry assignment history' }));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
  });

  it('surfaces migration and schedule review as one series-settings decision', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'resolved', reopen_reasons: [] }]);
    seriesMock.mockResolvedValue([{ id: 's1', source_correspondent_id: 8, name: 'Monthly statement', document_ids: [], schedule: { status: 'suggested' }, schedule_review_required: true, migration_review_required: true }]);
    expectationsMock.mockResolvedValue([{ id: 'p1', source_correspondent_id: 8, series_id: 's1', name: 'Statement schedule', status: 'suggested' }]);
    allAssignmentsMock.mockResolvedValue([{ series_id: 's1', assignments: [] }]);
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByText('2 pending · 2 shown')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Series migration needs review/ }));
    expect(screen.getByRole('link', { name: 'Review series settings' })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(screen.queryByText('Statement schedule')).not.toBeInTheDocument();
  });

  it('does not present a stale missing period as a warning when migration paused monitoring', async () => {
    sourcesMock.mockResolvedValue([{ correspondent_id: 8, current_name: 'Example Bank', review_state: 'resolved', reopen_reasons: [] }]);
    seriesMock.mockResolvedValue([{ id: 's1', source_correspondent_id: 8, name: 'Monthly statement', document_ids: [], schedule: { status: 'confirmed' }, migration_review_required: true }]);
    allAssignmentsMock.mockResolvedValue([{ series_id: 's1', assignments: [] }]);
    coverageMock.mockResolvedValue([{ id: 'o1', source_correspondent_id: 8, source_name: 'Example Bank', series_id: 's1', series_name: 'Statement schedule', period_key: '2026-03', state: 'missing' }]);
    render(<MemoryRouter><DocumentWorkspace mode="review" /></MemoryRouter>);
    expect(await screen.findByText('2 pending · 2 shown')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Series migration needs review/ })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Monthly statement · 2026-03/ })).not.toBeInTheDocument();
  });

  it('flags OCR concerns on an action review document', async () => {
    vi.mocked(endpoints.ocrQuality.documentDetail).mockResolvedValueOnce({
      document_id: 777, review_status: 'UNCERTAIN', reasons: [],
    });
    queueMock.mockResolvedValue({
      items: [{
        id: 'action-review-1', item_type: 'action_classification', priority: 80,
        status: 'pending', source: 'action_queue', target_type: 'action', target_id: '42',
        reason: 'Uncertain', metadata: { document_id: 777, title: 'Uncertain bill', action_type: 'TASK' },
        deferred_until: null, resolved_at: null, resolved_action: null, created_at: null,
      }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    render(
      <MemoryRouter initialEntries={['/needs-review?item=action-review-1']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );
    expect(await screen.findByRole('tab', { name: 'OCR, needs review' })).toBeInTheDocument();
  });

  it.each(['action_classification', 'ocr_quality_review'])('shows related documents for %s reviews', async (itemType) => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'review-document', item_type: itemType, priority: 80,
        status: 'pending', source: 'action_queue', target_type: 'document', target_id: '777',
        reason: 'Needs review', metadata: { document_id: 777, title: 'Uncertain bill', action_type: 'TASK' },
        deferred_until: null, resolved_at: null, resolved_action: null, created_at: null,
      }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    seriesSuggestionsMock.mockResolvedValue({
      candidates: [{ series_id: 's1', fingerprint: 'reviewed', reasons: [], evidence_document: { id: 1, title: 'Prior', created: '' } }],
      limited: false,
    });
    render(
      <MemoryRouter initialEntries={['/needs-review?item=review-document']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );
    expect(await screen.findByText('1 series decision to review')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review series suggestion' }));
    expect(screen.getByText('Related document 777')).toBeInTheDocument();
  });

  it('does not offer Related for an action review without a known document', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'review-no-document', item_type: 'action_classification', priority: 80,
        status: 'pending', source: 'action_queue', target_type: 'action', target_id: '42',
        reason: 'Needs review', metadata: { title: 'Uncertain action', action_type: 'TASK' },
        deferred_until: null, resolved_at: null, resolved_action: null, created_at: null,
      }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    render(
      <MemoryRouter initialEntries={['/needs-review?item=review-no-document']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );
    await screen.findByLabelText('Corrected task name');
    expect(screen.queryByRole('tab', { name: /^Related/ })).not.toBeInTheDocument();
    expect(seriesSuggestionsMock).not.toHaveBeenCalled();
  });

  it('preserves an action correction when reviewing related documents', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'review-document', item_type: 'action_classification', priority: 80,
        status: 'pending', source: 'action_queue', target_type: 'action', target_id: '42',
        reason: 'Needs review', metadata: { document_id: 777, title: 'Uncertain bill', action_type: 'TASK' },
        deferred_until: null, resolved_at: null, resolved_action: null, created_at: null,
      }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    render(
      <MemoryRouter initialEntries={['/needs-review?item=review-document']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );
    fireEvent.change(await screen.findByLabelText('Corrected task name'), { target: { value: 'Edited action' } });
    fireEvent.click(await screen.findByRole('tab', { name: /^Related/ }));
    expect(screen.getByText('Related document 777')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('tab', { name: 'Actions' }));
    expect(screen.getByLabelText('Corrected task name')).toHaveValue('Edited action');
  });

  it('warns before unloading an unsaved action correction', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'action-review-1', item_type: 'action_classification', priority: 80,
        status: 'pending', source: 'action_queue', target_type: 'action', target_id: '42',
        reason: 'Uncertain', metadata: { document_id: 777, title: 'Uncertain bill', action_type: 'TASK' },
        deferred_until: null, resolved_at: null, resolved_action: null, created_at: null,
      }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    render(
      <MemoryRouter initialEntries={['/needs-review?item=action-review-1']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );
    fireEvent.change(await screen.findByLabelText('Corrected task name'), { target: { value: 'Edited action' } });
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
  });

  it('edits Details directly and protects the draft when switching tabs', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'action-review-1', item_type: 'action_classification', priority: 80,
        status: 'pending', source: 'action_queue', target_type: 'action', target_id: '42',
        reason: 'Uncertain', metadata: { document_id: 777, title: 'Uncertain bill', action_type: 'TASK' },
        deferred_until: null, resolved_at: null, resolved_action: null, created_at: null,
      }],
      count: 1, total: 1, offset: 0, limit: 200,
    });
    render(
      <MemoryRouter initialEntries={['/needs-review?item=action-review-1']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole('tab', { name: 'Details' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Edit Title: Uncertain bill' }));
    fireEvent.change(await screen.findByLabelText('Title'), { target: { value: 'Corrected bill' } });
    fireEvent.click(screen.getByRole('tab', { name: 'Actions' }));
    expect(await screen.findByText('Save or discard details edits before switching tabs.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(saveMock).toHaveBeenCalledWith(777, expect.objectContaining({
      metadata: { title: 'Corrected bill' },
      base_metadata: { title: 'Uncertain bill' },
      disposition: 'save',
    })));
  });

  it('uses decision language and keeps Dismiss under More', async () => {
    const { container } = render(
      <MemoryRouter>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    const [item] = await screen.findAllByText('OTHER: target-1');
    expect(container.querySelector('.document-workspace-frame.document-review-workspace')).toBeInTheDocument();
    fireEvent.click(item);

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy();
    });

    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Review later' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'More…' }));
    expect(await screen.findByRole('button', { name: 'Dismiss' })).toBeTruthy();
  });

  it('initializes the queue filter from a validated type query parameter', async () => {
    render(
      <MemoryRouter initialEntries={['/needs-review?type=eob_match_review']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(reviewQueueMock.mock.calls.some(([raw]) => new URLSearchParams(raw).get('type') === 'eob_match_review')).toBe(true);
    });
  });

  it('ignores unknown type query parameters', async () => {
    render(
      <MemoryRouter initialEntries={['/needs-review?type=not-a-real-queue']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(reviewQueueMock.mock.calls.some(([raw]) => !new URLSearchParams(raw).has('type'))).toBe(true);
    });
  });

  it('loads OCR reviews with assessment filters and opens the shared focus inspector', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'ocr-review-1',
        item_type: 'ocr_quality_review',
        priority: 90,
        status: 'pending',
        source: 'ocr_quality_assessment',
        target_type: 'document',
        target_id: '777',
        reason: 'Overlay alignment is unreliable.',
        metadata: {
          document_id: 777,
          review_status: 'FAILED',
          weakest_dimension: 'overlay',
          weakest_score: 12,
          candidate_state: 'ready',
        },
        deferred_until: null,
        resolved_at: null,
        resolved_action: null,
        created_at: '2026-08-10T12:00:00Z',
      }],
      count: 1,
      total: 1,
      offset: 0,
      limit: 200,
    });
    statsMock.mockResolvedValue({
      total: 1,
      by_type: { ocr_quality_review: 1 },
      by_status: { pending: 1 },
      by_type_status: { ocr_quality_review: { pending: 1 } },
      pending: 1,
    });

    render(
      <MemoryRouter initialEntries={['/needs-review?type=ocr_quality_review&ocr_review_status=FAILED&item=ocr-review-1']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    await waitFor(() => expect(reviewQueueMock.mock.calls.some(([raw]) => {
      const params = new URLSearchParams(raw);
      return params.get('type') === 'ocr_quality_review' && params.get('ocr_review_status') === 'FAILED';
    })).toBe(true));
    expect(await screen.findByLabelText('OCR focus inspector')).toHaveTextContent('777');
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Mark OCR review complete' }));
    await waitFor(() => expect(resolveMock).toHaveBeenCalledWith('ocr-review-1', {
      action: 'mark_reviewed',
    }));
  });

  it('sends search terms to the privacy-safe backend query', async () => {
    render(
      <MemoryRouter initialEntries={['/needs-review?type=ocr_quality_review&q=alignment']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    await waitFor(() => expect(reviewQueueMock.mock.calls.some(([raw]) => {
      const params = new URLSearchParams(raw);
      return params.get('type') === 'ocr_quality_review' && params.get('search') === 'alignment';
    })).toBe(true));
  });

  it('deep-links to an action review and submits edited correction details', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'action-review-1',
        item_type: 'action_classification',
        priority: 80,
        status: 'pending',
        source: 'action_queue',
        target_type: 'action',
        target_id: '42',
        reason: 'Low-confidence action classification',
        metadata: {
          action_type: 'PAY',
          title: 'Pay guessed bill',
          summary: 'Original guess',
          amount: 25,
          document_id: 777,
        },
        deferred_until: null,
        resolved_at: null,
        resolved_action: null,
        created_at: '2026-08-10T12:00:00Z',
      }],
      count: 1,
      offset: 0,
      limit: 200,
    });
    statsMock.mockResolvedValue({
      total: 1,
      by_type: { action_classification: 1 },
      by_status: { pending: 1 },
      pending: 1,
    });

    const { container } = render(
      <MemoryRouter initialEntries={['/needs-review?type=action_classification&item=action-review-1']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    const type = await screen.findByLabelText('Corrected action type');
    expect(container.querySelector('.document-workspace-detail-host .document-workspace-document')).toBeInTheDocument();
    expect(container.querySelector('.document-workspace-frame-preview > iframe')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Actions' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByRole('tab', { name: 'Details' })).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'OCR' })).toBeInTheDocument();
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.change(type, { target: { value: 'TASK' } });
    fireEvent.change(screen.getByLabelText('Corrected task name'), {
      target: { value: 'Send annual statement to accountant' },
    });
    fireEvent.change(screen.getByLabelText('Corrected amount'), { target: { value: '' } });
    expect(screen.getByRole('button', { name: 'Save corrections' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Reset to suggested values' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Save corrections' }));

    await waitFor(() => {
      expect(resolveMock).toHaveBeenCalledWith('action-review-1', {
        action: 'correct',
        payload: {
          action_type: 'TASK',
          title: 'Send annual statement to accountant',
          summary: 'Original guess',
          due_date: null,
          amount: null,
        },
      });
    });
  });

  it('switches between accepting detected values and saving corrections', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'action-review-1',
        item_type: 'action_classification',
        priority: 80,
        status: 'pending',
        source: 'action_queue',
        target_type: 'action',
        target_id: '42',
        reason: 'Low-confidence action classification',
        metadata: {
          action_type: 'PAY',
          title: 'Pay utility bill',
          summary: 'Detected summary',
          amount: 25,
          document_id: 777,
        },
        deferred_until: null,
        resolved_at: null,
        resolved_action: null,
        created_at: '2026-08-10T12:00:00Z',
      }],
      count: 1,
      offset: 0,
      limit: 200,
    });

    render(
      <MemoryRouter>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    const accept = await screen.findByRole('button', { name: 'Accept suggestion' });
    expect(accept).toBeEnabled();
    expect(screen.queryByRole('button', { name: 'Save corrections' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reset to suggested values' })).toBeNull();

    fireEvent.change(await screen.findByLabelText('Corrected amount'), { target: { value: '30' } });
    expect(screen.getByRole('button', { name: 'Save corrections' })).toBeEnabled();
    fireEvent.click(screen.getByRole('button', { name: 'Reset to suggested values' }));

    expect(screen.getByRole('button', { name: 'Accept suggestion' })).toBeEnabled();
    expect(screen.getByLabelText('Corrected amount')).toHaveValue('$25.00');
  });

  it('accepts multiple proposed actions as one document review', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'action-review-1',
        item_type: 'action_classification',
        priority: 80,
        status: 'pending',
        source: 'action_queue',
        target_type: 'action',
        target_id: '42',
        reason: 'Low-confidence action classification',
        metadata: {
          action_type: 'PAY',
          title: 'Pay utility bill',
          summary: 'Detected summary',
          amount: 25,
          document_id: 777,
        },
        deferred_until: null,
        resolved_at: null,
        resolved_action: null,
        created_at: '2026-08-10T12:00:00Z',
      }],
      count: 1,
      offset: 0,
      limit: 200,
    });

    render(
      <MemoryRouter>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'Add action' }));
    fireEvent.change(screen.getByLabelText('Corrected action type for action 2'), {
      target: { value: 'SIGN' },
    });
    fireEvent.change(screen.getByLabelText('Corrected task name for action 2'), {
      target: { value: 'Sign autopay authorization' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Accept 2 actions' }));

    await waitFor(() => expect(resolveMock).toHaveBeenCalledWith('action-review-1', {
      action: 'correct',
      payload: {
        actions: [
          {
            action_type: 'PAY',
            title: 'Pay utility bill',
            summary: 'Detected summary',
            due_date: null,
            amount: 25,
          },
          {
            action_type: 'SIGN',
            title: 'Sign autopay authorization',
            summary: '',
            due_date: null,
            amount: null,
          },
        ],
      },
    }));
  });

  it('requires an amount for payment actions but not a due date', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'action-review-1',
        item_type: 'action_classification',
        priority: 80,
        status: 'pending',
        source: 'action_queue',
        target_type: 'action',
        target_id: '42',
        reason: 'PAY is missing critical action details',
        metadata: {
          action_type: 'PAY',
          title: 'Pay utility bill',
          summary: 'Detected summary',
          document_id: 777,
        },
        deferred_until: null,
        resolved_at: null,
        resolved_action: null,
        created_at: '2026-08-10T12:00:00Z',
      }],
      count: 1,
      offset: 0,
      limit: 200,
    });

    render(
      <MemoryRouter>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Enter an amount to continue. A due date is optional.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Accept suggestion' })).toBeDisabled();

    fireEvent.change(screen.getByLabelText('Corrected amount'), { target: { value: '395' } });
    expect(screen.getByRole('button', { name: 'Save corrections' })).toBeEnabled();
  });

  it('shows persisted values and an Action Queue link after the item is resolved', async () => {
      queueMock.mockResolvedValue({
        items: [{
          id: 'action-review-resolved',
          item_type: 'action_classification',
          priority: 80,
          status: 'resolved',
          source: 'action_queue',
          target_type: 'action',
          target_id: '42',
          reason: 'Correction saved',
          metadata: {
            action_type: 'PAY',
            title: 'Pay utility bill',
            summary: 'Pay the corrected invoice.',
            amount: 395,
            document_id: 777,
          },
          deferred_until: null,
          resolved_at: '2026-08-11T12:00:00Z',
          resolved_action: 'correct',
          created_at: '2026-08-10T12:00:00Z',
        }],
        count: 1,
        offset: 0,
        limit: 200,
      });

    render(
      <MemoryRouter>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Corrections saved')).toBeTruthy();
    expect(screen.getByText('$395.00')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'View action' })).toHaveAttribute(
      'href',
      '#/actions/42',
    );
    expect(screen.queryByLabelText('Corrected amount')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Save corrections' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Not an action' })).toBeNull();
  });

  it('warns before reopening a resolved action review', async () => {
    queueMock.mockResolvedValue({
      items: [{
        id: 'action-review-1',
        item_type: 'action_classification',
        priority: 80,
        status: 'resolved',
        source: 'action_queue',
        target_type: 'action',
        target_id: '42',
        reason: 'Low-confidence action classification',
        metadata: {
          action_type: 'PAY',
          title: 'Pay utility bill',
          amount: 25,
          document_id: 777,
        },
        deferred_until: null,
        resolved_at: '2026-08-11T12:00:00Z',
        resolved_action: 'confirm',
        created_at: '2026-08-10T12:00:00Z',
      }],
      count: 1,
      offset: 0,
      limit: 200,
    });
    statsMock.mockResolvedValue({
      total: 1,
      by_type: { action_classification: 1 },
      by_status: { resolved: 1 },
      by_type_status: { action_classification: { resolved: 1 } },
      pending: 0,
    });

    render(
      <MemoryRouter>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    await screen.findAllByText('Pay utility bill');
    fireEvent.click(await screen.findByRole('button', { name: 'Review status' }));
    fireEvent.click(await screen.findByRole('radio', { name: 'Resolved 1' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Revise decision' }));
    expect(screen.getByText(/completion history is preserved/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Reopen review' }));

    await waitFor(() => expect(undoMock).toHaveBeenCalledWith('action-review-1'));
  });
});
