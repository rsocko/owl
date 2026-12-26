import { useEffect, useRef, useState } from 'react';
import { api } from '../lib/api';
import { humanize, type SourceDocument } from '../lib/documentSources';
import { PeriodEvidenceDetails, type AnalysisFailure, type AnalysisResponse, type PeriodEvidence } from './PeriodEvidenceDetails';
import { Button } from './ui';

type BackgroundRetry = {
  document_id: number;
  state: 'pending' | 'exhausted';
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | null;
  last_error: 'unavailable' | 'invalid' | 'ocr_unavailable' | 'document_error' | 'analysis_interrupted';
};
type RetryPage = { retries: BackgroundRetry[]; truncated: boolean; next_offset: number | null };

const base = '/api/covered-date-evidence';
const message = (error: unknown) => error instanceof Error ? error.message : 'The request could not be completed.';

export default function BackgroundPeriodRetries({ documents, onPreview, disabled, onRetryBusyChange }: {
  documents: SourceDocument[];
  onPreview: (document: SourceDocument) => void;
  disabled: boolean;
  onRetryBusyChange: (busy: boolean) => void;
}) {
  const [entries, setEntries] = useState<BackgroundRetry[] | null>(null);
  const [nextOffset, setNextOffset] = useState<number | null>(null);
  const [queueError, setQueueError] = useState<string | null>(null);
  const [busy, setBusy] = useState<'queue' | 'review' | 'retry' | null>(null);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [evidence, setEvidence] = useState<PeriodEvidence | null>(null);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [failure, setFailure] = useState<AnalysisFailure | null>(null);
  const [resultMessage, setResultMessage] = useState<string | null>(null);
  const [previousEvidence, setPreviousEvidence] = useState(false);
  const [queueCurrent, setQueueCurrent] = useState(false);
  const reviewRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (selectedId !== null) reviewRef.current?.focus();
  }, [selectedId]);

  async function loadQueue(offset: number, append: boolean) {
    setQueueError(null);
    try {
      const page = await api.get<RetryPage>(`${base}/retries?offset=${offset}`);
      if (!Array.isArray(page.retries) || typeof page.truncated !== 'boolean'
        || (page.truncated && (!Number.isInteger(page.next_offset) || page.next_offset === null || page.next_offset <= offset))
        || (!page.truncated && page.next_offset !== null)) {
        throw new Error('The server returned an invalid retry page.');
      }
      setEntries((current) => append
        ? [...new Map([...(current ?? []), ...page.retries].map((item) => [item.document_id, item])).values()]
        : page.retries);
      setNextOffset(page.next_offset);
      setQueueCurrent(true);
    } catch (reason) {
      setQueueError(`Could not load background retries: ${message(reason)}. Try again.`);
      setQueueCurrent(false);
    }
  }

  async function showQueue(offset = 0, append = false) {
    if (busy || disabled) return;
    setBusy('queue');
    await loadQueue(offset, append);
    setBusy(null);
  }

  async function review(id: number) {
    if (busy || disabled) return;
    setSelectedId(id);
    setEvidence(null);
    setDetailError(null);
    setFailure(null);
    setResultMessage(null);
    setPreviousEvidence(false);
    setBusy('review');
    try {
      setEvidence(await api.get<PeriodEvidence | null>(`${base}/${id}`));
    } catch (reason) {
      setDetailError(`Could not load saved evidence: ${message(reason)}. You can try loading it again.`);
    } finally {
      setBusy(null);
    }
  }

  async function retry() {
    if (selectedId === null || busy || disabled) return;
    setBusy('retry');
    onRetryBusyChange(true);
    setDetailError(null);
    setFailure(null);
    setResultMessage(null);
    setPreviousEvidence(evidence !== null);
    setQueueCurrent(false);
    try {
      const response = await api.post<AnalysisResponse>(`${base}/analyze`, { document_ids: [selectedId] });
      if (!Array.isArray(response.results) || !Array.isArray(response.failures) || !Array.isArray(response.retry_document_ids) || typeof response.complete !== 'boolean') {
        throw new Error('The server returned an unsupported analysis response.');
      }
      const next = response.results.find((item) => item.document_id === selectedId);
      const nextFailure = response.failures.find((item) => item.document_id === selectedId);
      if (!next && !nextFailure) throw new Error('The server returned no result for this document.');
      if (next) {
        setEvidence(next);
        setPreviousEvidence(false);
      }
      setFailure(nextFailure ?? null);
      setResultMessage(response.complete
        ? 'Analysis returned. Check the evidence and refreshed queue status below; completion does not confirm a covered period.'
        : 'Analysis is incomplete. Check the evidence, failure, and refreshed queue status below.');
    } catch (reason) {
      setDetailError(`Retry did not complete: ${message(reason)}. Previously saved evidence may still be available; reload it before relying on it.`);
    } finally {
      await loadQueue(0, false);
      setBusy(null);
      onRetryBusyChange(false);
    }
  }

  const currentEntry = entries?.find((item) => item.document_id === selectedId);
  const document = documents.find((item) => item.id === selectedId);

  return <section className="historical-retries" aria-label="Background covered-period retries">
    <h4>Background analysis retries</h4>
    <p>This queue covers the entire configured Paperless deployment, not just this correspondent. Entries may refer to moved or unavailable documents. Loading and reviewing the queue does not run AI. Automatic retries pause while covered-date AI is disabled.</p>
    <div className="historical-actions">
      <Button disabled={Boolean(busy) || disabled} onClick={() => void showQueue()}>
        {busy === 'queue' ? 'Loading queue…' : entries === null ? 'Load background retry queue' : 'Refresh retry queue'}
      </Button>
    </div>
    {queueError ? <p role="alert">{queueError}</p> : null}
    {entries !== null ? <>
      {!queueCurrent ? <p>Queue information may be out of date.</p> : null}
      {!entries.length ? <p>No background retries were returned.</p> : <ul className="historical-retry-list">
        {entries.map((item) => {
          const known = documents.find((candidate) => candidate.id === item.document_id);
          return <li key={item.document_id}>
            <div><strong>{known?.title || `Document #${item.document_id}`}</strong>{known ? ` · #${item.document_id}` : ' · Not in this correspondent’s loaded documents'}
              <p>{humanize(item.state)} · {item.attempts} of {item.max_attempts} automatic attempts · Last issue: {humanize(item.last_error)}</p>
              {item.next_attempt_at ? <p>Next attempt: {item.next_attempt_at}</p> : null}
            </div>
            <Button disabled={Boolean(busy) || disabled} onClick={() => void review(item.document_id)}>Review document #{item.document_id}</Button>
          </li>;
        })}
      </ul>}
      {nextOffset !== null ? <><p>More entries are available. The queue can change between pages; refresh to see the latest first page.</p>
        <Button disabled={Boolean(busy) || disabled} onClick={() => void showQueue(nextOffset, true)}>Load more retries</Button></> : null}
    </> : null}
    {selectedId !== null ? <section className="historical-result" aria-label={`Review background retry document ${selectedId}`} ref={reviewRef} tabIndex={-1}>
      <h5>Review {document?.title || `document #${selectedId}`} · #{selectedId}</h5>
      {document ? <Button disabled={Boolean(busy) || disabled} onClick={() => onPreview(document)}>Preview source document</Button> : <p>This document is not in the currently loaded correspondent. Verify its ID before retrying.</p>}
      {busy === 'review' ? <p role="status">Loading saved evidence…</p> : null}
      {detailError ? <p role="alert">{detailError}</p> : null}
      {failure ? <p role="alert">{failure.message} ({failure.code})</p> : null}
      {resultMessage ? <p role="status">{resultMessage}</p> : null}
      {busy === 'retry' ? <p role="status">Analyzing this document…</p> : null}
      {!busy && !detailError && !evidence && !failure ? <p>No saved evidence is available for this document.</p> : null}
      {previousEvidence && evidence ? <p>Saved evidence shown below is from before this retry.</p> : null}
      {evidence ? <PeriodEvidenceDetails result={evidence} /> : null}
      {entries !== null && queueCurrent ? currentEntry
        ? <p>Current queue status: {humanize(currentEntry.state)} · {currentEntry.attempts} of {currentEntry.max_attempts} automatic attempts.</p>
        : <p>{nextOffset !== null ? 'This document is not in the loaded queue pages; load more to check its current status.' : 'This document was not in the queue when it was last refreshed.'}</p> : null}
      <p>Retrying analyzes only document #{selectedId}. If covered-date AI is enabled, its OCR text may be sent to the configured provider, including an external service. No membership or period is confirmed.</p>
      <div className="historical-actions">
        <Button disabled={Boolean(busy) || disabled} onClick={() => void review(selectedId)}>Reload saved evidence</Button>
        <Button disabled={Boolean(busy) || disabled} onClick={() => void retry()}>{busy === 'retry' ? 'Retrying analysis…' : `Retry document #${selectedId}`}</Button>
      </div>
    </section> : null}
  </section>;
}
