'use strict';
((G)=>{
  const BASE_WALK_SPEED=4.8;
  const modeById=id=>G.state.modes.find(m=>m.id===id);
  G.mobilityEditor=()=>'<div class="mode-register">'+G.state.modes.map(m=>
    '<button data-action="edit-mode" data-value="'+G.esc(m.id)+'"><span><small>'+G.esc(m.short)+(G.state.mode===m.id?' · 当前':'')+'</small><b>'+G.esc(m.name)+'</b></span><span>'+m.speedKmh+' km/h<small>+'+m.overheadMin+' 分 · '+(m.stairs?'可走台阶':'避开台阶')+'</small></span>'+G.icon('chev',14)+'</button>').join('')+'</div>'+G.btn('edit-mode','+ 新建通行方式','','secondary');
  G.actions['edit-mode']=id=>{
    const existing=modeById(id),walk=BASE_WALK_SPEED;
    const m=existing||{id:'',name:'',short:'',speedKmh:walk,overheadMin:0,stairs:true};
    const ratio=+(walk/m.speedKmh).toFixed(3);
    const canDelete=Boolean(existing&&G.state.modes.length>1);
    G.sheet('MOBILITY / CALIBRATION',existing?'编辑通行方式':'新建通行方式',
      '<form id="mobility-form" class="editor-form" data-id="'+G.esc(m.id)+'"><div class="field-grid">'+
      '<label>名称<input name="name" required maxlength="20" placeholder="电动滑板" value="'+G.esc(m.name)+'"></label>'+
      '<label>顶部短标<input name="short" required maxlength="12" placeholder="SKATE" value="'+G.esc(m.short)+'"></label></div>'+
      '<label>速度（km/h）<span class="linked-input"><input aria-label="速度滑块" type="range" name="speedRange" min=".5" max="60" step=".1" value="'+m.speedKmh+'"><input aria-label="速度数值" type="number" name="speed" required min=".5" max="60" step="any" value="'+m.speedKmh+'"></span></label>'+
      '<label>相对步行基准（4.8 km/h）耗时倍率<span class="linked-input"><input aria-label="倍率滑块" type="range" name="ratioRange" min="'+(walk/60)+'" max="'+(walk/.5)+'" step="any" value="'+ratio+'"><input aria-label="倍率数值" type="number" name="ratio" step="any" value="'+ratio+'"></span></label>'+
      '<label>起步 / 停车额外耗时（分）<input type="number" name="overhead" required min="0" max="120" step="1" value="'+m.overheadMin+'"></label>'+
      '<label class="inline-check"><input name="stairs" type="checkbox" '+(m.stairs?'checked':'')+'>可走台阶捷径</label>'+
      '<button type="submit" class="primary">保存通行方式</button>'+
      (canDelete?G.btn('delete-mode','删除此方式',id,'text-btn danger'):(existing?'<p class="muted-note">至少需保留 1 种通行方式，无法删除最后一种。</p>':''))+'</form>');
  };
  document.addEventListener('input',e=>{
    const form=e.target.closest('#mobility-form');if(!form)return;
    const f=form.elements,field=e.target.name,value=e.target.valueAsNumber,walk=BASE_WALK_SPEED;
    if(!Number.isFinite(value)||value<=0)return;
    if(field==='speed'||field==='speedRange'){
      f.speedRange.value=f.speed.value=value;
      f.ratioRange.value=f.ratio.value=+(walk/value).toFixed(4);
    }else if(field==='ratio'||field==='ratioRange'){
      f.ratioRange.value=f.ratio.value=value;
      f.speedRange.value=f.speed.value=+(walk/value).toFixed(3);
    }
  });
  document.addEventListener('submit',e=>{
    const form=e.target;if(form.id!=='mobility-form')return;e.preventDefault();
    const f=form.elements,s=G.state,id=form.dataset.id||G.newId('mode'),old=modeById(id);
    const speed=Math.max(.5,Math.min(60,+f.speed.value||BASE_WALK_SPEED));
    const overhead=Math.max(0,Math.round(+f.overhead.value||0));
    const m={id,name:f.name.value.trim(),short:f.short.value.trim().toUpperCase(),speedKmh:+speed.toFixed(1),overheadMin:overhead,stairs:f.stairs.checked,builtin:!!old?.builtin};
    if(!m.name||!m.short)return G.toast('请填写名称和顶部短标');
    if(typeof G.onSaveMobility==='function'){
      G.onSaveMobility(m);
      return;
    }
    if(old)Object.assign(old,m);else s.modes.push(m);
    s.speeds[id]=m.speedKmh;s.overheads[id]=m.overheadMin;
    G.close();G.render();G.toast('通行方式已保存');
  });
  G.actions['delete-mode']=id=>{
    const s=G.state,m=modeById(id);
    if(!m)return;
    if(s.modes.length<=1)return G.toast('至少需保留 1 种通行方式');
    if(typeof G.onDeleteMobility==='function'){
      G.onDeleteMobility(id);
      return;
    }
    s.modes=s.modes.filter(v=>v.id!==id);delete s.speeds[id];delete s.overheads[id];
    if(s.mode===id)s.mode=s.modes[0].id;
    if(id==='snow')s.rain=false;
    G.close();G.render();G.toast('已删除通行方式：'+m.name);
  };
})(window.SLOTGRID);