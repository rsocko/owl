import {
  Archive, BadgeCheck, CalendarDays, Check, CircleDollarSign, ClipboardCheck,
  Copy, FileCheck2, FileText, Folder, HeartPulse, Link2, ListChecks, Mail,
  PlusCircle, Receipt, RefreshCw, Repeat2, Search, ShieldCheck, Signature,
  Sparkles, Trash2, Wallet, type LucideIcon,
} from 'lucide-react';
import { useCallback, useContext, useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { endpoints } from '../../lib/api';
import type { DocumentSeries, SeriesSuggestions } from '../../lib/documentSources';
import { toggleQuickAnswer, type QuickTriageAnswer, type QuickTriageReviewSummary } from '../../lib/quickTriage';
import { SeriesReviewContext, useSeriesReview } from './seriesReview';
import type useQuickTriage from './useQuickTriage';
import '../../styles/quick-triage.css';

type Choice = { id: QuickTriageAnswer; label: string; icon: LucideIcon };
const actions: Choice[] = [
  { id: 'pay', label: 'Pay', icon: Wallet }, { id: 'respond', label: 'Reply or submit', icon: Mail },
  { id: 'sign', label: 'Sign', icon: Signature }, { id: 'schedule', label: 'Schedule', icon: CalendarDays },
  { id: 'renew_cancel', label: 'Renew or cancel', icon: RefreshCw }, { id: 'review', label: 'Review', icon: Search },
  { id: 'nothing', label: 'Nothing', icon: BadgeCheck },
];
const money: Choice[] = [
  { id: 'bill_invoice', label: 'Bill or invoice', icon: Receipt }, { id: 'statement', label: 'Statement', icon: FileText },
  { id: 'eob_claim', label: 'EOB or claim', icon: HeartPulse }, { id: 'proof_of_payment', label: 'Proof of payment', icon: FileCheck2 },
  { id: 'payment_notice', label: 'Payment notice', icon: CalendarDays }, { id: 'money_owed', label: 'Money owed to me', icon: CircleDollarSign },
];
const belongs: Choice[] = [
  { id: 'series', label: 'Series', icon: Repeat2 }, { id: 'group', label: 'Group or project', icon: Folder },
  { id: 'related_document', label: 'Another document', icon: Link2 }, { id: 'other', label: 'Other', icon: PlusCircle },
];
const keep: Choice[] = [
  { id: 'reference', label: 'Reference', icon: Archive }, { id: 'tax_record', label: 'Tax record', icon: FileText },
  { id: 'warranty', label: 'Warranty', icon: ShieldCheck }, { id: 'legal_identity', label: 'Legal or identity', icon: ClipboardCheck },
  { id: 'duplicate', label: 'Duplicate', icon: Copy }, { id: 'junk', label: 'Junk', icon: Trash2 },
];

type QuickState = ReturnType<typeof useQuickTriage>;
type MoveCorrection = { operation: 'move'; document_ids: number[]; target_series_id: string };
type MovePreview = {
  correction: MoveCorrection;
  source: DocumentSeries;
  target: DocumentSeries | null;
  affected_matches: unknown[];
  affected_schedule_matches: unknown[];
  can_apply: boolean;
};

function QuickReviewProgress({ documentId, quick, blocked, reviewAreas, onOpenReview }: {
  documentId: number; quick: QuickState; blocked: boolean; reviewAreas: string[]; onOpenReview: (decision: string) => void;
}) {
  const [reviews, setReviews] = useState<Awaited<ReturnType<typeof endpoints.intake.quickTriageReviews>>>([]);
  const [refresh, setRefresh] = useState(0);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const reviewId = useId();
  const active = useRef(documentId);
  active.current = documentId;
  const answerKey = quick.draft.answers.join('|');
  // Inferred suggestions appear once analysis is fresh again, so recheck then.
  const suggestedKey = quick.suggested.join('|');
  useEffect(() => () => { active.current = -1; }, []);

  useEffect(() => {
    if (!quick.loaded || quick.unsaved) return undefined;
    const controller = new AbortController();
    setLoading(true);
    setError('');
    void endpoints.intake.quickTriageReviews(documentId, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        if (!Array.isArray(result) || !result.every((review) => review
          && ['pending', 'resolved'].includes(review.status)
          && typeof review.reason === 'string' && typeof review.metadata?.decision === 'string'
          && Number.isSafeInteger(review.metadata?.triage_revision)
          && (review.metadata.decision !== 'suggestions'
            || typeof review.metadata.suggestion_signature === 'string'))) {
          throw new Error('Review status was returned in an unexpected format.');
        }
        setReviews(result);
        setLoading(false);
      }
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) {
        setError(reason instanceof Error ? reason.message : 'Review status could not be loaded.');
        setLoading(false);
      }
    });
    return () => controller.abort();
  }, [documentId, quick.loaded, quick.unsaved, answerKey, suggestedKey, refresh]);

  const saveReview = async (request: () => Promise<unknown>) => {
    setBusy(true);
    setError('');
    try {
      await request();
      if (active.current === documentId) setRefresh((value) => value + 1);
    } catch (reason) {
      if (active.current === documentId) {
        setError(`${reason instanceof Error ? reason.message : 'Review could not be saved.'} Check review status before trying again.`);
      }
    } finally {
      if (active.current === documentId) setBusy(false);
    }
  };
  const markReviewed = (review: (typeof reviews)[number]) => saveReview(async () => {
    if (review.metadata.decision === 'suggestions') {
      const signature = review.metadata.suggestion_signature;
      if (!signature) throw new Error('AI suggestions are unavailable. Refresh review status.');
      await endpoints.intake.reviewQuickTriageSuggestions(documentId, signature);
    } else {
      await endpoints.intake.reviewQuickTriageDecision(
        documentId,
        review.metadata.decision,
        review.metadata.triage_revision,
      );
    }
  });
  const pending = reviews.filter((review) => review.status === 'pending');
  const setAside = reviews.filter((review) => review.metadata.outcome === 'set_aside');
  if (!quick.loaded) return null;
  return <section className="quick-triage-suggestion" aria-label="Review progress">
    <h4>Review progress</h4>
    <p>Review the relevant area above, then mark it reviewed. This does not confirm a match or complete a payment.</p>
    {error ? <div role="alert">{error} <button type="button" className="btn" onClick={() => setRefresh((value) => value + 1)}>Check review status</button></div> : null}
    {loading || quick.unsaved ? <p role="status">Checking saved review status…</p>
      : !error && !pending.length ? <p>No quick-triage follow-ups need review.</p> : null}
    {!loading && !quick.unsaved && pending.map((review) => {
      const unverified = review.metadata.decision === 'suggestions' && review.metadata.freshness !== 'fresh';
      return <div className="quick-triage-row" key={review.metadata.decision}>
        <span id={`${reviewId}-${review.metadata.decision}`}>{review.reason}{review.metadata.suggested_labels?.length
          ? ` · ${review.metadata.suggested_labels.join(', ')}` : ''}
          {unverified ? <><br />{review.metadata.freshness === 'stale'
            ? 'The document changed or has not been analyzed since. Re-evaluate it before marking these reviewed, or set them aside without accepting them.'
            : 'The analysis could not be checked. Try again before marking these reviewed, or set them aside without accepting them.'}</> : null}</span>
        {reviewAreas.includes(review.metadata.decision) ? <button type="button" className="btn ghost"
          aria-label={`View ${review.reason}`} onClick={() => onOpenReview(review.metadata.decision)}>View area</button> : null}
        {unverified ? <>
          <button type="button" className="btn" disabled={busy}
            onClick={() => setRefresh((value) => value + 1)}>Check again</button>
          <button type="button" className="btn" disabled={busy || quick.unsaved || Boolean(error)}
            onClick={() => void saveReview(() => endpoints.intake.reviewQuickTriageSuggestions(
              documentId, review.metadata.suggestion_signature!, 'set_aside'))}>Set aside</button>
        </> : null}
        <button type="button" className="btn" aria-describedby={`${reviewId}-${review.metadata.decision}`} disabled={busy || blocked || quick.unsaved || Boolean(error) || unverified}
          onClick={() => void markReviewed(review)}>Mark reviewed</button>
      </div>;
    })}
    {!loading && !quick.unsaved && setAside.map((review) => <div className="quick-triage-row" key={review.metadata.decision}>
      <span>AI suggestions set aside, not accepted · {review.metadata.suggested_labels?.join(', ')}</span>
      <button type="button" className="btn" disabled={busy || quick.unsaved || Boolean(error)}
        onClick={() => void saveReview(() => endpoints.intake.reopenQuickTriageSuggestions(
          documentId, review.metadata.suggestion_signature!))}>Reopen</button>
    </div>)}
  </section>;
}

