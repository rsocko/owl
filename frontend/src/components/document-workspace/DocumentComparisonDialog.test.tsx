import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { StrictMode } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';
import DocumentComparisonDialog from './DocumentComparisonDialog';

vi.mock('./QuickTriageDialog', () => ({
  default: ({ documentId, onClose }: { documentId: number; onClose: () => void }) =>
    <button onClick={onClose}>Return from triage {documentId}</button>,
}));

const { core, settings, saveSettings, checksums, compareOcr, analyze, pageCount, saved, saveValues, assess, confirm, recognition, impact, remove, restoreDeletion, cleanUp } = vi.hoisted(() => ({
  core: vi.fn(), settings: vi.fn(), saveSettings: vi.fn(), checksums: vi.fn(), compareOcr: vi.fn(), analyze: vi.fn(), pageCount: vi.fn(),
  saved: vi.fn(), saveValues: vi.fn(), assess: vi.fn(), confirm: vi.fn(), recognition: vi.fn(),
  impact: vi.fn(), remove: vi.fn(), restoreDeletion: vi.fn(), cleanUp: vi.fn(),
}));
const { linkGet, linkSet } = vi.hoisted(() => ({ linkGet: vi.fn(), linkSet: vi.fn() }));
const { scrollMocks } = vi.hoisted(() => ({ scrollMocks: [0, 1].map(() => ({
  read: vi.fn(() => ({ page: 1, fraction: 0 })), move: vi.fn(),
})) }));
vi.mock('./PdfJsRenderer', async () => {
  const { useEffect } = await import('react');
  function MockPdfViewer({ label, scrollSync }: {
    label: string;
    scrollSync?: import('./pdfScrollSync').PdfScrollSync;
  }) {
    const side = label.includes('#1') ? 0 : 1;
    useEffect(() => {
      scrollSync?.register(scrollMocks[side]);
      return () => scrollSync?.register(null);
    }, [scrollSync, side]);
    return <button type="button" title={label} onClick={() => scrollSync?.onScroll({ page: 2, fraction: 0.5 })}>Scroll {side}</button>;
  }
  return { default: MockPdfViewer };
});
vi.mock('../../lib/api', () => ({
  endpoints: {
    intake: { documentCore: core },
    documents: {
      previewUrl: (id: number) => `/preview/${id}`, thumbnailUrl: (id: number) => `/thumb/${id}`,
      deletionImpact: impact, delete: remove, restoreDeletion, cleanUpDeleted: cleanUp,
    },
    duplicates: {
      comparisonSettings: settings, saveComparisonSettings: saveSettings, compareChecksums: checksums, compareOcr, analyzeComparison: analyze,
      comparisonPageCount: pageCount, savedComparison: saved, saveComparisonValues: saveValues,
      link: linkGet, setLink: linkSet,
    },
    ocrQuality: { assessDocument: assess },
    coverage: { recognitionWithDocumentDate: recognition, confirmPeriod: confirm },
  },
}));

const analysis = {
  result: { assessment: 'possibly_same', duplicate_confidence: 0.83, explanation: 'Similar visible pages.', first: { amount: '10', date: null, description: 'Statement' }, second: { amount: '10', date: null, description: 'Statement' } },
  page_counts: [4, 3], page_limit: 3, analyzed_at: '2026-10-11T12:00:00Z', corrected_fields: { first: [], second: [] },
};

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem('owl_comparison_sync_scroll', 'false');
  scrollMocks.forEach((mock) => { mock.read.mockClear(); mock.move.mockClear(); });
  core.mockReset().mockImplementation((id: number) => Promise.resolve({
    document: {
      id, title: `Bill ${id}`, created: '2026-10-10', page_count: id === 1 ? 3 : 4,
      review_fields: [{ field_key: 'document_amount', value: id === 1 ? '96.42' : '84.20' }],
    }, paperless_url: `https://paperless.test/documents/${id}/details`,
  }));
  settings.mockReset().mockResolvedValue({ auto_analyze: false });
  saveSettings.mockReset().mockImplementation((auto_analyze: boolean) => Promise.resolve({ auto_analyze }));
  checksums.mockReset().mockResolvedValue({ status: 'different' });
  compareOcr.mockReset().mockResolvedValue({ status: 'different' });
  pageCount.mockReset().mockResolvedValue({ page_count: 2 });
  analyze.mockReset().mockResolvedValue(analysis);
  saved.mockReset().mockResolvedValue({ analysis: null });
  saveValues.mockReset().mockResolvedValue({ results: [{ document_id: 1, field_name: 'document_amount', status: 'saved' }] });
  assess.mockReset().mockResolvedValue({ machine_score: null });
  recognition.mockReset().mockResolvedValue({ conflicts: [] });
  confirm.mockReset().mockResolvedValue({ fulfilled_document_id: 2 });
  impact.mockReset().mockResolvedValue({ series: [], periods: [] });
  remove.mockReset().mockResolvedValue({});
  restoreDeletion.mockReset().mockResolvedValue({});
  cleanUp.mockReset().mockResolvedValue({});
  linkGet.mockReset().mockResolvedValue({ link_type: 'none', source_document_id: null, pair: null });
  linkSet.mockReset().mockImplementation(({ link_type, source_document_id }: { link_type: string; source_document_id?: number }) =>
    Promise.resolve({ link_type, source_document_id: source_document_id ?? null, pair: null }));
  vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(
    new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }),
  )));
  Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn().mockReturnValue('blob:preview') });
  Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: vi.fn() });
});

