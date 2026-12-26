import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CorrespondentPayeeSuggestions from './CorrespondentPayeeSuggestions';

const mocks = vi.hoisted(() => ({ load: vi.fn(), confirm: vi.fn(), dismiss: vi.fn(), restore: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: { documentSources: { payeeSuggestions: mocks.load, confirmPayeeSuggestion: mocks.confirm, dismissPayeeSuggestion: mocks.dismiss, restorePayeeSuggestion: mocks.restore } } }));

const candidate = {
  id: 'payee', display_hint: 'Harbor Bank', classification: 'regular', basis: 'name_only',
  source_as_of: '2026-01-01T00:00:00Z', reviewed_at: null, document_decision: 'unknown',
};

beforeEach(() => {
  mocks.load.mockReset().mockResolvedValue({ suggestions: [candidate], limited: false, dismissed: [], source_updated_at: 'revision' });
  mocks.confirm.mockReset().mockResolvedValue({});
  mocks.dismiss.mockReset().mockResolvedValue(undefined);
  mocks.restore.mockReset().mockResolvedValue({});
});

describe('Payee suggestions', () => {
  it('requires access and an explicit decision before confirming a name-only match', async () => {
    const onCountChange = vi.fn();
    render(<CorrespondentPayeeSuggestions correspondentId={7} onCountChange={onCountChange} />);
    fireEvent.click(screen.getByText('Review Tyrion payee suggestions'));
    expect(mocks.load).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText('Mission Control API token'), { target: { value: 'local-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load payee suggestions' }));
    expect(await screen.findByText(/Low confidence: name similarity only/)).toBeInTheDocument();
    const confirm = screen.getByRole('button', { name: 'Confirm payee link' });
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Documents expected for Harbor Bank'), { target: { value: 'documents_expected' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.confirm).toHaveBeenCalledWith(7, 'payee', 'local-token', {
      source_as_of: candidate.source_as_of, reviewed_at: null, source_updated_at: 'revision', basis: 'name_only', document_decision: 'documents_expected',
    }));
    expect(await screen.findByText(/Payee linked/)).toBeInTheDocument();
    expect(onCountChange).toHaveBeenCalledWith(1);
  });

  it('clears access and hides stale suggestions after a failed confirmation', async () => {
    mocks.confirm.mockRejectedValue(new Error('Changed'));
    render(<CorrespondentPayeeSuggestions correspondentId={7} onCountChange={vi.fn()} />);
    fireEvent.click(screen.getByText('Review Tyrion payee suggestions'));
    fireEvent.change(screen.getByLabelText('Mission Control API token'), { target: { value: 'local-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load payee suggestions' }));
    fireEvent.change(await screen.findByLabelText('Documents expected for Harbor Bank'), { target: { value: 'no_documents_expected' } });
    fireEvent.click(screen.getByRole('button', { name: 'Confirm payee link' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Reload suggestions');
    expect(screen.queryByRole('button', { name: 'Confirm payee link' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Clear access' }));
    expect(screen.getByLabelText('Mission Control API token')).toHaveValue('');
  });

  it('lets users dismiss and restore a false suggestion', async () => {
    const dismissed = { candidate_id: candidate.id, basis: candidate.basis, display_hint: candidate.display_hint };
    mocks.load.mockResolvedValueOnce({ suggestions: [candidate], limited: false, dismissed: [], source_updated_at: 'revision' })
      .mockResolvedValueOnce({ suggestions: [], limited: false, dismissed: [dismissed], source_updated_at: 'revision' })
      .mockResolvedValueOnce({ suggestions: [candidate], limited: false, dismissed: [], source_updated_at: 'revision' });
    render(<CorrespondentPayeeSuggestions correspondentId={7} onCountChange={vi.fn()} />);
    fireEvent.click(screen.getByText('Review Tyrion payee suggestions'));
    fireEvent.change(screen.getByLabelText('Mission Control API token'), { target: { value: 'local-token' } });
    fireEvent.click(screen.getByRole('button', { name: 'Load payee suggestions' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Not a match' }));
    fireEvent.click(await screen.findByText('Dismissed suggestions (1)'));
    fireEvent.click(screen.getByRole('button', { name: 'Restore suggestion' }));
    expect(await screen.findByRole('button', { name: 'Not a match' })).toBeInTheDocument();
    expect(mocks.dismiss).toHaveBeenCalledWith(7, 'payee', 'local-token', 'name_only');
    expect(mocks.restore).toHaveBeenCalledWith(7, 'payee', 'local-token', 'name_only');
  });
});
