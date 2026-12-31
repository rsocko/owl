import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, endpoints } from '../lib/api';
import { isRejectedSeriesSetup } from '../lib/seriesSetupRecovery';
import { humanize, type DocumentSeries, type SeriesAnalysisResult, type SourceDocument } from '../lib/documentSources';
import { SourceDocumentList } from './SourceDocumentEvidence';
import HistoricalPeriodAnalysis from './HistoricalPeriodAnalysis';
import MetadataOnlyBatchExtraction from './MetadataOnlyBatchExtraction';
import { SourceSeriesAIAnalysis, type SourceSeriesAIProposal } from './SourceSeriesAIAnalysis';
import { Button } from './ui';

type ScopedResult = SeriesAnalysisResult & {
  scope: 'full' | 'selected' | 'recent';
  scope_document_ids: number[];
  recent_limit: number | null;
};
type Proposal = Pick<SourceSeriesAIProposal, 'name' | 'kind' | 'document_ids'>;
type Suggestion = SeriesAnalysisResult['suggestions'][number];
type AnalysisScope = { scope: 'full' } | { scope: 'selected'; document_ids: number[] } | { scope: 'recent'; recent_limit: number };
type CandidateDismissal = { suggestion_key: string; document_ids: number[]; kind: string; series_discriminator: string; created_at: string };
type DocumentExclusion = { document_id: number; origin: 'source' | 'legacy'; updated_at: string };
type PendingSetup = {
  request_id: string;
  series: { source_correspondent_id: number; name: string; kind: Proposal['kind']; document_ids: number[] };
} & ({ schedule: null } | { expectation: null });

function readRecovery(key: string, correspondentId: number): { pending: PendingSetup | null; error: string | null } {
  try {
    const stored = sessionStorage.getItem(key);
    if (!stored) return { pending: null, error: null };
    const value: unknown = JSON.parse(stored);
    if (value && typeof value === 'object' && 'request_id' in value && typeof value.request_id === 'string'
      && (('schedule' in value && value.schedule === null) || ('expectation' in value && value.expectation === null))
      && 'series' in value && value.series
      && typeof value.series === 'object' && 'source_correspondent_id' in value.series
      && value.series.source_correspondent_id === correspondentId && 'name' in value.series && typeof value.series.name === 'string'
      && 'kind' in value.series && typeof value.series.kind === 'string'
      && ['statement', 'invoice', 'bill', 'receipt', 'paycheck', 'tax_document', 'renewal', 'record', 'other'].includes(value.series.kind)
      && 'document_ids' in value.series && Array.isArray(value.series.document_ids)
      && value.series.document_ids.length > 0 && value.series.document_ids.every((id: unknown) => Number.isInteger(id) && Number(id) > 0)) {
      return { pending: value as PendingSetup, error: null };
    }
    return { pending: null, error: 'The saved setup recovery record is invalid. Do not retry creation; check the reviewed series in this workspace.' };
  } catch {
    return { pending: null, error: 'The saved setup recovery record could not be read. Do not retry creation; check the reviewed series in this workspace.' };
  }
}

