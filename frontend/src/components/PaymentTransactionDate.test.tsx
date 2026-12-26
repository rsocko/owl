import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import PaymentTransactionDate from './PaymentTransactionDate';

describe('PaymentTransactionDate', () => {
  it.each([
    ['2026-10-20', 'On due date', 'neutral'],
    ['2026-10-13', '7 days before due date', 'neutral'],
    ['2026-10-28', '8 days after due date', 'caution'],
    ['2026-11-19', '30 days after due date', 'caution'],
    ['2026-09-19', '31 days before due date', 'distant'],
    ['2026-10-21', '1 day after due date', 'neutral'],
  ])('shows %s relative to the due date', (value, label, tone) => {
    render(<PaymentTransactionDate value={value} dueDate="2026-10-20" documentDate="2026-10-01" />);
    expect(screen.getByText(label)).toHaveClass(tone);
  });

  it('uses the document date when the due date is absent, across a daylight saving transition', () => {
    render(<PaymentTransactionDate value="2026-03-09" documentDate="2026-03-07" />);
    expect(screen.getByText('2 days after document date')).toHaveClass('neutral');
  });

  it.each([
    [null, '2026-10-20'],
    ['2026-10-18', null],
    ['2026-02-30', '2026-10-20'],
    ['2026-10-18', 'invalid'],
  ])('does not invent proximity for missing or invalid dates', (value, dueDate) => {
    render(<PaymentTransactionDate value={value} dueDate={dueDate} />);
    expect(screen.getByText('Date proximity unavailable')).toHaveClass('neutral');
  });
});
