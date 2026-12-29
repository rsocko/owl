import { fireEvent, screen } from '@testing-library/react';

/** Open the tag dropdown labelled `label` and pick the choice named `option`. */
export function pickTag(label: string, option: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name: label }), { key: 'ArrowDown' });
  fireEvent.click(screen.getByRole('option', { name: option }));
}
