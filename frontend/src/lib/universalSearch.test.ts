import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from './api';
import { fetchSearchPage, searchUrl } from './universalSearch';

vi.mock('./api', () => ({
  endpoints: {
    documentViews: { browseDocuments: vi.fn() },
    documentSources: { list: vi.fn(), series: vi.fn() },
    actionQueue: { actions: vi.fn() },
  },
}));

describe('universal search sources', () => {
  beforeEach(() => vi.clearAllMocks());

  it('passes query and pagination to the document and action APIs', async () => {
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({ results: [{ id: 9, title: 'Bill' }], count: 51, next_page: 3 });
    vi.mocked(endpoints.actionQueue.actions).mockResolvedValue({ actions: [{ id: 4, title: 'Pay' }], total: 51 });
    expect(await fetchSearchPage('documents', 'a & b', 2, 25)).toMatchObject({ total: 51, hasNext: true, items: [{ to: '/document-views/9' }] });
    expect(new URLSearchParams(vi.mocked(endpoints.documentViews.browseDocuments).mock.lastCall![0]).get('search')).toBe('a & b');
    expect(await fetchSearchPage('actions', 'a & b', 2, 25)).toMatchObject({ total: 51, hasNext: true, items: [{ to: '/actions/4' }] });
    expect(new URLSearchParams(vi.mocked(endpoints.actionQueue.actions).mock.lastCall![0]).get('offset')).toBe('25');
    expect(searchUrl('a & b', 'actions')).toBe('/search?q=a+%26+b&type=actions');
  });

  it('paginates the complete matching series catalog', async () => {
    vi.mocked(endpoints.documentSources.series).mockResolvedValue([
      { id: 'one', name: 'Monthly', discriminator: 'Energy' },
      { id: 'two', name: 'Energy', discriminator: null },
      { id: 'three', name: 'Unrelated' },
    ]);
    expect(await fetchSearchPage('series', 'energy', 2, 1)).toMatchObject({
      total: 2, hasNext: false, items: [{ title: 'Energy', to: '/coverage/series/two' }],
    });
  });
});
