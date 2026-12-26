import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { api, endpoints } from '../lib/api';
import { humanize, type DocumentSeries, type SeriesAnalysisResult, type SourceDocument } from '../lib/documentSources';
import { SourceDocumentList } from './SourceDocumentEvidence';
import { SourceSeriesAIAnalysis, type SourceSeriesAIProposal } from './SourceSeriesAIAnalysis';
import { Button } from './ui';

type ScopedResult = SeriesAnalysisResult & {
  scope: 'full' | 'selected' | 'recent';
  scope_document_ids: number[];
  recent_limit: number | null;
};
type Proposal = Pick<SourceSeriesAIProposal, 'name' | 'kind' | 'document_ids'>;
type PendingSetup = {
  request_id: string;
  series: { source_correspondent_id: number; name: string; kind: Proposal['kind']; document_ids: number[] };
  expectation: null;
};

function readRecovery(key: string, correspondentId: number): { pending: PendingSetup | null; error: string | null } {
  try {
    const stored = sessionStorage.getItem(key);
    if (!stored) return { pending: null, error: null };
    const value: unknown = JSON.parse(stored);
    if (value && typeof value === 'object' && 'request_id' in value && typeof value.request_id === 'string'
      && 'expectation' in value && value.expectation === null && 'series' in value && value.series
      && typeof value.series === 'object' && 'source_correspondent_id' in value.series
      && value.series.source_correspondent_id === correspondentId && 'name' in value.series && typeof value.series.name === 'string'
      && 'kind' in value.series && typeof value.series.kind === 'string'
      && ['statement', 'invoice', 'bill', 'receipt', 'tax_document', 'renewal', 'record', 'other'].includes(value.series.kind)
      && 'document_ids' in value.series && Array.isArray(value.series.document_ids)
      && value.series.document_ids.length > 0 && value.series.document_ids.every((id: unknown) => Number.isInteger(id) && Number(id) > 0)) {
      return { pending: value as PendingSetup, error: null };
    }
    return { pending: null, error: 'The saved setup recovery record is invalid. Do not retry creation; inspect source review.' };
  } catch {
    return { pending: null, error: 'The saved setup recovery record could not be read. Do not retry creation; inspect source review.' };
  }
}

function ProposalReview({ correspondentId, proposal, documents, series, onPreview, onClose, onSaved, onBusyChange, onCreate, pending }: {
  correspondentId: number;
  proposal: Proposal;
  documents: SourceDocument[];
  series: DocumentSeries[];
  onPreview: (document: SourceDocument) => void;
  onClose: () => void;
  onSaved: (message: string) => void;
  onBusyChange: (busy: boolean) => void;
  onCreate: (name: string, ids: number[], kind: Proposal['kind']) => void;
  pending: boolean;
}) {
  const [selected, setSelected] = useState<number[]>([]);
  const [targetId, setTargetId] = useState('');
  const [name, setName] = useState(proposal.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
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
      await endpoints.documentSources.addSeriesMembers(targetId, selected);
      if (mounted.current) onSaved(`Added ${selected.length} reviewed document${selected.length === 1 ? '' : 's'} to the selected series.`);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'Membership could not be saved.');
    } finally {
      if (mounted.current) { setBusy(false); onBusyChange(false); }
    }
  }

  return <section className="proposal-review" aria-label="Review selected proposal">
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
    <p>Corrections to existing memberships remain in <Link to={`/sources/${correspondentId}`}>source review</Link>. Creating a series does not create a schedule; existing schedule settings are not changed.</p>
    {error ? <p role="alert">Could not add documents: {error} Your selection is retained; refresh source review if membership has changed.</p> : null}
    <Button variant="primary" disabled={busy || pending || !targetId || !selected.length || (targetId === '__new__' && !name.trim())} onClick={() => void confirm()}>{busy ? 'Adding…' : `Confirm ${selected.length} selected`}</Button>
  </section>;
}

