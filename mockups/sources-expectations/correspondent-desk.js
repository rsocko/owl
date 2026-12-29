'use strict';

// Desk, Ledger and Amounts views for the correspondent workspace. Fixtures and dialog panels live in correspondent-overview.js.

const params = new URLSearchParams(window.location.search);
const views = ['desk', 'ledger', 'amounts'];
let layout = views.includes(params.get('view')) ? params.get('view') : 'desk';
let showAmounts = params.get('amounts') !== 'off';
let looseFilter = 'all';
let scanned = new Set();
let scanRun = 0;

const sampleAmounts = { 112: '$3,655.90', 111: '$8,120.00', 110: '$4,102.75', 103: '$8,040.25', 101: '$3,987.20', 99: '$212.40', 514: '$890.00', 408: '$860.00', 315: '$1,284.00' };
Object.values(scenarios).forEach((source) => source.docs.forEach((doc) => { doc.amount ||= sampleAmounts[doc.id]; }));

const amountHistory = {
  'Checking statements': { measure: 'Closing balance', points: [{ m: 'Jun', v: 3420.1 }, { m: 'Jul', v: 3715.45 }, { m: 'Aug', v: 3902 }, { m: 'Sep', v: 4210.55 }, { m: 'Oct', v: 3987.2, doc: 101 }, { m: 'Nov', period: 2, doc: 110 }] },
  'Credit card statements': { measure: 'Amount due', receipts: true, points: [{ m: 'Jun', v: 431.9, paid: true }, { m: 'Jul', v: 455, paid: true }, { m: 'Aug', v: 486.25, paid: true }, { m: 'Sep', v: 512.8, paid: true }, { m: 'Oct', v: 642.1, doc: 108 }, { m: 'Nov', v: 518.4, doc: 109 }] },
  'Annual tax forms': { measure: 'Interest reported', points: [{ m: '2024', v: 168.05 }, { m: '2025', v: 212.4, doc: 99 }, { m: '2026', v: null, note: 'Not in sample' }] },
};

