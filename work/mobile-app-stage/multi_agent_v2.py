"""Desktop multi-agent task pipeline with a memory-free deterministic auditor."""

from __future__ import annotations

from datetime import date, timedelta
import json
import math
import re
import time
from uuid import NAMESPACE_URL, uuid4, uuid5

from course_term import course_term_info
from llm_gateway import LLMGateway, LLMGatewayError
from sync_v2_protocol import V2Error, canonical_json, now_iso, write_run_entity


_INTENTS = {"create_tasks", "upsert_habit_rule", "plan_today", "negotiate_today", "skip_today", "delete_or_pause", "clarify"}
_PRESSURES = {"relaxed", "balanced", "sprint"}
_WEEKDAYS = {
    "monday": 1, "tuesday": 2, "wednesday": 3, "thursday": 4,
    "friday": 5, "saturday": 6, "sunday": 7,
    "周一": 1, "星期一": 1, "周二": 2, "星期二": 2, "周三": 3, "星期三": 3,
    "周四": 4, "星期四": 4, "周五": 5, "星期五": 5, "周六": 6, "星期六": 6,
    "周日": 7, "周天": 7, "星期日": 7, "星期天": 7,
}
_CREDENTIAL = re.compile(
    r"(?:取件码|取货码|取餐码|提货码|预约码|短信验证码|动态验证码|验证码|柜门密码|取件|取货|取餐|提货|"
    r"pickup(?:\s*code)?|verification\s*code|booking\s*code|access\s*code)"
    r"\s*(?:(?:是|为|is)\s*)?[:：=号#-]?\s*[A-Z0-9][A-Z0-9-]{2,23}",
    re.IGNORECASE,
)
_DURATION = re.compile(r"(\d{1,3})\s*(?:分钟|分|min(?:utes?)?)", re.IGNORECASE)


def redact_credentials(text):
    secrets = []

    def replace(match):
        secrets.append(match.group(0))
        return "[已脱敏凭证]"

    return _CREDENTIAL.sub(replace, text), secrets


def dispatch_agent(store, run_engine, body, owner_device_id, gateway=None, *, llm_call=None,
                   defer=False, on_stage_event=None):
    if not isinstance(body, dict):
        raise V2Error("invalid_agent_request", "请求体必须是对象")
    text = body.get("text")
    if not isinstance(text, str) or not text.strip() or len(text) > 2000:
        raise V2Error("invalid_agent_request", "text 必须为 1 至 2000 个字符")
    selected_date = body.get("date", date.today().isoformat())
    try:
        if not isinstance(selected_date, str) or date.fromisoformat(selected_date).isoformat() != selected_date:
            raise ValueError
    except ValueError:
        raise V2Error("invalid_agent_request", "date 必须使用 YYYY-MM-DD") from None
    pressure = body.get("pressure", "balanced")
    horizon = body.get("horizon_days", 7)
    end_date = body.get("end_date")
    cover_course_term = body.get("cover_course_term", False)
    now_min = body.get("now_min", body.get("nowMin"))
    campus_id = body.get("campus_id", body.get("campusId"))
    mode = body.get("mode", "auto")
    if pressure not in _PRESSURES or type(horizon) is not int or not 1 <= horizon <= 365:
        raise V2Error("invalid_agent_request", "pressure 或 horizon_days 无效")
    if campus_id is not None and (not isinstance(campus_id, str) or len(campus_id) > 128):
        raise V2Error("invalid_agent_request", "campus_id 无效")
    if type(cover_course_term) is not bool:
        raise V2Error("invalid_agent_request", "cover_course_term 必须为布尔值")
    if now_min is not None and (type(now_min) is not int or not 0 <= now_min <= 1439):
        raise V2Error("invalid_agent_request", "now_min 必须为 0 至 1439 的整数")
    if end_date is not None and not _date_or_none(end_date):
        raise V2Error("invalid_agent_request", "end_date 必须使用 YYYY-MM-DD")
    if cover_course_term and end_date is not None:
        raise V2Error("invalid_agent_request", "end_date 与 cover_course_term 只能选择一项")
    if not campus_id or campus_id == "default":
        with store._lock:
            campus_row = store._db.execute(
                "SELECT entity_id FROM v2_entities WHERE entity_type='campus_v2' AND deleted=0 ORDER BY entity_id LIMIT 1"
            ).fetchone()
        campus_id = campus_row["entity_id"] if campus_row else None
    if end_date is not None:
        horizon = (date.fromisoformat(end_date) - date.fromisoformat(selected_date)).days + 1
        if not 1 <= horizon <= 365:
            raise V2Error("invalid_agent_request", "end_date 与 date 的跨度必须为 1 至 365 天")
    elif cover_course_term:
        term_info = _campus_course_term(store, campus_id, selected_date)
        horizon = term_info["suggestedTermDays"]
        end_date = (date.fromisoformat(selected_date) + timedelta(days=horizon - 1)).isoformat()
    if not isinstance(mode, str) or len(mode) > 64:
        raise V2Error("invalid_agent_request", "mode 无效")

    safe_text, secrets = redact_credentials(text.strip())
    if re.search(r"整个学期|整个课表|覆盖学期", safe_text):
        term_info = _campus_course_term(store, campus_id, selected_date)
        horizon = min(365, max(horizon, term_info["suggestedTermDays"]))
        end_date = (date.fromisoformat(selected_date) + timedelta(days=horizon - 1)).isoformat()
    request_data = {"text": safe_text, "date": selected_date, "pressure": pressure,
                    "horizon_days": horizon, "end_date": end_date,
                    "campus_id": campus_id, "mode": mode, "now_min": now_min}
    key = body.get("idempotency_key") or uuid4().hex
    run, events, created = run_engine.create(
        owner_device_id=owner_device_id, campus_id=campus_id, kind="agent_dispatch",
        idempotency_key=key, input_data=request_data, enqueue=False,
    )
    if not created:
        return {"run": run, "result": run.get("result"), "events": events, "created": False}
    if defer:
        with store._write():
            current = store._db.execute("SELECT status FROM v2_runs WHERE id=?", (run["id"],)).fetchone()
            if current and current["status"] == "queued":
                run_engine._set_state_locked(run["id"], "running", phase="agent_dispatch_started", step="plan")
        running = run_engine.get(run["id"])
        return {"run": running, "result": running.get("result"),
                "events": run_engine.events(run["id"], after_seq=0, limit=200), "created": True}
    snapshot = run_engine._load_json_field(run["id"], "snapshot_json") or {}
    gateway = gateway or LLMGateway()
    stage_events, fail_active_stage = _tracked_stage_sink(
        on_stage_event or _run_event_sink(store, run_engine, run["id"]),
    )
    try:
        result = _run_pipeline(store, run_engine, run, request_data, snapshot, gateway,
                               safe_text=safe_text, private_secrets=secrets, llm_call=llm_call,
                               on_stage_event=stage_events)
    except Exception as error:
        fail_active_stage(error)
        _PENDING_PRIVATE.pop(run["id"], None)
        with store._write():
            current = store._db.execute("SELECT status FROM v2_runs WHERE id=?", (run["id"],)).fetchone()
            if current and current["status"] == "running":
                run_engine._set_state_locked(run["id"], "failed", phase="agent_dispatch_failed",
                                             error={"code": "agent_dispatch_failed",
                                                    "diagnostic": _safe_diagnostic(error)}, step="close")
        raise V2Error("agent_dispatch_failed", _safe_diagnostic(error), status=500) from None
    return {"run": run_engine.get(run["id"]), "result": result,
            "events": run_engine.events(run["id"], after_seq=0, limit=200), "created": True}


def dispatch_existing_run(run_id, run_engine, gateway=None, *, on_stage_event=None):
    """Resume a queued agent run after desktop process recovery."""
    run = run_engine.get(run_id)
    data = run_engine.get_private_input(run_id)
    safe_text, private_secrets = redact_credentials(data.get("text", ""))
    data["text"] = safe_text
    snapshot = run_engine._load_json_field(run_id, "snapshot_json") or {}
    stage_events, fail_active_stage = _tracked_stage_sink(
        on_stage_event or _run_event_sink(run_engine.store, run_engine, run_id),
    )
    try:
        result = _run_pipeline(run_engine.store, run_engine, run, data, snapshot, gateway or LLMGateway(),
                               safe_text=safe_text, private_secrets=private_secrets, llm_call=None,
                               on_stage_event=stage_events)
    except Exception as error:
        fail_active_stage(error)
        _PENDING_PRIVATE.pop(run_id, None)
        raise
    return result, result["status"]


