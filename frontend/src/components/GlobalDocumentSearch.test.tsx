import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import GlobalDocumentSearch from './GlobalDocumentSearch';

vi.mock('../lib/api', () => ({
  endpoints: { documentViews: { browseCatalog: vi.fn(), browseDocuments: vi.fn() } },
}));

function Location() {
  const location = useLocation();
  return <span>{location.pathname}{location.search}</span>;
}

describe('GlobalDocumentSearch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({ results: [{ id: 8, title: 'Energy bill' }] });
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({ correspondents: [{ id: 3, name: 'Energy Co' }] });
  });

  it('offers document and correspondent suggestions and submits a global search', async () => {
    render(<MemoryRouter><GlobalDocumentSearch /><Routes><Route path="*" element={<Location />} /></Routes></MemoryRouter>);
    fireEvent.change(screen.getByRole('searchbox', { name: 'Search all documents' }), { target: { value: 'energy' } });
    expect(await screen.findByRole('link', { name: 'Energy bill' })).toHaveAttribute('href', '/document-views/8');
    expect(screen.getByRole('link', { name: 'Energy Co' })).toHaveAttribute('href', '/correspondents-home/3');
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    expect(screen.getByText('/document-views?search=energy')).toBeInTheDocument();
  });
});
