import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import CorrespondentAttentionList, { type AttentionItem } from './CorrespondentAttentionList';

const item = (id: string, type: string, dueDate?: string, urgent = false): AttentionItem => ({
  id, type, dueDate, urgent, content: id,
});

describe('Correspondent attention sorting', () => {
  it('orders action and payment deadlines before coverage and reviews, with undated work last', () => {
    render(<CorrespondentAttentionList items={[
      item('later action', 'Action', '2027-01-03', true),
      item('missing coverage', 'Coverage', '2025-01-01', true),
      item('undated action', 'Action'),
      item('payment', 'Payment', '2026-12-09'),
      item('earlier action', 'Action', '2027-01-01'),
      item('urgent undated payment', 'Payment', undefined, true),
      item('correspondent review', 'Correspondent'),
    ]} />);

    const actions = screen.getByRole('region', { name: 'Actions and payments' });
    expect(within(actions).getAllByRole('article').map((article) => article.textContent)).toEqual([
      'payment', 'earlier action', 'later action', 'urgent undated payment', 'undated action',
    ]);
    expect(screen.queryByRole('region', { name: 'Coverage' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(screen.getByRole('region', { name: 'Coverage' })).toHaveTextContent('missing coverage');
    expect(screen.getByRole('region', { name: 'Review' })).toHaveTextContent('correspondent review');

    fireEvent.change(screen.getByLabelText('Sort attention'), { target: { value: 'type' } });
    expect(screen.getByRole('status')).toHaveTextContent('1–5 of 7');
    expect(within(screen.getByRole('region', { name: 'Actions and payments' })).getAllByRole('article')
      .map((article) => article.textContent)).toEqual([
        'later action', 'undated action', 'earlier action', 'payment', 'urgent undated payment',
      ]);

    fireEvent.change(screen.getByLabelText('Sort attention'), { target: { value: 'due' } });
    expect(within(screen.getByRole('region', { name: 'Actions and payments' })).getAllByRole('article')
      .map((article) => article.textContent)).toEqual([
        'payment', 'earlier action', 'later action', 'undated action', 'urgent undated payment',
      ]);
  });

  it('jumps to an item on its sorted page', () => {
    const items = Array.from({ length: 6 }, (_, index) => item(`action ${index}`, 'Action', `2027-01-0${6 - index}`));
    const { rerender } = render(<CorrespondentAttentionList items={items} />);
    rerender(<CorrespondentAttentionList items={items} focus={{ id: 'action 0', nonce: 1 }} />);
    expect(screen.getByRole('status')).toHaveTextContent('6–6 of 6');
    expect(screen.getByRole('article')).toHaveTextContent('action 0');
    expect(screen.getByRole('article')).toHaveFocus();
  });

  it('uses urgency for equal action dates and prioritizes missing or due coverage', () => {
    render(<CorrespondentAttentionList items={[
      item('routine action', 'Action', '2027-01-01'),
      item('urgent action', 'Action', '2027-01-01', true),
      item('other coverage', 'Coverage', '2026-01-01'),
      item('due coverage', 'Coverage', '2027-01-01', true),
    ]} />);
    expect(within(screen.getByRole('region', { name: 'Actions and payments' })).getAllByRole('article')
      .map((article) => article.textContent)).toEqual(['urgent action', 'routine action']);
    expect(within(screen.getByRole('region', { name: 'Coverage' })).getAllByRole('article')
      .map((article) => article.textContent)).toEqual(['due coverage', 'other coverage']);
  });
});
