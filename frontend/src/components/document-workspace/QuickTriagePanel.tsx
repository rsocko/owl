import {
  Archive, BadgeCheck, CalendarDays, Check, CircleDollarSign, ClipboardCheck,
  Copy, FileCheck2, FileText, Folder, HeartPulse, Link2, ListChecks, Mail,
  PlusCircle, Receipt, RefreshCw, Repeat2, Search, ShieldCheck, Signature,
  Sparkles, Trash2, Wallet, type LucideIcon,
} from 'lucide-react';
import { useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import { endpoints } from '../../lib/api';
import type { DocumentSeries } from '../../lib/documentSources';
import { toggleQuickAnswer, type QuickTriageAnswer } from '../../lib/quickTriage';
import { SeriesReviewContext } from './seriesReview';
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

function ChoiceGroup({ title, choices, tone, quick, shortcuts = false }: {
  title: string; choices: Choice[]; tone: string; quick: QuickState; shortcuts?: boolean;
}) {
  return <fieldset className={`quick-triage-group quick-triage-${tone}`}>
    <legend>{title}</legend>
    <div className={`quick-triage-choices${shortcuts ? ' quick-triage-money-grid' : ''}`}>
      {choices.map(({ id, label, icon: Icon }, index) => {
        const selected = quick.draft.answers.includes(id);
        const suggested = quick.suggested.includes(id);
        return <button key={id} type="button" className="quick-triage-choice" aria-pressed={selected}
          disabled={!quick.loaded} onClick={() => quick.changeAnswers((values) => toggleQuickAnswer(values, id))}>
          <span><Icon size={15} aria-hidden="true" />{label}{suggested ? <Sparkles size={14} aria-label="Suggested by OWL" /> : selected ? <Check size={14} aria-hidden="true" /> : null}</span>
          {shortcuts ? <kbd>{index + 1}</kbd> : null}
        </button>;
      })}
    </div>
  </fieldset>;
}

function SeriesSuggestions({ documentId, sourceRevision, onChanged, onRelated }: {
  documentId: number; sourceRevision: string; onChanged: () => void; onRelated: () => void;
}) {
  const review = useContext(SeriesReviewContext);
  const [context, setContext] = useState<{ documentId: number; series: DocumentSeries[] } | null>(null);
  const [contextError, setContextError] = useState('');
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState('');
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState('');
  const activeDocument = useRef(documentId);
  useEffect(() => {
    const controller = new AbortController();
    activeDocument.current = documentId;
    setContext(null);
    setContextError('');
    void endpoints.documentSources.seriesContext(documentId, controller.signal).then((result) => {
      if (!controller.signal.aborted) setContext({ documentId, series: (result as { series: DocumentSeries[] }).series });
    }).catch((reason: unknown) => {
      if (!controller.signal.aborted) setContextError(reason instanceof Error ? reason.message : 'Series could not be loaded.');
    });
    return () => { controller.abort(); activeDocument.current = -1; };
  }, [documentId, sourceRevision, revision]);

  if (!review) return null;
  const entries = review.result?.candidates || [];
  const current = context?.documentId === documentId
    ? context.series.find((series) => series.document_ids.includes(documentId)) : undefined;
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
      review.refresh();
      onChanged();
    } catch (reason) {
      if (activeDocument.current === documentId) setError(reason instanceof Error ? reason.message : 'Series could not be updated.');
    } finally { if (activeDocument.current === documentId) setBusy(''); }
  };
  const card = (entry: typeof entries[number]) => {
    const series = context?.series.find((item) => item.id === entry.series_id);
    return <article className="quick-triage-candidate" key={entry.series_id}>
      <strong>{series?.name || 'Series'}</strong>
      <p>{entry.reasons.join(' · ')}</p>
      {entry.possible_overlap ? <p>Possible overlap with an existing document; review before confirming.</p> : null}
      <p>Choosing a series may apply its automatic title rule.</p>
      <div className="quick-triage-row">
        <button type="button" className="btn" disabled={Boolean(busy) || !series}
          onClick={() => void act(entry.series_id, entry.fingerprint, false)}>Choose series</button>
        <button type="button" className="btn ghost" disabled={Boolean(busy)}
          aria-label={`Dismiss ${series?.name || 'series suggestion'}`}
          onClick={() => void act(entry.series_id, entry.fingerprint, true)}>Dismiss</button>
      </div>
    </article>;
  };
  return <section className="quick-triage-suggestion" aria-label="Series suggestions">
    <h4>Series match</h4>
    {contextError ? <p role="alert">Series details unavailable: {contextError} <button type="button" className="btn ghost" onClick={() => setRevision((value) => value + 1)}>Retry</button></p> : null}
    {review.status === 'loading' || (!context && !contextError) ? <p role="status"><RefreshCw className="intake-spin" size={14} /> Checking for series matches…</p> : null}
    {review.status === 'unavailable' ? <p role="alert">Series suggestions unavailable: {review.error} <button type="button" className="btn ghost" onClick={review.refresh}>Retry</button></p> : null}
    {error ? <p role="alert">{error}</p> : null}
    {confirmation ? <div role="status"><p>{confirmation}</p><button type="button" className="btn" onClick={onRelated}>Review series period</button></div> : null}
    {current ? <p>Current series: <strong>{current.name}</strong></p> : null}
    {review.status === 'ready' && context?.documentId === documentId && !contextError && !entries.length && !current
      ? <p>No series matches found.</p> : null}
    {review.result?.limited ? <p>Results are limited; other matches may exist.</p> : null}
    {entries[0] ? card(entries[0]) : null}
    {entries.length > 1 ? <details><summary>See other matches ({entries.length - 1})</summary>{entries.slice(1).map(card)}</details> : null}
  </section>;
}

