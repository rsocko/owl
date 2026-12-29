'use strict';

// Desk, Ledger and Amounts views for the correspondent workspace. Fixtures and dialog panels live in correspondent-overview.js.

const params = new URLSearchParams(window.location.search);
const views = ['desk', 'ledger', 'amounts'];
let layout = views.includes(params.get('view')) ? params.get('view') : 'desk';
let showAmounts = params.get('amounts') !== 'off';
let looseFilter = 'all';
let scanned = new Set();
let scanRun = 0;
let loosePage = 0;
let showAllTodo = false;
const PAGE_SIZE = 6;
const TODO_LIMIT = 6;

const sampleAmounts = { 112: '$3,655.90', 111: '$8,120.00', 110: '$4,102.75', 103: '$8,040.25', 101: '$3,987.20', 99: '$212.40', 514: '$890.00', 408: '$860.00', 315: '$1,284.00' };
Object.values(scenarios).forEach((source) => source.docs.forEach((doc) => { doc.amount ||= sampleAmounts[doc.id]; }));

const amountHistory = {
  'Checking statements': { measure: 'Closing balance', points: [{ m: 'Jun', v: 3420.1 }, { m: 'Jul', v: 3715.45, unread: true }, { m: 'Aug', v: 3902 }, { m: 'Sep', v: 4210.55 }, { m: 'Oct', v: 3987.2, doc: 101 }, { m: 'Nov', period: 2, doc: 110 }] },
  'Credit card statements': { measure: 'Amount due', receipts: true, points: [{ m: 'Jun', v: 431.9, paid: true }, { m: 'Jul', v: 455, paid: true }, { m: 'Aug', v: 486.25, paid: true, unread: true }, { m: 'Sep', v: 512.8, paid: true }, { m: 'Oct', v: 642.1, doc: 108 }, { m: 'Nov', v: 518.4, doc: 109 }] },
  'Annual tax forms': { measure: 'Interest reported', points: [{ m: '2024', v: 168.05 }, { m: '2025', v: 212.4, doc: 99 }, { m: '2026', v: null, note: 'Not in sample' }] },
};

