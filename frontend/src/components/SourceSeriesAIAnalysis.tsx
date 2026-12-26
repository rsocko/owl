import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { formatDate, humanize, type DocumentKind, type SourceDocument } from '../lib/documentSources';
import { Button } from './ui';
import './source-series-ai-analysis.css';

export interface SourceSeriesAIProposal {
  name: string;
  kind: DocumentKind;
  document_ids: number[];
  evidence: { document_ids: number[]; observation: string }[];
  uncertainty: string;
}

export interface SourceSeriesAIResult {
  groups: SourceSeriesAIProposal[];
  unassigned_document_ids: number[];
  truncated_document_ids: number[];
  review_required: true;
}

export interface SourceSeriesAIAnalysisProps {
  correspondentId: number;
  /** Documents the operator is allowed to select for this analysis. */
  documents: SourceDocument[];
  initialSelectedDocumentIds?: number[];
  /** Opens a host-owned review flow; this component does not apply or save the proposal. */
  onReviewProposal?: (proposal: SourceSeriesAIProposal) => void;
  /** Discards any host review when a new selection or analysis supersedes it. */
  onResultsCleared?: () => void;
  onBusyChange?: (busy: boolean) => void;
}

const MAX_DOCUMENTS = 20;

function excludedDocumentIds(reason: unknown): number[] | null {
  if (!(reason instanceof Error) || !('details' in reason)) return null;
  const details = reason.details;
  if (!details || typeof details !== 'object' || !('error' in details)) return null;
  const error = details.error;
  if (!error || typeof error !== 'object' || !('code' in error)
    || error.code !== 'series_analysis_documents_excluded') return null;
  if (!('details' in error) || !error.details || typeof error.details !== 'object'
    || !('exclusions' in error.details) || !Array.isArray(error.details.exclusions)) return [];
  return [...new Set(error.details.exclusions.flatMap((item: unknown) => (
    item && typeof item === 'object' && 'document_id' in item && typeof item.document_id === 'number'
      ? [item.document_id] : []
  )))];
}

export function SourceSeriesAIAnalysis(props: SourceSeriesAIAnalysisProps) {
  const documentKey = props.documents.map((document) => document.id).sort((a, b) => a - b).join(',');
  const initialKey = [...(props.initialSelectedDocumentIds ?? [])].sort((a, b) => a - b).join(',');
  return <AnalysisPanel key={`${props.correspondentId}:${documentKey}:${initialKey}`} {...props} />;
}

