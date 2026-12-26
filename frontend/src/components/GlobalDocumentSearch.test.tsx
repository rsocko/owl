import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import GlobalDocumentSearch from './GlobalDocumentSearch';

vi.mock('../lib/api', () => ({
  endpoints: {
    documentViews: { browseDocuments: vi.fn() },
    documentSources: { list: vi.fn(), series: vi.fn() },
    actionQueue: { actions: vi.fn() },
  },
}));

function Location() {
  const location = useLocation();
  return <span data-testid="location">{location.pathname}{location.search}</span>;
}

describe('GlobalDocumentSearch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({ results: [{ id: 8, title: 'Energy bill' }], count: 1, next_page: null });
    vi.mocked(endpoints.documentSources.list).mockResolvedValue([{ correspondent_id: 3, current_name: 'Energy Co' }]);
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ id: 's/1', name: 'Energy series' }]);
    vi.mocked(endpoints.actionQueue.actions).mockResolvedValue({ actions: [{ id: 5, title: 'Pay energy bill', status: 'pending' }], total: 1 });
  });

  function setup() {
    render(<MemoryRouter><GlobalDocumentSearch /><Routes><Route path="*" element={<Location />} /></Routes></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: /Search OWL/ }));
    return screen.getByRole('combobox', { name: 'Search OWL' });
  }

  it('groups all four types, navigates with the keyboard, and supports the shortcut and Escape', async () => {
    const input = setup();
    fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
    expect(input).toHaveFocus();
    fireEvent.change(input, { target: { value: 'energy' } });
    expect(await screen.findByRole('option', { name: 'Energy bill' })).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Energy Co' })).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: 'Energy series' })).toBeInTheDocument();
    expect(await screen.findByRole('option', { name: /Pay energy bill/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    expect(screen.getByRole('option', { name: 'Energy bill' })).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Escape' });
    expect(screen.queryByRole('listbox')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Search OWL/ }));
    const reopened = screen.getByRole('combobox', { name: 'Search OWL' });
    fireEvent.keyDown(reopened, { key: 'ArrowDown' });
    fireEvent.keyDown(reopened, { key: 'Enter' });
    expect(screen.getByTestId('location')).toHaveTextContent('/document-views/8');
  });

  it('submits all results and links to filtered results', async () => {
    const input = setup();
    fireEvent.change(input, { target: { value: 'energy' } });
    expect(await screen.findByRole('link', { name: 'View all series' })).toHaveAttribute('href', '/search?q=energy&type=series');
    fireEvent.submit(input.closest('form')!);
    expect(screen.getByTestId('location')).toHaveTextContent('/search?q=energy');
  });

  it('filters suggestions and preserves the query in filtered results', async () => {
    const input = setup();
    fireEvent.change(input, { target: { value: 'energy' } });
    expect(await screen.findByRole('option', { name: 'Energy series' })).toBeInTheDocument();
    expect(screen.getByText('Series (1)')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Series' }));
    expect(screen.queryByRole('option', { name: 'Energy bill' })).not.toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Energy series' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'View all series' })[0]).toHaveAttribute('href', '/search?q=energy&type=series');
    fireEvent.submit(input.closest('form')!);
    expect(screen.getByTestId('location')).toHaveTextContent('/search?q=energy&type=series');
  });

  it('keeps other categories usable when one fails and can retry', async () => {
    vi.mocked(endpoints.documentSources.series).mockRejectedValueOnce(new Error('Offline'));
    const input = setup();
    fireEvent.change(input, { target: { value: 'energy' } });
    expect(await screen.findByText(/Series unavailable: Offline/)).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'Energy bill' })).toBeInTheDocument();
    fireEvent.click(within(screen.getByText(/Series unavailable: Offline/)).getByRole('button', { name: 'Retry' }));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Energy series' })).toBeInTheDocument());
  });

  it('ignores a late response from an earlier query', async () => {
    let resolveOld!: (value: unknown) => void;
    vi.mocked(endpoints.documentViews.browseDocuments)
      .mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValue({ results: [{ id: 11, title: 'New result' }], count: 1, next_page: null });
    const input = setup();
    fireEvent.change(input, { target: { value: 'old' } });
    await waitFor(() => expect(resolveOld).toBeDefined());
    fireEvent.change(input, { target: { value: 'new' } });
    expect(await screen.findByRole('option', { name: 'New result' })).toBeInTheDocument();
    resolveOld({ results: [{ id: 1, title: 'Old result' }], count: 1, next_page: null });
    await waitFor(() => expect(screen.queryByRole('option', { name: 'Old result' })).not.toBeInTheDocument());
  });
});
