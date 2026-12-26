import { useEffect, useState } from 'react';
import { Button } from '../components/ui';
import { endpoints } from '../lib/api';
import { humanize, type DocumentExpectation, type DocumentSeries, type DocumentSource, type ExternalSignal, type ExternalSignalRelationship } from '../lib/documentSources';
import { relationshipLabel } from '../lib/tyrionRelationships';
import { SignalWorkspace } from './DocumentSources';
import '../styles/correspondents.css';

type RelationshipData = {
  sources: DocumentSource[];
  series: DocumentSeries[];
  expectations: DocumentExpectation[];
  signals: ExternalSignal[];
};

export default function TyrionRelationships() {
  const [data, setData] = useState<RelationshipData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [filter, setFilter] = useState('open');
  const [search, setSearch] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean } | null>(null);

  useEffect(() => {
    let active = true;
    setError(null);
    void Promise.all([
      endpoints.documentSources.list() as Promise<DocumentSource[]>,
      endpoints.documentSources.series() as Promise<DocumentSeries[]>,
      endpoints.documentSources.expectations() as Promise<DocumentExpectation[]>,
      endpoints.documentSources.externalSignals(false) as Promise<ExternalSignal[]>,
    ]).then(([sources, series, expectations, signals]) => {
      if (active) setData({ sources, series, expectations, signals });
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Relationship evidence could not be loaded.');
    });
    return () => { active = false; };
  }, [revision]);

  const visibleSignals = data?.signals.filter((signal) => {
    const resolution = signal.relationship?.resolution ?? 'unresolved';
    if (filter === 'open' && (!signal.active || (resolution !== 'unresolved' && resolution !== 'deferred'))) return false;
    if (filter !== 'open' && filter !== 'all' && resolution !== filter) return false;
    const query = search.trim().toLowerCase();
    return !query || [relationshipLabel(signal), signal.institution_name, signal.account_last_four]
      .some((value) => value?.toLowerCase().includes(query));
  }) ?? [];
  const signal = visibleSignals.find((item) => item.id === selectedId) ?? visibleSignals[0];

  const save = async (body: Omit<ExternalSignalRelationship, 'signal_id' | 'updated_at'>) => {
    if (!signal || !signal.active || saving) return;
    setSaving(true);
    setFeedback(null);
    try {
      const relationship = await endpoints.documentSources.setExternalSignalRelationship(signal.id, body);
      setData((current) => current && {
        ...current,
        signals: current.signals.map((item) => item.id === signal.id ? { ...item, relationship } : item),
      });
      setFeedback({ message: 'Relationship review saved. No series or schedule was created or changed.' });
    } catch (reason) {
      setFeedback({ error: true, message: reason instanceof Error ? reason.message : 'Could not save the relationship review.' });
    } finally {
      setSaving(false);
    }
  };

  return <section className="correspondents-page relationship-review-page" aria-labelledby="tyrion-relationships-heading">
    <header className="correspondents-header">
      <div><h1 id="tyrion-relationships-heading">Tyrion relationships</h1>
        <p>Review Tyrion account and obligation evidence, including signals not yet linked to a correspondent. Relationships are not payment confirmation.</p></div>
    </header>
    {error ? <p role="alert" className="correspondents-notice">Relationships could not load: {error} <Button onClick={() => setRevision((value) => value + 1)}>Retry</Button></p>
      : !data ? <p role="status">Loading relationship evidence…</p> : <>
        <div className="relationship-review-toolbar">
          <label>Show relationships
            <select value={filter} disabled={saving} onChange={(event) => { setFilter(event.target.value); setSelectedId(null); setFeedback(null); }}>
              <option value="open">Needs review or deferred</option>
              <option value="all">All relationships</option>
              <option value="linked">Linked</option>
              <option value="not_expected">No document relationship</option>
            </select>
          </label>
          <label>Search signals
            <input type="search" value={search} disabled={saving} placeholder="Account or institution"
              onChange={(event) => { setSearch(event.target.value); setSelectedId(null); setFeedback(null); }} />
          </label>
          <span>{visibleSignals.length} {visibleSignals.length === 1 ? 'signal' : 'signals'}</span>
        </div>
        {feedback ? <p role={feedback.error ? 'alert' : 'status'} className="correspondents-notice">{feedback.message}</p> : null}
        {visibleSignals.length ? <>
          <nav className="relationship-signal-list" aria-label="Tyrion signals">
            {visibleSignals.map((item) => <button key={item.id} type="button" disabled={saving}
              aria-current={signal?.id === item.id ? 'true' : undefined}
              onClick={() => { setSelectedId(item.id); setFeedback(null); }}>
              <strong>{relationshipLabel(item)}</strong>
              <span>{item.active ? humanize(item.relationship?.resolution ?? 'unresolved') : 'Inactive evidence'}</span>
            </button>)}
          </nav>
          {signal ? <SignalWorkspace key={signal.id} signal={signal} sources={data.sources} series={data.series}
            expectations={data.expectations} saving={saving} onSave={save} /> : null}
        </> : <p className="correspondents-empty">No signals match this view. Clear the search or select all relationships to see reviewed or inactive evidence.</p>}
      </>}
  </section>;
}
