import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { FileText, Grid2X2, List, X } from 'lucide-react';
import { ApiError, endpoints } from '../lib/api';
import { formatUsdCurrency } from '../lib/currency';
import '../styles/document-browser.css';

type Named = { id: number; name: string };
type SavedView = Named & { show_on_dashboard?: boolean | null; show_in_sidebar?: boolean | null };
type Tag = Named & { colour?: string | null; color?: string | null };
type Catalog = { views: SavedView[]; correspondents: Named[]; document_types: Named[]; tags: Tag[] };
type Group = { id: string; name: string; view_ids: number[] };
type Document = { id: number; title: string; created?: string; correspondent?: number | null; document_type?: number | null; tags?: number[]; display_fields?: Array<{ label: string; value: string | number | boolean }> };
type Page = { results: Document[]; count: number; next_page: number | null; custom_fields_available?: boolean };
type ViewRefinements = { saved_view?: number; search?: string; correspondent?: number; document_type?: number; tag?: number; ordering?: string };
type ViewPreview = { source_id: number | null; revision: string | null; can_update: boolean | null; writes_enabled: boolean; filter_rules: Array<{ rule_type: number; value: string | null }>; sort_field: string; sort_reverse: boolean };
type ViewSaveState = { query: string; refinements: ViewRefinements; preview: ViewPreview };

const message = (error: unknown) => error instanceof Error ? error.message : 'The request failed.';
const tagColour = (tag?: Tag) => {
  const raw = tag?.colour || tag?.color || '';
  const match = raw.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!match) return undefined;
  const hex = match[1].length === 3 ? match[1].split('').map((digit) => digit + digit).join('') : match[1];
  return `#${hex}`;
};
const tagTextColour = (colour?: string) => {
  if (!colour) return undefined;
  const [r, g, b] = [1, 3, 5].map((index) => Number.parseInt(colour.slice(index, index + 2), 16) / 255)
    .map((channel) => channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4);
  return .2126 * r + .7152 * g + .0722 * b > .179 ? '#000000' : '#ffffff';
};

function DocumentThumbnail({ document, target }: { document: Document; target: string }) {
  const [unavailable, setUnavailable] = useState(false);
  return <Link className="browser-thumbnail" to={target} aria-label={`Open ${document.title} in document review`}>
    {unavailable ? <span className="browser-preview-unavailable"><FileText size={28} aria-hidden="true" />Preview unavailable</span>
      : <img src={endpoints.documents.thumbnailUrl(document.id)} alt="" loading="lazy" onError={() => setUnavailable(true)} />}
  </Link>;
}

