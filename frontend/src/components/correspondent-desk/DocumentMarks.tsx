import { Paperclip } from 'lucide-react';
import { Link } from 'react-router-dom';
import { endpoints } from '../../lib/api';
import { formatDate, type AcquisitionSource, type ActivityBill, type CorrespondentActivity, type CorrespondentDesk, type SourceDocument } from '../../lib/documentSources';
import { amountInfo, billFor, isOpenBill, money, paymentLinks } from './model';

export interface DeskContext {
  documents: Map<number, SourceDocument>;
  bills: ActivityBill[];
  activity: CorrespondentActivity | null;
  desk: CorrespondentDesk | null;
  defaultCurrency: string | null;
  showAmounts: boolean;
  justPaid: number | null;
  acquisitionSources: AcquisitionSource[];
  onPreview: (document: SourceDocument) => void;
  /** Bring the To do entry for an action or period into view. */
  onFocusTodo: (itemId: string) => void;
}

export function PaidStamp({ documentId, context }: { documentId: number; context: DeskContext }) {
  const bill = billFor(context.bills, documentId);
  if (!bill || isOpenBill(bill)) return null;
  return <span className={`desk-paid${context.justPaid === bill.action_id ? ' fresh' : ''}`}>Paid</span>;
}

export function AmountStamp({ document, context }: { document: SourceDocument; context: DeskContext }) {
  if (!context.showAmounts) return null;
  const amount = amountInfo(document, context.desk, context.defaultCurrency);
  if (!amount || amount.kind === 'none') return null;
  return <span className={`desk-stamp${amount.kind === 'amount' ? '' : ' unread'}`}>
    {amount.kind === 'amount' ? amount.text : amount.kind === 'check' ? 'Check amount' : 'Not read'}
  </span>;
}

export function Paper({ documentId }: { documentId: number }) {
  return <img className="desk-paper" src={endpoints.statements.documentThumb(String(documentId))} alt="" loading="lazy" />;
}

export function BillFlag({ documentId, context }: { documentId: number; context: DeskContext }) {
  const bill = billFor(context.bills, documentId);
  if (!bill || !isOpenBill(bill)) return null;
  const amount = bill.amount != null ? money(bill.amount, bill.currency, context.defaultCurrency) : null;
  const text = `Pay${amount ? ` ${amount}` : ''}${bill.due_date ? ` by ${formatDate(bill.due_date)}` : ''}`;
  return <button type="button" className="desk-flag pay" aria-label={`${text}: ${bill.title}, show in To do`}
    onClick={() => context.onFocusTodo(`action:${bill.action_id}`)}>{text}</button>;
}

export function PaymentLinks({ documentId, context }: { documentId: number; context: DeskContext }) {
  return <>{paymentLinks(context.activity, documentId).map((link) => <Link key={link.label} className="desk-flag" to={link.to}>{link.label}</Link>)}</>;
}

export function ReceiptClip({ documentId, context }: { documentId: number; context: DeskContext }) {
  const bill = billFor(context.bills, documentId);
  const receipts = (bill?.receipt_document_ids ?? []).map((id) => context.documents.get(id))
    .filter((item): item is SourceDocument => Boolean(item));
  if (!bill || !receipts.length) return null;
  return <button type="button" className="desk-clip" aria-label={`Preview receipt for ${bill.title}`} onClick={() => context.onPreview(receipts[0])}>
    <Paperclip size={13} aria-hidden="true" />{receipts.length > 1 ? `${receipts.length} receipts` : 'Receipt'}
  </button>;
}
