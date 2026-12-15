/* Classic scripts keep both the campus fixture and planner usable over file://. */
(function (global) {
  'use strict';

  const fixture = global.CampusProtoFixtures;
  const modeNames = {walk: '步行', bike: '骑行', snow: '雨雪慢行'};
  const nodeIds = new Set(fixture.nodes.map(node => node.id));

  function parseClock(clock) {
    if (typeof clock !== 'string' || !/^([01]\d|2[0-3]):[0-5]\d$/.test(clock)) return null;
    const [hours, minutes] = clock.split(':').map(Number);
    return hours * 60 + minutes;
  }

  function formatClock(time) {
    if (!Number.isFinite(time)) return '—';
    const minute = ((time % 1440) + 1440) % 1440;
    return [Math.floor(minute / 60), minute % 60].map(n => String(n).padStart(2, '0')).join(':');
  }

  function buildNetwork(closed, device, mode) {
    const graph = new Map(fixture.nodes.map(node => [node.id, []]));
    fixture.edges.forEach(([from, to, base], index) => {
      if (closed.has(index)) return;
      let minutes = base;
      if (mode === 'bike' && base > 3) {
        const round = device === 'mobile' ? Math.ceil : Math.round;
        minutes = Math.max(2, round(base * 0.45));
      } else if (mode === 'snow') {
        minutes = Math.ceil(base * 1.35);
      }
      graph.get(from).push({to, minutes, index});
      graph.get(to).push({to: from, minutes, index});
    });
    return graph;
  }

  function findLeg(graph, from, to) {
    const remaining = new Set(graph.keys());
    const distances = new Map([[from, 0]]);
    const previous = new Map();
    while (remaining.size) {
      let nearest = null;
      let best = Infinity;
      for (const id of remaining) {
        if (distances.get(id) < best) {
          nearest = id;
          best = distances.get(id);
        }
      }
      if (nearest === null) return null;
      if (nearest === to) {
        const edges = [];
        for (let at = to; at !== from; at = previous.get(at).from) {
          edges.push(previous.get(at).index);
        }
        return {minutes: best, edges: edges.reverse()};
      }
      remaining.delete(nearest);
      for (const edge of graph.get(nearest)) {
        const arrival = best + edge.minutes;
        if (arrival < (distances.get(edge.to) ?? Infinity)) {
          distances.set(edge.to, arrival);
          previous.set(edge.to, {from: nearest, index: edge.index});
        }
      }
    }
    return null;
  }

  function create() {
    const baseline = fixture.manualScenario;
    const defaultTasks = fixture.baseTasks.filter(task => task.required).map(task => task.id);
    const state = {
      startPlace: baseline.start, goalPlace: baseline.goal,
      startClock: baseline.startClock, classClock: baseline.classClock, buffer: baseline.buffer,
      mobility: 'walk', lunchQueue: fixture.baseTasks.find(task => task.category === 'dining').baseQueue,
      selectedTaskIds: new Set(defaultTasks), blockedEdges: new Set(), selectedWindowId: null,
      history: [], confirmed: false
    };

    function plan(device, mode = state.mobility) {
      const graph = buildNetwork(state.blockedEdges, device, mode);
      const latest = state.history.at(-1);
      const currentPlace = latest ? latest.place : state.startPlace;
      const currentClock = latest ? latest.actualClock : state.startClock;
      let where = currentPlace;
      let time = parseClock(currentClock);
      let totalTravelMin = 0;
      const activeEdges = new Set();
      const stops = state.history.slice();
      const completed = new Set(stops.map(stop => stop.id));

      // Recalculate only the unvisited suffix. Observed completion times never
      // move when a later queue, travel mode or road closure changes.
      function travelTo(place) {
        if (time === null) return null;
        const leg = findLeg(graph, where, place);
        if (!leg) {
          time = null;
          return null;
        }
        leg.edges.forEach(index => activeEdges.add(index));
        time += leg.minutes;
        totalTravelMin += leg.minutes;
        where = place;
        return leg.minutes;
      }

      for (const task of fixture.baseTasks) {
        if (!state.selectedTaskIds.has(task.id) || completed.has(task.id)) continue;
        const travelMin = travelTo(task.place);
        const arriveMin = time;
        const queueMin = task.category === 'dining' ? state.lunchQueue : task.baseQueue;
        if (time !== null) time += queueMin + task.service;
        stops.push({...task, done: false, travelMin, queueMin, arriveMin, leaveMin: time,
          arriveClock: formatClock(arriveMin), leaveClock: formatClock(time)});
      }

      const finalLegMin = travelTo(state.goalPlace);
      const deadlineMin = parseClock(state.classClock) - state.buffer;
      const slackMin = time === null ? null : deadlineMin - time;
      const issues = [];
      if (time === null) issues.push('路网不通 · 请恢复封闭路段或调整停靠站');
      else if (slackMin < 0) issues.push('晚 ' + Math.abs(slackMin) + ' 分 · ' + modeNames[mode] + '无法按时到课');
      const status = issues.length ? 'blocked' : state.confirmed && mode === state.mobility ? 'ready' : 'pending';
      return {
        stops, nextStop: stops.find(stop => !stop.done) || null, activeEdges, issues, status, mode,
        startPlace: state.startPlace, startClock: state.startClock, goalPlace: state.goalPlace,
        currentPlace, currentClock, finalLegMin, totalTravelMin, goalArriveClock: formatClock(time),
        deadlineClock: formatClock(deadlineMin), slackMin, unreachable: time === null
      };
    }

    function changed() {
      state.confirmed = false;
      return true;
    }

    function set(key, value) {
      switch (key) {
        case 'buffer': case 'lunchQueue':
          if (value === '' || value === null) return false;
          value = Number(value);
          if (!Number.isInteger(value) || value < 0 || value > 1439) return false;
          break;
        case 'startPlace': case 'goalPlace':
          if (!nodeIds.has(value)) return false;
          break;
        case 'startClock': case 'classClock':
          if (parseClock(value) === null) return false;
          break;
        case 'mobility':
          if (!Object.hasOwn(modeNames, value)) return false;
          break;
        default: return false;
      }
      if (state[key] === value) return false;
      state[key] = value;
      return changed();
    }

    function toggleTask(id) {
      if (!fixture.baseTasks.some(task => task.id === id) || state.history.some(stop => stop.id === id)) return false;
      if (state.selectedTaskIds.has(id)) state.selectedTaskIds.delete(id);
      else state.selectedTaskIds.add(id);
      return changed();
    }

    function toggleEdge(index) {
      if (!Number.isInteger(index) || !fixture.edges[index]) return false;
      if (state.blockedEdges.has(index)) state.blockedEdges.delete(index);
      else state.blockedEdges.add(index);
      return changed();
    }

    function selectWindow(id) {
      const slot = fixture.scheduleWindows.find(slot => slot.id === id);
      if (!slot) return false;
      if (state.selectedWindowId === id) return false;
      const ids = slot.tier === 'red' ? [] : slot.tier === 'yellow' ? ['jlu-print'] : defaultTasks;
      Object.assign(state, {
        selectedWindowId: id, startPlace: slot.from, goalPlace: slot.to, startClock: slot.startClock,
        classClock: slot.classClock, buffer: slot.buffer, selectedTaskIds: new Set(ids), history: []
      });
      return changed();
    }

    function complete(device, actualClock) {
      const stop = plan(device).nextStop;
      if (!stop || stop.arriveMin === null) return false;
      if (actualClock === undefined) {
        const now = new Date();
        actualClock = formatClock(now.getHours() * 60 + now.getMinutes());
      }
      const actual = parseClock(actualClock);
      if (actual === null || actual < stop.arriveMin) return false;
      state.history.push({...stop, done: true, actualClock, leaveMin: actual, leaveClock: actualClock});
      return changed();
    }

    function undo() {
      if (!state.history.length) return false;
      state.history.pop();
      return changed();
    }

    function confirm(device) {
      if (plan(device).issues.length) return false;
      state.confirmed = true;
      return true;
    }

    return {state, plan, set, toggleTask, toggleEdge, selectWindow, complete, undo, confirm};
  }

  global.PracticalTrip = {create, parseClock, formatClock};
})(window);

