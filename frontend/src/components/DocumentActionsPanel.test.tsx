import { fireEvent, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import DocumentActionsPanel from './DocumentActionsPanel';
import type { DocumentAction } from '../lib/documentActions';

function action(id: number, urgency: string): DocumentAction {
  return {
    id,
    action_type: 'TASK',
    title: `Action ${id}`,
    status: 'pending',
    urgency,
  };
}

describe('DocumentActionsPanel urgency', () => {
  it('shows urgency and sorts actions highest-first when selected', () => {
    const actions = [action(1, 'LOW'), action(2, 'CRITICAL')];
    const { container, getByRole, getByText } = render(
      <MemoryRouter>
        <DocumentActionsPanel
          actions={actions}
          selectedActionId={1}
          onSelectAction={vi.fn()}
          onSave={vi.fn(async () => undefined)}
          onCreate={vi.fn(async () => undefined)}
          onStatus={vi.fn(async () => undefined)}
          onRefresh={vi.fn(async () => undefined)}
          triageMode
        />
      </MemoryRouter>,
    );

    expect(getByText('Critical urgency')).toBeInTheDocument();
    const firstAction = () => container.querySelector('.action-set-row strong')?.textContent;
    expect(firstAction()).toContain('Action 1');

    fireEvent.change(getByRole('combobox', { name: 'Sort actions' }), {
      target: { value: 'urgency' },
    });

    expect(firstAction()).toContain('Action 2');
  });
});
