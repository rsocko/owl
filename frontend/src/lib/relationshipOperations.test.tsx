import { act, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import RelationshipOperationNotices from '../components/RelationshipOperationNotices';
import { checkRelationshipOperation, relationshipOperations, retryRelationshipOperation, trackRelationshipOperation } from './relationshipOperations';

const { list, retry } = vi.hoisted(() => ({ list: vi.fn(), retry: vi.fn() }));
vi.mock('./api', () => ({ endpoints: { relationships: { list, retryProjection: retry } } }));
const context = { documentId: 101, documentTitle: 'Old invoice', otherId: 202, otherTitle: 'Receipt', verb: 'Link' as const, relationshipType: 'supports' };

afterEach(() => {
  for (const operation of relationshipOperations.snapshot()) relationshipOperations.dismiss(operation.id);
  vi.clearAllMocks();
});

describe('app-owned relationship saves', () => {
  it('keeps requests and notices alive across document unmount, and warns only until acknowledgement', async () => {
    let finish!: (value: { relationship: { id: string }; projection: { synced: boolean } }) => void;
    const request = vi.fn(() => new Promise<{ relationship: { id: string }; projection: { synced: boolean } }>((resolve) => { finish = resolve; }));
    const pending = trackRelationshipOperation(context, request);
    const first = render(<RelationshipOperationNotices />);
    expect(screen.getByText(/Switching documents will not cancel/)).toBeInTheDocument();
    const warning = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(warning);
    expect(warning.defaultPrevented).toBe(true);
    first.unmount();
    render(<RelationshipOperationNotices />);
    expect(screen.getByText(/Old invoice \(#101\)/)).toBeInTheDocument();
    await act(async () => { finish({ relationship: { id: 'r1' }, projection: { synced: true } }); await pending; });
    expect(screen.getByText('Link saved.')).toBeInTheDocument();
    const safe = new Event('beforeunload', { cancelable: true });
    window.dispatchEvent(safe);
    expect(safe.defaultPrevented).toBe(false);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it('retains uncertain saves, checks authoritative OWL state and never replays the creation request', async () => {
    const create = vi.fn().mockRejectedValue(new TypeError('Connection lost'));
    await expect(trackRelationshipOperation(context, create)).rejects.toThrow('Connection lost');
    const operation = relationshipOperations.snapshot().at(-1)!;
    expect(operation.state).toBe('unknown');
    list.mockResolvedValue({ relationships: [{ id: 'r1', source_document_id: 202, target_document_id: 101,
      relationship_type: 'supports', paperless_projection_enabled: true, paperless_synced: true }] });
    await checkRelationshipOperation(operation.id);
    expect(relationshipOperations.snapshot().at(-1)).toMatchObject({ state: 'saved', relationshipId: 'r1' });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('preserves the OWL link after projection failure and retries only its projection', async () => {
    await trackRelationshipOperation(context, async () => ({ relationship: { id: 'r1' }, projection: { synced: false, error: 'Offline' } }));
    const operation = relationshipOperations.snapshot().at(-1)!;
    expect(operation).toMatchObject({ state: 'sync_failed', relationshipId: 'r1' });
    retry.mockResolvedValue({ relationship: { id: 'r1' }, projection: { synced: true } });
    await retryRelationshipOperation(operation.id);
    expect(retry).toHaveBeenCalledWith('r1');
    expect(relationshipOperations.snapshot().at(-1)?.state).toBe('saved');
  });

  it('reports explicit server rejection without claiming an uncertain successful save', async () => {
    const reason = Object.assign(new Error('Unsupported relationship'), { status: 400 });
    await expect(trackRelationshipOperation(context, async () => { throw reason; })).rejects.toThrow();
    expect(relationshipOperations.snapshot().at(-1)).toMatchObject({ state: 'failed', message: 'Save rejected: Unsupported relationship' });
  });

  it('auto-dismisses successful notices but keeps errors visible until dismissed', async () => {
    vi.useFakeTimers();
    try {
      await trackRelationshipOperation(context, async () => ({ relationship: { id: 'r1' } }));
      render(<RelationshipOperationNotices />);
      expect(screen.getByText('Link saved.')).toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(3_000); });
      expect(screen.queryByText('Link saved.')).not.toBeInTheDocument();

      const reason = Object.assign(new Error('Unsupported relationship'), { status: 400 });
      await expect(trackRelationshipOperation(context, async () => { throw reason; })).rejects.toThrow();
      expect(screen.getByText('Save rejected: Unsupported relationship')).toBeInTheDocument();
      await act(async () => { vi.advanceTimersByTime(30_000); });
      expect(screen.getByText('Save rejected: Unsupported relationship')).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not treat a malformed acknowledgement as a saved link, and requires explicit acknowledgement to dismiss uncertainty', async () => {
    await expect(trackRelationshipOperation(context, async () => ({}))).rejects.toThrow('OWL did not acknowledge');
    const operation = relationshipOperations.snapshot().at(-1)!;
    expect(operation.state).toBe('unknown');
    relationshipOperations.dismiss(operation.id);
    expect(relationshipOperations.snapshot().some((item) => item.id === operation.id)).toBe(true);
    relationshipOperations.dismiss(operation.id, true);
    expect(relationshipOperations.snapshot().some((item) => item.id === operation.id)).toBe(false);
  });
});
