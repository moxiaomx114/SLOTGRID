(function () {
  'use strict';

  const F = window.CampusProtoFixtures;
  const engine = window.CampusProtoState;
  const store = engine.createProtoStore();
  const required = F.baseTasks.filter(task => task.required);
  const parcel = F.baseTasks.find(task => task.category === 'parcel');
  const tabs = [
    ['trip', '行程', 'TRIP'], ['schedule', '空窗', 'WINDOWS'],
    ['arrange', '安排', 'PLAN'], ['profile', '我的', 'PROFILE']
  ];
  const paths = {
    trip: '<path d="M3 19V9l6-4 6 4 6-4v10l-6 4-6-4-6 4ZM9 5v10m6-6v10"/>',
    schedule: '<path d="M3 6h18v15H3zM7 3v6m10-6v6M3 11h18m-14 4h3m3 0h3"/>',
    arrange: '<path d="M3 6h8m5 0h5M3 12h2m5 0h11M3 18h10m5 0h3M11 3h4v6h-4zM5 9h4v6H5zm9 6h4v6h-4z"/>',
    profile: '<path d="M7 5l5-3 5 3v5l-5 3-5-3zM3 21v-3l5-3h8l5 3v3z"/>',
    dining: '<path d="M3 13h18l-3 6H6zM8 3v3l-2 2v2m7-8v4l-2 2v2m7-6v3l-2 2"/>',
    parcel: '<path d="m3 7 9-5 9 5v10l-9 5-9-5zM3 7l9 5 9-5M12 12v10m-5-17 9 5"/>',
    print: '<path d="M6 9V3h12v6M6 18H3V9h18v9h-3M7 15h10v7H7zm9-3h2"/>',
    lock: '<path d="M5 10h14v11H5zM8 10V6l2-3h4l2 3v4m-4 4v3"/>',
    clear: '<path d="M5 10h14v11H5zM8 10V6l2-3h4l2 3m-7 9 2 2 4-4"/>',
    arrow: '<path d="M3 12h17m-6-6 6 6-6 6"/>',
    road: '<path d="M7 3 3 21M17 3l4 18M12 3v4m0 3v4m0 3v4"/>',
    check: '<path d="m4 12 5 5L20 6"/>'
  };
  const icon = key => '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="miter" aria-hidden="true">' + paths[key] + '</svg>';
  const escape = value => String(value).replace(/[&<>"']/g, char => ({'&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;'}[char]));
  const planFor = (d, device) => device === 'mobile' ? d.mobilePlan : d.desktopPlan;
  const signed = value => value > 0 ? '+' + value : String(value).replace('-', '−');
  const sectionTitle = (zh, en, aside = '') => '<div class="section-title"><h3>' + zh + '</h3><span>' + en + '</span>' + aside + '</div>';
  const act = (key, label, extra = '') => '<button type="button" data-action="' + key + '" data-key="' + key + '" ' + extra + '>' + label + '</button>';
  const ui = {
    desktop: {edge: 0, filter: '', folds: new Set()},
    mobile: {edge: 0, filter: '', folds: new Set()}
  };
  let timer, pendingDecision, batch = false;
  const decision = document.querySelector('#decision');
  decision.setAttribute('aria-labelledby', 'decision-title');
  document.querySelector('#campus').textContent = F.campusTitle;

  function blockers(state, plan) {
    const list = required.filter(t => !state.selectedTaskIds.has(t.id)).map(t => '缺少必办事项：' + t.label);
    if (plan.unreachable) list.push('所选站点与终点无法全部连通，请在安排页恢复路段。');
    else if (!plan.feasible) list.push('预计 ' + plan.goalArriveClock + ' 到达，比最晚到课时间 ' + plan.deadlineClock + ' 晚 ' + Math.abs(plan.slackMin) + ' 分钟。');
    return list;
  }

  function nav(view, device) {
    return tabs.map(([key, zh, en]) =>
      '<button data-action="view" data-key="view-' + key + '" data-value="' + key + '" aria-controls="' + device + '-workspace"' +
      (view === key ? ' aria-current="page"' : '') + '>' + icon(key) + '<b>' + zh + '</b><small>' + en + '</small></button>').join('');
  }

  // Draw the fixture network in its original schematic coordinates. Extruded stations
  // identify scheduled visits; the heavier segments follow the current Dijkstra result.
  function network(state, plan) {
    const nodes = new Map(F.nodes.map(n => [n.id, n]));
    const scheduled = new Set([plan.startPlace, ...plan.stops.map(s => s.place), plan.goalPlace]);
    const links = F.edges.map(([a, b]) => {
      const n = nodes.get(a), m = nodes.get(b), key = engine.edgeKey(a, b);
      const cls = state.blockedEdges.has(key) ? 'road-closed' : plan.activeEdgeKeys.has(key) ? 'road-route' : 'road-open';
      return {cls, line: '<path class="' + cls + '" d="M' + n.x + ',' + n.y + ' L' + m.x + ',' + m.y + '"/>'};
    });
    const roads = links.filter(r => r.cls !== 'road-route').concat(links.filter(r => r.cls === 'road-route')).map(r => r.line).join('');
    const marks = F.nodes.map(n => {
      if (!scheduled.has(n.id)) return '<rect class="map-minor" x="' + (n.x-3) + '" y="' + (n.y-3) + '" width="6" height="6"/>';
      const labelX = n.id === plan.goalPlace ? 0 : (n.id === plan.startPlace ? 0 : 17);
      const labelY = n.id === plan.startPlace || n.id === plan.goalPlace ? -30 : -12;
      return '<g transform="translate(' + n.x + ' ' + n.y + ')"><path class="plinth" d="m-12-11 13-7 12 6v12L0 7l-12-6z"/><path class="plinth-top" d="m-12-11 13-7 12 6-13 7z"/><path class="plinth-edge" d="M0-5V7"/><text x="' + labelX + '" y="' + labelY + '" text-anchor="' + (labelX ? 'start' : 'middle') + '">' + n.short + '</text></g>';
    }).join('');
    return '<figure class="network"><figcaption><b>路线示意</b><span>' + F.nodes.length + ' 节点 / ' + F.edges.length + ' 路段</span></figcaption><svg viewBox="66 28 545 307" role="img" aria-label="校内路网，粗线表示当前行程"><g>' + roads + '</g>' + marks + '</svg></figure>';
  }

  function itinerary(plan) {
    const visits = [
      {name: plan.startPlace, time: plan.startClock, type: '出发'},
      ...plan.stops.map(s => ({name:s.place, time:s.arriveClock, type:s.done ? '已办理' : '抵达'})),
      {name: plan.goalPlace, time: plan.unreachable ? '—' : plan.goalArriveClock, type:'到课'}
    ];
    return '<ol class="timeline">' + visits.map(v => '<li><time>' + v.time + '</time><b>' + v.name + '</b><small>' + v.type + '</small></li>').join('') + '</ol>';
  }

  function overview(state, plan, device) {
    const blocked = blockers(state, plan).length > 0;
    const time = plan.unreachable ? '—' : signed(plan.slackMin);
    const status = blocked ? '审核阻塞' : state.planConfirmed ? '审核通过' : '待复核';
    return '<section class="summary"><div class="summary-main"><div class="summary-state"><span class="state ' +
      (blocked || !state.planConfirmed ? 'pending' : '') + '">' + status + '</span><small>' + engine.modeLabel(plan.mode) + '</small></div>' +
      '<div class="metric"><label>到课余量</label><div><strong>' + time + '</strong><span> 分钟</span></div></div>' +
      '<div class="clock-pair"><div><small>预计到达</small><b>' + (plan.unreachable ? '—' : plan.goalArriveClock) + '</b></div><div><small>最晚到课</small><b>' + plan.deadlineClock + '</b></div></div></div>' +
      (device === 'desktop' ? network(state, plan) : '') + '</section>' + itinerary(plan);
  }

  function shutters(state) {
    const count = required.filter(t => state.selectedTaskIds.has(t.id)).length;
    return '<section class="bay-section">' + sectionTitle('待办舱', 'TASK BAYS', '<small>必办 ' + count + ' / ' + required.length + '</small>') +
      '<div class="bays">' + F.baseTasks.map(t => {
        const selected = state.selectedTaskIds.has(t.id);
        const queue = t.category === 'dining' ? state.lunchQueue : t.baseQueue;
        return '<label class="shutter"><input type="checkbox" data-action="task" data-key="task-' + t.id + '" data-value="' + t.id + '" ' + (selected ? 'checked' : '') + '><span class="shutter-face"><span class="bay-top">' + icon(t.category) + '<span>' + (t.required ? '必办' : '可选') + '</span><i class="check">' + icon('check') + '</i></span><b>' + t.label + '</b><small>' + (state.completedTaskIds.has(t.id) ? '已办理' : '办理 ' + t.service + ' 分 / 排队 ' + queue + ' 分') + '</small></span></label>';
      }).join('') + '</div><progress class="sr" max="' + required.length + '" value="' + count + '" aria-label="已纳入必办事项"></progress></section>';
  }

  function readiness(state, d, device) {
    const p = planFor(d, device), issues = blockers(state, p);
    const alt = device === 'desktop' ? d.bikeDesktop : d.bikeMobile;
    const rescue = issues.length && p.mode !== 'bike' && !blockers(state, alt).length;
    return '<div class="readiness">' + (issues.length ? '<div class="block-list"><b>解除锁止需处理</b><ul>' + issues.map(i => '<li>' + i + '</li>').join('') + '</ul></div>' : '') +
      '<button type="button" class="lock ' + (!issues.length && state.planConfirmed ? 'verified' : 'pending-lock') + '" data-action="review" data-key="review"' + (issues.length ? ' disabled' : '') + '>' +
      icon(issues.length ? 'lock' : 'clear') + '<strong>' + (issues.length ? '就绪锁已锁止' : state.planConfirmed ? '行程已就绪' : '复核行程并锁定') + '</strong><small>' + (issues.length ? '条件未满足' : state.planConfirmed ? '查看复核单' : '核对必办与到课时间') + '</small>' + icon('arrow') + '</button>' +
      (rescue ? act('rescue', '应用骑行方案并' + (device === 'mobile' ? '核对' : '复核') + ' ' + icon('arrow'), 'class="rescue"') + '<small class="bike-estimate">骑行预计 ' + alt.goalArriveClock + ' 到达 / 余 ' + alt.slackMin + ' 分钟</small>' : '') + '</div>';
  }

  function queueControls(state) {
    return '<section class="operation">' + sectionTitle('排队演练', 'QUEUE DRILL') + '<div class="queue-body"><div><small>莘子园当前队列</small><b>' +
      state.lunchQueue + '<em> 分钟</em></b></div><div class="steps">' + [10,15,20].map(n => '<button type="button" data-action="queue" data-value="' + n + '" data-key="queue-' + n + '" aria-label="排队增加 ' + n + ' 分钟"' + (state.lunchQueue >= 90 ? ' disabled' : '') + '>+' + n + '</button>').join('') +
      '</div></div>' + act('congestion', '载入 50 分钟拥堵样例 ' + icon('arrow'), 'class="plain-wide"') + '</section>';
  }

  function fold(device, key, title, content) {
    const open = ui[device].folds.has(key);
    return '<div class="fold"><button class="fold-button" data-action="fold" data-key="fold-' + key + '" data-value="' + key + '" aria-expanded="' + open + '" aria-controls="' + device + '-' + key + '">' + title + '<b aria-hidden="true">' + (open ? '−' : '+') + '</b></button><div id="' + device + '-' + key + '"' + (open ? '' : ' hidden') + '>' + content + '</div></div>';
  }

  function trace(state, d, device) {
    const p = planFor(d, device), issues = blockers(state, p);
    const rows = d.agentTrace.map((role, i) => {
      let status = role.status, detail = role.detail;
      if (i === 2) {
        status = p.unreachable ? '路网受阻' : p.feasible ? '候选已生成' : '当前路线超时';
        detail = p.unreachable ? '请核对封闭路段和所选站点。' : '按' + (device === 'mobile' ? ' Android' : '桌面') + '折算，' + engine.modeLabel(p.mode) + '共 ' + p.totalTravelMin + ' 分钟，预计 ' + p.goalArriveClock + ' 抵达。';
      }
      if (i === 3) {
        status = issues.length ? '审核未通过' : state.planConfirmed ? '审核通过' : '等待复核';
        detail = issues.length ? issues.join('；') : '必办事项已纳入，预计到达不晚于 ' + p.deadlineClock + '。';
      }
      return '<li><span>' + role.index + '</span><div><b>' + role.role + '</b><small>' + status + '</small><p>' + detail + '</p></div></li>';
    });
    return fold(device, 'trace', '四角色审核流 · 场景回放', '<ol class="trace">' + rows.join('') + '</ol>');
  }

  function trip(state, d, device) {
    const p = planFor(d, device);
    return overview(state, p, device) + shutters(state) + readiness(state, d, device) + queueControls(state) + trace(state, d, device);
  }

  function schedule(state, device) {
    return sectionTitle('课间空窗', 'TIMETABLE', '<small>课表样例</small>') + '<div class="window-list">' + F.scheduleWindows.map(w =>
      '<article class="window"><div class="window-head"><b>' + w.day + '</b><strong>' + w.span + '</strong></div><div class="window-body"><div><b>' + w.from + ' → ' + w.to + '</b><p>' + w.tierLabel.split('｜').pop() + ' / 净余 ' + signed(w.netMin) + ' 分</p><small>' + w.advice + '</small></div>' +
      '<button data-action="window" data-key="window-' + w.id + '" data-value="' + w.id + '">带入安排 ' + icon('arrow') + '</button></div></article>'
    ).join('') + '</div>' + history(state, device);
  }

  function historyRows(filter) {
    const query = filter.trim().toLowerCase();
    const matches = F.roomSwitchAlerts.filter(a => [a.course,a.fromRoom,a.toRoom,a.slot].join(' ').toLowerCase().includes(query));
    return matches.length ? matches.map(a => '<article><small>' + a.slot + ' / ' + a.kind + '</small><b>' + a.course + '</b><p>' + a.fromRoom + ' → ' + a.toRoom + '</p><small>' + a.deltaCommute + '</small></article>').join('') : '<p>没有匹配的历史记录。</p>';
  }

  function history(state, device) {
    return fold(device, 'history', '第 12 → 13 周历史预警回放', '<div class="search"><label>筛选课程或教室<input type="search" data-action="history-search" data-key="history-search" value="' + escape(ui[device].filter) + '" placeholder="课程名或教室"></label></div><div class="history-list">' + historyRows(ui[device].filter) + '</div>');
  }

  function arrange(state, d, device) {
    const p = planFor(d, device);
    const index = ui[device].edge;
    const selected = F.edges[index];
    const closed = state.blockedEdges.has(engine.edgeKey(selected[0], selected[1]));
    return sectionTitle('行程安排', 'PLAN') + '<div class="assignment"><small>' + p.startClock + ' 出发 / ' + p.classClock + ' 上课</small><h2>' + p.startPlace + ' → ' + p.goalPlace + '</h2></div>' +
      '<fieldset class="modes"><legend>通行方式</legend>' + ['walk','bike','snow'].map(m => '<label><input type="radio" name="' + device + '-mode" data-action="mode" data-key="mode-' + m + '" value="' + m + '"' + (m === p.mode ? ' checked' : '') + '><span>' + engine.modeLabel(m) + '</span></label>').join('') + '</fieldset>' +
      '<label class="range">到课提前量 <b data-buffer-output>' + p.buffer + ' 分钟</b><input type="range" min="0" max="25" step="1" value="' + p.buffer + '" data-key="buffer" data-action="buffer"></label>' +
      '<div class="road-controls"><label>选择路段<select data-action="choose-edge" data-key="choose-edge">' + F.edges.map(([a,b], i) => '<option value="' + i + '"' + (index === i ? ' selected' : '') + '>' + a + ' — ' + b + '</option>').join('') + '</select></label>' +
      '<button type="button" data-action="closure" data-key="closure" role="switch" aria-label="所选路段临时封闭" aria-checked="' + closed + '"><i class="switch-knob"></i>' + (closed ? '临时封闭' : '允许通行') + '</button></div>' +
      '<p class="plan-result">预计 ' + (p.unreachable ? '无法到达' : p.goalArriveClock + ' 到达 / 余量 ' + signed(p.slackMin) + ' 分') + '</p>' + shutters(state) + readiness(state, d, device);
  }

  function profile(state, d, device) {
    const notice = F.notices[0];
    const done = state.completedTaskIds.has(parcel.id);
    return sectionTitle('我的行程资料', 'PROFILE') + '<article class="assignment"><small>当前校区</small><h2>' + F.campusTitle + '</h2><p>' + F.provenanceNote + '</p></article>' +
      '<section class="parcel">' + sectionTitle('取件通知', 'PICKUP') + '<b>' + notice.place + '</b><strong class="code" tabindex="0">' + notice.code + '</strong><small>' + parcel.codeSource + '</small><div class="action-pair">' +
      act('copy', '复制取件码', 'aria-busy="false"') + act('done', done ? '撤销已取件' : '标记已取件', 'aria-pressed="' + done + '"') + '</div></section>' + history(state, device) + trace(state, d, device) + act('reset', '恢复双必办基线', 'class="plain-wide"');
  }

  const views = {trip, schedule:(s,d,device) => schedule(s,device), arrange, profile};
  const titles = {trip:'今日行程', schedule:'课间空窗', arrange:'行程安排', profile:'我的资料'};
  function render(state, d) {
    if (batch) return;
    const focused = document.activeElement;
    const owner = focused.closest('[data-device]');
    const focusKey = focused.dataset.key;
    document.querySelector('#phone-clock').textContent = state.startClock;
    document.querySelectorAll('.device').forEach(area => {
      const device = area.dataset.device;
      const view = device === 'desktop' ? state.desktopView : state.mobileTab;
      const pane = area.querySelector('#' + device + '-workspace');
      const changed = pane.dataset.view !== view;
      area.querySelector('nav').innerHTML = nav(view, device);
      pane.innerHTML = (device === 'mobile' ? '<div class="phone-title"><b>黑钢 / ' + titles[view] + '</b><small>' + tabs.find(t => t[0] === view)[2] + '</small></div>' : '') + views[view](state, d, device);
      pane.dataset.view = view;
      if (changed) pane.scrollTop = 0;
    });
    if (owner && focusKey) {
      const target = owner.querySelector('[data-key="' + CSS.escape(focusKey) + '"]:not(:disabled)');
      (target || owner.querySelector('nav [aria-current]')).focus({preventScroll:true});
    }
  }

  function announce(message) {
    const notice = document.querySelector('#notice');
    notice.textContent = message;
    notice.classList.add('visible');
    clearTimeout(timer);
    timer = setTimeout(() => notice.classList.remove('visible'), 3200);
  }

  function showDecision(action, device) {
    pendingDecision = {action, device};
    const p = planFor(store.getDerived(), device);
    const reset = action === 'reset';
    document.querySelector('#decision-title').textContent = reset ? '恢复基线行程？' : '行程复核单';
    document.querySelector('#decision-content').innerHTML = reset ? '<p>将恢复经信出发的双必办行程、基线排队及开放路网，并清除取件标记。</p>' :
      '<p>' + p.startPlace + ' → ' + p.goalPlace + '</p><p>预计 ' + p.goalArriveClock + ' 到达，比最晚到课时间 ' + p.deadlineClock + ' 提前 ' + p.slackMin + ' 分钟。</p><ul>' + p.stops.map(s => '<li>' + s.label + ' / ' + s.arriveClock + '</li>').join('') + '</ul>';
    decision.querySelector('[value="commit"]').textContent = reset ? '恢复基线' : '确认行程';
    decision.returnValue = '';
    decision.showModal();
  }
  decision.addEventListener('close', () => {
    if (!pendingDecision || decision.returnValue !== 'commit') return;
    const {action, device} = pendingDecision;
    pendingDecision = null;
    if (action === 'reset') {
      store.resetBaseline();
      announce('已恢复双必办基线。');
    } else if (!blockers(store.getState(), planFor(store.getDerived(), device)).length) {
      store.confirmPlan();
      announce('行程已复核。');
    }
  });

  async function copy(button) {
    const code = parcel.pickupCode;
    button.setAttribute('aria-busy', 'true');
    let copied = false;
    try {
      if (navigator.clipboard) {
        await navigator.clipboard.writeText(code);
        copied = true;
      }
    } catch { /* A local-file policy can require the synchronous selection path. */ }
    if (!copied) {
      const selection = window.getSelection(), range = document.createRange();
      range.selectNodeContents(button.closest('.parcel').querySelector('.code'));
      selection.removeAllRanges();
      selection.addRange(range);
      try { copied = document.execCommand('copy'); } catch { /* Manual selection stays available. */ }
      if (copied) selection.removeAllRanges();
    }
    button.setAttribute('aria-busy', 'false');
    if (copied) store.copyPickupCode(code);
    announce(copied ? '已复制取件码 ' + code : '已选中取件码，请使用系统复制。');
  }

  document.addEventListener('click', event => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const device = button.closest('[data-device]').dataset.device;
    const value = button.dataset.value, action = button.dataset.action;
    switch (action) {
      case 'view':
        if (device === 'mobile') store.setMobileTab(value);
        else store.setDesktopView(value);
        break;
      case 'window': store.selectWindow(value, true); announce('已将课间空窗带入双端安排页。'); break;
      case 'queue': store.addQueue(Number(value)); announce('莘子园排队已更新为 ' + store.getState().lunchQueue + ' 分钟。'); break;
      case 'congestion':
        batch = true;
        try { store.resetBaseline(); } finally { batch = false; }
        store.loadCongestion50();
        announce('已载入 50 分钟步行拥堵样例。');
        break;
      case 'rescue':
        store.applyBikeRescue();
        announce('已应用骑行方案，预计 ' + planFor(store.getDerived(), device).goalArriveClock + ' 到达。');
        break;
      case 'review': case 'reset': showDecision(action, device); break;
      case 'closure': store.toggleEdgeBlocked(...F.edges[ui[device].edge].slice(0, 2)); break;
      case 'fold': {
        const set = ui[device].folds;
        if (set.has(value)) set.delete(value); else set.add(value);
        if (device === 'mobile' && value === 'trace') store.toggleMobileTrace();
        else render(store.getState(), store.getDerived());
        break;
      }
      case 'copy': void copy(button); break;
      case 'done': store.toggleTaskDone(parcel.id); announce(store.getState().completedTaskIds.has(parcel.id) ? '已标记取件完成。' : '已撤销取件标记。'); break;
    }
  });

  document.addEventListener('change', event => {
    const field = event.target, area = field.closest('[data-device]');
    if (!area) return;
    switch (field.dataset.action) {
      case 'task': store.toggleTaskSelected(field.dataset.value); break;
      case 'mode': store.setMobility(field.value); break;
      case 'buffer': store.setBuffer(Number(field.value)); break;
      case 'choose-edge':
        ui[area.dataset.device].edge = Number(field.value);
        render(store.getState(), store.getDerived());
        break;
    }
  });
  document.addEventListener('input', event => {
    const field = event.target;
    if (field.dataset.action === 'buffer') field.closest('label').querySelector('[data-buffer-output]').textContent = field.value + ' 分钟';
    if (field.dataset.action === 'history-search') {
      const area = field.closest('[data-device]');
      ui[area.dataset.device].filter = field.value;
      area.querySelector('.history-list').innerHTML = historyRows(field.value);
    }
  });
  store.subscribe(render);
})();