function AnalysisPanel({
  correspondentId, documents, initialSelectedDocumentIds = [], onReviewProposal, onResultsCleared, onBusyChange,
}: SourceSeriesAIAnalysisProps) {
  const [selected, setSelected] = useState<number[]>(() => {
    const available = new Set(documents.map((document) => document.id));
    return [...new Set(initialSelectedDocumentIds)].filter((id) => available.has(id));
  });
  const [disclosure, setDisclosure] = useState<string | null>(null);
  const [disclosureError, setDisclosureError] = useState(false);
  const [disclosureAttempt, setDisclosureAttempt] = useState(0);
  const [consent, setConsent] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [excludedIds, setExcludedIds] = useState<number[] | null>(null);
  const [result, setResult] = useState<SourceSeriesAIResult | null>(null);
  const [search, setSearch] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(30);
  const mounted = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  useEffect(() => {
    let active = true;
    setDisclosureError(false);
    api.get<{ disclosure: string }>('/api/sources/series-analysis/ai-disclosure')
      .then((response) => {
        if (active && response.disclosure.trim()) setDisclosure(response.disclosure);
        else if (active) setDisclosureError(true);
      })
      .catch(() => { if (active) setDisclosureError(true); });
    return () => { active = false; };
  }, [disclosureAttempt]);

  function toggleDocument(id: number) {
    onResultsCleared?.();
    setSelected((current) => (
      current.includes(id) ? current.filter((item) => item !== id) : [...current, id]
    ));
    setConsent(false);
    setResult(null);
    setError(null);
    setExcludedIds(null);
  }

  async function analyze() {
    if (!disclosure || !consent || loading || selected.length < 1 || selected.length > MAX_DOCUMENTS) return;
    onResultsCleared?.();
    setLoading(true);
    onBusyChange?.(true);
    setConsent(false);
    setError(null);
    setExcludedIds(null);
    setResult(null);
    try {
      const response = await api.post<SourceSeriesAIResult>(
        `/api/sources/${correspondentId}/series-analysis/ai`,
        { document_ids: selected, consent_to_send: true },
      );
      if (response.groups.some((group) => group.document_ids.some((id) => !selected.includes(id)))) {
        throw new Error('The response included documents outside the selected scope.');
      }
      if (mounted.current) setResult(response);
    } catch (reason) {
      if (mounted.current) {
        const excluded = excludedDocumentIds(reason);
        if (excluded !== null) setExcludedIds(excluded);
        else setError(reason instanceof Error ? reason.message : 'The AI analysis could not be completed.');
      }
    } finally {
      if (mounted.current) { setLoading(false); onBusyChange?.(false); }
    }
  }

  function documentLabel(id: number) {
    const document = documents.find((item) => item.id === id);
    return document ? `${document.title} (#${id})` : `Document #${id}`;
  }
  const matchingDocuments = documents.filter((document) => [document.title, String(document.id), document.document_type ?? '', document.account_identifier_display ?? ''].some((value) => value.toLowerCase().includes(search.trim().toLowerCase())));

  return (
    <section className="source-ai" aria-labelledby="source-ai-heading">
      <header className="source-ai-header">
        <h2 id="source-ai-heading">Optional AI analysis</h2>
        <p>Explore possible groupings alongside or instead of evidence-based suggestions.</p>
      </header>
      <fieldset className="source-ai-selection" disabled={loading}>
        <legend>Choose documents to analyze</legend>
        <p>Selected: {selected.length} of {MAX_DOCUMENTS} maximum</p>
        <label>Find documents<input type="search" value={search} onChange={(event) => { setSearch(event.target.value); setVisibleLimit(30); }} /></label>
        {documents.length === 0 ? <p>No documents are available to select.</p> : (
          <div className="source-ai-document-list">
            {matchingDocuments.slice(0, visibleLimit).map((document) => (
              <label className="source-ai-document" key={document.id}>
                <input type="checkbox" checked={selected.includes(document.id)}
                  onChange={() => toggleDocument(document.id)}
                  aria-label={`Select ${document.title} (#${document.id})`} />
                <span><strong>{document.title}</strong>
                  <small>{formatDate(document.created)} · {document.document_type ?? 'Unknown type'} · #{document.id}</small>
                </span>
              </label>
            ))}
          </div>
        )}
        {documents.length > 0 && matchingDocuments.length === 0 ? <p>No documents match this search. Hidden selections are retained.</p> : null}
        {matchingDocuments.length > visibleLimit ? <Button size="sm" onClick={() => setVisibleLimit((limit) => limit + 30)}>Show more documents</Button> : null}
        {selected.length > MAX_DOCUMENTS ? <p role="alert">Select at most {MAX_DOCUMENTS} documents.</p> : null}
      </fieldset>

      <div className="source-ai-consent">
        <h3>Before you send</h3>
        {disclosure ? (
          <>
            <p>{disclosure}</p>
            <label>
              <input type="checkbox" checked={consent} disabled={loading}
                onChange={(event) => setConsent(event.target.checked)} />
              I agree to send the selected documents as described above.
            </label>
          </>
        ) : disclosureError ? (
          <div role="alert">
            <p>Could not load the data-sharing disclosure. Analysis is unavailable until it loads.</p>
            <Button size="sm" onClick={() => setDisclosureAttempt((attempt) => attempt + 1)}>
              Retry disclosure
            </Button>
          </div>
        ) : <p role="status">Loading data-sharing disclosure…</p>}
      </div>
      <div className="source-ai-action">
        <Button variant="primary" onClick={analyze}
          disabled={!disclosure || !consent || loading || selected.length < 1 || selected.length > MAX_DOCUMENTS}>
          {loading ? 'Analyzing…' : 'Analyze selected documents'}
        </Button>
        {loading ? <span role="status">Waiting for the configured gateway…</span> : null}
      </div>
      {error ? <p className="source-ai-error" role="alert">AI analysis failed: {error} Review your selection and consent before trying again.</p> : null}
      {excludedIds !== null ? (
        <div className="source-ai-error" role="alert">
          <p>These selected documents were marked not recurring or not in a series. No documents were sent for AI analysis.</p>
          {excludedIds.length ? <ul>{excludedIds.map((id) => <li key={id}>{documentLabel(id)}</li>)}</ul> : null}
          <p>Restore all exclusions for these documents in the source review before analyzing them, or deselect them. Existing series membership is unchanged.</p>
        </div>
      ) : null}

      {result ? (
        <div className="source-ai-results">
          <h3>Proposals for review</h3>
          <p>Model-generated suggestions are unverified. Review each document and its evidence; matching account suffixes do not prove identity. No series or document changes have been made.</p>
          {result.truncated_document_ids.length ? (
            <p>Only part of the OCR was sent for: {result.truncated_document_ids.map(documentLabel).join(', ')}.</p>
          ) : null}
          {result.groups.length === 0 ? <p>No groups were proposed. You can review these documents manually.</p> : null}
          {result.groups.map((group, index) => (
            <details className="source-ai-proposal" key={`${index}:${group.document_ids.join(',')}`}>
              <summary><strong>{group.name}</strong> <span>{humanize(group.kind)} · {group.document_ids.length} {group.document_ids.length === 1 ? 'document' : 'documents'}</span></summary>
              <div className="source-ai-proposal-body">
                <h4>Proposed documents</h4>
                <ul>{group.document_ids.map((id) => <li key={id}>{documentLabel(id)}</li>)}</ul>
                <h4>Model-generated evidence</h4>
                <ul>{group.evidence.map((item, evidenceIndex) => (
                  <li key={evidenceIndex}>{item.observation} <span>({item.document_ids.map(documentLabel).join(', ')})</span></li>
                ))}</ul>
                <h4>Model-generated uncertainty</h4>
                <p>{group.uncertainty}</p>
                {onReviewProposal ? <Button size="sm" onClick={() => onReviewProposal(group)}>Review this proposal</Button> : null}
              </div>
            </details>
          ))}
          {result.unassigned_document_ids.length ? (
            <p>Not grouped: {result.unassigned_document_ids.map(documentLabel).join(', ')}.</p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