export default function DocumentBrowser() {
  const [params, setParams] = useSearchParams();
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [groups, setGroups] = useState<Group[]>([]);
  const [page, setPage] = useState<Page | null>(null);
  const [catalogError, setCatalogError] = useState('');
  const [pageError, setPageError] = useState('');
  const [indicatorError, setIndicatorError] = useState('');
  const [attention, setAttention] = useState<number[]>([]);
  const [groupError, setGroupError] = useState('');
  const [loading, setLoading] = useState(true);
  const [viewSearch, setViewSearch] = useState('');
  const [query, setQuery] = useState(params.get('search') || '');
  const [layout, setLayout] = useState<'grid' | 'list'>('grid');
  const [size, setSize] = useState('medium');
  const [catalogRevision, setCatalogRevision] = useState(0);
  const [pageRevision, setPageRevision] = useState(0);
  const [saveMode, setSaveMode] = useState<'create' | 'update' | null>(null);
  const [saveState, setSaveState] = useState<ViewSaveState | null>(null);
  const [saveName, setSaveName] = useState('');
  const [saveBusy, setSaveBusy] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [saveUncertain, setSaveUncertain] = useState(false);
  const [saveStale, setSaveStale] = useState(false);
  const [saveNotice, setSaveNotice] = useState('');
  const selectedView = params.get('saved_view') || '';
  const selectedPage = Number(params.get('page') || '1');
  const filter = viewSearch.trim().toLocaleLowerCase();
  const view = catalog?.views.find((item) => String(item.id) === selectedView);
  const requestQuery = params.toString();
  const currentQuery = useRef(requestQuery);
  currentQuery.current = requestQuery;

  useEffect(() => {
    let active = true;
    setCatalogError('');
    endpoints.documentViews.browseCatalog()
      .then((response) => { if (active) setCatalog(response as Catalog); })
      .catch((error: unknown) => { if (active) setCatalogError(message(error)); });
    endpoints.documentViews.groups()
      .then((response) => { if (active) { setGroups((response as { groups: Group[] }).groups); setGroupError(''); } })
      .catch((error: unknown) => { if (active) { setGroups([]); setGroupError(message(error)); } });
    return () => { active = false; };
  }, [catalogRevision]);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setPageError('');
    endpoints.documentViews.browseDocuments(requestQuery)
      .then((response) => { if (active) setPage(response as Page); })
      .catch((error: unknown) => { if (active) { setPage(null); setPageError(message(error)); } })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [requestQuery, pageRevision]);

  useEffect(() => { setQuery(params.get('search') || ''); }, [params]);
  useEffect(() => { setSaveMode(null); setSaveState(null); setSaveError(''); }, [requestQuery]);
  useEffect(() => {
    let active = true;
    setAttention([]);
    setIndicatorError('');
    if (page?.results.length) {
      endpoints.documentViews.browseIndicators(page.results.map((item) => item.id))
        .then((response) => { if (active) setAttention(response.needs_attention); })
        .catch(() => { if (active) setIndicatorError('OWL action indicators are unavailable.'); });
    }
    return () => { active = false; };
  }, [page]);

  const previewSave = async (mode: 'create' | 'update') => {
    const refinements: ViewRefinements = {};
    for (const key of ['saved_view', 'correspondent', 'document_type', 'tag'] as const) {
      const value = params.get(key);
      if (value) refinements[key] = Number(value);
    }
    for (const key of ['search', 'ordering'] as const) {
      const value = params.get(key);
      if (value) refinements[key] = value;
    }
    setSaveMode(mode);
    setSaveState(null);
    setSaveName(mode === 'create' && view ? `${view.name} copy` : '');
    setSaveError('');
    setSaveNotice('');
    setSaveUncertain(false);
    setSaveStale(false);
    setSaveBusy(true);
    try {
      const preview = await endpoints.documentViews.previewView(refinements) as ViewPreview;
      setSaveState({ query: requestQuery, refinements, preview });
    } catch (error) {
      setSaveError(message(error));
    } finally {
      setSaveBusy(false);
    }
  };
  const saveView = async () => {
    if (!saveMode || !saveState || saveState.query !== requestQuery || saveBusy || saveUncertain || saveStale) return;
    const { refinements, preview } = saveState;
    if (!preview.writes_enabled || (saveMode === 'update' && (preview.can_update !== true || !preview.source_id || !preview.revision))) return;
    setSaveBusy(true);
    setSaveError('');
    try {
      let result: { id: number; name: string };
      if (saveMode === 'create') {
        result = await endpoints.documentViews.createView({
          ...refinements, name: saveName.trim(), ...(preview.revision ? { expected_revision: preview.revision } : {}),
        }) as { id: number; name: string };
      } else {
        const { saved_view: _savedView, ...changes } = refinements;
        result = await endpoints.documentViews.updateView(preview.source_id!, {
          ...changes, expected_revision: preview.revision,
        }) as { id: number; name: string };
      }
      setSaveMode(null);
      setSaveState(null);
      setSaveNotice(`Saved "${result.name}" in Paperless.`);
      setCatalogRevision((current) => current + 1);
      if (currentQuery.current === saveState.query) setParams({ saved_view: String(result.id) });
    } catch (error) {
      setSaveError(message(error));
      const code = error instanceof ApiError
        ? (error.details as { error?: { code?: string }; detail?: { code?: string } } | undefined)
        : undefined;
      if (!(error instanceof ApiError) || error.status >= 500 || code?.error?.code === 'paperless_write_unconfirmed' || code?.detail?.code === 'paperless_write_unconfirmed') setSaveUncertain(true);
      if (code?.error?.code === 'saved_view_changed' || code?.detail?.code === 'saved_view_changed') setSaveStale(true);
    } finally {
      setSaveBusy(false);
    }
  };

  const update = (changes: Record<string, string>, resetPage = true) => {
    const next = new URLSearchParams(params);
    Object.entries(changes).forEach(([key, value]) => value ? next.set(key, value) : next.delete(key));
    if (resetPage) next.delete('page');
    setParams(next);
  };
  const selectView = (id: string) => {
    setQuery('');
    setParams(id ? { saved_view: id } : {});
  };
  const names = useMemo(() => ({
    correspondents: new Map(catalog?.correspondents.map((item) => [item.id, item.name])),
    types: new Map(catalog?.document_types.map((item) => [item.id, item.name])),
    tags: new Map(catalog?.tags.map((item) => [item.id, item.name])),
    tagColours: new Map(catalog?.tags.map((item) => [item.id, tagColour(item)])),
  }), [catalog]);
  const groupedIds = new Set(groups.flatMap((group) => group.view_ids));
  const matchingViews = (items: SavedView[]) => items.filter((item) => item.name.toLocaleLowerCase().includes(filter));
  const viewButton = (item: SavedView) => (
    <button type="button" className={`browser-rail-item${selectedView === String(item.id) ? ' selected' : ''}`}
      aria-pressed={selectedView === String(item.id)} key={item.id} onClick={() => selectView(String(item.id))}>
      {item.name}
    </button>
  );

  return (
    <section className="document-browser" aria-label="Browse documents">
      <aside className="browser-rail" aria-label="Document navigation">
        <strong>Browse documents</strong>
        <label className="browser-label">Find a saved view
          <input type="search" value={viewSearch} onChange={(event) => setViewSearch(event.target.value)} placeholder="Find a view…" />
        </label>
        <button type="button" className={`browser-rail-item${!selectedView ? ' selected' : ''}`} aria-pressed={!selectedView} onClick={() => selectView('')}>All documents</button>
        {catalogError ? <div role="alert"><p>{catalogError}</p><button className="btn" onClick={() => setCatalogRevision((current) => current + 1)}>Retry views</button></div> : null}
        {groupError ? <div role="alert"><p>View groups: {groupError}</p><button className="btn" onClick={() => setCatalogRevision((current) => current + 1)}>Retry groups</button></div> : null}
        {catalog ? <>
          {catalog.views.some((item) => item.show_on_dashboard === null || item.show_in_sidebar === null)
            ? <p>Paperless pin visibility is unavailable; all saved views are still listed below.</p> : null}
          {matchingViews(catalog.views.filter((item) => item.show_on_dashboard || item.show_in_sidebar)).length ? <>
            <h3>Pinned Paperless views</h3>
            {matchingViews(catalog.views.filter((item) => item.show_on_dashboard || item.show_in_sidebar)).map(viewButton)}
          </> : null}
          {groups.map((group) => {
            const members = matchingViews(catalog.views.filter((item) => group.view_ids.includes(item.id)));
            if (filter && !members.length && !group.name.toLocaleLowerCase().includes(filter)) return null;
            return <details key={group.id} open>
              <summary>{group.name}</summary>
              {members.map(viewButton)}
            </details>;
          })}
          <h3>Other saved views</h3>
          {matchingViews(catalog.views.filter((item) => !groupedIds.has(item.id))).map(viewButton)}
          <h3>Browse by</h3>
          <Link className="browser-rail-item" to="/sources">Correspondents</Link>
          <Link className="browser-rail-settings" to="/settings#view-groups">Manage view groups in Settings</Link>
        </> : !catalogError ? <p role="status">Loading views…</p> : null}
      </aside>
      <div className="browser-main">
        <div className="browser-toolbar">
          <p className="browser-crumb">Documents / {view?.name || (selectedView ? 'Saved view' : 'All documents')}</p>
          <h2>{view?.name || (selectedView ? 'Saved view' : 'All documents')}</h2>
          <p>Paperless documents{selectedView ? ' · temporary refinements do not change this saved view' : ''}</p>
          <form className="browser-search" onSubmit={(event) => { event.preventDefault(); update({ search: query.trim() }); }}>
            <label className="browser-label">Search {view ? `within ${view.name}` : 'all documents'}
              <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search documents…" />
            </label>
            <button type="submit" className="btn">Search</button>
          </form>
          <div className="browser-controls">
            <label>Correspondent <select value={params.get('correspondent') || ''} onChange={(event) => update({ correspondent: event.target.value })}>
              <option value="">All correspondents</option>{catalog?.correspondents.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            <label>Type <select value={params.get('document_type') || ''} onChange={(event) => update({ document_type: event.target.value })}>
              <option value="">All types</option>{catalog?.document_types.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
            </select></label>
            <label>Tag <select value={params.get('tag') || ''} onChange={(event) => update({ tag: event.target.value })}>
              <option value="">All tags</option>{catalog?.tags.map((item) => {
                const colour = tagColour(item);
                return <option key={item.id} value={item.id} style={{ backgroundColor: colour, color: tagTextColour(colour) }}>{item.name}</option>;
              })}
            </select></label>
            <label>Sort <select value={params.get('ordering') || ''} onChange={(event) => update({ ordering: event.target.value })}>
              <option value="">Default</option><option value="-created">Created · newest</option><option value="created">Created · oldest</option>
              <option value="-added">Added · newest</option><option value="added">Added · oldest</option><option value="title">Title · A–Z</option><option value="-title">Title · Z–A</option>
              <option value="due-unavailable" disabled>Due date · unavailable</option>
            </select></label>
            <button type="button" className="btn" onClick={() => selectView(selectedView)}>Reset refinements</button>
            <button type="button" className="btn" disabled={saveBusy} onClick={() => void previewSave('create')}>Save as view</button>
            {selectedView ? <button type="button" className="btn" disabled={saveBusy} onClick={() => void previewSave('update')}>Update view</button> : null}
          </div>
          <div className="browser-active-filters" aria-label="Active refinements">
            {(['search', 'correspondent', 'document_type', 'tag', 'ordering'] as const).map((key) => {
              const value = params.get(key);
              if (!value) return null;
              const label = key === 'correspondent' ? names.correspondents.get(Number(value))
                : key === 'document_type' ? names.types.get(Number(value))
                  : key === 'tag' ? names.tags.get(Number(value)) : value;
              return <button type="button" className="browser-filter-chip" key={key}
                aria-label={`Clear ${key.replace('_', ' ')}: ${label || value}`}
                onClick={() => update({ [key]: '' })}>{label || value} <X size={13} aria-hidden="true" /></button>;
            })}
          </div>
          {saveNotice ? <p role="status">{saveNotice}</p> : null}
        </div>
        {saveMode ? <section className="browser-save-view" aria-label={saveMode === 'create' ? 'Save as view' : 'Update view'}>
          <h3>{saveMode === 'create' ? 'Save as a new Paperless view' : `Update ${view?.name || 'saved view'}`}</h3>
          {saveBusy && !saveState ? <p role="status">Checking Paperless view…</p> : null}
          {saveState?.query === requestQuery ? <>
            <p>{saveState.preview.filter_rules.length} saved rules · Sort: {saveState.preview.sort_field} ({saveState.preview.sort_reverse ? 'descending' : 'ascending'}). Existing rules are preserved.</p>
            {saveMode === 'create' ? <>
              <p>New views use your Paperless account’s default sharing and display settings.</p>
              <label className="browser-label">View name <input value={saveName} maxLength={128} onChange={(event) => setSaveName(event.target.value)} /></label>
            </> : <p>Paperless does not provide an atomic update; a concurrent edit could still be overwritten.</p>}
            {!saveState.preview.writes_enabled ? <p role="alert">Paperless writes are disabled in OWL.</p> : null}
            {saveMode === 'update' && saveState.preview.can_update !== true ? <p role="alert">Paperless did not confirm permission to update this view.</p> : null}
            <button type="button" className="btn" disabled={saveBusy || saveUncertain || saveStale || !saveState.preview.writes_enabled || (saveMode === 'create' ? !saveName.trim() : saveState.preview.can_update !== true)} onClick={() => void saveView()}>
              {saveBusy ? 'Saving…' : saveMode === 'create' ? 'Create view' : 'Save updates'}
            </button>{' '}
          </> : null}
          <button type="button" className="btn" disabled={saveBusy} onClick={() => { setSaveMode(null); setSaveState(null); }}>Cancel</button>
          {saveError && !saveUncertain ? <> <button type="button" className="btn" disabled={saveBusy} onClick={() => void previewSave(saveMode)}>Preview again</button></> : null}
          {saveError ? <p role="alert">{saveError}{saveUncertain ? ' Check Paperless before trying again.' : ' Adjust the selection or preview again.'}</p> : null}
        </section> : null}
        <div className="browser-results">
          <div className="browser-resultbar"><strong>{loading ? 'Loading documents…' : page ? `${page.count} ${page.count === 1 ? 'document' : 'documents'}` : 'Documents unavailable'}</strong>
            <div className="browser-controls">
              <label>Preview size <select value={size} onChange={(event) => setSize(event.target.value)}><option value="small">Small</option><option value="medium">Medium</option><option value="large">Large</option></select></label>
              <button type="button" className="btn browser-layout-toggle" onClick={() => setLayout(layout === 'grid' ? 'list' : 'grid')}
                aria-label={`Switch to ${layout === 'grid' ? 'list' : 'grid'} view`}>
                {layout === 'grid' ? <List size={16} aria-hidden="true" /> : <Grid2X2 size={16} aria-hidden="true" />}
                {layout === 'grid' ? 'List' : 'Grid'}
              </button>
            </div>
          </div>
          {pageError ? <div role="alert"><p>{pageError}</p><button className="btn" onClick={() => setPageRevision((current) => current + 1)}>Retry documents</button></div> : null}
          {indicatorError ? <p role="status">{indicatorError} <button type="button" className="btn" onClick={() => setPageRevision((current) => current + 1)}>Retry</button></p> : null}
          {page?.custom_fields_available === false ? <p role="status">Paperless custom fields are unavailable for this page.</p> : null}
          {!loading && page && !page.results.length ? <p>No documents match these criteria.</p> : null}
          {!loading && page ? <div className={`browser-documents ${layout} ${size}`}>
            {page.results.map((document) => {
              const paidTag = document.tags?.some((id) => names.tags.get(id)?.trim().toLocaleLowerCase() === 'paid');
              const paidField = document.display_fields?.some((field) => field.label === 'Paid' && field.value === true);
              return <article className="browser-document" key={document.id}>
              <DocumentThumbnail document={document} target={`/document-views/${document.id}${requestQuery ? `?${requestQuery}` : ''}`} />
              <div className="browser-document-body">
                <Link className="browser-document-title" to={`/document-views/${document.id}${requestQuery ? `?${requestQuery}` : ''}`}>{document.title}</Link>
                {attention.includes(document.id) ? <p className="browser-attention">Needs attention · Open OWL action</p> : null}
                <p>{document.created || 'Date not set'}{document.document_type ? ` · ${names.types.get(document.document_type) || `Type #${document.document_type}`}` : ''}</p>
                {document.correspondent ? <Link to={`/sources/${document.correspondent}`}>{names.correspondents.get(document.correspondent) || `Correspondent #${document.correspondent}`}</Link> : null}
                {paidTag ? <p>PAID tag in Paperless</p> : paidField ? <p>Paid · Paperless field</p> : null}
                {document.display_fields?.filter((field) => field.label !== 'Paid'
                  && (!(paidTag || paidField) || field.label !== 'Due date')
                  && (field.label !== 'Check number' || /\b(?:check|cheque)\b/i.test(document.document_type ? names.types.get(document.document_type) || '' : ''))).map((field) => (
                  <p key={`${field.label}-${String(field.value)}`}>{field.label}: {field.label === 'Amount'
                    ? formatUsdCurrency(field.value) || String(field.value) : String(field.value)}</p>
                ))}
                <div>{document.tags?.map((id) => <span className="browser-tag" key={id}><i aria-hidden="true" style={{ backgroundColor: names.tagColours.get(id) }} />{names.tags.get(id) || `Tag #${id}`}</span>)}</div>
              </div>
            </article>;
            })}
          </div> : null}
          {page && (selectedPage > 1 || page.next_page) ? <nav className="browser-pagination" aria-label="Document pages">
            <button className="btn" disabled={selectedPage <= 1} onClick={() => update({ page: String(selectedPage - 1) }, false)}>Previous</button>
            <span>Page {selectedPage}</span>
            <button className="btn" disabled={!page.next_page} onClick={() => update({ page: String(page.next_page) }, false)}>Next</button>
          </nav> : null}
        </div>
      </div>
    </section>
  );
}
