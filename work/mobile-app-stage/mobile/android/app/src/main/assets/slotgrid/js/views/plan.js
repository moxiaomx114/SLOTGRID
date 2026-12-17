'use strict';
((G)=>{
  const categories=[['all','全部'],['cycle','周期任务'],['ddl','硬DDL'],['fixed','固定预约'],['habit','习惯打卡'],['errand','顺路碎片']];
  const modes=[['relaxed','松弛 50%'],['balanced','均衡 65%'],['sprint','冲刺 85%']];
  const quick=['今天好累少排一半','下午不想动','写实验报告60分再去取快递','每天背单词30分'];
  const builtinPresetIds=quick.map((_,index)=>'builtin:lazy:'+index);
  const prioRank={HIGH:0,MID:1,LOW:2};
  const auditLabels={
    QUIET_HOURS_VIOLATION:'占用静默时段',
    LUNCH_VIOLATION:'占用午休时段',
    OUT_OF_GAP:'超出可用空窗',
    COMMUTE_INSUFFICIENT:'跨楼通勤余量不足',
    CANDIDATE_OVERLAP:'候选块时间重叠',
    HARD_DEADLINE_MISSED:'晚于硬截止时间',
  };

  function auditReasons(items){
    const reasons=(Array.isArray(items)?items:[]).map(item=>{
      const code=typeof item==='string'?item:item?.code;
      if(typeof code!=='string')return '';
      return auditLabels[code]||(/^[A-Z0-9_]+$/.test(code)?code.replace(/_/g,' '):code);
    }).filter(Boolean);
    return [...new Set(reasons)];
  }

  function locationTag(e){
    const node=e.nodeId&&G.node?G.node(e.nodeId):null;
    if(node)return node.name;
    if(e.placeName)return e.placeName;
    return '跨校区';
  }

  function completeTag(e,date){
    if(G.isRecurringEventCompletedOn(e,date))return '今日已完成';
    if(e.completed)return '已完成';
    return '';
  }

  function placedTag(e,date){
    const rem=G.remaining?G.remaining(e.id,date):e.duration;
    if(rem<=0)return '已排入日程';
    if(rem<e.duration)return '部分已排';
    return '';
  }

  function pool(){
    const today=G.localTodayIso();
    const visible=G.visibleEvents?G.visibleEvents():(G.state.events||[]);
    if(G.state.filter==='habit'){
      const rules=Array.isArray(G.state.habitRules)?G.state.habitRules:[];
      const cards=rules.filter(item=>item.status!=='paused').map(item=>'<div class="event-slot habit-rule-row" data-key="'+G.esc(item.id)+'"><b>'+G.esc(item.title)+'</b><small>'+G.esc(item.frequency==='weekly'?'每周':'每天')+' · '+G.esc(({morning:'\u4e0a\u5348',afternoon:'\u4e0b\u5348',evening:'\u665a\u4e0a',any:'\u4efb\u610f'})[item.timePreference]||'\u4efb\u610f')+' · '+G.esc(String(item.durationMin))+' 分</small>'+G.btn('habit-rule-pause','暂停',item.id,'secondary')+G.btn('habit-rule-delete','删除',item.id,'text-btn danger')+'</div>').join('');
      if(cards)return cards;
    }
    const list=visible.filter(e=>G.state.filter==='all'||e.type===G.state.filter)
      .map(event=>({event,completion:completeTag(event,today)}))
      .sort((a,b)=>Number(Boolean(a.completion))-Number(Boolean(b.completion)));
    return list.map(({event:e,completion})=>{
      const status=completion||placedTag(e,today);
      const loc=locationTag(e);
      const priCls='pri-'+String(e.priority||'MID').toLowerCase();
      return '<div class="event-slot" data-key="'+G.esc(e.id)+'">'+
        '<button type="button" class="event-row event-card-btn event-'+G.esc(e.type)+'" data-action="event-edit" data-value="'+G.esc(e.id)+'">'+
          '<i></i>'+
          '<div>'+
            '<small>'+G.esc(e.typeLabel||G.types?.[e.type]||e.type)+' │ '+e.duration+' 分 │ '+G.esc(loc)+(e.ddl?' │ '+G.esc(e.ddl):'')+'</small>'+
            '<b>'+G.esc(e.title)+(status?' <em class="event-status-tag">'+G.esc(status)+'</em>':'')+'</b>'+
          '</div>'+
          '<span class="pri-tag '+priCls+'">'+G.esc(e.priority||'MID')+'</span>'+
          G.icon('chev',13)+
        '</button>'+
      '</div>';
    }).join('')||'<div class="event-pool-empty"><p>'+(visible.length
      ?'当前分类没有待排事件，可切换分类查看其他任务。'
      :'待排池为空，可直接在上方输入安排，或点右上角「手动录入 +」添加任务。')+'</p></div>';
  }

  function previewCard(){
    const prev=G.state.autoPreview;
    if(!prev)return '';
    const blocks=Array.isArray(prev.blocks)?prev.blocks:[];
    const events=G.state.events||[];
    const rows=blocks.map(b=>{
      const ev=events.find(x=>x.id===b.eventId);
      const title=ev?.title||b.title||b.eventId;
      const dur=Math.max(1,(b.endMin??(b.start+b.duration))-(b.startMin??b.start));
      const start=b.startMin??b.start;
      const end=b.endMin??(start+dur);
      const part=b.partTotal>1?' ('+b.partIndex+'/'+b.partTotal+')':'';
      return '<div class="ai-preview-row"><time>'+G.time(start)+'–'+G.time(end)+'</time><b>'+G.esc(title+part)+'</b><small>'+dur+' 分</small></div>';
    }).join('');
    const deferred=Array.isArray(prev.deferredEventIds)?prev.deferredEventIds.length:0;
    const freeMin=Number.isFinite(prev.summary?.freeRestMin)?prev.summary.freeRestMin:'—';
    const blocked=Boolean(prev.ddlLocked||prev.auditErrors?.length);
    const reasons=auditReasons(prev.auditErrors);
    const auditWarn=blocked?'<div class="ai-preview-warn" role="status">Tier 3 审计已拦截'+(reasons.length?' · '+G.esc(reasons.join('、')):'')+'</div>':'';
    return '<div class="ai-preview-card" data-key="ai-preview">'+
      '<div class="line"><div><div class="eyebrow">// AI SCHEDULE PREVIEW · 待确认</div><b>'+G.esc(prev.date)+' 拟排入 '+blocks.length+' 块</b></div><small>留白 '+freeMin+' 分'+(deferred?' · 延后 '+deferred+' 项':'')+'</small></div>'+
      (prev.nowMin!=null?'<p class="muted-note">已按当前本机时间 '+G.time(prev.nowMin)+' 自动过滤已过时段，不会排到过去。</p>':'')+
      auditWarn+
      (rows?'<div class="ai-preview-list">'+rows+'</div>':'<p class="muted-note">当前目标日后续没有足够长的可用空窗，或所有待排事件已排入日程。</p>')+
      '<div class="ai-preview-actions">'+
        (blocks.length&&!blocked?G.btn('auto-commit','确认写入日程安排','','secondary'):'')+
        G.btn('auto-cancel',blocks.length?'放弃本次方案':'关闭预览','','secondary')+
      '</div></div>';
  }

  function reviewBanner(){
    const r=G.state.reviewReport;
    if(!r)return '';
    const hasWarn=Array.isArray(r.issues)&&r.issues.length>0;
    return '<div class="ai-review-banner'+(hasWarn?' warn':'')+'">'+
      '<small>READ-ONLY AUDIT · '+G.esc(r.date||'')+'（未修改日程）</small>'+
      '<p>'+G.esc(r.summary||'')+'</p></div>';
  }

  function pendingRunBanner(){
    const pending=(G.state.runSummaries||[]).filter(item=>item.payload?.status==='awaiting_confirm'
      ||(Array.isArray(item.payload?.proposals)&&item.payload.proposals.some(proposal=>proposal.status==='pending')));
    if(!pending.length)return '';
    const label=pending.length+' 条待确认任务'+(pending.some(item=>item.payload?.kind==='sandbox')?' · 排程预案':' · 协同提案');
    const runId=pending[0].runId;
    return '<div class="sg-v260-queue"><i class="sg-v260-flag" aria-hidden="true"></i><b>'+G.esc(label)+'</b>'+G.btn('run-open-confirm','查看',runId,'secondary')+
      G.btn('run-confirm','确认',runId,'secondary')+G.btn('run-reject','拒绝',runId,'text-btn danger')+'</div>';
  }

  function presetItems(){
    const records=Array.isArray(G.state.planPresets)?G.state.planPresets:[];
    if(records.length)return records;
    const custom=Array.isArray(G.state.phrases?.suggest)?G.state.phrases.suggest:[];
    return [...quick.map((text,index)=>({id:builtinPresetIds[index],kind:'lazy',text,builtin:true,deleted:(G.state.deletedBuiltinPhrases?.suggest||[]).includes(text)})),
      ...custom.map((text,index)=>({id:'local:'+index,kind:'lazy',text,builtin:false,deleted:false}))];
  }

  function presetManagement(items,editingId){
    const rows=items.filter(item=>!item.deleted||item.builtin).map(item=>'<div class="preset-manage-row" data-preset-id="'+G.esc(item.id)+'">'+
      '<span class="preset-manage-text">'+G.esc(item.text)+(item.deleted?'<small>已隐藏</small>':'')+'</span>'+
      G.btn('preset-edit','编辑',item.id,'text-btn')+G.btn('preset-delete',item.deleted?'恢复':'删除',item.id,item.deleted?'text-btn':'text-btn danger')+
      (editingId===item.id?'<form class="preset-edit-form" data-preset-id="'+G.esc(item.id)+'"><label class="visually-hidden" for="preset-edit-input">编辑预设文本</label><input id="preset-edit-input" name="text" maxlength="80" required value="'+G.esc(item.text)+'"><button type="submit" class="secondary">保存</button></form>':'')+
      '</div>').join('');
    return '<form class="preset-add-form"><label class="visually-hidden" for="preset-add-input">新增预设短语</label><input id="preset-add-input" name="text" maxlength="80" required placeholder="输入 1–80 字短语"><button type="submit" class="secondary">新增</button></form>'+
      rows+(items.some(item=>item.builtin)?G.btn('preset-restore','恢复默认','','text-btn'):'');
  }

  function refreshPresets(){
    G.render();
    const manager=document.querySelector('#overlay .preset-manager');
    if(manager)G.patchHTML(manager,presetManagement(presetItems()));
  }

  function presetControl(){
    const all=presetItems(),visible=all.filter(item=>!item.deleted);
    const presets=visible.map(item=>'<button type="button" class="preset-chip" data-action="agent-suggest" data-value="'+G.esc(item.text)+'">'+G.esc(item.text)+'</button>').join('');
    const empty=visible.length?'':'<div class="preset-empty">暂无快捷指令，直接写下安排 <span>│</span> '+G.btn('preset-restore','恢复默认','','text-btn')+'</div>';
    return '<div class="preset-area">'+(visible.length?'<div class="preset-grid">'+presets+'</div>':empty)+'</div>';
  }

  function manualDrawer(){
    if(!G.state.manual)return '';
    return '<section class="manual-drawer"><div class="eyebrow">手动新建事件</div><div class="manual-fields-stack">'+
      '<div class="row manual-fields"><input id="manual-title" placeholder="事件名称"><select id="manual-type"><option value="cycle">周期任务</option><option value="ddl">硬DDL</option><option value="fixed">固定预约</option><option value="habit">习惯打卡</option><option value="errand">顺路碎片</option></select><input id="manual-duration" type="number" value="30" min="5" max="480" aria-label="事件时长"></div>'+
      '<div id="manual-habit-fields" class="row manual-fields" hidden><select id="manual-frequency" aria-label="频率"><option value="daily">每天</option><option value="weekly">每周</option></select><select id="manual-time-preference" aria-label="时段偏好"><option value="any">任意时段</option><option value="morning">上午</option><option value="afternoon">下午</option><option value="evening">晚上</option></select></div>'+
      '<div class="row manual-fields"><select id="manual-priority" aria-label="重要度"><option value="HIGH">高优 HIGH</option><option value="MID" selected>常规 MID</option><option value="LOW">低优 LOW</option></select><select id="manual-node" aria-label="地点">'+G.nodeOptions('',true)+'</select>'+G.btn('manual-add','加入待排','','secondary')+'</div></div></section>';
  }

  function agentCapsule(){
    const result=G.state.agentResult;
    const phases=result?.stages||[];
    const progress=Array.isArray(G.state.agentStageEvents)?G.state.agentStageEvents:[];
    const definitions=[
      {agent:'Orchestrator',code:'ROUTER',name:'路由'},
      {agent:'Structurer',code:'STRUCT',name:'结构'},
      {agent:'Planner',code:'PLAN',name:'排程'},
      {agent:'Zero-Memory Auditor',code:'AUDIT',name:'审计'},
    ];
    const revisionPresent=progress.some(item=>item.stage?.agent==='Controlled Revision')
      ||phases.some(item=>item.agent==='Controlled Revision');
    if(revisionPresent)definitions.push({agent:'Controlled Revision',code:'REV',name:'修订'});
    const capsule=definitions.map((definition,index)=>{
      const stage=progress.slice().reverse().find(item=>item.stage?.agent===definition.agent)?.stage
        ||phases.slice().reverse().find(item=>item.agent===definition.agent);
      const status=String(stage?.status||'');
      const running=status==='running'||progress.slice().reverse().find(item=>item.stage?.agent===definition.agent)?.type==='stage_started';
      const outcome=status.toLowerCase().replace(/[\s-]+/g,'_');
      const blocked=stage?.earlyReturn===true||stage?.early_return===true||stage?.earlyExit===true||stage?.early_exit===true||['early_exit','early_return','partial','incomplete','audit_failed','audit_rejected','blocked','failed','error','rejected','cancelled','stopped','interrupted','timeout'].includes(outcome);
      const passed=definition.agent==='Zero-Memory Auditor'&&['pass','ok','passed','success','succeeded','completed'].includes(outcome);
      const complete=Boolean(stage)&&!running&&status!=='requested'&&!blocked;
      const state=running?'is-running':status==='skipped'?'is-skipped':status==='idle'?'is-idle':passed?'is-pass':blocked?'is-blocked':complete?'is-complete':status==='requested'?'is-requested':'is-pending';
      const duration=Number.isFinite(stage?.durationMs)?'<small class="agent-stage-duration">'+Math.round(stage.durationMs)+' ms</small>':'<small class="agent-stage-duration">'+(status==='requested'?'待回传':'待执行')+'</small>';
      const summary=complete&&stage?.summary?'<small class="agent-stage-summary" title="'+G.esc(stage.summary)+'">'+G.esc(stage.summary)+'</small>':'';
      return '<span class="agent-stage '+state+'" data-agent="'+G.esc(definition.agent)+'"><b>'+String(index+1).padStart(2,'0')+' '+definition.code+'</b><i>'+definition.name+'</i>'+duration+summary+'</span>';
    }).join('');
    const current=progress.slice().reverse().find(item=>item.type==='stage_started')?.stage;
    const source=result?.mode==='mobile_llm'?'LLM':result?.mode==='desktop_gateway'&&!result?.fallbackReason?'GATEWAY'
      :result?.mode==='local_fallback'?'LOCAL':current?.engine?.toLowerCase().includes('gateway')?'GATEWAY'
        :current?.engine==='deterministic'?'LOCAL':current?.engine==='llm'?'LLM':'LOCAL';
    const stateLabel=G.state.agentBusy?(source?'处理中':'PROCESSING'):'READY';
    const presetCount=presetItems().filter(item=>!item.deleted).length;
    const rationale=result?.rationale||'输入任务、习惯或今日安排指令，预览经审计后再落盘。';
    const detail=G.state.agentDetailsOpen?'<div class="agent-trace-detail">'+(phases.length?phases.map(stage=>'<div class="agent-trace-row"><b>'+G.esc(stage.label||stage.agent)+'</b><span>'+G.esc(stage.summary||'')+'</span><small>'+G.esc(stage.engine||'')+(stage.model?' │ '+G.esc(stage.model):'')+(Number.isFinite(stage.durationMs)?' │ '+Math.round(stage.durationMs)+' ms':'')+(stage.auditCodes?.length?' │ '+G.esc(stage.auditCodes.map(code=>code==='Controlled Revision'?'待回传':code).join(', ')):'')+(stage.status==='requested'?' │ 待回传':'')+'</small></div>').join(''):'<p class="muted-note">暂无智能体追踪记录。</p>')+
      (result?.runId?G.btn('run-record','查看本次记录',result.runId,'text-btn'):'')+G.btn('review','一键只读体检','','text-btn')+reviewBanner()+'</div>':'';
    const noEvent=G.state.agentBusy&&!progress.length;
    const manageLabel=presetCount?'管理预设 · '+presetCount:'添加预设 +';
    const telemetry='<div class="agent-telemetry"><span class="agent-engine '+(G.state.agentBusy?'is-busy':'')+'"><i></i>'+stateLabel+(source?' │ '+source:'')+'</span>'+G.btn('preset-manage',manageLabel,'','agent-manage')+'</div>';
    const showStages=G.state.agentBusy||result||G.state.agentDetailsOpen;
    const trace='<section class="agent-trace '+(showStages?'is-open':'')+(noEvent?' no-stage-event':'')+'">'+
      '<i class="agent-audit-sweep" aria-hidden="true"></i><i class="agent-audit-lock" aria-hidden="true"></i>'+
      '<button type="button" class="agent-capsule" data-action="agent-toggle-details" aria-expanded="'+Boolean(G.state.agentDetailsOpen)+'">'+
      '<span class="agent-stage-list"><i class="agent-bus-rail" aria-hidden="true"></i>'+
      (showStages?capsule:'<span class="agent-standby">01 ROUTER / 02 STRUCT / 03 PLAN / 04 AUDIT · 待机</span>')+'</span>'+
      '<span class="agent-caret" aria-hidden="true">'+(G.state.agentDetailsOpen?'⌃':'⌄')+'</span></button>'+
      (showStages?'<p class="agent-rationale">'+G.esc(rationale)+'</p>':'')+
      (G.state.agentDetailsOpen?detail:'')+'</section>';
    return {telemetry,trace};
  }

  function agentPreviewCard(){
    const result=G.state.agentResult;
    if(!result)return '';
    if(result.clarifyQuestion||result.clarifyOptions?.length){
      const options=(result.clarifyOptions||[]).map((item,index)=>G.btn('agent-clarify',item.label,String(index),'secondary')).join('');
      return '<section class="agent-clarify-card"><b>'+G.esc(result.clarifyQuestion||'请选择一种明确指令')+'</b><div>'+options+'</div>'+G.btn('agent-cancel','取消','','text-btn')+'</section>';
    }
    const preview=result.preview,events=Array.isArray(preview.events)?preview.events:[];
    if(preview.deletePreview){
      const deletion=preview.deletePreview,groups=deletion.items||{},labels={events:'待办',habit_rules:'习惯规则',blocks:'排程积木'};
      const rows=Object.entries(groups).map(([key,items])=>{const list=Array.isArray(items)?items:[],row=item=>'<div class="agent-preview-row"><b>'+G.esc(item.title||item.id)+'</b><small>'+G.esc(item.date||'')+'</small></div>';return list.length?'<section class="delete-preview-group"><b>'+labels[key]+' · '+list.length+' 项</b>'+list.slice(0,4).map(row).join('')+(list.length>4?'<details><summary>展开其余 '+(list.length-4)+' 项</summary>'+list.slice(4).map(row).join('')+'</details>':'')+'</section>':'';}).join('');
      const pausing=deletion.action==='pause',verb=pausing?'暂停':'删除';
      return '<section class="agent-preview-card delete-preview-card'+(pausing?' is-pause':'')+'"><div class="agent-preview-tab">// 受控变更预览</div>'+(deletion.high_risk_batch?'<div class="delete-risk" role="alert">批量'+verb+'警示 · 将变更 '+deletion.total_count+' 项</div>':'')+'<b>确认'+verb+' '+deletion.total_count+' 项</b>'+rows+'<small>'+G.esc(deletion.protected_note)+'</small><div class="agent-preview-actions">'+G.btn('agent-confirm','确认'+verb+' '+deletion.total_count+' 项（可一键撤销） →','',pausing?'secondary':'delete-confirm')+G.btn('agent-cancel','取消','','secondary')+'</div></section>';
    }
    const habits=Array.isArray(preview.habitRules)?preview.habitRules:[];
    const blocks=Array.isArray(preview.blocks)?preview.blocks:[];
    const adjustments=Array.isArray(preview.adjustments)?preview.adjustments:[];
    const eventById=new Map(events.map(item=>[item.id,item]));
    const blockRows=blocks.map(block=>{
      const event=eventById.get(block.eventId||block.event_ref)||{};
      const start=block.startMin??block.start_min,end=block.endMin??block.end_min;
      const when=Number.isFinite(start)&&Number.isFinite(end)?G.time(start)+'–'+G.time(end)+' · ':'';
      return '<div class="agent-preview-row"><b>'+G.esc(event.title||block.title||block.event_ref||'今日排程')+'</b><small>'+when+G.esc(block.date||'')+'</small></div>';
    }).join('');
    const eventRows=events.map(event=>'<div class="agent-preview-row"><b>'+G.esc(event.title||'新任务')+'</b><small>'+G.esc(String(event.durationMin??event.duration_min??event.duration??'—'))+' 分钟 · 待排</small></div>').join('');
    const habitRows=habits.map(rule=>'<div class="agent-preview-row"><b>'+G.esc(rule.title||'新习惯')+'</b><small>'+G.esc(String(rule.durationMin||'—'))+' 分钟 · 长期习惯</small></div>').join('')+
      (preview.skipInstance?'<div class="agent-preview-row"><b>'+G.esc(preview.skipInstance.title||preview.skipInstance.ruleId||'今日习惯')+'</b><small>仅跳过今天</small></div>':'');
    const adjustmentRows=adjustments.map(item=>'<div class="agent-preview-row"><b>调整现有排程</b><small>'+G.esc(item.detail||item.kind||item.date||'排程变更')+'</small></div>').join('');
    const audit=result.audit?.passed?'审计通过':'Tier 3 审计拦截';
    const reasons=auditReasons(result.audit?.issues);
    const confirmable=result.audit?.passed&&result.status!=='audit_blocked'&&preview.needsConfirm;
    const intent=result.intent?.intent||result.intent;
    const confirmLabel=intent==='skip_today'?'确认今天跳过':intent==='upsert_habit_rule'?'确认添加习惯':'确认采纳并落盘';
    const freeRest=Number.isFinite(preview.freeRestMin)?'<div><small>剩余留白</small><strong>'+Math.round(preview.freeRestMin)+'</strong><i>MIN</i></div>':'';
    const elapsed=Number.isFinite(result.elapsedMs)?'<div><small>总耗时</small><strong>'+(result.elapsedMs>=1000?(result.elapsedMs/1000).toFixed(1):Math.round(result.elapsedMs))+'</strong><i>'+(result.elapsedMs>=1000?'SEC':'MS')+'</i></div>':'';
    const manuscript=(Array.isArray(result.stages)?result.stages:[]).map((stage,index)=>{
      const state=stage.status==='requested'?'待回传':stage.status==='pass'?'通过':stage.status==='blocked'?'拦截':stage.status||'完成';
      const codes=Array.isArray(stage.auditCodes)?stage.auditCodes.map(code=>code==='Controlled Revision'&&stage.status==='requested'?'待回传':code).join(' │ '):'';
      return '<div class="agent-manuscript-row"><span class="agent-manuscript-index">'+String(index+1).padStart(2,'0')+'</span><div><b>'+G.esc(stage.label||stage.agent)+'</b><small>'+G.esc(state)+' │ '+G.esc(stage.engine||'未知引擎')+(stage.model?' │ '+G.esc(stage.model):'')+(Number.isFinite(stage.durationMs)?' │ '+Math.round(stage.durationMs)+' ms':'')+'</small><p>'+G.esc(stage.summary||'')+(codes?' │ '+G.esc(codes):'')+'</p></div></div>';
    }).join('');
    return '<div class="agent-preview-card'+(G.state.agentCommitFlash?' is-committed':'')+'"><div class="agent-preview-tab">// PLAN REVIEW │ 排程预览</div><div class="agent-preview-head"><b>'+G.esc(audit)+'</b></div>'+
      '<div class="agent-preview-metrics"><div><small>拟排块数</small><strong>'+blocks.length+'</strong><i>BLOCKS</i></div>'+freeRest+elapsed+'</div>'+
      (result.audit?.passed===false?'<div class="agent-audit-warning" role="status"><i></i>'+G.esc(reasons.join('、')||'请检查排程约束')+'</div>':'')+
      (eventRows||habitRows||blockRows||adjustmentRows?'<div class="agent-preview-list">'+eventRows+habitRows+blockRows+adjustmentRows+'</div>':'<p class="muted-note">本次没有需要新增或调整的内容。</p>')+
      (manuscript?'<div class="agent-manuscript">'+manuscript+'</div>':'')+
      '<div class="agent-preview-actions">'+(confirmable?G.btn('agent-confirm',confirmLabel,'','secondary'):'')+G.btn('agent-cancel',confirmable?'取消':'关闭','','secondary')+'</div></div>';
  }

  function habitCards(){
    const entries=Array.isArray(G.state.todayHabits)?G.state.todayHabits:[];
    if(!entries.length)return '';
    return '<section class="today-habits"><div class="line"><b>今日习惯</b><small>'+entries.length+' 项</small></div>'+entries.map(item=>{
      const completed=item.status==='done',skipped=item.status==='skipped';
      return '<div class="today-habit-row"><div><b>'+G.esc(item.title)+'</b><small>'+G.esc(String(item.durationMin||'—'))+' 分钟'+(completed?' · 已打卡':skipped?' · 今天已跳过':'')+'</small></div>'+
        G.btn('habit-done',completed?'已打卡':'打卡',item.id,completed?'selected':'secondary')+
        G.btn('habit-skip',skipped?'已跳过':'今天跳过',item.id,skipped?'selected':'secondary')+'</div>';
    }).join('')+'</section>';
  }

  function commitFeedback(){
    const feedback=G.state.agentCommitFeedback;
    if(!feedback)return '';
    return '<div class="agent-commit-feedback"><span>已落盘</span><span>·</span>'+G.btn('goto-scheduled-date','去课表查看',feedback.date||'','text-btn')+
      '<span>|</span>'+G.btn('agent-undo','撤回本次',feedback.batchId||feedback.opId||'','text-btn danger')+'</div>';
  }

  function manualEntry(){
    const agent=agentCapsule();
    const heading=typeof G.heading==='function'
      ?G.heading('03 PLAN','智能体规划',G.btn('manual-toggle','手动录入 +','','tertiary'))
      :'<div class="view-head" data-module="PLAN"><div class="eyebrow">// 03 PLAN</div><div class="line"><h2>智能体规划</h2>'+G.btn('manual-toggle','手动录入 +','','tertiary')+'</div></div>';
    return heading+
      '<section class="plan-command hero corners">'+agent.telemetry+pendingRunBanner()+
      '<label class="visually-hidden" for="agent-command-input">输入任务、习惯或排程指令</label><textarea id="agent-command-input" rows="2" placeholder="写下今天的任务、习惯或安排…">'+G.esc(G.state.agentCommandText||'')+'</textarea>'+presetControl()+
      '<button type="button" class="agent-submit" data-action="agent-dispatch"'+(G.state.agentBusy?' disabled':'')+'>'+(G.state.agentBusy?'处理中…':'生成排程预览 →')+'</button>'+agent.trace+manualDrawer()+'</section>';
  }

  async function resolveRun(runId,action){
    const run=(G.state.runSummaries||[]).find(item=>item.runId===runId),payload=run?.payload||{};
    if(!window.ReactNativeWebView||!G.nativeCall)return G.toast('连接电脑后可确认协同提案');
    try{
      const result=await G.nativeCall('patchRunV2',{runId,action,expectedRevision:Number(payload.revision||run.revision||0)});
      const updated=result.run;
      if(run&&updated)run.payload={...run.payload,...updated};
      G.render();G.toast(action==='cancel'?'已请求停止':'提案状态已更新');
    }catch(error){
      if(error.message?.includes('409')){const fresh=await G.nativeCall('listRunsV2',{status:'awaiting_confirm'}).catch(()=>null);if(fresh?.items)G.state.runSummaries=fresh.items.map(item=>({runId:item.id,revision:item.revision,payload:item}));G.render();G.toast('任务版本已更新，请刷新后重新选择');return;}
      G.toast(error.message||'任务请求暂不可用');
    }
  }

  async function openRunConfirmation(runId){
    const run=(G.state.runSummaries||[]).find(item=>item.runId===runId),payload=run?.payload||{};
    const proposals=Array.isArray(payload.proposals)?payload.proposals:[];
    const status=payload.status==='awaiting_confirm'?'<b>待确认预案</b>':'待确认提案';
    const body='<p>'+status+' · '+G.esc(payload.summary||payload.kind||'桌面协同结果')+'</p>'+proposals.map(item=>'<div class="sg-v260-row"><span>'+G.esc(item.title||item.proposalId||'协同提案')+'</span><span>'+G.esc(item.status||'pending')+'</span></div>').join('')+
      (window.ReactNativeWebView?G.btn('run-confirm','确认采纳',runId,'primary')+G.btn('run-reject','拒绝预案',runId,'text-btn'):'<p class="muted-note">连接电脑后可确认</p>');
    G.sheet('RUN SUMMARY',runId||'协同预案',body);
  }

  async function openRunRecord(runId){
    if(!window.ReactNativeWebView||!G.nativeCall)return G.toast('连接电脑后可查看运行轨迹');
    try{const response=await G.nativeCall('getRunV2',{runId}),events=response.events?.items||[];
      const body=events.map((event,index)=>'<div class="sg-v260-row"><b>0'+(index+1)+' · '+G.esc(event.phase||event.eventType||'运行步骤')+'</b><span>'+G.esc(event.summary||event.status||'')+'</span></div>').join('')||'<p>暂无运行步骤记录</p>';
      G.sheet('SOP TRACE',runId,body);
    }catch(error){G.toast(error.message||'运行记录暂不可用');}
  }

  async function openConflictCompareV2(){
    if(!window.ReactNativeWebView||!G.nativeCall)return G.toast('连接电脑后可加载同步冲突');
    try{
      const response=await G.nativeCall('listV2Conflicts',{}),items=response.items||[];G.state.v2Conflicts=items;
      if(!items.length)return G.toast('当前没有待处理冲突');
      const conflict=items[0],current=conflict.currentPayload||{},incoming=conflict.incomingPayload||{};
      const side=(title,payload,deleted)=>'<section><b>'+title+(deleted?' · 已删除':'')+'</b><pre>'+G.esc(JSON.stringify(payload,null,2))+'</pre></section>';
      const body='<p>当前 revision '+G.esc(String(conflict.currentRevision))+' · 设备 '+G.esc(conflict.actorDeviceId||'未知')+'</p>'+side('桌面端',current,conflict.currentDeleted)+side('手机端',incoming,conflict.incomingDeleted)+
        '<label>人工合并 JSON<textarea data-v2-merge-json rows="8">'+G.esc(JSON.stringify(current,null,2))+'</textarea></label>'+G.btn('conflict-resolve','保留桌面端',conflict.conflictId+'|keep_current','secondary')+G.btn('conflict-resolve','采用手机端',conflict.conflictId+'|apply_incoming','secondary')+G.btn('conflict-resolve','提交合并内容',conflict.conflictId+'|use_merged','secondary');
      G.state.activeV2Conflict=conflict;G.sheet('V2 CONFLICT',conflict.entityId,body);
    }catch(error){G.toast(error.message||'冲突列表加载失败');}
  }

  async function openConflictCompare(){
    if(!window.ReactNativeWebView||!G.nativeCall)return G.toast('连接电脑后可加载同步冲突');
    try{
      const response=await G.nativeCall('listV2Conflicts',{}),items=response.items||[];G.state.v2Conflicts=items;
      if(!items.length)return G.toast('当前没有待处理冲突');
      const conflict=items[0],stamp=conflict.updatedAt||'';
      const pair=(label,payload,deleted)=>'<section><b>'+label+(deleted?' · 已删除':'')+'</b><small>'+G.esc(conflict.campusId||'跨校区')+' · 修订 '+G.esc(String(label==='桌面端'?conflict.currentRevision:conflict.expectedRevision))+' · '+G.esc(stamp)+'</small><pre>'+G.esc(JSON.stringify(payload||{},null,2))+'</pre></section>';
      const body='<div class="sg-v260-row">'+pair('桌面端',conflict.currentPayload,conflict.currentDeleted)+pair('手机端',conflict.incomingPayload,conflict.incomingDeleted)+'</div>'+G.btn('conflict-resolve','保留桌面端',conflict.conflictId+'|keep_current','secondary')+G.btn('conflict-resolve','保留手机端',conflict.conflictId+'|apply_incoming','secondary');
      G.state.activeV2Conflict=conflict;G.sheet('V2 CONFLICT',conflict.entityId,body);
    }catch(error){G.toast(error.message||'冲突列表加载失败');}
  }

  G.views.plan=()=>{
    const s=G.state;
    const events=G.visibleEvents?G.visibleEvents():(s.events||[]),date=G.localTodayIso();
    const pending=s.filter==='habit'?(s.habitRules||[]).filter(rule=>rule.status==='active').length:events.filter(event=>(s.filter==='all'||event.type===s.filter)&&!completeTag(event,date)
      &&(G.remaining?G.remaining(event.id,date):event.duration)>0).length;
    const todayToolbar='<section class="today-scheduler"><div class="today-scheduler-toolbar"><b>今日排程强度</b><button type="button" class="today-plan-button" data-action="auto">离线快排 →</button></div>'+G.segment('pressure',modes,s.pressure)+previewCard()+'</section>';
    const strategy=s.planTab==='strategy';
    const tabs='<nav class="plan-subtabs" aria-label="规划内容">'+
      [['todo','待办与习惯'],['strategy','排程策略']].map(([id,title])=>
        '<button type="button" data-action="plan-tab" data-value="'+id+'" aria-pressed="'+(strategy===(id==='strategy'))+'" aria-controls="plan-'+id+'">'+title+'</button>'
      ).join('')+'</nav>';
    return '<main class="plan-v210">'+manualEntry()+
      '<section class="agent-result-section">'+agentPreviewCard()+commitFeedback()+'</section>'+
      tabs+'<section class="plan-today-section" id="plan-strategy"'+(strategy?'':' hidden')+'>'+todayToolbar+'</section>'+
      '<section class="plan-today-section" id="plan-todo"'+(strategy?' hidden':'')+'>'+habitCards()+
      '<section class="section plan-event-pool"><div class="line"><div><b>待排事件池</b><small>│ '+pending+'</small></div></div><div class="chips">'+categories.map(([id,v])=>G.btn('filter',v,id,id===s.filter?'selected':'chip')).join('')+'</div><div class="event-pool-list">'+pool()+'</div></section></section></main>';
  };

  function buildStandalonePreview(){
    const curWeek=G.currentTermWeek(),todayDay=G.todayWeekday();
    const date=G.dateForWeekDay(curWeek,todayDay),nowMin=G.nowMinutes();
    const threshold=G.state.threshold||25;
    const rawGaps=G.gaps(todayDay,curWeek);
    const manualToday=(G.state.placed||[]).filter(p=>p.date===date&&p.source!=='auto');
    // Build future spaces excluding manual blocks
    const futureSpaces=[];
    for(const g of rawGaps){
      const blocks=manualToday.filter(p=>p.start>=g.startMin&&p.start<g.endMin).sort((a,b)=>a.start-b.start);
      let cursor=Math.max(g.startMin,nowMin);
      for(const b of blocks){
        if(b.start>cursor&&b.start-cursor>=threshold)futureSpaces.push({gapId:g.id,start:cursor,end:b.start});
        cursor=Math.max(cursor,b.start+b.duration);
      }
      if(g.endMin>cursor&&g.endMin-cursor>=threshold)futureSpaces.push({gapId:g.id,start:cursor,end:g.endMin});
    }
    const visible=(G.visibleEvents?G.visibleEvents():G.state.events||[])
      .filter(e=>!completeTag(e,date))
      .sort((a,b)=>(prioRank[a.priority]??1)-(prioRank[b.priority]??1));
    const alreadyManualMin=new Map();
    for(const b of manualToday)alreadyManualMin.set(b.eventId,(alreadyManualMin.get(b.eventId)||0)+b.duration);
    const capRatio=G.state.pressure==='relaxed'?0.5:G.state.pressure==='sprint'?0.85:0.65;
    const totalFree=futureSpaces.reduce((sum,sp)=>sum+(sp.end-sp.start),0);
    const budget=Math.floor(totalFree*capRatio);
    let used=0;
    const blocks=[],deferredEventIds=[];
    const cursors=futureSpaces.map(sp=>({...sp}));
    for(const ev of visible){
      let rem=Math.max(0,(ev.duration||30)-(alreadyManualMin.get(ev.id)||0));
      if(rem<=0)continue;
      if(used+rem>budget&&ev.type!=='ddl'&&ev.type!=='fixed'){deferredEventIds.push(ev.id);continue;}
      const evBlocks=[];
      for(const sp of cursors){
        if(rem<=0)break;
        const avail=sp.end-sp.start;
        if(avail<15)continue;
        const take=Math.min(rem,avail);
        evBlocks.push({id:ev.id+'-'+date+'-'+sp.start,eventId:ev.id,title:ev.title,date,gapId:sp.gapId,startMin:sp.start,endMin:sp.start+take,start:sp.start,duration:take,source:'auto'});
        sp.start+=take;
        rem-=take;
        used+=take;
      }
      evBlocks.forEach((b,idx)=>{b.partIndex=idx+1;b.partTotal=evBlocks.length;blocks.push(b);});
      if(rem>0)deferredEventIds.push(ev.id);
    }
    return {
      previewId:G.newId('prev'),
      dryRun:true,
      date,
      nowMin,
      blocks,
      deferredEventIds,
      summary:{totalUsableMin:totalFree,plannedMin:used,freeRestMin:Math.max(0,totalFree-used)},
      auditErrors:[],
    };
  }

  function openEventEditor(id){
    const ev=(G.state.events||[]).find(e=>e.id===id);
    if(!ev)return;
    const cred=ev.credential||'普通任务';
    G.sheet('EVENT / EDIT','编辑待排事件',
      '<form id="event-edit-form" class="editor-form" data-id="'+G.esc(ev.id)+'">'+
        '<label>事件名称<input name="title" required maxlength="60" value="'+G.esc(ev.title)+'"></label>'+
        '<div class="field-grid">'+
          '<label>任务类型<select name="type">'+
            [['cycle','周期任务'],['ddl','硬DDL'],['fixed','固定预约'],['habit','习惯打卡'],['errand','顺路碎片']].map(([k,v])=>'<option value="'+k+'"'+(ev.type===k?' selected':'')+'>'+v+'</option>').join('')+
          '</select></label>'+
          '<label>预计办理时长（分）<input name="duration" type="number" required min="5" max="480" step="5" value="'+(ev.handleMin||ev.duration||30)+'"></label>'+
        '</div>'+
        '<div class="field-grid">'+
          '<label>重要度<select name="priority">'+
            [['HIGH','HIGH · 高优优先排入'],['MID','MID · 常规'],['LOW','LOW · 空闲再排']].map(([k,v])=>'<option value="'+k+'"'+(ev.priority===k?' selected':'')+'>'+v+'</option>').join('')+
          '</select></label>'+
          '<label>截止 / 时间备注<input name="ddl" maxlength="32" placeholder="如：今晚 23:00" value="'+G.esc(ev.ddl||'')+'"></label>'+
        '</div>'+
        '<label>所属地点（不选则跨校区共享）<select name="nodeId">'+G.nodeOptions(ev.nodeId||'',true)+'</select></label>'+
        '<div class="field-grid">'+
          '<label>凭证类型<select name="credential">'+
            ['普通任务','取件码','取餐码','预约号'].map(v=>'<option value="'+v+'"'+(cred===v?' selected':'')+'>'+v+'</option>').join('')+
          '</select></label>'+
          '<label>取件/预约码（可选）<input name="pickupCode" maxlength="32" placeholder="如：4-2-3081" value="'+G.esc(ev.pickupCode||'')+'"></label>'+
        '</div>'+
        '<label>备注（可选）<input name="note" maxlength="60" placeholder="如：货架 4 排" value="'+G.esc(ev.note||'')+'"></label>'+
        '<button type="submit" class="primary">保存修改</button>'+
        G.btn('event-delete','删除事件',ev.id,'text-btn danger')+
      '</form>');
  }

  async function savePresetText(id,text){
    const normalized=String(text||'').trim().replace(/\s+/g,' '),characters=Array.from(normalized).length;
    if(characters<1||characters>80)throw new Error('预设文本需为 1–80 字。');
    const items=presetItems();
    if(items.some(item=>item.id!==id&&item.kind==='lazy'&&String(item.text).trim().replace(/\s+/g,' ')===normalized))throw new Error('该分类已有相同预设。');
    if(window.ReactNativeWebView&&G.nativeCall){
      const result=await G.nativeCall('savePresetPhrase',{id:id?.startsWith('local:')?undefined:id,kind:'lazy',text:normalized});
      if(!Array.isArray(result?.items))throw new Error('原生端未确认预设保存结果。');
      G.state.planPresets=result.items;
    }else{
      const current=items.filter(item=>!item.deleted);
      if(id){G.state.planPresets=current.map(item=>item.id===id?{...item,text:normalized,deleted:false}:item);}
      else G.state.planPresets=[...current,{id:G.newId('preset'),kind:'lazy',text:normalized,builtin:false,deleted:false}];
      if(!G.state.phrases)G.state.phrases={incident:[],suggest:[]};
      G.state.phrases.suggest=G.state.planPresets.filter(item=>!item.builtin&&!item.deleted).map(item=>item.text);
    }
    refreshPresets();
  }

  document.addEventListener('submit',e=>{
    const presetForm=e.target;
    if(presetForm.matches?.('.preset-add-form,.preset-edit-form')){
      e.preventDefault();
      const id=presetForm.dataset.presetId||null,value=presetForm.elements.text.value;
      savePresetText(id,value).then(()=>presetForm.reset?.()).catch(error=>G.toast(error.message||'预设保存失败'));
      return;
    }
    const form=e.target;if(form.id!=='event-edit-form')return;e.preventDefault();
    const f=form.elements,id=form.dataset.id;
    const old=(G.state.events||[]).find(x=>x.id===id);
    if(!old)return;
    const title=f.title.value.trim();
    if(!title)return G.toast('请填写事件名称');
    const type=f.type.value;
    const duration=Math.max(5,Math.min(480,Math.round(+f.duration.value||30)));
    const priority=['HIGH','MID','LOW'].includes(f.priority.value)?f.priority.value:'MID';
    const nodeId=f.nodeId.value||null;
    const node=nodeId&&G.node?G.node(nodeId):null;
    const updated={
      ...old,
      title,
      type,
      typeLabel:G.types?.[type]||type,
      duration,
      handleMin:duration,
      units:Math.max(1,Math.ceil(duration/20)),
      priority,
      ddl:f.ddl.value.trim(),
      nodeId,
      campusId:nodeId?(G.state.campus?.id||null):null,
      placeName:node?node.name:'',
      credential:f.credential.value||'普通任务',
      pickupCode:f.pickupCode.value.trim()||null,
      note:f.note.value.trim(),
    };
    return G.saveRouteEvent(updated,{closeSheet:true,toast:'事件已更新'});
  });

  document.addEventListener('input',event=>{
    if(event.target?.id==='agent-command-input'){
      G.state.agentCommandText=event.target.value;
      event.target.style.height='auto';
      event.target.style.height=Math.max(76,event.target.scrollHeight)+'px';
    }
  });

  const onAgentStageEvent=event=>{
    const detail=event.detail;
    if(!detail||!['stage_started','stage_completed'].includes(detail.type)||!detail.stage?.agent)return;
    const progress=Array.isArray(G.state.agentStageEvents)?[...G.state.agentStageEvents]:[];
    const entry={type:detail.type,stage:detail.stage};
    if(detail.type==='stage_started')progress.push(entry);
    else{
      const pendingIndex=progress.map(item=>item.stage?.agent).lastIndexOf(detail.stage.agent);
      if(pendingIndex>=0&&progress[pendingIndex].type==='stage_started')progress[pendingIndex]=entry;
      else progress.push(entry);
    }
    G.state.agentStageEvents=progress;
    G.render();
  };
  if(typeof window.addEventListener==='function')window.addEventListener('slotgrid:agent-stage',onAgentStageEvent);

  Object.assign(G.actions,{
    filter:v=>{if(G.state.filter===v)return;G.state.filter=v;G.render();},
    'agent-clarify':index=>{const option=G.state.agentResult?.clarifyOptions?.[Number(index)];if(!option)return;G.state.agentCommandText=option.prompt;G.state.agentResult=null;G.render();const input=document.querySelector('#agent-command-input');if(input)input.value=option.prompt;queueMicrotask(()=>G.actions['agent-dispatch']?.());},
    'habit-rule-pause':async id=>{try{const result=await G.nativeCall('setHabitRuleStatus',{ruleId:id,action:'pause'});G.state.habitRules=result.habitRules||G.state.habitRules;G.state.todayHabits=result.todayHabits||G.state.todayHabits;G.state.events=result.events||G.state.events;if(Array.isArray(result.scheduledBlocks))G.state.placed=result.scheduledBlocks;G.render();}catch(error){G.toast(error.message||'暂停习惯失败');}},
    'habit-rule-delete':async id=>{try{const result=await G.nativeCall('setHabitRuleStatus',{ruleId:id,action:'delete'});G.state.habitRules=result.habitRules||G.state.habitRules;G.state.todayHabits=result.todayHabits||G.state.todayHabits;G.state.events=result.events||G.state.events;if(Array.isArray(result.scheduledBlocks))G.state.placed=result.scheduledBlocks;G.render();}catch(error){G.toast(error.message||'删除习惯失败');}},
    'manual-toggle':()=>{G.state.manual=!G.state.manual;G.persist();G.render();},
    'agent-toggle-details':()=>{G.state.agentDetailsOpen=!G.state.agentDetailsOpen;G.render();},
    'preset-more':()=>{G.state.presetMoreOpen=!G.state.presetMoreOpen;G.render();},
    'plan-tab':id=>{G.state.planTab=id;G.render();},
    'preset-manage':()=>{
      G.sheet('PLAN / PRESETS','管理预设','<section class="preset-manager"></section>');
      G.patchHTML(document.querySelector('#overlay .preset-manager'),presetManagement(presetItems()));
    },
    'preset-edit':id=>{
      const manager=document.querySelector('#overlay .preset-manager');
      G.patchHTML(manager,presetManagement(presetItems(),id));
      manager.querySelector('.preset-edit-form input')?.focus();
    },
    'preset-delete':async id=>{
      const item=presetItems().find(value=>value.id===id);if(!item)return;
      try{
        if(window.ReactNativeWebView&&G.nativeCall){
          const result=item.builtin
            ?await G.nativeCall('setPresetPhraseDeleted',{kind:'lazy',id:item.id,deleted:!item.deleted})
            :await G.nativeCall('deletePresetPhrase',{id:item.id});
          if(!Array.isArray(result?.items))throw new Error('原生端未确认预设变更结果。');
          G.state.planPresets=result.items;
        }else{
          G.state.planPresets=presetItems().flatMap(value=>value.id===id?(value.builtin?[{...value,deleted:!value.deleted}]:[]):[value]);
          if(!G.state.phrases)G.state.phrases={incident:[],suggest:[]};
          G.state.phrases.suggest=G.state.planPresets.filter(value=>!value.builtin&&!value.deleted).map(value=>value.text);
        }
        refreshPresets();
      }catch(error){G.toast(error.message||'预设变更失败');}
    },
    'preset-restore':async()=>{
      try{
        if(window.ReactNativeWebView&&G.nativeCall){
          const result=await G.nativeCall('restoreDefaultPhrases',{kind:'lazy'});
          if(!Array.isArray(result?.items))throw new Error('原生端未确认默认预设恢复结果。');
          G.state.planPresets=result.items;
        }else G.state.planPresets=[...quick.map((text,index)=>({id:builtinPresetIds[index],kind:'lazy',text,builtin:true,deleted:false})),...presetItems().filter(item=>!item.builtin)];
        G.state.presetMoreOpen=false;refreshPresets();
      }catch(error){G.toast(error.message||'恢复默认预设失败');}
    },
    'agent-suggest':text=>{
      G.state.agentCommandText=text;
      const input=document.querySelector('#agent-command-input');
      if(input){input.value=text;input.setSelectionRange(text.length,text.length);}
      input?.focus();
    },
    'agent-dispatch':async(_value,_event,button)=>{
      if(G.state.agentBusy)return;
      const text=document.querySelector('#agent-command-input')?.value.trim()||'';
      if(!text)return G.toast('先输入一条任务、习惯或排程指令');
      G.state.agentCommandText=text;
      G.state.agentBusy=true;
      G.state.agentResult=null;
      G.state.agentStageEvents=[];
      G.state.agentCommitFlash=false;
      G.state.agentCommitFeedback=null;
      G.render();
      try{
        const result=window.ReactNativeWebView&&G.nativeCall
          ?await G.nativeCall('dispatchAgentCommand',{text,date:G.localTodayIso(),pressure:G.state.pressure},240000)
          :{
            mode:'local_fallback',source:'local',intent:{intent:'plan_today'},model:'deterministic-local',
            rationale:'LOCAL FALLBACK：浏览器预览使用本地规则。',tradeoffs:['仅使用本地待排事件与今日空窗'],
            stages:[{agent:'Orchestrator',label:'意图路由',engine:'deterministic',status:'fallback',summary:'未连接手机服务',durationMs:0,auditCodes:['NATIVE_BRIDGE_UNAVAILABLE']}],
            audit:{passed:true,revised:false,issues:[]},status:'awaiting_confirm',
            preview:{events:[],habitRules:[],habitInstances:[],blocks:buildStandalonePreview().blocks,adjustments:[],needsConfirm:true},
            fallbackReason:'浏览器没有手机桥接服务',
          };
        G.state.agentResult=result;
        G.state.agentDetailsOpen=true;
        G.render();
    }catch(error){
      const failed=[...(G.state.agentStageEvents||[])].reverse().find(item=>item.type==='stage_started');
      if(failed)window.dispatchEvent(new CustomEvent('slotgrid:agent-stage',{detail:{type:'stage_completed',stage:{...failed.stage,status:'failed',summary:error.message||'智能体暂不可用'}}}));
      G.toast(error.message||'智能体暂不可用');
    }
      finally{G.state.agentBusy=false;if(button?.isConnected)button.disabled=false;G.render();}
    },
    'agent-confirm':async(_value,_event,button)=>{
      const result=G.state.agentResult;
      if(!result?.preview?.needsConfirm||!result.audit?.passed)return;
      if(button)button.disabled=true;
      const deleting=result.preview.deletePreview;
      const deletingIds=Object.values(deleting?.items||{}).flat().map(item=>item.id).filter(Boolean);
      const flipPool=deletingIds.map(id=>G.captureEventPoolDeletion?.(id)).filter(Boolean);
      try{
        const committed=window.ReactNativeWebView&&G.nativeCall
          ?await G.nativeCall('confirmAgentDispatch',{runId:result.runId||''})
          :null;
        if(committed){
          G.applyNativePlanBatch?.(committed,flipPool);
          G.state.todayHabits=committed.todayHabits||G.state.todayHabits;
        }else{
          G.state.events.push(...(result.preview.events||[]));
          G.state.placed.push(...(result.preview.blocks||[]));
          G.reconcile?.();G.persist();
        }
        G.state.agentResult={...result,status:'succeeded',preview:{...result.preview,needsConfirm:false}};
        G.state.agentCommitFlash=true;
        setTimeout(()=>{G.state.agentCommitFlash=false;},320);
        G.state.agentCommitFeedback={date:G.localTodayIso(),batchId:committed?.batchId||result.batchId||'',opId:committed?.undoEntry?.opId||''};
        if(!committed)flipPool.forEach(finish=>finish());
        G.render();G.toast('已落盘');
      }catch(error){G.toast(error.message||'落盘失败，预览仍保留');}
      finally{if(button?.isConnected)button.disabled=false;}
    },
    'agent-cancel':async()=>{
      const result=G.state.agentResult;
      const terminalStatuses=new Set(['audit_blocked','failed','succeeded','stopped','rejected','completed']);
      try{
        if(result?.runId&&!terminalStatuses.has(result.status)&&window.ReactNativeWebView&&G.nativeCall){
          await G.nativeCall('patchRunV2',{runId:result.runId,action:'reject',expectedRevision:Number(result.runRevision||0)});
        }else if(!result?.runId&&window.ReactNativeWebView&&G.nativeCall){
          await G.nativeCall('cancelAgentDispatch',{});
        }
      }catch(error){
        const terminalConflict=error?.code==='terminal_run'||String(error?.message||'').toLowerCase().includes('terminal run');
        if(!terminalConflict){G.toast(error.message||'取消失败');return;}
      }
      G.state.agentResult=null;G.state.agentDetailsOpen=false;G.render();
    },
    'agent-undo':async()=>{
      const feedback=G.state.agentCommitFeedback;if(!feedback)return;
      try{
        const result=window.ReactNativeWebView&&G.nativeCall
          ?await G.nativeCall('undoLastPlanBatch',{batchId:feedback.batchId,opId:feedback.opId})
          :null;
        if(result&&!result.desktop)G.applyNativePlanBatch?.(result);
        G.state.agentCommitFeedback=null;G.state.agentResult=null;G.state.agentDetailsOpen=false;G.render();G.toast('已撤回本次排程');
      }catch(error){G.toast(error.message||'撤回失败');}
    },
    'habit-done':id=>setHabitStatus(id,'done'),
    'habit-skip':id=>setHabitStatus(id,'skipped'),
    'manual-add':()=>{
      const titleEl=document.querySelector('#manual-title');
      const title=titleEl?.value?.trim()||'';
      const type=document.querySelector('#manual-type')?.value||'cycle';
      const duration=Math.max(5,Math.min(480,Math.round(+document.querySelector('#manual-duration')?.value||30)));
      const priority=document.querySelector('#manual-priority')?.value||'MID';
      const nodeId=document.querySelector('#manual-node')?.value||null;
      if(!title){G.toast('请填写事件名称');return;}
      const node=nodeId&&G.node?G.node(nodeId):null;
      if(type==='habit'){
        const frequency=document.querySelector('#manual-frequency')?.value||'daily';
        const timePreference=document.querySelector('#manual-time-preference')?.value||'any';
        if(window.ReactNativeWebView&&G.nativeCall){
          G.nativeCall('createManualHabit',{title,durationMin:duration,frequency,timePreference}).then(result=>{
            G.state.todayHabits=result.todayHabits||G.state.todayHabits;
            G.state.agentCommitFeedback={date:G.localTodayIso(),opId:result.undoEntry?.opId||''};
            G.render();G.toast('习惯规则已保存');
          }).catch(error=>G.toast(error.message||'保存习惯失败'));
          return;
        }
      }
      const ev={
        id:G.newId('ev'),
        title,
        type,
        typeLabel:G.types?.[type]||type,
        duration,
        units:Math.max(1,Math.ceil(duration/20)),
        priority:['HIGH','MID','LOW'].includes(priority)?priority:'MID',
        ddl:type==='ddl'?'硬 DDL':'',
        nodeId,
        campusId:nodeId?(G.state.campus?.id||null):null,
        placeName:node?node.name:'',
        credential:'普通任务',
        pickupCode:null,
        note:'',
        completed:false,
      };
      if(titleEl)titleEl.value='';
      if(typeof G.onUpsertEvent==='function'){
        G.onUpsertEvent(ev,{toast:'事件已加入待排池'});
        return;
      }
      G.state.events.unshift(ev);
      G.updateEventRouteIntent(null,ev);
      G.refreshAfterChange();G.toast('事件已加入待排池');
    },
    'event-edit':id=>openEventEditor(id),
    'event-delete':id=>{
      if(!id)return;
      const flipPool=G.captureEventPoolDeletion?.(id);
      if(typeof G.onDeleteEvent==='function'){
        G.onDeleteEvent(id);
        return;
      }
      G.state.events=(G.state.events||[]).filter(e=>e.id!==id);
      G.state.placed=(G.state.placed||[]).filter(p=>p.eventId!==id);
      G.removeEventReferences(id);
      G.close();G.refreshAfterChange();flipPool?.();G.toast('事件已删除');
    },
    review:()=>{
      if(typeof G.onReviewSchedule==='function'){
        G.onReviewSchedule();
        return;
      }
      const date=G.dateForWeekDay(G.currentTermWeek(),G.todayWeekday());
      const placedToday=(G.state.placed||[]).filter(p=>p.date===date);
      const placedIds=new Set(placedToday.map(p=>p.eventId));
      const pendingHigh=(G.visibleEvents?G.visibleEvents():G.state.events||[]).filter(e=>!e.completed&&e.priority==='HIGH'&&!placedIds.has(e.id));
      const issues=pendingHigh.length?['尚有 '+pendingHigh.length+' 项高优待办未排入今日：'+pendingHigh.map(e=>e.title).slice(0,2).join('、')]:[];
      G.state.reviewReport={date,issues,summary:issues[0]||('本地演示：今日已排 '+placedToday.length+' 块')};
      G.render();
      G.toast(G.state.reviewReport.summary);
    },
    auto:()=>{
      if(typeof G.onAutoPreview==='function'){
        G.onAutoPreview();
        return;
      }
      G.state.autoPreview=buildStandalonePreview();
      G.render();
      G.toast('已生成 AI 排程预览 │ 请确认后写入日程安排');
    },
    'auto-commit':()=>{
      const prev=G.state.autoPreview;
      if(!prev||!Array.isArray(prev.blocks)||!prev.blocks.length)return G.toast('当前没有可写入的排程积木');
      if(prev.ddlLocked||prev.auditErrors?.length)return G.toast('Tier 3 审计已拦截');
      if(typeof G.onCommitAutoPreview==='function'){
        G.onCommitAutoPreview(prev);
        return;
      }
      const date=prev.date;
      const events=new Map((G.state.events||[]).map(event=>[event.id,event]));
      if(prev.blocks.some(block=>{
        const event=events.get(block.eventId);
        return !event||completeTag(event,date);
      }))return G.toast('待排事件已变更，请重新生成排程预览。');
      const beforeBlocks=(G.state.placed||[]).filter(p=>p.date===date).map(p=>({...p}));
      const keptOther=(G.state.placed||[]).filter(p=>p.date!==date||p.source!=='auto');
      const wd=G.weekDayFromIso?G.weekDayFromIso(date):{week:G.currentTermWeek(),day:G.todayWeekday()};
      const added=prev.blocks.map(b=>({
        id:G.newId('blk'),
        eventId:b.eventId,
        gapId:b.gapId,
        start:b.startMin??b.start,
        duration:Math.max(1,(b.endMin??(b.start+b.duration))-(b.startMin??b.start)),
        date,
        week:wd.week,
        day:wd.day,
        partIndex:b.partIndex||1,
        partTotal:b.partTotal||1,
        source:'auto',status:'placed',
      }));
      G.state.placed=[...keptOther,...added];
      G.state.lastAutoUndo={opId:G.newId('undo'),date,label:'AI 排程 · '+date+'（'+added.length+' 块）',
        beforeBlocks,addedBlocks:added.map(block=>({...block})),undone:false};
      G.state.agentCommitFeedback={date,opId:G.state.lastAutoUndo.opId};
      G.state.autoPreview=null;
      G.reconcile();G.render();
      G.toast('已写入日程安排（'+added.length+' 块）· 可随时撤回');
    },
    'auto-cancel':()=>{
      G.state.autoPreview=null;
      G.render();
      G.toast('已放弃本次 AI 排程方案');
    },
    'auto-undo':opId=>{
      if(typeof G.onUndoAutoSchedule==='function'){
        G.onUndoAutoSchedule(opId);
        return;
      }
      const u=G.state.lastAutoUndo;
      if(!u||u.undone)return G.toast('当前没有可撤回的 AI 排程');
      const before=u.beforeBlocks||[],blocks=G.state.placed||[],beforeIds=new Set(before.map(block=>block.id));
      const added=u.addedBlocks&&new Map(u.addedBlocks.map(block=>[block.id,block]));
      const kept=blocks.filter(block=>{
        if(block.date!==u.date||block.source!=='auto'||(block.status||'placed')!=='placed')return true;
        if(!added)return beforeIds.has(block.id);
        const saved=added.get(block.id);
        return !saved||['eventId','gapId','start','duration'].some(key=>saved[key]!==block[key]);
      });
      const keptIds=new Set(kept.map(block=>block.id));
      for(const block of before){
        if(block.source!=='auto'||keptIds.has(block.id))continue;
        if(!kept.some(item=>item.date===u.date&&item.status!=='bumped'
          &&item.start<block.start+block.duration&&block.start<item.start+item.duration)){
          kept.push(block);keptIds.add(block.id);
        }
      }
      G.state.placed=kept;
      u.undone=true;
      G.reconcile();G.render();
      G.toast('已撤回本次 AI 排程');
    },
    'goto-scheduled-date':date=>{
      G.state.slotsView='today';
      if(date&&G.weekDayFromIso){
        const wd=G.weekDayFromIso(date);
        G.state.viewWeek=wd.week;
        G.state.weekDay=wd.day;
      }else{
        G.state.viewWeek=G.currentTermWeek();
        G.state.weekDay=G.todayWeekday();
      }
      G.goto('slots');
    },
    'run-open-confirm':runId=>openRunConfirmation(runId),
    'run-open-conflict':()=>openConflictCompareV2(),
    'run-confirm':async value=>resolveRun(value,'confirm'),
    'run-reject':async value=>resolveRun(value,'reject'),
    'run-stop':async runId=>resolveRun(runId,'cancel'),
    'run-record':async runId=>openRunRecord(runId),
    'conflict-resolve':async value=>{
      const [conflictId,choice]=value.split('|'),conflict=G.state.activeV2Conflict;if(!conflict)return;
      try{
        const request={conflictId,expectedRevision:conflict.currentRevision,choice};
        if(choice==='use_merged'){
          try{request.mergedPayload=JSON.parse(document.querySelector('[data-v2-merge-json]').value);}
          catch{return G.toast('合并内容不是合法 JSON，请检查后再提交');}
        }
        await G.nativeCall('resolveConflictV2',request);
        G.close();G.state.v2Conflicts=(await G.nativeCall('listV2Conflicts',{})).items||[];G.render();G.toast('冲突已解决并同步');
      }catch(error){
        if(error.message?.includes('409')){G.state.v2Conflicts=(await G.nativeCall('listV2Conflicts',{}).catch(()=>({items:[]}))).items;G.close();G.toast('桌面端已更新，正在刷新冲突，请重新选择');}
        else G.toast(error.message||'冲突解决失败');
      }
    },
    pressure:v=>{G.state.pressure=v;G.render();},
  });
  document.addEventListener('change',event=>{if(event.target?.id==='manual-type'){const fields=document.querySelector('#manual-habit-fields');if(fields)fields.hidden=event.target.value!=='habit';}});

  async function setHabitStatus(id,status){
    const entry=(G.state.todayHabits||[]).find(item=>item.id===id);
    if(!entry)return;
    try{
      const result=window.ReactNativeWebView&&G.nativeCall
        ?await G.nativeCall('setTodayHabitStatus',{id:entry.id,ruleId:entry.ruleId,date:entry.date,status,source:entry.source,campusId:entry.campusId})
        :null;
      if(result?.todayHabits)G.state.todayHabits=result.todayHabits;
      else entry.status=status;
      if(!result&&entry.source==='local_event'&&status==='done'){
        const event=G.state.events.find(item=>item.id===entry.ruleId);
        if(event)event.lastCompletedDate=entry.date;
      }
      G.render();
    }catch(error){G.toast(error.message||'今日习惯状态更新失败');}
  }
})(window.SLOTGRID);