function ProposalReview({ proposal, documents, series, onPreview, onClose, onSaved, onBusyChange, onCreate, pending, restored }: {
  proposal: Proposal;
  documents: SourceDocument[];
  series: DocumentSeries[];
  onPreview: (document: SourceDocument) => void;
  onClose: () => void;
  onSaved: (message: string, seriesId?: string) => void;
  onBusyChange: (busy: boolean) => void;
  onCreate: (name: string, ids: number[], kind: Proposal['kind']) => void;
  pending: boolean;
  restored?: PendingSetup | null;
}) {
  const [selected, setSelected] = useState<number[]>(() => restored?.series.document_ids.filter((id) =>
    documents.some((document) => document.id === id) && !series.some((item) => item.document_ids.includes(id))) ?? []);
  const [targetId, setTargetId] = useState(restored ? '__new__' : '');
  const [name, setName] = useState(restored?.series.name ?? proposal.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const reviewRef = useRef<HTMLElement>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    reviewRef.current?.focus();
    return () => { mounted.current = false; };
  }, []);
  const proposedIds = [...new Set(proposal.document_ids)];
  const known = documents.filter((document) => proposedIds.includes(document.id));
  const unknown = proposedIds.filter((id) => !documents.some((document) => document.id === id));
  const assigned = new Set(series.flatMap((item) => item.document_ids));
  const eligible = known.filter((document) => !assigned.has(document.id));
  const alreadyAssigned = known.filter((document) => assigned.has(document.id));
  const destinations = series.filter((item) => item.kind === proposal.kind);

  async function confirm() {
    if (!selected.length || busy || pending) return;
    if (targetId === '__new__') {
      if (name.trim()) onCreate(name.trim(), selected, proposal.kind);
      return;
    }
    if (!destinations.some((item) => item.id === targetId)) return;
    setBusy(true);
    onBusyChange(true);
    setError(null);
    try {
      const updated = await endpoints.documentSources.addSeriesMembers(targetId, selected);
      if (mounted.current) onSaved(`Added ${selected.length} reviewed document${selected.length === 1 ? '' : 's'} to the selected series. ${updated?.title_addition?.message ?? 'Titles were not changed.'}`, targetId);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'Membership could not be saved.');
    } finally {
      if (mounted.current) { setBusy(false); onBusyChange(false); }
    }
  }

  return <section ref={reviewRef} tabIndex={-1} className="proposal-review" aria-label="Review selected proposal">
    <div className="proposal-review-heading"><div><h3>Review: {proposal.name}</h3><p>{humanize(proposal.kind)} · Select only documents you have reviewed. A suggestion is not a membership decision or a period match.</p></div><Button disabled={busy} onClick={onClose}>Close review</Button></div>
    {unknown.length ? <p role="alert">Documents {unknown.map((id) => `#${id}`).join(', ')} are unavailable in this source and cannot be selected.</p> : null}
    {alreadyAssigned.length ? <><p>Already in a reviewed series; these cannot be reassigned here.</p><SourceDocumentList documents={alreadyAssigned} onPreview={onPreview} /></> : null}
    <fieldset className="analysis-fields" disabled={busy}>{eligible.length ? <SourceDocumentList documents={eligible} selected={selected}
      onToggle={(id) => setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id])}
      onPreview={onPreview} /> : <p>No unassigned proposal documents are available for this review.</p>}
    <label>Destination series<select value={targetId} disabled={busy} onChange={(event) => setTargetId(event.target.value)}>
      <option value="">Choose a destination</option>
      <option value="__new__">Create a new reviewed series</option>
      {destinations.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select></label>
    {targetId === '__new__' ? <label>New series name<input type="text" maxLength={200} value={name} onChange={(event) => setName(event.target.value)} /></label> : null}
    </fieldset>
    {alreadyAssigned.length ? <p>To correct membership, open the existing series: {series.filter((item) => alreadyAssigned.some((document) => item.document_ids.includes(document.id))).map((item) =>
      <span key={item.id}> <Link to={`/coverage/series/${encodeURIComponent(item.id)}`}>{item.name}</Link></span>)}</p> : null}
    <p>Creating a series does not create a schedule; existing schedule settings are not changed.</p>
    {error ? <p role="alert">Could not add documents: {error} Your selection is retained. Check the reviewed series if membership has changed.</p> : null}
    <Button variant="primary" disabled={busy || pending || !targetId || !selected.length || (targetId === '__new__' && !name.trim())} onClick={() => void confirm()}>{busy ? 'Adding…' : `Confirm ${selected.length} selected`}</Button>
  </section>;
}

