import { render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import AsyncKpiValue from './AsyncKpiValue';

vi.mock('@number-flow/react', () => ({
  default: ({ value, className }: { value: number; className: string }) =>
    <span data-testid="number-flow" className={className}>{value}</span>,
}));

it('retains the number element for same-source updates but not a new source', () => {
  const metric = (sourceId: number, value: number | null) =>
    <AsyncKpiValue key={sourceId} value={value} fallback="—" fallbackLabel="Loading" />;
  const { container, rerender } = render(metric(1, 42));
  const number = screen.getByTestId('number-flow');
  expect(container.querySelector('.async-kpi-sr-only')).toHaveTextContent('42');

  rerender(metric(1, null));
  expect(screen.getByText('Loading')).toBeInTheDocument();
  expect(number).toHaveClass('async-kpi-number-hidden');
  rerender(metric(1, 43));
  expect(screen.getByTestId('number-flow')).toBe(number);
  expect(number).not.toHaveClass('async-kpi-number-hidden');
  expect(container.querySelector('.async-kpi-sr-only')).toHaveTextContent('43');

  rerender(metric(2, null));
  expect(screen.queryByTestId('number-flow')).toBeNull();
  expect(screen.getByText('Loading')).toBeInTheDocument();
});
