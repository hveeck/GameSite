/* A House Divided v2.0.8 — selectable county-value heatmap and conquest scouting. */
(function(){
 'use strict';
 if(typeof cards==='undefined'||typeof setPanel!=='function'||typeof territories==='undefined')return;
 let metric='value', selectedDetails=-1, lastSignature='';
 const modes={value:'Overall value',economy:'Economy',population:'Population',unrest:'Low unrest'};
 const stats=document.createElement('section');
 stats.className='card war-panel left county-stats-panel';stats.dataset.panel='stats';
 stats.innerHTML='<button class="panel-close" aria-label="Close Stats">×</button><div class="section-head"><span>COUNTY STATISTICS</span><span>STRATEGIC ATLAS</span></div><p class="stats-intro">See which counties are economically valuable and how difficult they may be to govern.</p><div class="county-stats-choices" role="group" aria-label="County map measurement"></div><div class="stats-gradient"><span>LOWER</span><i></i><span>HIGHER</span></div><div class="county-stats-summary"></div><div class="county-stats-detail"></div><div class="county-stats-ranking"></div><div class="county-stats-disclaimer">The values are relative to other counties on this map, not guaranteed post-conquest income. Geography, war costs and diplomatic consequences still matter.</div>';
 stats.querySelector('.panel-close').onclick=()=>{layer='political';document.querySelector('[data-map="political"]')?.classList.add('active');setPanel(null);update()};
 cards.stats=stats;
 document.querySelector('main.war-room').append(stats);
 const left=document.querySelector('.war-rail.left');
 const launch=document.createElement('button');launch.dataset.open='stats';launch.innerHTML='<span>▦</span>Stats';launch.title='Stats · county values and unrest';
 launch.onclick=()=>{const opening=openPanel!=='stats';if(opening){metric='value';lastSignature='';layer='stats';document.querySelectorAll('[data-map]').forEach(b=>b.classList.remove('active'));}else{layer='political';document.querySelector('[data-map="political"]')?.classList.add('active');}setPanel(opening?'stats':null);update();};
 left?.querySelector('[data-open="world"]')?.after(launch);
 const choices=stats.querySelector('.county-stats-choices');
 for(const [key,name] of Object.entries(modes)){
  const b=document.createElement('button');b.dataset.metric=key;b.textContent=name;
  b.onclick=()=>{metric=key;lastSignature='';update()};choices.append(b);
 }
 function cap(v,min,max){return Math.max(min,Math.min(max,v))}
 function percentile(values){
  const order=values.map((v,i)=>({v,i})).sort((a,b)=>a.v-b.v),scores=new Array(values.length);
  const denom=Math.max(1,values.length-1);
  order.forEach((entry,i)=>{scores[entry.i]=100*i/denom});return scores;
 }
 // County economy includes existing simulated commerce, industrial production and resource output.
 // Owner stability and county integration are existing game mechanics, not new unrest simulation.
 function calculate(){
  const total=territories.length;
  const economies=new Array(total),populations=new Array(total),safety=new Array(total);
  for(let i=0;i<total;i++){
   const t=territories[i],owner=countries[t.owner],integration=typeof countyIntegration==='function'?countyIntegration(t):1;
   const economy=Math.max(0,t.p*(t.e||0)+.55*(t.industryOutput||0)+.45*(t.resourceOutput||0));
   economies[i]=Math.log1p(economy*100);
   populations[i]=Math.log1p(Math.max(0,t.p)*1000);
   // Core counties are fully integrated; conquered counties require time to settle.
   safety[i]=cap((owner?.stability??50)*.65+integration*35,0,100);
  }
  const econPct=percentile(economies),popPct=percentile(populations);
  return territories.map((t,i)=>({i,t,economy:econPct[i],population:popPct[i],unrest:safety[i],value:cap(econPct[i]*.5+popPct[i]*.3+safety[i]*.2,0,100)}));
 }
 let records=[];
 function color(value){
  const v=cap(value,0,100),h=v<50?5+v*.72:41+(v-50)*1.85;
  return `hsl(${h.toFixed(1)} 63% ${v<20?37:41}%)`;
 }
 function scoresHtml(r){return '<div class="stats-subvalues"><span>Economy <b>'+Math.round(r.economy)+'</b></span><span>Population <b>'+Math.round(r.population)+'</b></span><span>Low unrest <b>'+Math.round(r.unrest)+'</b></span></div>'}
 function render(){
  const signature=metric+'|'+selectedCounty+'|'+(gameMode==='player'?humanId:'watch')+'|'+(typeof daysElapsed==='number'?Math.floor(daysElapsed/30):year)+'|'+territories.reduce((n,t)=>n+(t.owner+1)*(t.i+11),0);
  if(signature===lastSignature)return;
  lastSignature=signature;
  for(const b of choices.querySelectorAll('button')){const active=b.dataset.metric===metric;b.classList.toggle('active',active);b.setAttribute('aria-pressed',String(active))}
  const myId=gameMode==='player'?humanId:null;
  const neighborSet=new Set();
  if(myId!==null&&myId!==undefined){
   for(const t of territories){if(t.owner!==myId)continue;for(const j of countyGraph[t.i]||[])if(territories[j]?.owner!==myId)neighborSet.add(j)}
  }
  const entries=records.filter(r=>myId===null||myId===undefined?r.t.owner>=0:r.t.owner!==myId);
  const reachable=neighborSet.size?entries.filter(r=>neighborSet.has(r.i)):entries;
  const top=reachable.slice().sort((a,b)=>b[metric]-a[metric]).slice(0,8);
  stats.querySelector('.county-stats-summary').textContent=(myId!==null&&myId!==undefined&&neighborSet.size?'Best directly adjacent foreign counties':'Highest-rated counties nationwide')+' · '+modes[metric];
  const selectedRecord=records[selectedCounty]||(selectedDetails>=0?records[selectedDetails]:null);
  stats.querySelector('.county-stats-detail').innerHTML=selectedRecord?'<div class="stats-inspected"><div class="stats-inspected-title">'+selectedRecord.t.name+', '+selectedRecord.t.state+' <strong>'+Math.round(selectedRecord[metric])+'/100</strong></div><small>'+countries[selectedRecord.t.owner]?.name+' · '+Math.round(selectedRecord.t.p*1e6).toLocaleString('en-US')+' residents · '+Math.round(100-selectedRecord.unrest)+' unrest index</small>'+scoresHtml(selectedRecord)+'</div>':'<p class="stats-prompt">Click any county to inspect its scores.</p>';
  const box=stats.querySelector('.county-stats-ranking');
  box.innerHTML='<div class="stats-rank-title">TOP TARGETS <small>Click to inspect</small></div>'+top.map((r,idx)=>'<button data-county="'+r.i+'"><b>'+String(idx+1).padStart(2,'0')+'</b><span>'+r.t.name+', '+r.t.state+'<small>'+countries[r.t.owner]?.name+'</small></span><strong style="color:'+color(r[metric])+'">'+Math.round(r[metric])+'</strong></button>').join('');
  box.querySelectorAll('[data-county]').forEach(b=>b.onclick=()=>{selectedDetails=selectedCounty=+b.dataset.county;selected=territories[selectedCounty].state;lastSignature='';update();});
 }
 function repaint(){
  if(layer!=='stats'||!geomReady||!countyEls.length)return;
  records=calculate();
  for(const r of records){const el=countyEls[r.i];if(!el)continue;el.setAttribute('fill',color(r[metric]));el.classList.toggle('stats-spotlight',selectedCounty===r.i);}
 }
 const baseUpdate=update;
 update=function(){baseUpdate();if(layer==='stats'){repaint();if(openPanel==='stats')render()}};
 // Existing map click behavior opens Intel. Keep Stats in view while still selecting the county.
 document.querySelector('#map')?.addEventListener('click',ev=>{
  if(layer!=='stats'||!ev.target.closest('path[data-i]'))return;
  selectedDetails=+ev.target.closest('path[data-i]').dataset.i;
  setPanel('stats');lastSignature='';render();
 });
 document.querySelector('#map')?.addEventListener('pointerover',ev=>{
  if(layer!=='stats')return;const path=ev.target.closest('path[data-i]');if(!path)return;
  const r=records[+path.dataset.i];if(!r)return;
  const score=Math.round(r[metric]);
  document.getElementById('mapFooter').textContent=r.t.name+' County, '+r.t.state+' · '+modes[metric]+' '+score+'/100 · click for details';
 });
 // Switching to an ordinary map layer returns to the expected political controls.
 document.querySelectorAll('[data-map]').forEach(b=>b.addEventListener('click',()=>{if(openPanel==='stats')setPanel(null);lastSignature=''}));
})();
