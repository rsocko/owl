import { useRef } from 'react';

type SelectionModifier = { shiftKey: boolean };

export function useDocumentRangeSelection<T>() {
  const anchor = useRef<T | null>(null);

  return (id: T, checked: boolean, event: SelectionModifier, visibleIds: readonly T[], selected: ReadonlySet<T>) => {
    const start = anchor.current === null ? -1 : visibleIds.indexOf(anchor.current);
    const end = visibleIds.indexOf(id);
    const ids = event.shiftKey && start >= 0 && end >= 0
      ? visibleIds.slice(Math.min(start, end), Math.max(start, end) + 1)
      : [id];
    if (!event.shiftKey || start < 0 || end < 0) anchor.current = id;
    const next = new Set(selected);
    ids.forEach((value) => { if (checked) next.add(value); else next.delete(value); });
    return next;
  };
}