export default function CorrespondentAnalysis({ correspondentId, documents, series, onPreview, onSaved }: {
  correspondentId: number;
  documents: SourceDocument[];
  series: DocumentSeries[];
  onPreview: (document: SourceDocument) => void;
  onSaved: (message: string) => void;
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
  const [setupBusy, setSetupBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const matchingDocuments = documents.filter((document) => [document.title, String(document.id), document.document_type ?? '', document.account_identifier_display ?? ''].some((value) => value.toLowerCase().includes(documentSearch.trim().toLowerCase())));

  function review(next: Proposal) {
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
      if (mounted.current) setRecoveryError(reason instanceof Error ? reason.message : 'The setup outcome could not be confirmed.');
    } finally {
      if (mounted.current) setSetupBusy(false);
    }
  }

  function createSeries(name: string, ids: number[], kind: Proposal['kind']) {
    if (pending || recoveryError || setupBusy) return;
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
      expectation: null,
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

  async function analyze() {
    const limit = Number(recentLimit);
    if (busy || (scope === 'selected' && (selected.length < 1 || selected.length > 5000)) ||
        (scope === 'recent' && (!Number.isInteger(limit) || limit < 1 || limit > 5000))) return;
    setBusy(true);
    setError(null);
    setResult(null);
    setProposal(null);
    const body = scope === 'selected' ? { scope, document_ids: selected } : scope === 'recent' ? { scope, recent_limit: limit } : { scope };
    try {
      const response = await api.post<ScopedResult>(`/api/sources/${correspondentId}/series-analysis`, body);
      if (!Array.isArray(response.scope_document_ids) || response.scope !== scope) {
        throw new Error('The server does not support scoped analysis yet. Update the server before retrying.');
      }
      if (mounted.current) setResult(response);
    } catch (reason) {
      if (mounted.current) setError(reason instanceof Error ? reason.message : 'Analysis could not be completed.');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  return <div className="correspondent-analysis-content">
    {pending || recoveryError ? <section className="proposal-review" aria-label="Series setup recovery">
      <h3>Series setup {pending ? 'requires confirmation' : 'unavailable'}</h3>
      {pending ? <p>{pending.series.name} · request {pending.request_id}. Retry uses exactly the same request and cannot create a duplicate. Inspect <Link to={`/sources/${correspondentId}`}>source review</Link> if needed.</p> : null}
      {recoveryError ? <p role="alert">{recoveryError}</p> : null}
      {pending ? <Button disabled={setupBusy} onClick={() => void sendSetup(pending)}>{setupBusy ? 'Saving…' : 'Retry same setup'}</Button> : null}
    </section> : null}
    <section aria-label="Evidence-based analysis">
      <h3>Evidence-based analysis</h3>
      <p>Choose the documents to examine. Suggestions do not change series membership or coverage.</p>
      <fieldset className="analysis-fields" disabled={busy || reviewBusy || aiBusy || setupBusy}>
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
      </div> : null}
      {scope === 'recent' ? <label>Number of recent documents<input type="number" min="1" max="5000" step="1" disabled={busy} value={recentLimit} onChange={(event) => { setRecentLimit(event.target.value); setResult(null); setProposal(null); }} /></label> : null}
      {scope === 'recent' ? <p>Newest document date first, then highest document ID. Document date is not necessarily arrival date.</p> : null}
      </fieldset>
      <Button variant="primary" disabled={busy || reviewBusy || aiBusy || setupBusy || (scope === 'selected' && (!selected.length || selected.length > 5000)) || (scope === 'recent' && (!Number.isInteger(Number(recentLimit)) || Number(recentLimit) < 1 || Number(recentLimit) > 5000))} onClick={() => void analyze()}>{busy ? 'Analyzing…' : 'Analyze evidence'}</Button>
      {error ? <p role="alert">Analysis failed: {error} Your scope and selection are preserved for retry.</p> : null}
      {result ? <div><h4>Evidence-based suggestions</h4><p>{humanize(result.scope)} scope · {result.scope_document_ids.length} documents included. Review each suggestion before deciding membership.</p>
        {result.suggestions.length ? result.suggestions.map((suggestion, index) => <div className="analysis-suggestion" key={`${suggestion.suggestion_key}:${index}`}>
          <div><strong>{suggestion.series_discriminator === 'default' ? 'Possible series' : humanize(suggestion.series_discriminator)}</strong><p>{humanize(suggestion.kind)} · {suggestion.document_ids.length} documents · {suggestion.evidence.reason_codes.map(humanize).join(', ') || 'Evidence available for review'}</p></div>
          <Button disabled={reviewBusy || aiBusy || setupBusy} onClick={() => review({ name: suggestion.series_discriminator === 'default' ? 'Possible series' : humanize(suggestion.series_discriminator), kind: suggestion.kind, document_ids: suggestion.document_ids })}>Review suggestion</Button>
        </div>) : <p>No suggestions were returned for this scope.</p>}
      </div> : null}
    </section>
    <fieldset className="analysis-fields" disabled={busy || reviewBusy || setupBusy}><SourceSeriesAIAnalysis correspondentId={correspondentId} documents={documents} onReviewProposal={review} onResultsCleared={() => setProposal(null)} onBusyChange={setAiBusy} /></fieldset>
    {proposal ? <ProposalReview key={reviewKey} correspondentId={correspondentId} proposal={proposal} documents={documents} series={series} onPreview={onPreview} onClose={() => setProposal(null)} onSaved={onSaved} onBusyChange={setReviewBusy} onCreate={createSeries} pending={Boolean(pending || recoveryError || setupBusy)} /> : null}
  </div>;
}
