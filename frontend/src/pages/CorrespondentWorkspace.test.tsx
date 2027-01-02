import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CorrespondentWorkspace from './CorrespondentWorkspace';
import CorrespondentRelationships from './CorrespondentRelationships';

vi.mock('@number-flow/react', async () => {
  const React = await import('react');
  return { default: () => React.createElement('number-flow-react') };
});

const mocks = vi.hoisted(() => ({ list: vi.fn(), series: vi.fn(), suggestions: vi.fn(), addMembers: vi.fn(), documents: vi.fn(), activity: vi.fn(), signals: vi.fn(), coverage: vi.fn(), get: vi.fn(), post: vi.fn(), setMetadata: vi.fn(), paperlessSettings: vi.fn(), updatePaperlessSettings: vi.fn(), getSource: vi.fn(), eligibility: vi.fn(), setDisposition: vi.fn(), reopen: vi.fn(), websiteSettings: vi.fn(), website: vi.fn(), getSeriesAnalysis: vi.fn(), sync: vi.fn() }));
const saveRelationship = vi.hoisted(() => vi.fn());
const desk = vi.hoisted(() => ({ get: vi.fn(), exclusions: vi.fn(), markStandalone: vi.fn(), unmarkStandalone: vi.fn(), updateAction: vi.fn(), linkDocument: vi.fn(), unlinkDocument: vi.fn(), acquisitionSources: vi.fn() }));
const groups = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock('../lib/api', () => ({ ApiError: class extends Error { status = 500; }, endpoints: {
  documentGroups: groups,
  correspondentDesk: { get: desk.get, exclusions: desk.exclusions, markStandalone: desk.markStandalone, unmarkStandalone: desk.unmarkStandalone },
  actionQueue: { updateAction: desk.updateAction, linkDocument: desk.linkDocument, unlinkDocument: desk.unlinkDocument },
  documents: { previewUrl: (id: number) => `/preview/${id}`, downloadUrl: (id: number) => `/download/${id}`, metadata: () => new Promise(() => {}) },
  documentSources: { list: mocks.list, series: mocks.series, seriesSuggestions: mocks.suggestions, addSeriesMembers: mocks.addMembers, documents: mocks.documents, activity: mocks.activity, externalSignals: mocks.signals, setExternalSignalRelationship: saveRelationship, setMetadata: mocks.setMetadata, paperlessSettings: mocks.paperlessSettings, updatePaperlessSettings: mocks.updatePaperlessSettings, get: mocks.getSource, seriesScheduleCoverageEligibility: mocks.eligibility, setDisposition: mocks.setDisposition, reopen: mocks.reopen, websiteLookupSettings: mocks.websiteSettings, websiteLookup: mocks.website, getSeriesAnalysis: mocks.getSeriesAnalysis, acquisitionSources: desk.acquisitionSources, sync: mocks.sync },
  coverage: { list: mocks.coverage },
  sourceCategoryTags: { get: () => Promise.resolve({ tag_ids: [], tags: [], available: true, error: null }) },
  statements: { documentThumb: (id: string) => `/thumb/${id}`, documentPreview: (id: string) => `/preview/${id}` },
}, api: { get: mocks.get, post: mocks.post } }));
vi.mock('../components/document-workspace/DocumentPreviewPane', () => ({
  default: ({ title, previewUrl }: { title: string; previewUrl: string }) => <iframe title={`Preview of ${title}`} src={previewUrl.split('#')[0]} />,
}));
const source = { correspondent_id: 1, current_name: 'Harbor Bank', review_state: 'needs_review', disposition: null, lifecycle: 'active', aliases: [], reopen_reasons: ['new_document'], last_evidence_at: '2026-10-10', updated_at: '2026-10-10T00:00:00Z' };
const policies = [
  { status: 'confirmed', cadence: { frequency: 'monthly' }, monitoring_mode: 'presence', expectation_mode: 'recurring', updated_at: '2026-10-10T00:00:00Z' },
  { status: 'suggested', cadence: { frequency: 'annual' }, monitoring_mode: 'none', expectation_mode: 'recurring', updated_at: '2026-10-10T00:00:00Z' },
  { status: 'confirmed', expectation_mode: 'one_off', monitoring_mode: 'deadline', updated_at: '2026-10-10T00:00:00Z' },
];
const series = { id: 's1', source_correspondent_id: 1, name: 'Checking', kind: 'statement', discriminator: '4821', document_ids: [101], schedule: policies[0], schedule_updated_at: policies[0].updated_at };
const occurrences = [
  { id: 'o1', series_id: 's1', source_correspondent_id: 1, source_name: 'Harbor Bank', series_name: 'Monthly statement', state: 'missing', kind: 'statement', importance: 'routine', period_key: '2026-10', due_start: '2026-10-01', due_end: '2026-10-31' },
  { id: 'o2', series_id: 's1', source_correspondent_id: 1, source_name: 'Harbor Bank', series_name: 'Monthly statement', state: 'fulfilled', kind: 'statement', importance: 'routine', period_key: '2026-09', due_start: '2026-09-01', due_end: '2026-09-30' },
];
function renderWorkspace(path = '/correspondents-home/1') {
  return render(<MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/correspondents-home/:correspondentId" element={<CorrespondentWorkspace />} />
    <Route path="/correspondents-home/:correspondentId/relationships" element={<CorrespondentRelationships />} />
  </Routes></MemoryRouter>);
}
function typeCategory(dialog: HTMLElement, name: string) {
  fireEvent.change(within(dialog).getByRole('combobox', { name: 'Category' }), { target: { value: name } });
  fireEvent.click(within(dialog).getByRole('option', { name: `Use “${name}” as category` }));
}

function openSettingsDialog() {
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  return screen.getByRole('dialog', { name: 'Correspondent settings' });
}
function account(id: string, display_hint: string, resolution = 'linked', series_ids: string[] = [], sourceId = 1) {
  return { id, kind: 'accountStatementCandidate', active: true, display_hint, account_last_four: '4821',
    basis: ['account_type'], confidence: .8, source_as_of: '2026-11-01',
    relationship: { signal_id: id, source_correspondent_id: sourceId, resolution, series_ids } };
}
beforeEach(() => {
  groups.list.mockReset().mockResolvedValue({ groups: [], tags: [], root_tag_id: null });
  saveRelationship.mockReset().mockImplementation(async (id, body) => ({ ...body, signal_id: id }));
  desk.get.mockReset().mockResolvedValue({ standalone_document_ids: [], amount_states: {} });
  desk.exclusions.mockReset().mockResolvedValue([]);
  desk.acquisitionSources.mockReset().mockResolvedValue([]);
  for (const write of [desk.markStandalone, desk.unmarkStandalone, desk.updateAction, desk.linkDocument, desk.unlinkDocument]) write.mockReset().mockResolvedValue({});
  mocks.list.mockReset().mockResolvedValue([source]);
  mocks.series.mockReset().mockResolvedValue([series]);
  mocks.suggestions.mockReset().mockResolvedValue({ candidates: [], limited: false });
  mocks.addMembers.mockReset().mockResolvedValue({});
  mocks.coverage.mockReset().mockResolvedValue(occurrences);
  mocks.get.mockReset().mockImplementation((path: string) => Promise.resolve(path.includes('ai-disclosure') ? { disclosure: 'Selected OCR excerpts may be sent to a configured provider.' } : path.endsWith('/exclusion-rules') ? { rules: [], suggestions: [], missing_added: false } : []));
  mocks.post.mockReset();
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
  mocks.sync.mockReset().mockResolvedValue({});
  mocks.documents.mockReset().mockResolvedValue([
    { id: 101, title: 'October statement', created: '2026-10-31', document_type: 'Statement', tags: [] },
    { id: 102, title: 'Unassigned notice', created: '2026-11-01', document_type: 'Notice', tags: [] },
  ]);
});

