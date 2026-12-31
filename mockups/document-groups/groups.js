const screens = ['correspondent', 'group', 'recognition'];
const initialDocuments = [
  { title: 'Remodeling contract', correspondent: 'Acme Builders', date: 'Sep 18, 2026', membership: 'Direct member' },
  { title: 'Project estimate', correspondent: 'Acme Builders', date: 'Sep 2, 2026', membership: 'Direct member' },
  { title: 'Progress invoice', correspondent: 'Acme Builders', date: 'Oct 3, 2026', membership: 'Direct member' },
  { title: 'Cabinet order confirmation', correspondent: 'Oak & Pine Supply', date: 'Oct 4, 2026', membership: 'Cabinetry subgroup' },
  { title: 'Cabinet deposit receipt', correspondent: 'Oak & Pine Supply', date: 'Oct 5, 2026', membership: 'Cabinetry subgroup' },
  { title: 'Cabinet delivery receipt', correspondent: 'Oak & Pine Supply', date: 'Oct 29, 2026', membership: 'Cabinetry subgroup' },
  { title: 'Renovation coverage letter', correspondent: 'Pine Mutual', date: 'Sep 22, 2026', membership: 'Direct member' },
  { title: 'Electrical permit', correspondent: 'County Building Office', date: 'Sep 27, 2026', membership: 'Direct member' }
];
let documents = initialDocuments.map(document => ({ ...document }));
let suggestions = [
  { title: 'Appliance delivery receipt', correspondent: 'Hearth Appliance', date: 'Nov 2, 2026', reason: 'Mentions the same project address as the contract.' },
  { title: 'Revised project estimate', correspondent: 'Acme Builders', date: 'Oct 10, 2026', reason: 'Directly related to the project estimate.' }
];
let registered = false;
const registeredTags = new Set();
let project = 'Kitchen renovation';
let closed = false;
let subgroupClosed = false;
let matchingDisabled = false;
const byId = id => document.getElementById(id);
function show(screen) {
  for (const name of screens) byId(`${name}-screen`).hidden = name !== screen;
  byId('crumb-group').hidden = screen !== 'group';
  window.scrollTo(0, 0);
}
function notify(message) {
  const notice = byId('notice');
  notice.textContent = message;
  notice.hidden = false;
  clearTimeout(notify.timeout);
  notify.timeout = setTimeout(() => { notice.hidden = true; }, 4000);
}
function render() {
  const visible = documents.filter(item => byId('include-subgroups').checked || item.membership === 'Direct member');
  byId('documents').replaceChildren(...visible.map(item => {
    const row = document.createElement('tr');
    for (const value of [item.title, item.correspondent, item.date, item.membership]) {
      const cell = document.createElement('td');
      cell.textContent = value;
      if (value.includes('member') || value.includes('subgroup')) cell.className = 'membership';
      row.append(cell);
    }
    return row;
  }));
  byId('result-summary').textContent = `${visible.length} documents${byId('include-subgroups').checked ? ', including subgroup members' : ', direct members only'}`;
  byId('empty-direct').hidden = visible.length > 0;
  byId('detail-total').textContent = `${documents.length} documents`;
  byId('correspondent-count').textContent = `across ${new Set(documents.map(item => item.correspondent)).size} correspondents`;
  byId('total-count').textContent = `${documents.length} total`;
  byId('local-count').textContent = `${documents.filter(item => item.correspondent === 'Acme Builders').length} here`;
  byId('group-summary').textContent = String((closed ? 0 : 1) + (registered ? 1 : 0));
  byId('registered-group').hidden = !registered;
  byId('kitchen-row').hidden = closed && !byId('show-closed').checked;
  byId('no-open-groups').hidden = !closed || byId('show-closed').checked || registered;
  byId('desk-group-status').textContent = closed ? 'Closed group' : 'Group';
  byId('detail-group-status').textContent = closed ? 'Closed group' : 'Open group';
  byId('closed-banner').hidden = !closed;
  byId('close-group').hidden = closed;
  byId('reopen-group').hidden = !closed;
  byId('suggestion-section').hidden = closed;
  byId('subgroup-status').textContent = subgroupClosed ? 'Cabinetry is also closed.' : 'Cabinetry remains open.';
  byId('suggestion-count').textContent = suggestions.length;
  byId('suggestion-empty').hidden = suggestions.length > 0;
  byId('suggestions').replaceChildren(...suggestions.map((item, index) => {
    const row = document.createElement('div');
    row.className = 'suggestion';
    const copy = document.createElement('div');
    const title = document.createElement('strong');
    title.textContent = item.title;
    const reason = document.createElement('p');
    reason.textContent = `${item.correspondent} · ${item.reason}`;
    copy.append(title, reason);
    const actions = document.createElement('div');
    actions.className = 'actions';
    const accept = document.createElement('button');
    accept.className = 'button primary';
    accept.textContent = 'Add to group';
    accept.addEventListener('click', () => {
      documents.push({ ...item, membership: 'Direct member' });
      suggestions.splice(index, 1);
      render();
      notify('Example added. No Paperless tag was changed.');
    });
    const dismiss = document.createElement('button');
    dismiss.className = 'button secondary';
    dismiss.textContent = 'Dismiss';
    dismiss.addEventListener('click', () => { suggestions.splice(index, 1); render(); notify('Suggestion dismissed in this example.'); });
    actions.append(accept, dismiss);
    row.append(copy, actions);
    return row;
  }));
  byId('project-name').textContent = project;
  byId('project-name-desk').textContent = project;
}
document.querySelectorAll('[data-screen]').forEach(button => button.addEventListener('click', () => show(button.dataset.screen)));
byId('include-subgroups').addEventListener('change', render);
byId('show-closed').addEventListener('change', render);
byId('close-group').addEventListener('click', () => {
  byId('close-subgroup').checked = false;
  byId('close-subgroup').disabled = subgroupClosed;
  byId('close-panel').hidden = false;
});
byId('cancel-close').addEventListener('click', () => { byId('close-panel').hidden = true; });
byId('confirm-close').addEventListener('click', () => {
  closed = true;
  if (byId('close-subgroup').checked) subgroupClosed = true;
  byId('close-panel').hidden = true;
  render();
  notify('Group closed in this example. No external system was changed.');
});
byId('reopen-group').addEventListener('click', () => {
  closed = false;
  byId('matching-panel').hidden = true;
  byId('matching-confirm').hidden = true;
  byId('matching-actions').hidden = false;
  render();
  notify('Group reopened. Subgroup and matching settings were not changed.');
});
byId('review-matching').addEventListener('click', () => {
  byId('matching-panel').hidden = false;
  byId('matching-description').textContent = matchingDisabled
    ? 'Example: this tag’s matching algorithm is disabled. Paperless workflows or other tools may still apply the tag.'
    : 'Example: this tag’s matching algorithm is enabled. Disabling it is a separate Paperless metadata change; workflows or other tools may still apply the tag.';
  byId('disable-matching').hidden = matchingDisabled;
});
byId('hide-matching').addEventListener('click', () => { byId('matching-panel').hidden = true; });
byId('disable-matching').addEventListener('click', () => { byId('matching-actions').hidden = true; byId('matching-confirm').hidden = false; });
byId('cancel-matching').addEventListener('click', () => { byId('matching-confirm').hidden = true; byId('matching-actions').hidden = false; });
byId('confirm-matching').addEventListener('click', () => {
  matchingDisabled = true;
  byId('matching-confirm').hidden = true;
  byId('matching-actions').hidden = false;
  byId('disable-matching').hidden = true;
  byId('matching-description').textContent = 'Example: this tag’s matching algorithm is disabled. Paperless workflows or other tools may still apply the tag.';
  notify('Matching disabled in this example. Paperless was not changed.');
});
byId('change-project').addEventListener('click', () => { byId('project-linked').hidden = true; byId('project-picker').hidden = false; });
byId('cancel-project').addEventListener('click', () => { byId('project-picker').hidden = true; byId('project-linked').hidden = false; });
byId('confirm-project').addEventListener('click', () => {
  const selection = byId('project-choice').value;
  project = selection === 'new' ? 'Kitchen renovation (new example)' : selection;
  byId('project-picker').hidden = true;
  byId('project-linked').hidden = false;
  render();
  notify('Project link simulated. Mission Control was not changed.');
});
byId('open-project').addEventListener('click', () => notify('Example only: no Mission Control project is connected.'));
byId('existing-tag').addEventListener('change', event => {
  const water = event.target.value === 'water';
  byId('existing-preview').textContent = water
    ? 'OWL will show Water heater as a group with its 4 existing documents, including documents tagged with its child, Warranty. The tag and its parent will not change.'
    : 'OWL will show 2025 tax return as a group with its 7 existing documents, including any documents assigned to its child tags. The tag and its parent will not change.';
});
byId('register-tag').addEventListener('click', () => {
  const water = byId('existing-tag').value === 'water';
  registeredTags.add(water ? 'Property › Water heater' : 'Finance › 2025 tax return');
  if (water) {
    registered = true;
    render();
  }
  byId('register-message').textContent = `${water ? 'Water heater' : '2025 tax return'} marked as a group in this example. No Paperless tag was changed.`;
  byId('registered-tags').textContent = `Individually recognized: ${[...registeredTags].join('; ')}`;
});
byId('reset').addEventListener('click', () => location.reload());
render();
