import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import Correspondents from './Correspondents';

const mocks = vi.hoisted(() => ({ list: vi.fn(), series: vi.fn(), expectations: vi.fn(), coverage: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: {
  documentSources: { list: mocks.list, series: mocks.series, expectations: mocks.expectations },
  coverage: { list: mocks.coverage },
} }));

const sources = [
  { correspondent_id: 1, current_name: 'Harbor Bank', category: 'Financial', review_state: 'needs_review', disposition: null, aliases: [], reopen_reasons: ['new_document'], last_evidence_at: '2026-10-01' },
  { correspondent_id: 2, current_name: 'Old Shop', review_state: 'resolved', disposition: 'no_series_expected', aliases: [], reopen_reasons: [], last_evidence_at: null },
];
const series = [{ id: 's1', source_correspondent_id: 1, name: 'Checking', discriminator: '4821' }];
const expectations = [
  { id: 'p1', source_correspondent_id: 1, series_id: 's1', name: 'Monthly statement', status: 'confirmed', monitoring_mode: 'presence' },
  { id: 'p2', source_correspondent_id: 1, series_id: 's1', name: 'Annual statement', status: 'suggested', monitoring_mode: 'none' },
  { id: 'p3', source_correspondent_id: 1, series_id: null, name: 'Standalone notice', status: 'confirmed', monitoring_mode: 'presence' },
];
const occurrences = [
  { id: 'o1', expectation_id: 'p1', source_correspondent_id: 1, source_name: 'Harbor Bank', expectation_name: 'Monthly statement', state: 'missing', kind: 'statement', importance: 'routine', period_key: '2026-10', due_start: '2026-10-01', due_end: '2026-10-31' },
  { id: 'o2', expectation_id: 'p1', source_correspondent_id: 1, source_name: 'Harbor Bank', expectation_name: 'Monthly statement', state: 'fulfilled', kind: 'statement', importance: 'routine', period_key: '2026-09', due_start: '2026-09-01', due_end: '2026-09-30' },
];
beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue(sources);
  mocks.series.mockReset().mockResolvedValue(series);
  mocks.expectations.mockReset().mockResolvedValue(expectations);
  mocks.coverage.mockReset().mockResolvedValue(occurrences);
});

describe('Correspondents', () => {
  it('groups and filters using OWL categories including uncategorized sources', async () => {
    mocks.list.mockResolvedValue([...sources, { ...sources[0], correspondent_id: 3, current_name: 'Water Works', category: null }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByText('Water Works');
    fireEvent.change(screen.getByLabelText('Group by'), { target: { value: 'category' } });
    expect(within(screen.getByRole('heading', { name: 'Financial' }).parentElement!).getByText('Harbor Bank')).toBeInTheDocument();
    expect(within(screen.getByRole('heading', { name: 'Uncategorized' }).parentElement!).getByText('Water Works')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'uncategorized' } });
    expect(screen.queryByText('Harbor Bank')).not.toBeInTheDocument();
    expect(screen.getByText('Water Works')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Category'), { target: { value: 'category:Financial' } });
    expect(screen.getByText('Harbor Bank')).toBeInTheDocument();
    expect(screen.queryByText('Water Works')).not.toBeInTheDocument();
  });

  it('keeps every schedule reviewable and hides no-series-expected sources by default', async () => {
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByText('Checking')).toBeInTheDocument();
    expect(screen.getByText('2 schedules · 1 needing attention')).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Review Monthly statement/ })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(screen.getByRole('link', { name: /Review Annual statement/ })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(screen.getByRole('link', { name: 'Standalone notice' })).toHaveAttribute('href', '/sources/1/series/review/p3');
    expect(screen.getByText(/Schedule without a reviewed series/)).toBeInTheDocument();
    expect(screen.queryByText('Old Shop')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show correspondents'), { target: { value: 'not_expected' } });
    expect(screen.getByText('Old Shop')).toBeInTheDocument();
  });

  it('shows actionable coverage by default and exposes other states through filters', async () => {
    render(<MemoryRouter><Correspondents attention /></MemoryRouter>);
    const group = await screen.findByRole('heading', { name: 'Checking · Harbor Bank' });
    expect(within(group.parentElement!).getByText('2026-10', { exact: false })).toBeInTheDocument();
    expect(screen.queryByText('2026-09', { exact: false })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Review correspondent' })).toHaveAttribute('href', '/correspondents-home/1');
    expect(screen.getByRole('heading', { name: 'Schedules needing review' })).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'all' } });
    expect(screen.getByText('2026-09', { exact: false })).toBeInTheDocument();
  });

  it('does not present coverage as healthy when evaluation fails', async () => {
    mocks.coverage.mockRejectedValue(new Error('Evaluation unavailable'));
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByRole('alert')).toHaveTextContent('Evaluation unavailable');
    expect(screen.getByText('2 schedules · Coverage unavailable')).toBeInTheDocument();
    expect(screen.getByRole('option', { name: 'With warnings or review' })).toBeDisabled();
  });

  it('filters by recorded evidence date without claiming document arrival', async () => {
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    await screen.findByText('Checking');
    fireEvent.change(screen.getByLabelText('Evidence recorded on or after'), { target: { value: '2026-11-01' } });
    expect(screen.getByText('No correspondents match these filters.')).toBeInTheDocument();
  });

  it('shows reopened sources in the default directory even when no-series was previously recorded', async () => {
    mocks.list.mockResolvedValue([...sources, { ...sources[1], correspondent_id: 3, current_name: 'Reopened', review_state: 'needs_review' }]);
    render(<MemoryRouter><Correspondents /></MemoryRouter>);
    expect(await screen.findByText('Reopened')).toBeInTheDocument();
    expect(screen.queryByText('Old Shop')).not.toBeInTheDocument();
  });
});
