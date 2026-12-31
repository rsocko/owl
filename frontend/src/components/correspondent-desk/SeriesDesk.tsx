import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import * as Popover from '@radix-ui/react-popover';
import { Info } from 'lucide-react';
import { formatDate, humanize, type CoverageOccurrence, type DocumentSeries, type DocumentSource, type SeriesAnalysisResult } from '../../lib/documentSources';
import { scheduleLink, seriesHealth } from '../../lib/correspondentWorkspace';
import { SeriesIcon } from '../SeriesIcon';
import { Button, Tooltip, TooltipProvider } from '../ui';
import { AmountStamp, BillFlag, ExtractAmountButton, PaidStamp, Paper, PaymentLinks, ReceiptClip, type DeskContext } from './DocumentMarks';
import { billFor, isOpenBill, periodDocumentId, periodLabel, periodState, recentPeriods, statementDirective } from './model';
import '../../styles/coverage-timeline.css';

const PERIOD_COUNT = 6;
const occurrenceLink = (item: CoverageOccurrence) => `/coverage?occurrence=${encodeURIComponent(item.id)}`;
const seriesLink = (id: string) => `/coverage/series/${encodeURIComponent(id)}`;
const periodLink = (item: CoverageOccurrence) => `${seriesLink(item.series_id)}?${new URLSearchParams({ period: item.period_key, period_due: item.due_start })}`;

type Suggestion = SeriesAnalysisResult['suggestions'][number];

function directiveFor(series: DocumentSeries, item: CoverageOccurrence) {
  if (item.state !== 'due_soon' || item.pending_document_id != null) return null;
  const source = series.schedule?.acquisition;
  return source ? statementDirective(source) : null;
}

function SeriesHeading({ series, stack = false }: { series: DocumentSeries; stack?: boolean }) {
  const titleRef = useRef<HTMLAnchorElement>(null);
  const [truncated, setTruncated] = useState(false);

  useEffect(() => {
    const title = titleRef.current;
    if (!stack || !title) return;
    const update = () => setTruncated(title.scrollHeight > title.clientHeight || title.scrollWidth > title.clientWidth);
    update();
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(update);
    observer?.observe(title);
    window.addEventListener('resize', update);
    document.fonts?.addEventListener('loadingdone', update);
    return () => {
      observer?.disconnect();
      window.removeEventListener('resize', update);
      document.fonts?.removeEventListener('loadingdone', update);
    };
  }, [series.name, stack]);

  if (stack) return <h3 className="desk-stack-heading">
    <SeriesIcon series={series} />
    <TooltipProvider><Tooltip label={series.name}>
      <Link ref={titleRef} className="desk-stack-title" to={seriesLink(series.id)}>{series.name}</Link>
    </Tooltip></TooltipProvider>
    {truncated ? <Popover.Root>
      <Popover.Trigger asChild><button type="button" className="desk-title-disclosure" aria-label={`Show full series title: ${series.name}`}><Info size={16} aria-hidden="true" /></button></Popover.Trigger>
      <Popover.Portal><Popover.Content className="desk-title-popover" sideOffset={5} align="end">{series.name}</Popover.Content></Popover.Portal>
    </Popover.Root> : null}
  </h3>;
  return <h3><SeriesIcon series={series} />{' '}<Link to={seriesLink(series.id)}>{series.name}</Link></h3>;
}

function SeriesCopy({ source, series, occurrences, coverageError, coverageLoading, context, showHeading = true }: {
  source: DocumentSource;
  series: DocumentSeries;
  occurrences: CoverageOccurrence[];
  coverageError: string | null;
  coverageLoading: boolean;
  context: DeskContext;
  showHeading?: boolean;
}) {
  const latest = [...context.documents.values()].find((document) => series.document_ids.includes(document.id));
  return <div className="desk-series-copy">
    {showHeading ? <SeriesHeading series={series} /> : null}
    <p>{humanize(series.kind)} · {series.document_ids.length} reviewed members{series.discriminator ? ` · ${series.discriminator}` : ''}</p>
    <div className="correspondents-series-health">{seriesHealth(source, series, occurrences, coverageError, coverageLoading).map((label) => <span key={label.text} className={`correspondents-status ${label.tone}`}>{label.text}</span>)}</div>
    {latest ? <p>Latest: <button type="button" className="activity-document-link" aria-label={`Preview ${latest.title}, ${formatDate(latest.created)}`} onClick={() => context.onPreview(latest)}>{formatDate(latest.created)}</button></p> : null}
  </div>;
}

