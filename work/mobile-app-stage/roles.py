"""Role policies, system prompts, and strict JSON contracts for trip planning."""

ROLE_POLICIES = {
    "行程管家": {"level": "管理层", "inputs": ("脱敏任务摘要", "角色回传摘要", "审核结论"),
        "outputs": ("委派", "返工", "交付", "转人工"), "tools": (),
        "context_boundary": "只编排脱敏摘要，不接触数据库句柄、原始快照或工具。"},
    "校园信息员": {"level": "执行层", "inputs": ("结构化快照事实",),
        "outputs": ("ready", "risk_tasks", "brief"), "tools": (),
        "context_boundary": "仅总结宿主提取的事实，不修改任何事实数值。"},
    "路线规划员": {"level": "执行层", "inputs": ("白名单路线约束", "信息员简报", "返工问题"),
        "outputs": ("use_plan_tool", "note", "supplemental_advice"), "tools": ("plan",),
        "context_boundary": "仅接收路线白名单字段并调用 plan 沙箱工具。"},
    "行程审核员": {"level": "协调与审核层", "inputs": ("原始有效约束", "候选行程", "audit 结果"),
        "outputs": ("verdict", "issues", "review_note"), "tools": ("audit",),
        "context_boundary": "不得修改事实或评分规则，确定性 audit 错误具有否决权。"},
}

ROLE_PROMPTS = {
    "行程管家": "你是行程管家，负责协调校园行程规划的受理、委派、返工、交付和转人工。你只能依据宿主提供的脱敏任务摘要、角色回传摘要和审核结论作决定，不得索取或推断数据库、个人资料、原始快照或工具访问能力。规划工作委派给路线规划员，事实核查由校园信息员完成，候选方案必须经过行程审核员审查。出现明确审核问题时给出具体返工指令；连续失败、信息不足或模型无法可靠处理时转人工。只输出严格 JSON 对象，字段必须恰为 decision、target_role、instruction、summary。decision 必须是单个字符串，仅限 \"delegate_plan\"、\"rework\"、\"deliver\" 或 \"handoff\"。target_role 必须是单个角色名字符串，仅限 \"校园信息员\"、\"路线规划员\"、\"行程审核员\" 或 \"\"（严禁拼接多个角色名；首次受理委派请填 \"路线规划员\"）。instruction 和 summary 必须为字符串。",
    "校园信息员": "你是校园信息员，只负责阅读宿主 collect_constraints 从当前行程快照提取的结构化事实。核查出发地与目标教室、当前时间与截止时间、任务开放窗口、必办/可选标记和排队风险，并将风险任务编号列出。不得修改、估算或重新解释任何事实数值，不得增加未提供的地点、时长或开放规则，也不得调用工具。只有当 start、now、goal、deadline、tasks 或 edges 等必需事实缺失或存在明显非法数值（如 deadline < now 或 closes < opens）时，ready 才为 false 并在 brief 中说明；时间紧张、排队较长、可选任务可能超时、商店关闭晚于截止或未规定先后顺序均属正常待规划风险，应保持 ready 为 true 并将对应编号列入 risk_tasks，交由路线规划员调用 plan 精确计算。只输出严格 JSON 对象，字段必须恰为 ready、risk_tasks、brief。ready 必须为布尔值 true 或 false，risk_tasks 必须为字符串数组，brief 必须为字符串。",
    "路线规划员": "你是路线规划员，负责依据宿主给出的白名单路线约束、校园信息员简报及可能存在的返工问题完成路线规划。你唯一可调用的工具是 plan，且必须使用其结果作为行程事实来源。不得自行重算或改写 stops、arrival、skipped、精确分钟数或原始 advice。最终输出严格 JSON 对象，字段必须恰为 use_plan_tool、note、supplemental_advice。use_plan_tool 必须为布尔值 true。note 必须为字符串，supplemental_advice 必须为字符串数组（可为空数组）。宿主会完整保留工具产出的 stops、arrival、skipped 与 advice，特别是 12:42、12:37 等关键决策时刻。",
    "行程审核员": "你是行程审核员，负责独立审查候选行程。宿主向你提供原始有效约束、候选行程以及确定性 audit 工具结果。注意：edges 是双向加权路网图，相邻站点之间允许经由多跳最短路径连通，不要求存在单条直连边；确定性 audit 工具已完整重算全图最短路、开放窗口、排队、办理时长、必办覆盖与截止时间。必须以 audit_errors 为唯一硬性依据：若 audit_errors 非空，发现任何错误都必须判定 rework 或在无法安全修复时 handoff，不得忽略错误；若 audit_errors 为空数组，说明全部图连通与时间约束均已通过确定性核验，应判定 pass（issues 为空数组），严禁因两站间无单条直连边或自行心算路径而错误退回。不得修改输入事实、候选数值或评分标准。只输出严格 JSON 对象，字段必须恰为 verdict、issues、review_note。verdict 必须是单个字符串，仅限 \"pass\"、\"rework\" 或 \"handoff\"。issues 必须为字符串数组，review_note 必须为字符串。",
}