const clip = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21 11-8.5 8.5a5 5 0 0 1-7-7L14 4a3.3 3.3 0 0 1 4.7 4.7l-8.6 8.5a1.7 1.7 0 0 1-2.4-2.4L15.5 7"/></svg>';
const download = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v11m0 0 4.5-4.5M12 15l-4.5-4.5M5 20h14"/></svg>';
// ?motion=on lets a reviewer preview the animation despite an OS reduced-motion setting.
const forcedMotion = params.get('motion') === 'on';
const reducedMotion = () => !forcedMotion && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const money = (value) => `$${value.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
const toNumber = (amount) => Number(String(amount).replace(/[$,]/g, ''));
const docById = (id) => current.docs.find((doc) => doc.id === id);
const docIndex = (doc) => current.docs.indexOf(doc);
function stamp(doc) {
  if (!showAmounts || !doc) return '';
  if (doc.unread) return '<span class="stamp unread">Not read</span>';
  return doc.amount ? `<span class="stamp ${doc.kind === 'Receipt' ? 'receipt' : ''}">${escapeText(doc.amount)}</span>` : '';
}
const openTodo = (doc) => doc?.todo && !doc.todo.done;
const paidMark = (doc) => (doc?.todo?.type === 'PAY' && doc.todo.done ? `<span class="paid ${doc.todo.fresh ? 'fresh' : ''}">Paid</span>` : '');
const todoText = (doc) => (doc.todo.type === 'PAY' ? `Pay ${doc.amount} by ${doc.todo.due}` : `${doc.todo.text}${doc.todo.due ? ` by ${doc.todo.due}` : ''}`);
// The marker on a document; every marker leads back to the one To do entry.
const flag = (doc) => (openTodo(doc) ? `<button class="flag ${doc.todo.type === 'PAY' ? 'pay' : ''}" data-desk="goto" data-doc-id="${doc.id}">${escapeText(todoText(doc))}</button>` : '');
function actionLine(doc) {
  if (!doc.todo) return '';
  if (doc.todo.done) return `<div class="panel-box action-line"><strong>${doc.todo.type === 'PAY' ? 'Marked paid' : 'Done'}</strong><button class="text-button" data-desk="reopen" data-doc-id="${doc.id}">Undo</button></div>`;
  return `<div class="panel-box action-line"><strong>${escapeText(todoText(doc))}</strong><button class="button" data-desk="done" data-doc-id="${doc.id}">${doc.todo.type === 'PAY' ? 'Mark paid' : 'Mark done'}</button></div>`;
}
const looseDocs = () => current.docs.filter((doc) => doc.member === 'Unassigned' && !doc.linkedTo);
const openReceipts = () => looseDocs().filter((doc) => doc.kind === 'Receipt' && !doc.standalone && !doc.nonrecurring);
const linkedReceipts = (series) => current.docs.filter((doc) => doc.linkedTo && docById(doc.linkedTo)?.member === series);
const exactBill = (receipt) => (receipt.amount ? current.docs.find((doc) => doc.kind === 'Statement' && doc.member !== 'Unassigned' && doc.amount === receipt.amount && !current.docs.some((other) => other.linkedTo === doc.id)) : undefined);
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;
const thumb = (doc) => `<button class="small-thumb" data-preview="${docIndex(doc)}" data-return="overview" aria-label="Preview ${escapeText(doc.title)}">${paper(doc.kind)}${paidMark(doc)}${stamp(doc)}</button>`;

// Where the evidence suggests a loose document could go; never applied automatically.
function destination(doc) {
  if (doc.standalone || doc.nonrecurring || doc.member !== 'Unassigned') return null;
  if (doc.kind === 'Receipt') {
    const bill = exactBill(doc);
    return bill ? { key: bill.member, label: `Same amount as ${bill.title}` } : { key: null, label: 'No bill with this amount' };
  }
  if ([111, 103].includes(doc.id) && current.attentionRows.some((row) => row.panel === 'suggestion')) return { key: 'suggestion', label: 'Possible new savings series' };
  if ([112, 110].includes(doc.id)) return { key: 'Checking statements', label: 'Looks like Checking statements' };
  return { key: null, label: 'No series pattern found' };
}

const TODO_LABELS = { PAY: 'Pay', SHARE: 'Share', REVIEW: 'Review' };
const canDownload = (row) => row.acquisition?.channel === 'portal_manual' && row.acquisition?.mode === 'pull';
const textButton = (attributes, label) => `<button class="text-button" ${attributes}>${escapeText(label)}</button>`;

// One list for everything that needs a person: document actions, expected statements and reviews.
function todoItems() {
  const items = [];
  current.docs.filter(openTodo).forEach((doc) => {
    const pay = doc.todo.type === 'PAY';
    const linked = current.docs.find((entry) => entry.linkedTo === doc.id);
    const possible = pay && !linked && openReceipts().find((entry) => entry.amount === doc.amount);
    const evidence = linked ? ' · receipt linked for this amount' : possible ? ' · a receipt shows the same amount' : '';
    items.push({
      id: `doc-${doc.id}`, rank: pay ? 0 : 4, tone: pay ? 'amber' : 'blue', label: TODO_LABELS[doc.todo.type] || 'Task', title: pay ? doc.title : doc.todo.text,
      detail: pay ? `${doc.amount} due ${doc.todo.due}${evidence}` : `${doc.title}${doc.todo.due ? ` · by ${doc.todo.due}` : ''}`,
      docs: [doc, linked || possible].filter(Boolean),
      action: textButton(`data-desk="done" data-doc-id="${doc.id}"`, pay ? 'Mark paid' : 'Mark done') + (possible ? textButton(`data-desk="link" data-doc-id="${possible.id}"`, 'Link receipt') : ''),
    });
  });
  current.seriesRows.forEach((row, i) => (row.periods || []).forEach((period, n) => {
    if (period.status !== 'Due now' || !isMonitored(row)) return;
    const candidate = docById(period.candidate);
    const name = `${period.label.split(' ')[0]} ${row.name.toLowerCase().replace(/statements$/, 'statement')}`;
    items.push(candidate
      ? { id: `period-${i}-${n}`, rank: 3, tone: 'amber', label: 'Possible match', title: `${name} may already be here`, detail: 'Confirm it covers this month', docs: [candidate], action: textButton(`data-action="period-detail" data-index="${i}" data-from="${n}"`, 'Review match') }
      : { id: `period-${i}-${n}`, rank: 2, tone: 'amber', label: canDownload(row) ? 'Ready to download' : 'Expected now', title: name, detail: canDownload(row) ? 'Should be on the website by now, going by its schedule' : 'In its receipt window', docs: [], action: textButton(`data-desk="get" data-index="${i}" data-from="${n}"`, canDownload(row) ? 'Get statement' : 'Add statement') });
  }));
  current.attentionRows.filter((row) => !row.docIds).forEach((row) => items.push({
    id: row.panel, rank: row.panel === 'coverage' ? 1 : 6, tone: row.panel === 'coverage' ? 'red' : 'blue',
    label: row.label, title: row.title, detail: row.detail, action: textButton(`data-action="${row.panel}"`, row.action),
    docs: [docById({ coverage: 110, activity: 101 }[row.panel])].filter(Boolean),
  }));
  const receipts = openReceipts();
  if (receipts.length) {
    const matched = receipts.filter(exactBill).length;
    items.push({ id: 'receipts', rank: 5, tone: 'blue', label: 'To match', title: `${plural(receipts.length, 'receipt')} not attached to a bill`, detail: matched ? `${matched} with the same amount as a statement` : 'No statement with the same amount', docs: receipts.slice(0, 2), action: textButton('data-desk="show-receipts"', 'Match receipts') });
  }
  const suggestion = current.attentionRows.find((row) => row.docIds);
  if (suggestion) {
    const docs = suggestion.docIds.map(docById).filter((doc) => doc && doc.member === 'Unassigned' && !doc.nonrecurring);
    items.push({ id: 'suggestion', rank: 7, tone: 'blue', label: suggestion.label, title: suggestion.title, detail: `${docs.length} remaining · account ending 1394`, docs, action: textButton('data-action="suggestion"', suggestion.action) });
  }
  return items.sort((a, b) => a.rank - b.rank);
}

// Colour says where a period stands in time; hatching says a document might already cover it.
function periodState(period, monitored) {
  if (!monitored) return { key: 'off', text: 'Not evaluated' };
  if (period.status === 'Matched') return { key: 'matched', text: 'Matched' };
  if (period.status === 'Upcoming') return { key: 'upcoming', text: 'Upcoming' };
  const base = period.status === 'Missing' ? { key: 'missing', text: 'Missing' } : { key: 'due', text: 'Due now' };
  return period.candidate ? { key: `${base.key} candidate`, text: `${base.text} · possible match`, possible: true } : base;
}

const isMonitored = (row) => current.monitoring && row.status !== 'Not monitored';

// The chosen series' state for a suggested YYYY-MM, so assigning uses the same colours as coverage.
function periodChip(row, value) {
  if (!row) return '';
  const [year, month] = value.split('-');
  const label = `${new Date(year, month - 1).toLocaleString('en-US', { month: 'short' })} ${year}`;
  const period = row.periods?.find((item) => item.label === label);
  if (!period) return '';
  const state = periodState(period, isMonitored(row));
  return `<span class="period-chip ${state.key}">${state.text}</span>`;
}

function seriesHead(row, i) {
  return `<button class="text-button series-name" data-series="${i}">${escapeText(row.name)} →</button>
    <span class="series-meta">${escapeText(row.detail)}${Number.isInteger(row.docCount) ? ` · ${plural(row.docCount, 'document')}` : ''}</span>
    ${badge(current.monitoring ? row.status : 'Monitoring off', current.monitoring ? ({ danger: 'danger', neutral: 'neutral' }[row.tone] || '') : 'neutral')}`;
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
      const doc = docById(period.doc);
      const note = `${period.label}: ${state.text}${openTodo(doc) ? `. ${todoText(doc)}` : ''}`;
      return `<button class="tick ${state.key}" data-action="period-detail" data-index="${i}" data-from="${n}" aria-label="${escapeText(note)}" title="${escapeText(note)}"><b>${openTodo(doc) ? (doc.todo.type === 'PAY' ? '$' : '!') : ''}</b><i></i><span>${escapeText(period.label.split(' ')[0])}</span></button>`;
    }).join('');
    const pending = current.docs.find((doc) => doc.member === row.name && openTodo(doc));
    const ready = (row.periods || []).findIndex((period) => period.status === 'Due now' && !period.candidate);
    const directive = ready >= 0 && isMonitored(row) ? `<button class="flag ready" data-desk="get" data-index="${i}" data-from="${ready}">${canDownload(row) ? 'Ready to download' : 'Expected now'}: ${escapeText(row.periods[ready].label)}</button>` : '';
    return `<article class="stack-item" data-destination="${escapeText(row.name)}">
      <div class="stack-wrap"><button class="stack depth-${depth}" data-series="${i}" aria-label="Open ${escapeText(row.name)} series">${'<span class="sheet"></span>'.repeat(depth)}      ${paper(latest?.kind || 'Document')}${paidMark(latest)}${stamp(latest)}</button>${receiptClip(row.name)}</div>
            <div class="stack-copy">${seriesHead(row, i)}<small>Latest ${escapeText(row.latest || 'unknown')}</small>${flag(pending)}${directive}</div>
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
      const doc = docById(period.doc || (state.possible ? period.candidate : null));
      const receipt = current.docs.find((entry) => entry.linkedTo && entry.linkedTo === period.doc);
      const ready = state.key === 'due' ? `<button class="flag ready" data-desk="get" data-index="${i}" data-from="${n}">${canDownload(row) ? 'Download' : 'Add'}</button>` : '';
      return `<div class="cell ${state.key}"><div class="ledge">${state.possible ? '' : flag(docById(period.doc))}${ready}</div><button data-action="period-detail" data-index="${i}" data-from="${n}" aria-label="${escapeText(`${row.name}, ${period.label}: ${state.text}`)}">
        <span class="cell-label">${escapeText(period.label)}</span><span class="slot">${state.key === 'matched' || state.possible ? `${paper(doc?.kind || (/tax/i.test(row.name) ? 'Tax form' : 'Statement'))}${paidMark(doc)}${stamp(doc)}` : ''}</span><span class="cell-state">${escapeText(state.text)}</span></button>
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
    ${state || actions || openTodo(doc) ? `<div class="loose-actions">${flag(doc)}${state}${actions}</div>` : ''}
    ${scanned.has(doc.id) && target ? `<p class="found ${target.key ? '' : 'none'}">${escapeText(target.label)}</p>` : ''}</div></article>`;
}

