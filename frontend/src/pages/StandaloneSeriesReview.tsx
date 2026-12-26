import { useEffect, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { Button } from '../components/ui';
import { ApiError, endpoints } from '../lib/api';
import { humanize, type DocumentExpectation, type DocumentSeries } from '../lib/documentSources';
import { correspondentTarget } from '../lib/routeTargets';
import './guided-series-setup.css';

export default function StandaloneSeriesReview() {
  const { correspondentId = '', expectationId = '' } = useParams();
  const sourceId = Number(correspondentId);
  const navigate = useNavigate();
  const [expectation, setExpectation] = useState<DocumentExpectation | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [pendingBody, setPendingBody] = useState<object | null>(null);
  const key = `guided-series-review:${sourceId}:${expectationId}`;

  useEffect(() => {
    let active = true;
    setLoading(true);
    setError(null);
    const stored = sessionStorage.getItem(key);
    if (stored) {
      try {
        const request = JSON.parse(stored) as { requestId: string; body?: object };
        if (typeof request.requestId === 'string') {
          setPendingId(request.requestId);
          setPendingBody(request.body ?? null);
        }
      } catch {
        setPendingId(stored);
      }
    }
    void (endpoints.documentSources.expectations(sourceId) as Promise<DocumentExpectation[]>)
      .then((items) => {
        if (!active) return;
        const found = items.find((item) => item.id === expectationId && item.source_correspondent_id === sourceId);
        if (!found) throw new Error('This schedule could not be found for this correspondent.');
        setExpectation(found);
      }).catch((loadError: unknown) => {
        if (active) setError(loadError instanceof Error ? loadError.message : 'Could not load this schedule.');
      }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [sourceId, expectationId, key, attempt]);

  const finish = (result: { series: DocumentSeries }) => {
    sessionStorage.removeItem(key);
    setPendingId(null);
    navigate(`/coverage/series/${result.series.id}/settings`, { replace: true });
  };
  const check = async () => {
    if (!pendingId) return;
    setSaving(true);
    setError(null);
    try {
      finish(await endpoints.documentSources.getSeriesSetup(pendingId) as { series: DocumentSeries });
    } catch (requestError) {
      setError(requestError instanceof ApiError && requestError.status === 404
        ? 'No completed setup was found yet. Check again before creating another series; the original request may still be processing.'
        : requestError instanceof Error ? requestError.message : 'Could not check the setup result.');
    } finally { setSaving(false); }
  };
  const create = async () => {
    if (!expectation || saving || expectation.series_id || (pendingId && !pendingBody)) return;
    if (!pendingId && typeof crypto.randomUUID !== 'function') {
      setError('A secure browser connection is required to save this series safely.');
      return;
    }
    const requestId = pendingId ?? crypto.randomUUID();
    const body = pendingBody ?? {
      request_id: requestId,
      series: { source_correspondent_id: sourceId, name: expectation.name, kind: expectation.kind, document_ids: [] },
      standalone_expectation_id: expectation.id,
    };
    setSaving(true);
    setError(null);
    try {
      sessionStorage.setItem(key, JSON.stringify({ requestId, body }));
    } catch {
      setError('Browser session storage is unavailable. Enable it before saving so OWL can safely recover an interrupted request.');
      setSaving(false);
      return;
    }
    setPendingId(requestId);
    setPendingBody(body);
    try {
      finish(await endpoints.documentSources.setupSeries(body) as { series: DocumentSeries });
    } catch (requestError) {
      if (requestError instanceof ApiError && requestError.status >= 400 && requestError.status < 500 && requestError.status !== 408 && requestError.status !== 409) {
        sessionStorage.removeItem(key);
        setPendingId(null);
        setPendingBody(null);
        setError(requestError.message);
      } else {
        setError(`The save result is unknown. Check the result or retry the same request. ${requestError instanceof Error ? requestError.message : ''}`);
      }
    } finally { setSaving(false); }
  };

  return <main className="guided-series">
    <Link className="guided-series-back" to={correspondentTarget(sourceId)}>← Back to correspondent</Link>
    <h1>Review a schedule as a series</h1>
    {loading ? <p role="status">Loading schedule…</p> : error && !expectation ? <div role="alert"><p>{error}</p><Button onClick={() => setAttempt((value) => value + 1)}>Retry</Button></div> : expectation ? <section className="guided-series-panel">
      {error ? <p className="guided-series-error" role="alert">{error}</p> : null}
      <h2>{expectation.name}</h2>
      <p>{humanize(expectation.kind)} · {humanize(expectation.expectation_mode)} · {humanize(expectation.status)}</p>
      {expectation.series_id ? <p>This schedule already belongs to a series. <Link to={`/coverage/series/${expectation.series_id}/settings`}>Open series settings</Link></p> : <>
        <p>OWL will create an empty series and attach this schedule. Its policy, history, and existing period matches are preserved. No documents will be added or matched to periods.</p>
        {pendingId ? <p>The save may have completed. The submitted request is retained in this tab for safe retry; check its result or retry before creating another series.</p> : null}
        <div className="guided-series-actions">
          {pendingId ? <Button disabled={saving} onClick={() => void check()}>Check saved result</Button> : null}
          {!pendingId || pendingBody ? <Button variant="primary" disabled={saving} onClick={() => void create()}>{pendingId ? 'Retry the same request' : 'Create series and attach schedule'}</Button> : null}
        </div>
      </>}
    </section> : null}
  </main>;
}