// 空窗、安排和偏好共用当前行程，勾选或修改只生成待确认方案。
function windowType(slot) {
  return slot.tierLabel.split('｜').pop();
}

function windowList() {
  const items = F.scheduleWindows.map(slot => {
    const current = trip.state.selectedWindowId === slot.id;
    return `<button type="button" class="window-option" data-action="select-window" data-window-id="${slot.id}" aria-pressed="${current}">
      <span class="window-when"><b>${slot.day}</b><span>${slot.span}</span></span>
      <span class="window-grade"><strong>${windowType(slot)}</strong><span>净余 <b>${slot.netMin}</b> 分</span></span>
      <span class="window-places">${slot.from} → ${slot.to}</span>
    </button>`;
  }).join('');
  return `<section class="week-list" aria-label="本周四级空窗"><h3>选择空窗</h3>
    <p class="plan-note">净余已扣除步行通勤和到课提前量。</p>
    <div class="window-options">${items}</div></section>`;
}

function locationOptions(current) {
  return F.nodes.map(node => `<option value="${node.id}"${node.id === current ? ' selected' : ''}>${node.id}</option>`).join('');
}

function arrangeForm(device, inline = false) {
  const s = trip.state;
  const plan = trip.plan(device);
  const started = s.history.length > 0;
  const fixed = started ? ' disabled' : '';
  const slot = F.scheduleWindows.find(item => item.id === s.selectedWindowId);
  const modes = [['walk','步行'], ['bike','骑行'], ['snow','雨雪慢行']];
  const tasks = F.baseTasks.map(task => {
    const checked = s.selectedTaskIds.has(task.id);
    const done = plan.stops.some(stop => stop.id === task.id && stop.done);
    const queue = task.id === 'jlu-lunch' ? s.lunchQueue : task.baseQueue;
    return `<label class="plan-task" data-selected="${checked}">
        <input type="checkbox" data-field="arrange-task" data-task-id="${task.id}"${checked ? ' checked' : ''}${done ? ' disabled' : ''}>
        <span class="task-check" aria-hidden="true">${checked ? '✓' : ''}</span>
        <span><strong>${task.label}</strong><small>${done ? '已完成' : '办理 ' + task.service + ' 分 · 排队 ' + queue + ' 分'}</small></span>
      </label>`;
  }).join('');
  return `<section class="planning-form" aria-label="行程安排">
    <div class="plan-form-head"><h3>${inline ? '安排这段空窗' : '起止与通行'}</h3><span>${slot ? slot.day + ' · ' + windowType(slot) : '手动安排'}</span></div>
    ${started ? '<p class="plan-note">已出发，后续路程从实际完成站点续算。</p>' : ''}
    <div class="plan-fields">
      <label>出发地点<select data-field="arrange-startPlace"${fixed}>${locationOptions(s.startPlace)}</select></label>
      <label>到课地点<select data-field="arrange-goalPlace">${locationOptions(s.goalPlace)}</select></label>
      <label>出发时刻<input type="time" required data-field="arrange-startClock" value="${s.startClock}"${fixed}></label>
      <label>上课时刻<input type="time" required data-field="arrange-classClock" value="${s.classClock}"></label>
      <label>到课提前量（分）<input type="number" min="0" max="1439" step="1" required data-field="arrange-buffer" value="${s.buffer}"></label>
      <label>交通方式<select data-field="arrange-mobility">${modes.map(([value,name]) => `<option value="${value}"${s.mobility === value ? ' selected' : ''}>${name}</option>`).join('')}</select></label>
    </div>
    <fieldset class="plan-tasks"><legend>顺路待办</legend>${tasks}</fieldset>
    <div class="plan-forecast"><span>预计到达 <strong>${plan.goalArriveClock}</strong></span><span>最晚 <b>${plan.deadlineClock}</b></span></div>
    ${renderLock(device)}
  </section>`;
}