export default function QuickTriagePanel({ documentId, sourceRevision, quick, onRelated, onSeriesChanged, actionReview, actionReviewDirty, relatedReview, groupReview, groupPending, paymentEvidence }: {
  documentId: number; sourceRevision: string; quick: QuickState;
  onRelated: () => void; onSeriesChanged: () => void;
  actionReview: ReactNode; actionReviewDirty: boolean; relatedReview: ReactNode;
  groupReview: ReactNode; groupPending: boolean;
  paymentEvidence: ReactNode;
}) {
  const answers = quick.draft.answers;
  const showSeries = answers.includes('series') || answers.includes('statement');
  const showActions = answers.some((answer) => ['pay', 'respond', 'sign', 'schedule', 'renew_cancel', 'review', 'bill_invoice', 'statement'].includes(answer));
  const showRelated = answers.some((answer) => ['proof_of_payment', 'payment_notice', 'eob_claim', 'related_document'].includes(answer));
  const showPayment = answers.some((answer) => ['pay', 'bill_invoice', 'statement', 'proof_of_payment', 'payment_notice'].includes(answer));
  return <div className="quick-triage">
    <div className="quick-triage-heading"><div><h3>Quick triage</h3><p>Choose all that apply. Answers do not confirm a match or complete an action.</p>
      {quick.suggested.length ? <p><Sparkles size={14} aria-hidden="true" /> Suggested from existing actions. <button type="button" className="btn ghost" onClick={quick.acceptSuggested}>Accept suggested answers</button></p>
        : <p>Suggestions from existing actions appear when available.</p>}</div>
      <span role="status">{quick.status === 'saving' ? 'Saving…' : quick.status === 'ready' ? 'Saved' : quick.status === 'loading' ? 'Loading…' : 'Not saved'}</span>
    </div>
    {quick.status === 'error' || quick.status === 'conflict' ? <div className="quick-triage-error" role="alert">
      {quick.error}
      {quick.status === 'conflict'
        ? <button type="button" className="btn" onClick={() => { if (window.confirm('Discard these unsaved answers and reload the saved version?')) quick.reloadSaved(); }}>Reload saved answers</button>
        : <button type="button" className="btn" onClick={quick.retry}>Retry</button>}
    </div> : null}
    <ChoiceGroup title="What I need to do" choices={actions} tone="actions" quick={quick} />
    <ChoiceGroup title="Money" choices={money} tone="money" quick={quick} shortcuts />
    <ChoiceGroup title="Belongs with" choices={belongs} tone="belongs" quick={quick} />
    <details className="quick-triage-keep"><summary>Keep{keep.some((choice) => answers.includes(choice.id)) ? ' · selected' : ' · optional'}</summary>
      <ChoiceGroup title="Keep" choices={keep} tone="keep" quick={quick} />
    </details>
    {answers.includes('other') ? <label className="quick-triage-note">What else should OWL know?
      <textarea maxLength={500} rows={2} value={quick.draft.note} onChange={(event) => quick.changeNote(event.target.value)} />
    </label> : null}
    {(showSeries || showActions || showRelated || showPayment || actionReviewDirty || answers.includes('group') || groupPending) ? <section className="quick-triage-next">
      <h3><ListChecks size={16} aria-hidden="true" /> Next steps</h3>
      {showSeries ? <SeriesSuggestions key={documentId} documentId={documentId} sourceRevision={sourceRevision} onChanged={onSeriesChanged} onRelated={onRelated} /> : null}
      {showPayment ? <section className="quick-triage-suggestion" aria-label="Tyrion transaction evidence"><h4>Tyrion transaction evidence</h4>{paymentEvidence}</section> : null}
      {showActions || actionReviewDirty ? <div className="quick-triage-suggestion"><details>
        <summary>Actions{actionReviewDirty ? ' · unsaved edits' : ''}</summary>
        <p>Review proposed actions and amounts before confirming.</p>{actionReview}
      </details></div> : null}
      {showRelated ? <div className="quick-triage-suggestion"><details>
        <summary>Related documents and payments</summary>
        <p>Review possible links without confirming them automatically.</p>{relatedReview}
      </details></div> : null}
      {answers.includes('group') || groupPending ? groupReview : null}
    </section> : null}
  </div>;
}
