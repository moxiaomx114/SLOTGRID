'use strict';
((G)=>{
  const kinds={'取件码':'快递取件凭据','取餐码':'餐饮取餐凭据','预约号':'预约凭据','普通任务':'普通任务'};
  // Each nine-bit symbol records wide (1) and narrow (0) alternating bars and spaces.
  const alphabet='0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-. $/+%';
  const encodings=[
    0x034,0x121,0x061,0x160,0x031,0x130,0x070,0x025,0x124,0x064,
    0x109,0x049,0x148,0x019,0x118,0x058,0x00d,0x10c,0x04c,0x01c,
    0x103,0x043,0x142,0x013,0x112,0x052,0x007,0x106,0x046,0x016,
    0x181,0x0c1,0x1c0,0x091,0x190,0x0d0,0x085,0x184,0x0c4,
    0x0a8,0x0a2,0x08a,0x02a
  ];
  function barcode(code){
    if(!code||[...code].some(c=>!alphabet.includes(c)))return '';
    let x=10,bars='';
    for(const c of '*'+code+'*'){
      const bits=c==='*'?0x094:encodings[alphabet.indexOf(c)];
      for(let i=8;i>=0;i--){
        const width=bits&(1<<i)?3:1;
        if(i%2===0)bars+='<rect x="'+x+'" width="'+width+'" height="32"/>';
        x+=width;
      }
      x++;
    }
    return '<svg class="code39" role="img" aria-label="Code 39 条码 '+G.esc(code)+'" viewBox="0 0 '+(x+9)+' 32" preserveAspectRatio="none">'+bars+'</svg>';
  }
  G.ticketButton=id=>G.btn('edit-ticket','编辑凭据',id,'ticket-edit');
  G.ticket=st=>{
    const kind=st.credential||'普通任务',code=kind==='普通任务'?'':(st.pickupCode||'');
    const title=kind==='取餐码'&&/咖啡|美式/.test(st.action)?'咖啡取餐凭据':kinds[kind]||'普通任务';
    return '<section class="ticket"><div class="line"><b>'+G.icon(kind==='普通任务'?'pin':'box')+' '+title+'</b>'+G.ticketButton(st.eventId||st.id)+'</div>'+
      (code?'<strong>'+G.esc(code)+'</strong>':'')+'<div class="ticket-tail">'+barcode(code)+'<small>'+G.esc(st.note||st.name)+'</small></div></section>';
  };
  const record=id=>G.state.events.find(e=>e.id===id)||G.state.campus.stops?.find(st=>st.id===id);
  G.actions['edit-ticket']=id=>{
    const row=record(id);if(!row)return;
    const type=row.credential||(row.pickupCode?'取件码':'普通任务');
    G.sheet('STOP / RECEIPT','顺路凭据','<form class="editor-form" id="receipt-form" data-id="'+G.esc(id)+'"><div class="field-grid"><label>凭据类型<select name="kind">'+Object.keys(kinds).map(k=>'<option '+(type===k?'selected':'')+'>'+k+'</option>').join('')+'</select></label><label>对应建筑<select name="node">'+G.nodeOptions(row.nodeId)+'</select></label></div>'+
      '<label class="credential-number" '+(type==='普通任务'?'hidden':'')+'>凭据编号<input name="code" maxlength="32" placeholder="4-2-1988" value="'+G.esc(row.pickupCode||'')+'"></label>'+
      '<label>位置备注<input name="note" maxlength="80" placeholder="如一楼东侧取餐口" value="'+G.esc(row.note||'')+'"></label><button class="primary" type="submit">保存凭据</button></form>');
  };
  document.addEventListener('change',e=>{
    if(e.target.matches('#receipt-form [name=kind]'))e.target.form.querySelector('.credential-number').hidden=e.target.value==='普通任务';
  });
  document.addEventListener('submit',e=>{
    const form=e.target;if(form.id!=='receipt-form')return;e.preventDefault();
    const row=record(form.dataset.id),f=form.elements;
    if(!row)return;
    const code=f.kind.value==='普通任务'?'':f.code.value.trim().toUpperCase();
    if([...code].some(c=>!alphabet.includes(c)))return G.toast('Code 39 支持英文、数字、空格及 - . $ / + %');
    const building=G.node(f.node.value);
    if(!building)return G.toast('请选择当前校区已入图楼宇');
    const changes={credential:f.kind.value,pickupCode:code,note:f.note.value.trim(),nodeId:building.id};
    if(G.state.events.includes(row))return G.saveRouteEvent({...row,...changes,campusId:G.state.campus.id,placeName:building.name},
      {closeSheet:true,toast:'凭据已保存'});
    Object.assign(row,changes);G.persist();G.close();G.render();
  });
  const presets={};
  function customChips(kind){
    G.state.deletedBuiltinPhrases ||= {suggest:[],incident:[]};
    G.state.deletedBuiltinPhrases ||= {suggest:[],incident:[]};
    const removed=G.state.deletedBuiltinPhrases[kind];
    const chips=[...(presets[kind]||[]).filter(phrase=>!removed.includes(phrase)).map(phrase=>[phrase,'builtin',phrase]),
      ...G.state.phrases[kind].map((phrase,i)=>[phrase,'custom',i])];
    return chips.map(([phrase,type,id])=>'<span class="phrase-pair">'+G.btn(kind==='suggest'?'suggest':'incident-pick',G.esc(phrase),phrase,'chip')+
      G.btn('phrase-delete','×',kind+'|'+type+'|'+id,'phrase-remove').replace(' data-action',' aria-label="删除 '+G.esc(phrase)+'" data-action')+'</span>').join('')
      +(removed.length?G.btn('phrase-restore','恢复默认短语',kind,'text-btn'):'');
  }
  G.phraseEditor=(kind,defaults)=>{
    presets[kind]=defaults;
    return '<div class="phrase-editor" data-kind="'+kind+'"><span class="custom-chips">'+customChips(kind)+'</span>'+G.btn('phrase-open','+ 自定义',kind,'chip')+
    '<form hidden class="phrase-form"><input name="phrase" aria-label="新快捷短语" placeholder="输入常用短语" maxlength="80" required><button type="submit">添加</button></form></div>';
  };
  G.actions['phrase-open']=(_,e,button)=>{
    const form=button.parentElement.querySelector('form');form.hidden=!form.hidden;if(!form.hidden)form.elements.phrase.focus();
  };
  G.actions['phrase-delete']=async(value,e,button)=>{
    const [kind,type,id]=value.split('|');
    const chips=button.closest('.custom-chips');
    button.disabled=true;
    try{
      if(type==='builtin'){
        await G.persistPresetPhrase?.('setPresetPhraseDeleted',{kind,text:id});
        if(!G.state.deletedBuiltinPhrases[kind].includes(id))G.state.deletedBuiltinPhrases[kind].push(id);
      }else G.state.phrases[kind].splice(+id,1);
      chips.innerHTML=customChips(kind);G.persist();
    }catch(error){button.disabled=false;G.toast(error.message);}
  };
  G.actions['phrase-restore']=async(kind,e,button)=>{
    button.disabled=true;
    try{
      await G.persistPresetPhrase?.('restoreDefaultPhrases',{kind});
      G.state.deletedBuiltinPhrases[kind]=[];
      button.closest('.custom-chips').innerHTML=customChips(kind);G.persist();
    }catch(error){button.disabled=false;G.toast(error.message);}
  };
  document.addEventListener('submit',e=>{
    const form=e.target;if(!form.matches('.phrase-form'))return;e.preventDefault();
    const box=form.closest('.phrase-editor'),kind=box.dataset.kind,phrase=form.elements.phrase.value.trim();
    if(!phrase)return;
    if(!G.state.phrases[kind].includes(phrase))G.state.phrases[kind].push(phrase);
    box.querySelector('.custom-chips').innerHTML=customChips(kind);form.reset();form.hidden=true;G.persist();
  });
})(window.SLOTGRID);