function renderSecondary(device, page) {
  if (page === 'windows') {
    return `<div class="plan-wrapper"><div class="window-layout">${windowList()}${device === 'desktop' ? arrangeForm(device, true) : ''}</div></div>`;
  }
  if (page === 'arrange') return `<div class="plan-wrapper">${arrangeForm(device)}</div>`;
  const campus = F.presets.find(p => p.id === 'real_jlu_qianwei');
  return `<section class="preferences" aria-label="个人设置">
    <div class="preference-row"><h3>界面主题</h3>${themeSwitch()}</div>
    <div class="preference-row campus-preference"><h3>校园预设</h3>
      <div><strong>${campus.name}</strong><p>${campus.summary}</p></div></div>
    <details class="assistant-preference"><summary><span>手机端 DeepSeek <small>可选</small></span>${icon('chevronDown',16)}</summary>
      <p>在手机 App 的「我的」配置 API Key，由系统 SecureStore 保存。配置后，口语待办或快递通知可发送至 DeepSeek 识别。未配置时使用离线规则。</p>
    </details>
  </section>`;
}

function secondaryAction(device, action, control, event) {
  if (event.type === 'click' && action === 'select-window') {
    trip.selectWindow(control.dataset.windowId);
    if (device === 'mobile') pages.mobile = 'arrange';
    return true;
  }
  if (event.type !== 'change' || !action.startsWith('arrange-')) return false;
  const field = action.slice('arrange-'.length);
  if (field === 'task') {
    trip.toggleTask(control.dataset.taskId);
  } else if (control.validity.valid) {
    trip.set(field, field === 'buffer' ? control.valueAsNumber : control.value);
  }
  return true;
}

