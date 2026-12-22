import { useEffect, useState } from 'react';
import { endpoints } from '../lib/api';
import '../styles/document-browser.css';

type Group = { id: string; name: string; view_ids: number[] };
type View = { id: number; name: string };

export default function ViewGroupSettings() {
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [views, setViews] = useState<View[] | null>(null);
  const [newGroup, setNewGroup] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    let active = true;
    setError('');
    setLoading(true);
    Promise.all([endpoints.documentViews.groups(), endpoints.documentViews.browseCatalog()])
      .then(([groupResponse, catalogResponse]) => {
        if (!active) return;
        setGroups((groupResponse as { groups: Group[] }).groups);
        setViews((catalogResponse as { views: View[] }).views);
      }).catch((reason: unknown) => {
        if (active) {
          setGroups(null);
          setViews(null);
          setError(reason instanceof Error ? reason.message : 'Could not load view groups.');
        }
      }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [revision]);

  const save = async (next: Group[]) => {
    setBusy(true);
    setError('');
    try {
      const response = await endpoints.documentViews.saveGroups({ groups: next }) as { groups: Group[] };
      setGroups(response.groups);
      return true;
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : 'Could not save view groups.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return <section className="browser-group-editor" aria-label="Manage view groups">
    <p>Groups are stored by OWL; the saved views remain in Paperless.</p>
    {error ? <p role="alert">{error}</p> : null}
    {loading ? <p role="status">Loading view groups…</p> : !groups || !views ? <button className="btn" onClick={() => setRevision((value) => value + 1)}>Retry loading groups</button> : <>
      <form onSubmit={(event) => {
        event.preventDefault();
        if (newGroup.trim()) void save([...groups, { id: crypto.randomUUID(), name: newGroup.trim(), view_ids: [] }]).then((saved) => { if (saved) setNewGroup(''); });
      }}><label>New group <input value={newGroup} onChange={(event) => setNewGroup(event.target.value)} maxLength={120} /></label> <button className="btn" disabled={busy || !newGroup.trim()}>Add group</button></form>
      {groups.map((group) => <div key={group.id} className="browser-group-row">
        <strong>{group.name}</strong>
        <label>Rename <input defaultValue={group.name} key={`${group.id}-${group.name}`} onBlur={(event) => {
          const name = event.target.value.trim();
          if (!name) { event.target.value = group.name; return; }
          if (name !== group.name) void save(groups.map((item) => item.id === group.id ? { ...item, name } : item));
        }} disabled={busy} /></label>
        <button type="button" className="btn" disabled={busy} onClick={() => {
          if (window.confirm(`Delete the OWL group "${group.name}"? Its Paperless views will not be deleted.`)) void save(groups.filter((item) => item.id !== group.id));
        }}>Delete group</button>
        <fieldset disabled={busy}><legend>Saved views in {group.name}</legend>
          {views.map((item) => <label key={item.id}><input type="checkbox" checked={group.view_ids.includes(item.id)} onChange={(event) => {
            const view_ids = event.target.checked ? [...group.view_ids, item.id] : group.view_ids.filter((id) => id !== item.id);
            void save(groups.map((entry) => entry.id === group.id ? { ...entry, view_ids } : entry));
          }} /> {item.name}</label>)}
        </fieldset>
      </div>)}
    </>}
  </section>;
}
