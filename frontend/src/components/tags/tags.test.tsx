import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { indexTags, resolveTag } from '../../lib/tags';
import { TagCatalogContext } from './tagCatalog';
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

  it('honors an explicitly removed parent while preserving omitted parent metadata', () => {
    const shared = [{ id: 1, name: 'Parent' }, { id: 2, name: 'Child', parent: 1 }];
    const index = indexTags(shared, [{ id: 2, name: 'Child', parent: null }]);
    expect(index.byId.get(2)?.parent).toBeNull();
    expect(resolveTag({ id: 2, name: 'Child', parent: null }, indexTags(shared)).parent).toBeNull();
    expect(resolveTag({ id: 2, name: 'Child' }, indexTags(shared)).parent).toBe(1);
    expect(indexTags(shared, [{ id: 2, name: 'Child' }]).byId.get(2)?.parent).toBe(1);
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

  it('does not show or search a stale parent when the current catalog reports no parent', () => {
    const shared = [{ id: 1, name: 'Financial' }, { id: 2, name: 'Credit Card', parent: 1 }];
    const current = [{ id: 1, name: 'Financial' }, { id: 2, name: 'Credit Card', parent: null }];
    render(
      <TagCatalogContext.Provider value={shared}>
        <TagList tags={[2]} catalog={current} size="md" />
        <TagSelect value="" onChange={vi.fn()} catalog={current} only={['2']} ariaLabel="Tag" />
      </TagCatalogContext.Provider>,
    );
    expect(screen.getByText('Credit Card').closest('.tag-pill')?.querySelector('.tag-pill-parent')).toBeNull();
    const input = screen.getByRole('combobox', { name: 'Tag' });
    fireEvent.focus(input);
    expect(screen.getByRole('option', { name: 'Credit Card' }).querySelector<HTMLElement>('.tag-option')?.style.paddingInlineStart).toBe('0rem');
    fireEvent.change(input, { target: { value: 'Financial' } });
    expect(screen.queryByRole('option', { name: /Credit Card/ })).not.toBeInTheDocument();
    fireEvent.change(input, { target: { value: 'Credit' } });
    expect(screen.getByRole('option', { name: 'Credit Card' })).toBeInTheDocument();
  });
});