const F = window.CampusProtoFixtures;
const trip = PracticalTrip.create();
const pages = {desktop: 'trip', mobile: 'trip'};
const nodeAliases = {
  '经信教学楼': '经信', '经信文印店': '文印店', '莘子园食堂': '莘子园',
  '南苑菜鸟驿站': '南苑', '逸夫教学楼': '逸夫'
};
const appIcons = {
  trip: '<path d="M4 19 12 5l8 14H4Z"/><path d="M9 15h6"/>',
  windows: '<rect x="3" y="4" width="18" height="17" rx="1"/><path d="M8 2v4m8-4v4M3 9h18"/>',
  arrange: '<path d="M4 5h16M4 12h16M4 19h16"/><path d="m7 3-3 2 3 2m10 3 3 2-3 2"/>',
  mine: '<circle cx="12" cy="8" r="3"/><path d="M5 21a7 7 0 0 1 14 0"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.42 1.42m11.3 11.3 1.42 1.42M2 12h2m16 0h2M4.93 19.07l1.42-1.42m11.3-11.3 1.42-1.42"/>',
  moon: '<path d="M20.8 14.3A8.5 8.5 0 0 1 9.7 3.2 8.5 8.5 0 1 0 20.8 14.3Z"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  pin: '<path d="M20 10c0 5-8 12-8 12S4 15 4 10a8 8 0 1 1 16 0Z"/><circle cx="12" cy="10" r="2"/>',
  chevronDown: '<path d="m6 9 6 6 6-6"/>'
};
const sections = [
  {id: 'trip', label: '行程'},
  {id: 'windows', label: '空窗'},
  {id: 'arrange', label: '安排'},
  {id: 'mine', label: '我的'}
];
let mapOpen = false;
let auditOpen = false;
let selectedNode = '南苑菜鸟驿站';
let noticeTimer;

function icon(name, size = 20) {
  return '<svg width="' + size + '" height="' + size + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    (appIcons[name] || '') + '</svg>';
}

function escapeHTML(value) {
  return String(value).replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[character]);
}

function themeSwitch() {
  const night = document.documentElement.dataset.theme === 'night';
  return '<div class="theme-switch" role="group" aria-label="显示主题">' +
    '<button type="button" data-action="theme" data-theme-value="day" aria-pressed="' + !night + '">' +
      icon('sun', 17) + '<span>日间浅色</span></button>' +
    '<button type="button" data-action="theme" data-theme-value="night" aria-pressed="' + night + '">' +
      icon('moon', 16) + '<span>夜间暗黑</span></button></div>';
}

function navigation(device) {
  return sections.map(section => {
    const current = pages[device] === section.id;
    return '<button class="nav-item" type="button" data-action="navigate" data-page="' + section.id +
      '" aria-current="' + (current ? 'page' : 'false') + '">' + icon(section.id, 19) +
      '<span>' + section.label + '</span>' + (device === 'desktop' && current ? '<i></i>' : '') + '</button>';
  }).join('');
}

function renderHeader() {
  document.getElementById('header-theme').innerHTML = themeSwitch();
}

function routeSummary(plan) {
  const points = [{label: nodeAliases[trip.state.startPlace] || trip.state.startPlace, time: trip.state.startClock}];
  plan.stops.forEach(stop => {
    if (stop.arriveMin === null) return;
    points.push({label: nodeAliases[stop.place] || stop.place, time: stop.arriveClock});
  });
  points.push({label: nodeAliases[trip.state.goalPlace] || trip.state.goalPlace, time: plan.goalArriveClock});
  return points.map((point, index) =>
    (index ? '<span class="path-arrow" aria-hidden="true">→</span>' : '') +
    '<span class="path-point"><b>' + escapeHTML(point.label) + '</b><time>' +
      escapeHTML(point.time) + '</time></span>'
  ).join('');
}

function latestStop(plan) {
  if (plan.nextStop) return plan.nextStop;
  return plan.stops.find(stop => stop.done) || null;
}

function actualDepartureDefault(plan) {
  return plan.nextStop ? plan.nextStop.leaveClock : trip.state.startClock;
}

