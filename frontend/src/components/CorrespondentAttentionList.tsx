import { useState, type ReactNode } from 'react';
import { Button } from './ui';

const PAGE_SIZE = 5;

export interface AttentionItem {
  id: string;
  type: string;
  urgent?: boolean;
  dueDate?: string | null;
  content: ReactNode;
}

export default function CorrespondentAttentionList({ items }: { items: AttentionItem[] }) {
  const [sort, setSort] = useState('priority');
  const [page, setPage] = useState(0);
  const lastPage = Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, lastPage);
  const start = currentPage * PAGE_SIZE;
  const visible = [...items].sort((a, b) => {
    const priority = Number(Boolean(b.urgent)) - Number(Boolean(a.urgent));
    if (priority) return priority;
    if (sort === 'type') return a.type.localeCompare(b.type);
    if (sort === 'due') {
      if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      return Number(Boolean(b.dueDate)) - Number(Boolean(a.dueDate));
    }
    return 0;
  }).slice(start, start + PAGE_SIZE);

  if (!items.length) return null;
  return <>
    <div className="correspondent-attention-controls">
      <label>Sort attention
        <select value={sort} onChange={(event) => { setSort(event.target.value); setPage(0); }}>
          <option value="priority">Priority</option>
          <option value="due">Due date within group</option>
          <option value="type">Type within group</option>
        </select>
      </label>
      {lastPage > 0 ? <nav aria-label="Attention pages">
        <span role="status">{start + 1}–{Math.min(start + PAGE_SIZE, items.length)} of {items.length}</span>
        <Button size="sm" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</Button>
        <Button size="sm" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>Next</Button>
      </nav> : null}
    </div>
    {[{ label: 'Due or missing', urgent: true }, { label: 'Review', urgent: false }].map(({ label, urgent }) => {
      const group = visible.filter((item) => Boolean(item.urgent) === urgent);
      return group.length ? <section key={label} aria-label={label}><h3>{label}</h3>
        {group.map((item) => <div key={item.id}>{item.content}</div>)}
      </section> : null;
    })}
  </>;
}
