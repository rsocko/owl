import { Link } from 'react-router-dom';
import { formatDate, humanize, type CoverageOccurrence, type DocumentSeries, type DocumentSource, type SeriesAnalysisResult } from '../../lib/documentSources';
import { scheduleLink, seriesHealth } from '../../lib/correspondentWorkspace';
import { SeriesIcon } from '../SeriesIcon';
import { Button } from '../ui';
import { AmountStamp, BillFlag, PaidStamp, Paper, PaymentLinks, ReceiptClip, type DeskContext } from './DocumentMarks';
import { billFor, isOpenBill, periodDocumentId, periodLabel, periodState, recentPeriods, statementDirective } from './model';

const PERIOD_COUNT = 6;
const occurrenceLink = (item: CoverageOccurrence) => `/coverage?occurrence=${encodeURIComponent(item.id)}`;
const seriesLink = (id: string) => `/coverage/series/${encodeURIComponent(id)}`;

type Suggestion = SeriesAnalysisResult['suggestions'][number];

function directiveFor(series: DocumentSeries, item: CoverageOccurrence, context: DeskContext) {
  if (item.state !== 'due_soon' || item.pending_document_id != null) return null;
  const source = context.acquisitionSources.find((entry) => entry.id === series.schedule?.acquisition_source_id);
  return source ? statementDirective(source) : null;
}

function SeriesCopy({ source, series, occurrences, coverageError, coverageLoading, context }: {
  source: DocumentSource;
  series: DocumentSeries;
  occurrences: CoverageOccurrence[];
  coverageError: string | null;
  coverageLoading: boolean;
  context: DeskContext;
}) {
  const members = series.document_ids.map((id) => context.documents.get(id)).filter((item) => item !== undefined);
  const latest = [...context.documents.values()].find((document) => series.document_ids.includes(document.id));
  const flagged = members.filter((document) => {
    const bill = billFor(context.bills, document.id);
    return bill && isOpenBill(bill);
  });
  return <div className="desk-series-copy">
    <h3><SeriesIcon series={series} />{' '}<Link to={seriesLink(series.id)}>{series.name}</Link></h3>
    <p>{humanize(series.kind)} · {series.document_ids.length} reviewed members{series.discriminator ? ` · ${series.discriminator}` : ''}</p>
    <div className="correspondents-series-health">{seriesHealth(source, series, occurrences, coverageError, coverageLoading).map((label) => <span key={label.text} className={`correspondents-status ${label.tone}`}>{label.text}</span>)}</div>
    {latest ? <p>Latest: <button type="button" className="activity-document-link" aria-label={`Preview ${latest.title}, ${formatDate(latest.created)}`} onClick={() => context.onPreview(latest)}>{formatDate(latest.created)}</button></p> : null}
    <div className="desk-flags">
      {flagged.slice(0, 2).map((document) => <BillFlag key={document.id} documentId={document.id} context={context} />)}
      {members.map((document) => <PaymentLinks key={document.id} documentId={document.id} context={context} />)}
    </div>
    <p className="desk-series-links"><Link to={seriesLink(series.id)}>Coverage periods</Link> · <Link to={scheduleLink(series.id)}>{series.schedule ? 'Review series settings' : 'Configure schedule'}</Link></p>
  </div>;
}

function Stack({ series, context }: { series: DocumentSeries; context: DeskContext }) {
  const latest = [...context.documents.values()].find((document) => series.document_ids.includes(document.id));
  const depth = Math.min(3, Math.max(1, Math.ceil(series.document_ids.length / 3)));
  return <div className="desk-stack-wrap">
    <Link className="desk-stack" to={seriesLink(series.id)} aria-label={`Open ${series.name} series`}>
      {Array.from({ length: latest ? depth : 0 }, (_, index) => <span key={index} className="desk-sheet" />)}
      {latest ? <><Paper documentId={latest.id} /><PaidStamp documentId={latest.id} context={context} /><AmountStamp document={latest} context={context} /></>
        : <span className="desk-ghost" />}
    </Link>
    {latest ? <ReceiptClip documentId={latest.id} context={context} /> : null}
  </div>;
}

function Ticks({ series, occurrences, context }: { series: DocumentSeries; occurrences: CoverageOccurrence[]; context: DeskContext }) {
  const periods = recentPeriods(occurrences, PERIOD_COUNT);
  if (!periods.length) return null;
  return <ul className="desk-ticks" aria-label={`Recent periods for ${series.name}`}>
    {periods.map((item) => {
      const state = periodState(item);
      const documentId = periodDocumentId(item);
      const bill = documentId != null ? billFor(context.bills, documentId) : undefined;
      const note = `${periodLabel(item)}: ${state.text}${bill && isOpenBill(bill) ? '. Payment due' : ''}`;
      return <li key={item.id}><Link className={`desk-tick ${state.tone}${state.possible ? ' candidate' : ''}`} to={occurrenceLink(item)} aria-label={`${series.name}, ${note}`} title={note}>
        <b aria-hidden="true">{bill && isOpenBill(bill) ? '$' : ''}</b><i /><span>{periodLabel(item)}</span>
      </Link></li>;
    })}
  </ul>;
}

