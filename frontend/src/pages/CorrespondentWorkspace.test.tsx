import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CorrespondentWorkspace from './CorrespondentWorkspace';

const mocks = vi.hoisted(() => ({ list: vi.fn(), series: vi.fn(), expectations: vi.fn(), documents: vi.fn(), coverage: vi.fn(), get: vi.fn(), post: vi.fn(), setCategory: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: {
  documentSources: { list: mocks.list, series: mocks.series, expectations: mocks.expectations, documents: mocks.documents, setCategory: mocks.setCategory },
  coverage: { list: mocks.coverage },
  statements: { documentThumb: (id: string) => `/thumb/${id}`, documentPreview: (id: string) => `/preview/${id}` },
}, api: { get: mocks.get, post: mocks.post } }));
const source = { correspondent_id: 1, current_name: 'Harbor Bank', review_state: 'needs_review', disposition: null, aliases: [], reopen_reasons: ['new_document'], last_evidence_at: '2026-10-10' };
const series = { id: 's1', source_correspondent_id: 1, name: 'Checking', kind: 'statement', discriminator: '4821', document_ids: [101] };
const policies = [
  { id: 'p1', source_correspondent_id: 1, series_id: 's1', name: 'Monthly statement', status: 'confirmed', cadence: { frequency: 'monthly' }, monitoring_mode: 'presence', expectation_mode: 'recurring' },
  { id: 'p2', source_correspondent_id: 1, series_id: 's1', name: 'Annual statement', status: 'suggested', cadence: { frequency: 'annual' }, monitoring_mode: 'none', expectation_mode: 'recurring' },
  { id: 'p3', source_correspondent_id: 1, series_id: null, name: 'Standalone notice', status: 'confirmed', expectation_mode: 'one_off', monitoring_mode: 'none' },
];
const occurrences = [
  { id: 'o1', expectation_id: 'p1', source_correspondent_id: 1, source_name: 'Harbor Bank', expectation_name: 'Monthly statement', state: 'missing', kind: 'statement', importance: 'routine', period_key: '2026-10', due_start: '2026-10-01', due_end: '2026-10-31' },
  { id: 'o2', expectation_id: 'p1', source_correspondent_id: 1, source_name: 'Harbor Bank', expectation_name: 'Monthly statement', state: 'fulfilled', kind: 'statement', importance: 'routine', period_key: '2026-09', due_start: '2026-09-01', due_end: '2026-09-30' },
];
function renderWorkspace(path = '/correspondents-home/1') {
  return render(<MemoryRouter initialEntries={[path]}><Routes><Route path="/correspondents-home/:correspondentId" element={<CorrespondentWorkspace />} /></Routes></MemoryRouter>);
}
beforeEach(() => {
  mocks.list.mockReset().mockResolvedValue([source]);
  mocks.series.mockReset().mockResolvedValue([series]);
  mocks.expectations.mockReset().mockResolvedValue(policies);
  mocks.coverage.mockReset().mockResolvedValue(occurrences);
  mocks.get.mockReset().mockImplementation((path: string) => Promise.resolve(path.includes('ai-disclosure') ? { disclosure: 'Selected OCR excerpts may be sent to a configured provider.' } : []));
  mocks.setCategory.mockReset();
  mocks.documents.mockReset().mockResolvedValue([
    { id: 101, title: 'October statement', created: '2026-10-31', document_type: 'Statement', tags: [] },
    { id: 102, title: 'Unassigned notice', created: '2026-11-01', document_type: 'Notice', tags: [] },
  ]);
});

describe('Correspondent workspace', () => {
  it('edits and clears the OWL-only category explicitly, preserving input on failure', async () => {
    mocks.setCategory.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ ...source, category: 'Utilities' }).mockResolvedValueOnce({ ...source, category: null });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const category = screen.getByRole('region', { name: 'Correspondent category' });
    expect(within(category).getByText('Uncategorized')).toBeInTheDocument();
    fireEvent.click(within(category).getByRole('button', { name: 'Edit category' }));
    expect(within(category).getByText(/Paperless tags and documents are not changed/)).toBeInTheDocument();
    fireEvent.change(within(category).getByLabelText('OWL category'), { target: { value: 'Utilities' } });
    expect(mocks.setCategory).not.toHaveBeenCalled();
    fireEvent.click(within(category).getByRole('button', { name: 'Save category' }));
    expect(await within(category).findByRole('alert')).toHaveTextContent('Offline');
    expect(within(category).getByLabelText('OWL category')).toHaveValue('Utilities');
    fireEvent.click(within(category).getByRole('button', { name: 'Save category' }));
    expect(await within(category).findByText('Utilities')).toBeInTheDocument();
    expect(mocks.setCategory).toHaveBeenLastCalledWith(1, 'Utilities');
    fireEvent.click(within(category).getByRole('button', { name: 'Edit category' }));
    fireEvent.change(within(category).getByLabelText('OWL category'), { target: { value: '' } });
    fireEvent.click(within(category).getByRole('button', { name: 'Save category' }));
    expect(await within(category).findByText('Uncategorized')).toBeInTheDocument();
    expect(mocks.setCategory).toHaveBeenLastCalledWith(1, null);
  });

  it('shows source and series attention and preserves each schedule separately', async () => {
    renderWorkspace();
    expect(await screen.findByRole('heading', { name: 'Harbor Bank' })).toBeInTheDocument();
    const attention = screen.getByRole('region', { name: 'Items needing attention' });
    expect(within(attention).getByText(/Monthly statement · 2026-10/)).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Inspect' })).toHaveAttribute('href', '/coverage?occurrence=o1');
    expect(screen.getByText('Annual statement')).toBeInTheDocument();
    expect(screen.getByText('Standalone notice')).toBeInTheDocument();
    expect(await screen.findByText(/Latest document by document date/)).toHaveTextContent('Unassigned notice');
  });

  it('shows actual periods and allows real document previews', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    const timeline = screen.getByRole('region', { name: 'Coverage timeline' });
    expect(within(timeline).getByText('2026-09')).toBeInTheDocument();
    expect(within(timeline).getByText('2026-10')).toBeInTheDocument();
    expect(within(timeline).getAllByText('No evaluated periods returned for this schedule.')).toHaveLength(2);
    fireEvent.click(screen.getByRole('button', { name: 'All documents' }));
    fireEvent.click(await screen.findByRole('button', { name: 'View document: Unassigned notice' }));
    expect(screen.getByTitle('Preview of Unassigned notice')).toHaveAttribute('src', '/preview/102');
  });

  it('exposes selected-document analysis from the real document list', async () => {
    renderWorkspace();
    await screen.findByText(/Latest document by document date/);
    fireEvent.click(screen.getByText('Analyze documents'));
    expect(await screen.findByText('Selected OCR excerpts may be sent to a configured provider.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Select Unassigned notice \(#102\)/ })).toBeInTheDocument();
  });

  it('reports unavailable coverage and document evidence instead of an empty success', async () => {
    mocks.coverage.mockRejectedValue(new Error('Coverage offline'));
    mocks.documents.mockRejectedValue(new Error('Paperless offline'));
    renderWorkspace();
    expect(await screen.findByText(/Coverage offline/)).toBeInTheDocument();
    expect(await screen.findByText(/Paperless offline/)).toBeInTheDocument();
    expect(screen.getByText('Coverage unavailable.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Timeline' }));
    expect(screen.getByText('Coverage timeline unavailable.')).toBeInTheDocument();
  });
});