export default function CorrespondentAnalysis({ correspondentId, documents, series, onPreview, onSaved, onAnalysisUpdated, suggestionRequest }: {
  correspondentId: number;
  documents: SourceDocument[];
  series: DocumentSeries[];
  onPreview: (document: SourceDocument) => void;
  onSaved: (message: string, seriesId?: string) => void;
  onAnalysisUpdated?: () => void;
  suggestionRequest?: { suggestion: Suggestion } | null;
}) {
  const [scope, setScope] = useState<'full' | 'selected' | 'recent'>('full');
  const [selected, setSelected] = useState<number[]>([]);
  const [recentLimit, setRecentLimit] = useState('20');
  const [documentSearch, setDocumentSearch] = useState('');
  const [visibleLimit, setVisibleLimit] = useState(30);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ScopedResult | null>(null);
  const [proposal, setProposal] = useState<Proposal | null>(null);
  const [reviewKey, setReviewKey] = useState(0);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [aiBusy, setAiBusy] = useState(false);
  const storageKey = `owl-series-proposal-setup:${correspondentId}`;
  const [recovery] = useState(() => readRecovery(storageKey, correspondentId));
  const [pending, setPending] = useState<PendingSetup | null>(recovery.pending);
  const [recoveryError, setRecoveryError] = useState<string | null>(recovery.error);
  const [setupRejection, setSetupRejection] = useState<string | null>(null);
  const [restoredSetup, setRestoredSetup] = useState<PendingSetup | null>(null);
  const [setupBusy, setSetupBusy] = useState(false);
  const [resultScope, setResultScope] = useState<AnalysisScope | null>(null);
  const [dismissals, setDismissals] = useState<CandidateDismissal[] | null>(null);
  const [exclusions, setExclusions] = useState<DocumentExclusion[] | null>(null);
  const [decisionsError, setDecisionsError] = useState<string | null>(null);
  const [decisionActionError, setDecisionActionError] = useState<string | null>(null);
  const [decisionMessage, setDecisionMessage] = useState<string | null>(null);
  const [decisionBusy, setDecisionBusy] = useState(false);
  const decisionBase = `/api/sources/${correspondentId}/series-analysis`;
  const mounted = useRef(true);
  const seriesAnalysisRef = useRef<HTMLElement>(null);
  const handledRequest = useRef<typeof suggestionRequest>(null);
  useEffect(() => {
    if (!suggestionRequest || suggestionRequest === handledRequest.current || reviewBusy || setupBusy || decisionBusy) return;
    handledRequest.current = suggestionRequest;
    const { suggestion } = suggestionRequest;
    setRestoredSetup(null);
    setSetupRejection(null);
    setProposal({
      name: suggestion.series_discriminator === 'default' ? 'Possible series' : humanize(suggestion.series_discriminator),
      kind: suggestion.kind,
      document_ids: suggestion.document_ids,
    });
    setReviewKey((key) => key + 1);
  }, [suggestionRequest, reviewBusy, setupBusy, decisionBusy]);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    let active = true;
    void Promise.all([
      api.get<CandidateDismissal[]>(`${decisionBase}/candidate-dismissals`),
      api.get<DocumentExclusion[]>(`${decisionBase}/document-exclusions`),
    ]).then(([nextDismissals, nextExclusions]) => {
      if (active) { setDismissals(nextDismissals); setExclusions(nextExclusions); setDecisionsError(null); }
    }).catch((reason: unknown) => {
      if (active) setDecisionsError(reason instanceof Error ? reason.message : 'Decisions could not be loaded.');
    });
    return () => { active = false; };
  }, [decisionBase]);
  const matchingDocuments = documents.filter((document) => [document.title, String(document.id), document.document_type ?? '', document.account_identifier_display ?? ''].some((value) => value.toLowerCase().includes(documentSearch.trim().toLowerCase())));

  function review(next: Proposal) {
    setRestoredSetup(null);
    setSetupRejection(null);
    setProposal(next);
    setReviewKey((key) => key + 1);
  }

  async function sendSetup(request: PendingSetup) {
    setSetupBusy(true);
    setRecoveryError(null);
    try {
      await api.post('/api/series/setup', request);
      sessionStorage.removeItem(storageKey);
      if (mounted.current) {
        setPending(null);
        onSaved(`Created ${request.series.name} with ${request.series.document_ids.length} reviewed documents.`);
      }
    } catch (reason) {
      if (mounted.current) {
        if (isRejectedSeriesSetup(reason)) {
          sessionStorage.removeItem(storageKey);
          setPending(null);
          setRestoredSetup(request);
          if (!proposal) {
            setProposal({ name: request.series.name, kind: request.series.kind, document_ids: request.series.document_ids });
            setReviewKey((key) => key + 1);
          }
          setSetupRejection(`No series was created: ${reason.message}. Review the selection and correct the issue before submitting again.`);
        } else {
          setRecoveryError(reason instanceof Error ? reason.message : 'The setup outcome could not be confirmed.');
        }
      }
    } finally {
      if (mounted.current) setSetupBusy(false);
    }
  }

  function createSeries(name: string, ids: number[], kind: Proposal['kind']) {
    if (pending || recoveryError || setupBusy) return;
    setSetupRejection(null);
    const bytes = new Uint8Array(16);
    try {
      crypto.getRandomValues(bytes);
    } catch {
      setRecoveryError('A secure request identifier could not be generated. No series was created.');
      return;
    }
    const request: PendingSetup = {
      request_id: Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join(''),
      series: { source_correspondent_id: correspondentId, name, kind, document_ids: ids },
      schedule: null,
    };
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(request));
    } catch {
      setRecoveryError('Recovery information could not be stored. No series was created.');
      return;
    }
    setPending(request);
    void sendSetup(request);
  }

  function currentScope(): AnalysisScope | null {
    const limit = Number(recentLimit);
    if (scope === 'selected') return selected.length >= 1 && selected.length <= 5000 ? { scope, document_ids: [...selected] } : null;
    if (scope === 'recent') return Number.isInteger(limit) && limit >= 1 && limit <= 5000 ? { scope, recent_limit: limit } : null;
    return { scope };
  }

  async function analyze(body: AnalysisScope | null = currentScope()) {
    if (!body) {
      setResult(null);
      setError('Choose a valid analysis scope and run analysis again.');
      return;
    }
    setBusy(true);
    setError(null);
    setDecisionActionError(null);
    setResult(null);
    setResultScope(null);
    setProposal(null);
    try {
      const response = await api.post<ScopedResult>(`/api/sources/${correspondentId}/series-analysis`, body);
      if (!Array.isArray(response.scope_document_ids) || response.scope !== body.scope) {
        throw new Error('The server does not support scoped analysis yet. Update the server before retrying.');
      }
      if (mounted.current) { setResult(response); setResultScope(body); if (body.scope === 'full') onAnalysisUpdated?.(); }
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'Analysis could not be completed.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function refreshDecisions() {
    const [nextDismissals, nextExclusions] = await Promise.all([
      api.get<CandidateDismissal[]>(`${decisionBase}/candidate-dismissals`),
      api.get<DocumentExclusion[]>(`${decisionBase}/document-exclusions`),
    ]);
    if (mounted.current) { setDismissals(nextDismissals); setExclusions(nextExclusions); setDecisionsError(null); }
  }

  async function changeDecision(action: () => Promise<unknown>, message: string, scopeToAnalyze: AnalysisScope | null = currentScope()) {
    if (decisionBusy || busy) return;
    setDecisionBusy(true);
    setDecisionsError(null);
    setDecisionActionError(null);
    setDecisionMessage(null);
    try {
      await action();
    } catch (reason) {
      if (mounted.current) {
        setDecisionActionError(`Decision outcome could not be confirmed: ${reason instanceof Error ? reason.message : 'Unknown error'}. Refresh the list and analyze again before retrying.`);
        setResult(null);
        setResultScope(null);
        setProposal(null);
      }
      try {
        await refreshDecisions();
      } catch (refreshError) {
        if (mounted.current) { setDismissals(null); setExclusions(null); setDecisionsError(refreshError instanceof Error ? refreshError.message : 'Decisions could not be loaded.'); }
      }
      if (mounted.current) setDecisionBusy(false);
      return;
    }
    if (mounted.current) { setDecisionMessage(message); setResult(null); setResultScope(null); setProposal(null); onAnalysisUpdated?.(); }
    try {
      await refreshDecisions();
    } catch (reason) {
      if (mounted.current) { setDismissals(null); setExclusions(null); setDecisionsError(`Decision saved, but the decision list could not be refreshed: ${reason instanceof Error ? reason.message : 'Unknown error'}`); }
    }
    if (!mounted.current) return;
    await analyze(scopeToAnalyze);
    if (mounted.current) setDecisionBusy(false);
  }

  const decisionDisabled = busy || decisionBusy || reviewBusy || aiBusy || setupBusy;
  const decisionActionsDisabled = decisionDisabled || !dismissals || !exclusions || Boolean(decisionsError);
  const assignedIds = new Set(series.flatMap((item) => item.document_ids));
  const selectedAssigned = selected.some((id) => assignedIds.has(id));

  return <div className="correspondent-analysis-content">
    {pending || recoveryError ? <section className="proposal-review" aria-label="Series setup recovery">
      <h3>Series setup {pending ? 'requires confirmation' : 'unavailable'}</h3>
      {pending ? <p>{pending.series.name} · request {pending.request_id}. Retry uses exactly the same request and cannot create a duplicate. Check the reviewed series in this workspace if needed.</p> : null}
      {recoveryError ? <p role="alert">{recoveryError}</p> : null}
      {pending ? <Button disabled={setupBusy} onClick={() => void sendSetup(pending)}>{setupBusy ? 'Saving…' : 'Retry same setup'}</Button> : null}
    </section> : null}
    {setupRejection ? <p role="alert">{setupRejection}</p> : null}
    <HistoricalPeriodAnalysis correspondentId={correspondentId} documents={documents} onPreview={onPreview}
      seriesReviewDisabled={decisionDisabled || proposal !== null}
      onReviewSeries={(ids) => { setScope('selected'); setSelected(ids); setResult(null); setResultScope(null); setError(null); seriesAnalysisRef.current?.focus(); }} />
    <MetadataOnlyBatchExtraction correspondentId={correspondentId} documents={documents} />
    <section aria-label="Evidence-based analysis" ref={seriesAnalysisRef} tabIndex={-1}>
      <h3>Evidence-based analysis</h3>
      <p>Choose the documents to examine. Suggestions do not change series membership or coverage.</p>
      <fieldset className="analysis-fields" disabled={decisionDisabled}>
      <label>Analysis scope<select disabled={busy} value={scope} onChange={(event) => { setScope(event.target.value as typeof scope); setResult(null); setProposal(null); }}>
        <option value="full">All correspondent documents</option><option value="selected">Selected documents</option><option value="recent">Recent documents</option>
      </select></label>
      {scope === 'selected' ? <div><p>{selected.length} selected, including selections hidden by other views.</p>
        <label className="analysis-document-search">Find evidence-based documents<input type="search" value={documentSearch} onChange={(event) => { setDocumentSearch(event.target.value); setVisibleLimit(30); }} /></label>
        <SourceDocumentList documents={matchingDocuments.slice(0, visibleLimit)} selected={selected} onToggle={(id) => {
          setSelected((current) => current.includes(id) ? current.filter((value) => value !== id) : [...current, id]);
          setResult(null); setProposal(null);
        }} onPreview={onPreview} />
        {!matchingDocuments.length ? <p>No documents match this search. Hidden selections are retained.</p> : null}
        {matchingDocuments.length > visibleLimit ? <Button onClick={() => setVisibleLimit((limit) => limit + 30)}>Show more evidence documents</Button> : null}
        <p>Marking documents not recurring excludes them from future evidence-based suggestions for this correspondent, not just this selection. It does not remove reviewed membership or affect AI analysis.</p>
        {selectedAssigned ? <p>Remove reviewed series members from the selection before marking documents not recurring. Reviewed membership takes precedence.</p> : null}
        <Button disabled={decisionActionsDisabled || !selected.length || selected.length > 500 || selectedAssigned} onClick={() => void changeDecision(
          () => api.post(`${decisionBase}/document-exclusions`, { document_ids: selected }),
          'Selected documents marked not recurring for evidence-based analysis.',
        )}>Mark selected documents not recurring</Button>
        {selected.length > 500 ? <p>Select at most 500 documents for one decision.</p> : null}
      </div> : null}
      {scope === 'recent' ? <label>Number of recent documents<input type="number" min="1" max="5000" step="1" disabled={busy} value={recentLimit} onChange={(event) => { setRecentLimit(event.target.value); setResult(null); setProposal(null); }} /></label> : null}
      {scope === 'recent' ? <p>Newest document date first, then highest document ID. Document date is not necessarily arrival date.</p> : null}
      </fieldset>
      <Button variant="primary" disabled={decisionDisabled || !currentScope()} onClick={() => void analyze()}>{busy ? 'Analyzing…' : 'Analyze evidence'}</Button>
      {error ? <p role="alert">Analysis failed: {error} Your scope and selection are preserved for retry.</p> : null}
      {result ? <div><h4>Evidence-based suggestions</h4><p>{humanize(result.scope)} scope · {result.scope_document_ids.length} documents included. Review each suggestion before deciding membership.</p>
        {result.suggestions.length ? result.suggestions.map((suggestion, index) => <div className="analysis-suggestion" key={`${suggestion.suggestion_key}:${index}`}>
          <div><strong>{suggestion.series_discriminator === 'default' ? 'Possible series' : humanize(suggestion.series_discriminator)}</strong><p>{humanize(suggestion.kind)} · {suggestion.document_ids.length} documents · {suggestion.evidence.reason_codes.map(humanize).join(', ') || 'Evidence available for review'}</p></div>
          <div className="analysis-decision-actions"><Button disabled={decisionDisabled} onClick={() => review({ name: suggestion.series_discriminator === 'default' ? 'Possible series' : humanize(suggestion.series_discriminator), kind: suggestion.kind, document_ids: suggestion.document_ids })}>Review suggestion</Button>
          {!suggestion.statement_series_id && resultScope ? <Button disabled={decisionActionsDisabled} aria-label={`Dismiss suggestion ${suggestion.series_discriminator === 'default' ? 'Possible series' : humanize(suggestion.series_discriminator)}`} onClick={() => void changeDecision(
            () => api.post(`${decisionBase}/candidate-dismissals`, { ...resultScope, suggestion_key: suggestion.suggestion_key }),
            'Suggestion dismissed. Its documents were not excluded or removed from a series.',
            resultScope,
          )}>Dismiss suggestion</Button> : null}</div>
        </div>) : <p>No suggestions were returned for this scope.</p>}
      </div> : null}
      {decisionsError ? <p role="alert">Analysis decisions: {decisionsError} <Button disabled={decisionDisabled} onClick={() => { setDecisionBusy(true); void refreshDecisions().catch((reason: unknown) => setDecisionsError(reason instanceof Error ? reason.message : 'Decisions could not be loaded.')).finally(() => setDecisionBusy(false)); }}>Retry list</Button></p> : null}
      {decisionActionError ? <p role="alert">{decisionActionError}</p> : null}
      {decisionMessage ? <p role="status">{decisionMessage}</p> : null}
      <details className="analysis-decisions">
        <summary>Review saved analysis decisions</summary>
        <p>Dismissing a suggestion hides that grouping; marking documents not recurring excludes those documents from evidence-based suggestions. Neither changes reviewed membership or coverage. Restoring one decision does not remove other decisions.</p>
        {dismissals && exclusions ? <>
          <h4>Dismissed suggestions</h4>
          {dismissals.length ? dismissals.map((item) => <div className="analysis-suggestion" key={item.suggestion_key}><div><strong>{item.series_discriminator === 'default' ? 'Possible series' : humanize(item.series_discriminator)}</strong><p>{humanize(item.kind)} · Documents {item.document_ids.map((id) => `#${id}`).join(', ')}</p></div><Button disabled={decisionDisabled} aria-label={`Restore suggestion ${item.series_discriminator === 'default' ? 'Possible series' : humanize(item.series_discriminator)}`} onClick={() => void changeDecision(() => api.delete(`${decisionBase}/candidate-dismissals/${encodeURIComponent(item.suggestion_key)}`), 'Suggestion dismissal removed.')}>Restore suggestion</Button></div>) : <p>No dismissed suggestions.</p>}
          <h4>Documents marked not recurring</h4>
          {exclusions.length ? exclusions.map((item) => <div className="analysis-suggestion" key={`${item.origin}:${item.document_id}`}><div><strong>{documents.find((document) => document.id === item.document_id)?.title ?? `Document #${item.document_id}`}</strong><p>#{item.document_id} · {item.origin === 'legacy' ? 'Earlier source review' : 'Correspondent analysis'} decision{assignedIds.has(item.document_id) ? ' · Reviewed membership takes precedence' : ''}</p></div><Button disabled={decisionDisabled} aria-label={`Restore document #${item.document_id} from ${item.origin} decision`} onClick={() => void changeDecision(() => api.delete(`${decisionBase}/document-exclusions`, { document_ids: [item.document_id], origin: item.origin }), 'Document exclusion removed for this decision origin.')}>Restore document</Button></div>) : <p>No documents marked not recurring.</p>}
        </> : !decisionsError ? <p role="status">Loading analysis decisions…</p> : null}
      </details>
    </section>
    <fieldset className="analysis-fields" disabled={busy || decisionBusy || reviewBusy || setupBusy}><SourceSeriesAIAnalysis correspondentId={correspondentId} documents={documents} onReviewProposal={review} onResultsCleared={() => setProposal(null)} onBusyChange={setAiBusy} /></fieldset>
    {proposal ? <ProposalReview key={reviewKey} proposal={proposal} documents={documents} series={series} onPreview={onPreview} onClose={() => { setProposal(null); setRestoredSetup(null); setSetupRejection(null); }} onSaved={onSaved} onBusyChange={setReviewBusy} onCreate={createSeries} pending={Boolean(pending || recoveryError || setupBusy || decisionBusy)} restored={restoredSetup} /> : null}
  </div>;
}
