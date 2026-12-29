import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import DocumentInvestigationTab from './DocumentInvestigationTab';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), relationshipMetadata: vi.fn() }));
vi.mock('../../../lib/api', () => ({
  api: { get: mocks.get, post: mocks.post },
  endpoints: { intake: { relationshipMetadata: mocks.relationshipMetadata } },
}));

const linkedRelationships = {
  relationships: [
    { source_document_id: 1, target_document_id: 2, removed_at: null },
    { source_document_id: 3, target_document_id: 1, removed_at: null },
    { source_document_id: 1, target_document_id: 4, removed_at: '2026-01-01T00:00:00Z' },
  ],
};

function renderInvestigation(documentId = 1, onOpenActions = vi.fn()) {
  render(
    <MemoryRouter>
      <DocumentInvestigationTab documentId={documentId} onOpenActions={onOpenActions} />
    </MemoryRouter>,
  );
  return onOpenActions;
}

describe('DocumentInvestigationTab', () => {
  beforeEach(() => {
    window.localStorage.clear();
    mocks.get.mockReset().mockImplementation((path: string) => {
      if (path.includes('/api/relationships/documents/')) return Promise.resolve(linkedRelationships);
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });
    mocks.post.mockReset();
    mocks.relationshipMetadata.mockReset().mockImplementation(async (id: number) => ({ id, title: `Linked ${id}` }));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('requires consent, sends only the explicitly selected linked documents, and shows answer sources', async () => {
    mocks.post.mockResolvedValue({
      id: 'job-1',
      status: 'completed',
      answer: 'A useful summary. OCR was truncated to the configured per-document limit.',
      sources: [{ id: 1, title: 'Main bill' }, { id: 2, title: 'Linked bill' }],
      error: null,
    });
    const openActions = renderInvestigation();

    expect(await screen.findByLabelText('Linked 2 #2')).toBeInTheDocument();
    expect(screen.getByLabelText('Linked 3 #3')).toBeInTheDocument();
    expect(screen.queryByLabelText('Linked 4 #4')).not.toBeInTheDocument();
    expect(screen.getByText(/up to 12,000 OCR characters per document/i)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', {
      name: 'Summarize this document and identify its key dates, amounts, and obligations.',
    }));
    fireEvent.click(screen.getByLabelText(/Linked 2/));
    const question = screen.getByRole('textbox', { name: 'Question' });
    expect(question).toHaveValue('Summarize this document and identify its key dates, amounts, and obligations.');
    expect(screen.getByRole('button', { name: 'Start investigation' })).toBeDisabled();
    fireEvent.click(screen.getByLabelText(/I understand and agree/));
    fireEvent.click(screen.getByRole('button', { name: 'Start investigation' }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/investigations', {
      document_id: 1,
      question: 'Summarize this document and identify its key dates, amounts, and obligations.',
      related_document_ids: [2],
      provider_consent: true,
    }));
    expect(await screen.findByText('A useful summary. OCR was truncated to the configured per-document limit.')).toBeInTheDocument();
    const sources = screen.getByRole('list');
    expect(within(sources).getByRole('link', { name: 'Main bill' })).toHaveAttribute('href', '/document-views/1');
    expect(within(sources).getByRole('link', { name: 'Linked bill' })).toHaveAttribute('href', '/document-views/2');
    expect(screen.getByText(/No Owl action has been created/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Open Actions to draft a follow-up' }));
    expect(openActions).toHaveBeenCalledOnce();
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBe('job-1');
  });

  it('limits related selections to four and disables sending when the question exceeds the limit', async () => {
    mocks.get.mockImplementation((path: string) => path.includes('/api/relationships/documents/')
      ? Promise.resolve({ relationships: Array.from({ length: 5 }, (_, index) => ({
        source_document_id: 1, target_document_id: index + 2, removed_at: null,
      })) })
      : Promise.reject(new Error(`Unexpected GET ${path}`)));
    renderInvestigation();
    const first = await screen.findByLabelText(/Linked 2/);
    fireEvent.click(first);
    fireEvent.click(screen.getByLabelText(/Linked 3/));
    fireEvent.click(screen.getByLabelText(/Linked 4/));
    fireEvent.click(screen.getByLabelText(/Linked 5/));
    expect(screen.getByLabelText(/Linked 6/)).toBeDisabled();
    expect(screen.getByText('Optional linked documents (4 / 4)')).toBeInTheDocument();

    const question = screen.getByRole('textbox', { name: 'Question' });
    fireEvent.change(question, { target: { value: 'x'.repeat(2001) } });
    fireEvent.click(screen.getByLabelText(/I understand and agree/));
    expect(screen.getByRole('button', { name: 'Start investigation' })).toBeDisabled();
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('restores the saved job ID and polls until the background job completes', async () => {
    vi.useFakeTimers();
    window.localStorage.setItem('owl:investigation:last-job:1', 'saved-job');
    let statusReads = 0;
    mocks.get.mockImplementation((path: string) => {
      if (path.includes('/api/relationships/documents/')) return Promise.resolve({ relationships: [] });
      if (path.endsWith('/saved-job')) {
        statusReads += 1;
        return Promise.resolve(statusReads === 1
          ? { id: 'saved-job', status: 'queued', answer: null, sources: [], error: null }
          : { id: 'saved-job', status: 'completed', answer: 'Finished after reload.', sources: [], error: null });
      }
      return Promise.resolve({
        id: 'saved-job', status: 'completed', answer: 'Finished after reload.', sources: [], error: null,
      });
    });
    renderInvestigation();

    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('Saved job ID:')).toHaveTextContent('saved-job');
    expect(screen.getByText('queued')).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000);
      await Promise.resolve();
    });
    expect(screen.getByText('Finished after reload.')).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledWith('/api/investigations/saved-job', expect.anything());

    mocks.get.mockImplementation((path: string) => path.includes('/api/relationships/documents/')
      ? Promise.resolve({ relationships: [] })
      : Promise.reject(Object.assign(new Error('Source access revoked.'), { status: 403 })));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(30_000);
      await Promise.resolve();
    });
    expect(screen.queryByText('Finished after reload.')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('saved report was cleared');
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBeNull();
  });

  it('allows a primary-only investigation when linked-document lookup fails and keeps retry enabled', async () => {
    mocks.get.mockImplementation((path: string) => {
      if (path.includes('/api/relationships/documents/')) {
        return Promise.reject(new Error('Relationship service offline.'));
      }
      return Promise.reject(new Error(`Unexpected GET ${path}`));
    });
    mocks.post.mockResolvedValue({
      id: 'primary-only',
      status: 'completed',
      answer: 'Primary document answer.',
      sources: [{ id: 1, title: 'Main bill' }],
      error: null,
    });
    renderInvestigation();

    expect(await screen.findByText(/continue with this document only/)).toBeInTheDocument();
    const fieldset = screen.getByRole('group', { name: /Optional linked documents/ });
    expect(within(fieldset).queryByRole('button', { name: 'Retry linked documents' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry linked documents' })).toBeEnabled();
    fireEvent.change(screen.getByRole('textbox', { name: 'Question' }), { target: { value: 'Summarize this document.' } });
    fireEvent.click(screen.getByLabelText(/I understand and agree/));
    fireEvent.click(screen.getByRole('button', { name: 'Start investigation' }));

    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/investigations', {
      document_id: 1,
      question: 'Summarize this document.',
      related_document_ids: [],
      provider_consent: true,
    }));
    expect(await screen.findByText('Primary document answer.')).toBeInTheDocument();
  });

  it('clears a saved job ID when its report is no longer found', async () => {
    window.localStorage.setItem('owl:investigation:last-job:1', 'expired-job');
    mocks.get.mockImplementation((path: string) => path.includes('/api/relationships/documents/')
      ? Promise.resolve({ relationships: [] })
      : Promise.reject(Object.assign(new Error('Investigation not found.'), { status: 404 })));
    renderInvestigation();

    expect(await screen.findByRole('alert')).toHaveTextContent('saved report was cleared');
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry loading saved investigation' })).not.toBeInTheDocument();
  });

  it('keeps polling a running job through transient outages with capped backoff', async () => {
    vi.useFakeTimers();
    window.localStorage.setItem('owl:investigation:last-job:1', 'running-job');
    let reads = 0;
    mocks.get.mockImplementation((path: string) => {
      if (path.includes('/api/relationships/documents/')) return Promise.resolve({ relationships: [] });
      reads += 1;
      if (reads === 1) return Promise.resolve({ id: 'running-job', status: 'running', answer: null, sources: [], error: null });
      if (reads <= 7) return Promise.reject(Object.assign(new Error('Unavailable'), { status: 503 }));
      return Promise.resolve({ id: 'running-job', status: 'completed', answer: 'Recovered answer', sources: [], error: null });
    });
    renderInvestigation();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('running')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByRole('alert')).toHaveTextContent('temporarily unavailable');
    expect(screen.getByText('running')).toBeInTheDocument();
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBe('running-job');
    expect(screen.getByRole('button', { name: 'Investigation in progress…' })).toBeDisabled();

    for (const delay of [2000, 4000, 8000, 16000, 30000]) {
      const previousReads = reads;
      await act(async () => { await vi.advanceTimersByTimeAsync(delay - 1); });
      expect(reads).toBe(previousReads);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(reads).toBe(previousReads + 1);
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(30000); });
    expect(screen.getByText('Recovered answer')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('hides a completed report during a transient recheck failure and restores it only after successful verification', async () => {
    vi.useFakeTimers();
    window.localStorage.setItem('owl:investigation:last-job:1', 'completed-job');
    let reads = 0;
    mocks.get.mockImplementation((path: string) => {
      if (path.includes('/api/relationships/documents/')) return Promise.resolve({ relationships: [] });
      reads += 1;
      if (reads === 2) return Promise.reject(new Error('Network offline'));
      return Promise.resolve({
        id: 'completed-job', status: 'completed', answer: 'Sensitive answer',
        sources: [{ id: 2, title: 'Sensitive source' }], error: null,
      });
    });
    renderInvestigation();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText('Sensitive answer')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
    expect(screen.queryByText('Sensitive answer')).not.toBeInTheDocument();
    expect(screen.queryByText('Sensitive source')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('report is hidden');
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBe('completed-job');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('Sensitive answer')).toBeInTheDocument();
    expect(screen.getByText('Sensitive source')).toBeInTheDocument();
  });

  it('automatically retries a transient outage during saved job restoration', async () => {
    vi.useFakeTimers();
    window.localStorage.setItem('owl:investigation:last-job:1', 'restoring-job');
    let reads = 0;
    mocks.get.mockImplementation((path: string) => {
      if (path.includes('/api/relationships/documents/')) return Promise.resolve({ relationships: [] });
      reads += 1;
      return reads === 1 ? Promise.reject(Object.assign(new Error('Unavailable'), { status: 503 }))
        : Promise.resolve({ id: 'restoring-job', status: 'running', answer: null, sources: [], error: null });
    });
    renderInvestigation();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole('alert')).toHaveTextContent('job is preserved');
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBe('restoring-job');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByText('running')).toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('stops retrying and removes the saved job when a retry returns 404', async () => {
    vi.useFakeTimers();
    window.localStorage.setItem('owl:investigation:last-job:1', 'missing-job');
    let reads = 0;
    mocks.get.mockImplementation((path: string) => {
      if (path.includes('/api/relationships/documents/')) return Promise.resolve({ relationships: [] });
      reads += 1;
      return Promise.reject(Object.assign(new Error('Unavailable'), { status: reads === 1 ? 503 : 404 }));
    });
    renderInvestigation();
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole('alert')).toHaveTextContent('retrying automatically');
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(screen.getByRole('alert')).toHaveTextContent('saved report was cleared');
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(reads).toBe(2);
  });

  it.each([404, 503])('explains when the investigation service is unavailable (%s)', async (status) => {
    mocks.post.mockRejectedValue(Object.assign(new Error('Unavailable'), { status }));
    renderInvestigation();
    fireEvent.change(await screen.findByRole('textbox', { name: 'Question' }), { target: { value: 'Summarize this document.' } });
    fireEvent.click(screen.getByLabelText(/I understand and agree/));
    fireEvent.click(screen.getByRole('button', { name: 'Start investigation' }));

    const alert = await screen.findByRole('alert');
    if (status === 503) {
      expect(alert).toHaveTextContent('Settings > Document investigations');
    } else {
      expect(alert).toHaveTextContent('server is up to date');
    }
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBeNull();
  });

  it('does not display a previous document investigation after changing documents', async () => {
    let resolvePost!: (result: unknown) => void;
    mocks.post.mockReturnValue(new Promise((resolve) => { resolvePost = resolve; }));
    const { rerender } = render(
      <MemoryRouter>
        <DocumentInvestigationTab documentId={1} onOpenActions={() => {}} />
      </MemoryRouter>,
    );
    fireEvent.change(await screen.findByRole('textbox', { name: 'Question' }), { target: { value: 'What changed?' } });
    fireEvent.click(screen.getByLabelText(/I understand and agree/));
    fireEvent.click(screen.getByRole('button', { name: 'Start investigation' }));

    rerender(
      <MemoryRouter>
        <DocumentInvestigationTab documentId={9} onOpenActions={() => {}} />
      </MemoryRouter>,
    );
    await waitFor(() => expect(screen.getByRole('textbox', { name: 'Question' })).toHaveValue(''));
    resolvePost({
      id: 'stale-job', status: 'completed', answer: 'Stale answer', sources: [], error: null,
    });
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByText('Stale answer')).not.toBeInTheDocument();
    expect(window.localStorage.getItem('owl:investigation:last-job:1')).toBeNull();
  });
});