def _run_pipeline(store, run_engine, run, data, snapshot, gateway, *, safe_text, private_secrets,
                  llm_call, on_stage_event=None):
    run_id = run["id"]
    pipeline_started = time.perf_counter()
    _PENDING_PRIVATE[run_id] = {"credentials": list(private_secrets)}
    if run["status"] == "queued":
        with store._write():
            run_engine._set_state_locked(run_id, "running", phase="agent_dispatch_started", step="plan")

    stages = []
    existing_rules = [item for item in snapshot.get("habit_rule", {}).values()
                      if isinstance(item, dict) and item.get("status", "active") == "active"]
    campus_id = run["campusId"]
    campus = snapshot.get("campus_v2", {}).get(campus_id, {}) if campus_id else {}
    campus_candidates = _select_campus_candidates(campus, safe_text, limit=8)
    data["campus_candidates"] = campus_candidates
    call_model = llm_call or gateway.call_json
    configured = True if llm_call is not None else gateway.status().get("configured", False)
    fallback_reason = "" if configured else "未配置 LLM，使用本地确定性处理"
    route = None
    structured = None
    planner_engine = "llm"
    active_stage = None
    try:
        if not configured:
            raise LLMGatewayError(fallback_reason)
        started = time.perf_counter()
        active_stage = ("Orchestrator", "llm", started)
        _stage_started(on_stage_event, "Orchestrator", "llm")
        route_response, route_metadata = call_model(
            "你是总控意图路由 Agent。仅根据本次请求返回严格 JSON，intent 只能是 create_tasks、upsert_habit_rule、plan_today、negotiate_today、skip_today、delete_or_pause、clarify。契约为 intent、confidence、clarify_question、summary。删除/清空/暂停/取消待办用 delete_or_pause，返回 action(delete/pause)、scope(today_auto/events/habits/events_and_habits/named)、target_title(具名时)、unfinished_only。模糊删除、未区分早晚的9点以后、未知线下地点请 clarify，附 clarify_kind(delete/time/location) 和 clarify_options 数组(2-3个label、prompt完整新指令)。不要引用或请求记忆。",
            {"text": safe_text, "date": data["date"], "mode": data["mode"], "campus_candidates": campus_candidates}, max_tokens=512,
        )
        route = _validate_route(route_response)
        _stage(stages, "Orchestrator", "llm", "ok", started,
               route["summary"], [], model=route_metadata.get("model"),
               input_summary="已脱敏的本次请求文本、日期与操作模式",
               on_stage_event=on_stage_event)
        active_stage = None

        if route["intent"] in {"clarify", "delete_or_pause"}:
            return _decision_preview(store, run_engine, run_id, route, stages, snapshot, data, safe_text,
                                     campus, pipeline_started, fallback_reason, on_stage_event)
        started = time.perf_counter()
        active_stage = ("Structurer", "llm", started)
        _stage_started(on_stage_event, "Structurer", "llm")
        structured_response, structure_metadata = call_model(
            "你是任务与长期习惯结构化 Agent。输出严格 JSON，包含 tasks 和 habit_rules 数组。task 字段含 id、title、category、durationMin、priority、nodeId、deadline。"
            "把自然语言语义编译成可选硬约束 earliestStartMin(0-1439)、latestEndMin(1-1440)、blockedWeekdays(ISO 1-7数组)、avoidWindows([{date,startMin,endMin}])、afterEventRef(前置task.id)、splittable(bool)、minChunkMin(默认25)。拆分先听用户明确要求，否则fixed/errand/habit或不足45分钟不可拆，其余凭常识判断，拿不准为false。全局限制赋给每个相关任务。habit_rule 字段含 title、durationMin、frequency(daily/weekly)、weekdays(ISO 1-7)、timePreference(morning/afternoon/evening/any)、fixedTime、exceptions、endDate(可选 YYYY-MM-DD)、durationDays(可选 1-365)、notes(可选且最多 500 字)。请从用户文本提取截止日期、持续天数和排程偏好/兜底条件，保留例如下午满课改到 21:00 后的具体约束。修改已有习惯时返回该规则 id，并延续未修改的 endDate 与 notes。仅依据本次用户文本与明确提供的习惯规则，凭证已脱敏。"
            "nodeId 必须取自 campus_candidates 中的 id 或为 null，严禁编造未知 nodeId。用户提到未知线下地点时保留 placeName 并设置 offlineRequired=true。",
            {"text": safe_text, "intent": route["intent"], "date": data["date"],
             "horizon_days": data["horizon_days"], "existing_habit_rules": [
                 {key: item.get(key) for key in ("id", "title", "durationMin", "frequency", "weekdays",
                                                 "timePreference", "fixedTime", "exceptions", "endDate", "notes")}
                 for item in existing_rules
             ], "campus_candidates": campus_candidates}, max_tokens=900,
        )
        structured = _normalize_structure(structured_response, run_id, data, existing_rules,
                                          request_text=safe_text, campus=campus)
        structured["habit_rules"] = _match_existing_habit_rules(structured["habit_rules"], existing_rules)
        _extend_horizon_from_rules(data, structured["habit_rules"])
        _stage(stages, "Structurer", "llm", "ok", started,
               f"结构化 {len(structured['tasks'])} 个任务和 {len(structured['habit_rules'])} 条习惯规则", [],
               model=structure_metadata.get("model"),
               input_summary="脱敏文本、路由意图、日期与预览范围",
               on_stage_event=on_stage_event)
        active_stage = None
    except (LLMGatewayError, ValueError, TypeError, KeyError, IndexError) as error:
        fallback_reason = fallback_reason or _safe_diagnostic(error)
        if active_stage is not None:
            agent, engine, started = active_stage
            _stage(stages, agent, engine, "failed", started, _safe_diagnostic(error),
                   ["LLM_STAGE_FAILED"], on_stage_event=on_stage_event)
            active_stage = None
        route = _local_route(safe_text, data["mode"])
        if route["intent"] in {"clarify", "delete_or_pause"}:
            _stage(stages, "Orchestrator", "local_fallback", "fallback", time.perf_counter(),
                   route["summary"], [], on_stage_event=on_stage_event)
            return _decision_preview(store, run_engine, run_id, route, stages, snapshot, data, safe_text,
                                     campus, pipeline_started, fallback_reason, on_stage_event)
        structured = _local_structure(safe_text, run_id, data, campus=campus)
        structured["habit_rules"] = _match_existing_habit_rules(structured["habit_rules"], existing_rules)
        _extend_horizon_from_rules(data, structured["habit_rules"])
        _ensure_fallback_stages(stages, route, structured, fallback_reason,
                                on_stage_event=on_stage_event)
        planner_engine = "local_fallback"

    if route["intent"] == "skip_today":
        _PENDING_PRIVATE.pop(run_id, None)
        skip = _resolve_skip(snapshot, run_id, data, safe_text)
        if skip is None:
            result = _result_template(run_id, route, stages, fallback_reason, pipeline_started)
            result.update({"status": "awaiting_confirm", "clarify_question": "要跳过哪条长期习惯？",
                           "summary": "请指定需要跳过的习惯", "skip_instance": None,
                           "events": [], "blocks": [], "habit_rules": [], "habit_instances": [],
                           "audit": {"passed": True, "errors": []},
                           "context_audit": _context_audit(campus, campus_candidates)})
        else:
            result = _result_template(run_id, route, stages, fallback_reason, pipeline_started)
            result.update({"status": "awaiting_confirm", "summary": "已准备跳过今天的习惯实例",
                           "skip_instance": skip, "events": [], "blocks": [], "habit_rules": [],
                           "habit_instances": [], "audit": {"passed": True, "errors": []},
                           "context_audit": _context_audit(campus, campus_candidates)})
        _finish_run(store, run_engine, run_id, result, "awaiting_confirm")
        return result

    courses = snapshot.get("course_catalog", {}).get(campus_id, {}).get("courses", []) if campus_id else []
    data["campus_nodes"] = {node["id"]: node for node in _campus_nodes(campus)}
    data["campus_edges"] = campus.get("edges", []) if isinstance(campus, dict) else []
    fixed_events = [event for event in snapshot.get("unified_event", {}).values()
                    if isinstance(event, dict) and not event.get("completed")]
    new_events = [_event_from_task(item, campus_id, run_id) for item in structured["tasks"]]
    events = _unique_events(fixed_events + new_events)
    rules = structured["habit_rules"]
    planning_rules_by_id = {item["id"]: item for item in existing_rules}
    planning_rules_by_id.update({item["id"]: item for item in rules})
    planning_rules = list(planning_rules_by_id.values())
    instances = _habit_instances(planning_rules, data, run_id,
                                 snapshot.get("habit_instance", {}).values())
    gaps, rest_rules = _availability(snapshot, campus, courses, data)
    planner_input = (_planner_input(gaps, snapshot, events, planning_rules, instances,
                                    data, rest_rules, campus)
                     if data["horizon_days"] <= 14 else None)
    candidate_blocks = []
    audit = {"passed": False, "errors": []}
    initial_audit = None
    if data["horizon_days"] > 14:
        (candidate_blocks, audit, initial_audit, rationale, tradeoffs,
         planner_engine, fallback_reason) = _plan_extended_horizon(
            call_model, planner_engine, fallback_reason, stages,
            gaps, snapshot, events, planning_rules, instances, data, rest_rules,
            campus, courses, on_stage_event=on_stage_event,
        )
    for attempt in range(2 if data["horizon_days"] <= 14 else 0):
        started = time.perf_counter()
        _stage_started(on_stage_event, "Planner", planner_engine)
        try:
            if planner_engine == "llm":
                plan_response, planner_metadata = call_model(
                    "你是排程规划 Agent。只输出严格 JSON，包含 blocks 数组、rationale 字符串和 tradeoffs 字符串数组。block 字段必须为 date、gap_id、start_min、end_min、event_ref。必须同时为 tasks 和 habit_instances 中的每一项安排时间块，习惯实例的 event_ref 必须填对应 habit_instances[i].id，不要填 ruleId 或标题。遵循全部时间窗、避让、星期与前置依赖。能整块绝不拆，仅splittable为true且无整块空窗时可拆，每段至少max(25,minChunkMin)分钟，总时长必须相等。仅在给定空窗内安排，遵循 DDL 和通勤余量。修订时逐项解决 audit_errors。"
                    "rationale 与 tradeoffs 中的时间统一使用 HH:MM 格式，例如 13:00，不要输出内部整数分钟。只使用 allowed_node_ids 中的节点。",
                    {**planner_input, "audit_errors": audit["errors"] if attempt else []}, max_tokens=1200,
                )
                candidate_blocks = _normalize_blocks(plan_response, events, instances)
                candidate_blocks = _supplement_missing_blocks(
                    candidate_blocks, gaps, events, instances, rest_rules, data)
                rationale = _text(plan_response.get("rationale"), 500) or "按可用空窗安排任务"
                tradeoffs = _string_list(plan_response.get("tradeoffs"))
            else:
                candidate_blocks = _local_plan(gaps, events, instances, rest_rules, data)
                rationale = "按真实课表空窗、通勤余量和截止日期进行本地排程"
                tradeoffs = ["仅安排可放入空窗且符合硬约束的任务"]
            if attempt == 0:
                planner_engine = "local_fallback" if fallback_reason else planner_engine
            _stage(stages, "Planner", planner_engine, "ok", started,
                   f"生成 {len(candidate_blocks)} 个候选时间块", [],
                   model=planner_metadata.get("model") if planner_engine == "llm" else None,
                   input_summary="真实课表空窗、手动积木、压力档位、任务与习惯规则" +
                    ("及本次审计问题" if attempt else ""),
                    on_stage_event=on_stage_event)
        except (LLMGatewayError, ValueError, TypeError, KeyError, IndexError) as error:
            fallback_reason = fallback_reason or _safe_diagnostic(error)
            planner_engine = "local_fallback"
            candidate_blocks = _local_plan(gaps, events, instances, rest_rules, data)
            rationale = "模型不可用，按真实课表空窗和硬约束生成本地排程"
            tradeoffs = ["本次排程使用本地确定性策略"]
            _stage(stages, "Planner", planner_engine, "fallback", started,
                   f"本地生成 {len(candidate_blocks)} 个候选时间块", ["LLM_UNAVAILABLE"],
                   on_stage_event=on_stage_event)

        started = time.perf_counter()
        _stage_started(on_stage_event, "Zero-Memory Auditor", "deterministic")
        audit = audit_schedule(candidate_blocks, gaps, events, instances,
                               snapshot.get("scheduled_block", {}).values(), courses, campus,
                               rest_rules, data)
        if attempt == 0:
            initial_audit = {"passed": audit["passed"], "errors": list(audit["errors"])}
        _stage(stages, "Zero-Memory Auditor", "deterministic",
               "pass" if audit["passed"] else "blocked", started,
               "硬约束审计通过" if audit["passed"] else f"发现 {len(audit['errors'])} 项硬约束问题",
               sorted({item["code"] for item in audit["errors"]}),
                input_summary="候选块、课表空窗、手动积木、建筑通勤与休息规则",
                on_stage_event=on_stage_event)
        if audit["passed"]:
            break
        if attempt == 0:
            if planner_engine != "llm":
                started = time.perf_counter()
                _stage_started(on_stage_event, "Controlled Revision", "local_fallback")
                candidate_blocks = _local_plan(gaps, events, instances, rest_rules, data,
                                               audit_errors=audit["errors"])
                _stage(stages, "Controlled Revision", "local_fallback", "revision",
                       started, "按审计问题进行一次本地修订", [item["code"] for item in audit["errors"]],
                       on_stage_event=on_stage_event)
                started = time.perf_counter()
                _stage_started(on_stage_event, "Zero-Memory Auditor", "deterministic")
                audit = audit_schedule(candidate_blocks, gaps, events, instances,
                                       snapshot.get("scheduled_block", {}).values(), courses, campus,
                                       rest_rules, data)
                _stage(stages, "Zero-Memory Auditor", "deterministic",
                       "pass" if audit["passed"] else "blocked", started,
                       "修订后审计通过" if audit["passed"] else f"修订后仍有 {len(audit['errors'])} 项硬约束问题",
                        sorted({item["code"] for item in audit["errors"]}),
                        on_stage_event=on_stage_event)
                break
            revision_started = time.perf_counter()
            _stage_started(on_stage_event, "Controlled Revision", "llm")
            revision = {"agent": "Controlled Revision", "engine": "llm", "status": "requested",
                        "duration_ms": round((time.perf_counter() - revision_started) * 1000, 2), "model": "",
                        "summary": "将具体审计问题交回规划 Agent 修订一次",
                        "audit_codes": sorted({item["code"] for item in audit["errors"]})}
            stages.append(revision)
            _emit_stage_event(on_stage_event, "agent_stage_completed", revision)

    blocked = not audit["passed"]
    result = _result_template(run_id, route, stages, fallback_reason, pipeline_started)
    result.update({
        "status": "audit_blocked" if blocked else "awaiting_confirm",
        "summary": ("审计拦截了候选排程，请根据问题调整" if blocked else "多级推演完成，等待确认落盘"),
        "horizon_days": data["horizon_days"], "end_date": data.get("end_date"),
        "events": new_events, "blocks": candidate_blocks,
        "habit_rules": rules, "habit_instances": instances,
        "audit": audit, "rationale": rationale, "tradeoffs": tradeoffs,
        "auditComparison": {"before": initial_audit or {"passed": audit["passed"], "errors": []},
                            "after": {"passed": audit["passed"], "errors": list(audit["errors"])},
                            "revisionApplied": initial_audit is not None and not initial_audit["passed"]},
        "gaps": gaps, "free_rest_min": _remaining_free_rest_min(gaps, candidate_blocks, data["date"]),
        "intent": route, "context_audit": _context_audit(campus, campus_candidates, structured["tasks"]),
    })
    if {item["code"] for item in audit.get("errors", [])} & {
            "UNKNOWN_NODE", "OFFLINE_NODE_REQUIRED", "BUILDING_CLOSED"}:
        result["clarify_question"] = "请澄清校内建筑，或转人工确认线下地点与开放时段。"
        result["clarify_options"] = _clarify_options({"clarify_kind": "location"}, safe_text, campus_candidates)
    _set_elapsed(result, pipeline_started)
    status = "audit_blocked" if blocked else "awaiting_confirm"
    if blocked:
        _PENDING_PRIVATE.pop(run_id, None)
    _finish_run(store, run_engine, run_id, result, status,
                error={"code": "audit_blocked", "message": "候选排程未通过独立硬约束审计"} if blocked else None)
    return result


_PENDING_PRIVATE = {}


def _finish_run(store, engine, run_id, result, status, error=None):
    with store._write():
        current = store._db.execute("SELECT status FROM v2_runs WHERE id=?", (run_id,)).fetchone()
        if current and current["status"] == "running":
            engine._set_state_locked(run_id, status, phase="agent_dispatch_completed",
                                      result=result, error=error,
                                      step="audit" if status == "audit_blocked" else "deliver")


def _emit_stage_event(callback, phase, payload):
    if callback is not None:
        callback(phase, dict(payload))


def _run_event_sink(store, run_engine, run_id):
    def emit(phase, payload):
        agent = payload.get("agent", "")
        step = ("audit" if "Auditor" in agent else "rework" if "Revision" in agent
                else "plan" if "Planner" in agent else "execute")
        run_engine._emit(run_id, step, phase, payload=payload)
    return emit


def _tracked_stage_sink(callback):
    active = None

    def emit(phase, payload):
        nonlocal active
        if phase == "agent_stage_started":
            active = {**payload, "started_at": time.perf_counter()}
        elif phase == "agent_stage_completed" and active and active.get("agent") == payload.get("agent"):
            active = None
        _emit_stage_event(callback, phase, payload)

    def fail_active(error):
        nonlocal active
        if active is None:
            return
        stage = active
        active = None
        failed = {
            "agent": stage.get("agent", ""),
            "engine": stage.get("engine", "unknown"),
            "status": "failed",
            "duration_ms": round((time.perf_counter() - stage["started_at"]) * 1000, 2),
            "model": stage.get("model") or "",
            "summary": _safe_diagnostic(error),
            "audit_codes": ["AGENT_STAGE_FAILED"],
        }
        try:
            _emit_stage_event(callback, "agent_stage_completed", failed)
        except Exception:
            pass

    return emit, fail_active


def _stage_started(callback, agent, engine, model=None, summary=""):
    _emit_stage_event(callback, "agent_stage_started", {
        "agent": agent, "engine": engine, "status": "running", "duration_ms": 0,
        "model": model or "", "summary": summary or f"{agent} started", "audit_codes": [],
    })


def _stage(stages, agent, engine, status, started, summary, audit_codes, *,
           model=None, input_summary="", on_stage_event=None):
    stage = {"agent": agent, "engine": engine, "status": status,
             "duration_ms": round((time.perf_counter() - started) * 1000, 2),
             "model": model or "", "summary": str(summary)[:500],
             "input_summary": input_summary[:500], "output_summary": str(summary)[:500],
             "audit_codes": list(audit_codes)[:32]}
    stages.append(stage)
    _emit_stage_event(on_stage_event, "agent_stage_completed", stage)


def _ensure_fallback_stages(stages, route, structured, reason, *, on_stage_event=None):
    for agent in ("Orchestrator", "Structurer"):
        matching = [item for item in stages if item.get("agent") == agent]
        if not matching or matching[-1].get("status") == "failed":
            started = time.perf_counter()
            _stage_started(on_stage_event, agent, "local_fallback")
            _stage(stages, agent, "local_fallback", "fallback", started,
                   f"本地处理完成。{reason}", ["LLM_UNAVAILABLE"],
                   on_stage_event=on_stage_event)


def _set_elapsed(result, started):
    elapsed = round((time.perf_counter() - started) * 1000, 2)
    result["elapsed_ms"] = elapsed
    result["elapsedMs"] = elapsed


def _result_template(run_id, route, stages, fallback_reason, started=None):
    result = {"runId": run_id, "stages": stages, "fallback_reason": fallback_reason,
              "intent": route, "audit": {"passed": False, "errors": []}}
    if started is not None:
        _set_elapsed(result, started)
    return result


_DELETE_GROUPS = {"events": "unified_event", "habit_rules": "habit_rule", "blocks": "scheduled_block"}


