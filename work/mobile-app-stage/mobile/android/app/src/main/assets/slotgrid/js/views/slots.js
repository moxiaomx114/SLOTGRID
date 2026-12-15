'use strict';
((G)=>{
  const D=G.data;
  G.minutes=t=>{const [h,m]=t.split(':').map(Number);return h*60+m;};
  G.time=n=>String(Math.floor(n/60)).padStart(2,'0')+':'+String(n%60).padStart(2,'0');
  G.normalizeLunchTimes=times=>{
    const [startText,endText]=Array.isArray(times)?times:[];
    const parse=value=>{
      if(typeof value!=='string')return null;
      const match=/^(\d{1,2}):(\d{2})$/.exec(value);
      if(!match)return null;
      const hour=Number(match[1]),minute=Number(match[2]);
      if(hour>24||minute>59||(hour===24&&minute!==0))return null;
      return hour*60+minute;
    };
    const start=parse(startText),originalEnd=parse(endText);
    if(start===null||originalEnd===null)return {times:[startText,endText],corrected:false,validRange:false};
    const corrected=start>=10*60&&originalEnd<=start&&originalEnd>=1&&originalEnd<=419;
    const end=corrected?originalEnd+12*60:originalEnd;
    return {times:[G.time(start),G.time(end)],corrected,validRange:end>start&&end-start<=5*60};
  };
  const dates={monday:'2026-12-07',termStart:'2026-08-31'};
  const weekdays='一二三四五六日';
  function localTodayIso(){const d=new Date();return d.getFullYear()+'-'+String(d.getMonth()+1).padStart(2,'0')+'-'+String(d.getDate()).padStart(2,'0');}
  G.localTodayIso=localTodayIso;
  G.nowMinutes=()=>{const d=new Date();return d.getHours()*60+d.getMinutes();};
  G.nowSeconds=()=>{const d=new Date();return d.getHours()*3600+d.getMinutes()*60+d.getSeconds();};
  function parseIsoUtc(iso){if(!/^\d{4}-\d{2}-\d{2}$/.test(iso||''))return null;const ms=Date.parse(iso+'T00:00:00Z');return Number.isFinite(ms)?ms:null;}
  function isoAddDays(iso,days){const ms=parseIsoUtc(iso)??Date.parse('2026-08-31T00:00:00Z');return new Date(ms+days*86400000).toISOString().slice(0,10);}
  function clampWeek(w){const n=Number(w);return Number.isFinite(n)?Math.max(1,Math.min(25,Math.trunc(n))):1;}
  G.todayWeekday=()=>{const d=new Date().getDay();return d===0?7:d;};
  G.currentTermWeek=()=>{
    const baseMs=parseIsoUtc(G.scheduleSettings().firstMonday||dates.termStart),todayMs=parseIsoUtc(localTodayIso());
    if(baseMs===null||todayMs===null||todayMs<baseMs)return 1;
    return clampWeek(1+Math.floor((todayMs-baseMs)/604800000));
  };
  G.selectedWeek=()=>clampWeek(G.state.viewWeek??G.currentTermWeek());
  G.dateForWeekDay=(week=G.selectedWeek(),day=G.state.weekDay||G.todayWeekday())=>{
    const base=G.scheduleSettings().firstMonday||dates.termStart;
    return isoAddDays(base,(clampWeek(week)-1)*7+(Math.max(1,Math.min(7,Number(day)||1))-1));
  };
  G.weekDayFromIso=iso=>{
    const baseMs=parseIsoUtc(G.scheduleSettings().firstMonday||dates.termStart),targetMs=parseIsoUtc(iso);
    if(baseMs===null||targetMs===null)return {week:G.currentTermWeek(),day:G.todayWeekday()};
    const diffDays=Math.floor((targetMs-baseMs)/86400000);
    if(diffDays<0){
      const d=new Date(targetMs).getUTCDay();
      return {week:1,day:d===0?7:d};
    }
    return {week:clampWeek(1+Math.floor(diffDays/7)),day:(diffDays%7)+1};
  };
  G.weekSpanLabel=(week=G.selectedWeek())=>G.dateForWeekDay(week,1).slice(5)+' ~ '+G.dateForWeekDay(week,7).slice(5);
  const validClock=value=>typeof value==='string'&&/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(value);
  G.normalizeSectionStart=(value,kind)=>{
    const fallback=kind==='afternoon'?'13:30':'18:30';
    if(!validClock(value))return fallback;
    let minutes=G.minutes(value);
    if(kind==='afternoon'){
      if(minutes>=60&&minutes<360)minutes+=720;
      if(minutes<720)return fallback;
    }else{
      if(minutes>=300&&minutes<600)minutes+=720;
      if(minutes<1020)return fallback;
    }
    return G.time(minutes);
  };
  G.scheduleSettings=()=>{
    const campus=G.state.campus;
    const config=campus.schedule??={template:'45',count:10,start:'08:00',duration:45,firstMonday:dates.termStart};
    if(campus.periodSchedule?.periods?.length)config.count=campus.periodSchedule.periods.length;
    const previousAfternoon=config.afternoonStart||'13:30',previousEvening=config.eveningStart||'18:30';
    config.afternoonStart=G.normalizeSectionStart(previousAfternoon,'afternoon');
    config.eveningStart=G.normalizeSectionStart(previousEvening,'evening');
    if((previousAfternoon!==config.afternoonStart||previousEvening!==config.eveningStart)&&typeof G.toast==='function')G.toast('\u5df2\u81ea\u52a8\u4fee\u6b63\u4e0b\u5348\u6216\u665a\u95f4\u9996\u8282\u65f6\u95f4');
    return config;
  };
  G.generatePeriodsFromConfig=(config={})=>{
    const count=(value,fallback,min,max)=>{
      const parsed=value===''||value==null?NaN:Number(value);
      return Math.max(min,Math.min(max,Number.isInteger(parsed)?parsed:fallback));
    };
    const duration=count(config.duration,45,1,180);
    const shortBreak=count(config.shortBreak,10,0,180);
    const longBreak=count(config.longBreak,20,0,180);
    const eveningBreak=count(config.eveningBreak,5,0,180);
    const morningCount=count(config.morningCount,4,0,6);
    const afternoonCount=count(config.afternoonCount,4,0,6);
    const eveningCount=count(config.eveningCount,4,0,5);
    const normalizedStart=(value,kind,fallback)=>{
      if(kind==='morning')return validClock(value)?value:fallback;
      return G.normalizeSectionStart(value,kind)||fallback;
    };
    const starts=[
      [morningCount,normalizedStart(config.start,'morning','08:00'),'morning'],
      [afternoonCount,normalizedStart(config.afternoonStart,'afternoon','13:30'),'afternoon'],
      [eveningCount,normalizedStart(config.eveningStart,'evening','18:30'),'evening'],
    ];
    const result=[];
    for(const [sectionCount,sectionStart,section] of starts){
      let start=G.minutes(sectionStart);
      for(let index=0;index<sectionCount;index++){
        const end=start+duration;
        if(start<0||end>=1440)throw new Error('生成的节次超出当天范围，请调整开始时间或节数');
        if(start<(result.at(-1)?.endMin??0))throw new Error('生成的上午、下午或晚间节次重叠，请调整首节时间或节数');
        result.push({number:result.length+1,startMin:start,endMin:end,section});
        if(index<sectionCount-1){
          const isMiddayLongBreak=section!=='evening'&&index===1;
          start=end+(section==='evening'?eveningBreak:(isMiddayLongBreak?longBreak:shortBreak));
        }
      }
    }
    if(!result.length)throw new Error('作息表至少需要一节');
    return result;
  };
  G.periods=(config=G.scheduleSettings(),shifted=true)=>{
    const campus=G.state.campus;
    const schedule=campus.periodSchedule||={id:'12_0800',name:'08:00 · 12 节',periods:[]};
    const isValidSchedule=periods=>Array.isArray(periods)&&periods.length>0&&periods.every((period,index)=>{
      if(!validClock(period?.startTime)||!validClock(period?.endTime))return false;
      const start=G.minutes(period.startTime),end=G.minutes(period.endTime),previousEnd=index?G.minutes(periods[index-1].endTime):-1;
      return start>=0&&start<end&&end<1440&&start>=previousEnd;
    });
    if(!isValidSchedule(schedule.periods)){
      const legacyCount=Number(config.count);
      const legacyCounts=Number.isInteger(legacyCount)&&legacyCount>=1&&legacyCount<=13
        ?{morningCount:Math.min(4,legacyCount),afternoonCount:Math.min(4,Math.max(0,legacyCount-4)),eveningCount:Math.max(0,legacyCount-8)}
        :{};
      let generated;
      try{
        generated=G.generatePeriodsFromConfig({...legacyCounts,...config});
      }catch{
        generated=G.generatePeriodsFromConfig(legacyCounts);
      }
      schedule.periods=generated.map(period=>({startTime:G.time(period.startMin),endTime:G.time(period.endMin)}));
      for(const section of ['morning','afternoon','evening']){
        schedule[section+'Count']=generated.filter(period=>period.section===section).length;
      }
      schedule.winterOffsetMin=Math.max(0,Math.min(90,Math.round(Number(schedule.winterOffsetMin??config.winterOffsetMin)||0)));
      config.count=generated.length;
    }
    const source=schedule.periods;
    const configuredMorning=Number(schedule.morningCount??config.morningCount);
    const morningCount=Number.isInteger(configuredMorning)&&configuredMorning>=0?configuredMorning:source.length;
    const requestedWinterOffset=Number(schedule.winterOffsetMin??config.winterOffsetMin??0)||0;
    const winterOffset=Math.max(0,Math.min(90,requestedWinterOffset));
    const seasonalOffset=G.state.season==='winter'?winterOffset:0;
    const globalShift=shifted?(Number(G.state.periodShift)||0):0;
    let previousEnd=-1;
    return source.map((period,index)=>{
      const originalStart=G.minutes(period.startTime);
      const originalEnd=G.minutes(period.endTime);
      const appliesWinterOffset=seasonalOffset>0&&(index>=morningCount||originalStart>=720);
      const startWithoutGlobal=appliesWinterOffset?Math.max(originalStart-seasonalOffset,previousEnd):originalStart;
      const endWithoutGlobal=appliesWinterOffset?startWithoutGlobal+(originalEnd-originalStart):originalEnd;
      const current={number:index+1,startMin:startWithoutGlobal+globalShift,endMin:endWithoutGlobal+globalShift};
      previousEnd=endWithoutGlobal;
      return current;
    });
  };
  G.termWeek=(week=G.selectedWeek())=>{
    const w=clampWeek(week),cur=G.currentTermWeek();
    return '第 '+w+' 教学周'+(w===cur?' · 本周':'');
  };
  function seedCourses(campus){
    if(campus.id==='custom_blank')return [];
    if(campus.id!=='jlu_south'){
      const building=campus.nodes.find(n=>n.kind==='teaching'||n.kind==='academic'||n.name.includes('教'));
      return building?[{id:'sample1',day:1,name:'线性代数',room:building.name+' 201',nodeId:building.id,first:1,last:2},
        {id:'sample2',day:1,name:'程序设计基础',room:building.name+' 302',nodeId:building.id,first:5,last:6}]:[];
    }
    const mondaySlots=[[1,2],[5,6],[9,10]];
    const monday=D.TODAY_COURSES.map((c,i)=>({id:c.id,day:1,name:c.name,room:c.room,nodeId:c.nodeId,first:mondaySlots[i][0],last:mondaySlots[i][1]}));
    const rest=[];
    for(let day=2;day<=7;day++){
      D.WEEK_COURSES.filter(c=>c.day===day).forEach((c,i)=>{
        const [first,last]=c.slot.match(/\d+/g).map(Number);
        const nodeId=c.room.includes('逸夫')?'yifu':c.room.includes('李四光')?'lisiguang':'';
        rest.push({id:'w'+day+i,day,name:c.name,room:c.room,nodeId,first,last});
      });
    }
    return [...monday,...rest].map(c=>({...c,nodeId:campus.nodes.some(n=>n.id===c.nodeId)?c.nodeId:''}));
  }
  G.dayRouteDate=(target='selected')=>{
    const todayIso=G.localTodayIso();
    let week=G.currentTermWeek(),day=G.todayWeekday(),isoDate=todayIso;
    if(target==='tomorrow'){
      isoDate=isoAddDays(todayIso,1);
      ({week,day}=G.weekDayFromIso(isoDate));
    }else if(target==='selected'){
      week=G.selectedWeek();
      day=G.state.weekDay||day;
      isoDate=G.dateForWeekDay(week,day);
    }
    return {week,day,isoDate,todayIso,label:'周'+weekdays[day-1]};
  };
  G.mapScheduleDate=()=>G.dayRouteDate(G.state.mapRouteView==='day'?G.state.dayRouteTarget:'selected');

  G.courseRows=()=>G.state.campus.manualCourses??=seedCourses(G.state.campus);
  G.courses=(day=G.state.weekDay||G.todayWeekday(),week=G.selectedWeek(),isoDate=G.dateForWeekDay(week,day))=>{
    const periods=G.periods(),seen=new Set(),out=[];
    const sorted=G.courseRows()
      .filter(c=>c.day===day&&(!c.validFrom||isoDate>=c.validFrom)&&(!c.validTo||isoDate<=c.validTo))
      .flatMap(c=>{
        let start=c.start,end=c.end;
        if(c.first){
          const first=periods[c.first-1],last=periods[(c.last||c.first)-1];
          if(first&&last){
            start=G.time(first.startMin);end=G.time(last.endMin);
          }else if(!start||!end){
            return [];
          }
        }
        if(!start||!end)return [];
        const ov=G.state.overrides[isoDate+'|'+c.id]||G.state.overrides[c.id];
        return [{...c,...ov,start,end,isoDate}];
      }).sort((a,b)=>a.start.localeCompare(b.start)||a.end.localeCompare(b.end));
    for(const item of sorted){
      const sig=[item.start,item.end,item.name,item.room,item.teacher||''].join('|');
      if(seen.has(sig))continue;
      seen.add(sig);
      out.push(item);
    }
    return out;
  };
  G.weekCourseCount=(week=G.selectedWeek())=>{
    let count=0;
    for(let d=1;d<=7;d++)count+=G.courses(d,week).length;
    return count;
  };
  G.weeksWithCourses=()=>{
    const out=[];
    for(let w=1;w<=24;w++){
      const count=G.weekCourseCount(w);
      if(count>0)out.push({week:w,count});
    }
    return out;
  };
  G.firstDayWithCourse=(week=G.selectedWeek())=>{
    for(let d=1;d<=7;d++){
      if(G.courses(d,week).length>0)return d;
    }
    return G.state.weekDay||G.todayWeekday();
  };
  const onlinePlaceRe=/线上|网课|在线|腾讯会议|钉钉|\bonline\b/i;
  const campusPrefixRe=/^(?:前卫南区|前卫北区|前卫|南岭|朝阳|和平|新民|南湖|中心校区|中心|主校区|新校区|东校区|西校区|南校区|北校区)\s*[-—–/:：·]\s*/;
  const normKey=s=>String(s||'').normalize('NFKC').trim().toLowerCase().replace(/[\s\-–—_·()（）]+/g,'');
  G.normPlaceKey=normKey;
  G.coursePlaceBuilding=c=>{
    if(!c||c.delivery==='online')return '';
    const raw=String(c.place||c.room||'').trim();
    if(!raw||onlinePlaceRe.test(raw)||raw==='线上课堂'||raw==='线上课程'||raw==='校园教室')return '';
    if(c.place&&String(c.place).trim())return String(c.place).trim().replace(campusPrefixRe,'').trim();
    const cleaned=raw.replace(campusPrefixRe,'').trim();
    const dash=cleaned.split(/\s*[-—–]\s*/).filter(Boolean);
    if(dash.length>=2)return dash[0];
    return cleaned.split(/\s+/)[0]||cleaned;
  };
  G.matchCampusNode=(placeName,campus=G.state.campus)=>{
    const raw=String(placeName||'').trim();
    if(!raw||onlinePlaceRe.test(raw))return null;
    const key=normKey(raw),rawIsLab=/实验楼|实验室/.test(raw);
    const hits=[];
    for(const n of (campus?.nodes||[])){
      const variants=new Set([n.name,...(n.aliases||[])]);
      if(n.name&&n.name.endsWith('教学楼')&&n.name.length>3)variants.add(n.name.slice(0,-3)+'楼');
      for(const v of variants){
        const vt=String(v||'').trim(),vk=normKey(vt);
        if(!vk)continue;
        if(key!==vk&&!key.includes(vk))continue;
        if(rawIsLab&&!/实验/.test(n.name)&&!/实验/.test(vt)&&!vt.endsWith('楼'))continue;
        hits.push({node:n,len:vk.length});
      }
    }
    hits.sort((a,b)=>b.len-a.len);
    return hits[0]?.node||null;
  };
  G.rebindCourseNodes=(campus=G.state.campus)=>{
    const nodes=campus?.nodes||[],idSet=new Set(nodes.map(n=>n.id));
    let bound=0;
    for(const c of G.courseRows()){
      if(c.delivery==='online')continue;
      if(c.nodeId&&idSet.has(c.nodeId))continue;
      const b=G.coursePlaceBuilding(c);
      const matched=G.matchCampusNode(b||c.room,campus);
      if(matched){c.nodeId=matched.id;bound++;}
    }
    return bound;
  };
  G.unmappedScheduleBuildings=(scope='all')=>{
    const campus=G.state.campus,idSet=new Set((campus?.nodes||[]).map(n=>n.id));
    let list=[];
    if(scope==='today'){
      const {day,week,isoDate}=G.mapScheduleDate();
      list=G.courses(day,week,isoDate);
    }else if(scope==='week'){
      const w=G.selectedWeek();
      for(let d=1;d<=7;d++)list.push(...G.courses(d,w));
    }else{
      list=G.courseRows();
    }
    const map=new Map();
    for(const c of list){
      if(!c||c.cancelled||c.delivery==='online')continue;
      if(c.nodeId&&idSet.has(c.nodeId))continue;
      const name=G.coursePlaceBuilding(c);
      if(!name)continue;
      const matched=G.matchCampusNode(name,campus);
      if(matched)continue;
      const entry=map.get(name)||{name,count:0,courses:new Set(),days:new Set()};
      entry.count++;
      if(c.name)entry.courses.add(c.name);
      if(c.day)entry.days.add(c.day);
      map.set(name,entry);
    }
    return [...map.values()]
      .map(e=>({name:e.name,count:e.count,courses:[...e.courses].slice(0,3),days:[...e.days].sort((a,b)=>a-b)}))
      .sort((a,b)=>b.count-a.count||a.name.localeCompare(b.name,'zh-CN'));
  };
  const buildingNounRe=/(?:教学楼|实验楼|综合楼|办公楼|科技楼|机电楼|逸夫楼|李四光|经信|鼎新|敬信|图书馆|体育馆|游泳馆|博物馆|科技馆|文化馆|档案馆|报告馆|食堂|餐厅|美食城|宿舍|公寓|校医院|医院|浴池|超市|商店|驿站|快递|菜鸟|正门|南门|北门|东门|西门|校门|操场|运动场|体育场|广场|礼堂|剧院|中心|学院|研究院|北苑|南苑|东苑|西苑|大学城|[一二三四五六七八九十\d]教$|[楼馆院园场舍门站店])$/;
  const roomHintRe=/(?:实验室|机房|语音室|微机室|画室|琴房|实训室|多媒体|自习室|考场|阶梯\s*\d*|教室|报告厅|会议室|工作室|\d{2,4}\s*(?:室|号)$|^(?:[A-Za-z]|第?[一二三四五六七八九十\d]+教(?:学楼)?)?[\s-]*\d{3,4}[A-Za-z]?$)/i;
  G.isLikelyRoomName=name=>{
    const clean=String(name||'').normalize('NFKC').trim();
    if(!clean)return false;
    if(buildingNounRe.test(clean))return false;
    return roomHintRe.test(clean);
  };
  G.scheduleFocusNodeIds=(scope='all',opts={})=>{
    if(scope!=='today'&&scope!=='week')return null;
    const campus=G.state.campus,idSet=new Set((campus?.nodes||[]).map(n=>n.id)),ids=new Set();
    const date=scope==='today'?G.mapScheduleDate():null;
    const todayIso=opts.activeOnly?G.localTodayIso():null;
    const nowMin=todayIso?G.nowMinutes():-1;
    let list=[];
    if(date){
      list=G.courses(date.day,date.week,date.isoDate);
    }else{
      const w=G.selectedWeek();
      for(let d=1;d<=7;d++)list.push(...G.courses(d,w));
    }
    for(const c of list){
      if(!c||c.cancelled||G.isOnlineCourse(c))continue;
      if(c.isoDate===todayIso&&G.minutes(c.end)<=nowMin)continue;
      if(c.nodeId&&idSet.has(c.nodeId)){ids.add(c.nodeId);continue;}
      const m=G.matchCampusNode(G.coursePlaceBuilding(c)||c.room,campus);
      if(m)ids.add(m.id);
    }
    if(date){
      for(const block of G.dayRouteBlocks(date)){
        if(date.isoDate===todayIso&&(block.status==='done'||block.endMin<=nowMin))continue;
        ids.add(block.nodeId);
      }
    }
    return ids;
  };
  G.activeCourse=(nowMin=G.nowMinutes())=>G.courses(G.todayWeekday(),G.currentTermWeek()).find(c=>!c.cancelled&&G.minutes(c.start)<=nowMin&&nowMin<G.minutes(c.end))||null;
  G.todayOfflineCourses=()=>G.courses(G.todayWeekday(),G.currentTermWeek())
    .filter(course=>!course.cancelled&&!G.isOnlineCourse(course))
    .map(course=>({...course,startMin:G.minutes(course.start),endMin:G.minutes(course.end)}))
    .filter(course=>Number.isFinite(course.startMin)&&course.startMin>=0&&course.startMin<course.endMin&&course.endMin<=1440);
  G.lastFinishedCourseToday=(nowMin=G.nowMinutes())=>{
    const done=G.courses(G.todayWeekday(),G.currentTermWeek()).filter(c=>!c.cancelled&&G.minutes(c.end)<=nowMin);
    return done.length?done.at(-1):null;
  };
  G.nextCourseToday=(nowMin=G.nowMinutes())=>G.courses(G.todayWeekday(),G.currentTermWeek()).find(c=>!c.cancelled&&G.minutes(c.start)>nowMin)||null;
  G.nextUpcomingCourse=(nowMin=G.nowMinutes())=>{
    const todayNext=G.nextCourseToday(nowMin);
    if(todayNext)return {...todayNext,dayOffset:0,dayLabel:'今日'};
    const baseWeek=G.currentTermWeek(),baseDay=G.todayWeekday();
    for(let offset=1;offset<=7;offset++){
      const totalDay=(baseDay-1)+offset;
      const w=clampWeek(baseWeek+Math.floor(totalDay/7));
      const d=(totalDay%7)+1;
      const first=G.courses(d,w).find(c=>!c.cancelled);
      if(first)return {...first,dayOffset:offset,dayLabel:offset===1?'明日':'周'+weekdays[d-1]};
    }
    return null;
  };
  G.nextCourse=(nowMin=G.nowMinutes())=>G.nextUpcomingCourse(nowMin);
  G.todayPlacedTasks=()=>{
    const curWeek=G.currentTermWeek(),todayDay=G.todayWeekday(),todayIso=G.dateForWeekDay(curWeek,todayDay),s=G.state;
    const visible=G.visibleEvents?G.visibleEvents():(s.events||[]);
    const out=[];
    for(const p of (s.placed||[])){
      const sameDay=p.date?p.date===todayIso:(p.day===todayDay&&(!p.week||p.week===curWeek));
      if(!sameDay)continue;
      const ev=visible.find(e=>e.id===p.eventId);
      if(!ev||ev.completed||G.isRecurringEventCompletedOn(ev,todayIso))continue;
      const node=G.node?.(ev.nodeId);
      const startMin=Number(p.start),dur=Number(p.duration)||ev.duration||30;
      if(!Number.isFinite(startMin))continue;
      out.push({
        kind:'task',id:ev.id,title:ev.title,startMin,endMin:startMin+dur,start:G.time(startMin),end:G.time(startMin+dur),
        duration:dur,room:node?.name||ev.placeName||'校园内',nodeId:ev.nodeId||'',type:ev.type,typeLabel:ev.typeLabel||G.types?.[ev.type]||'待办',
        dayOffset:0,dayLabel:'今日',event:ev
      });
    }
    return out.sort((a,b)=>a.startMin-b.startMin);
  };
  G.activeAgendaItem=(nowMin=G.nowMinutes())=>{
    const ac=G.activeCourse(nowMin);
    if(ac)return {kind:'course',id:ac.id,title:ac.name,startMin:G.minutes(ac.start),endMin:G.minutes(ac.end),start:ac.start,end:ac.end,room:ac.room,nodeId:ac.nodeId,teacher:ac.teacher||'',dayOffset:0,dayLabel:'今日',course:ac};
    const at=G.todayPlacedTasks().find(t=>t.startMin<=nowMin&&nowMin<t.endMin);
    return at||null;
  };
  G.nextAgendaItem=(afterMin=G.nowMinutes())=>{
    const curWeek=G.currentTermWeek(),todayDay=G.todayWeekday(),todayIso=G.localTodayIso(),s=G.state;
    const visible=G.visibleEvents?G.visibleEvents():(s.events||[]);
    const upcoming=[];
    for(const c of G.courses(todayDay,curWeek)){
      if(c.cancelled)continue;
      const startMin=G.minutes(c.start),endMin=G.minutes(c.end);
      if(startMin>afterMin){
        upcoming.push({kind:'course',id:c.id,title:c.name,startMin,endMin,start:c.start,end:c.end,room:c.room,nodeId:c.nodeId,teacher:c.teacher||'',dayOffset:0,dayLabel:'今日',course:c});
      }
    }
    const placedIds=new Set();
    for(const t of G.todayPlacedTasks()){
      placedIds.add(t.id);
      if(t.startMin>afterMin)upcoming.push(t);
    }
    for(const ev of visible){
      if(ev.completed||G.isRecurringEventCompletedOn(ev,todayIso)||placedIds.has(ev.id))continue;
      if(Number.isFinite(ev.fixedStartMin)&&ev.fixedStartMin>afterMin){
        const node=G.node?.(ev.nodeId);
        const endMin=Number.isFinite(ev.fixedEndMin)&&ev.fixedEndMin>ev.fixedStartMin?ev.fixedEndMin:(ev.fixedStartMin+(ev.duration||30));
        upcoming.push({kind:'task',id:ev.id,title:ev.title,startMin:ev.fixedStartMin,endMin,start:G.time(ev.fixedStartMin),end:G.time(endMin),duration:endMin-ev.fixedStartMin,room:node?.name||ev.placeName||'校园内',nodeId:ev.nodeId||'',type:ev.type,typeLabel:ev.typeLabel||G.types?.[ev.type]||'固定预约',dayOffset:0,dayLabel:'今日',event:ev});
      }
    }
    if(upcoming.length){
      upcoming.sort((a,b)=>a.startMin-b.startMin);
      return upcoming[0];
    }
    const prioRank={HIGH:0,MID:1,LOW:2};
    const pending=visible.filter(e=>!e.completed&&!G.isRecurringEventCompletedOn(e,todayIso)).sort((a,b)=>(prioRank[a.priority]??1)-(prioRank[b.priority]??1));
    if(pending.length){
      const ev=pending[0],node=G.node?.(ev.nodeId);
      return {kind:'todo',id:ev.id,title:ev.title,duration:ev.duration||30,room:node?.name||ev.placeName||'校园内',nodeId:ev.nodeId||'',type:ev.type,typeLabel:ev.typeLabel||G.types?.[ev.type]||'待办',ddl:ev.ddl||'',dayOffset:0,dayLabel:'待办',event:ev};
    }
    const nextFuture=G.nextUpcomingCourse(afterMin);
    if(nextFuture){
      return {kind:'course',id:nextFuture.id,title:nextFuture.name,startMin:G.minutes(nextFuture.start),endMin:G.minutes(nextFuture.end),start:nextFuture.start,end:nextFuture.end,room:nextFuture.room,nodeId:nextFuture.nodeId,teacher:nextFuture.teacher||'',dayOffset:nextFuture.dayOffset,dayLabel:nextFuture.dayLabel,course:nextFuture};
    }
    return null;
  };
  function lunchBlocks(times){
    const normalized=G.normalizeLunchTimes(times);
    if(!normalized.validRange)return [];
    return [[G.minutes(normalized.times[0]),G.minutes(normalized.times[1])]];
  }
  function quietBlocks(times){
    const [start,end]=Array.isArray(times)?times:[];
    const validTime=/^(?:[01]?\d|2[0-3]):[0-5]\d$/;
    if(!validTime.test(start)||!validTime.test(end))return [];
    const a=G.minutes(start),b=G.minutes(end);
    if(a===b)return [];
    return a<b?[[a,b]]:[[a,1440],[0,b]];
  }
  G.gaps=(day=G.state.weekDay||G.todayWeekday(),week=G.selectedWeek(),isoDate=G.dateForWeekDay(week,day))=>{
    const s=G.state,courses=G.courses(day,week,isoDate);
    const end=1440;
    const busy=[...lunchBlocks(s.lunch),...quietBlocks(s.quiet||['23:00','06:30']),
      ...courses.filter(c=>!c.cancelled).map(c=>[G.minutes(c.start),G.minutes(c.end)])]
      .filter(([a,b])=>a>=0&&a<b&&b<=end)
      .sort((a,b)=>a[0]-b[0]);
    let cursor=0;
    const gaps=[];
    function add(until){
      if(until<=cursor)return;
      const id='gap-'+isoDate+'-'+cursor+'-'+until;
      gaps.push({id,day,week:clampWeek(week),date:isoDate,label:'可用空窗',startMin:cursor,endMin:until,mins:until-cursor});
    }
    for(const [a,b] of busy){
      if(a>=end)break;
      add(a);cursor=Math.max(cursor,b);
    }
    add(end);
    return gaps;
  };
  function blockMatchesGap(p,g){
    const sameDate=p.date?p.date===g.date:(p.day===g.day&&(!p.week||p.week===g.week));
    if(!sameDate)return false;
    return p.gapId===g.id||p.start>=g.startMin&&p.start<g.endMin;
  }
  const validBlock=block=>block.status!=='bumped'&&block.duration>0;
  G.spaces=(g,excludedBlock,opts)=>{
    const blocks=(G.state.placed||[]).filter(p=>p!==excludedBlock&&validBlock(p)&&blockDate(p)===g.date
      &&(!opts?.excludeDone||p.status!=='done')
      &&(!p.campusId||p.campusId===G.state.campus?.id)&&p.start<g.endMin&&g.startMin<p.start+p.duration)
      .sort((a,b)=>a.start-b.start);
    let start=g.startMin;const out=[];
    for(const p of blocks){if(p.start>start)out.push([start,Math.min(p.start,g.endMin)]);start=Math.max(start,p.start+p.duration);}
    if(g.endMin>start)out.push([start,g.endMin]);return out.filter(([a,b])=>b>a);
  };
  G.free=g=>G.spaces(g).reduce((sum,[a,b])=>sum+b-a,0);
  G.currentGap=(nowMin=G.nowMinutes())=>{
    const next=G.nextCourseToday(nowMin),deadline=next?G.minutes(next.start):Infinity;
    const day=G.todayWeekday(),week=G.currentTermWeek(),today=G.localTodayIso();
    const [quietStart,quietEnd]=(G.state.quiet||['23:00','06:30']).map(G.minutes);
    const spaces=(d,w,date)=>G.gaps(d,w,date).flatMap(g=>G.spaces(g,null,{excludeDone:true})
      .map(([startMin,endMin])=>({...g,startMin,endMin})));
    const todaySpaces=spaces(day,week,today);
    if(quietStart<quietEnd&&nowMin>=quietEnd&&todaySpaces.at(-1)?.endMin===1440){
      const tomorrow=isoAddDays(today,1);
      const first=spaces(day%7+1,week+(day===7?1:0),tomorrow)[0];
      if(first?.startMin===0)todaySpaces.at(-1).endMin+=Math.min(quietStart,first.endMin);
    }
    const available=todaySpaces.map(g=>{
      const startMin=Math.max(g.startMin,nowMin),endMin=Math.min(g.endMin,deadline);
      return {...g,startMin,endMin,mins:endMin-startMin};
    }).filter(g=>g.mins>0);
    if(!available.length)return null;
    const liveNow=available.find(g=>g.startMin<=nowMin&&g.endMin>nowMin);
    if(liveNow)return liveNow;
    const eligible=available.filter(g=>g.mins>=G.state.threshold);
    return (eligible[0]||available[0])||null;
  };
  G.currentLiveGap=(nowMin=G.nowMinutes())=>{
    const gap=G.currentGap(nowMin);
    return gap&&gap.startMin<=nowMin&&gap.endMin>nowMin?gap:null;
  };
  G.isOnlineCourse=course=>Boolean(course&&(course.delivery==='online'||/线上|网课|在线|腾讯会议/.test(course.room||'')));
  G.standbyContext=(nowMin=G.nowMinutes())=>{
    const s=G.state,nextClass=G.nextCourseToday(nowMin),quiet=s.quiet||['23:00','06:30'];
    const course=G.activeCourse(nowMin);
    if(course)return {kind:'in_class',course,untilMin:G.minutes(course.end),remainMin:G.minutes(course.end)-nowMin,nextClass};
    const quietRanges=quietBlocks(quiet);
    const quietStart=quietRanges[0]?.[0];
    if(quietRanges.some(([a,b])=>a<=nowMin&&nowMin<b)){
      const quietEnd=G.minutes(quiet[1]);
      return {kind:'quiet',untilMin:quietEnd,remainMin:(quietEnd-nowMin+1440)%1440,nextClass};
    }
    const [lunchStart,lunchEnd]=lunchBlocks(s.lunch)[0]||[];
    if(lunchStart<=nowMin&&nowMin<lunchEnd){
      return {kind:'lunch',untilMin:lunchEnd,remainMin:lunchEnd-nowMin,nextClass};
    }
    const gap=G.currentLiveGap(nowMin),remainMin=gap?.mins||0;
    if(gap&&gap.endMin===lunchStart&&nextClass&&G.minutes(nextClass.start)>=lunchEnd){
      return {kind:'pre_lunch',remainMin,nextClass};
    }
    if(!nextClass)return {kind:'no_more_class_today',remainMin,nextClass,untilMin:gap?.endMin??quietStart};
    if(G.isOnlineCourse(nextClass))return {kind:'online_class',remainMin,nextClass};
    return {kind:gap?.endMin===G.minutes(nextClass.start)?'before_class':null,remainMin,nextClass};
  };
  const recurring=event=>event.type==='cycle'||event.type==='habit';
  G.isRecurringEventCompletedOn=(event,date)=>recurring(event)&&event.lastCompletedDate===date;
  const blockDate=block=>block.date||G.dateForWeekDay(block.week||G.currentTermWeek(),block.day||G.todayWeekday());
  function eventForBlock(block){
    return (G.state.events||[]).find(event=>event.id===block.eventId)
      ||(G.state.todayHabits||[]).find(habit=>habit.id===block.eventId)
      ||(block.kind==='habit'||block.title?{id:block.eventId,title:block.title||'习惯日程',type:block.kind||'habit',
        duration:block.duration,units:Math.max(1,Math.ceil((block.duration||15)/20)),nodeId:''}:null);
  }
  const countsFor=(block,event,date)=>block.eventId===event.id&&validBlock(block)&&(!recurring(event)||blockDate(block)===date);
  G.remaining=(id,targetDate=G.dateForWeekDay())=>{
    const event=(G.state.events||[]).find(item=>item.id===id);
    if(!event)return 0;
    const used=(G.state.placed||[]).filter(block=>countsFor(block,event,targetDate)).reduce((sum,block)=>sum+block.duration,0);
    return Math.max(0,event.duration-used);
  };
  G.place=(id,g,start,limit=Infinity,source='manual')=>{
    const event=(G.state.events||[]).find(e=>e.id===id),space=G.spaces(g).find(([a,b])=>a<=start&&b>start);
    if(!event||!space)return 0;
    const duration=Math.min(limit,space[1]-start,G.remaining(id,g.date));
    if(duration<=0)return 0;
    G.state.placed.push({id:G.newId('blk'),eventId:id,gapId:g.id,start,duration,day:g.day,week:g.week,date:g.date,campusId:G.state.campus?.id,status:'placed',source});
    G.sound('confirm');
    return duration;
  };
  G.reconcile=()=>{
    const s=G.state;
    s.emergency=false;
    const events=Array.isArray(s.events)?s.events:(s.events=[]);
    const old=Array.isArray(s.placed)?s.placed:[];
    s.placed=[];
    const curWeek=G.currentTermWeek();
    for(const p of old){
      if((!events.some(e=>e.id===p.eventId)&&p.kind!=='habit'&&!p.title)||p.duration<=0)continue;
      const inferred=p.date?G.weekDayFromIso(p.date):{week:p.week||curWeek,day:p.day||G.todayWeekday()};
      const pw=inferred.week,pd=inferred.day,pdate=p.date||G.dateForWeekDay(pw,pd);
      const dayGaps=G.gaps(pd,pw,pdate);
      const exact=dayGaps.find(g=>G.spaces(g).some(([a,b])=>a<=p.start&&b>=p.start+p.duration));
      const fallback=exact||dayGaps.find(g=>g.id===p.gapId)||dayGaps.find(g=>p.start>=g.startMin&&p.start<g.endMin);
      s.placed.push({...p,week:pw,day:pd,date:pdate,gapId:fallback?fallback.id:p.gapId,source:p.source||'manual',needsReview:!exact});
    }
    G.reconcileReturnHome?.();
  };
  const labels={ddl:'硬DDL',errand:'顺路碎片',fixed:'固定预约',habit:'习惯打卡',cycle:'周期任务'};
  G.types=labels;
  function courseMeta(c){
    const parts=[];
    if(c.first)parts.push('第 '+c.first+(c.last&&c.last!==c.first?'–'+c.last:'')+' 节');
    parts.push(c.cancelled?'仅当日停课':c.room);
    if(!c.cancelled&&c.teacher)parts.push(c.teacher);
    if(c.weeksText)parts.push(c.weeksText);
    return parts.filter(Boolean).join(' · ');
  }
  function course(c,day,week){
    return G.btn('course','<time>'+c.start+'<small>'+c.end+'</small></time><span><b>'+G.esc(c.name)+'</b><small>'+G.esc(courseMeta(c))+'</small></span>'+G.icon('chev',13),week+'|'+day+'|'+c.id,'course '+(c.cancelled?'cancelled':''));
  }
  function slot(g,a,b){
    const len=b-a,ok=len>=G.state.threshold,value=[g.week,g.day,g.id,a].join('|');
    return '<button class="gap" data-slot="'+value+'" data-action="gap" data-value="'+value+'" '+(ok?'':'disabled')+'><i class="gap-cal gap-cal-top" aria-hidden="true"></i><i class="gap-cal gap-cal-bottom" aria-hidden="true"></i><span><b>+'+len+'</b> 分 <small>'+G.time(a)+' — '+G.time(b)+'</small></span><span class="slot-hint">'+(ok?'可用空窗　＋':'余量')+'</span></button>';
  }
  function placedRow(block,event,index,date){
    const parts=(G.state.placed||[]).filter(item=>countsFor(item,event,date));
    const used=parts.reduce((sum,item)=>sum+item.duration,0);
    const partIndex=parts.indexOf(block)+1,partTotal=parts.length+(used<event.duration?1:0);
    const split=partIndex>0&&partTotal>1?' ('+partIndex+'/'+partTotal+')':'';
    const source=block.source==='auto'?'<em class="placed-src">AI</em>':'';
    const value=block.id||index,done=block.status==='done',bumped=block.status==='bumped';
    const content='<span>'+G.time(block.start)+'–'+G.time(block.start+block.duration)+' │ '+G.esc(event.title)+split+source+'</span>'+
      '<small>'+block.duration+' 分'+(bumped?' · 已挪出':'')+'</small>';
    return '<div data-placement="'+G.esc(block.eventId)+'" data-key="'+G.esc(block.id||block.eventId+'|'+block.start+'|'+date)+'" class="placed event-'+event.type+'">'+
      (done||bumped?'<div class="placed-time-label">'+content+'</div>':G.btn('block-edit',content,value,'placed-edit'))+
      (done?'<b class="done-tag">DONE</b>':bumped?'':G.btn(event.type==='errand'?'focus-route':'focus-start','▶',event.id,'placed-start'))+
      G.btn('unplace','×',value,'remove')+'</div>';
  }
  function timeline(day=G.state.weekDay||G.todayWeekday(),week=G.selectedWeek()){
    const s=G.state,items=G.courses(day,week).map(c=>[G.minutes(c.start),course(c,day,week)]);
    const renderedIdx=new Set();
    for(const g of G.gaps(day,week)){
      for(const [a,b] of G.spaces(g))items.push([a,slot(g,a,b)]);
      for(const p of (s.placed||[]).filter(p=>blockMatchesGap(p,g))){
        const idx=s.placed.indexOf(p);
        if(renderedIdx.has(idx))continue;
        renderedIdx.add(idx);
        const e=eventForBlock(p);
        if(!e)continue;
        items.push([p.start,placedRow(p,e,idx,g.date)]);
      }
    }
    const curIso=G.dateForWeekDay(week,day);
    for(let idx=0;idx<(s.placed||[]).length;idx++){
      if(renderedIdx.has(idx))continue;
      const p=s.placed[idx];
      if(p.date!==curIso)continue;
      const e=eventForBlock(p);
      if(!e)continue;
      items.push([p.start,placedRow(p,e,idx,curIso)]);
    }
    return items.sort((a,b)=>a[0]-b[0]).map(v=>v[1]).join('');
  }
  function trayWindow(date,value){
    const {week,day}=G.weekDayFromIso(date);
    const gaps=G.gaps(day,week,date);
    const selected=G.state.routeWindow;
    const selectedGap=selected?.date===date && gaps.find(item=>item.id===selected.id);
    if(!value && selectedGap){
      const space=G.spaces(selectedGap).find(([start,end])=>start<=selected.start&&selected.end<=end);
      if(space)return {gap:selectedGap,space:[selected.start,selected.end],estimated:false};
    }
    if(value){
      const [targetWeek,targetDay,gapId,start]=String(value).split('|');
      if(+targetWeek!==week||+targetDay!==day)return null;
      const gap=gaps.find(item=>item.id===gapId);
      const space=gap&&G.spaces(gap).find(([a])=>a===+start);
      return space&&{gap,space,estimated:false};
    }
    const now=G.nowMinutes();
    for(const gap of gaps){
      const space=G.spaces(gap).find(([a,b])=>b-Math.max(a,now)>=G.state.threshold);
      if(space)return {gap,space,estimated:true};
    }
    return null;
  }
  function detourText(event,window){
    if(!window)return '暂无可用空窗';
    if(!G.node?.(event.nodeId))return '事件楼未映射';
    const {gap,space,estimated}=window;
    const entries=G.dayItinerary?.(gap.date)?.entries||[];
    const courses=G.courses(gap.day,gap.week,gap.date).filter(course=>!course.cancelled&&!G.isOnlineCourse(course));
    const before=entries.filter(entry=>entry.endMin<=space[0]).at(-1)||courses.filter(course=>G.minutes(course.end)<=space[0]).at(-1);
    const after=entries.find(entry=>entry.startMin>=space[1])||courses.find(course=>G.minutes(course.start)>=space[1]);
    const a=before?.nodeId,b=after?.nodeId,via=event.nodeId,prefix=estimated?'预计 · ':'';
    if((before&&!G.node(a))||(after&&!G.node(b)))return prefix+'端点未映射';
    if(!a||!b)return prefix+(a||b?'仅单端，无法计算绕行':'没有路线端点');
    const walk=G.state.modes?.find(mode=>mode.id==='walk')||{id:'walk',speedKmh:4.8,stairs:true};
    const est=(u,v)=>(G.directLegEstimate?G.directLegEstimate(u,v,walk):G.shortest(u,v,walk)).duration;
    const direct=est(a,b);
    const viaMin=est(a,via)+est(via,b);
    if(!Number.isFinite(direct)||!Number.isFinite(viaMin))return prefix+'步行不可达';
    const detour=Math.max(0,Math.round((viaMin-direct)*10)/10);
    return prefix+(detour?'绕路 '+detour+' 分':'顺路 · 0 分');
  }
  function updateTrayDetours(value){
    const date=G.localTodayIso(),window=trayWindow(date,value);
    for(const element of document.querySelectorAll('[data-detour-event]')){
      const event=G.state.events.find(item=>item.id===element.dataset.detourEvent);
      if(event)element.textContent=detourText(event,window);
    }
  }
  function tray(date){
    const s=G.state,events=placeableEvents(date);
    const window=trayWindow(date);
    return '<section class="tray"><div class="line"><b>待排积木</b><small>点击选择 / 拖入空窗</small></div><div class="tray-items">'+events.map(e=>{
      const rem=G.remaining(e.id,date);return '<button class="block event-'+e.type+(s.selected===e.id?' chosen':'')+'" style="--units:'+e.units+'" data-block="'+G.esc(e.id)+'" data-action="block" data-value="'+G.esc(e.id)+'"><span class="block-face"><small>'+G.esc(e.typeLabel)+' │ '+rem+'m</small><b>'+G.esc(e.title)+(rem<e.duration?' (2/2)':'')+'</b><small data-detour-event="'+G.esc(e.id)+'">'+G.esc(detourText(e,window))+'</small></span></button>';
    }).join('')+(events.length?'':'<p>本轮积木均已排入课表。</p>')+'</div></section>';
  }
  function weekTable(day,week){
    const list=G.courses(day,week),periods=G.periods(),shown=new Set();
    const rows=periods.map(p=>{
      const active=list.filter(c=>c.first&&c.last?(p.number>=c.first&&p.number<=c.last):(G.minutes(c.start)<p.endMin&&G.minutes(c.end)>p.startMin));
      const content=active.map(c=>{
        shown.add(c.id);
        const detail=[c.start+'–'+c.end,c.cancelled?'仅当日停课':c.room,!c.cancelled&&c.teacher?c.teacher:'',c.weeksText||''].filter(Boolean).join(' · ');
        const text='<b>'+G.esc(c.name)+'</b><small>'+G.esc(detail)+'</small>';
        return G.btn('course',text,week+'|'+day+'|'+c.id,'week-lesson'+(c.cancelled?' cancelled':''));
      }).join('');
      return '<div class="period-row" data-key="period-'+p.number+'"><div><strong>第 '+p.number+' 节</strong><small>'+G.time(p.startMin)+'–'+G.time(p.endMin)+'</small></div><div class="day-content">' + (content||'<span>无课</span>')+'</div></div>';
    }).join('');
    const outside=list.filter(c=>!shown.has(c.id));
    return '<div class="period-table">'+rows+'</div>'+(outside.length?'<h4>节次外课程</h4><div class="day-content">'+outside.map(c=>course(c,day,week)).join('')+'</div>':'');
  }
  function weekBar(week){
    const cur=G.currentTermWeek();
    const options=Array.from({length:24},(_,idx)=>{
      const w=idx+1;
      const cnt=G.weekCourseCount(w);
      return '<option value="'+w+'"'+(w===week?' selected':'')+'>第 '+String(w).padStart(2,'0')+' 周 · '+G.weekSpanLabel(w)+(w===cur?'（本周）':'')+(cnt>0?' · '+cnt+' 课':' · 无课')+'</option>';
    }).join('');
    return '<div class="week-bar" role="group" aria-label="切换教学周">'
      +G.btn('week-step','‹','-1','week-step')
      +'<select class="week-select" data-toggle="viewWeek" aria-label="选择教学周">'+options+'</select>'
      +G.btn('week-step','›','1','week-step')
      +G.btn('week-now','本周','','week-now'+(week===cur?' is-current':''))
      +'</div>';
  }
  function weekEmptyHint(week,day){
    const curWeekCount=G.weekCourseCount(week);
    if(curWeekCount===0){
      const activeWeeks=G.weeksWithCourses();
      if(activeWeeks.length>0){
        const firstW=activeWeeks[0].week,lastW=activeWeeks.at(-1).week;
        const target=activeWeeks.reduce((best,item)=>Math.abs(item.week-week)<Math.abs(best.week-week)?item:best,activeWeeks[0]);
        const spanText=firstW===lastW?'第 '+firstW+' 周':'第 '+firstW+'–'+lastW+' 周';
        return '<div class="week-empty-hint"><span><b>第 '+week+' 周无课</b><small>已同步课程位于 '+spanText+'（共 '+activeWeeks.length+' 个有课周）</small></span>'
          +G.btn('jump-week','去第 '+target.week+' 周 →',String(target.week),'secondary')+'</div>';
      }
      return '';
    }
    if(G.courses(day,week).length===0){
      const nextDay=G.firstDayWithCourse(week);
      return '<div class="week-empty-hint"><span><b>星期'+weekdays[day-1]+'无课</b><small>第 '+week+' 周共有 '+curWeekCount+' 节课程</small></span>'
        +G.btn('jump-week-day','看星期'+weekdays[nextDay-1]+' →',String(nextDay),'tertiary')+'</div>';
    }
    return '';
  }
  G.views.slots=()=>{
    const s=G.state,week=G.selectedWeek(),curWeek=G.currentTermWeek(),todayDay=G.todayWeekday(),day=s.weekDay||todayDay,isoDate=G.dateForWeekDay(week,day);
    const activeView=s.slotsView==='week'?'week':'today';
    const dayBtns='<div class="week-days">'+[...weekdays].map((d,i)=>{
      const isToday=week===curWeek&&i+1===todayDay;
      const cls=[day===i+1?'selected':'',isToday?'is-today':''].filter(Boolean).join(' ');
      const tri=isToday?'<svg class="week-today-tri" viewBox="0 0 12 7" width="10" height="6" aria-hidden="true"><polygon points="6,1 11,6.2 1,6.2"/></svg>':'';
      return '<div class="week-day-cell'+(isToday?' is-today':'')+'">'+G.btn('weekday',d,i+1,cls)+'<span class="week-today-track" aria-hidden="true">'+tri+'</span></div>';
    }).join('')+'</div>';
    const dayHead='<div class="line week-heading"><h3>星期'+weekdays[day-1]+' <small class="day-meta">'+isoDate.slice(5)+(week===curWeek&&day===todayDay?' · 今日':'')+'</small></h3><small>'+G.termWeek(week)+'</small></div>';
    return '<div class="slots-shell">'+G.heading('02 SLOTS','课表视图',G.btn('build','积木排程'+(s.build?' ●':' ＋'),'',s.build?'selected':'tertiary'))+
      G.segment('slots-view',[['today','日程安排'],['week','整周课表']],activeView)+
      weekBar(week)+
      weekEmptyHint(week,day)+
      G.btn('view-day-route','在沙盘查看当日动线','','text-btn slots-day-route')+
      (activeView==='today'
        ?dayBtns+dayHead+'<div class="schedule-body '+(s.build?'building':'')+'"><div class="timeline">'+timeline(day,week)+'</div>'+(s.build?tray(G.dateForWeekDay(week,day)):'')+'</div>'
        :dayBtns+dayHead+'<div class="week-body">'+weekTable(day,week)+'</div>')+'</div>';
  };
  let targetCourse;
  async function setOverride(change){
    const parts=String(targetCourse).split('|'),week=+parts[0],day=+parts[1],id=parts.slice(2).join('|'),dateKey=G.dateForWeekDay(week,day)+'|'+id;
    const course=G.courseRows().find(row=>row.id===id&&row.day===day);
    if(!course)return;
    const campusId=G.state.campus.id,date=G.dateForWeekDay(week,day);
    if(G.onDayOverrideChanged){
      const courseKey=course.nativeCourseKey||[course.name.trim(),day,G.minutes(course.start)].join('|');
      const kind=change.cancelled?'cancel':change.delivery==='online'?'online':change.room?'room_change':null;
      try{await G.onDayOverrideChanged({targetCampusId:campusId,date,courseKey,kind,newRoom:change.room,newPlace:change.place});}
      catch(error){G.toast('单日覆盖未保存 · '+error.message);return;}
      if(G.state.campus.id!==campusId)return;
      if(kind)change.native=true;
    }
    if(!change||Object.keys(change).length===0){delete G.state.overrides[dateKey];delete G.state.overrides[id];}
    else G.state.overrides[dateKey]=change;
    G.reconcile();G.close();G.render();G.toast('第 '+week+' 周 星期'+('一二三四五六日'[day-1])+' 覆盖已更新');
  }
  function placeableEvents(date){
    return (G.visibleEvents?.()||G.state.events||[]).filter(event=>!event.completed&&
      !G.isRecurringEventCompletedOn(event,date)&&G.remaining(event.id,date)>0);
  }
  function gapTarget(value){
    const [week,day,id,raw]=String(value).split('|'),g=G.gaps(+day,+week).find(gap=>gap.id===id);
    const space=g&&G.spaces(g).find(([start,end])=>start===+raw&&end-start>=G.state.threshold);
    if(!space)return null;
    const today=G.localTodayIso(),start=g.date===today?Math.max(space[0],G.nowMinutes()):space[0];
    return {g,start,end:space[1],originalStart:space[0],ended:g.date<today||start>=space[1]};
  }
  function placeAt(value,id,fromSheet=false){
    const target=gapTarget(value);
    if(!target){if(fromSheet)G.toast('该空窗已变更，请重新选择');return;}
    const {g,start,end,originalStart,ended}=target;
    if(!id){
      if(ended)return G.toast('该时段已经结束');
      const events=placeableEvents(g.date);
      const choices=events.map(event=>G.btn('gap-fill-event',G.esc(event.title)+' · 待排 '+G.remaining(event.id,g.date)+' 分',
        value+'|'+event.id,'decision')).join('');
      const empty='<p>待办池暂无可排项</p>'+G.btn('gap-new-event','前往 03 规划新建待办 →','','secondary');
      G.sheet('FILL GAP · 填入空窗','填入空窗','<p>'+G.time(start)+' — '+G.time(end)+' · '+(end-start)+' 分可用</p>'+
        (choices||empty)+G.btn('gap-route-preview','预览此段本段动线 →',value,'text-btn'));
      return;
    }
    if(fromSheet&&ended)return G.toast('该时段已经结束');
    if(fromSheet&&!placeableEvents(g.date).some(event=>event.id===id))return G.toast('该待办已无可排时长');
    if(G.canEditDateBlocks?.()===false)return G.toast('日程正在更新，请稍后重试');
    const amount=G.place(id,g,fromSheet?start:originalStart,Infinity,'manual');
    if(amount<=0)return;
    G.state.selected=null;
    syncEventBlockChanges(G.state.events.find(event=>event.id===id),g.date);
    if(fromSheet)G.close();
    G.refreshAfterChange();
    placementFeedback(id,g.id);
    G.toast('已落位 '+amount+' 分'+(G.remaining(id,g.date)?' │ 剩余部分已回托盘':''));
  }
  function placementFeedback(id,gapId){
    const screen=document.getElementById('screen');
    const placed=[...screen.querySelectorAll('[data-placement]')].filter(el=>el.dataset.placement===id);
    G.markMotion(placed.at(-1),'register');
    G.markMotion([...screen.querySelectorAll('[data-slot]')].find(el=>el.dataset.slot.split('|')[2]===gapId),'register');
    G.markMotion([...screen.querySelectorAll('[data-block]')].find(el=>el.dataset.block===id),'register');
  }
  function editBlockContext(value){
    const blocks=G.state.placed||[];
    const block=blocks.find(item=>item.id===String(value))||(/^\d+$/.test(value)&&blocks[Number(value)]);
    const event=block&&eventForBlock(block);
    if(!event||!validBlock(block)||block.status==='done'||(block.campusId&&block.campusId!==G.state.campus?.id))return null;
    const date=blockDate(block),{day,week}=G.weekDayFromIso(date);
    const windows=G.gaps(day,week,date).flatMap(gap=>G.spaces(gap,block).map(([start,end])=>({gap,start,end})));
    const spent=blocks.reduce((sum,item)=>item!==block&&countsFor(item,event,date)?sum+item.duration:sum,0);
    const balance=Math.floor(Number(event.duration)-spent);
    return {block,event,date,windows,balance};
  }
  const inputStart=value=>/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value)?G.minutes(value):NaN;
  const windowAt=(windows,start)=>windows.find(slot=>slot.start<=start&&start<slot.end);
  const rangeLabel=slot=>slot?'可用范围 '+G.time(slot.start)+' — '+G.time(slot.end):'请选择可用空窗内的开始时间';
  const stepBlockField=(name,label,field)=>'<label for="block-time-'+name+'">'+label+'</label><div class="stepper block-time-stepper">'+
    '<button type="button" data-action="block-time-step" data-value="'+name+'|-15" aria-label="'+label+'减少 15 分钟">−15m</button>'+
    field+'<button type="button" data-action="block-time-step" data-value="'+name+'|15" aria-label="'+label+'增加 15 分钟">+15m</button></div>';
  function openBlockEdit(value){
    if(G.canEditDateBlocks?.()===false)return G.toast('日程正在更新，请稍后重试');
    const context=editBlockContext(value);
    if(!context)return G.toast('此积木已无法调整');
    const {block,event,date,windows,balance}=context;
    const available=windows.filter(slot=>slot.end-slot.start>=5);
    if(!available.length||!(balance>=5))return G.toast('该日没有可用时段，或事件剩余时长不足 5 分钟');
    const current=windowAt(available.filter(slot=>block.start+5<=slot.end),block.start);
    const suggested=current||available.find(slot=>slot.start>=block.start)||available.at(-1);
    const start=current?block.start:suggested.start;
    const maxDuration=Math.min(balance,suggested.end-start);
    const duration=Math.max(5,Math.min(maxDuration,block.duration));
    G.sheet('BLOCK TIME','调整时段','<form id="block-time-form" class="editor-form block-time-form" data-id="'+G.esc(value)+'" novalidate>'+
      '<div class="block-time-context"><b>'+G.esc(event.title)+'</b><time>'+G.esc(date)+'</time></div>'+
      '<p data-block-range>'+rangeLabel(suggested)+'</p>'+
      stepBlockField('start','开始时间','<input name="start" id="block-time-start" type="time" value="'+G.time(start)+'" required>')+
      stepBlockField('duration','时长（分）','<input name="duration" id="block-time-duration" type="number" min="5" max="'+maxDuration+'" step="1" value="'+duration+'" required>')+
      '<output data-block-end aria-live="polite">'+G.time(start)+' – '+G.time(start+duration)+'</output>'+
      '<button type="submit" class="primary">保存时段修改</button></form>');
  }
  function updateBlockTimePreview(form){
    const context=editBlockContext(form.dataset.id);
    const start=inputStart(form.elements.start.value),duration=Number(form.elements.duration.value);
    const slot=context&&windowAt(context.windows,start);
    const max=slot?Math.min(context.balance,slot.end-start):0;
    form.elements.duration.max=String(Math.max(5,max));
    form.querySelector('[data-block-range]').textContent=rangeLabel(slot);
    const clock=Number.isInteger(start)&&Number.isInteger(duration)&&duration>=5&&start+duration<=1440
      ?G.time(start)+' – '+G.time(start+duration):'—';
    form.querySelector('[data-block-end]').textContent=clock+(duration>max?' · 超出可用时段或剩余时长':'');
  }
  function syncEventBlockChanges(event,date){
    const blocks=G.state.placed,changedDates=new Set();
    blocks.sort((a,b)=>blockDate(a).localeCompare(blockDate(b))||a.start-b.start||String(a.id||'').localeCompare(String(b.id||'')));
    const parts=event?blocks.filter(block=>countsFor(block,event,date)):[];
    parts.forEach((block,index)=>{
      if(block.partIndex===index+1&&block.partTotal===parts.length)return;
      Object.assign(block,{partIndex:index+1,partTotal:parts.length});
      changedDates.add(blockDate(block));
    });
    if(date)changedDates.add(date);
    if(changedDates.has(G.state.autoPreview?.date))G.state.autoPreview=null;
    for(const changedDate of changedDates)G.onDateBlocksChanged?.(changedDate);
  }
  document.addEventListener('input',({target})=>{
    if(target.form?.id==='block-time-form')updateBlockTimePreview(target.form);
  });
  document.addEventListener('submit',e=>{
    const form=e.target;
    if(form.id!=='block-time-form')return;
    e.preventDefault();
    if(G.canEditDateBlocks?.()===false)return G.toast('日程正在更新，请稍后重试');
    const context=editBlockContext(form.dataset.id);
    if(!context)return G.toast('此积木已无法调整');
    const {block,event,date,windows,balance}=context;
    const start=inputStart(form.elements.start.value),duration=Number(form.elements.duration.value);
    const slot=windowAt(windows,start);
    if(!Number.isInteger(start)||!Number.isInteger(duration)||duration<5)return G.toast('请选择开始时间并填写至少 5 分钟的整数时长');
    if(!slot||start+duration>slot.end)return G.toast('该时段与课程、休息或其他积木冲突');
    if(duration>balance)return G.toast('时长超过该事件的可用余额（'+Math.max(0,balance)+' 分）');
    if(block.start===start&&block.duration===duration&&block.gapId===slot.gap.id){G.close();return;}
    Object.assign(block,{start,duration,gapId:slot.gap.id,source:'manual',date,day:slot.gap.day,week:slot.gap.week});
    if(!block.id)block.id=G.newId('blk');
    syncEventBlockChanges(event,date);
    G.close();G.refreshAfterChange();G.toast('已保存时段 '+G.time(start)+' – '+G.time(start+duration));
  });
  Object.assign(G.actions,{
    'schedule-event':id=>{
      const date=G.localTodayIso(),{week,day}=G.weekDayFromIso(date);
      if(!G.visibleEvents().some(event=>event.id===id)||G.remaining(id,date)<=0)return;
      Object.assign(G.state,{viewWeek:week,weekDay:day,slotsView:'today',build:true,selected:id});
      G.close();
      G.goto('slots');
    },
    'slots-view':v=>{G.state.slotsView=v==='week'?'week':'today';if(G.state.slotsView!=='today')G.state.build=false;G.render();},
    weekday:v=>{G.state.weekDay=+v;G.render();},
    'week-step':v=>{G.state.viewWeek=clampWeek(G.selectedWeek()+Number(v||0));G.render();},
    'view-day-route':()=>{
      Object.assign(G.state,{mapRouteView:'day',dayRouteTarget:'selected',mapOpen:true,routeWindow:null,wireMode:false});
      G.goto('trip');
    },
    'week-now':()=>{G.state.viewWeek=G.currentTermWeek();G.state.weekDay=G.todayWeekday();G.render();},
    'jump-week':v=>{const w=clampWeek(v);G.state.viewWeek=w;G.state.weekDay=G.firstDayWithCourse(w);G.render();},
    'jump-week-day':v=>{const d=Number(v);if(d>=1&&d<=7){G.state.weekDay=d;G.render();}},
    build:()=>{G.state.build=!G.state.build;G.state.slotsView='today';G.render();},
    block:id=>{G.state.selected=G.state.selected===id?null:id;G.render();},
    'block-edit':openBlockEdit,
    'block-time-step':(value,_event,button)=>{
      const form=button.closest('form'),[field,step]=value.split('|');
      const context=editBlockContext(form.dataset.id);
      if(!context)return;
      const start=inputStart(form.elements.start.value),offset=Number(step);
      if(field==='start'){
        const min=Math.max(0,Math.min(1435,(Number.isFinite(start)?start:0)+offset));
        form.elements.start.value=G.time(min);
      }else{
        const slot=windowAt(context.windows,start);
        const max=slot?Math.min(context.balance,slot.end-start):0;
        if(max<5)return G.toast('请先选择可用的开始时间');
        form.elements.duration.value=String(Math.max(5,Math.min(max,(Number(form.elements.duration.value)||5)+offset)));
      }
      updateBlockTimePreview(form);
    },
    gap:value=>placeAt(value,G.state.build?G.state.selected:null),
    'gap-fill-event':value=>{
      const parts=String(value).split('|');
      const id=parts.slice(4).join('|');
      if(id)placeAt(parts.slice(0,4).join('|'),id,true);
    },
    'gap-new-event':()=>{
      G.state.manual=true;
      G.close();G.goto('plan');
    },
    'gap-route-preview':value=>{
      const target=gapTarget(value);
      if(!target)return G.toast('该空窗已变更，请重新选择');
      if(target.ended)return G.toast('该时段已经结束');
      const {g,start,end}=target;
      Object.assign(G.state,{mapRouteView:'leg',mapOpen:true,wireMode:false,
        routeWindow:{week:g.week,day:g.day,date:g.date,id:g.id,start,end}});
      G.close();G.goto('trip');
    },
    unplace:value=>{
      if(G.canEditDateBlocks?.()===false)return G.toast('日程正在更新，请稍后重试');
      const blocks=G.state.placed;
      let index=blocks.findIndex(block=>block.id===String(value));
      if(index<0&&/^\d+$/.test(String(value)))index=Number(value);
      if(index<0||index>=blocks.length)return;
      const [removed]=blocks.splice(index,1);
      syncEventBlockChanges(G.state.events.find(event=>event.id===removed.eventId),blockDate(removed));
      G.refreshAfterChange();
      placementFeedback(removed.eventId,removed.gapId);
      G.toast('积木已退回待排区');
    },
    course:value=>{targetCourse=value;const parts=String(value).split('|'),week=+parts[0],day=+parts[1],id=parts.slice(2).join('|'),c=G.courses(day,week).find(x=>x.id===id);
      if(!c)return;
      const meta=[c.start+' — '+c.end,c.room,c.teacher?'教师：'+c.teacher:'',c.weeksText?'周次：'+c.weeksText:''].filter(Boolean).join(' │ ');
      G.sheet('DAY OVERRIDE',G.esc(c.name)+' · '+c.isoDate.slice(5),'<p>'+G.esc(meta)+'</p><label>临时教室<input id="room" value="'+G.esc(c.room)+'"></label>'+[['cancel','仅当日停课'],['room','临时换教室'],['online','转线上课程'],['reset','恢复原课表']].map(([v,t])=>G.btn('override',t,v,'decision')).join(''));},
    override:v=>{const room=document.querySelector('#room').value.trim();if(v==='room'&&!room){G.toast('请填写教室');return;}const node=v==='room'?G.matchCampusNode?.(room,G.state.campus):null;setOverride(v==='room'?{room,place:node?.name||room,nodeId:node?.id||'',delivery:'offline'}:v==='online'?{room:'线上课程',delivery:'online',nodeId:''}:v==='cancel'?{cancelled:true}:{});}
  });
  let drag=null,ghost=null,over=null,ignore=false;
  document.addEventListener('pointerdown',e=>{const el=e.target.closest('[data-block]');if(!el||e.button!==0)return;if(drag || G.dragRegion)return;drag={el,id:el.dataset.block,pointer:e.pointerId,x:e.clientX,y:e.clientY,captured:false};G.beginDrag(el.closest('.schedule-body'),()=>drop(true));try{el.setPointerCapture(e.pointerId);drag.captured=true;}catch{}});
  function resetOver(){if(over){over.classList.remove('snap');over.querySelector('.slot-hint').textContent='可用空窗　＋';over=null;}}
  document.addEventListener('pointermove',e=>{
    if(!drag||drag.pointer!==e.pointerId)return;
    if(!ghost && Math.hypot(e.clientX-drag.x,e.clientY-drag.y)<6)return;
    if(!ghost){ghost=document.createElement('div');ghost.className='drag-ghost';ghost.textContent='⌖　'+drag.el.querySelector('b').textContent;document.body.append(ghost);}
    ghost.style.left=e.clientX+'px';ghost.style.top=(e.clientY-34)+'px';
    const scrollArea=document.querySelector('.week-body')||document.querySelector('.timeline');
    const scrollBounds=scrollArea?.getBoundingClientRect();
    if(scrollBounds&&e.clientY>scrollBounds.top&&e.clientY<scrollBounds.bottom){
      if(e.clientY<scrollBounds.top+34)scrollArea.scrollTop-=10;
      if(e.clientY>scrollBounds.bottom-34)scrollArea.scrollTop+=10;
    }
    const hit=document.elementFromPoint(e.clientX,e.clientY)?.closest('[data-slot]:not(:disabled)');
    if(hit===over)return;resetOver();over=hit;updateTrayDetours(hit?.dataset.slot);
    if(hit){hit.classList.add('snap');const len=parseInt(hit.querySelector('b').textContent);hit.querySelector('.slot-hint').textContent=G.remaining(drag.id,G.dateForWeekDay())>len?'空窗偏短：松手将自动拆分为 (1/2) + (2/2)':'吸附 │ 15 分钟刻度';}
  });
  function drop(cancel){
    if(!drag)return;
    const {id,el,pointer}=drag,hit=over?.dataset.slot,wasDragging=!!ghost;
    drag=null;
    try{if(el.hasPointerCapture(pointer))el.releasePointerCapture(pointer);}catch{}
    ghost?.remove();ghost=null;resetOver();if(wasDragging)updateTrayDetours();G.endDrag();
    if(wasDragging){
      ignore=true;setTimeout(()=>ignore=false,0);
      if(hit&&!cancel)placeAt(hit,id);
    }
  }
  document.addEventListener('pointerup',e=>{if(drag?.pointer===e.pointerId)drop(false);});
  document.addEventListener('pointercancel',e=>{if(drag?.pointer===e.pointerId)drop(true);});
  document.addEventListener('lostpointercapture',e=>{if(drag?.pointer===e.pointerId&&drag.captured&&e.target===drag.el)drop(true);});
  document.addEventListener('click',e=>{if(ignore)e.stopImmediatePropagation();},true);
})(window.SLOTGRID);
