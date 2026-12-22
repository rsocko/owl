import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import DocumentWorkspaceDocumentView from './DocumentWorkspaceDocumentView';

const { get, relationships } = vi.hoisted(() => ({ get: vi.fn(), relationships: vi.fn() }));
vi.mock('../../lib/api', () => ({ api: { get }, endpoints: { intake: { documentRelationships: relationships } } }));

const tabs = [
  { key: 'actions', label: 'Actions' },
  { key: 'related', label: 'Related' },
  { key: 'notes', label: 'Notes' },
];

beforeEach(() => {
  get.mockReset().mockResolvedValue({ events: [{ kind: 'note' }, { kind: 'action' }] });
  relationships.mockReset().mockResolvedValue({ relationships: [
    { source_document_id: 1, target_document_id: 2 },
    { source_document_id: 3, target_document_id: 1 },
  ] });
});

it('shows total actions, linked relationships, and notes, with action status', async () => {
  const { rerender } = render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts relatedEvidence={[{ document_id: 2 }, { document_id: 4 }]}
    countActions={[{ id: 1, status: 'pending' }, { id: 2, status: 'completed' }]} />);
  const actionTab = screen.getByRole('tab', { name: 'Actions, 2 actions, 1 open' });
  expect(actionTab.querySelector('.is-open')).toHaveTextContent('2');
  expect(await screen.findByRole('tab', { name: 'Related, 3 linked documents' })).toBeInTheDocument();
  expect(await screen.findByRole('tab', { name: 'Notes, 1 note' })).toBeInTheDocument();

  rerender(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts countActions={[{ id: 1, status: 'completed' }]} />);
  expect(screen.getByRole('tab', { name: 'Actions, 1 action, 0 open' }).querySelector('.is-resolved')).toHaveTextContent('1');
});

it('refreshes counts after changes and does not show stale counts when switching documents', async () => {
  const { rerender } = render(<DocumentWorkspaceDocumentView document={{ id: 1, title: 'Bill' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts countActions={[]} />);
  await screen.findByRole('tab', { name: 'Related, 2 linked documents' });
  relationships.mockResolvedValue({ relationships: [{ source_document_id: 1, target_document_id: 2 }] });
  get.mockResolvedValue({ events: [{ kind: 'note' }, { kind: 'note' }] });
  fireEvent(window, new CustomEvent('owl-relationship-changed', { detail: { pair: [1, 2] } }));
  fireEvent(window, new CustomEvent('owl-document-notes-changed', { detail: { documentId: 1 } }));
  await screen.findByRole('tab', { name: 'Related, 1 linked document' });
  await screen.findByRole('tab', { name: 'Notes, 2 notes' });

  relationships.mockRejectedValue(new Error('offline'));
  get.mockRejectedValue(new Error('offline'));
  rerender(<DocumentWorkspaceDocumentView document={{ id: 2, title: 'Other' }} activeTab="actions"
    tabs={tabs} onTabChange={() => {}} showCounts countActions={[]} />);
  expect(screen.queryByRole('tab', { name: 'Related, 1 linked document' })).not.toBeInTheDocument();
  await waitFor(() => expect(screen.getByRole('tab', { name: 'Related, count unavailable' })).toHaveTextContent('!'));
  expect(await screen.findByRole('tab', { name: 'Notes, count unavailable' })).toHaveTextContent('!');
});
