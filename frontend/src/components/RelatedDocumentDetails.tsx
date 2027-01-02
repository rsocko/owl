import { Check, CircleHelp } from 'lucide-react';
import { Tooltip, TooltipProvider } from './ui';
import type { RelationshipChoice } from '../lib/relationshipChoices';
import { documentAmount, documentDay, documentGap, relationshipTone, type RelatedDocumentMetadata } from '../lib/relatedDocuments';
import { formatDocumentCurrency } from '../lib/currency';
import { useCurrencySettings } from './CurrencySettings';

export function RelationshipSwatch({ value, label }: { value: RelationshipChoice; label: string }) {
  return <span className={`related-relationship-option tone-${relationshipTone(value)}`}>
    <span className={`related-relationship-swatch tone-${relationshipTone(value)}`} aria-hidden="true" />
    {label}
  </span>;
}

const normalized = (value?: string | null) => value?.trim().toLowerCase() || '';

export function DocumentTypeBadge({ document }: { document: RelatedDocumentMetadata }) {
  return <span className="related-document-type">{document.document_type_name || 'Type not set'}</span>;
}

export function RelatedDocumentDetails({
  document, current, reasons = [],
}: { document: RelatedDocumentMetadata; current: RelatedDocumentMetadata; reasons?: string[] }) {
  const amount = documentAmount(document.amount);
  const currentAmount = documentAmount(current.amount);
  const { defaultCurrency } = useCurrencySettings();
  const currency = document.currency?.trim().toUpperCase() || '';
  const currentCurrency = current.currency?.trim().toUpperCase() || '';
  const currencyMatches = Boolean(currency || defaultCurrency)
    && (currency || defaultCurrency) === (currentCurrency || defaultCurrency);
  const formattedAmount = formatDocumentCurrency(document.amount, currency, defaultCurrency);
  const date = document.document_date || document.created;
  const day = documentDay(date);
  const currentDay = documentDay(current.document_date || current.created);
  const correspondent = document.correspondent_name;
  const currentCorrespondent = current.correspondent_name || current.correspondent;
  const gap = documentGap(document, current);
  const check = (field: string, matches: boolean) => matches
    ? <Check size={14} className="related-exact-match" role="img" aria-label={`${field} matches current document`} /> : null;
  return <>
    <span className="related-correspondent">
      {correspondent || 'Correspondent not set'}
      {check('Correspondent', Boolean(normalized(correspondent) && normalized(correspondent) === normalized(currentCorrespondent)))}
    </span>
    <div className="related-document-fields">
      {formattedAmount !== null ? <span><span className="related-field-label">Amount</span>
        {formattedAmount}
        {check('Amount', currencyMatches && amount !== null && ((currentAmount !== null && amount === currentAmount) || reasons.includes('amount_match')))}
        {reasons.includes('amount_close') && !reasons.includes('amount_match')
          ? <span className="related-field-label">Similar amount</span>
          : null}
      </span> : null}
      <span><span className="related-field-label">{!document.document_date && document.created ? 'Created date' : 'Date'}</span>
        {day === null ? 'Date unavailable' : new Date(day).toLocaleDateString(undefined, { timeZone: 'UTC' })}
        {check('Date', day !== null && day === currentDay)}
      </span>
      {document.invoice_number ? <span><span className="related-field-label">Invoice</span>
        {document.invoice_number}
        {check('Invoice number', Boolean(normalized(document.invoice_number)
          && ((normalized(current.invoice_number) && normalized(document.invoice_number) === normalized(current.invoice_number))
            || reasons.includes('invoice_number_match'))))}
      </span> : null}
    </div>
    {gap && gap.days !== 0 ? <span className={`related-date-gap is-${gap.tone}`}>
      {gap.tone === 'before' ? <strong>Before invoice: </strong> : gap.tone === 'long' ? <strong>Long gap: </strong> : null}
      {gap.label}
    </span> : null}
    {reasons.includes('payment_date_far_before_invoice') || reasons.includes('payment_date_before_invoice_over_30_days')
      ? <p className="intake-related-warning">Payment document predates the bill by more than {reasons.includes('payment_date_far_before_invoice') ? '90' : '30'} days. Check the dates and whether this is a prepayment before linking.</p>
      : null}
  </>;
}

export function RelationshipConfidence({ confidence, reasons }: { confidence: number; reasons: string[] }) {
  const score = Math.max(0, Math.min(1, confidence));
  const level = score >= 0.8 ? 'high' : score >= 0.6 ? 'medium' : 'low';
  return <details className={`related-confidence ${level}`}>
    <summary aria-label={`Match confidence ${Math.round(score * 100)} percent`}>
      {Math.round(score * 100)}%
    </summary>
    <div>{reasons.length ? reasons.map((reason) => <span key={reason}>{reason.replaceAll('_', ' ')}</span>) : <span>No matching evidence supplied.</span>}</div>
  </details>;
}

export function SuggestionHelp() {
  return <TooltipProvider><Tooltip label="Potential matches from correspondent, document type, account, references and obligation signals. Check the dates and fields before linking.">
    <button type="button" className="related-help" aria-label="About document suggestions" onClick={(event) => event.preventDefault()}>
      <CircleHelp size={16} />
    </button>
  </Tooltip></TooltipProvider>;
}
