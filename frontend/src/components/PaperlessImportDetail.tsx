import { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { ApiError, endpoints } from '../lib/api';
import { importOperations, isDismissed, useImportOperations } from '../lib/importOperations';
import { importDate, importFilename, importOutcome, importSource, importStatus, sortedImportTasks, taskType, trashEligibility, type PaperlessImport } from '../lib/paperlessImports';
import { Badge, Button } from './ui';
import '../styles/paperless-imports.css';

function message(error: unknown) {
  return error instanceof Error ? error.message : 'Please try again.';
}

function restoreWasConfirmed(error: unknown): boolean {
  if (!(error instanceof ApiError) || !error.details || typeof error.details !== 'object') return false;
  const response = error.details as { error?: { details?: { restore_confirmed?: unknown } }; detail?: { details?: { restore_confirmed?: unknown } } };
  return response.error?.details?.restore_confirmed === true || response.detail?.details?.restore_confirmed === true;
}

export default function PaperlessImportDetail({ id, onChanged, onDismiss, onBusyChange, externallyBusy = false }: {
  id: string;
  onChanged?: () => void;
  onDismiss?: () => void;
  onBusyChange?: (busy: boolean) => void;
  externallyBusy?: boolean;
}) {
  const [item, setItem] = useState<PaperlessImport | null>(null);
  const [loadError, setLoadError] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const imports = useImportOperations();
  const operation = imports.items[id];

  useEffect(() => {
    setItem(null);
    setError('');
  }, [id]);

  useEffect(() => {
    let active = true;
    setLoadError('');
    void endpoints.imports.detail(id).then((result) => {
      if (active) setItem(result);
    }).catch((reason: unknown) => {
      if (active) setLoadError(`Could not load import: ${message(reason)}`);
    });
    return () => { active = false; };
  }, [id, revision, imports.revision]);

  const restore = useCallback(async () => {
    setBusy(true);
    onBusyChange?.(true);
    setError('');
    try {
      await endpoints.imports.restore(id);
      onChanged?.();
      setRevision((value) => value + 1);
    } catch (reason) {
      importOperations.fail(id, restoreWasConfirmed(reason)
        ? `The document was restored, but acknowledgment could not be confirmed: ${message(reason)}. Refresh status before trying again.`
        : `Restore could not be confirmed: ${message(reason)}. Refresh status before trying again.`);
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  }, [id, onBusyChange, onChanged]);

  const refresh = async () => {
    setBusy(true);
    onBusyChange?.(true);
    setError('');
    try {
      await importOperations.sync();
      setRevision((value) => value + 1);
      onChanged?.();
    } catch (reason) {
      setError(`Paperless could not be refreshed: ${message(reason)}`);
    } finally {
      setBusy(false);
      onBusyChange?.(false);
    }
  };

  if (!item || item.id !== id) return <div className="import-detail">{loadError ? <div role="alert">{loadError} <Button onClick={() => setRevision((value) => value + 1)}>Retry</Button></div> : <p role="status">Loading import details…</p>}</div>;
  const tasks = sortedImportTasks(item);
  const latest = tasks[0];
  const open = !item.paperless_acknowledged && !isDismissed(operation);
  const failed = operation?.state === 'failed';
  const blocked = busy || externallyBusy || failed || operation?.state === 'saving';
  const dismiss = () => {
    onDismiss?.();
    void importOperations.dismiss(id, importFilename(latest));
  };
  const remoteBlocked = blocked || !item.available;
  const taskActionBlocked = remoteBlocked || Boolean(item.unavailable_task_count);
  const eligible = trashEligibility(item);
  const isFile = latest?.task_type === 'consume_file' || Boolean(latest?.input_data?.filename);

  return <article className="import-detail">
    <div><Badge tone={item.document_state === 'trash' || item.kind === 'failure' ? 'danger' : 'warning'}>{importOutcome(item)}</Badge></div>
    <h2>{importFilename(latest)}</h2>
    <p><Badge tone={open ? 'info' : 'success'}>{operation?.state === 'saving' ? 'Dismissing…' : operation?.state === 'saved' ? 'Cleared in Paperless' : importStatus(item)}</Badge></p>
    <p className="imports-muted">Paperless last checked {importDate(item.last_synced_at)}.</p>
    {!item.available ? <div className="import-warning" role="status">Paperless is unavailable. Showing the last synced details from {importDate(item.last_synced_at)}. Restore and dismiss are unavailable until a successful sync.</div> : null}
    {item.available && item.unavailable_task_count ? <div className="import-warning" role="status">Paperless no longer returned {item.unavailable_task_count === 1 ? 'one task' : `${item.unavailable_task_count} tasks`} in this item. Its last known status is shown; the task may have been removed or become inaccessible. Check Paperless permissions or task history{open ? ' before dismissing or restoring' : ''}.</div> : null}
    {error || loadError ? <div className="import-error" role="alert">{error || loadError}</div> : null}
    {failed ? <div className="import-error" role="alert">{operation.message}</div> : null}
    {failed ?  <div className="import-warning" role="status">Refresh status before trying this action again.</div> : null}
    {item.kind === 'duplicate' ? <div className={`import-callout ${item.document_state === 'trash' ? 'danger' : ''}`}>
      {item.document_state === 'trash' ? 'The matching document is in Paperless Trash. Restore it if you want it back.'
        : item.document_state === 'missing' || item.document_state === 'unknown' ? 'The matching document could not be located. It may have been deleted, or this Paperless account may not have permission to see it.'
            : 'Paperless already has this file. The incoming copy was not added.'}
      {item.document_state === 'trash' ? <p>{eligible ? `Eligible for automatic removal after ${importDate(eligible)}, based on Paperless's ${item.trash_delay}-day retention setting.` : 'Automatic removal timing is unavailable.'} Paperless can also empty Trash earlier.</p> : null}
    </div> : null}
    {item.paperless_acknowledged ? <p className="imports-muted">Paperless last reported this notice was cleared. Opening the document from a Paperless task can also clear its notice.</p> : null}
    <div className="import-actions">
      {item.document_state === 'live' && item.duplicate_of ? <Link className="btn primary" to={`/document-views/${item.duplicate_of}`}>Open document</Link> : null}
      {item.document_state === 'trash' && item.duplicate_of ? <Button variant="primary" disabled={open ? taskActionBlocked : remoteBlocked} onClick={() => void restore()}>Restore document</Button> : null}
      {item.document_state === 'trash' && item.trash_url ? <a className="btn" href={item.trash_url} target="_blank" rel="noopener noreferrer">View in Paperless Trash</a> : null}
      {open ? <Button disabled={taskActionBlocked} onClick={dismiss}>Dismiss</Button> : null}
      <Button disabled={busy || externallyBusy} onClick={() => void refresh()}>Refresh status</Button>
    </div>
    <div className="import-panels">
      <section className="import-panel"><h3>{isFile ? 'Incoming file' : 'Paperless task'}</h3><dl>
        <dt>Name</dt><dd>{importFilename(latest)}</dd><dt>Task type</dt><dd>{taskType(latest)}</dd><dt>Source</dt><dd>{importSource(latest)}</dd><dt>Attempts</dt><dd>{item.task_count}</dd>
      </dl></section>
      {item.duplicate_of ? <section className="import-panel"><h3>Matched document</h3><dl>
        <dt>Title</dt><dd>{item.document_title || 'Unavailable'}</dd><dt>ID</dt><dd>#{item.duplicate_of}</dd>
        <dt>State</dt><dd>{({ trash: 'In Trash', live: 'In your library', missing: 'Not found', unknown: 'Unknown' })[item.document_state]}</dd>
        {item.document_state === 'trash' && item.deleted_at ? <><dt>Deleted</dt><dd>{importDate(item.deleted_at)}</dd></> : null}
      </dl></section> : null}
    </div>
    <section><h3>What Paperless reported</h3>
      {tasks.map((task) => {
        const result = task.result_data ?? {};
        const errorMessage = typeof result.error_message === 'string' ? result.error_message : typeof result.reason === 'string' ? result.reason : null;
        const inTrash = result.duplicate_in_trash;
        return <div className="import-panel" key={task.id}>
          <strong>{importFilename(task)}</strong>
          {item.kind === 'duplicate' ? <p>Duplicate of document #{item.duplicate_of}.{inTrash === true ? ' The matching document was in Trash when this file arrived.' : inTrash === false ? ' The matching document was not in Trash when this file arrived.' : ''}</p>
            : <p>{errorMessage || (item.kind === 'revoked' ? 'The task was cancelled.' : 'No error message was recorded.')}</p>}
          <dl><dt>Task type</dt><dd>{taskType(task)}</dd><dt>Task ID</dt><dd>{task.task_id || String(task.id)}</dd><dt>Received</dt><dd>{importDate(task.date_created)}</dd><dt>Finished</dt><dd>{importDate(task.date_done)}</dd><dt>Source</dt><dd>{importSource(task)}</dd>{task.task_type === 'consume_file' || task.input_data?.filename ? <><dt>File type</dt><dd>{typeof task.input_data?.mime_type === 'string' ? task.input_data.mime_type : 'Unknown'}</dd></> : null}<dt>Cleared in Paperless</dt><dd>{task.acknowledged ? 'Yes' : 'No'}</dd></dl>
          <details><summary>Full task record</summary><pre>{JSON.stringify(task, null, 2)}</pre></details>
        </div>;
      })}
    </section>
    {item.history.length ? <section><h3>OWL history</h3><ul className="import-attempts">{item.history.map((entry, index) => <li key={`${entry.at}-${index}`}>{entry.action.replaceAll('_', ' ')} · {importDate(entry.at)}</li>)}</ul></section> : null}
  </article>;
}
