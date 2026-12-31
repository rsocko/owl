import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { useState } from 'react';
import { expect, it, vi } from 'vitest';
import { inspectNamingPattern, type NamingPattern } from '../lib/namingPattern';
import NamingPatternEditor from './NamingPatternEditor';
import { pickTag } from './tags/testUtils';

vi.mock('../lib/api', () => ({ api: { get: vi.fn().mockResolvedValue({ custom_fields: [] }) } }));

it('inserts a configured tag with join and optional text without submitting the form', async () => {
  const submit = vi.fn(event => event.preventDefault());
  function Example() {
    const [value, setValue] = useState<NamingPattern>({ template: '{series}', tag_bindings: [], custom_field_bindings: [] });
    return <form onSubmit={submit}>
      <NamingPatternEditor id="pattern" label="Pattern" allowSeries value={value} onChange={setValue} tags={[{ id: 1, name: 'Tax Form' }]} />
      <output>{JSON.stringify(value)}</output>
    </form>;
  }
  render(<Example />);
  const input = screen.getByLabelText('Pattern');
  fireEvent.click(screen.getByRole('button', { name: 'Insert field' }));
  const list = screen.getByRole('listbox', { name: 'Available fields' });
  fireEvent.click(within(list).getByText('Tag', { selector: 'span' }));
  pickTag('Under parent tag', 'Tax Form');
  fireEvent.change(screen.getByLabelText('When multiple match'), { target: { value: 'join' } });
  fireEvent.change(screen.getByLabelText('Separator'), { target: { value: ', ' } });
  fireEvent.click(screen.getByLabelText('Only include when present'));
  fireEvent.keyDown(screen.getByLabelText('Text before'), { key: 'Enter' });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole('button', { name: 'Insert field' })[1]);
  expect(input).toHaveValue('{series}{tag_tax_form| - %s}');
  expect(JSON.parse(screen.getByRole('status').textContent!)).toEqual({
    template: '{series}{tag_tax_form| - %s}',
    tag_bindings: [{ name: 'tax_form', parent: 'Tax Form', mode: 'leaf', multiple: 'join', separator: ', ' }],
    custom_field_bindings: [],
  });
  expect(submit).not.toHaveBeenCalled();
});

it('opens type-ahead while typing and inserts the selected field without submitting', () => {
  const submit = vi.fn(event => event.preventDefault());
  function Example() {
    const [value, setValue] = useState<NamingPattern>({ template: '', tag_bindings: [], custom_field_bindings: [] });
    return <form onSubmit={submit}><NamingPatternEditor id="pattern" label="Pattern" allowSeries value={value} onChange={setValue} /></form>;
  }
  render(<Example />);
  const input = screen.getByLabelText('Pattern');
  fireEvent.change(input, { target: { value: '{per', selectionStart: 4, selectionEnd: 4 } });
  expect(screen.getByRole('option', { name: /Covered period/ })).toBeVisible();
  fireEvent.keyDown(input, { key: 'Enter' });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(submit).not.toHaveBeenCalled();
  fireEvent.click(screen.getAllByRole('button', { name: 'Insert field' })[1]);
  expect(input).toHaveValue('{period}');
});

it('prevents an insertion that would exceed the server pattern limit', async () => {
  const onChange = vi.fn();
  const value = { template: `{series}${'x'.repeat(241)}`, tag_bindings: [], custom_field_bindings: [] };
  render(<NamingPatternEditor id="pattern" label="Pattern" allowSeries value={value} onChange={onChange} />);
  const input = screen.getByLabelText('Pattern') as HTMLInputElement;
  input.setSelectionRange(value.template.length, value.template.length);
  fireEvent.click(screen.getByRole('button', { name: 'Insert field' }));
  await waitFor(() => expect(screen.queryByText('Loading custom fields…')).not.toBeInTheDocument());
  fireEvent.click(screen.getByRole('option', { name: /Covered period/ }));
  expect(screen.getByText('The title pattern cannot exceed 256 characters.')).toBeVisible();
  expect(screen.getAllByRole('button', { name: 'Insert field' })[1]).toBeDisabled();
  expect(onChange).not.toHaveBeenCalled();
  expect(inspectNamingPattern({ ...value, template: `${value.template}0123456789` }, true).error)
    .toBe('The title pattern cannot exceed 256 characters.');
});

it('prevents configuring an additional typed tag when all binding slots are used', () => {
  const value: NamingPattern = {
    template: '{tag_new}',
    tag_bindings: Array.from({ length: 4 }, (_, index) => ({ name: `tag${index}`, parent: 'Tax Form', mode: 'leaf' })),
    custom_field_bindings: [],
  };
  render(<NamingPatternEditor id="pattern" label="Pattern" allowSeries value={value} onChange={vi.fn()} tags={[{ id: 1, name: 'Tax Form' }]} />);
  fireEvent.click(screen.getByRole('button', { name: 'Configure tag' }));
  pickTag('Under parent tag', 'Tax Form');
  expect(screen.getByText('Remove an unused field before adding another.')).toBeVisible();
  expect(screen.getByRole('button', { name: 'Save field' })).toBeDisabled();
});
