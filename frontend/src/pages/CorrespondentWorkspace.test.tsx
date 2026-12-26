import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CorrespondentWorkspace from './CorrespondentWorkspace';

const mocks = vi.hoisted(() => ({ list: vi.fn(), series: vi.fn(), suggestions: vi.fn(), addMembers: vi.fn(), expectations: vi.fn(), documents: vi.fn(), activity: vi.fn(), signals: vi.fn(), coverage: vi.fn(), get: vi.fn(), post: vi.fn(), setMetadata: vi.fn(), paperlessSettings: vi.fn(), updatePaperlessSettings: vi.fn(), getSource: vi.fn(), eligibility: vi.fn(), setDisposition: vi.fn(), reopen: vi.fn(), websiteSettings: vi.fn(), website: vi.fn(), getSeriesAnalysis: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: {
  documents: { previewUrl: (id: number) => `/preview/${id}`, downloadUrl: (id: number) => `/download/${id}`, metadata: () => new Promise(() => {}) },
  documentSources: { list: mocks.list, series: mocks.series, seriesSuggestions: mocks.suggestions, addSeriesMembers: mocks.addMembers, expectations: mocks.expectations, documents: mocks.documents, activity: mocks.activity, externalSignals: mocks.signals, setMetadata: mocks.setMetadata, paperlessSettings: mocks.paperlessSettings, updatePaperlessSettings: mocks.updatePaperlessSettings, get: mocks.getSource, coverageEligibility: mocks.eligibility, seriesScheduleCoverageEligibility: mocks.eligibility, setDisposition: mocks.setDisposition, reopen: mocks.reopen, websiteLookupSettings: mocks.websiteSettings, websiteLookup: mocks.website, getSeriesAnalysis: mocks.getSeriesAnalysis },
  coverage: { list: mocks.coverage },
  statements: { documentThumb: (id: string) => `/thumb/${id}`, documentPreview: (id: string) => `/preview/${id}` },
}, api: { get: mocks.get, post: mocks.post } }));
vi.mock('../components/document-workspace/DocumentPreviewPane', () => ({
  default: ({ title, previewUrl }: { title: string; previewUrl: string }) => <iframe title={`Preview of ${title}`} src={previewUrl.split('#')[0]} />,
}));
const source = { correspondent_id: 1, current_name: 'Harbor Bank', review_state: 'needs_review', disposition: null, aliases: [], reopen_reasons: ['new_document'], last_evidence_at: '2026-10-10', updated_at: '2026-10-10T00:00:00Z' };
const series = { id: 's1', source_correspondent_id: 1, name: 'Checking', kind: 'statement', discriminator: '4821', document_ids: [101] };
const policies = [
  { id: 'p1', source_correspondent_id: 1, series_id: 's1', name: 'Monthly statement', status: 'confirmed', cadence: { frequency: 'monthly' }, monitoring_mode: 'presence', expectation_mode: 'recurring', updated_at: '2026-10-10T00:00:00Z' },
  { id: 'p2', source_correspondent_id: 1, series_id: 's1', name: 'Annual statement', status: 'suggested', cadence: { frequency: 'annual' }, monitoring_mode: 'none', expectation_mode: 'recurring', updated_at: '2026-10-10T00:00:00Z' },
  { id: 'p3', source_correspondent_id: 1, series_id: null, name: 'Standalone notice', status: 'confirmed', expectation_mode: 'one_off', monitoring_mode: 'deadline', updated_at: '2026-10-10T00:00:00Z' },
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
  mocks.suggestions.mockReset().mockResolvedValue({ candidates: [], limited: false });
  mocks.addMembers.mockReset().mockResolvedValue({});
  mocks.expectations.mockReset().mockResolvedValue(policies);
  mocks.coverage.mockReset().mockResolvedValue(occurrences);
  mocks.get.mockReset().mockImplementation((path: string) => Promise.resolve(path.includes('ai-disclosure') ? { disclosure: 'Selected OCR excerpts may be sent to a configured provider.' } : path.endsWith('/exclusion-rules') ? { rules: [], suggestions: [], missing_added: false } : []));
  mocks.setMetadata.mockReset();
  mocks.paperlessSettings.mockReset().mockResolvedValue({ name: 'Harbor Bank', match: '', matching_algorithm: 6, is_insensitive: true, revision: 'revision', writes_enabled: true });
  mocks.updatePaperlessSettings.mockReset();
  mocks.getSource.mockReset().mockResolvedValue(source);
  mocks.eligibility.mockReset().mockImplementation((id: string) => Promise.resolve({ eligible: id !== 'p2' }));
  mocks.setDisposition.mockReset().mockResolvedValue({ ...source, disposition: 'no_series_expected', review_state: 'resolved' });
  mocks.reopen.mockReset().mockResolvedValue({ ...source, disposition: null });
  mocks.activity.mockReset().mockResolvedValue({ action: null, completed_action: null, possible_payment: null, recorded_payment: null });
  mocks.signals.mockReset().mockResolvedValue([]);
  mocks.websiteSettings.mockReset().mockResolvedValue({ enabled: false });
  mocks.website.mockReset().mockResolvedValue(null);
  mocks.getSeriesAnalysis.mockReset().mockResolvedValue(null);
  mocks.documents.mockReset().mockResolvedValue([
    { id: 101, title: 'October statement', created: '2026-10-31', document_type: 'Statement', tags: [] },
    { id: 102, title: 'Unassigned notice', created: '2026-11-01', document_type: 'Notice', tags: [] },
  ]);
});