function SeriesActions({ series, context, ready, onRead, showExtract = false }: { series: DocumentSeries; context: DeskContext; ready?: CoverageOccurrence; onRead: (ids: number[]) => void; showExtract?: boolean }) {
  const members = series.document_ids.map((id) => context.documents.get(id)).filter((item) => item !== undefined);
  const latest = [...context.documents.values()].find((document) => series.document_ids.includes(document.id));
  const flagged = members.filter((document) => {
    const bill = billFor(context.bills, document.id);
    return bill && isOpenBill(bill);
  });
  return <div className="desk-series-actions">
    <div className="desk-flags">
      {flagged.slice(0, 2).map((document) => <BillFlag key={document.id} documentId={document.id} context={context} />)}
      {members.map((document) => <PaymentLinks key={document.id} documentId={document.id} context={context} />)}
      {ready ? <button type="button" className="desk-flag ready" onClick={() => context.onFocusTodo(`coverage:${ready.id}`)}>{directiveFor(series, ready)}: {periodLabel(ready)}</button> : null}
      {showExtract && latest ? <ExtractAmountButton document={latest} context={context} onRead={onRead} /> : null}
    </div>
    <p className="desk-series-links"><Link to={seriesLink(series.id)}>Coverage periods</Link> · <Link to={scheduleLink(series.id)}>{series.schedule ? 'Review series settings' : 'Configure schedule'}</Link></p>
  </div>;
}

function Stack({ series, context, documentsLoading, documentsError }: { series: DocumentSeries; context: DeskContext; documentsLoading: boolean; documentsError: boolean }) {
  const latest = [...context.documents.values()].find((document) => series.document_ids.includes(document.id));
  const depth = Math.min(3, Math.max(1, Math.ceil(series.document_ids.length / 3)));
  return <div className="desk-stack-wrap">
    <Link className="desk-stack" to={seriesLink(series.id)} aria-label={`Open ${series.name} series`} data-depth={depth}>
      {latest || documentsLoading ? Array.from({ length: 3 }, (_, index) => <span key={index} className="desk-sheet" aria-hidden="true" />) : null}
      {latest ? <><Paper documentId={latest.id} showLoading /><PaidStamp documentId={latest.id} context={context} /><AmountStamp document={latest} context={context} /></>
        : documentsLoading ? <span className="desk-paper-frame loading" role="status" aria-label={`Loading documents for ${series.name}`} />
          : <span className="desk-ghost">{documentsError ? 'Documents unavailable' : 'No preview available'}</span>}
    </Link>
    {latest ? <ReceiptClip documentId={latest.id} context={context} /> : null}
  </div>;
}

function Ticks({ series, occurrences, context }: { series: DocumentSeries; occurrences: CoverageOccurrence[]; context: DeskContext }) {
  const periods = recentPeriods(occurrences, PERIOD_COUNT);
  if (!periods.length) return <p className="desk-note">No evaluated periods to show.</p>;
  return <ul className="desk-ticks" aria-label={`Recent periods for ${series.name}`}>
    {periods.map((item) => {
      const state = periodState(item);
      const documentId = periodDocumentId(item);
      const bill = documentId != null ? billFor(context.bills, documentId) : undefined;
      const note = `${periodLabel(item)}: ${state.text}${bill && isOpenBill(bill) ? '. Payment due' : ''}`;
      return <li key={item.id}><Link className={`desk-tick coverage-timeline-state ${state.tone}${state.possible ? ' candidate' : ''}${state.possible || state.multiple ? ' has-review' : ''}`} to={state.multiple ? periodLink(item) : occurrenceLink(item)} aria-label={`${series.name}, ${note}`} title={note}>
        <b aria-hidden="true">{bill && isOpenBill(bill) ? '$' : ''}</b><i /><span>{periodLabel(item)}</span>
      </Link></li>;
    })}
  </ul>;
}

function LedgerCells({ series, occurrences, context, onRead }: { series: DocumentSeries; occurrences: CoverageOccurrence[]; context: DeskContext; onRead: (ids: number[]) => void }) {
  const periods = recentPeriods(occurrences, PERIOD_COUNT);
  if (!periods.length) return <p className="desk-note">No evaluated periods to show.</p>;
  return <ul className="desk-cells" aria-label={`Recent periods for ${series.name}`}>
    {periods.map((item) => {
      const state = periodState(item);
      const documentId = periodDocumentId(item);
      const document = documentId != null ? context.documents.get(documentId) : undefined;
      const directive = directiveFor(series, item);
      return <li key={item.id} className={`desk-cell coverage-timeline-state ${state.tone}${state.possible ? ' candidate' : ''}${state.possible || state.multiple ? ' has-review' : ''}`}>
        <div className="desk-ledge">
          {documentId != null && !state.possible ? <BillFlag documentId={documentId} context={context} /> : null}
          {directive ? <button type="button" className="desk-flag ready" aria-label={`${directive}: ${series.name}, ${periodLabel(item)}`} onClick={() => context.onFocusTodo(`coverage:${item.id}`)}>{directive}</button> : null}
        </div>
        <Link className="desk-cell-body" to={state.multiple ? periodLink(item) : occurrenceLink(item)} aria-label={`${series.name}, ${periodLabel(item)}: ${state.text}`}>
          <span className="desk-cell-label">{periodLabel(item)}</span>
          <span className="desk-slot">{document ? <><Paper documentId={document.id} /><PaidStamp documentId={document.id} context={context} /><AmountStamp document={document} context={context} /></> : null}</span>
          <span className="desk-cell-state">{state.text}</span>
        </Link>
        {document ? <ExtractAmountButton document={document} context={context} onRead={onRead} /> : null}
        {documentId != null ? <ReceiptClip documentId={documentId} context={context} /> : null}
      </li>;
    })}
  </ul>;
}

