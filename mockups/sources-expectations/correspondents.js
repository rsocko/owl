'use strict';
const el = (id) => document.getElementById(id);
const escape = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' })[c]);
const ACTIVITY_AS_OF = '2026-12-25';
// Source-wide last_evidence_at fixtures, independent of event occurrence dates.
const sources = [
  { id:'harbor', name:'Harbor Bank', category:'Financial', latest:'2026-12-23', documents:18, status:'review', reason:'Suggested statement matches and an October overlap need review', links:['Checking ending 4821', 'Savings ending 1394'], history:[] },
  { id:'energy', name:'Northline Energy', category:'Utilities', latest:'2026-12-20', documents:12, status:'monitoring', reason:'December invoice missing; recent invoice has an unresolved period', links:[], history:[] },
  { id:'pine', name:'Pine Mutual', category:'Insurance', latest:'2026-06-15', documents:4, status:'monitoring', reason:'Renewal covered; next expected June 2027', links:[], history:[] },
  { id:'aaa', name:'AAA', category:'Uncategorized', latest:'2026-12-10', documents:1, status:'review', reason:'New correspondent; one document, no reviewed series', links:[], history:[] },
  { id:'old', name:'Previous Card Services', category:'Financial', latest:'2023-11-30', documents:8, status:'waiting', reason:'Inactive history; revisit when new evidence arrives', links:[], history:[] },
];
const series = [
  { id:'checking', source:'harbor', name:'Checking 4821 - statements', kind:'Statement', cadence:'monthly', policy:'confirmed', monitored:true, account:'4821', where:'Harbor Bank portal: download the statement and add it to Paperless.', docs:[101,102], periods:[{key:'2026-09',state:'confirmed',docs:[102]},{key:'2026-10',state:'confirmed',docs:[101,104],overlap:true},{key:'2026-11',state:'suggestion',docs:[110]},{key:'2026-12',state:'due_soon',docs:[]}] },
  { id:'savings', source:'harbor', name:'Savings 1394 - statements', kind:'Statement', cadence:'monthly', policy:'suggested', monitored:false, account:'1394', docs:[], periods:[{key:'2026-10',state:'suggestion',docs:[103]},{key:'2026-11',state:'suggestion',docs:[111]}] },
  { id:'tax', source:'harbor', name:'Checking 4821 - tax forms', kind:'Tax document', cadence:'annual', policy:'confirmed', monitored:true, account:'4821', docs:[301], periods:[{key:'2025',state:'confirmed',docs:[301]},{key:'2026',state:'upcoming',docs:[]}] },
  { id:'investment', source:'harbor', name:'Investment 6650 - statements', kind:'Statement', cadence:'quarterly', policy:'confirmed', monitored:true, account:'6650', docs:[601], periods:[{key:'2026-Q3',state:'confirmed',docs:[601]},{key:'2026-Q4',state:'upcoming',docs:[]}] },
  { id:'power', source:'energy', name:'Service 7720 - invoices', kind:'Invoice', cadence:'monthly', policy:'confirmed', monitored:true, account:'7720', where:'Northline Energy portal: download the monthly invoice.', docs:[201,202,203], periods:[{key:'2026-09',state:'confirmed',docs:[202]},{key:'2026-10',state:'confirmed',docs:[201]},{key:'2026-11',state:'confirmed',docs:[203]},{key:'2026-12',state:'missing',docs:[]}] },
  { id:'renewal', source:'pine', name:'Home policy 8802 - renewals', kind:'Renewal', cadence:'annual', policy:'confirmed', monitored:true, account:'8802', docs:[401,402], periods:[{key:'2025',state:'fulfilled_late',docs:[402],primary:402},{key:'2026',state:'confirmed',docs:[401]},{key:'2027',state:'upcoming',docs:[]}] },
  { id:'closure', source:'pine', name:'Policy closure confirmation', kind:'Record', cadence:'one-time', policy:'confirmed', monitored:false, account:'8802', docs:[], periods:[{key:'2025',state:'cancelled',docs:[]}] },
  { id:'archive', source:'old', name:'Previous card statements', kind:'Statement', cadence:'monthly', policy:'confirmed', monitored:false, account:'unknown', docs:[], periods:[{key:'2023-11',state:'unmonitored',docs:[]}] },
];
const documents = [
  {id:101,source:'harbor',title:'Oct 2026 statement - Harbor Bank',date:'2026-10-31',period:'2026-10',account:'4821',kind:'Statement',member:'checking'},
  {id:102,source:'harbor',title:'Sep 2026 statement - Harbor Bank',date:'2026-09-30',period:'2026-09',account:'4821',kind:'Statement',member:'checking'},
  {id:103,source:'harbor',title:'Oct 2026 savings statement - Harbor Bank',date:'2026-10-31',period:'2026-10',account:'1394',kind:'Statement'},
  {id:104,source:'harbor',title:'Oct 2026 statement copy - Harbor Bank',date:'2026-11-02',period:'2026-10',account:'4821',kind:'Statement'},
  {id:110,source:'harbor',title:'scan_20261201_003.pdf',date:'2026-12-01',period:'2026-11',account:'4821',kind:'Statement',notification:'Email received Dec 1',download:'2026-12-02'},
  {id:111,source:'harbor',title:'Nov 2026 savings statement - Harbor Bank',date:'2026-12-01',period:'2026-11',account:'1394',kind:'Statement'},
  {id:112,source:'harbor',title:'Dec 2026 statement - Harbor Bank',date:'2026-12-23',period:'2026-12',account:'4821',kind:'Statement',member:'checking',notification:'Email notification Dec 23',download:'2026-12-23'},
  {id:301,source:'harbor',title:'2025 tax form - Harbor Bank',date:'2026-02-15',period:'2025',account:'4821',kind:'Tax document',member:'tax'},
  {id:201,source:'energy',title:'Oct 2026 invoice - Northline Energy',date:'2026-10-06',period:'2026-10',account:'7720',kind:'Invoice',member:'power'},
  {id:202,source:'energy',title:'Sep 2026 invoice - Northline Energy',date:'2026-09-06',period:'2026-09',account:'7720',kind:'Invoice',member:'power'},
  {id:203,source:'energy',title:'Nov 2026 invoice - Northline Energy',date:'2026-11-06',period:'2026-11',account:'7720',kind:'Invoice',member:'power'},
  {id:204,source:'energy',title:'Invoice received in December - Northline Energy',date:'2026-12-20',period:'',account:'7720',kind:'Invoice',notification:'Text notification Dec 19',download:'2026-12-20'},
  {id:401,source:'pine',title:'2026 renewal - Pine Mutual',date:'2026-06-15',period:'2026',account:'8802',kind:'Renewal',member:'renewal'},
  {id:402,source:'pine',title:'2025 renewal - Pine Mutual',date:'2025-07-02',period:'2025',account:'8802',kind:'Renewal',member:'renewal'},
  {id:501,source:'aaa',title:'Membership receipt - AAA',date:'2026-12-10',period:'',account:'',kind:'Receipt'},
  {id:601,source:'harbor',title:'Q3 2026 statement - Harbor Bank',date:'2026-10-03',period:'2026-Q3',account:'6650',kind:'Statement',member:'investment'},
];
series.forEach((s)=>s.periods.filter((p)=>p.state==='confirmed').forEach((p)=>{p.primary=p.docs.find((id)=>documents.find((d)=>d.id===id)?.member===s.id)||null;}));
series.forEach((s)=>{s.importance=['checking','power','tax'].includes(s.id)?'important':'routine';});
const activities = {
  harbor:[
    {type:'new_document',date:'Dec 23',occurred:'2026-12-23',assignment:'linked',seriesId:'checking',documentId:112,label:'Checking statement',detail:'Confirmed member; period match pending',text:'New checking statement received Dec 23, 2026; explicitly confirmed member #112 of checking, period match pending.'},
    {type:'payment_made',date:'Dec 22',occurred:'2026-12-22',assignment:'unassigned',label:'Payment receipt recorded',detail:'Unassigned receipt; PAY action open',text:'Payment receipt Dec 22: explicitly unassigned to a series. Posted payment evidence does not complete the PAY action.'},
    {type:'new_document',date:'Dec 21',occurred:'2026-12-21',assignment:'linked',seriesId:'unavailable-series',label:'Imported receipt',detail:'Series reference unavailable; relationship unresolved',text:'Receipt imported Dec 21, 2026 with an unavailable series reference. Linkage is unknown/incomplete, not explicitly unassigned.'},
  ],
  energy:[{type:'possible_payment',date:'Dec 21',occurred:'2026-12-21',assignment:'linked',seriesId:'power',documentId:203,label:'Possible payment',detail:'Unconfirmed payment; linked invoice #203; PAY action pending',text:'Possible payment Dec 21: suggested Tyrion transaction for explicit series member #203, not confirmed. PAY action pending.'},{type:'new_document',date:'Dec 20',occurred:'2026-12-20',assignment:'unknown',documentId:204,label:'Invoice received',detail:'Series linkage unknown; period unresolved',text:'Invoice #204 received Dec 20, 2026; series linkage and billing period unresolved. Its name and account signal do not confirm membership.'}],
  pine:[{type:'paid',date:'Jun 16',occurred:'2026-06-16',assignment:'linked',seriesId:'renewal',documentId:401,label:'Paid',detail:'Operator marked PAY action done',text:'Paid: operator marked renewal PAY action done June 16, 2026; explicitly linked renewal #401.'},{type:'new_document',date:'Jun 15',occurred:'2026-06-15',assignment:'linked',seriesId:'renewal',documentId:401,label:'Renewal received',detail:'Document period covered',text:'Renewal #401 received June 15, 2026; confirmed series member and document occurrence covered.'}],
  aaa:[{type:'new_document',date:'Dec 10',occurred:'2026-12-10',assignment:'unassigned',documentId:501,label:'Receipt received',detail:'Unassigned receipt; no series decision',text:'Membership receipt #501 received Dec 10, 2026; explicitly unassigned to a series.'}],
  old:[{type:'new_document',date:'Nov 2023',occurred:'2023-11-30',assignment:'unknown',label:'Last statement',detail:'Series linkage unknown; historical data incomplete',text:'Last statement Nov 30, 2023; incomplete historical linkage, not an explicit unassigned decision.'}],
};
const signals = [
  {id:'checking-account',kind:'Account',label:'Harbor checking · ending 4821',basis:'Tyrion account; institution and account evidence',suggested:'harbor',resolution:'linked',source:'harbor',series:['checking','tax']},
  {id:'savings-account',kind:'Account',label:'Harbor savings · ending 1394',basis:'Tyrion account; institution and account evidence',suggested:'harbor',resolution:'unresolved',source:'',series:[]},
  {id:'energy-obligation',kind:'Obligation',label:'Northline Energy monthly service',basis:'Tyrion recurring obligation; provider name',suggested:'energy',resolution:'unresolved',source:'',series:[]},
  {id:'old-account',kind:'Account',label:'Previous Card Services · older account',basis:'Tyrion account; review date reached',suggested:'old',resolution:'deferred',source:'',series:[],revisit:'2027-02-01'},
];
let currentSource = 'harbor';
let currentRoute = 'directory';
let sourceView = 'series';
let trigger = null;
let reviewState = null;
let rules = [];
let extracted = false;
let reemerged = false;
let selectedDocuments = new Set();
let bulkSelection = new Set();
const statusLabel = { review:'Correspondent review needed',monitoring:'Correspondent marked monitoring',waiting:'Revisit later',not_expected:'No series expected',ignored:'Inactive history ignored' };
const states = {confirmed:'Confirmed member',suggestion:'Suggested match',missing:'Missing',upcoming:'Upcoming',due_soon:'Due soon',fulfilled:'Matched',fulfilled_late:'Matched late',unmonitored:'Not monitored',cancelled:'Cancelled one-time',overlap:'Possible overlap'};
function badge(state, label) { return `<span class="badge ${state}">${escape(label || states[state] || state)}</span>`; }
function source() { return sources.find((s) => s.id === currentSource); }
function sourceSeries() { return series.filter((s) => s.source === currentSource); }
function activityList(id, compact=false) {
  return `<ul class="activity-list${compact?' compact':''}">${activities[id].map((a)=>`<li><time datetime="${a.occurred}">${escape(a.date)}</time><strong>${escape(a.label)}</strong><span class="activity-detail">${escape(a.detail)}</span></li>`).join('')}</ul>`;
}
function linkedActivitySeries(id, activity) {
  return activity.assignment==='linked' ? series.find((item)=>item.id===activity.seriesId&&item.source===id) : undefined;
}
function eventMatches(activity) {
  const type=el('activity-filter').value, start=activityStart(el('activity-date').value);
  return (!type||activity.type===type)&&(!start||activity.occurred>=start&&activity.occurred<=ACTIVITY_AS_OF);
}
function directoryActivity(id, events, correspondentWide=false) {
  const filtering=el('activity-filter').value||el('activity-date').value;
  if(!events.length)return '<p class="hint">No linked activity in fixture</p>';
  const ordered=[...events].sort((a,b)=>b.occurred.localeCompare(a.occurred));
  const latest=correspondentWide?['unassigned','unknown'].flatMap((state)=>{
    const event=ordered.find((a)=>(a.assignment==='unassigned'?'unassigned':'unknown')===state);
    return event?[event]:[];
  }):[ordered[0]];
  const shown=(filtering?[...new Set([...latest,...ordered.filter(eventMatches)])]:latest).sort((a,b)=>b.occurred.localeCompare(a.occurred));
  return `<ul class="activity-list compact">${shown.map((a)=>`<li><time datetime="${a.occurred}">${escape(a.date)}</time><a href="correspondents.html?route=source&amp;correspondent=${id}&amp;activity=1">${escape(a.label)}</a><span class="activity-detail">${escape(a.detail)}</span>${!linkedActivitySeries(id,a)?`<span class="assignment">${a.assignment==='unassigned'?'Unassigned to a series':'Series linkage unknown / incomplete'}</span>`:''}${filtering&&eventMatches(a)?'<span class="event-match">Matches event filter</span>':''}</li>`).join('')}</ul>`;
}
function activityStart(range) {
  if(!range)return '';
  if(range==='year')return `${ACTIVITY_AS_OF.slice(0,4)}-01-01`;
  const date=new Date(`${ACTIVITY_AS_OF}T00:00:00Z`);
  date.setUTCDate(date.getUTCDate()-Number(range)+1);
  return date.toISOString().slice(0,10);
}
function attentionCounts(items) {
  return ['missing','suggestion','overlap','review'].map((type)=>{
    const n=items.filter((item)=>item.type===type).length;
    const label={missing:'missing',suggestion:'suggested',overlap:'overlap',review:'source review'}[type];
    return n?badge(type,`${n} ${label}`):'';
  }).join('');
}
function directorySeriesStatus(item, attention) {
  const missing=attention.filter((entry)=>entry.type==='missing').length;
  const overlaps=attention.filter((entry)=>entry.type==='overlap').length;
  const suggestions=attention.filter((entry)=>entry.type==='suggestion'&&!entry.periodPending).length;
  const periods=attention.filter((entry)=>entry.type==='suggestion'&&entry.periodPending).length;
  const due=item.monitored&&item.periods.filter((period)=>period.state==='due_soon').length;
  const statuses=[
    missing?badge('missing',`${missing} missing`):'',
    overlaps?badge('overlap',`${overlaps} possible overlap`):'',
    suggestions?badge('suggestion',`${suggestions} suggested match${suggestions===1?'':'es'}`):'',
    periods?badge('suggestion',`${periods} period match needed`):'',
    due?badge('suggestion',`${due} due soon`):'',
    item.policy!=='confirmed'?badge('review','Setup needed'):!item.monitored?badge('unmonitored','Alerts off'):'',
  ];
  return statuses.join('')||badge('confirmed','No issues shown');
}
function directorySeries(id, items, attention) {
  const rows=items.length?`<ul class="directory-series">${items.map((item)=>`<li data-series-id="${item.id}"><div><a href="correspondents.html?route=source&amp;correspondent=${id}&amp;series=${item.id}">${escape(item.name)}</a><div class="counts">${directorySeriesStatus(item,attention.filter((entry)=>entry.series===item.id))}</div></div><div class="series-activity"><span class="mobile-label">Latest activity</span>${directoryActivity(id,activities[id].filter((a)=>linkedActivitySeries(id,a)?.id===item.id))}</div></li>`).join('')}</ul>`:'<p class="hint">No series defined</p>';
  const other=activities[id].filter((a)=>!linkedActivitySeries(id,a));
  return `${rows}${other.length?`<section class="correspondent-activity" aria-label="Correspondent activity for ${escape(sources.find((s)=>s.id===id).name)}"><h3>Correspondent activity</h3><p class="hint">Not assigned to a known series</p>${directoryActivity(id,other,true)}</section>`:''}`;
}
function attentionAction(item) {
  return `<button data-attention-source="${item.source}" ${item.series?`data-attention-series="${item.series}" data-attention-period="${item.period}"`:''}>${item.type==='missing'?'Investigate':item.type==='suggestion'?'Review match':item.type==='overlap'?'Review overlap':item.type==='review'?'Review source':'View period'}</button>`;
}
function attentionLine(item, showSeries=false) {
  const seriesName=showSeries&&item.series?`${series.find((s)=>s.id===item.series).name} · `:'';
  const label=item.periodPending?'Period match needed':item.extended?'Grace extended':{missing:'Missing',suggestion:'Suggested match',overlap:'Possible overlap',review:'Source review',...states}[item.type];
  return `<li class="attention-line"><div class="meta">${badge(item.type,label)} <span>${escape(seriesName)}${escape(item.period||item.detail)}</span></div>${attentionAction(item)}</li>`;
}
function setupLink(s, item) {
  const params = new URLSearchParams({source:s.name});
  if (item) { params.set('description',item.name); params.set('kind',item.kind === 'Tax document' ? 'tax_document' : item.kind.toLowerCase()); params.set('frequency',item.cadence === 'annual' ? 'year' : item.cadence==='quarterly'?'quarter':'month'); if(item.cadence==='one-time')params.set('mode','one_off'); params.set('intent',item.policy === 'confirmed' ? 'edit' : 'new'); params.set('series-name',item.name); }
  return `guided-series.html?${params}`;
}
function attentionItems() {
  const result=[];
  series.forEach((s) => {
    s.periods.forEach((p) => {
      if (p.state === 'missing' && s.monitored) result.push({type:'missing',source:s.source,series:s.id,period:p.key,title:`${s.name}: ${p.key} missing`,detail:'Confirmed monthly expectation; due Dec 10, grace ended Dec 17. A near-match is not fulfillment.'});
      if (p.overlap) result.push({type:'overlap',source:s.source,series:s.id,period:p.key,title:`${s.name}: ${p.key} overlap to review`,detail:'Two candidates for one period. Could be a copy, correction or valid additional document.'});
      if (p.state === 'suggestion' && (p.membershipConfirmed || p.docs.some((id)=>{const d=documents.find((doc)=>doc.id===id);return d && !d.nonrecurring && d.dismissedFor!==s.id;}))) result.push({type:'suggestion',source:s.source,series:s.id,period:p.key,periodPending:p.membershipConfirmed&&!p.docs.some((id)=>documents.find((d)=>d.id===id&&!d.member)),title:`${s.name}: ${p.key} suggested match`,detail:'Membership and period require confirmation. This is not a missing-document finding.'});
    });
  });
  sources.filter((s)=>s.status==='review').forEach((s)=>result.push({type:'review',source:s.id,title:`${s.name}: review source evidence`,detail:s.reason}));
  return result;
}
function coverageItems() {
  return series.flatMap((s)=>s.periods.flatMap((p)=>{
    const type=p.state==='confirmed'&&p.primary?'fulfilled':p.state;
    if(!['missing','due_soon','fulfilled','fulfilled_late','upcoming','unmonitored','cancelled'].includes(type))return [];
    return [{type,source:s.source,series:s.id,period:p.key,detail:states[type],extended:p.extended}];
  }));
}
function renderDirectory() {
  const q=el('search').value.trim().toLowerCase();
  const activityType=el('activity-filter').value, activityRange=el('activity-date').value;
  const status=el('status-filter').value, attention=attentionItems();
  const filtered=sources.filter((s)=>{
    const items=series.filter((item)=>item.source===s.id), names=items.map((item)=>`${item.name} ${item.account}`).join(' ');
    const hasWarning=attention.some((item)=>item.source===s.id)||items.some((item)=>item.policy!=='confirmed'||item.monitored&&item.periods.some((period)=>period.state==='due_soon'));
    const statusMatches=!status || (status==='attention'?hasWarning:status==='monitored_series'?items.some((item)=>item.monitored):status===s.status);
    return (!q || `${s.name} ${s.category} ${names}`.toLowerCase().includes(q))
      && (!el('category-filter').value || el('category-filter').value===s.category)
      && statusMatches
      && (!(activityType||activityRange) || activities[s.id].some(eventMatches))
      && (!el('evidence-date').value || s.latest>=el('evidence-date').value)
      && (el('include-old').checked || s.latest>='2026-01-01')
      && (el('include-closed').checked || status==='not_expected' || s.status!=='not_expected')
      && (!el('only-reemerged').checked || s.id==='old' && reemerged);
  }).sort((a,b)=>el('sort-by').value==='name'?a.name.localeCompare(b.name):b.latest.localeCompare(a.latest)||a.name.localeCompare(b.name));
  const grouping=el('group-by').value;
  const groupKey=(s)=>grouping==='category'?s.category:grouping==='status'?statusLabel[s.status]:'';
  const groups=[...new Set(filtered.map(groupKey))].sort();
  el('source-rows').innerHTML=groups.map((group)=>`${grouping?`<tr class="group-row"><th colspan="2">${escape(group)} / ${filtered.filter((s)=>groupKey(s)===group).length} correspondent${filtered.filter((s)=>groupKey(s)===group).length===1?'':'s'}</th></tr>`:''}${filtered.filter((s)=>groupKey(s)===group).map((s)=>{
    const items=series.filter((item)=>item.source===s.id), sourceAttention=attention.filter((item)=>item.source===s.id);
    const sourceReview=sourceAttention.some((item)=>!item.series);
    return `<tr data-source-id="${s.id}"><td data-label="Correspondent"><a class="directory-name" href="correspondents.html?route=source&amp;correspondent=${s.id}">${escape(s.name)}</a><small>${escape(s.category)}${s.id==='old' && reemerged ? ' / renewed activity' : ''}</small><small>${s.documents} archive documents</small><small>Evidence recorded <time datetime="${s.latest}">${s.latest}</time><br>Correspondent-wide review timestamp</small>${sourceReview?`<div class="source-review-label">${badge('review','Correspondent review')}</div>`:''}</td><td data-label="Series and latest activity"><div class="series-column-headings" aria-hidden="true"><span>Series and status</span><span>Latest activity</span></div>${directorySeries(s.id,items,sourceAttention)}</td></tr>`;
  }).join('')}`).join('');
  el('directory-empty').hidden=filtered.length!==0;
  const statusHelp={attention:'Includes shown source and series issues, setup and due-soon periods.',review:'Only source-level review; series warnings can occur elsewhere.',monitored_series:'At least one series is monitored; others may not be.',waiting:'Source review is deferred; monitoring can continue.',not_expected:'Source-level decision; existing documents remain.'};
  const guidance=[statusHelp[status],activityType==='new_document'?'Received documents may be explicitly linked, unassigned or unknown.':'',activityType||activityRange?'Event filters match the same event; matching events are labeled, other context remains visible.':'',el('evidence-date').value?'Evidence filter uses source review timestamps only.':''].filter(Boolean).join(' ');
  el('filter-summary').textContent=`Showing ${filtered.length} of ${sources.length} synthetic correspondents. ${guidance||'Archive document counts are distinct from reviewed membership.'}`;
}
function renderSeries() {
  const items=sourceSeries();
  const kinds=[...new Set(items.map((s)=>s.kind))];
  el('series-list').innerHTML=kinds.map((kind)=>`<h2 class="kind-heading">${escape(kind)} series</h2>${items.filter((s)=>s.kind===kind).map((s)=>{
    const pending=s.periods.filter((p)=>p.state==='suggestion').length;
    return `<article class="series-row"><div><label class="check"><input type="checkbox" data-bulk-series="${s.id}" ${bulkSelection.has(s.id)?'checked':''}><span class="series-name">${escape(s.name)}</span></label><small>${s.cadence} / account ${escape(s.account)} / ${s.docs.length} confirmed members</small>${badge(s.policy==='confirmed'?'confirmed':'suggestion',s.policy==='confirmed'?(s.monitored?'Monitoring on':'Alerts off'):'Setup needed')} ${pending?badge('suggestion',`${pending} periods with suggestions`):''}<small>Where to get it: ${escape(s.where||'Not recorded')}</small></div><div class="actions"><button data-review-series="${s.id}">Review evidence${pending?' and matches':''}</button><a class="button" href="${setupLink(source(),s)}">${s.policy==='confirmed'?'Edit series settings':'Finish series setup'}</a><button data-correct-series="${s.id}">Correct membership</button><button data-rename="${s.id}">Name / matching rule</button></div></article>`;
  }).join('')}`).join('') || '<div class="empty"><h2>No series yet</h2><p>Start with what should arrive, or review the existing document. A single receipt does not require recurring monitoring.</p><button data-source-view="documents">Review document evidence</button></div>';
}
function documentMarkup(doc) {
  return `<article class="document"><button class="thumb" data-preview-document="${doc.id}" aria-label="Preview ${escape(doc.title)}"><span>SAMPLE<i></i><i></i><i></i><i></i></span></button><div><strong>${escape(doc.title)}</strong><small>#${doc.id} / issued ${doc.date} / covered ${doc.period || 'unresolved'}</small><small>${doc.kind} / ${doc.account?'account ending '+doc.account:'account unknown'} / ${doc.member?'confirmed member of '+doc.member:'unconfirmed evidence'}</small>${doc.notification?`<small>${escape(doc.notification)} / downloaded ${doc.download}</small>`:''}</div><button data-preview-document="${doc.id}">View document</button></article>`;
}
function renderTimeline() {
  const monthly=['2026-09','2026-10','2026-11','2026-12'];
  el('timeline').innerHTML=['monthly','quarterly','annual','one-time'].map((cadence)=>{
    const items=sourceSeries().filter((s)=>s.cadence===cadence);
    if (!items.length) return '';
    const periods=cadence==='monthly'?monthly:[...new Set(items.flatMap((s)=>s.periods.map((p)=>p.key)))].sort();
    return `<section class="timeline-group"><h2>${cadence[0].toUpperCase()+cadence.slice(1)} series</h2><div class="table-scroll"><table class="timeline-table"><thead><tr><th>Series</th>${periods.map((p)=>`<th>${p}</th>`).join('')}</tr></thead><tbody>${items.map((s)=>`<tr><th>${escape(s.name)}<p class="hint">${s.monitored?'Confirmed monitoring':'Not monitored'}</p></th>${periods.map((key)=>{
      const p=s.periods.find((p)=>p.key===key);
      return `<td>${p?`<button data-period-series="${s.id}" data-period="${key}">${badge(p.state,p.state==='confirmed'?'Period matched':p.state==='suggestion'?(p.membershipConfirmed?'Period match pending':'Suggested'):undefined)}${p.membershipConfirmed&&!p.primary?badge('confirmed','Member confirmed'):''}${p.overlap?badge('overlap','Overlap review'):''}<span>${p.docs.length?p.docs.length+(p.docs.length===1?' doc':' docs'):''}</span>${p.primary?`<span>Primary #${p.primary}</span>`:''}</button>`:'<span class="hint">No shown evidence</span>'}</td>`;
    }).join('')}</tr>`).join('')}</tbody></table></div></section>`;
  }).join('');
}
function renderSource() {
  const s=source(); el('source-name').textContent=s.name;
  el('source-context').textContent=`${s.category} / ${s.documents} archive documents / evidence recorded ${s.latest} (correspondent-wide review timestamp).`;
  el('source-setup').href=setupLink(s);
  const attention=attentionItems().filter((item)=>item.source===s.id);
  el('source-attention').innerHTML=`<div class="local-attention"><div class="section-heading"><h2>Needs attention</h2><div class="counts">${attentionCounts(attention)||badge('confirmed','No items')}</div></div>${attention.length?`<ul class="attention-list">${attention.map((item)=>attentionLine(item,true)).join('')}</ul>`:'<p class="hint">No open items for this correspondent.</p>'}</div>`;
  el('latest-activity').innerHTML=`<div class="section-heading"><h2>Latest activity</h2><button id="review-activity">View evidence</button></div>${activityList(s.id)}`;
  const linked=signals.filter((signal)=>signal.resolution==='linked'&&signal.source===s.id);
  el('source-links').innerHTML=linked.length?linked.map((signal)=>`<p>${escape(signal.label)}: ${signal.series.length?signal.series.map((id)=>escape(series.find((item)=>item.id===id)?.name||id)).join(', '):'correspondent only'}</p>`).join(''):'<p>No Tyrion link is required to set up a series.</p>';
  el('source-review-status').textContent=`${statusLabel[s.status]||'Review needed'}: ${s.reason}`;
  el('reopen-source').hidden=s.status==='review';
  el('history').innerHTML=s.history.map((event)=>`<li>${escape(event)}</li>`).join('') || '<li>No prototype decisions recorded yet.</li>';
  renderSeries(); renderTimeline(); renderDocuments();
  ['series','timeline','documents'].forEach((view)=>{el(`source-${view}`).hidden=view!==sourceView;});
  document.querySelectorAll('[data-source-view]').forEach((button)=>button.setAttribute('aria-pressed',String(button.dataset.sourceView===sourceView)));
}
function renderDocuments() {
  const q=el('document-search').value.toLowerCase();
  el('document-list').innerHTML=documents.filter((d)=>d.source===currentSource && `${d.title} ${d.id} ${d.account} ${d.period}`.toLowerCase().includes(q)).sort((a,b)=>(a.kind==='Receipt')-(b.kind==='Receipt') || b.date.localeCompare(a.date)).map((d)=>`<label class="advanced"><input type="checkbox" data-analyze-doc="${d.id}" ${selectedDocuments.has(d.id)?'checked':''}> Select #${d.id} for analysis</label>${documentMarkup(d)}${d.nonrecurring||d.dismissedFor?`<p class="hint">${d.nonrecurring?'Marked not recurring / not in a series':'Suggestion dismissed'} <button data-restore-doc="${d.id}">Restore to review</button></p>`:!d.member?`<button data-nonrecurring="${d.id}">Not recurring / not in a series</button>`:''}${!d.member?`<details class="advanced"><summary>Review account and covered-period evidence</summary><label>Account identifier<input data-correct-account="${d.id}" value="${escape(d.account)}" aria-label="Account for document ${d.id}"></label><label>Covered period (YYYY-MM, YYYY-Qn or YYYY)<input data-correct-period="${d.id}" value="${escape(d.period)}" aria-label="Covered period for document ${d.id}"></label><p class="hint">User-reviewed evidence in this mockup. Does not change Paperless or confirmed membership.</p></details>`:''}`).join('') || '<p class="empty">No matching document evidence.</p>';
  el('document-selection').textContent=`${selectedDocuments.size} selected for analysis, including selections hidden by search. Analyze documents also allows all correspondent documents.`;
}
function renderAttention() {
  const filter=el('attention-filter').value;
  const sourceFilter=el('attention-source').value, kind=el('attention-kind').value, importance=el('attention-importance').value;
  const items=(filter.startsWith('coverage-')?coverageItems().filter((item)=>filter==='coverage-all'||item.type===filter.slice(9)):attentionItems().filter((item)=>!filter||item.type===filter))
    .filter((item)=>{const s=series.find((entry)=>entry.id===item.series);return (!sourceFilter||item.source===sourceFilter)&&(!kind||s?.kind===kind)&&(!importance||s?.importance===importance);});
  const keys=[...new Set(items.map((item)=>item.series||`source:${item.source}`))];
  el('attention-list').innerHTML=keys.map((key)=>{
    const group=items.filter((item)=>(item.series||`source:${item.source}`)===key);
    const s=series.find((item)=>item.id===key), sourceName=sources.find((item)=>item.id===group[0].source).name;
    return `<section class="attention-group"><div class="section-heading"><div><h2>${escape(s?s.name:'Source review')}</h2><span class="group-source">${escape(sourceName)}</span></div><div class="counts">${attentionCounts(group)}</div></div><ul class="attention-list">${group.map((item)=>attentionLine(item)).join('')}</ul></section>`;
  }).join('');
  el('attention-empty').hidden=items.length!==0;
  el('attention-summary').textContent=`Showing ${items.length} ${items.length===1?'item':'items'} across ${keys.length} ${keys.length===1?'group':'groups'} in this example.`;
}
function render() {
  ['directory','source','attention','accounts','map'].forEach((route)=>{el(route).hidden=route!==currentRoute;});
  document.querySelectorAll('[data-route]').forEach((button)=>{if(button.dataset.route===currentRoute)button.setAttribute('aria-current','page');else button.removeAttribute('aria-current');});
  renderDirectory();renderAttention();renderSignals();if(currentRoute==='source')renderSource();
}
function renderSignals() {
  const filter=el('signal-filter').value;
  const shown=signals.filter((signal)=>filter==='all'||filter==='open'&&['unresolved','deferred'].includes(signal.resolution)||signal.resolution===filter);
  el('account-list').innerHTML=shown.map((signal)=>`<article class="account-row"><div><h2>${escape(signal.label)}</h2><p>${signal.kind} · ${escape(signal.basis)}</p><p class="hint">${signal.resolution==='linked'?`Linked to ${escape(sources.find((s)=>s.id===signal.source)?.name||'unknown')} · ${signal.series.length} series`:signal.resolution==='deferred'?`Deferred until ${escape(signal.revisit)}`:signal.resolution==='not_expected'?'No document relationship':'Needs review'}</p></div><button data-signal="${signal.id}">${signal.resolution==='linked'?'Manage relationship':'Review signal'}</button></article>`).join('')||'<p class="empty">No relationships match this filter.</p>';
}
function signalReview(signal) {
  const sourceId=signal.source||signal.suggested||'';
  const options=sources.map((s)=>`<option value="${s.id}" ${s.id===sourceId?'selected':''}>${escape(s.name)}${s.id===signal.suggested?' (suggested)':''}</option>`).join('');
  const linkedSource=sources.find((s)=>s.id===signal.source);
  const setupParams=linkedSource?new URLSearchParams({source:linkedSource.name}):null;
  if(setupParams&&signal.kind==='Account'&&linkedSource.id==='harbor'){setupParams.set('entry','account');setupParams.set('account',signal.id==='savings-account'?'1394':'4821');}
  const setup=linkedSource?`<a class="button" href="guided-series.html?${setupParams}">Set up a series for ${escape(linkedSource.name)}</a><p class="hint">The wizard is a separate example; review the relationship again there. Obligation context is not carried across.</p>`:'';
  openReview('Review Tyrion relationship',signal.label,`<p>${escape(signal.basis)}. A suggestion is not a confirmed relationship.</p><label>Decision<select id="signal-resolution"><option value="linked" ${signal.resolution==='linked'?'selected':''}>Link to a correspondent</option><option value="deferred" ${signal.resolution==='deferred'?'selected':''}>Revisit later</option><option value="not_expected" ${signal.resolution==='not_expected'?'selected':''}>No document relationship</option></select></label><div id="signal-link-fields"><label>Paperless correspondent<select id="signal-source"><option value="">Choose a correspondent</option>${options}</select></label><fieldset><legend>Link specific series (optional)</legend><div id="signal-series"></div></fieldset><p class="hint">A correspondent link alone does not link a series. A signal can support several series.</p></div><label id="signal-revisit-field">Revisit on<input type="date" id="signal-revisit" value="${escape(signal.revisit||'2027-02-01')}"></label><button id="signal-preview" class="primary">Preview relationship</button><p id="signal-error" role="alert"></p>${setup}`,{type:'signal',signal:signal.id});
  renderSignalFields(signal.series);
}
function renderSignalFields(selected=[]) {
  const resolution=el('signal-resolution').value, sourceId=el('signal-source').value;
  el('signal-link-fields').hidden=resolution!=='linked';el('signal-revisit-field').hidden=resolution!=='deferred';
  const available=series.filter((s)=>s.source===sourceId);
  el('signal-series').innerHTML=available.map((s)=>`<label class="check"><input type="checkbox" data-signal-series="${s.id}" ${selected.includes(s.id)?'checked':''}>${escape(s.name)}</label>`).join('')||'<p class="hint">No series here yet. You can link only the correspondent.</p>';
}
el('attention-source').insertAdjacentHTML('beforeend',sources.map((s)=>`<option value="${s.id}">${escape(s.name)}</option>`).join(''));
el('attention-kind').insertAdjacentHTML('beforeend',[...new Set(series.map((s)=>s.kind))].sort().map((kind)=>`<option>${escape(kind)}</option>`).join(''));
function route(name) { closeReview(false);currentRoute=name;render();el('main').focus();window.scrollTo(0,0);el('status').textContent=''; }
function openSource(id) { currentSource=id;sourceView='series';selectedDocuments=new Set();bulkSelection=new Set(series.filter((s)=>s.source===id).map((s)=>s.id));el('document-search').value='';el('source-note').value='';el('scan-result').textContent='';route('source'); }
function openReview(title, subtitle, html, state) {
  if(el('review').hidden)trigger=document.activeElement; reviewState=state; el('review-title').textContent=title;el('review-subtitle').textContent=subtitle;el('review-body').innerHTML=html;el('review').hidden=false;el('close-review').focus();
}
function snapshotReview() {
  return {state:reviewState,title:el('review-title').textContent,subtitle:el('review-subtitle').textContent,html:el('review-body').innerHTML,trigger,focusId:document.activeElement?.id,controls:[...el('review-body').querySelectorAll('input,select,textarea')].map((control)=>({value:control.value,checked:control.checked,disabled:control.disabled}))};
}
function restoreReview(previous) {
  openReview(previous.title,previous.subtitle,previous.html,previous.state);
  trigger=previous.trigger;
  el('review-body').querySelectorAll('input,select,textarea').forEach((control,index)=>{if(previous.controls[index]){control.value=previous.controls[index].value;control.checked=previous.controls[index].checked;control.disabled=previous.controls[index].disabled;}});
  if(previous.focusId)el(previous.focusId)?.focus();
}
function closeReview(restore=true) { el('review').hidden=true;reviewState=null;if(restore){if(trigger?.isConnected)trigger.focus();else el('main').focus();} }
function log(message) { source().history.push(`Dec 25, 2026: ${message}`);render();el('status').textContent=`Simulation: ${message}. No production changes.`; }
function seriesReview(id, period) {
  const s=series.find((s)=>s.id===id);
  const occurrence=s.periods.find((p)=>p.key===period);
  const ids=period?s.periods.find((p)=>p.key===period)?.docs || []:[...new Set([...s.docs,...s.periods.flatMap((p)=>p.docs)])];
  const docs=documents.filter((d)=>ids.includes(d.id)).sort((a,b)=>b.date.localeCompare(a.date));
  const missing=occurrence?.state==='missing';
  const near=missing?documents.find((d)=>d.id===204&&d.source===s.source):null;
  const eligible=documents.filter((d)=>d.member===s.id&&d.period===period&&d.account===s.account&&d.kind===s.kind);
  openReview(s.name,period?`Period ${period}`:'Newest evidence first. Membership is not policy confirmation.',`
    ${missing?`<div class="notice">This period remains missing until a qualifying confirmed member is explicitly matched to it. ${near&&!near.period?'Document #204 has an unresolved covered period.':''}</div>`:''}
    ${near&&!ids.includes(near.id)?documentMarkup(near):''}
    ${docs.map((d)=>`<label class="check"><input type="checkbox" data-match="${d.id}" ${d.member?'disabled checked':''}>${d.member?'Confirmed membership':'Select proposed member'}</label>${documentMarkup(d)}`).join('')}
    ${near&&!near.member?`<label>Reviewed covered period for #204<input id="match-period" type="month" value="${escape(near.period)}"></label>`:''}
    <p class="hint">Account + document kind + covered period must agree. An invoice date alone does not prove its billing period. A document already assigned elsewhere requires reassignment.</p>
    ${period?`<h3>Match a confirmed member to this period</h3><label>Primary document<select id="primary-document"><option value="">Choose a confirmed qualifying member</option>${eligible.map((d)=>`<option value="${d.id}" ${occurrence?.primary===d.id?'selected':''}>#${d.id}: ${escape(d.title)}</option>`).join('')}</select></label><p>Keep both documents if appropriate, but explicitly choose which fulfills this period. The occurrence counts once; no duplicate is deleted. Primary designation is proposed, not current backend behavior.</p><button id="period-impact">Preview period match</button>`:`<label>Period to review<select id="period-to-review">${s.periods.map((p)=>`<option>${p.key}</option>`).join('')}</select></label><button id="review-period">Review period match</button>`}
    ${missing?`<p><strong>Where to get it:</strong> ${escape(s.where||'Not recorded; add guidance in series settings.')}</p>`:''}
    <div class="review-actions"><button id="match-impact">Preview selected membership changes</button>${missing?'<button id="grace-impact">Extend grace for this occurrence</button><button id="retrieve-example">Request example retrieval</button>':''}<a class="button" href="${setupLink(source(),s)}">Edit series settings</a><button data-correct-series="${s.id}">Correct membership</button></div>`,
    {type:'matches',series:id,period,missing,near:near?.id});
}
function confirmMembers(s, ids, period) {
  ids.forEach((id)=>{
    const d=documents.find((d)=>d.id===id);d.member=s.id;if(period)d.period=period;
    s.docs=[...new Set([...s.docs,id])];
    let p=s.periods.find((p)=>p.key===d.period);
    if(!p){p={key:d.period,state:'suggestion',docs:[]};s.periods.push(p);}
    p.membershipConfirmed=true;
    p.docs=[...new Set([...p.docs,id])];
    if(p.docs.length>1)p.overlap=true;
  });
}
function impact(title, lines, action) {
  const verb=['match-apply','analysis-apply'].includes(action.type)?'Confirm membership':action.type==='period-apply'?'Confirm period match':'Confirm example changes';
  const previous=el('review').hidden?null:snapshotReview();
  openReview(title,'Review scope before confirming.',`<ul>${lines.map((line)=>`<li>${escape(line)}</li>`).join('')}</ul><label class="check"><input id="impact-ack" type="checkbox">I reviewed these changes.</label><div class="review-actions"><button id="apply-impact" class="primary">${verb}</button>${previous?'<button id="back-impact">Back</button>':''}<button id="cancel-impact">Cancel</button></div><p id="impact-error" role="alert"></p>`,{...action,previous});
}
function map() {
  const rows=[
    [477,'Correspondent visual view','Grouped series, thumbnails, explicit account scan, evidence review. OCR remains simulated.'],
    [476,'Correspondent cleanup','Recent-first directory, accessible inactive history, renewed-activity signal, scoped bulk impact review.'],
    [475,'Series timeline','Inside each correspondent only, grouped by monthly / quarterly / annual cadence. Confirmed, suggested, missing and overlaps stay distinct.'],
    [474,'Invoice matching','Inbox-arrival suggestion shown in Needs attention; service account + type + covered period. Unknown period blocks confident fulfillment. Reviewed rules suggest, never silently confirm.'],
    [455,'Better names','Account/purpose first for series; period first and vendor last for document titles. Rename preview spans list, timeline and evidence; does not rewrite Paperless.'],
    [454,'User-led detection','Set up what should arrive opens Describe / evidence / confirm with correspondent context. LLM assistance remains optional and unimplemented.'],
    [453,'Delivery metadata','Notification channel/text and download date shown on evidence; missing values mean unknown, not never received. Capture/integrations are proposed.'],
    [439,'Correspondent category','OWL category plus separately acknowledged optional Paperless tag mapping. No inferred payment/payee mapping.'],
  ];
  el('issue-map').innerHTML=`<table class="map-table"><thead><tr><th>Work item</th><th>Design coverage / boundary</th></tr></thead><tbody>${rows.map(([id,title,detail])=>`<tr><td><a href="https://github.com/rsocko/owl/issues/${id}">#${id}: ${title}</a></td><td>${detail}</td></tr>`).join('')}</tbody></table>`;
}
map();
document.addEventListener('click',(event)=>{
  const button=event.target.closest('button');if(!button)return;
  const data=button.dataset;
  if(data.route){route(data.route);return;}
  if(data.openSource){openSource(data.openSource);return;}
  if(data.directorySeries){const item=series.find((s)=>s.id===data.directorySeries);openSource(item.source);seriesReview(item.id);return;}
  if(data.sourceView){sourceView=data.sourceView;renderSource();return;}
  if(data.attentionSource){if(currentRoute!=='source'||currentSource!==data.attentionSource)openSource(data.attentionSource);if(data.attentionSeries)seriesReview(data.attentionSeries,data.attentionPeriod);else el('source-decisions').focus();return;}
  if(data.reviewSeries){seriesReview(data.reviewSeries);return;}
  if(data.periodSeries){seriesReview(data.periodSeries,data.period);return;}
  if(data.signal){signalReview(signals.find((item)=>item.id===data.signal));return;}
  if(data.restoreDoc){const d=documents.find((doc)=>doc.id===Number(data.restoreDoc));d.nonrecurring=false;d.dismissedFor='';render();el('status').textContent=`Document #${d.id} is available for future review again (simulation).`;return;}
  if(data.dismissProposal || data.nonrecurring){
    const id=Number(data.dismissProposal||data.nonrecurring), d=documents.find((doc)=>doc.id===id);
    impact(data.nonrecurring?'Mark document not recurring':'Dismiss this suggestion',[`Document #${id}: ${d.title}`,data.nonrecurring?'Exclude this document from recurring-series suggestions. It remains in Paperless; this does not change the correspondent or any other document.':'Dismiss only this proposed series match. It may still belong to another series.','You can restore this document from All documents.'],{type:data.nonrecurring?'nonrecurring':'dismiss-proposal',id,series:data.series||''});return;
  }
  if(data.correctSeries){
    const s=series.find((item)=>item.id===data.correctSeries), members=documents.filter((d)=>d.member===s.id);
    const targets=sourceSeries().filter((item)=>item.id!==s.id);
    openReview('Correct series membership',s.name,`<p>Choose what needs correcting, then preview the documents that would move or remain. Series settings and period matches are reviewed separately.</p><label>Correction<select id="correction-operation"><option value="remove">Remove selected documents</option><option value="move">Move selected documents to another series</option><option value="split">Create a new series from selected documents</option><option value="merge">Combine all members with another series</option></select></label><div>${members.map((d)=>`<label class="check"><input type="checkbox" data-correction-doc="${d.id}">#${d.id} · ${escape(d.title)} · ${escape(d.period||'period unresolved')}</label>`).join('')||'<p>No confirmed members to correct.</p>'}</div><label>Destination series<select id="correction-target"><option value="">Choose if moving or combining</option>${targets.map((target)=>`<option value="${target.id}">${escape(target.name)} · ${target.docs.length} members</option>`).join('')}</select></label><label>New series name for a split<input id="correction-name" placeholder="New series name"></label><button id="correction-preview" class="primary">Preview correction</button><p id="correction-error" role="alert"></p>`,{type:'correction',series:s.id});return;
  }
  if(data.previewDocument){
    const d=documents.find((d)=>d.id===Number(data.previewDocument));
    const previous=reviewState?snapshotReview():null;
    openReview(d.title,`Synthetic document #${d.id}`,`<div class="sample-document"><h3>${escape(d.title)}</h3><p>Issued ${d.date}</p><p>Covered ${d.period||'unresolved'}</p><p>${d.kind} / account ${d.account||'unknown'}</p><hr><p>${escape(d.notification||'Notification channel/text: unknown')}</p><p>Download date: ${d.download||'unknown'}</p><p>Account evidence: ${extracted?'example OCR + stored evidence; user must verify':'stored metadata / existing OCR'}</p></div><p>The production design reuses OWL's document viewer, not a new PDF viewer.</p>${previous?'<button id="back-evidence">Back to evidence review</button>':''}`,{type:'document',previous});return;
  }
  if(data.rename){
    const s=series.find((s)=>s.id===data.rename);
    openReview('Name and matching rule',s.name,`<label>Series display name<input id="new-name" type="text" maxlength="120" value="${escape(s.name)}"></label><p>Keep account / purpose first. Cadence is a separate label, not repeated in every name.</p><h3>Rule for future suggestions</h3><p>Correspondent ${escape(source().name)} + ${s.kind} + account ending ${s.account}. Match only documents with a reviewed period. Suffix alone is not identity proof.</p><label class="check"><input id="rule-enable" type="checkbox">Use these reviewed criteria to suggest future matches</label><p class="hint">Suggested membership only. Does not confirm an expectation, match a payment or rewrite Paperless titles.</p><button id="name-impact">Preview name and rule</button>`,{type:'name',series:s.id});return;
  }
  if(data.account){
    openReview('Confirm account context','Harbor Bank',`<p>Selected Tyrion account ending ${data.account}. Proposed correspondent: Harbor Bank.</p><label class="check"><input id="account-ack" type="checkbox">I verified the account belongs to this correspondent</label><button id="account-continue" class="primary">Continue to expectation setup</button><p id="account-error" role="alert"></p>`,{type:'account',account:data.account});return;
  }
  switch(button.id){
    case 'close-review':case 'cancel-impact':closeReview();break;
    case 'back-impact':restoreReview(reviewState.previous);break;
    case 'clear-filters':el('search').value='';el('category-filter').value='';el('status-filter').value='';el('activity-filter').value='';el('activity-date').value='';el('evidence-date').value='';el('include-old').checked=true;el('include-closed').checked=false;el('only-reemerged').checked=false;renderDirectory();break;
    case 'simulate-reemerged':{
      const old=sources.find((s)=>s.id==='old');if(!reemerged){old.documents++;documents.push({id:801,source:'old',title:'Dec 2026 statement - Previous Card Services',date:'2026-12-25',period:'2026-12',account:'',kind:'Statement'});}reemerged=true;old.latest='2026-12-25';old.status='review';old.reason='New statement after 3 years; verify whether this is a new account or series.';activities.old=[{type:'new_document',date:'Dec 25',occurred:'2026-12-25',label:'New statement',detail:'Account unconfirmed',text:'New statement Dec 25, 2026; previous activity Nov 2023. Account identity unconfirmed.'}];render();el('status').textContent='Synthetic old correspondent reopened because new evidence appeared. No existing account or series was merged.';break;
    }
    case 'attention-refresh':render();el('status').textContent='Synthetic evaluation refreshed; only confirmed monitored policies produce missing findings.';break;
    case 'reopen-source':source().status='review';source().reason='Manually reopened for correspondent review';log('Correspondent review reopened');break;
    case 'signal-preview':{
      const state=reviewState, signal=signals.find((item)=>item.id===state.signal), resolution=el('signal-resolution').value, sourceId=el('signal-source').value;
      const selected=[...document.querySelectorAll('[data-signal-series]:checked')].map((input)=>input.dataset.signalSeries), revisit=el('signal-revisit').value;
      if(resolution==='linked'&&!sourceId||resolution==='deferred'&&!revisit){el('signal-error').textContent=resolution==='linked'?'Choose a correspondent.':'Choose a revisit date.';return;}
      impact('Relationship impact',[signal.label,resolution==='linked'?`Link to ${sources.find((s)=>s.id===sourceId).name}; series: ${selected.map((id)=>series.find((s)=>s.id===id).name).join(', ')||'none'}.`:resolution==='deferred'?`Revisit on ${revisit}; no document relationship is confirmed.`:'Record no document relationship for this signal only.',signal.resolution==='linked'&&resolution!=='linked'?`Remove the existing correspondent relationship and its ${signal.series.length} series links.`:'Review the selected relationship before confirming.','No series is created, monitoring changed, or Paperless documents modified.'],{type:'signal-apply',signal:signal.id,resolution,sourceId,selected,revisit});break;
    }
    case 'correction-preview':{
      const s=series.find((item)=>item.id===reviewState.series), operation=el('correction-operation').value;
      const members=documents.filter((d)=>d.member===s.id), chosen=[...document.querySelectorAll('[data-correction-doc]:checked')].map((input)=>Number(input.dataset.correctionDoc));
      const moving=operation==='merge'?members:members.filter((d)=>chosen.includes(d.id));
      const target=series.find((item)=>item.id===el('correction-target').value), newName=el('correction-name').value.trim();
      if(!moving.length||(['move','merge'].includes(operation)&&!target)||(operation==='split'&&!newName)){el('correction-error').textContent='Select documents and a destination or new name for this correction.';return;}
      const overlaps=target?moving.filter((d)=>target.periods.some((p)=>p.key===d.period)).map((d)=>d.period):[];
      const previous=snapshotReview();
      openReview('Correction preview',s.name,`<p><strong>Move or remove:</strong> ${moving.map((d)=>`#${d.id} (${escape(d.period||'period unresolved')})`).join(', ')}</p><p><strong>Remain:</strong> ${members.filter((d)=>!moving.includes(d)).map((d)=>`#${d.id}`).join(', ')||'none'}</p><p><strong>Destination:</strong> ${operation==='remove'?'Unassigned':escape(target?.name||newName)}</p>${overlaps.length?`<p class="notice">Possible overlapping periods: ${escape([...new Set(overlaps)].join(', '))}. Review copies or corrections before combining.</p>`:''}<p>Period evidence and each series' settings need an explicit impact review. This prototype preview does not apply the correction.</p><button id="back-correction">Back to correction</button>`,{type:'correction-preview',previous});break;
    }
    case 'back-correction':restoreReview(reviewState.previous);break;
    case 'analyze':{
      const docs=documents.filter((d)=>d.source===currentSource);
      openReview('Analyze documents',source().name,`<p>Suggest series using account, document type and covered period. Titles are not used for matching.</p><label>Document scope<select id="analysis-scope"><option value="all">All ${docs.length} shown fixture documents</option><option value="selected">Selected ${selectedDocuments.size} documents (including hidden selections)</option><option value="recent">Recent documents: issued from Nov 1, 2026</option></select></label><label class="check"><input id="analysis-ocr" type="checkbox">Also simulate OCR / account extraction for missing metadata</label><label class="check"><input id="analysis-fail" type="checkbox">Prototype: simulate an analysis failure</label><button id="run-analysis" class="primary">Analyze example evidence</button><p id="analysis-result" role="status"></p><p class="hint">Synthetic only. Membership and monitoring remain unchanged.</p>`,{type:'analysis'});if(selectedDocuments.size)el('analysis-scope').value='selected';break;
    }
    case 'run-analysis':{
      const scope=el('analysis-scope').value;
      const docs=documents.filter((d)=>d.source===currentSource&&(scope==='all'||scope==='selected'&&selectedDocuments.has(d.id)||scope==='recent'&&d.date>='2026-11-01'));
      if(!docs.length){el('analysis-result').textContent='No documents in this scope. Select documents or choose all; no changes made.';return;}
      if(el('analysis-fail').checked){el('analysis-result').textContent='Example analysis failed. Scope and selections retained; uncheck failure and retry. Existing evidence unchanged.';return;}
      if(el('analysis-ocr').checked)extracted=true;
      const previous=snapshotReview(), selected=reviewState.selectedProposals||[];
      const proposals=docs.filter((d)=>!d.member&&!d.nonrecurring).sort((a,b)=>(a.kind==='Receipt')-(b.kind==='Receipt')).map((d)=>{
        const match=sourceSeries().filter((s)=>s.account===d.account&&s.kind===d.kind);
        const validPeriod=/^\d{4}(-(?:0[1-9]|1[0-2]|Q[1-4]))?$/.test(d.period);
        const cadenceMatch=match.length===1&&(match[0].cadence==='monthly'?/^\d{4}-\d{2}$/.test(d.period):match[0].cadence==='quarterly'?/^\d{4}-Q[1-4]$/.test(d.period):/^\d{4}$/.test(d.period));
        return {doc:d.id,series:match.length===1?match[0].id:null,reason:!validPeriod?'Covered period unresolved or invalid':match.length!==1?'No unique account/type series match':!cadenceMatch?'Covered period does not fit series cadence':rules.some((r)=>r.series===match[0].id)?'Reviewed matching rule + account/type/period evidence':'Account + type + covered period evidence',eligible:match.length===1&&validPeriod&&cadenceMatch};
      }).filter((p)=>!p.series||documents.find((d)=>d.id===p.doc).dismissedFor!==p.series);
      openReview('Review analysis suggestions',`${docs.length} documents analyzed in ${scope} scope (simulation)`,`${proposals.map((p)=>{const d=documents.find((d)=>d.id===p.doc);return `<div class="analysis-proposal"><label><input type="checkbox" data-analysis-proposal="${p.doc}" ${p.eligible?'':'disabled'} ${p.eligible&&selected.includes(p.doc)?'checked':''}><strong>#${p.doc}: ${escape(d.title)}</strong></label><p>Proposed series: ${p.series?escape(series.find((s)=>s.id===p.series).name):'Needs user-defined series'}. ${escape(p.reason)}.</p>${p.eligible?'<p class="hint">Review possible same-period copies/corrections before confirming.</p>':'<p class="hint">Correct the period or use the same guided setup flow; not a confident membership suggestion.</p>'}<div class="review-actions"><button data-preview-document="${p.doc}">View document</button>${p.series?`<button data-dismiss-proposal="${p.doc}" data-series="${p.series}">Dismiss suggestion</button>`:''}<button data-nonrecurring="${p.doc}">Not recurring / not in a series</button></div></div>`;}).join('')||'<p>No new eligible membership suggestions. Confirmed members retained; isolated receipts remain accessible in documents.</p>'}<div class="review-actions"><button id="analysis-impact">Preview selected memberships</button><button id="back-analysis">Back to scope</button><a class="button" href="${setupLink(source())}">Describe a new series</a></div>`,{type:'analysis-results',proposals,previous});break;
    }
    case 'back-analysis':reviewState.previous.state.selectedProposals=[...document.querySelectorAll('[data-analysis-proposal]:checked')].map((input)=>Number(input.dataset.analysisProposal));restoreReview(reviewState.previous);break;
    case 'analysis-impact':{
      const ids=[...document.querySelectorAll('[data-analysis-proposal]:checked')].map((input)=>Number(input.dataset.analysisProposal));
      const proposals=reviewState.proposals.filter((p)=>ids.includes(p.doc));
      if(!proposals.length){el('review-subtitle').textContent='Select eligible suggestions first. Unresolved evidence cannot be automatically assigned.';return;}
      impact('Analysis membership impact',proposals.map((p)=>`#${p.doc} -> ${series.find((s)=>s.id===p.series).name}; covered period ${documents.find((d)=>d.id===p.doc).period}`).concat(['Membership only. Existing policies, Paperless metadata and payment actions remain unchanged. Overlaps stay visible.']),{type:'analysis-apply',proposals});break;
    }
    case 'review-activity':openReview('Latest document / payment / action evidence',source().name,`${activities[currentSource].map((a)=>`<p>${escape(a.text)}</p>`).join('')}<p class="notice">Posted payment evidence is not operator completion. Possible payment is unconfirmed. A paid action does not cover a missing document period.</p><p>Production would open the existing Action Review / payment evidence pane. This mockup makes no payment or status mutation.</p>`,{type:'activity'});break;
    case 'category-preview':openReview('Edit correspondent category',source().name,`<p>Category groups correspondents in OWL. It is not a payee link.</p><label>Category<select id="source-category">${['Financial','Utilities','Insurance','Uncategorized'].map((name)=>`<option ${source().category===name?'selected':''}>${name}</option>`).join('')}</select></label><fieldset class="category-options"><legend>Where should this change apply?</legend><label class="choice"><input type="radio" name="category-scope" value="owl" checked><span><strong>OWL only</strong><small>Update this correspondent's category. Paperless documents are unchanged.</small></span></label><label class="choice"><input type="radio" name="category-scope" value="tag"><span><strong>OWL and Paperless documents</strong><small>Also propose adding a category tag to the ${source().documents} existing documents for this correspondent. Existing tags remain; future documents are not automatically tagged.</small></span></label></fieldset><label>Paperless tag to add<select id="category-tag" disabled><option value="">Choose a tag</option><option>Financial</option><option>Utilities</option><option>Insurance</option></select></label><p class="hint">Proposed writeback only; actual tag scope and persistence require implementation.</p><button id="category-impact" class="primary">Preview changes</button>`,{type:'category-edit'});break;
    case 'category-impact':{
      const category=el('source-category').value, tag=document.querySelector('[name="category-scope"]:checked').value==='tag'?el('category-tag').value:'';
      if(document.querySelector('[name="category-scope"]:checked').value==='tag'&&!tag){el('review-subtitle').textContent='Choose a Paperless tag to preview.';return;}
      impact('Category changes',[`OWL: ${source().name}: ${source().category} → ${category}.`,tag?`Paperless: add “${tag}” to ${source().documents} existing correspondent documents; keep existing tags. Future documents are not automatically tagged.`:'Paperless: no changes.','No payee, series membership or monitoring changes.'],{type:'category',category,tag});break;
    }
    case 'bulk-preview':{
      const decision=el('bulk-decision').value;
      const ids=[...document.querySelectorAll('[data-bulk-series]:checked')].map((input)=>input.dataset.bulkSeries);
      if(decision==='expected'&&!ids.length){el('status').textContent='Select at least one series, or use Set up what should arrive when there is no history.';return;}
      if(decision==='wait'&&!el('revisit-date').value){el('status').textContent='Choose a revisit date before previewing.';return;}
      const selected=series.filter((s)=>ids.includes(s.id));
      const affected=decision==='expected'?selected:sourceSeries();
      impact('Correspondent-wide decision',[`Scope: ${source().name}; decision: ${decision}`,`Affected series: ${affected.map((s)=>s.name).join('; ')||'none'}`,decision==='expected'?'Selected groups enter series settings review. Existing monitoring is preserved; no new alerts activate.':decision==='not_expected'?`${affected.filter((s)=>s.monitored).length} active monitoring policies would stop. Existing document membership remains.`:decision==='wait'?`Revisit ${el('revisit-date').value}; existing monitoring is unchanged.`:'Inactive discovery evidence is suppressed, not deleted. Material new activity can reopen review. Active monitoring is unchanged.',`Review note: ${el('source-note').value.trim()||'none'}`],{type:'bulk',decision,ids:affected.map((s)=>s.id),date:el('revisit-date').value,note:el('source-note').value.trim()});break;
    }
    case 'name-impact':{
      const name=el('new-name').value.trim();if(!name){el('review-subtitle').textContent='Enter a series name before previewing.';return;}
      const state=reviewState;impact('Name / rule impact',[`Series list and timeline: ${name}`,'Document titles retain period first, vendor last; no Paperless writeback.',el('rule-enable').checked?'Future arrivals: propose matches from the reviewed account/type/period criteria. Never auto-confirm.':'No new suggestion rule.'],{type:'name-apply',series:state.series,name,rule:el('rule-enable').checked});break;
    }
    case 'match-impact':{
      const state=reviewState,s=series.find((s)=>s.id===state.series);
      const ids=[...document.querySelectorAll('[data-match]:checked:not(:disabled)')].map((input)=>Number(input.dataset.match));
      if(state.near&&!documents.find((d)=>d.id===state.near).member)ids.push(state.near);
      const period=el('match-period')?.value || null;
      const docs=documents.filter((d)=>ids.includes(d.id));
      if(!docs.length){el('review-subtitle').textContent='Select a proposed document first.';return;}
      if(docs.some((d)=>d.member&&d.member!==s.id || d.account!==s.account || d.kind!==s.kind || !(period||d.period))){el('review-subtitle').textContent='Blocked: verify unassigned membership, account, document type and covered period first.';return;}
      if(state.near&&period&&period!==state.period){el('review-subtitle').textContent='The reviewed covered period does not match this occurrence.';return;}
      impact('Membership impact',[`Confirm membership of ${ids.map((id)=>'#'+id).join(', ')} in ${s.name}.`,'Preserve existing membership and policy. Possible same-period overlaps stay reviewable.','Coverage is unchanged. Match a confirmed member to a period in a separate review step.'],{type:'match-apply',series:s.id,ids,period});break;
    }
    case 'review-period':seriesReview(reviewState.series,el('period-to-review').value);break;
    case 'period-impact':{
      const state=reviewState,s=series.find((s)=>s.id===state.series),id=Number(el('primary-document').value),d=documents.find((d)=>d.id===id);
      if(!d||d.member!==s.id||d.period!==state.period||d.account!==s.account||d.kind!==s.kind){el('review-subtitle').textContent='Choose a confirmed qualifying member with the correct account, type and reviewed period.';return;}
      impact('Period match impact',[`Use confirmed member #${id} as primary for ${state.period}.`,'All other documents remain members or candidates; no duplicate deletion or merge.',s.monitored?'This confirmed monitored occurrence is covered once.':'Record the period match; monitoring remains off. No missing alerts activate.','Primary designation and multi-document coverage are proposed behavior, not a backend capability claim.'],{type:'period-apply',series:s.id,period:state.period,id});break;
    }
    case 'grace-impact':impact('Occurrence-only grace extension',[`Extend ${reviewState.period} grace through Jan 5, 2027.`,'Occurrence becomes within grace for this synthetic evaluation, not fulfilled. Other periods and base policy are unchanged.'],{type:'grace',series:reviewState.series,period:reviewState.period});break;
    case 'retrieve-example':el('review-subtitle').textContent='Example retrieval requested. Success unknown; missing state unchanged until qualifying evidence is confirmed.';break;
    case 'back-evidence':restoreReview(reviewState.previous);break;
    case 'account-continue':if(!el('account-ack').checked)el('account-error').textContent='Confirm the correspondent relationship first.';else window.location.href=`guided-series.html?source=Harbor+Bank&entry=account&account=${reviewState.account}`;break;
    case 'apply-impact':{
      if(!el('impact-ack').checked){el('impact-error').textContent='Review and acknowledge the impact before applying.';return;}
      const state=reviewState;let message='';
      if(state.type==='signal-apply'){
        const signal=signals.find((item)=>item.id===state.signal);
        signal.resolution=state.resolution;signal.source=state.resolution==='linked'?state.sourceId:'';signal.series=state.resolution==='linked'?state.selected:[];signal.revisit=state.resolution==='deferred'?state.revisit:'';
        closeReview();render();el('status').textContent=`Relationship decision saved for ${signal.label} (simulation). No series or monitoring changed.`;break;
      }
      if(state.type==='nonrecurring'||state.type==='dismiss-proposal'){
        const doc=documents.find((d)=>d.id===state.id);
        if(state.type==='nonrecurring')doc.nonrecurring=true;else doc.dismissedFor=state.series;
        closeReview();log(state.type==='nonrecurring'?`Document #${doc.id} marked not recurring / not in a series`:`Suggestion for document #${doc.id} dismissed`);break;
      }
      if(state.type==='category'){source().category=state.category;message=`OWL category ${state.category} saved${state.tag?`; add “${state.tag}” to ${source().documents} Paperless documents simulated`:' without Paperless writes'}`;}
      if(state.type==='bulk'){
        const affected=series.filter((s)=>state.ids.includes(s.id));
        if(state.decision==='not_expected'){source().status='not_expected';affected.forEach((s)=>{s.monitored=false;s.periods.filter((p)=>['missing','upcoming','due_soon'].includes(p.state)).forEach((p)=>{p.state='unmonitored';});});}
        if(state.decision==='wait')source().status='waiting';
        if(state.decision==='ignore')source().status='ignored';
        source().reason=state.decision==='expected'?'Review settings for each selected series':state.decision==='not_expected'?'No series expected; membership retained':state.decision==='wait'?`Revisit on ${state.date}; monitoring preserved`:'Inactive discovery evidence ignored; monitoring preserved';
        message=source().reason+(state.note?`; note: ${state.note}`:'');
      }
      if(state.type==='name-apply'){const s=series.find((s)=>s.id===state.series);s.name=state.name;if(state.rule)rules.push({series:s.id,account:s.account,kind:s.kind});message=`Series renamed to ${state.name}${state.rule?'; suggestion-only matching rule recorded':''}`;}
      if(state.type==='match-apply'){
        const s=series.find((s)=>s.id===state.series);
        confirmMembers(s,state.ids,state.period);
        message=`Confirmed ${state.ids.length} memberships; coverage and existing policy unchanged. Review period matching separately`;
      }
      if(state.type==='analysis-apply'){
        state.proposals.forEach((proposal)=>confirmMembers(series.find((s)=>s.id===proposal.series),[proposal.doc]));
        message=`Confirmed ${state.proposals.length} reviewed analysis suggestions; coverage, policies and payment actions unchanged`;
      }
      if(state.type==='period-apply'){const s=series.find((s)=>s.id===state.series),p=s.periods.find((p)=>p.key===state.period);p.primary=state.id;p.state=s.monitored?'confirmed':'unmonitored';message=`Period ${state.period} matched to primary #${state.id}; counted once, other evidence retained; policy unchanged`;}
      if(state.type==='grace'){const s=series.find((s)=>s.id===state.series),p=s.periods.find((p)=>p.key===state.period);p.state='due_soon';p.extended='2027-01-05';message='Occurrence grace extended; not fulfilled';}
      closeReview();log(message);break;
    }
  }
});
document.addEventListener('input',(event)=>{if(event.target.id==='search')renderDirectory();if(event.target.id==='document-search')renderDocuments();});
document.addEventListener('change',(event)=>{
  const d=event.target.dataset;
  if(event.target.name==='category-scope') el('category-tag').disabled=event.target.value!=='tag';
  if(d.correctAccount){documents.find((doc)=>doc.id===Number(d.correctAccount)).account=event.target.value.trim();renderDocuments();}
  if(d.correctPeriod){documents.find((doc)=>doc.id===Number(d.correctPeriod)).period=event.target.value.trim();renderDocuments();}
  if(d.analyzeDoc){event.target.checked?selectedDocuments.add(Number(d.analyzeDoc)):selectedDocuments.delete(Number(d.analyzeDoc));renderDocuments();}
  if(d.bulkSeries){event.target.checked?bulkSelection.add(d.bulkSeries):bulkSelection.delete(d.bulkSeries);}
  if(['category-filter','status-filter','include-old','include-closed','only-reemerged','group-by','sort-by','activity-filter','activity-date','evidence-date'].includes(event.target.id))renderDirectory();
  if(['attention-filter','attention-source','attention-kind','attention-importance'].includes(event.target.id))renderAttention();
  if(event.target.id==='signal-filter')renderSignals();
  if(event.target.id==='signal-resolution'||event.target.id==='signal-source'){
    const checked=[...document.querySelectorAll('[data-signal-series]:checked')].map((input)=>input.dataset.signalSeries);
    renderSignalFields(event.target.id==='signal-source'?[]:checked);
  }
});
document.addEventListener('keydown',(event)=>{if(event.key==='Escape'&&!el('review').hidden)closeReview();});
render();
const initial = new URLSearchParams(window.location.search);
const initialSource = initial.get('correspondent') || 'harbor';
if (initial.get('route')==='source' && sources.some((s)=>s.id===initialSource)) {
  openSource(initialSource);
  if (['series','timeline','documents'].includes(initial.get('view'))) { sourceView=initial.get('view');renderSource(); }
  if (series.some((item)=>item.id===initial.get('series')&&item.source===initialSource)) seriesReview(initial.get('series'));
  if (initial.get('activity')==='1') el('review-activity').click();
} else if (['attention','accounts'].includes(initial.get('route'))) {
  route(initial.get('route'));
}
