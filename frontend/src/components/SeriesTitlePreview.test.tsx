import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { DocumentExpectation, SeriesTitleReview } from '../lib/documentSources';
import SeriesTitlePreview from './SeriesTitlePreview';

const mocks = vi.hoisted(() => ({ preview: vi.fn(), apply: vi.fn() }));
vi.mock('../lib/api', () => ({ endpoints: { documentSources: { previewTitleReview: mocks.preview, applyTitleReview: mocks.apply } } }));

it('requires explicit choices and retains them if applying fails', async () => {
  const schedule: DocumentExpectation = {
    id: 's', source_correspondent_id: 1, name: 'Taxes', kind: 'statement',
    expectation_mode: 'irregular', status: 'confirmed', importance: 'routine', monitoring_mode: 'none',
    grace_period_days: 0, evidence: { source: 'user', reason_codes: [], sample_size: 0 },
    title_convention: { template: '{subject} - {tag_form}', date_basis: 'document_date' },
  };
  const review: SeriesTitleReview = {
    matched_document_count: 1, accepted_exceptions: [], expectation_updated_at: 'revision',
    membership_revision: 1, writes_enabled: true,
    findings: [{
      preview_id: 'signed', operation: { document_id: 1, expected: { title: 'Old' } },
      proposed: { title: 'Old' }, violations: ['title_missing_fields'], unresolved_violations: ['title_missing_fields'],
      missing_title_fields: ['subject', 'tag_form'],
      title_resolution: { template: '{subject} - {tag_form}', values: {}, choices: { subject: ['Avery', 'Quinn'], tag_form: ['1099', 'W-2'] } },
    }],
  };
  mocks.preview.mockResolvedValue(review);
  mocks.apply.mockResolvedValue({ results: [{ document_id: 1, status: 'failed', message: 'Try again' }] });
  render(<SeriesTitlePreview schedule={schedule} seriesName="Taxes" documents={[]} memberCount={1} onPreview={vi.fn()} autoOpen />);
  const checkbox = await screen.findByLabelText('Select document 1');
  expect(checkbox).toBeDisabled();
  fireEvent.change(screen.getByLabelText('Choose subject'), { target: { value: 'Avery' } });
  fireEvent.change(screen.getByLabelText('Choose tag form'), { target: { value: 'W-2' } });
  expect(screen.getByText('Avery - W-2')).toBeInTheDocument();
  expect(checkbox).not.toBeChecked();
  fireEvent.click(checkbox);
  expect(screen.getByText('Ready')).toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: /Apply 1/ }));
  await waitFor(() => expect(mocks.apply).toHaveBeenCalledWith('s', expect.objectContaining({
    selections: [{ document_id: 1, preview_id: 'signed', title: 'Avery - W-2', title_choices: { subject: 'Avery', tag_form: 'W-2' } }],
  })));
  expect(await screen.findByText(/Failed: Try again/)).toBeInTheDocument();
  expect(screen.getByLabelText('Select document 1')).toBeChecked();
  expect(screen.getByLabelText('Choose subject')).toHaveValue('Avery');
});