export default function SeriesDesk({ source, series, occurrences, coverageError, coverageLoading, documentsLoading, documentsError, view, context, suggestions, onReviewSuggestion, onRead }: {
  source: DocumentSource;
  series: DocumentSeries[];
  occurrences: CoverageOccurrence[];
  coverageError: string | null;
  coverageLoading: boolean;
  documentsLoading: boolean;
  documentsError: boolean;
  view: 'desk' | 'ledger';
  context: DeskContext;
  suggestions: Suggestion[];
  onReviewSuggestion: (suggestion: Suggestion) => void;
  onRead: (ids: number[]) => void;
}) {
  if (!series.length && !suggestions.length) {
    return <p className="correspondents-empty">No reviewed series yet. Analyze documents or set up a series to get started.</p>;
  }
  return <>
    <ul className="desk-legend" aria-label="Period colors">
      {([['matched', 'Matched'], ['due', 'Available now'], ['missing', 'Missing'], ['upcoming', 'Upcoming'], ['off', 'Not evaluated'], ['candidate', 'Hatched: possible match or multiple documents to review']] as const)
        .map(([tone, label]) => <li key={tone}><i className={`desk-key ${tone}`} />{label}</li>)}
    </ul>
    <details className="desk-amount-help">
      <summary>What does “Amount not extracted” mean?</summary>
      <p>There is no saved amount and no successful metadata extraction result recorded for this document. An earlier attempt may have failed. This does not mean you have not opened it. Use Extract amount to review metadata extraction for this document.</p>
    </details>
    <div className={view === 'desk' ? 'desk-stacks' : 'desk-ledger'}>
      {series.map((item) => {
        const own = occurrences.filter((occurrence) => occurrence.series_id === item.id);
        const copy = <SeriesCopy source={source} series={item} occurrences={own} coverageError={coverageError} coverageLoading={coverageLoading} context={context} showHeading={view === 'ledger'} />;
        const ready = recentPeriods(own, PERIOD_COUNT).reverse().find((occurrence) => directiveFor(item, occurrence));
        return view === 'desk' ? <article className="desk-stack-item" key={item.id}>
          <div className="desk-stack-section">
            <SeriesHeading series={item} stack />
            <Stack series={item} context={context} documentsLoading={documentsLoading} documentsError={documentsError} />
          </div>
          {copy}
          <Ticks series={item} occurrences={own} context={context} />
          <SeriesActions series={item} context={context} ready={ready} onRead={onRead} showExtract />
        </article> : <article className="desk-ledger-row" key={item.id}>
          <div>{copy}<SeriesActions series={item} context={context} onRead={onRead} /></div>
          <LedgerCells series={item} occurrences={own} context={context} onRead={onRead} />
        </article>;
      })}
      {suggestions.map((suggestion) => <article className={view === 'desk' ? 'desk-stack-item suggested' : 'desk-ledger-row suggested'} key={suggestion.suggestion_key}>
        {view === 'desk' ? <div className="desk-stack-wrap"><span className="desk-stack" data-depth={1} aria-hidden="true">{Array.from({ length: 3 }, (_, index) => <span key={index} className="desk-sheet" />)}{suggestion.sample_document_ids[0] ? <Paper documentId={suggestion.sample_document_ids[0]} showLoading /> : <span className="desk-ghost">No preview available</span>}</span></div> : null}
        <div className="desk-series-copy">
          <h3>Suggested {humanize(suggestion.kind).toLowerCase()} series</h3>
          <p>{suggestion.document_ids.length} documents · nothing is grouped until you review it.</p>
          <Button size="sm" onClick={() => onReviewSuggestion(suggestion)}>Open in analysis</Button>
        </div>
      </article>)}
    </div>
  </>;
}
