import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { searchLabels, searchTypes, useSearchPage, type SearchType } from '../lib/universalSearch';
import '../styles/global-document-search.css';

function ResultsGroup({ type, query }: { type: SearchType; query: string }) {
  const [page, setPage] = useState(1);
  const result = useSearchPage(type, query, page, 25);
  return <section className="search-results-group" aria-labelledby={`results-${type}`}>
    <h2 id={`results-${type}`}>{searchLabels[type]}{result.page ? ` (${result.page.total})` : ''}</h2>
    {result.loading ? <p role="status">Searching {searchLabels[type].toLowerCase()}…</p> : null}
    {result.error ? <p role="alert">Could not search {searchLabels[type].toLowerCase()}: {result.error} <button type="button" onClick={result.retry}>Retry</button></p> : null}
    {result.page && !result.page.items.length ? <p>No matches.</p> : null}
    {result.page?.items.length ? <ul>{result.page.items.map((item) => <li key={item.id}>
      <Link to={item.to}>{item.title}</Link>{item.detail ? <small>{item.detail}</small> : null}
    </li>)}</ul> : null}
    {result.page && (page > 1 || result.page.hasNext) ? <div className="search-results-pagination">
      <button type="button" disabled={page === 1} onClick={() => setPage((value) => value - 1)}>Previous {searchLabels[type].toLowerCase()}</button>
      <span>Page {page}</span>
      <button type="button" disabled={!result.page.hasNext} onClick={() => setPage((value) => value + 1)}>Next {searchLabels[type].toLowerCase()}</button>
    </div> : null}
  </section>;
}

export default function SearchResults() {
  const [params, setParams] = useSearchParams();
  const query = (params.get('q') ?? '').trim().slice(0, 200);
  const rawType = params.get('type');
  const type = searchTypes.find((value) => value === rawType);
  const [draft, setDraft] = useState(query);
  useEffect(() => { setDraft(query); }, [query]);
  const types = type ? [type] : searchTypes;
  return <div className="search-results">
    <h1>Search OWL</h1>
    <form role="search" onSubmit={(event) => {
      event.preventDefault();
      const next = new URLSearchParams();
      if (draft.trim()) next.set('q', draft.trim());
      if (type) next.set('type', type);
      setParams(next);
    }}>
      <label htmlFor="results-query">Search documents, correspondents, series and actions</label>
      <div><input id="results-query" type="search" value={draft} maxLength={200} onChange={(event) => setDraft(event.target.value)} />
        <button className="btn" type="submit">Search</button></div>
    </form>
    {query.length < 2 ? <p>Enter at least two characters to search.</p> : <>
      <nav className="search-results-filters" aria-label="Filter results by type">
        <Link aria-current={!type ? 'page' : undefined} to={`?${new URLSearchParams({ q: query })}`}>All</Link>
        {searchTypes.map((option) => <Link key={option} aria-current={type === option ? 'page' : undefined}
          to={`?${new URLSearchParams({ q: query, type: option })}`}>{searchLabels[option]}</Link>)}
      </nav>
      <p>Results for “{query}”</p>
      {types.map((item) => <ResultsGroup key={`${item}:${query}`} type={item} query={query} />)}
    </>}
  </div>;
}