it('syncs scrolling by default, remembers the toggle and snaps to the last active pane', async () => {
  localStorage.removeItem('owl_comparison_sync_scroll');
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const toggle = screen.getByRole('checkbox', { name: 'Sync scrolling' });
  expect(toggle).toBeChecked();
  const left = await screen.findByRole('button', { name: 'Scroll 0' });
  await screen.findByRole('button', { name: 'Scroll 1' });
  scrollMocks[1].move.mockClear();
  fireEvent.click(left);
  expect(scrollMocks[1].move).toHaveBeenCalledWith({ page: 2, fraction: 0.5 });
  fireEvent.click(toggle);
  expect(localStorage.getItem('owl_comparison_sync_scroll')).toBe('false');
  expect(screen.getByRole('button', { name: 'Scroll 1' })).toBeInTheDocument();
  scrollMocks[0].move.mockClear();
  scrollMocks[1].move.mockClear();
  fireEvent.click(screen.getByRole('button', { name: 'Scroll 1' }));
  expect(scrollMocks[0].move).not.toHaveBeenCalled();
  fireEvent.click(toggle);
  expect(localStorage.getItem('owl_comparison_sync_scroll')).toBe('true');
  await waitFor(() => expect(scrollMocks[0].move).toHaveBeenCalledWith({ page: 1, fraction: 0 }));
});

it('turns sync off with an explanation when switching to the browser viewer', async () => {
  localStorage.removeItem('owl_comparison_sync_scroll');
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const buttons = await screen.findAllByRole('button', { name: 'Use browser viewer' });
  fireEvent.click(buttons[0]);
  expect(screen.getByRole('checkbox', { name: 'Sync scrolling' })).not.toBeChecked();
  expect(screen.getByText('Scroll sync is off because it requires the OWL viewer in both panes.')).toBeInTheDocument();
});

it('adds nothing until a relationship is chosen, then saves it in the chosen direction', async () => {
  const changed = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} onLinkChanged={changed} onClose={() => {}} />);
  const picker = await screen.findByRole('combobox', { name: 'Relationship' });
  await screen.findByText('$96.42');
  expect(picker).toHaveValue('none');
  expect(screen.queryByRole('button', { name: /Save link|Mark duplicate|Remove link/ })).not.toBeInTheDocument();
  fireEvent.change(picker, { target: { value: 'follows' } });
  fireEvent.click(screen.getByRole('button', { name: 'Swap direction' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save link' }));
  await waitFor(() => expect(linkSet).toHaveBeenCalledWith({ first_id: 1, second_id: 2, link_type: 'follows', source_document_id: 2 }));
  expect(await screen.findByText(/Link saved/)).toBeInTheDocument();
  expect(changed).toHaveBeenCalled();
});

it('suggests a duplicate in review and offers to delete the copy once marked', async () => {
  linkGet.mockResolvedValue({ link_type: 'none', source_document_id: null, pair: { id: 'p', status: 'pending', similarity_score: 0.9 } });
  render(<DocumentComparisonDialog documentId={1} otherId={2} review={{ score: 0.9 }} onClose={() => {}} />);
  expect(screen.queryByText('90% match')).not.toBeInTheDocument();
  expect(await screen.findByRole('combobox', { name: 'Relationship' })).toHaveValue('duplicate');
  await screen.findByText('$96.42');
  expect(linkSet).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Mark duplicate' }));
  expect(await screen.findByText('✓ #1 is the primary copy. #2 is still in Paperless.')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Delete #2…' })).toBeInTheDocument();
});

it('closes the review when the pair is recorded as not related', async () => {
  linkGet.mockResolvedValue({ link_type: 'none', source_document_id: null, pair: { id: 'p', status: 'pending', similarity_score: 0.9 } });
  const close = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} review={{ score: 0.9 }} onClose={close} />);
  const picker = await screen.findByRole('combobox', { name: 'Relationship' });
  await screen.findByText('$96.42');
  fireEvent.change(picker, { target: { value: 'none' } });
  fireEvent.click(screen.getByRole('button', { name: 'Close as not related' }));
  await waitFor(() => expect(close).toHaveBeenCalled());
  expect(linkSet).toHaveBeenCalledWith({ first_id: 1, second_id: 2, link_type: 'none' });
});

