import { render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RelatedDocumentDetails } from './RelatedDocumentDetails';
import { documentGap } from '../lib/relatedDocuments';
import { CurrencySettingsProvider } from './CurrencySettings';
import { endpoints } from '../lib/api';

describe('related document fields', () => {
  it('uses the saved default unless a document specifies a different currency', async () => {
    const get = vi.spyOn(endpoints.currencySettings, 'get').mockResolvedValue({ default_currency: 'EUR' });
    const { unmount } = render(<CurrencySettingsProvider>
      <RelatedDocumentDetails document={{ title: 'Receipt', amount: 0 }}
        current={{ title: 'Invoice', amount: 0 }} />
      <RelatedDocumentDetails document={{ title: 'US receipt', amount: 12, currency: 'USD' }}
        current={{ title: 'Invoice', amount: 0 }} />
    </CurrencySettingsProvider>);
    expect(await screen.findByText('€0.00')).toBeInTheDocument();
    expect(screen.getByText('$12.00')).toBeInTheDocument();
    unmount();
    get.mockRestore();
  });

  it.each([
    ['2026-01-01', '2026-03-01', 'normal', -59],
    ['2026-01-01', '2026-03-02', 'before', -60],
    ['2026-03-01', '2026-01-01', 'normal', 59],
    ['2026-03-02', '2026-01-01', 'long', 60],
  ])('highlights only gaps of 60+ days: %s vs %s', (receiptDate, invoiceDate, tone, days) => {
    expect(documentGap(
      { title: 'Receipt', document_type_name: 'Receipt', document_date: receiptDate },
      { title: 'Invoice', document_type_name: 'Invoice', document_date: invoiceDate },
    )).toMatchObject({ tone, days });
  });

  it('keeps before-invoice severity when viewing the receipt instead of the invoice', () => {
    expect(documentGap(
      { title: 'Invoice', document_type_name: 'Invoice', document_date: '2026-03-02' },
      { title: 'Receipt', document_type_name: 'Receipt', document_date: '2026-01-01' },
    )).toMatchObject({ tone: 'before', label: 'Receipt 60 days before invoice' });
  });

  it('shows exact field checks, including zero amounts, but does not infer invoice numbers from titles', () => {
    render(<RelatedDocumentDetails document={{
      title: 'Receipt INV-42', document_date: '2026-01-01', amount: '0.00',
      correspondent_name: 'Utility', invoice_number: 'INV-42',
    }} current={{ title: 'Invoice', document_date: '2026-01-01', amount: 0, correspondent: 'Utility', invoice_number: 'INV-42' }} />);
    expect(screen.getByLabelText('Amount matches current document')).toBeInTheDocument();
    expect(screen.getByLabelText('Date matches current document')).toBeInTheDocument();
    expect(screen.getByLabelText('Invoice number matches current document')).toBeInTheDocument();
    expect(screen.getByLabelText('Correspondent matches current document')).toBeInTheDocument();
    expect(screen.getByText('INV-42')).toBeInTheDocument();
  });

  it('does not mark close amounts or reference-only titles as exact fields, and rejects invalid dates', () => {
    render(<RelatedDocumentDetails document={{ title: 'Receipt INV-42', amount: '10.01', document_date: '2026-02-31' }}
      current={{ title: 'Invoice', amount: 10, invoice_number: 'INV-42', document_date: '2026-03-02' }}
      reasons={['amount_close', 'title_reference_match']} />);
    expect(screen.queryByLabelText('Amount matches current document')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Invoice number matches current document')).not.toBeInTheDocument();
    expect(screen.getByText('Date unavailable')).toBeInTheDocument();
    expect(documentGap({ title: 'Receipt', created: 'not a date' }, { title: 'Invoice', created: '2026-01-01' })).toBeNull();
  });

  it('does not mark equal numeric amounts as exact when supplied currencies differ', () => {
    render(<RelatedDocumentDetails document={{ title: 'Receipt', amount: 50, currency: 'EUR' }}
      current={{ title: 'Invoice', amount: 50, currency: 'USD' }} reasons={['amount_match']} />);
    expect(screen.getByText('€50.00')).toBeInTheDocument();
    expect(screen.queryByLabelText('Amount matches current document')).not.toBeInTheDocument();
  });

  it('omits blank amounts rather than displaying zero', () => {
    render(<RelatedDocumentDetails document={{ title: 'Receipt', amount: '  ' }}
      current={{ title: 'Invoice' }} />);
    expect(screen.queryByText('Amount')).not.toBeInTheDocument();
    expect(screen.queryByText('$0.00')).not.toBeInTheDocument();
  });
});
