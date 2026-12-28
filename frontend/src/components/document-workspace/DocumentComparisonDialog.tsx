import { useEffect, useRef, useState } from 'react';
import { endpoints } from '../../lib/api';
import type { IntakeCore } from './documentDetailsModel';
import DocumentPreviewPane from './DocumentPreviewPane';
import { Button } from '../ui';

type MetadataState = { status: 'loading' } | { status: 'ready'; core: IntakeCore } | { status: 'unavailable'; message: string };
type PageCountState = { status: 'loading' } | { status: 'ready'; count: number } | { status: 'unavailable'; message: string };
type ComparisonValue = { text: string; comparable: string | null };

function field(core: IntakeCore, key: string): string | null {
  const value = core.document.review_fields?.find((item) => item.field_key === key)?.value;
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const text = String(value).trim();
  if (!text) return null;
  if (key !== 'account_identifier') return text;
  const ending = text.match(/(?:ending\s+|[*•xX]{2,})([a-zA-Z0-9]{2,8})$/i);
  return ending ? `Ending ${ending[1]}` : null;
}

function comparableValue(text: string | null, key: string): ComparisonValue {
  if (!text?.trim()) return { text: 'Unavailable', comparable: null };
  const clean = text.trim();
  if (key === 'date' || key === 'document_due_date') {
    const parsed = /^\d{4}-\d{2}-\d{2}$/.test(clean) ? new Date(`${clean}T00:00:00Z`) : null;
    return { text: clean, comparable: parsed && !Number.isNaN(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === clean ? clean : null };
  }
  if (key === 'document_amount') {
    const match = clean.match(/^([+-]?)(\d+)(?:\.(\d+))?$/);
    if (!match) return { text: clean, comparable: null };
    const whole = match[2].replace(/^0+(?=\d)/, '');
    const fraction = (match[3] ?? '').replace(/0+$/, '');
    const sign = match[1] === '-' && (whole !== '0' || fraction) ? '-' : '';
    return { text: clean, comparable: `${sign}${whole}.${fraction}` };
  }
  return { text: clean, comparable: clean.replace(/\s+/g, ' ').toLocaleLowerCase() };
}

export default function DocumentComparisonDialog({ documentId, otherId, otherPeriod, currentLabel = 'Current', periodKey, suggestionIds = [], reviewableIds = [], onDismissSuggestion, onReviewPeriod, onClose }: {
  documentId: number;
  otherId: number;
  otherPeriod?: string;
  currentLabel?: string;
  periodKey?: string;
  suggestionIds?: number[];
  reviewableIds?: number[];
  onDismissSuggestion?: (id: number) => Promise<void>;
  onReviewPeriod?: (id: number) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [metadata, setMetadata] = useState<Record<number, MetadataState>>({});
  const [pageCounts, setPageCounts] = useState<Record<number, PageCountState>>({});
  const [metadataRevision, setMetadataRevision] = useState(0);
  const [dismissing, setDismissing] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<number[]>([]);
  const [actionMessage, setActionMessage] = useState('');
  const [actionError, setActionError] = useState('');
  const [autoAnalyze, setAutoAnalyze] = useState<boolean | null>(null);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [checksum, setChecksum] = useState('Checking Paperless checksums…');
  const [analysis, setAnalysis] = useState<Awaited<ReturnType<typeof endpoints.duplicates.analyzeComparison>> | null>(null);
  const [analysisError, setAnalysisError] = useState('');
  const [analyzing, setAnalyzing] = useState(false);
  const analysisController = useRef<AbortController | null>(null);
  const autoStarted = useRef(false);
  useEffect(() => {
    const element = dialog.current;
    const previous = document.activeElement;
    if (element && typeof element.showModal === 'function') element.showModal();
    else if (element) element.open = true;
    return () => {
      if (element?.open && typeof element.close === 'function') element.close();
      if (previous instanceof HTMLElement) previous.focus();
    };
  }, []);
  useEffect(() => {
    let active = true;
    setMetadata({});
    setPageCounts({});
    const loadPageCount = (id: number, count?: number | null) => {
      if (Number.isSafeInteger(count) && count != null && count > 0) {
        if (active) setPageCounts((current) => ({ ...current, [id]: { status: 'ready', count } }));
        return;
      }
      void endpoints.duplicates.comparisonPageCount(id).then((result) => {
        if (!Number.isSafeInteger(result.page_count) || result.page_count <= 0) throw new Error('Invalid page count returned.');
        if (active) setPageCounts((current) => ({ ...current, [id]: { status: 'ready', count: result.page_count } }));
      }).catch((reason: unknown) => {
        if (active) setPageCounts((current) => ({ ...current, [id]: { status: 'unavailable', message: reason instanceof Error ? reason.message : 'Try again.' } }));
      });
    };
    for (const id of [documentId, otherId]) {
      void endpoints.intake.documentCore(id)
        .then((result) => {
          if (active) setMetadata((current) => ({ ...current, [id]: { status: 'ready', core: result as IntakeCore } }));
          if (active) loadPageCount(id, (result as IntakeCore).document.page_count);
        })
        .catch((reason: unknown) => {
          if (active) setMetadata((current) => ({
            ...current, [id]: { status: 'unavailable', message: reason instanceof Error ? reason.message : 'Try again.' },
          }));
          if (active) loadPageCount(id);
        });
    }
    return () => { active = false; };
  }, [documentId, otherId, metadataRevision]);
  useEffect(() => {
    let active = true;
    autoStarted.current = false;
    setAutoAnalyze(null);
    setAnalysis(null);
    setAnalyzing(false);
    setAnalysisError('');
    setSettingsError('');
    setChecksum('Checking Paperless checksums…');
    void endpoints.duplicates.comparisonSettings().then((settings) => {
      if (active) setAutoAnalyze(settings.auto_analyze);
    }).catch((reason: unknown) => {
      if (active) setSettingsError(reason instanceof Error ? reason.message : 'Comparison settings unavailable.');
    });
    void endpoints.duplicates.compareChecksums(documentId, otherId).then(({ status }) => {
      if (active) setChecksum(status === 'same' ? 'Paperless checksums match.' : status === 'different'
        ? 'Paperless checksums differ; different files can still contain the same document.'
        : 'Paperless checksums are unavailable.');
    }).catch(() => { if (active) setChecksum('Paperless checksum check failed.'); });
    return () => {
      active = false;
      analysisController.current?.abort();
      analysisController.current = null;
    };
  }, [documentId, otherId]);

  const runAnalysis = () => {
    if (analysisController.current) return;
    autoStarted.current = true;
    const controller = new AbortController();
    analysisController.current = controller;
    setAnalyzing(true);
    setAnalysisError('');
    setAnalysis(null);
    void endpoints.duplicates.analyzeComparison(documentId, otherId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setAnalysis(result);
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setAnalysisError(reason instanceof Error ? reason.message : 'AI comparison failed.');
    }).finally(() => {
      if (analysisController.current === controller) {
        analysisController.current = null;
        if (!controller.signal.aborted) setAnalyzing(false);
      }
    });
  };
  useEffect(() => {
    if (!autoAnalyze || autoStarted.current) return;
    const timer = window.setTimeout(() => {
      autoStarted.current = true;
      runAnalysis();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [autoAnalyze]);

  const changeAutoAnalyze = async (enabled: boolean) => {
    setSettingsSaving(true);
    setSettingsError('');
    try {
      const saved = await endpoints.duplicates.saveComparisonSettings(enabled);
      setAutoAnalyze(saved.auto_analyze);
      // Enabling the preference takes effect the next time a comparison opens.
      if (saved.auto_analyze) autoStarted.current = true;
    } catch (reason) {
      setSettingsError(reason instanceof Error ? reason.message : 'Comparison settings could not be saved.');
    } finally {
      setSettingsSaving(false);
    }
  };

  const value = (id: number, key: string): ComparisonValue => {
    if (key === 'pages') {
      const state = pageCounts[id];
      if (!state || state.status === 'loading') return { text: 'Loading…', comparable: null };
      if (state.status === 'unavailable') return { text: 'Unavailable', comparable: null };
      return { text: String(state.count), comparable: String(state.count) };
    }
    if (key === 'period') return comparableValue(id === otherId && otherPeriod ? otherPeriod : null, key);
    const state = metadata[id];
    if (!state || state.status === 'loading') return { text: 'Loading…', comparable: null };
    if (state.status === 'unavailable') return { text: 'Unavailable', comparable: null };
    if (key === 'title') return comparableValue(state.core.document.title, key);
    if (key === 'date') return comparableValue(state.core.document.created?.slice(0, 10) ?? null, key);
    return comparableValue(field(state.core, key), key);
  };
  const dismiss = async (id: number) => {
    if (!onDismissSuggestion || dismissing !== null) return;
    setDismissing(id);
    setActionError('');
    setActionMessage('');
    try {
      await onDismissSuggestion(id);
      setDismissed((current) => [...current, id]);
      setActionMessage(`Document #${id} is no longer suggested for ${periodKey}. It remains in the series.`);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : 'The period suggestion could not be dismissed.');
    } finally {
      setDismissing(null);
    }
  };
  const firstPages = pageCounts[documentId];
  const otherPages = pageCounts[otherId];
  const pageCountsDiffer = firstPages?.status === 'ready' && otherPages?.status === 'ready'
    && firstPages.count !== otherPages.count;
  return <dialog ref={dialog} className="document-comparison-dialog" aria-labelledby="document-comparison-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="document-comparison-header">
      <div><h2 id="document-comparison-title">Compare documents</h2>
        <p>Inspect the PDFs and available metadata. Documents are not removed by comparison.</p></div>
      <Button onClick={onClose}>Close comparison</Button>
    </header>
    {actionMessage ? <p role="status">{actionMessage}</p> : null}
    {actionError ? <p role="alert">{actionError}</p> : null}
    <section className="document-comparison-analysis" aria-label="Comparison analysis">
      <p>{checksum}</p>
      <div className="document-comparison-actions">
        <Button size="sm" disabled={analyzing} onClick={runAnalysis}>{analyzing ? 'Analyzing…' : 'Analyze with AI'}</Button>
        {analyzing ? <Button size="sm" onClick={() => {
          analysisController.current?.abort();
          analysisController.current = null;
          setAnalyzing(false);
          setAnalysisError('Stopped waiting. The gateway or model provider may still process the request.');
        }}>Stop waiting</Button> : null}
        <label><input type="checkbox" checked={autoAnalyze === true} disabled={autoAnalyze === null || settingsSaving}
          onChange={(event) => void changeAutoAnalyze(event.target.checked)} /> Automatically analyze when opening comparisons</label>
      </div>
      <p>AI sends page images to the configured model provider. Results are advisory and do not change documents or period matches.</p>
      {analyzing ? <p role="status">Analyzing document pages…</p> : null}
      {settingsError ? <p role="alert">Comparison setting unavailable: {settingsError}</p> : null}
      {analysisError ? <p role="alert">{analysisError}</p> : null}
      {analysis ? <div role="status">
        <strong>{analysis.result.assessment === 'possibly_same' ? 'Possibly the same document' : analysis.result.assessment === 'different' ? 'Documents appear different' : 'Comparison uncertain'}</strong>
        <p>{analysis.result.explanation}</p>
        <p>AI examined up to {analysis.page_limit} pages per document; total pages: #{documentId}: {analysis.page_counts[0]}, #{otherId}: {analysis.page_counts[1]}. Similarity is not proof of duplication.</p>
        {[analysis.result.first, analysis.result.second].map((item, index) => <p key={index}>
          #{index === 0 ? documentId : otherId}: {item.description} · Amount: {item.amount ?? 'Not clear'} · Date: {item.date ?? 'Not clear'}
        </p>)}
      </div> : null}
    </section>
    <div className="document-comparison-previews">
      {[documentId, otherId].map((id, index) => <section key={id} aria-label={`${index === 0 ? currentLabel : 'Other'} document preview`}>
        <h3>{index === 0 ? currentLabel : 'Other'} · #{id}
          {pageCounts[id]?.status === 'ready' ? <span className={pageCountsDiffer ? 'document-comparison-page-count different' : 'document-comparison-page-count'}>
            {pageCounts[id].count} {pageCounts[id].count === 1 ? 'page' : 'pages'}{pageCountsDiffer ? ' · Different' : ''}
          </span> : null}
        </h3>
        <div className="document-comparison-actions" aria-label={`Actions for document ${id}`}>
          {metadata[id]?.status === 'ready' && metadata[id].core.paperless_url
            ? <a className="btn" href={metadata[id].core.paperless_url ?? undefined} target="_blank" rel="noopener noreferrer">Open in Paperless</a> : null}
          {onReviewPeriod && reviewableIds.includes(id) ? <Button size="sm" onClick={() => onReviewPeriod(id)}>Review period match</Button> : null}
          {onDismissSuggestion && suggestionIds.includes(id) && !dismissed.includes(id)
            ? <Button size="sm" disabled={dismissing !== null} onClick={() => void dismiss(id)}>
              {dismissing === id ? 'Saving…' : 'Not in this period'}
            </Button> : null}
        </div>
        <div className="document-comparison-preview">
          <DocumentPreviewPane title={`document #${id}`} previewUrl={`${endpoints.documents.previewUrl(id)}#page=1&view=FitH`} />
        </div>
      </section>)}
    </div>
    <div className="document-comparison-metadata">
      <h3>Key metadata</h3>
      {Object.entries(metadata).map(([id, state]) => state.status === 'unavailable'
        ? <p role="status" key={id}>Metadata for document #{id} unavailable: {state.message}{' '}
          <button type="button" className="intake-series-link" onClick={() => setMetadataRevision((value) => value + 1)}>Retry metadata</button></p> : null)}
      {Object.entries(pageCounts).map(([id, state]) => state.status === 'unavailable'
        ? <p role="status" key={id}>Page count for document #{id} unavailable: {state.message}{' '}
          <button type="button" className="intake-series-link" onClick={() => setMetadataRevision((value) => value + 1)}>Retry page count</button></p> : null)}
      <p>Different values are highlighted. Missing values are not compared; matching values do not prove duplication.</p>
      <table>
        <thead><tr><th>Field</th><th>{currentLabel} · #{documentId}</th><th>Other · #{otherId}</th></tr></thead>
        <tbody>{[
          ['Pages', 'pages'], ['Title', 'title'], ['Document date', 'date'], ['Coverage period', 'period'], ['Account', 'account_identifier'],
          ['Invoice number', 'invoice_number'], ['Amount', 'document_amount'], ['Due date', 'document_due_date'],
        ].map(([label, key]) => {
          const first = value(documentId, key);
          const second = value(otherId, key);
          const comparable = first.comparable !== null && second.comparable !== null
            && (key !== 'account_identifier' || first.comparable.length === second.comparable.length);
          const different = comparable && first.comparable !== second.comparable;
          return <tr key={key}>
            <th scope="row">{label}{different ? <span className="document-comparison-difference-label">Different</span> : null}</th>
            <td className={different ? 'document-comparison-different' : undefined}>{first.text}</td>
            <td className={different ? 'document-comparison-different' : undefined}>{second.text}</td>
          </tr>;
        })}</tbody>
      </table>
    </div>
  </dialog>;
}
