import { TOAST_DURATION } from './toast';

export type OperationState = 'running' | 'success' | 'attention';

export interface OperationNotice {
  id: string;
  title: string;
  message: string;
  state: OperationState;
  detailsPath: string;
  progress?: { current: number; total: number };
}

let notices: OperationNotice[] = [];
let nextId = 0;
const listeners = new Set<() => void>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();

function publish() {
  listeners.forEach((listener) => listener());
}

export const operations = {
  subscribe(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  },
  snapshot: () => notices,
  get: (id: string) => notices.find((notice) => notice.id === id),
  start(notice: Omit<OperationNotice, 'id'>, id = `operation-${++nextId}`) {
    this.set({ ...notice, id });
    return id;
  },
  set(notice: OperationNotice) {
    const timer = timers.get(notice.id);
    if (timer) clearTimeout(timer);
    timers.delete(notice.id);
    notices = notices.some((item) => item.id === notice.id)
      ? notices.map((item) => item.id === notice.id ? notice : item)
      : [...notices, notice];
    if (notice.state === 'success') {
      timers.set(notice.id, setTimeout(() => this.dismiss(notice.id), TOAST_DURATION.success));
    }
    publish();
  },
  update(id: string, changes: Partial<Omit<OperationNotice, 'id'>>) {
    const notice = this.get(id);
    if (notice) this.set({ ...notice, ...changes });
  },
  dismiss(id: string) {
    const timer = timers.get(id);
    if (timer) clearTimeout(timer);
    timers.delete(id);
    notices = notices.filter((item) => item.id !== id);
    publish();
  },
};
