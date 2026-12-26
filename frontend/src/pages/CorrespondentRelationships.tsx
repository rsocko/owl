import { useEffect, useState } from 'react';
import { Link, useParams, useSearchParams } from 'react-router-dom';
import { Button } from '../components/ui';
import { endpoints } from '../lib/api';
import type { DocumentExpectation, DocumentSeries, DocumentSource, ExternalSignal, ExternalSignalRelationship } from '../lib/documentSources';
import { correspondentTarget } from '../lib/routeTargets';
import { accountSeriesSetupTarget, relationshipContext, relationshipLabel, relationshipTarget } from '../lib/tyrionRelationships';
import { SignalWorkspace } from './DocumentSources';
import '../styles/correspondents.css';

type RelationshipData = { source: DocumentSource; series: DocumentSeries[]; policies: DocumentExpectation[]; signals: ExternalSignal[] };

export default function CorrespondentRelationships() {
  const { correspondentId } = useParams();
  return <RelationshipReview key={correspondentId} sourceId={Number(correspondentId)} />;
}

function RelationshipReview({ sourceId }: { sourceId: number }) {
  const [params] = useSearchParams();
  const requestedSignal = params.get('signal');
  const [data, setData] = useState<RelationshipData | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [saving, setSaving] = useState(false);
  const [feedback, setFeedback] = useState<{ id: string; message: string; error?: boolean } | null>(null);

  useEffect(() => {
    if (!Number.isSafeInteger(sourceId) || sourceId <= 0) return;
    let active = true;
    void Promise.all([
      endpoints.documentSources.get(sourceId) as Promise<DocumentSource>,
      endpoints.documentSources.series(sourceId) as Promise<DocumentSeries[]>,
      endpoints.documentSources.expectations(sourceId) as Promise<DocumentExpectation[]>,
      endpoints.documentSources.externalSignals(false) as Promise<ExternalSignal[]>,
    ]).then(([source, series, policies, signals]) => {
      if (active) setData({
        source, series, policies,
        signals: signals.filter((signal) => signal.relationship?.signal_id === signal.id
          && signal.relationship.source_correspondent_id === sourceId),
      });
    }).catch((error: unknown) => {
      if (active) setLoadError(error instanceof Error ? error.message : 'Relationship evidence could not be loaded.');
    });
    return () => { active = false; };
  }, [sourceId, revision]);

  const signal = requestedSignal ? data?.signals.find((item) => item.id === requestedSignal) : data?.signals[0];
  const context = signal && data ? relationshipContext(signal, data.source, data.series, data.policies) : null;
  const save = async (body: Omit<ExternalSignalRelationship, 'signal_id' | 'updated_at'>) => {
    if (!signal || !signal.active || saving || body.source_correspondent_id !== sourceId) return;
    setSaving(true);
    setFeedback(null);
    try {
      const relationship = await endpoints.documentSources.setExternalSignalRelationship(signal.id, body);
      setData((current) => current && { ...current, signals: current.signals.map((item) => item.id === signal.id ? { ...item, relationship } : item) });
      setFeedback({ id: signal.id, message: 'Relationship review saved. No series or schedule was created or changed.' });
    } catch (error) {
      setFeedback({ id: signal.id, message: error instanceof Error ? error.message : 'Could not save the relationship review.', error: true });
    } finally {
      setSaving(false);
    }
  };

  const validSource = Number.isSafeInteger(sourceId) && sourceId > 0;
  return <section className="correspondents-page correspondent-detail correspondent-relationship-review relationship-review-page" aria-labelledby="relationship-review-heading">
    <Link to={validSource ? `${correspondentTarget(sourceId)}?section=relationships` : correspondentTarget()}>
      {data ? `Back to ${data.source.current_name}` : 'Back to correspondent'}
    </Link>
    <header className="correspondents-header correspondent-detail-header">
      <div><h1 id="relationship-review-heading">Tyrion relationships</h1>
        <p>Relationship records are context, not payment confirmation.</p></div>
    </header>
    {!validSource ? <p role="alert">The correspondent route is invalid.</p> : loadError
      ? <p role="alert">{loadError} <Button onClick={() => { setLoadError(null); setRevision((value) => value + 1); }}>Retry</Button></p>
      : !data ? <p role="status">Loading relationship evidence...</p> : <>
        {requestedSignal && !signal ? <p role="status">This signal is not associated with this correspondent.</p> : null}
        {data.signals.length > 1 ? <nav aria-label="Associated Tyrion signals">
          {data.signals.map((item) => <Link key={item.id} to={relationshipTarget(sourceId, item.id)} aria-current={signal?.id === item.id ? 'page' : undefined}>{relationshipLabel(item)}</Link>)}
        </nav> : !data.signals.length ? <p>No associated Tyrion signals. <Link to="/tyrion-relationships">Review all Tyrion signals</Link></p> : null}
        {signal && context ? <>
          {context.canStart ? <p><Link to={accountSeriesSetupTarget(sourceId, signal.id)}>Start series for this account</Link></p> : null}
          {feedback?.id === signal.id ? <p role={feedback.error ? 'alert' : 'status'}>{feedback.message}</p> : null}
          <SignalWorkspace key={signal.id} signal={signal} sources={[data.source]} series={data.series} expectations={data.policies} saving={saving} onSave={save} scopedSourceId={sourceId} />
        </> : null}
      </>}
  </section>;
}
