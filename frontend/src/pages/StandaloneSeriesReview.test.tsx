import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import StandaloneSeriesReview from './StandaloneSeriesReview';

const mocks = vi.hoisted(() => ({ expectations: vi.fn(), setupSeries: vi.fn(), getSeriesSetup: vi.fn() }));
vi.mock('../lib/api', () => ({
  ApiError: class ApiError extends Error { status: number; constructor(message: string, status: number) { super(message); this.status = status; } },
  endpoints: { documentSources: mocks },
}));
beforeEach(() => {
  sessionStorage.clear();
  vi.resetAllMocks();
  mocks.expectations.mockResolvedValue([{ id: 'legacy', source_correspondent_id: 41, series_id: null, name: 'Annual statement', kind: 'statement', expectation_mode: 'periodic', status: 'confirmed' }]);
  mocks.setupSeries.mockResolvedValue({ series: { id: 'created' } });
});
function renderPage() {
  render(<MemoryRouter initialEntries={['/sources/41/series/review/legacy']}><Routes>
    <Route path="/sources/:correspondentId/series/review/:expectationId" element={<StandaloneSeriesReview />} />
    <Route path="/coverage/series/:seriesId/settings" element={<p>Series settings opened</p>} />
  </Routes></MemoryRouter>);
}
it('attaches a legacy schedule only after confirmation', async () => {
  renderPage();
  expect(await screen.findByText('Annual statement')).toBeInTheDocument();
  expect(mocks.setupSeries).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Create series and attach schedule' }));
  await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledWith(expect.objectContaining({
    standalone_expectation_id: 'legacy',
    series: { source_correspondent_id: 41, name: 'Annual statement', kind: 'statement', document_ids: [] },
  })));
  expect(await screen.findByText('Series settings opened')).toBeInTheDocument();
});
it('retries the same request after an uncertain failure', async () => {
  mocks.setupSeries.mockRejectedValueOnce(new Error('Network failed'));
  renderPage();
  fireEvent.click(await screen.findByRole('button', { name: 'Create series and attach schedule' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('result is unknown');
  fireEvent.click(screen.getByRole('button', { name: 'Retry the same request' }));
  expect(await screen.findByText('Series settings opened')).toBeInTheDocument();
  expect(mocks.setupSeries.mock.calls[0][0]).toEqual(mocks.setupSeries.mock.calls[1][0]);
});
