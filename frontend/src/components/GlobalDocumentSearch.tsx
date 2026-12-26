import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { endpoints } from '../lib/api';
import '../styles/global-document-search.css';

type Suggestion = { id: number; name: string };

export default function GlobalDocumentSearch() {
  const [query, setQuery] = useState('');
  const [documents, setDocuments] = useState<Suggestion[]>([]);
  const [correspondents, setCorrespondents] = useState<Suggestion[]>([]);
  const [error, setError] = useState('');
  const catalogRequest = useRef<{ expires: number; promise: Promise<Suggestion[]> } | null>(null);
  const navigate = useNavigate();

  useEffect(() => {
    const search = query.trim();
    if (search.length < 2) {
      setDocuments([]);
      setCorrespondents([]);
      setError('');
      return;
    }
    let active = true;
    setDocuments([]);
    setCorrespondents([]);
    setError('');
    const timer = window.setTimeout(() => {
      const params = new URLSearchParams({ search, page_size: '5' });
      if (!catalogRequest.current || catalogRequest.current.expires <= Date.now()) {
        const promise = endpoints.documentViews.browseCatalog()
          .then((response) => (response as { correspondents: Suggestion[] }).correspondents)
          .catch((reason: unknown) => {
            if (catalogRequest.current?.promise === promise) catalogRequest.current = null;
            throw reason;
          });
        catalogRequest.current = { promise, expires: Date.now() + 30_000 };
      }
      params.set('include_custom_fields', 'false');
      Promise.all([endpoints.documentViews.browseDocuments(params.toString()), catalogRequest.current.promise])
        .then(([documentResponse, catalog]) => {
          if (!active) return;
          const page = documentResponse as { results: Array<{ id: number; title: string }> };
          setDocuments(page.results.map((item) => ({ id: item.id, name: item.title })));
          setCorrespondents(catalog.filter((item) => item.name.toLocaleLowerCase().includes(search.toLocaleLowerCase())).slice(0, 5));
          setError('');
        })
        .catch((reason: unknown) => {
          if (!active) return;
          setDocuments([]);
          setCorrespondents([]);
          setError(reason instanceof Error ? reason.message : 'Suggestions unavailable.');
        });
    }, 300);
    return () => { active = false; window.clearTimeout(timer); };
  }, [query]);

  return <div className="global-document-search">
    <form onSubmit={(event) => {
      event.preventDefault();
      const search = query.trim();
      if (search) { navigate(`/document-views?${new URLSearchParams({ search })}`); setQuery(''); }
    }}>
      <label className="global-document-search-label">Search all documents
        <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search documents…" />
      </label>
      <button className="btn" type="submit">Search</button>
    </form>
    {query.trim().length >= 2 && (documents.length > 0 || correspondents.length > 0 || error) ?
      <div className="global-document-suggestions" aria-label="Search suggestions">
        {error ? <p role="status">{error}</p> : null}
        {documents.length ? <><strong>Documents</strong>{documents.map((item) => <Link key={item.id} to={`/document-views/${item.id}`} onClick={() => setQuery('')}>{item.name}</Link>)}</> : null}
        {correspondents.length ? <><strong>Correspondents</strong>{correspondents.map((item) => <Link key={item.id} to={`/correspondents-home/${item.id}`} onClick={() => setQuery('')}>{item.name}</Link>)}</> : null}
      </div> : null}
  </div>;
}