const clip = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.5a1.7 1.7 0 0 1-2.4-2.4L15.5 7"/></svg>';
const money = (value) => `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const toNumber = (amount) => Number(String(amount).replace(/[$,]/g, ''));
const docById = (id) => current.docs.find((doc) => doc.id === id);
const docIndex = (doc) => current.docs.indexOf(doc);
const stamp = (doc) => (showAmounts && doc?.amount ? `<span class="stamp ${doc.kind === 'Receipt' ? 'receipt' : ''}">${escapeText(doc.amount)}</span>` : '');
const looseDocs = () => current.docs.filter((doc) => doc.member === 'Unassigned' && !doc.linkedTo);
const openReceipts = () => looseDocs().filter((doc) => doc.kind === 'Receipt' && !doc.standalone && !doc.nonrecurring);
const linkedReceipts = (series) => current.docs.filter((doc) => doc.linkedTo && docById(doc.linkedTo)?.member === series);
const exactBill = (receipt) => current.docs.find((doc) => doc.kind === 'Statement' && doc.member !== 'Unassigned' && doc.amount === receipt.amount && !current.docs.some((other) => other.linkedTo === doc.id));
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const thumb = (doc) => `<button class="small-thumb" data-preview="${docIndex(doc)}" data-return="overview" aria-label="Preview ${escapeText(doc.title)}">${paper(doc.kind)}${stamp(doc)}</button>`;

// Where the evidence suggests a loose document could go; never applied automatically.
function destination(doc) {
  if (doc.standalone || doc.nonrecurring) return null;
  if (doc.kind === 'Receipt') {
    const bill = exactBill(doc);
    return bill ? { key: bill.member, label: `Same amount as ${bill.title}` } : { key: null, label: 'No bill with this amount' };
  }
  if ([111, 103].includes(doc.id) && current.attentionRows.some((row) => row.panel === 'suggestion')) return { key: 'suggestion', label: 'Possible new savings series' };
  if ([112, 110].includes(doc.id)) return { key: 'Checking statements', label: 'Looks like Checking statements' };
  return { key: null, label: 'No series pattern found' };
}

function todoItems() {
  const items = current.attentionRows.filter((row) => !row.docIds).map((row) => ({
    tone: ['coverage', 'activity'].includes(row.panel) ? 'amber' : 'blue',
    label: row.label, title: row.title, detail: row.detail, action: `<button class="text-button" data-action="${row.panel}">${escapeText(row.action)} →</button>`,
    docs: [docById({ coverage: 110, activity: 101 }[row.panel])].filter(Boolean),
  }));
  const receipts = openReceipts();
  if (receipts.length) {
    const matched = receipts.filter(exactBill).length;
    items.splice(1, 0, { tone: 'amber', label: 'To match', title: `${plural(receipts.length, 'receipt')} not attached to a bill`, detail: matched ? `${matched} with the same amount as a statement` : 'No statement with the same amount', docs: receipts.slice(0, 2), action: '<button class="text-button" data-desk="show-receipts">Match receipts →</button>' });
  }
  const suggestion = current.attentionRows.find((row) => row.docIds);
  if (suggestion) {
    const docs = suggestion.docIds.map(docById).filter((doc) => doc && doc.member === 'Unassigned' && !doc.nonrecurring);
    items.push({ tone: 'blue', label: suggestion.label, title: suggestion.title, detail: `${docs.length} remaining · account ending 1394`, docs, action: `<button class="text-button" data-action="suggestion">${escapeText(suggestion.action)} →</button>` });
  }
  return items.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'amber' ? -1 : 1));
}

function periodState(period, monitored) {
  if (!monitored) return { key: 'off', text: 'Not evaluated' };
  if (period.status === 'Matched') return { key: 'matched', text: 'Matched' };
  if (period.status === 'Missing') return period.candidate ? { key: 'candidate', text: 'Missing · possible match' } : { key: 'missing', text: 'Missing' };
  return { key: 'due', text: 'Not yet due' };
}

const isMonitored = (row) => current.monitoring && row.status !== 'Not monitored';

function seriesHead(row, i) {
  return `<button class="text-button series-name" data-series="${i}">${escapeText(row.name)} →</button>
    <span class="series-meta">${escapeText(row.detail)}${Number.isInteger(row.docCount) ? ` · ${plural(row.docCount, 'document')}` : ''}</span>
    ${badge(current.monitoring ? row.status : 'Monitoring off', current.monitoring ? ({ danger: 'warn', neutral: 'neutral' }[row.tone] || '') : 'neutral')}`;
}

function receiptClip(series) {
  const linked = linkedReceipts(series);
  return linked.length ? `<button class="clip" data-desk="linked" data-series-name="${escapeText(series)}">${clip}${plural(linked.length, 'receipt')}</button>` : '';
}

function deskSeries() {
  const stacks = current.seriesRows.map((row, i) => {
    const latest = docById(row.latestDoc) || current.docs.find((doc) => doc.member === row.name);
    const depth = Math.min(3, Math.max(1, Math.ceil((row.docCount || 1) / 3)));
    const periods = (row.periods || []).map((period, n) => {
      const state = periodState(period, isMonitored(row));
      return `<button class="tick ${state.key}" data-action="period-detail" data-index="${i}" data-from="${n}" aria-label="${escapeText(`${period.label}: ${state.text}`)}" title="${escapeText(`${period.label}: ${state.text}`)}"><i></i><span>${escapeText(period.label.split(' ')[0])}</span></button>`;
    }).join('');
    return `<article class="stack-item" data-destination="${escapeText(row.name)}">
      <div class="stack-wrap"><button class="stack depth-${depth}" data-series="${i}" aria-label="Open ${escapeText(row.name)} series">${'<span class="sheet"></span>'.repeat(depth)}${paper(latest?.kind || 'Document')}${stamp(latest)}</button>${receiptClip(row.name)}</div>
      <div class="stack-copy">${seriesHead(row, i)}<small>Latest ${escapeText(row.latest || 'unknown')}</small></div>
      ${periods ? `<div class="ticks">${periods}</div>` : '<p class="area-note">No schedule, so no periods are evaluated.</p>'}
    </article>`;
  });
  if (current.attentionRows.some((row) => row.panel === 'suggestion')) {
    stacks.push(`<article class="stack-item suggested" data-destination="suggestion">
      <div class="stack-wrap"><button class="stack depth-1" data-action="suggestion" aria-label="Review possible savings series"><span class="sheet"></span>      ${paper('Statement')}${stamp(docById(111))}</button></div>
      <div class="stack-copy"><button class="text-button series-name" data-action="suggestion">Possible savings series →</button><span class="series-meta">Monthly? · 1394</span>${badge('Suggested', 'info')}<small>Nothing is grouped until you assign it.</small></div>
    </article>`);
  }
  return stacks.length ? `<div class="stacks">${stacks.join('')}</div>` : emptySeries();
}

function emptySeries() {
  return `<div class="empty-stack"><span class="ghost" aria-hidden="true"></span><div><strong>No reviewed series</strong><p>${current.status === 'No series expected' ? 'A correspondent-wide no-series decision is recorded; new evidence can be reviewed.' : 'Scan the loose documents or start a series yourself.'}</p><button class="text-button" data-action="analyze">Analyze documents →</button></div></div>`;
}

function ledgerSeries() {
  if (!current.seriesRows.length) return emptySeries();
  return current.seriesRows.map((row, i) => {
    const cells = (row.periods || []).map((period, n) => {
      const state = periodState(period, isMonitored(row));
      const doc = docById(period.doc || (state.key === 'candidate' ? period.candidate : null));
      const receipt = current.docs.find((entry) => entry.linkedTo && entry.linkedTo === period.doc);
      return `<div class="cell ${state.key}"><button data-action="period-detail" data-index="${i}" data-from="${n}" aria-label="${escapeText(`${row.name}, ${period.label}: ${state.text}`)}">
        <span class="cell-label">${escapeText(period.label)}</span><span class="slot">${state.key === 'matched' || state.key === 'candidate' ? `${paper(doc?.kind || (row.kind === 'Annual' || /tax/i.test(row.name) ? 'Tax form' : 'Statement'))}${stamp(doc)}` : ''}</span><span class="cell-state">${escapeText(state.text)}</span></button>
        ${receipt ? `<button class="clip" data-preview="${docIndex(receipt)}" data-return="overview">${clip}Receipt</button>` : ''}</div>`;
    }).join('');
    return `<article class="ledger-row" data-destination="${escapeText(row.name)}"><div class="ledger-head">${seriesHead(row, i)}</div><div class="cells">${cells || '<p class="area-note">No schedule, so no periods are evaluated.</p>'}</div></article>`;
  }).join('');
}

function looseRow(doc) {
  const receipt = doc.kind === 'Receipt';
  const target = destination(doc);
  let state = '';
  let actions = '';
  if (doc.nonrecurring) state = badge('Not recurring', 'neutral');
  else if (doc.standalone) { state = badge('Standalone · no bill expected', 'neutral'); actions = `<button class="text-button" data-desk="unstandalone" data-doc-id="${doc.id}">Undo</button>`; }
  else if (receipt) { state = badge('To match', 'warn'); actions = `<button class="text-button" data-desk="link" data-doc-id="${doc.id}">Link to a bill</button><button class="text-button" data-desk="standalone" data-doc-id="${doc.id}">Mark standalone</button>`; }
  return `<article class="loose-row" data-doc="${doc.id}">${thumb(doc)}
    <div class="row-copy"><strong>${escapeText(doc.title)}</strong><small>${escapeText(doc.date)} · ${escapeText(doc.kind)}</small>
    ${state || actions ? `<div class="loose-actions">${state}${actions}</div>` : ''}
    ${scanned.has(doc.id) && target ? `<p class="found ${target.key ? '' : 'none'}">${escapeText(target.label)}</p>` : ''}</div></article>`;
}

function renderLoose() {
  const all = looseDocs();
  const groups = { all, receipts: openReceipts(), series: all.filter((doc) => ['suggestion', 'Checking statements'].includes(destination(doc)?.key) && doc.kind !== 'Receipt') };
  if (!groups[looseFilter]?.length) looseFilter = 'all';
  const labels = { all: 'All', receipts: 'Receipts to match', series: 'Might belong to a series' };
  $('loose-count').textContent = all.length;
  $('loose-filters').innerHTML = Object.keys(labels).filter((key) => key === 'all' || groups[key].length).map((key) => `<button data-desk="filter" data-filter="${key}" aria-pressed="${looseFilter === key}">${labels[key]} <span>${groups[key].length}</span></button>`).join('');
  $('documents-list').innerHTML = groups[looseFilter].length ? groups[looseFilter].map(looseRow).join('') : '<p class="empty">No loose documents in this sample.</p>';
}

function insight(row, history, values) {
  if (values.length < 2) return 'Not enough amounts to compare.';
  const [previous, last] = values.slice(-2);
  const change = last.v - previous.v;
  const average = values.reduce((sum, point) => sum + point.v, 0) / values.length;
  return `${last.m} is <strong>${money(Math.abs(change))} ${change < 0 ? 'lower' : 'higher'}</strong> than ${previous.m}. Average of the ${values.length} amounts shown: ${money(average)}.`;
}

function renderAmounts() {
  const charts = current.seriesRows.filter((row) => amountHistory[row.name]).map((row) => {
    const history = amountHistory[row.name];
    const points = history.points.map((point) => {
      if (point.period === undefined) return point;
      const matched = row.periods?.[point.period]?.status === 'Matched';
      return { ...point, v: matched ? toNumber(docById(point.doc).amount) : null, doc: matched ? point.doc : null, note: 'No statement' };
    });
    const values = points.filter((point) => Number.isFinite(point.v));
    const max = Math.max(...values.map((point) => point.v));
    const columns = points.map((point) => {
      const doc = point.doc ? docById(point.doc) : null;
      const linked = doc && current.docs.find((entry) => entry.linkedTo === doc.id);
      const possible = doc && openReceipts().find((entry) => entry.amount === doc.amount);
      let receipt = '';
      if (history.receipts) receipt = point.paid || linked ? `<span class="slip">${clip}Receipt</span>` : possible ? `<button class="slip open" data-desk="link" data-doc-id="${possible.id}">Receipt?</button>` : '<span class="slip none">No receipt</span>';
      const body = Number.isFinite(point.v) ? `<span class="value">${money(point.v)}</span><span class="bar" style="height:${Math.round(24 + (96 * point.v) / max)}px"></span>` : `<span class="value muted">${escapeText(point.note)}</span><span class="bar empty-bar"></span>`;
      return `<div class="column">${doc ? `<button class="bar-button" data-preview="${docIndex(doc)}" data-return="overview" aria-label="Preview ${escapeText(doc.title)}, ${escapeText(doc.amount)}">${body}</button>` : `<div class="bar-button">${body}</div>`}<span class="month">${escapeText(point.m)}</span>${receipt}</div>`;
    }).join('');
    return `<article class="chart"><div class="chart-head"><h3>${escapeText(row.name)}</h3><span class="series-meta">${escapeText(history.measure)}</span></div><p class="insight">${insight(row, history, values)}</p><div class="columns">${columns}</div></article>`;
  }).join('');
  $('amounts-view').innerHTML = `${charts || '<div class="chart"><h3>No series to compare</h3><p class="insight">Amounts are compared within a reviewed series. Loose documents still show their amounts on the Desk.</p></div>'}<p class="area-note">Proposed: amounts read from each document. Check the page before relying on one; a receipt does not by itself confirm payment. Older months are illustrative and have no sample page.</p>`;
}

function render() {
  current = scenarios[$('scenario').value];
  renderContext();
  const items = todoItems();
  $('attention-count').textContent = items.length;
  $('attention-list').innerHTML = items.length ? items.map((item) => `<article class="todo-item ${item.tone}">
    <div class="todo-thumbs">${item.docs.map(thumb).join('') || `<span class="todo-link">${clip}</span>`}</div>
    <div class="row-copy"><span class="todo-label">${escapeText(item.label)}</span><strong>${escapeText(item.title)}</strong><small>${escapeText(item.detail)}</small>${item.action}</div></article>`).join('') : '<p class="empty">Nothing to do here. Coverage is only assessed for eligible monitored schedules.</p>';
  $('series-heading-count').textContent = current.series;
  $('workspace').dataset.layout = layout;
  $('workspace').hidden = layout === 'amounts';
  $('amounts-view').hidden = layout !== 'amounts';
  $('period-legend').hidden = !current.seriesRows.length;
  $('series-list').innerHTML = layout === 'ledger' ? ledgerSeries() : deskSeries();
  renderLoose();
  if (layout === 'amounts') renderAmounts();
  document.querySelectorAll('[data-view]').forEach((button) => button.setAttribute('aria-pressed', String(button.dataset.view === layout)));
  $('amount-toggle').checked = showAmounts;
  $('amount-toggle').closest('label').hidden = layout === 'amounts';
}

function stopScan() {
  scanRun += 1;
  document.querySelectorAll('.scanning, .receiving').forEach((node) => node.classList.remove('scanning', 'receiving'));
  document.querySelectorAll('.flyer').forEach((node) => node.remove());
  $('scan-status').hidden = true;
}

function setScanStatus(text, done) {
  $('scan-status').hidden = false;
  $('scan-text').textContent = text;
  $('scan-stop').textContent = done ? 'Clear results' : 'Stop';
}

async function scan() {
  stopScan();
  if ($('panel').open) $('panel').close();
  if (layout === 'amounts') layout = 'desk';
  looseFilter = 'all';
  scanned = new Set();
  showAmounts = true;
  render();
  const run = scanRun;
  // ?motion=on lets a reviewer preview the animation despite an OS reduced-motion setting.
  const forced = new URLSearchParams(window.location.search).get('motion') === 'on';
  document.documentElement.dataset.motion = forced ? 'on' : '';
  const still = !forced && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  // Reduced motion still reveals results one at a time; only the movement is dropped.
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const docs = looseDocs().filter((doc) => destination(doc));
  if (!docs.length) return setScanStatus('No loose documents to read in this example.', true);
  $('documents').scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'nearest' });
  for (const [n, doc] of docs.entries()) {
    const row = document.querySelector(`.loose-row[data-doc="${doc.id}"]`);
    setScanStatus(`Example scan: reading ${n + 1} of ${docs.length} · ${doc.title}`);
    row.classList.add('scanning');
    await pause(650);
    if (run !== scanRun) return;
    scanned.add(doc.id);
    const target = destination(doc);
    row.outerHTML = looseRow(doc);
    const home = target.key && [...document.querySelectorAll('[data-destination]')].find((node) => node.dataset.destination === target.key);
    if (home && !still) {
      const from = document.querySelector(`.loose-row[data-doc="${doc.id}"] .paper`);
      const start = from.getBoundingClientRect();
      const end = (home.querySelector('.stack .paper') || home).getBoundingClientRect();
      const flyer = from.cloneNode(true);
      flyer.classList.add('flyer');
      Object.assign(flyer.style, { left: `${start.left}px`, top: `${start.top}px`, width: `${start.width}px`, height: `${start.height}px` });
      document.body.append(flyer);
      await flyer.animate([{ transform: 'none', opacity: 1 }, { transform: `translate(${end.left - start.left}px, ${end.top - start.top}px) rotate(6deg) scale(1.4)`, opacity: 0.25 }], { duration: 520, easing: 'cubic-bezier(.22,1,.36,1)' }).finished;
      flyer.remove();
      if (run !== scanRun) return;
    }
    home?.classList.add('receiving');
  }
  const placed = docs.filter((doc) => destination(doc).key).length;
  setScanStatus(`Example scan finished: ${placed} of ${plural(docs.length, 'loose document')} have a suggested home. Nothing was moved.`, true);
}

function showLinkPanel(receipt) {
  const bills = current.docs.filter((doc) => doc.kind === 'Statement' && doc.member !== 'Unassigned' && !current.docs.some((other) => other.linkedTo === doc.id))
    .sort((a, b) => Number(b.amount === receipt.amount) - Number(a.amount === receipt.amount));
  openPanel('Link receipt to a bill', `<p>${escapeText(receipt.title)} · ${escapeText(receipt.date)} · ${escapeText(receipt.amount)}</p>
    <div class="panel-box">${bills.map((bill) => `<div class="mini-doc">${thumb(bill)}<div class="mini-doc-copy"><strong>${escapeText(bill.title)}</strong><small>${escapeText(bill.date)} · ${escapeText(bill.amount || 'No amount')} · ${escapeText(bill.member)}</small></div>${bill.amount === receipt.amount ? badge('Same amount', 'info') : ''}<button class="button" data-desk="link-apply" data-doc-id="${receipt.id}" data-bill="${bill.id}">Link</button></div>`).join('') || '<p>No unlinked statements in this sample.</p>'}</div>
    <p>A matching amount is a clue, not proof. Linking keeps the two documents together; it does not record a payment, complete an action or confirm a period.</p>
    <button class="button" data-desk="standalone" data-doc-id="${receipt.id}">No bill expected: mark standalone</button>`);
}

function showLinkedPanel(series) {
  openPanel(`Receipts · ${series}`, linkedReceipts(series).map((receipt) => {
    const bill = docById(receipt.linkedTo);
    return `<div class="mini-doc">${thumb(receipt)}<div class="mini-doc-copy"><strong>${escapeText(receipt.title)}</strong><small>${escapeText(receipt.amount)} · linked to ${escapeText(bill.title)}</small></div><button class="text-button" data-desk="unlink" data-doc-id="${receipt.id}">Unlink</button></div>`;
  }).join(''));
}

function announce(text) { $('loose-feedback').textContent = text; }

document.addEventListener('click', (event) => {
  const button = event.target.closest('button');
  if (!button) return;
  if (button.dataset.view) {
    stopScan();
    layout = button.dataset.view;
    const url = new URL(window.location.href);
    url.searchParams.set('view', layout);
    window.history.replaceState(null, '', url);
    return render();
  }
  const action = button.dataset.desk;
  if (!action) return;
  const doc = docById(Number(button.dataset.docId));
  if (action === 'scan') return scan();
  if (action === 'scan-stop') { scanned = new Set(); stopScan(); return render(); }
  if (action === 'filter') { stopScan(); looseFilter = button.dataset.filter; return renderLoose(); }
  if (action === 'show-receipts') {
    stopScan();
    if (layout === 'amounts') layout = 'desk';
    looseFilter = 'receipts';
    render();
    $('documents').scrollIntoView({ block: 'start' });
    return $('loose-filters').querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
  }
  if (action === 'link') return showLinkPanel(doc);
  if (action === 'linked') return showLinkedPanel(button.dataset.seriesName);
  stopScan();
  if (action === 'link-apply') { doc.linkedTo = Number(button.dataset.bill); doc.standalone = false; }
  if (action === 'unlink') delete doc.linkedTo;
  if (action === 'standalone') doc.standalone = true;
  if (action === 'unstandalone') doc.standalone = false;
  if ($('panel').open) $('panel').close();
  render();
  announce({ 'link-apply': 'Receipt linked in this example and clipped to its bill. No payment or action status changed.', unlink: 'Receipt unlinked in this example.', standalone: 'Marked standalone: no bill expected. You can undo this.', unstandalone: 'Receipt is back in “to match”.' }[action]);
});
$('amount-toggle').addEventListener('change', (event) => { stopScan(); showAmounts = event.target.checked; render(); });
$('scenario').addEventListener('change', () => { stopScan(); scanned = new Set(); looseFilter = 'all'; announce(''); });
$('scenario').addEventListener('change', render);
render();
