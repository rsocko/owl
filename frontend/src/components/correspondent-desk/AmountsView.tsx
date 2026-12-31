import { Link } from 'react-router-dom';
import { humanize, type ActivityBill, type CoverageOccurrence, type DocumentSeries, type SourceDocument } from '../../lib/documentSources';
import { SeriesIcon } from '../SeriesIcon';
import { BillFlag, PaidStamp, type DeskContext } from './DocumentMarks';
import { amountValue, billFor, money, monthLabel, sameAmount } from './model';

const POINTS = 8;

interface Point {
  key: string;
  month: string;
  document?: SourceDocument;
  value: number | null;
  note: string;
}

function points(series: DocumentSeries, occurrences: CoverageOccurrence[], context: DeskContext): Point[] {
  const members: Point[] = series.document_ids.map((id) => context.documents.get(id))
    .filter((item): item is SourceDocument => Boolean(item))
    .map((document) => {
      const value = amountValue(document);
      const read = context.desk?.amount_states[String(document.id)];
      return {
        key: `document:${document.id}`, month: document.created?.slice(0, 7) ?? '', document, value,
        note: value != null ? '' : read === 'suggested' ? 'Check amount' : read === 'none' ? 'No amount' : context.desk ? 'Amount not extracted' : 'Unavailable',
      };
    });
  const gaps: Point[] = occurrences.filter((item) => item.state === 'missing')
    .map((item) => ({ key: item.id, month: item.due_start.slice(0, 7), value: null, note: 'Missing' }));
  return [...members, ...gaps].sort((a, b) => a.month.localeCompare(b.month) || a.key.localeCompare(b.key)).slice(-POINTS);
}

function insight(values: Point[], context: DeskContext) {
  const currencies = new Set(values.map((point) => point.document?.document_currency?.toUpperCase() || context.defaultCurrency));
  if (currencies.size > 1) return 'These amounts use more than one currency, so they are not compared.';
  if (values.length < 2) return 'Not enough amounts to compare.';
  const [previous, last] = values.slice(-2);
  const currency = [...currencies][0] ?? null;
  const change = (last.value ?? 0) - (previous.value ?? 0);
  const average = values.reduce((sum, point) => sum + (point.value ?? 0), 0) / values.length;
  return `${monthLabel(last.month)} is ${money(Math.abs(change), currency, context.defaultCurrency)} ${change < 0 ? 'lower' : 'higher'} than ${monthLabel(previous.month)}. Average of the ${values.length} amounts shown: ${money(average, currency, context.defaultCurrency)}.`;
}

export default function AmountsView({ series, occurrences, context, receipts, onRead, onLink, busy }: {
  series: DocumentSeries[];
  occurrences: CoverageOccurrence[];
  context: DeskContext;
  /** Receipts that are not linked to any bill yet. */
  receipts: SourceDocument[];
  onRead: (documentIds: number[]) => void;
  onLink: (bill: ActivityBill, receipt: SourceDocument) => void;
  busy: boolean;
}) {
  const charts = series.map((item) => ({ item, data: points(item, occurrences.filter((occurrence) => occurrence.series_id === item.id), context) }))
    .filter((chart) => chart.data.some((point) => point.document));
  if (!charts.length) return <p className="desk-note">Amounts are compared within a reviewed series. There are no series documents to compare yet.</p>;
  return <>
    <div className="desk-amounts">
      {charts.map(({ item, data }) => {
        const values = data.filter((point) => point.value != null);
        const max = Math.max(...values.map((point) => Math.abs(point.value ?? 0)), 1);
        const unread = data.filter((point) => point.note === 'Amount not extracted' && point.document);
        return <article className="desk-chart" key={item.id}>
          <h3><SeriesIcon series={item} />{' '}<Link to={`/coverage/series/${encodeURIComponent(item.id)}`}>{item.name}</Link></h3>
          <p className="desk-note">{humanize(item.kind)} amounts</p>
          <p className="desk-insight">{insight(values, context)}</p>
          {unread.length ? <p className="desk-note">{unread.length} {unread.length === 1 ? 'document has' : 'documents have'} no saved amount or successful metadata extraction result, so {unread.length === 1 ? 'it is' : 'they are'} left out of the average.{' '}
            <button type="button" className="activity-document-link" aria-label={`Extract ${unread.length} amounts for ${item.name}`} onClick={() => onRead(unread.map((point) => point.document!.id))}>Extract {unread.length} {unread.length === 1 ? 'amount' : 'amounts'}</button></p> : null}
          <ol className="desk-columns">
            {data.map((point) => {
              const document = point.document;
              const bill = document ? billFor(context.bills, document.id) : undefined;
              const possible = bill && !bill.receipt_document_ids.length ? receipts.find((receipt) => sameAmount(receipt, bill)) : undefined;
              const label = point.value != null && document ? money(point.value, document.document_currency ?? null, context.defaultCurrency) : point.note;
              const body = <>
                <span className={`desk-value${point.value == null ? ' muted' : ''}`}>{label}</span>
                <span aria-hidden="true" className={`desk-bar${point.value != null ? '' : point.note === 'Missing' ? ' empty' : ' unknown'}`}
                  style={point.value != null ? { height: `${Math.round(24 + (96 * Math.abs(point.value)) / max)}px` } : undefined}>{point.value == null && point.note !== 'Missing' ? '?' : ''}</span>
              </>;
              return <li key={point.key}>
                {document ? <button type="button" className="desk-bar-button" aria-label={`Preview ${document.title} amount: ${label}`} onClick={() => context.onPreview(document)}>{body}</button>
                  : <div className="desk-bar-button">{body}</div>}
                <span className="desk-month">{monthLabel(point.month)}</span>
                {bill?.receipt_document_ids.length ? <span className="desk-slip">Receipt</span>
                  : possible ? <button type="button" className="desk-slip open" disabled={busy} aria-label={`Link receipt ${possible.title} to ${bill!.title}`} onClick={() => onLink(bill!, possible)}>Receipt?</button>
                    : bill ? <span className="desk-slip none">No receipt</span> : null}
                {document ? <BillFlag documentId={document.id} context={context} /> : null}
                {document ? <PaidStamp documentId={document.id} context={context} /> : null}
              </li>;
            })}
          </ol>
        </article>;
      })}
    </div>
    <p className="desk-note">Amounts are read from each document. Check the page before relying on one; a receipt does not by itself confirm payment.</p>
  </>;
}
