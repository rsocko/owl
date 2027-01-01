import { fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import QuickTriageDialog from './QuickTriageDialog';

vi.mock('../../pages/BrowseDocumentDetail', () => ({
  BrowseDocument: ({ documentId, onDirtyChange }: {
    documentId: number;
    onDirtyChange: (dirty: boolean) => void;
  }) => <div>
    <span>Document {documentId}</span>
    <button onClick={() => onDirtyChange(true)}>Edit</button>
    <button onClick={() => onDirtyChange(false)}>Save</button>
  </div>,
}));

it('preserves the source and blocks return and Escape until changes are saved', async () => {
  function Source() {
    const [open, setOpen] = useState(false);
    return <><button onClick={() => setOpen(true)}>Open document</button>
      <input aria-label="Source draft" defaultValue="Keep this" />
      {open && <QuickTriageDialog documentId={42} onClose={() => setOpen(false)} />}
    </>;
  }
  render(<Source />);
  const opener = screen.getByRole('button', { name: 'Open document' });
  opener.focus();
  fireEvent.click(opener);
  expect(await screen.findByText('Document 42')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(screen.getByRole('button', { name: 'Return to document' })).toBeDisabled();
  fireEvent(screen.getByRole('dialog', { name: 'Quick triage' }), new Event('cancel', { cancelable: true }));
  expect(screen.getByText('Document 42')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Save' }));
  fireEvent.click(screen.getByRole('button', { name: 'Return to document' }));
  expect(screen.queryByRole('dialog', { name: 'Quick triage' })).not.toBeInTheDocument();
  expect(screen.getByRole('textbox', { name: 'Source draft' })).toHaveValue('Keep this');
  expect(opener).toHaveFocus();
});
