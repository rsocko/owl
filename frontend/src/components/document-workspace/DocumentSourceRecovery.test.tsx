import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../../lib/api';
import DocumentSourceRecovery from './DocumentSourceRecovery';
import { replacementDocumentId } from '../../lib/documentActions';

vi.mock('../../lib/api', () => ({ endpoints: { documents: { metadata: vi.fn() } } }));

describe('DocumentSourceRecovery', () => {
  const replace = vi.fn();
  const dismiss = vi.fn();
  beforeEach(() => {
    replace.mockReset().mockResolvedValue(undefined);
    dismiss.mockReset().mockResolvedValue(undefined);
    vi.mocked(endpoints.documents.metadata).mockReset().mockResolvedValue({
      id: 99, title: 'Replacement bill', paperless_url: 'https://paperless.test/documents/99/details',
    });
  });
  const show = () => render(<DocumentSourceRecovery action={{ id: 7, title: 'Pay bill' }} documentId={1}
    paperlessUrl="https://paperless.test/documents/1/details" pendingActions={[{ id: 7, title: 'Pay bill' }]}
    disabled={false} onReplace={replace} onDismiss={dismiss} />);

  it('accepts document IDs and connected Paperless URLs, rejecting invalid or unrelated targets', () => {
    expect(replacementDocumentId(' 99 ')).toBe(99);
    expect(replacementDocumentId('https://paperless.test/documents/99/details', 'https://paperless.test')).toBe(99);
    for (const value of ['0', '-1', '1.5', '9007199254740992', 'https://other.test/documents/99/details', 'javascript:alert(1)', 'https://paperless.test/documents/']) {
      expect(() => replacementDocumentId(value, 'https://paperless.test')).toThrow();
    }
  });

  it('validates and shows a replacement before explicitly changing the selected action', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Link replacement' }));
    fireEvent.change(screen.getByLabelText('Paperless URL or document ID'), { target: { value: '99' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check document' }));
    expect(await screen.findByText('Replacement bill')).toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Use as source for this action' }));
    await waitFor(() => expect(replace).toHaveBeenCalledWith(99));
  });

  it('invalidates the checked candidate when input changes', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Link replacement' }));
    fireEvent.change(screen.getByLabelText('Paperless URL or document ID'), { target: { value: '99' } });
    fireEvent.click(screen.getByRole('button', { name: 'Check document' }));
    await screen.findByText('Replacement bill');
    fireEvent.change(screen.getByLabelText('Paperless URL or document ID'), { target: { value: '100' } });
    expect(screen.queryByRole('button', { name: 'Use as source for this action' })).not.toBeInTheDocument();
  });

  it('requires confirmation before discarding actions and reports save failures', async () => {
    dismiss.mockRejectedValue(new Error('Could not save dismissal.'));
    show();
    fireEvent.click(screen.getByRole('button', { name: "Mark all pending actions as won't do" }));
    expect(dismiss).not.toHaveBeenCalled();
    expect(screen.getByText(/Removing a document alone/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: "Confirm won't do" }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save dismissal.');
  });
});
