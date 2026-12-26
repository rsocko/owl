import type { ReactNode } from 'react';
import { formatTransactionDate } from '../lib/dateTime';

function calendarDay(value?: string | null): number | null {
  const match = value?.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const date = new Date(0);
  date.setUTCFullYear(year, month - 1, day);
  date.setUTCHours(0, 0, 0, 0);
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return null;
  return date.getTime() / 86_400_000;
}

export default function PaymentTransactionDate({
  value,
  dueDate,
  documentDate,
  children,
}: {
  value?: string | null;
  dueDate?: string | null;
  documentDate?: string | null;
  children?: ReactNode;
}) {
  const transactionDay = calendarDay(value);
  const reference = dueDate ? 'due date' : 'document date';
  const referenceDay = calendarDay(dueDate || documentDate);
  const difference = transactionDay == null || referenceDay == null ? null : transactionDay - referenceDay;
  const distance = difference == null ? null : Math.abs(difference);
  const tone = distance == null || distance <= 7 ? 'neutral' : distance <= 30 ? 'caution' : 'distant';
  const label = difference == null
    ? 'Date proximity unavailable'
    : difference === 0
      ? `On ${reference}`
      : `${distance} ${distance === 1 ? 'day' : 'days'} ${difference < 0 ? 'before' : 'after'} ${reference}`;

  return (
    <>
      {formatTransactionDate(value)}
      {children}
      <span className={`payment-date-proximity ${tone}`}>{label}</span>
    </>
  );
}
