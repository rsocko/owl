import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TopNav } from './TopNav';

describe('TopNav', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', vi.fn().mockReturnValue({ matches: false }));
    localStorage.clear();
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

    fireEvent.click(screen.getByRole('button', { name: 'Documents' }));

    expect(screen.getByRole('link', { name: 'Document Views' })).toHaveAttribute(
      'href',
      '/document-views',
    );
    expect(screen.getByRole('link', { name: 'Series' })).toHaveAttribute('href', '/series');
    expect(screen.getByRole('link', { name: 'Correspondents' })).toHaveAttribute('href', '/correspondents-home');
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
    const trigger = screen.getByRole('button', { name: 'Documents' });
    fireEvent.click(trigger);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveFocus();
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
