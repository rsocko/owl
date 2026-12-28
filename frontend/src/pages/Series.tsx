import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Button, PageHeader } from '../components/ui';
import { CorrespondentIcon } from '../components/CorrespondentIcon';
import { SeriesIcon } from '../components/SeriesIcon';
import { endpoints } from '../lib/api';
import { humanize, type DocumentSeries, type DocumentSource } from '../lib/documentSources';
import '../styles/correspondents.css';

export default function Series() {
  const [data, setData] = useState<{ series: DocumentSeries[]; sources: DocumentSource[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [search, setSearch] = useState('');

  useEffect(() => {
    let active = true;
    setError(null);
    setData(null);
    void Promise.all([
      endpoints.documentSources.series() as Promise<DocumentSeries[]>,
      endpoints.documentSources.list() as Promise<DocumentSource[]>,
    ]).then(([series, sources]) => {
      if (active) setData({ series, sources });
    }).catch((reason: unknown) => {
      if (active) setError(reason instanceof Error ? reason.message : 'Please try again.');
    });
    return () => { active = false; };
  }, [revision]);

  const entries = useMemo(() => {
    if (!data) return [];
    const sources = new Map(data.sources.map((source) => [source.correspondent_id, source]));
    const query = search.trim().toLocaleLowerCase();
    return data.series.map((series) => ({ series, source: sources.get(series.source_correspondent_id) }))
      .filter(({ series, source }) => [series.name, series.discriminator ?? '', source?.current_name ?? ''].some((value) => value.toLocaleLowerCase().includes(query)))
      .sort((a, b) => a.series.name.localeCompare(b.series.name) || (a.source?.current_name ?? '').localeCompare(b.source?.current_name ?? ''));
  }, [data, search]);

  return (
    <div className="correspondents-page series-index">
      <PageHeader title="Series" desc="Browse reviewed document series and their coverage." />
      {error ? <div role="alert" className="correspondents-notice">Series could not load. {error} <Button onClick={() => setRevision((value) => value + 1)}>Retry</Button></div> : null}
      {!data && !error ? <p role="status">Loading series…</p> : null}
      {data ? <>
        <div className="correspondents-toolbar"><label>Find a series<input value={search} onChange={(event) => setSearch(event.target.value)} type="search" /></label></div>
        {entries.length ? <section className="correspondents-group" aria-label="Reviewed series">
          <h2>Reviewed series ({entries.length})</h2>
          {entries.map(({ series, source }) => <article className="correspondents-row" key={series.id}>
            <div>
<<<<<<< HEAD
              <SeriesIcon series={series} />{' '}
              <Link className="correspondents-name" to={`/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</Link>
              <p className="correspondents-source-line">
                {source ? <CorrespondentIcon value={source.icon} correspondentId={source.correspondent_id} revision={source.updated_at} /> : null}
                <span>{source?.current_name ?? `Correspondent ${series.source_correspondent_id}`} · {humanize(series.kind)}{series.discriminator ? ` · ${series.discriminator}` : ''}</span>
              </p>
=======
              <div className="correspondents-icon-line"><SeriesIcon series={series} /><Link className="correspondents-name" to={`/coverage/series/${encodeURIComponent(series.id)}`}>{series.name}</Link></div>
              <p>{source ?? `Correspondent ${series.source_correspondent_id}`} · {humanize(series.kind)}{series.discriminator ? ` · ${series.discriminator}` : ''}</p>
>>>>>>> origin/main
            </div>
          </article>)}
        </section> : <p className="correspondents-empty">{search.trim() ? 'No series match your search.' : 'No reviewed series yet.'} <Link to="/correspondents-home">Browse correspondents</Link></p>}
      </> : null}
    </div>
  );
}
