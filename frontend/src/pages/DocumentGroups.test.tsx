import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { beforeEach, expect, it, vi } from 'vitest';
import DocumentGroups from './DocumentGroups';

const mocks = vi.hoisted(() => ({ list: vi.fn(), create: vi.fn(), register: vi.fn(), settings: vi.fn() }));
vi.mock('../lib/api', () => ({
  ApiError: class extends Error { status = 400; },
  endpoints: { documentGroups: mocks },
}));

beforeEach(() => {
  sessionStorage.clear();
  vi.resetAllMocks();
  mocks.list.mockResolvedValue({
    root_tag_id: 1,
    tags: [{ id: 1, name: 'Groups' }, { id: 2, name: 'Property', parent: 1, color: '#1f5fa9' }, { id: 3, name: 'Kitchen', parent: 2 }],
    groups: [{ tag_id: 3, name: 'Kitchen', path: ['Groups', 'Property', 'Kitchen'], tag_available: true, status: 'open', revision: 1 }],
  });
});

it('registers a category only when explicitly selected', async () => {
  mocks.register.mockResolvedValue({});
  render(<MemoryRouter><DocumentGroups /></MemoryRouter>);
  expect(await screen.findByRole('link', { name: 'Kitchen' })).toBeInTheDocument();
  fireEvent.focus(screen.getByLabelText('Paperless tag'));
  fireEvent.change(screen.getByLabelText('Paperless tag'), { target: { value: 'Property' } });
  const option = await screen.findByRole('option', { name: /^Property/ });
  expect(option.querySelector('.tag-option-dot')).toHaveStyle({ backgroundColor: '#1f5fa9' });
  expect(option).toHaveTextContent('Groups');
  fireEvent.click(option);
  fireEvent.click(screen.getByRole('button', { name: 'Mark as group' }));
  await waitFor(() => expect(mocks.register).toHaveBeenCalledWith(2));
});

it('allows clearing the groups parent and choosing a parent for a new group', async () => {
  mocks.settings.mockResolvedValue({});
  mocks.create.mockResolvedValue({ tag_id: 4 });
  render(<MemoryRouter><DocumentGroups /></MemoryRouter>);
  fireEvent.focus(await screen.findByLabelText('Groups parent'));
  fireEvent.click(await screen.findByRole('option', { name: 'No parent selected' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save parent' }));
  await waitFor(() => expect(mocks.settings).toHaveBeenCalledWith(null));

  fireEvent.change(screen.getByLabelText('Group name'), { target: { value: 'Roof' } });
  fireEvent.focus(screen.getByLabelText('Parent tag'));
  fireEvent.change(screen.getByLabelText('Parent tag'), { target: { value: 'Property' } });
  fireEvent.click(await screen.findByRole('option', { name: /^Property/ }));
  fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
  await waitFor(() => expect(mocks.create).toHaveBeenCalledWith('Roof', 2));
});

it('blocks repeat creation after an uncertain write until Paperless is checked', async () => {
  mocks.create.mockRejectedValue(new Error('Connection lost'));
  const view = render(<MemoryRouter><DocumentGroups /></MemoryRouter>);
  fireEvent.change(await screen.findByLabelText('Group name'), { target: { value: 'Roof' } });
  fireEvent.click(screen.getByRole('button', { name: 'Create group' }));
  expect(await screen.findByText(/Creation may have reached Paperless/)).toBeInTheDocument();
  view.unmount();
  render(<MemoryRouter><DocumentGroups /></MemoryRouter>);
  expect(await screen.findByText(/Creation may have reached Paperless/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText('Group name'), { target: { value: 'Roof' } });
  expect(screen.getByRole('button', { name: 'Create group' })).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'I checked Paperless tags' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Create group' })).toBeEnabled());
});