def _clarify_options(route, text, candidates):
    kind = route.get("clarify_kind")
    question = str(route.get("clarify_question", ""))
    if kind == "location" or any(word in question for word in ("地点", "建筑", "校区")):
        options = [{"label": node["name"], "prompt": f"{text}。本次线下地点确定为{node['name']}，以此为准。"}
                   for node in candidates[:3] if node.get("name")]
        if len(options) >= 2:
            return options
        return options + [{"label": "改为线上", "prompt": f"{text}。改为线上完成，无需线下地点。"},
                          {"label": "仅创建待办", "prompt": f"仅创建待办：{text}。暂不指定地点和排程。"}]
    if kind == "delete" or any(word in text for word in ("删除", "删掉", "清空", "取消", "暂停")):
        return [{"label": "仅清空今日自动排程积木", "prompt": "仅清空今日自动排程积木"},
                {"label": "删除全部未完成待办与习惯规则", "prompt": "删除全部未完成待办与习惯规则"}]
    options = route.get("clarify_options")
    if isinstance(options, list):
        valid = [{"label": _text(item.get("label"), 60), "prompt": _text(item.get("prompt"), 2000)}
                 for item in options if isinstance(item, dict)]
        valid = [item for item in valid if item["label"] and item["prompt"]]
        if len(valid) >= 2:
            return valid[:3]
    if kind == "time" or "点" in text or "早晚" in question:
        return [{"label": period, "prompt": f"{text}。上述时间明确指{period}。"} for period in ("上午", "晚上")]
    return [{"label": "作为一次性任务", "prompt": f"今天新增一次性任务：{text}"},
            {"label": "设为每日习惯", "prompt": f"从今天起每天重复以下习惯：{text}"}]


def _delete_preview(route, snapshot, data, text):
    scope = route.get("scope")
    pause = route.get("action") == "pause" or "暂停" in text
    batch = any(word in text for word in ("全部", "所有", "清空", "全删"))
    if "课表" in text or "course_catalog" in text or "课程" in text:
        return None
    if not scope:
        if any(word in text for word in ("今天", "今日")) and ("排程" in text or "积木" in text):
            scope = "today_auto"
        elif batch:
            events = any(word in text for word in ("待办", "事件", "任务"))
            habits = "习惯" in text
            scope = "events_and_habits" if events and habits else "events" if events else "habits" if habits else ""
        else:
            scope = "named"
    groups = {key: [] for key in _DELETE_GROUPS}
    title = _text(route.get("target_title"), 160)
    pending = route.get("unfinished_only") is True or "未完成" in text
    for key, entity_type in (("events", "unified_event"), ("habit_rules", "habit_rule")):
        if pause and key != "habit_rules":
            continue
        for item in snapshot.get(entity_type, {}).values():
            name = item.get("title", "")
            if key == "events" and pending and item.get("completed"):
                continue
            if pause and item.get("status") == "paused":
                continue
            if scope == "named":
                if not name or name not in text or (title and title != name):
                    continue
            elif not batch or scope not in ("events_and_habits", "events" if key == "events" else "habits"):
                continue
            groups[key].append({"id": item["id"], "title": name})
    if scope == "named" and sum(map(len, groups.values())) != 1:
        return None
    event_ids = {item["id"] for item in groups["events"]}
    rule_ids = {item["id"] for item in groups["habit_rules"]}
    for item in snapshot.get("scheduled_block", {}).values():
        today_auto = (scope == "today_auto" and not pause and item.get("date") == data["date"]
                      and item.get("source") == "auto" and item.get("status") == "placed")
        linked = (item.get("eventId") in event_ids or
                  (item.get("ruleId") in rule_ids and item.get("date", "") >= data["date"]
                   and item.get("status") == "placed"))
        if today_auto or linked:
            groups["blocks"].append({key: item.get(key) for key in ("id", "title", "date", "startMin", "endMin")})
    count = sum(map(len, groups.values()))
    if not count:
        return None
    return {"items": groups, "total_count": count, "high_risk_batch": batch or count >= 3,
            "action": "pause" if pause else "delete", "protected_note": "正式学期课表已锁定保护"}


def _decision_preview(store, engine, run_id, route, stages, snapshot, data, text, campus, started, reason, callback):
    _PENDING_PRIVATE.pop(run_id, None)
    preview = None
    if route["intent"] == "delete_or_pause":
        preview = _delete_preview(route, snapshot, data, text)
        if not preview:
            route = {"intent": "clarify", "clarify_kind": "delete", "summary": "请明确操作范围",
                     "clarify_question": "未匹配到唯一可操作目标。正式学期课表已锁定保护，请选择范围。"}
    for agent in ("Structurer", "Planner", "Zero-Memory Auditor"):
        status = "skipped" if agent != "Zero-Memory Auditor" else "pass" if preview else "idle"
        stage = {"agent": agent, "engine": "deterministic", "status": status, "duration_ms": 0,
                 "durationMs": 0, "summary": "已核对可操作目标" if status == "pass" else "", "audit_codes": []}
        stages.append(stage)
        _emit_stage_event(callback, "agent_stage_completed", stage)
    result = _result_template(run_id, route, stages, reason, started)
    result.update({"status": "awaiting_confirm", "summary": route["summary"], "events": [], "blocks": [],
                   "habit_rules": [], "habit_instances": [], "audit": {"passed": True, "errors": [], "memory_used": False},
                   "context_audit": _context_audit(campus, data["campus_candidates"])})
    if preview:
        result["delete_preview"] = preview
    else:
        result["clarify_question"] = route.get("clarify_question") or "请选择本次操作。"
        result["clarify_options"] = _clarify_options(route, text, data["campus_candidates"])
    _finish_run(store, engine, run_id, result, "awaiting_confirm")
    return result


def _validate_route(value):
    if not isinstance(value, dict) or value.get("intent") not in _INTENTS:
        raise ValueError("意图路由 JSON 不符合契约")
    confidence = value.get("confidence", 0.7)
    if isinstance(confidence, bool) or not isinstance(confidence, (int, float)) or not 0 <= confidence <= 1:
        raise ValueError("意图置信度无效")
    intent = value["intent"]
    question = value.get("clarify_question", "") if intent == "clarify" else ""
    if not isinstance(question, str):
        raise ValueError("clarify_question 必须为文本")
    extra = {key: value[key] for key in ("action", "scope", "target_title", "unfinished_only",
                                         "clarify_kind", "clarify_options") if key in value}
    return {**extra, "intent": intent, "confidence": float(confidence),
            "clarify_question": question[:300], "summary": _text(value.get("summary"), 500) or "已识别本次请求"}


def _local_route(text, mode):
    lowered = text.lower()
    if any(word in lowered for word in ("删除", "清空", "暂停", "取消", "删掉")):
        intent = "delete_or_pause"
    elif re.search(r"今天.{0,8}(?:跳过|不做|略过)|skip\s+today", lowered):
        intent = "skip_today"
    elif re.search(r"每天|每日|每周|习惯|持续\s*\d+\s*天|周[一二三四五六日天]|星期[一二三四五六日天]", text):
        intent = "upsert_habit_rule"
    elif any(word in lowered for word in ("安排", "排程", "规划", "plan", "排一下")):
        intent = "plan_today"
    else:
        intent = "create_tasks"
    return {"intent": intent, "confidence": 0.7, "clarify_question": "",
            "summary": f"本地规则识别为 {intent}"}


def _campus_nodes(campus):
    return [item for item in campus.get("nodes", [])
            if isinstance(item, dict) and isinstance(item.get("id"), str) and item["id"]
            ] if isinstance(campus, dict) else []


def _node_aliases(node):
    aliases = node.get("aliases", [])
    if not isinstance(aliases, list):
        aliases = []
    values = [node.get("id"), node.get("name"), node.get("code"), node.get("kind")]
    values.extend(aliases)
    return [value.strip() for value in values if isinstance(value, str) and value.strip()]


def _compact_campus_node(node):
    queue = node.get("queueBuckets", node.get("queue", node.get("peakQueue")))
    return {"id": node["id"], "name": node.get("name", ""),
            "aliases": list(node.get("aliases", [])) if isinstance(node.get("aliases"), list) else [],
            "kind": node.get("kind", ""), "open": node.get("open") or {
                "startMin": node.get("openStartMin"), "endMin": node.get("openEndMin")},
            "queue": queue}


def _select_campus_candidates(campus, text, limit=8):
    """Return deterministic, compact campus candidates without injecting the campus blob."""
    text_key = str(text or "").casefold()
    ranked = []
    for index, node in enumerate(_campus_nodes(campus)):
        score = 0
        for alias in _node_aliases(node):
            alias_key = alias.casefold()
            if alias_key and alias_key in text_key:
                score = max(score, 1000 + len(alias) if alias == node.get("name") else 900 + len(alias))
        kind = node.get("kind")
        if isinstance(kind, str) and kind.casefold() in text_key:
            score = max(score, 20)
        ranked.append((-score, index, node["id"], _compact_campus_node(node)))
    ranked.sort(key=lambda item: item[:3])
    return [item[3] for item in ranked[:max(0, int(limit))]]


def _campus_node_lookup(campus):
    lookup = {}
    for node in _campus_nodes(campus):
        aliases = [node.get("id"), node.get("name"), node.get("code")]
        aliases.extend(node.get("aliases", []) if isinstance(node.get("aliases"), list) else [])
        for alias in aliases:
            if not isinstance(alias, str) or not alias.strip():
                continue
            lookup.setdefault(alias.casefold(), node["id"])
    return lookup


def _explicit_offline_reference(text):
    value = str(text or "")
    lowered = value.casefold()
    if any(term in lowered for term in ("线上", "在线", "online", "remote", "zoom", "腾讯会议", "视频会")):
        return False
    return bool(re.search(r"线下|offline|校内|跑腿|取快递|取餐|前往|去.+(?:楼|馆|堂|室|门|区)|(?:楼|馆|堂|室|门|区)$", value, re.I))


def _resolve_campus_node_id(node_ref, campus, request_text="", title="", place_name=""):
    nodes = _campus_nodes(campus)
    lookup = _campus_node_lookup(campus)
    ref = node_ref.strip() if isinstance(node_ref, str) else ""
    place = place_name.strip() if isinstance(place_name, str) else ""
    if not nodes:
        return ref or None, False, False, place
    for candidate in (ref, place):
        if candidate and candidate.casefold() in lookup:
            return lookup[candidate.casefold()], False, False, place
    searchable = " ".join(value for value in (request_text, title, place) if isinstance(value, str))
    matches = [(len(alias), node_id) for alias, node_id in lookup.items()
               if len(alias) >= 2 and alias in searchable.casefold()]
    if matches:
        matches.sort(key=lambda item: (-item[0], item[1]))
        return matches[0][1], False, False, place
    explicit_offline = bool(ref or place or _explicit_offline_reference(searchable))
    if ref or (explicit_offline and nodes):
        unknown_ref = ref or place or (searchable.strip() if explicit_offline else True)
        return None, unknown_ref, True, place or ref
    return None, False, False, place


def _context_audit(campus, candidates, tasks=()):
    unknown_nodes = []
    for item in tasks or ():
        if not isinstance(item, dict):
            continue
        value = item.get("unknownNodeRef")
        if value:
            unknown_nodes.append(value if isinstance(value, str) else item.get("placeName", "unknown"))
    return {"candidate_count": len(candidates or []),
            "candidate_count_le_8": len(candidates or []) <= 8,
            "candidate_ids": [item.get("id") for item in candidates or []],
            "unknown_nodes": list(dict.fromkeys(unknown_nodes)), "memory_used": False}


def _constraints(item):
    result = {"splittable": item.get("splittable") is True, "minChunkMin": 25}
    for key, low, high in (("earliestStartMin", 0, 1439), ("latestEndMin", 1, 1440), ("minChunkMin", 25, 1440)):
        value = item.get(key)
        if type(value) is int and low <= value <= high:
            result[key] = value
    days = item.get("blockedWeekdays")
    if isinstance(days, list):
        result["blockedWeekdays"] = sorted({day for day in days if type(day) is int and 1 <= day <= 7})
    windows = item.get("avoidWindows")
    if isinstance(windows, list):
        result["avoidWindows"] = [
            {key: window[key] for key in ("date", "startMin", "endMin")}
            for window in windows if isinstance(window, dict) and _date_or_none(window.get("date"))
            and type(window.get("startMin")) is int and type(window.get("endMin")) is int
            and 0 <= window["startMin"] < window["endMin"] <= 1440]
    ref = _text(item.get("afterEventRef"), 160)
    if ref:
        result["afterEventRef"] = ref
    return result


def _normalize_structure(value, run_id, data, existing_rules=(), request_text="", campus=None):
    if not isinstance(value, dict) or not isinstance(value.get("tasks", []), list) or not isinstance(value.get("habit_rules", []), list):
        raise ValueError("结构化输出缺少 tasks 或 habit_rules 数组")
    tasks, rules, aliases = [], [], {}
    for index, item in enumerate(value.get("tasks", [])[:32], 1):
        if not isinstance(item, dict) or not isinstance(item.get("title"), str) or not item["title"].strip():
            continue
        duration = item.get("durationMin", 30)
        if type(duration) is not int or not 1 <= duration <= 480:
            duration = 30
        category = item.get("category", "ddl")
        if category not in {"ddl", "errand", "cycle", "habit", "fixed"}:
            category = "ddl"
        priority = item.get("priority", "MID")
        if priority not in {"HIGH", "MID", "LOW"}:
            priority = "MID"
        deadline = item.get("deadline", data["date"])
        if not _date_or_none(deadline):
            deadline = data["date"]
        node_id, unknown_ref, offline_required, place_name = _resolve_campus_node_id(
            item.get("nodeId"), campus or {}, request_text, item["title"], item.get("placeName", ""))
        if item.get("unknownNodeRef"):
            unknown_ref = item["unknownNodeRef"] if isinstance(item["unknownNodeRef"], str) else place_name or True
            node_id = None
            offline_required = True
        tasks.append({"id": _stable(run_id, "task", index, item["title"]), "title": item["title"].strip()[:160],
                      "category": category, "durationMin": duration, "priority": priority,
                      "nodeId": node_id, "placeName": place_name, "unknownNodeRef": unknown_ref,
                      "offlineRequired": offline_required, "deadline": deadline, **_constraints(item)})
        for alias in (item.get("id"), item.get("event_ref"), item.get("title")):
            if isinstance(alias, str) and alias:
                aliases.setdefault(alias, set()).add(tasks[-1]["id"])
    for task in tasks:
        ref = task.get("afterEventRef")
        if ref and len(aliases.get(ref, ())) == 1:
            task["afterEventRef"] = next(iter(aliases[ref]))
    existing_ids = {rule["id"] for rule in existing_rules if isinstance(rule.get("id"), str)}
    natural_end = _natural_habit_end(request_text, data)
    natural_notes = _natural_fallback_notes(request_text)
    for index, item in enumerate(value.get("habit_rules", [])[:24], 1):
        if not isinstance(item, dict) or not isinstance(item.get("title"), str) or not item["title"].strip():
            continue
        duration = item.get("durationMin", 30)
        if type(duration) is not int or not 1 <= duration <= 480:
            duration = 30
        frequency = item.get("frequency", "daily")
        if frequency not in {"daily", "weekly"}:
            frequency = "weekly"
        weekdays = item.get("weekdays", list(range(1, 8)) if frequency == "daily" else [1])
        if not isinstance(weekdays, list):
            weekdays = [1]
        weekdays = sorted({day for day in weekdays if type(day) is int and 1 <= day <= 7}) or [1]
        preference = item.get("timePreference", "any")
        if preference not in {"morning", "afternoon", "evening", "any"}:
            preference = "any"
        exceptions = item.get("exceptions", [])
        if not isinstance(exceptions, list):
            exceptions = []
        requested_id = item.get("id")
        rule_id = (requested_id if isinstance(requested_id, str) and requested_id in existing_ids
                   else _stable(run_id, "habit-rule", index, item["title"]))
        end_date = item.get("endDate")
        duration_days = item.get("durationDays")
        if (not _date_or_none(end_date) and type(duration_days) is int
                and 1 <= duration_days <= 365):
            end_date = (date.fromisoformat(data["date"]) + timedelta(days=duration_days - 1)).isoformat()
        if not _date_or_none(end_date):
            end_date = natural_end
        if end_date and end_date < data["date"]:
            end_date = None
        notes = item.get("notes") if isinstance(item.get("notes"), str) and item.get("notes").strip() else natural_notes
        notes, _ = redact_credentials(notes[:500])
        rules.append({"id": rule_id,
                      "campusId": data.get("campus_id"), "title": item["title"].strip()[:160],
                      "durationMin": duration, "frequency": frequency, "weekdays": weekdays,
                      "timePreference": preference, "fixedTime": item.get("fixedTime") is True,
                      "endDate": end_date, "notes": notes,
                      "exceptions": [str(value)[:64] for value in exceptions[:32]],
                      "status": "active", "createdAt": now_iso(), "updatedAt": now_iso()})
    return {"tasks": tasks, "habit_rules": rules}


