import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import DocumentWorkspace from './DocumentWorkspace';
import { endpoints } from '../lib/api';

const { queueMock, statsMock, resolveMock, undoMock, coreMock, suggestionsMock, saveMock, seriesSuggestionsMock, relationshipsMock } = vi.hoisted(() => ({
  queueMock: vi.fn(),
  statsMock: vi.fn(),
  resolveMock: vi.fn(),
  undoMock: vi.fn(),
  coreMock: vi.fn(),
  suggestionsMock: vi.fn(),
  saveMock: vi.fn(),
  seriesSuggestionsMock: vi.fn(),
  relationshipsMock: vi.fn(),
}));

vi.mock('../lib/api', () => ({
  endpoints: {
    documentSources: { seriesSuggestions: seriesSuggestionsMock },
    triage: {
      queue: queueMock,
      stats: statsMock,
      resolve: resolveMock,
      defer: vi.fn(),
      dismiss: vi.fn(),
      undo: undoMock,
      bulk: vi.fn(),
      bulkConfirmThreshold: vi.fn(),
      populate: vi.fn(),
      scanNaming: vi.fn().mockResolvedValue({ items_created: 0, incomplete_groups: 0 }),
    },
    intake: {
      documentCore: coreMock,
      documentOcr: vi.fn().mockResolvedValue({ text: '' }),
      documentSuggestions: suggestionsMock,
      saveDocument: saveMock,
      documentRelationships: relationshipsMock,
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
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(
    new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }),
  )));
  queueMock.mockReset();
  statsMock.mockReset();
  resolveMock.mockReset();
  undoMock.mockReset();
  coreMock.mockReset();
  suggestionsMock.mockReset();
  saveMock.mockReset();
  seriesSuggestionsMock.mockReset();
  relationshipsMock.mockReset();
  vi.mocked(endpoints.triage.scanNaming).mockReset().mockResolvedValue({ items_created: 0, incomplete_groups: 0 });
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
  it('opens a grouped series title review without generic decision actions', async () => {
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
      .toHaveAttribute('href', '/coverage/series/series%201?titleSchedule=schedule%201');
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
    fireEvent.click(screen.getByText('1 series decision to review'));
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
      expect(queueMock).toHaveBeenCalledWith('type=eob_match_review&status=pending&limit=200');
    });
  });

  it('ignores unknown type query parameters', async () => {
    render(
      <MemoryRouter initialEntries={['/needs-review?type=not-a-real-queue']}>
        <DocumentWorkspace mode="review" />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(queueMock).toHaveBeenCalledWith('status=pending&limit=200');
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

    await waitFor(() => expect(queueMock).toHaveBeenCalledWith(
      'type=ocr_quality_review&status=pending&ocr_review_status=FAILED&limit=200',
    ));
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

    await waitFor(() => expect(queueMock).toHaveBeenCalledWith(
      'type=ocr_quality_review&status=pending&search=alignment&limit=200',
    ));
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
