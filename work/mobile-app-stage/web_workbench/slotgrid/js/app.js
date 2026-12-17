'use strict';
(function boot(){
  const G=window.SLOTGRID;
  const defaults={
    page:'trip',theme:'day',motion:'full',phase:'idle',slotsView:'today',weekDay:(new Date().getDay()||7),viewWeek:null,
    mapOpen:false,mapRouteView:'leg',dayRouteTarget:'selected',mode:'walk',rain:false,dockOpen:true,haptic:true,sound:false,notifications:false,
    threshold:25,season:'summer',periodShift:0,stairs:true,mapDrag:false,mapLevel:'standard',
    pressure:'balanced',lunch:['12:00','13:15'],quiet:['23:00','06:30'],focusMax:3,
    speeds:{walk:4.8,bike:13.5,ebike:19,snow:3.6},overheads:{walk:0,bike:2,ebike:3,snow:2},
    budget:G.data.ACTIVE_TRIP.totalBudgetMin,stop:0,omit:[],queue:0,delay:0,drift:0,
    lastDrift:0,legAt:Date.now(),classAt:Date.now(),closed:[],positions:{},overrides:{},simRisk:false,
    manualPositionAt:null,returnHome:null,activeBlockTarget:null,
    events:G.data.EVENT_BLOCKS.map(v=>({...v})),placed:[],selected:null,build:false,emergency:false,focus:null,dismissedFocusKey:null,
    filter:'all',parsed:null,manual:false,phaseClock:Date.now(),openSetup:-1,proposals:Object.fromEntries(G.data.EVOLUTION_PROPOSALS.map(v=>[v.id,null])),
    redDot:true,pipeline:0,auditDone:false,lastDiff:null,hardLocked:false,routeWindow:null,paired:false,
    routeOrder:[],routeOrderCampusId:'',routeLegModes:{},routeExcludedEventIds:[],routeSkippedEventIds:[],wireMode:false,
    sessionStart:Date.now(),_version:1
  };
  function mergeState(saved){
    const s={...defaults,...saved};
    for(const key of ['naturalPlanPreview','cyclePreview','activeV2Conflict','autoPreview','reviewReport','agentResult','agentBusy','agentDetailsOpen','agentCommandText','agentCommitFeedback','agentStageEvents','agentCommitFlash'])delete s[key];
    delete s.planMode;
    for(const k of ['speeds','overheads','overrides','positions','proposals','routeLegModes'])s[k]={...defaults[k],...(saved[k]||{})};
    s.events=Array.isArray(saved.events)?saved.events.map(e=>({...e})):defaults.events.map(e=>({...e}));
    s.placed=Array.isArray(saved.placed)?saved.placed:[];
    s.closed=Array.isArray(saved.closed)?saved.closed:[];
    s.omit=Array.isArray(saved.omit)?saved.omit:[];
    s.routeOrder=Array.isArray(saved.routeOrder)?saved.routeOrder.filter(id=>typeof id==='string'):[];
    s.routeExcludedEventIds=Array.isArray(saved.routeExcludedEventIds)?saved.routeExcludedEventIds:[];
    s.routeSkippedEventIds=Array.isArray(saved.routeSkippedEventIds)?saved.routeSkippedEventIds:[];
    s.deletedBuiltinPhrases={suggest:[],incident:[],...saved.deletedBuiltinPhrases};
    s.autoClassView=saved.autoClassView!==false;
    s.queue=Number(saved.queue)||0;s.phase=['idle','travel','handle','finish','class','focus'].includes(s.phase)?s.phase:'idle';
    s.theme=s.theme==='night'?'night':'day';s.motion=['full','calm','off'].includes(s.motion)?s.motion:'full';
    s.mapRouteView=s.mapRouteView==='day'?'day':'leg';
    if(!['today','tomorrow','selected'].includes(s.dayRouteTarget))s.dayRouteTarget='selected';
    G.initProfiles(s,saved);
    return s;
  }
  function applyLunchInput(el,state){
    const key=el.dataset.toggle;
    const index=key==='lunch-start'?0:1;
    state.lunch[index]=el.value;
    const normalized=G.normalizeLunchTimes(state.lunch);
    if(!normalized.corrected)return;
    state.lunch=normalized.times;
    const endInput=document.querySelector('[data-toggle="lunch-end"]');
    if(endInput)endInput.value=normalized.times[1];
    G.toast('午休按 24 小时制已自动校正为 '+normalized.times[1]);
    G.reconcile();
  }
  let saved=null;
  try{saved=JSON.parse(localStorage.getItem('slotgrid-preview')||'null');}catch{saved=null;}
  G.state=mergeState(saved||{});
  G.state.lunch=G.normalizeLunchTimes(G.state.lunch).times;
  if(location.protocol==='file:')G.state.theme=G.state.theme==='night'?'night':'day';
  let persistTimer=0;
  function flushPersist(){
    persistTimer=0;
    try{G.snapshotCampus?.();const store={...G.state};delete store.pipelineTimer;delete store.parsed;delete store.lastDiff;delete store._version;
      delete store.naturalPlanPreview;delete store.cyclePreview;delete store.activeV2Conflict;delete store.autoPreview;delete store.reviewReport;
      delete store.agentResult;delete store.agentBusy;delete store.agentDetailsOpen;delete store.agentCommandText;delete store.agentCommitFeedback;delete store.agentStageEvents;delete store.agentCommitFlash;
      localStorage.setItem('slotgrid-theme',G.state.theme==='night'?'night':'day');
      localStorage.setItem('slotgrid-preview',JSON.stringify(store));}catch{/* Private browsing and storage limits fall back to an in-memory session. */}
  }
  G.persist=(immediate=false)=>{
    try{localStorage.setItem('slotgrid-theme',G.state.theme==='night'?'night':'day');}catch{}
    clearTimeout(persistTimer);
    if(immediate){flushPersist();return;}
    persistTimer=setTimeout(flushPersist,240);
  };
  G.tabData=[['trip','行程','TRIP','trip'],['slots','课表','SLOTS','slots'],['plan','规划','PLAN','plan'],['setup','我的','SETUP','setup']];
  let railTimer;
  function setVisualTab(tabs,id){
    if(tabs.dataset.visualTab===id)return;
    tabs.dataset.visualTab=id;
    tabs.querySelectorAll('.tab').forEach(button=>button.classList.toggle('is-rail-active',button.dataset.value===id));
  }
  function syncRail(tabs,page){
    clearTimeout(railTimer);
    const rail=tabs.querySelector?.('.tab-rail');
    if(!rail){setVisualTab(tabs,page);return;}
    const fullMotion=typeof G.fullMotion==='function'?G.fullMotion():G.state.motion==='full'&&!matchMedia('(prefers-reduced-motion: reduce)').matches;
    setVisualTab(tabs,page);
    rail.classList.toggle('is-moving',fullMotion);
    if(fullMotion)railTimer=setTimeout(()=>rail.classList.remove('is-moving'),280);
  }
  G.goto=page=>{if(!G.views[page])return;const changed=page!==G.state.page;if(page==='setup'&&G.state.page!==page)G.state.openSetup=-1;if(page==='trip'&&G.state.page!==page)G.syncLiveState?.(false);G.state.page=page;G.render(changed);if(changed)document.querySelector('#screen').scrollTop=0;};
  G.toast=message=>{
    const box=document.querySelector('#toast');box.textContent=message;box.classList.add('show');clearTimeout(box.timer);box.timer=setTimeout(()=>box.classList.remove('show'),2200);
  };
  G.close=()=>{document.querySelector('#overlay').innerHTML='';document.body.classList.remove('has-sheet');};
  G.sheet=(eyebrow,title,body)=>{

    const target=document.querySelector('#overlay');
    target.innerHTML='<div class="scrim" data-action="dismiss"><section class="sheet'+(/COMMIT|DEFER/.test(eyebrow)?' decision-gate':'')+'" role="dialog" aria-modal="true" aria-label="'+G.esc(title)+'"><div class="sheet-top"><span class="eyebrow">// '+G.esc(eyebrow)+'</span><button data-action="dismiss" class="icon-btn" aria-label="关闭">×</button></div><h2>'+title+'</h2><div class="sheet-content">'+body+'</div></section></div>';
    document.body.classList.add('has-sheet');
    if(!matchMedia('(prefers-reduced-motion: reduce)').matches&&G.state.motion==='full'&&!target.querySelector('.decision-gate'))target.querySelector('.sheet').classList.add('sheet-enter');
  };
  let committedView;
  const drafts = new Map();
  const draftFields = '#ingest-input,#comms-input,#manual-title,#manual-type,#manual-duration,.phrase-form input';
  function snapshot(s){
    return {prevTab:s.page, prevScene:s.page==='trip'?(G.currentRoutePreview()?'route':s.phase):s.page==='plan'?'events':s.page,
      prevFilter:s.filter, prevSlotsView:s.slotsView, prevWeekDay:s.weekDay, prevBuild:s.build,
      prevStop:s.stop, eventIds:new Set(s.events.map(e=>e.id))};
  }
  G.render=(focus=false)=>{
    G.reconcileReturnHome();
    document.documentElement.dataset.theme=G.state.theme;
    document.documentElement.dataset.motion=G.state.motion;
    document.body.dataset.page=G.state.page;
    G.patchHTML(document.querySelector('#theme-key'),G.icon(G.state.theme==='day'?'moon':'sun',17)+'<span>'+ (G.state.theme==='day'?'NIGHT':'DAY')+'</span>');
    const screen=document.querySelector('#screen'), device=document.querySelector('#device');
    const next=snapshot(G.state), previous=committedView, cue=G.motionCue(previous,next);
    if(G.dragRegion && cue)G.cancelDrag?.();
    const s=G.state,page=s.page;
    if(s.routeWindow&&!G.currentRoutePreview()){
      s.mapRouteView=s.routeWindow.backView||s.mapRouteView;
      s.routeWindow=null;
      s.wireMode=false;
    }
    if(s.page==='trip'&&s.phase==='idle'&&!s.routeWindow){
      s.budget=G.currentLiveGap()?.mins||0;
    }
    const route=G.route(),risk=!(page==='trip'&&s.routeWindow)&&G.critical(route);
    const scene=page+(['trip','plan'].includes(page)?'/'+next.prevScene:'');
    const pageChanged=screen.dataset.page!==page;
    if(risk && device.dataset.risk==='nominal')G.sound('alarm');
    device.dataset.risk=risk?'critical':'nominal';
    document.querySelector('.atlas-plate').dataset.risk=device.dataset.risk;
    document.querySelector('#system-status').innerHTML='<i class="lamp"></i> '+(risk?'ALERT // CRITICAL':'LOCAL PREVIEW');
    const wasEvents=previous?.prevTab==='plan' && previous.prevScene==='events';
    const isEvents=page==='plan';
    if(wasEvents && !isEvents){
      for(const field of screen.querySelectorAll(draftFields)) drafts.set(field.id||field.name,field.value);
    }
    const before=new Map([...screen.querySelectorAll('[data-count]')].map(el=>[el.dataset.count,Number(el.textContent)]));
    if(!G.dragRegion)G.patchHTML(screen,G.views[page](),pageChanged,fragment=>{
    for(const el of fragment.querySelectorAll('[data-count]'))el.dataset.target=el.textContent;
    for(const el of fragment.querySelectorAll('.hero,.telemetry,.next-card,.event-row,.topo')){
      el.classList.add('chassis');
      if(el.matches('.hero,.telemetry')){
        el.insertAdjacentHTML('afterbegin','<div class="hero-depth" aria-hidden="true"><b>'+(s.phase==='idle'?'STANDBY':'TRIP')+'</b><svg viewBox="0 0 300 60"><path d="M0 56h91l36-36h64l12-12h87"/></svg></div><i class="risk-pillar"></i><div class="corner-locks" aria-hidden="true"><i></i><i></i><i></i><i></i></div>');
      }
    }
    });
    screen.dataset.scene=scene;
    screen.dataset.page=page;
    committedView=next;
    if(isEvents && !wasEvents){
      for(const field of screen.querySelectorAll(draftFields)){
        const key=field.id||field.name;
        if(drafts.has(key))field.value=drafts.get(key);
      }
    }
    G.syncCampusDisplay();
    const isNativeShell=document.documentElement.dataset.nativeShell==='true';
    const atlas=isNativeShell?null:document.querySelector('#campus-art');
    if(atlas){
      const mapKey=JSON.stringify([s.campus.id,s.campus.name,s.campus.nodes,s.campus.edges,route.steps,s.position,s.closed,s.stop,G.activeMode(),s.queue,risk,s.mapView]);
      if(atlas.dataset.route!==mapKey){atlas.innerHTML=G.campusArt();atlas.dataset.route=mapKey;}
    }
    screen.querySelectorAll('[data-count]').forEach(el=>{
      const end=Number(el.dataset.target);
      G.count(el,before.get(el.dataset.count)??(pageChanged?0:end),end);
    });
    if(cue)G.dispatchMotion(screen,cue,next,previous);
    G.syncPlanMotion?.();
    document.querySelector('#device').dataset.active=G.state.page;
    const tabs=document.querySelector('#tabs'),index=G.tabData.findIndex(t=>t[0]===page);
    if(!tabs.children.length){
      tabs.innerHTML='<i class="tab-rail" aria-hidden="true"><i></i><i></i></i>'+G.tabData.map(([id,zh,en,icon])=>'<button data-action="tab" data-value="'+id+'" class="tab">'+G.icon(icon,19)+'<b>'+zh+'</b><small>'+en+'</small></button>').join('');
    }
    tabs.style.setProperty('--tab',index);
    tabs.querySelectorAll('.tab').forEach(button=>{
      const active=button.dataset.value===page;button.classList.toggle('active',active);button.setAttribute('aria-current',active?'page':'false');
    });
    syncRail(tabs,page);
    const moduleCode='0'+(index+1);
    document.querySelector('.module-mark').innerHTML='<b>'+moduleCode+'</b><i>'+moduleCode+'</i>';
    const dock=isNativeShell?null:document.querySelector('#dock'),state=G.state,margin=route.margin;
    if(dock){
      const dockParts=['<button class="dock-collapse" data-action="collapse">',(state.dockOpen?'−':'＋'),'</button>'];
      if(state.dockOpen){
        dockParts.push('<div class="eyebrow">// DIRECTOR DOCK</div><h2>演示导演台</h2>');
        dockParts.push('<div class="dock-section"><small>DISPLAY / THEME</small>',G.segment('theme',[['day','日间工业手册'],['night','深夜战术 HUD']],state.theme),'</div>');
        dockParts.push('<div class="dock-section"><small>MOTION PROFILE</small>',G.segment('motion',[['full','完整终末地动效'],['calm','精简模式'],['off','静态关闭']],state.motion),'</div>');
        dockParts.push('<div class="dock-section"><small>01 / TRIP STATE</small>',G.segment('phase-select',[['idle','待机简报'],['travel','赶路中'],['handle','办理中'],['class','上课安静态']],state.phase));
        dockParts.push('<div class="row">',G.btn('incident',G.icon('bolt',15)+' 突发插单','','tertiary'),G.btn('dock-toggle','雨雪慢行',String(state.rain),state.rain?'selected':'tertiary'),'</div>');
        dockParts.push('</div>');
        dockParts.push('<div class="dock-cues">'+
          G.btn('risk',G.icon('alert',15)+' 模拟高危态','',state.simRisk?'selected':'tertiary')+
          G.btn('sound',G.icon('sound',15)+' 机械微音效','',state.sound?'selected':'tertiary')+
          G.btn('boot',G.icon('sync',15)+' 重播开场','','tertiary')+'</div>');
        const liveMetric=route.isReturnHome
          ? '<span>RETURN ETA</span><b>'+G.esc(G.returnHomeEta(route))+'</b>'
          : route.isFreeErrand ? '<span>FREE ERRAND</span><b>'+G.esc(G.freeErrandEta(route))+'</b>'
          : '<span>NET MARGIN</span><b>'+(Number.isFinite(margin)?String(margin):'—')+' MIN</b>';
        dockParts.push('<div class="dock-section"><small>LIVE TELEMETRY</small><div class="dock-data">'+liveMetric+'</div><div class="dock-data"><span>ROAD NETWORK</span><b>',state.closed.length,' / ',String(state.campus.edges.length).padStart(2,'0'),' CLOSED</b></div><div class="dock-data"><span>DATA SOURCE</span><b>LOCAL PREVIEW</b></div></div>');
        dockParts.push(G.btn('focus',G.icon('expand')+' 全屏手机视口','','secondary'),'<div class="dock-foot">CLICK ANYWHERE TO OPERATE<br>STATE SYNCHRONIZED IN REAL TIME</div>');
      }else{dockParts.push('<span class="dock-closed-label">DIRECTOR<br>DOCK<br>+</span>');}
      G.patchHTML(dock,dockParts.join(''));
      document.querySelector('.restore').classList.toggle('visible',Boolean(state.fullscreen));
    }
    G.persist();
    if(focus){document.querySelector('#screen').focus({preventScroll:true});}
    G.tickTrip?.();G.tickTopology?.();
  };
  Object.assign(G.actions,{
    tab:id=>G.goto(id),
    theme:id=>{
      if(G.shutterRunning?.())return;
      const next=id || (G.state.theme==='day'?'night':'day');
      if(next===G.state.theme)return;
      const from=G.state.theme;
      const commit=()=>{G.state.theme=next;G.render();G.onThemeCommitted?.(next);};
      if(G.shutter)G.shutter(from,next,commit);else commit();
    },
    risk:()=>{G.state.simRisk=!G.state.simRisk;G.render();},
    sound:()=>{G.state.sound=!G.state.sound;G.render();G.sound('confirm');},
    boot:()=>G.boot(),
    motion:id=>{if(id===G.state.motion)return;G.state.motion=id;G.cancelFX();G.render();},
    collapse:()=>{G.state.dockOpen=!G.state.dockOpen;G.render();},
    focus:()=>{const s=G.state;s.fullscreen=!s.fullscreen;document.querySelector('#device').classList.toggle('fullscreen',s.fullscreen);document.querySelector('#dock').classList.toggle('hidden',s.fullscreen||!s.dockOpen);document.querySelector('.atlas').classList.toggle('dimmed',s.fullscreen);document.querySelector('.restore').classList.toggle('visible',s.fullscreen);},
    'phase-select':id=>{
      G.clearReturnHome();
      const s=G.state,trip=G.trip(),executing=['travel','handle'].includes(id);
      if(executing&&trip.targetKind==='block')return G.startPlannedTrip();
      const direct=executing&&!trip.stops.length;
      if(direct&&!trip.destination)return G.toast('当前没有可前往的目标');
      if(direct)G.setManualPosition(trip.destination);
      Object.assign(s,{phase:direct?'finish':id,activeBlockTarget:null,budget:G.currentGap()?.mins||G.data.ACTIVE_TRIP.totalBudgetMin,
        queue:0,drift:0,legAt:Date.now(),classAt:Date.now()});
      if(executing&&!direct)G.freezeTripStops?.();
      else s.stop=Math.min(Math.max(0,s.stop),Math.max(0,G.trip().stops.length-1));
      G.goto('trip');
    },
    'dock-toggle':()=>{G.state.rain=!G.state.rain;G.render();},
    dismiss:()=>G.close(),
  });
  document.addEventListener('click',event=>{
    const button=event.target.closest('[data-action]');if(!button)return;
    if(button.tagName==='BUTTON' && (button.disabled||button.getAttribute('aria-disabled')==='true'))return;
    const action=G.actions[button.dataset.action];if(typeof action!=='function')return;
    if(button.classList.contains('scrim') && event.target!==button)return;
    const kind=button.dataset.action;
    if(kind==='tab')G.sound('tab');
    else if(button.classList.contains('primary') && kind!=='clear')G.sound('confirm');
    G.feedback();action(button.dataset.value,event,button);
  });
  document.addEventListener('change',event=>{
    const el=event.target,s=G.state,key=el.dataset.toggle;
    if(!key&&!el.dataset.speed)return;
    if(key==='restore-file'){
      if(!el.files?.length)return;
      el.files[0].text().then(async content=>{
        if(G.restoreBackupNative){
          await G.restoreBackupNative(content);
          G.toast('JSON 备份已恢复并同步至 SQLite');
          return;
        }
        const backup=JSON.parse(content);
        if(!backup||typeof backup!=='object'||!Array.isArray(backup.events))throw new Error('invalid backup');
        clearInterval(G.state.pipelineTimer);G.state=mergeState(backup);G.state.lunch=G.normalizeLunchTimes(G.state.lunch).times;G.state.openSetup=6;G.state.page='setup';G.reconcile();G.render();G.toast('JSON 备份已恢复 │ 本地状态同步完成');
      }).catch(()=>G.toast('无法读取此 JSON 备份'));
      return;
    }
    if(key==='file'){if(el.files?.length)G.toast('已读取文件名 │ '+el.files[0].name+' · 本地导入演示');return;}
    if(key==='boot-frequency'){G.setBootFrequency?.(el.value);}
    else if(key==='threshold'){s.threshold=+el.value;G.reconcile();}
    else if(key==='shift')s.periodShift=+el.value;
    else if(key==='viewWeek'){s.viewWeek=Math.max(1,Math.min(25,Math.trunc(+el.value)||1));}
    else if(key==='focusMax'){s.focusMax=Math.max(2,Math.min(6,+el.value||3));}
    else if(['lunch-start','lunch-end','quiet-start','quiet-end'].includes(key)){
      if(key.startsWith('lunch'))applyLunchInput(el,s);
      else s.quiet[key.endsWith('start')?0:1]=el.value;
      G.reconcile();
    }
    else if(key==='map-drag')s.mapDrag=el.checked;
    else if(key==='season')s.season=el.value;
    else if(key==='allowLanSync')return G.setLanSyncConfig(el.checked);
    else if(key==='autoClassView'){s.autoClassView=el.checked;G.onAutoClassViewChanged?.(el.checked);}
    else if(key)s[key]=el.checked;
    if(el.dataset.speed){s.speeds[el.dataset.speed]=+el.value;}
    if(key==='season'||key==='shift'){
      G.syncCoursesToNative?.();
      G.persist();
      G.reconcile();
    }
    if(key==='file')return;
    G.render();
  });
  document.addEventListener('input',event=>{
    const el=event.target,key=el.dataset.toggle;
    if(key==='threshold')G.state.threshold=+el.value;
    else if(key==='shift')G.state.periodShift=+el.value;
    else if(key==='focusMax')G.state.focusMax=Math.max(2,Math.min(6,+el.value||3));
    else if(key==='lunch-start'||key==='lunch-end')applyLunchInput(el,G.state);
    if(el.dataset.speed){G.state.speeds[el.dataset.speed]=+el.value;G.render();}
  });
  document.addEventListener('keydown',e=>{
    if(e.key==='Escape')G.close();
    if((e.key==='Enter'||e.key===' ')&&e.target.matches('.map-node,.map-edge')){e.preventDefault();e.target.dispatchEvent(new MouseEvent('click',{bubbles:true}));}
  });
  document.querySelectorAll('.sigil').forEach(el=>{el.outerHTML=G.icon('logo',17);});
  G.state.openSetup=-1;
  G.syncLiveState(true);
  if(!G.state.returnHome&&['travel','handle'].includes(G.state.phase)&&!G.currentTripStop()){
    G.state.phase=G.trip().destination?'travel':'idle';
  }
  if(!G.views[G.state.page])G.state.page='trip';
  if(!G.state.auditDone)G.state.pipeline=0;
  if(!G.state.lastDiff)G.state.hardLocked=false;
  document.querySelector('.restore').hidden=false;
  G.render();
  G.boot?.(true);
  let clockTimer=null;
  function tickClocks(){
    G.tickTrip?.();
    G.tickFocus?.();
  }
  function stopClocks(){
    if(clockTimer===null)return;
    clearInterval(clockTimer);
    clockTimer=null;
  }
  function resumeClocks(){
    if(document.hidden||clockTimer!==null)return;
    tickClocks();
    clockTimer=setInterval(tickClocks,1000);
  }
  document.addEventListener('visibilitychange',()=>document.hidden?stopClocks():resumeClocks());
  window.addEventListener?.('pagehide',stopClocks);
  window.addEventListener?.('pageshow',resumeClocks);
  resumeClocks();
})();