function pickupPanel(plan) {
  const parcel = F.baseTasks.find(task => task.id === 'jlu-parcel');
  const parcelStop = plan.stops.find(stop => stop.id === parcel.id);
  if (!parcelStop || parcelStop.done || !plan.nextStop || plan.nextStop.id !== parcel.id) return '';
  const isNext = plan.nextStop && plan.nextStop.id === parcel.id;
  return '<section class="pickup-panel' + (isNext ? ' is-current' : '') + '" aria-label="南苑快递取件">' +
    '<div><span class="pickup-caption">南苑菜鸟驿站 · ' + (isNext ? '现在办理' : '待办') + '</span>' +
      '<strong class="pickup-code" id="pickup-code">' + escapeHTML(parcel.pickupCode) + '</strong></div>' +
    '<div class="pickup-actions"><button type="button" class="button quiet" data-action="copy-code">复制取件码</button>' +
      (isNext ? '<button type="button" class="button primary" data-action="mark-pickup">标记已取件 ' + icon('check', 18) + '</button>' : '') +
    '</div><span class="pickup-copy-note">样例短信取件码</span></section>';
}

function tripMetrics(device, plan) {
  const stop = latestStop(plan);
  const next = plan.nextStop;
  const time = next ? next.arriveClock : plan.goalArriveClock;
  const label = next ? nodeAliases[next.place] || next.place : '已到课';
  const slack = plan.slackMin;
  return '<section class="trip-metrics" aria-label="下一站与到课余量">' +
    '<div class="next-place"><span>下一站</span><strong>' + escapeHTML(label) + '</strong>' +
      '<small>' + (next ? (stop && stop.id === next.id && next.id === 'jlu-lunch' ? '用餐后继续南苑取件' : '按当前行程续算') : '行程中的站点已完成') + '</small></div>' +
    '<div class="metric"><span>预计到站</span><strong>' + escapeHTML(time) + '</strong></div>' +
    '<div class="metric"><span>最晚到课</span><strong>' + escapeHTML(plan.deadlineClock) + '</strong></div>' +
    '<div class="metric slack-metric"><span>到课余量</span><strong>' +
      (slack === null ? '—' : (slack < 0 ? '晚 ' + Math.abs(slack) : slack) + ' 分') + '</strong></div>' +
  '</section>';
}

function tripAction(plan, device) {
  const next = plan.nextStop;
  if (!next) return '<div class="trip-action done-message">' + icon('check', 20) + '<span>本次顺路待办已完成</span></div>';
  const label = next.id === 'jlu-lunch' ? '完成用餐' : next.id === 'jlu-parcel' ? '标记已取件' : '完成打印';
  const latest = next.leaveClock;
  if (next.id === 'jlu-parcel') {
    return '<div class="trip-action"><label class="actual-time">办完时刻<input type="time" data-field="actual-clock" value="' + latest +
      '" aria-label="填写实际取件时刻"></label></div><p class="actual-hint">按实际离开时刻续算后续行程。</p>';
  }
  return '<div class="trip-action">' +
    '<label class="actual-time">办完时刻<input type="time" data-field="actual-clock" value="' + latest +
      '" aria-label="填写实际办完时刻"></label>' +
    '<button type="button" class="button primary" data-action="complete-stop" data-device="' + device + '">' +
      label + ' ' + icon('check', 19) + '</button>' +
  '</div><p class="actual-hint">预填预计办完时间；按实际离开时刻调整后续行程。</p>';
}

function renderMap(device, plan) {
  const svgEdges = F.edges.map((edge, index) => {
    const a = F.nodes.find(node => node.id === edge[0]);
    const b = F.nodes.find(node => node.id === edge[1]);
    const isBlocked = trip.state.blockedEdges.has(index);
    const isActive = plan.activeEdges.has(index);
    const label = edge[0] + ' 到 ' + edge[1] + ' · ' + edge[2] + ' 分钟 · ' + (isBlocked ? '已封闭' : '点按切换封闭');
    return '<g class="map-edge ' + (isActive ? 'is-active ' : '') + (isBlocked ? 'is-blocked' : '') +
      '" role="button" tabindex="0" data-edge="' + index + '" aria-label="' + escapeHTML(label) +
      '" aria-pressed="' + isBlocked + '"><line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y +
      '" class="edge-hit"/><line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y +
      '" class="edge-line"/></g>';
  }).join('');
  const svgNodes = F.nodes.map(node =>
    '<g class="map-node ' + (selectedNode === node.id ? 'is-selected' : '') + '" role="button" tabindex="0" data-node="' +
      escapeHTML(node.id) + '" aria-label="' + escapeHTML(node.id + '，' + node.zone + '，点按查看') + '">' +
      '<circle cx="' + node.x + '" cy="' + node.y + '" r="' + (selectedNode === node.id ? 8 : 6) + '"/>' +
      '<text x="' + node.x + '" y="' + (node.y - 13) + '" text-anchor="middle">' +
        escapeHTML(nodeAliases[node.id] || node.short) + '</text></g>'
  ).join('');
  const selected = F.nodes.find(node => node.id === selectedNode) || F.nodes[0];
  return '<section class="map-section">' +
    '<div class="route-strip" aria-label="预计路线">' + routeSummary(plan) + '</div>' +
    '<button type="button" class="disclosure-button map-toggle" data-action="toggle-map" aria-expanded="' + mapOpen +
      '" aria-controls="' + device + '-campus-map">' + icon('pin', 18) +
      '<span>' + (mapOpen ? '收起校园路网' : '展开校园路网') + '</span>' + icon('chevronDown', 17) + '</button>' +
    '<div class="map-fold' + (mapOpen ? ' is-open' : '') + '"><div class="map-clip">' +
      '<div class="campus-map" id="' + device + '-campus-map">' +
        '<svg viewBox="55 20 565 322" role="img" aria-label="吉林大学前卫南区 12 个节点和 20 条可封闭路段">' +
          svgEdges + svgNodes +
        '</svg>' +
        '<aside class="node-detail"><strong>' + escapeHTML(selected.id) + '</strong><span>' +
          escapeHTML(selected.zone) + ' · 点选路段即可试算绕行</span></aside>' +
      '</div></div></div>' +
  '</section>';
}