function renderLoose() {
  const all = looseDocs();
  const groups = { all, receipts: openReceipts(), series: all.filter((doc) => ['suggestion', 'Checking statements'].includes(destination(doc)?.key) && doc.kind !== 'Receipt'), unread: all.filter((doc) => doc.unread) };
  if (!groups[looseFilter]?.length) looseFilter = 'all';
  const labels = { all: 'All', receipts: 'Receipts to match', series: 'Might belong to a series', unread: 'Not read' };
  $('loose-count').textContent = all.length;
  $('loose-filters').innerHTML = Object.keys(labels).filter((key) => key === 'all' || groups[key].length).map((key) => `<button data-desk="filter" data-filter="${key}" aria-pressed="${looseFilter === key}">${labels[key]} <span>${groups[key].length}</span></button>`).join('')
    + (looseFilter === 'unread' ? textButton('data-desk="read-loose"', `Read these ${groups.unread.length}`) : '');
  const kinds = [...new Set(all.map((doc) => doc.kind))].sort();
  const kind = kinds.includes($('loose-kind').value) ? $('loose-kind').value : '';
  $('loose-kind').innerHTML = `<option value="">All types</option>${kinds.map((entry) => `<option ${entry === kind ? 'selected' : ''}>${escapeText(entry)}</option>`).join('')}`;
  const query = $('loose-search').value.trim().toLowerCase();
  const found = groups[looseFilter].filter((doc) => (!kind || doc.kind === kind) && `${doc.title} ${doc.date} ${doc.amount || ''}`.toLowerCase().includes(query));
  const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
  loosePage = Math.min(loosePage, pages - 1);
  const first = loosePage * PAGE_SIZE;
  $('documents-list').innerHTML = found.length ? found.slice(first, first + PAGE_SIZE).map(looseRow).join('') : `<p class="empty">${all.length ? 'Nothing matches these filters.' : 'No loose documents in this sample.'}</p>`;
  $('loose-pager').hidden = found.length <= PAGE_SIZE;
  $('loose-pager').innerHTML = `<button class="button" data-desk="page" data-step="-1" ${loosePage ? '' : 'disabled'}>Previous</button><span>${first + 1}–${Math.min(found.length, first + PAGE_SIZE)} of ${found.length}</span><button class="button" data-desk="page" data-step="1" ${loosePage < pages - 1 ? '' : 'disabled'}>Next</button>`;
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
      if (point.unread) return { ...point, v: null, note: 'Not read' };
      if (point.period === undefined) return point;
      const matched = row.periods?.[point.period]?.status === 'Matched';
      return { ...point, v: matched ? toNumber(docById(point.doc).amount) : null, doc: matched ? point.doc : null, note: 'No statement' };
    });
    const unread = points.filter((point) => point.unread).length;
    const values = points.filter((point) => Number.isFinite(point.v));
    const max = Math.max(...values.map((point) => point.v));
    const columns = points.map((point) => {
      const doc = point.doc ? docById(point.doc) : null;
      const linked = doc && current.docs.find((entry) => entry.linkedTo === doc.id);
      const possible = doc && openReceipts().find((entry) => entry.amount === doc.amount);
      let receipt = '';
      if (history.receipts) receipt = point.paid || linked ? `<span class="slip">${clip}Receipt</span>` : possible ? `<button class="slip open" data-desk="link" data-doc-id="${possible.id}">Receipt?</button>` : '<span class="slip none">No receipt</span>';
      const body = Number.isFinite(point.v) ? `<span class="value">${money(point.v)}</span><span class="bar" style="height:${Math.round(24 + (96 * point.v) / max)}px"></span>` : `<span class="value muted">${escapeText(point.note)}</span><span class="bar ${point.unread ? 'unread-bar' : 'empty-bar'}">${point.unread ? '?' : ''}</span>`;
      return `<div class="column" data-point="${escapeText(`${row.name}|${point.m}`)}">${doc ? `<button class="bar-button" data-preview="${docIndex(doc)}" data-return="overview" aria-label="Preview ${escapeText(doc.title)}, ${escapeText(doc.amount)}">${body}</button>` : `<div class="bar-button">${body}</div>`}<span class="month">${escapeText(point.m)}</span>${receipt}${flag(doc)}${paidMark(doc) ? '<span class="slip">Paid</span>' : ''}</div>`;
    }).join('');
    const gap = unread ? `<p class="unread-note">${plural(unread, 'month')} not read yet, so left out of the average. ${textButton(`data-desk="read-series" data-series-name="${escapeText(row.name)}"`, `Read ${plural(unread, 'amount')}`)}</p>` : '';
    return `<article class="chart"><div class="chart-head"><h3>${escapeText(row.name)}</h3><span class="series-meta">${escapeText(history.measure)}</span></div><p class="insight">${insight(row, history, values)}</p>${gap}<div class="columns">${columns}</div></article>`;
  }).join('');
  $('amounts-view').innerHTML = `${charts || '<div class="chart"><h3>No series to compare</h3><p class="insight">Amounts are compared within a reviewed series. Loose documents still show their amounts on the Desk.</p></div>'}<p class="area-note">Proposed: amounts read from each document. Check the page before relying on one; a receipt does not by itself confirm payment. Older months are illustrative and have no sample page.</p>`;
}

