import { useEffect, useRef, useState, type ReactNode } from 'react';
import { CalendarDays, FileText, Link2, ListTodo, ReceiptText } from 'lucide-react';
import { Button } from './ui';

const PAGE_SIZE = 5;

export interface AttentionItem {
  id: string;
  type: string;
  urgent?: boolean;
  dueDate?: string | null;
  tone?: 'missing' | 'due';
  preview?: ReactNode;
  content: ReactNode;
}

function AttentionIcon({ type }: { type: string }) {
  const Icon = type === 'Coverage' || type === 'Schedule' ? CalendarDays
    : type === 'Receipt' || type === 'Payment' ? ReceiptText
      : type === 'Relationship' ? Link2
        : type === 'Series suggestion' ? FileText : ListTodo;
  return <span className="desk-todo-icon"><Icon size={21} aria-hidden="true" /></span>;
}

export default function CorrespondentAttentionList({ items, focus }: {
  items: AttentionItem[];
  /** Jump to and highlight one entry; a new nonce repeats the jump. */
  focus?: { id: string; nonce: number } | null;
}) {
  const [sort, setSort] = useState('priority');
  const [page, setPage] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const handled = useRef(0);
  const lastPage = Math.max(0, Math.ceil(items.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, lastPage);
  const start = currentPage * PAGE_SIZE;
  const sorted = [...items].sort((a, b) => {
    const priority = Number(Boolean(b.urgent)) - Number(Boolean(a.urgent));
    if (priority) return priority;
    if (sort === 'type') return a.type.localeCompare(b.type);
    if (sort === 'due') {
      if (a.dueDate && b.dueDate) return a.dueDate.localeCompare(b.dueDate);
      return Number(Boolean(b.dueDate)) - Number(Boolean(a.dueDate));
    }
    return 0;
  });
  const visible = sorted.slice(start, start + PAGE_SIZE);
  const focusIndex = focus ? sorted.findIndex((item) => item.id === focus.id) : -1;

  useEffect(() => {
    if (!focus || focusIndex < 0 || handled.current === focus.nonce) return;
    const targetPage = Math.floor(focusIndex / PAGE_SIZE);
    if (targetPage !== currentPage) {
      setPage(targetPage);
      return;
    }
    handled.current = focus.nonce;
    const target = list.current?.querySelector<HTMLElement>('[data-focused="true"]');
    target?.scrollIntoView?.({ block: 'center' });
    target?.focus({ preventScroll: true });
  }, [currentPage, focus, focusIndex]);

  if (!items.length) return null;
  return <div ref={list}>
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
        <div className="desk-todo-grid">
          {group.map((item) => <article key={item.id} tabIndex={-1} data-focused={focus?.id === item.id} className={`desk-todo-item${item.tone ? ` ${item.tone}` : ''}`}>
            <div className="desk-todo-visual">{item.preview ?? <AttentionIcon type={item.type} />}</div>
            <div className="desk-todo-content">{item.content}</div>
          </article>)}
        </div>
      </section> : null;
    })}
  </div>;
}
