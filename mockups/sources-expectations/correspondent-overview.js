'use strict';

const scenarios = {
  bank: {
    name: 'Harbor Bank', id: 42, category: 'Financial', status: 'Series monitored', statusClass: '',
    documents: 18, dateRange: "Jan '23 – Dec '26", dateRangeLabel: 'Documents dated January 2023 through December 2026', series: 2, monitored: 2, attention: 2, links: 1, website: '', icon: 'bank',
    decision: 'Series are configured. Other documents may still be one-off.', decisionValue: 'configured', monitoring: true,
    matching: 'Auto', matchText: '', insensitive: true, matchingHint: 'Paperless learns from previously filed documents.',
    attentionRows: [
      { tone: 'red', label: 'Missing', title: 'November checking statement', detail: 'Checking · 4821 · due Dec 12', action: 'Inspect coverage', panel: 'coverage' },
      { tone: 'blue', label: 'Suggested', title: 'Possible savings statement series', detail: '2 statements · account ending 1394 · consecutive months', action: 'Review suggestion', panel: 'suggestion', docIds: [111, 103] },
      { tone: 'blue', label: 'Payment', title: 'Possible payment needs review', detail: 'Checking statement · observed Dec 22 · unconfirmed', action: 'Review payment', panel: 'activity' },
      { tone: 'blue', label: 'Relationship', title: 'Possible Tyrion account link', detail: 'Savings account ending 1394 · not linked yet', action: 'Review relationship', panel: 'relationships' },
    ],
    seriesRows: [
      { name: 'Checking statements', cadence: 'monthly', detail: 'Monthly · 4821', docCount: 10, status: '1 missing', tone: 'danger', latest: 'Oct 31, 2026', latestDoc: 101, evidence: 'Payment to review', periods: [{ label: 'Sep 2026', count: 1, status: 'Matched' }, { label: 'Oct 2026', count: 1, status: 'Matched', doc: 101 }, { label: 'Nov 2026', count: 0, status: 'Missing', candidate: 110 }, { label: 'Dec 2026', count: 0, status: 'Due soon' }] },
      { name: 'Annual tax forms', cadence: 'annual', detail: 'Annual · 4821', docCount: 3, status: 'Monitoring on', tone: '', latest: 'Feb 15, 2026', latestDoc: 99, evidence: 'Evidence unavailable', periods: [{ label: '2024', count: 1, status: 'Matched' }, { label: '2025', count: 1, status: 'Matched', doc: 99 }, { label: '2026', count: 1, status: 'Matched' }] },
    ],
    docs: [
      { title: 'December checking statement', date: 'Dec 23, 2026', kind: 'Statement', id: 112, member: 'Unassigned', suggestedPeriod: '2026-12' },
      { title: 'November savings statement', date: 'Dec 01, 2026', kind: 'Statement', id: 111, member: 'Unassigned', suggestedPeriod: '2026-11' },
      { title: 'November checking statement copy', date: 'Nov 30, 2026', kind: 'Statement', id: 110, member: 'Unassigned', suggestedPeriod: '2026-11' },
      { title: 'November deposit receipt', date: 'Nov 18, 2026', kind: 'Receipt', id: 105, member: 'Unassigned' },
      { title: 'October savings statement', date: 'Oct 31, 2026', kind: 'Statement', id: 103, member: 'Unassigned', suggestedPeriod: '2026-10' },
      { title: 'October checking statement', date: 'Oct 31, 2026', kind: 'Statement', id: 101, member: 'Checking statements' },
      { title: '2025 tax form', date: 'Feb 15, 2026', kind: 'Tax form', id: 99, member: 'Annual tax forms' },
    ],
    relationships: [
      { icon: 'A', title: 'Checking · ending 4821', detail: 'Linked to checking statements', status: 'Linked', tone: '' },
      { icon: 'A', title: 'Savings · ending 1394', detail: 'Account evidence matches this source', status: 'Suggested', tone: 'info' },
    ],
    activity: [{ date: 'Dec 22', title: 'Possible payment', detail: 'Unconfirmed · checking statement · review action' }],
  },
  old: {
    name: 'Westbridge Services', id: 148, category: 'Uncategorized', status: 'No series expected', statusClass: 'neutral',
    documents: 2, dateRange: "Dec '25 – Dec '26", dateRangeLabel: 'Documents dated December 2025 through December 2026', series: 0, monitored: 0, attention: 1, links: 0, website: '', icon: 'building',
    decision: 'No series expected · applies to the whole correspondent.', decisionValue: 'none', monitoring: false,
    matching: 'Exact', matchText: 'Westbridge Services', insensitive: true, matchingHint: 'Paperless matches a configured phrase.',
    attentionRows: [{ tone: 'blue', label: 'New evidence', title: 'A possible pattern needs review', detail: 'A newer document may contradict the prior decision', action: 'Review evidence', panel: 'old-evidence' }],
    seriesRows: [],
    docs: [
      { title: '2026 annual service record', date: 'Dec 15, 2026', kind: 'Record', id: 514, member: 'Unassigned' },
      { title: '2025 annual service record', date: 'Dec 20, 2025', kind: 'Record', id: 408, member: 'Unassigned' },
    ],
    relationships: [],
    activity: [],
  },
  new: {
    name: 'Maple Insurance', id: 203, category: 'Insurance', status: 'Review needed', statusClass: 'warn',
    documents: 1, dateRange: "Dec '26", dateRangeLabel: 'Document dated December 2026', series: 0, monitored: 0, attention: 1, links: 0, website: '', icon: 'shield',
    decision: 'No correspondent-wide decision yet.', decisionValue: 'unreviewed', monitoring: false,
    matching: 'Unavailable', matchingHint: 'Matching settings could not be loaded in this example.',
    attentionRows: [{ tone: 'blue', label: 'Review', title: 'New correspondent', detail: 'One document · no series reviewed yet', action: 'Review source', panel: 'decision' }],
    seriesRows: [],
    docs: [{ title: 'Insurance policy notice', date: 'Dec 10, 2026', kind: 'Notice', id: 315, member: 'Unassigned' }],
    relationships: [],
    activity: [],
  },
};