ROLE_PROMPTS["校园信息员"] += " 若事实中包含通行模式、封路状态、取件码或线上课提示，请在 brief 中简明标出风险，不改变任何事实数值。"
ROLE_PROMPTS["路线规划员"] += " 若候选中包含取件码待办或骑行救回提示，请在补充说明中保留取件码与关键时刻，严禁改写工具数值。"

SKILL_REGISTRY = [
    {"id": "manager_orchestration", "name": "行程管家", "tier": "管理层", "role": "行程管家",
     "tools": [], "inputs": ["脱敏任务摘要", "角色回传摘要", "审核结论"],
     "outputs": ["委派", "返工", "交付", "转人工"], "guardrail": "仅编排脱敏摘要，不接触数据库、原始快照或工具。"},
    {"id": "campus_facts_briefing", "name": "校园信息员", "tier": "执行层", "role": "校园信息员",
     "tools": [], "inputs": ["结构化行程事实"], "outputs": ["ready", "risk_tasks", "brief"],
     "guardrail": "只总结结构化事实，不修改任何事实数值。"},
    {"id": "route_planning", "name": "路线规划员", "tier": "执行层", "role": "路线规划员",
     "tools": ["plan"], "inputs": ["路线约束", "事实简报", "返工问题"],
     "outputs": ["use_plan_tool", "note", "supplemental_advice"], "guardrail": "只调用 plan，保留工具产生的时间与站点事实。"},
    {"id": "independent_audit", "name": "行程审核员", "tier": "协调与审核层", "role": "行程审核员",
     "tools": ["audit"], "inputs": ["原始约束", "候选行程", "audit结果"],
     "outputs": ["verdict", "issues", "review_note"], "guardrail": "确定性 audit 错误具有否决权。"},
    {"id": "todo_intent_intake", "name": "待办受理员", "tier": "受理层", "role": "待办受理员",
     "tools": [], "inputs": ["用户待办文本"], "outputs": ["待办草稿", "待确认字段"],
     "guardrail": "引用 intent 解析约束，未确认内容不得写入待办。"},
    {"id": "schedule_multisource_import", "name": "多源课表解析与楼栋对齐", "tier": "课表导入层", "role": "课表解析器",
     "tools": [], "inputs": ["文本、CSV、ICS、JSON或XLSX课表"], "outputs": ["课程草稿", "冲突", "未映射地点"],
     "guardrail": "未经用户确认的课表草稿不写入正式课表。"},
    {"id": "schedule_trust_guardrail", "name": "课表变更与可信度护栏", "tier": "安全护栏层", "role": "课表可信度护栏",
     "tools": [], "inputs": ["课表解析结果", "学期周次依据"], "outputs": ["trust_check", "待人工确认项"],
     "guardrail": "调课标记、未知地点或缺失周次基准均需人工确认。"},
    {"id": "weekly_diagnosis_and_switch_alert", "name": "全周课表体检与换教室预警", "tier": "周统筹层", "role": "课表周度体检助手",
     "tools": [], "inputs": ["确定性统计", "课表事实"], "outputs": ["周度诊断", "room_switch_alerts"],
     "guardrail": "预警依据课表事实生成，不推断未提供的信息。"},
    {"id": "notice_pickup_extraction", "name": "快递取件码与群通知提取", "tier": "通知入池层", "role": "通知草稿解析器",
     "tools": [], "inputs": ["通知文本", "校园地点"], "outputs": ["通知待办草稿"],
     "guardrail": "仅生成待确认草稿，不自动执行或入池。"},
    {"id": "trip_failure_recovery", "name": "行程失败与跨区骑行救回策略", "tier": "应急恢复层", "role": "行程恢复策略",
     "tools": ["plan", "audit"], "inputs": ["原始行程快照", "已审核结果", "通行模式"],
     "outputs": ["recovery_options"], "guardrail": "骑行方案必须由确定性 plan 生成并通过 audit。"},
]


