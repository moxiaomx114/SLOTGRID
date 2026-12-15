/* Shared truthful JLU Qianwei South Campus fixtures for all 3 dual-end UI prototypes.
 * Classic script (window.CampusProtoFixtures) so prototypes work over both file:// and http://.
 */
(function (global) {
  'use strict';

  var NODES = [
    { id: '李四光实验楼', short: '李四光实验', zone: '北区实验', x: 108, y: 58 },
    { id: '李四光楼', short: '李四光楼', zone: '北区教学', x: 224, y: 66 },
    { id: '经信教学楼', short: '经信教学楼', zone: '西区教学', x: 112, y: 174 },
    { id: '经信文印店', short: '经信文印店', zone: '文印服务', x: 196, y: 254 },
    { id: '敬信教学楼', short: '敬信教学楼', zone: '中区教学', x: 274, y: 156 },
    { id: '第三教学楼', short: '第三教学楼', zone: '东区教学', x: 422, y: 66 },
    { id: '莘子园食堂', short: '莘子园食堂', zone: '餐饮节点', x: 356, y: 204 },
    { id: '湖畔餐厅', short: '湖畔餐厅', zone: '餐饮节点', x: 472, y: 214 },
    { id: '体育场', short: '体育场', zone: '运动场地', x: 260, y: 312 },
    { id: '南苑菜鸟驿站', short: '南苑驿站', zone: '快递驿站', x: 374, y: 310 },
    { id: '逸夫教学楼', short: '逸夫教学楼', zone: '南区教学', x: 540, y: 146 },
    { id: '鼎新图书馆', short: '鼎新图书馆', zone: '学习枢纽', x: 582, y: 62 }
  ];

  var EDGES = [
    ['经信教学楼', '敬信教学楼', 5],
    ['经信教学楼', '李四光楼', 8],
    ['经信教学楼', '经信文印店', 4],
    ['经信教学楼', '莘子园食堂', 7],
    ['敬信教学楼', '莘子园食堂', 6],
    ['敬信教学楼', '经信文印店', 5],
    ['莘子园食堂', '南苑菜鸟驿站', 6],
    ['莘子园食堂', '湖畔餐厅', 5],
    ['湖畔餐厅', '逸夫教学楼', 7],
    ['南苑菜鸟驿站', '逸夫教学楼', 9],
    ['经信文印店', '南苑菜鸟驿站', 7],
    ['逸夫教学楼', '李四光楼', 10],
    ['逸夫教学楼', '鼎新图书馆', 5],
    ['李四光楼', '李四光实验楼', 3],
    ['李四光实验楼', '经信教学楼', 8],
    ['第三教学楼', '敬信教学楼', 7],
    ['第三教学楼', '逸夫教学楼', 6],
    ['第三教学楼', '莘子园食堂', 9],
    ['体育场', '敬信教学楼', 6],
    ['体育场', '南苑菜鸟驿站', 5]
  ];

  var PRESETS = [
    {
      id: 'real_jlu_qianwei',
      name: '吉林大学前卫南区',
      summary: '12 节点 · 20 条边 · 校内路网建模估算',
      defaultStart: '经信教学楼',
      defaultGoal: '逸夫教学楼'
    },
    {
      id: 'real_thu',
      name: '清华大学主教学区',
      summary: '8 节点 · 12 条边 · 备选预设',
      defaultStart: '第六教学楼',
      defaultGoal: '第三教学楼'
    },
    {
      id: 'default_demo',
      name: '午间基础示例校区',
      summary: '6 节点 · 8 条边 · 教学基准预设',
      defaultStart: '一教',
      defaultGoal: '三教'
    }
  ];

  var BASE_TASKS = [
    {
      id: 'jlu-lunch',
      label: '莘子园用餐',
      place: '莘子园食堂',
      service: 20,
      baseQueue: 10,
      required: true,
      category: 'dining',
      note: '午间必办 · 办理 20 分 · 基线排队 10 分'
    },
    {
      id: 'jlu-parcel',
      label: '取菜鸟快递',
      place: '南苑菜鸟驿站',
      service: 5,
      baseQueue: 6,
      required: true,
      category: 'parcel',
      pickupCode: '3-2-1452',
      codeSource: '样例取件码 · 短信解析回放',
      note: '午间必办 · 办理 5 分 · 基线排队 6 分 · 样例取件码 3-2-1452'
    },
    {
      id: 'jlu-print',
      label: '打印实验报告',
      place: '经信文印店',
      service: 6,
      baseQueue: 4,
      required: false,
      category: 'print',
      note: '可选顺路 · 办理 6 分 · 排队 4 分'
    }
  ];

  var SCHEDULE_WINDOWS = [
    {
      id: 'win-mon-noon',
      day: '周一',
      span: '11:40–13:30',
      startClock: '11:40',
      classClock: '13:30',
      from: '敬信教学楼',
      to: '逸夫教学楼',
      grossMin: 110,
      walkCommute: 13,
      buffer: 10,
      netMin: 87,
      tier: 'green',
      tierLabel: '绿灯｜黄金顺路窗',
      advice: '可稳妥串办用餐与南苑取件，保留充裕进教室提前量',
      source: '典型周一课表（敬信→逸夫）'
    },
    {
      id: 'win-tue-tight',
      day: '周二',
      span: '09:40–10:00',
      startClock: '09:40',
      classClock: '10:00',
      from: '李四光实验楼',
      to: '逸夫教学楼',
      grossMin: 20,
      walkCommute: 14,
      buffer: 10,
      netMin: -4,
      tier: 'red',
      tierLabel: '红灯｜直达转场窗',
      advice: '按 10 分钟提前量计差 4 分钟，仅建议直接转场或改骑行',
      source: '实算净余保留负值，不截断遮蔽约束'
    },
    {
      id: 'win-wed-short',
      day: '周三',
      span: '15:10–15:30',
      startClock: '15:10',
      classClock: '15:30',
      from: '经信教学楼',
      to: '敬信教学楼',
      grossMin: 20,
      walkCommute: 5,
      buffer: 5,
      netMin: 10,
      tier: 'yellow',
      tierLabel: '黄灯｜单点速办窗',
      advice: '仅够顺路在经信文印店取单，不宜绕行南苑',
      source: '典型周三课间'
    },
    {
      id: 'win-thu-deep',
      day: '周四',
      span: '11:40–15:30',
      startClock: '11:40',
      classClock: '15:30',
      from: '李四光实验楼',
      to: '鼎新图书馆',
      grossMin: 230,
      walkCommute: 18,
      buffer: 10,
      netMin: 202,
      tier: 'blue',
      tierLabel: '蓝灯｜深度自习窗',
      advice: '适合放入 120 分钟大作业拆块（2×60 分）并就近午休',
      source: '典型周四长空窗'
    }
  ];

  var ROOM_SWITCH_ALERTS = [
    {
      id: 'sw-1',
      course: '人工智能引论C',
      slot: '周四 10:00（3-4节）',
      fromRoom: '李四光楼 206',
      toRoom: '李四光实验楼 403',
      deltaCommute: '+3 分钟步行',
      kind: '换楼栋',
      period: '第12→13周（2026-11-23 至 2026-11-30 · 历史预警回放）'
    },
    {
      id: 'sw-2',
      course: '程序设计基础(C语言)',
      slot: '周一 13:30（5-6节）',
      fromRoom: '逸夫教学楼 阶二',
      toRoom: '第三教学楼 305',
      deltaCommute: '改东区教学楼',
      kind: '换楼栋',
      period: '第12→13周（历史预警回放）'
    },
    {
      id: 'sw-3',
      course: '地球探测专业导论',
      slot: '周三 15:30（7-8节）',
      fromRoom: '李四光楼 139',
      toRoom: '线上授课（通勤 0 分）',
      deltaCommute: '不计物理跨楼',
      kind: '切线上',
      period: '第12→13周（历史预警回放）'
    },
    {
      id: 'sw-4',
      course: '大学体育(一)',
      slot: '周五 10:00（3-4节）',
      fromRoom: '体育场',
      toRoom: '体育馆北侧副馆',
      deltaCommute: '校内微调',
      kind: '换场地',
      period: '第12→13周（历史预警回放）'
    }
  ];

  var LONG_TASKS = [
    {
      id: 'lt-1',
      title: '人工智能引论实验报告',
      totalMin: 120,
      chunkMin: 60,
      placedIn: ['周四 13:30–14:30（蓝灯深学窗 · 鼎新图书馆）', '周一 12:25–13:15（绿灯余量可提前准备提纲）']
    }
  ];

  var NOTICES = [
    {
      id: 'nt-1',
      title: '菜鸟驿站快递待取',
      place: '南苑菜鸟驿站',
      code: '3-2-1452',
      raw: '【菜鸟驿站】您的包裹已到达南苑菜鸟驿站，凭取件码 3-2-1452 领取（样例短信）。',
      status: '已对齐站点'
    }
  ];

  global.CampusProtoFixtures = {
    campusTitle: '吉林大学前卫南区',
    provenanceNote: '地名对应吉林大学前卫南区；路段耗时与排队演练为校内建模估算与演示回放，非现场实测 GPS 或实时客流。',
    nodes: NODES,
    edges: EDGES,
    presets: PRESETS,
    baseTasks: BASE_TASKS,
    scheduleWindows: SCHEDULE_WINDOWS,
    roomSwitchAlerts: ROOM_SWITCH_ALERTS,
    longTasks: LONG_TASKS,
    notices: NOTICES,
    manualScenario: {
      label: '手动起点演示（经信教学楼出发）',
      start: '经信教学楼',
      goal: '逸夫教学楼',
      startClock: '11:40',
      classClock: '13:30',
      buffer: 10,
      deadlineClock: '13:20',
      grossMin: 110,
      directWalkMin: 18,
      directNetMin: 82
    },
    desktopVsMobileNote: '50 分钟队列拥堵下切换骑行（从 11:40 经信出发实时计算）：桌面规划器四舍五入预计 13:11 到逸夫（距 13:20 最晚时间余 9 分钟），Android 端向上取整预计 13:13 到（余 7 分钟）；两者差异源自现有两端骑行取整规则。'
  };
})(window);
