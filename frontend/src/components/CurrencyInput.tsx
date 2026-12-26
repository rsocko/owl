import { useState } from 'react';
import { formatDocumentCurrency } from '../lib/currency';
import { useCurrencySettings } from './CurrencySettings';

function sanitizeCurrencyInput(value: string, allowNegative: boolean) {
  const negative = allowNegative && value.trimStart().startsWith('-');
  const cleaned = value.replace(/[^0-9.]/g, '');
  const [whole = '', ...fractionParts] = cleaned.split('.');
  const numericValue = fractionParts.length ? `${whole}.${fractionParts.join('')}` : whole;
  return negative ? `-${numericValue}` : numericValue;
}

export default function CurrencyInput({
  value,
  onChange,
  label = 'Amount',
  disabled = false,
  allowNegative = false,
  currency,
  className,
  autoFocus = false,
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  disabled?: boolean;
  allowNegative?: boolean;
  currency?: string | null;
  className?: string;
  autoFocus?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const { defaultCurrency } = useCurrencySettings();

  return (
    <input
      aria-label={label}
      autoFocus={autoFocus}
      className={className}
      inputMode="decimal"
      value={focused ? value : formatDocumentCurrency(value, currency, defaultCurrency) || value}
      disabled={disabled}
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onChange={(event) => onChange(sanitizeCurrencyInput(event.target.value, allowNegative))}
    />
  );
}