it('renders outside the opening page so its form styles cannot reach the controls', () => {
  const { container } = render(<main className="series-editor"><DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} /></main>);
  expect(container.querySelector('dialog')).toBeNull();
  expect(document.body.querySelector(':scope > dialog')).not.toBeNull();
});

it('opens either comparison document and returns without closing the comparison', async () => {
  const close = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={close} />);
  const actions = await screen.findByLabelText('Actions for document 2');
  fireEvent.click(within(actions).getByRole('button', { name: 'Quick triage' }));
  fireEvent.click(screen.getByRole('button', { name: 'Return from triage 2' }));
  expect(screen.getByRole('button', { name: 'Close comparison' })).toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();
});

it('highlights different page counts and known metadata without AI', async () => {
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const pages = await screen.findByRole('row', { name: /Pages/ });
  await waitFor(() => expect(within(pages).getByText('≠ Differs')).toBeInTheDocument());
  expect(pages).toHaveClass('differs');
  expect(screen.getByText('3 pages')).toBeInTheDocument();
  expect(screen.getByText('4 pages')).toBeInTheDocument();
  const amount = screen.getByRole('row', { name: /Amount/ });
  expect(within(amount).getByText('≠ Differs')).toBeInTheDocument();
  expect(within(amount).getByText('$96.42')).toBeInTheDocument();
  const date = screen.getByRole('row', { name: /Document date/ });
  expect(within(date).queryByText('≠ Differs')).not.toBeInTheDocument();
  const period = screen.getByRole('row', { name: /Coverage period/ });
  expect(within(period).queryByText('≠ Differs')).not.toBeInTheDocument();
  expect(analyze).not.toHaveBeenCalled();
  expect(pageCount).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Why?' }));
  expect(screen.getByText('Page counts differ; the score is limited.')).toBeInTheDocument();
  expect(screen.getByText('OCR text differs; this does not reduce the score.')).toBeInTheDocument();
});

it('shows strong OCR evidence and the AI image judgment separately', async () => {
  compareOcr.mockResolvedValue({ status: 'same' });
  core.mockImplementation((id: number) => Promise.resolve({ document: {
    id, title: 'Bill', created: '2026-10-10', page_count: 1,
  } }));
  saved.mockResolvedValue({ analysis: { ...analysis, page_counts: [1, 1], result: {
    ...analysis.result, image_match: 'identical',
  } } });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText('Overall match confidence: 95%')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Why?' }));
  expect(screen.getByText(/Substantial OCR text matches exactly/)).toBeInTheDocument();
  expect(screen.getByText(/AI says the supplied page images appear identical/)).toBeInTheDocument();
});

