/* 《时隙协议 SLOTGRID》前端原型模拟数据（吉大前卫南区真实语境 · 纯前端无后端） */
window.SLOTGRID_MOCK = (function () {
  const CAMPUS_NODES = [
    { id: 'dorm', name: '宿舍南苑', code: 'ND-01', x: 56, y: 174, open: '00:00–24:00', peakQueue: '0m', aliases: ['寝室', '南苑'] },
    { id: 'cainiao', name: '菜鸟驿站', code: 'PK-02', x: 148, y: 140, open: '09:00–20:30', peakQueue: '午间 8m', aliases: ['驿站', '快递'] },
    { id: 'canteen', name: '萃文食堂', code: 'FD-03', x: 136, y: 58, open: '06:30–21:00', peakQueue: '11:45 12m', aliases: ['食堂', '一食堂'] },
    { id: 'lisiguang', name: '李四光教学楼', code: 'ED-04', x: 244, y: 66, open: '07:00–22:30', peakQueue: '换课 3m', aliases: ['李四光', '李四光楼', '四光楼'] },
    { id: 'yifu', name: '逸夫教学楼', code: 'ED-05', x: 256, y: 158, open: '07:00–22:00', peakQueue: '电梯 4m', aliases: ['逸夫', '逸夫楼'] },
    { id: 'lib', name: '中心图书馆', code: 'LB-06', x: 332, y: 108, open: '08:00–22:00', peakQueue: '闸机 2m', aliases: ['图书馆', '中图'] },
  ];

  const CAMPUS_EDGES = [
    { id: 'e1', from: 'dorm', to: 'cainiao', walkMin: 5, bikeMin: 2, attr: 'normal', label: '林荫主道' },
    { id: 'e2', from: 'cainiao', to: 'canteen', walkMin: 4, bikeMin: 2, attr: 'normal', label: '北侧通道' },
    { id: 'e3', from: 'cainiao', to: 'yifu', walkMin: 6, bikeMin: 3, attr: 'normal', label: '银杏干道' },
    { id: 'e4', from: 'canteen', to: 'lisiguang', walkMin: 6, bikeMin: 3, attr: 'normal', label: '广场连廊' },
    { id: 'e5', from: 'yifu', to: 'lisiguang', walkMin: 5, bikeMin: 3, attr: 'stairs', label: '台阶近道（仅步行）' },
    { id: 'e6', from: 'lisiguang', to: 'lib', walkMin: 4, bikeMin: 2, attr: 'normal', label: '东侧连桥' },
    { id: 'e7', from: 'yifu', to: 'lib', walkMin: 5, bikeMin: 2, attr: 'normal', label: '南侧绿道' },
    { id: 'e8', from: 'dorm', to: 'yifu', walkMin: 9, bikeMin: 4, attr: 'normal', label: '南环路' },
  ];

  const TODAY_COURSES = [
    { id: 'c1', name: '高等数学 AⅡ', room: '逸夫楼 208', nodeId: 'yifu', start: '08:00', end: '09:40', day: 1, override: null },
    { id: 'c2', name: '数据结构与算法', room: '李四光 304', nodeId: 'lisiguang', start: '14:00', end: '15:40', day: 1, override: null },
    { id: 'c3', name: '大学英语视听说', room: '中心图书馆 4F', nodeId: 'lib', start: '18:30', end: '20:05', day: 1, override: null },
  ];

  const WEEK_COURSES = [
    { day: 1, name: '高等数学', room: '逸夫 208', slot: '1-2节', start: '08:00', end: '09:40' },
    { day: 1, name: '数据结构', room: '李四光 304', slot: '5-6节', start: '14:00', end: '15:40' },
    { day: 1, name: '大学英语', room: '中图 4F', slot: '9-10节', start: '18:30', end: '20:05' },
    { day: 2, name: '离散数学', room: '李四光 109', slot: '3-4节', start: '10:00', end: '11:40' },
    { day: 2, name: '程序设计实验', room: '计算机楼 B2', slot: '7-8节', start: '16:00', end: '17:40' },
    { day: 3, name: '高等数学', room: '逸夫 208', slot: '1-2节', start: '08:00', end: '09:40' },
    { day: 3, name: '大学物理', room: '三教 402', slot: '5-6节', start: '14:00', end: '15:40' },
    { day: 4, name: '数据结构', room: '李四光 304', slot: '3-4节', start: '10:00', end: '11:40' },
    { day: 4, name: '形势与政策', room: '逸夫阶梯', slot: '7-8节', start: '16:00', end: '17:40' },
    { day: 5, name: '线性代数', room: '李四光 211', slot: '1-2节', start: '08:00', end: '09:40' },
  ];

  const TODAY_GAPS = [
    { id: 'g1', label: '上午长空窗', start: '09:40', end: '12:00', mins: 140, placed: [] },
    { id: 'g2', label: '本段动线窗', start: '13:15', end: '14:00', mins: 45, placed: [] },
    { id: 'g3', label: '下午黄金窗', start: '15:40', end: '18:10', mins: 150, placed: [] },
  ];

  const EVENT_BLOCKS = [
    { id: 'ev1', title: '高数期中真题卷', type: 'ddl', typeLabel: '硬DDL', duration: 60, units: 3, priority: 'HIGH', ddl: '今晚 23:00', nodeId: 'lib', placedGapId: null },
    { id: 'ev2', title: '菜鸟驿站取包裹', type: 'errand', typeLabel: '顺路碎片', duration: 20, units: 1, priority: 'MID', pickupCode: '4-2-1988', nodeId: 'cainiao', placedGapId: null },
    { id: 'ev3', title: '数据结构周练习', type: 'cycle', typeLabel: '周期任务', duration: 45, units: 2, priority: 'MID', ddl: '本周日', nodeId: 'lib', placedGapId: null },
    { id: 'ev4', title: '导师课题组碰头', type: 'fixed', typeLabel: '固定预约', duration: 30, units: 2, priority: 'HIGH', ddl: '16:30 固定', nodeId: 'lisiguang', placedGapId: null },
    { id: 'ev5', title: '英语听力精听打卡', type: 'habit', typeLabel: '习惯打卡', duration: 30, units: 1, priority: 'LOW', ddl: '每日 1 次', nodeId: 'dorm', placedGapId: null },
  ];

  const ACTIVE_TRIP = {
    id: 'TRIP-07',
    departFrom: 'dorm',
    destination: 'lisiguang',
    nextClassName: '数据结构与算法',
    nextClassRoom: '李四光 304',
    nextClassTime: '14:00',
    totalBudgetMin: 45,
    baseMarginMin: 18,
    stops: [
      {
        id: 'st1',
        index: '01',
        nodeId: 'cainiao',
        name: '菜鸟驿站（南区）',
        action: '取中通包裹 · 货架 4 排',
        pickupCode: '4-2-1988',
        etaWalkMin: 5,
        etaBikeMin: 2,
        estHandleMin: 6,
        queueDeltaMin: 0,
        driftMin: 0,
        status: 'traveling', // traveling | handling | cleared | skipped
      },
      {
        id: 'st2',
        index: '02',
        nodeId: 'canteen',
        name: '萃文食堂一楼',
        action: '打包热美式 + 简餐',
        pickupCode: null,
        etaWalkMin: 4,
        etaBikeMin: 2,
        estHandleMin: 7,
        queueDeltaMin: 0,
        driftMin: 0,
        status: 'pending',
      },
    ],
  };

  const MEMORY_FACTS_L3 = [
    { id: 'm1', scope: 'PLANNER', text: '午休时段 12:00–13:15 默认保留，不安排重脑力任务', updated: '12-05' },
    { id: 'm2', scope: 'MAPPER', text: '菜鸟驿站 12:10–13:00 午高峰实测排队均值 +6 分钟', updated: '12-06' },
    { id: 'm3', scope: 'PLANNER', text: '雨雪天自动降低步行速度系数至 0.78× 并提醒带伞', updated: '12-04' },
    { id: 'm4', scope: 'ORCHESTRATOR', text: '单日连续高强度任务不超过 2 块，优先均衡档（65%）', updated: '12-06' },
  ];

  const EVOLUTION_PROPOSALS = [
    {
      id: 'p1',
      title: '步行速度校准建议',
      source: '近 7 次有效采样（已剔除 2 次异常离群值）',
      diff: '宿舍南苑 → 菜鸟驿站：步行耗时 5.0m → 4.2m',
      status: 'pending',
    },
    {
      id: 'p2',
      title: '菜鸟驿站课前高峰修正',
      source: '近 5 次 13:15–13:45 打卡记录',
      diff: '办理耗时基线：6m → 8m（避免误算课间余量）',
      status: 'pending',
    },
  ];

  const MOBILITY_MODES = [
    { id: 'walk', name: '步行', speedKmh: 4.8, ratio: 1.0, overheadMin: 0 },
    { id: 'bike', name: '校园骑行', speedKmh: 13.5, ratio: 0.44, overheadMin: 2 },
    { id: 'ebike', name: '电动车', speedKmh: 19.0, ratio: 0.34, overheadMin: 3 },
    { id: 'snow', name: '雨雪慢行', speedKmh: 3.6, ratio: 1.28, overheadMin: 2 },
  ];

  const nodeTypes = ['dorm', 'depot', 'canteen', 'teaching', 'teaching', 'library'];
  const sizes = [[21,14,24],[20,12,12],[25,18,16],[27,15,32],[19,16,24],[23,18,29]];
  function building(id, name, code, kind, x, y, dims) {
    const [w,d,h] = dims;
    return {id,name,code,kind,x,y,w,d,h,open:'全天可达',peakQueue:'暂无记录',aliases:[]};
  }
  function road(id, from, to, walkMin, attr='normal') {
    return {id,from,to,walkMin,bikeMin:Math.max(1,Math.round(walkMin*.44)),attr,label:attr==='stairs'?'台阶近道':'校园道路'};
  }
  const CAMPUS_PRESETS = {
    jlu_south: {
      id:'jlu_south',school:'吉林大学',name:'前卫南区',short:'JLU-SOUTH',origin:'dorm',
      nodes:CAMPUS_NODES.map((n,i)=>({...building(n.id,n.name,n.code,nodeTypes[i],n.x,n.y,sizes[i]),...n})),
      edges:CAMPUS_EDGES,
    },
    thu_main: {
      id:'thu_main',school:'清华大学',name:'主校区',short:'THU-MAIN',origin:'zijing',
      nodes:[
        building('zijing','紫荆宿舍','ND-01','dorm',68,98,sizes[0]),
        building('sixth','六教','ED-02','teaching',263,156,sizes[3]),
        building('taoli','桃李园','FD-03','canteen',183,68,sizes[2]),
        building('tmall','天猫校园','PK-04','depot',116,179,sizes[1]),
        building('thu-lib','图书馆','LB-05','library',317,83,sizes[5]),
      ],
      edges:[road('t1','zijing','tmall',5),road('t2','zijing','taoli',6),road('t3','tmall','sixth',8),
        road('t4','taoli','sixth',5,'stairs'),road('t5','taoli','thu-lib',6),road('t6','thu-lib','sixth',4)]
    },
    custom_blank: {
      id:'custom_blank',school:'自定义学校',name:'新校区',short:'MY-CAMPUS',origin:'home',
      nodes:[building('home','宿舍起点','BL-01','dorm',91,157,sizes[0]),
        building('main','主教学楼','BL-02','teaching',258,95,sizes[3])],
      edges:[road('b1','home','main',8)]
    }
  };

  return {
    CAMPUS_PRESETS,
    CAMPUS_NODES,
    CAMPUS_EDGES,
    TODAY_COURSES,
    WEEK_COURSES,
    TODAY_GAPS,
    EVENT_BLOCKS,
    ACTIVE_TRIP,
    MEMORY_FACTS_L3,
    EVOLUTION_PROPOSALS,
    MOBILITY_MODES,
  };
})();
