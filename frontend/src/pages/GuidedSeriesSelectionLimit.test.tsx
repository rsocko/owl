import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import GuidedSeriesSetup from './GuidedSeriesSetup';

const mocks = vi.hoisted(() => ({
  get: vi.fn(), series: vi.fn(), documents: vi.fn(), acquisitionSources: vi.fn(), setupSeries: vi.fn(),
}));
vi.mock('../lib/api', () => ({
  ApiError: class ApiError extends Error { status = 400; },
  endpoints: { documentSources: mocks },
}));
vi.mock('../components/GuidedSeriesAccountMatches', () => ({
  default: ({ selected, onSelectionChange, selectionError }: { selected: number[]; onSelectionChange: (ids: number[]) => void; selectionError?: string | null }) => <>
    <span>{selected.length} selected in test</span>
    {selectionError ? <p role="alert">{selectionError}</p> : null}
    <button onClick={() => onSelectionChange(Array.from({ length: 5000 }, (_, index) => index + 1))}>Select 5000</button>
    <button onClick={() => onSelectionChange(Array.from({ length: 5001 }, (_, index) => index + 1))}>Select 5001</button>
  </>,
}));

beforeEach(() => {
  vi.resetAllMocks();
  sessionStorage.clear();
  mocks.get.mockResolvedValue({ correspondent_id: 41, current_name: 'Bank', lifecycle: 'active', disposition: 'expectations_configured' });
  mocks.series.mockResolvedValue([]);
  mocks.documents.mockResolvedValue(Array.from({ length: 5001 }, (_, index) => ({
    id: index + 1, title: `Document ${index + 1}`, created: '2026-01-01', document_type: 'Statement', tags: [],
  })));
  mocks.acquisitionSources.mockResolvedValue([]);
  mocks.setupSeries.mockResolvedValue({ series: { id: 'new' } });
});

it('rejects an oversized selection without changing selection or acknowledgement', async () => {
  render(<MemoryRouter initialEntries={['/sources/41/series/new']}>
    <Routes><Route path="/sources/:correspondentId/series/new" element={<GuidedSeriesSetup />} />
      <Route path="/coverage/series/:seriesId" element={<div>Saved</div>} /></Routes>
  </MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('What document do you expect?'), { target: { value: 'Statements' } });
  fireEvent.change(screen.getByLabelText('What should happen?'), { target: { value: 'none' } });
  fireEvent.click(screen.getByRole('button', { name: 'Find possible matches' }));
  fireEvent.click(screen.getByRole('button', { name: 'Select 5000' }));
  fireEvent.click(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Select 5001' }));
  expect(screen.getByRole('alert')).toHaveTextContent('at most 5,000');
  expect(screen.getByText('5000 selected in test')).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: /I reviewed the selected documents/ })).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Continue to settings' }));
  fireEvent.click(screen.getByRole('button', { name: 'Create series' }));
  await waitFor(() => expect(mocks.setupSeries).toHaveBeenCalledOnce());
  expect(mocks.setupSeries.mock.calls[0][0].series.document_ids).toHaveLength(5000);
});
