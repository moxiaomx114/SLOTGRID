'use strict';
((G)=>{
  const days='一二三四五六日';
  const options=(values,current)=>values.map(([value,label])=>
    '<option value="'+G.esc(value)+'"'+(String(value)===String(current)?' selected':'')+'>'+G.esc(label)+'</option>').join('');
  const field=(label,control)=>'<label>'+label+control+'</label>';
  const input=(key,type,value,attrs='')=>'<input name="'+key+'" type="'+type+'" value="'+G.esc(value)+'" '+attrs+'>';
  const select=(key,values,value)=>'<select name="'+key+'">'+options(values,value)+'</select>';
  const periods=n=>Array.from({length:n},(_,i)=>[i+1,'第 '+(i+1)+' 节']);
  const minutesValue=t=>/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(t)?G.minutes(t):NaN;
  const prettyRange=c=>c.first?'第 '+c.first+(c.last===c.first?'':'–'+c.last)+' 节':c.start+'–'+c.end;
  let openCampus=null;
  const countKeys=['morningCount','afternoonCount','eveningCount'];
  let recognitionRequest=0;

  const templates=[
    {id:'std_45_444',name:'标准 45 分 4+4+4 · 晚间 5m',counts:[4,4,4],offset:0,duration:45,periods:[['08:00','08:45'],['08:55','09:40'],['10:00','10:45'],['10:55','11:40'],['13:30','14:15'],['14:25','15:10'],['15:30','16:15'],['16:25','17:10'],['18:30','19:15'],['19:20','20:05'],['20:10','20:55'],['21:00','21:45']]},
    {id:'std_45_1400',name:'南方 14:00 · 45 分 4+4+3',counts:[4,4,3],offset:30,duration:45,periods:[['08:00','08:45'],['08:55','09:40'],['10:00','10:45'],['10:55','11:40'],['14:00','14:45'],['14:55','15:40'],['16:00','16:45'],['16:55','17:40'],['19:00','19:45'],['19:55','20:40'],['20:50','21:35']]},
    {id:'std_50_443',name:'50 分 4+4+3',counts:[4,4,3],offset:30,duration:50,periods:[['08:00','08:50'],['09:00','09:50'],['10:10','11:00'],['11:10','12:00'],['14:00','14:50'],['15:00','15:50'],['16:10','17:00'],['17:10','18:00'],['19:00','19:50'],['20:00','20:50'],['21:00','21:50']]},
    {id:'std_45_543',name:'上午五节 5+4+3',counts:[5,4,3],offset:0,duration:45,periods:[['08:00','08:45'],['08:55','09:40'],['09:55','10:40'],['10:50','11:35'],['11:40','12:25'],['13:30','14:15'],['14:25','15:10'],['15:25','16:10'],['16:20','17:05'],['18:30','19:15'],['19:25','20:10'],['20:20','21:05']]},
    {id:'thu_6_big',name:'清华六大节 2+2+2 · 每节 95 分',counts:[2,2,2],offset:0,duration:95,periods:[['08:00','09:35'],['09:50','11:25'],['13:30','15:05'],['15:20','16:55'],['19:20','20:55'],['21:05','22:40']]},
  ];

  function campusPeriodSchedule(){
    G.periods();
    const stored=G.state.campus.periodSchedule||{};
    const source=stored.periods.map(({startTime,endTime})=>({
      startTime:G.time(G.minutes(startTime)),
      endTime:G.time(G.minutes(endTime)),
    }));
    const morning=Number.isInteger(stored.morningCount)?stored.morningCount:source.findIndex(period=>minutesValue(period.startTime)>=720);
    const eveningStart=source.findIndex(period=>minutesValue(period.startTime)>=1080);
    const morningCount=Math.min(source.length,Math.max(0,morning<0?source.length:morning));
    const afternoonCount=Math.min(source.length-morningCount,Math.max(0,Number.isInteger(stored.afternoonCount)
      ?stored.afternoonCount:(eveningStart<0?source.length:eveningStart)-morningCount));
    return {
      ...stored,
      periods:source,
      morningCount,
      afternoonCount,
      eveningCount:source.length-morningCount-afternoonCount,
      winterOffsetMin:Math.max(0,Math.min(90,Math.round(Number(stored.winterOffsetMin??G.scheduleSettings().winterOffsetMin)||0))),
    };
  }
  function renderPeriodRows(form,schedule){
    form.querySelector('[data-period-table]').innerHTML=periodRowsMarkup(schedule);
  }
  function periodRowsMarkup(schedule){
    return schedule.periods.map((period,index)=>
      '<div class="period-edit-row" data-period-row="'+index+'" data-start="'+G.esc(period.startTime)+'" data-end="'+G.esc(period.endTime)+'"><b>第 '+String(index+1).padStart(2,'0')+' 节</b>'+input('startTime','time',period.startTime,'aria-label="第 '+(index+1)+' 节开始时间" required')+'<span>—</span>'+input('endTime','time',period.endTime,'aria-label="第 '+(index+1)+' 节结束时间" required')+'</div>',
    ).join('');
  }
  function winterNote(offset){
    const winter=G.state.season==='winter';
    return '当前为'+(winter?'冬令时':'夏令时')+'，实际生效偏移 '+(winter&&offset>0?'−'+offset:'0')+' 分钟';
  }
  function updateWinterNote(form){
    form.querySelector('[data-winter-note]').textContent=winterNote(Number(form.elements.winterOffsetMin.value)||0);
  }
  function applyScheduleToForm(form,schedule,source){
    form.elements.scheduleName.value=schedule.name||'自定义作息表';
    for(const key of countKeys){
      form.elements[key].value=schedule[key];
      form.dataset[key]=schedule[key];
    }
    const offset=schedule.winterOffsetMin||0,offsetSelect=form.elements.winterOffsetMin;
    if(![...offsetSelect.options].some(option=>Number(option.value)===offset)){
      offsetSelect.add(new Option(offset+' 分',String(offset)));
    }
    offsetSelect.value=String(offset);
    form.dataset.scheduleId=schedule.id||'custom';
    form.dataset.recognitionSource=source||'';
    renderPeriodRows(form,schedule);
    updateWinterNote(form);
  }
  function readPeriodRows(form){
    return [...form.querySelectorAll('[data-period-row]')].map(row=>({
      startTime:row.querySelector('[name="startTime"]').value,
      endTime:row.querySelector('[name="endTime"]').value,
    }));
  }
  function scheduleFromForm(form){
    return {
      id:form.dataset.scheduleId||'custom',
      name:form.elements.scheduleName.value.trim()||'自定义作息表',
      periods:readPeriodRows(form),
      morningCount:Number(form.dataset.morningCount),
      afternoonCount:Number(form.dataset.afternoonCount),
      eveningCount:Number(form.dataset.eveningCount),
      winterOffsetMin:Number(form.elements.winterOffsetMin.value)||0,
    };
  }
  function sectionRange(schedule,index){
    const morning=schedule.morningCount,afternoon=morning+schedule.afternoonCount;
    if(index<morning)return [0,morning];
    if(index<afternoon)return [morning,afternoon];
    return [afternoon,schedule.periods.length];
  }
  function settings(){
    const config=G.scheduleSettings(),schedule=campusPeriodSchedule();
    const templateButtons=templates.map(template=>'<button type="button" class="template-choice" data-action="period-template" data-value="'+template.id+'">'+G.esc(template.name)+'</button>').join('');
    const winterOptions=[[0,'0 分（不区分）'],[15,'15 分'],[20,'20 分'],[30,'30 分']];
    if(!winterOptions.some(([value])=>value===schedule.winterOffsetMin))winterOptions.push([schedule.winterOffsetMin,schedule.winterOffsetMin+' 分']);
    const countAttributes=countKeys.map((key,index)=>' data-'+['morning','afternoon','evening'][index]+'-count="'+schedule[key]+'"').join('');
    const form='<form id="schedule-settings" class="schedule-form" novalidate data-schedule-id="'+G.esc(schedule.id||'custom')+'"'+countAttributes+'><b>每日逐节作息表</b><div class="template-picker">'+templateButtons+'</div>'+
      '<details class="schedule-fold"><summary>// IMPORT · 粘贴学校作息表</summary><textarea name="scheduleText" rows="5" placeholder="粘贴学校教务处提供的作息时间表"></textarea><div class="schedule-actions"><button type="button" class="secondary" data-action="period-text-local">本地识别</button><button type="button" class="secondary" data-action="period-text-ai">AI 识别</button></div><small data-recognition-status aria-live="polite"></small></details>'+
      '<details class="schedule-fold"><summary>按时段灵活生成</summary><div class="schedule-fields">'+
      field('上午节数',input('morningCount','number',schedule.morningCount,'min="2" max="6"'))+field('下午节数',input('afternoonCount','number',schedule.afternoonCount,'min="2" max="6"'))+
      field('晚间节数',input('eveningCount','number',schedule.eveningCount,'min="0" max="5"'))+field('单节时长（分）',input('duration','number',config.duration||45,'min="1" max="180"'))+
      field('上午首节',input('start','time',schedule.periods[0]?.startTime||'08:00'))+field('下午首节',input('afternoonStart','time',schedule.periods[schedule.morningCount]?.startTime||'13:30'))+
      field('晚间首节',input('eveningStart','time',schedule.periods[schedule.morningCount+schedule.afternoonCount]?.startTime||'18:30'))+
      field('小课间（分）',input('shortBreak','number',10,'min="0" max="180"'))+field('大课间（分）',input('longBreak','number',20,'min="0" max="180"'))+field('晚课间（分）',input('eveningBreak','number',5,'min="0" max="180"'))+
      field('冬令时下午/晚间提前',select('winterOffsetMin',winterOptions,schedule.winterOffsetMin))+'</div><small data-winter-note>'+winterNote(schedule.winterOffsetMin)+'</small><button type="button" class="secondary" data-action="period-generate">按参数重新生成逐节表</button></details>'+
      field('作息表名称',input('scheduleName','text',schedule.name||'学校作息表','maxlength="80"'))+
      '<label class="period-auto-shift"><input type="checkbox" name="autoShift" checked>改完一节自动顺延同段后续节次</label><div class="period-table" data-period-table>'+periodRowsMarkup(schedule)+'</div><div class="schedule-actions"><button type="button" class="secondary" data-action="period-add">＋ 增加一节</button><button type="button" class="secondary" data-action="period-remove">删除最后一节</button></div>'+ 
      field('第一教学周周一',input('firstMonday','date',config.firstMonday,'required'))+'<button class="primary" type="submit">保存作息表并同步课表</button></form>';
    return form;
  }

  function courseList(){
    const rows=[...G.courseRows()].sort((a,b)=>a.day-b.day||(a.first||0)-(b.first||0));
    const count=G.scheduleSettings().count;
    return G.fold('course-list','courses',openCampus===G.state.campus.id,
      '<b>手动维护课程</b><small>'+rows.length+' 门</small>',
      G.btn('lesson-edit','＋ 添加课程','','secondary')+
      rows.map(c=>'<div class="lesson-record"><div><b>'+G.esc(c.name)+'</b><small>周'+days[c.day-1]+' · '+G.esc(prettyRange(c))+(c.last>count?' · 超出每日节数':'')+'</small><small>'+G.esc([c.room,c.teacher,c.weeksText].filter(Boolean).join(' · '))+'</small></div>'+
        G.btn('lesson-edit','编辑',c.id,'text-btn')+G.btn('lesson-delete','删除',c.id,'text-btn')+'</div>').join(''),'lesson-list');
  }
  G.scheduleEditor=()=>'<div class="schedule-editor">'+settings()+courseList()+'</div>';
  function refresh(message){
    G.reconcile();G.render();G.toast(message);
  }
  function lessonDialog(id){
    const c=G.courseRows().find(row=>row.id===id)||{name:'',room:'',nodeId:'',day:1,first:1,last:1};
    const count=G.scheduleSettings().count,mode=c.first?'period':'clock';
    const buildings=[['','未关联建筑'],...G.state.campus.nodes.map(n=>[n.id,n.name])];
    const periodOptions=periods(Math.max(count,c.last||0));
    const body='<form id="lesson-form" class="schedule-form" data-id="'+G.esc(id||'')+'">'+
      field('课程名称',input('name','text',c.name,'maxlength="80" required placeholder="例如：线性代数"'))+
      '<div class="schedule-fields">'+field('教室',input('room','text',c.room,'maxlength="80" placeholder="例如：李四光教学楼 202"'))+
      field('任课教师',input('teacher','text',c.teacher||'','maxlength="40" placeholder="可选，如：张明"'))+
      field('关联建筑',select('nodeId',buildings,c.nodeId))+
      field('上课星期',select('day',[...days].map((d,i)=>[i+1,'星期'+d]),c.day))+
      field('上课时间',select('mode',[['period','按节次'],['clock','按起止时间']],mode))+'</div>'+
      '<div class="schedule-fields" data-lesson-mode="period" '+(mode==='period'?'':'hidden')+'>'+
      field('开始节次',select('first',periodOptions,c.first||1))+field('结束节次',select('last',periodOptions,c.last||1))+'</div>'+
      '<div class="schedule-fields" data-lesson-mode="clock" '+(mode==='clock'?'':'hidden')+'>'+
      field('开始时间',input('start','time',c.start||'08:00'))+field('结束时间',input('end','time',c.end||'08:45'))+'</div>'+
      '<button class="primary" type="submit">保存课程</button></form>';
    G.sheet('COURSE',id?'编辑课程':'添加课程',body);
  }
  async function recognizePeriodText(form,mode){
    const text=form.elements.scheduleText.value.trim();
    if(!text)return G.toast('请先粘贴学校作息时间表文本');
    if(typeof G.parsePeriodScheduleText!=='function')return G.toast('请在 SLOTGRID 移动端使用作息表识别');
    const request=++recognitionRequest,campusId=G.state.campus.id;
    const isCurrent=()=>form.isConnected&&campusId===G.state.campus.id&&request===recognitionRequest;
    const status=form.querySelector('[data-recognition-status]');
    status.textContent=mode==='ai'?'AI 正在识别作息表…':'正在本地提取时间段…';
    try{
      const result=await G.parsePeriodScheduleText(text,mode);
      if(!isCurrent())return;
      const schedule=result.schedule;
      applyScheduleToForm(form,schedule,result.source);
      const recognized=schedule.periods;
      form.elements.start.value=recognized[0]?.startTime||form.elements.start.value;
      form.elements.afternoonStart.value=recognized[schedule.morningCount]?.startTime||form.elements.afternoonStart.value;
      form.elements.eveningStart.value=recognized[schedule.morningCount+schedule.afternoonCount]?.startTime||form.elements.eveningStart.value;
      if(recognized[0])form.elements.duration.value=minutesValue(recognized[0].endTime)-minutesValue(recognized[0].startTime);
      status.textContent=(result.source==='ai'?'AI':'本地')+'识别到 '+recognized.length+' 节，冬令时提前 '+schedule.winterOffsetMin+' 分钟，请检查后保存';
    }catch(error){
      if(!isCurrent())return;
      status.textContent=error instanceof Error?error.message:'作息表识别失败';
      G.toast(status.textContent);
    }
  }

  Object.assign(G.actions,{
    'period-template':(value,e,button)=>{
      recognitionRequest++;
      const form=button.closest('form');
      const template=templates.find(item=>item.id===value);
      if(!template)return;
      const schedule={id:template.id,name:template.name,periods:template.periods.map(([startTime,endTime])=>({startTime,endTime})),morningCount:template.counts[0],afternoonCount:template.counts[1],eveningCount:template.counts[2],winterOffsetMin:template.offset};
      form.elements.duration.value=template.duration;
      form.elements.start.value=schedule.periods[0].startTime;
      form.elements.afternoonStart.value=schedule.periods[schedule.morningCount]?.startTime||'13:30';
      form.elements.eveningStart.value=schedule.periods[schedule.morningCount+schedule.afternoonCount]?.startTime||'18:30';
      applyScheduleToForm(form,schedule,'template');
    },
    'period-generate':(_,e,button)=>{
      const form=button.closest('form');
      const generatorFields=[...countKeys,'duration','start','afternoonStart','eveningStart','shortBreak','longBreak','eveningBreak'];
      if(generatorFields.some(key=>!form.elements[key].value||!form.elements[key].checkValidity())){
        return G.toast('请检查首节时间、课间和节数范围（上午、下午各 2–6 节，晚间 0–5 节）');
      }
      recognitionRequest++;
      try{
        const generated=G.generatePeriodsFromConfig({
          morningCount:Number(form.elements.morningCount.value),afternoonCount:Number(form.elements.afternoonCount.value),eveningCount:Number(form.elements.eveningCount.value),
          duration:Number(form.elements.duration.value),start:form.elements.start.value,afternoonStart:form.elements.afternoonStart.value,eveningStart:form.elements.eveningStart.value,
          shortBreak:Number(form.elements.shortBreak.value),longBreak:Number(form.elements.longBreak.value),eveningBreak:Number(form.elements.eveningBreak.value),
        });
        applyScheduleToForm(form,{id:'custom',name:form.elements.scheduleName.value,periods:generated.map(period=>({startTime:G.time(period.startMin),endTime:G.time(period.endMin)})),morningCount:Number(form.elements.morningCount.value),afternoonCount:Number(form.elements.afternoonCount.value),eveningCount:Number(form.elements.eveningCount.value),winterOffsetMin:Number(form.elements.winterOffsetMin.value)||0},'');
      }catch(error){G.toast(error instanceof Error?error.message:'无法生成作息表');}
    },
    'period-add':(_,e,button)=>{
      const form=button.closest('form'),schedule=scheduleFromForm(form),last=schedule.periods.at(-1);
      if(!last)return;
      const start=minutesValue(last.endTime)+10,end=start+(Number(form.elements.duration.value)||45);
      if(!Number.isFinite(start)||end>=1440)return G.toast('新增节次会超出当天，请先调整时间');
      schedule.periods.push({startTime:G.time(start),endTime:G.time(end)});
      if(schedule.eveningCount||start>=1080)schedule.eveningCount+=1;
      else if(schedule.afternoonCount||start>=720)schedule.afternoonCount+=1;
      else schedule.morningCount+=1;
      schedule.id='custom';
      applyScheduleToForm(form,schedule,'');
    },
    'period-remove':(_,e,button)=>{
      const form=button.closest('form'),schedule=scheduleFromForm(form);
      if(schedule.periods.length<=1)return G.toast('作息表至少保留一节');
      schedule.periods.pop();
      if(schedule.eveningCount)schedule.eveningCount--;
      else if(schedule.afternoonCount)schedule.afternoonCount--;
      else schedule.morningCount--;
      schedule.id='custom';
      applyScheduleToForm(form,schedule,'');
    },
    'period-text-local':async(_,e,button)=>recognizePeriodText(button.closest('form'),'local'),
    'period-text-ai':async(_,e,button)=>recognizePeriodText(button.closest('form'),'ai'),
    'course-list':(_,e,button)=>{
      const opening=button.getAttribute('aria-expanded')!=='true';
      openCampus=opening?G.state.campus.id:null;
      G.setFold(button,opening);
    },
    'lesson-edit':id=>lessonDialog(id),
    'lesson-delete':id=>{
      const c=G.courseRows().find(row=>row.id===id);
      if(!c)return;
      G.sheet('COURSE','删除课程','<p>从本校区每周课表移除「'+G.esc(c.name)+'」？</p>'+
        G.btn('lesson-remove','删除课程',id,'primary')+G.btn('dismiss','保留课程','','secondary'));
    },
    'lesson-remove':id=>{
      G.state.campus.manualCourses=G.courseRows().filter(c=>c.id!==id);
      delete G.state.overrides[id];
      G.syncCoursesToNative?.();
      G.close();refresh('课程已删除，空窗已更新');
    }
  });
  async function savePeriodSchedule(form){
    const schedule=scheduleFromForm(form),periods=schedule.periods;
    if(!periods.length)return G.toast('作息表至少需要一节');
    if(![schedule.morningCount,schedule.afternoonCount,schedule.eveningCount].every(value=>Number.isInteger(value)&&value>=0)
      ||schedule.morningCount+schedule.afternoonCount+schedule.eveningCount!==periods.length)return G.toast('上午、下午、晚间节数之和须与逐节表一致');
    if(!Number.isInteger(schedule.winterOffsetMin)||schedule.winterOffsetMin<0||schedule.winterOffsetMin>90)return G.toast('冬令时偏移须为 0 到 90 分钟的整数');
    let previousEnd=-1;
    for(const period of periods){
      const start=minutesValue(period.startTime),end=minutesValue(period.endTime);
      if(!Number.isFinite(start)||!Number.isFinite(end)||start<previousEnd||start>=end||end>=1440)return G.toast('逐节时间须有效、递增且互不重叠');
      previousEnd=end;
    }
    const config=G.scheduleSettings(),firstMonday=form.elements.firstMonday.value;
    if(new Date(firstMonday+'T00:00:00Z').getUTCDay()!==1)return G.toast('第一教学周首日须为星期一');
    const oldPeriods=G.periods();
    let shiftedCount=0;
    if(/^\d{4}-\d{2}-\d{2}$/.test(config.firstMonday||'')&&/^\d{4}-\d{2}-\d{2}$/.test(firstMonday)&&config.firstMonday!==firstMonday){
      const deltaDays=Math.round((Date.parse(firstMonday+'T00:00:00Z')-Date.parse(config.firstMonday+'T00:00:00Z'))/86400000);
      if(Number.isFinite(deltaDays)&&deltaDays!==0){
        const shiftIso=iso=>new Date(Date.parse(iso+'T00:00:00Z')+deltaDays*86400000).toISOString().slice(0,10);
        G.state.campus.manualCourses=G.courseRows().map(course=>{
          if(!/^\d{4}-\d{2}-\d{2}$/.test(course.validFrom||'')&&!/^\d{4}-\d{2}-\d{2}$/.test(course.validTo||''))return course;
          shiftedCount++;
          return {...course,validFrom:/^\d{4}-\d{2}-\d{2}$/.test(course.validFrom||'')?shiftIso(course.validFrom):course.validFrom,validTo:/^\d{4}-\d{2}-\d{2}$/.test(course.validTo||'')?shiftIso(course.validTo):course.validTo};
        });
      }
    }
    schedule.name=schedule.name.trim()||'自定义作息表';
    schedule.periods=periods.map(period=>({...period}));
    G.state.campus.periodSchedule=schedule;
    G.state.campus.schedule={...config,count:periods.length,start:periods[0].startTime,duration:minutesValue(periods[0].endTime)-minutesValue(periods[0].startTime),afternoonStart:periods[schedule.morningCount]?.startTime||config.afternoonStart||'13:30',eveningStart:periods[schedule.morningCount+schedule.afternoonCount]?.startTime||config.eveningStart||'18:30',firstMonday,customEdited:true,detectedFromSource:false};
    if(G.state.campus.periodConfig)G.state.campus.periodConfig.detectedFromSource=false;
    const effectivePeriods=G.periods();
    let missingCount=0;
    G.courseRows().forEach(course=>{
      if(!course.first)return;
      const firstIndex=course.first-1,lastIndex=(course.last||course.first)-1;
      const hasRange=effectivePeriods[firstIndex]&&effectivePeriods[lastIndex];
      if(!hasRange)missingCount++;
      const source=hasRange?effectivePeriods:oldPeriods;
      if(source[firstIndex]&&source[lastIndex]){
        course.start=G.time(source[firstIndex].startMin);
        course.end=G.time(source[lastIndex].endMin);
      }
    });
    const sync=G.syncCoursesToNative?.({savePeriods:true});
    G.persist?.();
    G.reconcile?.();
    G.render?.();
    const missingNotice=missingCount?'，'+missingCount+' 门课程超出新表并保留原钟点':'';
    try{
      await sync;
      G.toast('作息表已保存，课表已更新'+(shiftedCount?'，学期日期已同步':'')+missingNotice);
    }catch(error){
      G.toast('作息表已暂存，原生同步失败，请重新保存。'+(error?.message||''));
    }
  }

  document.addEventListener('input',e=>{
    if(e.target.form?.id==='schedule-settings')e.stopImmediatePropagation();
  },true);
  document.addEventListener('change',e=>{
    const form=e.target.form;
    if(form?.id==='schedule-settings'){
      if(e.target.name==='winterOffsetMin')updateWinterNote(form);
      const row=e.target.closest('[data-period-row]');
      if(row&&(e.target.name==='startTime'||e.target.name==='endTime')){
        const rows=[...form.querySelectorAll('[data-period-row]')],index=rows.indexOf(row),schedule=scheduleFromForm(form);
        const oldStart=minutesValue(row.dataset.start),oldEnd=minutesValue(row.dataset.end);
        let start=minutesValue(row.querySelector('[name="startTime"]').value),end=minutesValue(row.querySelector('[name="endTime"]').value);
        if(!Number.isFinite(start)||!Number.isFinite(end))return;
        const autoShift=form.elements.autoShift.checked;
        const delta=e.target.name==='startTime'?start-oldStart:end-oldEnd;
        if(autoShift&&e.target.name==='startTime')end=oldEnd+delta;
        const [,sectionEnd]=sectionRange(schedule,index),updates=[];
        const reject=message=>{
          e.target.value=e.target.name==='startTime'?row.dataset.start:row.dataset.end;
          G.toast(message);
        };
        if(autoShift){
          for(let next=index+1;next<sectionEnd;next++){
            const nextStart=minutesValue(rows[next].querySelector('[name="startTime"]').value)+delta;
            const nextEnd=minutesValue(rows[next].querySelector('[name="endTime"]').value)+delta;
            if(!Number.isFinite(nextStart)||!Number.isFinite(nextEnd)||nextStart<0||nextEnd>=1440)return reject('顺延会使同段节次无效，请检查起止时间');
            updates.push({row:rows[next],start:G.time(nextStart),end:G.time(nextEnd)});
          }
        }
        if(start<0||end>=1440||start>=end)return reject('请设置有效的节次起止时间');
        row.querySelector('[name="endTime"]').value=G.time(end);
        row.dataset.start=G.time(start);row.dataset.end=G.time(end);
        for(const update of updates){
          update.row.querySelector('[name="startTime"]').value=update.start;
          update.row.querySelector('[name="endTime"]').value=update.end;
          update.row.dataset.start=update.start;update.row.dataset.end=update.end;
        }
        form.dataset.scheduleId='custom';
      }
      return;
    }
    if(form?.id!=='lesson-form')return;
    if(e.target.name==='mode')form.querySelectorAll('[data-lesson-mode]').forEach(row=>row.hidden=row.dataset.lessonMode!==e.target.value);
    if(e.target.name==='first'&&Number(form.elements.last.value)<Number(e.target.value))form.elements.last.value=e.target.value;
  });
  document.addEventListener('submit',e=>{
    if(e.target.id!=='schedule-settings')return;
    e.preventDefault();
    e.stopImmediatePropagation();
    savePeriodSchedule(e.target);
  },true);
  document.addEventListener('submit',e=>{
    const form=e.target;
    if(form.id==='lesson-form'){
      e.preventDefault();
      const f=form.elements,name=f.namedItem('name').value.trim(),day=Number(f.day.value);
      if(!name)return G.toast('请输入课程名称');
      const rows=G.courseRows(),id=form.dataset.id||'lesson-'+(typeof crypto!=='undefined'&&typeof crypto.randomUUID==='function'?crypto.randomUUID():G.newId('c'));
      const existing=rows.find(c=>c.id===id);
      const teacher=f.teacher?f.teacher.value.trim():'';
      const course={
        id,name,room:f.room.value.trim(),nodeId:f.nodeId.value,day,
        ...(teacher?{teacher}:{}),
        ...(existing?.weeksText?{weeksText:existing.weeksText}:{}),
        ...(existing?.validFrom?{validFrom:existing.validFrom}:{}),
        ...(existing?.validTo?{validTo:existing.validTo}:{}),
        ...(existing?.delivery?{delivery:existing.delivery}:{}),
      };
      if(f.mode.value==='period'){
        const first=Number(f.first.value),last=Number(f.last.value);
        if(first>last||last>G.scheduleSettings().count)return G.toast('请选择当前节次内有效的起止范围');
        Object.assign(course,{first,last});
      }else{
        const start=f.start.value,end=f.end.value;
        if(!start||!end||start>=end)return G.toast('结束时间须晚于开始时间');
        Object.assign(course,{start,end});
      }
      const idx=rows.findIndex(c=>c.id===id);
      if(idx<0)rows.push(course);else rows[idx]=course;
      delete G.state.overrides[id];
      G.syncCoursesToNative?.();
      G.close();refresh('课程已保存，空窗已更新');
    }
  });
})(window.SLOTGRID);