function ChoiceGroup({ title, choices, tone, quick, shortcuts = false }: {
  title: string; choices: Choice[]; tone: string; quick: QuickState; shortcuts?: boolean;
}) {
  return <fieldset className={`quick-triage-group quick-triage-${tone}`}>
    <legend>{title}</legend>
    <div className={`quick-triage-choices${shortcuts ? ' quick-triage-money-grid' : ''}`}>
      {choices.map(({ id, label, icon: Icon }, index) => {
        const selected = quick.draft.answers.includes(id);
        const suggested = quick.suggested.includes(id);
        return <button key={id} type="button" className="quick-triage-choice" data-choice-id={id} aria-pressed={selected}
          disabled={!quick.loaded} onClick={() => quick.changeAnswers((values) => toggleQuickAnswer(values, id))}>
          <span><Icon size={15} aria-hidden="true" />{label}{suggested ? <Sparkles size={14} aria-label="Suggested by OWL" /> : selected ? <Check size={14} aria-hidden="true" /> : null}</span>
          {shortcuts ? <kbd>{index + 1}</kbd> : null}
        </button>;
      })}
    </div>
  </fieldset>;
}

function SeriesSuggestions({ documentId, sourceRevision, onChanged, onRelated, onReviewSummary }: {
  documentId: number; sourceRevision: string; onChanged: () => void; onRelated: () => void;
  onReviewSummary: (summary: QuickTriageReviewSummary) => void;
}) {
  const review = useContext(SeriesReviewContext);
  const [context, setContext] = useState<{ documentId: number; correspondentId: number | null; series: DocumentSeries[] } | null>(null);
  const [contextError, setContextError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const [movePreview, setMovePreview] = useState<MovePreview | null>(null);
  const [moveUncertain, setMoveUncertain] = useState(false);
  const [uncertainSeriesId, setUncertainSeriesId] = useState('');
  const [decisionUncertain, setDecisionUncertain] = useState(false);
  const [checkedDecision, setCheckedDecision] = useState<SeriesSuggestions | null>(null);
  const [seriesSearch, setSeriesSearch] = useState('');
  const activeDocument = useRef(documentId);
  useEffect(() => {
    const controller = new AbortController();
    activeDocument.current = documentId;
    setContext(null);
    setContextError('');
    void endpoints.documentSources.seriesContext(documentId, controller.signal).then((result) => {
      if (!controller.signal.aborted) {
        const data = result as { correspondent_id?: number | null; series: DocumentSeries[] };
        setContext({ documentId, correspondentId: data.correspondent_id ?? null, series: data.series });
      }
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setContextError(reason instanceof Error ? reason.message : 'Series could not be loaded.');
    });
    return () => { controller.abort(); activeDocument.current = -1; };
  }, [documentId, sourceRevision, revision]);

  const current = context?.documentId === documentId
    ? context.series.find((series) => series.document_ids.includes(documentId)) : undefined;
  const alternativeReview = useSeriesReview(documentId, Boolean(current), sourceRevision, true);
  const activeReview = current ? alternativeReview : review;
  useEffect(() => { setCheckedDecision(null); }, [activeReview?.result]);
  useEffect(() => {
    onReviewSummary({
      linked: current ? 1 : 0,
      suggested: (checkedDecision ?? activeReview?.result)?.candidates.length ?? 0,
      state: contextError || activeReview?.status === 'unavailable' ? 'unavailable'
        : !context || activeReview?.status === 'loading' ? 'loading'
          : (checkedDecision ?? activeReview?.result)?.limited ? 'limited' : 'ready',
    });
  }, [onReviewSummary, current, context, contextError, activeReview?.status, activeReview?.result, checkedDecision]);
  if (!review || !activeReview) return null;
  const seriesResult = checkedDecision ?? activeReview?.result;
  const entries = seriesResult?.candidates || [];
  const saveSeriesDecision = async (clear: boolean) => {
    const fingerprint = seriesResult?.decision_fingerprint;
    if ((!clear && !fingerprint) || decisionUncertain) return;
    setBusy('decision');
    setError('');
    try {
      if (clear) await endpoints.documentSources.clearNotSeries(documentId);
      else if (fingerprint) await endpoints.documentSources.markNotSeries(documentId, fingerprint);
      const checked = await endpoints.documentSources.seriesSuggestions(documentId, undefined, false, true);
      if (activeDocument.current !== documentId) return;
      setCheckedDecision(checked);
      activeReview.refresh();
      review.refresh();
      onChanged();
    } catch (reason) {
      if (activeDocument.current === documentId) {
        setDecisionUncertain(true);
        setError(`${reason instanceof Error ? reason.message : 'The series decision could not be saved.'} Check its saved status before trying again.`);
      }
    } finally { if (activeDocument.current === documentId) setBusy(''); }
  };
  const checkSeriesDecision = async () => {
    setBusy('decision');
    setError('');
    try {
      const checked = await endpoints.documentSources.seriesSuggestions(documentId, undefined, false, true);
      if (activeDocument.current !== documentId) return;
      setCheckedDecision(checked);
      setDecisionUncertain(false);
      review.refresh();
      onChanged();
    } catch (reason) {
      if (activeDocument.current === documentId) setError(reason instanceof Error ? reason.message : 'The saved series decision could not be checked.');
    } finally { if (activeDocument.current === documentId) setBusy(''); }
  };
  const act = async (id: string, fingerprint: string, dismiss: boolean) => {
    setBusy(id);
    setError('');
    try {
      if (dismiss) await endpoints.documentSources.dismissSeriesSuggestion(documentId, id, fingerprint);
      else {
        const updated = await endpoints.documentSources.confirmSeriesSuggestion(documentId, id, fingerprint);
        if (activeDocument.current === documentId) {
          setConfirmation(`Added to ${updated.name}. ${updated.title_addition?.message ?? 'Titles were not changed.'}`);
        }
      }
      if (activeDocument.current !== documentId) return;
      setRevision((value) => value + 1);
      activeReview.refresh();
      review.refresh();
      onChanged();
    } catch (reason) {
      if (activeDocument.current === documentId) {
        const message = reason instanceof Error ? reason.message : 'Series could not be updated.';
        if (dismiss) setError(message);
        else {
          setMoveUncertain(true);
          setUncertainSeriesId(id);
          setError(`${message} Check series membership before attempting another change.`);
        }
      }
    } finally { if (activeDocument.current === documentId) setBusy(''); }
  };
  const previewMove = async (target: DocumentSeries) => {
    if (!current || moveUncertain) return;
    setBusy(target.id);
    setError('');
    setMovePreview(null);
    const correction: MoveCorrection = { operation: 'move', document_ids: [documentId], target_series_id: target.id };
    try {
      const result = await endpoints.documentSources.previewSeriesCorrection(current.id, correction) as MovePreview;
      if (activeDocument.current === documentId) setMovePreview(result);
    } catch (reason) {
      if (activeDocument.current === documentId) setError(reason instanceof Error ? reason.message : 'The series change could not be previewed.');
    } finally { if (activeDocument.current === documentId) setBusy(''); }
  };
  const chooseSeries = async (target: DocumentSeries) => {
    if (current) { await previewMove(target); return; }
    if (moveUncertain) return;
    setBusy(target.id);
    setError('');
    try {
      const updated = await endpoints.documentSources.addSeriesMembers(target.id, [documentId]);
      if (activeDocument.current !== documentId) return;
      setConfirmation(`Added to ${updated.name}. ${updated.title_addition?.message ?? 'Titles were not changed.'}`);
      setRevision((value) => value + 1);
      review.refresh();
      onChanged();
    } catch (reason) {
      if (activeDocument.current === documentId) {
        setMoveUncertain(true);
        setUncertainSeriesId(target.id);
        setError(`${reason instanceof Error ? reason.message : 'The series change could not be confirmed.'} Check series membership before attempting another change.`);
      }
    } finally { if (activeDocument.current === documentId) setBusy(''); }
  };
  const applyMove = async () => {
    if (!movePreview || moveUncertain) return;
    setBusy('move');
    setError('');
    try {
      await endpoints.documentSources.applySeriesCorrection(movePreview.source.id, {
        correction: movePreview.correction, preview: movePreview, resolutions: [],
      });
      if (activeDocument.current !== documentId) return;
      setConfirmation(`Moved to ${movePreview.target?.name ?? 'the selected series'}. Review its period separately.`);
      setMovePreview(null);
      setRevision((value) => value + 1);
      review.refresh();
      alternativeReview.refresh();
      onChanged();
    } catch (reason) {
      if (activeDocument.current === documentId) {
        setMovePreview(null);
        setMoveUncertain(true);
        setUncertainSeriesId(movePreview.source.id);
        setError(`${reason instanceof Error ? reason.message : 'The series change could not be confirmed.'} Check series membership before attempting another change.`);
      }
    } finally { if (activeDocument.current === documentId) setBusy(''); }
  };
  const card = (entry: typeof entries[number]) => {
    const series = context?.series.find((item) => item.id === entry.series_id);
    return <article className="quick-triage-candidate quick-triage-series-card" key={entry.series_id}>
      <div className="quick-triage-series-heading">
        <span className="quick-triage-series-icon"><Repeat2 size={20} aria-hidden="true" /></span>
        <div className="quick-triage-series-copy"><strong>{series?.name || 'Series'}</strong>
          {series ? <p>{series.schedule?.cadence?.frequency ? `${series.schedule.cadence.frequency} · ` : ''}{series.document_ids.length} {series.document_ids.length === 1 ? 'document' : 'documents'}</p> : null}
        </div>
        <div className="quick-triage-row">
        <button type="button" className="btn" disabled={Boolean(busy) || !series || moveUncertain || decisionUncertain}
          onClick={() => { if (series && current) void previewMove(series); else void act(entry.series_id, entry.fingerprint, false); }}>{current ? 'Review switch' : 'Choose series'}</button>
        <button type="button" className="btn ghost" disabled={Boolean(busy) || decisionUncertain}
          aria-label={`Dismiss ${series?.name || 'series suggestion'}`}
          onClick={() => void act(entry.series_id, entry.fingerprint, true)}>Dismiss</button>
        </div>
      </div>
      {entry.possible_overlap ? <p>Possible overlap with an existing document; review before confirming.</p> : null}
      <details><summary>Match details</summary><p>{entry.reasons.join(' · ')}</p></details>
    </article>;
  };
  return <section className="quick-triage-suggestion" aria-label="Series suggestions">
    <h4><Repeat2 size={16} aria-hidden="true" /> Series</h4>
    {contextError ? <p role="alert">Series details unavailable: {contextError} <button type="button" className="btn ghost" onClick={() => setRevision((value) => value + 1)}>Retry</button></p> : null}
    {activeReview.status === 'loading' || (!context && !contextError) ? <p role="status"><RefreshCw className="intake-spin" size={14} /> Checking for series matches…</p> : null}
    {activeReview.status === 'unavailable' ? <p role="alert">Series suggestions unavailable: {activeReview.error} <button type="button" className="btn ghost" onClick={activeReview.refresh}>Retry</button></p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {decisionUncertain ? <button type="button" className="btn ghost" disabled={Boolean(busy)} onClick={() => void checkSeriesDecision()}>Check saved series decision</button> : null}
    {confirmation ? <div role="status"><p>{confirmation}</p><button type="button" className="btn" onClick={onRelated}>Review series period</button></div> : null}
    {current ? <p>Current series: <strong>{current.name}</strong></p> : null}
    {moveUncertain && uncertainSeriesId ? <p><a href={`#/coverage/series/${encodeURIComponent(uncertainSeriesId)}`}>Inspect series membership</a></p> : null}
    {movePreview ? <div role="region" aria-label="Review series switch">
      <p>Switch this document from <strong>{movePreview.source.name}</strong> to <strong>{movePreview.target?.name}</strong>? Its current membership will be replaced.</p>
      {movePreview.affected_matches.length || movePreview.affected_schedule_matches.length || !movePreview.can_apply
        ? <p>Period assignments need review before moving. <a href={`#/coverage/series/${encodeURIComponent(movePreview.source.id)}`}>Open series membership editor</a>.</p>
        : <><p>No period assignments will be changed.</p><button type="button" className="btn" disabled={Boolean(busy)} onClick={() => void applyMove()}>Confirm switch</button></>}
      <button type="button" className="btn ghost" disabled={Boolean(busy)} onClick={() => setMovePreview(null)}>Cancel</button>
    </div> : null}
    {activeReview.status === 'ready' && context?.documentId === documentId && !contextError && !entries.length && !current && !seriesResult?.not_series
      ? <p>No series matches found.</p> : null}
    {seriesResult?.limited ? <p>Results are limited; other matches may exist.</p> : null}
    {entries.length ? <p>Choosing a series may apply its automatic title rule.</p> : null}
    {entries[0] ? card(entries[0]) : null}
    {entries.length > 1 ? <details><summary>See other matches ({entries.length - 1})</summary>{entries.slice(1).map(card)}</details> : null}
    {!current && context?.documentId === documentId && !contextError && activeReview.status === 'ready' && seriesResult?.decision_fingerprint ? <div className="quick-triage-row">
      {seriesResult.not_series ? <><span>Not a series for now. New evidence or series changes can reopen this.</span>
        <button type="button" className="btn ghost" disabled={Boolean(busy) || decisionUncertain} onClick={() => void saveSeriesDecision(true)}>Reconsider series</button></>
        : <button type="button" className="btn ghost" disabled={Boolean(busy) || decisionUncertain || moveUncertain} onClick={() => void saveSeriesDecision(false)}>Not a series</button>}
    </div> : null}
    {context && !contextError ? <details>
      <summary>Find a series</summary>
      <label>Search this correspondent's series <input value={seriesSearch} onChange={(event) => setSeriesSearch(event.target.value)} /></label>
      <p>Choosing a series may apply its automatic title rule.</p>
      {context.series.filter((series) => series.id !== current?.id && series.name.toLocaleLowerCase().includes(seriesSearch.trim().toLocaleLowerCase())).map((series) =>
        <div className="quick-triage-row" key={series.id}><span>{series.name}</span>
          <button type="button" className="btn" disabled={Boolean(busy) || moveUncertain || decisionUncertain} onClick={() => void chooseSeries(series)}>{current ? 'Review switch' : 'Choose series'}</button>
        </div>)}
      {!context.series.some((series) => series.id !== current?.id && series.name.toLocaleLowerCase().includes(seriesSearch.trim().toLocaleLowerCase()))
        ? <p>No series match this search.</p> : null}
      {context.correspondentId ? <a href={`#/sources/${context.correspondentId}/series/new`}>Set up a new series</a>
        : <p>Set a correspondent to find or create a series.</p>}
    </details> : null}
  </section>;
}

export type QuickTriageReviewArea = 'payment' | 'payment_documents' | 'invoice' | 'series' | 'related' | 'actions';

export function useQuickTriageReviewSummaries(documentId: number | null) {
  const activeDocument = useRef(documentId);
  activeDocument.current = documentId;
  const [snapshot, setSnapshot] = useState<{ documentId: number | null; values: Partial<Record<QuickTriageReviewArea, QuickTriageReviewSummary>> }>({
    documentId, values: {},
  });
  const updateSummary = useCallback((area: QuickTriageReviewArea, summary: QuickTriageReviewSummary) => {
    if (activeDocument.current !== documentId) return;
    setSnapshot((current) => {
      const previous = current.documentId === documentId ? current.values[area] : undefined;
      if (previous?.linked === summary.linked && previous.suggested === summary.suggested && previous.state === summary.state) return current;
      return { documentId, values: { ...(current.documentId === documentId ? current.values : {}), [area]: summary } };
    });
  }, [documentId]);
  return { reviewSummary: snapshot.documentId === documentId ? snapshot.values : {}, updateSummary };
}

function summaryLabel(summary?: QuickTriageReviewSummary, area?: QuickTriageReviewArea) {
  if (!summary || summary.state === 'loading' || summary.state === 'checking') return 'Checking…';
  if (summary.state === 'unchecked') return 'Not checked';
  if (summary.state === 'unavailable') return 'Unavailable';
  return [summary.linked ? `${summary.linked} ${area === 'actions' ? 'confirmed' : 'linked'}` : '', `${summary.suggested} suggested`,
    summary.state === 'limited' ? 'limited' : ''].filter(Boolean).join(' · ');
}

export default function QuickTriagePanel({ documentId, sourceRevision, quick, onRelated, onSeriesChanged, actionReview, actionReviewDirty, relatedReview, groupReview, groupPending, paymentEvidence, paymentDocuments, invoiceReview, proposalEvidence, reviewSummary }: {
  documentId: number; sourceRevision: string; quick: QuickState;
  onRelated: () => void; onSeriesChanged: () => void;
  actionReview: ReactNode; actionReviewDirty: boolean; relatedReview: ReactNode;
  groupReview: ReactNode; groupPending: boolean;
  paymentEvidence: ReactNode; paymentDocuments?: ReactNode; invoiceReview: ReactNode; proposalEvidence?: ReactNode;
  reviewSummary?: Partial<Record<QuickTriageReviewArea, QuickTriageReviewSummary>>;
}) {
  const answers = quick.draft.answers;
  const showSeries = answers.includes('series') || answers.includes('statement');
  const showActions = answers.some((answer) => ['pay', 'respond', 'sign', 'schedule', 'renew_cancel', 'review', 'bill_invoice', 'statement', 'money_owed'].includes(answer));
  const showRelated = answers.some((answer) => ['proof_of_payment', 'payment_notice', 'eob_claim', 'related_document'].includes(answer));
  const showPayment = answers.some((answer) => ['pay', 'bill_invoice', 'statement', 'proof_of_payment', 'payment_notice'].includes(answer));
  const showInvoice = answers.some((answer) => ['proof_of_payment', 'payment_notice'].includes(answer));
  const showPaymentDocuments = answers.some((answer) => ['pay', 'bill_invoice', 'statement'].includes(answer));
  const reviewAreas = ['suggestions', 'tax',
    ...(showSeries ? ['series'] : []), ...(showPayment ? ['payment'] : []),
    ...(showActions || actionReviewDirty ? ['actions'] : []), ...(showRelated ? ['related'] : []),
    ...(showInvoice ? ['invoice'] : []), ...(showPaymentDocuments ? ['payment_documents'] : []),
    ...(answers.includes('group') || groupPending ? ['group'] : []), ...(answers.includes('other') ? ['other'] : [])];
  const panel = useRef<HTMLDivElement>(null);
  const choicesId = useId();
  const [choicesExpanded, setChoicesExpanded] = useState(true);
  const [seriesSummary, setSeriesSummary] = useState<QuickTriageReviewSummary>({ linked: 0, suggested: 0, state: 'loading' });
  useEffect(() => {
    setChoicesExpanded(true);
    setSeriesSummary({ linked: 0, suggested: 0, state: 'loading' });
  }, [documentId]);
  const openReview = (decision: string) => {
    const focusReview = () => {
      const target = panel.current?.querySelector<HTMLElement>(`[data-review-area="${decision}"]`);
      if (!target) return;
      if (target instanceof HTMLDetailsElement) target.open = true;
      target.scrollIntoView?.({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'nearest' });
      target.focus({ preventScroll: true });
    };
    if (decision === 'tax' && !choicesExpanded) {
      setChoicesExpanded(true);
      window.requestAnimationFrame(focusReview);
    } else focusReview();
  };
  const choiceGroups = [
    { choices: actions, tone: 'actions', title: 'What I need to do' },
    { choices: money, tone: 'money', title: 'Money' },
    { choices: belongs, tone: 'belongs', title: 'Belongs with' },
    { choices: keep, tone: 'keep', title: 'Keep' },
  ];
  const jumps: Array<{ area: QuickTriageReviewArea; label: string; icon: LucideIcon; visible: boolean; summary?: QuickTriageReviewSummary }> = [
    { area: 'payment', label: 'Transactions', icon: CircleDollarSign, visible: showPayment, summary: reviewSummary?.payment },
    { area: 'invoice', label: 'Invoice links', icon: Link2, visible: showInvoice, summary: reviewSummary?.invoice },
    { area: 'payment_documents', label: 'Payment documents', icon: Receipt, visible: showPaymentDocuments && Boolean(paymentDocuments), summary: reviewSummary?.payment_documents },
    { area: 'series', label: 'Series', icon: Repeat2, visible: showSeries, summary: seriesSummary },
    { area: 'related', label: 'Related documents', icon: Link2, visible: showRelated, summary: reviewSummary?.related },
    { area: 'actions', label: 'Actions', icon: ListChecks, visible: showActions || actionReviewDirty, summary: reviewSummary?.actions },
  ];
  return <div className="quick-triage" ref={panel}>
    <div className="quick-triage-heading" data-review-area="suggestions" tabIndex={-1}><div><h3>Quick triage</h3><p>Choose all that apply. Answers do not confirm a match or complete an action.</p>
      {quick.suggested.length ? <p><Sparkles size={14} aria-hidden="true" /> Suggested from existing actions. <button type="button" className="btn ghost" onClick={quick.acceptSuggested}>Accept suggested answers</button></p>
        : null}</div>
      <span role="status">{quick.status === 'saving' ? 'Saving…' : quick.status === 'ready' ? 'Saved' : quick.status === 'loading' ? 'Loading…' : 'Not saved'}</span>
    </div>
    {quick.status === 'error' || quick.status === 'conflict' ? <div className="quick-triage-error" role="alert">
      {quick.error}
      {quick.status === 'conflict'
        ? <button type="button" className="btn" onClick={() => { if (window.confirm('Discard these unsaved answers and reload the saved version?')) quick.reloadSaved(); }}>Reload saved answers</button>
        : <button type="button" className="btn" onClick={quick.retry}>Retry</button>}
    </div> : null}
    <button type="button" className="btn ghost quick-triage-choice-toggle" aria-expanded={choicesExpanded} aria-controls={choicesId}
      onClick={() => setChoicesExpanded((value) => !value)}>{choicesExpanded ? 'Collapse triage choices' : 'Edit triage choices'}</button>
    {!choicesExpanded ? <div className="quick-triage-summary" aria-label="Selected triage choices">
      {choiceGroups.flatMap(({ choices, tone, title }) => choices.filter((choice) => answers.includes(choice.id)).map(({ id, label, icon: Icon }) =>
        <button type="button" className={`quick-triage-summary-choice quick-triage-${tone}`} key={id}
          aria-label={`Edit triage choices: ${title}, ${label}`} onClick={() => {
            setChoicesExpanded(true);
            window.requestAnimationFrame(() => {
              const choice = document.getElementById(choicesId)?.querySelector<HTMLButtonElement>(`[data-choice-id="${id}"]`);
              const keepDetails = choice?.closest('details');
              if (keepDetails) keepDetails.open = true;
              choice?.focus();
            });
          }}><Icon size={15} aria-hidden="true" />{label}</button>))}
      {!answers.length ? <span>No choices yet</span> : null}
    </div> : null}
    <div id={choicesId} hidden={!choicesExpanded}>
    <ChoiceGroup title="What I need to do" choices={actions} tone="actions" quick={quick} />
    <ChoiceGroup title="Money" choices={money} tone="money" quick={quick} shortcuts />
    <ChoiceGroup title="Belongs with" choices={belongs} tone="belongs" quick={quick} />
    <details className="quick-triage-keep" data-review-area="tax" tabIndex={-1}><summary>Keep{keep.some((choice) => answers.includes(choice.id)) ? ' · selected' : ' · optional'}</summary>
      <ChoiceGroup title="Keep" choices={keep} tone="keep" quick={quick} />
    </details>
    </div>
    {answers.includes('other') ? <label className="quick-triage-note" data-review-area="other" tabIndex={-1}>What else should OWL know?
      <textarea maxLength={500} rows={2} value={quick.draft.note} onChange={(event) => quick.changeNote(event.target.value)} />
    </label> : null}
    {proposalEvidence}
    {(showSeries || showActions || showRelated || showPayment || actionReviewDirty || answers.includes('group') || groupPending) ? <section className="quick-triage-next">
      <nav className="quick-triage-jumps" aria-label="Jump to review">
        <h4>Jump to review</h4>
        <div>{jumps.filter((jump) => jump.visible).map(({ area, label, icon: Icon, summary }) =>
          <button type="button" key={area} className="quick-triage-jump"
            data-state={summary?.linked ? 'linked' : summary?.state === 'ready' && !summary.suggested ? 'clear' : 'review'}
            onClick={() => openReview(area)}>
            <Icon size={16} aria-hidden="true" /> {label}: {summaryLabel(summary, area)}
          </button>)}</div>
      </nav>
      <h3><ListChecks size={16} aria-hidden="true" /> Next steps</h3>
      {showPayment ? <section className="quick-triage-suggestion" aria-label="Tyrion transaction evidence" data-review-area="payment" tabIndex={-1}>{paymentEvidence}</section> : null}
      {showInvoice ? <div data-review-area="invoice" tabIndex={-1}>{invoiceReview}</div> : null}
      {showPaymentDocuments && paymentDocuments ? <section className="quick-triage-suggestion" aria-label="Payment documents" data-review-area="payment_documents" tabIndex={-1}>
        {actionReviewDirty ? <p>Save or discard action edits before changing payment documents.</p> : null}
        <fieldset className="quick-triage-payment-documents" disabled={actionReviewDirty}>{paymentDocuments}</fieldset>
      </section> : null}
      {showSeries ? <div data-review-area="series" tabIndex={-1}><SeriesSuggestions key={documentId} documentId={documentId} sourceRevision={sourceRevision} onChanged={onSeriesChanged} onRelated={onRelated} onReviewSummary={setSeriesSummary} /></div> : null}
      {showRelated ? <section className="quick-triage-suggestion" data-review-area="related" tabIndex={-1}>
        <h4><Link2 size={16} aria-hidden="true" /> Related documents</h4>{relatedReview}
      </section> : null}
      {showActions || actionReviewDirty ? <div className="quick-triage-suggestion"><details data-review-area="actions" tabIndex={-1}>
        <summary>Actions{actionReviewDirty ? ' · unsaved edits' : ''}</summary>
        <p>Review proposed actions and amounts before confirming.</p>{actionReview}
      </details></div> : null}
      {answers.includes('group') || groupPending ? <div data-review-area="group" tabIndex={-1}>{groupReview}</div> : null}
    </section> : null}
    <QuickReviewProgress key={`review-${documentId}`} documentId={documentId} quick={quick} blocked={actionReviewDirty || groupPending} reviewAreas={reviewAreas} onOpenReview={openReview} />
  </div>;
}
