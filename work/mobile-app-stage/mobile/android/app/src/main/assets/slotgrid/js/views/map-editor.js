'use strict';
((G) => {
  const campus = () => G.state.campus;
  const models = {
    teaching: {label:'教学楼', size:[23,14,26]}, dorm: {label:'宿舍', size:[21,14,26]},
    library: {label:'图书馆', size:[22,16,24]}, canteen: {label:'食堂', size:[23,15,14]},
    depot: {label:'驿站', size:[19,13,13]}
  };
  const prefixes = { teaching:'ED', dorm:'DM', library:'LB', canteen:'FD', depot:'PK' };
  const presets = { S:.75, M:1, L:1.24 };
  const limits = {w:[8,32], d:[7,23], h:[7,38]};
  let owner, editor, drag = null, suppressClick = false;
  G.editorState = () => {
    const id = campus()?.id || '';
    if (owner !== id) {
      owner = id;
      editor = { tool:'view', start:null, draft:null, stairs:false, landed:null };
    }
    return editor;
  };
  const clamp = (n,min,max) => Math.min(max,Math.max(min,n));
  const snap = p => ({ x:clamp(Math.round(p.x/4)*4,32,356), y:clamp(Math.round(p.y/4)*4,44,196) });
  const point = (svg,e) => new DOMPoint(e.clientX,e.clientY).matrixTransform(svg.getScreenCTM().inverse());
  const presetSize = (kind,size) => Object.fromEntries(['w','d','h'].map((key,i) => [key,clamp(Math.round(models[kind].size[i]*presets[size]),...limits[key])]));
  function nextCodeForKind(kind, excludeId) {
    const prefix = prefixes[kind] || 'BL';
    const used = new Set(campus().nodes.filter(n=>n.id!==excludeId)
      .map(n=>String(n.code).match(new RegExp('^'+prefix+'-(\\d{2})$'))?.[1]).filter(Boolean));
    let number = 1;
    while (used.has(String(number).padStart(2,'0'))) number += 1;
    return prefix+'-'+String(number).padStart(2,'0');
  }
  function makeEdge(a,b,stairs) {
    let id = 'road-'+a.id+'-'+b.id;
    while (campus().edges.some(e=>e.id===id)) id += '-1';
    return {id,from:a.id,to:b.id,walkMin:5,bikeMin:2,attr:stairs?'stairs':'normal',label:a.name+' — '+b.name};
  }
  function commit(message,deletedId) {
    G.afterMapChange(deletedId);
    G.persist();
    G.render();
    if (message) G.toast(message);
  }
  function control(action,options,active) {
    return options.map(([key,label])=>'<button type="button" class="'+(active===key?'selected':'')+'" data-action="'+action+'" data-value="'+key+'" aria-pressed="'+(active===key)+'">'+label+'</button>').join('');
  }
  function preview(draft) {
    return '<svg class="model-preview" viewBox="-58 -64 116 96" aria-label="建筑等轴测预览"><path d="M-50 9l42 21 55-27-43-21z M-29 19l54-26 M-8 29l54-26 M-29-2l44 22 M-8-12l44 22" fill="none" stroke="#64736c" stroke-width=".7"/><g class="map-node">'+G.buildingModel(draft)+'</g><path class="preview-lock" d="M-44-35v-8h8m72 0h8v8m0 47v8h-8m-72 0h-8v-8"/></svg>';
  }
  function openForm(existing) {
    const d = existing ? {...existing, aliases:[...(existing.aliases||[])]} : {kind:'teaching',name:'',code:nextCodeForKind('teaching'),aliases:[],...presetSize('teaching','M')};
    if (!models[d.kind]) d.kind = 'teaching';
    for (const key of ['w','d','h']) d[key] = Number(d[key]) || presetSize(d.kind,'M')[key];
    const kindOptions = Object.entries(models).map(([k,v])=>[k,v.label]);
    const size = Object.keys(presets).find(s=>Object.entries(presetSize(d.kind,s)).every(([k,v])=>d[k]===v)) || '';
    const fields = [['w','宽 W'],['d','深 D'],['h','高 H']].map(([key,title])=>'<label>'+title+'<input type="range" name="'+key+'" min="'+limits[key][0]+'" max="'+limits[key][1]+'" value="'+d[key]+'"><output data-dimension="'+key+'">'+d[key]+'</output></label>').join('');
    const form = '<form class="building-form" data-id="'+G.esc(d.id||'')+'" data-kind="'+d.kind+'" data-size="'+size+'" data-code-edited="'+(existing?'true':'false')+'"><div class="building-spec"><div data-model-preview>'+preview(d)+'</div><div><span class="eyebrow" data-code-preview>'+G.esc(d.code)+'</span><label>建筑编号<input name="code" maxlength="12" value="'+G.esc(d.code)+'"></label><label>建筑名称<input name="name" required maxlength="45" placeholder="输入建筑名" value="'+G.esc(d.name)+'"></label></div></div><label>别名<input name="aliases" maxlength="160" placeholder="多个别名用顿号分隔" value="'+G.esc(d.aliases.join('、'))+'"></label><div><span class="field-label">建筑类型</span><div class="model-choices">'+control('building-kind',kindOptions,d.kind)+'</div></div><div class="size-line"><span class="field-label">模型尺寸</span><div class="model-choices">'+control('building-size',Object.keys(presets).map(k=>[k,k]),size)+'</div></div><details class="dimension-fold"><summary>精细尺寸 W / D / H</summary><div>'+fields+'</div></details><button type="submit" class="primary"><span>'+(existing?'保存建筑':'选择落位位置')+'</span>'+G.icon('arrow',18)+'</button></form>';
    G.sheet(d.code,existing?'编辑建筑':'新建建筑',form);
    document.querySelector('.building-form [name=name]')?.focus({preventScroll:true});
  }
  function readForm(form) {
    return {kind:form.dataset.kind,code:form.elements.code.value.trim()||nextCodeForKind(form.dataset.kind,form.dataset.id),name:form.elements.name.value.trim(),aliases:[...new Set(form.elements.aliases.value.split(/[、,，;；\n]/).map(s=>s.trim()).filter(Boolean))], w:Number(form.elements.w.value),d:Number(form.elements.d.value),h:Number(form.elements.h.value)};
  }
  function refreshPreview(form) {
    const d = readForm(form);
    form.querySelector('[data-model-preview]').innerHTML = preview(d);
    form.querySelector('[data-code-preview]').textContent = d.code;
    for (const key of ['w','d','h']) form.querySelector('[data-dimension='+key+']').value = d[key];
    for (const button of form.querySelectorAll('[data-action^="building-"]')) {
      const current = button.dataset.action==='building-size'?form.dataset.size:form.dataset.kind;
      button.classList.toggle('selected',current===button.dataset.value);
      button.setAttribute('aria-pressed',String(current===button.dataset.value));
    }
  }
  function applySize(form,size) {
    form.dataset.size = size;
    for (const [k,v] of Object.entries(presetSize(form.dataset.kind,size))) form.elements[k].value = v;
    refreshPreview(form);
  }
  function hint(s) {
    if (s.tool==='drag') return '拖动建筑吸附到网格，路段耗时随距离更新。';
    if (s.tool==='link') return s.start ? '起点 '+G.node(s.start)?.code+' │ 点第二栋建筑连路，已有路段将断开。' : '依次点两栋建筑连路或断路。';
    if (s.tool==='place') return '点地图空白处落位，将连至最近的两栋建筑。';
    return '点建筑查看或编辑，点路段切换路障。';
  }
  G.mapEditor = () => {
    const s = G.editorState();
    return '<section class="campus-editor" data-tool="'+s.tool+'"><div class="editor-heading"><b>校园建图</b>'+G.mapViewSwitch(true)+'</div>'+
      '<div class="editor-tools" role="group" aria-label="建图工具">'+
      control('editor-tool',[['view','查看 / 路障'],['drag','拖拽移位'],['new','＋ 新建建筑'],['link','手动连/断路']],s.tool==='place'?'new':s.tool)+
      '<button type="button" data-action="resequence-codes">按类型重编号</button><button type="button" data-action="organize-campus">自动排布</button></div>'+
      (s.tool==='link'?'<label class="stairs-control"><input type="checkbox" data-link-stairs '+(s.stairs?'checked':'')+'> 新路段含台阶</label>':'')+
      '<div class="editor-instruction"><span>'+G.esc(hint(s))+'</span>'+(s.tool==='place'||s.start?G.btn('editor-cancel','取消','','text-btn'):'')+'</div>'+G.mapScopeSwitch()+G.mapModeSelector()+G.map(true)+(G.state.mapView==='graph'?'<small>2D 平面编辑 · 路段标注为步行实测/估算（分）</small>':'<small>淡显实测与封闭路段 · 点「手动连/断路」查看全路网</small>')+'</section>';
  };
  function addAt(p) {
    const s = G.editorState(), c = campus();
    if (s.tool!=='place' || !s.draft) return;
    const pos = snap(p);
    const candidate = {...s.draft,...pos};
    if (!G.fitsCampusPlate(candidate) || c.nodes.some(n => G.campusBasesOverlap(n,candidate))) { G.toast('请选择底盘内可放下整栋建筑的空地'); return; }
    let code = String(s.draft.code||'').trim();
    if(!code||c.nodes.some(n=>n.code===code))code=nextCodeForKind(s.draft.kind);
    let number = Number(c.nextBuildingNumber)||1;
    let id = 'building-'+number;
    while(c.nodes.some(n=>n.id===id)) id += '-1';
    const n = {...s.draft,...pos,id,code,open:'待补充',peakQueue:'待采样'};
    const closest = [...c.nodes].sort((a,b)=>distance(a,n)-distance(b,n)).slice(0,2);
    c.nodes.push(n);
    closest.forEach(v=>c.edges.push(makeEdge(n,v,false)));
    c.nextBuildingNumber = number+1;
    Object.assign(s,{tool:'view',draft:null,landed:id});
    commit(code+' 已落位 · 已连接 '+closest.length+' 条路');
    const placed = document.querySelector('.campus-editor .map-node.landing');
    if (placed) setTimeout(()=>placed.classList.remove('landing'),850);
    s.landed=null;
  }
  function chooseNode(id) {
    const s = G.editorState(), n = G.node(id);
    if (!n) return;
    if (s.tool==='place') { G.toast('请点建筑旁的空白处落位'); return; }
    if (s.tool!=='link') { G.showNode(id,true); return; }
    if (!s.start || !G.node(s.start)) { s.start=id; G.render(); return; }
    if (s.start===id) { s.start=null; G.render(); return; }
    const c = campus(), a = G.node(s.start), index = c.edges.findIndex(e=>(e.from===a.id&&e.to===id)||(e.to===a.id&&e.from===id));
    s.start=null;
    if (index >= 0) {
      const [edge] = c.edges.splice(index,1);
      G.state.closed = G.state.closed.filter(v=>v!==edge.id);
      commit('已断开 '+a.code+' / '+n.code);
    } else {
      c.edges.push(makeEdge(a,n,s.stairs));
      commit((s.stairs?'台阶路段已连接':'路段已连接')+' · '+a.code+' / '+n.code);
    }
  }
  Object.assign(G.actions,{
    'editor-tool': id => {
      const s = G.editorState();
      if (id==='new') { openForm(); return; }
      Object.assign(s,{tool:id,start:null,draft:null,landed:null});
      G.render();
    },
    'editor-cancel': () => { const s=G.editorState(); s.start=null; s.draft=null; if(s.tool==='place')s.tool='view'; G.render(); },
    'organize-campus': () => {
      const result = G.organizeCampusNodes(campus().nodes);
      if (!result) return G.toast('建筑过密，无法找到无重叠排布。已保留原位。');
      campus().nodes = result;
      commit('已整理建筑排布');
    },
    'resequence-codes': () => {
      const c=campus(), counts={};
      for(const kind of ['teaching','dorm','library','canteen','depot']){
        const nodes=c.nodes.filter(n=>n.kind===kind);
        nodes.forEach((node,index)=>{node.code=prefixes[kind]+'-'+String(index+1).padStart(2,'0');});
        counts[kind]=nodes.length;
      }
      c.nodes.filter(n=>!prefixes[n.kind]).forEach((node,index)=>{node.code='BL-'+String(index+1).padStart(2,'0');});
      commit('已按建筑类型重排编号');
    },
    'editor-edge': id => { if(G.editorState().tool==='view')G.openEdgeSheet(id); },
    'editor-node': chooseNode,
    'building-edit': id => { const n=G.node(id); if (n) openForm(n); },
    'building-merge-start': id => {
      const source = G.node(id);
      if (!source) return;
      const targets = campus().nodes.filter(n => n.id !== id);
      if (!targets.length) return G.toast('没有其它可并入的目标建筑');
      G.sheet(source.code, '并入已有建筑（归为楼内教室）',
        '<p>将「<b>'+G.esc(source.name)+'</b>」并入目标楼后，会自动完成：追加为目标楼别名、改绑全部课程与待办并<b>保留原教室号</b>、删除此冗余节点，并写入一条 L3 建图记忆防止 AI 再次单独建楼。</p>'+
        '<div class="sg-merge-list">'+
        targets.map(t => '<button type="button" class="secondary" data-action="building-merge-confirm" data-value="'+G.esc(id+'|'+t.id)+'"><span>'+G.esc(t.name)+'</span><small>'+G.esc(t.code||t.kind)+'</small></button>').join('')+
        '</div>'+G.btn('dismiss','取消','','text-btn'));
    },
    'building-merge-confirm': async val => {
      const [sourceId, targetId] = String(val || '').split('|');
      const result = G.mergeCampusNode?.(sourceId, targetId);
      if (!result) return G.toast('建筑合并失败，请重试');
      if (G.editorState().start === sourceId) G.editorState().start = null;
      G.close();
      let memoryError;
      if (typeof G.onCampusNodeMerged === 'function') {
        const saved = await G.onCampusNodeMerged(result);
        if (!saved.saved) return;
        memoryError = saved.memoryError;
      } else {
        G.rebindCourseNodes?.();
        G.reconcile?.();
        G.persist();
        G.render();
      }
      G.toast('已将「'+result.sourceName+'」并入 '+result.targetName+'（重绑 '+result.reboundCourses+' 门课 / '+result.reboundEvents.length+' 项待办）'
        +(memoryError?' · L3 记忆保存失败：'+memoryError:''));
    },
    'building-delete': id => {
      const n = G.node(id);
      if (n && campus().nodes.length === 1) { G.toast('校园至少保留一栋建筑'); return; }
      if (n) G.sheet(n.code,'删除建筑','<p>删除「'+G.esc(n.name)+'」及其相连路段？</p>'+G.primary('building-remove','确认删除',id)+G.btn('dismiss','取消','','secondary'));
    },
    'building-remove': id => {
      const c = campus(), n=G.node(id);
      if (!n) return;
      if (c.nodes.length === 1) { G.close(); G.toast('校园至少保留一栋建筑'); return; }
      c.nodes = c.nodes.filter(v=>v.id!==id);
      c.edges = c.edges.filter(e=>e.from!==id&&e.to!==id);
      const valid = new Set(c.edges.map(e=>e.id));
      G.state.closed = G.state.closed.filter(k=>valid.has(k));
      if(G.editorState().start===id) G.editorState().start=null;
      G.close();
      commit(n.code+' 已删除',id);
    },
    'building-kind': (id,e,button) => {
      const form = button.closest('form');
      if(!models[id]) return;
      form.dataset.kind = id;
      if(form.dataset.codeEdited!=='true')form.elements.code.value=nextCodeForKind(id,form.dataset.id);
      applySize(form,form.dataset.size||'M');G.markMotion(form.querySelector('.model-preview'),'model');
    },
    'building-size': (id,e,button) => { if(presets[id]){const form=button.closest('form');applySize(form,id);G.markMotion(form.querySelector('.model-preview'),'model');} }
  });
  document.addEventListener('submit',e=>{
    const form = e.target.closest('.building-form');
    if(!form) return;
    e.preventDefault();
    const d = readForm(form), id = form.dataset.id;
    if (!d.name) { form.elements.name.setCustomValidity('请输入建筑名'); form.elements.name.reportValidity(); return; }
    if(id) {
      const n=G.node(id);
      if (!n) return;
      Object.assign(n,d);
      G.close(); commit('建筑已更新');
    } else {
      Object.assign(G.editorState(),{tool:'place',draft:d,start:null});
      G.close(); G.render();
      document.querySelector('.campus-editor .map-svg')?.scrollIntoView({block:'nearest'});
      document.querySelector('.campus-editor .map-svg')?.focus({preventScroll:true});
    }
  });
  document.addEventListener('input',e=>{
    const form=e.target.closest('.building-form');
    if(!form)return;
    if(e.target.name==='name')e.target.setCustomValidity('');
    if(e.target.name==='code'){form.dataset.codeEdited='true';refreshPreview(form);}
    if(e.target.type==='range'){form.dataset.size='';refreshPreview(form);}
  });
  document.addEventListener('change',e=>{
    if(e.target.closest('.building-form') || e.target.matches('[data-link-stairs]')) {
      if(e.target.matches('[data-link-stairs]'))G.editorState().stairs=e.target.checked;
      e.stopImmediatePropagation();
    }
  });
  function ghost(svg,p) {
    let group=svg.querySelector('.placement-ghost');
    if(!group) {
      group=document.createElementNS('http://www.w3.org/2000/svg','g');
      group.setAttribute('class','placement-ghost map-node');
      group.innerHTML=G.buildingModel(G.editorState().draft)+'<path class="blueprint-cross" d="M-8 0h16M0-8V8"/>';
      svg.appendChild(group);
    }
    const pos=snap(p);
    group.setAttribute('transform','translate('+pos.x+' '+pos.y+')');
    return pos;
  }
  document.addEventListener('pointerdown',e=>{
    const g=e.target.closest('[data-drag-node]');
    if (!g || e.button!==0 || G.dragRegion) return;
    const svg=g.ownerSVGElement, n=G.node(g.dataset.dragNode);
    G.beginDrag(svg.closest('.campus-editor'),()=>drop(true));
    drag={svg,n,origin:{x:n.x,y:n.y},pointer:e.pointerId,start:point(svg,e),moved:false,captured:false};
  });
  document.addEventListener('pointermove',e=>{
    if(!drag) {
      const svg=e.target.closest('svg[data-editor-map]');
      if(svg && G.editorState().tool==='place')ghost(svg,point(svg,e));
      return;
    }
    if(drag.pointer!==e.pointerId)return;
    const {svg,n,start,origin}=drag,p=point(svg,e),dx=p.x-start.x,dy=p.y-start.y;
    if(!drag.moved && Math.hypot(dx,dy)<6)return;
    if(!drag.moved){try{svg.setPointerCapture(e.pointerId);drag.captured=true;}catch{}}
    drag.moved=true;
    const next=snap({x:origin.x+dx,y:origin.y+dy});
    if (next.x===n.x && next.y===n.y) return;
    Object.assign(n,next);
    svg.classList.add('layout-drag');
    G.refreshEditorMap(svg);
  });
  function drop(cancel) {
    if(!drag)return;
    const {moved,svg,n,origin,pointer}=drag;drag=null;
    try{if(svg.hasPointerCapture(pointer))svg.releasePointerCapture(pointer);}catch{}
    svg.classList.remove('layout-drag');G.endDrag();
    if(!moved)return;
    if(cancel){
      Object.assign(n,origin);
      G.refreshEditorMap(svg);
      return;
    }
    suppressClick=true;
    setTimeout(()=>suppressClick=false,0);
    commit('布局已更新');
  }
  document.addEventListener('pointerup',e=>{if(drag?.pointer===e.pointerId)drop(false);});
  document.addEventListener('pointercancel',e=>{if(drag?.pointer===e.pointerId)drop(true);});
  document.addEventListener('lostpointercapture',e=>{if(drag?.pointer===e.pointerId&&drag.captured&&e.target===drag.svg)drop(true);});
  document.addEventListener('click',e=>{
    if(suppressClick){e.stopImmediatePropagation();return;}
    const svg=e.target.closest('svg[data-editor-map]');
    if(svg && G.editorState().tool==='place' && !e.target.closest('.map-node:not(.placement-ghost)')) {
      e.stopImmediatePropagation();
      addAt(point(svg,e));
    }
  },true);
  document.addEventListener('keydown',e=>{
    const svg=e.target.closest('svg[data-editor-map]');
    if(!svg || G.editorState().tool!=='place' || !['ArrowUp','ArrowDown','ArrowLeft','ArrowRight','Enter',' '].includes(e.key))return;
    if(e.target!==svg)return;
    e.preventDefault(); e.stopImmediatePropagation();
    let p={x:Number(svg.dataset.ghostX)||192,y:Number(svg.dataset.ghostY)||114};
    if(e.key==='Enter'||e.key===' '){addAt(p);return;}
    if(e.key==='ArrowRight')p.x+=8;
    if(e.key==='ArrowLeft')p.x-=8;
    if(e.key==='ArrowUp')p.y-=8;
    if(e.key==='ArrowDown')p.y+=8;
    p=ghost(svg,p);svg.dataset.ghostX=p.x;svg.dataset.ghostY=p.y;
  });
})(window.SLOTGRID);

