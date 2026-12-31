import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import SeriesTitleSuggestion from './SeriesTitleSuggestion';

const { preview } = vi.hoisted(() => ({ preview: vi.fn() }));
vi.mock('../../lib/api', () => ({ endpoints: { documentSources: { previewTitleReview: preview } } }));

const finding = (documentId: number, title: string) => ({
  operation: { document_id: documentId }, proposed: { title }, violations: ['title_mismatch'],
  unresolved_violations: [], missing_title_fields: [],
});

describe('series title suggestion', () => {
  beforeEach(() => preview.mockReset());

  it('shows errors and retries without changing the title', async () => {
    preview.mockRejectedValueOnce(new Error('Paperless unavailable'))
      .mockResolvedValueOnce({ findings: [finding(1, 'Suggested title')] });
    render(<SeriesTitleSuggestion documentId={1} seriesId="s1" refreshKey={0} />);
    expect(await screen.findByRole('alert')).toHaveTextContent('Paperless unavailable');
    fireEvent.click(screen.getByRole('button', { name: 'Retry title suggestion' }));
    expect(await screen.findByText('Suggested title')).toBeInTheDocument();
  });

  it('ignores a late response for a previous document', async () => {
    let finish!: (value: unknown) => void;
    preview.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce({ findings: [finding(2, 'Second title')] });
    const { rerender } = render(<SeriesTitleSuggestion documentId={1} seriesId="s1" refreshKey={0} />);
    rerender(<SeriesTitleSuggestion documentId={2} seriesId="s1" refreshKey={0} />);
    expect(await screen.findByText('Second title')).toBeInTheDocument();
    finish({ findings: [finding(1, 'First title')] });
    await waitFor(() => expect(screen.queryByText('First title')).not.toBeInTheDocument());
    expect(screen.getByText('Second title')).toBeInTheDocument();
  });

  it('shows an ambiguous series title without applying it', async () => {
    preview.mockResolvedValue({ findings: [{
      ...finding(1, 'Original'), violations: ['title_missing_fields'], unresolved_violations: ['title_missing_fields'],
      missing_title_fields: ['subject'],
      title_resolution: { template: '{subject}', values: {}, choices: { subject: ['Avery', 'Quinn'] } },
    }] });
    render(<SeriesTitleSuggestion documentId={1} seriesId="s1" refreshKey={0} />);
    fireEvent.change(await screen.findByLabelText('Choose subject'), { target: { value: 'Avery' } });
    expect(screen.getByText('Avery', { selector: 'strong' })).toBeVisible();
    expect(screen.getByText('Review the title in the series before applying it.')).toBeVisible();
  });
});
