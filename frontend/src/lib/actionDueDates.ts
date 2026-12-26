export type ActionDueFilter = 'overdue' | 'today' | 'next7days' | 'later' | 'no_date';

function localDateKey(date: Date): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export function matchesActionDueFilter(
  dueDate: string | null | undefined,
  filter: ActionDueFilter,
  now: Date,
): boolean {
  if (!dueDate) return filter === 'no_date';
  const due = dueDate.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return false;
  const parsed = new Date(`${due}T00:00:00`);
  if (Number.isNaN(parsed.getTime()) || localDateKey(parsed) !== due) return false;

  const today = localDateKey(now);
  const end = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 7);
  const endDate = localDateKey(end);

  switch (filter) {
    case 'overdue': return due < today;
    case 'today': return due === today;
    case 'next7days': return due >= today && due <= endDate;
    case 'later': return due > endDate;
    case 'no_date': return false;
  }
}
