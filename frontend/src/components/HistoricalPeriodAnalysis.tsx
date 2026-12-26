import { useState } from 'react';
import { api } from '../lib/api';
import { humanize, type SourceDocument } from '../lib/documentSources';
import { SourceDocumentList } from './SourceDocumentEvidence';
import { Button } from './ui';
import './historical-period-analysis.css';

type Scope = {
  correspondent_id: number;
  document_ids?: number[];
  document_type?: string;
  created_after?: string;
  created_before?: string;
};
type Preview = { documents: { id: number; title: string | null; created: string | null }[]; truncated: boolean };
type PeriodEvidence = {
  document_id: number;
  status: 'conclusive' | 'ambiguous' | 'unavailable' | 'error';
  candidates: { start_date: string | null; end_date: string | null; source: 'structured' | 'ocr' | 'llm'; confidence: 'high' | 'medium' | 'low'; evidence: string }[];
  analyzed_at: string;
  input_revision: string;
  source_revision: string;
  ai_status: 'not_needed' | 'used' | 'unavailable' | 'invalid' | 'disabled';
  ocr_truncated: boolean;
  model_input_truncated: boolean;
  stale?: boolean;
};
type AnalysisFailure = { document_id: number; code: string; message: string };
type AnalysisResponse = {
  results: PeriodEvidence[];
  failures: AnalysisFailure[];
  retry_document_ids: number[];
  complete: boolean;
};

const base = '/api/covered-date-evidence';
const message = (error: unknown) => error instanceof Error ? error.message : 'The request could not be completed.';