describe('Correspondent workspace', () => {
  it('distinguishes delayed KPI results, including a real zero, from loading and errors', async () => {
    let finishDocuments!: (value: unknown[]) => void;
    let finishSignals!: (value: unknown[]) => void;
    mocks.documents.mockReturnValue(new Promise((resolve) => { finishDocuments = resolve; }));
    mocks.signals.mockReturnValue(new Promise((resolve) => { finishSignals = resolve; }));
    renderWorkspace();
    const overview = await screen.findByRole('navigation', { name: 'Correspondent overview' });
    const documents = within(overview).getByRole('link', { name: 'Loading Documents' });
    const relationships = within(overview).getByRole('link', { name: 'Tyrion relationships Loading…' });
    expect(documents.querySelector('number-flow-react')).toBeNull();
    expect(relationships.querySelector('number-flow-react')).toBeNull();

    await act(async () => { finishDocuments([]); });
    expect(documents).toHaveAccessibleName('0 Documents');
    expect(relationships).toHaveAccessibleName('Tyrion relationships Loading…');
    await act(async () => { finishSignals([{ id: 'a', kind: 'accountStatementCandidate', active: true, display_hint: 'Checking', relationship: { source_correspondent_id: 1, series_ids: [] } }]); });
    expect(relationships).toHaveAccessibleName('1 Tyrion relationships Associated signals');
    const number = documents.querySelector('number-flow-react');
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    expect(documents.querySelector('number-flow-react')).toBe(number);
  });

  it('shows failed KPIs as unavailable and can recover to a real zero', async () => {
    mocks.documents.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce([]);
    mocks.signals.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce([]);
    renderWorkspace();
    const overview = await screen.findByRole('navigation', { name: 'Correspondent overview' });
    await screen.findByText(/Documents unavailable: Offline/);
    await screen.findByText(/Relationships unavailable: Offline/);
    expect(within(overview).getByRole('link', { name: 'Unavailable Documents' })).toBeInTheDocument();
    expect(within(overview).getByRole('link', { name: 'Tyrion relationships Unavailable' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry documents' }));
    fireEvent.click(screen.getByRole('button', { name: 'Retry relationships' }));
    await waitFor(() => expect(within(overview).getByRole('link', { name: '0 Documents' })).toBeInTheDocument());
    await waitFor(() => expect(within(overview).getByRole('link', { name: '0 Tyrion relationships Associated signals' })).toBeInTheDocument());
  });

  it('groups supporting context after the primary review sections in reading order', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });

    const context = screen.getByRole('complementary', { name: 'Correspondent context' });
    const settings = within(context).getByRole('region', { name: 'Correspondent settings' });
    expect(await within(settings).findByText('Automatic')).toBeInTheDocument();
    expect(within(settings).getByText('No disposition recorded · Review needed')).toBeInTheDocument();
    expect(within(settings).getByText('Uncategorized')).toBeInTheDocument();
    expect(within(settings).getByRole('button', { name: 'Edit' })).toBeInTheDocument();
    expect(within(settings).queryByRole('button', { name: 'Review settings' })).not.toBeInTheDocument();
    expect(within(settings).getByRole('link', { name: 'View series' })).toHaveAttribute('href', '#correspondent-series');
    expect(within(settings).getByRole('link', { name: 'Review series decision' })).toHaveAttribute('href', '#correspondent-decision');
    expect(within(context).getByRole('region', { name: 'Tyrion relationships' })).toBeInTheDocument();
    expect(within(context).getByRole('region', { name: 'Latest activity' })).toBeInTheDocument();

    const sections = ['Items needing attention', 'Series', 'Recent documents'].map((name) => screen.getByRole('region', { name }));
    const readingOrder = [...sections, context];
    readingOrder.slice(1).forEach((section, index) => {
      expect(readingOrder[index].compareDocumentPosition(section)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });
  });

  it('previews all monitoring impacts including one-time items before confirming a source decision', async () => {
    const schedules = [
      { ...series, schedule: policies[0], schedule_updated_at: policies[0].updated_at },
      { ...series, id: 's3', schedule: policies[2], schedule_updated_at: policies[2].updated_at },
    ];
    mocks.series.mockResolvedValueOnce([series]).mockResolvedValue(schedules);
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const lifecycle = screen.getByRole('region', { name: 'Correspondent decision' });
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Review source decision' }));
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'no_series_expected' } });
    fireEvent.change(within(lifecycle).getByLabelText('Review note'), { target: { value: 'No further statements' } });
    expect(mocks.setDisposition).not.toHaveBeenCalled();
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Preview impact' }));
    const preview = await within(lifecycle).findByLabelText('Decision impact preview');
    expect(within(preview).getByText(/2 currently eligible schedules will stop monitoring/)).toBeInTheDocument();
    expect(within(preview).getByText(/Standalone notice/).closest('li')).toHaveTextContent('One Off');
    expect(mocks.setDisposition).not.toHaveBeenCalled();
    fireEvent.click(within(preview).getByRole('button', { name: 'Confirm decision' }));
    await waitFor(() => expect(mocks.setDisposition).toHaveBeenCalledWith(1, {
      disposition: 'no_series_expected', waiting_revisit_date: null, notes: 'No further statements',
      if_unchanged: { source_updated_at: source.updated_at, schedules: schedules.map((item) => ({ series_id: item.id, updated_at: item.schedule_updated_at })) },
    }));
  });

  it('preserves note and revisit input on a stale preview failure and requires a new preview', async () => {
    mocks.setDisposition.mockRejectedValue(new Error('Source or schedules changed since preview.'));
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const lifecycle = screen.getByRole('region', { name: 'Correspondent decision' });
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Review source decision' }));
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'waiting_for_history' } });
    fireEvent.change(within(lifecycle).getByLabelText('Revisit date'), { target: { value: '2027-01-01' } });
    fireEvent.change(within(lifecycle).getByLabelText('Review note'), { target: { value: 'Review later' } });
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Preview impact' }));
    fireEvent.click(await within(lifecycle).findByRole('button', { name: 'Confirm decision' }));
    expect(await within(lifecycle).findByRole('alert')).toHaveTextContent(/preview again/i);
    expect(within(lifecycle).getByLabelText('Revisit date')).toHaveValue('2027-01-01');
    expect(within(lifecycle).getByLabelText('Review note')).toHaveValue('Review later');
    expect(within(lifecycle).queryByRole('button', { name: 'Confirm decision' })).not.toBeInTheDocument();
  });

  it('requires confirmation to clear no-series and explains monitoring remains off', async () => {
    const stopped = { ...source, disposition: 'no_series_expected', review_state: 'resolved' };
    mocks.list.mockResolvedValue([stopped]);
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const lifecycle = screen.getByRole('region', { name: 'Correspondent decision' });
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Clear no-series decision' }));
    expect(within(lifecycle).getByText(/monitoring stays off/)).toBeInTheDocument();
    expect(mocks.reopen).not.toHaveBeenCalled();
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Confirm reopen' }));
    await waitFor(() => expect(mocks.reopen).toHaveBeenCalledWith(1, { reason: 'manual', detail: 'Operator reopened source review.', clear_no_series_expected: true }));
  });

  it('edits correspondent category and website in the settings dialog', async () => {
    mocks.setMetadata.mockResolvedValue({ ...source, category: 'Utilities', website_url: 'https://example.test' });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const settings = screen.getByRole('dialog', { name: 'Correspondent settings' });
    await within(settings).findByText(/Matching: Automatic/);
    fireEvent.change(within(settings).getByLabelText('Category'), { target: { value: 'Utilities' } });
    fireEvent.change(within(settings).getByLabelText('Website'), { target: { value: 'https://example.test' } });
    fireEvent.click(within(settings).getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.setMetadata).toHaveBeenCalledWith(1, { category: 'Utilities', website_url: 'https://example.test', icon: null, expected_updated_at: source.updated_at }));
    expect(await within(settings).findByRole('link', { name: 'Open website' })).toHaveAttribute('href', 'https://example.test');
    expect(within(screen.getByRole('region', { name: 'Correspondent settings' })).getByText('Utilities')).toBeInTheDocument();
    expect(mocks.updatePaperlessSettings).not.toHaveBeenCalled();
  });

  it('opens from the sidebar, restores focus on Escape, and refreshes matching after closing', async () => {
    renderWorkspace();
    const summary = await screen.findByRole('region', { name: 'Correspondent settings' });
    expect(await within(summary).findByText('Automatic')).toBeInTheDocument();
    const trigger = within(summary).getByRole('button', { name: 'Edit' });
    trigger.focus();
    fireEvent.click(trigger);
    const dialog = screen.getByRole('dialog', { name: 'Correspondent settings' });
    expect(within(dialog).getByRole('button', { name: 'Close' })).toHaveFocus();
    await within(dialog).findByText(/Matching: Automatic/);
    mocks.paperlessSettings.mockResolvedValue({ name: 'Harbor Bank', match: 'Harbor', matching_algorithm: 3, is_insensitive: true, revision: 'new', writes_enabled: true });
    fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }));
    expect(screen.queryByRole('dialog', { name: 'Correspondent settings' })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(await within(summary).findByText('Exact')).toBeInTheDocument();
    fireEvent.click(trigger);
    await within(screen.getByRole('dialog', { name: 'Correspondent settings' })).findByText(/Matching: Exact/);
    fireEvent.click(within(screen.getByRole('dialog', { name: 'Correspondent settings' })).getByRole('button', { name: 'Close' }));
    expect(trigger).toHaveFocus();
    await within(summary).findByText('Exact');
  });

  it('saves Paperless matching in the dialog and updates the sidebar', async () => {
    const updated = { name: 'Harbor Bank', match: 'Harbor', matching_algorithm: 3, is_insensitive: true, revision: 'new', writes_enabled: true };
    mocks.updatePaperlessSettings.mockImplementation(async () => { mocks.paperlessSettings.mockResolvedValue(updated); return updated; });
    renderWorkspace();
    const summary = await screen.findByRole('region', { name: 'Correspondent settings' });
    fireEvent.click(within(summary).getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog', { name: 'Correspondent settings' });
    await within(dialog).findByText(/Matching: Automatic/);
    fireEvent.change(within(dialog).getByLabelText('Document matching'), { target: { value: '3' } });
    fireEvent.change(within(dialog).getByLabelText('Match text'), { target: { value: 'Harbor' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    await within(dialog).findByText('Correspondent settings saved.');
    expect(mocks.updatePaperlessSettings).toHaveBeenCalledWith(1, { name: 'Harbor Bank', match: 'Harbor', matching_algorithm: 3, is_insensitive: true, expected_revision: 'revision' });
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Close' })).toBeEnabled());
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(await within(summary).findByText('Exact')).toBeInTheDocument();
  });

  it('keeps the dialog open while a settings save is in progress', async () => {
    let finish!: (value: typeof source & { category: string }) => void;
    mocks.setMetadata.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderWorkspace();
    const summary = await screen.findByRole('region', { name: 'Correspondent settings' });
    fireEvent.click(within(summary).getByRole('button', { name: 'Edit' }));
    const dialog = screen.getByRole('dialog', { name: 'Correspondent settings' });
    await within(dialog).findByText(/Matching: Automatic/);
    fireEvent.change(within(dialog).getByLabelText('Category'), { target: { value: 'Utilities' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeDisabled();
    fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }));
    expect(screen.getByRole('dialog', { name: 'Correspondent settings' })).toBeInTheDocument();
    finish({ ...source, category: 'Utilities' });
    await within(dialog).findByText('Correspondent settings saved.');
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeEnabled();
  });

  it('shows matching as unavailable without hiding the other settings', async () => {
    mocks.paperlessSettings.mockRejectedValue(new Error('Paperless offline'));
    renderWorkspace();
    const summary = await screen.findByRole('region', { name: 'Correspondent settings' });
    expect(await within(summary).findByText('Unavailable')).toBeInTheDocument();
    expect(within(summary).getByText('No disposition recorded · Review needed')).toBeInTheDocument();
    fireEvent.click(within(summary).getByRole('button', { name: 'Edit' }));
    expect(await within(screen.getByRole('dialog', { name: 'Correspondent settings' })).findByRole('alert')).toHaveTextContent('Paperless offline');
  });

  it('shows source and series attention and preserves each schedule separately', async () => {
    renderWorkspace();
    expect(await screen.findByRole('heading', { name: 'Harbor Bank' })).toBeInTheDocument();
    const attention = screen.getByRole('region', { name: 'Items needing attention' });
    expect(within(attention).getByText('Monthly statement · 2026-10')).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Inspect coverage: Checking · Monthly statement · 2026-10' })).toHaveAttribute('href', '/coverage?occurrence=o1');
    expect(within(attention).getByRole('link', { name: 'Review schedule: Checking · Annual statement' })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(within(attention).getByRole('link', { name: 'Review schedule: Standalone notice' })).toHaveAttribute('href', '/sources/1/series/review/p3');
    expect(await screen.findByRole('button', { name: 'View Unassigned notice' })).toBeInTheDocument();
  });

  it('shows matching series and schedule names once in each attention row', async () => {
    mocks.expectations.mockResolvedValue([{ ...policies[0], name: 'Checking', schedule_review_required: true }]);
    mocks.coverage.mockResolvedValue([{ ...occurrences[0], expectation_name: 'Checking' }]);
    renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    const coverage = within(attention).getByRole('link', { name: 'Inspect coverage: Checking · 2026-10' });
    const schedule = within(attention).getByRole('link', { name: 'Review schedule: Checking' });
    expect(coverage.closest('.correspondent-attention-line')).toHaveTextContent(/^Checking2026-10MissingInspect coverage$/);
    expect(schedule.closest('.correspondent-attention-line')).toHaveTextContent(/^CheckingNeeds schedule reviewNeeds reviewReview schedule$/);
    expect(coverage).toHaveAttribute('href', '/coverage?occurrence=o1');
    expect(schedule).toHaveAttribute('href', '/coverage/series/s1/settings');
  });

  it('pages urgent work before other reviews and resets to the beginning when sorted', async () => {
    mocks.coverage.mockResolvedValue(Array.from({ length: 5 }, (_, index) => ({
      ...occurrences[0], id: `missing-${index}`, period_key: `2026-0${index + 1}`, due_end: `2026-0${index + 1}-28`,
    })));
    mocks.activity.mockResolvedValue({
      pending_actions: [{ action_id: 9, document_id: 101, title: 'Earlier urgent action', status: 'pending', urgency: 'HIGH', due_date: '2025-12-31' }],
    });
    renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    const pages = within(attention).getByRole('navigation', { name: 'Attention pages' });
    await within(pages).findByText('1–5 of 9');
    expect(within(attention).getAllByRole('link', { name: /Inspect coverage: Checking · Monthly statement/ })).toHaveLength(5);
    expect(within(attention).queryByRole('link', { name: 'Review correspondent' })).not.toBeInTheDocument();

    fireEvent.click(within(pages).getByRole('button', { name: 'Next' }));
    expect(within(pages).getByText('6–9 of 9')).toBeInTheDocument();
    expect(within(pages).getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(within(attention).getByRole('link', { name: 'Review correspondent' })).toBeInTheDocument();

    fireEvent.change(within(attention).getByLabelText('Sort attention'), { target: { value: 'due' } });
    expect(within(pages).getByText('1–5 of 9')).toBeInTheDocument();
    expect(within(attention).getAllByRole('link')[0]).toHaveAttribute('href', '/actions/9');
  });

  it('keeps in-page shortcuts from navigating the hash router away', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    try {
      expect(fireEvent.click(screen.getByRole('link', { name: /Needs attention/ }))).toBe(false);
      expect(fireEvent.click(screen.getByRole('link', { name: 'Review correspondent' }))).toBe(false);
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(2));
      expect(screen.getByRole('heading', { name: 'Harbor Bank' })).toBeInTheDocument();
    } finally {
      scroll.mockRestore();
    }
  });

  it('scrolls to the series panel below the actual navigation height', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const panel = screen.getByRole('region', { name: 'Series' });
    const nav = document.createElement('nav');
    nav.className = 'topnav';
    document.body.appendChild(nav);
    vi.spyOn(nav, 'getBoundingClientRect').mockReturnValue({ height: 70 } as DOMRect);
    vi.spyOn(panel, 'getBoundingClientRect').mockReturnValue({ top: 250 } as DOMRect);
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    try {
      expect(fireEvent.click(screen.getByRole('link', { name: 'View series' }))).toBe(false);
      await waitFor(() => expect(scroll).toHaveBeenCalledWith({ behavior: 'smooth', top: 164 }));
    } finally {
      scroll.mockRestore();
      nav.remove();
    }
  });

  it.each([
    ['no_series_expected', [], true],
    [null, [], false],
    ['no_series_expected', [series], false],
  ])('only explains zero series for a recorded no-series decision', async (disposition, sourceSeries, expected) => {
    mocks.list.mockResolvedValue([{ ...source, disposition }]);
    mocks.series.mockResolvedValue(sourceSeries);
    renderWorkspace();
    const overview = await screen.findByRole('navigation', { name: 'Correspondent overview' });
    const link = within(overview).getByRole('link', { name: /Reviewed series/ });
    expect(within(link).queryByText('No series expected') !== null).toBe(expected);
    expect(link).toHaveTextContent(`${sourceSeries.length}Reviewed series`);
  });

  it('groups due coverage ahead of review items and includes unresolved linked signals once', async () => {
    mocks.coverage.mockResolvedValue([occurrences[0], occurrences[0]]);
    mocks.signals.mockResolvedValue([
      { id: 'a', kind: 'accountStatementCandidate', active: true, display_hint: 'Checking', relationship: { source_correspondent_id: 1, resolution: 'unresolved', series_ids: [] } },
      { id: 'b', kind: 'accountStatementCandidate', active: true, display_hint: 'Linked', relationship: { source_correspondent_id: 1, resolution: 'linked', series_ids: [] } },
    ]);
    renderWorkspace();
    const urgent = await screen.findByRole('region', { name: 'Due or missing' });
    expect(within(urgent).getAllByRole('link', { name: 'Inspect coverage: Checking · Monthly statement · 2026-10' })).toHaveLength(1);
    const review = screen.getByRole('region', { name: 'Review' });
    expect(await within(review).findByText(/Checking · unresolved/)).toBeInTheDocument();
    expect(within(review).queryByText(/Linked · unresolved/)).not.toBeInTheDocument();
  });

  it('surfaces anchor reviews, unscheduled series and pending period proposals locally', async () => {
    mocks.series.mockResolvedValue([series, { ...series, id: 's2', name: 'Savings' }]);
    mocks.expectations.mockResolvedValue([{ ...policies[0], schedule_review_required: true }]);
    mocks.coverage.mockResolvedValue([{ ...occurrences[0], pending_document_id: 102 }]);
    renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    expect(within(attention).getByText(/Needs schedule review/)).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Review schedule: Checking · Monthly statement' })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(within(attention).getByRole('link', { name: 'Configure schedule: Savings' })).toHaveAttribute('href', '/coverage/series/s2/settings');
    expect(within(attention).getByText(/Pending proposal: Paperless #102/)).toBeInTheDocument();
    fireEvent.click(await within(attention).findByText('Preview evidence (1)'));
    expect(await within(attention).findByText('Proposed evidence · not confirmed for this period')).toBeInTheDocument();
    fireEvent.click(within(attention).getByRole('button', { name: 'View Unassigned notice' }));
    expect(screen.getByTitle('Preview of Unassigned notice')).toHaveAttribute('src', '/preview/102');
  });

  it('links each series to its coverage and settings and previews the latest document', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const seriesView = screen.getByRole('region', { name: 'Series' });
    expect(within(seriesView).getByRole('link', { name: 'Coverage periods' })).toHaveAttribute('href', '/coverage/series/s1');
    expect(within(seriesView).getByRole('link', { name: 'Review schedules' })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(screen.queryByRole('button', { name: 'Timeline' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'All documents' })).not.toBeInTheDocument();
    fireEvent.click(await within(seriesView).findByRole('button', { name: /Preview October statement/ }));
    expect(screen.getByTitle('Preview of October statement')).toHaveAttribute('src', '/preview/101');
  });

  it('exposes selected-document analysis from the real document list', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'View Unassigned notice' });
    fireEvent.click(screen.getByRole('button', { name: 'Analyze documents' }));
    expect(await screen.findByText('Selected OCR excerpts may be sent to a configured provider.')).toBeInTheDocument();
    expect(screen.getByRole('checkbox', { name: /Select Unassigned notice \(#102\)/ })).toBeInTheDocument();
  });

  it('opens the unassigned review with the correspondent document preview', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'View Unassigned notice' });
    fireEvent.click(screen.getByText('Documents not assigned to a series'));
    const review = await screen.findByRole('region', { name: 'Documents not assigned to a series' });
    expect(await within(review).findByRole('checkbox', { name: 'Select Unassigned notice' })).toBeInTheDocument();
    expect(within(review).queryByRole('checkbox', { name: 'Select October statement' })).not.toBeInTheDocument();
    fireEvent.click(within(review).getByRole('button', { name: 'View Unassigned notice' }));
    expect(screen.getByTitle('Preview of Unassigned notice')).toHaveAttribute('src', '/preview/102');
  });

  it('offers period review after assigning a document without confirming coverage', async () => {
    renderWorkspace();
    await screen.findByRole('button', { name: 'View Unassigned notice' });
    fireEvent.click(screen.getByText('Documents not assigned to a series'));
    const review = await screen.findByRole('region', { name: 'Documents not assigned to a series' });
    fireEvent.click(await within(review).findByRole('checkbox', { name: 'Select Unassigned notice' }));
    fireEvent.change(within(review).getByLabelText('Assign selected to'), { target: { value: 's1' } });
    fireEvent.click(within(review).getByRole('button', { name: 'Assign selected' }));
    expect(await screen.findByRole('link', { name: 'Review period for Unassigned notice' })).toHaveAttribute('href', '/document-views/102?tab=related');
    expect(mocks.addMembers).toHaveBeenCalledWith('s1', [102]);
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('previews suggestion evidence outside the loaded correspondent document list', async () => {
    mocks.suggestions.mockResolvedValue({ candidates: [{
      series_id: 's1', fingerprint: 'f', reasons: ['Matching account'],
      evidence_document: { id: 99, title: 'Earlier statement', created: '2025-01-01' },
    }], limited: true });
    renderWorkspace();
    await screen.findByRole('button', { name: 'View Unassigned notice' });
    fireEvent.click(screen.getByText('Documents not assigned to a series'));
    const review = await screen.findByRole('region', { name: 'Documents not assigned to a series' });
    fireEvent.click(await within(review).findByRole('checkbox', { name: 'Select Unassigned notice' }));
    fireEvent.click(within(review).getByRole('button', { name: 'Check possible series' }));
    fireEvent.click(await within(review).findByRole('button', { name: 'View Earlier statement' }));
    expect(screen.getByTitle('Preview of Earlier statement')).toHaveAttribute('src', '/preview/99');
    expect(screen.getByLabelText('Preview navigation')).toHaveTextContent('3 of 3');
  });

  it('shows only this correspondent’s linked Tyrion context and provides a scoped review link', async () => {
    mocks.signals.mockResolvedValue([
      { id: 'a', kind: 'accountStatementCandidate', active: true, display_hint: 'Checking', relationship: { source_correspondent_id: 1, safe_label: 'Harbor checking', series_ids: ['s1'] } },
      { id: 'b', kind: 'recurringDocumentCandidate', active: true, display_hint: 'Other account', relationship: { source_correspondent_id: 2, series_ids: [] } },
    ]);
    renderWorkspace();
    const relationships = await screen.findByRole('region', { name: 'Tyrion relationships' });
    expect(await within(relationships).findByText(/Harbor checking · Account/)).toBeInTheDocument();
    expect(within(relationships).queryByText(/Other account/)).not.toBeInTheDocument();
    expect(within(relationships).getByRole('link', { name: /Review this correspondent/ })).toHaveAttribute('href', '/correspondents-home/1/relationships');
    expect(mocks.signals).toHaveBeenCalledWith(false);
  });

  it('reports unavailable Tyrion relationships rather than an empty result', async () => {
    mocks.signals.mockRejectedValue(new Error('Offline'));
    renderWorkspace();
    expect(await screen.findByText(/Relationships unavailable: Offline/)).toBeInTheDocument();
    expect(screen.queryByText(/No associated Tyrion account or obligation/)).not.toBeInTheDocument();
  });

  it('reports unavailable coverage and document evidence instead of an empty success', async () => {
    mocks.coverage.mockRejectedValue(new Error('Coverage offline'));
    mocks.documents.mockRejectedValue(new Error('Paperless offline'));
    renderWorkspace();
    expect(await screen.findByText(/Coverage offline/)).toBeInTheDocument();
    expect(await screen.findByText(/Paperless offline/)).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Series' })).getByRole('link', { name: 'Coverage periods' })).toHaveAttribute('href', '/coverage/series/s1');
  });

  it('distinguishes candidate and recorded payment evidence from completed actions', async () => {
    mocks.activity.mockResolvedValue({
      action: { action_id: 7, document_id: 101, title: 'Pay bill', action_type: 'PAY', status: 'pending', observed_at: '2026-11-03T00:00:00' },
      completed_action: { action_id: 8, document_id: 102, title: 'Review notice', action_type: 'REVIEW', status: 'completed', observed_at: '2026-11-02T00:00:00' },
      possible_payment: { action_id: 7, document_id: 101, status: 'pending', source: 'action_payment_check', transaction_date: '2026-11-01', observed_at: '2026-11-03T00:00:00' },
      recorded_payment: { action_id: null, document_id: 102, status: 'posted', source: 'document_payment_check', transaction_date: '2026-10-29', observed_at: '2026-11-04T00:00:00' },
      paid_tag: { document_id: 101, observed_at: '2026-11-04T00:00:00', refresh_failed: true },
    });
    renderWorkspace();
    const activity = await screen.findByRole('region', { name: 'Latest activity' });
    const possible = (await within(activity).findByText('Possible payment')).closest('.activity-entry');
    expect(possible).toHaveTextContent('Pending transaction');
    expect(possible).toHaveTextContent('action payment check');
    expect(possible).toHaveTextContent('document #101');
    expect(possible).toHaveTextContent(/Transaction date .* Observed/);
    const recorded = within(activity).getByText('Recorded match').closest('.activity-entry');
    expect(recorded).toHaveTextContent('Posted transaction');
    expect(recorded).toHaveTextContent('document payment check');
    expect(recorded).toHaveTextContent(/Transaction date .* Recorded/);
    expect(within(activity).getByText('Latest completed').closest('.activity-entry')).toHaveTextContent('Review notice');
    expect(within(activity).getByText('Cached Paperless PAID tag').closest('.activity-entry')).toHaveTextContent('latest refresh failed');
    expect(within(activity).getByText(/Evidence may be stale or incomplete/)).toBeInTheDocument();
    fireEvent.click(within(activity).getByText('About this evidence'));
    expect(within(activity).getByText(/recorded matches do not complete an action/)).toBeVisible();
    expect(within(activity).getByText(/Document date is not necessarily the arrival date/)).toBeVisible();
    expect(within(activity).getByRole('link', { name: 'Review action' })).toHaveAttribute('href', '/actions/7');
    const recent = screen.getByRole('region', { name: 'Recent documents' });
    expect(within(recent).getByRole('link', { name: 'Possible payment · unconfirmed' })).toHaveAttribute('href', '/actions/7');
    expect(within(recent).getByRole('link', { name: 'Recorded payment match' })).toHaveAttribute('href', '/document-views/102?reviewPayment=1');
    expect(within(recent).queryByText('PAID')).not.toBeInTheDocument();
    fireEvent.click(within(activity).getByRole('button', { name: 'View document #102 for recorded match' }));
    expect(screen.getByTitle('Preview of Unassigned notice')).toHaveAttribute('src', '/preview/102');
  });

  it('reports activity failure and retries rather than displaying absence', async () => {
    mocks.activity.mockRejectedValueOnce(new Error('Offline')).mockResolvedValueOnce({ action: null, completed_action: null, possible_payment: null, recorded_payment: null });
    renderWorkspace();
    expect(await screen.findByText(/Action and payment evidence unavailable: Offline/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry activity' }));
    expect((await screen.findByText('Possible payment')).closest('.activity-entry')).toHaveTextContent('No evidence returned');
    expect(mocks.activity).toHaveBeenCalledWith(1);
  });

  it('does not show the previous correspondent’s evidence while the next source loads', async () => {
    mocks.list.mockResolvedValue([source, { ...source, correspondent_id: 2, current_name: 'Other Bank' }]);
    mocks.documents.mockImplementation((id: number) => id === 1
      ? Promise.resolve([{ id: 101, title: 'First source document', created: '2026-10-31', tags: [] }])
      : new Promise(() => {}));
    mocks.activity.mockImplementation((id: number) => id === 1 ? Promise.resolve({
      action: { action_id: 7, document_id: 101, title: 'First source action', action_type: 'PAY', status: 'pending', observed_at: '2026-11-03T00:00:00' },
      completed_action: null, possible_payment: null, recorded_payment: null, paid_tag: null,
    }) : new Promise(() => {}));
    render(<MemoryRouter initialEntries={['/correspondents-home/1']}>
      <Link to="/correspondents-home/2">Other correspondent</Link>
      <Routes><Route path="/correspondents-home/:correspondentId" element={<CorrespondentWorkspace />} /></Routes>
    </MemoryRouter>);
    await screen.findByRole('button', { name: 'View First source document' });
    await screen.findByRole('link', { name: 'First source action' });
    fireEvent.click(screen.getByRole('link', { name: 'Other correspondent' }));
    await screen.findByRole('heading', { name: 'Other Bank' });
    const overview = screen.getByRole('navigation', { name: 'Correspondent overview' });
    expect(within(overview).getByRole('link', { name: 'Loading Documents' })).toBeInTheDocument();
    const activity = screen.getByRole('region', { name: 'Latest activity' });
    expect(within(screen.getByRole('region', { name: 'Recent documents' })).getByText('Loading recent documents…')).toBeInTheDocument();
    expect(within(activity).getByText('Loading action and payment evidence…')).toBeInTheDocument();
    expect(within(activity).queryByText('First source action')).not.toBeInTheDocument();
    expect(within(activity).queryByText('View First source document')).not.toBeInTheDocument();
  });

  it('links to correspondent-filtered documents and shows date and monitored-series summaries', async () => {
    mocks.list.mockResolvedValue([{ ...source, lifecycle: 'active', disposition: 'expectations_configured' }]);
    renderWorkspace();
    await screen.findByRole('button', { name: 'View Unassigned notice' });
    const overview = screen.getByRole('navigation', { name: 'Correspondent overview' });
    expect(within(overview).getByRole('link', { name: /Documents/ })).toHaveAttribute('href', '/document-views?correspondent=1');
    expect(within(overview).getByText(/Oct 2026.*Nov 2026/)).toBeInTheDocument();
    const recent = screen.getByRole('region', { name: 'Recent documents' });
    expect(within(recent).getByRole('link', { name: 'View all documents' })).toHaveAttribute('href', '/document-views?correspondent=1');
    expect(within(recent).getByText(/Statement/)).toBeInTheDocument();
    expect(within(recent).getByRole('link', { name: 'Checking' })).toHaveAttribute('href', '/coverage/series/s1');
    expect(screen.getByText(/1 of 1 series monitored/)).toBeInTheDocument();
  });

  it('surfaces a possible payment without claiming it is confirmed or completing an action', async () => {
    mocks.activity.mockResolvedValue({
      action: null, completed_action: null,
      possible_payment: { action_id: 7, document_id: 101, status: 'pending', source: 'action_payment_check', transaction_date: '2026-11-01', observed_at: '2026-11-03T00:00:00' },
      recorded_payment: null, paid_tag: null,
    });

    renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    expect(await within(attention).findByText('Possible payment')).toBeInTheDocument();
    expect(within(attention).getByText(/Unconfirmed/)).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Review payment action' })).toHaveAttribute('href', '/actions/7');
    const recent = screen.getByRole('region', { name: 'Recent documents' });
    expect(await within(recent).findByRole('link', { name: 'Possible payment · unconfirmed' })).toHaveAttribute('href', '/actions/7');
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('surfaces the latest pending action and does not duplicate its possible payment', async () => {
    const action = { action_id: 7, document_id: 101, title: 'Pay bill', action_type: 'PAY', status: 'pending', observed_at: '2026-11-03T00:00:00' };
    mocks.activity.mockResolvedValue({ action, completed_action: null, possible_payment: null, recorded_payment: null });
    const { unmount } = renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    expect(await within(attention).findByText('Pending action')).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Review action' })).toHaveAttribute('href', '/actions/7');
    unmount();
    mocks.activity.mockResolvedValue({
      action, completed_action: null, recorded_payment: null,
      possible_payment: { action_id: 7, document_id: 101, status: 'pending', source: 'action_payment_check', observed_at: '2026-11-03T00:00:00' },
    });

    renderWorkspace();
    const refreshedAttention = await screen.findByRole('region', { name: 'Items needing attention' });
    expect(await within(refreshedAttention).findByText('Possible payment')).toBeInTheDocument();
    expect(within(refreshedAttention).queryByText('Pending action')).not.toBeInTheDocument();
  });
  it('shows all current action and payment reviews and previews a saved series suggestion', async () => {
    mocks.activity.mockResolvedValue({
      action: null, completed_action: null, possible_payment: null, recorded_payment: null,
      pending_actions: [
        { action_id: 7, document_id: 101, title: 'Pay bill', action_type: 'PAY', status: 'pending', observed_at: null, urgency: 'HIGH', due_date: null },
        { action_id: 8, document_id: 102, title: 'Review notice', action_type: 'REVIEW', status: 'pending', observed_at: null, urgency: 'LOW', due_date: null },
      ],
      payment_reviews: [{ action_id: 7, document_id: 101, candidate_count: 2 }, { action_id: null, document_id: 102, candidate_count: 1 }],
    });
    mocks.getSeriesAnalysis.mockResolvedValue({
      analyzed_at: '2026-10-30', documents: [],
      suggestions: [{ suggestion_key: 's', series_discriminator: 'default', kind: 'statement', document_ids: [101, 102], sample_document_ids: [101], evidence: { reason_codes: ['same_type'], sample_size: 2 } }],
    });
    renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    expect(await within(attention).findByText(/2 matches/)).toBeInTheDocument();
    expect(within(within(attention).getByRole('region', { name: 'Due or missing' })).getByRole('link', { name: 'Review payment action' })).toHaveAttribute('href', '/actions/7');
    fireEvent.click(within(attention).getByRole('button', { name: 'Next' }));
    expect(within(attention).getByText(/Review notice/)).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Review payment' })).toHaveAttribute('href', '/document-views/102?reviewPayment=1');
    expect(await within(attention).findByText(/Possible series/)).toBeInTheDocument();
    fireEvent.click(within(attention).getByRole('button', { name: 'Review possible series' }));
    const review = await screen.findByRole('region', { name: 'Review selected proposal' });
    expect(within(review).getByRole('heading', { name: 'Review: Possible series' })).toBeInTheDocument();
    expect(within(review).getByLabelText('Select Unassigned notice')).not.toBeChecked();
    within(attention).getAllByText('Preview evidence (1)').forEach((item) => fireEvent.click(item));
    fireEvent.click(within(attention).getByRole('button', { name: 'View October statement' }));
    expect(screen.getByTitle('Preview of October statement')).toBeInTheDocument();
  });
});
