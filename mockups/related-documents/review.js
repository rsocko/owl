/* Operate-mode prototype: fixtures only; no API, persistence, or payment completion. */
const icons = {
  check: '<path d="m5 12 4 4L19 6"/>',
  eye: '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/>',
  link: '<path d="m10 13 4-4M8 16l-2 2a4 4 0 0 1-6-6l5-5a4 4 0 0 1 6 0M16 8l2-2a4 4 0 0 1 6 6l-5 5a4 4 0 0 1-6 0" transform="translate(2 0) scale(.85)"/>',
  spark: '<path d="m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5ZM20 2v4M18 4h4"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  x: '<path d="m6 6 12 12M6 18 18 6"/>',
  trash: '<path d="M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7"/>',
  search: '<circle cx="10" cy="10" r="6"/><path d="m15 15 6 6"/>',
  warning: '<path d="m12 3 10 18H2L12 3ZM12 9v5M12 17h.01"/>',
  help: '<circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 0 1 5 .5c0 1.5-2.5 2-2.5 3.5M12 17h.01"/>',
};
function icon(name, css = '', label = '') {
  return `<svg viewBox="0 0 24 24" class="${css}" ${label ? `role="img" aria-label="${label}"` : 'aria-hidden="true"'}>${icons[name]}</svg>`;
}
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
}
const source = { vendor: 'Lima Brothers', amount: 2500, date: '2025-12-16', invoice: '7877' };
const relations = {
  payment_evidence: 'Payment evidence',
  related: 'Related document',
  possible_duplicate: 'Possible duplicate',
  supersedes: 'Replacement / supersedes',
  series_membership: 'Add to recurring series',
};
const currentRelations = { ...relations, payment_evidence: 'Payment receipt / evidence' };
const seeds = [
  { id: 301, title: 'Lima Brothers - Receipt - Invoice 7877', type: 'Receipt', vendor: 'Lima Brothers', amount: 2500, date: '2026-12-22', invoice: '7877', refVerified: true, score: 95, rank: 12, relation: 'payment_evidence', reasons: ['provider_match', 'explicit_reference_match', 'payment_evidence', 'on_or_after_document_date', 'possible_payment_receipt'] },
  { id: 302, title: 'Invoice #7877 - Lima Brothers Irrigation', type: 'Invoice / Bill', vendor: 'Lima Brothers', amount: 2500, date: '2025-12-16', invoice: '7877', refVerified: true, score: 90, rank: 11, relation: 'possible_duplicate', reasons: ['provider_match', 'explicit_reference_match', 'chronology'], chooseRequired: true },
  { id: 303, title: 'Lima Brothers - Receipt - Invoice 8725', type: 'Receipt', vendor: 'Lima Brothers', amount: 1250, date: '2026-12-22', invoice: '8725', refVerified: true, score: 61, rank: 10, relation: 'payment_evidence', reasons: ['correspondent_match', 'document_type_match', 'on_or_after_document_date', 'possible_payment_receipt', 'document_date_near_invoice'] },
  { id: 304, title: 'Receipt 7166 - Final Payment - 62 Weaver Rd.', type: 'Receipt', vendor: 'Lima Brothers', amount: null, date: '2024-11-27', invoice: null, score: 48, rank: 9, relation: 'payment_evidence', reasons: ['correspondent_match', 'document_type_match', 'possible_payment_receipt', 'document_before_invoice'] },
  { id: 305, title: '62 Weaver - Irrigation & Stonework - Payment #1', type: 'Receipt', vendor: 'Lima Brothers', amount: 1250, date: '2025-12-20', invoice: null, score: 47, rank: 8, relation: 'payment_evidence', reasons: ['correspondent_match', 'document_type_match', 'possible_payment_receipt'] },
  { id: 306, title: 'Lima Brothers - Revised Invoice 7877', type: 'Invoice / Bill', vendor: 'Lima Brothers', amount: 2750, date: '2025-12-19', invoice: '7877', refVerified: true, score: 86, rank: 7, relation: 'supersedes', reasons: ['provider_match', 'invoice_number_match', 'explicit_supersession'] },
  { id: 307, title: 'Lima Brothers - Irrigation scope of work', type: 'Contract', vendor: 'Lima Brothers', amount: null, date: '2025-12-01', invoice: null, score: 64, rank: 6, relation: 'related', reasons: ['provider_match', 'title_reference_match'] },
  { id: 308, title: 'Lima Brothers - Payment reminder for 7877', type: 'Notice', vendor: 'Lima Brothers', amount: 2500, date: '2026-01-05', invoice: '7877', refVerified: true, score: 78, rank: 5, relation: 'related', reasons: ['provider_match', 'invoice_number_match', 'chronology'] },
  { id: 309, title: 'Lima Brothers - Site inspection', type: 'Report', vendor: 'Lima Brothers', amount: null, date: '2025-12-11', invoice: null, score: 58, rank: 4, relation: 'related', reasons: ['provider_match', 'title_reference_match'] },
  { id: 310, title: 'Lima Brothers - Irrigation maintenance plan', type: 'Contract', vendor: 'Lima Brothers', amount: 350, date: '2026-01-01', invoice: null, score: 42, rank: 3, relation: 'related', reasons: ['correspondent_match', 'account_match'] },
  { id: 311, title: 'Lima Brothers - Receipt - Invoice 7877 (scan)', type: 'Receipt', vendor: 'Lima Brothers', amount: 2500, date: null, created: '2026-12-22', invoice: '7877', refVerified: false, score: 71, rank: 2, relation: 'payment_evidence', reasons: ['provider_match', 'title_reference_match', 'possible_payment_receipt'] },
  { id: 312, title: 'Lima Brothers - Irrigation estimate', type: 'Estimate', vendor: 'Lima Brothers', amount: 2400, date: '2025-11-20', invoice: null, score: null, rank: 0, relation: 'related', reasons: ['provider_match'] },
];
const linkedSeeds = [
  { ...seeds[0], id: 201, provenance: 'user' },
  { ...seeds[6], id: 202, provenance: 'user' },
  { ...seeds[1], id: 203, provenance: 'user' },
  { ...seeds[5], id: 204, provenance: 'user' },
  { ...seeds[7], id: 205, provenance: 'automatic' },
];
let linked = [];
let suggestions = [];
let dismissed = [];
let pendingRemove = null;
let showAll = false;
let showSearch = false;
let searchQuery = '';
let selections = {};
let linkedLayout = 'grid';
let linkedGrouping = '';
let exampleGeneration = 0;
const filters = { linked: { type: '', relation: '', sort: 'newest' }, suggestions: { type: '', relation: '', sort: 'recommended' } };
function date(value) {
  return value ? new Date(`${value}T00:00:00`).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }) : 'Not provided';
}
function money(value) {
  return value == null ? 'Not provided' : new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' }).format(value);
}
function thumbnail(item) {
  return `<button class="thumbnail" data-preview="${item.id}" aria-label="View ${escapeHtml(item.title)}">
    <span class="paper" aria-hidden="true"><b>LIMA BROTHERS</b>${escapeHtml(item.type.toUpperCase())}<i></i><i></i><i></i><i></i><i></i></span>
    <span class="preview-label">${icon('eye')} View</span></button>`;
}
function currentCard(item) {
  return `<article class="current-card">${thumbnail(item)}<div class="card-content">
    <div class="card-title"><strong title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</strong><span class="suggested-badge">${icon('spark')} Suggested</span></div>
    <span class="current-meta">${escapeHtml(item.vendor)} &middot; ${item.type}</span>
    <span class="current-meta">${date(item.created || item.date)}</span>
    ${item.amount != null ? `<span class="current-meta">Amount: ${item.amount}</span>` : ''}
    <div class="reason-pills">${item.reasons.slice(0, 5).map(reason => `<span>${reason.replaceAll('_', ' ')}</span>`).join('')}</div>
    <div class="card-actions"><button class="text-button" data-current-demo>Not related</button><select aria-label="Current relationship for ${escapeHtml(item.title)}">${item.chooseRequired ? '<option>Choose relationship</option>' : ''}${Object.entries(currentRelations).map(([key, label]) => `<option ${key === item.relation && !item.chooseRequired ? 'selected' : ''}>${label}</option>`).join('')}</select><button class="primary" data-current-demo ${item.chooseRequired ? 'disabled' : ''}>${icon('link')} Add link</button></div>
  </div></article>`;
}
function renderCurrent() {
  const lifecycle = linked.filter(item => item.relation === 'supersedes');
  const other = linked.filter(item => !lifecycle.includes(item));
  document.getElementById('current-panel').innerHTML = `
    ${lifecycle.length ? `<section class="section"><div class="section-heading">${icon('link')}<div><h3>Lifecycle</h3><p>Invoice, notice, replacement, and receipt progression.</p></div></div><div class="timeline">
      <div class="timeline-item"><time>${date(source.date)}</time><strong>Invoice #7877 - Lima Brothers Irrigation</strong><span class="current-meta">Invoice / Bill</span><span class="current-kind">Current</span></div>
      ${[...lifecycle].sort((a, b) => (a.date || '').localeCompare(b.date || '')).map(item => `<div class="timeline-item"><time>${date(item.date)}</time><strong>${escapeHtml(item.title)}</strong><span class="current-meta">${item.type}</span><span class="current-kind">${currentRelations[item.relation]}</span><button class="text-button" data-preview="${item.id}">View</button><button class="icon-button" data-current-demo aria-label="Remove current relationship to ${escapeHtml(item.title)}">${icon('trash')}</button></div>`).join('')}
    </div></section>` : ''}
    <section class="section"><div class="section-heading">${icon('link')}<div><h3>Related &amp; similar</h3><p>Related documents and possible duplicates.</p></div></div>
    ${other.length ? `<div class="current-linked-grid">${other.map(item => `<article class="current-linked-card">${thumbnail(item)}<div class="current-linked-copy"><span class="current-kind">${currentRelations[item.relation]}</span><strong title="${escapeHtml(item.title)}">${escapeHtml(item.title)}</strong><span class="current-meta">${item.vendor}</span><span class="current-meta">${date(item.date)} &middot; ${item.type}</span><button class="text-button" data-current-demo>${icon('trash')} Remove</button></div></article>`).join('')}</div>` : '<p class="empty">No related records yet.</p>'}
    </section>
    <section class="section"><details ${linked.length === 0 ? 'open' : ''}><summary class="section-heading">${icon('spark')}<div><h3>Suggested</h3><span>${suggestions.length} suggestions</span><p>Potential matches from correspondent, type, account, and obligation signals.</p></div>${icon('down', 'collapse')}</summary>
    <button class="checking-button" data-current-demo>${icon('search')} Check for duplicates</button>
    <p class="current-limited">Suggestions are limited. Use Find related to search for other documents.</p>
    ${suggestions.slice(0, 5).map(currentCard).join('')}
    <p class="current-limited">First 5 shown for this comparison.</p></details></section>`;
}
function exact(value, field) {
  if (!value) return '';
  return icon('check', 'check', `Exact ${field} match to current document`);
}
function field(label, value, match, note = '', noteClass = 'difference') {
  return `<div><dt>${label}</dt><dd${value === 'Not provided' || value === 'Not extracted' ? ' class="missing"' : ''}>${escapeHtml(value)}${exact(match, label.toLowerCase())}${note ? `<span class="${noteClass}">${escapeHtml(note)}</span>` : ''}</dd></div>`;
}
function score(item) {
  const tier = item.score == null ? 'unscored' : item.score >= 80 ? 'high' : item.score >= 60 ? 'medium' : 'low';
  return `<details class="score ${tier}"><summary aria-label="Confidence details for ${escapeHtml(item.title)}">${item.score == null ? 'Unscored' : `${tier[0].toUpperCase()} &middot; ${item.score}%`}${icon('down')}</summary><div class="score-details"><p>${item.score == null ? 'No confidence returned.' : 'Illustrative matching confidence; date warnings do not recalculate this score.'}</p><p>${item.reasons.map(reason => escapeHtml(reason.replaceAll('_', ' '))).join(' &middot; ')}</p></div></details>`;
}
function dateGap(item) {
  if (!item.date || !source.date) return { text: '', warning: '' };
  const days = Math.round((Date.parse(`${item.date}T00:00:00Z`) - Date.parse(`${source.date}T00:00:00Z`)) / 86400000);
  if (days === 0) return { text: 'Same day as invoice', warning: '' };
  const text = `${Math.abs(days).toLocaleString('en-US')} ${Math.abs(days) === 1 ? 'day' : 'days'} ${days < 0 ? 'before' : 'after'} invoice`;
  if (Math.abs(days) < 60) return { text, warning: '' };
  if (item.type === 'Receipt' && days < 0) return { text, warning: 'Verify prepayment or a different invoice.' };
  if (['Receipt', 'Invoice / Bill'].includes(item.type)) return { text, warning: 'Verify invoice reference; dates may be unrelated.' };
  return { text, warning: '' };
}
function relationshipPicker(item, choice) {
  return `<details class="relationship-picker relationship-${choice || 'unset'}" data-picker="${item.id}">
    <summary aria-label="Link ${escapeHtml(item.title)} as ${escapeHtml(relations[choice] || 'choose relationship')}"><span class="color-swatch" aria-hidden="true"></span><span>${relations[choice] || 'Choose relationship'}</span>${icon('down')}</summary>
    <div class="relationship-options" aria-label="Relationship choices for ${escapeHtml(item.title)}">
      ${[['', 'Choose relationship'], ...Object.entries(relations)].map(([value, label]) => `<button type="button" class="relationship-option relationship-${value || 'unset'}" data-choose-relationship="${item.id}" data-value="${value}" aria-pressed="${choice === value}"><span class="color-swatch" aria-hidden="true"></span>${label}${choice === value ? icon('check') : ''}</button>`).join('')}
    </div>
  </details>`;
}
function linkStatus(item) {
  const labels = { saving: 'Saving link in OWL...', syncing: 'Linked in OWL · Paperless syncing...', synced: 'Linked · Paperless synced', sync_failed: 'Linked in OWL · Paperless sync failed' };
  return item.syncState ? `<span class="sync-status ${item.syncState}">${labels[item.syncState]}</span>` : `<span class="quiet">${item.provenance === 'automatic' ? 'Automatic link' : 'Confirmed link'}</span>`;
}
function linkedActions(item) {
  if (pendingRemove === item.id) return `<div class="remove-confirm">Remove this link?<button data-confirm-remove="${item.id}">Remove link</button><button data-cancel-remove>Cancel</button></div>`;
  return `${linkStatus(item)}${item.syncState === 'sync_failed' ? `<button class="text-button" data-retry-sync="${item.id}">Retry sync</button>` : ''}<button class="text-button" data-remove="${item.id}" ${['saving', 'syncing'].includes(item.syncState) ? 'disabled' : ''}>Remove link</button>`;
}
function refreshLinkedStatus(item) {
  const actions = document.querySelector(`.linked-card[data-document="${item.id}"] .card-actions`);
  if (actions) actions.innerHTML = linkedActions(item);
}
function beginPaperlessSync(item, fail) {
  const generation = exampleGeneration;
  item.syncState = 'syncing';
  refreshLinkedStatus(item);
  announce('Example link saved in OWL. Paperless sync continues in the background.');
  setTimeout(() => {
    if (generation !== exampleGeneration || !linked.includes(item)) return;
    item.syncState = fail ? 'sync_failed' : 'synced';
    refreshLinkedStatus(item);
    announce(fail ? 'Example Paperless sync failed. The link remains saved in OWL; retry sync without adding another link.' : 'Example Paperless sync complete. No payment or action was completed.');
  }, 1600);
}
function beginOptimisticSave(item, outcome) {
  const generation = exampleGeneration;
  setTimeout(() => {
    if (generation !== exampleGeneration || !linked.includes(item)) return;
    if (outcome === 'owl_error') {
      linked = linked.filter(candidate => candidate !== item);
      suggestions.push({ ...item, syncState: undefined, chooseRequired: false });
      render();
      announce('Example OWL save failed. The optimistic link was rolled back and the suggestion restored; nothing was saved.');
      return;
    }
    beginPaperlessSync(item, outcome === 'paperless_error');
  }, 650);
}
function proposedCard(item, isLinked) {
  const choice = selections[item.id] ?? (item.chooseRequired ? '' : item.relation);
  const invoiceNote = item.invoice && !item.refVerified ? 'From title; not verified' : item.invoice && item.invoice !== source.invoice ? 'Different invoice reference' : '';
  const amountNote = item.amount != null && item.amount !== source.amount ? `${money(Math.abs(item.amount - source.amount))} ${item.amount < source.amount ? 'below' : 'above'} invoice total` : '';
  const relationshipText = item.relation === 'supersedes' ? 'Replaces current invoice' : relations[item.relation];
  const gap = dateGap(item);
  const beforeInvoice = Boolean(gap.warning) && item.type === 'Receipt' && Boolean(item.date && item.date < source.date);
  return `<article class="document-card${isLinked ? ` linked-card relationship-${item.relation}` : ''}" data-document="${item.id}">${thumbnail(item)}<div class="card-content">
    <div class="card-title"><strong>${escapeHtml(item.title)}</strong>${isLinked ? '' : score(item)}</div>
    <div class="type-row"><span class="doc-type">${item.type}</span><span>Doc #${item.id}</span>${isLinked ? `<span class="relationship"><span class="relationship-label">Linked as:</span> <span class="relationship-badge">${relationshipText}</span></span>` : ''}</div>
    <dl class="facts">
      ${isLinked ? '' : field('Vendor', item.vendor || 'Not provided', item.vendor === source.vendor)}
      ${field('Amount (USD)', money(item.amount), !isLinked && item.amount != null && item.amount === source.amount, isLinked ? '' : amountNote)}
      ${field(item.date ? 'Document date' : item.created ? 'Created date' : 'Document date', date(item.date || item.created), !isLinked && Boolean(item.date && item.date === source.date), !item.date && item.created ? 'Document date not provided' : isLinked ? '' : gap.text, beforeInvoice ? 'date-conflict' : gap.warning ? 'difference' : 'date-gap')}
      ${field(item.type === 'Invoice / Bill' ? 'Invoice number' : 'Invoice reference', item.invoice ? `#${item.invoice}` : 'Not extracted', !isLinked && Boolean(item.refVerified && item.invoice === source.invoice), isLinked ? '' : invoiceNote)}
    </dl>
    ${!isLinked && gap.warning ? `<p class="date-warning${beforeInvoice ? ' before-invoice' : ''}">${icon('warning')} <strong>${beforeInvoice ? 'Before invoice' : 'Long gap'}</strong> &middot; ${gap.warning}</p>` : ''}
    ${isLinked ? `<div class="card-actions">${linkedActions(item)}</div>` : `
    <div class="card-actions">${relationshipPicker(item, choice)}
    <button class="primary" data-add="${item.id}" ${choice ? '' : 'disabled'}>${icon('link')} Add link</button>
    <button class="icon-button" data-dismiss="${item.id}" aria-label="Not related: ${escapeHtml(item.title)}" title="Not related">${icon('x')}</button></div>`}
  </div></article>`;
}
function linkedViewControls() {
  if (linked.length < 2) return '';
  return `<div class="linked-view-controls"><div role="group" aria-label="Linked document layout">${['grid', 'list', 'timeline'].map(layout => `<button data-layout="${layout}" aria-pressed="${linkedLayout === layout}">${layout === 'grid' ? 'Cards' : layout === 'list' ? 'List' : 'Timeline'}</button>`).join('')}</div>
    ${linked.length > 3 ? `<label>Group by<select id="linked-group" ${linkedLayout === 'timeline' ? 'disabled' : ''}><option value="">None</option><option value="type" ${linkedGrouping === 'type' ? 'selected' : ''}>Document type</option><option value="relation" ${linkedGrouping === 'relation' ? 'selected' : ''}>Relationship</option></select></label>` : ''}
    ${linkedLayout === 'timeline' ? '<span class="quiet">Document-date order, not proof of a sequence.</span>' : ''}
  </div>`;
}
function renderLinked(items) {
  if (!items.length) return `<p class="empty">${linked.length ? 'No linked documents match these filters.' : 'No linked documents.'}</p>`;
  if (linkedLayout === 'timeline') {
    const nodes = [{ id: 'current', date: source.date }, ...items].sort((a, b) => {
      if (!a.date || !b.date) return a.date ? -1 : b.date ? 1 : 0;
      return a.date.localeCompare(b.date);
    });
    return `<div class="linked-timeline">${nodes.map(item => `<div class="linked-timeline-node">${item.id === 'current' ? `<div class="timeline-current"><strong>Current invoice #${source.invoice}</strong><span>${date(source.date)}</span></div>` : proposedCard(item, true)}</div>`).join('')}</div>`;
  }
  const groupKey = linked.length > 3 ? linkedGrouping : '';
  const groups = new Map();
  for (const item of items) {
    const name = groupKey === 'type' ? item.type : groupKey === 'relation' ? relations[item.relation] : '';
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name).push(item);
  }
  return [...groups].map(([name, documents]) => `<div class="linked-group">${name ? `<h4>${name} <span class="count">${documents.length}</span></h4>` : ''}<div class="${linkedLayout === 'grid' ? 'linked-grid' : 'linked-list'}">${documents.map(item => proposedCard(item, true)).join('')}</div></div>`).join('');
}
function filtered(list, group) {
  const filter = filters[group];
  return list.filter(item => (!filter.type || item.type === filter.type) && (!filter.relation || item.relation === filter.relation) && (group !== 'linked' || !searchQuery || `${item.title} ${item.invoice || ''}`.toLowerCase().includes(searchQuery.toLowerCase())))
    .sort((a, b) => {
      if (filter.sort === 'confidence') return (b.score ?? -1) - (a.score ?? -1);
      if (filter.sort === 'recommended') return b.rank - a.rank || (b.score ?? -1) - (a.score ?? -1);
      if (filter.sort === 'amount') return (b.amount ?? -1) - (a.amount ?? -1);
      if (filter.sort === 'type') return a.type.localeCompare(b.type) || a.title.localeCompare(b.title);
      if (filter.sort === 'relationship') return relations[a.relation].localeCompare(relations[b.relation]) || a.title.localeCompare(b.title);
      if (!a.date || !b.date) return a.date ? -1 : b.date ? 1 : a.id - b.id;
      return filter.sort === 'oldest' ? a.date.localeCompare(b.date) : b.date.localeCompare(a.date);
    });
}
function filterToolbar(group, list, visible) {
  const active = filters[group];
  if (list.length <= 3 && !active.type && !active.relation && active.sort === (group === 'linked' ? 'newest' : 'recommended')) return '';
  const types = [...new Set(list.map(item => item.type))].sort();
  const relationTypes = [...new Set(list.map(item => item.relation))];
  const sorts = group === 'linked' && linkedLayout === 'timeline' ? { oldest: 'Date: oldest first' } : { ...(group === 'suggestions' ? { recommended: 'Recommended', confidence: 'Confidence: high first' } : {}), newest: 'Date: newest first', oldest: 'Date: oldest first', type: 'Document type', relationship: 'Relationship', amount: 'Amount: high first' };
  return `<div class="filters" aria-label="${group} filters">
    <label>Document type<select data-filter="${group}:type"><option value="">All types</option>${types.map(type => `<option ${type === active.type ? 'selected' : ''}>${type}</option>`).join('')}</select></label>
    <label>Relationship<select data-filter="${group}:relation"><option value="">All relationships</option>${relationTypes.map(type => `<option value="${type}" ${type === active.relation ? 'selected' : ''}>${relations[type]}</option>`).join('')}</select></label>
    <label>Sort<select data-filter="${group}:sort" ${group === 'linked' && linkedLayout === 'timeline' ? 'disabled' : ''}>${Object.entries(sorts).map(([key, label]) => `<option value="${key}" ${key === active.sort ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    <span class="filter-count">${visible.length} of ${list.length} ${group === 'linked' ? 'linked documents' : 'suggestions'}<button class="text-button" data-clear="${group}">Reset filters</button></span>
  </div>`;
}
function renderProposed() {
  const linkedVisible = filtered(linked, 'linked');
  const suggestionVisible = filtered(suggestions, 'suggestions');
  const shown = showAll ? suggestionVisible : suggestionVisible.slice(0, 4);
  document.getElementById('proposed-panel').innerHTML = `
    <section class="section"><div class="section-heading">${icon('link')}<h3>Linked documents <span class="count">${linked.length}</span></h3><button class="search-action" id="find-related">${icon('search')} Find related</button></div>
    ${showSearch ? `<div class="search-inline"><label>Search this fixture's linked documents<input id="local-search" value="${escapeHtml(searchQuery)}" placeholder="Title or invoice number"></label><button class="text-button" id="apply-search">Search examples</button><p class="quiet">Production Find related will retain the existing Paperless search.</p></div>` : ''}
    ${linkedViewControls()}
    ${filterToolbar('linked', linked, linkedVisible)}
    ${renderLinked(linkedVisible)}
    </section>
    <section class="section"><div class="section-heading">${icon('spark')}<h3>Suggested <span class="count">${suggestions.length}</span></h3>
      <span class="suggestion-help"><button class="help-button" aria-label="About suggestion matches" aria-describedby="suggestion-help" aria-expanded="false">${icon('help')}</button><span id="suggestion-help" role="tooltip">Checkmarks indicate exact matches. Date gaps are highlighted only at 60+ days: red before the invoice, amber after. A date gap needs review, not automatic rejection. Linking never completes a payment action.</span></span>
      <details class="suggestion-tools"><summary>More ${icon('down')}</summary><div><button class="text-button" id="check-duplicates">Run duplicate scan</button></div></details>
    </div>
    ${filterToolbar('suggestions', suggestions, suggestionVisible)}
    <div>${shown.length ? shown.map(item => proposedCard(item, false)).join('') : '<p class="empty">No suggestions match these filters. Reset filters or use Find related.</p>'}</div>
    ${suggestionVisible.length > 4 ? `<button class="show-more" id="show-more">${showAll ? 'Show fewer' : `Show ${suggestionVisible.length - 4} more`}</button>` : ''}
    <div class="limited">Search limited &middot; Other documents may exist.<button class="text-button" id="search-more">Find related</button></div>
    <div class="section-tools">${dismissed.length ? `<button class="text-button" id="restore-dismissed">Restore dismissed (${dismissed.length})</button>` : ''}</div>
    </section>`;
}
function render() { renderCurrent(); renderProposed(); }
function announce(message) { document.getElementById('feedback').textContent = message; }
function reset() {
  exampleGeneration += 1;
  linked = linkedSeeds.slice(0, Number(document.getElementById('scenario').value)).map(item => ({ ...item }));
  suggestions = seeds.map(item => ({ ...item }));
  dismissed = []; pendingRemove = null; showAll = false; showSearch = false; searchQuery = ''; selections = {}; linkedLayout = 'grid'; linkedGrouping = '';
  Object.assign(filters.linked, { type: '', relation: '', sort: 'newest' });
  Object.assign(filters.suggestions, { type: '', relation: '', sort: 'recommended' });
  render(); announce('');
}
document.getElementById('scenario').addEventListener('change', reset);
document.getElementById('reset').addEventListener('click', reset);
document.addEventListener('change', event => {
  const target = event.target;
  if (target.id === 'linked-group') {
    linkedGrouping = target.value; renderProposed(); document.getElementById('linked-group')?.focus();
  }
  if (target.dataset.filter) {
    const [group, field] = target.dataset.filter.split(':');
    filters[group][field] = target.value; showAll = false;
    renderProposed();
    document.querySelector(`[data-filter="${group}:${field}"]`)?.focus();
  }
});
document.addEventListener('click', event => {
  if (!event.target.closest('.relationship-picker')) document.querySelectorAll('.relationship-picker[open]').forEach(picker => { picker.open = false; });
  if (!event.target.closest('.suggestion-help')) {
    document.querySelector('.suggestion-help')?.classList.remove('is-open');
    document.querySelector('.help-button')?.setAttribute('aria-expanded', 'false');
  }
  const button = event.target.closest('button');
  if (!button) return;
  if (button.classList.contains('help-button')) {
    const open = button.closest('.suggestion-help').classList.toggle('is-open');
    button.closest('.suggestion-help').classList.toggle('is-dismissed', !open);
    button.setAttribute('aria-expanded', String(open));
  }
  if (button.dataset.chooseRelationship) {
    const id = Number(button.dataset.chooseRelationship);
    selections[id] = button.dataset.value;
    renderProposed();
    document.querySelector(`[data-picker="${id}"] summary`)?.focus();
  }
  if (button.dataset.retrySync) {
    const item = linked.find(candidate => candidate.id === Number(button.dataset.retrySync));
    if (item?.syncState === 'sync_failed') beginPaperlessSync(item, document.getElementById('async-outcome').value === 'paperless_error');
  }
  if (button.dataset.layout) {
    linkedLayout = button.dataset.layout; renderProposed();
    document.querySelector(`[data-layout="${linkedLayout}"]`)?.focus();
  }
  if (button.dataset.view) {
    document.querySelector('.comparison').dataset.view = button.dataset.view;
    document.querySelectorAll('[data-view][aria-pressed]').forEach(item => item.setAttribute('aria-pressed', String(item === button)));
  }
  if (button.dataset.preview) {
    const item = [...linked, ...suggestions].find(item => item.id === Number(button.dataset.preview));
    if (!item) { announce('This example document is no longer in the list.'); return; }
    document.getElementById('preview-title').textContent = item.title;
    document.getElementById('preview-content').innerHTML = `<div class="preview-paper"><h3>${escapeHtml(item.vendor)}</h3><p>${item.type} &middot; Document #${item.id}</p><p>${money(item.amount)} &middot; ${date(item.date)}</p><p>Invoice reference: ${escapeHtml(item.invoice || 'Not extracted')}</p><p class="quiet">Illustrative document view. No actual PDF is loaded.</p></div>`;
    document.getElementById('preview').showModal();
  }
  if (button.id === 'close-preview') document.getElementById('preview').close();
  if (button.dataset.currentDemo !== undefined) announce('Current column is a layout reference. Use Proposed to try linking or removing.');
  if (button.dataset.add) {
    const id = Number(button.dataset.add);
    const item = suggestions.find(item => item.id === id);
    if (!item) { announce('This suggestion is already linked or no longer available.'); return; }
    const relation = selections[id] ?? (item.chooseRequired ? '' : item.relation);
    if (!relation) { announce('Choose a relationship before linking.'); return; }
    if (relation === 'series_membership') { announce('Series membership needs a reviewed series selection in production; no pairwise link was created in this mockup.'); return; }
    const optimisticLink = { ...item, relation, provenance: 'user', syncState: 'saving' };
    linked.push(optimisticLink);
    suggestions = suggestions.filter(item => item.id !== id);
    render(); announce(`Example link added optimistically as ${relations[relation].toLowerCase()}. Saving in OWL; Paperless sync has not succeeded yet.`);
    document.getElementById('find-related').focus();
    beginOptimisticSave(optimisticLink, document.getElementById('async-outcome').value);
  }
  if (button.dataset.dismiss) {
    const id = Number(button.dataset.dismiss);
    dismissed.push(suggestions.find(item => item.id === id));
    suggestions = suggestions.filter(item => item.id !== id);
    render(); announce('Suggestion dismissed in this example. Restore dismissed to undo.');
    document.getElementById('restore-dismissed').focus();
  }
  if (button.dataset.remove) {
    pendingRemove = Number(button.dataset.remove); renderProposed();
    document.querySelector('[data-confirm-remove]')?.focus();
  }
  if (button.dataset.cancelRemove !== undefined) {
    const id = pendingRemove; pendingRemove = null; renderProposed();
    document.querySelector(`[data-remove="${id}"]`)?.focus();
  }
  if (button.dataset.confirmRemove) {
    const id = Number(button.dataset.confirmRemove);
    const item = linked.find(item => item.id === id);
    linked = linked.filter(item => item.id !== id);
    suggestions.push({ ...item, chooseRequired: false });
    pendingRemove = null; render(); announce('Example link removed; document returned to suggestions. No document was deleted.');
    document.getElementById('find-related').focus();
  }
  if (button.dataset.clear) {
    const group = button.dataset.clear;
    Object.assign(filters[group], { type: '', relation: '', sort: group === 'linked' ? 'newest' : 'recommended' });
    renderProposed();
    document.getElementById('find-related').focus();
  }
  if (button.id === 'show-more') {
    showAll = !showAll; renderProposed(); document.getElementById('show-more')?.focus();
  }
  if (button.id === 'restore-dismissed') {
    suggestions.push(...dismissed); dismissed = []; render();
    announce('Dismissed suggestions restored in this example.');
    document.querySelector('.suggestion-tools summary').focus();
  }
  if (button.id === 'check-duplicates') {
    filters.suggestions.relation = 'possible_duplicate'; showAll = true; renderProposed();
    announce('Mockup only: showing the existing possible-duplicate fixture. Production runs a separate scan using document checksums, references, titles/dates, and action metadata; it can add new suggestions without changing documents.');
    document.querySelector('[data-filter="suggestions:relation"]')?.focus();
  }
  if (button.id === 'find-related' || button.id === 'search-more') {
    showSearch = !showSearch; renderProposed();
    document.getElementById(showSearch ? 'local-search' : 'find-related').focus();
  }
  if (button.id === 'apply-search') {
    searchQuery = document.getElementById('local-search').value;
    renderProposed(); document.getElementById('local-search').focus();
    announce('Showing matching fixture linked documents only.');
  }
});
document.addEventListener('keydown', event => {
  if (event.key === 'Escape') {
    const picker = event.target.closest('.relationship-picker');
    if (picker) { picker.open = false; picker.querySelector('summary').focus(); }
    document.querySelector('.suggestion-help')?.classList.remove('is-open');
    document.querySelector('.suggestion-help')?.classList.add('is-dismissed');
    document.querySelector('.help-button')?.setAttribute('aria-expanded', 'false');
  }
});
document.addEventListener('focusin', event => {
  event.target.closest('.suggestion-help')?.classList.remove('is-dismissed');
});
document.addEventListener('pointerover', event => {
  event.target.closest('.suggestion-help')?.classList.remove('is-dismissed');
});
document.addEventListener('toggle', event => {
  if (!event.target.matches('.relationship-picker[open]')) return;
  document.querySelectorAll('.relationship-picker[open]').forEach(picker => {
    if (picker !== event.target) picker.open = false;
  });
}, true);
reset();
