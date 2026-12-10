import {candidateCsv,spotifyUrl} from './engine.mjs';

const $ = selector => document.querySelector(selector);
const $$ = selector => [...document.querySelectorAll(selector)];
const worker = new Worker('./worker.mjs',{type:'module'});
const pending = new Map();
let messageId = 0;
function ask(action, payload) {
  return new Promise((resolve,reject) => {
    const id = ++messageId;
    pending.set(id,{resolve,reject});
    worker.postMessage({id,action,payload});
  });
}
worker.onmessage = ({data:{id,result,error}}) => {
  const request = pending.get(id);
  if (!request) return;
  pending.delete(id);
  if (error) request.reject(Error(error));
  else request.resolve(result);
};
worker.onerror = () => {
  for (const request of pending.values()) request.reject(Error('The analysis worker could not start. Reload this page and try again.'));
  pending.clear();
};

const defaults = () => ({from:'',to:'',minMs:0,query:'',word:'',artist:'',slot:null,utc:false,field:'both',metric:'tracks',minTracks:2});
const state = {view:'explore',tab:'words',filters:defaults(),data:null,summary:null,selected:null, draft:null,
  stored:false,busy:false,clusterLimit:8,rowLimit:30,sort:'plays',timeMetric:'plays',scope:null};
const fmt = new Intl.NumberFormat();
const monthFmt = new Intl.DateTimeFormat(undefined,{month:'short',year:'numeric',timeZone:'UTC'});
const dayFmt = new Intl.DateTimeFormat(undefined,{month:'short',day:'numeric',year:'numeric',timeZone:'UTC'});
const months = period => monthFmt.format(new Date(period+'-01T00:00:00Z'));
const days = day => dayFmt.format(new Date(day+'T00:00:00Z'));
const zone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Browser local time';
const weekday = ['Mon','Tue','Wed','Thu','Fri','Sat','Sun'];
const n = value => fmt.format(value);
const esc = value => String(value ?? '').replace(/[&<>"']/g,char => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[char]));
const title = row => row.title || 'Track name unavailable';
const artist = row => row.artist || 'Artist unavailable';
const isActive = (x,y) => x === y ? 'true' : 'false';
const clock = hour => String(hour).padStart(2,'0')+':00';
const slotText = slot => weekday[Math.floor(slot/24)]+' '+clock(slot%24);
function duration(ms) {
  if (ms === 0) return '0 min';
  if (ms < 60000) return '<1 min';
  const minutes = Math.floor(ms/60000);
  return minutes < 60 ? n(minutes)+' min' : n(Math.floor(minutes/60))+' h '+(minutes%60)+' min';
}
const durationFor = row => row.known ? duration(row.ms) : 'Unavailable';
const metricName = metric => ({tracks:'Tracks',artists:'Artists',plays:'Plays',ms:'Listening time'})[metric];
const metricValue = (metric,value,known=1) => metric === 'ms' ? known ? duration(value) : 'Unavailable' : n(value);
const numberLabel = (number, singular, plural=singular+'s') => n(number)+' '+(number===1 ? singular : plural);
const activeTracks = () => new Map((state.summary?.trackList ?? []).map(row=>[row.id,row]));
const options = (entries,current) => entries.map(([value,name]) =>
  `<option value="${value}" ${String(value)===String(current) ? 'selected' : ''}>${name}</option>`).join('');
const emptyState = message => `<div class="empty panel"><p>${message}</p></div>`;
let noticeTimer, searchTimer, analysisId = 0;

function notify(message) {
  $('#notice').textContent = message;
  $('#notice').hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(()=>$('#notice').hidden=true,4500);
}
function focusButton(selector, attribute, value) {
  $$(selector).find(el => el.getAttribute(attribute) === String(value))?.focus({preventScroll:true});
}
function navigate(view,focus=true) {
  state.view=view;
  $('#landing').hidden = view !== 'explore' || Boolean(state.data);
  $('#workspace').hidden = view !== 'explore' || !state.data;
  $('#source-page').hidden = view !== 'source';
  $('#candidate-page').hidden = view !== 'candidate';
  $$('.nav').forEach(button => {
    button.classList.toggle('active',button.dataset.view===view);
    if (button.dataset.view===view) button.setAttribute('aria-current','page');
    else button.removeAttribute('aria-current');
  });
  if (view==='source') renderSource();
  if (view==='candidate') renderDraft();
  if (focus) {
    window.scrollTo({top:0});
    const headings={explore:state.data?'#page-heading':'.intro h1',source:'#source-page h1',candidate:'#candidate-page h1'};
    $(headings[view]).focus({preventScroll:true});
  }
}

function sourceError(error) {
  $$('.import-error').forEach(el => { el.hidden = !error; el.textContent = error || ''; });
}
function setBusy(busy) {
  state.busy=busy;
  $$('.file-input, [data-action="demo"], [data-action="remember"], [data-action="forget"], [data-action="unload"]').forEach(el=>el.disabled=busy);
  $$('.dropzone strong').forEach(el=>el.textContent=busy?'Working…':'Choose files');
  $$('.dropzone').forEach(el=>el.setAttribute('aria-busy',String(busy)));
}

async function load(action,files) {
  if (state.busy) return;
  setBusy(true);
  sourceError('');
  try {
    const next=await ask(action,files);
    if (!next) return;
    state.data=next;
    if (action==='restore') state.stored=true;
    state.summary=null;
    state.selected=null;
    state.scope=null;
    state.draft=null;
    state.filters=defaults();
    state.tab='words';
    state.clusterLimit=8;
    state.timeMetric='plays';
    state.sort='plays';
    state.rowLimit=30;
    syncFilters();
    updateDraftBadge();
    renderSource();
    $('#dataset-label').textContent=state.data.demo?'SAMPLE DATA · FICTIONAL HISTORY':'SPOTIFY ACCOUNT EXPORT';
    $('#dataset-range').textContent='Reading your listening history…';
    $('#stats').innerHTML='';
    $('#results').innerHTML=emptyState('Finding patterns…');
    navigate('explore',action!=='restore');
    await analyze();
  } catch (error) {
    sourceError(error.message);
    if (action==='restore') notify(error.message);
  } finally {
    setBusy(false);
    $$('.file-input').forEach(input=>input.value='');
  }
}

function syncFilters() {
  const f=state.filters;
  $('#query').value=f.query;
  $('#from').value=f.from;
  $('#to').value=f.to;
  $('#duration').value=String(f.minMs);
  $('#date-error').hidden=true;
}
async function analyze() {
  if (!state.data) return;
  const request=++analysisId;
  $('#results').setAttribute('aria-busy','true');
  try {
    const summary=await ask('analyze',state.filters);
    if (request!==analysisId || !state.data) return;
    state.summary=summary;
    state.rowLimit=30;
    if (!summary.clusters.some(c=>c.id===state.selected)) state.selected=summary.clusters[0]?.id;
    renderSummary();
    renderResults();
  } catch (error) {
    if (request===analysisId) notify(error.message);
  } finally {
    if (request===analysisId) $('#results').setAttribute('aria-busy','false');
  }
}

function renderSummary() {
  const {total,coverage,trackList,artistList}=state.summary;
  const dataRange=coverage.first===coverage.last ? days(coverage.first) : days(coverage.first)+' – '+days(coverage.last);
  $('#dataset-range').textContent=dataRange+' · '+(state.filters.utc?'UTC':zone);
  const stats=[
    ['Play events',n(total.plays),total.plays!==coverage.plays ? 'of '+n(coverage.plays)+' imported' : 'From this dataset'],
    ['Listening time',durationFor(total),total.known<total.plays ? 'Known for '+n(total.known)+' of '+n(total.plays)+' plays' : 'Recorded playback time'],
    ['Unique tracks',n(trackList.length),'Distinct tracks in view'],
    ['Artists',n(artistList.length),'Named artist credits in view']
  ];
  $('#stats').innerHTML=stats.map(([label,value,sub])=>`<div class="stat panel"><span>${label}</span><strong>${esc(value)}</strong><small>${sub}</small></div>`).join('');
  const f=state.filters;
  const chips=[
    [f.word,'word','Word · '+f.word],
    [f.artist,'artist','Artist · '+f.artist],
    [f.slot!==null,'slot',f.slot!==null ? slotText(f.slot) : ''],
    [state.scope,'scope',state.scope ? 'Cluster · '+state.scope.label : '']
  ].filter(([show])=>show);
  $('#filter-chips').hidden=!chips.length;
  $('#filter-chips').innerHTML=chips.map(([,key,label])=>`<button class="chip" data-remove="${key}" aria-label="Remove filter ${esc(label)}">${esc(label)} <span aria-hidden="true">×</span></button>`).join('');
  $('#clear-filters').disabled=!(f.query||f.from||f.to||f.minMs||chips.length);
}
function renderResults() {
  $$('.section-tabs button').forEach(button=>{
    const selected=button.dataset.tab===state.tab;
    button.classList.toggle('active',selected);
    button.setAttribute('aria-pressed',String(selected));
  });
  if (!state.summary) return;
  const {total}=state.summary;
  $('#results').innerHTML=state.tab==='words' ? renderWords() : state.tab==='time' ? renderTime() :
    total.plays ? renderRows() : emptyState('No plays in this view. Clear a filter or try a different date range.');
}
function renderWords() {
  const {clusters,recurringTerms}=state.summary;
  const f=state.filters;
  const selected=clusters.find(cluster=>cluster.id===state.selected);
  const heading=`<div class="result-head"><div><h2>Word clusters</h2><p>Find recurring words across track titles and artist names.</p></div>
    <div class="result-controls">
      <label>Look in<select data-setting="field">${options([['both','Titles + artists'],['title','Track titles'],['artist','Artist names']],f.field)}</select></label>
      <label>Rank by<select data-setting="metric">${options([['tracks','Unique tracks'],['artists','Unique artists'],['plays','Play events'],['ms','Listening time']],f.metric)}</select></label>
      <label>Minimum tracks<select data-setting="minTracks">${options([[2,'2 tracks'],[3,'3 tracks'],[5,'5 tracks'],[10,'10 tracks']],f.minTracks)}</select></label>
    </div></div>`;
  if (!selected) return heading+emptyState(state.summary.total.plays?'No words repeat across enough tracks in this view. Try both fields or lower the minimum.':'No plays in this view. Clear a filter or try a different date range.');
  const cards=clusters.slice(0,state.clusterLimit).map((cluster,i)=>`<button class="cluster-card" data-cluster="${esc(cluster.id)}" aria-pressed="${isActive(cluster.id,state.selected)}" style="--accent:var(--spectrum-${i%4})">
    <span aria-hidden="true" class="cluster-icon"><i></i><i></i><i></i></span>
    <span class="card-text"><strong>${esc(cluster.words.slice(0,3).map(word=>word.term).join(' · '))}${cluster.words.length>3?` <small>+${cluster.words.length-3}</small>`:''}</strong>
    <small>${numberLabel(cluster.tracks,'track')} · ${numberLabel(cluster.artists,'artist')} · ${numberLabel(cluster.plays,'play')}</small></span>
  </button>`).join('');
  const max=Math.max(...selected.words.map(row=>row.value),1);
  const matches=activeTracks();
  const exampleRows=selected.trackIds.slice(0,5).map(id=>matches.get(id));
  const titleText=selected.words.map(word=>word.term).join(' · ');
  return heading+`<div class="cluster-layout">
    <section class="panel cluster-list" aria-label="Available clusters">
      <div class="list-head"><h3>Patterns</h3><span>${n(clusters.length)} found</span></div>
      ${cards}
      ${clusters.length>state.clusterLimit?`<button data-action="more-clusters" class="button subtle">Show more patterns</button>`:''}
    </section>
    <section class="panel cluster-detail">
      <div class="cluster-heading"><div><div class="micro">${selected.words.length>1?'SHARED WORDS':'RECURRING WORD'}</div><h3>${esc(titleText)}</h3>
      <p>${numberLabel(selected.tracks,'matching track')} · ${numberLabel(selected.artists,'named artist')} · ${numberLabel(selected.plays,'play')}${selected.words.length>1?' · '+numberLabel(selected.sharedTracks,'track')+' with 2+ terms':''}</p></div>
      <button data-action="draft" class="button primary">Build playlist draft</button></div>
      <div class="word-list"><div class="word-head"><span>Word</span><span>${metricName(f.metric)}</span></div>
      ${selected.words.map(row=>`<button data-word="${esc(row.term)}" class="word-row" aria-pressed="${isActive(f.word,row.term)}">
        <span><strong>${esc(row.term)}</strong><small>${numberLabel(row.tracks,'track')} · ${numberLabel(row.artists,'artist')} · titles ${n(row.titleTracks)} / artists ${n(row.artistTracks)}</small></span>
        <span class="word-meter"><span class="meter" style="--size:${row.value/max*100}%"></span><b>${esc(metricValue(f.metric,row.value,row.known))}</b></span>
      </button>`).join('')}</div>
      <div class="list-head example-head"><h4>Matching tracks</h4><button data-action="cluster-tracks" class="button subtle">See all ${n(selected.tracks)}</button></div>
      <ol class="mini-tracks">${exampleRows.map(row=>`<li><span><strong>${esc(title(row))}</strong><small>${esc(artist(row))}</small></span><span>${numberLabel(row.plays,'play')}</span></li>`).join('')}</ol>
    </section></div>
    <details class="method panel"><summary>How these patterns are calculated</summary>
    <p>Words need to appear on at least ${n(f.minTracks)} distinct tracks in this view. Multi-word clusters group terms that repeatedly occur on the same tracks. Click a word to filter the explorer. Each term counts once per track, and the cluster totals count each matching track once.</p>
    <p>Clusters use the 100 highest-ranked recurring terms, or all ${n(recurringTerms)} when fewer qualify. Common filler words and some version suffixes are omitted. Artist-name words can reflect a single artist’s catalogue. Artist counts and the track list show how widely a pattern is shared. A track can appear in more than one cluster.</p>
    <p>These patterns come from the selected metadata fields. The import supplies no audio features, genre labels, or lyrics.</p></details>`;
}
function renderRows() {
  const isTrack=state.tab==='tracks';
  const {trackList,artistList}=state.summary;
  const scopedIds=state.scope ? new Set(state.scope.ids) : null;
  const source=isTrack ? trackList.filter(row=>!scopedIds||scopedIds.has(row.id)) : artistList;
  const rows=[...source].sort((a,b)=>{
    if (state.sort==='ms') return Number(Boolean(b.known))-Number(Boolean(a.known)) || b.ms-a.ms || b.plays-a.plays;
    if (state.sort==='name') return (isTrack?title(a):a.name).localeCompare(isTrack?title(b):b.name);
    if (state.sort==='tracks' && !isTrack) return b.tracks-a.tracks || b.plays-a.plays;
    return b.plays-a.plays || b.ms-a.ms;
  });
  const label=isTrack?'Tracks':'Artists';
  return `<div class="result-head"><div><h2>${label}</h2><p>${numberLabel(rows.length,label.toLowerCase().slice(0,-1))} ${state.scope && isTrack?'in this cluster':'in this view'}.</p></div>
    <label>Sort by<select data-setting="sort">${options([['plays','Play events'],['ms','Listening time'],...(!isTrack?[['tracks','Unique tracks']]:[]),['name','Name']],state.sort)}</select></label></div>
    ${rows.length?`<div class="panel table-wrap"><table><thead><tr><th scope="col">${isTrack?'Track':'Artist'}</th><th scope="col">${isTrack?'Artist':'Tracks'}</th><th scope="col">Plays</th><th scope="col">Listening time</th></tr></thead><tbody>
    ${rows.slice(0,state.rowLimit).map(row=>`<tr><th scope="row">${isTrack ? trackName(row) : `<button data-artist="${esc(row.key)}" class="text-button" aria-label="Explore ${esc(row.name)}">${esc(row.name)}</button>`}</th><td>${isTrack?esc(artist(row)):n(row.tracks)}</td><td>${n(row.plays)}</td><td>${esc(durationFor(row))}</td></tr>`).join('')}
    </tbody></table></div>` : emptyState('No matching entries.') }
    ${rows.length>state.rowLimit?`<button class="button secondary show-more" data-action="more-rows">Show more ${label.toLowerCase()}</button>`:''}`;
}
function trackName(row) {
  const url=spotifyUrl(row.uri);
  return (url?`<a href="${url}" target="_blank" rel="noopener noreferrer">${esc(title(row))}</a>`:`<span>${esc(title(row))}</span>`) +
    (row.album?`<small>${esc(row.album)}</small>`:'');
}
function periods(first,last) {
  const result=[];
  if (!first || !last || first>last) return result;
  const date=new Date(first.slice(0,7)+'-01T00:00:00Z');
  while (date.toISOString().slice(0,7)<=last.slice(0,7)) {
    result.push(date.toISOString().slice(0,7));
    date.setUTCMonth(date.getUTCMonth()+1);
  }
  return result;
}
function renderTime() {
  const {months:items,heat,coverage,total}=state.summary;
  const f=state.filters;
  const metric=state.timeMetric;
  const lookup=new Map(items.map(row=>[row.period,row]));
  const points=periods(f.from>coverage.first?f.from:coverage.first,f.to && f.to<coverage.last?f.to:coverage.last);
  const maxMonth=Math.max(1,...items.map(row=>row[metric]));
  const maxHeat=Math.max(1,...heat.map(row=>row[metric]));
  const topSlot=heat.reduce((best,row,i)=>row[metric]>heat[best][metric]?i:best,0);
  const label=metric==='plays'?'Play events':'Listening time';
  const heatNote=heat[topSlot][metric]? `${slotText(topSlot)} is the busiest hour by ${label.toLowerCase()}.` : 'No values for this metric in the current view.';
  const tabSlot=f.slot??topSlot;
  return `<div class="result-head"><div><h2>Time patterns</h2><p>See when you listened. Select a month or hour to filter the explorer.</p></div>
    <div class="result-controls"><label>Measure<select data-setting="timeMetric">${options([['plays','Play events'],['ms','Listening time']],metric)}</select></label>
    <label>Timezone<select data-setting="utc">${options([['false',esc(zone)],['true','UTC']],f.utc)}</select></label></div></div>
    <section class="panel time-card"><div class="list-head"><h3>By month</h3><span>${label}</span></div>
    ${points.length?`<div class="trend-scroll"><div class="trend" style="--points:${points.length}">
      ${points.map(period=>{
        const row=lookup.get(period);
        const value=row?.[metric]??0;
        const labelText=months(period)+' · '+metricValue(metric,value,row?.plays ? row.known : 1);
        return `<button class="bar-slot" data-month="${period}" title="${esc(labelText)}" aria-label="${esc(labelText)}">
          <span aria-hidden="true" class="trend-bar" style="--height:${value/maxMonth*100}%"></span><small aria-hidden="true">${esc(months(period))}</small></button>`;
      }).join('')}</div></div>`:'<p>No months within this date range.</p>'}
      ${metric==='ms'&&total.known<total.plays?'<p class="subtle-text">Time totals include plays with a recorded duration.</p>':''}
    </section>
    <section class="panel time-card"><div class="list-head"><div><h3>Weekday × hour</h3><p>${heatNote}</p></div><span>${label}</span></div>
    <div class="heat-scroll"><div class="heat-grid">
      <span></span>${Array.from({length:24},(_,hour)=>`<span class="axis">${hour%3===0?String(hour).padStart(2,'0'):''}</span>`).join('')}
      ${weekday.map((day,i)=>`<span class="axis day">${day}</span>${heat.slice(i*24,i*24+24).map((row,j)=>{
        const slot=i*24+j;
        const level=row[metric] ? Math.max(1,Math.ceil(5*Math.sqrt(row[metric]/maxHeat))) : 0;
        const labelText=slotText(slot)+' · '+metricValue(metric,row[metric],row.plays ? row.known : 1);
        return `<button class="heat-cell heat-${level}" tabindex="${slot===tabSlot?0:-1}" data-slot="${slot}" aria-pressed="${isActive(slot,f.slot)}" title="${esc(labelText)}" aria-label="${esc(labelText)}"></button>`;
      }).join('')}`).join('')}
    </div></div><div class="heat-legend"><span>Fewer</span>${[0,1,2,3,4,5].map(i=>`<i class="heat-${i}"></i>`).join('')}<span>More</span></div></section>`;
}

function renderSource() {
  const data=state.data;
  if (!data) {
    $('#source-detail').innerHTML=`<h2>What gets imported</h2><p>Track and artist names, listening timestamps, and playback duration when Spotify supplies it. Extended history can also contain album names and track links.</p><p>Import processing happens on this device. You can choose to remember an import in this browser.</p>${state.stored?'<div class="data-actions"><button data-action="restore" class="button secondary">Reopen saved import</button><button data-action="forget" class="button subtle">Forget saved import</button></div>':''}`;
    return;
  }
  const {report}=data;
  const skipped=report.nonMusic+report.invalidTime+report.unidentified+report.duplicate;
  $('#source-detail').innerHTML=`<h2>${data.demo?'Fictional sample':'Current import'}</h2>
    <p>${numberLabel(data.plays,'music play')} from ${numberLabel(report.files.length,'source file')}.</p>
    ${data.demo?'<p>The sample uses invented tracks. Spotify links are unavailable.</p>':`<ul class="file-list">${report.files.map(file=>`<li>${esc(file)}</li>`).join('')}</ul>`}
    ${report.ignoredFiles.length?`<p>${numberLabel(report.ignoredFiles.length,'file')} contained no recognized listening records.</p>`:''}
    ${skipped?`<p>Excluded ${n(report.nonMusic)} non-music events, ${n(report.invalidTime)} invalid timestamps, ${n(report.unidentified)} unidentified events and ${n(report.duplicate)} overlapping rows.</p>`:''}
    <details><summary>Field availability</summary><ul>
      <li>${numberLabel(data.missingUri,'track')} without a Spotify URI</li>
      <li>${numberLabel(data.missingArtist,'track')} without an artist name</li>
      <li>${numberLabel(data.missingTitle,'track')} without a title</li>
      <li>${numberLabel(data.missingTimePlayed,'play')} without playback duration</li>
    </ul><p>Artist counts use the artist credit Spotify exports. Rows with no link can still appear in a draft.</p></details>
    <div class="data-actions">${data.demo?'':`<button data-action="remember" class="button secondary">Remember this import</button>`}
    ${state.stored?`<button data-action="forget" class="button subtle">Forget saved import</button>`:''}
    <button data-action="unload" class="button subtle">Close current history</button></div>
    <p class="subtle-text">${state.stored?'An import is saved in this browser.':'No import is saved in this browser.'}</p>`;
}

function updateDraftBadge() {
  const badge=$('#draft-count');
  badge.hidden=!state.draft;
  badge.textContent=state.draft?.rows.filter(row=>row.keep).length??0;
}
function renderDraft() {
  updateDraftBadge();
  const draft=state.draft;
  if (!draft) {
    $('#candidate-content').innerHTML=emptyState('Choose a word cluster and build a playlist draft from its matching tracks.');
    return;
  }
  const kept=draft.rows.filter(row=>row.keep);
  const missing=kept.filter(row=>!row.uri).length;
  $('#candidate-content').innerHTML=`<div class="panel draft-card"><div class="draft-head">
    <label>Draft name<input type="text" maxlength="150" id="draft-name" value="${esc(draft.name)}"></label>
    <div class="data-actions"><button data-action="export" class="button primary" ${kept.length?'':'disabled'}>Export selected CSV</button>
    <button data-action="copy" class="button secondary" ${kept.length?'':'disabled'}>Copy tracklist</button></div></div>
    <p>From ${esc(draft.label)} · ${n(kept.length)} of ${n(draft.rows.length)} selected${missing?' · '+numberLabel(missing,'track')+' without a Spotify link':''}.</p>
    <p class="subtle-text">Uncheck tracks to exclude them. Use the order controls to rearrange the draft.</p>
    <div class="draft-rows">${draft.rows.slice(0,draft.limit).map((row,index)=>`<div class="draft-row ${row.keep?'':'muted-row'}">
      <input type="checkbox" data-keep="${row.id}" aria-label="Include ${esc(title(row))} by ${esc(artist(row))}" ${row.keep?'checked':''}>
      <div class="draft-track">${trackName(row)}<small>${esc(artist(row))} · ${numberLabel(row.plays,'play')}</small></div>
      <div class="order"><button data-move="-1" data-id="${row.id}" ${index===0?'disabled':''} aria-label="Move ${esc(title(row))} earlier">↑</button>
        <button data-move="1" data-id="${row.id}" ${index===draft.rows.length-1?'disabled':''} aria-label="Move ${esc(title(row))} later">↓</button></div></div>`).join('')}</div>
    ${draft.rows.length>draft.limit?'<button class="button secondary show-more" data-action="more-draft">Show more tracks</button>':''}</div>`;
}
async function draftAction(action) {
  const draft=state.draft;
  if (!draft) return;
  const rows=draft.rows.filter(row=>row.keep);
  if (action==='export') {
    const filename=(draft.name.trim()||'playlist-draft').replace(/[\\/:*?"<>|\x00-\x1f]/g,'-');
    const link=document.createElement('a');
    link.href=URL.createObjectURL(new Blob(['\uFEFF',candidateCsv(rows)],{type:'text/csv;charset=utf-8'}));
    link.download=filename+'.csv';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),2000);
  } else {
    try {
      await navigator.clipboard.writeText([draft.name,...rows.map(row=>`${artist(row)} — ${title(row)}${row.uri?' '+spotifyUrl(row.uri):''}`)].join('\n'));
      notify('Tracklist copied.');
    } catch { notify('Clipboard access is unavailable. Export the selected tracks as a CSV.'); }
  }
}

for (const target of ['#landing-source','#manage-source']) $(target).append($('#import-template').content.cloneNode(true));
$$('.file-input').forEach(input=>input.addEventListener('change',()=>{if(input.files.length) void load('import',[...input.files]);}));
$$('.dropzone').forEach(zoneEl=>{
  zoneEl.addEventListener('dragover',event=>{event.preventDefault();zoneEl.classList.add('dragging');});
  zoneEl.addEventListener('dragleave',()=>zoneEl.classList.remove('dragging'));
  zoneEl.addEventListener('drop',event=>{
    event.preventDefault();
    zoneEl.classList.remove('dragging');
    if (event.dataTransfer.files.length) void load('import',[...event.dataTransfer.files]);
  });
});
$('#home').addEventListener('click',event=>{event.preventDefault();navigate('explore');});
$('#query').addEventListener('input',event=>{
  clearTimeout(searchTimer);
  state.filters.query=event.target.value.trim();
  searchTimer=setTimeout(analyze,160);
});
function applyDates() {
  const from=$('#from').value,to=$('#to').value;
  $('#date-error').hidden=!(from&&to&&from>to);
  if (!$('#date-error').hidden) return;
  Object.assign(state.filters,{from,to});
  void analyze();
}
$('#from').addEventListener('change',applyDates);
$('#to').addEventListener('change',applyDates);
$('#duration').addEventListener('change',event=>{state.filters.minMs=Number(event.target.value);void analyze();});
document.addEventListener('input',event=>{
  if (event.target.id==='draft-name' && state.draft) state.draft.name=event.target.value;
});
document.addEventListener('change',event=>{
  const el=event.target;
  const key=el.dataset.setting;
  if (key==='field' || key==='metric' || key==='minTracks' || key==='utc') {
    state.filters[key]=key==='minTracks'?Number(el.value):key==='utc'?el.value==='true':el.value;
    if (key==='field') state.filters.word='';
    void analyze().then(()=>focusButton('[data-setting]','data-setting',key));
  }
  if (key==='sort' || key==='timeMetric') {
    state[key]=el.value;
    renderResults();
    focusButton('[data-setting]','data-setting',key);
  }
  if (el.dataset.keep!==undefined) {
    const row=state.draft.rows.find(row=>row.id===Number(el.dataset.keep));
    row.keep=el.checked;
    renderDraft();
    focusButton('[data-keep]','data-keep',el.dataset.keep);
  }
});
$('#results').addEventListener('keydown',event=>{
  const current=event.target.dataset.slot;
  const step=({ArrowRight:1,ArrowLeft:-1,ArrowUp:-24,ArrowDown:24})[event.key];
  if (current===undefined || !step) return;
  event.preventDefault();
  const next=$(`[data-slot="${(Number(current)+step+168)%168}"]`);
  event.target.tabIndex=-1;
  next.tabIndex=0;
  next.focus();
});

document.addEventListener('click',async event=>{
  const button=event.target.closest('button');
  if (!button) return;
  const d=button.dataset;
  if (d.view) navigate(d.view);
  if (d.tab) {
    state.tab=d.tab;
    state.rowLimit=30;
    if (state.sort==='tracks' && d.tab!=='artists') state.sort='plays';
    if (d.tab!=='tracks' && state.scope) { state.scope=null; renderSummary(); }
    renderResults();
  }
  if (d.cluster) {
    state.selected=d.cluster;
    renderResults();
    focusButton('[data-cluster]','data-cluster',d.cluster);
  }
  if (d.word) {
    state.filters.word=state.filters.word===d.word?'':d.word;
    await analyze();
    focusButton('[data-word]','data-word',d.word);
  }
  if (d.artist) {
    state.filters.artist=d.artist;
    state.tab='tracks';
    state.scope=null;
    await analyze();
  }
  if (d.month) {
    const date=new Date(d.month+'-01T00:00:00Z');
    date.setUTCMonth(date.getUTCMonth()+1,0);
    const start=d.month+'-01', end=date.toISOString().slice(0,10);
    state.filters.from=state.filters.from>start?state.filters.from:start;
    state.filters.to=state.filters.to && state.filters.to<end?state.filters.to:end;
    syncFilters();
    await analyze();
    focusButton('[data-month]','data-month',d.month);
  }
  if (d.slot!==undefined) {
    const slot=Number(d.slot);
    state.filters.slot=state.filters.slot===slot?null:slot;
    await analyze();
    const cell=$(`[data-slot="${slot}"]`);
    if (cell) { $('[data-slot][tabindex="0"]').tabIndex=-1; cell.tabIndex=0; cell.focus({preventScroll:true}); }
  }
  if (d.remove) {
    if (d.remove==='scope') state.scope=null;
    else state.filters[d.remove]=d.remove==='slot'?null:'';
    await analyze();
  }
  if (d.move) {
    const rows=state.draft.rows;
    const i=rows.findIndex(row=>row.id===Number(d.id));
    const j=i+Number(d.move);
    [rows[i],rows[j]]=[rows[j],rows[i]];
    if (j>=state.draft.limit) state.draft.limit+=40;
    renderDraft();
    const move=$(`[data-id="${d.id}"][data-move="${d.move}"]`);
    (move.disabled?$(`[data-id="${d.id}"][data-move="${-Number(d.move)}"]`):move).focus({preventScroll:true});
  }
  if (!d.action) return;
  if (d.action==='demo') await load('demo');
  if (d.action==='restore') await load('restore');
  if (d.action==='clear') {
    const {utc,field,metric,minTracks}=state.filters;
    state.filters={...defaults(),utc,field,metric,minTracks};
    state.scope=null;
    syncFilters();
    await analyze();
  }
  if (d.action==='more-clusters') {
    const index=state.clusterLimit;
    state.clusterLimit+=8;
    renderResults();
    $$('[data-cluster]')[index]?.focus({preventScroll:true});
  }
  if (d.action==='more-rows') {
    state.rowLimit+=30;
    renderResults();
    $('#results [data-action="more-rows"]')?.focus({preventScroll:true});
  }
  if (d.action==='more-draft') {
    const index=state.draft.limit;
    state.draft.limit+=40;
    renderDraft();
    $$('[data-keep]')[index]?.focus();
  }
  if (d.action==='draft' || d.action==='cluster-tracks') {
    const selected=state.summary.clusters.find(row=>row.id===state.selected);
    const label=selected.words.map(row=>row.term).join(' · ');
    if (d.action==='draft') {
      if (state.draft && !confirm('Replace the current playlist draft?')) return;
      const map=activeTracks();
      state.draft={label,limit:40,name:selected.words.map(row=>row.term).join(' / ').slice(0,150),
        rows:selected.trackIds.map((id,index)=>({...map.get(id),keep:index<30}))};
      navigate('candidate');
    } else {
      state.scope={label,ids:selected.trackIds};
      state.tab='tracks';
      state.rowLimit=30;
      state.sort='plays';
      renderSummary();
      renderResults();
      $('[data-tab="tracks"]').focus({preventScroll:true});
    }
  }
  if (d.action==='export' || d.action==='copy') await draftAction(d.action);
  if (['remember','forget','unload'].includes(d.action) && !state.busy) {
    setBusy(true);
    try {
      await ask(d.action);
      if (d.action==='unload') {
        analysisId++;
        Object.assign(state,{data:null,summary:null,draft:null,scope:null});
        updateDraftBadge();
        navigate('explore');
      } else {
        state.stored=d.action==='remember';
        renderSource();
        notify(state.stored?'This import will be restored in this browser.':'Saved import removed.');
      }
    } catch (error) { notify(error.message); }
    finally { setBusy(false); }
  }
});
navigate('explore',false);
void load('restore');
