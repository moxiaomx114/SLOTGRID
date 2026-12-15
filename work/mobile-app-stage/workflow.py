"""一次行程规划的受理、委派、审核与交付。时间、权限、调用预算由宿主控制。"""

from copy import deepcopy
from typing import Any, Callable
from threading import Event, Lock
from time import monotonic

from sandbox import ToolCancelled, ToolDenied, ToolError, ToolTimeout, call_tool
from roles import authorize_tool
from roles import ROLE_PROMPTS, validate_role_output
from intent import request_chat_json, redact_secrets
from mobility import suggest_bike_recovery


class CancelToken:
    """Thread-safe, one-shot cancellation signal shared by UI, workflow and tools."""

    def __init__(self):
        self._event = Event()
        self._lock = Lock()
        self._reason = None
        self._callbacks = []

    @property
    def cancelled(self):
        return self._event.is_set()

    @property
    def reason(self):
        with self._lock:
            return self._reason

    def cancel(self, reason="用户主动停止规划"):
        with self._lock:
            if self._event.is_set():
                return False
            self._reason = reason
            self._event.set()
            callbacks = tuple(self._callbacks)
            self._callbacks.clear()
        for callback in callbacks:
            callback()
        return True

    def add_callback(self, callback):
        with self._lock:
            if not self._event.is_set():
                self._callbacks.append(callback)
                return
        callback()

    def throw_if_cancelled(self):
        if self.cancelled:
            raise ToolCancelled(self.reason)


def clock(minute):
    return f"{minute // 60:02d}:{minute % 60:02d}"


def parse_clock(value):
    try:
        left, right = value.strip().split(":")
        hour, minute = int(left), int(right)
        if len(right) != 2 or not 0 <= hour < 24 or not 0 <= minute < 60:
            raise ValueError
        return hour * 60 + minute
    except (ValueError, AttributeError):
        raise ValueError("请用 HH:MM 输入时间，例如 11:45。") from None


def _constraints_from_snapshot(snapshot):
    if snapshot["closed"]:
        raise ValueError("该行程已经关闭，可查看历史记录或新建行程。")
    fields = ("start", "now", "goal", "deadline", "tasks", "edges")
    return snapshot, {key: snapshot[key] for key in fields}


def collect_constraints(store, trip_id):
    """信息员按任务编号取得带来源的当前版本，只把计算所需的事实交给执行层。"""
    return _constraints_from_snapshot(store.snapshot(trip_id))


