/* Shared interactive planning & state engine for all 3 dual-end UI prototypes.
 * Runs 100% locally in-browser with real Dijkstra routing, road closures,
 * incremental queue drills + deterministic 50m congestion demo, bike recovery,
 * parcel copy vs mark-done separation, and synchronized desktop + mobile views.
 */
(function (global) {
  'use strict';

  var F = global.CampusProtoFixtures;

  function parseClock(text) {
    var parts = String(text || '11:40').split(':');
    return (parseInt(parts[0], 10) || 0) * 60 + (parseInt(parts[1], 10) || 0);
  }

  function formatClock(totalMin) {
    var m = ((Math.round(totalMin) % 1440) + 1440) % 1440;
    var hh = String(Math.floor(m / 60)).padStart(2, '0');
    var mm = String(m % 60).padStart(2, '0');
    return hh + ':' + mm;
  }

  function edgeKey(a, b) {
    return a < b ? a + '::' + b : b + '::' + a;
  }

  function scaleEdge(minutes, mode, roundingVariant) {
    if (mode === 'bike') {
      if (minutes <= 3) return minutes;
      if (roundingVariant === 'mobile') {
        return Math.max(2, Math.ceil(minutes * 0.45));
      }
      return Math.max(2, Math.round(minutes * 0.45));
    }
    if (mode === 'snow') {
      return Math.ceil(minutes * 1.35);
    }
    return minutes;
  }

  function buildGraph(mode, blockedSet, roundingVariant) {
    var adj = {};
    F.nodes.forEach(function (n) { adj[n.id] = []; });
    F.edges.forEach(function (e) {
      var key = edgeKey(e[0], e[1]);
      if (blockedSet && blockedSet.has(key)) return;
      var w = scaleEdge(e[2], mode, roundingVariant);
      adj[e[0]].push({ to: e[1], weight: w, base: e[2], key: key });
      adj[e[1]].push({ to: e[0], weight: w, base: e[2], key: key });
    });
    return adj;
  }

  function shortestPath(adj, start, goal) {
    if (start === goal) return { minutes: 0, path: [start], edgeKeys: [] };
    var dist = {};
    var prev = {};
    var visited = {};
    Object.keys(adj).forEach(function (k) { dist[k] = Infinity; });
    dist[start] = 0;

    while (true) {
      var u = null;
      var best = Infinity;
      Object.keys(dist).forEach(function (k) {
        if (!visited[k] && dist[k] < best) {
          best = dist[k];
          u = k;
        }
      });
      if (!u || best === Infinity) break;
      if (u === goal) break;
      visited[u] = true;
      (adj[u] || []).forEach(function (edge) {
        var alt = best + edge.weight;
        if (alt < dist[edge.to]) {
          dist[edge.to] = alt;
          prev[edge.to] = u;
        }
      });
    }

    if (dist[goal] === Infinity) return null;
    var path = [];
    var cur = goal;
    while (cur) {
      path.unshift(cur);
      cur = prev[cur];
    }
    var keys = [];
    for (var i = 0; i < path.length - 1; i++) {
      keys.push(edgeKey(path[i], path[i + 1]));
    }
    return { minutes: dist[goal], path: path, edgeKeys: keys };
  }

  function evaluateRoute(state, modeOverride, roundingVariant) {
    var mode = modeOverride || state.mobility;
    var adj = buildGraph(mode, state.blockedEdges, roundingVariant || 'desktop');
    var startMin = parseClock(state.startClock);
    var classMin = parseClock(state.classClock);
    var deadlineMin = classMin - state.buffer;

    var selectedTasks = F.baseTasks.filter(function (t) {
      return state.selectedTaskIds.has(t.id);
    });

    var currentLoc = state.startPlace;
    var currentTime = startMin;
    var stops = [];
    var activeEdgeKeys = new Set();
    var totalTravel = 0;
    var unreachable = false;

    selectedTasks.forEach(function (t) {
      var isDone = state.completedTaskIds.has(t.id);
      var queueMin = t.id === 'jlu-lunch' ? state.lunchQueue : t.baseQueue;
      var leg = shortestPath(adj, currentLoc, t.place);
      if (!leg) {
        unreachable = true;
        return;
      }
      leg.edgeKeys.forEach(function (k) { activeEdgeKeys.add(k); });
      totalTravel += leg.minutes;
      var arrive = currentTime + leg.minutes;
      var finish = isDone ? arrive : arrive + queueMin + t.service;
      stops.push({
        id: t.id,
        label: t.label,
        place: t.place,
        required: t.required,
        done: isDone,
        travelMin: leg.minutes,
        path: leg.path,
        queueMin: queueMin,
        serviceMin: t.service,
        arriveClock: formatClock(arrive),
        leaveClock: formatClock(finish),
        pickupCode: t.pickupCode || null,
        codeSource: t.codeSource || null
      });
      currentLoc = t.place;
      currentTime = finish;
    });

    var finalLeg = shortestPath(adj, currentLoc, state.goalPlace);
    if (!finalLeg) {
      unreachable = true;
    } else {
      finalLeg.edgeKeys.forEach(function (k) { activeEdgeKeys.add(k); });
      totalTravel += finalLeg.minutes;
    }

    var goalArrive = finalLeg ? currentTime + finalLeg.minutes : Infinity;
    var slack = finalLeg ? deadlineMin - goalArrive : -999;
    var feasible = !unreachable && slack >= 0;

    return {
      mode: mode,
      roundingVariant: roundingVariant || 'desktop',
      startPlace: state.startPlace,
      goalPlace: state.goalPlace,
      startClock: state.startClock,
      classClock: state.classClock,
      deadlineClock: formatClock(deadlineMin),
      buffer: state.buffer,
      stops: stops,
      finalLegMin: finalLeg ? finalLeg.minutes : null,
      finalPath: finalLeg ? finalLeg.path : [],
      goalArriveClock: finalLeg ? formatClock(goalArrive) : '--:--',
      slackMin: slack,
      feasible: feasible,
      unreachable: unreachable,
      totalTravelMin: totalTravel,
      activeEdgeKeys: activeEdgeKeys
    };
  }

  function buildAgentTrace(state, desktopPlan, bikeDesktopPlan, bikeMobilePlan) {
    var auditErrors = desktopPlan.feasible ? 0 : 1;
    var bikeCanRescue = !desktopPlan.feasible && bikeDesktopPlan && bikeDesktopPlan.feasible;
    return [
      {
        index: '01',
        role: '行程管家',
        code: 'CONCIERGE',
        status: '已核对',
        detail: '起点 ' + state.startPlace + ' ' + state.startClock + ' 出发，目标 ' + state.goalPlace + ' ' + state.classClock + ' 上课（最晚 ' + desktopPlan.deadlineClock + ' 到教室）'
      },
      {
        index: '02',
        role: '校园信息员',
        code: 'CAMPUS-INFO',
        status: state.blockedEdges.size > 0 || state.lunchQueue > 10 ? '现场有变动' : '路网就绪',
        detail: '12 节点 20 边 · 当前通行 ' + modeLabel(state.mobility) + ' · 莘子园队列 ' + state.lunchQueue + ' 分 · 封闭路段 ' + state.blockedEdges.size + ' 条'
      },
      {
        index: '03',
        role: '路线规划员',
        code: 'PLANNER',
        status: desktopPlan.feasible ? '候选已生成' : (bikeCanRescue ? '触发骑行备选' : '路线不可达'),
        detail: desktopPlan.feasible
          ? '预计 ' + desktopPlan.goalArriveClock + ' 抵达 ' + state.goalPlace + '，距截止余 ' + desktopPlan.slackMin + ' 分钟'
          : (bikeCanRescue
            ? '当前步行超限 ' + Math.abs(desktopPlan.slackMin) + ' 分；骑行跨区桌面预计 ' + bikeDesktopPlan.goalArriveClock + '（余 ' + bikeDesktopPlan.slackMin + ' 分），Android 预计 ' + bikeMobilePlan.goalArriveClock + '（余 ' + bikeMobilePlan.slackMin + ' 分）'
            : '当前约束下无法按时到达，请减少可选事项或解除路段封闭')
      },
      {
        index: '04',
        role: '行程审核员',
        code: 'AUDITOR',
        status: auditErrors === 0 ? '审核通过 · 0 项错误' : '审核未通过 · 需处理',
        detail: auditErrors === 0
          ? '全部必办站与到课最晚时刻均满足约束，可锁定执行'
          : '审核拦截：按当前队列与步行速度将晚于最晚到课时刻 ' + desktopPlan.deadlineClock + '，建议切换骑行方案并复核'
      }
    ];
  }

  function modeLabel(mode) {
    if (mode === 'bike') return '骑行跨区';
    if (mode === 'snow') return '雨雪慢行';
    return '步行';
  }

  function createProtoStore(initialOverrides) {
    var listeners = [];
    var state = Object.assign({
      desktopView: 'trip',       // trip | schedule | arrange | profile
      mobileTab: 'trip',         // trip | schedule | arrange | profile
      presetId: 'real_jlu_qianwei',
      startPlace: F.manualScenario.start,
      goalPlace: F.manualScenario.goal,
      startClock: F.manualScenario.startClock,
      classClock: F.manualScenario.classClock,
      buffer: F.manualScenario.buffer,
      mobility: 'walk',          // walk | bike | snow
      lunchQueue: 10,
      selectedTaskIds: new Set(['jlu-lunch', 'jlu-parcel']),
      completedTaskIds: new Set(),
      blockedEdges: new Set(),
      selectedNodeId: '南苑菜鸟驿站',
      selectedWindowId: 'win-mon-noon',
      planConfirmed: true,
      copiedCode: false,
      mobileTraceOpen: false,
      lastToast: '已载入吉林大学前卫南区 12 节点演示回放',
      scenarioTag: '双必办基线回放'
    }, initialOverrides || {});

    function notify() {
      var derived = getDerived();
      listeners.forEach(function (fn) { fn(state, derived); });
    }

    function getDerived() {
      var desktopPlan = evaluateRoute(state, state.mobility, 'desktop');
      var mobilePlan = evaluateRoute(state, state.mobility, 'mobile');
      var bikeDesktop = evaluateRoute(state, 'bike', 'desktop');
      var bikeMobile = evaluateRoute(state, 'bike', 'mobile');
      var canBikeRescue = state.mobility !== 'bike' && !desktopPlan.feasible && bikeDesktop.feasible;
      var agentTrace = buildAgentTrace(state, desktopPlan, bikeDesktop, bikeMobile);
      var nextStop = desktopPlan.stops.find(function (s) { return !s.done; }) || null;
      return {
        desktopPlan: desktopPlan,
        mobilePlan: mobilePlan,
        bikeDesktop: bikeDesktop,
        bikeMobile: bikeMobile,
        canBikeRescue: canBikeRescue,
        agentTrace: agentTrace,
        nextStop: nextStop,
        modeLabel: modeLabel(state.mobility)
      };
    }

    return {
      getState: function () { return state; },
      getDerived: getDerived,
      subscribe: function (fn) {
        listeners.push(fn);
        fn(state, getDerived());
        return function () {
          listeners = listeners.filter(function (x) { return x !== fn; });
        };
      },
      setDesktopView: function (v) { state.desktopView = v; notify(); },
      setMobileTab: function (t) { state.mobileTab = t; notify(); },
      setMobility: function (m) {
        state.mobility = m;
        state.planConfirmed = true;
        state.lastToast = '已切换通行方式为「' + modeLabel(m) + '」并即时重排';
        notify();
      },
      addQueue: function (delta) {
        state.lunchQueue = Math.min(90, state.lunchQueue + delta);
        state.planConfirmed = false;
        state.scenarioTag = '增量队列演练（莘子园总计 ' + state.lunchQueue + ' 分钟）';
        state.lastToast = '莘子园排队 +' + delta + ' 分钟，当前总计 ' + state.lunchQueue + ' 分钟';
        notify();
      },
      loadCongestion50: function () {
        state.mobility = 'walk';
        state.lunchQueue = 50;
        state.completedTaskIds = new Set();
        state.selectedTaskIds = new Set(['jlu-lunch', 'jlu-parcel']);
        state.planConfirmed = false;
        state.scenarioTag = '50 分钟拥堵演练样例（11:47 莘子园）';
        state.lastToast = '已载入 50 分钟拥堵演练样例：步行超限，可试算骑行救回';
        notify();
      },
      resetBaseline: function () {
        state.startPlace = F.manualScenario.start;
        state.goalPlace = F.manualScenario.goal;
        state.startClock = F.manualScenario.startClock;
        state.classClock = F.manualScenario.classClock;
        state.buffer = F.manualScenario.buffer;
        state.mobility = 'walk';
        state.lunchQueue = 10;
        state.selectedTaskIds = new Set(['jlu-lunch', 'jlu-parcel']);
        state.completedTaskIds = new Set();
        state.blockedEdges = new Set();
        state.planConfirmed = true;
        state.copiedCode = false;
        state.scenarioTag = '双必办基线回放';
        state.lastToast = '已恢复双必办基线回放（经信→莘子园→南苑→逸夫，余 37 分钟）';
        notify();
      },
      applyBikeRescue: function () {
        state.mobility = 'bike';
        state.planConfirmed = true;
        var bd = evaluateRoute(state, 'bike', 'desktop');
        var bm = evaluateRoute(state, 'bike', 'mobile');
        state.scenarioTag = '骑行跨区救回已复核通过';
        state.lastToast = '已应用骑行跨区方案并复核：桌面 ' + bd.goalArriveClock + '（余 ' + bd.slackMin + ' 分），Android ' + bm.goalArriveClock + '（余 ' + bm.slackMin + ' 分）';
        notify();
      },
      toggleTaskDone: function (taskId) {
        if (state.completedTaskIds.has(taskId)) {
          state.completedTaskIds.delete(taskId);
          state.lastToast = '已取消该站完成标记';
        } else {
          state.completedTaskIds.add(taskId);
          state.lastToast = '已标记当前站点完成，行程时间线已更新';
        }
        notify();
      },
      toggleTaskSelected: function (taskId) {
        if (state.selectedTaskIds.has(taskId)) {
          state.selectedTaskIds.delete(taskId);
        } else {
          state.selectedTaskIds.add(taskId);
        }
        state.planConfirmed = false;
        state.lastToast = '已更新待办集合并重算路线';
        notify();
      },
      toggleEdgeBlocked: function (a, b) {
        var key = edgeKey(a, b);
        if (state.blockedEdges.has(key)) {
          state.blockedEdges.delete(key);
          state.lastToast = '已恢复路段通行：' + a + ' — ' + b;
        } else {
          state.blockedEdges.add(key);
          state.lastToast = '已标记临时封闭：' + a + ' — ' + b + '，系统已自动绕行';
        }
        state.planConfirmed = false;
        notify();
      },
      selectNode: function (nodeId) {
        state.selectedNodeId = nodeId;
        notify();
      },
      selectWindow: function (winId, jumpToArrange) {
        var win = F.scheduleWindows.find(function (w) { return w.id === winId; });
        if (!win) return;
        state.selectedWindowId = winId;
        if (jumpToArrange) {
          state.startPlace = win.from;
          state.goalPlace = win.to;
          state.startClock = win.startClock;
          state.classClock = win.classClock;
          state.buffer = win.buffer;
          state.desktopView = 'arrange';
          state.mobileTab = 'arrange';
          state.scenarioTag = '空窗一键带入：' + win.day + ' ' + win.span;
          state.lastToast = '已将「' + win.day + ' ' + win.from + '→' + win.to + '」带入安排页';
        }
        notify();
      },
      setBuffer: function (minutes) {
        state.buffer = Math.max(0, Math.min(25, minutes));
        state.planConfirmed = false;
        state.lastToast = '到课提前量已调整为 ' + state.buffer + ' 分钟';
        notify();
      },
      confirmPlan: function () {
        var d = getDerived();
        if (!d.desktopPlan.feasible) {
          state.lastToast = '审核未通过：请先切换骑行方案或减少待办后再锁定计划';
          notify();
          return;
        }
        state.planConfirmed = true;
        state.lastToast = '计划已复核并锁定：预计 ' + d.desktopPlan.goalArriveClock + ' 抵达 ' + state.goalPlace;
        notify();
      },
      copyPickupCode: function (code) {
        state.copiedCode = true;
        if (navigator.clipboard && navigator.clipboard.writeText) {
          navigator.clipboard.writeText(code).catch(function () {});
        }
        state.lastToast = '已复制样例取件码 ' + code + '（复制动作独立于「标记已取件」）';
        notify();
      },
      toggleMobileTrace: function () {
        state.mobileTraceOpen = !state.mobileTraceOpen;
        notify();
      },
      setPreset: function (presetId) {
        state.presetId = presetId;
        var p = F.presets.find(function (x) { return x.id === presetId; });
        state.lastToast = '已切换校区预设记录：' + (p ? p.name : presetId) + '（当前演示仍保留吉大前卫南区样例路网）';
        notify();
      },
      edgeKey: edgeKey,
      scaleEdge: scaleEdge,
      modeLabel: modeLabel
    };
  }

  global.CampusProtoState = {
    createProtoStore: createProtoStore,
    parseClock: parseClock,
    formatClock: formatClock,
    edgeKey: edgeKey,
    scaleEdge: scaleEdge,
    modeLabel: modeLabel
  };
})(window);