function LedgerCells({ series, occurrences, context }: { series: DocumentSeries; occurrences: CoverageOccurrence[]; context: DeskContext }) {
  const periods = recentPeriods(occurrences, PERIOD_COUNT);
  if (!periods.length) return <p className="desk-note">No evaluated periods to show.</p>;
  return <ul className="desk-cells" aria-label={`Recent periods for ${series.name}`}>
    {periods.map((item) => {
      const state = periodState(item);
      const documentId = periodDocumentId(item);
      const document = documentId != null ? context.documents.get(documentId) : undefined;
      const directive = directiveFor(series, item, context);
      return <li key={item.id} className={`desk-cell ${state.tone}${state.possible ? ' candidate' : ''}`}>
        <div className="desk-ledge">
          {documentId != null && !state.possible ? <BillFlag documentId={documentId} context={context} /> : null}
          {directive ? <button type="button" className="desk-flag ready" aria-label={`${directive}: ${series.name}, ${periodLabel(item)}`} onClick={() => context.onFocusTodo(`coverage:${item.id}`)}>{directive}</button> : null}
        </div>
        <Link className="desk-cell-body" to={occurrenceLink(item)} aria-label={`${series.name}, ${periodLabel(item)}: ${state.text}`}>
          <span className="desk-cell-label">{periodLabel(item)}</span>
          <span className="desk-slot">{document ? <><Paper documentId={document.id} /><PaidStamp documentId={document.id} context={context} /><AmountStamp document={document} context={context} /></> : null}</span>
          <span className="desk-cell-state">{state.text}</span>
        </Link>
        {documentId != null ? <ReceiptClip documentId={documentId} context={context} /> : null}
      </li>;
    })}
  </ul>;
}

export default function SeriesDesk({ source, series, occurrences, coverageError, coverageLoading, view, context, suggestions, onReviewSuggestion }: {
  source: DocumentSource;
  series: DocumentSeries[];
  occurrences: CoverageOccurrence[];
  coverageError: string | null;
  coverageLoading: boolean;
  view: 'desk' | 'ledger';
  context: DeskContext;
  suggestions: Suggestion[];
  onReviewSuggestion: (suggestion: Suggestion) => void;
}) {
  if (!series.length && !suggestions.length) {
    return <p className="correspondents-empty">No reviewed series yet. Analyze documents or set up a series to get started.</p>;
  }
  return <>
    <div className={view === 'desk' ? 'desk-stacks' : 'desk-ledger'}>
      {series.map((item) => {
        const own = occurrences.filter((occurrence) => occurrence.series_id === item.id);
        const copy = <SeriesCopy source={source} series={item} occurrences={own} coverageError={coverageError} coverageLoading={coverageLoading} context={context} />;
        const ready = recentPeriods(own, PERIOD_COUNT).reverse().find((occurrence) => directiveFor(item, occurrence, context));
        return view === 'desk' ? <article className="desk-stack-item" key={item.id}>
          <Stack series={item} context={context} />
          {copy}
          {ready ? <button type="button" className="desk-flag ready" onClick={() => context.onFocusTodo(`coverage:${ready.id}`)}>{directiveFor(item, ready, context)}: {periodLabel(ready)}</button> : null}
          <Ticks series={item} occurrences={own} context={context} />
        </article> : <article className="desk-ledger-row" key={item.id}>
          {copy}
          <LedgerCells series={item} occurrences={own} context={context} />
        </article>;
      })}
      {suggestions.map((suggestion) => <article className={view === 'desk' ? 'desk-stack-item suggested' : 'desk-ledger-row suggested'} key={suggestion.suggestion_key}>
        {view === 'desk' ? <div className="desk-stack-wrap"><span className="desk-stack" aria-hidden="true"><span className="desk-sheet" />{suggestion.sample_document_ids[0] ? <Paper documentId={suggestion.sample_document_ids[0]} /> : <span className="desk-ghost" />}</span></div> : null}
        <div className="desk-series-copy">
          <h3>Suggested {humanize(suggestion.kind).toLowerCase()} series</h3>
          <p>{suggestion.document_ids.length} documents · nothing is grouped until you review it.</p>
          <Button size="sm" onClick={() => onReviewSuggestion(suggestion)}>Open in analysis</Button>
        </div>
      </article>)}
    </div>
    <ul className="desk-legend" aria-label="Period colors">
      {([['matched', 'Matched'], ['due', 'Due now'], ['missing', 'Missing'], ['upcoming', 'Upcoming'], ['off', 'Not evaluated'], ['candidate', 'Possible match']] as const)
        .map(([tone, label]) => <li key={tone}><i className={`desk-key ${tone}`} />{label}</li>)}
    </ul>
  </>;
}
