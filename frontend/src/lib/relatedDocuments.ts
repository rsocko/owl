export interface RelatedDocumentMetadata {
  title: string;
  created?: string | null;
  document_date?: string | null;
  document_type_name?: string | null;
  correspondent_name?: string | null;
  correspondent?: string | null;
  amount?: string | number | null;
  currency?: string | null;
  invoice_number?: string | null;
}

export function documentDay(value?: string | null): number | null {
  const day = value?.slice(0, 10);
  if (!day || !/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const parsed = Date.parse(`${day}T00:00:00Z`);
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === day ? parsed : null;
}

export function documentAmount(value?: string | number | null): number | null {
  if (value == null || (typeof value === 'string' && !value.trim())) return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

export function documentGap(related: RelatedDocumentMetadata, current: RelatedDocumentMetadata) {
  const relatedDay = documentDay(related.document_date || related.created);
  const currentDay = documentDay(current.document_date || current.created);
  if (relatedDay === null || currentDay === null) return null;
  const receipt = (item: RelatedDocumentMetadata) => /\breceipts?\b/i.test(item.document_type_name || '');
  const invoice = (item: RelatedDocumentMetadata) => /\b(invoices?|bills?)\b/i.test(item.document_type_name || '');
  const paymentPair = (receipt(related) && invoice(current)) || (invoice(related) && receipt(current));
  const days = Math.round((relatedDay - currentDay) / 86_400_000);
  const receiptDays = invoice(related) && receipt(current) ? -days : days;
  const severe = paymentPair && receiptDays <= -60;
  const reference = invoice(current) ? 'invoice' : 'current document';
  return {
    days,
    tone: severe ? 'before' : Math.abs(days) >= 60 ? 'long' : 'normal',
    label: severe ? `Receipt ${Math.abs(receiptDays)} days before invoice`
      : `${Math.abs(days)} days ${days < 0 ? 'before' : 'after'} ${reference}`,
  };
}

export function relationshipTone(value: string): string {
  if (value === 'payment_evidence') return 'payment';
  if (value === 'possible_duplicate') return 'duplicate';
  if (value === 'supersedes' || value === 'follows') return 'lifecycle';
  if (value === 'series_membership' || value === 'same_sequence') return 'series';
  return 'related';
}
