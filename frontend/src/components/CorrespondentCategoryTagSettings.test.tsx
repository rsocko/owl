import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { endpoints } from '../lib/api';
import CorrespondentCategoryTagSettings from './CorrespondentCategoryTagSettings';

vi.mock('../lib/api', () => ({
  endpoints: {
    sourceCategoryTags: {
      get: vi.fn(),
      update: vi.fn(),
    },
  },
}));

beforeEach(() => {
  vi.mocked(endpoints.sourceCategoryTags.get).mockReset().mockResolvedValue({
    tag_ids: [],
    tags: [{ id: 1, name: 'Inbox' }, { id: 2, name: 'Medical' }],
    available: true,
  });
  vi.mocked(endpoints.sourceCategoryTags.update).mockReset().mockResolvedValue({
    tag_ids: [2],
    tags: [{ id: 1, name: 'Inbox' }, { id: 2, name: 'Medical' }],
    available: true,
  });
});

describe('CorrespondentCategoryTagSettings', () => {
  it('saves the curated tag list and explains that an empty list offers all tags', async () => {
    render(<CorrespondentCategoryTagSettings />);
    expect(await screen.findByText(/clear the list to offer every Paperless tag/i)).toBeInTheDocument();
    fireEvent.focus(screen.getByRole('combobox', { name: 'Curated correspondent category tags' }));
    fireEvent.click(await screen.findByRole('option', { name: 'Medical' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save curated tags' }));
    await waitFor(() => expect(endpoints.sourceCategoryTags.update).toHaveBeenCalledWith([2]));
    expect(await screen.findByRole('status')).toHaveTextContent('Curated category tags saved');
  });
});
