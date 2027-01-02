import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { OcrAssessment } from '../../hooks/useOcrSummary';
import { endpoints, type DocumentLink } from '../../lib/api';
import { Button } from '../ui';
import ComparisonReview from './ComparisonReview';
import type { MetadataState, PageCountState } from './comparisonRows';
import DeleteDocumentConfirmation from './DeleteDocumentConfirmation';
import type { IntakeCore } from './documentDetailsModel';
import DocumentPreviewPane from './DocumentPreviewPane';
import QuickTriageDialog from './QuickTriageDialog';
import type { PdfScrollHandle, PdfScrollPosition, PdfScrollSync } from './pdfScrollSync';
import PrimaryRows, { usePrimaryChoice, type ComparisonPeriod } from './PrimaryChoice';
import RelationshipRows from './RelationshipRows';
import '../../styles/document-workspace-inbox.css';

const SYNC_SCROLL_KEY = 'owl_comparison_sync_scroll';

export default function DocumentComparisonDialog({ documentId, otherId, otherPeriod, currentLabel = 'Current', otherLabel = 'Other', periodKey, suggestionIds = [], reviewableIds = [], candidates = [], contextLabel, period, onDismissSuggestion, onReviewPeriod, onPrimarySaved, onDeleted, review, onLinkChanged, onClose }: {
  documentId: number;
  otherId: number;
  otherPeriod?: string;
  currentLabel?: string;
  otherLabel?: string;
  periodKey?: string;
  suggestionIds?: number[];
  reviewableIds?: number[];
  /** Every document that can be picked on either side. */
  candidates?: number[];
  contextLabel?: string;
  period?: ComparisonPeriod;
  onDismissSuggestion?: (id: number) => Promise<void>;
  onReviewPeriod?: (id: number) => void;
  onPrimarySaved?: () => void;
  /** Refreshes the opening page after a document is deleted. */
  onDeleted?: (id: number) => void | Promise<void>;
  /** Set when opened from duplicate review. */
  review?: { score: number; onReviewLater?: () => void; onDismiss?: () => void };
  onLinkChanged?: (link: DocumentLink) => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [pair, setPair] = useState<[number, number]>([documentId, otherId]);
  const [metadata, setMetadata] = useState<Record<number, MetadataState>>({});
  const [pageCounts, setPageCounts] = useState<Record<number, PageCountState>>({});
  const [scores, setScores] = useState<Record<number, number | null | undefined>>({});
  const [revision, setRevision] = useState(0);
  const assessing = useRef(new Map<number, Promise<unknown>>());
  const [missing, setMissing] = useState<number[]>([]);
  const [keptMissing, setKeptMissing] = useState<number[]>([]);
  const [deleted, setDeleted] = useState<number[]>([]);
  const deletionGeneration = useRef(new Map<number, number>());
  const [confirmingDelete, setConfirmingDelete] = useState<number | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  const [quickDocument, setQuickDocument] = useState<number | null>(null);
  const [dismissed, setDismissed] = useState<number[]>([]);
  const [actionMessage, setActionMessage] = useState('');
  const [actionError, setActionError] = useState('');
  const [lastDeletion, setLastDeletion] = useState<{ id: number; eventId: string } | null>(null);
  const [autoAnalyze, setAutoAnalyze] = useState<boolean | null>(null);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsError, setSettingsError] = useState('');
  const [syncScroll, setSyncScroll] = useState(() => localStorage.getItem(SYNC_SCROLL_KEY) !== 'false');
  const [syncMessage, setSyncMessage] = useState('');
  const syncEnabled = useRef(syncScroll);
  syncEnabled.current = syncScroll;
  const scrollHandles = useRef<[PdfScrollHandle | null, PdfScrollHandle | null]>([null, null]);
  const lastScrolled = useRef<0 | 1>(0);
  const scrollBindings = useMemo(() => ([0, 1] as const).map((side): PdfScrollSync => ({
    register: (handle) => {
      scrollHandles.current[side] = handle;
      if (!handle || !syncEnabled.current) return;
      const source = scrollHandles.current[lastScrolled.current];
      const target = scrollHandles.current[1 - lastScrolled.current];
      const position = source?.read();
      if (position) target?.move(position);
    },
    onScroll: (position: PdfScrollPosition) => {
      lastScrolled.current = side;
      if (syncEnabled.current) scrollHandles.current[1 - side]?.move(position);
    },
  })), []);
  const [leftId, rightId] = pair;
  const allIds = [...new Set([documentId, otherId, ...candidates])];
  const primaryChoice = usePrimaryChoice(period, allIds.filter((id) => !deleted.includes(id)), documentId, onPrimarySaved);
  const primaryRows = period ? <PrimaryRows choice={primaryChoice} ids={pair} /> : null;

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
  useEffect(() => { setPair([documentId, otherId]); }, [documentId, otherId]);
  useEffect(() => {
    let active = true;
    void endpoints.duplicates.comparisonSettings().then((settings) => {
      if (active) setAutoAnalyze(settings.auto_analyze);
    }).catch((reason: unknown) => {
      if (active) setSettingsError(reason instanceof Error ? reason.message : 'Comparison settings unavailable.');
    });
    return () => { active = false; };
  }, []);
  // Returning from Paperless may mean a document changed or was moved to its trash.
  useEffect(() => {
    const recheck = () => setRevision((value) => value + 1);
    window.addEventListener('focus', recheck);
    return () => window.removeEventListener('focus', recheck);
  }, []);
  useEffect(() => {
    let active = true;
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
    for (const id of [leftId, rightId]) {
      const generation = deletionGeneration.current.get(id) ?? 0;
      void endpoints.intake.documentCore(id)
        .then((result) => {
          if (!active || generation !== (deletionGeneration.current.get(id) ?? 0)) return;
          const core = result as IntakeCore;
          setMetadata((current) => ({ ...current, [id]: { status: 'ready', core } }));
          setMissing((current) => current.filter((item) => item !== id));
          // It was restored from the Paperless trash.
          setDeleted((current) => current.filter((item) => item !== id));
          loadPageCount(id, core.document.page_count);
        })
        .catch((reason: unknown) => {
          if (!active || generation !== (deletionGeneration.current.get(id) ?? 0)) return;
          setMetadata((current) => ({
            ...current, [id]: { status: 'unavailable', message: reason instanceof Error ? reason.message : 'Try again.' },
          }));
          if ((reason as { status?: number } | null)?.status === 404) {
            setMissing((current) => current.includes(id) ? current : [...current, id]);
          }
          loadPageCount(id);
        });
    }
    // Scores any unscored or changed document from its existing OCR text; Paperless is not modified.
    for (const id of [leftId, rightId]) {
      let request = assessing.current.get(id);
      if (!request) {
        request = endpoints.ocrQuality.assessDocument(id).finally(() => assessing.current.delete(id));
        assessing.current.set(id, request);
      }
      void request.then((result) => {
        setScores((current) => ({ ...current, [id]: (result as OcrAssessment).machine_score ?? null }));
      }).catch(() => {
        // Text quality is supplementary, so a failure keeps any earlier score.
        setScores((current) => current[id] === undefined ? { ...current, [id]: null } : current);
      });
    }
    return () => { active = false; };
  }, [leftId, rightId, revision]);

  const changeAutoAnalyze = async (enabled: boolean) => {
    setSettingsSaving(true);
    setSettingsError('');
    try {
      const saved = await endpoints.duplicates.saveComparisonSettings(enabled);
      setAutoAnalyze(saved.auto_analyze);
    } catch (reason) {
      setSettingsError(reason instanceof Error ? reason.message : 'Comparison settings could not be saved.');
    } finally {
      setSettingsSaving(false);
    }
  };

  const finishDeletion = async (id: number, done: string) => {
    deletionGeneration.current.set(id, (deletionGeneration.current.get(id) ?? 0) + 1);
    setDeleted((current) => [...current, id]);
    setActionError('');
    setActionMessage(done);
    try {
      await onDeleted?.(id);
    } catch {
      setActionError('This page could not refresh. Reload it to see the current state.');
    }
  };

  const cleanUp = async (id: number) => {
    if (busyId !== null) return;
    setBusyId(id);
    setActionError('');
    setActionMessage('');
    try {
      await endpoints.documents.cleanUpDeleted(id);
      await finishDeletion(id, `Removed #${id} from its series and periods.`);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : 'The document could not be removed.');
    } finally {
      setBusyId(null);
    }
  };

  const act = async (id: number, action: (id: number) => Promise<void>, done: string, failure: string) => {
    if (busyId !== null) return;
    setBusyId(id);
    setActionError('');
    setActionMessage('');
    try {
      await action(id);
      setDismissed((current) => [...current, id]);
      setActionMessage(done);
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : failure);
    } finally {
      setBusyId(null);
    }
  };

  const heading = (id: number) => `${id === documentId ? currentLabel : otherLabel} · #${id}`;
  const periodValue = (id: number) => {
    if (period) {
      return period.documentIds.includes(id)
        ? { text: period.key, comparable: period.key } : { text: 'Not assigned', comparable: null };
    }
    return id === otherId && otherPeriod ? { text: otherPeriod, comparable: otherPeriod } : null;
  };
  const retry = () => setRevision((value) => value + 1);
  const changeSync = (enabled: boolean) => {
    syncEnabled.current = enabled;
    setSyncScroll(enabled);
    localStorage.setItem(SYNC_SCROLL_KEY, String(enabled));
    setSyncMessage('');
    if (enabled) {
      const position = scrollHandles.current[lastScrolled.current]?.read();
      if (position) scrollHandles.current[1 - lastScrolled.current]?.move(position);
    }
  };
  const disableSyncForBrowser = () => {
    changeSync(false);
    setSyncMessage('Scroll sync is off because it requires the OWL viewer in both panes.');
  };

  // Portaled so the opening page's label, input and heading styles cannot reach the dialog.
  return createPortal(<dialog ref={dialog} className="document-comparison-dialog" aria-labelledby="document-comparison-title"
    onCancel={(event) => { event.preventDefault(); onClose(); }}>
    <header className="document-comparison-header">
      <h2 id="document-comparison-title">Compare documents</h2>
      {contextLabel ? <span className="text-muted">{contextLabel}</span> : null}
      <div className="document-comparison-header-actions">
        {review?.onReviewLater ? <Button size="sm" onClick={review.onReviewLater}>Review later</Button> : null}
        {review?.onDismiss ? <Button size="sm" onClick={review.onDismiss}>Dismiss</Button> : null}
        <Button size="sm" aria-label="Close comparison" onClick={onClose}>Close</Button>
      </div>
    </header>
    <div className="document-comparison-body">
    {actionMessage ? <p role="status">{actionMessage} {lastDeletion ? <Button size="sm" disabled={busyId !== null}
      onClick={() => void (async () => {
        setBusyId(lastDeletion.id);
        setActionError('');
        try {
          await endpoints.documents.restoreDeletion(lastDeletion.eventId);
          setDeleted((current) => current.filter((id) => id !== lastDeletion.id));
          setLastDeletion(null);
          setActionMessage(`Restored #${lastDeletion.id} in Paperless. OWL series, period assignments and review work must be reviewed separately.`);
          setRevision((value) => value + 1);
          try {
            await onDeleted?.(lastDeletion.id);
          } catch {
            setActionError('Restored in Paperless, but this page could not refresh. Reload it to see the current state.');
          }
        } catch (reason) {
          setActionError(reason instanceof Error ? reason.message : 'Restore could not be confirmed. Check Paperless.');
        } finally {
          setBusyId(null);
        }
      })()}>Restore in Paperless</Button> : null}</p> : null}
    {actionError ? <p role="alert">{actionError}</p> : null}
    {pair.filter((id) => missing.includes(id) && !keptMissing.includes(id) && !deleted.includes(id)).map((id) =>
      <div key={id} className="document-comparison-notice" role="alert">
        <strong>#{id} is no longer in Paperless.</strong>
        <span>It may be in the trash and can be restored there.</span>
        <Button size="sm" variant="primary" disabled={busyId !== null} onClick={() => void cleanUp(id)}>
          {busyId === id ? 'Removing…' : 'Remove from series and periods'}
        </Button>
        <Button size="sm" onClick={() => setKeptMissing((current) => [...current, id])}>Keep for now</Button>
      </div>)}
    {pair.some((id) => deleted.includes(id)) ? primaryRows ? <section className="document-comparison-metadata" aria-label="Period primary">
      <table><tbody>{primaryRows}</tbody></table>
    </section> : null : <ComparisonReview key={`${leftId}:${rightId}`} ids={pair} headings={[heading(leftId), heading(rightId)]}
      leadingRows={<>
        <RelationshipRows ids={pair} metadata={metadata} preferredPrimaryId={period?.primaryId} review={Boolean(review)}
          onChanged={onLinkChanged} onDelete={setConfirmingDelete} onClose={onClose} />
        {primaryRows}
      </>}
      metadata={metadata} pageCounts={pageCounts} scores={scores} periodValue={periodValue} revision={revision}
      autoAnalyze={autoAnalyze} settingsSaving={settingsSaving} settingsError={settingsError}
      onAutoAnalyzeChange={(enabled) => void changeAutoAnalyze(enabled)} onReload={retry} />}
    {pair.map((id) => {
      const state = metadata[id];
      const pages = pageCounts[id];
      return <div key={id}>
        {state?.status === 'unavailable' && !missing.includes(id) ? <p role="status">Metadata for document #{id} unavailable: {state.message}{' '}
          <button type="button" className="intake-series-link" onClick={retry}>Retry metadata</button></p> : null}
        {pages?.status === 'unavailable' && !missing.includes(id) ? <p role="status">Page count for document #{id} unavailable: {pages.message}{' '}
          <button type="button" className="intake-series-link" onClick={retry}>Retry page count</button></p> : null}
      </div>;
    })}
    <div className="document-comparison-sync">
      <label title="Match page and position in both documents">
        <input type="checkbox" checked={syncScroll} onChange={(event) => changeSync(event.target.checked)} />
        Sync scrolling
      </label>
      <span className="text-muted">Uses the OWL viewer. The shorter document stops at its last page.</span>
      {syncMessage ? <span role="status">{syncMessage}</span> : null}
    </div>
    <div className="document-comparison-previews">
      {pair.map((id, side) => {
        const state = metadata[id];
        const pages = pageCounts[id];
        const gone = missing.includes(id) || deleted.includes(id);
        const label = id === documentId ? `${currentLabel} document preview`
          : pair.includes(documentId) ? 'Other document preview' : `Other document #${id} preview`;
        return <section key={id} aria-label={label}>
          <div className="document-comparison-pane-head">
            {allIds.length > 2 ? <select aria-label={side === 0 ? 'Left document' : 'Right document'} value={id}
              onChange={(event) => {
                const next = Number(event.target.value);
                lastScrolled.current = side === 0 ? 1 : 0;
                setPair(side === 0 ? [next, rightId] : [leftId, next]);
              }}>
              {allIds.map((option) => <option key={option} value={option} disabled={option === pair[1 - side]}>
                #{option}{option === documentId ? ` (${currentLabel.toLowerCase()})` : ''}{option === pair[1 - side] ? ' — shown on other side' : ''}
              </option>)}
            </select> : <h3>{heading(id)}</h3>}
            {pages?.status === 'ready' ? <span className="text-muted">{pages.count} {pages.count === 1 ? 'page' : 'pages'}</span> : null}
            <div className="document-comparison-actions" aria-label={`Actions for document ${id}`}>
              {!gone ? <Button size="sm" disabled={busyId !== null} onClick={() => setQuickDocument(id)}>Quick triage</Button> : null}
              {!gone && state?.status === 'ready' && state.core.paperless_url
                ? <a className="btn sm" href={state.core.paperless_url} target="_blank" rel="noopener noreferrer">Open in Paperless</a> : null}
              {!gone && onReviewPeriod && reviewableIds.includes(id) ? <Button size="sm" onClick={() => onReviewPeriod(id)}>Review period match</Button> : null}
              {!gone && onDismissSuggestion && suggestionIds.includes(id) && !dismissed.includes(id)
                ? <Button size="sm" disabled={busyId !== null} onClick={() => void act(id, onDismissSuggestion,
                  `Document #${id} is no longer suggested for ${periodKey}. It remains in the series.`, 'The period suggestion could not be dismissed.')}>
                  {busyId === id ? 'Saving…' : 'Not in this period'}
                </Button> : null}
              {!gone ? <Button size="sm" variant="danger" disabled={busyId !== null}
                onClick={() => setConfirmingDelete(id)}>Delete</Button> : null}
            </div>
          </div>
          <div className="document-comparison-preview">
            {gone ? <p className="document-comparison-gone">Source document unavailable</p>
              : <DocumentPreviewPane title={`document #${id}`} previewUrl={`${endpoints.documents.previewUrl(id)}#page=1&view=FitH`}
                  requireOwlViewer={syncScroll} scrollSync={scrollBindings[side]} onSyncUnavailable={disableSyncForBrowser} />}
          </div>
        </section>;
      })}
    </div>
    </div>
    {quickDocument !== null ? <QuickTriageDialog documentId={quickDocument} onClose={() => setQuickDocument(null)} /> : null}
    {confirmingDelete !== null ? <DeleteDocumentConfirmation documentId={confirmingDelete}
      title={(() => {
        const state = metadata[confirmingDelete];
        return state?.status === 'ready' ? state.core.document.title : undefined;
      })()}
      onCancel={() => setConfirmingDelete(null)}
      onDelete={async () => {
        const id = confirmingDelete;
        const result = await endpoints.documents.delete(id, id === leftId ? 'comparison_left' : 'comparison_right');
        setConfirmingDelete(null);
        setLastDeletion(result?.status === 'completed' && result.deletion_event_id
          ? { id, eventId: result.deletion_event_id } : null);
        await finishDeletion(id, result?.status === 'already_missing'
          ? `#${id} was already unavailable in Paperless. OWL cleanup is complete.`
          : `Deleted #${id}. You can restore it from the Paperless trash.`);
      }} /> : null}
  </dialog>, document.body);
}
