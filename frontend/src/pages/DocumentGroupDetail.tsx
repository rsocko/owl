import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { Button } from '../components/ui';
import { ApiError, endpoints } from '../lib/api';
import type { GroupDetail } from '../lib/documentGroups';
import { matchingAlgorithms } from '../lib/documentSources';
import { useDocumentRangeSelection } from '../hooks/useDocumentRangeSelection';
import '../styles/document-groups.css';

type SearchDocument = { id: number; title: string; created?: string; correspondent?: number | null };
type SearchResult = { results: SearchDocument[]; count: number };
type PendingEdit = { taskId?: string; uncertain?: boolean; adding?: boolean };
const errorText = (value: unknown) => value instanceof Error ? value.message : 'The request failed.';

export default function DocumentGroupDetail() {
  const { tagId } = useParams();
  const id = Number(tagId);
  const storageKey = `owl:group-edit:${id}`;
  const [detail, setDetail] = useState<GroupDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [showChildren, setShowChildren] = useState(true);
  const [documentFilter, setDocumentFilter] = useState('');
  const [closing, setClosing] = useState(false);
  const [selectedSubgroups, setSelectedSubgroups] = useState<number[]>([]);
  const [busy, setBusy] = useState(false);
  const [matching, setMatching] = useState<{ matching_algorithm: number; writes_enabled: boolean } | null>(null);
  const [confirmMatching, setConfirmMatching] = useState(false);
  const [search, setSearch] = useState('');
  const [results, setResults] = useState<SearchDocument[] | null>(null);
  const [searchCount, setSearchCount] = useState(0);
  const [selectedDocuments, setSelectedDocuments] = useState<SearchDocument[]>([]);
  const selectRange = useDocumentRangeSelection<number>();
  const [allowClosed, setAllowClosed] = useState(false);
  const [pending, setPending] = useState<PendingEdit | null>(() => {
    try { return JSON.parse(sessionStorage.getItem(storageKey) ?? 'null') as PendingEdit | null; }
    catch { return { uncertain: true }; }
  });
  const [taskRevision, setTaskRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setError(null);
    if (!Number.isInteger(id) || id <= 0) { setError('Invalid group identifier.'); return undefined; }
    void endpoints.documentGroups.detail(id).then((value) => { if (active) setDetail(value); })
      .catch((reason: unknown) => { if (active) setError(errorText(reason)); });
    return () => { active = false; };
  }, [id, revision]);

  useEffect(() => {
    if (!pending?.taskId) return undefined;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const taskId = pending.taskId;
    const check = async () => {
      try {
        const result = await endpoints.documentViews.bulkEditTask(taskId);
        if (!active) return;
        if (result.status === 'pending') timer = setTimeout(() => void check(), 2000);
        else if (result.status === 'success') {
          sessionStorage.removeItem(storageKey);
          setPending(null);
          if (pending.adding) setSelectedDocuments([]);
          setNotice('Paperless completed the tag change.');
          setRevision((value) => value + 1);
        } else {
          const uncertain = { uncertain: true, adding: pending.adding };
          sessionStorage.setItem(storageKey, JSON.stringify(uncertain));
          setPending(uncertain);
          setError('Paperless reported a failed or revoked edit. Check the document before retrying.');
        }
      } catch (reason) { if (active) setError(`Could not check the Paperless task: ${errorText(reason)}`); }
    };
    void check();
    return () => { active = false; clearTimeout(timer); };
  }, [pending?.taskId, pending?.adding, storageKey, taskRevision]);

  async function changeStatus(status: 'open' | 'closed') {
    if (!detail) return;
    setBusy(true); setError(null); setNotice(null);
    try {
      await endpoints.documentGroups.status(id, status, detail.revision,
        status === 'closed' ? detail.subgroups.filter((item) => selectedSubgroups.includes(item.tag_id))
          .map((item) => ({ tag_id: item.tag_id, revision: item.revision })) : []);
      setClosing(false); setSelectedSubgroups([]); setMatching(null);
      setNotice(status === 'closed' ? 'Group closed. Paperless tags and documents were not changed.' : 'Group reopened. Subgroups and matching settings were not changed.');
      setRevision((value) => value + 1);
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }

  async function searchDocuments() {
    if (!search.trim()) return;
    setBusy(true); setError(null);
    try {
      const query = new URLSearchParams({ search: search.trim(), page: '1', page_size: '25' });
      const result = await endpoints.documentViews.browseDocuments(query.toString()) as SearchResult;
      setResults(result.results); setSearchCount(result.count);
    } catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }

  async function editDocuments(documentIds: number[], remove: boolean) {
    if (!documentIds.length || !detail || pending || busy || (!remove && detail.status === 'closed' && !allowClosed)) return;
    setBusy(true); setError(null); setNotice(null);
    const uncertain = { uncertain: true, adding: !remove };
    sessionStorage.setItem(storageKey, JSON.stringify(uncertain));
    setPending(uncertain);
    try {
      const result = await endpoints.documentViews.bulkEdit({
        document_ids: documentIds, method: remove ? 'remove_tag' : 'add_tag', value: id,
      });
      if ('task_id' in result) {
        const next = { taskId: result.task_id, adding: !remove };
        sessionStorage.setItem(storageKey, JSON.stringify(next)); setPending(next);
      } else {
        sessionStorage.removeItem(storageKey); setPending(null);
        if (!remove) setSelectedDocuments([]);
        setNotice('Paperless completed the tag change.'); setRevision((value) => value + 1);
      }
    } catch (reason) {
      if (reason instanceof ApiError && reason.status < 500) {
        sessionStorage.removeItem(storageKey);
        setPending(null);
        setError(`Paperless rejected the change: ${errorText(reason)}`);
      } else {
        setError(`${errorText(reason)} The change may have been submitted. Check Paperless before retrying.`);
      }
    } finally { setBusy(false); }
  }

  async function loadMatching() {
    setBusy(true); setError(null);
    try { setMatching(await endpoints.documentGroups.matching(id)); }
    catch (reason) { setError(errorText(reason)); }
    finally { setBusy(false); }
  }

  async function disableMatching() {
    if (!matching) return;
    setBusy(true); setError(null);
    try {
      await endpoints.documentGroups.disableMatching(id, matching.matching_algorithm);
      setConfirmMatching(false);
      setMatching({ ...matching, matching_algorithm: 0 });
      setNotice('Tag matching disabled. Paperless workflows may still apply this tag.');
    } catch (reason) { setError(errorText(reason)); setMatching(null); setConfirmMatching(false); }
    finally { setBusy(false); }
  }

  const documents = detail?.documents?.filter((item) =>
    (showChildren || item.direct) &&
    `${item.title ?? ''} ${item.correspondent_name ?? ''}`.toLocaleLowerCase().includes(documentFilter.trim().toLocaleLowerCase()),
  ) ?? [];
  return <main className="document-groups-page">
    <Link to="/document-groups">Back to document groups</Link>
    {error ? <p role="alert">{error} <Button size="sm" onClick={() => setRevision((value) => value + 1)}>Refresh group</Button></p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {!detail && !error ? <p>Loading group…</p> : null}
    {detail ? <>
      <div className="document-groups-heading"><div><h1>{detail.name ?? `Unavailable tag #${id}`}</h1><p>{detail.tag_available ? detail.path.join(' › ') : 'Paperless tag unavailable'} · {detail.status}</p></div>
        {detail.tag_available ? detail.status === 'open'
          ? <Button disabled={busy} onClick={() => setClosing(true)}>Close group</Button>
          : <Button disabled={busy} onClick={() => void changeStatus('open')}>Reopen group</Button> : null}</div>
      {closing ? <section className="document-groups-panel"><h2>Close this group?</h2>
        <p>It will be hidden from default group lists and suggestions. Documents, Paperless tags, direct relationships, and any project remain unchanged.</p>
        {detail.subgroups.filter((group) => group.status === 'open').map((group) => <label className="document-groups-check" key={group.tag_id}>
          <input type="checkbox" checked={selectedSubgroups.includes(group.tag_id)} onChange={(event) => setSelectedSubgroups((current) => event.target.checked ? [...current, group.tag_id] : current.filter((value) => value !== group.tag_id))} /> Also close {group.path.join(' › ')}
        </label>)}
        <p>Paperless matching or workflows may still apply the tag. Matching can be reviewed separately after closing.</p>
        <div className="document-groups-controls"><Button variant="primary" disabled={busy} onClick={() => void changeStatus('closed')}>Close selected groups</Button><Button disabled={busy} onClick={() => setClosing(false)}>Cancel</Button></div>
      </section> : null}
      {detail.status === 'closed' && detail.tag_available ? <section className="document-groups-panel"><h2>Closed group</h2><p>Hidden from default group lists. Existing documents remain available; external Paperless changes can still update membership.</p>
        {!matching ? <Button disabled={busy} onClick={() => void loadMatching()}>Review Paperless matching</Button> : <>
          <p>Matching: {matchingAlgorithms[matching.matching_algorithm] ?? 'Unknown'} · Workflows or other tools may still apply this tag.</p>
          {matching.matching_algorithm !== 0 && matching.writes_enabled && !confirmMatching ? <Button onClick={() => setConfirmMatching(true)}>Disable matching…</Button> : null}
          {confirmMatching ? <div><p>Disable this tag’s matching? Existing assignments stay unchanged.</p><Button variant="primary" disabled={busy} onClick={() => void disableMatching()}>Confirm disable matching</Button>{' '}<Button onClick={() => setConfirmMatching(false)}>Cancel</Button></div> : null}
          {!matching.writes_enabled ? <p>Paperless writes are disabled.</p> : null}
        </>}
      </section> : null}
      <section className="document-groups-panel"><div className="document-groups-heading"><div><h2>Documents</h2><p>{detail.documents === null ? 'Paperless tag unavailable; membership cannot be determined.' : `${documents.length} shown · ${detail.documents.length} total`}</p></div>
        <label className="document-groups-check"><input type="checkbox" checked={showChildren} onChange={(event) => setShowChildren(event.target.checked)} /> Include child-tag documents</label></div>
        {detail.documents ? <><label htmlFor="group-document-filter">Filter by document or correspondent</label><input id="group-document-filter" type="search" value={documentFilter} onChange={(event) => setDocumentFilter(event.target.value)} /></> : null}
        {detail.documents && documents.length ? <div className="document-groups-table"><table><thead><tr><th>Document</th><th>Correspondent</th><th>Date</th><th>Membership</th><th /></tr></thead><tbody>
          {documents.map((document) => <tr key={document.id}><td><Link to={`/document-views/${document.id}`}>{document.title || `Document #${document.id}`}</Link></td>
            <td>{document.correspondent_name ?? (document.correspondent_id ? `#${document.correspondent_id}` : 'None')}</td><td>{document.created || 'Unknown'}</td>
            <td>{document.direct ? 'Direct' : document.matching_paths.map((path) => path.join(' › ')).join(', ')}</td>
            <td>{document.direct && detail.writes_enabled ? <Button size="sm" disabled={busy || !!pending} onClick={() => void editDocuments([document.id], true)}>Remove direct tag</Button> : null}</td></tr>)}
        </tbody></table></div> : detail.documents ? <p>No documents in this view.</p> : null}
        <p>Removing the direct tag does not remove child tags. No pairwise document relationships are changed.</p>
      </section>
      {pending ? <section className="document-groups-panel" role="status"><h2>Paperless edit {pending.taskId ? 'in progress' : 'unconfirmed'}</h2><p>{pending.taskId ? `Task ${pending.taskId} is being checked.` : 'Check the document and Paperless tasks before trying again.'}</p>
        {pending.taskId ? <Button onClick={() => setTaskRevision((value) => value + 1)}>Retry task check</Button> : <Button onClick={() => { sessionStorage.removeItem(storageKey); setPending(null); setRevision((value) => value + 1); }}>I checked Paperless</Button>}</section> : null}
      {detail.tag_available && detail.writes_enabled ? <section className="document-groups-panel"><h2>Add documents</h2>
        {detail.status === 'closed' ? <label className="document-groups-check"><input type="checkbox" checked={allowClosed} onChange={(event) => setAllowClosed(event.target.checked)} /> I understand this group is closed; keep it closed and add the document.</label> : null}
        <label htmlFor="group-document-search">Search Paperless documents</label><div className="document-groups-controls"><input id="group-document-search" value={search} onChange={(event) => setSearch(event.target.value)} /><Button disabled={busy || !search.trim()} onClick={() => void searchDocuments()}>Search</Button></div>
        {results ? <><p>{searchCount} results; showing up to 25. Refine the search to find other documents.</p><ul className="document-groups-list">{results.map((document) => <li key={document.id}>
          <label className="document-groups-check"><input type="checkbox" checked={selectedDocuments.some((item) => item.id === document.id)}
            disabled={busy || !!pending || (selectedDocuments.length >= 100 && !selectedDocuments.some((item) => item.id === document.id))}
            onChange={(event) => {
              const selectedIds = new Set(selectedDocuments.map((item) => item.id));
              const next = selectRange(document.id, event.target.checked, event.nativeEvent as MouseEvent,
                results.map((item) => item.id), selectedIds);
              if (next.size > 100) {
                setError('Select no more than 100 documents. Narrow the range and try again.');
                return;
              }
              const kept = selectedDocuments.filter((item) => next.has(item.id));
              const additions = results.filter((item) => next.has(item.id) && !selectedIds.has(item.id));
              setError(null);
              setSelectedDocuments([...kept, ...additions]);
            }} />
            {document.title || `Document #${document.id}`} · {document.created || 'Unknown date'}</label></li>)}</ul></> : null}
        {selectedDocuments.length ? <><p>{selectedDocuments.length} selected across searches (maximum 100).</p><ul className="document-groups-list">{selectedDocuments.map((document) => <li key={document.id}>
          <span>{document.title || `Document #${document.id}`} <Button size="sm" disabled={busy || !!pending} onClick={() => setSelectedDocuments((current) => current.filter((item) => item.id !== document.id))}>Remove from selection</Button></span>
        </li>)}</ul></> : null}
        <Button variant="primary" disabled={busy || !!pending || !selectedDocuments.length || (detail.status === 'closed' && !allowClosed)} onClick={() => void editDocuments(selectedDocuments.map((document) => document.id), false)}>Add selected to group</Button>
      </section> : null}
      {detail.subgroups.length ? <section className="document-groups-panel"><h2>Recognized subgroups</h2><ul className="document-groups-list">{detail.subgroups.map((group) => <li key={group.tag_id}><Link to={`/document-groups/${group.tag_id}`}>{group.name}</Link><span>{group.status}</span></li>)}</ul></section> : null}
    </> : null}
  </main>;
}
