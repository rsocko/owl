const USD_FORMATTER = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

export function formatUsdCurrency(value: unknown) {
  if (value == null || value === '') return '';
  if (typeof value !== 'string' && typeof value !== 'number') return '';

  const numericValue = typeof value === 'number'
    ? value
    : Number(value.replaceAll(',', '').replaceAll('$', ''));
  return Number.isFinite(numericValue) ? USD_FORMATTER.format(numericValue) : '';
}

export function formatDocumentCurrency(
  value: string | number | null | undefined,
  currency: string | null | undefined,
  defaultCurrency: string | null,
): string | null {
  if (value == null || value === '' || (!currency?.trim() && !defaultCurrency)) return null;
  const cleaned = typeof value === 'string' ? value.replaceAll(',', '').replaceAll('$', '').trim() : value;
  if (cleaned === '') return null;
  const numeric = typeof cleaned === 'number' ? cleaned : Number(cleaned);
  if (!Number.isFinite(numeric)) return null;
  const code = currency?.trim().toUpperCase() || defaultCurrency;
  if (!code) return null;
  if (!/^[A-Z]{3}$/.test(code)) return `${numeric.toLocaleString()} (${code})`;
  return new Intl.NumberFormat(undefined, { style: 'currency', currency: code }).format(numeric);
}
