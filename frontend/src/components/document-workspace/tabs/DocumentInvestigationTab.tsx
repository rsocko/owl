import { useEffect, useRef, useState, type FormEvent } from 'react';
import { Link } from 'react-router-dom';
import { api, endpoints } from '../../../lib/api';
import { Button } from '../../ui';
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

const MAX_RELATED_DOCUMENTS = 4;
const MAX_QUESTION_LENGTH = 2000;
const POLL_INTERVAL_MS = 2000;
const MAX_RETRY_INTERVAL_MS = 30_000;
const STARTER_PROMPTS = [
  'Summarize this document and identify its key dates, amounts, and obligations.',
  'What should I verify in this document before taking action?',
  'Compare this document with the selected linked documents. What changed?',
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
  const requestNumber = useRef(0);
  const jobStatus = useRef<InvestigationStatus | null>(null);

  useEffect(() => () => {
    requestNumber.current += 1;
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLinksLoading(true);
    setLinksError(null);
    setLinkedDocuments([]);
    setSelectedIds([]);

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
  }

  async function startInvestigation(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmedQuestion = question.trim();
    if (!consented || !trimmedQuestion || trimmedQuestion.length > MAX_QUESTION_LENGTH
      || submitting || selectedIds.length > MAX_RELATED_DOCUMENTS) return;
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
      });
      if (request !== requestNumber.current) return;
      safeSaveJobId(documentId, result.id);
      jobStatus.current = result.status;
      setInvestigation(result);
      setJobId(result.id);
    } catch (reason) {
      if (request === requestNumber.current) setSubmitError(submissionErrorMessage(reason));
    } finally {
      if (request === requestNumber.current) setSubmitting(false);
    }
  }

  const busy = submitting || restoring || Boolean(jobId && (!investigation || ['queued', 'running'].includes(investigation.status)));
  const relatedLimitReached = selectedIds.length >= MAX_RELATED_DOCUMENTS;

  return (
    <section className="document-investigation" aria-labelledby="document-investigation-heading">
      <header className="document-investigation-header">
        <div>
          <h2 id="document-investigation-heading">Investigate this document</h2>
          <p>Ask a question about this document, with optional context from linked documents.</p>
        </div>
      </header>

      <div className="document-investigation-limits">
        <strong>Scope and coverage</strong>
        <p>Questions are limited to 2,000 characters. You may select up to 4 active linked documents. Up to 12,000 OCR characters per document are sent; empty or truncated OCR coverage is called out in the answer.</p>
        <p>Completed reports are retained for 30 days and lazily removed on the next investigation request; backups need separate cleanup. Queued or running jobs interrupted by a server restart are not resumed and fail after 5 minutes.</p>
      </div>

      <div className="document-investigation-prompts" aria-label="Starter questions">
        {STARTER_PROMPTS.map((prompt) => (
          <button key={prompt} type="button" className="btn ghost" onClick={() => setQuestion(prompt)} disabled={busy}>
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
            onChange={(event) => setQuestion(event.target.value)}
            placeholder="What should I know about this document?"
            aria-describedby="document-investigation-question-count"
          />
        </label>
        <div id="document-investigation-question-count" className="document-investigation-count">
          {question.length} / {MAX_QUESTION_LENGTH} characters
        </div>

        <fieldset className="document-investigation-related" disabled={busy || linksLoading}>
          <legend>Optional linked documents ({selectedIds.length} / {MAX_RELATED_DOCUMENTS})</legend>
          <p>Only active direct OWL document relationships are available here. Nothing else is selected automatically.</p>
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
            <Button size="sm" onClick={() => setLinksAttempt((attempt) => attempt + 1)}>Retry linked documents</Button>
          </div>
        ) : null}

        <div className="document-investigation-consent">
          <h3>Before you send</h3>
          <p>The OCR text for this document and any linked documents you explicitly select will be sent to OWL&apos;s configured AI gateway and its model provider, which may be an external service. Only send documents you are authorized to share. Completed reports are retained for 30 days; backups may be retained separately.</p>
          <label>
            <input type="checkbox" checked={consented} disabled={busy} onChange={(event) => setConsented(event.target.checked)} />
            I understand and agree to send the selected OCR text for this investigation.
          </label>
        </div>

        <div className="document-investigation-submit">
          <Button type="submit" variant="primary" disabled={!consented || !question.trim()
            || question.trim().length > MAX_QUESTION_LENGTH || busy || linksLoading}>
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
              <div className="document-investigation-action">
                <p>Want to follow up? No Owl action has been created. Open Actions to enter and review the action details yourself before saving.</p>
                <Button size="sm" onClick={onOpenActions}>Open Actions to draft a follow-up</Button>
              </div>
            </>
          ) : null}
        </section>
      ) : null}
    </section>
  );
}
