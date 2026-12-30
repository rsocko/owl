import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { operations } from '../lib/operations';
import OperationNotices from './OperationNotices';

afterEach(() => {
  for (const notice of operations.snapshot()) operations.dismiss(notice.id);
  vi.useRealTimers();
});

describe('operation notices', () => {
  it('shows real progress and retains partial failures until dismissed', () => {
    render(<MemoryRouter><OperationNotices /></MemoryRouter>);
    let id = '';
    act(() => {
      id = operations.start({
        title: 'Analyze documents', message: '1 of 3 processed.', state: 'running',
        detailsPath: '/document-views', progress: { current: 1, total: 3 },
      });
    });
    expect(screen.getByRole('progressbar', { name: 'Analyze documents progress' })).toHaveAttribute('value', '1');
    expect(screen.getByRole('link', { name: 'View details' })).toHaveAttribute('href', '/document-views');
    act(() => operations.update(id, { state: 'attention', message: 'Two failed.' }));
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
    expect(screen.getByRole('alert')).toHaveTextContent('Two failed.');
    fireEvent.click(screen.getByRole('button', { name: 'Dismiss' }));
    expect(screen.queryByLabelText('Operation notifications')).not.toBeInTheDocument();
  });

  it('shows indeterminate progress and automatically dismisses confirmed success', () => {
    vi.useFakeTimers();
    render(<MemoryRouter><OperationNotices /></MemoryRouter>);
    let id = '';
    act(() => {
      id = operations.start({ title: 'Paperless bulk edit', message: 'Queued.', state: 'running', detailsPath: '/document-views' });
    });
    const notice = screen.getByLabelText('Operation notifications');
    expect(within(notice).getByRole('progressbar')).not.toHaveAttribute('value');
    act(() => operations.update(id, { state: 'success', message: 'Completed.' }));
    expect(within(notice).getByRole('status')).toHaveTextContent('Completed.');
    act(() => vi.advanceTimersByTime(3000));
    expect(screen.queryByLabelText('Operation notifications')).not.toBeInTheDocument();
  });
});