def _match_existing_habit_rules(rules, existing_rules):
    existing_by_title = {_habit_title_key(item.get("title")): item
                         for item in existing_rules if isinstance(item, dict)}
    existing_by_id = {item.get("id"): item for item in existing_rules if isinstance(item, dict)}
    result = []
    for rule in rules:
        existing = existing_by_id.get(rule["id"]) or existing_by_title.get(_habit_title_key(rule.get("title")))
        if existing:
            rule = {**rule,
                    "endDate": rule.get("endDate") or existing.get("endDate"),
                    "notes": rule.get("notes") or existing.get("notes", ""),
                    "id": existing["id"],
                    "createdAt": existing.get("createdAt", rule["createdAt"])}
        result.append(rule)
    return result


def _habit_title_key(value):
    return re.sub(r"\s+", "", value).casefold() if isinstance(value, str) else ""


def _local_structure(text, run_id, data, campus=None):
    clauses = [part.strip() for part in re.split(r"[,，;；。\n]+|以及|然后|接着", text) if part.strip()]
    tasks, rules = [], []
    for index, clause in enumerate(clauses, 1):
        if _is_constraint_clause(clause):
            continue
        duration_match = _DURATION.search(clause)
        duration = min(480, max(5, int(duration_match.group(1)))) if duration_match else 30
        weekdays = sorted({day for label, day in _WEEKDAYS.items() if label in clause})
        is_habit = bool(re.search(r"每天|每日|每周|周[一二三四五六日天]|星期[一二三四五六日天]|习惯|每天", clause))
        title = _DURATION.sub("", clause).strip(" ，,：:。 ")
        title = re.sub(r"^(?:每天|每日|每周[一二三四五六日天、和及]*|周[一二三四五六日天、和及]*)", "", title).strip()
        title = title or f"事项 {index}"
        preference = "evening" if any(term in clause for term in ("晚上", "晚间", "傍晚")) else (
            "morning" if any(term in clause for term in ("早上", "早晨")) else (
                "afternoon" if any(term in clause for term in ("下午", "午后")) else "any"))
        if is_habit:
            if preference == "any":
                preference = _natural_time_preference(text) or preference
            frequency = "daily" if "每天" in clause or "每日" in clause else "weekly"
            notes = _natural_fallback_notes(clause)
            end_date = _natural_habit_end(clause, data)
            rules.append({"title": title, "durationMin": duration, "frequency": frequency,
                          "weekdays": weekdays or list(range(1, 8)) if frequency == "daily" else weekdays or [1],
                          "timePreference": preference, "fixedTime": False, "endDate": end_date,
                          "notes": notes, "exceptions": []})
        else:
            tasks.append({"title": title, "durationMin": duration, "category": "errand" if any(term in clause for term in ("取", "买", "办")) else "ddl",
                          "priority": "MID", "deadline": data["date"]})
    return _normalize_structure({"tasks": tasks, "habit_rules": rules}, run_id, data,
                                request_text=text, campus=campus)


def _is_constraint_clause(clause):
    if re.fullmatch(r"(?:到|至|截止到|截止于)?\s*20\d{2}-\d{2}-\d{2}", clause):
        return True
    if re.fullmatch(r"(?:到|至|截止到|截止于)?\s*(?:(?:20\d{2})年)?\d{1,2}\s*月\s*\d{1,2}\s*[日号]?", clause):
        return True
    if re.fullmatch(r"(?:持续|连续|坚持|未来|覆盖)?\s*\d{1,3}\s*天", clause):
        return True
    return bool(re.match(r"^(?:优先|如果|若|下午|午后|晚上|晚间|满课|有课|空窗|兜底|则)", clause)
                and not _DURATION.search(clause))


def _natural_habit_end(text, data):
    if not isinstance(text, str) or not text.strip():
        return None
    start = date.fromisoformat(data["date"])
    if re.search(r"整个学期|整个课表|覆盖学期", text) and _date_or_none(data.get("end_date")):
        return data["end_date"]

    iso_matches = list(re.finditer(r"(?<!\d)(20\d{2}-\d{2}-\d{2})(?!\d)", text))
    for iso_match in reversed(iso_matches):
        if _date_or_none(iso_match.group(1)):
            return iso_match.group(1)

    month_matches = list(re.finditer(
        r"(?:(20\d{2})年)?\s*(\d{1,2})\s*月\s*(\d{1,2})\s*[日号]", text))
    for month_match in reversed(month_matches):
        year = int(month_match.group(1)) if month_match.group(1) else start.year
        month, day_number = int(month_match.group(2)), int(month_match.group(3))
        try:
            target = date(year, month, day_number)
        except ValueError:
            target = None
        if target is not None and not month_match.group(1) and target < start:
            target = date(year + 1, month, day_number)
        if target is not None:
            return target.isoformat()

    duration_match = re.search(r"(\d{1,3})\s*天", text)
    if duration_match:
        span = int(duration_match.group(1))
        if 1 <= span <= 365:
            return (start + timedelta(days=span - 1)).isoformat()
    return None


def _natural_fallback_notes(text):
    if not isinstance(text, str):
        return ""
    lowered = text.casefold()
    evening = any(term in lowered for term in ("晚上", "晚间", "傍晚", "夜间", "21:", "21点", "9点后", "9 点后"))
    condition = any(term in lowered for term in ("满课", "有课", "排满", "没有空", "无空窗", "兜底", "空窗不足"))
    if not evening or not condition:
        return ""
    if any(term in lowered for term in ("21:", "21点", "9点后", "9 点后")):
        return "下午没有可用空窗时改排到晚上 21:00 后"
    return "下午没有可用空窗时改排到晚上"


def _natural_time_preference(text):
    if not isinstance(text, str):
        return None
    if any(term in text for term in ("下午", "午后")):
        return "afternoon"
    if any(term in text for term in ("晚上", "晚间", "傍晚", "夜间")):
        return "evening"
    if any(term in text for term in ("早上", "早晨")):
        return "morning"
    return None


def _fallback_min_start(notes):
    if not isinstance(notes, str):
        return None
    lowered = notes.casefold()
    if any(term in lowered for term in ("21:", "21点", "9点后", "9 点后", "九点后")):
        return 1260
    if any(term in lowered for term in ("晚上", "晚间", "傍晚", "夜间")):
        return 1080
    return None


def _extend_horizon_from_rules(data, rules):
    start = date.fromisoformat(data["date"])
    requested_ends = [date.fromisoformat(item["endDate"])
                      for item in rules if _date_or_none(item.get("endDate"))]
    if not requested_ends:
        return
    requested_days = (max(requested_ends) - start).days + 1
    if requested_days > data["horizon_days"]:
        data["horizon_days"] = min(365, requested_days)
        data["end_date"] = (start + timedelta(days=data["horizon_days"] - 1)).isoformat()


def _campus_course_term(store, campus_id, start_date):
    courses = []
    if isinstance(campus_id, str) and campus_id:
        with store._lock:
            row = store._db.execute(
                "SELECT payload_json FROM v2_entities WHERE entity_type='course_catalog' "
                "AND campus_id=? AND entity_id=? AND deleted=0",
                (campus_id, campus_id),
            ).fetchone()
        if row and row["payload_json"]:
            payload = json.loads(row["payload_json"])
            courses = payload.get("courses", []) if isinstance(payload, dict) else []
    return course_term_info(courses, start_date)


def _event_from_task(task, campus_id, run_id):
    return {**_constraints(task), "id": task["id"], "title": task["title"], "category": task["category"],
            "durationMin": task["durationMin"], "priority": task["priority"],
            "nodeId": task.get("nodeId"), "campusId": campus_id, "placeName": task.get("placeName", ""),
            "unknownNodeRef": task.get("unknownNodeRef", False),
            "offlineRequired": task.get("offlineRequired", False),
            "deadlineText": task["deadline"], "deadlineIso": f"{task['deadline']}T23:59:00",
            "credential": {"kind": "plain", "code": "", "note": ""}, "completed": False,
            "runId": run_id, "createdAt": now_iso(), "updatedAt": now_iso()}


def _unique_events(events):
    unique = {}
    for event in events:
        if isinstance(event, dict) and isinstance(event.get("id"), str):
            unique[event["id"]] = event
    return list(unique.values())


def _habit_instances(rules, data, run_id, existing_instances=()):
    start = date.fromisoformat(data["date"])
    existing_by_key = {(item.get("ruleId"), item.get("date")): item
                       for item in existing_instances if isinstance(item, dict)}
    result = []
    for rule in rules:
        if rule.get("status", "active") != "active":
            continue
        exceptions = set(rule.get("exceptions", []))
        for offset in range(data["horizon_days"]):
            current = start + timedelta(days=offset)
            current_text = current.isoformat()
            if (current.isoweekday() not in rule["weekdays"]
                    or current_text < rule.get("startDate", "0001-01-01")
                    or (rule.get("endDate") and current_text > rule["endDate"])
                    or current_text in exceptions):
                continue
            existing = existing_by_key.get((rule["id"], current_text))
            if existing and existing.get("status") in {"done", "skipped"}:
                continue
            instance_id = existing.get("id") if existing else _stable(rule["id"], current_text)
            result.append({"id": instance_id, "ruleId": rule["id"], "campusId": data.get("campus_id"),
                           "date": current_text, "status": "planned", "title": rule["title"],
                           "durationMin": rule["durationMin"], "timePreference": rule["timePreference"],
                           "fixedTime": rule["fixedTime"], "endDate": rule.get("endDate"),
                           "notes": rule.get("notes", ""), "runId": run_id})
    return result


