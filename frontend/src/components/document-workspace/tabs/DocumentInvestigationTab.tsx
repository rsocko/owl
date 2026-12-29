import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, endpoints } from '../../../lib/api';
import { Button } from '../../ui';
import { useInvestigationFollowups } from './useInvestigationFollowups';
import './document-investigation.css';

type InvestigationStatus = 'queued' | 'running' | 'completed' | 'failed';

interface Investigation {
  id: string;
  status: InvestigationStatus;
  answer: string | null;
  sources: Array<{ id: number; title: string }>;
  error: string | null;
}

function safeClearJobId(documentId: number) {
  try {
    window.localStorage.removeItem(storageKey(documentId));
  } catch {
    // Storage may be disabled; the failed lookup still clears in-memory report state.
  }
}

interface LinkedDocument {
  id: number;
  title: string;
}

interface DiscoveryResult {
  candidates: Array<LinkedDocument & { created: string | null }>;
  limited: boolean;
}

const MAX_RELATED_DOCUMENTS = 4;
const MAX_QUESTION_LENGTH = 2000;
const POLL_INTERVAL_MS = 2000;
const MAX_RETRY_INTERVAL_MS = 30_000;
const STARTER_PROMPTS = [
  'Summarize this document and identify its key dates, amounts, and obligations.',
  'What should I verify in this document before taking action?',
  'Compare this document with the selected documents. What changed?',
];
const COMPLETED_REFRESH_INTERVAL_MS = 30_000;

function storageKey(documentId: number) {
  return `owl:investigation:last-job:${documentId}`;
}

function safeReadJobId(documentId: number): string | null {
  try {
    return window.localStorage.getItem(storageKey(documentId));
  } catch {
    return null;
  }
}

function safeSaveJobId(documentId: number, id: string) {
  try {
    window.localStorage.setItem(storageKey(documentId), id);
  } catch {
    // The investigation remains available for this visit if storage is disabled.
  }
}

function errorMessage(reason: unknown) {
  return reason instanceof Error ? reason.message : 'The request could not be completed.';
}

function responseStatus(reason: unknown): number | undefined {
  return reason && typeof reason === 'object' && 'status' in reason
    && typeof reason.status === 'number' ? reason.status : undefined;
}

function submissionErrorMessage(reason: unknown) {
  const status = responseStatus(reason);
  if (status === 503) {
    return 'Investigations are disabled in OWL Settings or a required service is unavailable. Check Settings > Document investigations and the LLM/Paperless connections.';
  }
  if (status === 404) {
    return 'Investigations are unavailable on this server. Check that the server is up to date.';
  }
  return errorMessage(reason);
}

export default function DocumentInvestigationTab({
  documentId,
  onOpenActions,
}: {
  documentId: number;
  onOpenActions: () => void;
}) {
  return <InvestigationPanel key={documentId} documentId={documentId} onOpenActions={onOpenActions} />;
}

