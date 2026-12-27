import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { namingRules, type NamingRule } from '../lib/namingRules';
import NamingRuleTitleReview from './NamingRuleTitleReview';

vi.mock('../lib/namingRules', () => ({ namingRules: { review: vi.fn(), applyReview: vi.fn(), reopenException: vi.fn() } }));
vi.mock('./DocumentViewerModal', () => ({ default: ({ documentId }: { documentId: number }) => <div>Preview {documentId}</div> }));

const rule: NamingRule = {
  id: 'r', name: 'Statements', created_at: 'created', updated_at: 'updated',
  correspondent_id: 1, document_type_id: null,
  convention: { template: '{document_date}', date_basis: 'document_date', example: '2026-01-01', tag_bindings: [] },
};
const review = {
  rule, next_cursor: 'next', total: 101, writes_enabled: true,
  findings: [
    { document_id: 1, current_title: 'Old name', status: 'ready' as const, proposed_title: 'New name', preview_id: 'signed' },
    { document_id: 2, current_title: 'Missing date', status: 'missing' as const, reason: 'document_date' },
  ],
};

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(namingRules.review).mockResolvedValue(review);
});

it('preserves disabled draft edits and applies only selected titles', async () => {
  vi.mocked(namingRules.applyReview).mockResolvedValue({ results: [{ document_id: 1, status: 'failed', message: 'Changed; refresh.' }] });
  render(<NamingRuleTitleReview rule={rule} onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: /Edit proposed title for document 1/ }));
  fireEvent.change(screen.getByLabelText('Proposed title for document 1'), { target: { value: 'Custom name' } });
  fireEvent.blur(screen.getByLabelText('Proposed title for document 1'));
  fireEvent.click(screen.getByLabelText('Select document 1'));
  expect(screen.getByRole('button', { name: /Edit proposed title for document 1: Custom name/ })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Next page' })).toBeDisabled();
  fireEvent.click(screen.getByLabelText('Select document 1'));
  fireEvent.click(screen.getByRole('button', { name: 'Old name' }));
  expect(screen.getByText('Preview 1')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected' }));
  await waitFor(() => expect(namingRules.applyReview).toHaveBeenCalledWith(rule, [{ document_id: 1, preview_id: 'signed', title: 'Custom name' }]));
  expect(await screen.findByText(/Document #1: Changed; refresh/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: /Edit proposed title for document 1: Custom name/ })).toBeEnabled();
});

it('pages through the scoped results and reopens accepted variations', async () => {
  vi.mocked(namingRules.review).mockResolvedValueOnce(review).mockResolvedValueOnce({
    ...review, next_cursor: null,
    findings: [{ document_id: 3, current_title: 'Kept name', proposed_title: 'Pattern', preview_id: 'accepted', status: 'accepted' }],
  });

  vi.mocked(namingRules.reopenException).mockResolvedValue(undefined);
  render(<NamingRuleTitleReview rule={rule} onClose={vi.fn()} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Next page' }));
  fireEvent.click(await screen.findByRole('button', { name: 'Reopen' }));
  await waitFor(() => expect(namingRules.reopenException).toHaveBeenCalledWith('r', 3));
  expect(namingRules.review).toHaveBeenCalledWith('r', 'next');
});

it('requires explicit selection for a one-time manual pattern', async () => {
  const manual = { ...rule, mode: 'manual' as const };
  vi.mocked(namingRules.review).mockResolvedValue({ ...review, rule: manual });
  vi.mocked(namingRules.applyReview).mockResolvedValue({ results: [{ document_id: 1, status: 'succeeded', message: 'Applied' }] });
  render(<NamingRuleTitleReview rule={manual} onClose={vi.fn()} />);
  const checkbox = await screen.findByLabelText('Select document 1');
  expect(checkbox).not.toBeChecked();
  expect(screen.getByRole('button', { name: 'Apply 0 selected' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Next page' })).toBeEnabled();
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: 'Apply 1 selected' }));
  await waitFor(() => expect(namingRules.applyReview).toHaveBeenCalledWith(manual, [{ document_id: 1, preview_id: 'signed', title: 'New name' }]));
});