def _availability(snapshot, campus, courses, data):
    from schedule_intelligence import analyze_free_windows

    course_rows = []
    for course in courses:
        if not isinstance(course, dict):
            continue
        normalized = dict(course)
        normalized.setdefault("weekdays", [])
        normalized.setdefault("valid_from", "0001-01-01")
        normalized.setdefault("valid_to", "9999-12-31")
        normalized.setdefault("time", 480)
        normalized.setdefault("end_time", min(1440, normalized["time"] + 100))
        normalized.setdefault("place", "")
        normalized.setdefault("delivery", "offline")
        course_rows.append(normalized)
    nodes = campus.get("nodes", []) if isinstance(campus, dict) else []
    edges = [(item.get("from"), item.get("to"), item.get("walkMin", 0))
             for item in campus.get("edges", []) if isinstance(item, dict)] if isinstance(campus, dict) else []
    catalog = {"nodes": nodes, "edges": edges, "schedule": course_rows, "tasks": [], "default_buffer": 0}
    rest = next(iter(snapshot.get("rest_rules", {}).values()), {})
    lunch_start = _clock(rest.get("lunchStart"), 12 * 60)
    lunch_end = _clock(rest.get("lunchEnd"), 13 * 60 + 15)
    quiet_start = _clock(rest.get("quietStart"), 23 * 60)
    quiet_end = _clock(rest.get("quietEnd"), 6 * 60 + 30)
    rest_rules = {"lunchStart": lunch_start, "lunchEnd": lunch_end,
                  "quietStart": quiet_start, "quietEnd": quiet_end}
    day_end = 1290
    if quiet_start <= quiet_end:
        day_end = 1380
    elif quiet_start > day_end:
        day_end = min(1380, quiet_start)

    date_start = date.fromisoformat(data["date"])
    date_end = date_start + timedelta(days=data["horizon_days"] - 1)
    windows = []
    for week_offset in range(0, data["horizon_days"], 7):
        week_date = date_start + timedelta(days=week_offset)
        analysis = analyze_free_windows(catalog, reference_date=week_date.isoformat(),
                                        day_start=480, day_end=day_end)
        windows.extend(item for item in analysis["windows"]
                       if date_start.isoformat() <= item["date"] <= date_end.isoformat())
    manual = [item for item in snapshot.get("scheduled_block", {}).values()
              if isinstance(item, dict) and item.get("status") == "placed"]
    campus_graph = _graph(edges)
    gaps = []
    for window in windows:
        start, end = window.get("start", 0), window.get("end", 0)
        if not isinstance(start, int) or not isinstance(end, int) or end <= start:
            continue
        segments = [(start, end)]
        for block in manual:
            if block.get("date") != window["date"]:
                continue
            segments = _subtract(segments, block.get("startMin", 0), block.get("endMin", 0))
        if lunch_end > lunch_start:
            segments = _subtract(segments, lunch_start, lunch_end)
        if quiet_start < quiet_end:
            segments = _subtract(segments, quiet_start, quiet_end)
        elif quiet_start > quiet_end:
            segments = _subtract(segments, quiet_start, 1440)
            segments = _subtract(segments, 0, quiet_end)
        now_min = data.get("now_min")
        if window["date"] == data["date"] and type(now_min) is int:
            current_boundary = ((now_min + 4) // 5) * 5
            segments = [(max(segment_start, current_boundary), segment_end)
                        for segment_start, segment_end in segments
                        if segment_end > current_boundary]
        for segment_no, (segment_start, segment_end) in enumerate(segments, 1):
            if segment_end - segment_start < 10:
                continue
            gap_id = f"{window['date']}:{window['window_id']}:{segment_no}"
            gaps.append({"date": window["date"], "gap_id": gap_id,
                         "start_min": segment_start, "end_min": segment_end,
                         "from_node": _node_id(nodes, window.get("from_place")),
                         "to_node": _node_id(nodes, window.get("to_place")),
                         "before_commute_min": 0, "after_commute_min": 0,
                         "kind": window.get("kind", "free"),
                         "net_minutes": segment_end - segment_start})
    return gaps, rest_rules


def _remaining_free_rest_min(gaps, candidate_blocks, target_date):
    available = sum(gap["end_min"] - gap["start_min"]
                    for gap in gaps if gap.get("date") == target_date)
    planned = sum(max(0, block["end_min"] - block["start_min"])
                  for block in candidate_blocks if block.get("date") == target_date)
    return max(0, available - planned)


def _planner_input(gaps, snapshot, events, rules, instances, data, rest_rules, campus):
    manual = [{"date": item.get("date"), "start_min": item.get("startMin"), "end_min": item.get("endMin"),
               "event_ref": item.get("eventId")} for item in snapshot.get("scheduled_block", {}).values()
              if isinstance(item, dict) and item.get("status") == "placed"]
    graph = _graph([(item.get("from"), item.get("to"), item.get("walkMin", 0))
                    for item in campus.get("edges", []) if isinstance(item, dict)])
    task_payloads = []
    allowed_node_ids = sorted({item.get("nodeId") for item in events
                                if item.get("nodeId") in {node["id"] for node in _campus_nodes(campus)}})
    referenced_nodes = [_compact_campus_node(node) for node in _campus_nodes(campus)
                        if node["id"] in allowed_node_ids]
    for item in events:
        compatible = []
        node_id = item.get("nodeId") if item.get("nodeId") in allowed_node_ids else None
        for gap in gaps:
            before = _walk(graph, gap.get("from_node"), node_id) if node_id and gap.get("from_node") else 0
            after = _walk(graph, node_id, gap.get("to_node")) if node_id and gap.get("to_node") else 0
            if before is None or after is None:
                continue
            start_min, end_min = gap["start_min"] + before, gap["end_min"] - after
            if end_min > start_min:
                compatible.append({"gap_id": gap["gap_id"], "date": gap["date"],
                                   "start_min": start_min, "end_min": end_min,
                                   "before_commute_min": before, "after_commute_min": after})
        task_payloads.append({**_constraints(item), "event_ref": item["id"], "title": item.get("title"),
                              "duration_min": item.get("durationMin"),
                              "deadline": item.get("deadlineText"), "priority": item.get("priority"),
                              "node_id": node_id, "compatible_gaps": compatible})
    return {"date": data["date"], "horizon_days": data["horizon_days"], "pressure": data["pressure"],
            "gaps": gaps, "manual_blocks": manual, "tasks": [
                item for item in task_payloads],
            "habit_rules": [{key: item.get(key) for key in (
                "id", "title", "durationMin", "weekdays", "timePreference", "fixedTime", "endDate", "notes")}
                for item in rules],
            "habit_instances": [{key: item.get(key) for key in (
                "id", "ruleId", "date", "title", "durationMin", "timePreference", "endDate", "notes")}
                | {"event_ref": item.get("id")}
                for item in instances],
            "rest_rules": rest_rules, "allowed_node_ids": allowed_node_ids,
            "campus_nodes": referenced_nodes}


def _plan_extended_horizon(call_model, planner_engine, fallback_reason, stages,
                           gaps, snapshot, events, rules, instances, data, rest_rules,
                           campus, courses, *, on_stage_event=None):
    start = date.fromisoformat(data["date"])
    total_days = data["horizon_days"]
    blocks = []
    initial_errors = []
    all_errors = []
    if total_days <= 28:
        ranges = [(offset, min(offset + 14, total_days))
                  for offset in range(0, total_days, 14)]
    else:
        ranges = [(0, 14), (14, total_days)]

    assigned_events = set()
    rolling_policy = _rolling_policy(rules)
    for segment_index, (first_offset, last_offset) in enumerate(ranges, 1):
        segment_start = start + timedelta(days=first_offset)
        segment_end = start + timedelta(days=last_offset)
        segment_gaps = [item for item in gaps
                        if segment_start.isoformat() <= item["date"] < segment_end.isoformat()]
        segment_instances = [item for item in instances
                             if segment_start.isoformat() <= item["date"] < segment_end.isoformat()]
        segment_events = [item for item in events if item["id"] not in assigned_events]
        segment_data = {**data, "date": segment_start.isoformat(),
                        "horizon_days": last_offset - first_offset}

        if total_days > 28 and segment_index == 2:
            segment_events = [item for item in segment_events
                              if item["id"] not in assigned_events]
            filler_started = time.perf_counter()
            _stage_started(on_stage_event, "Rolling Policy Filler", "deterministic")
            local_blocks = _local_plan(segment_gaps, segment_events, segment_instances,
                                       rest_rules, segment_data, rolling_policy=rolling_policy)
            segment_audit = audit_schedule(
                local_blocks, segment_gaps, segment_events, segment_instances,
                snapshot.get("scheduled_block", {}).values(), courses, campus,
                rest_rules, segment_data)
            if not segment_audit["passed"]:
                local_blocks = _local_plan(segment_gaps, segment_events, segment_instances,
                                           rest_rules, segment_data,
                                           audit_errors=segment_audit["errors"],
                                           rolling_policy=rolling_policy)
                segment_audit = audit_schedule(
                    local_blocks, segment_gaps, segment_events, segment_instances,
                    snapshot.get("scheduled_block", {}).values(), courses, campus,
                    rest_rules, segment_data)
            _stage(stages, "Rolling Policy Filler", "deterministic",
                   "ok" if segment_audit["passed"] else "blocked", filler_started,
                   f"按真实课表空窗铺排第 {first_offset + 1} 至 {last_offset} 天，生成 {len(local_blocks)} 个块",
                   sorted({item["code"] for item in segment_audit["errors"]}),
                   input_summary="习惯偏好、截止日、兜底备注与逐日真实课表空窗")
            _stage(stages, "Zero-Memory Auditor", "deterministic",
                   "pass" if segment_audit["passed"] else "blocked", auditor_started,
                   "长跨度策略块硬约束审计通过" if segment_audit["passed"] else "长跨度策略块未通过硬约束审计",
                   sorted({item["code"] for item in segment_audit["errors"]}),
                   on_stage_event=on_stage_event)
            blocks.extend(local_blocks)
            all_errors.extend(segment_audit["errors"])
            if not segment_audit["passed"]:
                initial_errors.extend(segment_audit["errors"])
            assigned_events.update(item["event_ref"] for item in local_blocks
                                   if item["event_ref"] in {event["id"] for event in segment_events})
            continue

        segment_events = [item for item in segment_events
                          if any(gap["date"] <= item.get("deadlineText", "9999-12-31")
                                 for gap in segment_gaps)]
        segment_result = []
        segment_audit = {"passed": False, "errors": []}
        segment_initial = None
        current_engine = planner_engine
        planner_output = {}
        for attempt in range(2):
            started = time.perf_counter()
            _stage_started(on_stage_event, "Planner", current_engine)
            try:
                if current_engine == "llm":
                    planner_input = _planner_input(segment_gaps, snapshot, segment_events,
                                                   rules, segment_instances, segment_data,
                                                   rest_rules, campus)
                    planner_input["audit_errors"] = segment_audit["errors"] if attempt else []
                    planner_input["rolling_policy"] = rolling_policy
                    long_policy_required = total_days > 28
                    system = (
                        "你是桌面端排程规划 Agent。仅依据本次输入规划，输出严格 JSON。"
                        "必含 blocks、rationale、tradeoffs。每个 block 含 date、gap_id、start_min、end_min、event_ref。必须同时为 tasks 和 habit_instances 中的每一项安排时间块，习惯实例的 event_ref 必须填对应 habit_instances[i].id，不要填 ruleId 或标题。"
                        "只可使用输入中的真实空窗，避开课程、静默时段、午休和通勤。"
                        "habit_rules 与 habit_instances 中的 endDate、notes 是必须遵守的截止日和自然语言兜底约束。"
                        "rationale 与 tradeoffs 中的时间统一使用 HH:MM 格式，例如 13:00，不要输出内部整数分钟。只使用 allowed_node_ids 中的节点。"
                    )
                    if long_policy_required:
                        system += (
                            "同时返回 rolling_policy 数组，为每个长期习惯提供 ruleId、primaryPreference、"
                            "fallbackPreferences、fallbackMinStartMin、fallbackMaxEndMin。"
                            "下午无空窗时可把 evening 作为兜底，notes 指定 21:00 后时请令 fallbackMinStartMin 为 1260。"
                        )
                    planner_output, metadata = call_model(
                        system, planner_input,
                        max_tokens=12000 if long_policy_required else 6000,
                    )
                    segment_result = _normalize_blocks(planner_output, segment_events,
                                                       segment_instances)
                    segment_result = _supplement_missing_blocks(
                        segment_result, segment_gaps, segment_events, segment_instances,
                        rest_rules, segment_data, rolling_policy=rolling_policy)
                    if long_policy_required and isinstance(planner_output, dict):
                        rolling_policy = _rolling_policy(rules, planner_output.get("rolling_policy"))
                    current_engine = "llm"
                else:
                    segment_result = _local_plan(segment_gaps, segment_events,
                                                 segment_instances, rest_rules, segment_data,
                                                 audit_errors=segment_audit["errors"] if attempt else (),
                                                 rolling_policy=rolling_policy)
                    metadata = {}
                _stage(stages, "Planner", current_engine, "ok" if not attempt else "revision",
                       started, f"第 {first_offset + 1} 至 {last_offset} 天生成 {len(segment_result)} 个候选块",
                       [item["code"] for item in segment_audit["errors"]] if attempt else [],
                       model=metadata.get("model") if current_engine == "llm" else None,
                       input_summary="分片课表空窗、任务、习惯截止日与兜底备注")
            except (LLMGatewayError, ValueError, TypeError, KeyError, IndexError) as error:
                fallback_reason = fallback_reason or _safe_diagnostic(error)
                current_engine = "local_fallback"
                segment_result = _local_plan(segment_gaps, segment_events,
                                             segment_instances, rest_rules, segment_data,
                                             audit_errors=segment_audit["errors"] if attempt else (),
                                             rolling_policy=rolling_policy)
                _stage(stages, "Planner", "local_fallback", "fallback", started,
                       f"分片本地生成 {len(segment_result)} 个候选块", ["LLM_UNAVAILABLE"])

            auditor_started = time.perf_counter()
            _stage_started(on_stage_event, "Zero-Memory Auditor", "deterministic")
            segment_audit = audit_schedule(
                segment_result, segment_gaps, segment_events, segment_instances,
                snapshot.get("scheduled_block", {}).values(), courses, campus,
                rest_rules, segment_data)
            if attempt == 0:
                segment_initial = {"passed": segment_audit["passed"],
                                   "errors": list(segment_audit["errors"])}
            _stage(stages, "Zero-Memory Auditor", "deterministic",
                   "pass" if segment_audit["passed"] else "blocked", auditor_started,
                   "分片硬约束审计通过" if segment_audit["passed"] else "分片发现硬约束问题",
                   sorted({item["code"] for item in segment_audit["errors"]}),
                   on_stage_event=on_stage_event)
            if segment_audit["passed"]:
                break

        if segment_initial and not segment_initial["passed"]:
            initial_errors.extend(segment_initial["errors"])
        if not segment_audit["passed"]:
            all_errors.extend(segment_audit["errors"])
        blocks.extend(segment_result)
        assigned_events.update(item["event_ref"] for item in segment_result
                               if item["event_ref"] in {event["id"] for event in segment_events})

    final_audit = audit_schedule(
        blocks, gaps, events, instances, snapshot.get("scheduled_block", {}).values(),
        courses, campus, rest_rules, data)
    if initial_errors:
        initial_audit = {"passed": False, "errors": initial_errors}
    else:
        initial_audit = {"passed": True, "errors": []}
    if all_errors and final_audit["passed"]:
        final_audit = {"passed": False, "errors": all_errors, "memory_used": False}
    return (blocks, final_audit, initial_audit,
            "按不超过 14 天分片精排，并按长期策略铺满剩余课表空窗" if total_days > 28
            else "按不超过 14 天分片规划并逐片审计",
            ["候选块合并后执行全跨度零记忆硬约束审计"],
            "local_fallback" if any(stage.get("engine") == "local_fallback"
                                     for stage in stages if stage.get("agent") == "Planner")
            else planner_engine,
            fallback_reason)


def _rolling_policy(rules, supplied=None):
    supplied_items = []
    if isinstance(supplied, list):
        supplied_items = [item for item in supplied if isinstance(item, dict)]
    elif isinstance(supplied, dict):
        supplied_items = [dict(item, ruleId=item.get("ruleId", key))
                          for key, item in supplied.items() if isinstance(item, dict)]
    by_rule = {item.get("ruleId", item.get("id")): item for item in supplied_items}
    by_title = {_habit_title_key(item.get("title")): item for item in supplied_items
                if isinstance(item.get("title"), str)}
    result = []
    for rule in rules:
        rule_id = rule.get("id")
        candidate = by_rule.get(rule_id) or by_title.get(_habit_title_key(rule.get("title")), {})
        primary = candidate.get("primaryPreference", rule.get("timePreference", "any"))
        if primary not in {"morning", "afternoon", "evening", "any"}:
            primary = rule.get("timePreference", "any")
        fallbacks = candidate.get("fallbackPreferences")
        if not isinstance(fallbacks, list):
            fallbacks = _fallback_preferences(primary, rule.get("notes", ""), rule.get("fixedTime", False))
        fallbacks = [value for value in fallbacks
                     if value in {"morning", "afternoon", "evening", "any"} and value != primary]
        min_start = candidate.get("fallbackMinStartMin")
        if type(min_start) is not int or not 0 <= min_start <= 1439:
            min_start = _fallback_min_start(rule.get("notes", ""))
        max_end = candidate.get("fallbackMaxEndMin")
        if type(max_end) is not int or not 1 <= max_end <= 1440:
            max_end = 1290 if "evening" in fallbacks else None
        result.append({"ruleId": rule_id, "title": rule.get("title"),
                       "primaryPreference": primary, "fallbackPreferences": fallbacks,
                       "fallbackMinStartMin": min_start, "fallbackMaxEndMin": max_end})
    return result


def _fallback_preferences(primary, notes, fixed_time=False):
    if fixed_time:
        return []
    if _natural_fallback_notes(notes) or _fallback_min_start(notes) is not None:
        return ["evening"] if primary != "evening" else ["morning", "any"]
    return [value for value in ("evening", "morning", "any") if value != primary]


def _normalize_blocks(value, events, instances):
    if not isinstance(value, dict) or not isinstance(value.get("blocks"), list):
        raise ValueError("排程输出缺少 blocks 数组")
    event_ids = {item["id"] for item in events}
    instance_ids = {item["id"] for item in instances}
    aliases = {}
    for instance in instances:
        for key in (instance.get("ruleId"), instance.get("title")):
            if isinstance(key, str) and key:
                aliases.setdefault((instance.get("date"), key), set()).add(instance["id"])
    blocks = []
    for item in value["blocks"]:
        if not isinstance(item, dict):
            continue
        if not isinstance(item.get("date"), str) or not isinstance(item.get("gap_id"), str):
            continue
        event_ref = item.get("event_ref")
        if not isinstance(event_ref, str):
            continue
        if event_ref not in event_ids | instance_ids:
            matched = aliases.get((item["date"], event_ref), set())
            if len(matched) != 1:
                continue
            event_ref = next(iter(matched))
        start_value, end_value = item.get("start_min"), item.get("end_min")
        if (isinstance(start_value, bool) or not isinstance(start_value, (int, float))
                or isinstance(end_value, bool) or not isinstance(end_value, (int, float))
                or not math.isfinite(start_value) or not math.isfinite(end_value)):
            continue
        start_min, end_min = int(round(start_value)), int(round(end_value))
        if end_min <= start_min:
            continue
        blocks.append({"date": item["date"], "gap_id": item["gap_id"],
                       "start_min": start_min, "end_min": end_min,
                       "event_ref": event_ref})
    return blocks


def _supplement_missing_blocks(blocks, gaps, events, instances, rest, data, *, rolling_policy=None):
    assigned = {block.get("event_ref") for block in blocks if isinstance(block, dict)}
    missing_events = [item for item in events if item.get("id") not in assigned]
    missing_instances = [item for item in instances if item.get("id") not in assigned]
    if not gaps or not (missing_events or missing_instances):
        return blocks

    remaining_gaps = []
    for gap in gaps:
        segments = [(gap["start_min"], gap["end_min"])]
        for block in blocks:
            if block.get("date") != gap.get("date"):
                continue
            start, end = block.get("start_min"), block.get("end_min")
            if type(start) is int and type(end) is int:
                segments = _subtract(segments, start, end)
        remaining_gaps.extend({**gap, "start_min": start, "end_min": end}
                              for start, end in segments if end > start)
    additions = _local_plan(remaining_gaps, missing_events, missing_instances,
                            rest, data, rolling_policy=rolling_policy, assigned_blocks=blocks)
    return [*blocks, *additions]


def _task_slots(event, gaps, occupied, rest, graph, nodes, after=None):
    constraints = _constraints(event)
    node = event.get("nodeId")
    opening = _node_open_window(nodes.get(node, {}))
    deadline = event.get("deadlineText")
    for gap in gaps:
        day = gap["date"]
        if (deadline and day > deadline) or (after and day < after[0]):
            continue
        if date.fromisoformat(day).isoweekday() in constraints.get("blockedWeekdays", []):
            continue
        before = _walk(graph, gap.get("from_node"), node) if node and gap.get("from_node") else 0
        leave = _walk(graph, node, gap.get("to_node")) if node and gap.get("to_node") else 0
        if before is None or leave is None:
            continue
        low = max(gap["start_min"] + before, constraints.get("earliestStartMin", 0),
                  after[1] if after and day == after[0] else 0, opening[0] if opening else 0)
        high = min(gap["end_min"] - leave, constraints.get("latestEndMin", 1440), opening[1] if opening else 1440)
        if low >= high:
            continue
        segments = _subtract([(low, high)], rest["lunchStart"], rest["lunchEnd"])
        qs, qe = rest["quietStart"], rest["quietEnd"]
        if qs < qe:
            segments = _subtract(segments, qs, qe)
        elif qs > qe:
            segments = _subtract(_subtract(segments, qs, 1440), 0, qe)
        for item in [*constraints.get("avoidWindows", []), *occupied]:
            if item.get("date") == day:
                segments = _subtract(segments, item.get("start_min", item.get("startMin")),
                                     item.get("end_min", item.get("endMin")))
        for start, end in segments:
            if end > start:
                yield gap, start, end


def _pack_task(event, slots):
    duration = event["durationMin"]

    def block(gap, start, length):
        return {"date": gap["date"], "gap_id": gap["gap_id"], "start_min": start,
                "end_min": start + length, "event_ref": event["id"]}

    for gap, start, end in slots:
        if end - start >= duration:
            return [block(gap, start, duration)]
    if event.get("splittable") is not True:
        return []
    minimum = _constraints(event)["minChunkMin"]
    # Largest capacities first minimize part count. Reserve the minimum for each tail.
    chosen, capacity = [], 0
    for gap, start, end in sorted(slots, key=lambda slot: slot[1] - slot[2]):
        if end - start < minimum or (len(chosen) + 1) * minimum > duration:
            break
        chosen.append((gap, start, end))
        capacity += end - start
        if capacity >= duration:
            break
    if capacity < duration:
        return []
    result = []
    for gap, start, end in sorted(chosen, key=lambda slot: (slot[0]["date"], slot[1])):
        length = min(end - start, duration - (len(chosen) - len(result) - 1) * minimum)
        result.append(block(gap, start, length))
        duration -= length
    return result


def _local_plan(gaps, events, instances, rest, data, audit_errors=(), rolling_policy=None, assigned_blocks=()):
    event_map = {item["id"]: item for item in events}
    instance_map = {item["id"]: item for item in instances}
    pending = []
    pending.extend((item["id"], item["durationMin"], item.get("timePreference", "any"),
                    item["date"], item.get("ruleId"))
                   for item in instances)
    policy_by_rule = {item["ruleId"]: item for item in (rolling_policy or [])
                      if isinstance(item, dict) and isinstance(item.get("ruleId"), str)}
    for item in instances:
        rule_id = item.get("ruleId")
        if isinstance(rule_id, str) and rule_id not in policy_by_rule:
            rule_data = {"id": rule_id, "title": item.get("title"),
                         "timePreference": item.get("timePreference", "any"),
                         "fixedTime": item.get("fixedTime", False),
                         "notes": item.get("notes", "")}
            policy_by_rule[rule_id] = _rolling_policy([rule_data])[0]
    graph = _graph([(item.get("from"), item.get("to"), item.get("walkMin", 0))
                    for item in data.get("campus_edges", [])])
    placed = []
    placed_by_date = {}
    gaps_by_date = {}
    for gap in gaps:
        gaps_by_date.setdefault(gap["date"], []).append(gap)
    completed = {}
    for block in assigned_blocks:
        ref = block["event_ref"]
        completed[ref] = max(completed.get(ref, ("", 0)), (block["date"], block["end_min"]))
    remaining = dict(event_map)
    while remaining:
        ready = [event for event in remaining.values() if event.get("afterEventRef") not in remaining]
        if not ready:
            break
        for event in ready:
            ref = event["id"]
            remaining.pop(ref)
            dependency = event.get("afterEventRef")
            if dependency and dependency not in completed:
                continue
            slots = list(_task_slots(event, gaps, placed, rest, graph, data.get("campus_nodes", {}),
                                     completed.get(dependency)))
            for block in _pack_task(event, slots):
                placed.append(block)
                placed_by_date.setdefault(block["date"], []).append(block)
                completed[ref] = (block["date"], block["end_min"])
    for ref, duration, preference, deadline, rule_id in pending:
        rule = instance_map.get(ref, {})
        policy = policy_by_rule.get(rule_id, {})
        candidate_gaps = gaps_by_date.get(rule.get("date"), []) if rule else gaps
        preferences = [preference]
        if not rule.get("fixedTime"):
            preferences.extend(item for item in policy.get("fallbackPreferences", [])
                               if item not in preferences)
        for preference_index, selected_preference in enumerate(preferences):
            placed_this_item = False
            for gap in candidate_gaps:
                if deadline and gap["date"] > deadline:
                    continue
                if ref in instance_map and gap["date"] != instance_map[ref]["date"]:
                    continue
                bounds = _preferred_range(gap, selected_preference, rest)
                if bounds is None:
                    continue
                low, high = bounds
                if selected_preference == "evening" and policy.get("fallbackMinStartMin") is not None:
                    low = max(low, policy["fallbackMinStartMin"])
                if preference_index > 0 and policy.get("fallbackMaxEndMin") is not None:
                    high = min(high, policy["fallbackMaxEndMin"])
                source = event_map.get(ref, instance_map.get(ref, {})).get("nodeId")
                if source:
                    before = _walk(graph, gap.get("from_node"), source) if gap.get("from_node") else 0
                    after = _walk(graph, source, gap.get("to_node")) if gap.get("to_node") else 0
                    if before is None or after is None:
                        continue
                    low = max(low, gap["start_min"] + before)
                    high = min(high, gap["end_min"] - after)
                for start in range(low, high - duration + 1, 5):
                    end = start + duration
                    if (_overlaps(start, end, rest["lunchStart"], rest["lunchEnd"])
                            or _quiet_overlap(start, end, rest["quietStart"], rest["quietEnd"])):
                        continue
                    block = {"date": gap["date"], "gap_id": gap["gap_id"], "start_min": start,
                             "end_min": end, "event_ref": ref}
                    day_blocks = placed_by_date.get(block["date"], [])
                    overlap = any(_overlaps(item["start_min"], item["end_min"], start, end)
                                  for item in day_blocks)
                    if not overlap:
                        placed.append(block)
                        placed_by_date.setdefault(block["date"], []).append(block)
                        placed_this_item = True
                        break
                if placed_this_item:
                    break
            if placed_this_item:
                break
    return placed


def _node_open_window(node):
    start = node.get("openStartMin")
    end = node.get("openEndMin")
    opening = node.get("open")
    if isinstance(opening, dict):
        start = opening.get("startMin", opening.get("openStartMin", start))
        end = opening.get("endMin", opening.get("openEndMin", end))
    elif isinstance(opening, str):
        match = re.fullmatch(r"\s*(\d{1,2}):(\d{2})\s*-\s*(\d{1,2}):(\d{2})\s*", opening)
        if match:
            start = int(match.group(1)) * 60 + int(match.group(2))
            end = int(match.group(3)) * 60 + int(match.group(4))
    if type(start) is int and type(end) is int and 0 <= start < 1440 and 0 < end <= 1440 and end > start:
        return start, end
    return None


def audit_schedule(blocks, gaps, events, instances, manual_blocks, courses, campus, rest_rules, data):
    """Audit only plain schedule facts. This function receives no conversation or memory."""
    errors = []
    gap_map = {item["gap_id"]: item for item in gaps}
    event_map = {item["id"]: item for item in events}
    instance_map = {item["id"]: item for item in instances}
    campus_nodes = {node["id"]: node for node in _campus_nodes(campus)}
    if campus_nodes:
        for event in events:
            node_id = event.get("nodeId")
            if (node_id is not None and node_id not in campus_nodes) or event.get("unknownNodeRef"):
                errors.append(_error("UNKNOWN_NODE", "任务引用了未知校园建筑，请澄清建筑或转人工确认", event))
            if event.get("offlineRequired") and node_id is None:
                errors.append(_error("OFFLINE_NODE_REQUIRED", "该线下任务缺少合法校园建筑，请澄清建筑或转人工确认", event))
    graph = _graph([(item.get("from"), item.get("to"), item.get("walkMin", 0))
                    for item in campus.get("edges", []) if isinstance(item, dict)])
    seen = set()
    normalized = []
    for block in blocks:
        if not isinstance(block, dict):
            errors.append(_error("INVALID_INTERVAL", "候选块不是对象"))
            continue
        key = (block.get("event_ref"), block.get("date"), block.get("start_min"), block.get("end_min"))
        if key in seen:
            errors.append(_error("DUPLICATE_BLOCK", "候选块重复", block))
            continue
        seen.add(key)
        start, end = block.get("start_min"), block.get("end_min")
        if (not _date_or_none(block.get("date")) or not isinstance(start, int)
                or not isinstance(end, int) or start < 0 or end <= start or end > 1440):
            errors.append(_error("INVALID_INTERVAL", "时间区间必须是有效的当天分钟范围", block))
            continue
        gap = gap_map.get(block.get("gap_id"))
        if gap is None or block.get("date") != gap.get("date"):
            errors.append(_error("GAP_NOT_FOUND", "候选块引用的空窗不存在", block))
            continue
        if start < gap["start_min"] or end > gap["end_min"]:
            errors.append(_error("OUT_OF_GAP", "候选块超出真实课表可用空窗", block))
        event = event_map.get(block.get("event_ref"))
        instance = instance_map.get(block.get("event_ref"))
        duration = event.get("durationMin") if event else instance.get("durationMin") if instance else None
        if duration is None:
            errors.append(_error("UNKNOWN_EVENT", "候选块引用了不存在的任务或习惯实例", block))
        elif event:
            constraints = _constraints(event)
            if (start < constraints.get("earliestStartMin", 0) or end > constraints.get("latestEndMin", 1440)
                    or date.fromisoformat(block["date"]).isoweekday() in constraints.get("blockedWeekdays", [])):
                errors.append(_error("TIME_WINDOW_VIOLATION", "超出任务时间窗或命中禁排星期", block))
            if any(window["date"] == block["date"] and _overlaps(start, end, window["startMin"], window["endMin"])
                   for window in constraints.get("avoidWindows", [])):
                errors.append(_error("AVOID_WINDOW_VIOLATION", "与临时避让时间重叠", block))
        if duration is not None and end - start != duration and (not event or event.get("splittable") is not True):
            errors.append(_error("INVALID_DURATION", "候选块时长与任务时长不一致", block))
        if event and event.get("deadlineText") and block["date"] > event["deadlineText"]:
            errors.append(_error("HARD_DEADLINE_MISSED", "候选块晚于硬截止日期", block))
        if _overlaps(start, end, rest_rules["lunchStart"], rest_rules["lunchEnd"]):
            errors.append(_error("LUNCH_VIOLATION", "候选块占用午休时段", block))
        if _quiet_overlap(start, end, rest_rules["quietStart"], rest_rules["quietEnd"]):
            errors.append(_error("QUIET_HOURS_VIOLATION", "候选块占用静默时段", block))
        location = event.get("nodeId") if event else None
        if event and location in campus_nodes:
            window = _node_open_window(campus_nodes[location])
            if window and (start < window[0] or end > window[1]):
                errors.append(_error("BUILDING_CLOSED", "排程块落在校园建筑开放时段之外", block))
        if location:
            from_node, to_node = gap.get("from_node"), gap.get("to_node")
            before = _walk(graph, from_node, location) if from_node else 0
            after = _walk(graph, location, to_node) if to_node else 0
            if before is None or after is None or start < gap["start_min"] + before or end > gap["end_min"] - after:
                errors.append(_error("COMMUTE_INSUFFICIENT", "跨楼通勤余量不足", block))
        normalized.append(block)

    parts_by_ref = {}
    finishes = {}
    for fixed in manual_blocks:
        if fixed.get("status") != "bumped" and fixed.get("eventId"):
            ref = fixed["eventId"]
            finishes[ref] = max(finishes.get(ref, ("", 0)), (fixed["date"], fixed["endMin"]))
    for block in normalized:
        ref = block["event_ref"]
        parts_by_ref.setdefault(ref, []).append(block)
        finishes[ref] = max(finishes.get(ref, ("", 0)), (block["date"], block["end_min"]))
    for ref, parts in parts_by_ref.items():
        event = event_map.get(ref)
        if not event:
            continue
        first = min(parts, key=lambda part: (part["date"], part["start_min"]))
        dependency = event.get("afterEventRef")
        after = finishes.get(dependency)
        if dependency and (not after or (first["date"], first["start_min"]) < after):
            errors.append(_error("DEPENDENCY_ORDER_VIOLATION", "必须在前置任务全部结束后开始", first))
        lengths = [part["end_min"] - part["start_min"] for part in parts]
        if sum(lengths) != event["durationMin"]:
            errors.append(_error("INVALID_DURATION", "候选块总时长与任务时长不一致", first))
        if event.get("splittable") is not True:
            if len(parts) > 1 or sum(lengths) < event["durationMin"]:
                errors.append(_error("UNSPLITTABLE_TASK_SPLIT", "不可拆任务必须完整放入一个空窗", first))
        elif len(parts) > 1:
            other = [part for part in normalized if part["event_ref"] != ref] + list(manual_blocks)
            slots = _task_slots(event, gaps, other, rest_rules, graph, campus_nodes, after)
            if min(lengths) < _constraints(event)["minChunkMin"] or any(
                    end - start >= event["durationMin"] for _, start, end in slots):
                errors.append(_error("INVALID_DURATION", "分段过短或存在可整块安排的空窗", first))

    blocks_by_date = {}
    for block in normalized:
        blocks_by_date.setdefault(block["date"], []).append(block)
    for day_blocks in blocks_by_date.values():
        furthest_end = -1
        for block in sorted(day_blocks, key=lambda item: (item["start_min"], item["end_min"])):
            if furthest_end > block["start_min"]:
                errors.append(_error("CANDIDATE_OVERLAP", "候选任务时间重叠", block))
            furthest_end = max(furthest_end, block["end_min"])

    for left in normalized:
        for fixed in manual_blocks:
            if fixed.get("date") == left["date"] and _overlaps(left["start_min"], left["end_min"], fixed.get("startMin", 0), fixed.get("endMin", 0)):
                errors.append(_error("MANUAL_BLOCK_OVERLAP", "候选块与已有手动积木重叠", left))
        for course in courses:
            try:
                is_course_day = date.fromisoformat(left["date"]).isoweekday() in course.get("weekdays", [])
            except ValueError:
                is_course_day = False
            if (left["date"] >= course.get("valid_from", "0001-01-01")
                    and left["date"] <= course.get("valid_to", "9999-12-31")
                    and is_course_day
                    and _overlaps(left["start_min"], left["end_min"], course.get("time", 0), course.get("end_time", course.get("time", 0)))):
                errors.append(_error("COURSE_OVERLAP", "候选块与真实课程重叠", left))
    unique = []
    error_keys = set()
    for item in errors:
        key = (item["code"], item.get("event_ref"), item.get("gap_id"), item.get("date"), item.get("start_min"), item.get("message"))
        if key not in error_keys:
            error_keys.add(key)
            unique.append(item)
    return {"passed": not unique, "errors": unique, "memory_used": False}


def confirm_agent_run(store, run_engine, run_id, owner_device_id):
    with store._write():
        row = store._db.execute("SELECT * FROM v2_runs WHERE id=? AND owner_device_id=?", (run_id, owner_device_id)).fetchone()
        if row is None:
            raise V2Error("not_found", "Run not found", status=404)
        if row["kind"] != "agent_dispatch" or row["status"] != "awaiting_confirm":
            raise V2Error("invalid_transition", "Agent run is not awaiting confirmation", status=409)
        result = json.loads(row["result_json"] or "{}")
        if result.get("clarify_question"):
            raise V2Error("clarify_required", "请先明确操作范围", status=409)
        if not result.get("audit", {}).get("passed"):
            raise V2Error("audit_blocked", "硬约束审计未通过，不能确认落盘", status=409)
        batch_id = uuid4().hex
        before_after = []
        affected_dates = sorted(
            {item["date"] for item in result.get("blocks", [])}
            | {item["date"] for item in result.get("habit_instances", [])}
            | ({result["skip_instance"]["date"]} if result.get("skip_instance") else set())
        )
        campus_id = row["campus_id"]

        if result.get("delete_preview"):
            preview = result["delete_preview"]
            revisions = json.loads(row["snapshot_revisions_json"])
            snapshot = json.loads(row["snapshot_json"])
            affected_dates = sorted({item["date"] for item in preview["items"]["blocks"]})
            for group, entity_type in _DELETE_GROUPS.items():
                for item in preview["items"][group]:
                    entity_id = item["id"]
                    expected = revisions[entity_type].get(entity_id)
                    if expected is None or _entity_revision(store, entity_type, entity_id) != expected:
                        raise V2Error("revision_conflict", "目标已变化，请重新预览", status=409)
                    if group == "habit_rules" and preview["action"] == "pause":
                        rule = {**snapshot[entity_type][entity_id], "status": "paused", "updatedAt": now_iso()}
                        _upsert_rule(store, owner_device_id, campus_id, rule, before_after, batch_id)
                    else:
                        _write_tracked_entity(store, owner_device_id, entity_type, entity_id, campus_id,
                                              None, before_after, batch_id)
                        _restore_habit_table(store, entity_type, entity_id, None)
        elif result.get("skip_instance"):
            instance = result["skip_instance"]
            _upsert_instance(store, row["owner_device_id"], campus_id,
                             {**instance, "status": "skipped"}, before_after, batch_id)
        else:
            for rule in result.get("habit_rules", []):
                _upsert_rule(store, row["owner_device_id"], campus_id, rule, before_after, batch_id)
            for instance in result.get("habit_instances", []):
                _upsert_instance(store, row["owner_device_id"], campus_id, instance, before_after, batch_id)
            for event in result.get("events", []):
                _write_tracked_entity(store, row["owner_device_id"], "unified_event", event["id"], campus_id,
                                      event, before_after, batch_id)
            parts = {}
            for block in result.get("blocks", []):
                parts.setdefault(block["event_ref"], []).append((block["date"], block["start_min"]))
            for block in result.get("blocks", []):
                sequence = sorted(parts[block["event_ref"]])
                index = sequence.index((block["date"], block["start_min"])) + 1
                block_id = _stable(run_id, "scheduled", block["event_ref"], block["date"], block["start_min"])
                event = next((item for item in result.get("events", [])
                              if item.get("id") == block["event_ref"]), None)
                instance = next((item for item in result.get("habit_instances", [])
                                 if item.get("id") == block["event_ref"]), None)
                payload = {"id": block_id, "campusId": campus_id, "date": block["date"],
                           "startMin": block["start_min"], "endMin": block["end_min"],
                           "partIndex": index, "partTotal": len(sequence), "source": "auto", "status": "placed",
                           "eventId": block["event_ref"]}
                if event:
                    payload["title"] = event.get("title", "")
                if instance:
                    payload.update({"title": instance.get("title", "习惯日程"),
                                    "kind": "habit", "ruleId": instance.get("ruleId")})
                _write_tracked_entity(store, row["owner_device_id"], "scheduled_block", block_id, campus_id,
                                      payload, before_after, batch_id)
        store._db.execute(
            "INSERT INTO plan_batches(batch_id,run_id,owner_device_id,campus_id,affected_dates_json,status,created_at) "
            "VALUES(?,?,?,?,?,'applied',?)",
            (batch_id, run_id, row["owner_device_id"], campus_id, canonical_json(affected_dates), now_iso()),
        )
        for entry in before_after:
            store._db.execute(
                "INSERT INTO plan_batch_entities(batch_id,entity_type,entity_id,before_json,after_json) VALUES(?,?,?,?,?)",
                (batch_id, entry["entity_type"], entry["entity_id"], entry["before_json"], entry["after_json"]),
            )
        result["batchId"] = batch_id
        result["summary"] = "已在单个 SQLite 事务中确认排程与长期习惯变更"
        run_engine._set_state_locked(run_id, "succeeded", phase="agent_batch_confirmed",
                                     result=result, step="close")
        _PENDING_PRIVATE.pop(run_id, None)
    return {"run": run_engine.get(run_id, owner_device_id=owner_device_id),
            "batchId": batch_id, "affected_dates": affected_dates}


def undo_plan_batch(store, batch_id, owner_device_id):
    with store._write():
        batch = store._db.execute("SELECT * FROM plan_batches WHERE batch_id=? AND owner_device_id=?",
                                  (batch_id, owner_device_id)).fetchone()
        if batch is None:
            raise V2Error("not_found", "Plan batch not found", status=404)
        if batch["status"] == "undone":
            return {"batchId": batch_id, "status": "undone",
                    "affected_dates": json.loads(batch["affected_dates_json"])}
        rows = store._db.execute("SELECT * FROM plan_batch_entities WHERE batch_id=?", (batch_id,)).fetchall()
        for item in rows:
            after = json.loads(item["after_json"])
            current = store._db.execute("SELECT revision FROM v2_entities WHERE entity_type=? AND entity_id=?",
                                        (item["entity_type"], item["entity_id"])).fetchone()
            if current is None or current["revision"] != after["revision"]:
                raise V2Error("revision_conflict", "撤回前实体已被其他变更修改", status=409,
                              details={"entityType": item["entity_type"], "entityId": item["entity_id"]})
        for item in rows:
            before = json.loads(item["before_json"]) if item["before_json"] else None
            after = json.loads(item["after_json"])
            entity_type, entity_id = item["entity_type"], item["entity_id"]
            if before is None:
                write_run_entity(store, owner_device_id, entity_type, entity_id, batch["campus_id"],
                                 None, expected_revision=after["revision"], deleted=True)
            else:
                write_run_entity(store, owner_device_id, entity_type, entity_id, batch["campus_id"],
                                 before["payload"], expected_revision=after["revision"],
                                 deleted=before["deleted"])
            _restore_habit_table(store, entity_type, entity_id, before)
        store._db.execute("UPDATE plan_batches SET status='undone',undone_at=? WHERE batch_id=?",
                          (now_iso(), batch_id))
        return {"batchId": batch_id, "status": "undone",
                "affected_dates": json.loads(batch["affected_dates_json"])}


def list_plan_batches(store, owner_device_id, campus_id=None, limit=30):
    query = (
        "SELECT b.batch_id,b.run_id,b.campus_id,b.affected_dates_json,b.status,b.created_at, "
        "(SELECT COUNT(*) FROM plan_batch_entities e WHERE e.batch_id=b.batch_id "
        "AND e.entity_type='scheduled_block') AS block_count, r.kind "
        "FROM plan_batches b LEFT JOIN v2_runs r ON r.id=b.run_id "
        "WHERE b.owner_device_id=?"
    )
    values = [owner_device_id]
    if campus_id:
        query += " AND b.campus_id=?"
        values.append(campus_id)
    query += " ORDER BY b.created_at DESC LIMIT ?"
    values.append(limit)
    with store._lock:
        rows = store._db.execute(query, values).fetchall()
    return {"items": [{"batchId": row["batch_id"], "runId": row["run_id"],
                        "campusId": row["campus_id"], "affectedDates": json.loads(row["affected_dates_json"]),
                        "status": row["status"], "createdAt": row["created_at"],
                        "blockCount": row["block_count"], "source": row["kind"] or "agent_dispatch"}
                       for row in rows]}


def habit_rules_list(store, campus_id=None):
    query = "SELECT id,campus_id,title,rule_json,revision,updated_at FROM habit_rules WHERE deleted=0"
    values = ()
    if campus_id:
        query += " AND campus_id=?"
        values = (campus_id,)
    query += " ORDER BY title,id"
    with store._lock:
        rows = store._db.execute(query, values).fetchall()
    return [{"id": row["id"], "campusId": row["campus_id"], "title": row["title"],
             **json.loads(row["rule_json"]), "revision": row["revision"], "updatedAt": row["updated_at"]}
            for row in rows]


def save_habit_rule(store, owner_device_id, campus_id, body, rule_id=None):
    if not isinstance(body, dict):
        raise V2Error("invalid_habit_rule", "习惯规则必须是对象")
    frequency = body.get("frequency", "daily")
    weekdays = body.get("weekdays", list(range(1, 8)) if frequency == "daily" else [1])
    if (not isinstance(body.get("title"), str) or not body["title"].strip()
            or type(body.get("durationMin")) is not int or not 1 <= body["durationMin"] <= 480
            or frequency not in {"daily", "weekly"}
            or not isinstance(weekdays, list) or not weekdays
            or any(type(day) is not int or not 1 <= day <= 7 for day in weekdays)
            or len(set(weekdays)) != len(weekdays)):
        raise V2Error("invalid_habit_rule", "习惯标题、时长、频次或星期列表无效")
    if body.get("timePreference", "any") not in {"morning", "afternoon", "evening", "any"}:
        raise V2Error("invalid_habit_rule", "时段偏好无效")
    if "fixedTime" in body and type(body["fixedTime"]) is not bool:
        raise V2Error("invalid_habit_rule", "fixedTime 必须为布尔值")
    if body.get("status", "active") not in {"active", "paused"}:
        raise V2Error("invalid_habit_rule", "习惯规则状态无效")
    exceptions = body.get("exceptions", [])
    if not isinstance(exceptions, list) or any(not isinstance(item, str) for item in exceptions):
        raise V2Error("invalid_habit_rule", "exceptions 必须为文本列表")
    notes = body.get("notes", "")
    if not isinstance(notes, str) or len(notes) > 500:
        raise V2Error("invalid_habit_rule", "notes 必须为不超过 500 字的文本")
    notes, _private_credentials = redact_credentials(notes)
    start_date = body.get("startDate", date.today().isoformat())
    end_date = body.get("endDate")
    if not _date_or_none(start_date) or (end_date is not None and not _date_or_none(end_date)):
        raise V2Error("invalid_habit_rule", "习惯生效日期无效")
    if end_date and end_date < start_date:
        raise V2Error("invalid_habit_rule", "习惯结束日期早于开始日期")
    source = {**body, "id": rule_id or body.get("id") or uuid4().hex, "campusId": campus_id,
              "status": body.get("status", "active"), "createdAt": body.get("createdAt", now_iso()),
              "updatedAt": now_iso()}
    normalized = _normalize_structure({"tasks": [], "habit_rules": [source]}, source["id"],
                                      {"date": body.get("startDate", date.today().isoformat()), "campus_id": campus_id})["habit_rules"]
    if not normalized:
        raise V2Error("invalid_habit_rule", "习惯规则字段无效")
    rule = normalized[0]
    rule["id"] = source["id"]
    rule["campusId"] = campus_id
    rule["createdAt"] = source["createdAt"]
    rule["frequency"] = frequency
    if source.get("status") in {"active", "paused"}:
        rule["status"] = source["status"]
    rule["startDate"] = start_date
    rule["endDate"] = end_date
    rule["notes"] = notes
    with store._write():
        _upsert_rule(store, owner_device_id, campus_id, rule, [], None)
    return rule


def delete_habit_rule(store, owner_device_id, rule_id):
    with store._write():
        row = store._db.execute("SELECT campus_id,rule_json FROM habit_rules WHERE id=? AND deleted=0", (rule_id,)).fetchone()
        if row is None:
            raise V2Error("not_found", "Habit rule not found", status=404)
        payload = json.loads(row["rule_json"])
        write_run_entity(store, owner_device_id, "habit_rule", rule_id, row["campus_id"], None,
                         expected_revision=_entity_revision(store, "habit_rule", rule_id), deleted=True)
        store._db.execute("UPDATE habit_rules SET revision=revision+1,deleted=1,updated_at=? WHERE id=?", (now_iso(), rule_id))
        return payload


def roll_habit_instances(store, owner_device_id, campus_id, start_date, days=7,
                         end_date=None, cover_course_term=False):
    if not _date_or_none(start_date):
        raise V2Error("invalid_date", "date 必须使用 YYYY-MM-DD") from None
    start = date.fromisoformat(start_date)
    if type(cover_course_term) is not bool:
        raise V2Error("invalid_horizon", "coverCourseTerm 必须为布尔值")
    if end_date is not None and not _date_or_none(end_date):
        raise V2Error("invalid_date", "endDate 必须使用 YYYY-MM-DD")
    if end_date is not None and cover_course_term:
        raise V2Error("invalid_horizon", "endDate 与 coverCourseTerm 只能选择一项")
    if end_date is not None:
        days = (date.fromisoformat(end_date) - start).days + 1
    elif cover_course_term:
        days = _campus_course_term(store, campus_id, start_date)["suggestedTermDays"]
    if type(days) is not int or not 1 <= days <= 365:
        raise V2Error("invalid_days", "days 必须为 1 至 365")
    rules = habit_rules_list(store, campus_id)
    created = []
    with store._write():
        for rule in rules:
            if rule.get("status") != "active":
                continue
            for offset in range(days):
                current = start + timedelta(days=offset)
                if (current.isoweekday() not in rule.get("weekdays", [])
                        or current.isoformat() < rule.get("startDate", "0001-01-01")
                        or (rule.get("endDate") and current.isoformat() > rule["endDate"])
                        or current.isoformat() in rule.get("exceptions", [])):
                    continue
                instance_id = _stable(rule["id"], current.isoformat())
                rule_campus_id = rule.get("campusId")
                payload = {"id": instance_id, "ruleId": rule["id"], "campusId": rule_campus_id,
                           "date": current.isoformat(), "status": "planned"}
                existing = store._db.execute("SELECT status FROM habit_instances WHERE rule_id=? AND date=?",
                                             (rule["id"], current.isoformat())).fetchone()
                if existing:
                    continue
                _upsert_instance(store, owner_device_id, rule_campus_id, payload, [], None)
                created.append(payload)
    return {"items": created, "count": len(created)}


def update_habit_instance(store, owner_device_id, rule_id, instance_date, status):
    if not _date_or_none(instance_date):
        raise V2Error("invalid_date", "date 必须使用 YYYY-MM-DD")
    if not isinstance(status, str) or status not in {"planned", "done", "skipped"}:
        raise V2Error("invalid_status", "习惯实例状态无效")
    with store._write():
        rule = store._db.execute(
            "SELECT campus_id,rule_json FROM habit_rules WHERE id=? AND deleted=0", (rule_id,),
        ).fetchone()
        if rule is None:
            raise V2Error("not_found", "Habit rule not found", status=404)
        instance_id = _stable(rule_id, instance_date)
        existing = store._db.execute(
            "SELECT payload_json FROM habit_instances WHERE rule_id=? AND date=?",
            (rule_id, instance_date),
        ).fetchone()
        if existing:
            payload = json.loads(existing["payload_json"])
            if payload["status"] == status:
                return payload
        else:
            rule_data = json.loads(rule["rule_json"])
            scheduled_date = date.fromisoformat(instance_date)
            if (rule_data.get("status") != "active"
                    or scheduled_date.isoweekday() not in rule_data.get("weekdays", [])
                    or instance_date < rule_data.get("startDate", "0001-01-01")
                    or (rule_data.get("endDate") and instance_date > rule_data["endDate"])
                    or instance_date in rule_data.get("exceptions", [])):
                raise V2Error("habit_not_scheduled", "该日期不属于此习惯规则的有效计划日", status=409)
            payload = {"id": instance_id, "ruleId": rule_id, "campusId": rule["campus_id"],
                       "date": instance_date, "status": status}
        payload["status"] = status
        _upsert_instance(store, owner_device_id, rule["campus_id"], payload, [], None)
        return payload


def _upsert_rule(store, actor, campus_id, rule, tracker, batch_id):
    rule_id = rule["id"]
    _write_tracked_entity(store, actor, "habit_rule", rule_id, campus_id, rule, tracker, batch_id)
    store._db.execute("INSERT INTO habit_rules(id,campus_id,title,rule_json,revision,deleted,updated_at) VALUES(?,?,?,?,?,0,?) "
                      "ON CONFLICT(id) DO UPDATE SET campus_id=excluded.campus_id,title=excluded.title,rule_json=excluded.rule_json,revision=excluded.revision,deleted=0,updated_at=excluded.updated_at",
                      (rule_id, campus_id, rule["title"], canonical_json(rule), _entity_revision(store, "habit_rule", rule_id), now_iso()))


def _upsert_instance(store, actor, campus_id, instance, tracker, batch_id):
    rule_id, day, instance_id = instance["ruleId"], instance["date"], instance["id"]
    payload = {key: instance[key] for key in ("id", "ruleId", "campusId", "date", "status")}
    _write_tracked_entity(store, actor, "habit_instance", instance_id, campus_id, payload, tracker, batch_id)
    store._db.execute("INSERT INTO habit_instances(rule_id,date,campus_id,instance_id,status,payload_json,revision,updated_at) "
                      "VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(rule_id,date) DO UPDATE SET campus_id=excluded.campus_id,instance_id=excluded.instance_id,status=excluded.status,payload_json=excluded.payload_json,revision=excluded.revision,updated_at=excluded.updated_at",
                      (rule_id, day, campus_id, instance_id, payload["status"], canonical_json(payload),
                       _entity_revision(store, "habit_instance", instance_id), now_iso()))


def _write_tracked_entity(store, actor, entity_type, entity_id, campus_id, payload, tracker, batch_id):
    existing = store._db.execute("SELECT revision,payload_json,deleted FROM v2_entities WHERE entity_type=? AND entity_id=?",
                                 (entity_type, entity_id)).fetchone()
    before = None if existing is None else {"revision": existing["revision"], "deleted": bool(existing["deleted"]),
                                            "payload": json.loads(existing["payload_json"]) if existing["payload_json"] else None}
    expected = existing["revision"] if existing else 0
    write_run_entity(store, actor, entity_type, entity_id, campus_id, payload, expected_revision=expected, deleted=payload is None)
    after_row = store._db.execute("SELECT revision,payload_json,deleted FROM v2_entities WHERE entity_type=? AND entity_id=?",
                                 (entity_type, entity_id)).fetchone()
    after = {"revision": after_row["revision"], "deleted": bool(after_row["deleted"]),
             "payload": json.loads(after_row["payload_json"]) if after_row["payload_json"] else None}
    if tracker is not None:
        tracker.append({"entity_type": entity_type, "entity_id": entity_id,
                        "before_json": None if before is None else canonical_json(before),
                        "after_json": canonical_json(after)})


def _restore_habit_table(store, entity_type, entity_id, before):
    revision = _entity_revision(store, entity_type, entity_id)
    if entity_type == "habit_rule":
        if before is None or before["deleted"]:
            store._db.execute("UPDATE habit_rules SET deleted=1,updated_at=? WHERE id=?", (now_iso(), entity_id))
        else:
            payload = before["payload"]
            store._db.execute("INSERT INTO habit_rules(id,campus_id,title,rule_json,revision,deleted,updated_at) VALUES(?,?,?,?,?,0,?) "
                              "ON CONFLICT(id) DO UPDATE SET campus_id=excluded.campus_id,title=excluded.title,rule_json=excluded.rule_json,revision=excluded.revision,deleted=0,updated_at=excluded.updated_at",
                              (entity_id, payload.get("campusId"), payload.get("title", ""), canonical_json(payload),
                               revision, now_iso()))
    if entity_type == "habit_instance":
        if before is None or before["deleted"]:
            store._db.execute("DELETE FROM habit_instances WHERE instance_id=?", (entity_id,))
        else:
            payload = before["payload"]
            store._db.execute("INSERT INTO habit_instances(rule_id,date,campus_id,instance_id,status,payload_json,revision,updated_at) VALUES(?,?,?,?,?,?,?,?) "
                              "ON CONFLICT(rule_id,date) DO UPDATE SET campus_id=excluded.campus_id,instance_id=excluded.instance_id,status=excluded.status,payload_json=excluded.payload_json,revision=excluded.revision,updated_at=excluded.updated_at",
                              (payload["ruleId"], payload["date"], payload.get("campusId"), entity_id,
                               payload["status"], canonical_json(payload), revision, now_iso()))


def _resolve_skip(snapshot, run_id, data, text):
    rules = snapshot.get("habit_rule", {})
    title_hint = re.sub(r".*?今天.{0,8}(?:跳过|不做|略过)", "", text).strip(" ，,。")
    title_hint = re.sub(r"(?:今天)?(?:跳过|不做|略过)", "", title_hint).strip()
    match = next((rule for rule in rules.values() if isinstance(rule, dict)
                  and (not title_hint or title_hint in rule.get("title", "") or rule.get("title", "") in text)), None)
    if not match:
        return None
    day = data["date"]
    return {"id": _stable(match["id"], day), "ruleId": match["id"],
            "campusId": match.get("campusId"), "date": day, "status": "skipped"}


def _graph(edges):
    graph = {}
    for left, right, minutes in edges:
        if not isinstance(left, str) or not isinstance(right, str) or type(minutes) is not int or minutes < 0:
            continue
        graph.setdefault(left, {})[right] = min(minutes, graph.get(left, {}).get(right, minutes))
        graph.setdefault(right, {})[left] = min(minutes, graph.get(right, {}).get(left, minutes))
    return graph


def _walk(graph, source, target):
    if source == target:
        return 0
    if source not in graph or target not in graph:
        return None
    distances = {source: 0}
    pending = set(graph)
    while pending:
        current = min((node for node in pending if node in distances),
                      key=lambda node: distances[node], default=None)
        if current is None:
            return None
        pending.remove(current)
        if current == target:
            return distances[current]
        for neighbor, weight in graph[current].items():
            candidate = distances[current] + weight
            if candidate < distances.get(neighbor, float("inf")):
                distances[neighbor] = candidate
    return None


def _node_id(nodes, place):
    if not place:
        return None
    node = next((item for item in nodes if isinstance(item, dict) and
                 (item.get("id") == place or item.get("name") == place or item.get("code") == place or place in item.get("aliases", []))), None)
    return node.get("id") if node else None


def _subtract(segments, start, end):
    if not isinstance(start, int) or not isinstance(end, int) or end <= start:
        return segments
    result = []
    for left, right in segments:
        if end <= left or start >= right:
            result.append((left, right))
        else:
            if left < start:
                result.append((left, start))
            if end < right:
                result.append((end, right))
    return result


def _preferred_range(gap, preference, rest):
    ranges = {"morning": (480, rest["lunchStart"]),
              "afternoon": (rest["lunchEnd"], 1020),
              "evening": (1020, 1380), "any": (480, 1380)}
    preferred_start, preferred_end = ranges.get(preference, ranges["any"])
    start, end = max(gap["start_min"], preferred_start), min(gap["end_min"], preferred_end)
    return (start, end) if end > start else None


def _clock(value, fallback):
    if not isinstance(value, str) or not re.fullmatch(r"\d{2}:\d{2}", value):
        return fallback
    hours, minutes = map(int, value.split(":"))
    return hours * 60 + minutes if hours < 24 and minutes < 60 else fallback


def _quiet_overlap(start, end, quiet_start, quiet_end):
    if quiet_start == quiet_end:
        return False
    if quiet_start < quiet_end:
        return _overlaps(start, end, quiet_start, quiet_end)
    return _overlaps(start, end, quiet_start, 1440) or _overlaps(start, end, 0, quiet_end)


def _overlaps(first_start, first_end, second_start, second_end):
    return isinstance(first_start, int) and isinstance(first_end, int) and isinstance(second_start, int) and isinstance(second_end, int) and max(first_start, second_start) < min(first_end, second_end)


def _error(code, message, block=None):
    item = {"code": code, "message": message}
    if isinstance(block, dict):
        for source, target in (("event_ref", "event_ref"), ("gap_id", "gap_id"), ("date", "date"),
                               ("start_min", "start_min"), ("end_min", "end_min")):
            if source in block:
                item[target] = block[source]
    return item


def _date_or_none(value):
    try:
        return isinstance(value, str) and date.fromisoformat(value).isoformat() == value
    except ValueError:
        return False


def _text(value, limit):
    return value.strip()[:limit] if isinstance(value, str) else ""


def _string_list(value):
    return [item[:300] for item in value[:32] if isinstance(item, str)] if isinstance(value, list) else []


def _stable(*values):
    return uuid5(NAMESPACE_URL, ":".join(str(value) for value in values)).hex


def _safe_diagnostic(error):
    message, _private_credentials = redact_credentials(str(error))
    return message[:200] if message else "LLM 请求失败或返回内容无效"


def _entity_revision(store, entity_type, entity_id):
    row = store._db.execute("SELECT revision FROM v2_entities WHERE entity_type=? AND entity_id=?",
                            (entity_type, entity_id)).fetchone()
    return row["revision"] if row else 0
