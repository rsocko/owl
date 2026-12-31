import { useSyncExternalStore } from 'react';
import { endpoints } from './api';
import { operations } from './operations';

/** Import dismissals and syncs live outside pages so they finish (and report) after navigation. */
export interface ImportOperation {
  state: 'saving' | 'saved' | 'failed';
  message: string;
  seq: number;
}

interface Snapshot {
  items: Record<string, ImportOperation>;
  syncing: boolean;
  syncError: string;
  /** Changes whenever a request settles, so mounted views know to reload. */
  revision: number;
}

const empty: Snapshot = { items: {}, syncing: false, syncError: '', revision: 0 };
let snapshot = empty;
let seq = 0;
let syncRequest: Promise<void> | null = null;
const listeners = new Set<() => void>();

function update(changes: Partial<Snapshot>) {
  snapshot = { ...snapshot, ...changes };
  listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function mark(ids: string[], state: ImportOperation['state'], message = '') {
  const items = { ...snapshot.items };
  ids.forEach((id) => { items[id] = { state, message, seq: ++seq }; });
  return items;
}

function detail(error: unknown) {
  return error instanceof Error ? error.message : 'Please try again.';
}

const noticeId = (id: string) => `import-dismiss-${id}`;

/**
 * Forget outcomes that settled before the request numbered `upTo` started, since its
 * response supersedes them. Failures are only forgotten after a Paperless sync.
 */
function prune(upTo: number, includeFailed = false) {
  const stale = Object.entries(snapshot.items).filter(([, operation]) => operation.seq <= upTo
    && (operation.state === 'saved' || (includeFailed && operation.state === 'failed')));
  if (!stale.length) return;
  const items = { ...snapshot.items };
  stale.forEach(([id, operation]) => {
    delete items[id];
    if (operation.state === 'failed') operations.dismiss(noticeId(id));
  });
  update({ items });
}

export const isDismissed = (operation: ImportOperation | undefined) =>
  operation !== undefined && operation.state !== 'failed';

export const importOperations = {
  subscribe,
  snapshot: () => snapshot,
  sequence: () => seq,
  prune: (upTo: number) => prune(upTo),
  fail(id: string, message: string) {
    update({ items: mark([id], 'failed', message) });
  },
  async dismiss(id: string, name: string) {
    if (snapshot.items[id]) return;
    update({ items: mark([id], 'saving') });
    const notice = { title: name, detailsPath: `/imports/${encodeURIComponent(id)}` };
    operations.start({ ...notice, state: 'running', message: 'Dismissing in Paperless…' }, noticeId(id));
    try {
      await endpoints.imports.dismiss(id);
      operations.set({ ...notice, id: noticeId(id), state: 'success', message: 'Import dismissed.' });
      update({ items: mark([id], 'saved'), revision: snapshot.revision + 1 });
    } catch (reason) {
      const message = `Dismissal could not be confirmed: ${detail(reason)}. Sync Paperless or refresh the item's status before trying again.`;
      operations.set({ ...notice, id: noticeId(id), state: 'attention', message });
      update({ items: mark([id], 'failed', message), revision: snapshot.revision + 1 });
    }
  },
  async dismissRoutine(ids: string[]) {
    const pending = ids.filter((id) => !snapshot.items[id]);
    if (!pending.length) return;
    update({ items: mark(pending, 'saving') });
    const notice = { title: 'Routine duplicates', detailsPath: '/needs-review?type=paperless_import' };
    const id = operations.start({ ...notice, state: 'running', message: `Dismissing ${pending.length} imports…` });
    try {
      const result = await endpoints.triage.bulk({ action: 'dismiss', item_ids: pending, payload: { routine_only: true } }) as { affected: number; errors?: Array<{ id: string }> };
      const failed = (result.errors ?? []).map((error) => error.id);
      update({ items: mark(pending.filter((item) => !failed.includes(item)), 'saved') });
      update({ items: mark(failed, 'failed', 'Dismissal failed. Sync Paperless or refresh the item\'s status, then review it individually.') });
      operations.set(failed.length
        ? { ...notice, id, state: 'attention', message: `Dismissed ${result.affected} imports; ${failed.length} could not be dismissed. Refresh Paperless and review them individually.` }
        : { ...notice, id, state: 'success', message: `Dismissed ${result.affected} imports.` });
    } catch (reason) {
      const message = `Bulk dismissal could not be confirmed: ${detail(reason)}`;
      operations.set({ ...notice, id, state: 'attention', message });
      update({ items: mark(pending, 'failed', `${message}. Sync Paperless before trying again.`) });
    }
    update({ revision: snapshot.revision + 1 });
  },
  sync(): Promise<void> {
    if (syncRequest) return syncRequest;
    const started = seq;
    const notice = { title: 'Paperless sync', detailsPath: '/imports' };
    update({ syncing: true });
    operations.start({ ...notice, state: 'running', message: 'Checking Paperless tasks…' }, 'import-sync');
    syncRequest = endpoints.imports.sync().then(() => {
      prune(started, true);
      update({ syncError: '' });
      operations.set({ ...notice, id: 'import-sync', state: 'success', message: 'Paperless status is up to date.' });
    }).catch((reason: unknown) => {
      const message = `Paperless could not be synchronized: ${detail(reason)}`;
      update({ syncError: message });
      operations.set({ ...notice, id: 'import-sync', state: 'attention', message });
      throw reason;
    }).finally(() => {
      syncRequest = null;
      update({ syncing: false, revision: snapshot.revision + 1 });
    });
    return syncRequest;
  },
  /** For tests. */
  reset() {
    syncRequest = null;
    operations.snapshot().forEach((notice) => operations.dismiss(notice.id));
    update(empty);
  },
};

export function useImportOperations() {
  return useSyncExternalStore(subscribe, importOperations.snapshot);
}
