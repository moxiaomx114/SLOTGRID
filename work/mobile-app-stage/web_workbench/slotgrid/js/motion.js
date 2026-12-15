'use strict';
window.SLOTGRID = (() => {
  const sg = { data: window.SLOTGRID_MOCK, views: {}, actions: {}, icon: window.SLOTGRID_ICONS.icon };
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  const byId = id => document.getElementById(id);
  sg.fullMotion = () => sg.state.motion === 'full' && !reduce.matches;
  sg.motionOn = () => sg.state.motion !== 'off' && !reduce.matches;
  sg.esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
  sg.btn = (action,label,value='',cls='') => '<button type="button" class="'+cls+'" data-action="'+action+'" data-value="'+sg.esc(value)+'">'+label+'</button>';
  sg.segment = (action,options,active) => '<div class="segment">'+options.map(([id,label])=>sg.btn(action,label,id,id===active?'selected':'')).join('')+'</div>';
  sg.heading = (code,title,aside='') => '<div class="view-head" data-module="'+code.split(' ')[1]+'"><i class="module-axis" aria-hidden="true"></i><div class="eyebrow">// '+code+'</div><div class="line"><h2>'+title+'</h2>'+aside+'</div></div>';
  sg.primary = (action,label,value='') => sg.btn(action,'<span>'+label+'</span>'+sg.icon('arrow',21),value,'primary');
  sg.fold = (action,value,open,label,content,cls='') => {
    const id = action+'-'+value;
    return '<section class="accordion '+cls+(open?' is-open':'')+'"><button class="accordion-head" data-action="'+action+'" data-value="'+value+'" aria-expanded="'+open+'" aria-controls="'+id+'"><span class="fold-label">'+label+'</span>'+sg.icon('chev',18,'fold-arrow')+'</button><div class="fold-grid" id="'+id+'" '+(open?'':'inert')+'><div class="fold-clip"><div class="accordion-body">'+content+'</div></div></div></section>';
  };
  sg.setFold = (button,open) => {
    const acc = button?.closest?.('.accordion');
    button?.setAttribute?.('aria-expanded',String(Boolean(open)));
    const grid = byId(button?.getAttribute?.('aria-controls'));
    if (!acc || !grid) return;
    const clip=grid.firstElementChild;
    foldAnimations.get(grid)?.cancel();
    const finish=()=>{
      acc.classList.toggle('is-open',open);
      grid.style.display=open?'block':'none';
      grid.inert=!open;
      foldAnimations.delete(grid);
      sg.invalidateCommitted?.();
    };
    if(open){
      acc.classList.add('is-open');
      grid.style.display='block';
      grid.inert=false;
    }else grid.inert=true;
    sg.invalidateCommitted?.();
    if(!clip?.animate||!sg.motionOn()){finish();return;}
    const duration=sg.fullMotion()?(open?340:220):(open?210:150);
    const frames=open
      ?[{transform:'scaleY(.82)',opacity:.2},{transform:'scaleY(1)',opacity:1}]
      :[{transform:'scaleY(1)',opacity:1},{transform:'scaleY(.82)',opacity:0}];
    const animation=clip.animate(frames,{duration,easing:'cubic-bezier(.65,0,.2,1)',fill:'both'});
    foldAnimations.set(grid,animation);
    animation.onfinish=()=>{
      animation.cancel();
      if(foldAnimations.get(grid)===animation)finish();
    };
  };

  const anchor = '<svg class="sync-anchor" viewBox="0 0 100 100" aria-hidden="true"><g class="anchor-ring" fill="none" stroke="currentColor"><circle cx="50" cy="50" r="44" stroke-width="4" stroke-dasharray="46 12 3 8"/><circle cx="50" cy="50" r="37" stroke-width="3" stroke-dasharray="1 4"/></g><path class="anchor-frame" fill="none" stroke="currentColor" stroke-width="3" d="M27 39V27h12m22 0h12v12m0 22v12H61m-22 0H27V61"/><path class="anchor-core" fill="currentColor" fill-rule="evenodd" d="M50 32l18 18-18 18-18-18z M50 43l-7 7 7 7 7-7z"/></svg>';
  const fxAnimations = new WeakMap();
  const foldAnimations = new WeakMap();
  let shutterRun=null;
  function clearLayer(el) {
    const animation=fxAnimations.get(el);
    animation?.cancel();
    fxAnimations.delete(el);
    clearMotion(el);
    el?.classList.remove('active');
    el?.replaceChildren();
    if(el){
      el.inert=true;
      el.setAttribute('aria-hidden','true');
    }
    if(el===byId('theme-shutter'))delete el.dataset.pending;
  }
  function cancelShutter() {
    const run=shutterRun;
    if(!run){clearLayer(byId('theme-shutter'));return;}
    shutterRun=null;
    run.animations.forEach(animation=>animation.cancel());
    if(!run.committed){
      run.committed=true;
      run.commit?.();
    }
    clearLayer(run.layer);
  }
  function finishShutter(run) {
    if(shutterRun!==run)return;
    shutterRun=null;
    clearLayer(run.layer);
  }
  function hide(el) {
    if(el===byId('theme-shutter')&&shutterRun){cancelShutter();return;}
    clearLayer(el);
  }
  let bootFrequency = 'warm';
  try { bootFrequency = ['first','always','warm'].includes(localStorage.getItem('slotgrid-boot-frequency')) ? localStorage.getItem('slotgrid-boot-frequency') : 'warm'; } catch {}
  sg.bootFrequency = () => bootFrequency;
  sg.setBootFrequency = value => {
    if (!['first','always','warm'].includes(value)) return;
    bootFrequency = value;
    try { localStorage.setItem('slotgrid-boot-frequency', value); } catch {}
  };
  const shouldBoot = () => {
    try {
      if (sessionStorage.getItem('slotgrid-boot-session')) return false;
      if (bootFrequency === 'first' && localStorage.getItem('slotgrid-boot-seen')) return false;
      sessionStorage.setItem('slotgrid-boot-session','1');
      localStorage.setItem('slotgrid-boot-seen','1');
    } catch {}
    return true;
  };
  let bootHandoverTimer=0,bootStartedAt=0,bootRaf1=0,bootRaf2=0,bootGen=0;
  const clearBootPending=()=>{delete document.documentElement.dataset.bootPending;};
  const clearBootTimers=()=>{
    clearTimeout(bootHandoverTimer);bootHandoverTimer=0;
    cancelAnimationFrame(bootRaf1);bootRaf1=0;
    cancelAnimationFrame(bootRaf2);bootRaf2=0;
  };
  sg.boot = (automatic=false, options={}) => {
    const layer = byId('slice-gate');
    const gen = ++bootGen;
    clearBootTimers();
    hide(layer);
    if (!sg.motionOn() || !layer || (automatic && !shouldBoot())) { clearBootPending(); return; }
    bootStartedAt=Date.now();
    const index=Math.max(0,sg.tabData.findIndex(item=>item[0]===sg.state.page));
    const module=sg.tabData[index];
    layer.innerHTML = '<div class="boot-film"><div class="boot-panels"><i></i><i></i><i></i></div><div class="boot-mark"><span class="boot-module"><b>0'+(index+1)+' / '+module[2]+'</b><i>// '+sg.esc(module[1])+'</i></span>'+anchor+'<b>SLOTGRID</b><strong>SLOTGRID</strong><small>// '+sg.esc(byId('system-status')?.textContent.trim()||'LOCAL')+'</small></div></div>';
    layer.classList.add('active');
    clearBootPending();
    layer.inert=false;
    layer.setAttribute('aria-hidden','false');
    const film=layer.querySelector('.boot-film');
    const mark=layer.querySelector('.boot-mark');
    const parts=layer.querySelector('.boot-panels').children;
    mark.style.setProperty('animation','none','important');
    mark.style.setProperty('opacity','1');
    layer.querySelectorAll('.boot-mark *, .boot-panels *').forEach(part=>part.style.setProperty('animation','none','important'));
    if(sg.fullMotion()){
      // Pre-hide animated elements on frame 0 so waiting for 2 rAFs never shows them un-animated.
      [mark.querySelector('.anchor-ring'),mark.querySelector('.anchor-frame'),mark.querySelector('.boot-mark > b'),mark.querySelector('.boot-module'),mark.querySelector('small')].forEach(el=>{if(el)el.style.opacity='0';});
      if(parts[0])parts[0].style.transform='scaleX(0)';
      if(parts[1])parts[1].style.transform='translateX(-110%) skewX(-14deg)';
      const strongEl=mark.querySelector('strong');
      if(strongEl)strongEl.style.clipPath='polygon(0 0,0 0,-12% 100%,0 100%)';
    }
    const startTimeline=()=>{
      if(bootGen!==gen||!layer.classList.contains('active'))return;
      bootStartedAt=Date.now();
      const full=sg.fullMotion();
      [mark.querySelector('.anchor-ring'),mark.querySelector('.anchor-frame'),mark.querySelector('.boot-mark > b'),mark.querySelector('.boot-module'),mark.querySelector('small')].forEach(el=>el?.style.removeProperty('opacity'));
      parts[0]?.style.removeProperty('transform');
      parts[1]?.style.removeProperty('transform');
      mark.querySelector('strong')?.style.removeProperty('clip-path');
      if(full){
        enter(mark.querySelector('.anchor-ring'),'rotate(-105deg)',560,70);
        enter(mark.querySelector('.anchor-frame'),'scale(.64)',460,120);
        play(parts[0],[{transform:'scaleX(0)'},{transform:'scaleX(1)'}],460,25);
        play(parts[1],[{transform:'translateX(-110%) skewX(-14deg)'},{transform:'translateX(110%) skewX(-14deg)'}],520,100,easeMech);
        enter(mark.querySelector('.boot-mark > b'),'translateX(-16px)',420,210);
        play(mark.querySelector('strong'),[
          {clipPath:'polygon(0 0,0 0,-12% 100%,0 100%)',transform:'translateX(22px)'},
          {clipPath:'polygon(0 0,112% 0,100% 100%,0 100%)',transform:'none'}
        ],500,280,easeMech);
        enter(mark.querySelector('.boot-module'),'translateX(-28px)',380,40);
        enter(mark.querySelector('small'),'translateX(-25px)',340,560);
      }
      const exitDelay=full?1260:220;
      const exitDur=full?300:140;
      const exitAnim=film.animate([
        {transform:'translateX(0)'},
        {transform:'translateX(110%)'}
      ],{duration:exitDur,delay:exitDelay,easing:easeMech,fill:'forwards'});
      fxAnimations.set(layer,exitAnim);
      bootHandoverTimer=setTimeout(()=>{
        bootHandoverTimer=0;
        if(bootGen===gen&&layer.classList.contains('active'))sg.replayPage?.();
      },exitDelay+30);
      exitAnim.finished.then(()=>{
        if(bootGen===gen&&fxAnimations.get(layer)===exitAnim){
          clearBootTimers();
          hide(layer);
        }
      }).catch(()=>{});
    };
    bootRaf1=requestAnimationFrame(()=>{
      bootRaf1=0;
      bootRaf2=requestAnimationFrame(()=>{bootRaf2=0;startTimeline();});
    });
  };
  sg.bootRunning=()=>Boolean(byId('slice-gate')?.classList.contains('active')||document.documentElement.dataset.bootPending==='true');
  sg.onAppResume = ({backgroundMs=0}={}) => {
    if(bootFrequency!=='warm'||backgroundMs<1500||!sg.motionOn()||shutterRun||byId('slice-gate')?.classList.contains('active')||sg.state.fullscreen||document.querySelector('.sheet.open,.modal.open,[role="dialog"]:not([aria-hidden="true"]),dialog[open]'))return;
    sg.boot(false,{force:true,reason:'warm-resume'});
  };
  let hiddenAt=0,lastResumeAt=0;
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState==='hidden'){hiddenAt=Date.now();return;}
    if(document.visibilityState!=='visible'||!hiddenAt)return;
    const backgroundMs=Date.now()-hiddenAt;hiddenAt=0;
    if(backgroundMs<1500||Date.now()-lastResumeAt<800)return;
    lastResumeAt=Date.now();sg.onAppResume({backgroundMs});
  });
  const handleResumeEvent=event=>{
    const backgroundMs=Number(event.detail?.backgroundMs)||0;
    if(Date.now()-lastResumeAt<800)return;
    lastResumeAt=Date.now();sg.onAppResume({backgroundMs});
  };
  window.addEventListener('slotgrid:app-resume',handleResumeEvent);
  document.addEventListener('slotgrid:app-resume',handleResumeEvent);
  for (const type of ['pointerdown','touchstart','click','keydown']) document.addEventListener(type,event=>{
    const el=byId('slice-gate');
    if(!el?.classList.contains('active'))return;
    if(Date.now()-bootStartedAt<260){event.preventDefault?.();event.stopImmediatePropagation();return;}
    ++bootGen;
    clearBootTimers();
    clearBootPending();
    hide(el);
    sg.replayPage?.();
    event.preventDefault?.();
    event.stopImmediatePropagation();
  },true);
  sg.shutter = (from,to,commit) => {
    const layer=byId('theme-shutter');
    layer.dataset.fromTheme=from;
    layer.dataset.toTheme=to;
    if(shutterRun)cancelShutter();
    else hide(layer);
    if(!sg.motionOn() || !layer?.animate){commit?.();return;}
    layer.dataset.pending='true';
    layer.innerHTML='<i></i><i></i>';
    layer.classList.add('active');
    layer.inert=false;
    layer.setAttribute('aria-hidden','true');
    const doors=[...layer.children];
    const run={layer,commit,committed:false,animations:[]};
    shutterRun=run;
    run.animations=doors.map((door,index)=>door.animate([
      {transform:'translateX('+(index?'104':'-104')+'%)'},
      {transform:'translateX(0)'}
    ],{duration:170,easing:easeMech,fill:'forwards'}));
    Promise.all(run.animations.map(animation=>animation.finished)).then(()=>{
      if(shutterRun!==run)return;
      run.committed=true;
      commit?.();
      run.animations=doors.map((door,index)=>door.animate([
        {transform:'translateX(0)'},{transform:'translateX('+(index?'104':'-104')+'%)'}
      ],{duration:230,easing:easeMech,fill:'forwards'}));
      Promise.all(run.animations.map(animation=>animation.finished)).then(()=>finishShutter(run),()=>finishShutter(run));
    },()=>{if(shutterRun===run)cancelShutter();});
  };
  sg.shutterRunning=()=>byId('theme-shutter')?.dataset.pending==='true';
  sg.cancelFX = () => {
    ++bootGen;
    clearBootTimers();
    clearBootPending();
    ['slice-gate','theme-shutter'].forEach(id=>hide(byId(id)));
    sg.cancelStageEventFrames?.();
    clearMotion();
    parallax();
  };
  reduce.addEventListener('change',()=>{if(reduce.matches) sg.cancelFX();});
  sg.count = (el,start,end) => {
    if(!el || !Number.isFinite(end)) return;
    const format=n=>String(Math.round(n)).padStart(el.dataset.pad||0,'0');
    el.textContent=format(end);
  };
  sg.decode = el => {
    if(el?.dataset.target!==undefined)el.textContent=el.dataset.target;
  };
  const active=new Map(), rowHeights=new WeakMap();
  let generation=0, poolObserver=null, poolGeneration=0;
  if('ResizeObserver' in window){
    const rowObserver=new ResizeObserver(entries=>entries.forEach(({target,contentRect})=>rowHeights.set(target,contentRect.height)));
    sg.observeMotionRows=screen=>{
      rowObserver.disconnect();
      screen.querySelectorAll('.event-slot,.accordion-body').forEach(el=>rowObserver.observe(el));
    };
  }else sg.observeMotionRows=()=>{};
  function cancelPool(){
    poolGeneration++;
    poolObserver?.disconnect();
    poolObserver=null;
  }
  function finish(el,run){
    if(active.get(el)?.generation!==run.generation)return;
    clearTimeout(run.timer);
    run.animation?.cancel();
    delete el.dataset.fx;
    for(const key of run.properties)el.style.removeProperty(key);
    active.delete(el);
  }
  function clearMotion(root){
    if(!root)cancelPool();
    for(const [el,run] of active)if(!root || root.contains(el))finish(el,run);
  }
  const easeBearing='cubic-bezier(.16,.88,.24,1)';
  const easeMech='cubic-bezier(.65,0,.2,1)';
  function play(el,frames,duration,delay=0,easing=easeBearing){
    if(!el?.animate||!sg.motionOn()||sg.dragRegion?.contains(el))return null;
    const old=active.get(el);
    if(old)finish(el,old);
    const animation=el.animate(frames,{duration,delay,easing,fill:'both'});
    const run={generation:++generation,properties:[],animation};
    active.set(el,run);
    animation.onfinish=()=>finish(el,run);
    run.timer=setTimeout(()=>finish(el,run),delay+duration+40);
    return animation;
  }
  function enter(el,transform,duration,delay=0){
    return play(el,[{transform,opacity:0},{transform:'none',opacity:1}],duration,delay);
  }
  function flash(el,duration,delay=0){
    return play(el,[{opacity:.12},{opacity:1}],duration,delay);
  }
  function auditSweep(trace){
    const sweep=trace?.querySelector('.agent-audit-sweep');
    if(sweep)play(sweep,[
      {transform:'translateX(-110%)',opacity:.9},
      {transform:'translateX(560%)',opacity:.9,offset:.78},
      {transform:'translateX(560%)',opacity:0}
    ],sg.fullMotion()?340:170,0,easeMech);
  }
  function stageState(event){
    const agent=event.stage?.agent,status=String(event.stage?.status||'').toLowerCase(),outcome=status.replace(/[\s-]+/g,'_');
    if(event.type==='stage_started')return 'running';
    if(agent==='Zero-Memory Auditor'&&event.type==='stage_completed')return ['pass','ok','passed','success','succeeded','completed'].includes(outcome)?'pass':'blocked';
    if(event.stage?.earlyReturn===true||event.stage?.early_return===true||event.stage?.earlyExit===true||event.stage?.early_exit===true||['early_exit','early_return','partial','incomplete','audit_failed','audit_rejected','blocked','failed','error','rejected','cancelled','stopped','interrupted','skipped','timeout'].includes(outcome))return 'blocked';
    if(status==='requested')return 'requested';
    return 'complete';
  }
  let lastAuditStatus=null;
  function applyAuditOutcome(passed,animate){
    const outcome=passed?'passed':'failed';
    const changed=lastAuditStatus!==outcome;
    lastAuditStatus=outcome;
    const command=byId('screen')?.querySelector('.plan-command');
    if(!command)return;
    command.dataset.audit=outcome;
    const trace=command.querySelector('.agent-trace');
    const auditor=trace?.querySelector('[data-agent="Zero-Memory Auditor"]');
    auditor?.classList.remove('is-pending','is-requested','is-complete','is-blocked','is-pass');
    auditor?.classList.add(passed?'is-pass':'is-blocked');
    if(!animate||!changed)return;
    if(passed){
      play(trace?.querySelector('.agent-audit-lock'),[
        {transform:'scaleX(0)'},{transform:'scaleX(1)'}
      ],sg.fullMotion()?420:180,0,easeMech);
      auditSweep(trace);
    }else flash(trace,sg.fullMotion()?260:140);
  }
  function updateAudit(){
    const result=sg.state.agentResult;
    if(sg.state.page!=='plan'||!result||typeof result.audit?.passed!=='boolean')return;
    applyAuditOutcome(result.audit.passed,false);
  }
  let replayFrame=0;
  sg.replayPage=()=>{
    cancelAnimationFrame(replayFrame);
    clearMotion(byId('screen'));
    const first=requestAnimationFrame(()=>{
      const screen=byId('screen');
      const next=snapshot();
      const target=next.prevTab==='slots'?(next.prevBuild?'tray':next.prevSlotsView):next.prevTab==='trip'?next.prevScene.split('/').pop():next.prevTab==='plan'?'events':next.prevTab;
      const cue={kind:'cross-tab',name:target};
      const previous=committedMotion;
      sg.dispatchMotion(screen,cue,next,previous);
      committedMotion=next;
      replayFrame=0;
    });
    replayFrame=first;
  };
  let committedMotion=null;
  function snapshot(){
    const s=sg.state,screen=byId('screen');
    return {prevTab:s.page,prevScene:s.page==='trip'?(sg.currentRoutePreview?.()?'route':s.phase):s.page==='plan'?'events':s.page,
      prevFilter:s.filter,prevSlotsView:s.slotsView,prevWeekDay:s.weekDay,prevBuild:s.build,
      prevStop:s.stop,eventIds:new Set([...screen.querySelectorAll('.event-slot')].map(el=>el.dataset.key))};
  }
  sg.markMotion=(el,name,delay=0,variables={})=>{
    if(!el || !sg.motionOn() || sg.dragRegion?.contains(el))return;
    const full=sg.fullMotion(),duration=full?860:230;
    for(const [key,value] of Object.entries(variables))el.style.setProperty(key,value);
    el.dataset.fx=name;
    const rotary=(selector,transform,time,wait=0,easing=easeMech)=>{
      const part=el.matches(selector)?el:el.querySelector(selector);
      if(part)play(part,[{transform},{transform:'none'}],time,delay+wait,easing);
    };
    switch(name){
      case 'instrument':
        enter(el,'translateY(36px)',full?760:210,delay);
        rotary('.dial-outer','rotate(-148deg)',full?850:220,60);
        rotary('.dial-inner','rotate(82deg)',full?870:230,90);
        el.querySelectorAll('.corner-locks i').forEach((part,index)=>enter(part,'translate('+(index%2?'-8px':'8px')+','+(index<2?'-8px':'8px')+')',full?700:190,delay+140+index*16));
        return;
      case 'wire':{
        const line=el.querySelector('.wire')||el;
        play(line,[{transform:'scaleX(.01)',opacity:.25},{transform:'none',opacity:1}],full?860:180,delay,easeMech);
        const head=el.querySelector('.current-head');
        if(head)play(head,[{opacity:0},{opacity:1,offset:.84},{opacity:0}],full?620:180,delay+16,easeMech);
        return;
      }
      case 'sight':
        play(el,[{transform:'scale(1.9)',opacity:.12},{transform:'scale(.82)',opacity:1,offset:.84},{transform:'scale(1)',opacity:1}],full?500:190,delay,easeMech);
        return;
      case 'gap-open':
        play(el,[{clipPath:'inset(44% 0)',transform:'translateY(20px)',opacity:.28},{clipPath:'inset(0)',transform:'none',opacity:1}],full?620:200,delay,easeMech);
        play(el.querySelector('.gap-cal-top'),[
          {transform:'translateY(15px) scaleX(.12)'},{transform:'none'}
        ],full?520:180,delay,easeMech);
        play(el.querySelector('.gap-cal-bottom'),[
          {transform:'translateY(-15px) scaleX(.12)'},{transform:'none'}
        ],full?520:180,delay,easeMech);
        return;
      case 'week-grid':
        play(el,[{clipPath:'inset(48% 0)'},{clipPath:'inset(0)'}],full?480:210,delay,easeMech);
        return;
      case 'day-turn':{
        const part=el.querySelector('.day-content')||el;
        play(part,[{transform:'translateX('+(variables['--day-x']||'14px')+')'},{transform:'none'}],full?360:180,delay);
        return;
      }
      case 'block':
        el.style.setProperty('--angle',variables['--angle']||'0deg');
        play(el.querySelector('.block-face')||el,[{transform:'translateY(-19px) rotate('+variables['--angle']+')',opacity:.5},{transform:'translateY(0) rotate(0deg)',opacity:1}],full?560:190,delay,easeMech);
        return;
      case 'bus':
        play(el.querySelector('.agent-bus-rail'),[{transform:'scaleX(0)'},{transform:'scaleX(1)'}],full?560:180,delay,easeMech);
        el.querySelectorAll('.agent-stage').forEach((part,index)=>enter(part,'translateY(30px)',full?450:190,delay+70+index*(full?90:35)));
        return;
      case 'model':
        rotary('.preview-lock','scale(1.85)',full?440:180);
        return;
      case 'register':
      case 'chip-light':
        play(el,[{transform:'scale(.92)',opacity:.48},{transform:'none',opacity:1}],full?340:170,delay);
        return;
      case 'filter':
        play(el,[{transform:'perspective(100px) rotateX(6deg)',opacity:.64},{transform:'none',opacity:1}],full?380:180,delay);
        return;
      case 'stamp':
        play(el,[{transform:'translateX(-11px) scaleX(.9)',opacity:.38},{transform:'none',opacity:1}],full?460:190,delay,easeMech);
        return;
      case 'rail': case 'seat': case 'sample': case 'magazine':
        enter(el,'translateY('+(full?(name==='sample'?14:23):7)+'px)',full?(name==='magazine'?440:540):200,delay);
        if(name==='magazine'){
          const stripe=el.querySelector('.event-row > i');
          if(stripe)play(stripe,[{transform:'scaleY(0)'},{transform:'scaleY(1)'}],full?360:160,delay,easeMech);
        }
        return;
      case 'tray':
        enter(el,'translateY(78%)',full?660:220,delay);
        return;
      case 'plan-input':
        play(el,[
          {transform:'translateY(22px) scaleX(.92)',opacity:.2},
          {transform:'none',opacity:1}
        ],full?440:190,delay,easeMech);
        return;
      case 'preset':
        enter(el,'translateY(19px)',full?400:180,delay);
        return;
      case 'setup-head':
        enter(el,'translateY(-12px)',full?420:180,delay);
        return;
      case 'setup-rule':
        play(el,[{transform:'scaleX(0)'},{transform:'scaleX(1)'}],full?580:200,delay,easeMech);
        return;
      case 'module-mark':
        enter(el.querySelector('b'),'translateX(-10px)',full?500:180,delay);
        enter(el.querySelector('i'),'translateX(10px)',full?540:190,delay+16);
        return;
      case 'stage-running':
        enter(el,'translateY(19px)',full?500:190,delay);
        flash(el.querySelector('.agent-stage-duration'),full?280:140,delay+140);
        return;
      case 'stage-complete':
        play(el,[{transform:'scale(.92)',opacity:.45},{transform:'none',opacity:1}],full?380:170,delay,easeMech);
        return;
      case 'ingest':
        enter(el,'translateX(-24px)',full?560:200,delay);
        return;
      case 'focus':
        play(el,[{transform:'scaleX(.88)',opacity:.68},{transform:'none',opacity:1}],full?500:200,delay);
        return;
      case 'drawer':
        enter(el,'translateY(17px)',full?560:190,delay);
        return;
      case 'led':
        flash(el,full?190:120,delay);
        return;
      case 'baseline': case 'reply': case 'goal':
        flash(el,full?360:180,delay);
        return;
      case 'stage-result':
        enter(el,'translateY(11px)',full?360:180,delay,easeMech);
        return;
      default:
        enter(el,'translateY(12px)',full?440:190,delay);
    }
  };
  sg.beginDrag=(region,cancel)=>{
    clearMotion(region);
    sg.dragRegion=region;region.dataset.dragging='true';sg.cancelDrag=cancel;
  };
  sg.endDrag=()=>{
    if(sg.dragRegion)delete sg.dragRegion.dataset.dragging;
    sg.dragRegion=null;sg.cancelDrag=null;
  };
  sg.motionCue=(prev,next)=>{
    const tab=next.prevTab,scene=next.prevScene;
    const target=tab==='slots'?(next.prevBuild?'tray':next.prevSlotsView):tab==='trip'?scene.split('/').pop():tab==='plan'?'events':tab;
    if(!prev || prev.prevTab!==tab)return {kind:'cross-tab',name:target};
    const cue=name=>({kind:'intra-view',name});
    if(prev.prevScene!==scene)return cue(tab==='trip'?scene.split('/').pop():scene);
    if(tab==='trip' && prev.prevStop!==next.prevStop)return cue('station');
    if(tab==='slots'){
      if(next.prevBuild && !prev.prevBuild)return cue('tray');
      if(prev.prevSlotsView!==next.prevSlotsView)return cue(next.prevSlotsView);
      if(prev.prevWeekDay!==next.prevWeekDay)return cue('day-turn');
    }
    if(tab==='plan' && scene==='events'){
      if(prev.prevFilter!==next.prevFilter)return cue('filter');
      const added=[...next.eventIds].filter(id=>!prev.eventIds.has(id));
      if(added.length)return {...cue('add'),added};
    }
    return null;
  };
  function eventPool(screen,defer,ids){
    cancelPool();
    const list=screen.querySelector('.event-pool-list');
    if(!list)return;
    const current=poolGeneration;
    const playRows=()=>{
      if(current!==poolGeneration || !list.isConnected)return;
      const slots=[...list.children].filter(el=>!ids || ids.includes(el.dataset.key));
      slots.slice(0,6).forEach((el,i)=>sg.markMotion(el,el.matches('.event-slot')?'magazine':'baseline',sg.fullMotion()?205+i*45:i*24));
    };
    if(defer && sg.fullMotion() && 'IntersectionObserver' in window){
      poolObserver=new IntersectionObserver(entries=>{
        if(current!==poolGeneration || !entries.some(e=>e.isIntersecting))return;
        poolObserver.disconnect();poolObserver=null;playRows();
      },{root:screen});
      poolObserver.observe(list);
    }else playRows();
  }
  function lightFilters(screen){
    const filters=[...screen.querySelectorAll('[data-action="filter"]')];
    const middle=(filters.length-1)/2;
    filters.forEach((el,i)=>sg.markMotion(el,'chip-light',Math.abs(i-middle)*45));
  }
  function lightLedGroups(screen){
    const leds=[...screen.querySelectorAll('.bars i.on')].slice(0,24);
    leds.forEach((el,index)=>{
      const group=Math.floor(index/8),step=index%8;
      sg.markMotion(el,'led',group*(sg.fullMotion()?210:0)+step*(sg.fullMotion()?18:0));
    });
  }
  sg.dispatchMotion=(screen,cue,next,prev)=>{
    if(cue.kind==='cross-tab')clearMotion(screen);
    else if(cue.name==='route')cancelPool();
    if(!screen)return;
    committedMotion=next;
    if(!sg.motionOn())return;
    if(cue.name==='events') updateAudit();
    const full=sg.fullMotion();
    const mark=(selector,name,delay=0)=>sg.markMotion(screen.querySelector(selector),name,delay);
    const wave=(selector,name,step=0,limit=Infinity,variables={},baseDelay=0)=>
      [...screen.querySelectorAll(selector)].slice(0,limit).forEach((el,i)=>sg.markMotion(el,name,baseDelay+i*step,variables));
    if(cue.kind==='cross-tab'){
      sg.markMotion(document.querySelector('.module-mark'),'module-mark');
      mark('.view-head > .module-axis','setup-rule');
    }
    switch(cue.name){
      case 'idle':
        mark('.view-head > .eyebrow','setup-head');
        mark('.hero','instrument');lightLedGroups(screen);
        wave('.next-card,.bay-row,.map-fold','seat',70,10);
        wave('.map-svg .power-leg[data-current-leg="true"]','wire',0,4);break;
      case 'travel': case 'station':
        if(cue.name==='travel')mark('.telemetry,.free-errand-telemetry','instrument');
        wave('.map-svg .power-leg[data-current-leg="true"]','wire',0,4);
        mark('.map-node[data-goal="true"] .target-sight','sight');break;
      case 'handle':
        mark('.map-node[data-goal="true"] .target-sight','sight');
        mark('.sample','sample');break;
      case 'finish':mark('.hero h2','stamp');mark('.map-node[data-goal="true"] .target-sight','sight');break;
      case 'class':mark('.hero-label .lamp','baseline');mark('.class-clock','baseline');break;
      case 'today':wave('.timeline > *','rail',60,12);wave('.gap','gap-open',58,10);break;
      case 'gaps':wave('.week-body > .gap','gap-open',74,10);mark('.week-body > p','baseline');break;
      case 'week':mark('.period-table','week-grid');break;
      case 'day-turn':{
        const grid=screen.querySelector('.period-table');
        if(grid && active.has(grid))finish(grid,active.get(grid));
        const direction=next.prevWeekDay>prev.prevWeekDay?'14px':'-14px';
        if(next.prevSlotsView==='today'){
          mark('.timeline','day-turn');
          wave('.day-content,.week-heading','day-turn',0,8,{'--day-x':direction});
        }else wave('.day-content','day-turn',0,Infinity,{'--day-x':direction});
        break;
      }
      case 'tray':
        mark('.tray','tray');[...screen.querySelectorAll('.tray-items > .block')].slice(0,8).forEach((el,i)=>sg.markMotion(el,'block',i*90,{'--angle':i%2?'-1.5deg':'1.5deg'}));break;
      case 'events':
        mark('.view-head > .eyebrow','setup-head');
        mark('.plan-command > #agent-command-input','plan-input');
        mark('.plan-command > .preset-area','preset',full?80:0);
        lightFilters(screen);
        mark('.agent-trace','bus');
        sg.observeMotionRows(screen);eventPool(screen,true);break;
      case 'filter':
        wave('[data-action="filter"].selected','filter');
        eventPool(screen,false);break;
      case 'add':eventPool(screen,false,cue.added);break;
      case 'route':
        mark('.route-preview-bar','seat');
        wave('.map-fold .power-leg','wire');break;
      case 'setup':
        mark('.view-head > .eyebrow','setup-head');
        mark('.view-head > .module-axis','setup-rule');
        wave('.setup-fold > .accordion-head','drawer',55,7,{},full?80:0);break;
    }
  };
  sg.syncPlanMotion=updateAudit;
  const stageEventFrames=new Set();
  function animateStageEvent(detail){
    if(sg.state.page!=='plan')return;
    const agent=detail?.stage?.agent;
    if(!agent)return;
    const screen=byId('screen');
    const stage=[...screen.querySelectorAll('.agent-stage')].find(el=>el.dataset.agent===agent);
    if(!stage)return;
    const status=stageState(detail);
    stage.classList.remove('is-running','is-pending','is-requested','is-complete','is-blocked','is-pass');
    stage.classList.add('is-'+status);
    if(status==='running'){
      const index=[...stage.parentElement.children].indexOf(stage);
      sg.markMotion(stage,'stage-running',index*100);
    }else if(status==='complete'||status==='pass'){
      sg.markMotion(stage,'stage-complete');
    }else{
      sg.markMotion(stage,'stage-result');
    }
    if(agent==='Zero-Memory Auditor'&&(status==='pass'||status==='blocked'))applyAuditOutcome(status==='pass',true);
  }
  sg.cancelStageEventFrames=()=>{
    for(const frame of stageEventFrames)cancelAnimationFrame(frame);
    stageEventFrames.clear();
  };
  window.addEventListener('slotgrid:agent-stage',event=>{
    if(sg.state.page!=='plan')return;
    const detail=event.detail;
    if(detail?.type==='stage_started'&&detail.stage?.agent==='Orchestrator')lastAuditStatus=null;
    const frame=requestAnimationFrame(()=>{
      stageEventFrames.delete(frame);
      animateStageEvent(detail);
    });
    stageEventFrames.add(frame);
  });
  window.addEventListener('slotgrid:agent-audit',event=>{
    const passed=event.detail?.passed===true;
    if(sg.state.page!=='plan')return;
    applyAuditOutcome(passed,true);
  });
  sg.captureEventPoolDeletion=id=>{
    const screen=byId('screen'),list=screen?.querySelector('.event-pool-list');
    if(!list||!sg.motionOn())return()=>{};
    let removedBefore=0;
    const moving=[];
    for(const row of list.children){
      if(row.dataset.key===id)removedBefore+=rowHeights.get(row)||64;
      else if(removedBefore)moving.push([row,removedBefore]);
    }
    return()=>{
      moving.slice(0,8).forEach(([row,distance],index)=>{
        if(row.isConnected)sg.moveElement(row,'translateY('+distance+'px)',sg.fullMotion()?340:180,index*18);
      });
    };
  };
  sg.moveElement=(el,transform,duration,delay=0)=>{
    return play(el,[{transform,opacity:1},{transform:'none',opacity:1}],duration,delay,easeBearing);
  };
  const devicePointer=matchMedia('(hover:hover) and (pointer:fine) and (min-width:860px)');
  function parallax(x=0,y=0){
    const device=byId('device');
    device.style.setProperty('--depth-x',x+'px');device.style.setProperty('--depth-y',y+'px');
  }
  document.addEventListener('pointermove',e=>{
    if(e.pointerType==='mouse' && devicePointer.matches && sg.fullMotion())
      parallax((e.clientX/innerWidth-.5)*8,(e.clientY/innerHeight-.5)*8);
  });
  document.addEventListener('pointerleave',()=>parallax());

  let audio;
  const sounds={tab:[[950,280,0,.022]],confirm:[[345,88,0,.035]],stamp:[[650,220,0,.018],[325,85,.022,.033]],alarm:[[188,125,0,.029],[188,110,.049,.031]]};
  sg.sound = type => {
    if(!sg.state.sound || !sounds[type])return;
    try {
      audio ||= new (window.AudioContext||window.webkitAudioContext)();
      if(audio.state==='suspended')audio.resume().catch(()=>{});
      for(const [from,to,delay,length] of sounds[type]){
        const osc=audio.createOscillator(),gain=audio.createGain(),start=audio.currentTime+delay;
        osc.type=type==='alarm'?'triangle':'square'; osc.frequency.setValueAtTime(from,start);
        osc.frequency.exponentialRampToValueAtTime(to,start+length);
        gain.gain.setValueAtTime(.025,start);gain.gain.exponentialRampToValueAtTime(.0001,start+length);
        osc.connect(gain);gain.connect(audio.destination);osc.start(start);osc.stop(start+length);
        osc.onended=()=>{osc.disconnect();gain.disconnect();};
      }
    } catch { /* Audio is optional on local and embedded browsers. */ }
  };
  sg.feedback = () => { if(sg.state.haptic && navigator.vibrate && (!navigator.userActivation || navigator.userActivation.hasBeenActive))navigator.vibrate(8); };
  return sg;
})();
