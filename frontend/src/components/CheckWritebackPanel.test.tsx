import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import CheckWritebackPanel from './CheckWritebackPanel';
import { api } from '../lib/api';

vi.mock('../lib/api', async (original) => ({
  ...await original<typeof import('../lib/api')>(),
  api: { get: vi.fn(), post: vi.fn() },
}));

const initial = {
  enabled: true,
  transactions: [{
    id: 'trx', payee: 'CHECK # 123', amount_minor: 10000, currency: 'USD',
    date: '2026-10-18', account: 'Checking', account_last_four: '1234',
  }],
  documents: [{ id: 701, title: 'Paid check' }],
  operations: [],
};
const preview = {
  snapshot_token: 'a'.repeat(64), current_payee: 'CHECK # 123', proposed_payee: 'Acme',
  transaction_date: '2026-10-18', amount_minor: 10000, currency: 'USD',
  account: 'Checking', account_last_four: '1234', attachment_count: 0, document_title: 'Paid check',
};

describe('CheckWritebackPanel', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(api.get).mockImplementation(async (path) => path.includes('/preview') ? preview : initial);
  });

  it('requires a separate confirmation before preparing and submitting the selected payee', async () => {
    vi.mocked(api.post).mockImplementation(async (path) => ({
      id: 'operation', state: path.endsWith('/prepare') ? 'preparing' : 'succeeded',
    }));
    render(<CheckWritebackPanel actionId={707} />);
    fireEvent.click(screen.getByText('Update Tyrion transaction from a paid check'));
    fireEvent.change(await screen.findByLabelText('Recorded transaction'), { target: { value: 'trx' } });
    fireEvent.change(screen.getByLabelText('Linked paid check'), { target: { value: '701' } });
    fireEvent.click(screen.getByRole('button', { name: 'Review transaction and check' }));
    expect(await screen.findByDisplayValue('Acme')).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Review payee update' }));
    expect(screen.getByText(/Change the Monarch payee to/)).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Confirm update' }));
    await waitFor(() => expect(api.post).toHaveBeenCalledTimes(2));
    const calls = vi.mocked(api.post).mock.calls;
    expect(calls[0][0]).toMatch(/\/prepare$/);
    expect(calls[1][0]).toMatch(/\/submit$/);
    expect(calls[1][1]).toMatchObject({ kind: 'payee', merchant_name: 'Acme', confirmed: true });
    expect(await screen.findByText('Tyrion confirmed the update.')).toBeInTheDocument();
  });

  it('keeps an unknown operation blocked and labels reconciliation as an assertion', async () => {
    const unknown = {
      ...initial,
      operations: [{
        id: 'existing-id', evidence_id: 'trx', document_id: 701, kind: 'attachment',
        state: 'unknown', reconciliation_outcome: null, reconciliation_basis: null,
      }],
    };
    vi.mocked(api.get).mockResolvedValue(unknown);
    render(<CheckWritebackPanel actionId={707} />);
    fireEvent.click(screen.getByText('Update Tyrion transaction from a paid check'));
    expect(await screen.findByText(/The write may have happened/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Recorded transaction'), { target: { value: 'trx' } });
    fireEvent.change(screen.getByLabelText('Linked paid check'), { target: { value: '701' } });
    expect(screen.getByRole('button', { name: 'Review transaction and check' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Assert not attached' }));
    expect(screen.getByText(/not verified by OWL/)).toBeInTheDocument();
    expect(api.post).not.toHaveBeenCalled();
  });
});
