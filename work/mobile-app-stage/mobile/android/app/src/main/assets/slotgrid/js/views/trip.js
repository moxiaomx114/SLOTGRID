'use strict';
((G)=>{

  const scenarios=['导师临时叫去办公室','忘带实验报告回寝','驿站爆满排队','突发小雨'];
  const phases={idle:'待机简报',travel:'赶路中',handle:'办理中',finish:'行程收尾',class:'上课安静态'};
  G.phases=phases;
  const focusElapsed=f=>Math.floor((f.elapsedMs+(f.status==='paused'?0:Math.max(0,Date.now()-f.startedAtMs)))/1000);
  const focusBudget=f=>(f.plannedMin+f.extraMin)*60;
  const focusClock=n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');
  function startFocus(item,block){const s=G.state,date=block?.date||G.localTodayIso();G.clearReturnHome();s.focus={eventId:item.id,blockId:block?.id||null,date,title:item.title,type:item.type||'cycle',nodeId:item.nodeId||'',plannedMin:block?.duration||item.duration||30,extraMin:0,startedAtMs:Date.now(),elapsedMs:0,pausedAtMs:null,status:'running',skipLocation:false,deadlineIso:item.event?.deadlineIso||item.deadlineIso||null,fixedEndMin:item.event?.fixedEndMin||item.fixedEndMin||null,dismissKey:item.id+'|'+date};s.phase='focus';s.page='trip';G.render(true);}
  G.tickFocus=()=>{const f=G.state.focus;if(G.state.phase!=='focus'||!f)return;const elapsed=focusElapsed(f),budget=focusBudget(f),overtime=elapsed>budget,clock=document.querySelector('[data-focus-clock]'),panel=document.querySelector('.focus-panel'),cells=document.querySelector('[data-focus-cells]');if(clock)clock.textContent=(overtime?'+':'')+focusClock(overtime?elapsed-budget:Math.max(0,budget-elapsed));if(panel)panel.classList.toggle('is-overtime',overtime);const minute=Math.floor(elapsed/60);if(cells&&cells.dataset.minute!==String(minute)){cells.dataset.minute=String(minute);const lit=overtime?24:Math.min(24,Math.floor(elapsed/Math.max(1,budget)*24));cells.innerHTML=Array.from({length:24},(_,i)=>'<i'+(i<lit?' class="on"':'')+'></i>').join('');}};
  G.maybeAutoFocus=()=>{
    const s=G.state;
    if(s.phase!=='idle'||s.page!=='trip'||G.activeCourse()||G.currentRoutePreview())return false;
    const now=G.nowMinutes(),today=G.localTodayIso(),events=G.visibleEvents();
    const block=(s.placed||[]).find(p=>p.date===today&&(!p.campusId||p.campusId===s.campus.id)
      &&!['done','bumped','cancelled'].includes(p.status)&&p.start<=now&&now<p.start+p.duration);
    const ev=block&&events.find(item=>item.id===block.eventId);
    if(!ev||ev.completed||ev.lastCompletedDate===today||ev.type==='errand'||s.dismissedFocusKey===ev.id+'|'+today
      ||(G.node(ev.nodeId)&&ev.nodeId!==s.position))return false;
    startFocus({...ev,event:ev},block);
    return true;
  };
  const subhead=(en,zh)=>'<div class="section-title"><span class="eyebrow">// '+en+'</span><h3>'+zh+'</h3></div>';
  function dayLegWindow(itinerary,leg,spaces){
    if(!leg?.fromItem||leg.state==='done'||!leg.gapMin)return null;
    const earliest=Math.max(leg.fromItem.endMin,itinerary.isoDate===itinerary.todayIso?itinerary.nowMin:0);
    const latest=leg.toItem.startMin;
    let best=null;
    for(const {id,start,end} of spaces){
      const left=Math.max(start,earliest),right=Math.min(end,latest);
      if(right-left>(best?best.end-best.start:0))best={id,start:left,end:right};
    }
    return best;
  }

  function itinerarySpaces({day,week,isoDate}){
    return G.gaps(day,week,isoDate).flatMap(gap=>G.spaces(gap).map(([start,end])=>({id:gap.id,start,end})));
  }

  G.dayLegPlanButton=(itinerary,leg,spaces=itinerarySpaces(itinerary))=>dayLegWindow(itinerary,leg,spaces)
    ?G.btn('plan-day-leg','规划此段顺路',leg.index,'text-btn'):'';
  G.itinerarySpaces=itinerarySpaces;
  const withPlace=(title,place)=>[title,place&&!title.includes(place)?place:''].filter(Boolean).join(' · ');
  function dayTimeline(itinerary){
    if(!itinerary.items.length)return '<p class="arrival-line">当天没有已绑定楼宇的线下日程</p>';
    const spaces=itinerarySpaces(itinerary);
    return '<ol class="day-timeline" aria-label="全日动线时间线">'+itinerary.legs.map(leg=>{
      const item=leg.toItem,ordinal=String(leg.index+1).padStart(2,'0');
      const stateLabel=item.state==='done'?'DONE':item.state==='active'?(item.startMin<=itinerary.nowMin?'进行中':'下一项'):'';
      const countdown=item.state==='active'
        ? (item.startMin<=itinerary.nowMin?'距结束 '+(item.endMin-itinerary.nowMin):'距开始 '+(item.startMin-itinerary.nowMin))+' 分'
        : '';
      const fromName=G.node(leg.from)?.name||'上一站';
      const travel=leg.from!==leg.to&&(leg.fromItem||item.state==='active')
        ? '从 '+fromName+(G.homeIsDorm(G.node(leg.to))?' 回寝':' 前往')+' · '+(Number.isFinite(leg.duration)?Math.ceil(leg.duration)+' 分':'路线不可达')
        : '';
      const details=[travel,countdown].filter(Boolean).join(' · ');
      const plan=G.dayLegPlanButton(itinerary,leg,spaces);
      const changeMode=leg.from!==leg.to?G.btn('leg-mode','改时 / 方式',leg.key,'route-mode-pill'):'';
      return '<li class="day-timeline-item is-'+item.state+'"><span class="day-timeline-index">'+ordinal+'</span>'+
        '<div class="day-timeline-main"><small>'+G.time(item.startMin)+' — '+G.time(item.endMin)+(stateLabel?' · '+stateLabel:'')+'</small>'+
        '<b>'+G.esc(item.title)+'</b><small>'+G.esc(G.node(item.nodeId)?.name||'')+
        (item.room&&!item.title.includes(item.room)&&item.room!==G.node(item.nodeId)?.name?' · '+G.esc(item.room):'')+'</small>'+(details?'<small>'+G.esc(details)+'</small>':'')+
        (changeMode||plan?'<div class="day-timeline-actions">'+changeMode+plan+'</div>':'')+'</div></li>';
    }).join('')+'</ol>';
  }

  function stopMoveAllowed(trip,index,target,length){
    const min=trip.isReturnHome||(!trip.preview&&G.state.phase==='handle')?1:0;
    return index>=min&&target>=min&&target<length;
  }
  function routeStops(){
    const trip=G.trip({preview:true}),stops=G.route(trip).stops;
    if(!stops.length)return '';
    return '<section class="section route-stops" aria-label="本趟途经点"><div class="route-stops-head">'+
      '<b>// 本趟途经点</b></div>'+
      stops.map((stop,index)=>{
        const id=G.tripStopId(stop);
        const title='<b>'+G.esc(stop.action)+'</b><small>'+G.esc(stop.name)+' · '+stop.estHandleMin+' 分</small>';
        const control=(action,label,aria,enabled)=>'<button type="button" class="route-stop-control" data-action="'+
          action+'" data-value="'+G.esc(id)+'" aria-label="'+aria+'"'+(enabled?'':' disabled')+'>'+label+'</button>';
        return '<div class="route-stop-row" data-key="'+G.esc(id)+'">'+
          G.btn(stop.eventId?'event-edit':'node',title,stop.eventId||stop.nodeId,'route-stop-edit')+
          '<div class="route-stop-controls">'+(stop.pickupCode?G.btn('edit-ticket','凭据',stop.eventId,'route-stop-control'):'')+
          control('stop-up','↑','上移途经点',stopMoveAllowed(trip,index,index-1,stops.length))+
          control('stop-down','↓','下移途经点',stopMoveAllowed(trip,index,index+1,stops.length))+
          control('route-stop-remove','×','移出本趟',true)+'</div></div>';
      }).join('')+'</section>';
  }
  function routeMap(){
    const s=G.state,itinerary=s.mapRouteView==='day'?G.dayItinerary():null;
    const stops=s.mapOpen&&!itinerary&&s.phase!=='class'?routeStops():'';
    return G.mapSection(itinerary,stops)+(itinerary&&s.mapOpen&&!['graph','2d'].includes(s.mapView)?dayTimeline(itinerary):'');
  }
  function openWaypoints(){
    Object.assign(G.state,{routeWindow:null,mapRouteView:'leg',mapView:'iso',mapOpen:true,wireMode:true});
    G.goto('trip');
    document.querySelector('.map-fold')?.scrollIntoView?.({block:'nearest'});
    G.toast('在沙盘点选要顺路经过的建筑');
  }
  function moveRouteStop(id,offset){
    const s=G.state,trip=G.trip({preview:true}),order=G.route(trip).stops.map(G.tripStopId);
    const index=order.indexOf(id),other=index+offset;
    if(!stopMoveAllowed(trip,index,other,order.length))return;
    if(trip.isReturnHome){
      const stops=s.returnHome.stops,from=stops.findIndex(stop=>stop.id===id),to=stops.findIndex(stop=>stop.id===order[other]);
      [stops[from],stops[to]]=[stops[to],stops[from]];
      G.syncReturnHomeStops();
    }else{
      const from=s.routeOrder.indexOf(id),to=s.routeOrder.indexOf(order[other]);
      if(from<0||to<0)return;
      [s.routeOrder[from],s.routeOrder[to]]=[s.routeOrder[to],s.routeOrder[from]];
      G.syncActiveRouteStops();
    }
    G.persist();G.render();
  }
  function dial(min){
    const c=65,r=48,xy=(deg,rad)=>[c+Math.cos(deg*Math.PI/180)*rad,c+Math.sin(deg*Math.PI/180)*rad];
    const arc=(a,b,rad)=>'M'+xy(a,rad)+' A'+rad+' '+rad+' 0 '+(b-a>180?1:0)+' 1 '+xy(b,rad);
    let ticks='';
    for(let i=0;i<60;i++){const a=i*6-90;ticks+='<path d="M'+xy(a,i%5?51:48)+' L'+xy(a,55)+'" stroke="'+(i%5?'#737977':'#c3c6b8')+'" stroke-width="'+(i%5?.7:1.6)+'"/>';}
    return '<svg class="dial" viewBox="0 0 130 130" aria-hidden="true"><g class="dial-outer">'+ticks+'</g><circle cx="65" cy="65" r="44" stroke="#424744" fill="none"/><path d="'+arc(-90,180,r-4)+'" fill="none" stroke="#ced0be" stroke-width="2.3"/><g class="dial-inner"><path d="'+arc(-90,-90+Math.min(59,min)*6,37)+'" fill="none" stroke="#818782" stroke-width="6" stroke-dasharray="1 3"/></g><path d="M65 19v92 M19 65h92" stroke="#545957" stroke-width=".6" stroke-dasharray="2 4"/><path d="M65 65l24-27" stroke="#eeefdc" stroke-width="1.8"/><rect x="62" y="62" width="6" height="6" fill="#e1dfab"/><text x="65" y="91" text-anchor="middle" fill="#c6c8bc" font-family="Saira" font-size="7" letter-spacing="1.7">MINUTES</text></svg>';
  }
  function formatCountdownMin(mins){
    const m=Math.max(0,Math.ceil(mins));
    return m>=60?Math.floor(m/60)+'h '+String(m%60).padStart(2,'0')+'m':m+' 分';
  }
  function nextItemTag(item){
    if(!item)return {eyebrow:'// ALL CLEAR',title:'今日日程已全部完成',meta:'校园内　│　自由支配',clock:'空闲'};
    const nowMin=G.nowMinutes();
    if(item.kind==='course'){
      const inSession=item.dayOffset===0&&item.startMin<=nowMin&&nowMin<item.endMin;
      const eyebrow=inSession?'// CLASS IN SESSION · 正在上课':item.dayOffset>0?'// UPCOMING CLASS · '+item.dayLabel:'// NEXT CLASS · 下一节课';
      const meta=G.esc(item.room||'校园内')+'　│　'+(item.dayOffset>0?item.dayLabel+' ':'')+item.start+'–'+item.end;
      const clock=inSession?'上课中 · 剩 '+Math.max(1,item.endMin-nowMin)+'m':item.dayOffset>0?item.dayLabel+' '+item.start:'距开课 '+formatCountdownMin(item.startMin-nowMin);
      return {eyebrow,title:item.title,meta,clock};
    }
    if(item.kind==='task'){
      const running=item.startMin<=nowMin&&nowMin<item.endMin;
      const eyebrow=running?'// IN PROGRESS · 正在进行':'// NEXT TASK · 下一项待办';
      const meta=G.esc(item.room||'校园内')+'　│　'+item.start+'–'+item.end+(item.typeLabel?' · '+G.esc(item.typeLabel):'');
      const clock=running?'进行中 · 剩 '+Math.max(1,item.endMin-nowMin)+'m':'距开始 '+formatCountdownMin(item.startMin-nowMin);
      return {eyebrow,title:item.title,meta,clock};
    }
    const meta=G.esc(item.room||'校园内')+'　│　'+(item.typeLabel?G.esc(item.typeLabel)+' · ':'')+'预计 '+(item.duration||30)+' 分';
    const clock=item.ddl?item.ddl:'待办优先';
    return {eyebrow:'// NEXT TODO · 下一项待办',title:item.title,meta,clock};
  }
  function standbyItem(trip,now=G.nowMinutes()){
    if(trip.targetEvent){
      const event=trip.targetEvent;
      return {...event,kind:'task',startMin:trip.targetStartMin,endMin:trip.targetEndMin,
        start:G.time(trip.targetStartMin),end:G.time(trip.targetEndMin),room:G.node(trip.destination)?.name};
    }
    return G.activeAgendaItem(now)||G.nextAgendaItem(now);
  }
  const classKey=course=>[G.state.campus.id,course.isoDate||G.localTodayIso(),course.id].join('|');
  function canShowClass(){
    const s=G.state;
    return s.page==='trip'&&s.phase==='idle'&&!G.dragRegion
      &&!G.currentRoutePreview()
      &&!document.querySelector('#overlay')?.children.length
      &&!['running','paused'].includes(s.focus?.status);
  }
  const hasDeparture=(s,trip)=>Boolean(trip.explicitStops?.length
    ||(trip.destination&&trip.destination!==s.position&&!trip.destinationUnmapped
      &&(!trip.noClassToday||trip.targetKind==='block')));
  G.syncLiveState=()=>{
    const s=G.state,todayIso=G.localTodayIso(),nowMin=G.nowMinutes();
    const wasReturning=Boolean(s.returnHome);
    const migrated=G.migrateManualPosition();
    let changed=G.reconcileReturnHome()||migrated;
    if(s.lastActiveDate!==todayIso){
      s.viewWeek=G.currentTermWeek();
      s.weekDay=G.todayWeekday();
      s.lastActiveDate=todayIso;
      changed=true;
    }
    const active=G.activeCourse(nowMin);
    if(active&&wasReturning&&!s.returnHome)return changed;
    if(active){
      const key=classKey(active);
      if((canShowClass()||(s.phase==='finish'&&!s.activeBlockTarget&&s.page==='trip'&&active.nodeId&&s.position===active.nodeId))
        &&s.autoClassView!==false&&s.dismissedClassKey!==key){
        s.phase='class';
        if(active.nodeId&&!G.isOnlineCourse?.(active)&&G.node(active.nodeId))s.position=active.nodeId;
        changed=true;
      }
    }else if(s.phase==='class'){
      s.phase='idle';
      changed=true;
    }
    if(s.phase==='idle'){
      const lastDone=G.todayOfflineCourses().filter(course=>course.endMin<=nowMin&&G.node(course.nodeId))
        .sort((a,b)=>b.endMin-a.endMin)[0];
      const manual=G.manualPositionToday();
      if(lastDone&&(!manual||lastDone.endMin>manual.min)&&s.position!==lastDone.nodeId){
        s.position=lastDone.nodeId;
        changed=true;
      }
      if(s.delay&&!hasDeparture(s,G.trip())){
        s.delay=0;
        changed=true;
      }
    }
    return changed;
  };
  G.standbyArrivalText=(context,route,trip,planning=false)=>{
    const {kind,remainMin,nextClass,untilMin}=context;
    if(trip.targetEvent){
      const travel=route.duration===0&&!route.stops.length?'已在目标楼宇':Number.isFinite(route.duration)
        ?'通行预计 '+route.duration+' 分':'路线中断';
      return travel+' · '+G.blockTripCountdown(trip);
    }
    switch(kind){
      case 'in_class': return '正在上课 · '+context.course.name+'（距下课 '+remainMin+' 分）';
      case 'quiet': {
        const remaining=remainMin<60?remainMin+' 分':Math.floor(remainMin/60)+'h '+String(remainMin%60).padStart(2,'0')+'m';
        return '夜间静默中 · '+G.time(untilMin)+' 结束（剩 '+remaining+'）';
      }
      case 'lunch': return '午休中 · 还剩 '+remainMin+' 分'+(nextClass?'（下节课 '+nextClass.start+'）':'');
      case 'pre_lunch': return '距午休还有 '+remainMin+' 分 · 下节课 '+nextClass.start;
      case 'no_more_class_today': {
        if(planning)return '今日已无后续课程 · 按当前顺路站点自由出行';
        if(!Number.isFinite(untilMin))return '今日课程已结束';
        const wait=(untilMin-G.nowMinutes()+1440)%1440;
        const lunchStart=G.minutes(G.state.lunch?.[0]||'12:00');
        const quietStart=G.minutes(G.state.quiet?.[0]||'23:00');
        const label=untilMin===lunchStart?'距午休还有 ':untilMin===quietStart?'距夜间静默 ':'当前空窗剩 ';
        return '今日课程已结束 · '+label+wait+' 分';
      }
      case 'online_class': return '下节为线上课 · 无需通勤';
      case 'before_class':
        if(trip.destinationUnmapped)return '下节课待入图';
        if(!Number.isFinite(route.duration))return '路线中断，请先恢复通行';
        if(route.duration===0&&route.handling===0&&!trip.isFutureDay&&trip.nextClassTime===nextClass.start)return '已在目标楼宇 · 静候开课';
        if(!trip.isFutureDay&&trip.nextClassTime===nextClass.start&&Number.isFinite(route.margin)){
          return '通行预计 '+route.duration+' 分 · 到课余量 '+route.margin+' 分';
        }
        return '通行预计 '+route.duration+' 分';
      default: return '当前空窗未直达下节课';
    }
  };
  function idle(trip,hasTrip){
    const s=G.state,gap=G.currentLiveGap(),available=gap?.mins||0;
    if(!hasTrip)s.delay=0;
    const route=G.route(trip),context=G.standbyContext(),isBlock=trip.targetKind==='block';
    const item=standbyItem(trip);
    const card=nextItemTag(item);
    const nextClass=isBlock?null:G.nextCourseToday()||G.nextUpcomingCourse();
    const origin=G.node(s.position),dest=nextClass?(nextClass.nodeId?G.node(nextClass.nodeId):null):G.node(item?.nodeId||trip.destination);
    const destPrefix=nextClass?(nextClass.dayOffset>0?nextClass.dayLabel+' '+nextClass.start+' · ':nextClass.start+' · '):'';
    const online=G.isOnlineCourse(nextClass);
    const destCode=nextClass&&!dest?(online?'ONLINE':'UNMAP'):(dest?.code||'BL-00');
    const destLabel=isBlock?dest?.name:nextClass?destPrefix+(dest?.name||(online?'\u7ebf\u4e0a\u8bfe\u7a0b':(nextClass.place||nextClass.room||'\u6821\u56ed\u5185')+'\uff08\u5f85\u5165\u56fe\uff09')):(item?item.title:'\u6682\u65e0\u5f85\u529e');
    const departureLabel=context.kind==='in_class'||!hasDeparture(s,trip)?'':trip.explicitStops.length
      ?'▶ 按当前顺路出发':'▶ 立即出发 · 前往 '+G.esc(G.node(trip.destination)?.name||'目标楼宇');
    const nextCardBtn=context.kind==='in_class'
      ?G.btn('restore-class','▶ 恢复上课界面','','secondary restore-class')
      :isBlock?(departureLabel?'':G.primary('route-start',trip.targetEvent.type==='errand'?'▶ 开始办理':'▶ 开始执行'))
      :(item?.kind==='todo'||item?.kind==='task')
      ?G.btn(item.type==='errand'?'focus-route':'focus-start',item.type==='errand'?'▶ 直接去办这一站':'▶ 开始执行',item.id,item.type==='errand'||departureLabel?'secondary':'primary')
      :'';
    return '<div class="hero corners"><div class="hero-label"><span class="lamp"></span> STANDBY <span>/</span> 待机 · '+G.time(G.nowMinutes())+'</div><div class="hero-read"><div><div class="hero-caption">当前净空窗</div><strong data-count="margin">'+available+'</strong><b>分</b></div>'+dial(available)+'</div><div class="bars idle-leds" aria-label="24 格遥测通道">'+Array.from({length:24},(_,i)=>'<i'+(i<Math.ceil(Math.min(available,180)/180*24)?' class="on"':'')+'></i>').join('')+'</div><div class="hero-foot"><span>WINDOW / '+(context.kind==='in_class'?'正在上课 · '+context.course.start+' — '+context.course.end:gap?G.time(gap.startMin)+' — '+(gap.endMin>=1440?'次日 ':'')+G.time(gap.endMin%1440):'夜间静默或已占用')+'</span><span>MIN</span></div><div class="arrival-line '+(G.critical(route)?'critical':'')+'">'+G.esc(G.standbyArrivalText(context,route,trip))+'</div></div>'+
      '<section class="next-card"><div class="line"><span class="eyebrow">'+G.esc(card.eyebrow)+'</span><small data-next-clock>'+G.esc(card.clock)+'</small></div><h3>'+G.esc(card.title)+'</h3><div class="muted">'+G.icon('pin',14)+' '+card.meta+'</div>'+nextCardBtn+'</section>'+
      '<section class="info-bay" aria-label="行程锚点">'+
      '<div class="bay-row position-bay"><span class="bay-code">'+G.esc(origin?.code||'BL-00')+'</span>'+
      '<button type="button" class="location location-pick" data-action="choose-position">'+G.icon('pin',14)+'<span>推算位置</span><b>'+G.esc(origin?.name||'请选择建筑')+'</b><i aria-hidden="true">▾</i></button>'+G.returnHomeButton(!G.nextCourseToday())+'</div>'+
      '<div class="bay-row"><span class="bay-code">'+G.esc(destCode)+'</span><div class="parcel-line">'+G.icon('pin',14)+'<span>'+(nextClass?'下一课程':'下一待办')+'</span><b>'+G.esc(destLabel)+'</b></div></div></section>'+
      (departureLabel?G.primary('route-start',departureLabel):'')+routeMap();
  }
  G.returnHomeTelemetry=route=>'<div class="return-home-telemetry"><span class="eyebrow">// RETURN HOME</span><strong>'+
    G.esc(G.returnHomeEta(route))+'</strong>'+(Number.isFinite(route.remainingMin)?'<span>通行 '+route.remainingMin+' 分</span>':'')+'</div>';
  G.returnHomePrimary=(action,label)=>G.btn(action,'<span>'+label+'</span>'+G.icon('arrow',21),'','primary return-home-primary');
  function telemetry(trip){
    const route=G.route(trip);
    if(route.isReturnHome)return G.returnHomeTelemetry(route);
    if(trip.targetKind==='block')return '<div class="free-errand-telemetry"><span class="eyebrow">// 本段动线</span><strong>'+
      G.esc(G.state.phase==='finish'?'已到达':G.freeErrandEta(route,trip))+'</strong>'+
      (trip.targetEvent?'<span>'+G.esc([G.state.phase!=='finish'&&Number.isFinite(route.remainingTravelMin)?'通行 '+route.remainingTravelMin+' 分':'',
        G.blockTripCountdown(trip)].filter(Boolean).join(' · '))+'</span>':'')+'</div>';
    if(route.isFreeErrand)return '<div class="free-errand-telemetry"><span class="eyebrow">// FREE ERRAND · 自由顺路</span><strong>'+
      G.esc(G.freeErrandEta(route))+'</strong>'+(Number.isFinite(route.remainingMin)?'<span>通行 '+route.remainingTravelMin+
      ' 分 · 办理 '+route.remainingHandleMin+' 分</span>':'')+'</div>';
    const m=route.margin,finite=Number.isFinite(m),count=finite?Math.max(1,Math.min(24,Math.ceil(m/24*24))):1;
    const travel=Number.isFinite(route.duration)?route.duration+' 分':'路线中断';
    return '<div class="telemetry corners '+(!finite||m<=5?'critical':m<=12?'warning':'')+'"><div class="line"><span class="eyebrow">// TIME MARGIN</span><small>24 CHANNELS</small></div><div class="hero-caption">预计到课余量</div><strong data-decode data-count="margin">'+(finite?m:'—')+'</strong> 分<div class="bars">'+Array.from({length:24},(_,i)=>'<i class="'+(i<count?'on':'')+'"></i>').join('')+'</div><div class="arrival-line '+(finite&&m<=5?'critical':'')+'">通行预计 '+travel+' · 到课余量 '+(finite?m:'—')+' 分</div>'+(!finite?'路线中断，请恢复路段':m<=5?'瓶颈告警 │ 优先复审通行路线':'')+'</div>';
  }
  function active(){
    const s=G.state,trip=G.trip(),st=G.currentTripStop(trip),handling=s.phase==='handle';
    const cancelBtn=G.btn('cancel-trip','取消本次行程 · 返回待机','','text-btn');
    const routeControls=(trip.isReturnHome?G.btn('return-home-plan','规划返程顺路','','secondary return-home-button'):'')+cancelBtn+routeMap();
    if(!st&&trip.isReturnHome){
      const name=G.esc(G.node(trip.destination).name);
      return telemetry(trip)+'<div class="return-home-heading"><h2>返程直达 '+name+'</h2></div>'+G.returnHomePrimary('arrive','✓ 已回到 '+name)+routeControls;
    }
    if(!st&&trip.targetKind==='block'){
      if(!trip.targetEvent)return '<p class="arrival-line">目标积木已变更</p>'+routeControls;
      return telemetry(trip)+'<div class="hero corners"><h2>前往 '+G.esc(G.node(trip.destination)?.name)+'</h2><p>'+
        G.esc(trip.targetTitle)+'</p></div>'+G.primary('arrive','确认已到达')+routeControls;
    }
    if(!st&&trip.destinationUnmapped){
      return '<div class="hero corners"><h2>'+G.esc(trip.nextClassName||'下节课')+'</h2><p>'+G.esc(trip.destinationLabel||trip.nextClassRoom)+' · 下节课楼宇尚未入图，请在「04 我的 → 校园地图」补录</p></div>'+G.primary('goto-map-missing','前往校园地图补录')+routeControls;
    }
    if(!st&&trip.targetKind==='course')return telemetry(trip)+'<div class="hero corners"><h2>直达 '+G.esc(G.node(trip.destination)?.name||'校区建筑')+'</h2><p>当前无顺路站点，直接前往下一课程。</p></div>'+G.primary('arrive','确认已到达')+routeControls;
    if(!st)return '<p class="arrival-line">当前没有待前往的站点</p>'+routeControls;
    const unmappedNote=trip.destinationUnmapped?'<p class="muted">提示：下一课程（'+G.esc(trip.destinationLabel||trip.nextClassRoom)+'）尚未入图，本轮仅执行顺路站点。</p>':'';
    return telemetry(trip)+subhead('STOP '+st.index+' / '+trip.stops.length,G.esc(st.name))+'<p class="muted">'+G.icon('pin',15)+' '+G.esc(st.action)+'</p>'+unmappedNote+(st.pickupCode||st.credential?G.ticket(st):'<div class="next-card">'+G.icon('clock')+' 预计办理 '+st.estHandleMin+' 分钟</div>')+(handling?'<div class="sample">到达采样 │ '+(s.lastDrift>=0?'偏慢 +':'提前 ')+s.lastDrift+' 分'+(Math.abs(s.lastDrift)>2?' · 已触发 >2m 漂移复审':'')+'</div><div class="row">'+[10,15,20].map(n=>G.btn('queue','+'+n+' 分',n)).join('')+'</div>':'')+G.primary(handling?'clear':'arrive',handling?'办完了 · 前往下一站':'我已到达 · 开始办理')+G.btn('skip','跳过此站 →','','text-btn')+routeControls;
  }
  function finish(){
    const s=G.state,trip=G.trip(),event=trip.targetEvent;
    const action=event?(event.type==='errand'?G.primary('block-trip-complete','标记完成'):G.primary('block-trip-focus','开始专注执行'))
      :trip.targetKind==='course'&&trip.destination===s.position?G.primary('phase','进入上课安静态','class'):'';
    const receipt=event?.type==='errand'&&(event.pickupCode||event.credential)
      ?G.ticket({...event,action:event.title,credential:event.credential||'取件码',name:G.node(trip.destination)?.name}):'';
    return (event||trip.targetKind==='course'?telemetry(trip):'')+'<div class="hero corners"><div class="hero-label">TRIP COMPLETE</div><h2>已到达 '+
      G.esc(G.node(s.position)?.name||'目的地')+' ✓</h2><p>'+G.esc(trip.targetTitle||(trip.targetKind==='course'?trip.nextClassRoom:''))+'</p></div>'+
      receipt+action+G.btn('finish-trip','返回待机简报','','text-btn')+routeMap();
  }
  function classroom(){
    const c=G.activeCourse();
    const afterMin=c?G.minutes(c.end)-1:G.nowMinutes();
    const upNext=G.nextAgendaItem(afterMin);
    const upNextText=upNext
      ?(upNext.kind==='todo'
        ?'待办 │ '+withPlace(upNext.title,upNext.room||'校园内')
        :(upNext.dayOffset>0?upNext.dayLabel+' ':'')+upNext.start+' │ '+withPlace(upNext.title,upNext.room||'校园内'))
      :'今日已无后续日程';
    if(!c){
      return '<div class="hero corners"><div class="hero-label"><i class="lamp"></i> NO ACTIVE CLASS · '+G.time(G.nowMinutes())+'</div><h2>当前不在上课时段</h2><p class="muted">已根据本机时间自动定位下一项日程</p></div>'+
        subhead('UP NEXT','下项待办预告')+'<p>'+G.esc(upNextText)+'</p>'+G.btn('phase','返回待机简报','idle','text-btn');
    }
    const loc=c.room||G.node(c.nodeId)?.name||'校园教室';
    return '<div class="hero corners"><div class="hero-label"><i class="lamp"></i> CLASS IN SESSION · '+c.start+'–'+c.end+'</div><h2>'+G.esc(c.name)+'</h2><p>距离下课</p><strong class="class-clock" data-class-clock></strong><div class="progress"><i id="class-progress"></i></div></div><div class="next-card">'+G.icon('pin')+' 当前位置锁定 │ '+G.esc(loc)+'</div>'+subhead('UP NEXT','下项待办预告')+'<p>'+G.esc(upNextText)+'</p>'+G.btn('phase','返回待机简报','idle','text-btn')+routeMap();
  }
  function focusView(){
    const f=G.state.focus,elapsed=focusElapsed(f),budget=focusBudget(f),overtime=elapsed>budget,paused=f.status==='paused';
    const needsTravel=f.nodeId&&G.state.position!==f.nodeId&&!f.skipLocation,placement=G.state.placed.find(p=>p.id===f.blockId);
    if(needsTravel){
      const from=G.node(G.state.position),to=G.node(f.nodeId),route=(G.directLegEstimate?G.directLegEstimate(G.state.position,f.nodeId):G.shortest(G.state.position,f.nodeId));
      return '<header class="focus-head event-'+G.esc(f.type)+'"><small>// FOCUS \u00b7 '+G.esc(String(f.type).toUpperCase())+'</small><h2>'+G.esc(f.title)+'</h2></header><section class="focus-panel"><small>TRAVEL REQUIRED</small><p>'+G.esc(from?.name||'当前位置')+' → '+G.esc(to?.name||'目标地点')+' · '+(Number.isFinite(route.duration)?'预计 '+Math.ceil(route.duration)+' 分':'地点待入图')+'</p>'+
        (f.routePlanned?G.btn('focus-arrived','\u2713 \u6211\u5df2\u5230\u8fbe '+(to?.name||'\u76ee\u6807\u5730\u70b9')+' \u00b7 \u5f00\u59cb\u6267\u884c','','primary'):G.btn('focus-route-plan','\u89c4\u5212\u524d\u5f80\u8def\u7ebf','route','primary'))+
        (f.routePlanned?G.btn('focus-route-waypoints','在沙盘加途经点','','secondary'):'')+G.btn('focus-skip-location','\u539f\u5730\u8df3\u8fc7\u5730\u70b9\u76f4\u63a5\u5f00\u59cb','','secondary')+'</section>'+(f.routePlanned?routeMap():'')+G.btn('focus-dismiss','\u8fd4\u56de\u5f85\u673a\u7b80\u62a5','','text-btn');
    }
    return '<header class="focus-head event-'+G.esc(f.type)+'"><small>// FOCUS \u00b7 '+G.esc(String(f.type).toUpperCase())+'</small><h2>'+G.esc(f.title)+'</h2>'+(f.nodeId||placement?'<p>'+G.esc(G.node(f.nodeId)?.name||'')+(placement?' \u00b7 '+G.time(placement.start)+'\u2013'+G.time(placement.start+placement.duration):'')+'</p>':'')+'</header><section class="focus-panel event-'+G.esc(f.type)+(overtime?' is-overtime':'')+'" data-focus-panel>'+(paused?'<div class="focus-paused"><b>PAUSED \u00b7 \u5df2\u6682\u505c</b></div>':'')+'<small>'+(overtime?'OVERTIME':'RUNNING')+'</small><strong data-focus-clock>'+(overtime?'+':'')+focusClock(overtime?elapsed-budget:Math.max(0,budget-elapsed))+'</strong><p>\u8ba1\u5212 '+f.plannedMin+' \u5206</p><div class="focus-cells" data-focus-cells>'+Array.from({length:24},(_,i)=>'<i'+(i<Math.min(24,Math.floor(elapsed/Math.max(1,budget)*24))?' class="on"':'')+'></i>').join('')+'</div></section><div class="focus-controls"><div class="row">'+G.btn('focus-pause',paused?'\u7ee7\u7eed':'\u6682\u505c','','secondary')+G.btn('focus-plus','+15m','','secondary')+G.btn('focus-defer','\u987a\u5ef6','','secondary')+'</div>'+G.btn('focus-dismiss','\u8fd4\u56de\u5f85\u673a\u7b80\u62a5','','text-btn')+G.primary('focus-complete','\u5b8c\u6210\u5e76\u7ed3\u7b97')+'</div>';
  }
  G.views.trip=()=>{
    const s=G.state,preview=G.currentRoutePreview();
    if(preview){
      const trip=G.trip({preview:true}),from=G.node(trip.departFrom),to=G.node(trip.destination),route=G.route(trip);
      return G.heading('01 TRIP','顺路预览')+'<div class="route-preview-bar" role="status"><div><b>// 路线预览</b><small>'+
        G.esc((preview.date||G.localTodayIso())+' · '+G.time(preview.start)+' — '+G.time(preview.end))+'</small></div>'+
        G.btn('exit-route-preview','退出预览','','secondary route-preview-exit')+'</div>'+
        '<p class="route-preview-detail">'+G.esc(from?.name||'当前位置')+(to?' → '+G.esc(to.name):'')+
        (Number.isFinite(route.duration)?' · 通行 '+route.duration+' 分 · 办理 '+route.handling+' 分':' · 路线中断')+'</p>'+routeMap();
    }
    const trip=s.phase==='idle'?G.trip():null;
    const hasTrip=trip&&hasDeparture(s,trip);
    const heading=G.heading('01 TRIP',s.phase==='idle'?'行程简报':s.phase==='focus'?'待办执行':phases[s.phase],
      ['travel','handle'].includes(s.phase)||hasTrip?G.btn('incident',G.icon('bolt',13)+' 突发插单','','tertiary'):'');
    if(s.phase==='focus'){
      const f=s.focus,needsTravel=f.nodeId&&!f.skipLocation&&f.nodeId!==s.position;
      return heading+focusView()+(!needsTravel||(s.mapRouteView==='day'&&!f.routePlanned)?routeMap():'');
    }
    if(s.phase==='idle')return heading+idle(trip,hasTrip);
    if(s.phase==='class')return heading+classroom();
    if(s.phase==='finish')return heading+finish();
    return heading+active();
  };
  G.freezeTripStops=(selectedId)=>{
    const s=G.state,ids=G.trip({frozen:false}).stops.map(G.tripStopId);
    if(!Array.isArray(s.omitIds))s.omitIds=(s.omit||[]).map(index=>ids[index]).filter(Boolean);
    const available=ids.filter(id=>!s.omitIds.includes(id)&&!s.routeSkippedEventIds?.includes(id));
    s.activeStopIds=available;
    s.stop=Math.max(0,available.indexOf(selectedId||s.currentStopId||ids[s.stop]));
    s.currentStopId=available[s.stop]||null;
    return available;
  };
  G.syncActiveRouteStops=()=>{
    const s=G.state;
    if(G.currentRoutePreview()||s.returnHome||!['travel','handle'].includes(s.phase))return;
    const trip=G.trip({frozen:false}),active=s.activeStopIds||[],cursor=active.indexOf(s.currentStopId);
    const past=new Set(cursor<0?active:active.slice(0,cursor));
    const pending=new Set([...active.slice(Math.max(0,cursor)),...(s.routeIncludedEventIds||[])]);
    const next=trip.stops.filter(stop=>pending.has(stop.eventId)&&!past.has(stop.eventId)
      &&!s.omitIds?.includes(stop.eventId)&&!s.routeSkippedEventIds?.includes(stop.eventId)).map(G.tripStopId);
    const nextId=next[0]||null;
    s.activeStopIds=[...past,...next];
    s.stop=nextId?past.size:s.activeStopIds.length;
    if(nextId!==s.currentStopId){
      Object.assign(s,{currentStopId:nextId,phase:nextId||trip.destination?'travel':'idle',legAt:Date.now(),queue:0,delay:0});
      if(G.native)G.native.handlingSample=null;
    }
  };
  function begin(id='travel',trip){
    const s=G.state,activeBlockTarget=trip?.targetBlock
      ?{blockId:trip.targetBlock.id,campusId:s.campus.id,date:trip.targetBlock.date}:null;
    Object.assign(s,{phase:id,activeBlockTarget,stop:0,omit:[],omitIds:[],activeStopIds:[],currentStopId:null,
      queue:0,delay:0,drift:id==='handle'?3:0,lastDrift:id==='handle'?3:0,legAt:Date.now(),classAt:Date.now()});
    G.freezeTripStops();G.goto('trip');
  }
  G.startPlannedTrip=()=>{
    const s=G.state;
    if(G.currentRoutePreview())return G.toast('请先退出路线预览');
    if(G.activeCourse())return G.toast('当前正在上课');
    G.clearReturnHome();
    const trip=G.trip();
    if(trip.destinationUnmapped)return G.toast('下节课楼宇尚未入图，请在设置 → 校园建图补录');
    const previousOmissions={omit:s.omit,omitIds:s.omitIds};
    Object.assign(s,{omit:[],omitIds:[]});
    const route=G.route(trip);
    if(!Number.isFinite(route.duration)){
      Object.assign(s,previousOmissions);
      return G.toast('路线中断，请先恢复通行');
    }
    s.mapRouteView='leg';
    s.budget=trip.routeWindowEndMin===null?(G.currentGap()?.mins||0):Math.max(0,trip.routeWindowEndMin-G.nowMinutes());
    if(!route.stops.length&&route.duration===0){
      if(!trip.destination)return G.toast('请先添加可到达的顺路站点');
      begin('finish',trip);
      return;
    }
    begin('travel',trip);
  };
  function advance(skipped,completedId){
    const s=G.state;
    if(s.returnHome){
      const currentId=completedId||G.tripStopId(G.currentTripStop());
      if(!s.returnHome||!currentId)return;
      s.returnHome.stops=s.returnHome.stops.filter(stop=>stop.id!==currentId);
      G.syncReturnHomeStops();
      G.render(true);
      return;
    }
    const trip=G.trip(),currentId=completedId||s.currentStopId||G.tripStopId(G.currentTripStop(trip));
    const activeIds=s.activeStopIds?.length?s.activeStopIds:trip.stops.map(G.tripStopId);
    if(skipped&&currentId){s.omitIds=[...new Set([...(s.omitIds||[]),currentId])];s.routeSkippedEventIds=[...new Set([...(s.routeSkippedEventIds||[]),currentId])];}
    const cursor=activeIds.indexOf(currentId);
    const nextId=activeIds.slice(Math.max(0,cursor+1)).find(id=>trip.stops.some(stop=>G.tripStopId(stop)===id)
      &&!(s.omitIds||[]).includes(id)&&!(s.routeSkippedEventIds||[]).includes(id));
    const next=nextId?trip.stops.findIndex(stop=>G.tripStopId(stop)===nextId):-1;
    if(next<0&&(!trip.destination||trip.destination===s.position)){
      if(trip.targetEvent){
        Object.assign(s,{phase:'finish',currentStopId:null,activeStopIds:[],queue:0,delay:0});
        G.render(true);return;
      }
      endTrip();G.toast('顺路站点已全部办完，已返回待机简报');return;
    }
    s.phase='travel';s.stop=next<0?trip.stops.length:next;s.currentStopId=nextId||null;s.legAt=Date.now();G.render(true);
  }
  function endTrip(){
    G.clearReturnHome();
    if(G.native){G.native.handlingSample=null;G.native.incidentActive=false;}
    Object.assign(G.state,{phase:'idle',stop:0,currentStopId:null,activeStopIds:[],activeBlockTarget:null,
      omit:[],omitIds:[],queue:0,delay:0,drift:0,lastDrift:0,wireMode:false});
    G.persist();G.render(true);
  }
  function markErrandComplete(id,keepReturnIntent=false){
    const s=G.state,event=s.events.find(item=>item.id===id);
    if(event)event.completed=true;
    if(!keepReturnIntent)s.routeIncludedEventIds=(s.routeIncludedEventIds||[]).filter(value=>value!==id);
    for(const block of s.placed||[])if(block.eventId===id&&block.status==='placed')block.status='done';
  }
  const completingBlockTargets=new Set();
  Object.assign(G.actions,{
    'plan-day-leg':value=>{
      const itinerary=G.dayItinerary(),leg=itinerary.legs[Number(value)];
      const window=dayLegWindow(itinerary,leg,itinerarySpaces(itinerary));
      if(!window)return G.toast('该段已无可用空窗');
      Object.assign(G.state,{mapRouteView:'leg',mapOpen:true,wireMode:false,
        routeWindow:{...window,week:itinerary.week,day:itinerary.day,date:itinerary.isoDate,
          fromNodeId:leg.from,toNodeId:leg.to,backView:'day'}});
      G.goto('trip');
    },
    'exit-route-preview':()=>{
      const s=G.state;
      Object.assign(s,{mapRouteView:s.routeWindow?.backView||'leg',routeWindow:null,wireMode:false});
      G.render();
    },
    'stop-up':id=>moveRouteStop(id,-1),
    'stop-down':id=>moveRouteStop(id,1),
    'route-stop-remove':id=>{
      if(G.trip({preview:true}).isReturnHome){
        const s=G.state;
        if(!s.returnHome.stops.some(stop=>stop.id===id))return;
        s.returnHome.stops=s.returnHome.stops.filter(stop=>stop.id!==id);
        G.syncReturnHomeStops();
      }else{
        G.setRouteStopIncluded(id,false);
        G.syncActiveRouteStops();
      }
      G.persist();G.render();
    },
    'return-home-start':()=>{
      if(G.currentRoutePreview())return G.toast('请先退出路线预览');
      if(G.activeCourse())return G.toast('当前正在上课，下课后可一键返程');
      G.reconcileReturnHome();
      const s=G.state,origin=G.returnHomeOrigin();
      if(!origin)return;
      Object.assign(s,{
        routeWindow:null,focus:null,omit:[],omitIds:[],activeStopIds:[],activeBlockTarget:null,currentStopId:null,stop:0,
        returnHome:{campusId:s.campus.id,originId:origin.id,date:G.localTodayIso(),startedMin:G.nowMinutes(),stops:[]},
        mapRouteView:'leg',mapOpen:true,wireMode:false,phase:'travel',legAt:Date.now(),queue:0,delay:0,drift:0,lastDrift:0
      });
      if(G.native){G.native.handlingSample=null;G.native.incidentActive=false;}
      G.goto('trip');
    },
    'return-home-plan':()=>{if(G.trip().isReturnHome)openWaypoints();},
    'return-home-arrive':()=>{
      const s=G.state,trip=G.trip();
      if(!trip.isReturnHome||s.phase!=='travel'||trip.stops.length)return;
      const origin=G.node(trip.destination);
      G.setManualPosition(origin.id);
      G.clearReturnHome();
      s.mapRouteView='leg';
      G.render(true);
      G.toast('已回到 '+origin.name);
    },
    'restore-class':()=>{
      const course=G.activeCourse();
      if(!course)return;
      const s=G.state;
      if(s.routeWindow?.backView)s.mapRouteView=s.routeWindow.backView;
      Object.assign(s,{dismissedClassKey:'',focus:null,routeWindow:null,hardLocked:false,simRisk:false,phase:'class'});
      G.render(true);
    },
    'cancel-trip':()=>{endTrip();G.toast('已取消本次行程，返回待机简报');},
    'finish-trip':()=>{
      const s=G.state,trip=G.trip();
      if(s.phase!=='finish')return;
      if(trip.targetEvent)s.dismissedFocusKey=trip.targetEvent.id+'|'+trip.targetBlock.date;
      endTrip();
    },
    'block-trip-focus':()=>{
      const s=G.state,trip=G.trip();
      if(s.phase!=='finish'||!trip.targetEvent||trip.targetEvent.type==='errand'||s.position!==trip.destination)return;
      Object.assign(s,{activeBlockTarget:null,wireMode:false});
      startFocus(trip.targetEvent,trip.targetBlock);
    },
    'block-trip-complete':async(_value,_event,button)=>{
      const s=G.state,trip=G.trip(),target=s.activeBlockTarget;
      if(s.phase!=='finish'||trip.targetEvent?.type!=='errand'||s.position!==trip.destination||completingBlockTargets.has(target))return;
      if(button)button.disabled=true;
      completingBlockTargets.add(target);
      const id=trip.targetEvent.id;
      try{
        await window.SLOTGRID_NATIVE?.call('setEventCompleted',{id,completed:true});
        markErrandComplete(id);
        if(s.phase==='finish'&&s.activeBlockTarget===target)endTrip();
        else {G.persist();G.render();}
        G.toast('已标记完成');
      }catch(error){
        if(button)button.disabled=false;
        G.toast('事件状态保存失败 '+error.message);
      }finally{completingBlockTargets.delete(target);}
    },
    'focus-start':id=>{if(['travel','handle'].includes(G.state.phase)&&!window.confirm('\u5f53\u524d\u884c\u7a0b\u5c1a\u672a\u5b8c\u6210\uff0c\u786e\u5b9a\u5207\u6362\u5230\u4e13\u6ce8\u5417\uff1f'))return;const block=G.state.placed.find(p=>p.eventId===id&&p.status!=='done'&&p.status!=='bumped');const event=G.state.events.find(e=>e.id===id)||((G.state.todayHabits||[]).find(habit=>habit.id===id)||block?.title||block?.kind==='habit'?{id,title:block?.title||G.state.todayHabits?.find(habit=>habit.id===id)?.title||'习惯日程',type:'habit',duration:block?.duration||G.state.todayHabits?.find(habit=>habit.id===id)?.durationMin||30}:null);if(!event)return;const blocks=G.state.placed.filter(p=>p.eventId===id&&p.status!=='done'&&p.status!=='bumped');const target=blocks.find(p=>p.date===G.localTodayIso())||blocks[0];startFocus({...event,id,title:event.title,type:event.type},target);},
    'focus-route':id=>{
      const s=G.state,event=G.visibleEvents().find(item=>item.id===id);
      if(!event||event.type!=='errand'||event.completed||!G.node(event.nodeId))return G.toast('该待办已完成或楼宇尚未入图');
      G.clearReturnHome();
      if(s.routeOrderCampusId!==s.campus.id)G.trip();
      G.setRouteStopIncluded(id,true,true);
      Object.assign(s,{returnHome:null,routeWindow:null,focus:null,selected:id,phase:'travel',mapRouteView:'leg',
        wireMode:false,activeBlockTarget:null,stop:0,omit:[],queue:0,delay:0,drift:0,lastDrift:0,legAt:Date.now(),
        budget:G.currentGap()?.mins||0});
      if(G.native){G.native.handlingSample=null;G.native.incidentActive=false;}
      G.freezeTripStops(id);
      G.goto('trip');
    },
    'focus-route-plan':()=>{
      const s=G.state,f=s.focus;
      if(!f)return;
      const route=G.directLegEstimate(s.position,f.nodeId);
      if(!Number.isFinite(route.duration))return G.toast('路线不可达，请先检查校园路网');
      G.clearReturnHome();
      if(f.status==='running'){f.elapsedMs+=Math.max(0,Date.now()-f.startedAtMs);f.status='paused';f.pausedAtMs=Date.now();}
      f.routePlanned=true;
      Object.assign(s,{mapOpen:true,mapRouteView:'leg',routeWindow:null});
      G.render();
    },
    'focus-arrived':()=>{const f=G.state.focus;if(!f?.routePlanned||!G.setManualPosition(f.nodeId))return;f.routePlanned=false;f.status='running';f.startedAtMs=Date.now();f.pausedAtMs=null;f.skipLocation=false;G.render();},
    'focus-route-waypoints':()=>{if(G.state.focus?.routePlanned)openWaypoints();},
    'focus-skip-location':()=>{const f=G.state.focus;f.skipLocation=true;if(f.routePlanned&&f.status==='paused'){f.routePlanned=false;f.status='running';f.startedAtMs=Date.now();f.pausedAtMs=null;}G.render();},
    'focus-pause':()=>{const f=G.state.focus;if(f.status==='paused'){f.status='running';f.startedAtMs=Date.now();f.pausedAtMs=null;}else{f.elapsedMs+=Math.max(0,Date.now()-f.startedAtMs);f.status='paused';f.pausedAtMs=Date.now();}G.render();},
    'focus-plus':()=>{G.state.focus.extraMin+=15;G.render();},
    'focus-dismiss':()=>{const s=G.state;if(s.focus)s.dismissedFocusKey=s.focus.dismissKey;s.focus=null;s.phase='idle';G.render(true);},
    'focus-complete':()=>{const f=G.state.focus,elapsed=focusElapsed(f),actual=Math.max(1,Math.round(elapsed/60)),cutoff=f.deadlineIso?Date.parse(f.deadlineIso):Number.isFinite(f.fixedEndMin)?Date.parse(f.date+'T'+G.time(f.fixedEndMin)+':00'):NaN,lateMin=Number.isFinite(cutoff)?Math.max(0,Math.ceil((Date.now()-cutoff)/60000)):null,deadlineLine=lateMin===null?'':'<p>'+(lateMin===0?'按期':'已超截止 '+lateMin+' 分钟')+'</p>';G.sheet('COMMIT · COMPLETE',G.esc(f.title),'<p>计划 '+f.plannedMin+' 分 · 实测 '+actual+' 分 · 差值 '+(actual-f.plannedMin>=0?'+':'')+(actual-f.plannedMin)+' 分</p>'+deadlineLine+'<label><input type="checkbox" id="focus-sample" checked> 写入 L2 情景样本</label><div class="row" data-outcome><button data-action="focus-outcome" data-value="smooth">顺畅</button><button data-action="focus-outcome" data-value="blocked">受阻</button></div><div class="sheet-actions">'+G.btn('dismiss','返回执行','','secondary')+G.primary('focus-commit','确认完成')+'</div>');G.state.focus.outcome='smooth';},
    'focus-outcome':value=>{G.state.focus.outcome=value;document.querySelectorAll('[data-outcome] button').forEach(button=>button.classList.toggle('selected',button.dataset.value===value));},
    'focus-commit':async(_value,_event,button)=>{const f=G.state.focus;if(f.committing)return;f.committing=true;if(button)button.disabled=true;const elapsed=focusElapsed(f),actual=Math.max(1,Math.round(elapsed/60)),recordSample=document.querySelector('#focus-sample')?.checked!==false;try{if(G.completeFocusSessionNative){await G.completeFocusSessionNative({eventId:f.eventId,blockId:f.blockId,date:f.date,recordSample,sampleId:'sample-focus-'+f.eventId+'-'+f.date,expectedMin:f.plannedMin,actualMin:actual,outcome:f.outcome||'smooth'});}else{const ev=G.state.events.find(item=>item.id===f.eventId);if(ev){if(['cycle','habit'].includes(ev.type)){ev.completed=false;ev.lastCompletedDate=f.date;}else ev.completed=true;}const block=G.state.placed.find(item=>item.id===f.blockId);if(block)block.status='done';if(recordSample){const samples=G.state.localEpisodicSamples||(G.state.localEpisodicSamples=[]),id='sample-focus-'+f.eventId+'-'+f.date;if(!samples.some(sample=>sample.id===id))samples.push({id,kind:'focus',eventId:f.eventId,taskType:f.type,outcome:f.outcome||'smooth',expectedMin:f.plannedMin,actualMin:actual,isIncident:false,recordedAt:new Date().toISOString()});}}const gate=document.querySelector('.sheet.decision-gate');gate?.classList.add('is-committed');gate?.insertAdjacentHTML('beforeend','<b class="decision-stamp">COMMITTED</b>');G.sound('stamp');setTimeout(()=>{G.close();G.state.phase='idle';G.state.focus=null;G.render();},488);}catch(error){f.committing=false;if(button)button.disabled=false;G.toast('结算失败 · '+error.message);}},
    'focus-defer':()=>G.sheet('DEFER · RE-SLOT','调整执行安排','<div class="defer-options">'+G.btn('focus-defer-option','+15m 原地续做','extend','decision')+G.btn('focus-defer-option','顺延至今日下一空窗','next','decision')+G.btn('focus-defer-option','退回事件池待排','pool','decision')+'</div><p data-resolution></p><div class="sheet-actions">'+G.btn('dismiss','返回执行','','secondary')+G.primary('focus-defer-commit','确认执行')+'</div>'),
    'focus-defer-option':value=>{G.state.focus.deferChoice=value;const text={extend:'+15 分钟，当前已用时保留',next:'移至今日下一空窗，当前已用时保留',pool:'退回事件池待排，事件本体保留'}[value];document.querySelector('[data-resolution]').textContent=text;},
    'focus-defer-commit':()=>{const f=G.state.focus,choice=f.deferChoice;if(!choice)return G.toast('请先选择处理方式');if(choice==='extend'){f.extraMin+=15;if(f.status==='paused'){f.status='running';f.startedAtMs=Date.now();f.pausedAtMs=null;}G.close();G.render();return;}if(choice==='pool'){G.state.placed=G.state.placed.filter(item=>item.id!==f.blockId);if(typeof G.onDateBlocksChanged==='function')G.onDateBlocksChanged(f.date);G.close();G.state.phase='idle';G.state.focus=null;G.render();return;}const today=G.todayWeekday(),week=G.currentTermWeek(),now=G.nowMinutes(),duration=f.plannedMin+f.extraMin,slot=G.gaps(today,week).flatMap(g=>G.spaces(g).map(space=>({gap:g,space}))).filter(item=>item.space.start>=now&&item.space.end-item.space.start>=duration).sort((a,b)=>a.space.start-b.space.start)[0];if(!slot)return G.toast('今日没有足够长的空窗，请退回事件池待排');const block=G.state.placed.find(item=>item.id===f.blockId);if(block){block.start=slot.space.start;block.duration=duration;block.gapId=slot.gap.id;block.date=slot.gap.date;}else{G.state.placed.push({id:G.newId('focus-slot'),eventId:f.eventId,date:slot.gap.date,gapId:slot.gap.id,start:slot.space.start,duration,day:today,week,source:'manual',status:'placed'});}if(typeof G.onDateBlocksChanged==='function')G.onDateBlocksChanged(slot.gap.date);G.close();G.state.phase='idle';G.state.focus=null;G.render();},
    'choose-position':()=>G.sheet('LOCATION / POSITION','选择当前建筑',G.state.campus.nodes.map(n=>G.btn('set-position',G.esc(n.code)+' │ '+G.esc(n.name),n.id,'decision')).join('')),
    'set-position':id=>{if(!G.setManualPosition(id))return;G.reconcileReturnHome();G.state.omit=[];G.close();G.render();G.toast('位置已校准 │ 路线与净空窗已更新');},

    phase:id=>{
      G.clearReturnHome();
      if(id==='idle'){
        const active=G.activeCourse();
        if(active)G.state.dismissedClassKey=classKey(active);
      }else if(id==='class'){
        G.state.dismissedClassKey='';
      }
      G.state.budget=G.currentGap()?.mins||G.data.ACTIVE_TRIP.totalBudgetMin;
      begin(id);
    },
    'route-start':()=>G.startPlannedTrip(),
    arrive:()=>{const s=G.state;if(s.phase!=='travel')return;
      const elapsed=Math.round((Date.now()-s.legAt)/60000);
      // Rapid preview taps use a sample arrival. Waiting a full minute records elapsed travel.
      const trip=G.trip(),stop=G.currentTripStop(trip),target=stop?.nodeId||trip.destination;
      if(s.phase!=='travel')return;
      if(!stop&&s.currentStopId){advance(false);return;}
      if(!stop&&trip.isReturnHome)return G.actions['return-home-arrive']();
      const legEst=target?(G.directLegEstimate?G.directLegEstimate(s.position,target):G.shortest(s.position,target)):{duration:Infinity};
      if(!target||!Number.isFinite(legEst.duration))return G.toast('路线中断或目的地未入图');
      G.setManualPosition(target);
      if(!stop){Object.assign(s,{phase:'finish',queue:0,delay:0,wireMode:false});G.render(true);return;}
      s.lastDrift=legEst.duration===0?0:elapsed?elapsed-Math.ceil(legEst.duration):3;s.drift+=s.lastDrift;s.phase='handle';
      if(trip.isReturnHome||trip.targetKind==='block'||trip.noClassToday||!trip.destination)Object.assign(s,{legAt:Date.now(),queue:0,delay:0});
      G.render(true);},
    queue:v=>{G.state.queue+=Number(v);G.state.mapOpen=true;G.render();G.decode(document.querySelector('[data-decode]'));},
    clear:()=>{
      const s=G.state;
      if(s.phase!=='handle'||document.querySelector('.clearing'))return;
      const trip=G.trip(),stop=G.currentTripStop(trip),id=G.tripStopId(stop);
      if(s.phase!=='handle')return;
      const event=stop?.eventId&&s.events.find(item=>item.id===stop.eventId);
      if(event){
        markErrandComplete(event.id,trip.isReturnHome);
        G.persist();
        if(window.SLOTGRID_NATIVE?.call)void window.SLOTGRID_NATIVE.call('setEventCompleted',{id:event.id,completed:true})
          .catch(error=>G.toast('事件状态保存失败 '+error.message));
      }
      const el=document.querySelector('.ticket,.next-card');
      if(trip.isReturnHome||!G.fullMotion()||!el){advance(false,id);return;}
      el.classList.add('clearing');G.sound('stamp');el.insertAdjacentHTML('beforeend','<b class="stamp">CLEARED</b>');
      const stopIndex=s.stop;
      setTimeout(()=>{if(s.phase==='handle'&&(s.currentStopId?s.currentStopId===id:s.stop===stopIndex))advance(false,id);},380);
    },
    skip:()=>advance(true),
    incident:()=>G.sheet('INTERRUPT','突发插单','<label>描述现场情况<input id="incident-input" maxlength="160" placeholder="例如：驿站排队还需 20 分钟"></label><div class="chips">'+G.phraseEditor('incident',scenarios)+'</div>'+G.primary('incident-submit','提交并复审')),
    'incident-pick':v=>{document.querySelector('#incident-input').value=v;},
    'incident-submit':()=>{
      const s=G.state,input=document.querySelector('#incident-input').value.trim();if(!input){G.toast('请填写情况或选择场景');return;}
      if(G.currentRoutePreview())return G.toast('请先退出路线预览');
      const trip=G.trip();
      if(!trip.isReturnHome&&['idle','class','finish'].includes(s.phase)){
        if(!trip.destination&&!trip.stops.length){
          G.close();return G.toast('当前没有可复审的行程');
        }
        begin('travel',trip);
      }
      const rain=/雨|雪/.test(input),minutes=Number(input.match(/(\d+)\s*分/)?.[1]||(/导师/.test(input)?30:/寝/.test(input)?25:20));
      if(rain)s.rain=true;else s.delay+=minutes;
      G.close();G.goto('trip');
      const updatedTrip=G.trip(),route=G.route(updatedTrip);
      if(route.isReturnHome||route.isFreeErrand){
        G.toast(route.isReturnHome?'返程已更新 · '+G.returnHomeEta(route):(updatedTrip.targetKind==='block'?'本段动线':'自由顺路')+'已更新 · '+G.freeErrandEta(route,updatedTrip));
        return;
      }
      if(Number.isFinite(route.margin)&&route.margin>=0){G.toast('复审通过 │ 已更新通行余量');return;}
      G.sheet('AUDITOR / RECOVERY','当前余量不可行','<p>预计超时 '+(Number.isFinite(route.margin)?Math.abs(route.margin):'—')+' 分钟，请选择恢复方案。</p>'+['顺延非硬 DDL 站点','切换骑行提速','放弃顺路直奔教学楼'].map((x,i)=>G.btn('recover','0'+(i+1)+'　'+x+' →',i,'decision')).join(''));
    },
    recover:id=>{const s=G.state;if(id==='1'){s.mode='bike';s.rain=false;}else{const trip=G.trip(),cursor=s.currentStopId?trip.stops.findIndex(stop=>G.tripStopId(stop)===s.currentStopId):-1;const remaining=trip.stops.filter((stop,index)=>index>cursor);const skipped=id==='0'?remaining.filter(stop=>{const event=(s.events||[]).find(item=>item.id===stop.eventId);return !((event?.category==='ddl'||event?.type==='ddl')&&event.deadlineIso);}):remaining;const ids=skipped.flatMap(stop=>[G.tripStopId(stop),stop.eventId].filter(Boolean));s.omitIds=[...new Set([...(s.omitIds||[]),...ids])];s.routeSkippedEventIds=[...new Set([...(s.routeSkippedEventIds||[]),...ids])];s.phase='travel';}G.close();G.render();G.toast('\u5df2\u91cd\u7b97 \u00b7 '+(Number.isFinite(G.route().margin)?'\u5230\u8bfe\u4f59\u91cf '+G.route().margin+' \u5206':'\u8def\u7ebf\u4e2d\u65ad'));},
  });
  document.addEventListener('visibilitychange',()=>{
    if(document.visibilityState!=='visible')return;
    G.syncLiveState(false);
    G.syncCampusDisplay?.();
    G.render();
  });
  let lastTickMin=-1;
  let deferMinuteTimer=0;
  G.tickTrip=()=>{
    const nowMin=G.nowMinutes(),nowSec=G.nowSeconds();
    if(lastTickMin!==-1&&lastTickMin!==nowMin){
      lastTickMin=nowMin;
      const runMinuteTick=()=>{
        deferMinuteTimer=0;
        G.syncLiveState(false);
        G.syncCampusDisplay?.();
        G.render();
      };
      if(G.shutterRunning?.()||G.bootRunning?.()){
        clearTimeout(deferMinuteTimer);
        deferMinuteTimer=setTimeout(runMinuteTick,450);
      }else runMinuteTick();
      return;
    }
    lastTickMin=nowMin;
    if(G.maybeAutoFocus())return;
    const next=document.querySelector('[data-next-clock]'),clock=document.querySelector('[data-class-clock]');
    if(next){
      const item=standbyItem(G.trip(),nowMin);
      next.textContent=nextItemTag(item).clock;
    }
    if(clock){
      const c=G.activeCourse(nowMin);
      if(!c){
        if(G.state.phase==='class'){G.syncLiveState(false);G.render();}
        return;
      }
      const startSec=G.minutes(c.start)*60,endSec=G.minutes(c.end)*60,duration=Math.max(60,endSec-startSec);
      const elapsed=Math.max(0,nowSec-startSec),left=Math.max(0,endSec-nowSec);
      clock.textContent=Math.floor(left/60)+':'+String(left%60).padStart(2,'0');
      const bar=document.querySelector('#class-progress');
      if(bar)bar.style.width=Math.min(100,elapsed/duration*100)+'%';
      if(left===0){G.syncLiveState(false);G.render();}
    }
  };
})(window.SLOTGRID);
