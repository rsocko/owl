import { useState } from 'react';
import { endpoints } from '../../lib/api';
import { formatDate, type ActivityBill, type SeriesAnalysisResult, type SourceDocument } from '../../lib/documentSources';
import { Button } from '../ui';
import { AmountStamp, BillFlag, ExtractAmountButton, PaidStamp, Paper, PaymentLinks, ReceiptClip, type DeskContext } from './DocumentMarks';
import { amountInfo, isReceipt, money, sameAmount } from './model';

const PAGE_SIZE = 6;

export type LooseFilter = 'all' | 'receipts' | 'series' | 'unread';

export default function LoosePanel({ documents, seriesNames, context, standalone, excluded, suggestions, filter, onFilter, onStandalone, onLink, onRead, busy }: {
  /** Documents in no series that are not already attached to a bill as a receipt. */
  documents: SourceDocument[];
  seriesNames: Map<string, string>;
  context: DeskContext;
  standalone: Set<number>;
  excluded: Set<number>;
  suggestions: SeriesAnalysisResult['suggestions'];
  filter: LooseFilter;
  onFilter: (filter: LooseFilter) => void;
  onStandalone: (document: SourceDocument, value: boolean) => void;
  onLink: (bill: ActivityBill, receipt: SourceDocument, distinct: boolean) => void;
  onRead: (documentIds: number[]) => void;
  busy: boolean;
}) {
  const [query, setQuery] = useState('');
  const [type, setType] = useState('');
  const [page, setPage] = useState(0);
  const [linking, setLinking] = useState<{ documentId: number; actionId: string } | null>(null);
  const [distinctPayment, setDistinctPayment] = useState(false);
  const [found, setFound] = useState<Record<number, string>>({});
  const [checking, setChecking] = useState(false);

  const groups: Record<LooseFilter, SourceDocument[]> = {
    all: documents,
    receipts: documents.filter((item) => isReceipt(item) && !standalone.has(item.id) && !excluded.has(item.id)),
    series: documents.filter((item) => !isReceipt(item) && !excluded.has(item.id) && suggestions.some((suggestion) => suggestion.document_ids.includes(item.id))),
    unread: documents.filter((item) => amountInfo(item, context.desk, context.defaultCurrency)?.kind === 'unread'),
  };
  const active = groups[filter].length ? filter : 'all';
  const types = [...new Set(documents.map((item) => item.document_type ?? 'Unknown type'))].sort();
  const activeType = types.includes(type) ? type : '';
  const search = query.trim().toLowerCase();
  const matches = groups[active].filter((item) => (!activeType || (item.document_type ?? 'Unknown type') === activeType)
    && `${item.title} ${formatDate(item.created)} ${item.document_amount ?? ''}`.toLowerCase().includes(search));
  const lastPage = Math.max(0, Math.ceil(matches.length / PAGE_SIZE) - 1);
  const currentPage = Math.min(page, lastPage);
  const visible = matches.slice(currentPage * PAGE_SIZE, (currentPage + 1) * PAGE_SIZE);
  const labels: Record<LooseFilter, string> = { all: 'All', receipts: 'Receipts to match', series: 'Might belong to a series', unread: 'Amount not extracted' };

  function billChoices(receipt: SourceDocument) {
    return context.bills.filter((bill) => bill.document_id !== receipt.id)
      .sort((a, b) => Number(sameAmount(receipt, b)) - Number(sameAmount(receipt, a)));
  }

  async function suggest() {
    setChecking(true);
    const results = await Promise.all(visible.map(async (item): Promise<[number, string]> => {
      if (isReceipt(item)) {
        const bill = context.bills.find((entry) => sameAmount(item, entry));
        return [item.id, bill ? `Same amount as ${bill.title}` : 'No bill with this amount'];
      }
      try {
        const result = await endpoints.documentSources.seriesSuggestions(item.id);
        const candidate = result.candidates[0];
        if (candidate) return [item.id, `Looks like ${seriesNames.get(candidate.series_id) ?? 'an existing series'}`];
        if (suggestions.some((entry) => entry.document_ids.includes(item.id))) return [item.id, 'Possible new series'];
        return [item.id, result.limited ? 'Check was limited; nothing found' : 'No series pattern found'];
      } catch {
        return [item.id, 'Could not check this document'];
      }
    }));
    setFound((current) => ({ ...current, ...Object.fromEntries(results) }));
    setChecking(false);
  }

  return <>
    {documents.length ? <>
      <div className="desk-loose-search">
        <input type="search" aria-label="Search loose documents" placeholder="Search" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
        <select aria-label="Loose document type" value={activeType} onChange={(event) => { setType(event.target.value); setPage(0); }}>
          <option value="">All types</option>{types.map((item) => <option key={item} value={item}>{item}</option>)}
        </select>
      </div>
      <div className="desk-chips" role="group" aria-label="Loose document filter">
        {(Object.keys(labels) as LooseFilter[]).filter((key) => key === 'all' || groups[key].length).map((key) =>
          <button type="button" key={key} aria-pressed={active === key} onClick={() => { onFilter(key); setPage(0); }}>{labels[key]} <span>{groups[key].length}</span></button>)}
      </div>
      <div className="desk-loose-tools">
        {active === 'unread' ? <Button size="sm" onClick={() => onRead(groups.unread.slice(0, 50).map((item) => item.id))}>Extract amounts for {Math.min(50, groups.unread.length)}</Button> : null}
        <Button size="sm" disabled={checking || !visible.length} onClick={() => void suggest()}>{checking ? 'Checking…' : 'Suggest where these go'}</Button>
      </div>
    </> : null}
    {visible.length ? <ul className="desk-loose-list">
      {visible.map((item) => {
        const receipt = isReceipt(item);
        const choices = receipt ? billChoices(item) : [];
        const isStandalone = standalone.has(item.id);
        return <li key={item.id} className={checking ? 'scanning' : undefined}>
          <button type="button" className="desk-thumb" aria-label={`View ${item.title}`} onClick={() => context.onPreview(item)}>
            <Paper documentId={item.id} /><PaidStamp documentId={item.id} context={context} /><AmountStamp document={item} context={context} />
          </button>
          <div className="desk-loose-copy">
            <strong>{item.title}</strong>
            <small>{formatDate(item.created)} · {item.document_type ?? 'Unknown document type'}</small>
            <div className="desk-flags">
              <BillFlag documentId={item.id} context={context} />
              <PaymentLinks documentId={item.id} context={context} />
              <ReceiptClip documentId={item.id} context={context} />
              <ExtractAmountButton document={item} context={context} onRead={onRead} />
              {excluded.has(item.id) ? <span className="correspondents-status unmonitored">Not recurring</span>
                : isStandalone ? <><span className="correspondents-status neutral">Standalone · no bill expected</span>
                  <button type="button" className="activity-document-link" disabled={busy} aria-label={`Undo standalone for ${item.title}`} onClick={() => onStandalone(item, false)}>Undo</button></>
                  : receipt ? <><span className="correspondents-status review">To match</span>
                    {choices.length ? <button type="button" className="activity-document-link" disabled={busy} aria-label={`Link ${item.title} to a bill`}
                      onClick={() => { setDistinctPayment(false); setLinking({ documentId: item.id, actionId: String(choices[0].action_id) }); }}>Link to a bill</button> : null}
                    <button type="button" className="activity-document-link" disabled={busy || !context.desk} aria-label={`Mark ${item.title} standalone`} onClick={() => onStandalone(item, true)}>Mark standalone</button></> : null}
            </div>
            {linking?.documentId === item.id ? <div className="desk-link-bill">
              <label>Bill <select value={linking.actionId} onChange={(event) => setLinking({ documentId: item.id, actionId: event.target.value })}>
                {choices.map((bill) => <option key={bill.action_id} value={bill.action_id}>
                  {bill.title}{bill.amount != null ? ` · ${money(bill.amount, bill.currency, context.defaultCurrency)}` : ''}{sameAmount(item, bill) ? ' · same amount' : ''}{bill.status === 'completed' ? ' · paid' : ''}
                </option>)}
              </select></label>
              <label><input type="checkbox" checked={distinctPayment} onChange={(event) => setDistinctPayment(event.target.checked)} />
                This is a separate payment, not another document for an already recorded payment.</label>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => {
                const bill = choices.find((entry) => String(entry.action_id) === linking.actionId);
                if (bill) onLink(bill, item, distinctPayment);
                setLinking(null);
              }}>Link receipt</Button>
              <Button size="sm" onClick={() => setLinking(null)}>Cancel</Button>
              <p className="desk-note">Linking records evidence. It does not mark the bill paid.</p>
            </div> : null}
            {found[item.id] ? <p className="desk-found" role="status">{found[item.id]}</p> : null}
          </div>
        </li>;
      })}
    </ul> : <p className="desk-note">{documents.length ? 'Nothing matches these filters.' : 'Every document is in a series or attached to a bill.'}</p>}
    {matches.length > PAGE_SIZE ? <nav className="desk-pager" aria-label="Loose document pages">
      <Button size="sm" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Previous</Button>
      <span role="status">{currentPage * PAGE_SIZE + 1}–{Math.min(matches.length, (currentPage + 1) * PAGE_SIZE)} of {matches.length}</span>
      <Button size="sm" disabled={currentPage === lastPage} onClick={() => setPage(currentPage + 1)}>Next</Button>
    </nav> : null}
  </>;
}