function InvestigationPanel({
  documentId,
  onOpenActions,
}: {
  documentId: number;
  onOpenActions: () => void;
}) {
  const [question, setQuestion] = useState('');
  const [consented, setConsented] = useState(false);
  const [linkedDocuments, setLinkedDocuments] = useState<LinkedDocument[]>([]);
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchResults, setSearchResults] = useState<DiscoveryResult['candidates']>([]);
  const [searchMessage, setSearchMessage] = useState<string | null>(null);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searching, setSearching] = useState(false);
  const [linksLoading, setLinksLoading] = useState(true);
  const [linksError, setLinksError] = useState<string | null>(null);
  const [linksAttempt, setLinksAttempt] = useState(0);
  const [investigation, setInvestigation] = useState<Investigation | null>(null);
  const [jobId, setJobId] = useState<string | null>(() => safeReadJobId(documentId));
  const [restoring, setRestoring] = useState(() => Boolean(safeReadJobId(documentId)));
  const [pollRevision, setPollRevision] = useState(0);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [pollError, setPollError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [investigationQuestion, setInvestigationQuestion] = useState('');
  const [followupQuestion, setFollowupQuestion] = useState('');
  const [followupConsent, setFollowupConsent] = useState(false);
  const requestNumber = useRef(0);
  const searchController = useRef<AbortController | null>(null);
  const jobStatus = useRef<InvestigationStatus | null>(null);
  const followups = useInvestigationFollowups(jobId, () => {
    setInvestigation((current) => current
      ? { ...current, answer: null, sources: [], error: null } : null);
    setPollError('A source or follow-up became unavailable. Rechecking access to the original report.');
    setPollRevision((revision) => revision + 1);
  });

  useEffect(() => {
    setFollowupQuestion('');
    setFollowupConsent(false);
  }, [jobId]);

  useEffect(() => {
    if (followups.turns.length > 0) setFollowupQuestion('');
  }, [followups.turns.length]);

  useEffect(() => () => {
    requestNumber.current += 1;
    searchController.current?.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLinksLoading(true);
    setLinksError(null);
    setLinkedDocuments([]);
    setSelectedIds([]);
    setConsented(false);

    void api.get<{
      relationships: Array<{
        source_document_id: number;
        target_document_id: number;
        removed_at?: string | null;
      }>;
    }>(`/api/relationships/documents/${documentId}?direction=all`, controller.signal)
      .then(async (response) => {
        const relatedIds = [...new Set((response.relationships ?? [])
          .filter((relationship) => !relationship.removed_at)
          .map((relationship) => relationship.source_document_id === documentId
            ? relationship.target_document_id : relationship.source_document_id)
          .filter((id) => Number.isSafeInteger(id) && id > 0 && id !== documentId))];
        const documents = await Promise.all(relatedIds.map(async (id) => {
          try {
            const metadata = await endpoints.intake.relationshipMetadata(id) as { title?: string | null };
            return { id, title: metadata.title?.trim() || `Document #${id}` };
          } catch {
            return { id, title: `Document #${id}` };
          }
        }));
        if (active && !controller.signal.aborted) setLinkedDocuments(documents);
      })
      .catch((reason: unknown) => {
        if (active && !controller.signal.aborted) setLinksError(errorMessage(reason));
      })
      .finally(() => {
        if (active) setLinksLoading(false);
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [documentId, linksAttempt]);

  useEffect(() => {
    if (!jobId) return;
    let active = true;
    let timer: number | undefined;
    let failures = 0;
    const controller = new AbortController();
    const poll = async () => {
      try {
        const result = await api.get<Investigation>(
          `/api/investigations/${encodeURIComponent(jobId)}`,
          controller.signal,
        );
        if (!active) return;
        failures = 0;
        jobStatus.current = result.status;
        setPollError(null);
        setInvestigation(result);
        setRestoring(false);
        if (result.status !== 'failed') {
          timer = window.setTimeout(() => void poll(),
            result.status === 'completed' ? COMPLETED_REFRESH_INTERVAL_MS : POLL_INTERVAL_MS);
        }
      } catch (reason) {
        if (active && !controller.signal.aborted) {
          const status = responseStatus(reason);
          setRestoring(false);
          if (status === 403 || status === 404) {
            safeClearJobId(documentId);
            jobStatus.current = null;
            setJobId(null);
            setInvestigation(null);
            setPollError(`${errorMessage(reason)} The saved report was cleared because it is unavailable or access was revoked.`);
            return;
          }
          setInvestigation((current) => current
            ? { ...current, answer: null, sources: [], error: null } : null);
          setPollError(status === 503
            ? 'The investigation service or document source is temporarily unavailable, or investigations are disabled. The job is preserved; retrying automatically. The report is hidden until access can be verified.'
            : `Could not reach the investigation service: ${errorMessage(reason)} The job is preserved; retrying automatically. The report is hidden until access can be verified.`);
          const retryDelay = Math.min(POLL_INTERVAL_MS * 2 ** Math.min(failures, 4), MAX_RETRY_INTERVAL_MS);
          failures += 1;
          timer = window.setTimeout(() => void poll(), retryDelay);
        }
      }
    };
    if (pollRevision > 0 || !jobStatus.current) {
      void poll();
    } else if (jobStatus.current !== 'failed') {
      timer = window.setTimeout(() => void poll(),
        jobStatus.current === 'completed' ? COMPLETED_REFRESH_INTERVAL_MS : POLL_INTERVAL_MS);
    }
    return () => {
      active = false;
      controller.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [documentId, jobId, pollRevision]);

  function toggleRelated(id: number) {
    setSelectedIds((current) => current.includes(id)
      ? current.filter((selected) => selected !== id)
      : current.length < MAX_RELATED_DOCUMENTS ? [...current, id] : current);
    setConsented(false);
  }

  async function searchLibrary() {
    const query = searchQuery.trim();
    if (!query || query.length > MAX_QUESTION_LENGTH || searching) return;
    const controller = new AbortController();
    searchController.current = controller;
    setSearching(true);
    setSearchError(null);
    setSearchMessage(null);
    try {
      const result = await api.post<DiscoveryResult>('/api/investigations/discovery', { query }, controller.signal);
      if (controller.signal.aborted) return;
      const candidates = result.candidates.filter((candidate) => candidate.id !== documentId
        && !linkedDocuments.some((document) => document.id === candidate.id));
      setSearchResults((current) => [...new Map([
        ...current.filter((candidate) => selectedIds.includes(candidate.id)),
        ...candidates,
      ].map((candidate) => [candidate.id, candidate])).values()]);
      setSearchMessage([
        candidates.length === 0 ? 'No additional documents found in these results.' : '',
        result.limited ? 'Showing the first 20 results. Refine your search to see others.' : '',
      ].filter(Boolean).join(' ') || null);
    } catch (reason) {
      if (!controller.signal.aborted) setSearchError(errorMessage(reason));
    } finally {
      if (!controller.signal.aborted) setSearching(false);
    }
  }

  async function startInvestigation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedQuestion = question.trim();
    if (!consented || !trimmedQuestion || trimmedQuestion.length > MAX_QUESTION_LENGTH
      || submitting || searching || selectedIds.length > MAX_RELATED_DOCUMENTS) return;
    setSubmitting(true);
    setSubmitError(null);
    setPollError(null);
    setInvestigation(null);
    setJobId(null);
    jobStatus.current = null;
    setConsented(false);
    const request = ++requestNumber.current;
    try {
      const result = await api.post<Investigation>('/api/investigations', {
        document_id: documentId,
        question: trimmedQuestion,
        related_document_ids: selectedIds,
        provider_consent: true,
        ...(selectedIds.some((id) => !linkedDocuments.some((document) => document.id === id))
          ? { evidence_scope: 'selected' } : {}),
      });
      if (request !== requestNumber.current) return;
      safeSaveJobId(documentId, result.id);
      setInvestigationQuestion(trimmedQuestion);
      jobStatus.current = result.status;
      setInvestigation(result);
      setJobId(result.id);
    } catch (reason) {
      if (request === requestNumber.current) setSubmitError(submissionErrorMessage(reason));
    } finally {
      if (request === requestNumber.current) setSubmitting(false);
    }
  }

  async function sendFollowup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedQuestion = followupQuestion.trim();
    if (!followupConsent || !trimmedQuestion || trimmedQuestion.length > MAX_QUESTION_LENGTH
      || !investigation?.answer || busy) return;
    await followups.send(trimmedQuestion, { question: investigationQuestion, answer: investigation.answer });
  }

  const busy = submitting || restoring || followups.sending || Boolean(followups.pending)
    || Boolean(jobId && (!investigation || ['queued', 'running'].includes(investigation.status)));
  const relatedLimitReached = selectedIds.length >= MAX_RELATED_DOCUMENTS;

  return (
    <section className="document-investigation" aria-labelledby="document-investigation-heading">
      <header className="document-investigation-header">
        <div>
          <h2 id="document-investigation-heading">Investigate this document</h2>
          <p>Ask a question about this document, with optional context from documents you select.</p>
        </div>
      </header>

      <div className="document-investigation-limits">
        <strong>Scope and coverage</strong>
        <p>Questions are limited to 2,000 characters. You may select up to 4 additional documents. Up to 12,000 OCR characters per document are sent; empty or truncated OCR coverage is called out in the answer.</p>
        <p>Completed reports are retained for 30 days and lazily removed on the next investigation request; backups need separate cleanup. Queued or running jobs interrupted by a server restart are not resumed and fail after 5 minutes.</p>
      </div>

      <div className="document-investigation-prompts" aria-label="Starter questions">
        {STARTER_PROMPTS.map((prompt) => (
          <button key={prompt} type="button" className="btn ghost" onClick={() => { setQuestion(prompt); setConsented(false); }} disabled={busy}>
            {prompt}
          </button>
        ))}
      </div>

      <form onSubmit={(event) => void startInvestigation(event)}>
        <label className="document-investigation-question">
          Question
          <textarea
            value={question}
            maxLength={MAX_QUESTION_LENGTH}
            rows={4}
            disabled={busy}
            onChange={(event) => { setQuestion(event.target.value); setConsented(false); }}
            placeholder="What should I know about this document?"
            aria-describedby="document-investigation-question-count"
          />
        </label>
        <div id="document-investigation-question-count" className="document-investigation-count">
          {question.length} / {MAX_QUESTION_LENGTH} characters
        </div>

        <fieldset className="document-investigation-related" disabled={busy || linksLoading || searching}>
          <legend>Optional documents ({selectedIds.length} / {MAX_RELATED_DOCUMENTS})</legend>
          <p>Choose linked documents or search the library below. Nothing is selected automatically, and selections do not create relationships.</p>
          <h3>Linked documents</h3>
          {linksLoading ? <p role="status">Loading linked documents…</p> : null}
          {!linksLoading && !linksError && linkedDocuments.length === 0
            ? <p>No active linked documents are available.</p> : null}
          {linkedDocuments.length ? (
            <div className="document-investigation-related-list">
              {linkedDocuments.map((document) => (
                <label key={document.id}>
                  <input
                    type="checkbox"
                    checked={selectedIds.includes(document.id)}
                    disabled={!selectedIds.includes(document.id) && relatedLimitReached}
                    onChange={() => toggleRelated(document.id)}
                  />
                  <span>{document.title} <small>#{document.id}</small></span>
                </label>
              ))}
            </div>
          ) : null}
        </fieldset>
        {linksError ? (
          <div className="document-investigation-links-error" role="status">
            <p>Linked documents could not be loaded: {linksError}. You can retry or continue with this document only.</p>
            <Button size="sm" disabled={searching} onClick={() => setLinksAttempt((attempt) => attempt + 1)}>Retry linked documents</Button>
          </div>
        ) : null}

        <section className="document-investigation-search" aria-labelledby="document-investigation-search-heading">
          <h3 id="document-investigation-search-heading">Find other documents</h3>
          <p>Search Paperless by title or content. Search does not send the question or OCR to the AI provider.</p>
          <label htmlFor="document-investigation-search-query">Search terms</label>
          <div className="document-investigation-search-controls">
            <input id="document-investigation-search-query" type="search" value={searchQuery}
              maxLength={MAX_QUESTION_LENGTH} disabled={busy || searching}
              onChange={(event) => setSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  if (!busy && !linksLoading) void searchLibrary();
                }
              }}
              placeholder="Names, dates, or keywords" />
            <Button size="sm" disabled={busy || searching || !question.trim()}
              onClick={() => setSearchQuery(question.trim())}>Use question</Button>
            <Button size="sm" disabled={busy || linksLoading || searching || !searchQuery.trim()}
              onClick={() => void searchLibrary()}>{searching ? 'Searching…' : 'Search library'}</Button>
          </div>
          {searching ? <p role="status">Searching Paperless…</p> : null}
          {searchMessage ? <p role="status">{searchMessage}</p> : null}
          {searchError ? <p role="alert" className="document-investigation-error">Search failed: {searchError}</p> : null}
          {searchResults.length ? (
            <fieldset className="document-investigation-search-results" disabled={busy || searching || linksLoading}>
              <legend>Results from library search</legend>
              <div className="document-investigation-related-list">
                {searchResults.filter((document) => !linkedDocuments.some((linked) => linked.id === document.id)).map((document) => (
                  <label key={document.id}>
                    <input type="checkbox" checked={selectedIds.includes(document.id)}
                      disabled={!selectedIds.includes(document.id) && relatedLimitReached}
                      onChange={() => toggleRelated(document.id)} />
                    <span>{document.title} <small>#{document.id}{document.created ? ` · ${document.created.slice(0, 10)}` : ''}</small></span>
                  </label>
                ))}
              </div>
            </fieldset>
          ) : null}
        </section>

        <div className="document-investigation-consent">
          <h3>Before you send</h3>
          <p>Your question, document IDs and titles, and the OCR text for this document and any documents you explicitly select will be sent to OWL&apos;s configured AI gateway and its model provider, which may be an external service. Only send documents you are authorized to share. Completed reports are retained for 30 days; backups may be retained separately.</p>
          <label>
            <input type="checkbox" checked={consented} disabled={busy} onChange={(event) => setConsented(event.target.checked)} />
            I understand and agree to send this question and the selected documents for this investigation.
          </label>
        </div>

        <div className="document-investigation-submit">
          <Button type="submit" variant="primary" disabled={!consented || !question.trim()
            || question.trim().length > MAX_QUESTION_LENGTH || busy || linksLoading || searching}>
            {submitting ? 'Submitting…' : busy ? 'Investigation in progress…' : 'Start investigation'}
          </Button>
          {restoring ? <span role="status">Restoring saved investigation…</span> : null}
        </div>
      </form>

      {submitError ? <p role="alert" className="document-investigation-error">Could not start investigation: {submitError}</p> : null}
      {pollError ? (
        <div role="alert" className="document-investigation-error">
          <p>Could not refresh investigation status: {pollError}</p>
          {jobId ? <Button size="sm" onClick={() => setPollRevision((revision) => revision + 1)}>Retry loading saved investigation</Button> : null}
        </div>
      ) : null}

      {investigation ? (
        <section className="document-investigation-result" aria-labelledby="document-investigation-result-heading">
          <div className="document-investigation-result-heading">
            <h3 id="document-investigation-result-heading">Investigation</h3>
            <span className={`document-investigation-status is-${investigation.status}`}>{investigation.status}</span>
          </div>
          <p className="document-investigation-job">Saved job ID: <code>{investigation.id}</code></p>
          {investigation.status === 'queued' || investigation.status === 'running'
            ? <p role="status">OWL is preparing an answer. This page will refresh the status automatically. If a server restart interrupts it, the job is not resumed and will fail after 5 minutes.</p> : null}
          {investigation.status === 'failed'
            ? <p role="alert">{investigation.error || 'The investigation failed. Review your question and consent before trying again.'}</p> : null}
          {investigation.status === 'completed' && !pollError ? (
            <>
              <h4>Answer</h4>
              <p className="document-investigation-answer">{investigation.answer || 'No answer was returned.'}</p>
              <h4>Sources used</h4>
              {investigation.sources.length ? (
                <ul className="document-investigation-sources">
                  {investigation.sources.map((source) => (
                    <li key={source.id}>
                      <Link to={`/document-views/${source.id}`}>{source.title || `Document #${source.id}`}</Link>
                      <span> · document #{source.id}</span>
                    </li>
                  ))}
                </ul>
              ) : <p>No source documents were reported.</p>}
              <section className="document-investigation-followups" aria-labelledby="document-investigation-followups-heading">
                <h4 id="document-investigation-followups-heading">Follow-up questions</h4>
                <p>Follow-ups use the same sources. Up to five recent exchanges (24,000 characters total) and the approved OCR are sent to the configured AI provider. To include different documents, start a new investigation.</p>
                <p>This discussion is only visible during this visit and cannot yet be saved with the report. Follow-up answers remain in server memory for up to 24 hours or until restart; the original report follows the 30-day pilot retention above.</p>
                {!investigationQuestion ? <p>The original question is unavailable after reopening; follow-ups will use the report instead.</p> : null}
                {followups.turns.map((turn, index) => (
                  <div className="document-investigation-followup-turn" key={`${index}-${turn.question}`}>
                    <strong>Your question</strong>
                    <p>{turn.question}</p>
                    <strong>Answer</strong>
                    <p className="document-investigation-answer">{turn.answer}</p>
                  </div>
                ))}
                {followups.pending ? <p role="status">Preparing an answer to “{followups.pending.question}”…</p> : null}
                {followups.error ? <p role="alert" className="document-investigation-error">{followups.error}</p> : null}
                <form onSubmit={(event) => void sendFollowup(event)}>
                  <label className="document-investigation-question">
                    Ask a follow-up
                    <textarea value={followupQuestion} rows={3} maxLength={MAX_QUESTION_LENGTH}
                      disabled={busy} onChange={(event) => setFollowupQuestion(event.target.value)} />
                  </label>
                  <label className="document-investigation-followup-consent">
                    <input type="checkbox" checked={followupConsent} disabled={busy}
                      onChange={(event) => setFollowupConsent(event.target.checked)} />
                    I agree to send follow-up questions, recent conversation and the same approved documents for this visit.
                  </label>
                  <Button type="submit" variant="primary"
                    disabled={busy || !followupConsent || !followupQuestion.trim()}>
                    {followups.sending ? 'Submitting…' : 'Send follow-up'}
                  </Button>
                </form>
              </section>
              <div className="document-investigation-action">
                <p>No Owl action has been created. Open Actions to enter and review the action details yourself before saving.</p>
                <Button size="sm" onClick={onOpenActions}>Open Actions to draft a follow-up</Button>
              </div>
            </>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
