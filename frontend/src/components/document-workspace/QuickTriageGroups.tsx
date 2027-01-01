import { useCallback, useEffect, useRef, useState } from 'react';
import { ApiError, endpoints } from '../../lib/api';
import type { DocumentGroup, GroupCatalog } from '../../lib/documentGroups';
import type { IntakeCore } from './documentDetailsModel';

type PendingGroup = { tagId: number; name: string; taskId?: string };
const errorText = (reason: unknown) => reason instanceof Error ? reason.message : 'The request failed.';

export default function QuickTriageGroups({ documentId, correspondentId, tagIds, writesEnabled, disabled, onAdded, onPendingChange }: {
  documentId: number; tagIds: number[]; writesEnabled: boolean; disabled: boolean;
  correspondentId?: number | null;
  onAdded: (documentId: number, tagId: number, name: string) => void;
  onPendingChange: (pending: boolean) => void;
}) {
  const storageKey = `owl:quick-triage-group:${documentId}`;
  const [catalog, setCatalog] = useState<GroupCatalog | null>(null);
  const [loadVersion, setLoadVersion] = useState(0);
  const [suggestions, setSuggestions] = useState<DocumentGroup[]>([]);
  const [suggestionState, setSuggestionState] = useState<'loading' | 'ready' | 'unavailable'>('ready');
  const [search, setSearch] = useState('');
  const [newName, setNewName] = useState('');
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [creationUncertain, setCreationUncertain] = useState(() => {
    try { return sessionStorage.getItem('owl:group-creation-unconfirmed') === 'true'; }
    catch { return true; }
  });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [pollVersion, setPollVersion] = useState(0);
  const [pending, setPending] = useState<PendingGroup | null>(() => {
    try {
      const saved = sessionStorage.getItem(storageKey);
      if (!saved) return null;
      const parsed: unknown = JSON.parse(saved);
      if (typeof parsed === 'object' && parsed !== null && 'tagId' in parsed
        && typeof parsed.tagId === 'number' && parsed.tagId > 0
        && 'name' in parsed && typeof parsed.name === 'string'
        && (!('taskId' in parsed) || typeof parsed.taskId === 'string')) return parsed as PendingGroup;
    } catch { /* Treat inaccessible or invalid storage as an unconfirmed operation. */ }
    return { tagId: 0, name: 'Unknown group' };
  });
  const onAddedRef = useRef(onAdded);
  onAddedRef.current = onAdded;
  useEffect(() => onPendingChange(Boolean(pending)), [onPendingChange, pending]);

  useEffect(() => {
    let active = true;
    setError(''); setLoading(true);
    void endpoints.documentGroups.list().then((result) => {
      if (active) setCatalog(result);
    }).catch((reason: unknown) => {
      if (active) setError(`Groups unavailable: ${errorText(reason)}`);
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [loadVersion]);

  useEffect(() => {
    let active = true;
    setSuggestions([]);
    if (!correspondentId) {
      setSuggestionState('ready');
      return () => { active = false; };
    }
    setSuggestionState('loading');
    void endpoints.documentGroups.list(correspondentId, documentId).then((result) => {
      if (active) {
        setSuggestions(result.groups);
        setSuggestionState('ready');
      }
    }).catch(() => {
      if (active) setSuggestionState('unavailable');
    });
    return () => { active = false; };
  }, [correspondentId, documentId, loadVersion]);

  const finish = useCallback((entry: PendingGroup) => {
    try { sessionStorage.removeItem(storageKey); }
    catch {
      setError('The group was added, but the pending operation could not be cleared. Check browser storage.');
      return;
    }
    setPending(null);
    setNotice(`Added to ${entry.name}.`);
    onAddedRef.current(documentId, entry.tagId, entry.name);
  }, [documentId, storageKey]);

  useEffect(() => {
    if (!pending?.taskId) return undefined;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const entry = pending;
    const taskId = pending.taskId;
    const check = async () => {
      try {
        const result = await endpoints.documentViews.bulkEditTask(taskId);
        if (!active) return;
        if (result.status === 'pending') timer = setTimeout(() => void check(), 2000);
        else if (result.status === 'success') finish(entry);
        else {
          const uncertain = { tagId: entry.tagId, name: entry.name };
          try { sessionStorage.setItem(storageKey, JSON.stringify(uncertain)); }
          catch { setError('Could not save the pending group state. Check Paperless before retrying.'); return; }
          setPending(uncertain);
          setError('Paperless did not confirm the change. Check the document before retrying.');
        }
      } catch (reason) {
        if (active) setError(`Could not check the Paperless task: ${errorText(reason)}`);
      }
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [pending, pollVersion, storageKey, finish]);

  const add = async (group: DocumentGroup) => {
    if (busy || disabled || pending || !writesEnabled || group.status !== 'open' || !group.tag_available) return;
    const entry = { tagId: group.tag_id, name: group.name ?? `Group #${group.tag_id}` };
    try { sessionStorage.setItem(storageKey, JSON.stringify(entry)); }
    catch { setError('Cannot safely track this change in browser storage. Nothing was submitted.'); return; }
    setPending(entry); setBusy(true); setError(''); setNotice('');
    try {
      const result = await endpoints.documentViews.bulkEdit({
        document_ids: [documentId], method: 'add_tag', value: group.tag_id,
      });
      if ('task_id' in result) {
        const next = { ...entry, taskId: result.task_id };
        sessionStorage.setItem(storageKey, JSON.stringify(next));
        setPending(next);
      } else finish(entry);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status < 500 && reason.status !== 408) {
        sessionStorage.removeItem(storageKey);
        setPending(null);
        setError(`Paperless rejected the change: ${errorText(reason)}`);
      } else {
        setError(`${errorText(reason)} The change may have been submitted. Check Paperless before retrying.`);
      }
    } finally { setBusy(false); }
  };

  const verify = async () => {
    if (!pending || !pending.tagId) return;
    setBusy(true); setError('');
    try {
      const core = await endpoints.intake.documentCore(documentId) as IntakeCore;
      if (core.document.tags?.includes(pending.tagId)) finish(pending);
      else setError('The tag is not present yet. Check Paperless tasks before allowing another attempt.');
    } catch (reason) { setError(`Could not check the document: ${errorText(reason)}`); }
    finally { setBusy(false); }
  };

  const create = async () => {
    const name = newName.trim();
    if (!name || !catalog || busy || disabled || creating || creationUncertain || !writesEnabled) return;
    try { sessionStorage.setItem('owl:group-creation-unconfirmed', 'true'); }
    catch { setError('Cannot safely track group creation in browser storage. Nothing was submitted.'); return; }
    setCreating(true); setError(''); setNotice('');
    try {
      const group = await endpoints.documentGroups.create(name, catalog.root_tag_id);
      sessionStorage.removeItem('owl:group-creation-unconfirmed');
      setCatalog((current) => current && { ...current, groups: [...current.groups, group] });
      setNewName('');
      setNotice(`Created ${group.name ?? 'the group'}. Choose it below to add this document.`);
    } catch (reason) {
      if (!(reason instanceof ApiError) || reason.status >= 500 || reason.status === 408) {
        setCreationUncertain(true);
        setError(`${errorText(reason)} Check the group list and Paperless before creating it again.`);
      } else {
        sessionStorage.removeItem('owl:group-creation-unconfirmed');
        setError(errorText(reason));
      }
    } finally { setCreating(false); }
  };

  const groups = (catalog?.groups ?? [])
    .filter((group) => group.status === 'open' && group.tag_available
      && group.path.join(' ').toLocaleLowerCase().includes(search.trim().toLocaleLowerCase()))
    .sort((a, b) => (b.updated_at ?? '').localeCompare(a.updated_at ?? '') || (a.name ?? '').localeCompare(b.name ?? ''));
  const suggestedGroups = suggestions.filter((group) => group.status === 'open' && group.tag_available
    && !tagIds.includes(group.tag_id) && catalog?.groups.some((item) =>
      item.tag_id === group.tag_id && item.status === 'open' && item.tag_available));
  return <section className="quick-triage-suggestion" aria-label="Groups and projects">
    <h4>Group or project</h4>
    <p>Groups use Paperless tags. Adding a group does not file the document.</p>
    {error ? <p role="alert">{error}</p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {!catalog && loading ? <p role="status">Loading groups…</p> : null}
    {!catalog && !loading ? <button type="button" className="btn ghost" onClick={() => setLoadVersion((value) => value + 1)}>Retry loading groups</button> : null}
    {pending ? <div role="status">
      <p>{pending.taskId ? `Adding to ${pending.name} in Paperless…` : `The change for ${pending.name} is unconfirmed.`}</p>
      {pending.taskId
        ? <button type="button" className="btn ghost" onClick={() => setPollVersion((value) => value + 1)}>Check task again</button>
        : <><button type="button" className="btn ghost" disabled={busy || !pending.tagId} onClick={() => void verify()}>Check document</button>
          <button type="button" className="btn ghost" disabled={busy} onClick={() => {
            if (!window.confirm('Only clear this after checking Paperless tasks. The previous change may still complete. Clear it?')) return;
            try { sessionStorage.removeItem(storageKey); setPending(null); setError(''); }
            catch { setError('Could not clear the pending operation from browser storage.'); }
          }}>Clear after checking Paperless</button></>}
    </div> : null}
    {catalog ? <>
      {suggestionState === 'loading' ? <p role="status">Looking for related groups…</p> : null}
      {suggestionState === 'unavailable' ? <p role="status">Related group suggestions are unavailable. You can still choose a group below. <button type="button" className="btn ghost" onClick={() => setLoadVersion((value) => value + 1)}>Retry suggestions</button></p> : null}
      {suggestedGroups.length ? <div>
        <strong>Possible groups</strong>
        <p>Other documents from this correspondent are in these groups. Review before adding.</p>
        <ul className="quick-triage-groups">{suggestedGroups.map((group) => <li key={group.tag_id}>
          <span>{group.path.join(' › ')} · {group.local_count} related {group.local_count === 1 ? 'document' : 'documents'}</span>
          <button type="button" className="btn" disabled={!writesEnabled || disabled || busy || Boolean(pending)} onClick={() => void add(group)}>Add suggested group</button>
        </li>)}</ul>
      </div> : null}
      <label>Find an open group <input value={search} onChange={(event) => setSearch(event.target.value)} /></label>
      {groups.length ? <ul className="quick-triage-groups">{groups.map((group) => <li key={group.tag_id}>
        <span>{group.path.join(' › ')}</span>
        {tagIds.includes(group.tag_id) ? <span>Added</span> : <button type="button" className="btn" disabled={!writesEnabled || disabled || busy || Boolean(pending)} onClick={() => void add(group)}>Add</button>}
      </li>)}</ul> : <p>No open groups match.</p>}
      <details><summary>New group</summary>
        {creationUncertain ? <div role="alert"><p>Creation may have reached Paperless. Check its tags and register an existing tag if needed before retrying.</p>
          <button type="button" className="btn ghost" onClick={() => {
            try { sessionStorage.removeItem('owl:group-creation-unconfirmed'); setCreationUncertain(false); setLoadVersion((value) => value + 1); }
            catch { setError('Could not clear the group creation state from browser storage.'); }
          }}>I checked Paperless tags</button></div> : null}
        <label>Group name <input maxLength={128} value={newName} onChange={(event) => setNewName(event.target.value)} /></label>
        <button type="button" className="btn" disabled={!writesEnabled || disabled || busy || creating || creationUncertain || !newName.trim()} onClick={() => void create()}>Create group</button>
      </details>
      {!writesEnabled ? <p>Paperless writes are disabled.</p> : null}
    </> : null}
  </section>;
}
