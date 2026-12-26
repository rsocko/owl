import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import BackgroundPeriodRetries from './BackgroundPeriodRetries';

const mocks = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../lib/api', () => ({ api: mocks }));
const documents = [{ id: 1, title: 'Local statement', created: '2026-01-01', document_type: 'Statement', tags: [] }];
const pending = { document_id: 1, state: 'pending', attempts: 1, max_attempts: 3, next_attempt_at: '2026-01-01T10:00:00Z', last_error: 'unavailable' };
const exhausted = { document_id: 99, state: 'exhausted', attempts: 3, max_attempts: 3, next_attempt_at: null, last_error: 'analysis_interrupted' };
const saved = {
  document_id: 1, status: 'ambiguous', candidates: [], analyzed_at: '2026-01-01',
  input_revision: 'a', source_revision: 'a', ai_status: 'invalid', ocr_truncated: false, model_input_truncated: false, stale: true,
};

function setup() {
  const onRetryBusyChange = vi.fn();
  render(<BackgroundPeriodRetries documents={documents} onPreview={vi.fn()} disabled={false} onRetryBusyChange={onRetryBusyChange} />);
  return { onRetryBusyChange };
}

beforeEach(() => vi.resetAllMocks());

describe('background covered-period retries', () => {
  it('paginates the global queue and reviews an unknown document without running AI', async () => {
    mocks.get.mockImplementation((path: string) => {
      if (path.endsWith('?offset=0')) return Promise.resolve({ retries: [pending], truncated: true, next_offset: 100 });
      if (path.endsWith('?offset=100')) return Promise.resolve({ retries: [exhausted], truncated: false, next_offset: null });
      return Promise.resolve(null);
    });
    setup();
    expect(screen.getByText(/entire configured Paperless deployment/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load background retry queue' }));
    expect(await screen.findByText(/1 of 3 automatic attempts/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Load more retries' }));
    expect(await screen.findByText(/Not in this correspondent/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Review document #99' }));
    expect(await screen.findByText('No saved evidence is available for this document.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Review background retry document 99' })).toHaveFocus();
    expect(screen.getByText(/Verify its ID before retrying/)).toBeInTheDocument();
    expect(screen.getByText(/OCR text may be sent to the configured provider/)).toBeInTheDocument();
    expect(mocks.get).toHaveBeenCalledWith('/api/covered-date-evidence/retries?offset=100');
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('retries only the reviewed ID, preserves old evidence on failure, and refreshes the queue', async () => {
    const { onRetryBusyChange } = setup();
    mocks.get.mockImplementation((path: string) => path.includes('/retries?')
      ? Promise.resolve({ retries: [pending], truncated: false, next_offset: null }) : Promise.resolve(saved));
    mocks.post.mockResolvedValue({
      results: [], failures: [{ document_id: 1, code: 'document_error', message: 'Document fetch failed' }],
      retry_document_ids: [1], complete: false,
    });
    fireEvent.click(screen.getByRole('button', { name: 'Load background retry queue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document #1' }));
    expect(await screen.findByText(/Stale: source changed/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry document #1' }));
    expect(await screen.findByText(/Document fetch failed/)).toBeInTheDocument();
    expect(screen.getByText(/Saved evidence shown below is from before this retry/)).toBeInTheDocument();
    expect(screen.getByText(/Analysis is incomplete/)).toBeInTheDocument();
    expect(screen.getByText(/Current queue status: Pending/)).toBeInTheDocument();
    expect(mocks.post).toHaveBeenCalledWith('/api/covered-date-evidence/analyze', { document_ids: [1] });
    expect(mocks.get.mock.calls.filter(([path]) => path.endsWith('?offset=0'))).toHaveLength(2);
    expect(onRetryBusyChange).toHaveBeenCalledWith(true);
    await waitFor(() => expect(onRetryBusyChange).toHaveBeenLastCalledWith(false));
  });

  it('does not claim the retry cleared when unavailable evidence remains in the queue', async () => {
    mocks.get.mockImplementation((path: string) => path.includes('/retries?')
      ? Promise.resolve({ retries: [pending], truncated: false, next_offset: null }) : Promise.resolve(null));
    mocks.post.mockResolvedValue({
      results: [{ ...saved, status: 'unavailable', ai_status: 'unavailable' }],
      failures: [], retry_document_ids: [], complete: true,
    });
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Load background retry queue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document #1' }));
    await screen.findByText('No saved evidence is available for this document.');
    fireEvent.click(screen.getByRole('button', { name: 'Retry document #1' }));
    const detail = await screen.findByRole('region', { name: 'Review background retry document 1' });
    expect(await within(detail).findByText(/Current queue status: Pending/)).toBeInTheDocument();
    expect(within(detail).getByText(/completion does not confirm a covered period/)).toBeInTheDocument();
    expect(within(detail).getByText(/AI Unavailable/)).toBeInTheDocument();
  });

  it('keeps pages and reports errors when pagination fails', async () => {
    mocks.get.mockImplementation((path: string) => path.endsWith('?offset=0')
      ? Promise.resolve({ retries: [pending], truncated: true, next_offset: 100 }) : Promise.reject(new Error('offline')));
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Load background retry queue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Load more retries' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('offline');
    expect(screen.getByText(/Queue information may be out of date/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Review document #1' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Load more retries' })).toBeEnabled();
  });

  it('reports a retry request failure and retains the refreshed queue status', async () => {
    mocks.get.mockImplementation((path: string) => path.includes('/retries?')
      ? Promise.resolve({ retries: [pending], truncated: false, next_offset: null }) : Promise.resolve(saved));
    mocks.post.mockRejectedValue(new Error('Covered-date analysis is already running.'));
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Load background retry queue' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Review document #1' }));
    await screen.findByText(/Stale: source changed/);
    fireEvent.click(screen.getByRole('button', { name: 'Retry document #1' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('already running');
    await waitFor(() => expect(screen.getByText(/Current queue status: Pending/)).toBeInTheDocument());
    expect(screen.getByText(/Saved evidence shown below is from before this retry/)).toBeInTheDocument();
    expect(screen.queryByText(/completion does not confirm/)).not.toBeInTheDocument();
  });
});
