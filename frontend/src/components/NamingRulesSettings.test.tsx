import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import NamingRulesSettings from './NamingRulesSettings';
import { ApiError, api } from '../lib/api';
import { namingRules } from '../lib/namingRules';
import { pickTag } from './tags/testUtils';

vi.mock('../lib/namingRules', () => ({
  namingRules: { list: vi.fn(), metadata: vi.fn(), create: vi.fn(), update: vi.fn(), remove: vi.fn() },
}));

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(namingRules.list).mockResolvedValue([]);
  vi.mocked(namingRules.metadata).mockResolvedValue({
    correspondents: [{ id: 2, name: 'Northline' }],
    document_types: [{ id: 3, name: 'EOB' }],
    tags: [{ id: 5, name: 'Family' }],
  });
});

describe('naming rule settings', () => {
  it('saves a global fallback with archive checks off by default', async () => {
    vi.mocked(namingRules.create).mockImplementation(async body => ({ ...body, id: 'r', created_at: 'now', updated_at: 'now' }));
    render(<NamingRulesSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add naming rule' }));
    expect(screen.getByLabelText('Show title findings in Needs Review')).not.toBeChecked();
    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'Everything else' } });
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: '2026-07-03 - Statement' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(namingRules.create).toHaveBeenCalledWith(expect.objectContaining({
      correspondent_id: null, document_type_id: null,
      convention: expect.objectContaining({ queue_enabled: false }),
    })));
  });

  it('allows opting a global fallback into archive checks', async () => {
    vi.mocked(namingRules.create).mockImplementation(async body => ({ ...body, id: 'r', created_at: 'now', updated_at: 'now' }));
    render(<NamingRulesSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add naming rule' }));
    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'Everything else' } });
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: 'Example' } });
    fireEvent.click(screen.getByLabelText('Show title findings in Needs Review'));
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(namingRules.create).toHaveBeenCalledWith(expect.objectContaining({
      convention: expect.objectContaining({ queue_enabled: true }),
    })));
  });

  it('binds a Paperless custom field to an optional title placeholder', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ custom_fields: [{ id: 12, name: 'Invoice number' }] });
    vi.mocked(namingRules.create).mockImplementation(async body => ({ ...body, id: 'r', created_at: 'now', updated_at: 'now' }));
    render(<NamingRulesSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add naming rule' }));
    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'Invoices' } });
    fireEvent.change(screen.getByLabelText('Document type'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Title pattern'), { target: { value: '{document_type}{custom_invoice| - %s}' } });
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: 'EOB - 123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Configure field' }));
    await screen.findByRole('option', { name: 'Invoice number' });
    fireEvent.change(screen.getByLabelText('Custom field'), { target: { value: '12' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save field' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(namingRules.create).toHaveBeenCalledWith(expect.objectContaining({
      convention: expect.objectContaining({ custom_field_bindings: [{ name: 'invoice', field_id: 12 }] }),
    })));
    vi.restoreAllMocks();
  });

  it('shows validation errors returned by the server', async () => {
    vi.mocked(namingRules.create).mockRejectedValue(new ApiError('Invalid rule', 422, {
      detail: [{ msg: 'Configure tag placeholders: person' }],
    }));
    render(<NamingRulesSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add naming rule' }));
    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'Tax forms' } });
    fireEvent.change(screen.getByLabelText('Document type'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: 'Example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('Configure tag placeholders: person');
  });

  it('saves a combined rule with a named tag placeholder without changing documents', async () => {
    vi.spyOn(api, 'get').mockResolvedValue({ custom_fields: [] });
    vi.mocked(namingRules.create).mockResolvedValue({ id: 'r', created_at: 'now', updated_at: 'now', name: 'EOB', correspondent_id: 2, document_type_id: 3, convention: { template: '{tag_person}', date_basis: 'document_date', example: 'Avery', tag_bindings: [{ name: 'person', parent: 'Family', mode: 'leaf' }] } });
    render(<NamingRulesSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add naming rule' }));
    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'EOB' } });
    fireEvent.change(screen.getByLabelText('Correspondent'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('Document type'), { target: { value: '3' } });
    fireEvent.change(screen.getByLabelText('Title pattern'), { target: { value: '{tag_person}' } });
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: 'Avery' } });
    fireEvent.click(screen.getByRole('button', { name: 'Configure tag' }));
    expect(screen.getByRole('button', { name: 'Save rule' })).toBeDisabled();
    pickTag('Under parent tag', 'Family');
    fireEvent.click(screen.getByRole('button', { name: 'Save field' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(namingRules.create).toHaveBeenCalledWith({
      name: 'EOB', correspondent_id: 2, document_type_id: 3,
      convention: { template: '{tag_person}', date_basis: 'document_date', example: 'Avery', tag_bindings: [{ name: 'person', parent: 'Family', mode: 'leaf', multiple: 'ask', separator: ' & ' }] },
    }));
    expect(await screen.findByRole('status')).toHaveTextContent('Existing titles have not been changed');
  });

  it('creates a type and descendant-tag condition or a manual-only pattern', async () => {
    vi.mocked(namingRules.create).mockImplementation(async body => ({ ...body, id: 'r', created_at: 'now', updated_at: 'now' }));
    render(<NamingRulesSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Add naming rule' }));
    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'Family EOB' } });
    fireEvent.change(screen.getByLabelText('Document type'), { target: { value: '3' } });
    pickTag('Tag condition', 'Family');
    fireEvent.change(screen.getByLabelText('Tag matching'), { target: { value: 'descendant' } });
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: 'Example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(namingRules.create).toHaveBeenCalledWith(expect.objectContaining({ document_type_id: 3, match_tag_id: 5, match_tag_mode: 'descendant' })));
    fireEvent.click(await screen.findByRole('button', { name: 'Add naming rule' }));
    fireEvent.change(screen.getByLabelText('Rule name'), { target: { value: 'Manual' } });
    fireEvent.change(screen.getByLabelText('Use pattern'), { target: { value: 'manual' } });
    expect(screen.queryByLabelText('Tag condition')).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Example title'), { target: { value: 'Example' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save rule' }));
    await waitFor(() => expect(namingRules.create).toHaveBeenCalledWith(expect.objectContaining({ mode: 'manual', correspondent_id: null, document_type_id: null, match_tag_id: null })));
  });
});
