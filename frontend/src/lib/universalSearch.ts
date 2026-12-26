import { useEffect, useState } from 'react';
import { endpoints } from './api';
import type { DocumentAction } from './documentActions';
import type { DocumentSeries, DocumentSource } from './documentSources';

export const searchTypes = ['documents', 'correspondents', 'series', 'actions'] as const;
export type SearchType = typeof searchTypes[number];
export const searchLabels: Record<SearchType, string> = {
  documents: 'Documents', correspondents: 'Correspondents', series: 'Series', actions: 'Actions',
};
export type SearchItem = { id: string; title: string; to: string; detail?: string };
export type SearchPage = { items: SearchItem[]; total: number; hasNext: boolean };
type SearchState = { key: string; loading: boolean; page: SearchPage | null; error: string | null };

export function searchUrl(query: string, type?: SearchType) {
  const params = new URLSearchParams({ q: query });
  if (type) params.set('type', type);
  return `/search?${params}`;
}

export async function fetchSearchPage(type: SearchType, query: string, page: number, size: number): Promise<SearchPage> {
  if (type === 'documents') {
    const params = new URLSearchParams({ search: query, page: String(page), page_size: String(size), include_custom_fields: 'false' });
    const response = await endpoints.documentViews.browseDocuments(params.toString()) as {
      results: Array<{ id: number; title: string }>; count: number; next_page: number | null;
    };
    return {
      items: response.results.map((item) => ({ id: String(item.id), title: item.title, to: `/document-views/${item.id}` })),
      total: response.count, hasNext: response.next_page !== null,
    };
  }
  if (type === 'actions') {
    const params = new URLSearchParams({ search: query, limit: String(size), offset: String((page - 1) * size), include_not_ready: 'true' });
    const response = await endpoints.actionQueue.actions(params.toString()) as { actions: DocumentAction[]; total: number };
    return {
      items: response.actions.map((item) => ({
        id: String(item.id), title: item.title || item.document_title || `Action ${item.id}`,
        to: `/actions/${item.id}`, detail: [item.correspondent, item.status].filter(Boolean).join(' · '),
      })),
      total: response.total, hasNext: page * size < response.total,
    };
  }
  const needle = query.toLocaleLowerCase();
  const items = type === 'correspondents'
    ? (await endpoints.documentSources.list(new URLSearchParams({ search: query }).toString()) as DocumentSource[])
      .map((item) => ({ id: String(item.correspondent_id), title: item.current_name, to: `/correspondents-home/${item.correspondent_id}` }))
    : (await endpoints.documentSources.series() as DocumentSeries[])
      .filter((item) => [item.name, item.discriminator].some((value) => value?.toLocaleLowerCase().includes(needle)))
      .map((item) => ({ id: item.id, title: item.name, to: `/coverage/series/${encodeURIComponent(item.id)}`, detail: item.discriminator || undefined }));
  return { items: items.slice((page - 1) * size, page * size), total: items.length, hasNext: page * size < items.length };
}

export function useSearchPage(type: SearchType, query: string, page: number, size: number, delay = 0) {
  const [state, setState] = useState<SearchState>({ key: '', loading: false, page: null, error: null });
  const [revision, setRevision] = useState(0);
  const key = JSON.stringify([type, query, page, size, revision]);
  useEffect(() => {
    let active = true;
    if (!query) {
      setState({ key, loading: false, page: null, error: null });
      return () => { active = false; };
    }
    setState({ key, loading: true, page: null, error: null });
    const timer = window.setTimeout(() => {
      void fetchSearchPage(type, query, page, size).then((result) => {
        if (active) setState({ key, loading: false, page: result, error: null });
      }).catch((reason: unknown) => {
        if (active) setState({
          key, loading: false, page: null,
          error: reason instanceof TypeError ? 'The search service returned an unexpected response.' : reason instanceof Error ? reason.message : 'Search failed.',
        });
      });
    }, delay);
    return () => { active = false; window.clearTimeout(timer); };
  }, [type, query, page, size, delay, key]);
  const visible = state.key === key ? state : { loading: Boolean(query), page: null, error: null };
  return { ...visible, retry: () => setRevision((value) => value + 1) };
}
