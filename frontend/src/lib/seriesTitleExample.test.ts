import { describe, expect, it } from 'vitest';
import { seriesSetupTitleError, seriesTitleExample } from './seriesTitleExample';

describe('seriesTitleExample', () => {
  it('renders repeated fields, illustrative metadata, and escaped braces', () => {
    expect(seriesTitleExample('{{{series}}} {period} {period} {document_type} {subject} {tag_form}', 'Checking', 'statement'))
      .toBe('{Checking} 2026-01 2026-01 Document type Subject Example');
  });

  describe('seriesSetupTitleError', () => {
    it.each(['', '{period} - {series}', '{{literal}} {document_date}'])('accepts %s', (template) => {
      expect(seriesSetupTitleError(template)).toBeNull();
    });

    it.each([
      ['{invoice_number}', 'Unsupported placeholder'],
      ['{tag_form}', 'Unsupported placeholder'],
      ['{period!r}', 'Unsupported placeholder'],
      ['{period:>10}', 'Unsupported placeholder'],
      ['{period', 'matching braces'],
      ['period}', 'matching braces'],
      ['{{period}}', 'at least one'],
    ])('rejects %s', (template, message) => {
      expect(seriesSetupTitleError(template)).toContain(message);
    });
  });

  it('keeps unknown fields visible', () => {
    expect(seriesTitleExample('{period} - {unknown}', 'Checking', 'statement')).toBe('2026-01 - {unknown}');
  });

  it('uses a year for an annual period without changing the document date', () => {
    expect(seriesTitleExample('{period} - {document_date}', 'Checking', 'statement', undefined, true))
      .toBe('2026 - 2026-01-31');
  });
});
