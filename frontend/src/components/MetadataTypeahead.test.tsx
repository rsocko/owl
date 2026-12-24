import { fireEvent, render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { MetadataMultiTypeahead, MetadataTypeahead } from './MetadataTypeahead';

describe('MetadataTypeahead keyboard support', () => {
  it('moves through matches with arrow keys and selects the active option with Enter', () => {
    const onChange = vi.fn();
    render(
      <MetadataTypeahead
        ariaLabel="Document type"
        options={[
          { value: 'tax-return', label: 'Tax return' },
          { value: 'tax-receipt', label: 'Tax receipt' },
        ]}
        value=""
        onChange={onChange}
      />,
    );

    const input = screen.getByRole('combobox', { name: 'Document type' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'tax' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });

    const options = within(input.closest('.metadata-typeahead')!).getAllByRole('option');
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    expect(input).toHaveAttribute('aria-activedescendant', options[1].id);
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onChange).toHaveBeenLastCalledWith('tax-receipt');
  });

  it('moves through remaining values with arrow keys and adds the active option with Enter', () => {
    const onChange = vi.fn();
    render(
      <MetadataMultiTypeahead
        ariaLabel="Monitor tags"
        options={[
          { value: 'finance', label: 'Finance' },
          { value: 'final', label: 'Final' },
        ]}
        values={[]}
        onChange={onChange}
      />,
    );

    const input = screen.getByRole('combobox', { name: 'Monitor tags' });
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'f' } });
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'ArrowDown' });

    const options = within(input.closest('.metadata-typeahead')!).getAllByRole('option');
    expect(options[1]).toHaveAttribute('aria-selected', 'true');
    fireEvent.keyDown(input, { key: 'Enter' });

    expect(onChange).toHaveBeenCalledWith(['final']);
  });
});
