import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import NamingRuleSuggestion from './NamingRuleSuggestion';
import { namingRules, type NamingDraft, type NamingPreview } from '../../lib/namingRules';

vi.mock('../../lib/namingRules', () => ({ namingRules: { preview: vi.fn() } }));

const draft: NamingDraft = { document_id: 1, correspondent_id: 2, document_type_id: 3, document_date: '2026-01-01', tag_ids: [4] };
const renderSuggestion = (value: NamingDraft, onApply = vi.fn()) => render(
  <MemoryRouter><NamingRuleSuggestion draft={value} title="Original" disabled={false} onApply={onApply} /></MemoryRouter>,
);

beforeEach(() => vi.resetAllMocks());

describe('naming rule suggestion', () => {
  it('only applies a suggestion when explicitly selected', async () => {
    vi.mocked(namingRules.preview).mockResolvedValue({ status: 'suggestion', rule_id: 'r', rule_name: 'Statements', title: 'January statement' });
    const onApply = vi.fn();
    renderSuggestion(draft, onApply);
    const button = await screen.findByRole('button', { name: 'Use suggested title' });
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(button);
    expect(onApply).toHaveBeenCalledWith('January statement', draft);
  });

  it('requires a choice for an ambiguous tag before updating the title draft', async () => {
    vi.mocked(namingRules.preview).mockResolvedValue({
      status: 'missing', rule_name: 'Statements', missing_fields: ['tag_person'],
      title_resolution: { template: '{tag_person} - {document_date}', values: { document_date: '2026-01-01' }, choices: { tag_person: ['Avery', 'Quinn'] } },
    });
    const onApply = vi.fn();
    renderSuggestion(draft, onApply);
    const choice = await screen.findByLabelText('Choose tag person');
    expect(screen.getByRole('button', { name: 'Use suggested title' })).toBeDisabled();
    fireEvent.change(choice, { target: { value: 'Quinn' } });
    expect(screen.getByText('Quinn - 2026-01-01')).toBeVisible();
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use suggested title' }));
    expect(onApply).toHaveBeenCalledWith('Quinn - 2026-01-01', draft);
  });

  it('discards a late response when draft metadata changes', async () => {
    let resolveOld!: (value: NamingPreview) => void;
    vi.mocked(namingRules.preview)
      .mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
      .mockResolvedValueOnce({ status: 'missing', rule_name: 'Statements', missing_fields: ['tag_person'] });
    const view = renderSuggestion(draft);
    await waitFor(() => expect(namingRules.preview).toHaveBeenCalledTimes(1));
    view.rerender(<MemoryRouter><NamingRuleSuggestion draft={{ ...draft, tag_ids: [] }} title="Original" disabled={false} onApply={vi.fn()} /></MemoryRouter>);
    resolveOld({ status: 'suggestion', rule_id: 'r', rule_name: 'Statements', title: 'Stale suggestion' });
    expect(await screen.findByText(/title suggestion needs tag_person/)).toBeInTheDocument();
    expect(screen.queryByText('Stale suggestion')).not.toBeInTheDocument();
  });

  it('shows conflicts and series handoffs instead of suggesting a broader rule', async () => {
    vi.mocked(namingRules.preview).mockResolvedValue({ status: 'conflict', reason: 'Equal priority', rule_names: ['One', 'Two'] });
    const view = renderSuggestion(draft);
    expect(await screen.findByText(/Title rule conflict/)).toHaveTextContent('One, Two');
    vi.mocked(namingRules.preview).mockResolvedValue({ status: 'series', series_id: 'series-1', series_name: 'Checking', reason: 'Series wins' });
    view.rerender(<MemoryRouter><NamingRuleSuggestion draft={{ ...draft, document_id: 2 }} title="Original" disabled={false} onApply={vi.fn()} /></MemoryRouter>);
    expect(await screen.findByRole('link', { name: 'Review titles in Checking' })).toHaveAttribute('href', '/coverage/series/series-1');
  });
});
