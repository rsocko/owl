import { useEffect, useMemo, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { SourceDocumentInspector, SourceDocumentList } from '../components/SourceDocumentEvidence';
import CorrespondentAnalysis from '../components/CorrespondentAnalysis';
import CorrespondentLifecycle from '../components/CorrespondentLifecycle';
import CorrespondentActivity from '../components/CorrespondentActivity';
import { Button } from '../components/ui';
import { endpoints } from '../lib/api';
import { formatDate, humanize, type CoverageOccurrence, type DocumentExpectation, type DocumentSeries, type DocumentSource, type SourceDocument } from '../lib/documentSources';
import { isActionable, isActiveSchedule, needsScheduleReview, scheduleLink, seriesHealth, useCorrespondentData } from '../lib/correspondentWorkspace';
import { Status } from './Correspondents';
import '../styles/correspondents.css';

function occurrenceLink(item: CoverageOccurrence) {
  return `/coverage?occurrence=${encodeURIComponent(item.id)}`;
}

function CategoryEditor({ source, categories, onSaved }: { source: DocumentSource; categories: string[]; onSaved: (source: DocumentSource) => void }) {
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(source.category ?? '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setBusy(true);
    setError(null);
    try {
      const updated = await endpoints.documentSources.setCategory(source.correspondent_id, value.trim() || null);
      onSaved(updated);
      setEditing(false);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Category could not be saved.');
    } finally {
      setBusy(false);
    }
  }

  return <section className="correspondent-category" aria-label="Correspondent category">
    <div><strong>Category:</strong> {source.category ?? 'Uncategorized'} {!editing ? <Button onClick={() => { setValue(source.category ?? ''); setError(null); setEditing(true); }}>Edit category</Button> : null}</div>
    {editing ? <form onSubmit={(event) => { event.preventDefault(); void save(); }}>
      <label>OWL category<input autoFocus list="owl-category-suggestions" value={value} maxLength={80} onChange={(event) => setValue(event.target.value)} disabled={busy} /></label>
      <datalist id="owl-category-suggestions">{Array.from(new Set([...categories, 'Financial', 'Utilities', 'Insurance'])).map((item) => <option key={item} value={item} />)}</datalist>
      <p>Leave blank to remove the category. This changes OWL grouping only; Paperless tags and documents are not changed, and no financial relationship is created. Paperless tag updates are not available here.</p>
      {error ? <p role="alert">Could not save category: {error}</p> : null}
      <div className="correspondent-category-actions"><Button type="submit" variant="primary" disabled={busy || (value.trim() || null) === (source.category ?? null)}>{busy ? 'Saving…' : 'Save category'}</Button><Button type="button" disabled={busy} onClick={() => { setEditing(false); setError(null); }}>Cancel</Button></div>
    </form> : null}
  </section>;
}

function SeriesBlock({ source, series, policies, occurrences, coverageError }: {
  source: DocumentSource;
  series: DocumentSeries;
  policies: DocumentExpectation[];
  occurrences: CoverageOccurrence[];
  coverageError: string | null;
}) {
  const issues = occurrences.filter(isActionable);
  return <article className="correspondent-series-block">
    <div className="correspondent-series-heading">
      <div><h3>{series.name}</h3><p>{humanize(series.kind)} · {series.document_ids.length} reviewed members{series.discriminator ? ` · ${series.discriminator}` : ''}</p></div>
      <Link to={`/coverage/series/${encodeURIComponent(series.id)}`}>Edit membership</Link>
    </div>
    <div className="correspondents-series-health">{seriesHealth(source, policies, occurrences, coverageError).map((label) => <span key={label.text} className={`correspondents-status ${label.tone}`}>{label.text}</span>)}</div>
    {policies.length ? <ul className="correspondent-schedules">{policies.map((policy) => <li key={policy.id}>
      <div><strong>{policy.name}</strong><span>{humanize(policy.status)} · {policy.cadence ? humanize(policy.cadence.frequency) : humanize(policy.expectation_mode)} · {policy.monitoring_mode === 'none' ? 'Monitoring off' : `${humanize(policy.monitoring_mode)} monitoring`}</span></div>
      <Link to={scheduleLink(series.source_correspondent_id, policy)}>Review schedule</Link>
    </li>)}</ul> : <p>No schedule configured. <Link to={`/coverage/series/${encodeURIComponent(series.id)}/settings`}>Configure schedule</Link></p>}
    {coverageError ? <p>Coverage unavailable.</p> : issues.length ? <ul className="correspondent-issues">{issues.map((item) => <li key={item.id}>
      <span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span>
      <span>{item.expectation_name} · {item.period_key}</span><Link to={occurrenceLink(item)}>Inspect</Link>
    </li>)}</ul> : <p>{occurrences.length ? 'No actionable coverage shown in the current evaluation.' : 'No evaluated periods returned for this series.'}</p>}
  </article>;
}

export default function CorrespondentWorkspace() {
  const { correspondentId } = useParams();
  const sourceId = Number(correspondentId);
  const { data, error, coverageError, loading, retry, replaceSource } = useCorrespondentData();
  const [documents, setDocuments] = useState<SourceDocument[]>([]);
  const [documentsSourceId, setDocumentsSourceId] = useState<number | null>(null);
  const [documentsLoading, setDocumentsLoading] = useState(true);
  const [documentsError, setDocumentsError] = useState<string | null>(null);
  const [documentRevision, setDocumentRevision] = useState(0);
  const [preview, setPreview] = useState<SourceDocument | null>(null);
  const [view, setView] = useState<'series' | 'timeline' | 'documents'>('series');
  const [search, setSearch] = useState('');
  const [analysisMessage, setAnalysisMessage] = useState<string | null>(null);
  const [lifecycleMessage, setLifecycleMessage] = useState<string | null>(null);
  const source = data?.sources.find((item) => item.correspondent_id === sourceId);
  const loadedSourceId = source?.correspondent_id;

  useEffect(() => {
    if (!loadedSourceId) return undefined;
    let active = true;
    setDocuments([]);
    setPreview(null);
    setDocumentsLoading(true);
    setDocumentsError(null);
    void endpoints.documentSources.documents(loadedSourceId).then((response) => {
      if (active) {
        setDocuments(response as SourceDocument[]);
        setDocumentsSourceId(loadedSourceId);
      }
    }).catch((reason: unknown) => {
      if (active) {
        setDocumentsSourceId(loadedSourceId);
        setDocumentsError(reason instanceof Error ? reason.message : 'Documents could not be loaded.');
      }
    }).finally(() => { if (active) setDocumentsLoading(false); });
    return () => { active = false; };
  }, [loadedSourceId, documentRevision]);

  const orderedDocuments = useMemo(() => [...documents].sort((a, b) => (b.created ?? '').localeCompare(a.created ?? '') || b.id - a.id), [documents]);
  const visibleDocuments = orderedDocuments.filter((document) => [document.title, String(document.id), document.document_type ?? '', document.account_identifier_display ?? ''].some((value) => value.toLowerCase().includes(search.trim().toLowerCase())));
  const series = data?.series.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const policies = data?.expectations.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const occurrences = data?.occurrences.filter((item) => item.source_correspondent_id === sourceId) ?? [];
  const standalone = policies.filter((policy) => !policy.series_id || !series.some((item) => item.id === policy.series_id));
  const actionItems = occurrences.filter(isActionable);
  const reviewSchedules = policies.filter((policy) => needsScheduleReview(policy, series));
  const unscheduledSeries = series.filter((item) => !policies.some((policy) => policy.series_id === item.id && isActiveSchedule(policy)));

  return <div className="correspondents-page correspondent-detail">
    <Link to="/correspondents-home">Back to correspondents</Link>
    <Status data={data} loading={loading} error={error} coverageError={coverageError} retry={retry} />
    {!loading && !error && data && !source ? <p role="alert" className="correspondents-notice">This correspondent was not found. Return to the directory or sync Paperless in source review.</p> : null}
    {!loading && !error && source ? <>
      <header className="correspondents-header correspondent-detail-header">
        <div><h1>{source.current_name}</h1><p>{source.review_state === 'needs_review' ? 'Correspondent review needed' : humanize(source.disposition ?? 'Reviewed')} · Paperless #{source.correspondent_id}</p></div>
        <div className="correspondents-links"><Link to="/tyrion-relationships">Tyrion relationships</Link><Link to={`/sources/${sourceId}`}>Open source review</Link><Link to={`/sources/${sourceId}/series/new`}>Set up a series</Link></div>
      </header>
      <CategoryEditor key={`category:${source.correspondent_id}`} source={source} categories={data?.sources.flatMap((item) => item.category ? [item.category] : []) ?? []} onSaved={replaceSource} />
      {lifecycleMessage ? <p role="status" className="correspondents-notice">{lifecycleMessage}</p> : null}
      <CorrespondentLifecycle key={`lifecycle:${source.correspondent_id}`} source={source} onChanged={(updated, message) => { replaceSource(updated); setLifecycleMessage(message); retry(); }} />
      <section className="correspondent-attention" aria-label="Items needing attention">
        <h2>Needs attention</h2>
        {source.review_state === 'needs_review' ? <div className="correspondent-attention-line"><span>Correspondent review · {source.reopen_reasons.length ? source.reopen_reasons.map(humanize).join(', ') : 'Manual review'}</span><Link to={`/sources/${sourceId}`}>Review source</Link></div> : null}
        {reviewSchedules.map((policy) => <div className="correspondent-attention-line" key={`schedule:${policy.id}`}><span><span className="correspondents-status review">Review schedule</span> {series.find((item) => item.id === policy.series_id)?.name ?? (policy.series_id ? 'Linked series unavailable' : 'No reviewed series')} · {policy.name} · {policy.schedule_review_required ? 'Needs schedule review' : policy.status === 'suggested' ? 'Suggested schedule' : 'Needs reviewed series'}</span><Link to={policy.series_id && !series.some((item) => item.id === policy.series_id) ? `/sources/${sourceId}` : scheduleLink(sourceId, policy)}>Review {policy.name}</Link></div>)}
        {unscheduledSeries.map((item) => <div className="correspondent-attention-line" key={`series:${item.id}`}><span><span className="correspondents-status review">No active schedule</span> {item.name}</span><Link to={`/coverage/series/${encodeURIComponent(item.id)}/settings`}>{policies.some((policy) => policy.series_id === item.id) ? 'Review schedules for' : 'Configure'} {item.name}</Link></div>)}
        {actionItems.map((item) => {
          const policy = policies.find((candidate) => candidate.id === item.expectation_id);
          const linked = series.find((candidate) => candidate.id === policy?.series_id);
          return <div className="correspondent-attention-line" key={item.id}><span><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span> {linked ? `${linked.name} · ` : ''}{item.expectation_name} · {item.period_key}{item.pending_document_id != null && item.state !== 'unverified' ? ` · Pending proposal: Paperless #${item.pending_document_id}` : ''}</span><Link to={occurrenceLink(item)}>Inspect {item.expectation_name} · {item.period_key}</Link></div>;
        })}
        {!coverageError && !actionItems.length && !reviewSchedules.length && !unscheduledSeries.length && source.review_state !== 'needs_review' ? <p>No actionable coverage or correspondent review shown.</p> : null}
        <p>Period proposals returned by Coverage appear here; other suggested matches and overlaps are not included. Use source review for suggestions and Coverage to inspect evidence. Membership does not fulfill a period.</p>
      </section>
      <section className="correspondent-activity" aria-label="Latest activity">
        <CorrespondentActivity key={sourceId} correspondentId={sourceId} sourceEvidenceAt={source.last_evidence_at}
          documents={documentsSourceId === sourceId ? orderedDocuments : []}
          latestDocument={documentsSourceId === sourceId ? orderedDocuments[0] : undefined}
          documentsLoading={documentsLoading || documentsSourceId !== sourceId} documentsError={documentsError}
          onRetryDocuments={() => setDocumentRevision((value) => value + 1)} onPreview={setPreview} />
      </section>
      <details className="correspondent-analysis">
        <summary><strong>Analyze documents</strong> <span>Evidence-based or optional AI analysis</span></summary>
        <p>Every suggestion requires review. <Link to={`/sources/${sourceId}`}>Open existing source review</Link></p>
        {documentsLoading ? <p role="status">Loading documents for analysis…</p> : documentsError ? <p>Documents are unavailable; retry in Latest activity.</p> :
          <CorrespondentAnalysis key={sourceId} correspondentId={sourceId} documents={orderedDocuments} series={series} onPreview={setPreview}
            onSaved={(message) => { setAnalysisMessage(message); retry(); }} />}
      </details>
      {analysisMessage ? <p className="correspondents-notice" role="status">{analysisMessage}</p> : null}
      <div className="correspondent-tabs" role="group" aria-label="Correspondent workspace">
        {(['series', 'timeline', 'documents'] as const).map((tab) => <button key={tab} type="button" aria-pressed={view === tab} onClick={() => setView(tab)}>{tab === 'documents' ? 'All documents' : humanize(tab)}</button>)}
      </div>
      {view === 'series' ? <section aria-label="Series">
        {series.length ? series.map((item) => {
          const itemPolicies = policies.filter((policy) => policy.series_id === item.id);
          return <SeriesBlock key={item.id} source={source} series={item} policies={itemPolicies} coverageError={coverageError} occurrences={occurrences.filter((occurrence) => itemPolicies.some((policy) => policy.id === occurrence.expectation_id))} />;
        }) : <p className="correspondents-empty">No reviewed series yet. Use source review to analyze evidence or set up a schedule.</p>}
        {standalone.length ? <section className="correspondents-group"><h2>Series needing review</h2>{standalone.map((policy) => <article className="correspondents-row" key={policy.id}><div><strong>{policy.name}</strong><p>{policy.series_id ? 'Linked series unavailable' : 'Schedule without a reviewed series'} · {humanize(policy.status)}</p></div><Link to={policy.series_id ? `/sources/${sourceId}` : scheduleLink(sourceId, policy)}>Review schedule</Link></article>)}</section> : null}
      </section> : null}
      {view === 'timeline' ? <section className="correspondent-timeline" aria-label="Coverage timeline">
        <h2>Coverage timeline</h2><p>Only evaluated periods are shown for the past 12 months. A missing cell is not a missing-document finding; membership and period fulfillment are separate.</p>
        {coverageError ? <p>Coverage timeline unavailable.</p> : policies.length ? policies.map((policy) => {
          const periods = occurrences.filter((item) => item.expectation_id === policy.id).sort((a, b) => a.due_start.localeCompare(b.due_start) || a.id.localeCompare(b.id));
          const linked = series.find((item) => item.id === policy.series_id);
          return <section className="timeline-schedule" key={policy.id}><h3>{linked?.name ?? 'No reviewed series'} · {policy.name}</h3>
            <p>{policy.cadence ? humanize(policy.cadence.frequency) : humanize(policy.expectation_mode)} · {humanize(policy.status)}</p>
            {periods.length ? <ol>{periods.map((item) => <li key={item.id}><Link to={occurrenceLink(item)}><strong>{item.period_key}</strong><span className={`correspondents-status ${item.state}`}>{humanize(item.state)}</span><small>{formatDate(item.due_end)}</small></Link></li>)}</ol> : <p>No evaluated periods returned for this schedule.</p>}
          </section>;
        }) : <p>No schedules available for a coverage timeline.</p>}
      </section> : null}
      {view === 'documents' ? <section className="correspondent-documents" aria-label="All documents">
        <h2>All documents</h2><p>These are Paperless documents, not necessarily reviewed series members.</p>
        <label>Find documents<input type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Title, ID, type or account" /></label>
        {documentsLoading ? <p role="status">Loading documents…</p> : documentsError ? <p>Documents are unavailable; retry in Latest activity.</p> : visibleDocuments.length ? <SourceDocumentList documents={visibleDocuments} onPreview={setPreview} /> : <p>No documents match.</p>}
      </section> : null}
      {preview ? <SourceDocumentInspector document={preview} documents={orderedDocuments} onChange={setPreview} onClose={() => setPreview(null)} /> : null}
    </> : null}
  </div>;
}
