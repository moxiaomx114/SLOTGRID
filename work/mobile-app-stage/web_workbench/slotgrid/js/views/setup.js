'use strict';
((G)=>{
  const titles=['外观、动效与通知','课表导入与作息节次','校园地图与路网配置','通行方式与速度校准','休息防卷保护与排程风格','AI 多级智能体、分层记忆与进化中心','数据备份与直连同步'];
  const kindLabels={travel:'出行实测',handle:'窗口办理',queue:'排队漂移',negotiate:'协商减负',focus:'待办专注'};
  function toggle(id,label,value){return '<label class="pref-toggle">'+label+'<input type="checkbox" data-toggle="'+id+'" '+(value?'checked':'')+'><i></i></label>';}

  function v260EvolutionStatus(){
    const policy=(G.state.policyVersions||[])[0],payload=policy?.payload||{};
    const applied=(G.state.deviceAppliedRevisions||[]).find(item=>item.entityType==='policy_version'&&item.entityId===policy?.entityId);
    const rollback=(G.state.runSummaries||[]).find(item=>item.payload?.kind==='rollback'&&item.payload?.status==='awaiting_confirm');
    return '<section class="sg-v260"><div class="eyebrow">// 策略版本</div><div class="sg-v260-row"><span>桌面已生效</span><b>'+G.esc(policy?.entityId||payload.channel||'尚未同步')+' · 修订 '+G.esc(String(policy?.revision||0))+'</b></div><div class="sg-v260-row"><span>本机已应用</span><b>修订 '+G.esc(String(applied?.deviceAppliedRevision||0))+'</b></div>'+
      (G.native?.sync?.status==='synced'&&rollback?G.btn('run-open-confirm','请求回滚',rollback.runId,'secondary'):'')+'</section>';
  }

  let pendingLanSync=null;
  G.lanSyncControl=()=>{
    const checked=pendingLanSync??(G.native?.allowLanSync===true);
    return '<div class="lan-sync-control">'+
      '<label class="pref-toggle">局域网无线直连同步<input type="checkbox" role="switch" data-toggle="allowLanSync" aria-describedby="lan-sync-note"'+
      (checked?' checked':'')+(pendingLanSync!==null||!G.nativeCall?' disabled':'')+'><i aria-hidden="true"></i></label>'+
      '<small id="lan-sync-note">默认推荐 USB 数据线隧道（127.0.0.1）。开启后，无线同步仅限 RFC-1918 私有局域网，须使用 https:// 并锁定 SHA-256 证书指纹。电脑端启动同步服务时需加 <code>--allow-lan</code>。</small></div>';
  };
  G.setLanSyncConfig=async allowLanSync=>{
    if(pendingLanSync!==null||!G.nativeCall)return;
    pendingLanSync=allowLanSync;
    G.render();
    try{
      const result=await G.nativeCall('setLanSyncConfig',{allowLanSync});
      if(typeof result?.allowLanSync!=='boolean')throw new Error('未收到有效的开关状态');
      G.native.allowLanSync=result.allowLanSync;
      G.toast(result.allowLanSync?'已开启局域网无线直连同步':'已关闭无线同步 · 仅限 USB');
    }catch(error){
      G.toast('无线同步设置失败 · '+(error.message||'请重试'));
    }finally{
      pendingLanSync=null;
      G.render();
    }
  };

  function v260SyncPanel(){
    const auth=G.state.syncAuthorization||{allowL2Samples:true,allowL3Memory:true};
    const conflicts=G.state.v2Conflicts||[],sync=G.native?.sync||{};
    return '<section class="sg-v260"><div class="eyebrow">// 直连同步 · '+G.esc(sync.status||'本机')+'</div>'+G.lanSyncControl()+
      '<div class="sg-v260-row"><span>L2 情景样本</span>'+G.btn('authorize-sync-toggle',auth.allowL2Samples?'已授权':'未授权','l2','secondary')+'</div><div class="sg-v260-row"><span>L3 长期记忆</span>'+G.btn('authorize-sync-toggle',auth.allowL3Memory?'已授权':'未授权','l3','secondary')+'</div><div class="sg-v260-row"><span>待处理冲突</span><b>'+Math.max(conflicts.length,Number(sync.conflictCount)||0)+'</b></div>'+
      '<div class="sg-native-row">'+G.btn('sync-undo-last','撤回上一步','','secondary')+G.btn('sync-history-open','最近跨端历史回退 (20) →','','tertiary')+'</div>'+
      (conflicts.length||sync.conflictCount?G.btn('run-open-conflict','对比并解决冲突 →','','secondary'):'<small>当前没有未决冲突</small>')+
      (G.native?.sync?.status==='synced'?'<small>桌面在线 · V2 同步已连接</small>':'<small>配对后提供模型通道与远程协同操作</small>')+'</section>';
  }

  G.renderScheduleFilePicker=loading=>loading
    ?'<p class="muted-note" role="status" aria-live="polite">'+G.esc(loading)+'</p>'
    :G.btn('native-pick-schedule','选择本机课表文件（含 .xlsx）→','','secondary');

  G.renderScheduleFilePreview=preview=>{
    const isAi=preview.parserMode==='ai',count=preview.courses.length;
    return '<div class="sg-native-meta"><b>'+G.esc(preview.filename)+'</b><span class="sg-native-badge">'+
      (isAi?'AI 智能解析':'本地规则解析')+'</span></div>'+
      (preview.fallbackReason?'<p class="muted-note">'+G.esc(preview.fallbackReason)+'</p>':'')+
      (preview.truncated?'<p class="muted-note">AI 已读取前 24,000 字符，请核对课程数量。</p>':'')+
      (count?'<p>本次解析到 '+count+' 门课，当前已有 '+preview.existingCount+' 门课。</p>':'<p>未识别到课程，未写入课表。</p>')+
      (count?(preview.existingCount?G.primary('native-confirm-schedule','合并追加到现有课表','merge')+
        G.btn('native-confirm-schedule','替换整份课表','replace','secondary'):G.primary('native-confirm-schedule','确认导入','replace')):'')+
      G.btn('native-reparse-schedule',isAi?'改用本地解析':'用 AI 重新解析',isAi?'local':'ai','secondary')+
      G.btn('close','取消','','text-btn');
  };

  G.renderLiveReminderSettings=(nativeState)=>{
    const autoClass = toggle('autoClassView','上课时自动切入上课界面',G.state.autoClassView!==false);
    if(!G.native)return autoClass;
    const state=nativeState||G.native;
    const caps=state.liveCapabilities||{};
    const snapshot=state.liveSnapshot||{};
    const sdk=Number(caps.sdkInt)||0;
    const platformLabel=sdk>=37?'Android 17 实时更新':sdk>=36?'Android 16 Live Updates':'常驻通知';
    const liveLabel=!caps.notificationsGranted?'需通知权限':sdk>=36&&!caps.canPostPromoted?platformLabel+' · 常驻通知就绪':platformLabel+' · 已就绪';
    const overlayLabel=caps.overlayGranted?'悬浮窗权限已授权':'需悬浮窗权限';
    return '<div class="sg-live-controls">'+
      autoClass+
      '<div class="sg-live-setting">'+toggle('liveReminderEnabled','日程常驻状态栏（Live Updates / 灵动胶囊）',G.state.liveReminderEnabled!==false)+'<span class="sg-native-badge '+(caps.notificationsGranted?'ok':'warn')+'">'+G.esc(liveLabel)+'</span></div>'+
      '<div class="sg-live-setting">'+toggle('floatingCapsuleEnabled','高德式桌面悬浮胶囊（跨应用悬浮窗）',Boolean(G.state.floatingCapsuleEnabled))+'<span class="sg-native-badge '+(caps.overlayGranted?'ok':'warn')+'">'+G.esc(overlayLabel)+'</span></div>'+
      '<div class="sg-native-row">'+G.btn('open-overlay-permission',caps.overlayGranted?'悬浮窗权限设置 →':'授权悬浮窗 →','','tertiary')+G.btn('open-promoted-settings','通知与实时更新设置 →','','tertiary')+'</div>'+
      '</div>'+
      '<div class="sg-live-preview"><div class="sg-native-meta"><span>// LIVE SCHEDULE · 当前常驻播报</span><span class="sg-native-badge">'+G.esc(snapshot.shortChip||'等待日程')+'</span></div><b>'+G.esc(snapshot.title||'正在计算当前日程')+'</b><small>'+G.esc(snapshot.subtitle||'状态会随课程、排程与专注会话更新')+'</small></div>';
  };

  G.getSampleSummary=()=>{
    const raw=G.sampleSummary;
    if(!raw)return {
      campusId:G.state.campus?.id||'',
      campusTotal:0,
      campusValid:0,
      totalCount:0,
      excludedIncidents:0,
      excludedOutliers:0,
        byKind:{travel:0,handle:0,queue:0,negotiate:0,focus:0},
      recent:[],
    };
    return {
      campusId:raw.campusId||G.state.campus?.id||'',
      campusTotal:Number(raw.campusTotal??raw.campusCount??0),
      campusValid:Number(raw.campusValid??raw.validCount??0),
      totalCount:Number(raw.totalCount??0),
      excludedIncidents:Number(raw.excludedIncidents??raw.incidentCount??0),
      excludedOutliers:Number(raw.excludedOutliers??raw.outlierCount??0),
        byKind:{travel:0,handle:0,queue:0,negotiate:0,focus:0,...(raw.byKind||{})},
      recent:Array.isArray(raw.recent)?raw.recent:[],
    };
  };

  G.renderSampleMetaBar=()=>{
    const sum=G.getSampleSummary();
    const label=sum.totalCount>sum.campusTotal
      ?'本校区 '+sum.campusTotal+' / 总 '+sum.totalCount+' 条样本'
      :'本校区 '+sum.campusTotal+' 条情景样本';
    return '<div class="sg-native-meta"><span>// L2 CALIBRATION SAMPLES</span>'+
      '<button type="button" class="sg-native-badge sample-badge-btn" data-action="sample-detail">'+G.esc(label)+' ⓘ</button></div>';
  };

  G.openSampleDetailSheet=(summary=G.getSampleSummary())=>{
    const c=G.state.campus;
      const byKind={travel:0,handle:0,queue:0,negotiate:0,focus:0,...(summary.byKind||{})};
    const recent=Array.isArray(summary.recent)?summary.recent:[];
    const recentHtml=recent.length
      ?'<div class="sample-log-list">'+recent.slice(0,8).map(item=>{
        const tag=item.isIncident?'突发隔离':item.isOutlier?'离群过滤':'有效校准';
        const tagCls=item.isIncident?'warn':item.isOutlier?'muted':'ok';
        const stamp=typeof item.recordedAt==='string'&&item.recordedAt.length>=16?item.recordedAt.slice(5,16).replace('T',' '):'';
        return '<div class="sample-log-row">'+
          '<div><b>'+G.esc(kindLabels[item.kind]||item.kind)+'</b><small>预计 '+item.expectedMin+'m → 实测 '+item.actualMin+'m'+(stamp?' · '+stamp:'')+'</small></div>'+
          '<span class="sg-native-badge '+tagCls+'">'+tag+'</span></div>';
      }).join('')+'</div>'
      :'<p class="muted-note">当前校区暂无实测样本。完成一次「01 行程」打卡或「03 规划」偷懒协商后会自动采集。</p>';
    G.sheet('L2 EPISODIC SAMPLES','什么是情景样本？',
      '<p class="sample-explain"><b>情景样本</b>记录你在 <b>'+G.esc(c.school+' · '+c.name)+'</b> 内的真实出行、窗口办理、排队漂移与偷懒协商耗时。</p>'+
      '<p class="muted-note">系统会自动隔离「突发插单」与离群极值，严禁直接篡改参数；同类有效样本累计 ≥3 条后，会在「06 进化中心」生成速度/排队/留白校准提案，经你审核采纳后才生效。</p>'+
      '<div class="sample-stat-grid">'+
        '<div><small>出行实测</small><b>'+byKind.travel+'</b></div>'+
        '<div><small>窗口办理</small><b>'+byKind.handle+'</b></div>'+
        '<div><small>排队漂移</small><b>'+byKind.queue+'</b></div>'+
          '<div><small>协商减负</small><b>'+byKind.negotiate+'</b></div>'+ 
          '<div><small>待办专注</small><b>'+byKind.focus+'</b></div>'+ 
      '</div>'+
      '<div class="sample-filter-summary"><span>本校区共 <b>'+summary.campusTotal+'</b> 条（全库 '+summary.totalCount+' 条）</span><span>有效 '+summary.campusValid+' · 突发隔离 '+summary.excludedIncidents+' · 离群 '+summary.excludedOutliers+'</span></div>'+
      recentHtml+
      '<div class="sheet-actions">'+G.btn('goto-evolution','前往 06 进化中心查看提案 →','','primary')+'</div>');
  };

  G.renderPresentationSettings=()=>'<label class="boot-frequency-row">开屏片头频率<select data-toggle="boot-frequency"><option value="first" '+(G.bootFrequency?.()==='first'?'selected':'')+'>仅首次进入</option><option value="always" '+(G.bootFrequency?.()==='always'?'selected':'')+'>每次冷启动</option><option value="warm" '+(G.bootFrequency?.()==='warm'?'selected':'')+'>冷启动 + 热启动（后台切回）</option></select></label><div class="row boot-actions">'+G.btn('replay-boot','重放开屏片头','','secondary')+G.btn('replay-motion','重放当前页动效','','tertiary')+'</div>';
  function preferences(i){
    const s=G.state;
    if(i===0)return G.segment('theme',[['day','日间'],['night','夜间']],s.theme)+G.segment('motion',[['full','完整'],['calm','精简'],['off','关闭']],s.motion)+G.renderPresentationSettings()+toggle('haptic','轻触觉反馈',s.haptic)+toggle('sound','机械微音效',s.sound)+toggle('notifications','课程提醒',s.notifications)+G.renderLiveReminderSettings()+'<button class="secondary" data-action="notify">申请安卓通知权限 →</button>';
    if(i===1)return '<label class="file-import">选择文件模拟导入 .csv / .ics / .txt / .json / .xlsx<input data-toggle="file" type="file" accept=".csv,.ics,.txt,.json,.xlsx"></label>'+G.segment('season',[['summer','夏令时'],['winter','冬令时']],s.season)+'<label>节次偏移　'+s.periodShift+' 分<input data-toggle="shift" type="range" min="-30" max="30" step="5" value="'+s.periodShift+'"></label><label>最小可用空窗　'+s.threshold+' 分<input data-toggle="threshold" type="range" min="15" max="90" step="5" value="'+s.threshold+'"></label>'+G.scheduleEditor();
    if(i===2)return G.campusFields()+'<section class="sg-v260"><div class="eyebrow">// CAMPUS V2 HISTORY · 跨端地图撤回</div><div class="sg-native-row">'+G.btn('campus-undo-last','撤回上一步','','secondary')+G.btn('campus-history-open','最近跨端历史回退 →','','tertiary')+'</div></section>'+G.mapEditor();
    if(i===3)return G.renderSampleMetaBar()+G.mobilityEditor();
    if(i===4)return G.segment('pressure', [['relaxed','松弛 50%'],['balanced','均衡 65%'],['sprint','冲刺 85%']],s.pressure)+'<label>午休免打扰时段（24 小时制）</label><div class="row"><input data-toggle="lunch-start" type="time" value="'+s.lunch[0]+'"><input data-toggle="lunch-end" type="time" value="'+s.lunch[1]+'"></div><label>夜间静默时段（24 小时制）</label><div class="row"><input data-toggle="quiet-start" type="time" value="'+s.quiet[0]+'"><input data-toggle="quiet-end" type="time" value="'+s.quiet[1]+'"></div><label>单日连续专注上限 <input data-toggle="focusMax" type="range" min="2" max="6" value="'+s.focusMax+'"> '+s.focusMax+' 块</label>';
    if(i===5)return '<div class="line"><b>OpenAI-compatible</b><small>LOCAL CONFIGURATION</small></div><label>端点<input aria-label="智能体端点" placeholder="填入本地兼容服务地址"></label><label>模型<input value="gpt-4.1-mini" aria-label="智能体模型"></label><div class="memory"><div class="eyebrow">// L1 / SESSION</div><p>L1 会话 ≤6 轮退出即清</p><div class="eyebrow">// L2 / SQLITE</div><p>L2 SQLite 样本严禁直注</p><div class="eyebrow">// L3 / ATOMIC FACTS</div><p>L3 原子事实 '+(s.campus.id==='jlu_south'?4:3)+'/15 条 · 审计器 0 注入</p>'+G.data.MEMORY_FACTS_L3.filter(m=>m.id!=='m2'||s.campus.id==='jlu_south').map(m=>'<p class="fact"><span>'+m.scope+'</span> '+G.esc(m.text)+'</p>').join('')+'</div>'+G.data.EVOLUTION_PROPOSALS.filter(()=>s.campus.id==='jlu_south').map((p,i)=>!s.proposals[p.id]?'<div class="proposal" data-key="'+G.esc(p.id)+'"><small>EVOLUTION PROPOSAL │ 0'+(i+1)+'</small><b>'+G.esc(p.title)+'</b><p>'+G.esc(p.source)+'</p><div class="diff">'+G.esc(p.diff)+'</div>'+G.btn('proposal', '采纳生效',p.id,'secondary')+G.btn('proposal','忽略驳回',p.id+':ignore','text-btn')+'</div>':'<div class="proposal-done" data-key="'+G.esc(p.id)+'">'+G.esc(p.title)+' │ '+(s.proposals[p.id]==='accepted'?'已采纳':'已驳回')+'</div>').join('')+v260EvolutionStatus();
    return '<div class="memory"><span class="lamp"></span> LOCAL-FIRST LOCAL DATABASE │ 已就绪</div>'+G.btn('export','预览脱敏校园路网 JSON','','secondary')+G.btn('backup','完整个人数据 JSON 备份','','secondary')+G.btn('restore','选择 JSON 恢复','','secondary')+G.btn('reset-demo','恢复演示数据','','text-btn')+'<input id="restore-file" data-toggle="restore-file" type="file" accept="application/json,.json" hidden><div id="backup-preview" class="preview" hidden></div>'+v260SyncPanel();
  }
  G.views.setup=()=>{
    const s=G.state;return G.heading('04 SETUP','系统设置','<small>LOCAL-FIRST</small>')+titles.map((title,i)=>
      G.fold('setup-toggle',i,s.openSetup===i,'<span class="eyebrow">0'+(i+1)+' / 07</span><b>'+title+'</b><span class="fold-trail">'+(i===5&&s.redDot?'<small class="red-dot">'+String(G.data.EVOLUTION_PROPOSALS.filter(p=>!s.proposals[p.id]).length).padStart(2,'0')+'</small>':'')+'</span>',preferences(i),'setup-fold')).join('');
  };
  Object.assign(G.actions,{
    season:v=>{G.state.season=v;G.reconcile();G.render();},
    'setup-toggle':(v,e,button)=>{const was=button.closest('.accordion').classList.contains('is-open');document.querySelectorAll('.setup-fold.is-open').forEach(f=>{G.setFold(f.querySelector('.accordion-head'),false);});G.state.openSetup=was?-1:+v;if(!was)G.setFold(button,true);G.persist();},
    'replay-boot':()=>G.boot(),
    'replay-motion':()=>G.replayPage?.(),
    'sample-detail':()=>G.openSampleDetailSheet(),
    'goto-evolution':()=>{G.close();G.state.page='setup';G.state.openSetup=5;G.render();const openFold=document.querySelector('#screen .setup-fold.is-open');openFold?.scrollIntoView?.({behavior:'smooth',block:'start'});},
    'authorize-sync-toggle':async key=>{
      const allowL2Samples=key==='l2'?!G.state.syncAuthorization?.allowL2Samples:Boolean(G.state.syncAuthorization?.allowL2Samples);
      const allowL3Memory=key==='l3'?!G.state.syncAuthorization?.allowL3Memory:Boolean(G.state.syncAuthorization?.allowL3Memory);
      if(!G.nativeCall)return G.toast('连接配对电脑后可提交授权');
      try{const result=await G.nativeCall('authorizeSyncV2',{allowL2Samples,allowL3Memory});G.state.syncAuthorization=result.authorization;G.render();G.toast('同步授权已更新');}
      catch(error){G.toast(error.message||'授权未提交');}
    },
    'campus-undo-last':()=>G.toast('连接配对电脑后支持跨端地图撤回'),
    'campus-history-open':()=>G.toast('连接配对电脑后支持查看地图跨端历史'),
    'sync-undo-last':()=>G.toast('连接配对电脑后支持跨端撤回'),
    'sync-history-open':()=>G.toast('连接配对电脑后支持查看跨端历史'),
    proposal:v=>{const [id,choice]=v.split(':');G.state.proposals[id]=choice?'rejected':'accepted';if(G.data.EVOLUTION_PROPOSALS.every(p=>G.state.proposals[p.id]))G.state.redDot=false;G.render();G.markMotion([...document.querySelectorAll('[data-key]')].find(el=>el.dataset.key===id),'register');G.toast(choice?'进化提案已忽略':'提案已采纳 │ 路网与余量同步重算');},
    notify:async()=>{if(!('Notification'in window)){G.toast('此浏览器不支持系统通知');return;}try{const result=await Notification.requestPermission();G.state.notifications=result==='granted';G.render();G.toast(result==='granted'?'课程提醒已启用':'尚未授权系统通知');}catch{G.toast('系统通知当前不可用');}},
    export:()=>{const payload={nodes:G.state.campus.nodes.map(({id,name,code,x,y})=>({id,name,code,x,y})),edges:G.state.campus.edges.map(({id,from,to,walkMin,bikeMin,attr})=>({id,from,to,walkMin,bikeMin,attr}))};showPreview(payload);},
    backup:()=>{const {pipelineTimer,...saved}=G.state;showPreview(saved);},
    restore:()=>document.querySelector('#restore-file').click(),
    'reset-demo':()=>{localStorage.removeItem('slotgrid-preview');location.reload();},
  });
  function showPreview(payload){
    const box=document.querySelector('#backup-preview');box.hidden=false;box.textContent=JSON.stringify(payload,null,2);
    const link=document.createElement('a');link.href=URL.createObjectURL(new Blob([box.textContent],{type:'application/json'}));link.download='slotgrid-preview-'+Date.now()+'.json';link.textContent='↓ 下载 JSON';link.className='download-link';box.append(link);
  }
})(window.SLOTGRID);
