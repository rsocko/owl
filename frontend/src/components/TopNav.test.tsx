import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TopNav } from './TopNav';
import { endpoints } from '../lib/api';

describe('TopNav', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
    localStorage.clear();
    vi.spyOn(endpoints.documentViews, 'browseCatalog').mockResolvedValue({ views: [] });
  });

  it('identifies the application as OWL', () => {
    render(
      <MemoryRouter>
        <TopNav />
      </MemoryRouter>,
    );

    expect(screen.getByText('OWL')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'OWL home' })).toHaveAttribute('href', '/');
    expect(screen.queryByText(/DI Hub/)).not.toBeInTheDocument();
    expect(screen.getByText('OWL').querySelector('img')).toHaveAttribute('alt', '');
    expect(screen.getByText('OWL').querySelector('img')).toHaveAttribute('width', '24');
    expect(screen.getByText('OWL').querySelector('img')).toHaveAttribute('height', '24');
  });

  it('uses the user-facing Needs Review label and route', () => {
    render(
      <MemoryRouter initialEntries={['/needs-review']}>
        <TopNav />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'Needs Review' })).toHaveAttribute('href', '/needs-review');
    expect(screen.getByRole('link', { name: 'Triage' })).toHaveAttribute('href', '/mobile-triage');
  });

  it('promotes Inbox and Actions to top-level workflow destinations', () => {
    render(
      <MemoryRouter initialEntries={['/inbox']}>
        <TopNav />
      </MemoryRouter>,
    );

    expect(screen.getByRole('link', { name: 'Inbox' })).toHaveAttribute('href', '/inbox');
    expect(screen.getByRole('link', { name: 'Actions' })).toHaveAttribute('href', '/actions');
    expect(screen.queryByText('Intake Review')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Workflow' })).not.toBeInTheDocument();
  });

  it('links to the grouped Document Views launcher', () => {
    render(
      <MemoryRouter initialEntries={['/document-views']}>
        <TopNav />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
    expect(screen.queryByRole('link', { name: 'All documents' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Documents' })).toHaveAttribute('href', '/document-views');
    fireEvent.click(screen.getByRole('button', { name: 'Document shortcuts' }));

    expect(screen.getByRole('link', { name: 'All documents' })).toHaveAttribute(
      'href',
      '/document-views',
    );
    expect(screen.getByRole('link', { name: 'Series' })).toHaveAttribute('href', '/series');
    expect(screen.getByRole('link', { name: 'Correspondents' })).toHaveAttribute('href', '/correspondents-home');
  });

  it('keeps active legacy tools in Browse without a separate All attention entry', () => {
    render(<MemoryRouter><TopNav /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));

    expect(screen.queryByRole('link', { name: 'All attention' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Document Coverage' })).toHaveAttribute('href', '/coverage');
    expect(screen.getByRole('link', { name: 'Corrections' })).toHaveAttribute('href', '/corrections');

    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    const mobileMenu = document.getElementById('topnav-mobile-menu')!;
    fireEvent.click(within(mobileMenu).getByRole('button', { name: 'Browse' }));
    expect(within(mobileMenu).getByRole('link', { name: 'Series' })).toHaveAttribute('href', '/series');
    expect(within(mobileMenu).queryByRole('link', { name: 'All attention' })).not.toBeInTheDocument();
    expect(within(mobileMenu).getByRole('link', { name: 'Document Coverage' })).toHaveAttribute('href', '/coverage');
    expect(within(mobileMenu).getByRole('link', { name: 'Corrections' })).toHaveAttribute('href', '/corrections');
  });

  it('shows pinned Paperless views and opens their saved-view URLs', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({ views: [
      { id: 4, name: 'Bills', show_on_dashboard: true, show_in_sidebar: false },
      { id: 5, name: 'Taxes', show_on_dashboard: false, show_in_sidebar: true },
      { id: 6, name: 'Unpinned', show_on_dashboard: false, show_in_sidebar: false },
    ] });
    render(<MemoryRouter><TopNav /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
    fireEvent.mouseEnter(screen.getByRole('link', { name: 'Documents' }));
    expect(await screen.findByRole('link', { name: 'Bills' })).toHaveAttribute('href', '/document-views?saved_view=4');
    expect(screen.getByRole('link', { name: 'Taxes' })).toHaveAttribute('href', '/document-views?saved_view=5');
    expect(screen.queryByRole('link', { name: 'Unpinned' })).not.toBeInTheDocument();
  });

  it('shows loading and empty states and refreshes pins when reopened', async () => {
    let finish!: (value: { views: [] }) => void;
    vi.mocked(endpoints.documentViews.browseCatalog).mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ views: [{ id: 8, name: 'New pin', show_on_dashboard: true, show_in_sidebar: false }] });
    render(<MemoryRouter><TopNav /></MemoryRouter>);
    const trigger = screen.getByRole('button', { name: 'Browse' });
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Document shortcuts' }));
    expect(screen.getByRole('status')).toHaveTextContent('Loading views');
    finish({ views: [] });
    expect(await screen.findByText('No pinned views.')).toBeInTheDocument();
    fireEvent.click(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole('button', { name: 'Document shortcuts' }));
    expect(await screen.findByRole('link', { name: 'New pin' })).toHaveAttribute('href', '/document-views?saved_view=8');
  });

  it('reports unavailable pins and supports retrying a failed catalog', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({
      views: [{ id: 1, name: 'Unknown', show_on_dashboard: null, show_in_sidebar: null }],
    });
    render(<MemoryRouter><TopNav /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
    fireEvent.click(screen.getByRole('button', { name: 'Document shortcuts' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry views' }));
    expect(await screen.findByText(/pin visibility is unavailable/)).toBeInTheDocument();
    expect(screen.queryByText('No pinned views.')).not.toBeInTheDocument();
  });

  it('shows pinned shortcuts in the mobile menu', async () => {
    vi.mocked(endpoints.documentViews.browseCatalog).mockResolvedValue({ views: [
      { id: 4, name: 'Bills', show_on_dashboard: true, show_in_sidebar: false },
    ] });
    render(<MemoryRouter><TopNav /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    const mobileMenu = document.getElementById('topnav-mobile-menu')!;
    fireEvent.click(Array.from(mobileMenu.querySelectorAll('button')).find((button) => button.textContent === 'Browse')!);
    expect(within(mobileMenu).getByRole('link', { name: 'Documents' })).toHaveAttribute('href', '/document-views');
    fireEvent.click(within(mobileMenu).getByRole('button', { name: 'Document shortcuts' }));
    expect(await screen.findByRole('link', { name: 'Bills' })).toHaveAttribute('href', '/document-views?saved_view=4');
  });

  it('places OCR Quality with analytics rather than operational document queues', () => {
    render(
      <MemoryRouter initialEntries={['/ocr-quality']}>
        <TopNav />
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Analytics' }));
    expect(screen.getByRole('link', { name: 'OCR Quality' })).toHaveAttribute(
      'href',
      '/ocr-quality',
    );
  });

  it('closes a dropdown with Escape and returns focus to its trigger', () => {
    render(<MemoryRouter><TopNav /></MemoryRouter>);
    const trigger = screen.getByRole('button', { name: 'Browse' });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
  });

  it('opens the document flyout with the keyboard and closes it without closing Browse', async () => {
    render(<MemoryRouter><TopNav /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
    const documents = screen.getByRole('link', { name: 'Documents' });
    fireEvent.keyDown(documents, { key: 'ArrowRight' });
    const allDocuments = await screen.findByRole('link', { name: 'All documents' });
    expect(allDocuments.closest('.topnav-document-flyout')).toBeInTheDocument();
    fireEvent.keyDown(allDocuments, { key: 'Escape' });
    expect(screen.queryByRole('link', { name: 'All documents' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Browse' })).toHaveAttribute('aria-expanded', 'true');
    expect(screen.getByRole('button', { name: 'Document shortcuts' })).toHaveFocus();
  });

  it('keeps the flyout open when moving from Documents to its shortcuts', async () => {
    render(<MemoryRouter><TopNav /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Browse' }));
    const documents = screen.getByRole('link', { name: 'Documents' });
    fireEvent.mouseEnter(documents);
    const allDocuments = await screen.findByRole('link', { name: 'All documents' });
    fireEvent.mouseLeave(documents.closest('.topnav-documents')!, { relatedTarget: allDocuments });
    fireEvent.mouseDown(allDocuments);
    expect(screen.getByRole('link', { name: 'All documents' })).toBeInTheDocument();
  });

  it('allows the active mobile group to be collapsed', () => {
    render(<MemoryRouter initialEntries={['/series']}><TopNav /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Open navigation menu' }));
    const mobileMenu = document.getElementById('topnav-mobile-menu')!;
    const trigger = mobileMenu.querySelector('button[aria-expanded]') as HTMLButtonElement;
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });
});