def _execute_plan(snapshot, constraints, emit, current_snapshot, started, expires,
                  metrics, fault=None, cancel_token=None):
    revision = snapshot["revision"]

    def record(role, event, **details):
        emit(role, event, {"revision": revision, **details})

    def invoke(role, name, context, candidate=None):
        check_active()
        authorize_tool(role, name)
        for attempt in (1, 2):
            remaining = expires - monotonic()
            if remaining <= 0 or metrics["tool_calls"] >= 5:
                raise ToolError("本次规划已达到总耗时或工具调用上限。")
            metrics["tool_calls"] += 1
            record(role, "工具调用", tool=name, attempt=attempt)
            try:
                check_active()
                if cancel_token is None:
                    return call_tool(name, context, candidate, timeout=min(4, remaining))
                return call_tool(name, context, candidate, timeout=min(4, remaining),
                                 cancel_token=cancel_token)
            except ToolCancelled:
                raise
            except ToolTimeout as error:
                record(role, "工具超时", tool=name, detail=str(error))
                if attempt == 2:
                    raise

    def finish(result):
        metrics["elapsed_ms"] = round(1000 * (monotonic() - started), 2)
        result = {**result, "metrics": metrics}
        event = "交付" if result["status"] == "ok" else "转人工"
        record("行程管家", event, result=result)
        return result

    def check_active():
        if cancel_token is not None:
            cancel_token.throw_if_cancelled()
        if current_snapshot is not None:
            current = current_snapshot()
            if current["closed"] or current["revision"] != revision:
                raise _StaleRevision

    class _StaleRevision(Exception):
        pass

    def cancelled_result():
        reason = cancel_token.reason if cancel_token is not None else "用户主动停止规划"
        metrics["elapsed_ms"] = round(1000 * (monotonic() - started), 2)
        result = {"status": "cancelled", "handoff": True, "reason": reason,
                  "arrival": None, "stops": [], "skipped": [], "advice": [], "metrics": metrics}
        detail = {"revision": revision, "reason": reason, "metrics": dict(metrics)}
        if current_snapshot is not None:
            current = current_snapshot()
            if current["closed"] or current["revision"] != revision:
                detail["stale_revision"] = True
        emit("行程管家", "主动停止", detail)
        return result

    def stop(reason):
        return finish({"status": "handoff", "reason": reason, "arrival": None,
                       "stops": [], "skipped": [], "advice": []})

    record("校园信息员", "回传有效约束", start=snapshot["start"], now=snapshot["now"],
           goal=snapshot["goal"], deadline=snapshot["deadline"], tasks=snapshot["tasks"],
           done=snapshot["done"], sources=snapshot["sources"], edges=snapshot["edges"])
    try:
        for round_number in (1, 2):
            check_active()
            metrics["rounds"] = round_number
            record("行程管家", "委派路线规划", recipient="路线规划员", round=round_number)
            context = constraints
            if fault == "omit_queue" and round_number == 1:
                context = deepcopy(constraints)
                for task in context["tasks"]:
                    task["queue"] = 0
                record("路线规划员", "固定测试故障", detail="本轮向规划工具提供遗漏排队时长的输入")
            candidate = invoke("路线规划员", "plan", context)
            record("路线规划员", "回传候选", candidate=candidate)
            record("行程管家", "委派审核", recipient="行程审核员")
            issues = invoke("行程审核员", "audit", constraints, candidate)
            if not issues:
                record("行程审核员", "审核通过", round=round_number)
                check_active()
                return finish(candidate)
            record("行程审核员", "审核退回", issues=issues)
            if round_number == 1:
                record("行程管家", "要求返工", recipient="路线规划员", issues=issues)
        return stop("两轮审核仍有冲突，请确认原始资料：" + "；".join(issues))
    except ToolCancelled:
        return cancelled_result()
    except _StaleRevision:
        return stop("规划期间行程信息已更新，请按最新进度重新规划。")
    except (ToolDenied, ToolTimeout, ToolError) as error:
        record("行程管家", "工具错误", detail=str(error))
        return stop(f"工具未能完成核验，请检查后重试。{error}")


