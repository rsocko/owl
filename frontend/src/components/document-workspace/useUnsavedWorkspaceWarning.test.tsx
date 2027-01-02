import { fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { createMemoryRouter, Outlet, RouterProvider } from 'react-router-dom';
import { afterEach, expect, it, vi } from 'vitest';
import useUnsavedWorkspaceWarning from './useUnsavedWorkspaceWarning';
import { WorkspaceNavigationProvider } from './WorkspaceNavigationGuard';

afterEach(() => {
  vi.restoreAllMocks();
  document.body.innerHTML = '';
});

it('protects dirty drafts when following links or unloading', () => {
  vi.spyOn(window, 'confirm').mockReturnValue(false);
  const { rerender } = renderHook(({ dirty }) => useUnsavedWorkspaceWarning(dirty), {
    initialProps: { dirty: true },
  });
  const link = document.createElement('a');
  link.href = '#/settings';
  document.body.append(link);
  expect(fireEvent.click(link)).toBe(false);
  const unload = new Event('beforeunload', { cancelable: true });
  expect(window.dispatchEvent(unload)).toBe(false);
  rerender({ dirty: false });
  expect(fireEvent.click(link, { ctrlKey: true })).toBe(true);
});

it('blocks Back and Forward until the user agrees to discard a draft', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  function Draft() {
    const [dirty, setDirty] = useState(false);
    useUnsavedWorkspaceWarning(dirty);
    return <button onClick={() => setDirty(true)}>Edit draft</button>;
  }
  const router = createMemoryRouter([{
    path: '/',
    element: <WorkspaceNavigationProvider><Outlet /></WorkspaceNavigationProvider>,
    children: [
      { path: 'actions', element: <Draft /> },
      { path: 'settings', element: <p>Settings</p> },
    ],
  }], { initialEntries: ['/settings', '/actions'], initialIndex: 1 });
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByRole('button', { name: 'Edit draft' }));
  await router.navigate(-1);
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(router.state.location.pathname).toBe('/actions');
  confirm.mockReturnValue(true);
  await router.navigate(-1);
  expect(await screen.findByText('Settings')).toBeInTheDocument();
});

it('blocks Back to another document within the same workspace', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  function Draft() {
    useUnsavedWorkspaceWarning(true);
    return <p>Draft</p>;
  }
  const router = createMemoryRouter([{
    path: '/actions', element: <WorkspaceNavigationProvider><Draft /></WorkspaceNavigationProvider>,
  }], { initialEntries: ['/actions?document=1', '/actions?document=2'], initialIndex: 1 });
  render(<RouterProvider router={router} />);
  await screen.findByText('Draft');
  await router.navigate(-1);
  await waitFor(() => expect(confirm).toHaveBeenCalled());
  expect(router.state.location.search).toBe('?document=2');
});

it('keeps navigation blocked until every dirty workspace is removed or saved', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  function Draft({ dirty }: { dirty: boolean }) {
    useUnsavedWorkspaceWarning(dirty);
    return null;
  }
  function Workspaces() {
    const [first, setFirst] = useState(true);
    const [second, setSecond] = useState(true);
    const [showFirst, setShowFirst] = useState(true);
    return <>
      {showFirst && <Draft dirty={first} />}
      <Draft dirty={second} />
      <button onClick={() => setFirst(false)}>Save first</button>
      <button onClick={() => setSecond(false)}>Save second</button>
      <button onClick={() => setShowFirst(false)}>Remove first</button>
    </>;
  }
  const router = createMemoryRouter([{
    path: '/', element: <WorkspaceNavigationProvider><Outlet /></WorkspaceNavigationProvider>,
    children: [{ path: 'actions', element: <Workspaces /> }, { path: 'settings', element: <p>Settings</p> }],
  }], { initialEntries: ['/actions'] });
  render(<RouterProvider router={router} />);
  fireEvent.click(screen.getByRole('button', { name: 'Save first' }));
  await router.navigate('/settings');
  await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
  expect(router.state.location.pathname).toBe('/actions');
  fireEvent.click(screen.getByRole('button', { name: 'Remove first' }));
  fireEvent.click(screen.getByRole('button', { name: 'Save second' }));
  await router.navigate('/settings');
  expect(await screen.findByText('Settings')).toBeInTheDocument();
});

it('routes plain hash links through the data router after one confirmation', async () => {
  const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true);
  function Draft() {
    useUnsavedWorkspaceWarning(true);
    return <a href="#/settings">Settings link</a>;
  }
  const router = createMemoryRouter([{
    path: '/',
    element: <WorkspaceNavigationProvider><Outlet /></WorkspaceNavigationProvider>,
    children: [
      { path: 'actions', element: <Draft /> },
      { path: 'settings', element: <p>Settings page</p> },
    ],
  }], { initialEntries: ['/actions'] });
  render(<RouterProvider router={router} />);
  fireEvent.click(await screen.findByText('Settings link'));
  expect(await screen.findByText('Settings page')).toBeInTheDocument();
  expect(confirm).toHaveBeenCalledTimes(1);
});