function roleReview(plan, bikeDesktop, bikeMobile) {
  const reason = plan.issues[0];
  const rescue = trip.state.mobility !== 'bike' && bikeDesktop.issues.length === 0;
  const statusText = plan.issues.length ? '审核阻断 · ' + plan.issues.length + ' 项错误' : '审核通过 · 0 项错误';
  return '<section class="audit-section' + (auditOpen ? ' is-open' : '') + (plan.issues.length ? ' has-issue' : '') + '">' +
    '<button type="button" class="audit-summary" data-action="toggle-audit" aria-expanded="' + auditOpen +
      '" aria-controls="audit-details"><span class="audit-mark">' + (plan.issues.length ? '!' : '✓') + '</span>' +
      '<strong>' + statusText + '</strong><span class="audit-link">排队与审核</span>' + icon('chevronDown', 17) + '</button>' +
    '<div class="audit-details' + (auditOpen ? ' is-open' : '') + '" id="audit-details"><div class="audit-inner">' +
      '<div class="queue-control"><label for="lunch-queue">莘子园排队总时长</label><div><input id="lunch-queue" type="number" min="0" max="1439" step="1" data-field="lunch-queue" value="' +
        trip.state.lunchQueue + '"><span>分钟</span><button type="button" class="button quiet" data-action="congestion-50">一键试算 50 分钟拥堵</button></div></div>' +
      (reason ? '<div class="block-reason"><span class="warning-hatch" aria-hidden="true"></span><div><strong>' + escapeHTML(reason) +
        '</strong><p>交通方式保持为' + escapeHTML(({walk: '步行',bike: '骑行',snow: '雨雪慢行'})[trip.state.mobility]) +
        '。可切换为骑行并重新确认。</p></div>' +
      '</div>' : '') +
      '<div class="role-list" aria-label="四角色审核依据">' +
        '<div><strong>行程管家</strong><span>' + escapeHTML(plan.startPlace) + ' ' + escapeHTML(plan.startClock) + ' 出发，最晚 ' + escapeHTML(plan.deadlineClock) + ' 到课</span></div>' +
        '<div><strong>校园信息员</strong><span>12 节点 · 20 条路段 · ' + trip.state.blockedEdges.size + ' 条临时封闭</span></div>' +
        '<div><strong>路线规划员</strong><span>' + (reason ? escapeHTML(reason) : '预计 ' + escapeHTML(plan.goalArriveClock) + ' 抵达，余 ' + plan.slackMin + ' 分钟') +
          (rescue ? ' · 骑行桌面 ' + bikeDesktop.goalArriveClock + ' / 手机 ' + bikeMobile.goalArriveClock : '') + '</span></div>' +
        '<div><strong>行程审核员</strong><span>' + (reason ? '当前方案无法锁定行程' : '本次选择满足最晚到课时刻') + '</span></div>' +
      '</div>' +
    '</div></div></section>';
}