it('falls back to preview page counts and does not compare unknown values or equivalent amounts', async () => {
  core.mockImplementation((id: number) => Promise.resolve({ document: {
    id, title: 'Bill', created: '2026-10-10',
    review_fields: [{ field_key: 'document_amount', value: id === 1 ? '001.0' : '1.00' }],
  } }));
  pageCount.mockImplementation((id: number) => id === 1
    ? Promise.resolve({ page_count: 3 }) : Promise.reject(new Error('Preview unavailable')));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText(/Page count for document #2 unavailable: Preview unavailable/)).toBeInTheDocument();
  const pages = screen.getByRole('row', { name: /Pages/ });
  expect(within(pages).getByText('3')).toBeInTheDocument();
  expect(within(pages).getByText('Unavailable')).toBeInTheDocument();
  expect(within(pages).queryByText('≠ Differs')).not.toBeInTheDocument();
  expect(within(screen.getByRole('row', { name: /Amount/ })).queryByText('≠ Differs')).not.toBeInTheDocument();
});

it('does not infer an account difference from masked identifiers of different lengths', async () => {
  core.mockImplementation((id: number) => Promise.resolve({ document: {
    id, title: 'Bill', created: '2026-10-10', page_count: 1,
    review_fields: [{ field_key: 'account_identifier', value: id === 1 ? 'Ending 1234' : 'Ending 34' }],
  } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const account = screen.getByRole('row', { name: /Account/ });
  expect(await within(account).findByText('Ending 1234')).toBeInTheDocument();
  expect(within(account).getByText('Ending 34')).toBeInTheDocument();
  expect(within(account).queryByText('≠ Differs')).not.toBeInTheDocument();
});

it('shows only the last four digits of plain account numbers', async () => {
  core.mockImplementation((id: number) => Promise.resolve({ document: {
    id, title: 'Bill', created: '2026-10-10', page_count: 1,
    review_fields: [{ field_key: 'account_identifier', value: id === 1 ? '1234567890' : '5799' }],
  } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const account = screen.getByRole('row', { name: /Account/ });
  expect(await within(account).findByText('Ending 7890')).toBeInTheDocument();
  expect(within(account).getByText('Ending 5799')).toBeInTheDocument();
  expect(within(account).queryByText('On file')).not.toBeInTheDocument();
  expect(within(account).queryByText('1234567890')).not.toBeInTheDocument();
});

it('provides document actions and dismisses only a period suggestion', async () => {
  const dismiss = vi.fn().mockResolvedValue(undefined);
  const review = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} periodKey="2026-01" suggestionIds={[2]} reviewableIds={[1, 2]}
    onDismissSuggestion={dismiss} onReviewPeriod={review} onClose={() => {}} />);
  const other = screen.getByRole('region', { name: 'Other document preview' });
  expect(await within(other).findByRole('link', { name: 'Open in Paperless' })).toHaveAttribute('href', 'https://paperless.test/documents/2/details');
  fireEvent.click(within(other).getByRole('button', { name: 'Review period match' }));
  expect(review).toHaveBeenCalledWith(2);
  fireEvent.click(within(other).getByRole('button', { name: 'Not in this period' }));
  await waitFor(() => expect(dismiss).toHaveBeenCalledWith(2));
  expect(await screen.findByText(/Document #2 is no longer suggested/)).toBeInTheDocument();
  expect(within(other).queryByRole('button', { name: 'Not in this period' })).not.toBeInTheDocument();
});

it('runs manual AI comparison and describes bounded results', async () => {
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText(/checksums differ/i)).toBeInTheDocument();
  expect(analyze).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Analyze with AI' }));
  expect(await screen.findByText('AI: Likely duplicate')).toBeInTheDocument();
  expect(screen.getByText(/Overall match confidence:/)).toBeInTheDocument();
  expect(screen.getByText(/first 3 pages/)).toBeInTheDocument();
  expect(screen.queryByText('Similar visible pages.')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Why?' }));
  expect(screen.getByText('Similar visible pages.')).toBeInTheDocument();
  expect(screen.getByText('AI estimates 83% duplicate confidence.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Re-run' }));
  expect(analyze).toHaveBeenLastCalledWith(1, 2, expect.any(AbortSignal), true);
});

it('retains the overall score when the model did not provide confidence', async () => {
  saved.mockResolvedValue({ analysis: { ...analysis, result: { ...analysis.result, duplicate_confidence: null } } });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText('AI: Likely duplicate')).toBeInTheDocument();
  expect(screen.getByText(/Overall match confidence:/)).toBeInTheDocument();
});

it('updates the overall score when AI changes its verdict after a re-run', async () => {
  saved.mockResolvedValue({ analysis: { ...analysis, result: { ...analysis.result, duplicate_confidence: 1 } } });
  analyze.mockResolvedValue({ ...analysis, result: { ...analysis.result, assessment: 'different' } });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const confidence = await screen.findByText('AI: Likely duplicate');
  const signal = confidence.closest('[role="status"]');
  expect(signal).toHaveTextContent('Likely duplicate');
  expect(signal).toHaveClass('possibly_same');
  fireEvent.click(screen.getByRole('button', { name: 'Re-run' }));
  expect(await screen.findByText('AI: Documents appear different')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Why?' }));
  expect(screen.getByText(/AI considers the visible documents different/)).toBeInTheDocument();
});

it('does not show duplicate confidence for a different-document verdict', async () => {
  saved.mockResolvedValue({ analysis: { ...analysis, result: { ...analysis.result, assessment: 'different' } } });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText('AI: Documents appear different')).toBeInTheDocument();
  expect(screen.queryByText(/AI duplicate confidence/)).not.toBeInTheDocument();
});

it('automatically analyzes only when enabled, and can stop waiting', async () => {
  settings.mockResolvedValue({ auto_analyze: true });
  analyze.mockImplementation((_first: number, _second: number, signal: AbortSignal) =>
    new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
  render(<StrictMode><DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} /></StrictMode>);
  expect(await screen.findByText('Analyzing document pages…')).toBeInTheDocument();
  fireEvent.click(await screen.findByRole('button', { name: 'Stop waiting' }));
  expect(screen.getByText(/gateway or model provider may still process/)).toBeInTheDocument();
  expect(analyze).toHaveBeenCalledOnce();
});

it('saves automatic analysis for future comparisons without starting it immediately', async () => {
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const toggle = await screen.findByRole('checkbox', { name: 'Auto-analyze' });
  await waitFor(() => expect(toggle).toBeEnabled());
  fireEvent.click(toggle);
  await waitFor(() => expect(toggle).toBeChecked());
  expect(saveSettings).toHaveBeenCalledWith(true);
  expect(analyze).not.toHaveBeenCalled();
});

it('reports a failed dismissal without removing the action', async () => {
  const dismiss = vi.fn().mockRejectedValue(new Error('Period changed'));
  render(<DocumentComparisonDialog documentId={1} otherId={2} periodKey="2026-01" suggestionIds={[2]}
    onDismissSuggestion={dismiss} onClose={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Not in this period' }));
  expect(await screen.findByRole('alert')).toHaveTextContent('Period changed');
  expect(screen.getByRole('button', { name: 'Not in this period' })).toBeEnabled();
});

it('loads both real document previews and their key metadata independently', async () => {
  const close = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={close} />);
  expect(await screen.findByTitle('Preview of document #1')).toHaveAttribute('src', expect.stringContaining('blob:preview'));
  expect(await screen.findByTitle('Preview of document #2')).toBeInTheDocument();
  expect(fetch).toHaveBeenCalledWith('/preview/1', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(fetch).toHaveBeenCalledWith('/preview/2', expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(await screen.findByText('$96.42')).toBeInTheDocument();
  expect(screen.getByText('$84.20')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Close comparison' }));
  expect(close).toHaveBeenCalledOnce();
});

it('reports a metadata failure without hiding either PDF preview', async () => {
  core.mockImplementation((id: number) => id === 1
    ? Promise.reject(new Error('Paperless unavailable'))
    : Promise.resolve({ document: { id, title: 'Bill 2', created: '2026-10-10' } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText(/Metadata for document #1 unavailable: Paperless unavailable/)).toBeInTheDocument();
  await waitFor(() => expect(screen.getByTitle('Preview of document #1')).toBeInTheDocument());
  expect(screen.getByTitle('Preview of document #2')).toBeInTheDocument();
});

it('shows a saved analysis without running it again, even with auto-analyze on', async () => {
  settings.mockResolvedValue({ auto_analyze: true });
  saved.mockResolvedValue({ analysis });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText(/Saved analysis/)).toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('checkbox', { name: 'Auto-analyze' })).toBeChecked());
  expect(analyze).not.toHaveBeenCalled();
});

it('discards a saved AI verdict when a refresh finds it is no longer current', async () => {
  saved.mockResolvedValueOnce({ analysis }).mockResolvedValue({ analysis: null });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText('AI: Likely duplicate')).toBeInTheDocument();
  fireEvent.focus(window);
  expect(await screen.findByText('AI not analyzed')).toBeInTheDocument();
  await waitFor(() => expect(saved).toHaveBeenCalledTimes(2));
});

it('offers to save page values that are missing and keeps conflicting saved values by default', async () => {
  saved.mockResolvedValue({ analysis: { ...analysis, result: { ...analysis.result,
    first: { ...analysis.result.first, amount: '99.00', invoice_number: 'INV-7' },
    second: { ...analysis.result.second, amount: '84.20' },
  } } });
  core.mockImplementation((id: number) => Promise.resolve({ document: {
    id, title: 'Bill', created: '2026-10-10', modified: `m${id}`, page_count: 1,
    review_fields: [{ field_key: 'document_amount', value: id === 1 ? '96.42' : '84.20' }],
  } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText('1 field missing from these documents')).toBeInTheDocument();
  expect(screen.getByRole('radio', { name: 'Keep saved for Amount on document 1' })).toBeChecked();
  fireEvent.click(screen.getByRole('button', { name: 'Save to Paperless' }));
  await waitFor(() => expect(saveValues).toHaveBeenCalledWith({
    first_id: 1, second_id: 2, changes: [{ document_id: 1, field_name: 'invoice_number', replace: false }],
    expected_modified: { 1: 'm1' },
  }));
  expect(await screen.findByText(/Saved 1 value to Paperless/)).toBeInTheDocument();
});

it('edits an AI value and a missing field while keeping other suggestions selected', async () => {
  saved.mockResolvedValue({ analysis });
  core.mockImplementation((id: number) => Promise.resolve({ document: {
    id, title: 'Bill', created: '2026-10-10', modified: `m${id}`, page_count: 1, review_fields: [],
  } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const amount = screen.getByRole('row', { name: /Amount/ });
  await waitFor(() => expect(within(amount).getByRole('checkbox', { name: 'Save Amount to document 1' })).toBeChecked());
  expect(within(amount).getByRole('checkbox', { name: 'Save Amount to document 2' })).toBeChecked();
  fireEvent.click(within(amount).getByRole('button', { name: 'Edit Amount on document 1' }));
  const input = within(amount).getByRole('textbox', { name: 'Amount on document 1' });
  fireEvent.change(input, { target: { value: '15.00' } });
  fireEvent.blur(input);
  expect(within(amount).getByText('≠ Differs')).toBeInTheDocument();

  const account = screen.getByRole('row', { name: /Account/ });
  fireEvent.click(within(account).getByRole('button', { name: 'Edit Account on document 1' }));
  const accountInput = within(account).getByRole('textbox', { name: 'Account on document 1' });
  fireEvent.change(accountInput, { target: { value: '12345678' } });
  fireEvent.blur(accountInput);
  expect(within(account).getByText('Ending 5678')).toBeInTheDocument();
  expect(within(account).queryByText('12345678')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save to Paperless' }));
  await waitFor(() => expect(saveValues).toHaveBeenCalledWith({
    first_id: 1, second_id: 2,
    changes: [
      { document_id: 1, field_name: 'account_identifier', replace: true, value: '12345678' },
      { document_id: 1, field_name: 'document_amount', replace: true, value: '15.00' },
      { document_id: 2, field_name: 'document_amount', replace: false },
    ],
    expected_modified: { 1: 'm1', 2: 'm2' },
  }));
});

it('allows editing a saved value without running analysis', async () => {
  core.mockImplementation((id: number) => Promise.resolve({ document: {
    id, title: 'Bill', created: '2026-10-10', modified: `m${id}`, page_count: 1,
  } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit Document date on document 1' }));
  const input = screen.getByRole('textbox', { name: 'Document date on document 1' });
  fireEvent.change(input, { target: { value: '2026-10-11' } });
  fireEvent.blur(input);
  expect(within(screen.getByRole('row', { name: /Document date/ })).getByText('≠ Differs')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save to Paperless' }));
  await waitFor(() => expect(saveValues).toHaveBeenCalledWith({
    first_id: 1, second_id: 2,
    changes: [{ document_id: 1, field_name: 'document_date', replace: true, value: '2026-10-11' }],
    expected_modified: { 1: 'm1' },
  }));
  expect(analyze).not.toHaveBeenCalled();
});

it('scores both documents for text quality and names the better copy', async () => {
  assess.mockImplementation((id: number) => Promise.resolve({ machine_score: id === 1 ? 92 : 61 }));
  render(<StrictMode><DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} /></StrictMode>);
  expect(await screen.findByText('92 · Good')).toBeInTheDocument();
  expect(screen.getByText('61 · Uncertain')).toBeInTheDocument();
  expect(screen.getByText('#1 better')).toBeInTheDocument();
  expect(assess).toHaveBeenCalledTimes(2);
});

it('says when the differences-only view has nothing to show', async () => {
  core.mockImplementation((id: number) => Promise.resolve({ document: { id, title: 'Bill', created: '2026-10-10', page_count: 1 } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  await screen.findAllByText('✓ Match');
  fireEvent.click(screen.getByRole('checkbox', { name: 'Differences only' }));
  expect(screen.getByText('No differences')).toBeInTheDocument();
});

it('switches either side among three documents but not to the one already shown', async () => {
  render(<DocumentComparisonDialog documentId={1} otherId={2} candidates={[1, 2, 3]} onClose={() => {}} />);
  const left = screen.getByRole('combobox', { name: 'Left document' });
  expect(within(left).getByRole('option', { name: /#2 — shown on other side/ })).toBeDisabled();
  fireEvent.change(screen.getByRole('combobox', { name: 'Right document' }), { target: { value: '3' } });
  expect(await screen.findByTitle('Preview of document #3')).toBeInTheDocument();
  expect(screen.queryByTitle('Preview of document #2')).not.toBeInTheDocument();
  expect(within(left).getByRole('option', { name: /#3 — shown on other side/ })).toBeDisabled();
});

it('keeps both documents with the chosen primary', async () => {
  const onSaved = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} onPrimarySaved={onSaved} onClose={() => {}}
    period={{ occurrenceId: 'occ', key: '2026-10', primaryId: 1, documentIds: [1], memberIds: [1, 2] }} />);
  fireEvent.click(screen.getByRole('radio', { name: '#2' }));
  fireEvent.click(screen.getByRole('button', { name: 'Keep both' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalled());
  expect(confirm).toHaveBeenCalledWith('occ', 2, 2, 1, [1], expect.any(Object), expect.any(Object));
  expect(remove).not.toHaveBeenCalled();
});

it.each([
  ['Current document preview', 1],
  ['Other document preview', 2],
])('deletes only the selected %s and can restore it', async (region, id) => {
  remove.mockResolvedValue({ deletion_event_id: 'event-1', status: 'completed' });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  fireEvent.click(within(screen.getByRole('region', { name: region })).getByRole('button', { name: 'Delete' }));
  const confirmation = screen.getByRole('dialog', { name: `Delete document #${id}?` });
  const deleteButton = within(confirmation).getByRole('button', { name: 'Delete' });
  await waitFor(() => expect(deleteButton).toBeEnabled());
  fireEvent.click(deleteButton);
  const restore = await screen.findByRole('button', { name: 'Restore in Paperless' });
  expect(remove).toHaveBeenCalledTimes(1);
  expect(remove).toHaveBeenCalledWith(id, id === 1 ? 'comparison_left' : 'comparison_right');
  fireEvent.click(restore);
  await waitFor(() => expect(restoreDeletion).toHaveBeenCalledWith('event-1'));
  expect(await screen.findByText(/OWL series, period assignments and review work must be reviewed separately/)).toBeInTheDocument();
});

it('does not mistake a stale metadata response for a restored document', async () => {
  let resolveFirst: (value: unknown) => void = () => {};
  core.mockImplementation((id: number) => id === 1
    ? new Promise((resolve) => { resolveFirst = resolve; })
    : Promise.resolve({ document: { id, title: 'Bill', page_count: 1 } }));
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  const left = screen.getByRole('region', { name: 'Current document preview' });
  fireEvent.click(within(left).getByRole('button', { name: 'Delete' }));
  const confirmation = screen.getByRole('dialog', { name: 'Delete document #1?' });
  const deleteButton = within(confirmation).getByRole('button', { name: 'Delete' });
  await waitFor(() => expect(deleteButton).toBeEnabled());
  fireEvent.click(deleteButton);
  expect(await within(left).findByText('Source document unavailable')).toBeInTheDocument();
  await act(async () => { resolveFirst({ document: { id: 1, title: 'Bill', page_count: 1 } }); });
  expect(within(left).getByText('Source document unavailable')).toBeInTheDocument();
  expect(within(left).queryByRole('button', { name: 'Delete' })).not.toBeInTheDocument();
});

it('flags a document that is gone from Paperless and offers to remove it', async () => {
  core.mockImplementation((id: number) => id === 2
    ? Promise.reject(Object.assign(new Error('Not found'), { status: 404 }))
    : Promise.resolve({ document: { id, title: 'Bill', created: '2026-10-10', page_count: 1 } }));
  const onDeleted = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} onDeleted={onDeleted} onClose={() => {}} />);
  expect(await screen.findByText('#2 is no longer in Paperless.')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Remove from series and periods' }));
  await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(2));
  expect(cleanUp).toHaveBeenCalledWith(2);
  expect(remove).not.toHaveBeenCalled();
  expect(screen.queryByText('#2 is no longer in Paperless.')).not.toBeInTheDocument();
});

it('deletes a document only after confirmation and stops offering it', async () => {
  impact.mockResolvedValue({ series: ['Checking'], periods: [{ series_name: 'Checking', period_key: '2026-10', is_primary: true, is_only: false }] });
  const onDeleted = vi.fn();
  const close = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} onDeleted={onDeleted} onClose={close}
    period={{ occurrenceId: 'occ', key: '2026-10', primaryId: 2, documentIds: [1, 2], memberIds: [1, 2] }} />);
  const other = screen.getByRole('region', { name: 'Other document preview' });
  fireEvent.click(within(other).getByRole('button', { name: 'Delete' }));
  const confirmation = screen.getByRole('dialog', { name: 'Delete document #2?' });
  expect(await within(confirmation).findByText(/The primary document\s+for Checking · 2026-10/)).toBeInTheDocument();
  expect(remove).not.toHaveBeenCalled();
  fireEvent.click(within(confirmation).getByRole('button', { name: 'Delete' }));
  await waitFor(() => expect(onDeleted).toHaveBeenCalledWith(2));
  expect(remove).toHaveBeenCalledWith(2, 'comparison_right');
  expect(screen.getByText(/restore it from the Paperless trash/)).toBeInTheDocument();
  expect(within(other).getByText('Source document unavailable')).toBeInTheDocument();
  expect(screen.queryByRole('radio', { name: '#2' })).not.toBeInTheDocument();
  expect(screen.getByRole('radio', { name: '#1 (current)' })).toBeChecked();
  expect(close).not.toHaveBeenCalled();
});

it('keeps the confirmation open when the delete fails', async () => {
  remove.mockRejectedValue(new Error('Paperless writes are disabled.'));
  const onDeleted = vi.fn();
  render(<DocumentComparisonDialog documentId={1} otherId={2} onDeleted={onDeleted} onClose={() => {}} />);
  fireEvent.click(within(screen.getByRole('region', { name: 'Other document preview' })).getByRole('button', { name: 'Delete' }));
  const confirmation = screen.getByRole('dialog', { name: 'Delete document #2?' });
  const button = within(confirmation).getByRole('button', { name: 'Delete' });
  await waitFor(() => expect(button).toBeEnabled());
  fireEvent.click(button);
  expect(await within(confirmation).findByRole('alert')).toHaveTextContent('Paperless writes are disabled.');
  expect(onDeleted).not.toHaveBeenCalled();
});

it('retries one failed preview without interrupting the other', async () => {
  let firstAttempts = 0;
  vi.mocked(fetch).mockImplementation((input) => {
    if (input === '/preview/1' && firstAttempts++ === 0) {
      return Promise.resolve(new Response('Unavailable', { status: 503 }));
    }
    return Promise.resolve(new Response('%PDF-1.4', { headers: { 'content-type': 'application/pdf' } }));
  });
  render(<DocumentComparisonDialog documentId={1} otherId={2} onClose={() => {}} />);
  expect(await screen.findByText('Preview unavailable')).toBeInTheDocument();
  expect(await screen.findByTitle('Preview of document #2')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry preview' }));
  expect(await screen.findByTitle('Preview of document #1')).toBeInTheDocument();
  expect(screen.getByTitle('Preview of document #2')).toBeInTheDocument();
});
