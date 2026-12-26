import { useEffect, useId, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { searchLabels, searchTypes, searchUrl, useSearchPage, type SearchItem, type SearchType } from '../lib/universalSearch';
import '../styles/global-document-search.css';

export default function GlobalDocumentSearch() {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const listId = useId();
  const navigate = useNavigate();
  const location = useLocation();
  const term = query.trim().length >= 2 ? query.trim() : '';
  const documents = useSearchPage('documents', term, 1, 5, 300);
  const correspondents = useSearchPage('correspondents', term, 1, 5, 300);
  const series = useSearchPage('series', term, 1, 5, 300);
  const actions = useSearchPage('actions', term, 1, 5, 300);
  const groups = { documents, correspondents, series, actions };
  const items: Array<SearchItem & { key: string }> = searchTypes.flatMap((type) =>
    (groups[type].page?.items ?? []).map((item) => ({ ...item, key: `${type}:${item.id}` })));
  const selectedIndex = items.findIndex((item) => item.key === selected);

  useEffect(() => {
    const shortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setOpen(true);
        inputRef.current?.focus();
      }
    };
    const dismiss = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('keydown', shortcut);
    document.addEventListener('pointerdown', dismiss);
    return () => { document.removeEventListener('keydown', shortcut); document.removeEventListener('pointerdown', dismiss); };
  }, []);

  useEffect(() => { setOpen(false); setQuery(''); setSelected(null); }, [location.pathname, location.search]);
  const go = (to: string) => { setOpen(false); setQuery(''); setSelected(null); navigate(to); };
  const showing = open && Boolean(term);
  let index = -1;

  return <div className="global-document-search" ref={rootRef}>
    <form role="search" onSubmit={(event) => {
      event.preventDefault();
      if (term) go(searchUrl(term));
    }}>
      <label className="global-document-search-label">Search OWL
        <input ref={inputRef} type="search" role="combobox" aria-autocomplete="list" aria-expanded={showing}
          aria-controls={showing ? listId : undefined} aria-activedescendant={showing && selectedIndex >= 0 ? `${listId}-${selectedIndex}` : undefined}
          value={query} maxLength={200} placeholder="Search OWL…" onFocus={() => setOpen(true)}
          onChange={(event) => { setQuery(event.target.value); setSelected(null); setOpen(true); }}
          onKeyDown={(event) => {
            if (event.key === 'Escape') { event.preventDefault(); setOpen(false); setSelected(null); }
            if (event.key === 'Enter' && selectedIndex >= 0 && showing) { event.preventDefault(); go(items[selectedIndex].to); }
            if (event.key === 'ArrowDown' && items.length) { event.preventDefault(); setOpen(true); setSelected(items[(selectedIndex + 1) % items.length].key); }
            if (event.key === 'ArrowUp' && items.length) { event.preventDefault(); setOpen(true); setSelected(items[selectedIndex <= 0 ? items.length - 1 : selectedIndex - 1].key); }
          }} />
      </label>
      <button className="btn" type="submit">Search</button>
    </form>
    {showing ? <div className="global-document-suggestions">
      <div role="listbox" id={listId} aria-label="Search suggestions">
        {searchTypes.map((type: SearchType) => {
          const group = groups[type];
          return <div role="group" aria-label={searchLabels[type]} key={type}>
            <strong>{searchLabels[type]}</strong>
            {group.page?.items.map((item) => {
              const itemIndex = ++index;
              return <div role="option" aria-selected={selected === `${type}:${item.id}`} id={`${listId}-${itemIndex}`} key={item.id}
                onMouseDown={(event) => event.preventDefault()} onClick={() => go(item.to)}
                onMouseEnter={() => setSelected(`${type}:${item.id}`)}>{item.title}{item.detail ? <small>{item.detail}</small> : null}</div>;
            })}
          </div>;
        })}
      </div>
      <div aria-live="polite">
        {searchTypes.map((type) => {
          const group = groups[type];
          return group.loading ? <p key={type}>Searching {searchLabels[type].toLowerCase()}…</p>
            : group.error ? <p key={type}>{searchLabels[type]} unavailable: {group.error} <button type="button" onClick={group.retry}>Retry</button></p>
              : group.page && !group.page.items.length ? <p key={type}>No {searchLabels[type].toLowerCase()} found.</p> : null;
        })}
      </div>
      <div className="global-search-view-all">
        <Link to={searchUrl(term)}>All results</Link>
        {searchTypes.map((type) => <Link key={type} to={searchUrl(term, type)}>View all {searchLabels[type].toLowerCase()}</Link>)}
      </div>
    </div> : null}
  </div>;
}
