import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import DocumentActionsPanel from './DocumentActionsPanel';
import type { DocumentAction } from '../lib/documentActions';
import { endpoints } from '../lib/api';

vi.mock('./DocumentPaymentEvidencePanel', () => ({ default: () => null }));
vi.mock('./DocumentNotesHistory', () => ({ default: () => null }));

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
  it('lets the operator edit or discard urgency before saving', () => {
    const selected = action(1, 'LOW');
    const onSave = vi.fn(async () => undefined);
    const { getByRole } = render(
      <MemoryRouter>
        <DocumentActionsPanel
          actions={[selected]}
          selectedActionId={1}
          onSelectAction={vi.fn()}
          onSave={onSave}
          onCreate={vi.fn(async () => undefined)}
          onStatus={vi.fn(async () => undefined)}
          onRefresh={vi.fn(async () => undefined)}
          triageMode
        />
      </MemoryRouter>,
    );

    fireEvent.click(getByRole('button', { name: 'Edit Urgency' }));
    fireEvent.change(getByRole('combobox', { name: 'Urgency' }), { target: { value: 'HIGH' } });
    expect(getByRole('button', { name: 'Save action' })).toBeEnabled();
    fireEvent.click(getByRole('button', { name: 'Discard action edits' }));
    expect(getByRole('combobox', { name: 'Urgency' })).toHaveValue('LOW');
    expect(getByRole('button', { name: 'Save action' })).toBeDisabled();
    fireEvent.change(getByRole('combobox', { name: 'Urgency' }), { target: { value: 'CRITICAL' } });
    fireEvent.click(getByRole('button', { name: 'Save action' }));
    expect(onSave).toHaveBeenCalledWith(selected, expect.objectContaining({ urgency: 'CRITICAL' }));
  });
});

describe('manual payments and action suggestions', () => {
  it('preserves typed payment details when document defaults arrive later', async () => {
    const core = {
      document: { id: 42, correspondent: 1, review_fields: [
        { field_key: 'document_amount', value: '175.25' },
        { field_key: 'document_due_date', value: '2026-12-10' },
      ] },
      taxonomies: { correspondents: [{ id: 1, name: 'Utility Co' }] },
    };
    let resolveDefaults!: (value: typeof core) => void;
    vi.spyOn(endpoints.intake, 'documentCore').mockImplementationOnce(() => new Promise((resolve) => {
      resolveDefaults = resolve;
    }));
    render(<MemoryRouter><DocumentActionsPanel actions={[]} documentId={42}
      selectedActionId={null} onSelectAction={vi.fn()} onSave={vi.fn()}
      onCreate={vi.fn()} onStatus={vi.fn()} onRefresh={vi.fn()} allowChecks={false} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'PAY' } });
    fireEvent.change(screen.getByLabelText('Amount'), { target: { value: '80' } });
    fireEvent.change(screen.getByLabelText('Pay by'), { target: { value: '2026-12-20' } });
    fireEvent.change(screen.getByLabelText('Payee'), { target: { value: 'My payee' } });
    await act(async () => resolveDefaults(core));
    expect(screen.getByLabelText('Amount')).toHaveValue('$80.00');
    expect(screen.getByLabelText('Pay by')).toHaveValue('2026-12-20');
    expect(screen.getByLabelText('Payee')).toHaveValue('My payee');
  });

  it('defaults the first payment and carries only payee into another payment', async () => {
    vi.spyOn(endpoints.intake, 'documentCore').mockResolvedValueOnce({
      document: { id: 42, correspondent: 1, review_fields: [
        { field_key: 'document_amount', value: '175.25' },
        { field_key: 'document_due_date', value: '2026-12-10' },
      ] },
      taxonomies: { correspondents: [{ id: 1, name: 'Utility Co' }] },
    });
    const create = vi.fn(async () => undefined);
    render(<MemoryRouter><DocumentActionsPanel actions={[]} documentId={42}
      selectedActionId={null} onSelectAction={vi.fn()} onSave={vi.fn()}
      onCreate={create} onStatus={vi.fn()} onRefresh={vi.fn()} allowChecks={false} /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Add action' }));
    await waitFor(() => expect(screen.getByLabelText('Owner')).toHaveValue('Utility Co'));
    expect(screen.getByLabelText('Due date')).toHaveValue('');
    fireEvent.change(screen.getByLabelText('Type'), { target: { value: 'PAY' } });
    await waitFor(() => expect(screen.getByLabelText('Amount')).toHaveValue('$175.25'));
    expect(screen.getByLabelText('Pay by')).toHaveValue('2026-12-10');
    fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'First payment' } });
    fireEvent.change(screen.getByLabelText('Loan/account ID'), { target: { value: 'TEST-A' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save and add another payment' }));
    await waitFor(() => expect(create).toHaveBeenCalledWith(expect.objectContaining({
      amount: '175.25', due_date: '2026-12-10', item_identifier: 'TEST-A',
    })));
    await waitFor(() => expect(screen.getByLabelText('Title')).toHaveValue(''));
    expect(screen.getByLabelText('Payee')).toHaveValue('Utility Co');
    expect(screen.getByLabelText('Amount')).toHaveValue('');
    expect(screen.getByLabelText('Pay by')).toHaveValue('');
    expect(screen.getByLabelText('Loan/account ID')).toHaveValue('');
  });

  it('applies conflicting evidence to the draft only until the operator saves', async () => {
    const selected: DocumentAction = { ...action(1, 'LOW'), field_suggestions: [{
      id: 'title-suggestion', field: 'title', current_value: 'Action 1',
      value: 'Suggested task', source: 'analysis', reason: 'Later source evidence.',
    }] };
    const save = vi.fn(async () => undefined);
    render(<MemoryRouter><DocumentActionsPanel actions={[selected]}
      selectedActionId={1} onSelectAction={vi.fn()} onSave={save}
      onCreate={vi.fn()} onStatus={vi.fn()} onRefresh={vi.fn()} triageMode /></MemoryRouter>);
    fireEvent.click(screen.getByRole('button', { name: 'Apply Suggested task suggestion for Title' }));
    expect(save).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Edit Title' })).toHaveTextContent('Suggested task');
    fireEvent.click(screen.getByRole('button', { name: 'Save action' }));
    await waitFor(() => expect(save).toHaveBeenCalledWith(selected, expect.objectContaining({
      title: 'Suggested task',
    })));
  });
});
