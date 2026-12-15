'use strict';
((G)=>{
  const presets=G.data.CAMPUS_PRESETS;
  const copy=value=>JSON.parse(JSON.stringify(value));
  const FALLBACK_MODE={id:'walk',name:'步行',short:'WALK',speedKmh:4.8,overheadMin:0,stairs:true,builtin:true};
  G.newId=prefix=>prefix+'-'+Date.now().toString(36)+'-'+Math.random().toString(36).slice(2,8);
  G.nodeOptions=(id,includeGlobal=false)=>(includeGlobal?'<option value="" '+(!id?'selected':'')+'>无固定地点（跨校区共享）</option>':'')+
    (G.state.campus?.nodes||[]).map(n=>'<option value="'+G.esc(n.id)+'" '+(n.id===id?'selected':'')+'>'+G.esc(n.name)+'</option>').join('');
  G.activeMode=()=>{
    const list=Array.isArray(G.state.modes)&&G.state.modes.length?G.state.modes:[FALLBACK_MODE];
    if(G.state.rain){
      const snow=list.find(m=>m.id==='snow');
      if(snow)return snow;
    }
    return list.find(m=>m.id===G.state.mode)||list[0]||FALLBACK_MODE;
  };
  G.visibleEvents=()=>{
    const list=Array.isArray(G.state.events)?G.state.events:[];
    const cid=G.state.campus?.id||'';
    return list.filter(e=>!e.campusId||e.campusId===cid);
  };
  function seedCampus(id){
    const base=presets[id]||presets.custom_blank;
    const campus=copy(base),initial=id==='jlu_south';
    campus.id=id;
    const depot=campus.nodes.find(n=>n.kind==='depot');
    campus.events=initial?copy(G.data.EVENT_BLOCKS).map(e=>({...e,campusId:e.nodeId?id:null})):[];
    if(depot&&!initial)campus.events.push({...copy(G.data.EVENT_BLOCKS[1]),id:id+'-ev-depot',nodeId:depot.id,campusId:id,title:depot.name+'取包裹'});
    const errand=campus.events.find(e=>e.id==='ev2');
    if(errand)Object.assign(errand,{credential:'取件码',note:'货架 4 排',handleMin:6});
    campus.stops=[];
    return campus;
  }
  G.allCampuses=()=>{
    const s=G.state,dead=new Set(s.deletedCampuses||[]),map=new Map();
    const order=Array.isArray(s.campusOrder)&&s.campusOrder.length?s.campusOrder:[];
    if(s.campus?.id)map.set(s.campus.id,s.campus);
    for(const [id,prof] of Object.entries(s.profiles||{})){
      if(prof&&prof.id&&!dead.has(id)&&!map.has(id))map.set(id,prof);
    }
    if(!G.native){
      for(const id of Object.keys(presets)){
        if(!dead.has(id)&&!map.has(id))map.set(id,seedCampus(id));
      }
    }
    const ordered=[];
    for(const id of order){
      if(map.has(id)){ordered.push(map.get(id));map.delete(id);}
    }
    for(const item of map.values())ordered.push(item);
    return ordered;
  };
  G.initProfiles=(s,saved)=>{
    const legacy=!saved.campus;
    s.profiles={...saved.profiles};
    s.deletedCampuses=Array.isArray(saved.deletedCampuses)?[...new Set(saved.deletedCampuses)]:[];
    s.campusOrder=Array.isArray(saved.campusOrder)?[...saved.campusOrder]:[];
    s.campus=saved.campus?.nodes?.length&&Array.isArray(saved.campus.edges)?saved.campus:seedCampus('jlu_south');
    if(!Array.isArray(s.events))s.events=[];
    if(Array.isArray(s.campus.stops)){
      const legacy=s.campus.stops.filter(stop=>!(stop?.id==='meal'&&String(stop.title||'').includes('打包热美式')));
      for(const stop of legacy){
        const id=String(stop.id||G.newId('errand'));
        if(s.events.some(event=>event.id===id))continue;
        s.events.push({id,title:String(stop.title||stop.name||'顺路办理'),type:'errand',typeLabel:'顺路办理',duration:Math.max(5,Number(stop.handleMin||stop.duration||10)),units:1,priority:'MID',completed:false,nodeId:stop.nodeId||'',room:stop.room||'',credential:stop.credential||'',pickupCode:stop.pickupCode||'',note:stop.note||'',campusId:s.campus.id});
      }
      s.campus.stops=[];
    }
    if(legacy){
      for(const n of s.campus.nodes)if(saved.positions?.[n.id])Object.assign(n,saved.positions[n.id]);
      if(saved.events)s.events=s.events.map(e=>e.id==='ev2'?{...s.campus.events.find(x=>x.id==='ev2'),...e}:e);
      else s.events=copy(s.campus.events||[]);
    }
    const short={walk:'WALK',bike:'BIKE',ebike:'E-BIKE',snow:'SNOW'};
    const builtins=G.data.MOBILITY_MODES.map(m=>({id:m.id,name:m.name,short:short[m.id],speedKmh:s.speeds[m.id],overheadMin:s.overheads[m.id],stairs:['walk','snow'].includes(m.id),builtin:true}));
    if(Array.isArray(saved.modes)&&saved.modes.length>0){
      s.modes=saved.modes.map(m=>({...m,builtin:Boolean(m.builtin||short[m.id])}));
    }else{
      s.modes=builtins;
    }
    if(!s.modes.some(m=>m.id===s.mode))s.mode=s.modes[0]?.id||'walk';
    s.phrases={incident:[],suggest:[],...saved.phrases};
    const savedPositionValid=s.campus.nodes.some(n=>n.id===saved.position);
    const fallbackPosition=s.campus.nodes.find(n=>n.id===s.campus.origin)||s.campus.nodes[0];
    s.position=savedPositionValid?saved.position:(fallbackPosition?.id||'');
    if(!savedPositionValid)delete s.manualPositionDate;
    s._version=4;
  };
  function snapshot(s){
    Object.assign(s.campus,{placed:s.placed,overrides:s.overrides,closed:s.closed,position:s.position,
      proposals:s.proposals,redDot:s.redDot,emergency:s.emergency});
    return s.campus;
  }
  G.snapshotCampus=()=>snapshot(G.state);
  G.switchCampusLocal=(id)=>{
    const s=G.state;
    if(!id||s.campus?.id===id)return false;
    const all=G.allCampuses();
    const target=s.profiles?.[id]||all.find(item=>item.id===id)||(presets[id]?seedCampus(id):null);
    if(!target)return false;
    s.profiles[s.campus.id]=snapshot(s);
    delete s.profiles[id];
    const nextEvents=Array.isArray(s.events)?s.events:(Array.isArray(target.events)?copy(target.events):[]);
    Object.assign(s,{
      campus:target,
      events:nextEvents,
      routeOrder:[],routeOrderCampusId:id,routeLegModes:{},routeExcludedEventIds:[],routeSkippedEventIds:[],wireMode:false,
      placed:Array.isArray(target.placed)?target.placed:(Array.isArray(s.placed)?s.placed:[]),
      overrides:target.overrides||{},
      closed:Array.isArray(target.closed)?target.closed:[],
      position:target.nodes?.some(n=>n.id===target.position)?target.position:(target.origin||target.nodes?.[0]?.id||''),
      phase:'idle',stop:0,omit:[],omitIds:[],activeStopIds:[],activeBlockTarget:null,currentStopId:null,queue:0,delay:0,drift:0,routeWindow:null,budget:45,selected:null,
      emergency:!!target.emergency,parsed:null,proposals:target.proposals||{},redDot:target.redDot??(id==='jlu_south'),
      lastDiff:null,hardLocked:false,pipeline:0,auditDone:false,autoPreview:null
    });
    clearInterval(s.pipelineTimer);
    if(G.rebindCourseNodes)G.rebindCourseNodes(target);
    G.reconcileReturnHome();
    G.reconcile();G.close();G.render();
    return true;
  };
  G.actions['campus-preset']=id=>{
    if(G.state.campus?.id===id)return;
    if(typeof G.onSelectCampus==='function'){
      G.onSelectCampus(id);
      return;
    }
    G.switchCampusLocal(id);
  };
  G.actions['campus-create']=()=>{
    G.sheet('CAMPUS / CREATE','新建校区档案',
      '<form id="campus-create-form" class="editor-form">'+
      '<div class="field-grid">'+
      '<label>学校名称<input name="school" required maxlength="32" placeholder="如：吉林大学"></label>'+
      '<label>校区名称<input name="name" required maxlength="32" placeholder="如：南湖校区"></label>'+
      '</div>'+
      '<label>顶部短代号（可选）<input name="short" maxlength="16" placeholder="如：JLU-NANHU"></label>'+
      '<div class="field-grid">'+
      '<label>默认起点建筑<input name="startName" maxlength="20" value="宿舍起点"></label>'+
      '<label>默认主教学楼<input name="goalName" maxlength="20" value="主教学楼"></label>'+
      '</div>'+
      '<button type="submit" class="primary">创建并切换至此校区</button></form>');
  };
  G.actions['campus-delete']=()=>{
    const s=G.state,all=G.allCampuses(),c=s.campus;
    if(all.length<=1)return G.toast('至少需保留 1 个校区档案');
    if(['travel','handle','finish'].includes(s.phase))return G.toast('当前校区存在进行中行程，请先结束行程再删除');
    G.sheet('CAMPUS / DELETE','确认删除当前校区？',
      '<p>即将删除 <b>'+G.esc(c.school+' · '+c.name)+'</b>（'+c.nodes.length+' 栋建筑，'+c.edges.length+' 条路段）。删除后不会在重启时复活，并自动切换至其余校区。</p>'+
      '<div class="sheet-actions">'+
      G.btn('campus-delete-confirm','确认删除此校区',c.id,'primary danger')+
      G.btn('close','取消','','secondary')+'</div>');
  };
  G.actions['campus-delete-confirm']=id=>{
    if(typeof G.onDeleteCampus==='function'){
      G.onDeleteCampus(id);
      return;
    }
    const s=G.state,all=G.allCampuses();
    if(all.length<=1)return G.toast('至少需保留 1 个校区档案');
    const fallback=all.find(item=>item.id!==id);
    if(!fallback)return;
    s.deletedCampuses=[...new Set([...(s.deletedCampuses||[]),id])];
    delete s.profiles[id];
    s.campusOrder=(s.campusOrder||all.map(x=>x.id)).filter(x=>x!==id);
    if(s.campus.id===id){
      s.campus=fallback;
      s.position=fallback.origin||fallback.nodes?.[0]?.id||'';
      s.closed=fallback.closed||[];
      s.overrides=fallback.overrides||{};
      s.phase='idle';s.stop=0;s.omit=[];
    }
    G.reconcile();G.close();G.render();G.toast('已删除校区，切换至 '+fallback.school+' · '+fallback.name);
  };
  document.addEventListener('submit',e=>{
    const form=e.target;if(form.id!=='campus-create-form')return;e.preventDefault();
    const f=form.elements;
    const payload={
      school:f.school.value.trim(),
      name:f.name.value.trim(),
      short:f.short.value.trim().toUpperCase(),
      startName:f.startName.value.trim()||'宿舍起点',
      goalName:f.goalName.value.trim()||'主教学楼',
    };
    if(!payload.school||!payload.name)return G.toast('请填写学校名称和校区名称');
    if(typeof G.onCreateCampus==='function'){
      G.onCreateCampus(payload);
      return;
    }
    const s=G.state,id=G.newId('campus');
    const created={
      id,school:payload.school,name:payload.name,
      short:payload.short||('CAMPUS-'+id.slice(-4).toUpperCase()),
      origin:'home',
      nodes:[
        {id:'home',code:'BL-01',name:payload.startName,kind:'dorm',x:91,y:157,w:21,d:14,h:24,open:'00:00–24:00',peakQueue:'0m',aliases:['宿舍','起点']},
        {id:'main',code:'BL-02',name:payload.goalName,kind:'teaching',x:258,y:95,w:27,d:15,h:32,open:'07:00–22:30',peakQueue:'暂无记录',aliases:['教学楼']}
      ],
      edges:[{id:'b1',from:'home',to:'main',walkMin:8,bikeMin:4,attr:'normal',label:payload.startName+' — '+payload.goalName}],
      manualCourses:[],stops:[],closed:[],overrides:{}
    };
    s.profiles[id]=created;
    s.campusOrder=[...new Set([...G.allCampuses().map(x=>x.id),id])];
    G.switchCampusLocal(id);
    G.toast('已新建校区：'+created.school+' · '+created.name);
  });
  G.dayRouteBlocks=({isoDate})=>{
    const events=new Map(G.visibleEvents().map(event=>[event.id,event]));
    const items=[];
    for(const block of G.state.placed||[]){
      const date=block.date||G.dateForWeekDay(block.week||G.currentTermWeek(),block.day||G.todayWeekday());
      if(date!==isoDate||block.status==='bumped'||block.status==='cancelled')continue;
      const event=events.get(block.eventId);
      if(!event||event.cancelled||G.isOnlineCourse(event)||!G.node(event.nodeId))continue;
      const startMin=Number(block.start),endMin=startMin+Number(block.duration);
      if(block.start==null||!Number.isFinite(startMin)||!Number.isFinite(endMin)||startMin<0||endMin<=startMin||endMin>1440)continue;
      items.push({kind:'block',eventId:event.id,blockId:block.id,startMin,endMin,title:event.title,nodeId:event.nodeId,status:block.status});
    }
    return items;
  };

  G.dayItinerary=(targetMode=G.state.dayRouteTarget)=>{
    const date=G.dayRouteDate(targetMode),{week,day,isoDate,todayIso}=date;
    const s=G.state,c=s.campus,nowMin=G.nowMinutes();
    const origin=isoDate===todayIso?s.position:(c.origin||c.nodes[0]?.id||'');
    const items=G.dayRouteBlocks(date);
    for(const course of G.courses(day,week,isoDate)){
      const building=G.node(course.nodeId);
      if(course.cancelled||G.isOnlineCourse(course)||!building)continue;
      const startMin=G.minutes(course.start),endMin=G.minutes(course.end);
      if(!Number.isFinite(startMin)||!Number.isFinite(endMin)||startMin<0||endMin<=startMin||endMin>1440)continue;
      items.push({kind:'course',courseId:course.id,startMin,endMin,title:course.name,nodeId:course.nodeId,room:G.roomWithinBuilding(course.room,building.name)});
    }
    items.sort((a,b)=>a.startMin-b.startMin||a.endMin-b.endMin);
    const isDone=item=>isoDate<todayIso||(isoDate===todayIso&&(item.endMin<=nowMin||item.status==='done'));
    // Overlapping entries still share a single current or next focus.
    const pending=isoDate===todayIso?items.filter(item=>!isDone(item)):[];
    const focus=pending.find(item=>item.startMin<=nowMin)||pending[0];
    const lastDone=items.filter(item=>item.startMin<=nowMin&&isDone(item)).sort((a,b)=>b.endMin-a.endMin)[0];
    const manual=isoDate===todayIso?G.manualPositionToday():null;
    const legs=items.map((toItem,index)=>{
      const fromItem=toItem===focus ? lastDone||null : items[index-1]||null;
      toItem.state=isDone(toItem)?'done':toItem===focus?'active':'upcoming';
      const startsAtCurrentPosition=isoDate===todayIso&&toItem===focus&&toItem.startMin>nowMin
        &&fromItem&&manual&&manual.min>fromItem.endMin&&manual.min<toItem.startMin;
      const leg=G.buildRouteLeg(startsAtCurrentPosition?origin:fromItem?.nodeId||origin,toItem.nodeId,index);
      return {...leg,state:toItem.state,fromItem,toItem,gapMin:fromItem?Math.max(0,toItem.startMin-fromItem.endMin):null};
    });
    return {...date,origin,nowMin,items,legs,steps:legs.flatMap(leg=>leg.steps)};
  };

  G.setManualPosition=(nodeId,nowMin=G.nowMinutes())=>{
    if(!G.node(nodeId))return false;
    const s=G.state;
    s.position=nodeId;
    s.manualPositionAt={campusId:s.campus.id,date:G.localTodayIso(),min:nowMin};
    delete s.manualPositionDate;
    return true;
  };
  G.manualPositionToday=()=>{
    const stamp=G.state.manualPositionAt;
    return stamp?.campusId===G.state.campus.id&&stamp.date===G.localTodayIso()&&Number.isFinite(stamp.min)?stamp:null;
  };
  G.migrateManualPosition=()=>{
    const s=G.state;
    if(!s.manualPositionAt&&s.manualPositionDate===G.localTodayIso()&&G.setManualPosition(s.position))return true;
    if(s.manualPositionDate==null)return false;
    delete s.manualPositionDate;
    return true;
  };
  G.homeOrigin=()=>{
    const originId=G.state.campus.origin;
    return originId?G.node(originId):null;
  };
  G.homeIsDorm=origin=>origin?.kind==='dorm'||/宿舍|寝|苑|公寓|舍/.test(origin?.name||'');
  G.returnHomeOrigin=()=>{
    const origin=G.homeOrigin(),s=G.state;
    return origin&&s.position!==origin.id&&!s.returnHome&&!G.activeCourse()?origin:null;
  };
  G.clearReturnHome=()=>{
    const s=G.state;
    if(!s.returnHome)return false;
    Object.assign(s,{returnHome:null,wireMode:false,stop:0,currentStopId:null,activeStopIds:[],omit:[],omitIds:[],
      queue:0,delay:0,drift:0,lastDrift:0});
    if(['travel','handle','finish'].includes(s.phase))s.phase='idle';
    if(G.native){G.native.handlingSample=null;G.native.incidentActive=false;}
    return true;
  };
  G.reconcileReturnHome=()=>{
    const s=G.state,home=s.returnHome;
    if(!home)return false;
    const now=G.nowMinutes(),today=G.localTodayIso();
    if(home.campusId!==s.campus.id||home.date!==today||!home.originId||G.homeOrigin()?.id!==home.originId
      ||s.position===home.originId||!Number.isFinite(home.startedMin)||G.activeCourse(now)
      ||G.todayOfflineCourses().some(({startMin})=>home.startedMin<startMin&&startMin<=now))return G.clearReturnHome();
    const stops=Array.isArray(home.stops)?home.stops:[];
    const events=new Map(G.visibleEvents().map(event=>[event.id,event]));
    const ids=new Set();
    const remaining=stops.filter(stop=>{
      if(!stop?.id||ids.has(stop.id)||!G.node(stop.nodeId)||stop.nodeId===home.originId)return false;
      if(stop.eventId&&(!events.has(stop.eventId)||events.get(stop.eventId).completed))return false;
      ids.add(stop.id);
      return true;
    });
    const currentIsValid=s.currentStopId?ids.has(s.currentStopId):ids.size===0;
    const phaseIsValid=s.phase==='travel'||(s.phase==='handle'&&Boolean(s.currentStopId));
    if(remaining.length===stops.length&&Array.isArray(home.stops)&&currentIsValid&&phaseIsValid)return false;
    home.stops=remaining;
    G.syncReturnHomeStops();
    return true;
  };
  const stopId=stop=>stop?.stopId||stop?.eventId;
  G.tripStopId=stopId;
  G.currentTripStop=(trip=G.trip())=>{
    const s=G.state;
    if(s.currentStopId)return trip.stops.find(stop=>stopId(stop)===s.currentStopId);
    if(['travel','handle'].includes(s.phase)&&Array.isArray(s.activeStopIds))return undefined;
    return trip.stops[s.stop];
  };
  G.syncReturnHomeStops=()=>{
    const s=G.state,ids=s.returnHome.stops.map(stop=>stop.id);
    const nextId=ids.includes(s.currentStopId)?s.currentStopId:ids[0]||null;
    const keepPhase=s.phase==='travel'||(s.phase==='handle'&&Boolean(nextId));
    if(nextId!==s.currentStopId||!keepPhase){
      Object.assign(s,{phase:'travel',legAt:Date.now(),queue:0,delay:0});
      if(G.native)G.native.handlingSample=null;
    }
    s.currentStopId=nextId;
    s.activeStopIds=ids;
    s.stop=nextId?ids.indexOf(nextId):ids.length;
  };
  G.returnHomeClock=min=>(min>=1440?'次日 ':'')+G.time(min%1440);
  G.returnHomeEta=route=>Number.isFinite(route.etaMin)
    ?'预计 '+G.returnHomeClock(route.etaMin)+' '+(G.homeIsDorm(G.homeOrigin())?'归寝':'抵达'):'返程路线中断';
  G.freeErrandEta=(route,trip)=>Number.isFinite(route.etaMin)
    ?'预计 '+G.returnHomeClock(route.etaMin)+' '+(route.stops.length&&trip?.targetKind!=='block'?'办完':'到达'):'顺路路线中断';
  G.blockTripCountdown=(trip,now=G.nowMinutes())=>trip.targetStartMin>now?'距开始 '+(trip.targetStartMin-now)+' 分'
    :trip.targetEndMin>now?'距结束 '+(trip.targetEndMin-now)+' 分':'已过计划时段';
  G.returnHomeButton=(withEstimate=false)=>{
    const origin=G.returnHomeOrigin();
    if(!origin)return '';
    const duration=withEstimate?Math.ceil(G.buildRouteLeg(G.state.position,origin.id,0).duration):null;
    return G.btn('return-home-start','⌂ 回'+G.esc(origin.name)+(Number.isFinite(duration)?'（预计 '+duration+' 分）':''),'','secondary return-home-button');
  };

  G.currentRoutePreview=()=>{
    const w=G.state.routeWindow;
    if(!w||!Number.isFinite(w.start)||!Number.isFinite(w.end)||w.start>=w.end)return null;
    const date=w.date||G.dateForWeekDay(w.week||G.currentTermWeek(),w.day||G.todayWeekday());
    const today=G.localTodayIso();
    return date>today||(date===today&&w.end>G.nowMinutes())?w:null;
  };
  function blockTripTarget(block,event,date,campusId){
    if(block.date!==date||(block.campusId&&block.campusId!==campusId)||['done','bumped','cancelled'].includes(block.status)
      ||!event||event.completed||event.cancelled||event.lastCompletedDate===date||!G.node(event.nodeId))return null;
    const start=Number(block.start),duration=Number(block.duration);
    if(block.start==null||!Number.isFinite(start)||!Number.isFinite(duration)||start<0||duration<=0)return null;
    return {start,end:start+duration,block,event};
  }
  G.trip=({preview=false,frozen=true}={})=>{
    const s=G.state,c=s.campus;
    G.reconcileReturnHome();
    const window=preview?G.currentRoutePreview():null;
    const home=window?null:s.returnHome;
    if(home){
      const events=new Map(G.visibleEvents().map(event=>[event.id,event]));
      const stops=home.stops.map((stop,i)=>{
        const building=G.node(stop.nodeId),event=events.get(stop.eventId);
        return {...event,id:stop.id,stopId:stop.id,eventId:stop.eventId,index:String(i+1).padStart(2,'0'),
          nodeId:building.id,name:building.name,action:event?.title||'顺路经停',
          estHandleMin:event?(event.handleMin??Math.min(15,event.duration||5)):0,
          credential:event?.credential||(event?.pickupCode?'取件码':'')};
      });
      return {...G.data.ACTIVE_TRIP,isReturnHome:true,departFrom:s.position,destination:home.originId,
        destinationUnmapped:false,isFutureDay:false,noClassToday:false,stops};
    }
    if(s.routeOrderCampusId!==c.id){s.routeOrder=[];s.routeExcludedEventIds=[];s.routeSkippedEventIds=[];s.routeLegModes={};s.routeOrderCampusId=c.id;}
    const now=G.nowMinutes(),today=G.localTodayIso(),events=G.visibleEvents();
    const next=window
      ? (window.toNodeId?null:G.courses(window.day,window.week,window.date).find(v=>!v.cancelled&&!G.isOnlineCourse(v)&&G.minutes(v.start)>=window.end)||null)
      : G.todayOfflineCourses().find(course=>course.startMin>now)||null;
    const focusRoute=!window&&s.phase==='focus'&&s.focus?.routePlanned;
    const activeBlock=!window&&['travel','handle','finish'].includes(s.phase)&&s.activeBlockTarget;
    const noClassToday=!window?.toNodeId&&!next;
    let target=null;
    if(!window&&!focusRoute&&(activeBlock||s.phase==='idle'&&!G.activeCourse(now))){
      const byId=new Map(events.map(event=>[event.id,event]));
      for(const block of s.placed||[]){
        if(activeBlock&&(activeBlock.campusId!==c.id||activeBlock.date!==today||activeBlock.blockId!==block.id))continue;
        const candidate=blockTripTarget(block,byId.get(block.eventId),today,c.id);
        if(candidate&&(activeBlock||candidate.end>now&&(noClassToday||candidate.start<next.startMin))
          &&(!target||candidate.start<target.start))target=candidate;
      }
    }
    const destinationId=window?.toNodeId||(target||activeBlock?target?.event.nodeId:next?.nodeId);
    const needsCommute=Boolean(window?.toNodeId||target||!activeBlock&&next);
    const mappedDestination=needsCommute&&destinationId?c.nodes.find(n=>n.id===destinationId):null;
    const destination=focusRoute?s.focus.nodeId||'':mappedDestination?.id||'';
    const destinationUnmapped=focusRoute?!G.node(destination):Boolean(needsCommute&&!mappedDestination);
    const isFutureDay=Boolean(window?.date&&window.date>G.localTodayIso());
    const excluded=new Set(s.routeExcludedEventIds||[]);
    const targetDate=window?.date||today;
    const explicitlyIncluded=new Set(s.routeIncludedEventIds||[]);
    const active=!window&&frozen&&['travel','handle'].includes(s.phase)&&s.activeStopIds?.length?new Set(s.activeStopIds):null;
    const records=events.filter(e=>e.type==='errand'&&!e.completed&&e.id!==target?.event.id&&G.node(e.nodeId)
      &&(active?active.has(e.id):!excluded.has(e.id)&&(explicitlyIncluded.has(e.id)
        ||!(s.placed||[]).some(block=>block.eventId===e.id&&block.date===targetDate&&block.status==='placed'))));
    const ordered=[...new Set(s.routeOrder||[])];
    const orderedIds=new Set(ordered);
    for(const event of records)if(!orderedIds.has(event.id)){ordered.push(event.id);orderedIds.add(event.id);}
    if(!active)s.routeOrder=ordered;
    const orderIndex=new Map((active?[...active]:ordered).map((id,index)=>[id,index]));
    records.sort((a,b)=>orderIndex.get(a.id)-orderIndex.get(b.id));
    const stops=records.filter(event=>active||explicitlyIncluded.has(event.id)
      ||(!focusRoute&&(window||destination&&(!target||destination!==s.position)))).map((e,i)=>{
      const building=c.nodes.find(n=>n.id===e.nodeId);
      return {...e,eventId:e.id,index:String(i+1).padStart(2,'0'),nodeId:building.id,name:building?.name||'\u987a\u8def\u7ad9\u70b9',
        action:e.title,estHandleMin:e.handleMin??Math.min(15,e.duration||5),credential:e.credential||(e.pickupCode?'\u53d6\u4ef6\u7801':'\u666e\u901a\u4efb\u52a1')};
    });
    const departFrom=window?.fromNodeId||s.position;
    const explicitStops=stops.filter(stop=>explicitlyIncluded.has(stop.eventId)&&!s.routeSkippedEventIds?.includes(stop.eventId));
    return {...G.data.ACTIVE_TRIP,departFrom,destination,destinationUnmapped,isFutureDay,noClassToday,preview:window,explicitStops,
      targetKind:target||activeBlock?'block':!focusRoute&&next?'course':null,
      targetBlock:target?{...target.block,nodeId:destination}:undefined,targetEvent:target?.event,
      targetTitle:target?.event.title,targetStartMin:target?.start,targetEndMin:target?.end,
      destinationLabel:destinationUnmapped?(next?.place||next?.room||''): '',
      nextClassRoom:next?.room||mappedDestination?.name||'',nextClassName:next?.name||'',nextClassTime:next?.start||'',
      routeWindowEndMin:!target&&next?G.minutes(next.start):null,stops:stops.map(stop=>({...stop,scheduledInCalendar:(s.placed||[]).some(block=>block.eventId===stop.eventId&&block.date===targetDate&&block.status==='placed')}))};
  };
  G.resolveNodeQueueMinutes=(node,atMin,fallback=0)=>{
    const bucket=atMin>=680&&atMin<=820?'lunch':atMin>=1020&&atMin<=1170?'evening':'normal';
    const minutes=node?.queueBuckets?.[bucket];
    return Number.isFinite(minutes)&&minutes>=0?minutes:fallback;
  };
  G.afterMapChange=deletedId=>{
    const s=G.state,c=s.campus,exists=id=>c.nodes.some(n=>n.id===id);
    if(!exists(c.origin))c.origin='';
    if(!exists(s.position))s.position=c.origin||c.nodes[0]?.id||'';
    if(deletedId){
      const affected=new Set();
      for(const event of (s.events||[])){
        if(event.nodeId!==deletedId||(event.campusId&&event.campusId!==c.id))continue;
        event.nodeId=null;
        affected.add(event.id);
      }
      for(const key of ['routeOrder','activeStopIds','routeIncludedEventIds','routeSkippedEventIds','routeExcludedEventIds']){
        s[key]=(s[key]||[]).filter(id=>!affected.has(id));
      }
      s.routeLegModes=Object.fromEntries(Object.entries(s.routeLegModes||{}).filter(([key])=>!key.split('->').includes(deletedId)));
      for(const course of G.courseRows())if(course.nodeId===deletedId)course.nodeId='';
      c.stops=(c.stops||[]).filter(st=>st.nodeId!==deletedId);
      if(!s.returnHome){s.stop=0;s.phase='idle';s.currentStopId=null;s.omit=[];s.omitIds=[];}
    }
    s.closed=(s.closed||[]).filter(id=>c.edges.some(e=>e.id===id));
    G.reconcileReturnHome();
  };
  G.roomWithinBuilding=(room,building)=>{
    let value=String(room||'').trim();
    while(building&&value.startsWith(building)){
      value=value.slice(building.length).replace(/^[\s\-–—/:：·]+/,'');
    }
    return value;
  };
  G.mergeCampusNode=(sourceId,targetId)=>{
    const s=G.state,c=s.campus;
    if(!sourceId||!targetId||sourceId===targetId)return null;
    const source=c.nodes.find(n=>n.id===sourceId),target=c.nodes.find(n=>n.id===targetId);
    if(!source||!target)return null;
    const sourceName=String(source.name||'').trim();
    const targetName=String(target.name||'').trim();
    const norm=G.normPlaceKey||((value)=>String(value||'').trim().toLowerCase());
    const sourceKeys=new Set([sourceName,...(source.aliases||[])].map(norm).filter(Boolean));
    const aliases=new Map();
    for(const value of [...(target.aliases||[]),sourceName,...(source.aliases||[])]){
      const alias=String(value||'').trim(),key=norm(alias);
      if(key&&key!==norm(targetName)&&!aliases.has(key))aliases.set(key,alias);
    }
    target.aliases=[...aliases.values()];
    const rebindCourse=row=>{
      if(!row)return false;
      if(row.nodeId!==sourceId&&(row.nodeId||row.delivery==='online'||row.cancelled
        ||!sourceKeys.has(norm(row.place||row.room))))return false;
      row.nodeId=targetId;
      row.place=targetName;
      row.room=G.roomWithinBuilding(row.room,targetName)||sourceName;
      return true;
    };

    let reboundCourses=0;
    for(const course of (G.courseRows?G.courseRows():[])){
      if(rebindCourse(course))reboundCourses++;
    }
    for(const override of Object.values(s.overrides||{}))rebindCourse(override);

    const reboundEvents=[];
    for(const ev of (s.events||[])){
      if(ev.nodeId!==sourceId||(ev.campusId&&ev.campusId!==c.id))continue;
      ev.nodeId=targetId;
      ev.placeName=targetName;
      reboundEvents.push(ev);
    }

    if(c.origin===sourceId)c.origin=targetId;
    if(c.defaultStartNodeId===sourceId)c.defaultStartNodeId=targetId;
    if(c.defaultGoalNodeId===sourceId)c.defaultGoalNodeId=targetId;
    if(c.position===sourceId)c.position=targetId;
    if(s.position===sourceId)s.position=targetId;
    if(s.focus?.nodeId===sourceId)s.focus.nodeId=targetId;
    if(s.routeWindow?.fromNodeId===sourceId)s.routeWindow.fromNodeId=targetId;
    if(s.routeWindow?.toNodeId===sourceId)s.routeWindow.toNodeId=targetId;
    for(const stop of s.returnHome?.stops||[])if(stop.nodeId===sourceId)stop.nodeId=targetId;
    if(s.routeLegModes){
      const nextModes=Object.fromEntries(Object.entries(s.routeLegModes).filter(([key])=>!key.split('->').includes(sourceId)));
      for(const [key,val] of Object.entries(s.routeLegModes)){
        const [a,b]=key.split('->');
        const na=a===sourceId?targetId:a,nb=b===sourceId?targetId:b;
        if(na&&nb&&na!==nb&&!nextModes[na+'->'+nb])nextModes[na+'->'+nb]=val;
      }
      s.routeLegModes=nextModes;
    }

    const keptEdges=c.edges.filter(e=>e.from!==sourceId&&e.to!==sourceId);
    const closed=new Set(s.closed||[]);
    for(const e of c.edges){
      if(e.from!==sourceId&&e.to!==sourceId)continue;
      const wasClosed=e.attr==='blocked'||closed.has(e.id);
      if(e.manualWalk!==true&&!wasClosed)continue;
      const other=e.from===sourceId?e.to:e.from;
      const otherNode=c.nodes.find(n=>n.id===other);
      if(!otherNode||other===targetId)continue;
      const pair=keptEdges.findIndex(edge=>(edge.from===targetId&&edge.to===other)||(edge.from===other&&edge.to===targetId));
      const existing=keptEdges[pair];
      const transferred={...e,from:targetId,to:other,label:targetName+' — '+otherNode.name};
      if(!existing)keptEdges.push(transferred);
      else if(e.manualWalk===true&&existing.manualWalk!==true)keptEdges[pair]=transferred;
      if(wasClosed||existing?.attr==='blocked'||closed.has(existing?.id))closed.add((keptEdges[pair]||transferred).id);
    }
    c.edges=keptEdges;
    c.nodes=c.nodes.filter(n=>n.id!==sourceId);
    s.closed=c.edges.filter(e=>closed.has(e.id)).map(e=>e.id);
    G.reconcileReturnHome();
    return {sourceId,targetId,sourceName,targetName,reboundCourses,reboundEvents};
  };
  G.campusFields=()=>{
    const c=G.state.campus,all=G.allCampuses();
    const pills=all.map(item=>
      '<button type="button" class="campus-pill'+(item.id===c.id?' is-active':'')+'" data-action="campus-preset" data-value="'+G.esc(item.id)+'">'+
      '<span>'+G.esc(item.school)+'</span><small>'+G.esc(item.name)+'</small></button>'
    ).join('');
    return '<div class="profile-editor"><div class="line"><div class="eyebrow">// CAMPUS PROFILE · '+all.length+' 校区</div>'+
      '<div class="campus-toolbar">'+
      G.btn('campus-create','＋ 新建校区','','tertiary')+
      (all.length>1?G.btn('campus-delete','删除此校区','','text-btn danger'):'')+
      '</div></div>'+
      '<div class="campus-switcher" role="tablist" aria-label="切换校区">'+pills+'</div>'+
      '<div class="field-grid">'+[['school','学校名'],['name','校区名'],['short','顶部短代号']].map(([key,label])=>
        '<label>'+label+'<input maxlength="32" data-campus-field="'+key+'" value="'+G.esc(c[key]||'')+'" '+(key==='short'?'placeholder="留空使用校区名"':'required')+'></label>').join('')+
      '<label>默认常驻起点<select data-campus-field="origin"><option value="" '+(!G.homeOrigin()?'selected':'')+'>未设置</option>'+G.nodeOptions(c.origin)+'</select></label></div></div>';
  };
  const routeEventKeys=['routeOrder','routeIncludedEventIds','routeExcludedEventIds','routeSkippedEventIds','activeStopIds'];
  G.clearEventRouteIntent=id=>{
    const s=G.state;
    for(const key of routeEventKeys)s[key]=(s[key]||[]).filter(value=>value!==id);
    s.omitIds=(s.omitIds||[]).filter(value=>value!==id);
    if(s.currentStopId===id)s.currentStopId=null;
  };
  G.setRouteStopIncluded=(id,include,first=false)=>{
    const s=G.state;
    const keys=['routeExcludedEventIds','routeIncludedEventIds','routeOrder'];
    if(!G.currentRoutePreview()||first)keys.push('routeSkippedEventIds','omitIds');
    for(const key of keys){
      s[key]=(s[key]||[]).filter(value=>value!==id);
    }
    if(!include){s.routeExcludedEventIds.push(id);return;}
    s.routeIncludedEventIds.push(id);
    if(first)s.routeOrder.unshift(id);
    else s.routeOrder.push(id);
  };
  G.updateEventRouteIntent=(previous,event,explicit=false)=>{
    const s=G.state;
    if(!explicit&&previous&&['type','campusId','nodeId','completed'].every(key=>(previous[key]||null)===(event[key]||null)))return false;
    if(event.type==='errand'&&!event.completed&&(!event.campusId||event.campusId===s.campus.id)&&s.campus.nodes.some(node=>node.id===event.nodeId)){
      G.setRouteStopIncluded(event.id,true);
    }else if(previous?.type==='errand')G.setRouteStopIncluded(event.id,false);
    else return false;
    return true;
  };
  G.applyEventRouteSave=(previous,event,opts)=>{
    const s=G.state,home=s.returnHome;
    if(home&&previous&&previous.nodeId!==event.nodeId){
      home.stops=home.stops.map(stop=>stop.eventId===event.id?{...stop,nodeId:event.nodeId}:stop);
      G.reconcileReturnHome();
    }
    if(opts.returnHome){
      if(s.returnHome!==opts.returnHome)return false;
      home.stops.push({id:G.newId('return-stop'),nodeId:event.nodeId,eventId:event.id});
      G.syncReturnHomeStops();
    }else if(G.updateEventRouteIntent(previous,event,Boolean(opts.includeRoute)))G.syncActiveRouteStops?.();
    return true;
  };
  G.saveRouteEvent=(event,opts={})=>{
    if(G.onUpsertEvent)return G.onUpsertEvent(event,opts);
    const previous=G.state.events.find(item=>item.id===event.id);
    if(previous)G.state.events[G.state.events.indexOf(previous)]=event;
    else G.state.events.unshift(event);
    G.applyEventRouteSave(previous,event,opts);
    if(opts.closeSheet)G.close();
    G.refreshAfterChange();
    G.toast(opts.toast||'事件已更新');
  };
  G.removeEventReferences=id=>{
    G.clearEventRouteIntent(id);
    if(G.state.selected===id)G.state.selected=null;
    if(G.state.autoPreview?.blocks?.some(block=>block.eventId===id))G.state.autoPreview=null;
  };
  G.refreshAfterChange=()=>{
    G.reconcile();
    G.syncCampusDisplay();
    G.persist();
    G.render();
  };
  G.syncCampusDisplay=()=>{
    const c=G.state.campus,m=G.activeMode(),gap=G.currentLiveGap(),pad=n=>String(n).padStart(2,'0');
    const strip=document.querySelector('#live-strip');
    if(strip)strip.innerHTML='<b>'+G.esc(c.short||c.name)+'</b><span>'+pad(c.nodes.length)+' NODES</span><span>FREE '+(gap?.mins||0)+'M</span><span>MODE '+G.esc(m.short)+'</span>';
    const footSpan=document.querySelector('.plate-foot span');
    if(footSpan)footSpan.textContent=c.school+' · '+c.name;
    const footStrong=document.querySelector('.plate-foot strong');
    if(footStrong)footStrong.textContent=c.short||c.name;
    document.querySelectorAll('.atlas-facts b').forEach((el,i)=>el.textContent=pad([c.nodes.length,c.edges.length,G.state.modes.length][i]));
    document.querySelectorAll('.topo .map-caption b').forEach(el=>el.textContent=c.school+' · '+c.name);
  };
  document.addEventListener('input',e=>{
    const key=e.target.dataset.campusField;if(!key||key==='origin')return;
    const c=G.state.campus,value=e.target.value.trim();
    if(value||key==='short')c[key]=value;
    G.syncCampusDisplay();G.persist();
  });
  document.addEventListener('change',e=>{
    const key=e.target.dataset.campusField;if(!key)return;
    const s=G.state;
    if(key==='origin'){
      s.campus.origin=e.target.value;
      if(!s.returnHome&&s.campus.origin)s.position=s.campus.origin;
      s.omit=[];
      G.reconcileReturnHome();
      G.render();
    }
    else if(!e.target.value.trim()&&key!=='short')e.target.value=s.campus[key];
  });
})(window.SLOTGRID);
