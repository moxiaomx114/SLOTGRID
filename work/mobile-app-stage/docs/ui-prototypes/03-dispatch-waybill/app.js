(function dispatchWaybill() {
  'use strict';
  const F = window.CampusProtoFixtures;
  const store = window.CampusProtoState.createProtoStore();
  const parcel = F.baseTasks.find(task => task.category === 'parcel');
  const optionalTasks = F.baseTasks.filter(task => !task.required);
  const tabs = {
    trip: ['行程', 'ROUTE'], schedule: ['空窗', 'WINDOWS'],
    arrange: ['安排', 'PLAN'], profile: ['我的', 'RECORDS']
  };
  const views = { desktop: document.querySelector('#desktop-view'), mobile: document.querySelector('#mobile-view') };
  const tabbars = { desktop: document.querySelector('.desk-tabs'), mobile: document.querySelector('.phone-tabs') };
  const dialog = document.querySelector('#action-dialog');
  const feedback = document.querySelector('#feedback');
  const ui = {
    details: { desktop: new Set(), mobile: new Set() }, search: { desktop: '', mobile: '' },
    edge: { desktop: 0, mobile: 0 }, delivered: false, copying: false, sampleGeneration: 0
  };
  let feedbackTimer, pendingCommit, dialogInvoker;
  const esc = value => String(value).replace(/[&<>"']/g, ch => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
  const number = value => String(value).padStart(2, '0');
  const signed = value => value > 0 ? `+${value}` : String(value);
  function icon(key) {
    const paths = {
      trip: 'M3 19l5-12 5 7 8-10m-5 0h5v5', schedule: 'M3 5h18v16H3zM7 2v6m10-6v6M3 10h18',
      arrange: 'M3 6h7m4 0h7M3 12h12m4 0h2M3 18h3m4 0h11M10 3v6m5 0v6M6 15v6',
      profile: 'M8 5a4 4 0 1 0 8 0 4 4 0 1 0-8 0M3 21v-2a7 5 0 0 1 7-5h4a7 5 0 0 1 7 5v2z',
      handoff: 'M2 7h8m-8 5h5m5-9 10 9-10 9m-6-4 6-5-6-5',
      receipt: 'M4 3h16v18l-3-2-2 2-3-2-2 2-3-2-3 2zM8 8h8m-8 4h6'
    };
    return `<svg class="glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true"><path d="${paths[key]}"/></svg>`;
  }
  function parcelDrawing() {
    return `<svg class="parcel-drawing" viewBox="0 0 68 54" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M5 18 32 4l29 13-27 15zM5 18v19l29 14 27-16V17M34 32v19M17 12l29 14v8l5-3v-8L23 9"/><path d="m10 30 9 4m-9 0 6 3M43 40l12-7"/></svg>`;
  }
  function heading(en, zh, detail = '') {
    return `<div class="section-head"><div><p class="eyebrow">// ${en}</p><h3>${zh}</h3></div>${detail ? `<span class="minor">${detail}</span>` : ''}</div>`;
  }
  function tabNav(device, value) {
    return Object.entries(tabs).map(([key,[zh,en]]) =>
      `<button type="button" data-action="tab" data-key="${key}" ${key === value ? 'aria-current="page"' : ''}>${icon(key)}<span>${zh}</span>${device === 'desktop' ? `<span class="tab-en">${en}</span>` : ''}</button>`
    ).join('');
  }
  function routeStops(p) {
    return [
      { place: p.startPlace, when: p.startClock, type: '出发', text: '手动起点', path: [] },
      ...p.stops.map(stop => ({ place: stop.place, when: stop.arriveClock, type: stop.done ? '已办理' : stop.label,
        text: `${stop.travelMin} 分路程 / ${stop.done ? '已完成' : `排队 ${stop.queueMin} 分`}`, path: stop.path })),
      { place: p.goalPlace, when: p.goalArriveClock, type: '到课', text: `最晚 ${p.deadlineClock}`, path: p.finalPath }
    ];
  }
  function shortName(name) {
    return name.replace('菜鸟驿站','驿站').replace('教学楼','').replace('食堂','');
  }
  function network() {
    const nodes = Object.fromEntries(F.nodes.map(n => [n.id,n]));
    const lines = F.edges.map(([a,b]) => `<path d="M${nodes[a].x} ${nodes[a].y}L${nodes[b].x} ${nodes[b].y}"/>`).join('');
    return `<svg class="network" viewBox="65 35 550 320" preserveAspectRatio="none" fill="none" stroke="currentColor" stroke-width="1.3" aria-hidden="true">${lines}${F.nodes.map(n => `<circle cx="${n.x}" cy="${n.y}" r="3" fill="currentColor"/>`).join('')}</svg>`;
  }
  const routeNetwork = network();
  function lane(state, plan) {
    const stops = routeStops(plan);
    const chosen = stops.find(stop => stop.place === state.selectedNodeId) || stops[0];
    const points = stops.map((_, i) => [8 + 84 * i/(stops.length-1), 75 - 58 * i/(stops.length-1)]);
    const nodes = stops.map((stop, i) => {
      const [x,y] = points[i];
      return `<button type="button" class="station" style="--x:${x}%;--y:${y}%" data-action="node" data-key="${esc(stop.place)}" aria-pressed="${stop === chosen}" aria-label="查看${esc(stop.place)}，${stop.when}"><b>${number(i+1)}</b><small>${esc(shortName(stop.place))}</small></button>`;
    }).join('');
    return `<section class="lane" aria-label="交接路线示意图">
      <p class="eyebrow">// HANDOFF LANE</p><h2>交接路线</h2>
      <div class="lane-canvas">${routeNetwork}<svg class="lane-slash" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true"><polyline points="${points.map(point=>point.join(',')).join(' ')}" fill="none" stroke="currentColor" stroke-width="3" vector-effect="non-scaling-stroke" ${plan.unreachable ? 'stroke-dasharray="4 5"' : ''}/></svg>${nodes}</div>
      <div class="lane-info"><b>${esc(chosen.place)} / ${chosen.when}</b><span>${esc(chosen.type)} · ${esc(chosen.text)}</span></div>
    </section>`;
  }
  function ticket(state, plan) {
    const done = state.completedTaskIds.has(parcel.id);
    const stop = plan.stops.find(s => s.id === parcel.id);
    return `<article class="ticket ${done ? 'done' : ''}" aria-label="可撕取件凭条">
      <div class="ticket-top"><span class="ticket-id">PICKUP STUB</span><strong class="ticket-state">${done ? '已取件' : '待取件'}</strong></div>
      <div class="ticket-core"><div><p class="eyebrow">取件凭条</p><h3>${esc(parcel.place)}</h3></div>${parcelDrawing()}</div>
      <p class="code-caption">样例取件码</p><strong class="code">${esc(parcel.pickupCode)}</strong>
      <div class="tear-tags" aria-label="办理条件"><span>${done ? '排队已结清' : `排队 ${parcel.baseQueue} 分`}</span><span>${done ? '办理已完成' : `办理 ${parcel.service} 分`}</span><span>${stop ? `预计 ${stop.arriveClock} 到站` : '站点不可达'}</span></div>
      <div class="ticket-actions"><button type="button" data-action="copy" aria-busy="${ui.copying}" ${ui.copying ? 'disabled' : ''}>${ui.copying ? '正在复制…' : '复制取件码'}</button>
      <button type="button" class="collect" data-action="collect" aria-pressed="${done}">${done ? '撤销已取件' : '标记已取件'}</button></div>
    </article>`;
  }
  function figures(plan) {
    const gap = plan.unreachable ? '—' : signed(plan.slackMin);
    return `<div class="figures" aria-label="本端行程核算">
      <div class="figure"><span>预计到课</span><b>${plan.unreachable ? '—' : plan.goalArriveClock}</b></div>
      <div class="figure"><span>最晚到课</span><b>${plan.deadlineClock}</b></div>
      <div class="figure"><span>${plan.unreachable ? '站点不可达' : plan.slackMin < 0 ? '到课超时' : '到课余量'}</span><b>${gap}</b><small>分</small></div>
    </div>`;
  }
  function handoff(plan) {
    const next = plan.stops.find(stop => !stop.done);
    const label = ui.delivered ? '已确认到课' : !plan.feasible ? '交接待复核' : next ? `确认下一站交接 · ${next.place}` : `确认到课 · ${plan.goalPlace}`;
    return `<button type="button" class="handoff" data-action="handoff" ${!plan.feasible || ui.delivered ? 'disabled' : ''}>
      ${icon('handoff')}<span class="strip-label">NEXT HANDOFF</span><span class="strip-title">${esc(label)}</span><span class="strip-arrow" aria-hidden="true">→</span>
    </button>`;
  }
  function mobileLane(state, plan) {
    const stops = routeStops(plan);
    const chosen = stops.find(stop => stop.place === state.selectedNodeId) || stops[0];
    return `<section class="phone-next"><div class="next-head"><div><p class="eyebrow">当前查看 / ${esc(chosen.type)}</p><h3>${esc(chosen.place)}</h3></div><b>${chosen.when}</b></div>
      <div class="mobile-lane" aria-label="切换查看站点">${stops.map((stop,i) => `<button type="button" data-action="node" data-key="${esc(stop.place)}" aria-pressed="${stop === chosen}">${number(i+1)}<br>${esc(shortName(stop.place))}</button>`).join('')}</div>
    </section>`;
  }
  function drill(state, plan, candidate) {
    const canRescue = state.mobility !== 'bike' && !plan.feasible && candidate.feasible;
    return `<section>${heading('QUEUE DRILL','排队演练', `莘子园 / 现排 ${state.lunchQueue} 分`)}
      <div class="controls">${[10,15,20].map(delta=>`<button type="button" data-action="queue" data-key="${delta}" aria-label="排队增加 ${delta} 分钟" ${state.lunchQueue >= 90 ? 'disabled' : ''}>+${delta}</button>`).join('')}
      <button type="button" class="sample" data-action="sample">载入 50 分钟拥堵样例</button>
      ${canRescue ? '<button type="button" class="rescue" data-action="rescue">应用骑行方案并核对</button>' : ''}</div>
      <p class="board-foot">${plan.unreachable ? '有站点无法抵达，请到安排页恢复路段通行。' : `${esc(store.modeLabel(plan.mode))} / 路上 ${plan.totalTravelMin} 分钟。${!plan.feasible ? ` 当前超时 ${Math.abs(plan.slackMin)} 分钟。` : ''}`}${canRescue ? ` 骑行预计 ${candidate.goalArriveClock} 到课，余 ${candidate.slackMin} 分。` : ''}</p>
    </section>`;
  }
  function disclosure(device, key, title, content) {
    return `<details data-detail="${key}" ${ui.details[device].has(key) ? 'open' : ''}><summary>${title}</summary>${content}</details>`;
  }
  function trace(device, d, p) {
    const agents = d.agentTrace.map((agent,i) => {
      let detail = agent.detail, status = agent.status;
      if (i === 2) {
        status = p.unreachable ? '路网不可达' : p.feasible ? '候选已生成' : '预计超时';
        detail = p.unreachable ? '调整路段封闭后重新规划。' : `${store.modeLabel(p.mode)}预计 ${p.goalArriveClock} 抵达${p.goalPlace}，距截止 ${signed(p.slackMin)} 分。`;
      }
      if (i === 3) {
        status = p.feasible ? '审核通过' : '审核待处理';
        detail = p.feasible ? `各站可达，预计在 ${p.deadlineClock} 前到课。` : `请调整通行方式、路段或事项后再次核对。最晚到课 ${p.deadlineClock}。`;
      }
      return `<li><b>${agent.index} / ${esc(agent.role)}</b> <small>${esc(status)}</small><p>${esc(detail)}</p></li>`;
    }).join('');
    return disclosure(device,'trace','四角色审核 · 场景回放',`<ol class="entries">${agents}</ol>`);
  }
  function trip(device, state, d, p, candidate) {
    const stage = device === 'desktop' ? `<div class="route-board"><div class="dispatch-grid">${lane(state,p)}${ticket(state,p)}</div>${handoff(p)}</div>` :
      `<div class="phone-title"><div><p class="eyebrow">// POCKET WAYBILL</p><h2>随身任务单</h2></div>${icon('receipt')}</div>${mobileLane(state,p)}${ticket(state,p)}${handoff(p)}`;
    return `<div class="view-stack">${stage}${figures(p)}${drill(state,p,candidate)}${trace(device,d,p)}</div>`;
  }
  function historyRows(device) {
    const term = ui.search[device].trim().toLowerCase();
    const matches = F.roomSwitchAlerts.filter(item => [item.course,item.slot,item.fromRoom,item.toRoom,item.kind].some(text=>text.toLowerCase().includes(term)));
    return matches.map(item=>`<li><b>${esc(item.course)}</b> <small>${esc(item.kind)}</small><p>${esc(item.slot)} / ${esc(item.deltaCommute)}</p><p>${esc(item.fromRoom)} → ${esc(item.toRoom)}</p><small>${esc(item.period)}</small></li>`).join('') || '<li>没有匹配的历史预警。</li>';
  }
  function history(device) {
    return disclosure(device,'history','第 12 → 13 周历史预警回放',`<label class="inline">筛选预警 <input type="search" data-action="search" value="${esc(ui.search[device])}" placeholder="课程或教室名称"></label><ul class="entries" data-results>${historyRows(device)}</ul>`);
  }
  function title(en,zh) { return `<header class="view-heading"><p class="eyebrow">// ${en}</p><h2>${zh}</h2></header>`; }
  function schedule(device) {
    return `<div class="view-stack">${title('TIMETABLE WINDOWS','课间空窗')}<div>${F.scheduleWindows.map(win=>`<button type="button" class="window" data-action="window" data-key="${win.id}">
      <div><b>${esc(win.day)} / ${esc(win.span)}</b><br><span>${esc(win.from)} → ${esc(win.to)}</span></div>
      <div class="net"><b>${signed(win.netMin)}</b><br><small>课表样例净余 / 分</small></div><small>${esc(win.tierLabel.split('｜').pop())} · 预留 ${win.buffer} 分</small>
      <span class="transfer">带入安排 →</span></button>`).join('')}</div>${history(device)}</div>`;
  }
  function arrange(device, state, d, p, candidate) {
    const edge = F.edges[ui.edge[device]];
    const key = store.edgeKey(edge[0],edge[1]);
    return `<div class="view-stack">${title('ROUTE PLAN','行程安排')}
      <section>${heading('ASSIGNMENT',`${esc(p.startPlace)} → ${esc(p.goalPlace)}`, `${p.startClock} 出发`)}${figures(p)}</section>
      <fieldset class="form-group"><legend>通行方式</legend><div class="choices">${['walk','bike','snow'].map(mode=>`<label class="choice"><input type="radio" name="${device}-mode" data-action="mode" data-key="${mode}" ${state.mobility === mode ? 'checked' : ''}>${store.modeLabel(mode)}</label>`).join('')}</div></fieldset>
      <fieldset class="form-group"><legend>到课提前量</legend><label class="inline"><input type="range" min="0" max="25" step="1" value="${state.buffer}" data-action="buffer" aria-label="到课提前量"><b data-buffer>${state.buffer} 分钟</b></label></fieldset>
      <fieldset class="form-group"><legend>顺路事项</legend><p class="minor">必办 / ${F.baseTasks.filter(t=>t.required).map(t=>esc(t.label)).join('、')}</p>${optionalTasks.map(t=>`<label class="opt-task"><input type="checkbox" data-action="task" data-key="${t.id}" ${state.selectedTaskIds.has(t.id) ? 'checked' : ''}>${esc(t.label)} / 可选</label>`).join('')}</fieldset>
      <fieldset class="form-group"><legend>路段通行</legend><div class="controls"><select class="edge-select" aria-label="选择路段" data-action="edge">${F.edges.map(([a,b],i)=>`<option value="${i}" ${i === ui.edge[device] ? 'selected' : ''}>${esc(a)} — ${esc(b)}</option>`).join('')}</select>
      <label class="switch-label"><input type="checkbox" role="switch" data-action="closed" ${state.blockedEdges.has(key) ? 'checked' : ''}>临时封闭</label></div></fieldset>
      ${drill(state,p,candidate)}${trace(device,d,p)}</div>`;
  }
  function profile(device,state,d,p) {
    const total = state.selectedTaskIds.size;
    const complete = [...state.selectedTaskIds].filter(id=>state.completedTaskIds.has(id)).length;
    return `<div class="view-stack">${title('DISPATCH RECORDS','我的任务记录')}
      <section>${heading('HANDOFF RECORD','交接进度',`${complete} / ${total} 项完成`)}<progress class="record-progress" max="${total}" value="${complete}" aria-label="交接进度"></progress>
      <ul class="entries">${F.baseTasks.filter(t=>state.selectedTaskIds.has(t.id)).map(t=>`<li><b>${esc(t.label)}</b><p>${state.completedTaskIds.has(t.id) ? '已完成' : '待办理'} / ${esc(t.place)}</p></li>`).join('')}</ul></section>
      ${history(device)}${trace(device,d,p)}
      <section>${heading('SCENARIO SOURCE','场景来源')}<p class="byline">${esc(F.provenanceNote)}</p><button type="button" data-action="reset">恢复基线任务单</button></section>
    </div>`;
  }
  function deviceOf(el) { return el?.closest('[data-device]')?.dataset.device; }
  function keyOf(el) {
    return el && el.dataset ? [el.dataset.action || '',el.dataset.key || '',el.closest('details')?.dataset.detail || '',el.tagName] : [];
  }
  function equivalent(device, key) {
    if (!device || !key.length) return null;
    const root = document.querySelector(`[data-device="${device}"]`);
    return Array.from(root.querySelectorAll('[data-action],summary')).find(el=>key.every((v,i)=>keyOf(el)[i]===v));
  }
  function render(state = store.getState(), d = store.getDerived()) {
    const focused = document.activeElement;
    const origin = deviceOf(focused), key = keyOf(focused);
    document.querySelector('#phone-clock').textContent = state.startClock;
    for (const device of ['desktop','mobile']) {
      const view = device === 'mobile' ? state.mobileTab : state.desktopView;
      const p = device === 'mobile' ? d.mobilePlan : d.desktopPlan;
      const candidate = device === 'mobile' ? d.bikeMobile : d.bikeDesktop;
      const moved = views[device].dataset.view !== view;
      views[device].dataset.view = view;
      tabbars[device].innerHTML = tabNav(device,view);
      views[device].innerHTML = { trip, schedule, arrange, profile }[view](device,state,d,p,candidate);
      if (device === 'mobile' && moved) views.mobile.scrollTop = 0;
    }
    const restored = equivalent(origin,key) || (origin && tabbars[origin].querySelector('[aria-current]'));
    if (origin && restored && !restored.disabled) restored.focus({preventScroll:true});
  }
  function say(message) {
    clearTimeout(feedbackTimer);
    feedback.textContent = message;
    feedbackTimer = setTimeout(()=> { feedback.textContent = ''; }, 3500);
  }
  function resetSample(congestion) {
    ui.delivered = false;
    ui.sampleGeneration++;
    store.resetBaseline();
    if (congestion) store.loadCongestion50();
    store.selectNode(parcel.place);
    say(congestion ? '已载入 50 分钟拥堵样例，行程已按步行重算。' : '已恢复基线任务单。');
  }
  function openDialog(invoker, titleText, description, commitLabel, onCommit, manual) {
    dialogInvoker = [deviceOf(invoker),keyOf(invoker)];
    document.querySelector('#dialog-title').textContent = titleText;
    document.querySelector('#dialog-description').textContent = description;
    const input = document.querySelector('#manual-code');
    input.hidden = !manual;
    if (manual) input.value = parcel.pickupCode;
    dialog.querySelector('[value="confirm"]').textContent = commitLabel;
    pendingCommit = onCommit;
    dialog.returnValue = '';
    dialog.showModal();
    if (manual) { input.focus(); input.select(); }
  }
  dialog.addEventListener('close', () => {
    const commit = pendingCommit;
    pendingCommit = null;
    if (dialog.returnValue === 'confirm' && commit) commit();
    if (dialogInvoker) {
      const target = equivalent(...dialogInvoker);
      if (target && !target.disabled) target.focus({preventScroll:true});
      dialogInvoker = null;
    }
  });
  async function copyCode(button) {
    if (ui.copying) return;
    const invoker = [deviceOf(button),keyOf(button)];
    const generation = ui.sampleGeneration;
    ui.copying = true;
    button.setAttribute('aria-busy','true');
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(parcel.pickupCode);
        copied = true;
      }
    } catch { /* Local-file clipboard access depends on the browser. */ }
    if (!copied) {
      const input = document.createElement('textarea');
      input.value = parcel.pickupCode;
      input.className = 'sr-only';
      document.body.append(input);
      input.select();
      try { copied = document.execCommand('copy'); } catch { /* Manual selection below. */ }
      input.remove();
    }
    ui.copying = false;
    if (generation !== ui.sampleGeneration) { render(); return; }
    if (copied) {
      store.copyPickupCode(parcel.pickupCode);
      say(`已复制取件码 ${parcel.pickupCode}。`);
      equivalent(...invoker)?.focus({preventScroll:true});
    } else {
      render();
      const source = equivalent(...invoker);
      if (source && !dialog.open) openDialog(source,'手动复制取件码','浏览器未允许写入剪贴板。使用系统复制命令或长按选中的取件码。','关闭',null,true);
    }
  }
  function handoffDialog(button, p) {
    if (!p.feasible || ui.delivered) return;
    const next = p.stops.find(s=>!s.done);
    const label = next ? next.label : '到课';
    const place = next ? next.place : p.goalPlace;
    openDialog(button,`确认${label}`,next ? `在${place}完成${label}后确认，任务单将更新到下一站。` : `全部顺路事项已交接，确认已抵达${place}。`,
      `确认${label}`,()=> {
        if (next) {
          store.toggleTaskDone(next.id);
          const following = store.getDerived().nextStop;
          store.selectNode(following ? following.place : p.goalPlace);
        } else {
          ui.delivered = true;
          render();
        }
        say(`已确认${label}。`);
      });
  }
  document.addEventListener('click', event => {
    const button = event.target.closest('button[data-action]');
    if (!button || button.disabled) return;
    const device = deviceOf(button), action = button.dataset.action, key = button.dataset.key;
    const d = store.getDerived(), p = device === 'mobile' ? d.mobilePlan : d.desktopPlan;
    switch (action) {
      case 'tab': device === 'mobile' ? store.setMobileTab(key) : store.setDesktopView(key); break;
      case 'node': store.selectNode(key); break;
      case 'sample': resetSample(true); break;
      case 'reset': openDialog(button,'恢复基线任务单','取件记录、排队演练、封闭路段和课间安排将恢复到初始样例。','恢复任务单',()=>resetSample(false)); break;
      case 'queue': ui.delivered = false; store.addQueue(Number(key)); say(`莘子园队列已更新至 ${store.getState().lunchQueue} 分钟。`); break;
      case 'rescue': ui.delivered = false; store.applyBikeRescue(); say('已应用骑行方案，两端已分别核对预计到课时刻。'); break;
      case 'copy': copyCode(button); break;
      case 'collect':
        ui.delivered = false;
        store.toggleTaskDone(parcel.id);
        say(store.getState().completedTaskIds.has(parcel.id) ? '已标记取件，后续行程已重算。' : '已恢复待取件状态。');
        break;
      case 'window': ui.delivered = false; store.selectWindow(key,true); say('已将课间空窗带入两端安排页。'); break;
      case 'handoff': handoffDialog(button,p); break;
    }
  });
  document.addEventListener('input',event => {
    const el = event.target, device = deviceOf(el);
    if (el.dataset.action === 'buffer') el.closest('label').querySelector('[data-buffer]').textContent = `${el.value} 分钟`;
    if (el.dataset.action === 'search') {
      ui.search[device] = el.value;
      el.closest('details').querySelector('[data-results]').innerHTML = historyRows(device);
    }
  });
  document.addEventListener('change',event=>{
    const el = event.target, device = deviceOf(el);
    switch (el.dataset.action) {
      case 'mode': ui.delivered = false; store.setMobility(el.dataset.key); break;
      case 'task': ui.delivered = false; store.toggleTaskSelected(el.dataset.key); break;
      case 'buffer': ui.delivered = false; store.setBuffer(Number(el.value)); break;
      case 'edge': ui.edge[device] = Number(el.value); render(); break;
      case 'closed': {
        ui.delivered = false;
        const [a,b] = F.edges[ui.edge[device]];
        store.toggleEdgeBlocked(a,b);
        say(`${a} — ${b} ${el.checked ? '已封闭' : '已恢复'}，行程已重算。`);
        break;
      }
    }
  });
  document.addEventListener('toggle',event=>{
    const el = event.target;
    if (!el.matches('details[data-detail]') || !el.isConnected) return;
    const details = ui.details[deviceOf(el)];
    if (el.open) details.add(el.dataset.detail); else details.delete(el.dataset.detail);
  },true);
  document.querySelector('#campus').textContent = F.campusTitle;
  store.subscribe(render);
})();
