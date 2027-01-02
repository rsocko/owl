import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import SideBySideViewerModal from './SideBySideViewerModal';

vi.mock('./document-workspace/DocumentPreviewPane', () => ({ default: () => null }));
vi.mock('./document-workspace/QuickTriageDialog', () => ({
  default: ({ documentId, onClose }: { documentId: number; onClose: () => void }) =>
    <button onClick={onClose}>Return from triage {documentId}</button>,
}));

it('opens the chosen pane without losing the comparison', () => {
  const close = vi.fn();
  render(<SideBySideViewerModal left={{ documentId: 1, title: 'Invoice' }}
    right={{ documentId: 2, title: 'Receipt' }} onClose={close} />);
  fireEvent.click(screen.getByRole('button', { name: 'Quick triage Receipt' }));
  fireEvent.keyDown(document, { key: 'Escape' });
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Return from triage 2' }));
  expect(screen.getByRole('button', { name: 'Quick triage Invoice' })).toBeInTheDocument();
});