function renderTodo() {
  const items = todoItems();
  const shown = showAllTodo ? items : items.slice(0, TODO_LIMIT);
  $('attention-count').textContent = items.length;
  $('attention-list').innerHTML = items.length ? shown.map((item) => `<article class="todo-item ${item.tone}" data-todo="${item.id}">
    <div class="todo-thumbs">${item.docs.map(thumb).join('') || `<span class="todo-link">${item.id.startsWith('period-') ? download : clip}</span>`}</div>
    <div class="row-copy"><span class="todo-label">${escapeText(item.label)}</span><strong>${escapeText(item.title)}</strong><small>${escapeText(item.detail)}</small><div class="todo-actions">${item.action}</div></div></article>`).join('') : '<p class="empty">Nothing to do here. Coverage is only assessed for eligible monitored schedules.</p>';
  $('todo-more').hidden = items.length <= TODO_LIMIT;
  $('todo-more').textContent = showAllTodo ? 'Show fewer' : `Show ${items.length - TODO_LIMIT} more`;
}

function render() {
  current = scenarios[$('scenario').value];
  renderContext();
  renderTodo();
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
  document.querySelectorAll('.scanning, .receiving, .highlight').forEach((node) => node.classList.remove('scanning', 'receiving', 'highlight'));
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
  scanned = new Set();
  showAmounts = true;
  render();
  const run = scanRun;
  const still = reducedMotion();
  const docs = [...document.querySelectorAll('.loose-row')].map((row) => docById(Number(row.dataset.doc))).filter(destination);
  if (!docs.length) return setScanStatus('No loose documents on this page need a home.', true);
  $('documents').scrollIntoView({ behavior: still ? 'auto' : 'smooth', block: 'nearest' });
  for (const [n, doc] of docs.entries()) {
    const row = document.querySelector(`.loose-row[data-doc="${doc.id}"]`);
    setScanStatus(`Example scan: reading ${n + 1} of ${docs.length} · ${doc.title}`);
    row.classList.add('scanning');
    await pause(650);
    if (run !== scanRun) return;
    scanned.add(doc.id);
    doc.unread = false;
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
  renderLoose();
  setScanStatus(`Example finished: ${placed} of the ${plural(docs.length, 'document')} on this page have a suggested home. Nothing was moved.`, true);
}

// Reading an amount is separate from filing: it fills in values and changes nothing else.
async function readAmounts(targets) {
  stopScan();
  const run = scanRun;
  for (const [n, target] of targets.entries()) {
    setScanStatus(`Example: reading ${n + 1} of ${targets.length} · ${target.name}`);
    document.querySelector(target.selector)?.classList.add('scanning');
    await pause(650);
    if (run !== scanRun) return;
    target.read();
    render();
  }
  setScanStatus(`Example finished: ${plural(targets.length, 'document')} read. A document with no amount shows none.`, true);
}

function getStatement(row, period) {
  openPanel(`Get ${period.label} · ${row.name}`, `<p>${canDownload(row) ? 'Going by its schedule, this statement should be on the website. OWL has not checked the website.' : 'This period is in its receipt window.'}</p>
    <div class="panel-box"><p><strong>1.</strong> Download it from the bank’s website.</p><p><strong>2.</strong> Upload it, or pick it if it is already in your documents.</p><button class="button primary" data-demo="Example only: no website was opened.">Open website</button><button class="button" data-demo="Example only: nothing was uploaded.">Upload</button><button class="button" data-action="unassigned">Add from documents</button></div>
    <div class="panel-box"><strong>Fetch automatically ${badge('Proposed', 'neutral')}</strong><p>Once a connector exists, this step would run on its own and only ask when it fails.</p></div><p class="feedback" id="feedback" role="status"></p>`);
}

function goToTodo(id) {
  if ($('panel').open) $('panel').close();
  showAllTodo = true;
  renderTodo();
  const item = document.querySelector(`[data-todo="${id}"]`);
  if (!item) return;
  item.classList.add('highlight');
  item.scrollIntoView({ block: 'center' });
  item.querySelector('.todo-actions button')?.focus({ preventScroll: true });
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
  if (action === 'filter') { stopScan(); looseFilter = button.dataset.filter; loosePage = 0; return renderLoose(); }
  if (action === 'page') { stopScan(); loosePage += Number(button.dataset.step); return renderLoose(); }
  if (action === 'todo-more') { showAllTodo = !showAllTodo; return renderTodo(); }
  if (action === 'goto') return goToTodo(`doc-${button.dataset.docId}`);
  if (action === 'get') { const row = current.seriesRows[Number(button.dataset.index)]; return getStatement(row, row.periods[Number(button.dataset.from)]); }
  if (action === 'read-loose') {
    return readAmounts(looseDocs().filter((entry) => entry.unread).map((entry) => ({ name: entry.title, selector: `.loose-row[data-doc="${entry.id}"]`, read: () => { entry.unread = false; } })));
  }
  if (action === 'read-series') {
    const series = button.dataset.seriesName;
    return readAmounts(amountHistory[series].points.filter((point) => point.unread).map((point) => ({ name: `${point.m} · ${series}`, selector: `[data-point="${series}|${point.m}"]`, read: () => { point.unread = false; } })));
  }
  if (action === 'done' || action === 'reopen') {
    const paying = doc.todo.type === 'PAY';
    doc.todo.done = action === 'done';
    doc.todo.fresh = doc.todo.done;
    stopScan();
    if ($('panel').open) $('panel').close();
    render();
    delete doc.todo.fresh;
    $('todo-feedback').innerHTML = action === 'done'
      ? `${paying ? 'Marked paid' : 'Marked done'} in this example: ${escapeText(doc.title)}. ${textButton(`data-desk="reopen" data-doc-id="${doc.id}"`, 'Undo')}`
      : `Back on the list: ${escapeText(doc.title)}.`;
    return;
  }
  if (action === 'show-receipts') loosePage = 0;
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
  if (action === 'confirm-period') {
    const row = current.seriesRows[Number(button.dataset.index)];
    const period = row.periods[Number(button.dataset.from)];
    const match = docById(period.candidate);
    Object.assign(match, { member: row.name, nonrecurring: false, unread: false });
    Object.assign(period, { status: 'Matched', count: 1, doc: match.id, candidate: null });
    row.docCount += 1;
    row.latest = match.date;
    row.latestDoc = match.id;
  }
  if ($('panel').open) $('panel').close();
  render();
  announce({ 'confirm-period': 'Period confirmed in this example. No action or payment status changed.', 'link-apply': 'Receipt linked in this example and clipped to its bill. No payment or action status changed.', unlink: 'Receipt unlinked in this example.', standalone: 'Marked standalone: no bill expected. You can undo this.', unstandalone: 'Receipt is back in “to match”.' }[action]);
});
$('amount-toggle').addEventListener('change', (event) => { stopScan(); showAmounts = event.target.checked; render(); });
$('scenario').addEventListener('change', () => {
  stopScan();
  scanned = new Set();
  looseFilter = 'all';
  loosePage = 0;
  showAllTodo = false;
  $('loose-search').value = '';
  $('loose-kind').value = '';
  $('todo-feedback').textContent = '';
  announce('');
});
$('scenario').addEventListener('change', render);
['input', 'change'].forEach((type) => $(type === 'input' ? 'loose-search' : 'loose-kind').addEventListener(type, () => { stopScan(); loosePage = 0; renderLoose(); }));
document.documentElement.dataset.motion = forcedMotion ? 'on' : '';
render();
