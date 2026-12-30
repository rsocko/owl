import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DocumentSeries } from '../lib/documentSources';
import { defaultSeriesIcon } from '../lib/seriesIcon';
import { SeriesIcon } from './SeriesIcon';
import SeriesIconSettings from './SeriesIconSettings';

const mocks = vi.hoisted(() => ({ update: vi.fn(), upload: vi.fn() }));
vi.mock('../lib/api', () => ({
  ApiError: class extends Error { status = 409; },
  endpoints: { documentSources: { updateSeries: mocks.update, uploadSeriesIcon: mocks.upload } },
}));
vi.mock('@rsocko/icon-picker/picker', () => ({
  IconPicker: ({ onChange, onColorChange }: { onChange: (value: string) => void; onColorChange: (value: string) => void }) =>
    <><button type="button" onClick={() => onColorChange('#3b82f6')}>Blue</button>
      <button type="button" onClick={() => onChange('lucide:credit-card')}>Credit card</button></>,
}));

const series: DocumentSeries = {
  id: 'one', source_correspondent_id: 1, name: 'Mortgage', kind: 'statement',
  document_ids: [], membership_revision: 1, created_at: '', updated_at: '2026-01-01T00:00:00Z',
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.update.mockResolvedValue({ ...series, icon: 'lucide:credit-card@#3b82f6' });
  mocks.upload.mockResolvedValue({ ...series, icon: 'upload' });
});

describe('Series icons', () => {
  it('uses type and common series defaults without overriding a saved image', () => {
    expect(defaultSeriesIcon(series)).toBe('lucide:house');
    expect(defaultSeriesIcon({ ...series, name: 'Credit card' })).toBe('lucide:credit-card');
    expect(defaultSeriesIcon({ ...series, name: 'Electric', kind: 'bill' })).toBe('lucide:receipt-text');
    const { container } = render(<SeriesIcon series={{ ...series, icon: 'upload' }} />);
    expect(container.querySelector('img')).toHaveAttribute('src', expect.stringContaining('/api/series/one/custom-icon'));
  });

  it('renders saved brand icons in their official color unless overridden', () => {
    const { container, rerender } = render(<SeriesIcon series={{ ...series, icon: 'si:discover' }} />);
    expect(container.querySelector('.correspondent-brand-icon')).toHaveStyle({ color: '#ff6000' });
    rerender(<SeriesIcon series={{ ...series, icon: 'si:discover@#3b82f6' }} />);
    expect(container.querySelector('.correspondent-brand-icon')).toHaveStyle({ color: '#3b82f6' });
  });

  it('tries the original brand service for icons not in the local catalog', () => {
    const { container } = render(<SeriesIcon series={{ ...series, icon: 'si:unknownbrand123' }} />);
    const image = container.querySelector('img')!;
    expect(image).toHaveAttribute('src', 'https://cdn.simpleicons.org/unknownbrand123');
    fireEvent.error(image);
    expect(image).toHaveAttribute('src', 'https://cdn.jsdelivr.net/npm/simple-icons@v16/icons/unknownbrand123.svg');
    fireEvent.error(image);
    expect(container.querySelector('img')).not.toBeInTheDocument();
  });

  it('selects a colored icon and saves it only for this series', async () => {
    const onSaved = vi.fn();
    render(<SeriesIconSettings series={series} saving={false} setSaving={vi.fn()} onSaved={onSaved} onReload={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose icon' }));
    expect(screen.getByRole('dialog')).toHaveAccessibleDescription(/do not enter private data/i);
    fireEvent.click(screen.getByRole('button', { name: 'Blue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Credit card' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save series icon' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith('one', { icon: 'lucide:credit-card@#3b82f6' }));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ icon: 'lucide:credit-card@#3b82f6' }));
  });

  it('uploads immediately and rejects oversized images', async () => {
    const onSaved = vi.fn();
    render(<SeriesIconSettings series={series} saving={false} setSaving={vi.fn()} onSaved={onSaved} onReload={vi.fn()} />);
    const input = screen.getByLabelText('Custom icon');
    fireEvent.change(input, { target: { files: [new File([new Uint8Array(1024 * 1024 + 1)], 'big.png')] } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload icon now' }));
    expect(screen.getByRole('alert')).toHaveTextContent('no larger than 1 MB');
    expect(mocks.upload).not.toHaveBeenCalled();
    const file = new File(['image'], 'icon.png', { type: 'image/png' });
    fireEvent.change(input, { target: { files: [file] } });
    fireEvent.click(screen.getByRole('button', { name: 'Upload icon now' }));
    await waitFor(() => expect(mocks.upload).toHaveBeenCalledWith('one', series.updated_at, file));
    expect(onSaved).toHaveBeenCalledWith(expect.objectContaining({ icon: 'upload' }));
  });

  it('allows returning to the default icon', async () => {
    mocks.update.mockResolvedValue({ ...series, icon: null });
    render(<SeriesIconSettings series={{ ...series, icon: 'lucide:house' }} saving={false} setSaving={vi.fn()} onSaved={vi.fn()} onReload={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Use default icon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save series icon' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith('one', { icon: null }));
  });

  it('offers common icons without searching a provider', async () => {
    mocks.update.mockResolvedValue({ ...series, icon: 'lucide:house' });
    render(<SeriesIconSettings series={series} saving={false} setSaving={vi.fn()} onSaved={vi.fn()} onReload={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'Choose icon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Home icon' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save series icon' }));
    await waitFor(() => expect(mocks.update).toHaveBeenCalledWith('one', { icon: 'lucide:house' }));
  });
});
