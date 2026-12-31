import { fireEvent, render, screen, within } from '@testing-library/react';
import { useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import type { SourceDocument } from '../lib/documentSources';
import GuidedSeriesAccountMatches from './GuidedSeriesAccountMatches';

vi.mock('../lib/api', () => ({
  endpoints: { statements: { documentThumb: (id: string) => `/thumb/${id}` } },
}));

const documents = Array.from({ length: 60 }, (_, index) => ({
  id: index + 1, title: `Document ${index + 1}`, created: '2026-01-01', document_type: 'Statement', tags: [],
})) as SourceDocument[];

describe('GuidedSeriesAccountMatches', () => {
  it('selects a range across visible account groups', () => {
    const grouped = documents.slice(0, 3).map((document, index) => ({
      ...document, account_identifier_display: index === 1 ? 'Other' : 'Same',
    }));
    function Example() {
      const [selected, setSelected] = useState<number[]>([]);
      return <GuidedSeriesAccountMatches documents={grouped} selected={selected}
        onSelectionChange={setSelected} priority={() => 0} />;
    }
    render(<Example />);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Document 1' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Select Document 2' }), { shiftKey: true });
    expect(screen.getByRole('checkbox', { name: 'Select Document 3' })).toBeChecked();
  });

  it('clamps the page when candidates shrink and resets it when page size changes', () => {
    const props = { selected: [], onSelectionChange: vi.fn(), priority: () => 0 };
    const { rerender } = render(<GuidedSeriesAccountMatches {...props} documents={documents} />);
    const navigation = () => within(screen.getByRole('navigation', { name: 'Wizard document pages' }));
    fireEvent.click(navigation().getByRole('button', { name: 'Next' }));
    fireEvent.click(navigation().getByRole('button', { name: 'Next' }));
    expect(navigation().getByText('Page 3 of 3')).toBeInTheDocument();
    rerender(<GuidedSeriesAccountMatches {...props} documents={documents.slice(0, 30)} />);
    expect(navigation().getByText('Page 2 of 2')).toBeInTheDocument();
    expect(screen.getByText(/Showing 26–30/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '50' } });
    expect(navigation().getByText('Page 1 of 1')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Rows per page'), { target: { value: '100' } });
    expect(screen.getByText(/Showing 1–30/)).toBeInTheDocument();
  });
});
