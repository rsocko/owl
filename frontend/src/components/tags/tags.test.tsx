import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { TagList } from './TagPill';
import TagSelect from './TagSelect';

const catalog = [
  { id: 1, name: 'Tax Form' },
  { id: 2, name: 'W-2', parent: 1 },
  { id: 3, name: 'Home/Garden: Tools' },
];

describe('TagList', () => {
  it('folds an assigned parent into its child and keeps the path readable', () => {
    render(<TagList tags={[1, 2]} catalog={catalog} />);
    expect(screen.getByRole('group', { name: 'Tags' }).children).toHaveLength(1);
    expect(screen.getByText('W-2').closest('.tag-pill')).toHaveTextContent('Tax Form › W-2');
  });

  it('never infers hierarchy from separators in a name', () => {
    render(<TagList tags={[3]} catalog={catalog} />);
    const pill = screen.getByText('Home/Garden: Tools').closest('.tag-pill')!;
    expect(pill.querySelector('.tag-pill-stub')).toBeNull();
    expect(pill).toHaveTextContent(/^Home\/Garden: Tools$/);
  });
});

describe('TagSelect', () => {
  it('type-ahead finds a child by its parent name', () => {
    const onChange = vi.fn();
    render(<TagSelect value="" onChange={onChange} catalog={catalog} ariaLabel="Tag" />);
    fireEvent.change(screen.getByRole('combobox', { name: 'Tag' }), { target: { value: 'tax' } });
    expect(screen.getAllByRole('option')).toHaveLength(2);
    fireEvent.click(screen.getByRole('option', { name: /W-2/ }));
    expect(onChange).toHaveBeenCalledWith('2');
  });

  it('does not allow removal below the minimum number of selections', () => {
    render(<TagSelect multi value={['3']} minimumSelections={1} onChange={vi.fn()} catalog={catalog} ariaLabel="Tags" />);
    expect(screen.getByRole('button', { name: 'Remove Home/Garden: Tools' })).toBeDisabled();
  });
});