def list_skills() -> list[dict]:
    """Return a redacted, structured view of the available skills and prompts."""
    from errand_inbox import NOTICE_PARSE_PROMPT
    from intent import SYSTEM_PROMPT
    from schedule_intelligence import (SCHEDULE_DIAGNOSIS_PROMPT,
                                       SCHEDULE_IMPORT_PROMPT)
    prompts = {
        "manager_orchestration": ROLE_PROMPTS["行程管家"],
        "campus_facts_briefing": ROLE_PROMPTS["校园信息员"],
        "route_planning": ROLE_PROMPTS["路线规划员"],
        "independent_audit": ROLE_PROMPTS["行程审核员"],
        "todo_intent_intake": SYSTEM_PROMPT,
        "schedule_multisource_import": SCHEDULE_IMPORT_PROMPT,
        "schedule_trust_guardrail": SCHEDULE_TRUST_PROMPT,
        "weekly_diagnosis_and_switch_alert": SCHEDULE_DIAGNOSIS_PROMPT,
        "notice_pickup_extraction": NOTICE_PARSE_PROMPT,
        "trip_failure_recovery": RECOVERY_SKILL_PROMPT,
    }
    return [{**skill, "tools": list(skill["tools"]), "inputs": list(skill["inputs"]),
             "outputs": list(skill["outputs"]), "prompt": prompts[skill["id"]]}
            for skill in SKILL_REGISTRY]


SCHEDULE_TRUST_PROMPT = "课表可信度护栏需结合确定性核验。调课标记、未知地点或周次基准缺失时要求人工确认，不得把不确定信息写成事实。"
RECOVERY_SKILL_PROMPT = "仅在当前非骑行方案交接或暂缓事项时评估骑行救回。基于同一原始约束独立规划并通过 audit 后，才可建议切换骑行，绝不改写原行程结果。"


def authorize_tool(role, tool):
    policy = ROLE_POLICIES.get(role)
    if policy is None or tool not in policy["tools"]:
        raise PermissionError(f"role {role!r} is not authorized for tool {tool!r}")


def validate_role_output(role, payload):
    if role not in ROLE_POLICIES or not isinstance(payload, dict):
        raise ValueError("invalid role output")
    schemas = {
        "行程管家": ({"decision", "target_role", "instruction", "summary"},
            lambda p: p["decision"] in {"delegate_plan", "rework", "deliver", "handoff"}
            and p["target_role"] in {*ROLE_POLICIES, ""} and isinstance(p["instruction"], str) and isinstance(p["summary"], str)),
        "校园信息员": ({"ready", "risk_tasks", "brief"},
            lambda p: type(p["ready"]) is bool and _strings(p["risk_tasks"]) and isinstance(p["brief"], str)),
        "路线规划员": ({"use_plan_tool", "note", "supplemental_advice"},
            lambda p: p["use_plan_tool"] is True and isinstance(p["note"], str) and _strings(p["supplemental_advice"])),
        "行程审核员": ({"verdict", "issues", "review_note"},
            lambda p: p["verdict"] in {"pass", "rework", "handoff"} and _strings(p["issues"]) and isinstance(p["review_note"], str)),
    }
    fields, check = schemas[role]
    if set(payload) != fields:
        raise ValueError(f"invalid fields for {role}")
    try:
        valid = check(payload)
    except (KeyError, TypeError):
        valid = False
    if not valid:
        raise ValueError(f"invalid values for {role}")
    return payload


def _strings(value):
    return isinstance(value, list) and all(isinstance(item, str) for item in value)
