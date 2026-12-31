import { useCallback, useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams } from 'react-router-dom';
import PaperlessImportDetail from '../components/PaperlessImportDetail';
import { Badge, Button, PageHeader } from '../components/ui';
import { endpoints } from '../lib/api';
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
  const [busy, setBusy] = useState<'sync' | 'dismiss' | null>(null);
  const [error, setError] = useState('');
  const [syncError, setSyncError] = useState('');
  const [uncertainImports, setUncertainImports] = useState<Record<string, string>>({});
  const generation = useRef(0);
  const [revision, setRevision] = useState(0);
  const limit = 50;

  const load = useCallback(async () => {
    const request = ++generation.current;
    setLoading(true);
    setError('');
    const params = new URLSearchParams({ limit: String(limit), offset: String(offset), sort });
    if (search.trim()) params.set('search', search.trim());
    if (kind) params.set('kind', kind);
    if (source) params.set('source', source);
    if (status) params.set('status', status);
    try {
      const result = await endpoints.imports.list(params.toString());
      if (request === generation.current) setPage(result);
    } catch (reason) {
      if (request === generation.current) {
        setPage(null);
        setError(`Could not load imports: ${message(reason)}`);
      }
    } finally {
      if (request === generation.current) setLoading(false);
    }
  }, [kind, offset, search, source, status, sort]);

  useEffect(() => {
    void load();
    return () => { generation.current += 1; };
  }, [load, revision]);

  const sync = async () => {
    setBusy('sync');
    setSyncError('');
    try {
      await endpoints.imports.sync();
      setUncertainImports({});
      setRevision((value) => value + 1);
    } catch (reason) {
      setSyncError(`Paperless could not be synchronized: ${message(reason)}`);
      setRevision((value) => value + 1);
    } finally {
      setBusy(null);
    }
  };

  const dismiss = async (id: string) => {
    setBusy('dismiss');
    try {
      await endpoints.imports.dismiss(id);
      if (page && status === 'pending' && page.items.length === 1 && offset > 0) {
        setOffset(Math.max(0, offset - limit));
      } else {
        setRevision((value) => value + 1);
      }
    } catch (reason) {
      setUncertainImports((previous) => ({
        ...previous,
        [id]: `Dismissal could not be confirmed: ${message(reason)}. Sync Paperless before trying again.`,
      }));
    } finally {
      setBusy(null);
    }
  };

  return <div className="imports-page">
    <PageHeader title="Imports & Paperless tasks" desc="Failed or cancelled Paperless tasks, including imports and items already cleared." actions={<Button disabled={busy !== null} onClick={() => void sync()}>{busy === 'sync' ? 'Syncing…' : 'Sync Paperless'}</Button>} />
    {error ? <div className="import-error" role="alert">{error}</div> : null}
    {syncError ? <div className="import-error" role="alert">{syncError}</div> : null}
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
      {page?.last_synced_at ? <span className="imports-muted">Last synced {importDate(page.last_synced_at)}</span> : null}
    </div>
    {loading ? <p role="status">Loading imports…</p> : page ? <>
      <div className="imports-table-wrap"><table className="imports-table">
        <thead><tr><th>File or task</th><th>What happened</th><th>Matched document</th><th>Source</th><th>Last attempt</th><th>Status</th></tr></thead>
        <tbody>{page.items.length ? page.items.map((item) => {
          const task = sortedImportTasks(item)[0];
          const canOpenDocument = item.document_state === 'live' && item.duplicate_of !== null && item.duplicate_of > 0;
          return <tr key={item.id}>
            <td data-label="File or task">
              <Link className="imports-link" to={`/imports/${encodeURIComponent(item.id)}`} state={uncertainImports[item.id] ? { requiresRefresh: true } : undefined}>{importFilename(task)}</Link>
              {task?.task_type && task.task_type !== 'consume_file' && importFilename(task) !== taskType(task) ? <div className="imports-muted">{taskType(task)}</div> : null}
              {canOpenDocument || !item.paperless_acknowledged ? <div className="import-actions">
                {canOpenDocument ? <Link className="btn sm" to={`/document-views/${item.duplicate_of}`}>Open document</Link> : null}
                {!item.paperless_acknowledged ? <Button size="sm" disabled={busy !== null || !page.available || !item.available || Boolean(item.unavailable_task_count) || Boolean(uncertainImports[item.id])} onClick={() => void dismiss(item.id)}>Dismiss</Button> : null}
              </div> : null}
              {uncertainImports[item.id] ? <p className="import-error" role="alert">{uncertainImports[item.id]}</p> : null}
            </td>
            <td data-label="What happened"><Badge tone={item.document_state === 'trash' || item.kind === 'failure' ? 'danger' : 'warning'}>{importOutcome(item)}</Badge></td>
            <td data-label="Matched document">{item.duplicate_of ? <>{item.document_title || 'Document'} <span className="imports-muted">#{item.duplicate_of}</span></> : 'None'}</td>
            <td data-label="Source">{importSource(task)}</td><td data-label="Last attempt">{importDate(task?.date_created)}{item.task_count > 1 ? <div className="imports-muted">{item.task_count} attempts</div> : null}</td>
            <td data-label="Status">{importStatus(item)}</td>
          </tr>;
        }) : <tr><td colSpan={6}>No tasks match. Clear the filters or sync Paperless.</td></tr>}</tbody>
      </table></div>
      <div className="imports-toolbar"><span>{page.total} {page.total === 1 ? 'item' : 'items'}</span>
        <Button disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - limit))}>Previous</Button>
        <Button disabled={offset + limit >= page.total} onClick={() => setOffset(offset + limit)}>Next</Button>
      </div>
    </> : !error ? <p role="status">Loading imports…</p> : null}
  </div>;
}

export default function PaperlessImports() {
  const { importId } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const requiresRefresh = location.state?.requiresRefresh === true;
  return importId ? <div className="imports-page"><Link to="/imports">Back to imports</Link><PaperlessImportDetail id={importId} requiresRefresh={requiresRefresh} onChanged={() => {
    if (requiresRefresh) navigate(location.pathname, { replace: true, state: null });
  }} /></div> : <ImportHistory />;
}
