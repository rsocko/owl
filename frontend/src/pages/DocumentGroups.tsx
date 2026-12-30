import { useEffect, useState } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { Button } from '../components/ui';
import { ApiError, endpoints } from '../lib/api';
import type { GroupCatalog } from '../lib/documentGroups';
import { indexTags, tagTree } from '../lib/tags';
import '../styles/document-groups.css';

export default function DocumentGroups() {
  const [catalog, setCatalog] = useState<GroupCatalog | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [revision, setRevision] = useState(0);
  const [selected, setSelected] = useState('');
  const [name, setName] = useState('');
  const [parent, setParent] = useState('');
  const [root, setRoot] = useState('');
  const [showClosed, setShowClosed] = useState(false);
  const [creationUnconfirmed, setCreationUnconfirmed] = useState(
    () => sessionStorage.getItem('owl:group-creation-unconfirmed') === 'true',
  );
  const navigate = useNavigate();

  useEffect(() => {
    let active = true;
    setError(null);
    void endpoints.documentGroups.list().then((result) => {
      if (!active) return;
      setCatalog(result);
      setRoot(result.root_tag_id == null ? '' : String(result.root_tag_id));
      setParent(result.root_tag_id == null ? '' : String(result.root_tag_id));
    }).catch((reason: unknown) => { if (active) setError(reason instanceof Error ? reason.message : 'Groups unavailable.'); });
    return () => { active = false; };
  }, [revision]);

  async function run(action: () => Promise<unknown>, message: string) {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      setNotice(message);
      setRevision((value) => value + 1);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save group settings.');
    } finally { setBusy(false); }
  }
  async function createGroup() {
    if (busy || creationUnconfirmed || !name.trim()) return;
    setBusy(true); setError(null); setNotice(null);
    sessionStorage.setItem('owl:group-creation-unconfirmed', 'true');
    try {
      const created = await endpoints.documentGroups.create(name.trim(), parent ? Number(parent) : null);
      sessionStorage.removeItem('owl:group-creation-unconfirmed');
      navigate(`/document-groups/${created.tag_id}`);
    } catch (reason) {
      if (reason instanceof ApiError && reason.status < 500) {
        sessionStorage.removeItem('owl:group-creation-unconfirmed');
      } else {
        setCreationUnconfirmed(true);
      }
      setError(reason instanceof Error ? reason.message : 'Group creation could not be confirmed.');
    } finally { setBusy(false); }
  }
  const tags = catalog ? tagTree(indexTags(catalog.tags)) : [];
  const groups = catalog?.groups.filter((group) => showClosed || group.status === 'open') ?? [];
  return <main className="document-groups-page">
    <Link to="/correspondents-home">Back to correspondents</Link>
    <h1>Document groups</h1>
    <p>Bring together related documents without changing their correspondents or series. Paperless tags own membership.</p>
    {error ? <p role="alert">{error} <Button onClick={() => setRevision((value) => value + 1)}>Retry</Button></p> : null}
    {notice ? <p role="status">{notice}</p> : null}
    {!catalog && !error ? <p>Loading groups…</p> : null}
    {catalog ? <>
      <section className="document-groups-panel">
        <div className="document-groups-heading"><div><h2>Groups</h2><p>Categories are not groups unless explicitly registered.</p></div>
          <label className="document-groups-check"><input type="checkbox" checked={showClosed} onChange={(event) => setShowClosed(event.target.checked)} /> Show closed</label></div>
        {groups.length ? <ul className="document-groups-list">{groups.map((group) => <li key={group.tag_id}>
          <Link to={`/document-groups/${group.tag_id}`}>{group.name ?? `Unavailable tag #${group.tag_id}`}</Link>
          <span>{group.tag_available ? group.path.join(' › ') : 'Paperless tag unavailable'} · {group.status}</span>
        </li>)}</ul> : <p>No {showClosed ? '' : 'open '}groups yet.</p>}
      </section>
      <section className="document-groups-panel">
        <h2>Group tag organization</h2>
        <p>Choose an optional parent for organizing groups. Register each group explicitly; other tags remain categories.</p>
        <label htmlFor="groups-root">Groups parent</label>
        <div className="document-groups-controls"><select id="groups-root" value={root} onChange={(event) => setRoot(event.target.value)}>
          <option value="">No parent selected</option>{tags.map(({ tag, depth }) => <option value={tag.id} key={tag.id}>{'— '.repeat(depth)}{tag.name}</option>)}
        </select><Button disabled={busy} onClick={() => void run(() => endpoints.documentGroups.settings(root ? Number(root) : null), 'Groups parent saved.')}>Save parent</Button></div>
        {catalog.root_tag_id != null && !catalog.tags.some((tag) => tag.id === catalog.root_tag_id) ? <p role="alert">The configured parent tag is unavailable in Paperless.</p> : null}
      </section>
      <section className="document-groups-panel">
        <h2>Use an existing tag</h2>
        <p>Register any Paperless tag without moving it or changing its assignments. Child-tag documents appear in the group; children do not become groups automatically.</p>
        <label htmlFor="groups-existing">Paperless tag</label>
        <div className="document-groups-controls"><select id="groups-existing" value={selected} onChange={(event) => setSelected(event.target.value)}>
          <option value="">Choose a tag</option>{tags.map(({ tag, depth }) => <option value={tag.id} key={tag.id}>{'— '.repeat(depth)}{tag.name}</option>)}
        </select><Button disabled={busy || !selected} onClick={() => void run(() => endpoints.documentGroups.register(Number(selected)), 'Tag registered as a group. Paperless assignments were not changed.')}>Mark as group</Button></div>
      </section>
      <section className="document-groups-panel">
        <h2>Create a group</h2>
        <p>Creates a tag in Paperless, then registers it as an OWL group.</p>
        {creationUnconfirmed ? <div role="alert"><p>Creation may have reached Paperless. Check its tags and register the existing tag if needed before trying again.</p>
          <Button onClick={() => { sessionStorage.removeItem('owl:group-creation-unconfirmed'); setCreationUnconfirmed(false); setRevision((value) => value + 1); }}>I checked Paperless tags</Button></div> : null}
        <label htmlFor="groups-name">Group name</label><input id="groups-name" value={name} onChange={(event) => setName(event.target.value)} />
        <label htmlFor="groups-parent">Parent tag</label><select id="groups-parent" value={parent} onChange={(event) => setParent(event.target.value)}>
          <option value="">No parent</option>{tags.map(({ tag, depth }) => <option value={tag.id} key={tag.id}>{'— '.repeat(depth)}{tag.name}</option>)}
        </select>
        <Button variant="primary" disabled={busy || creationUnconfirmed || !name.trim()} onClick={() => void createGroup()}>Create group</Button>
      </section>
    </> : null}
  </main>;
}
