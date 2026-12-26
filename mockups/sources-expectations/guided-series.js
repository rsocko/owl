'use strict';

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => Array.from(document.querySelectorAll(selector));
const AS_OF = '2026-12-25';
let page = 0;
let entry = 'source';
let scenario = 'monthly';
let reviewed = false;
let limit = 4;
let searchFailed = false;
let editExisting = false;
let editIdentity = 'demo-checking';
let confirmed = false;
let filingPreview = '';
let previewId = null;
let previewTrigger = null;
let previewFailed = false;
let groupReviews = {};
let docs = [];
let existingMembers = [];
let recoveryEvents = [];

function set(id, value) { const element = $(`#${id}`); if (element.type === 'checkbox') element.checked = Boolean(value); else element.value = value; }
function value(id) { return $(`#${id}`).value; }
function text(id, content) { $(`#${id}`).textContent = content; }
function escapeHTML(content) { return String(content).replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]); }
function dateLabel(iso) { return iso ? new Date(`${iso}T12:00:00Z`).toLocaleDateString('en-US', { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' }) : 'Unresolved'; }
function dateISO(year, month, day) { return new Date(Date.UTC(year, month, day)).toISOString().slice(0, 10); }
function addDays(iso, days) { const date = new Date(`${iso}T12:00:00Z`); date.setUTCDate(date.getUTCDate() + days); return date.toISOString().slice(0, 10); }
function makeDoc(id, title, date, period, account, kind = 'statement', selected = false, assigned = null) {
  return { id, title, date, period, account, kind, selected, assigned, tags: ['Financial'], excluded: false, unavailable: false };
}
function baseline() {
  return [
    makeDoc(101, 'Checking statement - October 2026', '2026-10-31', '2026-10', '4821', 'statement', true),
    makeDoc(103, 'Savings statement - October 2026', '2026-10-31', '2026-10', '1394'),
    makeDoc(104, 'Checking statement copy - October 2026', '2026-10-28', '2026-10', '4821'),
    makeDoc(102, 'Checking statement - September 2026', '2026-09-30', '2026-09', '4821', 'statement', true),
    makeDoc(106, 'Annual account summary - 2025', '2026-01-12', '2025-12', '4821', 'record'),
    makeDoc(105, 'Deposit receipt', '2026-10-12', '', 'unknown', 'receipt'),
    makeDoc(107, 'Checking statement - July 2026', '2026-07-31', '2026-07', '4821', 'statement', false, 'checking'),
    makeDoc(108, 'Account statement - period unclear', '2026-06-08', '', 'unknown'),
  ];
}
function loadScenario(name) {
  scenario = name;
  page = 0; entry = 'source'; reviewed = false; confirmed = false; limit = 4; searchFailed = false; editExisting = false; editIdentity = 'demo-checking';
  previewId = null; previewFailed = false; groupReviews = {}; $('#inspector').hidden = true;
  docs = baseline();
  existingMembers = [makeDoc(107, 'Checking statement - July 2026', '2026-07-31', '2026-07', '4821'), makeDoc(109, 'Checking statement - June 2026', '2026-06-30', '2026-06', '4821')];
  $$('input[id], textarea[id]').forEach((element) => { if (element.type === 'checkbox') element.checked = false; });
  const defaults = {
    source: 'Harbor Bank', account: 'Harbor Bank checking · ending 4821', description: 'Monthly checking statements',
    kind: 'statement', mode: 'recurring', frequency: 'month', destination: 'new', grouping: 'single',
    monitor: 'yes', day: '28', grace: '7', 'arrival-month': '2', 'tax-offset': '-1', 'quarter-month': '3',
    'due-start': '2027-01-01', 'due-end': '2027-01-31', 'expectation-name': 'Harbor Bank checking statements',
    importance: 'routine', reminder: '0', repeat: '0', 'max-reminders': '0', 'monitor-start': '2027-01',
    'available-start': '0', 'available-end': '3', 'title-template': '{correspondent} - {kind} - {period}',
    'date-basis': 'period', 'required-type': '', 'tags-all': '', 'tags-any': '', 'tags-none': '',
    acquisition: 'manual', notes: '', search: '', 'resolution-scope': 'source', resolution: 'none',
    revisit: '2027-02-01', 'resolution-note': '', 'member-operation': 'remove', 'member-name': 'Checking corrected',
    'coverage-state': 'missing', 'near-match': '', 'extend-date': '2027-01-15',
  };
  Object.entries(defaults).forEach(([id, content]) => set(id, content));
  set('match-period', true);
  $$('.account-filter').forEach((element) => { element.checked = true; });
  ['outcome', 'timing-error', 'description-error', 'resolution-outcome', 'member-outcome', 'filing-output', 'recovery-outcome', 'lab-status'].forEach((id) => { text(id, ''); });
  $('#outcome').hidden = true; $('#timing-error').hidden = true; $('#description-error').hidden = true;
  recoveryEvents = []; filingPreview = '';
  if (name === 'account') entry = 'account';
  if (name === 'multiple') { docs.find((doc) => doc.id === 103).selected = true; set('grouping', 'separate'); set('description', 'Monthly bank statements'); }
  if (name === 'replacement') { docs.find((doc) => doc.id === 103).title = 'Replacement card statement - October'; set('description', 'Statements across a replacement card'); docs.find((doc) => doc.id === 108).selected = true; }
  if (name === 'existing') { editExisting = true; set('destination', 'checking'); set('description', 'Harbor Bank checking statements'); }
  if (name === 'quarterly') { set('frequency', 'quarter'); set('description', 'Quarterly investment statements'); set('expectation-name', 'Investment statements'); }
  if (name === 'annual') {
    set('source', 'Northstar Insurance'); set('kind', 'renewal'); set('frequency', 'year'); set('arrival-month', '6');
    set('description', 'Annual policy renewal'); set('expectation-name', 'Insurance renewal');
    docs = [makeDoc(201, 'Policy renewal - 2026', '2026-06-15', '2026-06', '4821', 'renewal', true)];
  }
  if (name === 'tax') {
    set('kind', 'tax_document'); set('frequency', 'year'); set('description', 'Annual tax form'); set('expectation-name', 'Bank tax form');
    docs = [makeDoc(301, 'Tax form for 2025', '2026-02-15', '2025-12', '4821', 'tax_document', true)];
  }
  if (name === 'one-off') { set('mode', 'one_off'); set('kind', 'record'); set('description', 'Account closure confirmation'); set('expectation-name', 'Account closure confirmation'); docs = []; }
  if (name === 'irregular') { set('mode', 'irregular'); set('kind', 'record'); set('monitor', 'no'); set('description', 'Account correspondence'); set('expectation-name', 'Account correspondence'); }
  if (name === 'empty') { docs = []; set('destination', 'none'); }
  if (name === 'negative') { set('mode', 'not_expected'); set('destination', 'none'); set('monitor', 'no'); set('description', 'No statement required for this candidate'); docs = []; }
  if (name === 'unavailable') { searchFailed = true; docs[0].unavailable = true; }
  if (name === 'coverage') page = 4;
  docs.forEach((doc) => { doc.source = value('source'); });
  set('scenario', name);
  render();
}

function selectedDocs() { return docs.filter((doc) => doc.selected && !doc.excluded); }
function sourceDocs() { return docs.filter((doc) => !doc.excluded && doc.source === (entry === 'account' ? 'Harbor Bank' : value('source'))); }
function periodKey(doc) {
  if (!doc.period) return '';
  const [year, month] = doc.period.split('-').map(Number);
  if (value('frequency') === 'year') return String(year);
  if (value('frequency') === 'quarter') return `${year}-Q${Math.ceil(month / 3)}`;
  return doc.period;
}
function anomaly(doc) {
  if (value('mode') !== 'recurring' || doc.kind !== value('kind') || !doc.period || doc.account === 'unknown') return '';
  const count = sourceDocs().filter((other) => other.account === doc.account && other.kind === doc.kind && periodKey(other) === periodKey(doc)).length;
  return count > 1 ? `${count} ${doc.kind.replaceAll('_', ' ')} candidates for ending ${doc.account} in ${periodKey(doc)}. Check whether both belong; this is not duplicate classification.` : '';
}
function visibleDocs() {
  const accounts = $$('.account-filter:checked').map((element) => element.value);
  const query = value('search').trim().toLowerCase();
  return sourceDocs().filter((doc) => accounts.includes(doc.account) && [doc.title, doc.date, doc.period, doc.kind, doc.account, doc.id, ...doc.tags].join(' ').toLowerCase().includes(query))
    .sort((a, b) => {
      const priority = (doc) => doc.kind === 'receipt' && value('kind') !== 'receipt' ? 1 : 0;
      return priority(a) - priority(b) || b.date.localeCompare(a.date) || a.id - b.id;
    });
}
function docMarkup(doc, editor = false) {
  const assigned = doc.assigned && doc.assigned !== value('destination');
  const period = `<label class="field">Covered period (not issue date)<input type="month" data-period-id="${doc.id}" value="${escapeHTML(doc.period)}" aria-label="Covered period for ${escapeHTML(doc.title)}"></label>`;
  return `<div class="result" data-id="${doc.id}">
    <input type="checkbox" class="doc" data-select="${doc.id}" ${doc.selected ? 'checked' : ''} ${assigned && !editor ? 'disabled' : ''} aria-label="Select ${escapeHTML(doc.title)}">
    <button class="doc-thumb" type="button" data-preview="${doc.id}" aria-label="View ${escapeHTML(doc.title)}"><span class="sample-page"><strong>SAMPLE DOCUMENT</strong><i></i><i></i><i></i><i></i><i></i></span></button>
    <div class="result-copy"><strong>${escapeHTML(doc.title)}</strong><small>Issued ${dateLabel(doc.date)} · ${escapeHTML(doc.kind.replaceAll('_', ' '))} · #${doc.id}</small>
    <small>${doc.account === 'unknown' ? 'Account unresolved / conflicting evidence' : `Account ending ${doc.account} · ${doc.id % 2 ? 'stored metadata' : 'existing OCR'}`} · ${escapeHTML(doc.tags.join(', '))}</small>
    ${doc.assigned ? `<small>Already a member of reviewed ${escapeHTML(doc.assigned)}</small>` : ''}
    ${doc.kind !== value('kind') ? '<small>Different document kind: membership is not proof of fulfillment.</small>' : ''}
    <small>Covered period: ${escapeHTML(doc.period || 'unresolved')} · ${doc.account === 'unknown' ? 'account unresolved' : `ending ${doc.account}`}</small>
    <details ${!doc.period || doc.account === 'unknown' ? 'open' : ''}><summary>Correct account or covered period</summary>
    ${period}<label class="field">Reviewed account evidence<select data-account-id="${doc.id}" aria-label="Account evidence for ${escapeHTML(doc.title)}">${['4821', '1394', 'unknown'].map((account) => `<option value="${account}" ${account === doc.account ? 'selected' : ''}>${account === 'unknown' ? 'Unresolved' : `Ending ${account}`}</option>`).join('')}</select></label></details>
    <small class="anomaly">${escapeHTML(anomaly(doc))}</small>${!doc.period ? '<small class="anomaly">Period unresolved: review or leave unselected; no confident period match.</small>' : ''}
    <button class="link-button" type="button" data-preview="${doc.id}">View document</button>
    ${assigned && !editor ? '<button class="link-button" type="button" data-go="3">Reassign in membership editor</button>' : ''}
    </div><span class="badge ${assigned || anomaly(doc) || !doc.period || doc.kind !== value('kind') ? 'attention' : ''}">${assigned ? 'Assigned elsewhere' : anomaly(doc) || !doc.period || doc.kind !== value('kind') ? 'Review' : 'Possible match'}</span></div>`;
}
function renderDocuments() {
  const visible = visibleDocs(), shown = visible.slice(0, limit);
  const primary = shown.filter((doc) => doc.kind !== 'receipt' || value('kind') === 'receipt');
  const receipts = shown.filter((doc) => doc.kind === 'receipt' && value('kind') !== 'receipt');
  $('#relevant-results').innerHTML = primary.map((doc) => docMarkup(doc)).join('');
  const details = $('#relevant-results + details');
  let receiptsContainer = $('#receipt-results');
  if (!receiptsContainer) {
    details.querySelectorAll('.result').forEach((element) => element.remove());
    receiptsContainer = document.createElement('div'); receiptsContainer.id = 'receipt-results'; details.append(receiptsContainer);
  }
  receiptsContainer.innerHTML = receipts.map((doc) => docMarkup(doc)).join('');
  details.hidden = receipts.length === 0;
  $('#show-more').hidden = visible.length <= limit;
  text('document-count', `${visible.length} matches · showing ${shown.length} · ${selectedDocs().length} selected (including hidden selections).`);
  const hiddenSelected = selectedDocs().filter((doc) => !shown.includes(doc)).length;
  $('#filtered-selection').hidden = hiddenSelected === 0;
  text('filtered-selection', `${hiddenSelected} selected document(s) are hidden by search, filters or paging; still included.`);
  $('#no-filter-results').hidden = visible.length !== 0;
  const accounts = new Set(selectedDocs().map((doc) => doc.account).filter((account) => account !== 'unknown'));
  $('#multiple-accounts').hidden = accounts.size < 2;
  text('multiple-accounts', value('grouping') === 'separate' ? 'Separate series will be proposed per account and document kind. Unresolved accounts require individual review.' : 'Multiple account suffixes selected for one series. Explicitly review replacement-card or identity evidence.');
  const counts = new Map();
  sourceDocs().filter((doc) => doc.kind === value('kind') && doc.account !== 'unknown' && doc.period).forEach((doc) => {
    const key = `${doc.account} · ${periodKey(doc)}`; counts.set(key, (counts.get(key) || 0) + 1);
  });
  $('#period-strip').innerHTML = [...counts].sort((a, b) => b[0].localeCompare(a[0])).map(([key, count]) => `<span class="${count > 1 ? 'attention' : ''}">${escapeHTML(key)}: ${count} candidate(s)</span>`).join('');
  if (value('mode') === 'recurring' && value('frequency') === 'month' && sourceDocs().some((doc) => doc.account === '4821') && !sourceDocs().some((doc) => doc.account === '4821' && doc.period === '2026-08')) {
    $('#period-strip').insertAdjacentHTML('beforeend', '<span class="attention">4821 · 2026-08: no candidate in sample history (not an alert)</span>');
  }
  if (value('mode') !== 'recurring') $('#period-strip').innerHTML = '';
  const groups = new Map();
  selectedDocs().forEach((doc) => {
    const key = `${doc.account}|${doc.kind}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(doc);
  });
  $('#group-proposals').hidden = value('grouping') !== 'separate' || value('destination') !== 'new';
  $('#group-proposals').innerHTML = [...groups].map(([key, members]) => {
    const review = groupReviews[key] || { name: `${value('source')} ${key.replaceAll('|', ' ')}`, checked: false };
    groupReviews[key] = review;
    return `<div class="context"><strong>Proposal: ${escapeHTML(key.replaceAll('|', ' / '))}</strong><p>${members.length} document(s): ${members.map((doc) => `#${doc.id}`).join(', ')}. Suffix alone is not identity proof.</p><label class="field">Series name<input type="text" data-group-name="${escapeHTML(key)}" value="${escapeHTML(review.name)}"></label><label class="decision-check"><input type="checkbox" data-group-review="${escapeHTML(key)}" ${review.checked ? 'checked' : ''}>I verified this group is one account and one document kind</label></div>`;
  }).join('');
}
function timing() {
  if (value('mode') === 'not_expected') return 'No document expected for this candidate. No series or missing-document occurrences will be created.';
  if (value('monitor') === 'presence') return 'Track document presence without deadline alerts. Confirmed occurrence matching is still required; candidate selection is not fulfillment.';
  if (value('monitor') === 'no' || value('mode') === 'irregular') return 'No missing-document alerts. You can still keep documents together in this series.';
  let due, period;
  if (value('mode') === 'one_off') { due = value('due-end'); period = 'One known occurrence'; }
  else {
    const day = Number(value('day'));
    if (!Number.isInteger(day) || day < 1 || day > 31) return 'Set a valid expected day to preview dates.';
    let [year, month] = AS_OF.split('-').map(Number);
    month -= 1;
    const [startYear, startMonth] = value('monitor-start').split('-').map(Number);
    if (startYear * 12 + startMonth - 1 > year * 12 + month) { year = startYear; month = startMonth - 1; }
    const build = (y, m) => dateISO(y, m, Math.min(day, new Date(Date.UTC(y, m + 1, 0)).getUTCDate()));
    if (value('frequency') === 'year') {
      month = Number(value('arrival-month')) - 1;
      due = build(year, month);
      if (due < AS_OF || due.slice(0, 7) < value('monitor-start')) due = build(++year, month);
      period = value('kind') === 'tax_document' ? `Tax year ${year + Number(value('tax-offset'))}` : `${year} occurrence`;
    } else if (value('frequency') === 'quarter') {
      const phase = Number(value('quarter-month')) - 1;
      while (month % 3 !== phase) month += 1;
      due = build(year, month);
      if (due < AS_OF) { month += 3; due = build(year, month); }
      const date = new Date(`${due}T12:00:00Z`);
      period = `${date.getUTCFullYear()}-Q${Math.ceil((date.getUTCMonth() + 1) / 3)}`;
    } else {
      due = build(year, month);
      if (due < AS_OF) due = build(year, month + 1);
      period = due.slice(0, 7);
    }
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(due)) return 'Set a due date to preview timing.';
  const grace = Number(value('grace'));
  if (!Number.isInteger(grace) || grace < 0 || grace > 90) return 'Set a valid grace period to preview dates.';
  const alert = addDays(due, grace + 1);
  return `${period}: expected by ${dateLabel(due)}; ${grace} extra days; first missing alert ${dateLabel(alert)}. Preview as of ${AS_OF}; grace counted once.`;
}
function render() {
  $$('[data-page]').forEach((element) => { element.hidden = Number(element.dataset.page) !== page; });
  $('.steps').hidden = page > 2;
  $('.summary').hidden = page > 2;
  $('.panel').classList.toggle('wide-view', page > 2);
  $$('[data-step-indicator]').forEach((element) => {
    const active = Number(element.dataset.stepIndicator) === page; element.classList.toggle('active', active);
    if (active) element.setAttribute('aria-current', 'step'); else element.removeAttribute('aria-current');
  });
  $$('[data-entry]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.entry === entry)));
  $('#source-label').hidden = entry !== 'source'; $('#account-label').hidden = entry !== 'account'; $('#account-link').hidden = entry !== 'account';
  $('#expectation-link-field').hidden = entry !== 'account';
  $('#expectation-link').disabled = !$('#source-link').checked;
  if (!$('#source-link').checked) $('#expectation-link').checked = false;
  text('entry-context', entry === 'account' ? 'Suggested correspondent: Harbor Bank. Confirm this relationship below; account evidence does not create a series.' : `Paperless correspondent: ${value('source')}. Account context is optional.`);
  $('#frequency-field').hidden = value('mode') !== 'recurring';
  const canMonitor = ['recurring', 'one_off'].includes(value('mode'));
  $('#monitor').disabled = !canMonitor;
  if (!canMonitor) set('monitor', 'no');
  $('#schedule-fields').hidden = value('monitor') !== 'yes' || !canMonitor;
  $('#day').closest('label').hidden = value('mode') !== 'recurring';
  $('#one-off-fields').hidden = value('mode') !== 'one_off';
  $('#calendar-fields').hidden = value('mode') !== 'recurring' || value('frequency') !== 'year' || value('monitor') !== 'yes';
  $('#tax-offset-field').hidden = value('kind') !== 'tax_document';
  $('#quarter-field').hidden = value('mode') !== 'recurring' || value('frequency') !== 'quarter' || value('monitor') !== 'yes';
  $('#revisit-field').hidden = value('resolution') !== 'wait';
  $('#resolution option[value="ignore"]').disabled = value('resolution-scope') === 'signal';
  if (value('resolution-scope') === 'signal' && value('resolution') === 'ignore') set('resolution', 'none');
  $('#grouping-field').hidden = value('destination') !== 'new';
  $('#destination option[value="none"]').textContent = editExisting ? 'Keep existing membership; edit series settings only' : 'Create an empty series; add documents later';
  text('destination-note', value('destination') === 'checking' ? 'Existing members and series settings stay intact when documents are added.' : editExisting && value('destination') === 'none' ? 'Existing members remain unchanged.' : 'No documents yet? Create an empty series and add them when they arrive.');
  text('edit-note', editExisting ? `Editing settings for ${editIdentity}; this does not create another series.` : 'Creating a series with its own optional monitoring settings.');
  text('summary-source', entry === 'account' ? 'Harbor Bank' : value('source'));
  text('summary-account', entry === 'account' ? value('account') : 'Optional / not linked');
  text('summary-description', value('description') || 'Not specified');
  text('summary-frequency', value('mode') === 'recurring' ? `Every ${value('frequency')}` : value('mode').replaceAll('_', ' '));
  text('summary-docs', reviewed ? `${selectedDocs().length} selected; ${value('destination') === 'checking' ? '2 members retained' : value('grouping') === 'separate' ? 'separate groups proposed' : 'membership reviewed on save'}` : 'Not reviewed yet');
  text('policy-sentence', timing());
  const splitTags = (id) => value(id).split(',').map((tag) => tag.trim()).filter(Boolean);
  const eligible = selectedDocs().filter((doc) => doc.kind === value('kind') && (!$('#match-period').checked || doc.period)
    && splitTags('tags-all').every((tag) => doc.tags.includes(tag))
    && (!splitTags('tags-any').length || splitTags('tags-any').some((tag) => doc.tags.includes(tag)))
    && !splitTags('tags-none').some((tag) => doc.tags.includes(tag))
    && (!value('required-type') || ({ statement: 'Statement', tax_document: 'Tax form', renewal: 'Renewal' })[doc.kind] === value('required-type')));
  text('recognition-preview', `Synthetic recognition check: ${eligible.length} of ${selectedDocs().length} selected documents pass the kind, type, tag and known-period rules. Matching an actual occurrence still requires its account and calendar period; this does not mark anything fulfilled.`);
  $('#search-error').hidden = !searchFailed;
  $('#match-list').hidden = sourceDocs().length === 0 || searchFailed;
  $('#empty-results').hidden = sourceDocs().length !== 0 || searchFailed;
  renderDocuments();
  renderMembers();
  text('coverage-summary', `Checking 4821 · October 2026 · ${value('coverage-state').replaceAll('_', ' ')}. Expected by Oct 31; original grace through Nov 7. Only a qualifying document fulfills this occurrence.`);
}
function go(next) { page = next; $('#outcome').hidden = true; render(); $('.panel').scrollIntoView({ block: 'start' }); const heading = $(`[data-page="${page}"] h2`); heading.tabIndex = -1; heading.focus({ preventScroll: true }); }
function validation() {
  if (!value('description').trim() || !value('expectation-name').trim()) return 'Describe the document and name the series.';
  if (entry === 'account' && !$('#source-link').checked) return 'Confirm the Paperless source relationship, or return and use correspondent entry.';
  if (value('mode') === 'one_off' && (!value('due-start') || !value('due-end') || value('due-start') > value('due-end'))) return 'Set a valid one-off due window: start must be on or before end.';
  if (value('monitor') === 'yes') {
    if (!value('monitor-start') || !$('#monitor-start').validity.valid) return 'Choose a valid monitoring start month.';
    for (const id of ['grace', ...(value('mode') === 'recurring' ? ['day'] : [])]) if (!$(`#${id}`).value || !$(`#${id}`).validity.valid) return 'Expected day must be 1-31 and grace 0-90 days.';
  }
  for (const id of ['available-start', 'available-end', 'reminder', 'repeat', 'max-reminders']) if (!$(`#${id}`).value || !$(`#${id}`).validity.valid) return 'Check availability and reminder numbers.';
  if (Number(value('available-start')) > Number(value('available-end'))) return 'Earliest availability must not follow latest availability.';
  if (Number(value('max-reminders')) > 0 && Number(value('repeat')) === 0) return 'Overdue reminders need a repeat interval.';
  const required = [...value('tags-all').split(','), ...value('tags-any').split(',')].map((tag) => tag.trim()).filter(Boolean);
  const forbidden = value('tags-none').split(',').map((tag) => tag.trim()).filter(Boolean);
  if (required.some((tag) => forbidden.includes(tag))) return 'A tag cannot be both required and excluded.';
  const selected = selectedDocs();
  if (value('mode') !== 'not_expected' && value('destination') !== 'none' && selected.some((doc) => doc.assigned && doc.assigned !== value('destination'))) return 'A selected document belongs to another series. Reassign it in the membership editor.';
  const accounts = new Set(selected.map((doc) => doc.account));
  if (value('mode') !== 'not_expected' && value('destination') !== 'none' && (accounts.size > 1 || selected.some((doc) => !doc.period || doc.account === 'unknown' || anomaly(doc) || value('destination') === 'checking' && doc.account !== '4821')) && !$('#review-ack').checked) return 'Review account differences, unresolved periods and repeated periods; acknowledge the evidence before saving membership.';
  if (value('destination') === 'new' && value('grouping') === 'separate' && value('mode') !== 'not_expected') {
    if (selected.some((doc) => doc.account === 'unknown')) return 'Resolve account evidence before proposing separate account series.';
    if (selected.some((doc) => !groupReviews[`${doc.account}|${doc.kind}`]?.checked || !groupReviews[`${doc.account}|${doc.kind}`]?.name.trim())) return 'Name and individually review every proposed account group.';
  }
  return '';
}
function finish() {
  const error = validation();
  $('#timing-error').hidden = !error; text('timing-error', error);
  if (error) return;
  $('#outcome').hidden = false;
  if ($('#fail-save').checked) { text('outcome', 'Simulated save failed before any changes. Choices preserved. Uncheck the failure switch and retry; no real mutation occurred.'); return; }
  confirmed = true;
  const selected = selectedDocs();
  let membership = editExisting ? 'Existing membership remains unchanged.' : 'Create an empty series; add documents later.';
  if (value('mode') === 'not_expected') membership = 'Scoped negative decision; no series created and no correspondent-wide decision changed.';
  else if (value('destination') === 'checking') membership = `Append ${selected.filter((doc) => !existingMembers.some((member) => member.id === doc.id)).length} documents; retain ${existingMembers.length} existing members and their periods.`;
  else if (value('destination') === 'new' && selected.length) {
    const groups = value('grouping') === 'separate' ? new Set(selected.map((doc) => `${doc.account}|${doc.kind}`)).size : 1;
    membership = `Propose ${groups} reviewed series from ${selected.length} documents. ${groups > 1 ? `Reviewed names: ${[...new Set(selected.map((doc) => `${doc.account}|${doc.kind}`))].map((key) => groupReviews[key].name).join('; ')}. Per-account monitoring policies and links require separate confirmation; not batch-activated.` : 'Periods remain reviewed evidence.'}`;
  }
  text('outcome', `${value('mode') === 'not_expected' ? 'Record decision' : editExisting ? `Update settings for ${editIdentity}` : 'Create series'} (simulation). ${membership} ${timing()} ${entry === 'account' && $('#expectation-link').checked ? 'Specific series-to-account link included.' : 'No new series-to-account link.'} No OWL or Paperless changes made.`);
}
function renderMembers() {
  const selected = $$('[data-member]:checked').map((element) => Number(element.dataset.member));
  $('#member-list').innerHTML = existingMembers.map((doc) => `<label class="decision-check"><input type="checkbox" data-member="${doc.id}" ${selected.includes(doc.id) ? 'checked' : ''}>${escapeHTML(doc.title)} · period ${escapeHTML(doc.period)} · #${doc.id}</label>`).join('');
}
function recovery(message) {
  text('recovery-outcome', message);
  recoveryEvents.push(message);
  $('#recovery-log').innerHTML = recoveryEvents.map((event) => `<li>${escapeHTML(event)}</li>`).join('');
}
function showPreview(id, trigger) {
  const doc = docs.find((item) => item.id === id);
  if (!doc) return;
  if (trigger) previewTrigger = trigger;
  previewId = id;
  const visible = visibleDocs().slice(0, limit), index = visible.findIndex((item) => item.id === id);
  text('preview-title', doc.title); text('preview-meta', `Issued ${dateLabel(doc.date)} · covered ${doc.period || 'unresolved'} · #${id}`);
  text('preview-position', `${index + 1} of ${visible.length}`);
  $('#preview-previous').disabled = index <= 0; $('#preview-next').disabled = index >= visible.length - 1;
  const failed = doc.unavailable && !previewFailed;
  $('.preview-document').innerHTML = failed
    ? '<h3>Example preview unavailable</h3><p>Your selection is unchanged. Retry or check Paperless in the real viewer.</p><button class="button" id="retry-preview" type="button">Retry example preview</button>'
    : `<h3>Synthetic document</h3><strong>${escapeHTML(doc.title)}</strong><p>Issue date ${dateLabel(doc.date)}</p><p>Covered period ${escapeHTML(doc.period || 'unresolved')}</p><hr><p>This illustrates the existing OWL side viewer pattern. Production reuses SourceDocumentInspector and the Paperless PDF, including New tab.</p>`;
  $('#inspector').hidden = false;
  $('#preview-close').focus();
}
function closePreview() { $('#inspector').hidden = true; if (previewTrigger?.isConnected) previewTrigger.focus(); }

document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.go) { go(Number(button.dataset.go)); return; }
  if (button.dataset.entry) { entry = button.dataset.entry; set('source-link', false); render(); return; }
  if (button.dataset.preview) { showPreview(Number(button.dataset.preview), button); return; }
  const handlers = {
    'load-scenario': () => { loadScenario(value('scenario')); text('lab-status', 'Loaded a synthetic scenario; previous unfinished choices were discarded.'); },
    find: () => { if (!value('description').trim()) { $('#description-error').hidden = false; text('description-error', 'Describe the expected document.'); return; } reviewed = true; go(1); },
    'skip-history': () => { set('destination', 'none'); docs.forEach((doc) => { doc.selected = false; }); reviewed = true; go(2); },
    'retry-search': () => { searchFailed = false; render(); },
    'show-more': () => { limit += 4; render(); },
    confirm: finish,
    'create-another': () => { const previousSource = value('source'), previousEntry = entry; loadScenario('monthly'); set('source', previousSource); entry = previousEntry; set('description', ''); set('expectation-name', ''); docs.forEach((doc) => { doc.selected = false; }); render(); text('lab-status', 'New synthetic setup in the same source context. Review account links again; production policies are unchanged.'); },
    'edit-policy': () => { editExisting = true; go(2); },
    resolve: () => {
      const scope = value('resolution-scope'), decision = value('resolution');
      if (decision === 'wait' && !value('revisit')) { text('resolution-outcome', 'Choose a revisit date.'); return; }
      text('resolution-outcome', `Simulation: ${scope === 'source' ? 'source disposition' : 'external signal resolution'} = ${decision === 'wait' ? `waiting / deferred until ${value('revisit')}` : decision === 'ignore' ? 'ignored or retired' : scope === 'source' ? 'no recurring series expected' : 'no document relationship'}. ${scope === 'source' ? 'Material new evidence can reopen source review.' : 'Other source expectations are unchanged.'} Note: ${value('resolution-note') || 'none'}.`);
    },
    dismiss: () => { selectedDocs().forEach((doc) => { doc.excluded = true; doc.selected = false; }); render(); text('lab-status', 'Selected proposal documents dismissed in this simulation; not a source-wide no-document decision. Load a scenario to undo.'); },
    'member-save': () => {
      const ids = $$('[data-member]:checked').map((element) => Number(element.dataset.member));
      const operation = value('member-operation');
      if (operation === 'merge' && !value('member-name').trim()) { text('member-outcome', 'Choose a destination series.'); return; }
      if (operation === 'add') {
        if (!selectedDocs().length || selectedDocs().some((doc) => doc.assigned)) { text('member-outcome', 'Select unassigned documents in evidence first. Already-assigned documents cannot be appended.'); return; }
        existingMembers = [...new Map([...existingMembers, ...selectedDocs()].map((doc) => [doc.id, { ...doc, selected: false }])).values()];
        selectedDocs().forEach((doc) => { doc.assigned = 'checking'; doc.selected = false; });
      } else {
        if (operation !== 'merge' && !ids.length) { text('member-outcome', 'Select at least one member.'); return; }
        if (['split', 'move'].includes(operation) && !value('member-name').trim()) { text('member-outcome', 'Name the new or destination series.'); return; }
        const moved = operation === 'merge' ? existingMembers.map((doc) => doc.id) : ids;
        docs.filter((doc) => moved.includes(doc.id)).forEach((doc) => { doc.assigned = operation === 'remove' ? null : value('member-name'); doc.selected = false; });
        existingMembers = operation === 'merge' ? [] : existingMembers.filter((doc) => !ids.includes(doc.id));
      }
      renderMembers(); text('member-outcome', `Simulated ${operation}; ${existingMembers.length} members remain. Their periods are retained. Series settings were not changed; split/moved members need their destination reviewed separately.`);
    },
    'filing-preview': () => {
      const names = value('title-template').match(/\{[^{}]+\}/g) || [];
      if (!value('title-template').trim() || names.some((name) => !['{correspondent}', '{kind}', '{period}', '{series}', '{document_date}', '{year}'].includes(name))) { text('filing-output', 'Use a nonempty title and supported tokens: correspondent, kind, period, series, document_date or year.'); return; }
      filingPreview = JSON.stringify({ template: value('title-template'), docs: selectedDocs(), basis: value('date-basis') });
      text('filing-output', selectedDocs().length ? selectedDocs().map((doc) => `${doc.title} -> ${value('title-template').replaceAll('{correspondent}', entry === 'account' ? 'Harbor Bank' : value('source')).replaceAll('{kind}', doc.kind).replaceAll('{period}', value('date-basis') === 'document_date' ? doc.date : doc.period || '[unresolved]').replaceAll('{series}', value('expectation-name')).replaceAll('{document_date}', doc.date).replaceAll('{year}', (value('date-basis') === 'document_date' ? doc.date : doc.period || doc.date).slice(0, 4))}`).join('; ') : 'No selected documents. A policy can be saved now; metadata preview/apply needs document evidence.');
    },
    'filing-apply': () => {
      const current = JSON.stringify({ template: value('title-template'), docs: selectedDocs(), basis: value('date-basis') });
      text('filing-output', !confirmed || !filingPreview || current !== filingPreview || !$('#filing-ack').checked || !selectedDocs().length ? 'Confirm the expectation, generate a current preview and explicitly acknowledge it before applying. No changes made.' : 'Simulated title changes for reviewed selected documents only. No actual Paperless writeback.');
    },
    'use-match': () => {
      if (['unmonitored', 'cancelled'].includes(value('coverage-state'))) { recovery('This occurrence is not actively monitored; revise policy before assigning evidence.'); return; }
      if (value('near-match') !== 'correct') { recovery(value('near-match') === 'assigned' ? 'Already assigned: review reassignment before using it.' : 'Choose a qualifying document; different account or unresolved period cannot automatically fulfill.'); return; }
      set('coverage-state', 'fulfilled'); render(); recovery('Synthetic Paperless document #101 assigned to this occurrence; example state fulfilled.');
    },
    'extend-grace': () => { if (!value('extend-date') || value('extend-date') <= '2026-11-07') { recovery('Choose an extension after the original grace date, Nov 7, 2026.'); return; } recovery(`Grace extended through ${value('extend-date')} for this occurrence only. State is not fulfilled.`); },
    retrieve: () => recovery('Simulated retrieval requested. Connector success is unverified; occurrence unchanged until a qualifying document is ingested.'),
    retire: () => { if (!$('#retire-ack').checked) { recovery('Confirm retirement first.'); return; } set('coverage-state', 'unmonitored'); render(); recovery('Example series monitoring retired. Future alerts stop; document evidence and audit history remain.'); },
    'preview-close': closePreview,
    'retry-preview': () => { previewFailed = true; showPreview(previewId); },
    'preview-previous': () => { const visible = visibleDocs().slice(0, limit), index = visible.findIndex((doc) => doc.id === previewId); if (index > 0) showPreview(visible[index - 1].id); },
    'preview-next': () => { const visible = visibleDocs().slice(0, limit), index = visible.findIndex((doc) => doc.id === previewId); if (index < visible.length - 1) showPreview(visible[index + 1].id); },
  };
  if (handlers[button.id]) handlers[button.id]();
});
document.addEventListener('change', (event) => {
  const element = event.target;
  if (element.dataset.groupReview) { groupReviews[element.dataset.groupReview].checked = element.checked; return; }
  if (element.dataset.groupName) { groupReviews[element.dataset.groupName].name = element.value; return; }
  if (element.dataset.select) { docs.find((doc) => doc.id === Number(element.dataset.select)).selected = element.checked; confirmed = false; render(); return; }
  if (element.dataset.periodId) { docs.find((doc) => doc.id === Number(element.dataset.periodId)).period = element.value; confirmed = false; set('review-ack', false); render(); return; }
  if (element.dataset.accountId) { docs.find((doc) => doc.id === Number(element.dataset.accountId)).account = element.value; confirmed = false; set('review-ack', false); groupReviews = {}; render(); return; }
  if (element.dataset.member || element.id === 'scenario') return;
  if (!['filing-ack', 'fail-save', 'near-match', 'extend-date', 'coverage-state', 'retire-ack', 'member-operation', 'member-name'].includes(element.id) && !element.classList.contains('account-filter')) confirmed = false;
  if (element.id === 'mode') { set('monitor', ['recurring', 'one_off'].includes(element.value) ? 'yes' : 'no'); if (element.value === 'not_expected') set('destination', 'none'); }
  if (element.id === 'source') { docs.forEach((doc) => { doc.selected = false; }); reviewed = false; }
  if (element.id === 'account') { const account = element.value.includes('1394') ? '1394' : '4821'; docs.forEach((doc) => { doc.selected = doc.account === account && doc.kind === value('kind'); }); set('source-link', false); }
  $('#outcome').hidden = true;
  render();
});
$('#search').addEventListener('input', () => { limit = 4; renderDocuments(); });
document.addEventListener('keydown', (event) => { if (event.key === 'Escape' && !$('#inspector').hidden) closePreview(); });
loadScenario('monthly');
const context = new URLSearchParams(window.location.search);
if (context.has('source')) {
  const name = context.get('source');
  if (![...$('#source').options].some((option) => option.value === name)) $('#source').add(new Option(name, name));
  set('source', name);
  if (name !== 'Harbor Bank') { docs = []; existingMembers = []; set('destination', 'none'); }
  if (context.get('entry') === 'account') {
    entry = 'account';
    set('account', context.get('account') === '1394' ? 'Harbor Bank savings · ending 1394' : 'Harbor Bank checking · ending 4821');
    if (context.get('account') === '1394') { set('description', 'Monthly savings statements'); set('expectation-name', 'Harbor Bank savings statements'); }
    docs.forEach((doc) => { doc.selected = doc.account === context.get('account') && doc.kind === value('kind'); });
    text('lab-status', 'Account entry from Correspondents. Reconfirm the source relationship here; nothing is linked automatically.');
  } else text('lab-status', 'Context from Correspondents. This is the same Describe / Review matches / Confirm flow. Prototype state is independent between pages.');
  if (context.has('description')) { set('description', context.get('description')); set('expectation-name', context.get('description')); }
  for (const id of ['kind', 'frequency']) if ([...$(`#${id}`).options].some((option) => option.value === context.get(id))) set(id, context.get(id));
  if (context.get('mode') === 'one_off') set('mode', 'one_off');
  if (context.get('intent') === 'edit') { editExisting = true; editIdentity = context.get('series-name') || 'selected series'; set('destination', 'none'); docs.forEach((doc) => { doc.selected = false; }); }
  render();
}
if (context.get('workspace') === 'membership') go(3);
if (context.get('workspace') === 'coverage') go(4);
