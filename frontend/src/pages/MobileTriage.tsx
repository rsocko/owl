import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { CheckCircle2, FileText } from 'lucide-react';
import DocumentActionsPanel from '../components/DocumentActionsPanel';
import DocumentViewerModal from '../components/DocumentViewerModal';
import { endpoints } from '../lib/api';
import { documentActionMutation, type DocumentAction, type DocumentActionDraft, type DocumentActionStatus } from '../lib/documentActions';
import { triageItems, type InboxTriageDocument, type MobileTriageResponse, type RelationshipSuggestion, type TriageItem } from '../lib/mobileTriage';
import '../styles/document-workspace.css';
import '../styles/document-workspace-inbox.css';
import '../styles/mobile-triage.css';

type Filter = 'all' | 'related' | 'payment' | 'inbox' | 'action';
type CompletionOffer = { action_id: number; action_title: string; action_version: number; reason: string };
type Preview = { id: number; title: string };

function formatDate(value?: string | null) {
  if (!value) return 'No date';
  const date = new Date(`${value.slice(0, 10)}T00:00:00`);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
}

function formatAmount(value?: string | number | null) {
  if (value == null || value === '') return 'Not provided';
  const number = Number(value);
  return Number.isFinite(number) ? number.toLocaleString(undefined, { style: 'currency', currency: 'USD' }) : String(value);
}

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Please try again.';
}

