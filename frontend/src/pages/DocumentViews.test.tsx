import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import DocumentViews from './DocumentViews';

vi.mock('../lib/api', () => ({
  endpoints: {
    documentViews: {
      list: vi.fn(),
      browseCatalog: vi.fn(),
      browseDocuments: vi.fn(),
      browseIndicators: vi.fn().mockResolvedValue({ needs_attention: [] }),
      groups: vi.fn(),
      saveGroups: vi.fn(),
    },
  },
}));

const catalog = {
  configured: true,
  generated_at: '2026-08-19T19:00:00Z',
  groups: [
    {
      id: 'daily-review',
      label: 'Daily Review',
      description: 'Frequent checks',
      default_expanded: true,
      views: [
        {
          id: 'inbox',
          label: 'Inbox',
          description: 'Paperless inbox',
          provider: 'paperless',
          source_id: 7,
          launch: 'paperless',
          href: 'https://paperless.test/view/7',
          count: 12,
          availability: 'ready',
          checked_at: '2026-08-19T19:00:00Z',
          error: null,
        },
        {
          id: 'needs-review',
          label: 'Needs Review',
          description: 'Derived OWL review state',
          provider: 'owl',
          source_id: 'triage.pending',
          launch: 'owl',
          href: '/needs-review',
          count: 3,
          availability: 'ready',
          checked_at: '2026-08-19T19:00:00Z',
          error: null,
        },
      ],
    },
    {
      id: 'cleanup',
      label: 'Cleanup',
      description: null,
      default_expanded: false,
      views: [
        {
          id: 'unsupported',
          label: 'Unsupported count',
          description: null,
          provider: 'paperless',
          source_id: 8,
          launch: 'paperless',
          href: 'https://paperless.test/view/8',
          count: null,
          availability: 'unsupported',
          checked_at: '2026-08-19T19:00:00Z',
          error: {
            code: 'saved_view_unsupported',
            message: 'This saved view uses filter rules OWL cannot safely count.',
          },
        },
      ],
    },
  ],
};

describe('DocumentViews', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(endpoints.documentViews.list).mockResolvedValue(catalog);
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({
      views: [{ id: 7, name: 'Inbox' }], correspondents: [], document_types: [], tags: [],
    });
    vi.mocked(endpoints.documentViews.groups).mockResolvedValue({ groups: [] });
    vi.mocked(endpoints.documentViews.browseDocuments).mockResolvedValue({
      results: [], count: 0, next_page: null,
    });
  });

  it('shows Paperless view counts in navigation and keeps only OWL workflows below the browser', async () => {
    render(
      <MemoryRouter>
        <DocumentViews />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('heading', { name: 'Needs Review' })).toBeInTheDocument();
    expect(screen.getByLabelText('12 documents')).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Paperless/ })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Open OWL review/ })).toHaveAttribute('href', '/needs-review');
    expect(screen.queryByRole('heading', { name: 'Inbox' })).not.toBeInTheDocument();
    expect(screen.queryByText('Paperless', { exact: true })).not.toBeInTheDocument();
    expect(screen.getByText('OWL')).toBeInTheDocument();
  });

  it('formats OWL workflow counts', async () => {
    vi.mocked(endpoints.documentViews.list).mockResolvedValue({
      ...catalog,
      groups: [{
        ...catalog.groups[0],
        views: [{ ...catalog.groups[0].views[1], count: 12345 }],
      }],
    });
    render(<MemoryRouter><DocumentViews /></MemoryRouter>);
    expect(await screen.findByLabelText('12,345 documents')).toHaveTextContent('12,345');
  });

  it('keeps OWL workflow groups and omits Paperless shortcut cards', async () => {
    vi.mocked(endpoints.documentViews.list).mockResolvedValue({
      ...catalog,
      groups: [{
        id: 'owl-cleanup',
        label: 'OWL Cleanup',
        description: null,
        default_expanded: false,
        views: [{
          id: 'owl-orphans',
          label: 'Orphan review',
          description: null,
          provider: 'owl',
          source_id: 'triage.orphan-document',
          launch: 'owl',
          href: '/needs-review?type=orphan_document',
          count: 4,
          availability: 'ready',
          checked_at: '2026-08-19T19:00:00Z',
          error: null,
        }],
      }, ...catalog.groups],
    });
    render(
      <MemoryRouter>
        <DocumentViews />
      </MemoryRouter>,
    );

    const cleanup = await screen.findByRole('button', { name: /OWL Cleanup/ });
    expect(cleanup).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(cleanup);

    expect(screen.getByRole('heading', { name: 'Orphan review' })).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Unsupported count' })).not.toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Open OWL review' })
      .some((link) => link.getAttribute('href') === '/needs-review?type=orphan_document')).toBe(true);
  });

  it('refreshes counts on demand', async () => {
    render(
      <MemoryRouter>
        <DocumentViews />
      </MemoryRouter>,
    );

    await screen.findByRole('heading', { name: 'Needs Review' });
    fireEvent.click(screen.getByRole('button', { name: 'Refresh counts' }));

    await waitFor(() => expect(endpoints.documentViews.list).toHaveBeenCalledTimes(2));
  });

  it('keeps the document browser usable when no workflow shortcuts are configured', async () => {
    vi.mocked(endpoints.documentViews.list).mockResolvedValue({
      configured: false,
      generated_at: '2026-08-19T19:00:00Z',
      groups: [],
    });

    render(
      <MemoryRouter>
        <DocumentViews />
      </MemoryRouter>,
    );

    expect(await screen.findByRole('button', { name: 'Choose document view: All documents' })).toBeInTheDocument();
    expect(screen.queryByText('Document Views is not configured')).not.toBeInTheDocument();
  });

  it('shows a retryable global error', async () => {
    vi.mocked(endpoints.documentViews.list).mockRejectedValue(new Error('Catalog unavailable'));

    render(
      <MemoryRouter>
        <DocumentViews />
      </MemoryRouter>,
    );

    expect(await screen.findByText('Catalog unavailable')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });
});