function lockInner(device, plan, bikeDesktop) {
  const isBlocked = plan.issues.length > 0;
  const canRescue = trip.state.mobility !== 'bike' && bikeDesktop.issues.length === 0;
  if (isBlocked) {
    return '<div class="lock-message"><span class="lock-status">行程受阻</span><strong>' +
      escapeHTML(plan.issues[0]) + '</strong></div>' +
      (canRescue ? '<button type="button" class="button rescue-button" data-action="bike-rescue">切骑行救回</button>' : '');
  }
  if (plan.status === 'ready') {
    return '<div class="lock-message"><span class="lock-status">✓ 行程已就绪</span><strong>最晚 ' +
      escapeHTML(plan.deadlineClock) + ' 到课 · 预计 ' + escapeHTML(plan.goalArriveClock) + ' 抵达</strong></div>' +
      '<button type="button" class="button lock-secondary" data-action="unlock">解除就绪</button>';
  }
  return '<div class="lock-message"><span class="lock-status">待确认</span><strong>行程变更后，请重新确认</strong></div>' +
    '<button type="button" class="button primary lock-confirm" data-action="confirm-plan" data-device="' + device + '">确认行程</button>';
}

function renderLock(device) {
  const plan = trip.plan(device);
  const bikeDesktop = trip.plan('desktop', 'bike');
  return '<div class="readiness-lock ' + (plan.status === 'ready' ? 'is-ready' : plan.issues.length ? 'is-blocked' : 'is-pending') +
    '" data-status="' + plan.status + '" aria-live="polite"><span class="lock-inner">' +
    lockInner(device, plan, bikeDesktop) + '</span></div>';
}

function renderTrip(device) {
  const plan = trip.plan(device);
  const bikeDesktop = trip.plan('desktop', 'bike');
  const bikeMobile = trip.plan('mobile', 'bike');
  if (plan.issues.length) auditOpen = true;
  const done = plan.stops.filter(stop => stop.done);
  return '<div class="trip-page">' +
    '<div class="page-heading"><h2>行程</h2><span class="scenario-name">顺路办 · ' + escapeHTML(trip.state.mobility === 'bike' ? '骑行' : trip.state.mobility === 'walk' ? '步行' : '雨雪慢行') + '</span></div>' +
    tripMetrics(device, plan) +
    (plan.nextStop ? '<section class="stop-action" aria-label="下一站操作"><div class="stop-heading"><span class="next-stop-label">下一站</span><strong>' +
      escapeHTML(plan.nextStop.label) + '</strong><span class="stop-arrival">预计 ' + plan.nextStop.arriveClock + ' 到站</span></div>' +
      tripAction(plan, device) + '</section>' : '<section class="stop-action completed-stops">' + icon('check', 18) + '<strong>所有顺路待办已完成</strong></section>') +
    pickupPanel(plan) +
    (done.length ? '<div class="history-strip"><span>已完成</span><span>' +
      done.map(stop => escapeHTML(nodeAliases[stop.place] || stop.place) + ' ' + escapeHTML(stop.actualClock)).join(' · ') +
      '</span><button type="button" data-action="undo">撤销最近完成</button></div>' : '') +
    mapSection(plan, device) +
    roleReview(plan, bikeDesktop, bikeMobile) +
    '<div class="trip-lock-wide">' + renderLock(device) + '</div>' +
    '<p class="estimate-note">' + escapeHTML(F.provenanceNote) + '</p>' +
  '</div>';
}

function mapSection(plan, device) {
  return renderMap(device, plan);
}

function pageHeading(page) {
  const title = {trip: '行程', windows: '本周空窗', arrange: '安排', mine: '我的'}[page];
  return '<div class="page-heading"><h2>' + title + '</h2>' +
    (page === 'trip' ? '<span class="scenario-name">吉林大学前卫南区</span>' : '') + '</div>';
}

function renderDevice(device) {
  const root = document.querySelector('[data-device="' + device + '"]');
  root.querySelector('.caption-label').textContent = device === 'desktop' ? '桌面工作台' : '手机随行';
  root.querySelector('.device-nav').innerHTML = navigation(device);
  const page = pages[device];
  const workspace = root.querySelector('.workspace');
  if (page === 'trip') workspace.innerHTML = renderTrip(device);
  else workspace.innerHTML = '<div class="secondary-page">' + pageHeading(page) + renderSecondary(device, page) + '</div>';
  if (device === 'mobile') document.getElementById('mobile-lock').innerHTML = renderLock(device);
}

function renderAll() {
  renderHeader();
  renderDevice('desktop');
  renderDevice('mobile');
}

function showNotice(text) {
  const notice = document.getElementById('notice');
  notice.textContent = text;
  notice.classList.add('is-visible');
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => notice.classList.remove('is-visible'), 2200);
}