def _execute_llm(snapshot, constraints, emit, current_snapshot, started, expires, metrics, fault, cancel_token):
    revision = snapshot["revision"]
    def record(role, event, **details):
        emit(role, event, redact_secrets({"revision": revision, **details}))
    def check_revision():
        if cancel_token is not None:
            cancel_token.throw_if_cancelled()
        if current_snapshot is not None:
            current = current_snapshot()
            if current["closed"] or current["revision"] != revision:
                raise ValueError("trip revision changed during planning")
    def call(role, payload):
        contract_error = None
        while True:
            if cancel_token is not None:
                cancel_token.throw_if_cancelled()
            if metrics["model_calls"] >= 6 or monotonic() >= expires:
                raise ValueError("model call budget or workflow deadline exceeded")
            metrics["model_calls"] += 1
            prompt = ROLE_PROMPTS[role]
            if contract_error is not None:
                prompt += f"\n上一次输出违反角色 JSON 契约，错误说明：{contract_error}。请仅修正该错误并重新输出完整 JSON 对象。"
            value, meta = request_chat_json(prompt, payload,
                timeout=min(12, expires - monotonic()), cancel_token=cancel_token)
            metrics["prompt_tokens"] += meta["prompt_tokens"]
            metrics["completion_tokens"] += meta["completion_tokens"]
            metrics["cost"] = round(metrics["cost"] + meta["cost_usd"], 6)
            try:
                validate_role_output(role, value)
            except ValueError as error:
                if metrics["model_calls"] >= 6 or contract_error is not None:
                    raise
                contract_error = str(error)
                continue
            record(role, "角色模型调用", **meta,
                   input_summary="脱敏结构化任务摘要", output_summary="符合角色 JSON 契约")
            return value
    def tool(role, name, context, candidate=None):
        check_revision()
        authorize_tool(role, name)
        if metrics["tool_calls"] >= 5 or monotonic() >= expires:
            raise ValueError("tool call budget or workflow deadline exceeded")
        metrics["tool_calls"] += 1
        record(role, "工具调用", tool=name, attempt=1)
        return call_tool(name, context, candidate, timeout=min(4, expires-monotonic()), cancel_token=cancel_token)
    def finish(result):
        metrics["elapsed_ms"] = round(1000 * (monotonic()-started), 2)
        result["metrics"] = metrics
        record("行程管家", "交付" if result["status"] == "ok" else "转人工", result=result)
        return result
    try:
        call("行程管家", {"task_summary": {k: snapshot[k] for k in ("start", "now", "goal", "deadline")}, "request": "受理并委派规划"})
        info = call("校园信息员", {"facts": constraints})
        if not info["ready"]:
            raise ValueError("information role reported unresolved facts")
        record("校园信息员", "回传有效约束", start=snapshot["start"], now=snapshot["now"],
               goal=snapshot["goal"], deadline=snapshot["deadline"], tasks=snapshot["tasks"],
               done=snapshot["done"], sources=snapshot["sources"], edges=snapshot["edges"])
        issues = []
        candidate = None
        for round_number in (1, 2):
            check_revision()
            metrics["rounds"] = round_number
            record("行程管家", "委派路线规划", recipient="路线规划员", round=round_number)
            context = constraints
            if fault == "omit_queue" and round_number == 1:
                context = deepcopy(constraints)
                for task in context["tasks"]:
                    task["queue"] = 0
                record("路线规划员", "固定测试故障", detail="本轮向规划工具提供遗漏排队时长的输入")
            elif round_number > 1:
                context = constraints
            candidate = tool("路线规划员", "plan", context)
            record("路线规划员", "回传候选", candidate=candidate)
            plan_note = call("路线规划员", {"constraints": context, "brief": info["brief"], "rework_issues": issues, "plan_result": candidate})
            if plan_note["supplemental_advice"]:
                candidate["advice"] = list(candidate["advice"]) + plan_note["supplemental_advice"]
            record("行程管家", "委派审核", recipient="行程审核员", round=round_number)
            deterministic = tool("行程审核员", "audit", constraints, candidate)
            review = call("行程审核员", {"constraints": constraints, "candidate": candidate, "audit_errors": deterministic})
            issues = list(dict.fromkeys([*deterministic, *review["issues"]]))
            if deterministic:
                review["verdict"] = "rework" if round_number == 1 else "handoff"
            if candidate.get("status") == "handoff" and not deterministic and review["verdict"] in {"pass", "handoff"}:
                check_revision()
                record("行程审核员", "审核通过", round=round_number, verdict=review["verdict"])
                return finish(candidate)
            if review["verdict"] == "pass" and not deterministic:
                check_revision()
                record("行程审核员", "审核通过", round=round_number)
                return finish(candidate)
            record("行程审核员", "审核退回", round=round_number, issues=issues)
            if round_number == 1 and review["verdict"] != "handoff":
                record("行程管家", "要求返工", issues=issues, recipient="路线规划员")
                continue
            return finish({"status": "handoff", "reason": "审核未通过：" + "；".join(issues), "arrival": None, "stops": [], "skipped": [], "advice": []})
        return finish({"status": "handoff", "reason": "审核未通过", "arrival": None, "stops": [], "skipped": [], "advice": []})
    except Exception as error:
        if isinstance(error, ToolCancelled):
            metrics["elapsed_ms"] = round(1000 * (monotonic()-started), 2)
            return {"status": "cancelled", "handoff": True, "reason": cancel_token.reason if cancel_token else "cancelled",
                    "arrival": None, "stops": [], "skipped": [], "advice": [], "metrics": metrics}
        record("行程管家", "模型错误", detail=redact_secrets(str(error)))
        return finish({"status": "handoff", "reason": "模型规划未能可靠完成，请转人工复核。", "arrival": None, "stops": [], "skipped": [], "advice": []})


