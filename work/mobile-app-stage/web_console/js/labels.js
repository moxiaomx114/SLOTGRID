export const runKinds = {
  weekly_whatif: "七日推演", sandbox_ingest: "课表导入", group_collab: "小组协作",
  shadow_evolution: "影子进化", benchmark: "基准测试",
};
export const runStates = {
  queued: "排队中", running: "运行中", awaiting_confirm: "待确认", awaiting_handoff: "待人工处理",
  cancelling: "正在停止", succeeded: "已完成", failed: "失败", stopped: "已停止", rejected: "已拒绝",
};

const labels = {
  ...runKinds, ...runStates,
  accept: "受理", plan: "规划", execute: "执行", audit: "审核", rework: "返工", deliver: "交付", close: "归档",
  ready: "就绪", accepted: "已受理", started: "已启动", confirmed: "已确认", desktop: "桌面端", run_engine: "运行引擎",
  cancel_requested: "已请求停止", recovery_failed: "恢复失败", handoff_resolved: "人工处理完毕",
  decision_conflict: "决策冲突", decision_accepted: "已接受决策", policy_promoted: "策略已发布", policy_rolled_back: "策略已回滚",
  round1_draft_created: "首轮草案已生成", round1_audited: "首轮审核完毕", review_rework: "复核并调整",
  round2_audited: "次轮审核完毕", draft_delivered: "草案已交付", isolated_schedule_parse_started: "开始隔离解析课表",
  schedule_parse_audited: "课表审核完毕", import_draft_delivered: "导入草案已交付",
  anonymous_group_windows_started: "开始查找共同空档", anonymous_result_audited: "匿名结果审核完毕",
  shadow_policy_evaluation_started: "开始评估影子策略", shadow_gate_completed: "策略门槛检查完毕",
  benchmark_suite_started: "开始基准测试", benchmark_evidence_audited: "基准证据审核完毕", benchmark_evidence_delivered: "基准证据已交付",
  cycle: "周期任务", habit: "习惯", ddl: "限期任务", errand: "跑腿", fixed: "固定安排",
  added: "新增", moved: "已调整", removed: "已移除", unchanged: "未调整", no_feasible_window: "没有可用时段",
  pass: "通过", fail: "未通过", reject: "建议拒绝", promote: "建议发布", rolled_back: "已回滚",
  constraint_quality: "约束满足率", latency: "延迟", cost: "费用", security: "安全违规次数", holdout_integrity: "留出集完整性",
  constraintQuality: "约束满足率", latencyMs: "延迟（毫秒）", costUsd: "费用（美元）", securityViolations: "安全违规次数",
  sampleCount: "样本数", meanAbsoluteErrorMin: "平均绝对误差（分钟）", peakRiskRecall: "高峰风险召回率",
  sourceLevel: "数据来源", episodic_sample: "历史样本", frozen_holdout: "冻结留出集",
  available: "可用", unavailable: "不可用", docker: "Docker 容器", "windows-job-acl": "Windows 作业与访问控制",
  single_agent: "单智能体", multi_agent: "多智能体", script: "规则脚本", status: "状态", reason: "原因",
  external_llm_not_configured: "未配置外部模型", passRate: "通过率", meanElapsedMs: "平均耗时（毫秒）",
  toolCalls: "工具调用次数", estimatedCostUsd: "预计费用（美元）", auditErrorCount: "审核错误数",
  campus_v2: "校区", course_catalog: "课表", unified_event: "事件", scheduled_block: "日程块", policy_version: "策略版本",
  name: "名称", nodes: "节点", edges: "路段", title: "标题", category: "类型", durationMin: "时长（分钟）",
};

export function label(value) {
  return Object.hasOwn(labels, value) ? labels[value] : value;
}

export function metrics(values) {
  return Object.entries(values || {}).map(([key, value]) => `${label(key)}  ${label(value) ?? "暂无"}`).join("\n") || "暂无数据";
}