describe('Correspondent workspace', () => {
  it('syncs Paperless when a newly created correspondent is not in the local inventory', async () => {
    const newSource = { ...source, correspondent_id: 547, current_name: 'New Correspondent' };
    mocks.list.mockReset().mockResolvedValueOnce([source]).mockResolvedValueOnce([source, newSource]);
    renderWorkspace('/correspondents-home/547');

    expect(await screen.findByRole('heading', { name: 'New Correspondent' })).toBeInTheDocument();
    expect(mocks.sync).toHaveBeenCalledTimes(1);
    expect(mocks.list).toHaveBeenCalledTimes(2);
  });

  it('returns to correspondents with its directory filters intact', async () => {
    renderWorkspace('/correspondents-home/1?q=Harbor&sort=name&group=category&category=category%3AFinancial&show=review&activityDate=2026-10-01&section=decision');

    expect(await screen.findByRole('heading', { name: 'Harbor Bank' })).toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Back to correspondents' })).toHaveAttribute(
      'href',
      '/correspondents-home?q=Harbor&sort=name&group=category&category=category%3AFinancial&show=review&activityDate=2026-10-01',
    );
  });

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
    await act(async () => { finishSignals([account('a', 'Checking')]); });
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
    expect(within(settings).getByRole('link', { name: 'Review correspondent decision' })).toHaveAttribute('href', '#correspondent-settings-dialog');
    expect(within(context).getByRole('region', { name: 'Tyrion relationships' })).toBeInTheDocument();
    expect(within(context).getByRole('region', { name: 'Latest activity' })).toBeInTheDocument();

    const sections = ['Items needing attention', 'Series', 'Loose documents'].map((name) => screen.getByRole('region', { name }));
    expect(within(screen.getByRole('navigation', { name: 'Correspondent overview' })).queryByRole('link', { name: /Needs attention/ })).not.toBeInTheDocument();
    const readingOrder = [...sections, context];
    readingOrder.slice(1).forEach((section, index) => {
      expect(readingOrder[index].compareDocumentPosition(section)).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
    });
  });

  it('opens the correspondent decision inside the settings dialog', async () => {
    renderWorkspace();
    const summary = await screen.findByRole('region', { name: 'Correspondent settings' });
    fireEvent.click(within(summary).getByRole('link', { name: 'Review correspondent decision' }));
    const dialog = screen.getByRole('dialog', { name: 'Correspondent settings' });
    expect(within(dialog).getByRole('region', { name: 'Correspondent decision' })).toBeInTheDocument();
    expect(screen.getAllByRole('region', { name: 'Correspondent decision' })).toHaveLength(1);
  });

  it('opens the settings dialog for a correspondent decision deep link', async () => {
    renderWorkspace('/correspondents-home/1?section=decision');
    const dialog = await screen.findByRole('dialog', { name: 'Correspondent settings' });
    expect(within(dialog).getByRole('region', { name: 'Correspondent decision' })).toBeInTheDocument();
  });

  it('shows monitoring impacts automatically and saves the decision with other settings', async () => {
    const schedules = [
      { ...series, schedule: policies[0], schedule_updated_at: policies[0].updated_at },
      { ...series, id: 's3', schedule: policies[2], schedule_updated_at: policies[2].updated_at },
    ];
    mocks.series.mockResolvedValueOnce([series]).mockResolvedValue(schedules);
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const dialog = openSettingsDialog();
    const lifecycle = within(dialog).getByRole('region', { name: 'Correspondent decision' });
    const updated = { ...source, disposition: 'no_series_expected', review_state: 'resolved', updated_at: '2026-10-11T00:00:00Z' };
    mocks.setDisposition.mockResolvedValue(updated);
    mocks.setMetadata.mockResolvedValue({ ...updated, category: 'Utilities' });
    await within(dialog).findByText(/Matching: Automatic/);
    typeCategory(dialog, 'Utilities');
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'no_series_expected' } });
    fireEvent.change(within(lifecycle).getByLabelText('Review note'), { target: { value: 'No further statements' } });
    expect(mocks.setDisposition).not.toHaveBeenCalled();
    const preview = await within(lifecycle).findByLabelText('Decision impact preview');
    expect(within(preview).getByText(/2 currently eligible schedules will stop monitoring/)).toBeInTheDocument();
    const oneOff = within(preview).getAllByRole('listitem').find((item) => item.textContent?.includes('One Off'));
    expect(oneOff).toHaveTextContent('Checking');
    expect(mocks.setDisposition).not.toHaveBeenCalled();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.setDisposition).toHaveBeenCalledWith(1, {
      disposition: 'no_series_expected', waiting_revisit_date: null, notes: 'No further statements',
      if_unchanged: { source_updated_at: source.updated_at, schedules: schedules.map((item) => ({ series_id: item.id, updated_at: item.schedule_updated_at })) },
    }));
    await waitFor(() => expect(mocks.setMetadata).toHaveBeenCalledWith(1, expect.objectContaining({ category: 'Utilities', expected_updated_at: updated.updated_at })));
  });

  it('preserves the draft on a stale decision failure and requires a fresh impact check', async () => {
    mocks.setDisposition.mockRejectedValue(new Error('Source or schedules changed since preview.'));
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const dialog = openSettingsDialog();
    const lifecycle = within(dialog).getByRole('region', { name: 'Correspondent decision' });
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'waiting_for_history' } });
    fireEvent.change(within(lifecycle).getByLabelText('Revisit date'), { target: { value: '2027-01-01' } });
    fireEvent.change(within(lifecycle).getByLabelText('Review note'), { target: { value: 'Review later' } });
    await within(lifecycle).findByLabelText('Decision impact preview');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    expect(await within(lifecycle).findByRole('alert')).toHaveTextContent(/reload the impact/i);
    expect(within(lifecycle).getByLabelText('Revisit date')).toHaveValue('2027-01-01');
    expect(within(lifecycle).getByLabelText('Review note')).toHaveValue('Review later');
    expect(within(dialog).getByRole('button', { name: 'Save settings' })).toBeDisabled();
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Reload impact' }));
    await waitFor(() => expect(within(dialog).getByRole('button', { name: 'Save settings' })).toBeEnabled());
  });

  it('reports a saved decision if a later settings write fails', async () => {
    mocks.setMetadata.mockRejectedValue(new Error('Offline'));
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const dialog = openSettingsDialog();
    const lifecycle = within(dialog).getByRole('region', { name: 'Correspondent decision' });
    await within(dialog).findByText(/Matching: Automatic/);
    typeCategory(dialog, 'Utilities');
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'no_series_expected' } });
    await within(lifecycle).findByLabelText('Decision impact preview');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    expect(await within(dialog).findByRole('alert')).toHaveTextContent('The decision was saved. OWL settings could not be confirmed');
    expect(mocks.setDisposition).toHaveBeenCalledOnce();
    expect(dialog.querySelector('.tag-select__single-value')).toHaveTextContent('Utilities');
  });

  it('blocks saving until the selected decision impact is loaded and valid', async () => {
    let finishEligibility!: (value: { eligible: boolean }) => void;
    mocks.eligibility.mockReturnValue(new Promise((resolve) => { finishEligibility = resolve; }));
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const dialog = openSettingsDialog();
    const lifecycle = within(dialog).getByRole('region', { name: 'Correspondent decision' });
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'waiting_for_history' } });
    await waitFor(() => expect(mocks.eligibility).toHaveBeenCalled());
    expect(within(dialog).getByRole('button', { name: 'Save settings' })).toBeDisabled();
    await act(async () => { finishEligibility({ eligible: true }); });
    await within(lifecycle).findByLabelText('Decision impact preview');
    expect(within(dialog).getByRole('button', { name: 'Save settings' })).toBeDisabled();
    fireEvent.change(within(lifecycle).getByLabelText('Revisit date'), { target: { value: '2027-01-01' } });
    expect(within(dialog).getByRole('button', { name: 'Save settings' })).toBeEnabled();
    expect(mocks.setDisposition).not.toHaveBeenCalled();
  });

  it('does not use an earlier impact response after the decision changes', async () => {
    let finishFirst!: (value: { eligible: boolean }) => void;
    mocks.eligibility.mockReturnValueOnce(new Promise((resolve) => { finishFirst = resolve; }))
      .mockResolvedValue({ eligible: false });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const dialog = openSettingsDialog();
    const lifecycle = within(dialog).getByRole('region', { name: 'Correspondent decision' });
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'no_series_expected' } });
    await waitFor(() => expect(mocks.eligibility).toHaveBeenCalledTimes(1));
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'waiting_for_history' } });
    fireEvent.change(within(lifecycle).getByLabelText('Revisit date'), { target: { value: '2027-01-01' } });
    await within(lifecycle).findByText(/Existing monitoring stays off/);
    await act(async () => { finishFirst({ eligible: true }); });
    expect(within(lifecycle).getByText(/Not eligible now/)).toBeInTheDocument();
    expect(within(dialog).getByRole('button', { name: 'Save settings' })).toBeEnabled();
  });

  it('requires confirmation to clear no-series and explains monitoring remains off', async () => {
    const stopped = { ...source, disposition: 'no_series_expected', review_state: 'resolved' };
    mocks.list.mockResolvedValue([stopped]);
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const lifecycle = within(openSettingsDialog()).getByRole('region', { name: 'Correspondent decision' });
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Clear no-series decision' }));
    expect(within(lifecycle).getByText(/monitoring stays off/)).toBeInTheDocument();
    expect(mocks.reopen).not.toHaveBeenCalled();
    fireEvent.click(within(lifecycle).getByRole('button', { name: 'Confirm reopen' }));
    await waitFor(() => expect(mocks.reopen).toHaveBeenCalledWith(1, { reason: 'manual', detail: 'Operator reopened source review.', clear_no_series_expected: true }));
  });

  it('saves and explicitly clears a historical-only correspondent decision', async () => {
    const historical = { ...source, disposition: 'historical_only', review_state: 'resolved' };
    mocks.setDisposition.mockImplementation(async () => { mocks.list.mockResolvedValue([historical]); return historical; });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const dialog = openSettingsDialog();
    const lifecycle = within(dialog).getByRole('region', { name: 'Correspondent decision' });
    fireEvent.change(within(lifecycle).getByLabelText('Decision'), { target: { value: 'historical_only' } });
    fireEvent.change(within(lifecycle).getByLabelText('Review note'), { target: { value: 'Account closed' } });
    expect(await within(lifecycle).findByText(/currently eligible.*stop monitoring/)).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.setDisposition).toHaveBeenCalledWith(1, expect.objectContaining({
      disposition: 'historical_only', notes: 'Account closed',
    })));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Correspondent settings' })).not.toBeInTheDocument());
    const reopenedDialog = openSettingsDialog();
    const savedLifecycle = within(reopenedDialog).getByRole('region', { name: 'Correspondent decision' });
    fireEvent.click(within(savedLifecycle).getByRole('button', { name: 'Clear historical-only decision' }));
    expect(within(savedLifecycle).getByText(/monitoring stays off/)).toBeInTheDocument();
    fireEvent.click(within(savedLifecycle).getByRole('button', { name: 'Confirm reopen' }));
    await waitFor(() => expect(mocks.reopen).toHaveBeenCalledWith(1, expect.objectContaining({
      reason: 'manual', clear_historical_only: true,
    })));
  });

  it('edits correspondent category and website in the settings dialog', async () => {
    mocks.setMetadata.mockResolvedValue({ ...source, category: 'Utilities', website_url: 'https://example.test' });
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    fireEvent.click(screen.getByRole('button', { name: 'Settings' }));
    const settings = screen.getByRole('dialog', { name: 'Correspondent settings' });
    await within(settings).findByText(/Matching: Automatic/);
    typeCategory(settings, 'Utilities');
    fireEvent.change(within(settings).getByLabelText('Website'), { target: { value: 'https://example.test' } });
    fireEvent.click(within(settings).getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(mocks.setMetadata).toHaveBeenCalledWith(1, { category: 'Utilities', category_tag_id: null, website_url: 'https://example.test', icon: null, expected_updated_at: source.updated_at }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Correspondent settings' })).not.toBeInTheDocument());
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
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Correspondent settings' })).not.toBeInTheDocument());
    expect(mocks.updatePaperlessSettings).toHaveBeenCalledWith(1, { name: 'Harbor Bank', match: 'Harbor', matching_algorithm: 3, is_insensitive: true, expected_revision: 'revision' });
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
    typeCategory(dialog, 'Utilities');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    expect(within(dialog).getByRole('button', { name: 'Close' })).toBeDisabled();
    fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }));
    expect(screen.getByRole('dialog', { name: 'Correspondent settings' })).toBeInTheDocument();
    finish({ ...source, category: 'Utilities' });
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Correspondent settings' })).not.toBeInTheDocument());
  });

  it('protects drafts on Escape, Close and Cancel, but closes clean drafts without a prompt', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    let dialog = openSettingsDialog();
    await within(dialog).findByText(/Matching: Automatic/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    expect(confirm).not.toHaveBeenCalled();
    dialog = openSettingsDialog();
    await within(dialog).findByText(/Matching: Automatic/);
    fireEvent.change(within(dialog).getByLabelText('Website'), { target: { value: 'https://example.test' } });
    fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Close' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(confirm).toHaveBeenCalledTimes(3);
    expect(within(dialog).getByLabelText('Website')).toHaveValue('https://example.test');
    confirm.mockReturnValue(true);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog', { name: 'Correspondent settings' })).not.toBeInTheDocument();
    confirm.mockRestore();
  });

  it('does not silently discard a selected icon when saving', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const dialog = openSettingsDialog();
    fireEvent.click(within(dialog).getByText('Upload a custom icon'));
    fireEvent.change(within(dialog).getByLabelText('Custom icon'), { target: { files: [new File(['icon'], 'icon.png', { type: 'image/png' })] } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    expect(within(dialog).getByRole('alert')).toHaveTextContent('Upload or clear the selected icon');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear selected file' }));
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save settings' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Correspondent settings' })).not.toBeInTheDocument());
  });

  it('protects a decision draft and keeps website lookup available for a clean draft', async () => {
    mocks.list.mockResolvedValue([{ ...source, website_url: 'https://example.test' }]);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const dialog = openSettingsDialog();
    fireEvent.click(within(dialog).getByText('Website metadata lookup and logo search'));
    expect(await within(dialog).findByRole('button', { name: 'Look up saved website' })).toBeEnabled();
    fireEvent.change(within(dialog).getByLabelText('Decision'), { target: { value: 'no_series_expected' } });
    expect(within(dialog).getByRole('button', { name: 'Look up saved website' })).toBeDisabled();
    expect(within(dialog).getByText('Save or discard your draft before using website lookup.')).toBeInTheDocument();
    fireEvent(dialog, new Event('cancel', { bubbles: false, cancelable: true }));
    expect(confirm).toHaveBeenCalledOnce();
    expect(within(dialog).getByLabelText('Decision')).toHaveValue('no_series_expected');
    await within(dialog).findByLabelText('Decision impact preview');
    confirm.mockRestore();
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

  it('shows source and series coverage attention without inventing schedules', async () => {
    renderWorkspace();
    expect(await screen.findByRole('heading', { name: 'Harbor Bank' })).toBeInTheDocument();
    const attention = screen.getByRole('region', { name: 'Items needing attention' });
    expect(within(attention).getByText('Monthly statement · 2026-10')).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Inspect coverage: Checking · Monthly statement · 2026-10' })).toHaveAttribute('href', '/coverage?occurrence=o1');
    expect(within(attention).getByRole('link', { name: 'Inspect coverage: Checking · Monthly statement · 2026-10' }).closest('article')).toHaveClass('desk-todo-item', 'missing');
    expect(within(attention).queryByRole('link', { name: /Review series settings:/ })).not.toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'View Unassigned notice' })).toBeInTheDocument();
  });

  it('distinguishes loading, loaded, and unavailable stack previews', async () => {
    let finishDocuments!: (value: unknown[]) => void;
    mocks.documents.mockReturnValue(new Promise((resolve) => { finishDocuments = resolve; }));
    renderWorkspace();
    const stack = await screen.findByRole('link', { name: 'Open Checking series' });
    expect(within(stack).getByRole('status', { name: 'Loading documents for Checking' })).toBeInTheDocument();
    expect(stack.querySelectorAll('.desk-sheet')).toHaveLength(3);
    await act(async () => { finishDocuments([{ id: 101, title: 'October statement', created: '2026-10-31', tags: [] }]); });
    const frame = stack.querySelector('.desk-paper-frame');
    expect(frame).toHaveAttribute('data-preview-state', 'loading');
    const image = frame?.querySelector('img');
    expect(image).not.toBeNull();
    fireEvent.load(image!);
    expect(frame).toHaveAttribute('data-preview-state', 'loaded');
    expect(frame).not.toHaveClass('loading');
    fireEvent.error(image!);
    expect(frame).toHaveAttribute('data-preview-state', 'error');
    expect(frame).not.toHaveClass('loading');
    expect(within(stack).getByText('Preview unavailable')).toBeInTheDocument();
  });

  it('places the period legend before the stacks and their actions after the timeline', async () => {
    mocks.coverage.mockResolvedValue([{ ...occurrences[0], state: 'due_soon' }]);
    mocks.activity.mockResolvedValue({
      pending_actions: [{ action_id: 7, document_id: 101, title: 'Pay bill', action_type: 'PAY', status: 'pending', urgency: 'HIGH' }],
      bills: [{ action_id: 7, document_id: 101, title: 'Pay bill', status: 'pending', amount: 40, currency: 'USD', receipt_document_ids: [] }],
    });

    renderWorkspace();
    const panel = await screen.findByRole('region', { name: 'Series' });
    const timeline = await within(panel).findByRole('list', { name: 'Recent periods for Checking' });
    const legend = within(panel).getByRole('list', { name: 'Period colors' });
    const action = within(panel).getByRole('button', { name: /Pay \$40\.00: Pay bill/ });
    expect(within(legend).getByText('Available now')).toBeInTheDocument();
    expect(within(timeline).getByRole('link', { name: 'Checking, Oct: Available now' })).toBeInTheDocument();
    expect(legend.compareDocumentPosition(timeline) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(timeline.compareDocumentPosition(action) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(panel).getByText('Amount not extracted')).toBeInTheDocument();
    fireEvent.click(within(panel).getByText('What does “Amount not extracted” mean?'));
    expect(within(panel).getByText(/This does not mean you have not opened it/)).toBeVisible();
  });

  it('marks multiple assigned documents and possible matches for review in both series views', async () => {
    mocks.coverage.mockResolvedValue([
      { ...occurrences[0], state: 'fulfilled', fulfilled_document_id: 101, period_document_ids: [101, 102] },
      { ...occurrences[1], state: 'missing', pending_document_id: 103, period_document_ids: [] },
    ]);
    renderWorkspace();
    const ticks = await screen.findByRole('list', { name: 'Recent periods for Checking' });
    const multiple = within(ticks).getByRole('link', { name: /2 documents to review/ });
    expect(multiple).toHaveClass('matched', 'has-review');
    expect(multiple).toHaveAttribute('href', '/coverage/series/s1?period=2026-10&period_due=2026-10-01');
    expect(within(ticks).getByRole('link', { name: /possible match/ })).toHaveClass('missing', 'has-review');
    fireEvent.click(screen.getByRole('button', { name: 'Ledger' }));
    const cells = screen.getByRole('list', { name: 'Recent periods for Checking' });
    expect(within(cells).getByRole('link', { name: /2 documents to review/ }).closest('li')).toHaveClass('matched', 'has-review');
    expect(within(cells).getByRole('link', { name: /possible match/ }).closest('li')).toHaveClass('missing', 'has-review');
    expect(screen.getByText('Hatched: possible match or multiple documents to review')).toBeInTheDocument();
  });

  it('opens extraction for the selected document without starting it or discarding an active review', async () => {
    renderWorkspace();
    const extract = await screen.findByRole('button', { name: 'Extract amount from October statement' });
    const stack = screen.getByRole('link', { name: 'Open Checking series' });
    expect(stack).not.toContainElement(extract);
    fireEvent.click(extract);
    const review = screen.getByRole('region', { name: 'Amount extraction review' });
    expect(review).toHaveFocus();
    fireEvent.click(within(review).getByText('Selected: October statement · Change selection'));
    expect(within(review).getByRole('checkbox', { name: 'Select October statement' })).toBeChecked();
    expect(within(review).getByRole('checkbox', { name: 'Select Unassigned notice' })).not.toBeChecked();
    expect(mocks.post).not.toHaveBeenCalled();

    mocks.post.mockResolvedValueOnce({ documents: [], truncated: false });
    fireEvent.click(within(review).getByRole('button', { name: 'Preview metadata scope' }));
    await waitFor(() => expect(mocks.post).toHaveBeenCalledWith('/api/metadata-extraction/preview', { correspondent_id: 1, document_ids: [101] }));
    expect(mocks.post).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Extract amount from Unassigned notice' }));
    expect(within(review).getByRole('alert')).toHaveTextContent('Close the current extraction review');
    expect(within(review).getByRole('checkbox', { name: 'Select October statement' })).toBeChecked();
    expect(within(review).getByRole('heading', { name: 'Review extraction scope' })).toBeInTheDocument();
  });

  it('does not offer extraction for known amounts or completed extraction states', async () => {
    desk.get.mockResolvedValue({ standalone_document_ids: [], amount_states: { '101': 'suggested', '102': 'none' } });
    mocks.documents.mockResolvedValue([
      { id: 101, title: 'October statement', created: '2026-10-31', document_type: 'Statement', tags: [] },
      { id: 102, title: 'Unassigned notice', created: '2026-11-01', document_type: 'Notice', tags: [] },
      { id: 103, title: 'Known amount', created: '2026-11-02', document_type: 'Notice', document_amount: '23.00', tags: [] },
    ]);
    renderWorkspace();
    await screen.findByRole('button', { name: 'View Known amount' });
    expect(screen.queryByRole('button', { name: /Extract amount from/ })).not.toBeInTheDocument();
  });

  it('shows the canonical series name once in each attention row', async () => {
    mocks.series.mockResolvedValue([{ ...series, schedule: { ...policies[0], name: 'Checking' }, schedule_review_required: true }]);
    mocks.coverage.mockResolvedValue([{ ...occurrences[0], series_name: 'Checking' }]);
    renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    const coverage = within(attention).getByRole('link', { name: 'Inspect coverage: Checking · 2026-10' });
    const schedule = within(attention).getByRole('link', { name: 'Review series settings: Checking' });
    expect(coverage.closest('.correspondent-attention-line')).toHaveTextContent(/^Checking2026-10MissingInspect coverage$/);
    expect(schedule.closest('.correspondent-attention-line')).toHaveTextContent(/^CheckingNeeds schedule reviewNeeds reviewReview series settings$/);
    expect(coverage).toHaveAttribute('href', '/coverage?occurrence=o1');
    expect(schedule).toHaveAttribute('href', '/coverage/series/s1/settings');
  });

  it('pages actions before coverage and resets to the beginning when sorted', async () => {
    mocks.coverage.mockResolvedValue(Array.from({ length: 5 }, (_, index) => ({
      ...occurrences[0], id: `missing-${index}`, period_key: `2026-0${index + 1}`, due_end: `2026-0${index + 1}-28`,
    })));
    mocks.activity.mockResolvedValue({
      pending_actions: [{ action_id: 9, document_id: 101, title: 'Earlier urgent action', status: 'pending', urgency: 'HIGH', due_date: '2025-12-31' }],
    });
    renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    const pages = within(attention).getByRole('navigation', { name: 'Attention pages' });
    await within(pages).findByText('1–5 of 7');
    expect(within(attention).getAllByRole('link')[0]).toHaveAttribute('href', '/actions/9');
    expect(within(attention).getAllByRole('link', { name: /Inspect coverage: Checking · Monthly statement/ })).toHaveLength(4);
    expect(within(attention).queryByRole('link', { name: 'Review correspondent' })).not.toBeInTheDocument();

    fireEvent.click(within(pages).getByRole('button', { name: 'Next' }));
    expect(within(pages).getByText('6–7 of 7')).toBeInTheDocument();
    expect(within(pages).getByRole('button', { name: 'Next' })).toBeDisabled();
    expect(within(attention).getByRole('link', { name: 'Review correspondent' })).toBeInTheDocument();

    fireEvent.change(within(attention).getByLabelText('Sort attention'), { target: { value: 'due' } });
    expect(within(pages).getByText('1–5 of 7')).toBeInTheDocument();
    expect(within(attention).getAllByRole('link')[0]).toHaveAttribute('href', '/actions/9');
  });

  it('uses the linked action due date to rank a payment review among actions', async () => {
    mocks.activity.mockResolvedValue({
      pending_actions: [
        { action_id: 7, document_id: 101, title: 'Later bill', status: 'pending', urgency: 'HIGH', due_date: '2027-01-03' },
        { action_id: 8, document_id: 102, title: 'Earlier bill', status: 'pending', urgency: 'LOW', due_date: '2026-12-09' },
        { action_id: 9, document_id: 101, title: 'Undated action', status: 'pending', urgency: 'LOW', due_date: null },
      ],
      payment_reviews: [{ action_id: 8, document_id: 102, candidate_count: 1 }],
    });
    renderWorkspace();
    const actions = await screen.findByRole('region', { name: 'Actions and payments' });
    await within(actions).findByText(/Earlier bill/);
    expect(within(actions).getAllByRole('article').map((article) => within(article).getByRole('link').getAttribute('href')))
      .toEqual(['/actions/8', '/actions/7', '/actions/9']);
    expect(within(actions).getByText(/Earlier bill/)).toHaveTextContent('Due Dec 9, 2026');
    expect(screen.getByRole('region', { name: 'Coverage' })).toBeInTheDocument();
  });

  it('keeps in-page shortcuts and decision review from navigating the hash router away', async () => {
    renderWorkspace();
    await screen.findByRole('heading', { name: 'Harbor Bank' });
    const scroll = vi.spyOn(window, 'scrollTo').mockImplementation(() => {});
    try {
      expect(fireEvent.click(within(screen.getByRole('navigation', { name: 'Correspondent overview' })).getByRole('link', { name: /Reviewed series/ }))).toBe(false);
      expect(fireEvent.click(screen.getByRole('link', { name: 'Review correspondent' }))).toBe(false);
      await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1));
      expect(screen.getByRole('dialog', { name: 'Correspondent settings' })).toBeInTheDocument();
      expect(within(screen.getByRole('dialog', { name: 'Correspondent settings' })).getByRole('region', { name: 'Correspondent decision' })).toBeInTheDocument();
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
      account('a', 'Checking', 'unresolved'),
      account('b', 'Linked'),
    ]);
    renderWorkspace();
    const urgent = await screen.findByRole('region', { name: 'Coverage' });
    expect(within(urgent).getAllByRole('link', { name: 'Inspect coverage: Checking · Monthly statement · 2026-10' })).toHaveLength(1);
    const review = screen.getByRole('region', { name: 'Review' });
    expect(await within(review).findByText(/Checking · ending 4821 · unresolved/)).toBeInTheDocument();
    expect(within(review).queryByText(/Linked · unresolved/)).not.toBeInTheDocument();
  });

  it('surfaces anchor reviews and pending proposals without flagging an unscheduled series', async () => {
    mocks.series.mockResolvedValue([{ ...series, schedule_review_required: true }, { ...series, id: 's2', name: 'Savings', schedule: null }]);
    mocks.coverage.mockResolvedValue([{ ...occurrences[0], pending_document_id: 102 }]);
    renderWorkspace();
    const attention = await screen.findByRole('region', { name: 'Items needing attention' });
    expect(within(attention).getByText(/Needs schedule review/)).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Review series settings: Checking' })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(within(attention).queryByText('Savings')).not.toBeInTheDocument();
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
    const seriesName = within(seriesView).getByRole('link', { name: 'Checking' });
    const documentStack = within(seriesView).getByRole('link', { name: 'Open Checking series' });
    expect(seriesName.compareDocumentPosition(documentStack) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(seriesView).getAllByRole('link', { name: 'Checking' })).toHaveLength(1);
    expect(within(seriesView).getByRole('link', { name: 'Coverage periods' })).toHaveAttribute('href', '/coverage/series/s1');
    expect(within(seriesView).getByRole('link', { name: 'Review series settings' })).toHaveAttribute('href', '/coverage/series/s1/settings');
    expect(screen.queryByRole('button', { name: 'Timeline' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'All documents' })).not.toBeInTheDocument();
    fireEvent.click(await within(seriesView).findByRole('button', { name: /Preview October statement/ }));
    expect(screen.getByTitle('Preview of October statement')).toHaveAttribute('src', '/preview/101');
  });

  it('reveals a truncated series title on focus and through its disclosure', async () => {
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(60);
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(40);
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const name = 'A very long series title that needs more than two lines to display';
    try {
      mocks.series.mockResolvedValue([{ ...series, name }]);
      renderWorkspace();
      const link = await screen.findByRole('link', { name });
      expect(link).toHaveAttribute('href', '/coverage/series/s1');
      fireEvent.focus(link);
      expect(await screen.findByRole('tooltip')).toHaveTextContent(name);
      fireEvent.click(screen.getByRole('button', { name: `Show full series title: ${name}` }));
      expect(await screen.findByRole('dialog')).toHaveTextContent(name);
      fireEvent.click(screen.getByRole('button', { name: `Show full series title: ${name}` }));
      scrollHeight.mockReturnValue(40);
      fireEvent(window, new Event('resize'));
      expect(screen.queryByRole('button', { name: `Show full series title: ${name}` })).not.toBeInTheDocument();
    } finally {
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
      vi.unstubAllGlobals();
    }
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

  it('shows verified series and setup links only for the applicable Tyrion relationships', async () => {
    mocks.series.mockResolvedValue([series, { ...series, id: 'foreign', source_correspondent_id: 2 }]);
    mocks.signals.mockResolvedValue([
      account('a', 'Harbor checking', 'linked', ['s1']),
      account('setup', 'Harbor savings'),
      account('suggestion', 'Possible account', 'unresolved'),
      { ...account('inactive', 'Closed account'), active: false },
      { ...account('obligation', 'Annual fee'), kind: 'recurringDocumentCandidate', account_last_four: undefined },
      account('declined', 'Cash account', 'not_expected'),
      account('stale', 'Unknown link account', 'linked', ['foreign']),
      account('b', 'Other account', 'linked', [], 2),
    ]);
    renderWorkspace();
    const relationships = await screen.findByRole('region', { name: 'Tyrion relationships' });
    const detail = await within(relationships).findByRole('link', { name: 'Harbor checking · ending 4821' });
    expect(detail).toHaveAttribute('href', '/correspondents-home/1/relationships?signal=a');
    expect(within(detail.closest('li')!).getByRole('link', { name: series.name })).toHaveAttribute('href', '/coverage/series/s1');
    const starts = within(relationships).getAllByRole('link', { name: /^Start series/ });
    expect(starts).toHaveLength(1);
    expect(starts[0]).toHaveAttribute('href', '/sources/1/series/new?signal=setup');
    expect(within(relationships).getByText('Some saved links are unavailable')).toBeInTheDocument();
    expect(within(relationships).getByText('Suggested')).toBeInTheDocument();
    expect(within(relationships).getByText('Inactive')).toBeInTheDocument();
    expect(within(relationships).getByText('No documents expected')).toBeInTheDocument();
    expect(within(relationships).queryByText(/Other account/)).not.toBeInTheDocument();
    expect(within(relationships).queryByRole('button', { name: /Show all/ })).not.toBeInTheDocument();
    expect(within(relationships).queryByRole('link', { name: 'Review relationships' })).not.toBeInTheDocument();
    expect(mocks.signals).toHaveBeenCalledWith(false);
    fireEvent.click(detail);
    expect(await screen.findByRole('heading', { name: 'Harbor checking · ending 4821' })).toBeInTheDocument();
    expect(saveRelationship).not.toHaveBeenCalled();
  });

  it('adds selected unassociated accounts and shows other correspondent assignments without moving them', async () => {
    mocks.list.mockResolvedValue([source, { ...source, correspondent_id: 2, current_name: 'Other Bank' }]);
    let signals = [
      account('existing', 'Existing'),
      account('other', 'Other account', 'linked', [], 2),
      { ...account('new1', 'Savings'), relationship: null },
      { ...account('reviewed', 'Reviewed account', 'not_expected'), relationship: { ...account('reviewed', 'Reviewed account', 'not_expected').relationship, source_correspondent_id: null } },
      { ...account('new2', 'Checking'), relationship: null },
    ];
    mocks.signals.mockImplementation(async () => signals);
    saveRelationship.mockImplementation(async (id, body) => {
      const relationship = { ...body, signal_id: id };
      signals = signals.map((signal) => signal.id === id ? { ...signal, relationship } : signal);
      return relationship;
    });
    renderWorkspace();
    const panel = await screen.findByRole('region', { name: 'Tyrion relationships' });
    await within(panel).findByRole('link', { name: 'Existing · ending 4821' });
    expect(within(panel).queryByText('Savings · ending 4821')).not.toBeInTheDocument();
    fireEvent.click(within(panel).getByText('Add account relationships'));
    const savings = await within(panel).findByRole('checkbox', { name: /Savings/ });
    expect(within(panel).getAllByRole('checkbox').map((item) => item.closest('li')?.textContent)).toEqual([
      expect.stringContaining('Savings'), expect.stringContaining('Reviewed account'),
      expect.stringContaining('Checking'), expect.stringContaining('Other account'),
    ]);
    fireEvent.click(savings);
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Checking/ }));
    expect(within(panel).getByRole('checkbox', { name: /Other account/ })).toBeDisabled();
    expect(within(panel).getByText('Associated with Other Bank')).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole('button', { name: 'Add selected (2)' }));
    expect(await within(panel).findByText('2 accounts added. No series or schedule was created.')).toBeInTheDocument();
    await within(panel).findByRole('link', { name: 'Savings · ending 4821' });
    expect(saveRelationship).toHaveBeenCalledTimes(2);
    expect(saveRelationship).toHaveBeenCalledWith('new1', expect.objectContaining({ source_correspondent_id: 1, resolution: 'linked', series_ids: [] }));
    expect(saveRelationship).not.toHaveBeenCalledWith('other', expect.anything());
  });

  it('does not overwrite an account reviewed after selection', async () => {
    const candidate = { ...account('new', 'Savings'), relationship: null };
    mocks.signals.mockResolvedValue([candidate]);
    renderWorkspace();
    const panel = await screen.findByRole('region', { name: 'Tyrion relationships' });
    await within(panel).findByText(/No associated Tyrion account/);
    fireEvent.click(within(panel).getByText('Add account relationships'));
    fireEvent.click(await within(panel).findByRole('checkbox', { name: /Savings/ }));
    mocks.signals.mockResolvedValue([account('new', 'Savings', 'linked', [], 2)]);
    fireEvent.click(within(panel).getByRole('button', { name: 'Add selected (1)' }));
    expect(await within(panel).findByRole('alert')).toHaveTextContent('An account changed since it was selected');
    expect(saveRelationship).not.toHaveBeenCalled();
  });

  it('reports partial account additions when a later save fails', async () => {
    const candidates = [
      { ...account('first', 'Savings'), relationship: null },
      { ...account('second', 'Checking'), relationship: null },
    ];
    mocks.signals.mockResolvedValue(candidates);
    saveRelationship.mockResolvedValueOnce({ ...account('first', 'Savings').relationship }).mockRejectedValueOnce(new Error('Save failed'));
    renderWorkspace();
    const panel = await screen.findByRole('region', { name: 'Tyrion relationships' });
    await within(panel).findByText(/No associated Tyrion account/);
    fireEvent.click(within(panel).getByText('Add account relationships'));
    fireEvent.click(await within(panel).findByRole('checkbox', { name: /Savings/ }));
    fireEvent.click(within(panel).getByRole('checkbox', { name: /Checking/ }));
    fireEvent.click(within(panel).getByRole('button', { name: 'Add selected (2)' }));
    expect(await within(panel).findByText('1 account was added before the error.')).toBeInTheDocument();
    expect(within(panel).getByRole('alert')).toHaveTextContent('Save failed');
    expect(within(panel).getByRole('checkbox', { name: /Checking/ })).toBeChecked();
  });

  it('saves a scoped no-document decision only after explicit review and keeps it visible on return', async () => {
    mocks.signals.mockResolvedValue([account('a', 'Harbor checking'), account('b', 'Other account', 'linked', [], 2)]);
    renderWorkspace('/correspondents-home/1/relationships?signal=a');
    expect(await screen.findByRole('link', { name: 'Start series for this account' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /No document relationship/ }));
    expect(saveRelationship).not.toHaveBeenCalled();
    saveRelationship.mockImplementationOnce(async (id, body) => {
      mocks.signals.mockResolvedValue([{
        ...account('a', 'Harbor checking'), relationship: { ...body, signal_id: id },
      }]);
      return { ...body, signal_id: id };
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save relationship review' }));
    await screen.findByText(/Relationship review saved/);
    expect(saveRelationship).toHaveBeenCalledWith('a', expect.objectContaining({ source_correspondent_id: 1, resolution: 'not_expected', series_ids: [] }));
    expect(saveRelationship.mock.calls[0][1]).not.toHaveProperty('expectation_ids');
    expect(screen.queryByRole('link', { name: 'Start series for this account' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('link', { name: 'Back to Harbor Bank' }));
    const panel = await screen.findByRole('region', { name: 'Tyrion relationships' });
    expect(await within(panel).findByText('No documents expected')).toBeInTheDocument();
    expect(within(panel).queryByRole('link', { name: /Start series/ })).not.toBeInTheDocument();
  });

  it('links an existing series without changing its schedule', async () => {
    mocks.signals.mockResolvedValue([account('a', 'Harbor checking')]);
    renderWorkspace('/correspondents-home/1/relationships?signal=a');
    fireEvent.click(await screen.findByRole('checkbox', { name: /Checking/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save relationship review' }));
    await screen.findByText(/Relationship review saved/);
    expect(saveRelationship).toHaveBeenCalledWith('a', expect.objectContaining({ source_correspondent_id: 1, resolution: 'linked', series_ids: ['s1'] }));
    expect(saveRelationship.mock.calls[0][1]).not.toHaveProperty('expectation_ids');
    expect(mocks.post).not.toHaveBeenCalled();
    expect(screen.queryByRole('link', { name: 'Start series for this account' })).not.toBeInTheDocument();
  });

  it('keeps the scoped correspondent and draft links when changing a relationship decision', async () => {
    mocks.signals.mockResolvedValue([account('a', 'Harbor checking', 'linked', ['s1'])]);
    renderWorkspace('/correspondents-home/1/relationships?signal=a');
    const linkedSeries = await screen.findByRole('checkbox', { name: /Checking/ });
    expect(linkedSeries).toBeChecked();
    fireEvent.click(screen.getByRole('button', { name: /No document relationship/ }));
    expect(screen.getByText(/Remove series link: Checking/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Link document relationship/ }));
    expect(screen.getByRole('checkbox', { name: /Checking/ })).toBeChecked();
    const save = screen.getByRole('button', { name: 'Save relationship review' });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(saveRelationship).toHaveBeenCalledWith('a', expect.objectContaining({
      source_correspondent_id: 1, resolution: 'linked', series_ids: ['s1'],
    })));
    expect(saveRelationship.mock.calls[0][1]).not.toHaveProperty('expectation_ids');
  });

  it('does not open a different correspondent’s signal through a direct link', async () => {
    mocks.signals.mockResolvedValue([account('b', 'Other account', 'linked', [], 2)]);
    renderWorkspace('/correspondents-home/1/relationships?signal=b');
    expect(await screen.findByText('This signal is not associated with this correspondent.')).toBeInTheDocument();
    expect(screen.queryByText(/Other account/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save relationship review' })).not.toBeInTheDocument();
  });

  it('opens the first associated signal when no signal is requested', async () => {
    mocks.signals.mockResolvedValue([account('a', 'Harbor checking')]);
    renderWorkspace('/correspondents-home/1/relationships');
    expect(await screen.findByRole('heading', { name: 'Harbor checking · ending 4821' })).toBeInTheDocument();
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
    const seriesPanel = screen.getByRole('region', { name: 'Series' });
    const loose = screen.getByRole('region', { name: 'Loose documents' });
    expect(within(seriesPanel).getByRole('link', { name: 'Possible payment · unconfirmed' })).toHaveAttribute('href', '/actions/7');
    expect(within(loose).getByRole('link', { name: 'Recorded payment match' })).toHaveAttribute('href', '/document-views/102?reviewPayment=1');
    expect(screen.queryByText('Paid')).not.toBeInTheDocument();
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
    await screen.findAllByRole('button', { name: /Preview First source document/ });
    await screen.findByRole('link', { name: 'First source action' });
    fireEvent.click(screen.getByRole('link', { name: 'Other correspondent' }));
    await screen.findByRole('heading', { name: 'Other Bank' });
    const overview = screen.getByRole('navigation', { name: 'Correspondent overview' });
    expect(within(overview).getByRole('link', { name: 'Loading Documents' })).toBeInTheDocument();
    const activity = screen.getByRole('region', { name: 'Latest activity' });
    expect(within(screen.getByRole('region', { name: 'Loose documents' })).getByText('Loading recent documents…')).toBeInTheDocument();
    expect(within(activity).getByText('Loading action and payment evidence…')).toBeInTheDocument();
    expect(within(screen.getByRole('region', { name: 'Loose documents' })).getByRole('status', { name: 'Loading recent documents…' }).querySelector('.skeleton-line')).toBeInTheDocument();
    expect(within(activity).getByRole('status', { name: 'Loading action and payment evidence…' }).querySelector('.skeleton-line')).toBeInTheDocument();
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
    const loose = screen.getByRole('region', { name: 'Loose documents' });
    expect(within(loose).getByRole('link', { name: 'View all documents' })).toHaveAttribute('href', '/document-views?correspondent=1');
    const seriesPanel = screen.getByRole('region', { name: 'Series' });
    expect(within(seriesPanel).getByRole('link', { name: 'Checking' })).toHaveAttribute('href', '/coverage/series/s1');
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
    const seriesPanel = screen.getByRole('region', { name: 'Series' });
    expect(await within(seriesPanel).findByRole('link', { name: 'Possible payment · unconfirmed' })).toHaveAttribute('href', '/actions/7');
    expect(mocks.post).not.toHaveBeenCalled();
  });

  it('marks a bill paid only when asked, and can undo it', async () => {
    mocks.activity.mockResolvedValue({
      action: null, completed_action: null, possible_payment: null, recorded_payment: null,
      pending_actions: [{ action_id: 7, document_id: 101, title: 'Pay bill', action_type: 'PAY', status: 'pending', urgency: 'HIGH', due_date: null }],
      bills: [{ action_id: 7, document_id: 101, title: 'Pay bill', status: 'pending', due_date: null, amount: 40, currency: 'USD', completed_at: null, receipt_document_ids: [] }],
    });
    renderWorkspace();
    const mark = await screen.findByRole('button', { name: 'Mark paid: Pay bill' });
    const card = mark.closest('article');
    expect(card).toHaveClass('desk-todo-item', 'due');
    expect(within(card as HTMLElement).getByRole('button', { name: 'Preview October statement' })).toBeInTheDocument();
    expect(desk.updateAction).not.toHaveBeenCalled();
    fireEvent.click(mark);
    fireEvent.click(await screen.findByRole('button', { name: 'Undo' }));
    await screen.findByText('Undone.');
    expect(desk.updateAction.mock.calls).toEqual([['7', { status: 'completed' }], ['7', { status: 'pending' }]]);
  });

  it('pages loose documents and links a receipt without completing the bill', async () => {
    mocks.documents.mockResolvedValue(Array.from({ length: 8 }, (_, index) => ({
      id: 200 + index, title: `Payment receipt ${index + 1}`, created: `2026-10-0${9 - index}`, document_type: 'Receipt', tags: [],
    })));
    mocks.activity.mockResolvedValue({
      action: null, completed_action: null, possible_payment: null, recorded_payment: null,
      bills: [{ action_id: 7, document_id: 101, title: 'Pay bill', status: 'pending', due_date: null, amount: 40, currency: 'USD', completed_at: null, receipt_document_ids: [] }],
    });
    renderWorkspace();
    const loose = await screen.findByRole('region', { name: 'Loose documents' });
    expect(await within(loose).findByText('1–6 of 8')).toBeInTheDocument();
    expect(within(loose).queryByText('Payment receipt 7')).not.toBeInTheDocument();
    fireEvent.click(within(loose).getByRole('button', { name: 'Next' }));
    expect(within(loose).getByText('Payment receipt 7')).toBeInTheDocument();
    fireEvent.click(await within(loose).findByRole('button', { name: 'Link Payment receipt 7 to a bill' }));
    fireEvent.click(within(loose).getByRole('button', { name: 'Link receipt' }));
    await waitFor(() => expect(desk.linkDocument).toHaveBeenCalledWith('7', 206));
    expect(desk.updateAction).not.toHaveBeenCalled();
  });

  it('passes an explicit separate-payment confirmation when linking a receipt', async () => {
    mocks.documents.mockResolvedValue([{ id: 206, title: 'Payment receipt', created: '2026-10-01', document_type: 'Receipt', tags: [] }]);
    mocks.activity.mockResolvedValue({
      action: null, completed_action: null, possible_payment: null, recorded_payment: null,
      bills: [{ action_id: 7, document_id: 101, title: 'Pay bill', status: 'pending', due_date: null, amount: 40, currency: 'USD', completed_at: null, receipt_document_ids: [] }],
    });
    renderWorkspace();
    const loose = await screen.findByRole('region', { name: 'Loose documents' });
    fireEvent.click(await within(loose).findByRole('button', { name: 'Link Payment receipt to a bill' }));
    fireEvent.click(within(loose).getByRole('checkbox', { name: /separate payment/ }));
    fireEvent.click(within(loose).getByRole('button', { name: 'Link receipt' }));
    await waitFor(() => expect(desk.linkDocument).toHaveBeenCalledWith('7', 206, true));
    expect(desk.updateAction).not.toHaveBeenCalled();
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
    expect(within(within(attention).getByRole('region', { name: 'Actions and payments' })).getByRole('link', { name: 'Review payment action' })).toHaveAttribute('href', '/actions/7');
    expect(within(attention).getByText(/Review notice/)).toBeInTheDocument();
    expect(within(attention).getByRole('link', { name: 'Review payment' })).toHaveAttribute('href', '/document-views/102?reviewPayment=1');
    fireEvent.click(within(attention).getByRole('button', { name: 'Next' }));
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
