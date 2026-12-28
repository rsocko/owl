import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Series from './Series';

const mocks = vi.hoisted(() => ({ series: vi.fn(), list: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: { documentSources: mocks } }));

describe('Series', () => {
  beforeEach(() => {
    mocks.series.mockReset().mockResolvedValue([{ id: 'a/b', name: 'Checking', source_correspondent_id: 1, kind: 'statement', discriminator: '123' }]);
    mocks.list.mockReset().mockResolvedValue([{ correspondent_id: 1, current_name: 'Harbor Bank', icon: 'upload', updated_at: 'source-rev' }]);
  });

  it('lists series with working detail links and filters by correspondent', async () => {
<<<<<<< HEAD
    render(<MemoryRouter><Series /></MemoryRouter>);
    const seriesLink = await screen.findByRole('link', { name: 'Checking' });
    expect(seriesLink).toHaveAttribute('href', '/coverage/series/a%2Fb');
    expect(seriesLink.closest('article')?.querySelector('.correspondents-source-line .correspondent-icon img')).toHaveAttribute(
      'src', '/api/sources/1/custom-icon?revision=source-rev',
    );
=======
    const { container } = render(<MemoryRouter><Series /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Checking' })).toHaveAttribute('href', '/coverage/series/a%2Fb');
    expect(container.querySelector('.correspondents-icon-line')).toBeInTheDocument();
>>>>>>> origin/main
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a series' }), { target: { value: 'Harbor' } });
    expect(screen.getByRole('link', { name: 'Checking' })).toBeInTheDocument();
    fireEvent.change(screen.getByRole('searchbox', { name: 'Find a series' }), { target: { value: 'Other' } });
    expect(screen.getByText(/No series match/)).toBeInTheDocument();
  });

  it('surfaces loading errors and retries', async () => {
    mocks.series.mockRejectedValueOnce(new Error('Offline'));
    render(<MemoryRouter><Series /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Offline');
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(await screen.findByRole('link', { name: 'Checking' })).toBeInTheDocument();
  });
});