function copyText(text) {
  const fallback = () => {
    const field = document.createElement('textarea');
    field.value = text;
    field.setAttribute('readonly', '');
    field.style.position = 'fixed';
    field.style.opacity = '0';
    document.body.appendChild(field);
    field.select();
    const copied = document.execCommand('copy');
    field.remove();
    return copied;
  };
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text).then(
      () => showNotice('已复制取件码 ' + text),
      () => showNotice(fallback() ? '已复制取件码 ' + text : '浏览器未允许复制，请手动选择取件码')
    );
  } else {
    showNotice(fallback() ? '已复制取件码 ' + text : '浏览器未允许复制，请手动选择取件码');
  }
}

function setTheme(theme) {
  document.documentElement.dataset.theme = theme;
  document.querySelector('meta[name="theme-color"]').content = theme === 'night' ? '#141517' : '#F4F4F2';
  try { localStorage.setItem('jlu-practical-theme', theme); } catch {}
  renderHeader();
}

function performAction(device, control) {
  const action = control.dataset.action;
  const plan = trip.plan(device);
  if (secondaryAction(device, action, control, {type: 'click'})) {
    renderAll();
    return;
  }
  if (action === 'theme') {
    setTheme(control.dataset.themeValue);
    return;
  }
  if (action === 'navigate') {
    pages[device] = control.dataset.page;
  } else if (action === 'toggle-map') {
    mapOpen = !mapOpen;
  } else if (action === 'toggle-audit') {
    auditOpen = !auditOpen;
  } else if (action === 'congestion-50') {
    trip.set('lunchQueue', 50);
    auditOpen = true;
    showNotice('莘子园排队已设为 50 分钟，步行方案无法按时到课');
  } else if (action === 'bike-rescue') {
    trip.set('mobility', 'bike');
    showNotice('已切换骑行，行程回到待确认');
  } else if (action === 'confirm-plan') {
    if (!trip.confirm(control.dataset.device || device)) {
      auditOpen = true;
      showNotice('当前交通与排队约束未通过审核');
    } else {
      showNotice('行程已就绪');
    }
  } else if (action === 'unlock') {
    trip.state.confirmed = false;
  } else if (action === 'complete-stop') {
    const time = control.closest('.trip-action').querySelector('[data-field="actual-clock"]').value;
    if (!trip.complete(control.dataset.device || device, time)) {
      showNotice('请填入不早于预计到站的实际办完时刻');
    } else {
      showNotice('已按实际完成时刻续算后续路线');
    }
  } else if (action === 'undo') {
    trip.undo();
    showNotice('已撤销最近一站，按当前地点重新续算');
  } else if (action === 'copy-code') {
    const code = F.baseTasks.find(task => task.id === 'jlu-parcel').pickupCode;
    copyText(code);
  } else if (action === 'mark-pickup') {
    const form = document.querySelector('[data-device="' + device + '"] [data-field="actual-clock"]');
    const time = form ? form.value : actualDepartureDefault(plan);
    if (trip.complete(device, time)) showNotice('已标记取件完成');
    else showNotice('请填入不早于预计到站的实际取件时刻');
  } else {
    return;
  }
  renderAll();
}

document.addEventListener('click', event => {
  const control = event.target.closest('[data-action], [data-edge], [data-node]');
  if (!control) return;
  if (control.dataset.edge !== undefined) {
    trip.toggleEdge(Number(control.dataset.edge));
    const plan = trip.plan('desktop');
    if (plan.issues.length) auditOpen = true;
    renderAll();
    return;
  }
  if (control.dataset.node !== undefined) {
    selectedNode = control.dataset.node;
    renderAll();
    return;
  }
  const device = control.closest('[data-device]')?.dataset.device || 'desktop';
  performAction(device, control);
});

document.addEventListener('keydown', event => {
  const target = event.target.closest('[data-edge], [data-node]');
  if (target && (event.key === 'Enter' || event.key === ' ')) {
    event.preventDefault();
    target.click();
  }
});

document.addEventListener('change', event => {
  const control = event.target.closest('[data-field]');
  if (!control) return;
  const device = control.closest('[data-device]')?.dataset.device || 'desktop';
  const field = control.dataset.field;
  if (secondaryAction(device, field, control, {type: 'change'})) {
    renderAll();
  } else if (field === 'lunch-queue') {
    if (control.validity.valid) trip.set('lunchQueue', control.valueAsNumber);
    auditOpen = true;
    renderAll();
  }
});

document.getElementById('view-choice').addEventListener('change', event => {
  document.querySelector('.stage').dataset.view = event.target.value;
});

renderAll();
