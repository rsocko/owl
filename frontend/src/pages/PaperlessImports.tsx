import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import PaperlessImportDetail from '../components/PaperlessImportDetail';
import { Badge, Button, PageHeader } from '../components/ui';
import { endpoints } from '../lib/api';
import { importOperations, isDismissed, useImportOperations } from '../lib/importOperations';
import { importDate, importFilename, importOutcome, importSource, importSourceLabel, importStatus, sortedImportTasks, taskType, type PaperlessImportsPage } from '../lib/paperlessImports';
import '../styles/paperless-imports.css';

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Please try again.';
}

function ImportHistory() {
  const [page, setPage] = useState<PaperlessImportsPage | null>(null);
  const [search, setSearch] = useState('');
  const [kind, setKind] = useState('');
  const [source, setSource] = useState('');
  const [status, setStatus] = useState('pending');
  const [sort, setSort] = useState('recent');
  const [offset, setOffset] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const imports = useImportOperations();
  const generation = useRef(0);
  const loaded = useRef({ query: '', sequence: 0 });
  const [tick, setTick] = useState(0);
  const limit = 50;

  const load = useCallback(async () => {
    const request = ++generation.current;
    const sequence = importOperations.sequence();
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset), sort });
    if (search.trim()) params.set('search', search.trim());
    if (kind) params.set('kind', kind);
    if (source) params.set('source', source);
    if (status) params.set('status', status);
    const query = params.toString();
    // Reloading the same view keeps the table on screen.
    const background = loaded.current.query === query;
    if (!background) setLoading(true);
    setError('');
    try {
      const result = await endpoints.imports.list(query);
      if (request === generation.current) {
        loaded.current = { query, sequence };
        setPage(result);
      }
    } catch (reason) {
      if (request === generation.current) {
        if (!background) {
          loaded.current = { query: '', sequence };
          setPage(null);
        }
        setError(`Could not load imports: ${message(reason)}`);
      }
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, [kind, offset, search, source, status, sort]);

  useEffect(() => {
    void load();
    return () => { generation.current += 1; };
  }, [load, imports.revision, tick]);

  useEffect(() => { if (page) importOperations.prune(loaded.current.sequence); }, [page]);

  // Pick up the server's scheduled Paperless syncs while the page stays open.
  useEffect(() => {
    const refresh = () => { if (document.visibilityState === 'visible') setTick((value) => value + 1); };
    const timer = window.setInterval(refresh, 60_000);
    window.addEventListener('focus', refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', refresh);
    };
  }, []);

  const items = (page?.items ?? []).filter((item) => status !== 'pending' || !isDismissed(imports.items[item.id]));
  const total = (page?.total ?? 0) - ((page?.items.length ?? 0) - items.length);

  const dismiss = (id: string, name: string) => {
    if (status === 'pending' && items.length === 1 && offset > 0) setOffset(Math.max(0, offset - limit));
    void importOperations.dismiss(id, name);
  };

  return <div className="imports-page">
    <PageHeader title="Imports & Paperless tasks" desc="Failed or cancelled Paperless tasks, including imports and items already cleared." actions={<Button disabled={imports.syncing} onClick={() => void importOperations.sync().catch(() => undefined)}>{imports.syncing ? 'Syncing…' : 'Sync Paperless'}</Button>} />
    {error ? <div className="import-error" role="alert">{error}</div> : null}
    {imports.syncError ? <div className="import-error" role="alert">{imports.syncError}</div> : null}
    {page && !page.available ? <div className="import-warning" role="status">Paperless is unavailable. Showing the last synced details from {importDate(page.last_synced_at)}.</div> : null}
    <div className="imports-toolbar">
      <label>Search<input type="search" value={search} placeholder="Find a file or document" onChange={(event) => { setOffset(0); setSearch(event.target.value); }} /></label>
      <label>What happened<select value={kind} onChange={(event) => { setOffset(0); setKind(event.target.value); }}>
        <option value="">All outcomes</option><option value="trashed">Matches a trashed document</option><option value="duplicate">Duplicate</option><option value="failure">Failed</option><option value="revoked">Cancelled</option>
      </select></label>
      <label>Source<select value={source} onChange={(event) => { setOffset(0); setSource(event.target.value); }}>
        <option value="">All sources</option>{(page?.sources ?? []).map((value) => <option value={value} key={value}>{importSourceLabel(value)}</option>)}
      </select></label>
      <label>Status<select value={status} onChange={(event) => { setOffset(0); setStatus(event.target.value); }}>
        <option value="">All statuses</option><option value="pending">Needs attention</option><option value="resolved">Cleared in Paperless</option>
      </select></label>
      <label>Sort by<select value={sort} onChange={(event) => { setOffset(0); setSort(event.target.value); }}>
        <option value="recent">Newest attempt</option><option value="priority">Priority</option>
      </select></label>
      {page?.last_synced_at ? <span className="imports-muted">Last synced {importDate(page.last_synced_at)}. OWL checks Paperless every 5 minutes.</span> : null}
    </div>
    {loading ? <p role="status">Loading imports…</p> : page ? <>
      <div className="imports-table-wrap"><table className="imports-table">
        <thead><tr><th>File or task</th><th>What happened</th><th>Matched document</th><th>Source</th><th>Last attempt</th><th>Status</th></tr></thead>
        <tbody>{items.length ? items.map((item) => {
          const task = sortedImportTasks(item)[0];
          const canOpenDocument = item.document_state === 'live' && item.duplicate_of !== null && item.duplicate_of > 0;
          const operation = imports.items[item.id];
          const canDismiss = !item.paperless_acknowledged && !isDismissed(operation);
          return <tr key={item.id}>
            <td data-label="File or task">
              <Link className="imports-link" to={`/imports/${encodeURIComponent(item.id)}`}>{importFilename(task)}</Link>
              {task?.task_type && task.task_type !== 'consume_file' && importFilename(task) !== taskType(task) ? <div className="imports-muted">{taskType(task)}</div> : null}
              {canOpenDocument || canDismiss ? <div className="import-actions">
                {canOpenDocument ? <Link className="btn sm" to={`/document-views/${item.duplicate_of}`}>Open document</Link> : null}
                {canDismiss ? <Button size="sm" disabled={!page.available || !item.available || Boolean(item.unavailable_task_count) || Boolean(operation)} onClick={() => dismiss(item.id, importFilename(task))}>Dismiss</Button> : null}
              </div> : null}
              {operation?.state === 'failed' ? <p className="import-error" role="alert">{operation.message}</p> : null}
            </td>
            <td data-label="What happened"><Badge tone={item.document_state === 'trash' || item.kind === 'failure' ? 'danger' : 'warning'}>{importOutcome(item)}</Badge></td>
            <td data-label="Matched document">{item.duplicate_of ? <>{item.document_title || 'Document'} <span className="imports-muted">#{item.duplicate_of}</span></> : 'None'}</td>
            <td data-label="Source">{importSource(task)}</td><td data-label="Last attempt">{importDate(task?.date_created)}{item.task_count > 1 ? <div className="imports-muted">{item.task_count} attempts</div> : null}</td>
            <td data-label="Status">{operation?.state === 'saving' ? 'Dismissing…' : operation?.state === 'saved' ? 'Cleared in Paperless' : importStatus(item)}</td>
          </tr>;
        }) : <tr><td colSpan={6}>No tasks match. Clear the filters or sync Paperless.</td></tr>}</tbody>
      </table></div>
      <div className="imports-toolbar"><span>{total} {total === 1 ? 'item' : 'items'}</span>
        <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>Previous</Button>
        <Button disabled={offset + limit >= page.total} onClick={() => setOffset(offset + limit)}>Next</Button>
      </div>
    </> : !error ? <p role="status">Loading imports…</p> : null}
  </div>;
}

export default function PaperlessImports() {
  const { importId } = useParams();
  return importId ? <div className="imports-page"><Link to="/imports">Back to imports</Link><PaperlessImportDetail id={importId} /></div> : <ImportHistory />;
}