def run_trip(store, trip_id, *, fault=None, cancel_token=None, mode="rules",
             event_callback: Callable[[dict[str, Any]], None] | None = None):
    """返回经过审核的行程或明确接管原因。fault 仅用于固定评测。"""
    if fault not in (None, "omit_queue"):
        raise ValueError("未知测试场景")
    if mode not in ("rules", "llm-role"):
        raise ValueError("unknown planning mode")
    started = monotonic()
    expires = started + (45 if mode == "llm-role" else 12)
    metrics = {"tool_calls": 0, "rounds": 0, "model_calls": 0, "prompt_tokens": 0, "completion_tokens": 0, "cost": 0}
    if cancel_token is None or not cancel_token.cancelled:
        store.log(trip_id, "行程管家", "委派信息整理", {"recipient": "校园信息员"})
    snapshot, constraints = collect_constraints(store, trip_id)

    def emit(role, event, detail):
        store.log(trip_id, role, event, detail)
        if event_callback is not None:
            event_callback({"actor": role, "phase": event, "payload": detail})

    if mode == "llm-role":
        result = _execute_llm(snapshot, constraints, emit, lambda: store.snapshot(trip_id), started, expires, metrics, fault, cancel_token)
    else:
        result = _execute_plan(snapshot, constraints, emit, lambda: store.snapshot(trip_id),
                               started, expires, metrics, fault, cancel_token)
    return _append_recovery(snapshot, result, store.get_mobility_settings())


def preview_snapshot(snapshot, *, cancel_token=None, mode="rules",
                     event_callback: Callable[[dict[str, Any]], None] | None = None):
    """为尚未保存的行程快照规划行程，不写入持久化日志。"""
    started = monotonic()
    if mode not in ("rules", "llm-role"):
        raise ValueError("unknown planning mode")
    expires = started + (45 if mode == "llm-role" else 12)
    metrics = {"tool_calls": 0, "rounds": 0, "model_calls": 0, "prompt_tokens": 0, "completion_tokens": 0, "cost": 0}
    snapshot, constraints = _constraints_from_snapshot(deepcopy(snapshot))

    def discard_event(role, event, detail):
        if event_callback is not None:
            event_callback({"actor": role, "phase": event, "payload": detail})

    if mode == "llm-role":
        result = _execute_llm(snapshot, constraints, discard_event, None, started, expires, metrics, None, cancel_token)
    else:
        result = _execute_plan(snapshot, constraints, discard_event, None,
                               started, expires, metrics, cancel_token=cancel_token)
    return _append_recovery(snapshot, result, {})


def _append_recovery(snapshot, result, mobility_settings):
    options = suggest_bike_recovery(
        snapshot, result, current_mode=mobility_settings.get("mode", "walk"),
        blocked_edges=mobility_settings.get("blocked_edges", ()))
    if not options:
        return result
    updated = dict(result)
    updated["recovery_options"] = options
    updated["advice"] = [*result.get("advice", ()), options[0]["summary"]]
    return updated


def format_card(snapshot, result):
    label = {task["id"]: task["label"] for task in snapshot["tasks"]}
    heading = f"{snapshot['date']}   {snapshot['start']} → {snapshot['goal']}"
    if result["status"] == "cancelled":
        return f"{heading}\n\n已主动停止\n{result.get('reason', '用户主动停止规划')}"
    if result["status"] == "handoff":
        return f"{heading}\n\n需要你决定\n{result['reason']}"
    arrival = result["arrival"]
    lines = [heading, f"预计 {clock(arrival)} 到教室，最晚 {clock(snapshot['deadline'])} 到。",
             f"到达余量 {snapshot['deadline'] - arrival} 分钟", ""]
    for stop in result["stops"]:
        lines.append(f"{clock(stop['arrival'])} 到{stop['place']} · {label[stop['id']]}\n"
                     f"    {clock(stop['begin'])} 开始，{clock(stop['end'])} 离开")
    lines.append(f"{clock(arrival)} 到{snapshot['goal']}")
    if result["skipped"]:
        lines.append("\n本次暂缓：" + "、".join(label[key] for key in result["skipped"]))
    if result["advice"]:
        lines.extend(["", *result["advice"]])
    return "\n".join(lines)
