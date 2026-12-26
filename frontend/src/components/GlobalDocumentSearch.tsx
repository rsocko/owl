import { useEffect, useId, useRef, useState } from 'react';
import { ArrowRight, CheckSquare, Files, Layers3, Search, Users, X } from 'lucide-react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { searchLabels, searchTypes, searchUrl, useSearchPage, type SearchItem, type SearchType } from '../lib/universalSearch';
import '../styles/global-document-search.css';

const icons = { documents: Files, correspondents: Users, series: Layers3, actions: CheckSquare };

export default function GlobalDocumentSearch() {
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<SearchType | 'all'>('all');
  const [selected, setSelected] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const launchRef = useRef<HTMLButtonElement>(null);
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
  const visibleTypes = filter === 'all' ? searchTypes : [filter];
  const items: Array<SearchItem & { key: string }> = visibleTypes.flatMap((type) =>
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

  useEffect(() => { if (open) inputRef.current?.focus(); }, [open]);
  useEffect(() => { setOpen(false); setQuery(''); setSelected(null); setFilter('all'); }, [location.pathname, location.search]);
  const close = () => { setOpen(false); setSelected(null); launchRef.current?.focus(); };
  const go = (to: string) => { setOpen(false); setQuery(''); setSelected(null); setFilter('all'); navigate(to); };
  let index = -1;

  return <div className="global-document-search" ref={rootRef} onKeyDown={(event) => {
    if (event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); close(); }
  }}>
    <button ref={launchRef} type="button" className="global-search-launch" onClick={() => setOpen(true)} aria-expanded={open}>
      <Search size={16} aria-hidden="true" /><span>Search OWL</span><kbd>Ctrl K</kbd>
    </button>
    {open ? <div className="global-document-suggestions" role="dialog" aria-label="Search OWL">
      <form role="search" className="global-search-form" onSubmit={(event) => {
        event.preventDefault();
        if (term) go(searchUrl(term, filter === 'all' ? undefined : filter));
      }}>
        <Search size={17} aria-hidden="true" />
        <input ref={inputRef} type="search" role="combobox" aria-label="Search OWL" aria-autocomplete="list"
          aria-expanded={Boolean(term)} aria-controls={term ? listId : undefined}
          aria-activedescendant={term && selectedIndex >= 0 ? `${listId}-${selectedIndex}` : undefined}
          value={query} maxLength={200} placeholder="Search documents, correspondents, series, actions…"
          onChange={(event) => { setQuery(event.target.value); setSelected(null); }}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && selectedIndex >= 0) { event.preventDefault(); go(items[selectedIndex].to); }
            if (event.key === 'ArrowDown' && items.length) { event.preventDefault(); setSelected(items[(selectedIndex + 1) % items.length].key); }
            if (event.key === 'ArrowUp' && items.length) { event.preventDefault(); setSelected(items[selectedIndex <= 0 ? items.length - 1 : selectedIndex - 1].key); }
          }} />
        <button type="submit" className="global-search-submit">Search</button>
        <button type="button" className="global-search-close" onClick={close} aria-label="Close search"><X size={16} aria-hidden="true" /></button>
      </form>
      <div className="global-search-filters" role="group" aria-label="Filter search by type">
        {(['all', ...searchTypes] as const).map((type) => <button key={type} type="button" aria-pressed={filter === type}
          onClick={() => { setFilter(type); setSelected(null); }}>
          {type === 'all' ? 'All' : searchLabels[type]}
        </button>)}
      </div>
      {!term ? <p className="global-search-hint">Enter at least two characters to search.</p> : <>
        <div role="listbox" id={listId} aria-label="Search suggestions"
          aria-owns={visibleTypes.map((type) => `${listId}-${type}`).join(' ')} />
        {visibleTypes.map((type) => {
            const group = groups[type];
            const Icon = icons[type];
            return <div className="global-search-group" key={type}>
              <div className="global-search-group-heading">
                <strong>{searchLabels[type]}{group.page ? ` (${group.page.total})` : ''}</strong>
                {group.page && group.page.total > 0 ? <Link to={searchUrl(term, type)}>View all {searchLabels[type].toLowerCase()} <ArrowRight size={13} aria-hidden="true" /></Link> : null}
              </div>
              <div role="group" id={`${listId}-${type}`} aria-label={searchLabels[type]}>
              {group.page?.items.map((item) => {
                const itemIndex = ++index;
                return <div role="option" aria-selected={selected === `${type}:${item.id}`} id={`${listId}-${itemIndex}`} key={item.id}
                  onMouseDown={(event) => event.preventDefault()} onClick={() => go(item.to)}
                  onMouseEnter={() => setSelected(`${type}:${item.id}`)}>
                  <span className="global-search-icon"><Icon size={17} aria-hidden="true" /></span>
                  <span className="global-search-item"><span>{item.title}</span>{item.detail && item.detail !== item.title ? <small>{item.detail}</small> : null}</span>
                  <ArrowRight className="global-search-arrow" size={15} aria-hidden="true" />
                </div>;
              })}
              </div>
            </div>;
          })}
        <div aria-live="polite">
          {visibleTypes.map((type) => {
            const group = groups[type];
            return group.loading ? <p className="global-search-status" key={type}>Searching {searchLabels[type].toLowerCase()}…</p>
              : group.error ? <p className="global-search-status" key={type}>{searchLabels[type]} unavailable: {group.error} <button type="button" onClick={group.retry}>Retry</button></p>
                : group.page && !group.page.items.length ? <p className="global-search-status" key={type}>No {searchLabels[type].toLowerCase()} found.</p> : null;
          })}
        </div>
        <div className="global-search-footer">
          <Link to={searchUrl(term, filter === 'all' ? undefined : filter)}>View {filter === 'all' ? 'all results' : `all ${searchLabels[filter].toLowerCase()}`} <ArrowRight size={13} aria-hidden="true" /></Link>
          <span>↑ ↓ navigate · Enter select · Esc close</span>
        </div>
      </>}
    </div> : null}
  </div>;
}
