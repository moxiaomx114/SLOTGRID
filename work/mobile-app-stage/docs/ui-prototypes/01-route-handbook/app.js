/* Direction A Interactive Controller — Endfield Standard Route Handbook */
(function () {
  'use strict';

  var F = window.CampusProtoFixtures;
  var S = window.CampusProtoState;
  var store = S.createProtoStore();

  var desktopMain = document.getElementById('desktop-main');
  var desktopHeaderMeta = document.getElementById('desktop-header-meta');
  var mobileScreen = document.getElementById('mobile-screen');
  var mobileTabbar = document.getElementById('mobile-tabbar');
  var globalToast = document.getElementById('global-toast');

  function esc(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function buildTopologySvg(state, derived) {
    var plan = derived.desktopPlan;
    var nodeMap = {};
    F.nodes.forEach(function (n) { nodeMap[n.id] = n; });

    var routeSeq = {};
    routeSeq[state.startPlace] = '01';
    plan.stops.forEach(function (stop, idx) {
      routeSeq[stop.place] = '0' + (idx + 2);
    });
    routeSeq[state.goalPlace] = '0' + (plan.stops.length + 2);

    var edgesSvg = F.edges.map(function (e) {
      var a = nodeMap[e[0]];
      var b = nodeMap[e[1]];
      var key = S.edgeKey(e[0], e[1]);
      var blocked = state.blockedEdges.has(key);
      var active = !blocked && plan.activeEdgeKeys.has(key);
      var mins = S.scaleEdge(e[2], state.mobility, 'desktop');
      var mx = (a.x + b.x) / 2;
      var my = (a.y + b.y) / 2;
      var cls = 'edge-hit' + (active ? ' active' : '') + (blocked ? ' blocked' : '');
      var label = blocked ? '封' : mins + 'm';
      var aria = esc(e[0] + ' 至 ' + e[1] + '，' + (blocked ? '已临时封闭，点击恢复' : '预计 ' + mins + ' 分钟，点击切换封闭'));
      return (
        '<g class="' + cls + '" role="button" tabindex="0" aria-label="' + aria + '" ' +
        'data-edge-a="' + esc(e[0]) + '" data-edge-b="' + esc(e[1]) + '">' +
        '<line x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '" stroke="transparent" stroke-width="14"></line>' +
        '<line class="edge-line" x1="' + a.x + '" y1="' + a.y + '" x2="' + b.x + '" y2="' + b.y + '"></line>' +
        '<rect class="edge-pill-bg" x="' + (mx - 15) + '" y="' + (my - 9) + '" width="30" height="18"></rect>' +
        '<text class="edge-pill-txt" x="' + mx + '" y="' + my + '">' + esc(label) + '</text>' +
        '</g>'
      );
    }).join('');

    var nodesSvg = F.nodes.map(function (n) {
      var seq = routeSeq[n.id];
      var isSelected = state.selectedNodeId === n.id;
      var isGoal = state.goalPlace === n.id;
      var w = n.short.length * 12 + 22;
      var h = 28;
      var x = n.x - w / 2;
      var y = n.y - h / 2;
      var cls = 'node-btn' + (seq ? ' on-route' : '') + (isSelected ? ' selected' : '') + (isGoal ? ' goal' : '');
      var badge = seq
        ? '<rect x="' + (x - 10) + '" y="' + (y - 9) + '" width="20" height="16" fill="#161616"></rect>' +
          '<text class="node-seq" x="' + x + '" y="' + (y - 1) + '">' + seq + '</text>'
        : '';
      return (
        '<g class="' + cls + '" role="button" tabindex="0" aria-label="查看节点 ' + esc(n.id) + '" data-node="' + esc(n.id) + '">' +
        '<rect class="node-rect" x="' + x + '" y="' + y + '" width="' + w + '" height="' + h + '"></rect>' +
        '<text class="node-label" x="' + n.x + '" y="' + n.y + '">' + esc(n.short) + '</text>' +
        badge +
        '</g>'
      );
    }).join('');

    return (
      '<svg class="campus-svg" viewBox="0 0 650 356" aria-label="吉林大学前卫南区 12 节点关系示意">' +
      edgesSvg + nodesSvg +
      '</svg>'
    );
  }

  function renderDesktopTrip(state, d) {
    var p = d.desktopPlan;
    var slackText = p.unreachable ? '不可达' : (p.slackMin >= 0 ? '余 ' + p.slackMin + ' 分' : '差 ' + Math.abs(p.slackMin) + ' 分');
    var slackCls = p.feasible ? (p.slackMin <= 10 ? 'signal-fill' : '') : 'hatched';
    var selNode = F.nodes.find(function (n) { return n.id === state.selectedNodeId; }) || F.nodes[0];
    var adjEdges = F.edges.filter(function (e) { return e[0] === selNode.id || e[1] === selNode.id; });

    var stopRows = p.stops.map(function (st, idx) {
      var isCurrent = d.nextStop && d.nextStop.id === st.id;
      var cls = 'record-row' + (isCurrent ? ' current' : '') + (st.done ? ' done' : '');
      var pickupHtml = st.pickupCode
        ? '<div class="pickup-strip">' +
            '<div><span class="ef-eyebrow">// PARCEL CODE</span> <strong>' + esc(st.codeSource) + '</strong></div>' +
            '<span class="pickup-code-val mono-num">' + esc(st.pickupCode) + '</span>' +
            '<div class="btn-row" style="margin-top:0">' +
              '<button type="button" class="ef-btn secondary compact" data-copy-code="' + esc(st.pickupCode) + '">' +
                (state.copiedCode ? '已复制取件码' : '复制取件码') +
              '</button>' +
              '<button type="button" class="ef-btn compact" data-toggle-done="' + esc(st.id) + '">' +
                (st.done ? '撤销已取件' : '标记已取件') +
              '</button>' +
            '</div>' +
          '</div>'
        : '<div class="btn-row">' +
            '<button type="button" class="ef-btn secondary compact" data-toggle-done="' + esc(st.id) + '">' +
              (st.done ? '已办 · 点击撤销' : '到站标记已办') +
            '</button>' +
          '</div>';
      return (
        '<li class="' + cls + '">' +
          '<span class="rec-num mono-num">No.0' + (idx + 1) + '</span>' +
          '<div>' +
            '<div class="rec-title">' + esc(st.place) + ' · ' + esc(st.label) + (st.required ? '（必办）' : '（可选）') + '</div>' +
            '<div class="rec-meta mono-num">通勤 ' + st.travelMin + ' 分 │ 排队 ' + st.queueMin + ' 分 │ 办理 ' + st.serviceMin + ' 分</div>' +
            pickupHtml +
          '</div>' +
          '<div class="rec-time mono-num">' + esc(st.arriveClock) + '<br><span class="rec-meta">→ ' + esc(st.leaveClock) + '</span></div>' +
        '</li>'
      );
    }).join('');

    var rescueHtml = d.canBikeRescue
      ? '<div class="ef-flag" role="alert">' +
          '<div class="ef-flag-bar"></div>' +
          '<div class="ef-flag-body">' +
            '<div class="ef-flag-title">步行超限 ' + Math.abs(p.slackMin) + ' 分钟 · 可切换骑行跨区救回</div>' +
            '<div class="ef-flag-desc">骑行重排后，桌面预计 <strong class="mono-num">' + esc(d.bikeDesktop.goalArriveClock) + '</strong> 抵逸夫（距最晚到课余 <strong class="mono-num">' + d.bikeDesktop.slackMin + '</strong> 分），Android 向上取整预计 <strong class="mono-num">' + esc(d.bikeMobile.goalArriveClock) + '</strong>（余 <strong class="mono-num">' + d.bikeMobile.slackMin + '</strong> 分）。</div>' +
            '<button type="button" class="ef-btn signal-rest compact" data-action="apply-bike">应用骑行跨区方案并复核</button>' +
          '</div>' +
        '</div>'
      : '';

    var agentHtml = d.agentTrace.map(function (a) {
      var warn = a.status.indexOf('未通过') >= 0 || a.status.indexOf('变动') >= 0;
      var sig = a.status.indexOf('通过') >= 0 || a.status.indexOf('骑行') >= 0;
      return (
        '<article class="agent-cell' + (warn ? ' warn' : '') + '">' +
          '<div class="agent-head">' +
            '<span class="ef-eyebrow">// ' + esc(a.index) + ' ' + esc(a.code) + '</span>' +
            '<span class="agent-status' + (sig ? ' signal' : '') + '">' + esc(a.status) + '</span>' +
          '</div>' +
          '<div class="agent-role">' + esc(a.role) + '</div>' +
          '<div class="agent-detail">' + esc(a.detail) + '</div>' +
        '</article>'
      );
    }).join('');

    return (
      '<div class="kpi-ribbon">' +
        '<div class="kpi-cell">' +
          '<div class="ef-eyebrow">// ACTIVE ROUTE</div>' +
          '<div class="kpi-val sm">' + esc(state.startPlace) + ' → ' + esc(state.goalPlace) + '</div>' +
          '<div class="kpi-sub">' + esc(state.scenarioTag) + ' │ ' + esc(d.modeLabel) + '</div>' +
        '</div>' +
        '<div class="kpi-cell">' +
          '<div class="ef-eyebrow">// ETA ARRIVAL</div>' +
          '<div class="kpi-val">' + esc(p.goalArriveClock) + '</div>' +
          '<div class="kpi-sub">总路程约 ' + p.totalTravelMin + ' 分（估算）</div>' +
        '</div>' +
        '<div class="kpi-cell">' +
          '<div class="ef-eyebrow">// LATEST DEADLINE</div>' +
          '<div class="kpi-val">' + esc(p.deadlineClock) + '</div>' +
          '<div class="kpi-sub">' + esc(state.classClock) + ' 上课 · 提前 ' + state.buffer + ' 分</div>' +
        '</div>' +
        '<div class="kpi-cell ' + slackCls + '">' +
          '<div class="ef-eyebrow">// SLACK MARGIN</div>' +
          '<div class="kpi-val">' + esc(slackText) + '</div>' +
          '<div class="kpi-sub">' + (p.feasible ? '审核通过 · 0 项错误' : '审核拦截 · 超出最晚时间') + '</div>' +
        '</div>' +
      '</div>' +

      '<div class="workspace-split">' +
        '<section class="ef-plate">' +
          '<div class="plate-head">' +
            '<div>' +
              '<div class="ef-eyebrow">// CAMPUS TOPOLOGY · 12 NODES / 20 EDGES</div>' +
              '<h2 class="plate-title">吉林大学前卫南区 · 节点关系示意</h2>' +
            '</div>' +
            '<div class="seg-group" role="group" aria-label="通行方式">' +
              '<button type="button" class="seg-btn' + (state.mobility === 'walk' ? ' active' : '') + '" data-mobility="walk">步行</button>' +
              '<button type="button" class="seg-btn' + (state.mobility === 'bike' ? ' active' : '') + '" data-mobility="bike">骑行跨区</button>' +
              '<button type="button" class="seg-btn' + (state.mobility === 'snow' ? ' active' : '') + '" data-mobility="snow">雨雪慢行</button>' +
            '</div>' +
          '</div>' +
          '<div class="topo-wrap">' +
            '<div class="topo-legend">' +
              '<span class="leg-item"><i class="leg-swatch"></i>当前规划路径</span>' +
              '<span class="leg-item"><i class="leg-swatch active-node"></i>选中节点</span>' +
              '<span class="leg-item"><i class="leg-swatch blocked"></i>临时封闭（点击任意边切换）</span>' +
              '<span class="leg-item"><i class="leg-swatch idle"></i>校内路网建模估算（非 GPS）</span>' +
            '</div>' +
            buildTopologySvg(state, d) +
            '<div class="node-inspector">' +
              '<div><strong>节点：' + esc(selNode.id) + '</strong> │ 分区：' + esc(selNode.zone) + ' │ 相邻路段：' + adjEdges.length + ' 条</div>' +
              '<div class="mono-num">当前已封路段：' + state.blockedEdges.size + ' 条</div>' +
            '</div>' +
          '</div>' +
        '</section>' +

        '<section class="ef-plate">' +
          '<div class="plate-head">' +
            '<div>' +
              '<div class="ef-eyebrow">// TIMELINE RECORDS</div>' +
              '<h2 class="plate-title">课间站点顺序与现场重排</h2>' +
            '</div>' +
            '<span class="tag-dark mono-num">' + esc(state.startClock) + ' 出发</span>' +
          '</div>' +
          '<div class="plate-body">' +
            '<ol class="record-list">' +
              stopRows +
              '<li class="record-row">' +
                '<span class="rec-num mono-num">GOAL</span>' +
                '<div>' +
                  '<div class="rec-title">' + esc(state.goalPlace) + ' · 准时进教室</div>' +
                  '<div class="rec-meta mono-num">末段通勤 ' + (p.finalLegMin != null ? p.finalLegMin : '--') + ' 分 │ 最晚 ' + esc(p.deadlineClock) + '</div>' +
                '</div>' +
                '<div class="rec-time mono-num">' + esc(p.goalArriveClock) + '</div>' +
              '</li>' +
            '</ol>' +
            rescueHtml +
            '<div class="queue-bar">' +
              '<div class="ef-eyebrow">// LIVE QUEUE DRILL · 莘子园当前队列 ' + state.lunchQueue + ' 分钟</div>' +
              '<div class="btn-row">' +
                '<button type="button" class="ef-btn secondary compact" data-queue-add="10">排队 +10 分</button>' +
                '<button type="button" class="ef-btn secondary compact" data-queue-add="15">排队 +15 分</button>' +
                '<button type="button" class="ef-btn secondary compact" data-queue-add="20">排队 +20 分</button>' +
                '<button type="button" class="ef-btn compact" data-action="load-50">载入 50 分拥堵样例</button>' +
              '</div>' +
            '</div>' +
          '</div>' +
        '</section>' +
      '</div>' +

      '<section class="ef-plate">' +
        '<div class="plate-head">' +
          '<div>' +
            '<div class="ef-eyebrow">// MULTI-AGENT PIPELINE · 场景回放</div>' +
            '<h2 class="plate-title">四级智能体协作与独立审核轨迹</h2>' +
          '</div>' +
          '<span class="rec-meta">桌面端展开展示 · 手机端可按需折叠查看</span>' +
        '</div>' +
        '<div class="agent-grid">' + agentHtml + '</div>' +
      '</section>'
    );
  }

  function renderDesktopSchedule(state) {
    var winsHtml = F.scheduleWindows.map(function (w) {
      var netLabel = w.netMin >= 0 ? '净余 ' + w.netMin + ' 分钟' : '净余 ' + w.netMin + ' 分钟（差 ' + Math.abs(w.netMin) + ' 分）';
      var hi = w.tier === 'green' || w.tier === 'blue';
      return (
        '<article class="window-row tier-' + esc(w.tier) + '">' +
          '<div>' +
            '<span class="tier-badge' + (hi ? ' highlight' : '') + '">' + esc(w.tierLabel) + '</span> ' +
            '<strong class="mono-num">' + esc(w.day + ' ' + w.span) + '</strong> │ ' +
            '<strong>' + esc(w.from) + ' → ' + esc(w.to) + '</strong>' +
            '<div class="rec-meta mono-num">原始课间 ' + w.grossMin + ' 分 │ 步行估算 ' + w.walkCommute + ' 分 │ 提前量 ' + w.buffer + ' 分 │ <strong>' + esc(netLabel) + '</strong></div>' +
            '<div class="rec-meta">' + esc(w.advice) + '（' + esc(w.source) + '）</div>' +
          '</div>' +
          '<button type="button" class="ef-btn compact" data-use-window="' + esc(w.id) + '">带入此空窗安排</button>' +
        '</article>'
      );
    }).join('');

    var alertsHtml = F.roomSwitchAlerts.map(function (al) {
      return (
        '<article class="alert-item">' +
          '<div class="ef-eyebrow">// ' + esc(al.kind) + ' · ' + esc(al.slot) + '</div>' +
          '<div class="rec-title" style="margin-top:4px">' + esc(al.course) + '</div>' +
          '<div class="rec-meta">' + esc(al.fromRoom) + ' → <strong>' + esc(al.toRoom) + '</strong>（' + esc(al.deltaCommute) + '）</div>' +
          '<div class="rec-meta">' + esc(al.period) + '</div>' +
        '</article>'
      );
    }).join('');

    return (
      '<section class="ef-plate">' +
        '<div class="plate-head">' +
          '<div>' +
            '<div class="ef-eyebrow">// WEEKLY WINDOWS · 四级净空窗诊断</div>' +
            '<h2 class="plate-title">吉林大学前卫南区课表空窗（含负净余显式提示）</h2>' +
          '</div>' +
          '<span class="rec-meta">点选任意空窗一键带入「安排」页</span>' +
        '</div>' +
        '<div class="plate-body"><div class="window-list">' + winsHtml + '</div></div>' +
      '</section>' +

      '<section class="ef-plate">' +
        '<div class="plate-head">' +
          '<div>' +
            '<div class="ef-eyebrow">// ROOM SWITCH ALERTS · 第12→13周历史预警回放</div>' +
            '<h2 class="plate-title">跨周换教室与切线上预警（共 4 条真实课表样例）</h2>' +
          '</div>' +
          '<span class="tag-dark">历史回放 2026-11-23~30</span>' +
        '</div>' +
        '<div class="plate-body"><div class="alert-grid">' + alertsHtml + '</div></div>' +
      '</section>'
    );
  }

  function renderDesktopArrange(state, d) {
    var p = d.desktopPlan;
    var tasksHtml = F.baseTasks.map(function (t) {
      var checked = state.selectedTaskIds.has(t.id);
      return (
        '<li class="record-row' + (checked ? ' current' : '') + '">' +
          '<span class="rec-num">' + (checked ? 'ON' : 'OFF') + '</span>' +
          '<div>' +
            '<div class="rec-title">' + esc(t.label) + ' · ' + esc(t.place) + '</div>' +
            '<div class="rec-meta">' + esc(t.note) + '</div>' +
          '</div>' +
          '<button type="button" class="ef-btn ' + (checked ? 'signal-rest' : 'secondary') + ' compact" data-toggle-task="' + esc(t.id) + '">' +
            (checked ? '已纳入行程' : '加入本段') +
          '</button>' +
        '</li>'
      );
    }).join('');

    return (
      '<section class="ef-plate">' +
        '<div class="plate-head">' +
          '<div>' +
            '<div class="ef-eyebrow">// ROUTE PARAMETERS</div>' +
            '<h2 class="plate-title">配置课间起点、提前量与待办集合</h2>' +
          '</div>' +
          '<div class="seg-group">' +
            '<button type="button" class="seg-btn' + (state.mobility === 'walk' ? ' active' : '') + '" data-mobility="walk">步行</button>' +
            '<button type="button" class="seg-btn' + (state.mobility === 'bike' ? ' active' : '') + '" data-mobility="bike">骑行跨区</button>' +
            '<button type="button" class="seg-btn' + (state.mobility === 'snow' ? ' active' : '') + '" data-mobility="snow">雨雪慢行</button>' +
          '</div>' +
        '</div>' +
        '<div class="plate-body">' +
          '<div class="kpi-ribbon" style="margin-bottom:14px">' +
            '<div class="kpi-cell"><div class="ef-eyebrow">// ORIGIN</div><div class="kpi-val sm">' + esc(state.startPlace) + '</div><div class="kpi-sub">' + esc(state.startClock) + ' 出发</div></div>' +
            '<div class="kpi-cell"><div class="ef-eyebrow">// TARGET</div><div class="kpi-val sm">' + esc(state.goalPlace) + '</div><div class="kpi-sub">' + esc(state.classClock) + ' 上课</div></div>' +
            '<div class="kpi-cell"><div class="ef-eyebrow">// BUFFER</div><div class="kpi-val sm mono-num">' + state.buffer + ' 分钟</div><div class="btn-row"><button type="button" class="ef-btn secondary compact" data-buffer-delta="-5">-5分</button><button type="button" class="ef-btn secondary compact" data-buffer-delta="5">+5分</button></div></div>' +
            '<div class="kpi-cell ' + (p.feasible ? 'signal-fill' : 'hatched') + '"><div class="ef-eyebrow">// VERDICT</div><div class="kpi-val sm">' + (p.feasible ? '预计 ' + p.goalArriveClock : '超限 ' + Math.abs(p.slackMin) + '分') + '</div><div class="kpi-sub">截止 ' + esc(p.deadlineClock) + '</div></div>' +
          '</div>' +
          '<ol class="record-list">' + tasksHtml + '</ol>' +
          '<div class="btn-row" style="margin-top:14px">' +
            '<button type="button" class="ef-btn signal-rest" data-action="confirm-plan">确认并锁定本段行程</button>' +
            '<button type="button" class="ef-btn secondary" data-action="reset-baseline">恢复默认双必办</button>' +
          '</div>' +
        '</div>' +
      '</section>'
    );
  }

  function renderDesktopProfile(state) {
    var presetsHtml = F.presets.map(function (pr) {
      var active = state.presetId === pr.id;
      return (
        '<li class="record-row' + (active ? ' current' : '') + '">' +
          '<span class="rec-num">' + (active ? 'NOW' : 'SET') + '</span>' +
          '<div>' +
            '<div class="rec-title">' + esc(pr.name) + '</div>' +
            '<div class="rec-meta">' + esc(pr.summary) + '</div>' +
          '</div>' +
          '<button type="button" class="ef-btn ' + (active ? 'signal-rest' : 'secondary') + ' compact" data-preset="' + esc(pr.id) + '">' +
            (active ? '当前预设' : '切换') +
          '</button>' +
        '</li>'
      );
    }).join('');

    return (
      '<section class="ef-plate">' +
        '<div class="plate-head">' +
          '<div>' +
            '<div class="ef-eyebrow">// CAMPUS PRESETS & OFFLINE STORAGE</div>' +
            '<h2 class="plate-title">离线校区预设与端侧安全边界</h2>' +
          '</div>' +
        '</div>' +
        '<div class="plate-body">' +
          '<ol class="record-list">' + presetsHtml + '</ol>' +
          '<div class="ef-flag" style="margin-top:14px">' +
            '<div class="ef-flag-bar"></div>' +
            '<div class="ef-flag-body">' +
              '<div class="ef-flag-title">完全脱离电脑运行 · 可选加密 DeepSeek 直连</div>' +
              '<div class="ef-flag-desc">Android 端内置 SQLite 本地课表/路网/待办引擎，不配置任何 API Key 亦可离线闭环使用；如需自然语言口语解析，API Key 仅通过系统 SecureStore 加密保存，绝不写入明文配置或日志。</div>' +
            '</div>' +
          '</div>' +
        '</div>' +
      '</section>'
    );
  }

  function renderMobile(state, d) {
    var mp = d.mobilePlan;
    var tabs = [
      { id: 'trip', en: 'TRIP', zh: '行程' },
      { id: 'schedule', en: 'WIN', zh: '空窗' },
      { id: 'arrange', en: 'PLAN', zh: '安排' },
      { id: 'profile', en: 'SYS', zh: '我的' }
    ];
    mobileTabbar.innerHTML = tabs.map(function (t) {
      var act = state.mobileTab === t.id;
      return (
        '<button type="button" class="m-tab' + (act ? ' active' : '') + '" data-mobile-tab="' + t.id + '"' +
        (act ? ' aria-current="page"' : '') + '>' +
          '<span class="m-tab-en">' + t.en + '</span>' +
          '<span class="m-tab-zh">' + t.zh + '</span>' +
        '</button>'
      );
    }).join('');

    if (state.mobileTab === 'trip') {
      var next = d.nextStop;
      var slackStr = mp.unreachable ? '不可达' : (mp.slackMin >= 0 ? '余 ' + mp.slackMin + ' 分' : '差 ' + Math.abs(mp.slackMin) + ' 分');
      var heroAction = next
        ? '<button type="button" class="ef-btn signal-rest m-cta-full" data-toggle-done="' + esc(next.id) + '">' +
            (next.pickupCode ? '标记已取件并前往下一站' : '到站标记已办：' + esc(next.label)) +
          '</button>'
        : '<button type="button" class="ef-btn signal-rest m-cta-full" data-action="reset-baseline">全部顺路事项已办 · 重置回放</button>';

      var pickupBox = next && next.pickupCode
        ? '<div class="pickup-strip">' +
            '<span class="pickup-code-val mono-num">' + esc(next.pickupCode) + '</span>' +
            '<button type="button" class="ef-btn secondary compact" data-copy-code="' + esc(next.pickupCode) + '">' +
              (state.copiedCode ? '已复制' : '复制取件码') +
            '</button>' +
          '</div>'
        : '';

      var rescueCard = d.canBikeRescue
        ? '<div class="ef-flag">' +
            '<div class="ef-flag-bar"></div>' +
            '<div class="ef-flag-body">' +
              '<div class="ef-flag-title">步行预计晚点 ' + Math.abs(mp.slackMin) + ' 分钟</div>' +
              '<div class="ef-flag-desc">切骑行跨区预计 <strong class="mono-num">' + esc(d.bikeMobile.goalArriveClock) + '</strong> 到（距截止余 <strong class="mono-num">' + d.bikeMobile.slackMin + '</strong> 分）</div>' +
              '<button type="button" class="ef-btn signal-rest m-cta-full" data-action="apply-bike">应用骑行方案并核对</button>' +
            '</div>' +
          '</div>'
        : '';

      var stopSeq = mp.stops.map(function (st, i) {
        return (
          '<li class="record-row' + (st.done ? ' done' : (next && next.id === st.id ? ' current' : '')) + '" style="grid-template-columns:46px minmax(0,1fr) auto;padding:8px 6px">' +
            '<span class="rec-num mono-num">0' + (i + 1) + '</span>' +
            '<div><div class="rec-title" style="font-size:13px">' + esc(st.place) + '</div><div class="rec-meta">' + esc(st.label) + (st.pickupCode ? ' · ' + esc(st.pickupCode) : '') + '</div></div>' +
            '<div class="rec-time mono-num" style="font-size:12px">' + esc(st.arriveClock) + '</div>' +
          '</li>'
        );
      }).join('');

      var traceBody = state.mobileTraceOpen
        ? '<div style="margin-top:8px;display:flex;flex-direction:column;gap:6px">' +
            d.agentTrace.map(function (a) {
              return '<div style="border-left:3px solid #161616;padding-left:8px;font-size:12px"><strong>' + esc(a.role) + ' · ' + esc(a.status) + '</strong><div class="rec-meta">' + esc(a.detail) + '</div></div>';
            }).join('') +
          '</div>'
        : '';

      mobileScreen.innerHTML =
        '<div class="m-head">' +
          '<div><div class="ef-eyebrow">// NEXT STOP · ' + esc(d.modeLabel) + '</div><h2 class="m-title">当前行程</h2></div>' +
          '<span class="tag-dark mono-num">截止 ' + esc(mp.deadlineClock) + '</span>' +
        '</div>' +
        '<section class="m-hero">' +
          '<div class="ef-eyebrow">// SUGGESTED TARGET</div>' +
          '<div class="m-hero-stop">' + esc(next ? next.place : state.goalPlace + '（直达上课）') + '</div>' +
          '<div class="rec-meta">' + esc(next ? next.label + ' · 预计 ' + next.arriveClock + ' 到达' : '无剩余待办，请准时进教室') + '</div>' +
          pickupBox +
          '<dl class="m-metrics">' +
            '<div><dt>预计到课</dt><dd>' + esc(mp.goalArriveClock) + '</dd></div>' +
            '<div><dt>最晚到课</dt><dd>' + esc(mp.deadlineClock) + '</dd></div>' +
            '<div><dt>距截止余量</dt><dd>' + esc(slackStr) + '</dd></div>' +
          '</dl>' +
          heroAction +
        '</section>' +
        rescueCard +
        '<section class="m-card">' +
          '<div class="ef-eyebrow">// STOP SEQUENCE</div>' +
          '<ol class="record-list" style="margin-top:6px">' + stopSeq + '</ol>' +
          '<div class="btn-row">' +
            '<button type="button" class="ef-btn secondary compact" data-queue-add="15">排队 +15分</button>' +
            '<button type="button" class="ef-btn compact" data-action="load-50">50分拥堵样例</button>' +
          '</div>' +
        '</section>' +
        '<section class="m-card">' +
          '<button type="button" class="ef-btn secondary m-cta-full" style="margin-top:0" data-action="toggle-mobile-trace">' +
            (state.mobileTraceOpen ? '收起四角色场景回放' : '展开四角色场景回放（演示）') +
          '</button>' +
          traceBody +
        '</section>';
      return;
    }

    if (state.mobileTab === 'schedule') {
      mobileScreen.innerHTML =
        '<div class="m-head"><div><div class="ef-eyebrow">// WINDOWS</div><h2 class="m-title">全周空窗</h2></div><span class="tag-dark">吉大前卫南</span></div>' +
        '<section class="m-card">' +
          '<div class="ef-eyebrow">// ROOM SWITCH · 历史回放</div>' +
          '<div class="rec-title" style="margin-top:4px">' + esc(F.roomSwitchAlerts[0].course) + '</div>' +
          '<div class="rec-meta">' + esc(F.roomSwitchAlerts[0].fromRoom) + ' → <strong>' + esc(F.roomSwitchAlerts[0].toRoom) + '</strong></div>' +
        '</section>' +
        F.scheduleWindows.map(function (w) {
          var netStr = w.netMin >= 0 ? '净余 ' + w.netMin + ' 分' : '差 ' + Math.abs(w.netMin) + ' 分';
          return (
            '<section class="m-card">' +
              '<span class="tier-badge' + (w.tier === 'green' ? ' highlight' : '') + '">' + esc(w.tierLabel) + '</span>' +
              '<div class="rec-title" style="margin-top:4px">' + esc(w.day + ' ' + w.span) + ' · ' + esc(netStr) + '</div>' +
              '<div class="rec-meta">' + esc(w.from) + ' → ' + esc(w.to) + '（步行约 ' + w.walkCommute + ' 分）</div>' +
              '<button type="button" class="ef-btn signal-rest m-cta-full" data-use-window="' + esc(w.id) + '">此空窗一键安排</button>' +
            '</section>'
          );
        }).join('');
      return;
    }

    if (state.mobileTab === 'arrange') {
      mobileScreen.innerHTML =
        '<div class="m-head"><div><div class="ef-eyebrow">// ARRANGE</div><h2 class="m-title">课间安排</h2></div><span class="tag-dark mono-num">' + esc(state.startClock) + '</span></div>' +
        '<section class="m-card">' +
          '<div class="ef-eyebrow">// MOBILITY MODE</div>' +
          '<div class="seg-group" style="width:100%;margin-top:6px">' +
            '<button type="button" class="seg-btn' + (state.mobility === 'walk' ? ' active' : '') + '" style="flex:1" data-mobility="walk">步行</button>' +
            '<button type="button" class="seg-btn' + (state.mobility === 'bike' ? ' active' : '') + '" style="flex:1" data-mobility="bike">骑行</button>' +
            '<button type="button" class="seg-btn' + (state.mobility === 'snow' ? ' active' : '') + '" style="flex:1" data-mobility="snow">雨雪</button>' +
          '</div>' +
          '<div class="rec-meta" style="margin-top:8px">' + esc(state.startPlace) + ' → ' + esc(state.goalPlace) + ' │ 提前 ' + state.buffer + ' 分</div>' +
        '</section>' +
        '<section class="m-card">' +
          '<div class="ef-eyebrow">// TASKS</div>' +
          '<ol class="record-list" style="margin-top:6px">' +
            F.baseTasks.map(function (t) {
              var on = state.selectedTaskIds.has(t.id);
              return '<li class="record-row" style="grid-template-columns:minmax(0,1fr) auto;padding:8px 4px">' +
                '<div><div class="rec-title" style="font-size:13px">' + esc(t.label) + '</div><div class="rec-meta">' + esc(t.place) + '</div></div>' +
                '<button type="button" class="ef-btn ' + (on ? 'signal-rest' : 'secondary') + ' compact" data-toggle-task="' + esc(t.id) + '">' + (on ? '已选' : '未选') + '</button>' +
              '</li>';
            }).join('') +
          '</ol>' +
          '<button type="button" class="ef-btn signal-rest m-cta-full" data-action="confirm-plan">确认路线（预计 ' + esc(mp.goalArriveClock) + ' 到）</button>' +
        '</section>';
      return;
    }

    mobileScreen.innerHTML =
      '<div class="m-head"><div><div class="ef-eyebrow">// SYSTEM</div><h2 class="m-title">我的与预设</h2></div><span class="tag-dark">离线</span></div>' +
      '<section class="m-card">' +
        '<div class="ef-eyebrow">// CAMPUS PRESET</div>' +
        F.presets.map(function (pr) {
          var act = state.presetId === pr.id;
          return '<div style="display:flex;justify-content:space-between;align-items:center;padding:8px 0;border-bottom:1px solid #D9D9D6">' +
            '<div><div class="rec-title" style="font-size:13px">' + esc(pr.name) + '</div><div class="rec-meta">' + esc(pr.summary) + '</div></div>' +
            '<button type="button" class="ef-btn ' + (act ? 'signal-rest' : 'secondary') + ' compact" data-preset="' + esc(pr.id) + '">' + (act ? '当前' : '切换') + '</button>' +
          '</div>';
        }).join('') +
      '</section>' +
      '<section class="m-card">' +
        '<div class="ef-eyebrow">// OPTIONAL DEEPSEEK KEY</div>' +
        '<div class="rec-meta" style="margin-top:4px">未配置时 100% 离线运行；可选在 Android 端以 SecureStore 加密保存个人密钥，支持口语待办识别。</div>' +
      '</section>';
  }

  function render(state, d) {
    globalToast.textContent = state.lastToast;
    desktopHeaderMeta.innerHTML =
      '<span>校区 <strong>' + esc(F.campusTitle) + '</strong></span>' +
      '<span>│ 通行 <strong>' + esc(d.modeLabel) + '</strong></span>' +
      '<span>│ 队列 <strong class="mono-num">' + state.lunchQueue + ' 分</strong></span>';

    document.querySelectorAll('[data-desktop-view]').forEach(function (btn) {
      var act = btn.getAttribute('data-desktop-view') === state.desktopView;
      btn.classList.toggle('active', act);
      if (act) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    if (state.desktopView === 'trip') desktopMain.innerHTML = renderDesktopTrip(state, d);
    else if (state.desktopView === 'schedule') desktopMain.innerHTML = renderDesktopSchedule(state);
    else if (state.desktopView === 'arrange') desktopMain.innerHTML = renderDesktopArrange(state, d);
    else desktopMain.innerHTML = renderDesktopProfile(state);

    renderMobile(state, d);
  }

  function handleAction(target) {
    var el = target.closest('[data-action],[data-desktop-view],[data-mobile-tab],[data-mobility],[data-queue-add],[data-toggle-done],[data-toggle-task],[data-edge-a],[data-node],[data-use-window],[data-buffer-delta],[data-copy-code],[data-preset]');
    if (!el) return;

    var act = el.getAttribute('data-action');
    if (act === 'reset-baseline') return store.resetBaseline();
    if (act === 'load-50') return store.loadCongestion50();
    if (act === 'apply-bike') return store.applyBikeRescue();
    if (act === 'confirm-plan') return store.confirmPlan();
    if (act === 'toggle-mobile-trace') return store.toggleMobileTrace();

    if (el.hasAttribute('data-desktop-view')) return store.setDesktopView(el.getAttribute('data-desktop-view'));
    if (el.hasAttribute('data-mobile-tab')) return store.setMobileTab(el.getAttribute('data-mobile-tab'));
    if (el.hasAttribute('data-mobility')) return store.setMobility(el.getAttribute('data-mobility'));
    if (el.hasAttribute('data-queue-add')) return store.addQueue(parseInt(el.getAttribute('data-queue-add'), 10));
    if (el.hasAttribute('data-toggle-done')) return store.toggleTaskDone(el.getAttribute('data-toggle-done'));
    if (el.hasAttribute('data-toggle-task')) return store.toggleTaskSelected(el.getAttribute('data-toggle-task'));
    if (el.hasAttribute('data-edge-a')) return store.toggleEdgeBlocked(el.getAttribute('data-edge-a'), el.getAttribute('data-edge-b'));
    if (el.hasAttribute('data-node')) return store.selectNode(el.getAttribute('data-node'));
    if (el.hasAttribute('data-use-window')) return store.selectWindow(el.getAttribute('data-use-window'), true);
    if (el.hasAttribute('data-buffer-delta')) return store.setBuffer(store.getState().buffer + parseInt(el.getAttribute('data-buffer-delta'), 10));
    if (el.hasAttribute('data-copy-code')) return store.copyPickupCode(el.getAttribute('data-copy-code'));
    if (el.hasAttribute('data-preset')) return store.setPreset(el.getAttribute('data-preset'));
  }

  document.addEventListener('click', function (ev) { handleAction(ev.target); });
  document.addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter' || ev.key === ' ') {
      var svgHit = ev.target.closest('.edge-hit, .node-btn');
      if (svgHit) {
        ev.preventDefault();
        handleAction(svgHit);
      }
    }
  });

  store.subscribe(render);
})();