export default function HistoricalPeriodAnalysis({ correspondentId, documents, onPreview, onReviewSeries, seriesReviewDisabled = false }: {
  correspondentId: number;
  documents: SourceDocument[];
  onPreview: (document: SourceDocument) => void;
  onReviewSeries: (ids: number[]) => void;
  seriesReviewDisabled?: boolean;
}) {
  const [mode, setMode] = useState<'filtered' | 'selected'>('filtered');
  const [picked, setPicked] = useState<number[]>([]);
  const [search, setSearch] = useState('');
  const [documentType, setDocumentType] = useState('');
  const [from, setFrom] = useState('');
  const [to, setTo] = useState('');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewScope, setPreviewScope] = useState<Scope | null>(null);
  const [checked, setChecked] = useState<number[]>([]);
  const [results, setResults] = useState<Record<number, PeriodEvidence | null>>({});
  const [missing, setMissing] = useState<number[]>([]);
  const [failures, setFailures] = useState<AnalysisFailure[]>([]);
  const [retryIds, setRetryIds] = useState<number[]>([]);
  const [incomplete, setIncomplete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'preview' | 'analyze' | null>(null);
  const [expanded, setExpanded] = useState(false);
  const matching = documents.filter((item) => `${item.title} ${item.id} ${item.document_type ?? ''}`.toLowerCase().includes(search.trim().toLowerCase()));
  const types = [...new Set(documents.map((item) => item.document_type).filter((value): value is string => Boolean(value)))].sort();
  const missingLocalIds = checked.filter((id) => !documents.some((item) => item.id === id));
  const invalidDates = Boolean(from && to && from > to);
  const valid = mode === 'filtered' ? !invalidDates : picked.length > 0 && picked.length <= 50;

  function invalidate() {
    setPreview(null);
    setPreviewScope(null);
    setChecked([]);
    setResults({});
    setMissing([]);
    setFailures([]);
    setRetryIds([]);
    setIncomplete(false);
    setError(null);
    setExpanded(false);
  }

  async function loadPreview() {
    if (!valid || busy) return;
    const scope: Scope = { correspondent_id: correspondentId };
    if (mode === 'selected') scope.document_ids = [...picked];
    else {
      if (documentType) scope.document_type = documentType;
      if (from) scope.created_after = from;
      if (to) scope.created_before = to;
    }
    invalidate();
    setBusy('preview');
    try {
      const response = await api.post<Preview>(`${base}/preview`, scope);
      if (scope.document_ids && (
        response.documents.length !== scope.document_ids.length
        || scope.document_ids.some((id) => !response.documents.some((item) => item.id === id))
      )) {
        throw new Error('Some selected documents were not returned. Refresh the document list and preview again.');
      }
      setPreview(response);
      setPreviewScope(scope);
      setChecked(response.documents.map((item) => item.id));
    } catch (reason) {
      setError(`Preview failed: ${message(reason)}. Adjust the scope or try again.`);
    } finally {
      setBusy(null);
    }
  }

  async function analyze(requestedIds: number[] = checked) {
    if (!previewScope || !requestedIds.length || busy) return;
    const ids = [...requestedIds];
    setBusy('analyze');
    setError(null);
    setResults((current) => Object.fromEntries(Object.entries(current).filter(([id]) => !ids.includes(Number(id)))));
    setMissing((current) => current.filter((id) => !ids.includes(id)));
    setFailures((current) => current.filter((failure) => !ids.includes(failure.document_id)));
    setRetryIds((current) => current.filter((id) => !ids.includes(id)));
    try {
      const response = await api.post<AnalysisResponse>(`${base}/analyze`, { ...previewScope, document_ids: ids });
      if (!Array.isArray(response.results) || !Array.isArray(response.failures) || !Array.isArray(response.retry_document_ids) || typeof response.complete !== 'boolean') {
        throw new Error('The server returned an unsupported analysis response.');
      }
      const next = Object.fromEntries(response.results.map((item) => [item.document_id, item]));
      const failedIds = response.failures.map((failure) => failure.document_id);
      setResults((current) => ({ ...current, ...next }));
      setFailures((current) => [...current, ...response.failures]);
      setMissing((current) => [...current, ...ids.filter((id) => !next[id] && !failedIds.includes(id))]);
      setRetryIds((current) => [...current, ...response.retry_document_ids.filter((id) => ids.includes(id))]);
      setIncomplete(!response.complete);
    } catch (reason) {
      setError(`Analysis did not complete: ${message(reason)}. Some results may have been saved. Recovered results may predate this request; inspect their dates before relying on them.`);
      const recovered = await Promise.allSettled(ids.map((id) => api.get<PeriodEvidence | null>(`${base}/${id}`)));
      const next: Record<number, PeriodEvidence | null> = {};
      const failed: number[] = [];
      recovered.forEach((item, index) => {
        if (item.status === 'fulfilled') next[ids[index]] = item.value;
        else failed.push(ids[index]);
      });
      setResults((current) => ({ ...current, ...next }));
      setMissing((current) => [...current, ...failed]);
      setIncomplete(true);
    } finally {
      setBusy(null);
    }
  }

  return <section className="historical-analysis" aria-label="Historical covered-period analysis">
    <h3>Historical covered periods</h3>
    <p>Find possible covered dates in existing documents. Results are evidence to review, not confirmed periods or series membership.</p>
    <p>OWL checks existing document metadata and OCR. If those are inconclusive and covered-date AI is enabled, the configured AI provider may receive up to 12,000 characters of document text, including through an external service.</p>
    <fieldset className="historical-fields" disabled={Boolean(busy)}>
      <label>Documents to preview<select value={mode} onChange={(event) => { setMode(event.target.value as typeof mode); invalidate(); }}>
        <option value="filtered">Filter this correspondent</option>
        <option value="selected">Select documents</option>
      </select></label>
      {mode === 'filtered' ? <div className="historical-filter-row">
        <label>Document type<select value={documentType} onChange={(event) => { setDocumentType(event.target.value); invalidate(); }}>
          <option value="">All document types</option>{types.map((type) => <option key={type}>{type}</option>)}
        </select></label>
        <label>Document date from<input type="date" value={from} onChange={(event) => { setFrom(event.target.value); invalidate(); }} /></label>
        <label>Document date to<input type="date" value={to} onChange={(event) => { setTo(event.target.value); invalidate(); }} /></label>
      </div> : <div>
        <label>Find documents<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Title, ID or type" /></label>
        <p>{picked.length} selected, including selections hidden by search. Choose up to 50.</p>
        <SourceDocumentList documents={matching} selected={picked} onToggle={(id) => {
          setPicked((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
          invalidate();
        }} onPreview={onPreview} />
        {!matching.length ? <p>No documents match this search. Hidden selections are retained.</p> : null}
      </div>}
      {mode === 'filtered' && invalidDates ? <p role="alert">The start date must be on or before the end date.</p> : null}
      {picked.length > 50 && mode === 'selected' ? <p role="alert">Select at most 50 documents.</p> : null}
    </fieldset>
    <Button disabled={!valid || Boolean(busy)} onClick={() => void loadPreview()}>{busy === 'preview' ? 'Preparing preview…' : 'Preview scope'}</Button>
    {error ? <p role="alert">{error}</p> : null}
    {preview ? <div className="historical-preview">
      <h4>Review scope</h4>
      <p>{preview.documents.length} documents shown. Select which documents to analyze.</p>
      {preview.truncated ? <p role="status">Only the first 50 matches are shown. Narrow your filters to see other documents.</p> : null}
      {!preview.documents.length ? <p>No documents matched. Change the scope and preview again.</p> : null}
      <fieldset disabled={Boolean(busy)} className="historical-document-list">
        <legend>Documents included in analysis</legend>
        {preview.documents.map((item) => <label key={item.id}>
          <input type="checkbox" checked={checked.includes(item.id)} onChange={() => {
            setChecked((current) => current.includes(item.id) ? current.filter((id) => id !== item.id) : [...current, item.id]);
            setResults({}); setMissing([]); setFailures([]); setRetryIds([]); setIncomplete(false); setError(null); setExpanded(false);
          }} />
          <span><strong>{item.title || `Document #${item.id}`}</strong><small>{item.created || 'Date unavailable'} · Paperless #{item.id}</small></span>
        </label>)}
      </fieldset>
      <Button variant="primary" disabled={!checked.length || Boolean(busy)} onClick={() => void analyze()}>
        {busy === 'analyze' ? 'Analyzing covered periods…' : `Analyze ${checked.length} selected`}
      </Button>
      {busy === 'analyze' ? <p role="status">Analyzing selected documents. No membership or schedule will be changed.</p> : null}
      {Object.keys(results).length || missing.length || failures.length ? <section aria-label="Covered-period results">
        <h4>Review period evidence</h4>
        <p>Possible dates are not confirmed coverage. Review each document separately.</p>
        {incomplete || retryIds.length || missing.length || failures.length ? <p role="status">Analysis is incomplete. Review the document-level results and retry eligible documents.</p> : null}
        {checked.map((id) => {
          const result = results[id];
          const document = preview.documents.find((item) => item.id === id);
          const failure = failures.find((item) => item.document_id === id);
          if (!Object.hasOwn(results, id) && !missing.includes(id) && !failure) return null;
          return <article className="historical-result" key={id}>
            <h5>{document?.title ?? `Document #${id}`}</h5>
            {failure ? <p role="alert">{failure.message} ({failure.code})</p> : null}
            {retryIds.includes(id) ? <p>Eligible for retry.</p> : null}
            {missing.includes(id) ? <p role="alert">Result unavailable. Reload or analyze this document again.</p> : !result ? !failure && <p>No saved analysis found. This document may not have been processed.</p> : <>
              <p><strong>{humanize(result.status)}</strong> · AI {humanize(result.ai_status)} · Analyzed {result.analyzed_at}{result.stale ? ' · Stale: source changed since analysis' : ''}</p>
              {result.ai_status === 'unavailable' ? <p>The configured model returned no usable response. Retry if needed.</p> : null}
              {result.ai_status === 'invalid' ? <p>The model response did not pass evidence validation. Retry if needed.</p> : null}
              {result.ai_status === 'disabled' ? <p>AI analysis is disabled. Its configuration must be enabled before retrying with AI.</p> : null}
              {result.ocr_truncated ? <p>OCR scanning or candidate collection was truncated; evidence may be incomplete.</p> : null}
              {result.model_input_truncated ? <p>Not all OCR text was sent to the AI provider; evidence may be incomplete.</p> : null}
              {result.candidates.length ? <ul>{result.candidates.map((candidate, index) => <li key={`${candidate.start_date}:${candidate.end_date}:${index}`}>
                <strong>{candidate.start_date ?? 'Start not provided'} – {candidate.end_date ?? 'End not provided'}</strong> · {humanize(candidate.confidence)} confidence · {humanize(candidate.source)}
                <p>{candidate.evidence}</p>
              </li>)}</ul> : <p>No covered-period evidence was returned.</p>}
            </>}
          </article>;
        })}
        {missingLocalIds.length ? <p role="alert">Documents {missingLocalIds.map((id) => `#${id}`).join(', ')} are not in the loaded source list. Refresh the correspondent before series review.</p> : null}
        <div className="historical-actions">
          {retryIds.length ? <Button disabled={Boolean(busy)} onClick={() => void analyze(retryIds)}>Retry {retryIds.length} eligible document{retryIds.length === 1 ? '' : 's'}</Button> : null}
          <Button disabled={Boolean(busy) || missingLocalIds.length > 0 || seriesReviewDisabled} onClick={() => { onReviewSeries([...checked]); setExpanded(true); }}>Use these documents for series review</Button>
        </div>
        {seriesReviewDisabled ? <p>Finish the current series action or close its review before transferring this selection.</p> : null}
        {expanded ? <p role="status">The same selection is ready in Evidence-based analysis below. Run it explicitly to review series suggestions.</p> : null}
      </section> : null}
    </div> : null}
  </section>;
}
