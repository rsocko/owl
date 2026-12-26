import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DocumentComparisonDialog from './DocumentComparisonDialog';

const { core } = vi.hoisted(() => ({ core: vi.fn() }));
vi.mock('../../lib/api', () => ({
  endpoints: {
    intake: { documentCore: core },
    documents: { previewUrl: (id: number) => `/preview/${id}` },
  },
}));

beforeEach(() => {
  core.mockReset().mockImplementation((id: number) => Promise.resolve({
    document: {
      id, title: `Bill ${id}`, created: '2026-10-10',
      review_fields: [{ field_key: 'document_amount', value: id === 1 ? '96.42' : '84.20' }],
    },
  }));
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(
    new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }),
  )));
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn().mockReturnValue('blob:preview') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});

it('loads both real document previews and their key metadata independently', async () => {
  const close = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={close} />);
  expect(await screen.findByTitle('Preview of document #1')).toHaveAttribute('src', expect.stringContaining('blob:preview'));
  expect(await screen.findByTitle('Preview of document #2')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith('/preview/1', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(fetch).toHaveBeenCalledWith('/preview/2', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(await screen.findByText('96.42')).toBeInTheDocument();
  expect(screen.getByText('84.20')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
  expect(close).toHaveBeenCalledOnce();
});

it('reports a metadata failure without hiding either PDF preview', async () => {
  core.mockImplementation((id: number) => id === 1
    ? Promise.reject(new Error('Paperless unavailable'))
    : Promise.resolve({ document: { id, title: 'Bill 2', created: '2026-10-10' } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText(/Metadata for document #1 unavailable: Paperless unavailable/)).toBeInTheDocument();
  await waitFor(() => expect(screen.getByTitle('Preview of document #1')).toBeInTheDocument());
  expect(screen.getByTitle('Preview of document #2')).toBeInTheDocument();
});

it('retries one failed preview without interrupting the other', async () => {
  let firstAttempts = 0;
  vi.mocked(fetch).mockImplementation((input) => {
    if (input === '/preview/1' && firstAttempts++ === 0) {
      return Promise.resolve(new Response('Unavailable', { status: 503 }));
    }
    return Promise.resolve(new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }));
  });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText('Preview unavailable')).toBeInTheDocument();
  expect(await screen.findByTitle('Preview of document #2')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
  expect(await screen.findByTitle('Preview of document #1')).toBeInTheDocument();
  expect(screen.getByTitle('Preview of document #2')).toBeInTheDocument();
});