const $ = (id) => document.getElementById(id);
let current = scenarios.bank;
let previewIndex = 0;
let paperlessPending = null;
let selectedDocs = new Set();
let previewReturn = null;
let previewScope = [];
let iconDraft = null;
let unassignedFilter = 'all';
let periodDrafts = new Map();
let assignmentDraft = { target: null, name: null };
const escapeText = (value) => String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const badge = (text, tone = '') => `<span class="pill ${tone}">${escapeText(text)}</span>`;
const paper = (title) => `<span class="paper" aria-hidden="true"><b>${escapeText(title)}</b><i></i><i></i><i></i><em></em><i></i><i></i></span>`;
const iconSvg = (icon) => {
  const paths = {
    bank: '<path d="M3 9h18M5 9v9m5-9v9m4-9v9m5-9v9M3 21h18M2 7l10-5 10 5"/>',
    building: '<path d="M4 21V4h12v17M2 21h20M16 10h4v11M8 8h1m3 0h1m-5 4h1m3 0h1m-5 4h1m3 0h1"/>',
    shield: '<path d="M12 22s8-4 8-11V5l-8-3-8 3v6c0 7 8 11 8 11z"/>',
  };
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${paths[icon] || paths.building}</svg>`;
};

function render() {
  current = scenarios[$('scenario').value];
  const visibleAttention = current.attentionRows.filter((item) => (current.monitoring || item.panel !== 'coverage') && (!item.docIds || current.docs.some((doc) => item.docIds.includes(doc.id) && doc.member === 'Unassigned' && !doc.nonrecurring)));
  $('source-name').textContent = current.name;
  $('source-status').className = `pill ${current.statusClass}`;
  $('source-status').textContent = current.monitoring && current.monitored ? `${current.monitored} of ${current.series} series monitored` : current.status;
  $('source-icon').innerHTML = current.iconData ? `<img alt="" src="${current.iconData}">` : iconSvg(current.icon);
  $('source-category').textContent = current.category;
  $('source-id').textContent = `Paperless #${current.id}`;
  $('source-website').textContent = current.website ? current.website.replace(/^https?:\/\//, '') : '';
  $('document-count').textContent = current.documents;
  $('document-range').textContent = current.dateRange;
  $('document-range').parentElement.setAttribute('aria-label', current.dateRangeLabel);
  $('series-count').textContent = current.series;
  $('attention-count').textContent = visibleAttention.length;
  $('link-count').textContent = current.links;
  $('attention-summary').textContent = visibleAttention.length ? 'items to review' : 'none shown';
  const suggestedLinks = current.relationships.filter((row) => row.status === 'Suggested').length;
  $('link-summary').textContent = suggestedLinks ? `${suggestedLinks} suggested →` : current.links ? 'reviewed links' : 'none reviewed';
  $('excluded-link').textContent = `Marked not recurring (${current.docs.filter((doc) => doc.member === 'Unassigned' && doc.nonrecurring).length} shown)`;
  $('series-heading-count').textContent = current.series;
  $('documents-heading-count').textContent = `${current.documents} total`;
  $('decision-copy').textContent = current.decision;
  $('paperless-match').textContent = current.matching;
  $('paperless-hint').textContent = current.matchingHint;
  $('attention-list').innerHTML = visibleAttention.length ? visibleAttention.map((row) => `<div class="attention-row">
    <span class="state-icon ${row.tone}" aria-hidden="true">${row.tone === 'red' ? '!' : '?'}</span>
    <div class="row-copy"><strong>${escapeText(row.title)}</strong><small>${escapeText(row.docIds ? `${current.docs.filter((doc) => row.docIds.includes(doc.id) && doc.member === 'Unassigned' && !doc.nonrecurring).length} remaining · account ending 1394 · monthly dates` : row.detail)}</small></div>
    ${row.docIds ? `<div class="attention-thumbs">${row.docIds.map((id) => { const i = current.docs.findIndex((doc) => doc.id === id && doc.member === 'Unassigned' && !doc.nonrecurring); return i < 0 ? '' : `<button class="small-thumb" data-preview="${i}" data-return="overview" aria-label="Preview ${escapeText(current.docs[i].title)}">${paper('Statement')}</button>`; }).join('')}</div>` : ''}
    <div class="row-end">${badge(row.label, row.tone === 'red' ? 'danger' : 'info')}<button class="text-button" data-action="${row.panel}">${escapeText(row.action)} →</button></div>
  </div>`).join('') : '<div class="empty"><strong>No items shown</strong><p>Coverage is only assessed for eligible monitored schedules.</p></div>';
  $('series-list').innerHTML = current.seriesRows.length ? current.seriesRows.map((row, i) => `<div class="series-row compact-series">
    <div class="series-title"><button class="text-button series-name" data-series="${i}">${escapeText(row.name)} →</button>${badge(current.monitoring ? row.status : 'Monitoring off', current.monitoring ? row.tone : 'neutral')}</div>
    <div class="series-meta">${escapeText(row.detail)}${Number.isInteger(row.docCount) ? ` · ${row.docCount} documents` : ''}</div>
    <div class="series-evidence"><span>Latest: ${row.latestDoc ? `<button class="text-button" data-preview="${current.docs.findIndex((doc) => doc.id === row.latestDoc)}" data-return="series-${i}">${escapeText(row.latest)}</button>` : escapeText(row.latest || 'Unknown')}</span>${row.evidence === 'Payment to review' ? '<button class="text-button" data-action="activity">Payment to review →</button>' : `<span>${escapeText(row.evidence || 'Evidence unavailable')}</span>`}</div>
  </div>`).join('') : `<div class="empty"><strong>No reviewed series</strong><p>${current.status === 'No series expected' ? 'A correspondent-wide no-series decision is recorded; new evidence can be reviewed.' : 'Analyze the available documents or start a series yourself.'}</p><button class="text-button" data-action="analyze">Analyze documents →</button></div>`;
  $('documents-list').innerHTML = current.docs.slice(0, 3).map((doc, i) => `<article class="document"><button data-preview="${i}" aria-label="Preview ${escapeText(doc.title)}">${paper(doc.kind)}</button><div class="doc-info"><strong title="${escapeText(doc.title)}">${escapeText(doc.title)}</strong><small>${escapeText(doc.date)} · ${escapeText(doc.kind)}</small></div></article>`).join('');
  $('relationship-list').innerHTML = current.relationships.length ? current.relationships.map((row) => `<div class="relationship-row"><span class="relationship-mark">${escapeText(row.icon)}</span><div class="row-copy"><strong>${escapeText(row.title)}</strong><small>${escapeText(row.detail)}</small></div>${badge(row.status, row.tone)}</div>`).join('') : `<div class="empty"><strong>No reviewed relationships</strong><p>Available signals can be reviewed; absence of links is not proof of no relationship.</p></div>`;
  $('activity-list').innerHTML = current.activity.length ? current.activity.map((item) => `<div class="activity-row"><time>${escapeText(item.date)}</time><div class="row-copy"><strong>${escapeText(item.title)}</strong><small>${escapeText(item.detail)}</small></div><button class="text-button" data-action="activity">Review</button></div>`).join('') : '<p class="empty">No action or payment evidence returned. Other activity may exist.</p>';
}

function openPanel(title, html) {
  $('panel-title').textContent = title;
  $('panel-body').innerHTML = html;
  if (!$('panel').open) $('panel').showModal();
}

function preview(index, from = previewReturn) {
  previewIndex = index;
  if (from !== previewReturn || !previewScope.length) {
    const seriesIndex = from?.startsWith('series-documents-') ? Number(from.slice(17)) : from?.startsWith('series-') ? Number(from.slice(7)) : null;
    const list = from === 'suggestion' ? current.docs.filter((doc) => [111, 103].includes(doc.id) && doc.member === 'Unassigned' && !doc.nonrecurring) : from === 'old-evidence' ? current.docs.slice(0, 2) : from === 'unassigned' ? current.docs.filter((doc) => doc.member === 'Unassigned' && (unassignedFilter === 'all' || (unassignedFilter === 'excluded' ? doc.nonrecurring : !doc.nonrecurring))) : from === 'coverage-match' ? current.docs.filter((doc) => doc.id === 110) : from === 'activity' ? current.docs.filter((doc) => doc.id === 101) : seriesIndex !== null ? current.docs.filter((doc) => doc.member === current.seriesRows[seriesIndex]?.name) : current.docs;
    previewScope = list.map((doc) => current.docs.indexOf(doc));
  }
  previewReturn = from;
  const position = previewScope.indexOf(index);
  const doc = current.docs[index];
  const back = from?.startsWith('series-documents-') ? `<button class="text-button preview-back" data-action="series-documents" data-index="${Number(from.slice(17))}">← Back to series documents</button>` : from?.startsWith('series-') ? `<button class="text-button preview-back" data-series="${Number(from.slice(7))}">← Back to series</button>` : from && from !== 'overview' ? `<button class="text-button preview-back" data-action="${escapeText(from)}">← Back to ${from === 'unassigned' ? 'unassigned documents' : ['suggestion', 'old-evidence'].includes(from) ? 'suggestion' : from === 'coverage-match' ? 'period review' : from === 'activity' ? 'payment review' : 'documents'}</button>` : '';
  openPanel(doc.title, `${back}<div class="preview-controls"><button class="button" data-prev ${position <= 0 ? 'disabled' : ''}>Previous</button><span>${position + 1} of ${previewScope.length} shown</span><button class="button" data-next ${position >= previewScope.length - 1 ? 'disabled' : ''}>Next</button></div>
    <div class="preview-sheet"><h3>${escapeText(current.name)}</h3><p>${escapeText(doc.kind)} · ${escapeText(doc.date)} · Example #${doc.id}</p><div class="line"></div><div class="line short"></div><div class="line"></div><div class="line"></div><div class="line short"></div><p>Illustrative preview only; not a real document.</p></div>
    <p style="margin-top:12px">Proposed placement: reuse OWL’s existing document viewer and navigation.</p>`);
}

function miniDocs(items, options = {}) {
  const { selectable = false, from = 'documents' } = options;
  return items.map((doc) => `<div class="mini-doc">
    ${selectable ? `<input type="checkbox" data-select-doc="${doc.id}" aria-label="Select ${escapeText(doc.title)}" ${selectedDocs.has(doc.id) ? 'checked' : ''}>` : ''}
    <button class="small-thumb" data-preview="${current.docs.indexOf(doc)}" data-return="${from}" aria-label="Preview ${escapeText(doc.title)}">${paper(doc.kind)}</button>
    <div class="mini-doc-copy"><strong>${escapeText(doc.title)}</strong><small>${escapeText(doc.date)} · ${escapeText(doc.kind)} · ${escapeText(doc.member)}${doc.coveredPeriod ? ` · Period ${escapeText(doc.coveredPeriod)}` : ''}${doc.nonrecurring ? ' · Marked not recurring' : ''}</small></div>
    <button class="text-button" data-preview="${current.docs.indexOf(doc)}" data-return="${from}">View</button></div>`).join('');
}

function seriesDetail(index, layout = 'calendar') {
  const item = current.seriesRows[index];
  if (!item) return;
  const monitored = current.monitoring && item.status !== 'Not monitored';
  const periods = item.periods || [];
  const cells = periods.map((period, n) => `<button class="period-cell ${period.status === 'Missing' && monitored ? 'missing' : ''}" data-action="period-detail" data-index="${index}" data-from="${n}"><strong>${escapeText(period.label)}</strong><span>${escapeText(monitored ? period.status : 'Not monitored')}</span><small>${period.count} ${period.count === 1 ? 'document' : 'documents'}</small></button>`).join('');
  openPanel(item.name, `<p>${escapeText(item.detail)}${Number.isInteger(item.docCount) ? ` · ${item.docCount} documents` : ''} · ${escapeText(monitored ? item.status : 'Monitoring off')}</p>
    <div class="period-heading"><div><h3>Coverage by period</h3><span>Example periods · select one for details</span></div><div class="view-switch" role="group" aria-label="Period view"><button class="button" data-action="series-calendar" data-index="${index}" aria-pressed="${layout === 'calendar'}">Calendar</button><button class="button" data-action="series-list" data-index="${index}" aria-pressed="${layout === 'list'}">List</button></div></div>
    ${periods.length ? `<div class="${layout === 'calendar' ? 'period-calendar' : 'period-list'}">${cells}</div>` : '<div class="panel-box"><strong>No schedule configured</strong><p>Set a schedule before evaluating coverage. Assigned documents remain in the series.</p></div>'}
    <p>Counts are example period matches; a blank or unmonitored period is not automatically missing.</p><div class="panel-actions"><button class="button" data-action="series-documents" data-index="${index}">View series documents</button><button class="button" data-action="timeline">All coverage</button></div><p>Series-specific filtering in Document Views is proposed.</p>`);
}

function matchingHint(mode) {
  if (mode === 'Auto') return 'Paperless learns from previously filed documents.';
  if (mode === 'None') return 'Automatic matching is disabled in Paperless.';
  return 'Paperless matches a configured expression or phrase.';
}

function correspondentSettings() {
  const modes = ['None', 'Any', 'All', 'Exact', 'Regular expression', 'Fuzzy', 'Auto'];
  const unavailable = current.matching === 'Unavailable';
  const draft = paperlessPending || current;
  const decisionOptions = [['unreviewed', 'No decision yet'], ['configured', 'Series configured'], ['none', 'No series expected'], ['waiting', 'Waiting for more history'], ...(current.decisionValue === 'none' ? [['clear', 'Clear no-series decision and reopen review']] : [])];
  openPanel('Correspondent settings', `<p>Manage how this correspondent is filed and reviewed in one place. Changes in this prototype are examples only.</p>
    <h3>Identity and category</h3>
    <label class="panel-field">Correspondent name<input type="text" id="paperless-name" value="${escapeText(draft.name)}" maxlength="128" ${unavailable ? 'disabled' : ''}></label>
    <label class="panel-field">Category<input type="text" id="setting-category" value="${escapeText(draft.category === 'Uncategorized' ? '' : draft.category)}" placeholder="Uncategorized"></label>
    <label class="panel-field">Website<input type="url" id="setting-website" value="${escapeText(draft.website || '')}" placeholder="https://example.com"></label>
    <button class="button" data-action="metadata-lookup">Find suggested details</button>
    <p>Optional website lookup is proposed. Review suggestions before applying; nothing is looked up automatically in this example.</p>
    <label class="panel-field">Search icons<input type="search" id="icon-search" placeholder="Search sample icons"></label>
    <label class="panel-field">Icon<select id="setting-icon"><option value="bank"${draft.icon === 'bank' ? ' selected' : ''}>Bank</option><option value="building"${draft.icon === 'building' ? ' selected' : ''}>Building</option><option value="shield"${draft.icon === 'shield' ? ' selected' : ''}>Shield</option>${draft.iconData ? '<option value="upload" selected>Uploaded image</option>' : ''}</select></label>
    <label class="panel-field">Or upload an icon<input type="file" id="setting-upload" accept="image/png,image/jpeg,image/webp"></label>
    <p>Proposed picker uses @rsocko/icon-picker for searchable icons; a custom upload needs separate storage and validation. Prototype uploads remain in this browser session.</p>
    <div id="lookup-result" class="panel-box" hidden></div>
    <h3>Document matching</h3>
    ${unavailable ? '<p>Matching settings and edit permission are unavailable in this example. Other settings can still be reviewed.</p>' : ''}
    <label class="panel-field">Matching algorithm<select id="paperless-mode" ${unavailable ? 'disabled' : ''}>${unavailable ? '<option selected>Unavailable</option>' : modes.map((mode) => `<option${draft.matching === mode ? ' selected' : ''}>${mode}</option>`).join('')}</select></label>
    <div id="matching-rule-fields" ${['Auto', 'None', 'Unavailable'].includes(draft.matching) ? 'hidden' : ''}>
      <label class="panel-field">Match text<input type="text" id="paperless-pattern" value="${escapeText(draft.matchText || '')}"></label>
      <label class="panel-check"><input type="checkbox" id="paperless-case" ${draft.insensitive ? 'checked' : ''}> Ignore upper and lower case</label>
    </div>
    <h3>Series review</h3>
    <label class="panel-field">Correspondent-wide decision<select id="setting-decision">${decisionOptions.map(([value, label]) => `<option value="${value}"${draft.decisionValue === value ? ' selected' : ''}${value === 'unreviewed' && current.decisionValue !== 'unreviewed' ? ' disabled' : ''}>${label}</option>`).join('')}</select></label>
    <label class="panel-field" id="revisit-field" ${draft.decisionValue === 'waiting' ? '' : 'hidden'}>Revisit date<input type="date" id="setting-revisit" value="${escapeText(draft.revisit || '')}"></label>
    <p>“No series expected” applies to the whole correspondent. Use “Documents not assigned to a series” for individual items.</p>
    <button class="button primary" data-action="settings-preview">Preview changes</button><button class="button" data-action="settings-cancel">Cancel</button>
    <button class="text-button" data-demo="Example only: no Paperless page was opened or changed.">Open in Paperless</button><p class="feedback" id="feedback" role="status"></p><p class="panel-error" id="edit-error" role="alert"></p>`);
}

function openAction(action, index, from) {
  const name = escapeText(current.name);
  if (action === 'analyze') return openPanel('Analyze documents', `<p>Choose what OWL should examine for ${name}. All results require your review.</p>
    <label class="panel-field">Documents to analyze<select id="scope"><option>All ${current.documents} documents</option><option>Selected documents</option><option>Most recent documents</option></select></label>
    <div class="panel-box"><strong>Evidence-based analysis</strong><p>Uses available document evidence to suggest groups; it does not change membership.</p><button class="button primary" data-demo="Analysis preview: possible groups would appear here for review.">Analyze evidence</button></div>
    <details><summary>Optional AI analysis</summary><p>In the app, select documents and review the data-sharing disclosure before consenting. This prototype does not send anything.</p></details><p class="feedback" id="feedback" role="status"></p>`);
  if (action === 'setup') return openPanel('Set up a series', `<p>Start with ${name}, choose the documents that belong together, then optionally set a schedule.</p><p>Setup and scheduling do not by themselves confirm which document covers each period.</p><a class="button primary" href="guided-series.html">Open earlier setup prototype (separate fictional scenario)</a>`);
  if (action === 'nonrecurring-list') { unassignedFilter = 'excluded'; selectedDocs.clear(); return openAction('unassigned'); }
  if (action === 'unassigned-filter') { unassignedFilter = from; selectedDocs.clear(); return openAction('unassigned'); }
  if (action === 'documents' || action === 'unassigned') {
    const docs = action === 'documents' ? current.docs : current.docs.filter((doc) => doc.member === 'Unassigned' && (unassignedFilter === 'all' || (unassignedFilter === 'excluded' ? doc.nonrecurring : !doc.nonrecurring)));
    return openPanel(action === 'unassigned' ? 'Documents not assigned to a series' : `Documents · ${current.name}`, `<p>${action === 'unassigned' ? 'Review this fictional sample. Marked documents remain here and can be restored.' : 'Proposed jump to Document Views filtered to this correspondent. The list below is a small fictional sample.'}</p>
    ${action === 'unassigned' ? `<div class="view-switch" role="group" aria-label="Filter unassigned documents"><button class="button" data-action="unassigned-filter" data-from="all" aria-pressed="${unassignedFilter === 'all'}">All</button><button class="button" data-action="unassigned-filter" data-from="review" aria-pressed="${unassignedFilter === 'review'}">To review</button><button class="button" data-action="unassigned-filter" data-from="excluded" aria-pressed="${unassignedFilter === 'excluded'}">Not recurring</button></div>` : ''}
    <div class="panel-box">${miniDocs(docs, { selectable: action === 'unassigned', from: action }) || '<p>No documents in this sample filter.</p>'}</div>
    ${action === 'unassigned' ? '<div class="panel-actions"><button class="button primary" data-action="assign-unassigned">Assign selected</button><button class="button" data-action="nonrecurring">Mark selected not recurring</button><button class="button" data-action="restore-recurring">Undo not recurring</button></div><p>“Not recurring” applies only to selected documents. It does not learn a signature or affect a series schedule.</p>' : '<p>Correspondent filtering exists in Document Views; opening this view with series membership as a filter is proposed.</p>'}<p class="feedback" id="feedback" role="status"></p>`);
  }
  if (action === 'series' || action === 'series-calendar' || action === 'series-list') return seriesDetail(index, action === 'series-list' ? 'list' : 'calendar');
  if (action === 'period-detail') {
    const item = current.seriesRows[index];
    const period = item?.periods?.[Number(from)];
    if (!period) return;
    const doc = current.docs.find((entry) => entry.id === period.doc);
    return openPanel(`${item.name} · ${period.label}`, `<button class="text-button preview-back" data-series="${index}">← Back to series</button><p>${escapeText(current.monitoring ? period.status : 'Not monitored')} · ${period.count} ${period.count === 1 ? 'matched document' : 'matched documents'}</p>${doc ? miniDocs([doc], { from: `series-${index}` }) : period.count ? '<p>Matched document details are not shown in this sample.</p>' : '<p>No matched documents in this example period.</p>'}${period.candidate && current.monitoring ? '<button class="button primary" data-action="coverage-match">Review possible match</button>' : ''}<p>A candidate is not a confirmed period match.</p>`);
  }
  if (action === 'series-documents') {
    const item = current.seriesRows[index];
    const matches = current.docs.filter((doc) => doc.member === item.name);
    return openPanel(`Documents · ${item.name}`, `<button class="text-button preview-back" data-series="${index}">← Back to series</button><p>Proposed jump to Document Views filtered to ${name} and this reviewed series. This is a fictional sample, not the complete series.</p>${matches.length ? miniDocs(matches, { from: `series-documents-${index}` }) : '<p>No matching documents are shown in this example.</p>'}`);
  }
  if (action === 'coverage') return openPanel('Inspect coverage', `<p>Checking statements · November 2026 · Missing in this example</p><div class="panel-box"><strong>Next step</strong><p>Review a possible document match or follow the saved retrieval instructions. A match is not coverage until confirmed for this period.</p><button class="button" data-action="coverage-match">Review possible match</button></div><p>Coverage also supports period review, grace, skipping and policy changes in the existing workspace.</p>`);
  if (action === 'coverage-match') {
    const doc = current.docs.find((entry) => entry.id === 110);
    const eligible = doc && !doc.nonrecurring && ['Unassigned', 'Checking statements'].includes(doc.member);
    return openPanel('Review possible period match', `<p>Checking statements · November 2026. Review the document and its covered period before confirming.</p>${doc ? miniDocs([doc], { from: 'coverage-match' }) : '<p>Candidate not available in this example.</p>'}<p>${eligible ? 'Confirming adds it to the series if necessary and marks November matched in this example. It does not change a payment or complete an action.' : 'This document is marked not recurring or belongs to another series; resolve that first.'}</p><button class="button primary" data-action="coverage-confirm" ${eligible ? '' : 'disabled'}>Confirm November coverage</button><button class="button" data-series="0">Back to series</button>`);
  }
  if (action === 'coverage-confirm') {
    const doc = current.docs.find((entry) => entry.id === 110);
    const item = current.seriesRows[0];
    const period = item?.periods?.[2];
    if (!doc || !period || doc.nonrecurring || !['Unassigned', item.name].includes(doc.member) || !current.monitoring) return openPanel('Cannot confirm', '<p>Review the document, series membership and monitoring before confirming this example.</p>');
    if (doc.member === 'Unassigned') item.docCount += 1;
    doc.member = item.name; doc.coveredPeriod = '2026-11';
    Object.assign(period, { count: 1, status: 'Matched', doc: 110, candidate: null });
    item.status = 'Monitoring on'; item.tone = ''; item.latest = doc.date; item.latestDoc = doc.id;
    current.attentionRows = current.attentionRows.filter((row) => row.panel !== 'coverage');
    render();
    return openPanel('Example coverage confirmed', '<p>November is matched in this browser session only. Nothing was saved; payment and action status did not change.</p><button class="button" data-series="0">Return to series</button>');
  }
  if (action === 'suggestion' || action === 'old-evidence') return openPanel(action === 'suggestion' ? 'Review possible savings series' : 'Review new evidence', `<p>${action === 'old-evidence' ? 'The prior “No series expected” decision remains in place until you change it. Similar-looking documents are evidence, not proof of a recurring series.' : 'Originally suggested because two statements mention account ending 1394 and have consecutive monthly dates. These are sample signals, not confirmed membership or period matches.'}</p>
    <div class="panel-box">${miniDocs(action === 'suggestion' ? current.docs.filter((doc) => [111, 103].includes(doc.id) && doc.member === 'Unassigned' && !doc.nonrecurring) : current.docs.slice(0, 2), { selectable: true, from: action }) || '<p>No suggested documents remain in this sample.</p>'}</div>
    <div class="panel-actions"><button class="button primary" data-action="assign-${action}">Assign selected</button><button class="button" data-action="dismiss-${action}">Dismiss suggestion</button></div><p>Dismissal is scoped to this suggestion. It does not teach a reusable signature or change the correspondent-wide decision.</p><p class="feedback" id="feedback" role="status"></p>`);
  if (action.startsWith('assign-') && action !== 'assign-apply') {
    const from = action.slice(7);
    const available = from === 'suggestion' ? current.docs.filter((doc) => [111, 103].includes(doc.id) && doc.member === 'Unassigned' && !doc.nonrecurring) : from === 'old-evidence' ? current.docs.slice(0, 2).filter((doc) => doc.member === 'Unassigned') : current.docs.filter((doc) => doc.member === 'Unassigned');
    const chosen = available.filter((doc) => selectedDocs.has(doc.id));
    if (!chosen.length) { $('feedback').textContent = 'Select at least one unassigned document first.'; return; }
    const target = assignmentDraft.target ?? (current.seriesRows.length ? '0' : 'new');
    return openPanel('Assign documents and review periods', `<button class="text-button preview-back" data-action="${from}">← Back to review</button><p>${chosen.length} selected. First choose a series, then optionally record the period each document covers.</p><label class="panel-field">Assign to<select id="assignment-target">${current.seriesRows.map((row, i) => `<option value="${i}" ${target === String(i) ? 'selected' : ''}>${escapeText(row.name)}</option>`).join('')}<option value="new" ${target === 'new' ? 'selected' : ''}>New series</option></select></label><label class="panel-field" id="new-series-field" ${target === 'new' ? '' : 'hidden'}>New series name<input id="new-series-name" value="${escapeText(assignmentDraft.name ?? (from === 'suggestion' ? 'Savings statements' : ''))}" maxlength="100"></label>
      <h3>Covered periods <span class="optional">optional</span></h3><p>Document date can differ from covered period. Enter a reviewed year (2026) or month (2026-11); leave blank to decide later.</p>
      ${chosen.map((doc) => `<div class="period-review"><div>${miniDocs([doc], { from })}</div><label class="panel-field">Covered period for ${escapeText(doc.title)}<input type="text" inputmode="numeric" data-covered-period="${doc.id}" value="${escapeText(periodDrafts.get(doc.id) || '')}" placeholder="YYYY or YYYY-MM"></label>${doc.suggestedPeriod ? `<div class="period-suggestion">Possible period: ${doc.suggestedPeriod} <button class="text-button" data-use-period="${doc.id}" data-value="${doc.suggestedPeriod}">Use suggestion</button></div>` : ''}</div>`).join('')}
      <p>Saving membership and period labels does not confirm coverage. Review each scheduled occurrence separately. A new series starts without a schedule or monitoring.${chosen.some((doc) => doc.nonrecurring) ? ' Assigning a marked document also clears its not-recurring mark.' : ''}</p><button class="button primary" data-action="assign-apply" data-from="${from}">Apply to example</button><p class="feedback" id="feedback" role="status"></p>`);
  }
  if (action === 'assign-apply') {
    const available = from === 'suggestion' ? current.docs.filter((doc) => [111, 103].includes(doc.id) && doc.member === 'Unassigned' && !doc.nonrecurring) : from === 'old-evidence' ? current.docs.slice(0, 2).filter((doc) => doc.member === 'Unassigned') : current.docs.filter((doc) => doc.member === 'Unassigned');
    const chosen = available.filter((doc) => selectedDocs.has(doc.id));
    const target = $('assignment-target').value;
    const seriesName = target === 'new' ? $('new-series-name').value.trim() : current.seriesRows[Number(target)]?.name;
    if (!seriesName || !chosen.length) { $('feedback').textContent = 'Choose documents and enter a series name.'; return; }
    const cadence = target === 'new' ? null : current.seriesRows[Number(target)]?.cadence;
    const periodPattern = cadence === 'monthly' ? /^\d{4}-(?:0[1-9]|1[0-2])$/ : cadence === 'annual' ? /^\d{4}$/ : /^\d{4}(?:-(?:0[1-9]|1[0-2]))?$/;
    if (chosen.some((doc) => { const value = (periodDrafts.get(doc.id) || '').trim(); return value && !periodPattern.test(value); })) { $('feedback').textContent = cadence === 'monthly' ? 'Use YYYY-MM for monthly periods or leave them blank.' : cadence === 'annual' ? 'Use a four-digit year for annual periods or leave them blank.' : 'Use a four-digit year or a valid YYYY-MM month, or leave the period blank.'; return; }
    if (target === 'new') {
      if (current.seriesRows.some((row) => row.name.toLowerCase() === seriesName.toLowerCase())) { $('feedback').textContent = 'A series with that name already exists.'; return; }
      current.seriesRows.push({ name: seriesName, detail: 'Schedule not configured', docCount: 0, status: 'Not monitored', tone: 'neutral', latest: 'Review document dates', evidence: 'Not evaluated' });
      current.series = current.seriesRows.length;
    }
    const series = current.seriesRows.find((row) => row.name === seriesName);
    if (Number.isInteger(series.docCount)) series.docCount += chosen.length;
    chosen.forEach((doc) => { doc.member = seriesName; doc.nonrecurring = false; doc.coveredPeriod = (periodDrafts.get(doc.id) || '').trim(); periodDrafts.delete(doc.id); selectedDocs.delete(doc.id); });
    const latest = chosen.reduce((best, doc) => !best || Date.parse(doc.date) > Date.parse(best.date) ? doc : best, null);
    if (latest && (!series.latestDoc || Date.parse(latest.date) > Date.parse(series.latest))) { series.latest = latest.date; series.latestDoc = latest.id; }
    assignmentDraft = { target: null, name: null };
    if (from === 'suggestion' && !current.docs.some((doc) => [111, 103].includes(doc.id) && doc.member === 'Unassigned')) {
      current.attentionRows = current.attentionRows.filter((row) => row.panel !== 'suggestion');
      current.attention = Math.max(0, current.attention - 1);
    }
    render();
    return openPanel('Example assignment updated', `<p>${chosen.length} document${chosen.length === 1 ? '' : 's'} assigned to ${escapeText(seriesName)} in this browser session. Nothing was saved. No period coverage was confirmed, no monitoring changed, and the correspondent-wide decision remains unchanged.</p><button class="button primary" data-series="${current.seriesRows.indexOf(series)}">Review series and periods</button><button class="button" data-action="unassigned">Return to unassigned documents</button>`);
  }
  if (action === 'nonrecurring' || action === 'restore-recurring') {
    const chosen = current.docs.filter((doc) => doc.member === 'Unassigned' && selectedDocs.has(doc.id));
    if (!chosen.length) { $('feedback').textContent = 'Select at least one unassigned document first.'; return; }
    chosen.forEach((doc) => { doc.nonrecurring = action === 'nonrecurring'; selectedDocs.delete(doc.id); });
    render();
    openAction('unassigned');
    $('feedback').textContent = `${chosen.length} example document${chosen.length === 1 ? '' : 's'} ${action === 'nonrecurring' ? 'marked not recurring' : 'restored'} for this session only.`;
    return;
  }
  if (action === 'dismiss-suggestion' || action === 'dismiss-old-evidence') {
    const panel = action === 'dismiss-suggestion' ? 'suggestion' : 'old-evidence';
    const before = current.attentionRows.length;
    current.attentionRows = current.attentionRows.filter((row) => row.panel !== panel);
    if (current.attentionRows.length < before) current.attention = Math.max(0, current.attention - 1);
    selectedDocs.clear();
    render();
    return openPanel('Suggestion dismissed in example', '<p>This browser-session example hides this suggestion only. No documents, series, monitoring, or decisions were changed or saved.</p>');
  }
  if (action === 'activity') return openPanel('Review possible payment', `<div class="panel-box"><strong>Possible payment · unconfirmed</strong><p>Checking statements · observed Dec 22. This example is attributed to the reviewed statement below; evidence may be incomplete or stale.</p>${miniDocs(current.docs.filter((doc) => doc.id === 101), { from: 'activity' })}</div><p>Review the source before recording a match. Recording a payment match does not complete a PAY action; marking it done remains a separate decision.</p><p>No payment or action status changes in this prototype.</p>`);
  if (action === 'metadata-lookup') {
    const box = $('lookup-result');
    box.hidden = false;
    box.innerHTML = '<strong>Illustrative suggestions only</strong><p>Website: https://example.com · Category: Financial services · Icon: Bank</p><p>No lookup or network request was made. A real lookup would require consent and show its source.</p><button class="button" data-action="accept-metadata">Use these suggestions</button>';
    return;
  }
  if (action === 'accept-metadata') {
    $('setting-website').value = 'https://example.com';
    $('setting-category').value = 'Financial services';
    $('setting-icon').value = 'bank';
    iconDraft = null;
    $('lookup-result').innerHTML = '<strong>Sample suggestions added to your draft.</strong><p>Review and apply below. Nothing was fetched or saved.</p>';
    return;
  }
  if (action === 'relationships') return openPanel(`Tyrion relationships · ${current.name}`, `<p>Review signals in the context of this correspondent. This scoped entry point is proposed.</p>${current.relationships.length ? current.relationships.map((r) => `<div class="mini-doc"><div><strong>${escapeText(r.title)}</strong><small>${escapeText(r.detail)}</small></div>${badge(r.status, r.tone)}</div>`).join('') : '<p>No reviewed links in this example. Other relationships may exist.</p>'}<h3>Payees</h3><p>A payee-to-correspondent relationship is not currently modeled by this signal feed. Payee links and suggestions are a future possibility, not inferred from account names.</p><button class="button" data-demo="Example only: review would open with this correspondent in context.">Review signal</button><p class="feedback" id="feedback" role="status"></p>`);
  if (action === 'settings' || action === 'decision') return correspondentSettings();
  if (action === 'settings-cancel') { paperlessPending = null; return $('panel').close(); }
  if (action === 'settings-preview') {
    const newName = $('paperless-name').value.trim();
    const mode = $('paperless-mode').value;
    const pattern = $('paperless-pattern').value.trim();
    const category = $('setting-category').value.trim() || 'Uncategorized';
    const website = $('setting-website').value.trim();
    const icon = $('setting-icon').value;
    const decision = $('setting-decision').value;
    const revisit = $('setting-revisit').value;
    const usesPattern = !['Auto', 'None', 'Unavailable'].includes(mode);
    if (!newName || (usesPattern && !pattern) || (decision === 'waiting' && !revisit)) {
      $('edit-error').textContent = 'Enter a name, required match text, and a revisit date when waiting.';
      return;
    }
    if (website) {
      try { if (!['http:', 'https:'].includes(new URL(website).protocol)) throw new Error('Unsupported protocol'); }
      catch { $('edit-error').textContent = 'Enter a complete HTTP or HTTPS website URL.'; return; }
    }
    if (decision === 'configured' && current.series === 0) {
      $('edit-error').textContent = 'Configure a confirmed schedule before selecting “Series configured.”';
      return;
    }
    paperlessPending = { name: newName, category, website, icon, iconData: icon === 'upload' ? (iconDraft || paperlessPending?.iconData || current.iconData) : null, matching: mode, matchText: pattern, insensitive: $('paperless-case').checked, decisionValue: decision, revisit };
    const decisionLabels = { unreviewed: 'No decision yet', configured: 'Series configured', none: 'No series expected', waiting: 'Waiting for more history', clear: 'Clear no-series decision and reopen review' };
    const impact = decision === current.decisionValue ? 'The correspondent-wide decision and monitoring remain unchanged.'
      : decision === 'none' ? `No series expected stops monitoring for this correspondent’s eligible schedules (${current.monitoring ? current.series : 0} in this example).`
        : decision === 'waiting' ? `Waiting preserves the current monitoring state (${current.monitoring ? 'on where eligible' : 'off'}).`
          : decision === 'clear' ? 'Review reopens; monitoring stays off until explicitly configured.'
          : 'Confirmed schedules with monitoring enabled can become eligible again; review affected schedules.';
    return openPanel('Review settings changes', `<div class="panel-box"><p><strong>Name:</strong> ${name} → ${escapeText(newName)}<br><strong>Category:</strong> ${escapeText(current.category)} → ${escapeText(category)}<br><strong>Website:</strong> ${escapeText(current.website || 'Not set')} → ${escapeText(website || 'Not set')}<br><strong>Icon:</strong> ${escapeText(icon === 'upload' ? 'Uploaded image' : icon)}<br><strong>Matching:</strong> ${escapeText(current.matching)} → ${escapeText(mode)}${usesPattern ? `<br><strong>Match text:</strong> ${escapeText(pattern)}<br><strong>Case:</strong> ${paperlessPending.insensitive ? 'Case-insensitive' : 'Case-sensitive'}` : ''}<br><strong>Series decision:</strong> ${decisionLabels[current.decisionValue]} → ${decisionLabels[decision]}${decision === 'waiting' ? ` · revisit ${escapeText(revisit)}` : ''}</p></div>
      <p>${impact} Documents and schedule settings are not deleted.</p><p>Name and matching changes would update Paperless; category and review decisions are held by OWL. Matching-rule changes apply to new documents and do not automatically reprocess existing documents. An actual implementation must show partial failures, check permissions and reject stale edits.</p>
      <button class="button primary" data-action="settings-apply">Apply to example</button><button class="button" data-action="settings">Back to edit</button>`);
  }
  if (action === 'settings-apply' && paperlessPending) {
    const previousDecision = current.decisionValue;
    Object.assign(current, paperlessPending);
    if (current.matching !== 'Unavailable') current.matchingHint = matchingHint(current.matching);
    if (previousDecision !== current.decisionValue) {
      if (current.decisionValue === 'none') { current.monitoring = false; current.status = 'No series expected'; current.statusClass = 'neutral'; current.decision = 'No series expected · applies to the whole correspondent.'; }
      if (current.decisionValue === 'waiting') { current.status = 'Waiting for history'; current.statusClass = 'warn'; current.decision = `Waiting for more history · revisit ${current.revisit}.`; }
      if (current.decisionValue === 'configured') { current.monitoring = true; current.status = 'Series configured'; current.statusClass = ''; current.decision = 'Series are configured. Other documents may still be one-off.'; }
      if (current.decisionValue === 'clear') { current.decisionValue = 'unreviewed'; current.status = 'Review needed'; current.statusClass = 'warn'; current.decision = 'Review reopened · monitoring remains off until configured.'; }
    }
    paperlessPending = null;
    render();
    return openPanel('Example updated', `<p>The example display was updated for this browser session only. Nothing was sent to Paperless or saved to OWL. Coverage rows remain illustrative and are not recalculated.</p><button class="button" data-action="settings">Review settings</button>`);
  }
  if (action === 'timeline') return openPanel('Coverage timeline', `<p>Each schedule has its own evaluated periods. A blank period is not automatically a missing document.</p>${current.seriesRows.length ? current.seriesRows.map((row, i) => `<div class="panel-box"><strong>${escapeText(row.name)}</strong><p>${row.periods?.length && current.monitoring && row.status !== 'Not monitored' ? row.periods.map((period) => `${escapeText(period.label)} · ${escapeText(period.status)}`).join(' &nbsp; ') : 'Not monitored or no schedule configured.'}</p><button class="text-button" data-series="${i}">View periods →</button></div>`).join('') : '<div class="panel-box"><strong>No schedules to show</strong><p>No reviewed series are configured in this example.</p></div>'}<p>Example only. The existing timeline shows evaluated periods in the last 12 months.</p>`);
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.id === 'close-panel') { paperlessPending = null; return $('panel').close(); }
  if (button.dataset.usePeriod) {
    const id = button.dataset.usePeriod;
    const field = document.querySelector(`[data-covered-period="${id}"]`);
    field.value = button.dataset.value;
    periodDrafts.set(Number(id), field.value);
    return;
  }
  if (button.hasAttribute('data-preview')) { previewScope = []; return preview(Number(button.dataset.preview), button.dataset.return || 'overview'); }
  if (button.hasAttribute('data-prev')) return preview(previewScope[previewScope.indexOf(previewIndex) - 1]);
  if (button.hasAttribute('data-next')) return preview(previewScope[previewScope.indexOf(previewIndex) + 1]);
  if (button.hasAttribute('data-series')) return openAction('series', Number(button.dataset.series));
  if (button.dataset.action) return openAction(button.dataset.action, Number(button.dataset.index), button.dataset.from);
  if (button.dataset.demo && $('feedback')) $('feedback').textContent = button.dataset.demo;
});
document.addEventListener('change', (event) => {
  if (event.target.id === 'paperless-mode') $('matching-rule-fields').hidden = ['Auto', 'None', 'Unavailable'].includes(event.target.value);
  if (event.target.id === 'setting-decision') $('revisit-field').hidden = event.target.value !== 'waiting';
  if (event.target.id === 'assignment-target') { $('new-series-field').hidden = event.target.value !== 'new'; assignmentDraft.target = event.target.value; }
  if (event.target.dataset.selectDoc) {
    const id = Number(event.target.dataset.selectDoc);
    if (event.target.checked) selectedDocs.add(id); else selectedDocs.delete(id);
  }
  if (event.target.id === 'setting-upload') {
    const file = event.target.files[0];
    if (!file) return;
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 1024 * 1024) {
      $('edit-error').textContent = 'Choose a PNG, JPEG, or WebP image up to 1 MB.';
      event.target.value = '';
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      if (!$('setting-icon')) return;
      iconDraft = reader.result;
      if (!$('setting-icon').querySelector('[value="upload"]')) $('setting-icon').add(new Option('Uploaded image', 'upload'));
      $('setting-icon').value = 'upload';
      $('edit-error').textContent = '';
    };
    reader.onerror = () => { if ($('edit-error')) $('edit-error').textContent = 'The selected image could not be read.'; };
    reader.readAsDataURL(file);
  }
});
document.addEventListener('input', (event) => {
  if (event.target.dataset.coveredPeriod) periodDrafts.set(Number(event.target.dataset.coveredPeriod), event.target.value);
  if (event.target.id === 'new-series-name') assignmentDraft.name = event.target.value;
  if (event.target.id !== 'icon-search') return;
  const query = event.target.value.trim().toLowerCase();
  for (const option of $('setting-icon').options) option.hidden = !option.textContent.toLowerCase().includes(query) && !option.selected;
});
$('panel').addEventListener('close', () => { paperlessPending = null; iconDraft = null; previewReturn = null; previewScope = []; periodDrafts.clear(); assignmentDraft = { target: null, name: null }; });
$('scenario').addEventListener('change', () => { paperlessPending = null; selectedDocs.clear(); periodDrafts.clear(); assignmentDraft = { target: null, name: null }; unassignedFilter = 'all'; previewReturn = null; previewScope = []; render(); });
render();
