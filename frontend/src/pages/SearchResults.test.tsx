import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import SearchResults from './SearchResults';

vi.mock('../lib/api', () => ({
  endpoints: {
    documentViews: { browseDocuments: vi.fn() },
    documentSources: { list: vi.fn(), series: vi.fn() },
    actionQueue: { actions: vi.fn() },
  },
}));

describe('SearchResults', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({ results: [{ id: 8, title: 'Energy bill' }], count: 26, next_page: 2 });
    vi.mocked(endpoints.documentSources.list).mockResolvedValue([{ correspondent_id: 3, current_name: 'Energy Co' }]);
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([{ id: 's/1', name: 'Energy series' }, { id: 'other', name: 'Other' }]);
    vi.mocked(endpoints.actionQueue.actions).mockResolvedValue({ actions: [{ id: 5, title: 'Pay energy bill' }], total: 1 });
  });

  function setup(url: string) {
    render(<MemoryRouter initialEntries={[url]}><Routes><Route path="/search" element={<SearchResults />} /></Routes></MemoryRouter>);
  }

  it('filters to matching series and opens its encoded destination', async () => {
    setup('/search?q=energy&type=series');
    expect(await screen.findByRole('link', { name: 'Energy series' })).toHaveAttribute('href', '/coverage/series/s%2F1');
    expect(screen.queryByText('Other')).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: /Documents/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Series' })).toHaveAttribute('aria-current', 'page');
  });

  it('paginates document results without truncating them to suggestions', async () => {
    setup('/search?q=energy');
    const heading = await screen.findByRole('heading', { name: 'Documents (26)' });
    const section = heading.closest('section')!;
    fireEvent.click(within(section).getByRole('button', { name: 'Next documents' }));
    await screen.findByText('Page 2');
    expect(vi.mocked(endpoints.documentViews.browseDocuments).mock.lastCall?.[0]).toContain('page=2');
  });

  it('shows empty and per-category failure states', async () => {
    vi.mocked(endpoints.documentSources.list).mockResolvedValue([]);
    vi.mocked(endpoints.actionQueue.actions).mockRejectedValue(new Error('Unavailable'));
    setup('/search?q=energy');
    expect(await screen.findByText('No matches.')).toBeInTheDocument();
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not search actions: Unavailable');
    expect(await screen.findByRole('link', { name: 'Energy bill' })).toBeInTheDocument();
  });
});