export default function MobileTriage() {
  const [data, setData] = useState<MobileTriageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [scope, setScope] = useState<'ready' | 'all'>('ready');
  const [filter, setFilter] = useState<Filter>('all');
  const [inbox, setInbox] = useState<InboxTriageDocument[]>([]);
  const [inboxLoaded, setInboxLoaded] = useState(false);
  const [inboxLoading, setInboxLoading] = useState(false);
  const [inboxCursor, setInboxCursor] = useState<string | null>(null);
  const [inboxError, setInboxError] = useState('');
  const [skipped, setSkipped] = useState<Set<string>>(new Set());
  const [decided, setDecided] = useState<Set<string>>(new Set());
  const [paymentDecisions, setPaymentDecisions] = useState(0);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(false);
  const [childBusy, setChildBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const locked = busy || childBusy;
  const [notice, setNotice] = useState('');
  const [undoDismissal, setUndoDismissal] = useState<{ key: string; documentId: number; otherId: number } | null>(null);
  const request = useRef(0);

  const loadQueue = useCallback(async () => {
    const generation = ++request.current;
    setError('');
    try {
      const result = await endpoints.intake.mobileTriage();
      if (request.current === generation) setData(result);
    } catch (reason) {
      if (request.current === generation) setError(`Could not load the review queue: ${message(reason)}`);
    } finally {
      if (request.current === generation) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const activeRequest = request;
    void loadQueue();
    return () => { activeRequest.current++; };
  }, [loadQueue]);

  const loadInbox = useCallback(async (cursor: string | null = null) => {
    setInboxLoading(true);
    setInboxError('');
    try {
      const result = await endpoints.intake.documents({ pageSize: 50, cursor }) as {
        documents: InboxTriageDocument[];
        next_cursor: string | null;
      };
      setInbox((current) => cursor ? [...current, ...result.documents.filter((item) => !current.some((existing) => existing.id === item.id))] : result.documents);
      setInboxCursor(result.next_cursor);
      setInboxLoaded(true);
    } catch (reason) {
      setInboxError(`Could not load Inbox: ${message(reason)}`);
    } finally {
      setInboxLoading(false);
    }
  }, []);

  useEffect(() => {
    if (scope === 'all' && !inboxLoaded && !inboxLoading && !inboxError) void loadInbox();
  }, [scope, inboxLoaded, inboxLoading, inboxError, loadInbox]);

  const available = useMemo(() => data
    ? triageItems(data, inbox, scope === 'all').filter((item) => (
      (filter === 'all' || item.kind === filter) && !skipped.has(item.key) && !decided.has(item.key)
    ))
    : [], [data, inbox, scope, filter, skipped, decided]);
  const item = available[0];
  const handled = (key: string, text: string, dismissal?: { documentId: number; otherId: number }) => {
    setDecided((current) => new Set(current).add(key));
    setUndoDismissal(dismissal ? { key, ...dismissal } : null);
    setNotice(text);
    void loadQueue();
  };
  const undo = async () => {
    if (!undoDismissal) return;
    setBusy(true);
    setError('');
    try {
      await endpoints.intake.restoreRelationship(undoDismissal.documentId, undoDismissal.otherId);
      setDecided((current) => {
        const next = new Set(current);
        next.delete(undoDismissal.key);
        return next;
      });
      setUndoDismissal(null);
      setNotice('Suggestion restored.');
      await loadQueue();
    } catch (reason) { setError(`Suggestion could not be restored: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const saveAction = async (action: DocumentAction, draft: DocumentActionDraft) => {
    if (action.version == null) { setError('Action version is unavailable. Reload before saving.'); return; }
    setBusy(true);
    setError('');
    try {
      await endpoints.actionQueue.updateAction(String(action.id), { version: action.version, ...documentActionMutation(draft, action) });
      setNotice('Action details saved.');
      await loadQueue();
    } catch (reason) { setError(`Action could not be saved: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const setActionStatus = async (action: DocumentAction, status: DocumentActionStatus, snoozedUntil?: string) => {
    if (!item || action.version == null) { setError('Action version is unavailable. Reload before saving.'); return; }
    setBusy(true);
    setError('');
    try {
      await endpoints.actionQueue.updateAction(String(action.id), {
        version: action.version, status, ...(snoozedUntil ? { snoozed_until: snoozedUntil } : {}),
      });
      handled(item.key, 'Action marked done.');
    } catch (reason) { setError(`Action could not be updated: ${message(reason)}`); }
    finally { setBusy(false); }
  };

  return (
    <div className="mobile-triage">
      <header className="mobile-triage-header">
        <div><h1>Triage</h1><p>One decision at a time.</p></div>
        <div className="mobile-triage-progress"><CheckCircle2 size={17} /> {decided.size + paymentDecisions} {decided.size + paymentDecisions === 1 ? 'decision' : 'decisions'} this session</div>
      </header>
      <div className="mobile-triage-body">
        <div className="mobile-triage-scopes" role="group" aria-label="Queue scope">
          <button type="button" disabled={locked || dirty} aria-pressed={scope === 'ready'} onClick={() => { setScope('ready'); if (filter === 'inbox' || filter === 'action') setFilter('all'); }}>Ready to review</button>
          <button type="button" disabled={locked || dirty} aria-pressed={scope === 'all'} onClick={() => setScope('all')}>View all items</button>
        </div>
        <p className="mobile-triage-hint">{scope === 'ready' ? 'Suggestions and payment indicators already found by OWL. Opening this queue does not run checks.' : 'Review your Inbox and actions, or manually check for evidence.'}</p>
        <div className="mobile-triage-filters" role="group" aria-label="Review type">
          {(['all', 'related', 'payment', ...(scope === 'all' ? ['inbox', 'action'] as const : [])] as Filter[]).map((value) => (
            <button type="button" disabled={locked || dirty} key={value} aria-pressed={filter === value} onClick={() => setFilter(value)}>
              {({ all: 'All', related: 'Related', payment: 'Payment', inbox: 'Inbox', action: 'Actions' })[value]}
            </button>
          ))}
        </div>
        {error ? <div className="mobile-triage-alert" role="alert">{error} <button type="button" onClick={() => void loadQueue()}>Retry</button></div> : null}
        {inboxError && scope === 'all' ? <div className="mobile-triage-alert" role="alert">{inboxError} <button type="button" onClick={() => void loadInbox(inboxLoaded ? inboxCursor : null)}>Retry</button></div> : null}
        {notice ? <div className="mobile-triage-notice" role="status">{notice} {undoDismissal ? <button type="button" disabled={locked || dirty} onClick={() => void undo()}>Undo dismissal</button> : null}</div> : null}
        {dirty ? <p className="mobile-triage-hint">Save action changes before moving to another card.</p> : null}
        {data?.prefetch_failures || data?.inbox_prefetch_failed ? <p className="mobile-triage-hint">Some background relationship checks failed. Existing suggestions may be out of date.</p> : null}
        {data?.prefetch_attempts === 0 && !data.inbox_prefetch_failed ? <p className="mobile-triage-hint">Background discovery has not run yet. Suggestions can appear after the scheduled job runs.</p> : null}
        <div className="mobile-triage-count">{loading ? 'Loading review queue…' : `${available.length} ${available.length === 1 ? 'card' : 'cards'} available`}{scope === 'all' && inboxCursor ? ' · more Inbox items available' : ''}</div>
        {item?.kind === 'related' ? (
          <RelatedCard key={item.key} suggestion={item.suggestion} busy={busy} setBusy={setBusy} onPreview={setPreview} onHandled={(text, dismissal) => handled(item.key, text, dismissal)} />
        ) : item?.kind === 'payment' || item?.kind === 'action' ? (
          <ActionCard key={item.key} item={item} busy={locked} dirty={dirty} allowChecks={scope === 'all'} onBusyChange={setChildBusy} onPaymentDecision={() => setPaymentDecisions((current) => current + 1)} onDirtyChange={setDirty} onPreview={setPreview} onSave={saveAction} onStatus={setActionStatus} onRefresh={loadQueue} />
        ) : item?.kind === 'inbox' ? (
          <section className="mobile-triage-card">
            <div className="mobile-triage-card-heading"><span>Inbox review</span><h2>{item.document.correspondent_name || 'Unknown correspondent'}</h2><p>{item.document.title}</p></div>
            <div className="mobile-triage-card-content">
              <DocumentButton document={item.document} onPreview={setPreview} />
              <p>{item.document.document_type_name || 'Document type not set'} · {formatDate(item.document.created)}</p>
              <p>Review suggested fields, make corrections, and choose how to file in Inbox.</p>
              <Link className="mobile-triage-primary" to={`/inbox?document=${item.document.id}`}>Review and file</Link>
            </div>
          </section>
        ) : scope === 'all' && inboxLoading ? <p role="status">Loading Inbox…</p> : !loading && data ? (
          <section className="mobile-triage-empty"><CheckCircle2 size={28} /><h2>Nothing ready</h2><p>{skipped.size ? 'Skipped cards are set aside for this session.' : scope === 'ready' ? 'No stored evidence is available for review right now.' : 'No cards are available in this view.'}</p>{scope === 'ready' ? <button type="button" onClick={() => setScope('all')}>View all items</button> : null}</section>
        ) : null}
        {item ? <button className="mobile-triage-skip" type="button" disabled={locked || dirty} onClick={() => { setSkipped((current) => new Set(current).add(item.key)); setNotice('Skipped for this session.'); }}>Skip for now</button> : null}
        {scope === 'all' && inboxCursor ? <button className="mobile-triage-load-more" type="button" disabled={inboxLoading || locked || dirty} onClick={() => void loadInbox(inboxCursor)}>{inboxLoading ? 'Loading Inbox…' : 'Load more Inbox items'}</button> : null}
        {skipped.size ? <button className="mobile-triage-restore" type="button" disabled={locked || dirty} onClick={() => setSkipped(new Set())}>Show skipped cards</button> : null}
      </div>
      {preview ? <DocumentViewerModal documentId={preview.id} title={preview.title} onClose={() => setPreview(null)} /> : null}
    </div>
  );
}

function DocumentButton({ document, onPreview }: { document: Preview; onPreview: (document: Preview) => void }) {
  return <button type="button" className="mobile-triage-document" onClick={() => onPreview(document)}><FileText size={19} /><span>{document.title}</span><strong>View</strong></button>;
}

function RelatedCard({ suggestion, busy, setBusy, onPreview, onHandled }: {
  suggestion: RelationshipSuggestion;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onPreview: (document: Preview) => void;
  onHandled: (text: string, dismissal?: { documentId: number; otherId: number }) => void;
}) {
  const { document, candidate } = suggestion;
  const recommendation = candidate.recommendation;
  const initialType = recommendation.relationship_type === 'supports'
    && recommendation.reason_codes.some((reason) => reason === 'possible_payment_receipt' || reason === 'payment_evidence')
    ? 'payment_evidence'
    : recommendation.relationship_type === 'same_sequence' ? '' : recommendation.relationship_type;
  const [relationshipType, setRelationshipType] = useState(initialType);
  const [reverse, setReverse] = useState(false);
  const [error, setError] = useState('');
  const [offer, setOffer] = useState<CompletionOffer | null>(null);
  const [linked, setLinked] = useState(false);
  const [projectionWarning, setProjectionWarning] = useState('');

  const dismiss = async () => {
    setBusy(true); setError('');
    try {
      await endpoints.intake.dismissRelationship(document.id, candidate.document.id);
      onHandled('Suggestion dismissed.', { documentId: document.id, otherId: candidate.document.id });
    } catch (reason) { setError(`Suggestion could not be dismissed: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const link = async () => {
    if (!relationshipType) return;
    setBusy(true); setError('');
    try {
      const directional = relationshipType === 'follows' || relationshipType === 'supersedes' || relationshipType === 'supports';
      const source = directional ? recommendation.source_document_id : document.id;
      const target = directional ? recommendation.target_document_id : candidate.document.id;
      const response = (relationshipType === 'payment_evidence'
        ? await endpoints.relationships.createPaymentEvidence({ left_document_id: document.id, right_document_id: candidate.document.id })
        : await endpoints.relationships.create({
          source_document_id: reverse && directional ? target : source,
          target_document_id: reverse && directional ? source : target,
          relationship_type: relationshipType,
          provenance: 'user',
          confidence: recommendation.confidence,
          reason_codes: recommendation.reason_codes,
          priority_adjustment: recommendation.priority_adjustment,
          priority_explanation: recommendation.priority_explanation,
        })) as { completion_offer?: CompletionOffer | null; projection?: { synced?: boolean; error?: string | null } | null };
      setLinked(true);
      if (response.projection?.synced === false) setProjectionWarning(`Saved in OWL, but Paperless sync failed: ${response.projection.error || 'Retry relationship sync.'}`);
      if (response.completion_offer) setOffer(response.completion_offer);
      if (!response.completion_offer && response.projection?.synced !== false) onHandled('Documents linked.');
    } catch (reason) { setError(`Documents could not be linked: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const finishOffer = async (complete: boolean) => {
    if (!offer) return;
    setBusy(true); setError('');
    try {
      if (complete) await endpoints.actionQueue.updateAction(String(offer.action_id), { version: offer.action_version, status: 'completed' });
      onHandled(`${complete ? 'Documents linked and action marked done.' : 'Documents linked; action remains open.'}${projectionWarning ? ' Paperless sync needs attention.' : ''}`);
    } catch (reason) { setError(`Action could not be completed: ${message(reason)}`); }
    finally { setBusy(false); }
  };
  const nameFor = (id: number) => id === document.id ? document.title : candidate.document.title;
  const first = reverse ? recommendation.target_document_id : recommendation.source_document_id;
  const second = reverse ? recommendation.source_document_id : recommendation.target_document_id;
  return (
    <section className="mobile-triage-card">
      <div className="mobile-triage-card-heading"><span>Related review</span><h2>{document.correspondent_name || candidate.document.correspondent_name || 'Unknown correspondent'}</h2><p>{document.title}</p></div>
      <div className="mobile-triage-card-content">
        <h3>Do these documents belong together?</h3>
        <DocumentButton document={document} onPreview={onPreview} />
        <DocumentButton document={candidate.document} onPreview={onPreview} />
        <div className="mobile-triage-evidence"><strong>Why OWL suggested this</strong><p>{recommendation.reason_codes.length ? recommendation.reason_codes.map((reason) => reason.replaceAll('_', ' ')).join(' · ') : 'Similar document details'}</p><small>Found {formatDate(suggestion.fetched_at)}{suggestion.stale ? ' · May be out of date' : ''}{suggestion.limited ? ' · Search was limited' : ''}</small></div>
        {suggestion.due_date ? <p><strong>Due:</strong> {formatDate(suggestion.due_date)}</p> : null}
        {!linked ? <>
          <label className="mobile-triage-field">Relationship type
            <select value={relationshipType} onChange={(event) => setRelationshipType(event.target.value)}>
              <option value="">Choose a relationship</option>
              <option value="follows">Later notice / follows</option>
              <option value="supersedes">Replacement / supersedes</option>
              <option value="supports">Supporting document</option>
              <option value="related">Other related document</option>
              <option value="possible_duplicate">Possible duplicate</option>
              <option value="payment_evidence">Payment receipt / evidence</option>
            </select>
          </label>
          {['follows', 'supersedes', 'supports'].includes(relationshipType) ? <p>{nameFor(first)} → {nameFor(second)} <button type="button" onClick={() => setReverse(!reverse)}>Reverse direction</button></p> : null}
          <p>Linking preserves both documents and does not complete an action.</p>
          <div className="mobile-triage-actions"><button type="button" disabled={busy} onClick={() => void dismiss()}>Not related</button><button type="button" className="mobile-triage-primary" disabled={busy || !relationshipType} onClick={() => void link()}>Link documents</button></div>
        </> : null}
        {projectionWarning ? <p className="mobile-triage-alert" role="alert">{projectionWarning}</p> : null}
        {offer ? <div><p>{offer.reason} <strong>{offer.action_title}</strong></p><div className="mobile-triage-actions"><button type="button" disabled={busy} onClick={() => void finishOffer(false)}>Leave open</button><button type="button" className="mobile-triage-primary" disabled={busy} onClick={() => void finishOffer(true)}>Mark action done</button></div></div> : null}
        {linked && !offer ? <button type="button" onClick={() => onHandled('Documents linked. Paperless sync needs attention.')}>Continue</button> : null}
        {error ? <p className="mobile-triage-alert" role="alert">{error}</p> : null}
      </div>
    </section>
  );
}

function ActionCard({ item, busy, dirty, allowChecks, onBusyChange, onPaymentDecision, onDirtyChange, onPreview, onSave, onStatus, onRefresh }: {
  item: Extract<TriageItem, { kind: 'payment' | 'action' }>;
  busy: boolean;
  dirty: boolean;
  allowChecks: boolean;
  onBusyChange: (busy: boolean) => void;
  onPaymentDecision: () => void;
  onDirtyChange: (dirty: boolean) => void;
  onPreview: (document: Preview) => void;
  onSave: (action: DocumentAction, draft: DocumentActionDraft) => Promise<void>;
  onStatus: (action: DocumentAction, status: DocumentActionStatus, snoozedUntil?: string) => Promise<void>;
  onRefresh: () => Promise<void>;
}) {
  const { action } = item;
  return (
    <section className="mobile-triage-card">
      <div className="mobile-triage-card-heading"><span>{item.kind === 'payment' ? 'Payment review' : 'Action review'}</span><h2>{action.correspondent || action.payee_or_owner || 'Unknown correspondent'}</h2><p>{action.title || action.document_title}</p></div>
      <div className="mobile-triage-card-content">
        {action.document_id ? <DocumentButton document={{ id: action.document_id, title: action.document_title || `Document #${action.document_id}` }} onPreview={onPreview} /> : <p>Source document unavailable.</p>}
        {action.linked_documents?.filter((document) => document.document_id !== action.document_id).map((document) => (
          <DocumentButton key={document.document_id} document={{ id: document.document_id, title: document.title || `Document #${document.document_id}` }} onPreview={onPreview} />
        ))}
        <dl className="mobile-triage-details"><div><dt>Amount</dt><dd>{formatAmount(action.amount)}</dd></div><div><dt>Due</dt><dd>{formatDate(action.due_date)}</dd></div><div><dt>Document date</dt><dd>{formatDate(action.document_date)}</dd></div><div><dt>Reference</dt><dd>{action.reference || 'Not provided'}</dd></div></dl>
        <details open={item.kind === 'payment'} className="mobile-triage-edit"><summary>{item.kind === 'payment' ? 'Review payment and action' : 'Review or correct action'}</summary>
          <DocumentActionsPanel actions={[action]} selectedActionId={action.id} onSelectAction={() => {}} onSave={onSave} onCreate={async () => { throw new Error('Add actions in the Actions workspace.'); }} onStatus={onStatus} onRefresh={onRefresh} onBusyChange={onBusyChange} onPaymentDecision={onPaymentDecision} onDirtyChange={onDirtyChange} busy={busy} triageMode allowChecks={allowChecks} />
        </details>
        {!dirty && !busy ? <div className="mobile-triage-more-links">
          {action.document_id ? <Link to={`/inbox?document=${action.document_id}&tab=metadata`}>Correct document fields</Link> : null}
          <Link to={`/actions/${action.id}`}>Open action workspace</Link>
        </div> : null}
      </div>
    </section>
  );
}
