"""V2.6 envelope validation and transactional SQLite sync operations."""

from __future__ import annotations

from datetime import date, datetime, timezone
import hashlib
import json
import math
import re
from typing import Any
from uuid import uuid4
from contextlib import nullcontext


ENTITY_TYPES = frozenset({
    "campus_v2", "course_catalog", "day_override", "rest_rules", "unified_event",
    "scheduled_block", "episodic_sample", "l3_memory", "policy_version",
    "run_summary", "habit_rule", "habit_instance",
})
IMMUTABLE_TYPES = frozenset({"episodic_sample"})
RUN_KINDS = frozenset({"weekly_whatif", "sandbox_ingest", "group_collab", "shadow_evolution", "benchmark", "agent_dispatch"})
RUN_STATUSES = frozenset({
    "queued", "running", "awaiting_confirm", "awaiting_handoff", "cancelling",
    "succeeded", "failed", "stopped", "rejected", "audit_blocked",
})
RUN_STEPS = ("accept", "plan", "execute", "audit", "rework", "deliver", "close")
MAX_CHANGE_BYTES = 262_144
MAX_BATCH_CHANGES = 100
MAX_REQUEST_BYTES = 1_048_576
_SOURCE_SECRET = re.compile(
    r"(?:取件码|取货码|验证码|提货码|柜门密码|明文凭据|凭据\s*[:：=]|取件\s*[:：=#-]\s*[A-Z0-9]{4,}|"
    r"密码\s*[:：=]|(?:pickup(?:\s*code)?|verification\s*code|access\s*code)\s*[:：=]\s*[\w-]{4,}|"
    r"(?:code|credential)\s*[:：=]\s*[\w-]{4,})",
    re.IGNORECASE,
)
_PROTOTYPE_KEY = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,99}$")
_CLOCK = re.compile(r"^(?:[01]\d|2[0-3]):[0-5]\d$")
_ENTITY_LABELS = {
    "campus_v2": "校区拓扑",
    "course_catalog": "课程表",
    "day_override": "调休课表",
    "rest_rules": "作息规则",
    "unified_event": "待办事件",
    "scheduled_block": "日程时间块",
    "episodic_sample": "情景样本",
    "l3_memory": "L3 记忆",
    "policy_version": "策略版本",
    "run_summary": "规划运行摘要",
    "habit_rule": "习惯规则",
    "habit_instance": "习惯打卡",
}


def _entity_label(entity_type: str) -> str:
    return _ENTITY_LABELS.get(entity_type, entity_type)


def _payload_title(payload: Any) -> str:
    if not isinstance(payload, dict):
        return ""
    for key in ("title", "name", "topicKey", "date"):
        value = payload.get(key)
        if isinstance(value, str) and value.strip():
            text = value.strip()
            return text[:18] + "…" if len(text) > 18 else text
    return ""


def _history_summary(action: str, entity_type: str, payload: Any = None) -> str:
    label = _entity_label(entity_type)
    title = _payload_title(payload)
    suffix = f"（{title}）" if title else ""
    if action == "create":
        return f"新建{label}{suffix}"
    if action == "update":
        return f"更新{label}{suffix}"
    if action == "delete":
        return f"删除{label}{suffix}"
    if action == "auto_merged":
        return f"自动合并覆盖旧版（{label}）"
    if action == "auto_merged_overwritten":
        return f"自动合并保留新版（{label}）"
    if action == "rollback":
        return f"回退{label}{suffix}"
    return f"变更{label}{suffix}"


def _parse_utc_timestamp(value: str | None) -> datetime:
    if not isinstance(value, str) or not value:
        return datetime.min.replace(tzinfo=timezone.utc)
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return datetime.min.replace(tzinfo=timezone.utc)
    if parsed.tzinfo is None:
        return parsed.replace(tzinfo=timezone.utc)
    return parsed.astimezone(timezone.utc)


def _record_entity_history(
    db,
    *,
    seq: int,
    entity_type: str,
    entity_id: str,
    campus_id: str | None,
    actor_device_id: str,
    action: str,
    prev_revision: int,
    new_revision: int,
    prev_payload_json: str | None,
    prev_deleted: int,
    new_payload_json: str | None,
    new_deleted: int,
    summary: str,
    reverts_history_id: str | None = None,
    batch_id: str | None = None,
    created_at: str | None = None,
) -> str:
    history_id = uuid4().hex
    db.execute(
        "INSERT INTO v2_entity_history("
        "history_id,seq,entity_type,entity_id,campus_id,actor_device_id,action,"
        "prev_revision,new_revision,prev_payload_json,prev_deleted,new_payload_json,new_deleted,"
        "reverts_history_id,batch_id,summary,created_at"
        ") VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        (
            history_id,
            seq,
            entity_type,
            entity_id,
            campus_id,
            actor_device_id,
            action,
            prev_revision,
            new_revision,
            prev_payload_json,
            int(bool(prev_deleted)),
            new_payload_json,
            int(bool(new_deleted)),
            reverts_history_id,
            batch_id,
            summary,
            created_at or now_iso(),
        ),
    )
    return history_id


def _can_rollback_history_row(row, *, actor_role: str, auth: dict[str, Any] | None = None) -> bool:
    entity_type = row["entity_type"]
    if entity_type in IMMUTABLE_TYPES or entity_type == "run_summary":
        return False
    if entity_type == "policy_version" and actor_role != "desktop":
        return False
    if entity_type == "l3_memory" and actor_role == "mobile":
        if auth is None or not auth.get("allowL3Memory"):
            return False
    return row["action"] in {
        "create", "update", "delete", "auto_merged", "auto_merged_overwritten", "rollback",
    }


class V2Error(ValueError):
    def __init__(self, code: str, message: str, *, status: int = 422, details=None):
        super().__init__(message)
        self.code = code
        self.status = status
        self.details = details or {}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def canonical_json(value: Any) -> str:
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def _sha256(value: Any) -> str:
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def _text(value: Any, name: str, *, maximum: int = 512, required: bool = True) -> str | None:
    if value is None and not required:
        return None
    if not isinstance(value, str) or (required and not value.strip()) or len(value) > maximum:
        raise V2Error("invalid_entity", f"{name} 格式无效")
    return value


def _valid_timestamp(value: Any) -> str:
    timestamp = _text(value, "updatedAt", maximum=64)
    try:
        parsed = datetime.fromisoformat(timestamp.replace("Z", "+00:00"))
    except ValueError:
        raise V2Error("invalid_envelope", "updatedAt 必须为 ISO-8601 时间") from None
    if parsed.tzinfo is None:
        raise V2Error("invalid_envelope", "updatedAt 必须包含时区")
    return timestamp


def _integer(value: Any, name: str, *, minimum: int | None = None) -> int:
    if type(value) is not int or (minimum is not None and value < minimum):
        raise V2Error("invalid_entity", f"{name} 格式无效")
    return value


def _is_one_of(value: Any, choices: set[str] | frozenset[str]) -> bool:
    return isinstance(value, str) and value in choices


def _valid_date(value: Any, name: str = "date") -> str:
    if not isinstance(value, str):
        raise V2Error("invalid_entity", f"{name} 必须为 YYYY-MM-DD")
    try:
        parsed = date.fromisoformat(value)
    except ValueError:
        raise V2Error("invalid_entity", f"{name} 必须为 YYYY-MM-DD") from None
    if parsed.isoformat() != value:
        raise V2Error("invalid_entity", f"{name} 必须为 YYYY-MM-DD")
    return value


def _clock_minutes(value: Any, name: str) -> int:
    if not isinstance(value, str) or not _CLOCK.fullmatch(value):
        raise V2Error("invalid_entity", f"{name} 必须为 HH:MM")
    hours, minutes = value.split(":")
    return int(hours) * 60 + int(minutes)


def _sensitive_event(payload: dict[str, Any]) -> bool:
    credential = payload.get("credential")
    if isinstance(credential, dict):
        for key in ("code", "note"):
            value = credential.get(key)
            if isinstance(value, str) and value.strip():
                return True
    source_ref = payload.get("sourceRef")
    return isinstance(source_ref, str) and bool(_SOURCE_SECRET.search(source_ref))


def _workshop_field(value, field, container, max_bytes):
    def bounded(item, depth):
        if depth > 8:
            return False
        if isinstance(item, dict):
            return len(item) <= 128 and all(
                isinstance(key, str) and len(key) <= 128 and bounded(child, depth + 1)
                for key, child in item.items()
            )
        if isinstance(item, list):
            return len(item) <= 256 and all(bounded(child, depth + 1) for child in item)
        if isinstance(item, str):
            return len(item) <= 1024
        if type(item) in (int, float):
            return -1e9 <= item <= 1e9
        return item is None or type(item) is bool

    if (not isinstance(value, container) or not bounded(value, 0)
            or len(canonical_json(value).encode("utf-8")) > max_bytes):
        raise V2Error("invalid_entity", f"{field} 格式无效或超过上限")


def _validate_payload(entity_type: str, entity_id: str, campus_id: str | None, payload: Any, deleted: bool) -> None:
    if deleted:
        if payload is not None:
            raise V2Error("invalid_entity", "删除信封的 payload 必须为 null")
        return
    if not isinstance(payload, dict):
        raise V2Error("invalid_entity", "payload 必须为对象")

    if entity_type == "campus_v2":
        if entity_id != payload.get("id") or campus_id != payload.get("id"):
            raise V2Error("invalid_entity", "campus_v2 的 entityId 与 campusId 必须等于 payload.id")
        _text(payload.get("name"), "campus_v2.name", maximum=256)
        nodes, edges = payload.get("nodes"), payload.get("edges")
        if "buildingPresets" in payload:
            presets = payload["buildingPresets"]
            _workshop_field(presets, "buildingPresets", list, 65_536)
            if len(presets) > 64 or any(not isinstance(preset, dict) for preset in presets):
                raise V2Error("invalid_entity", "buildingPresets 必须为预设对象数组")
        if "visualStyle" in payload:
            _workshop_field(payload["visualStyle"], "visualStyle", dict, 8192)
            style = payload["visualStyle"]
            if any(key in style for key in ("strokeWidth", "shadowDepth", "windowDensity", "tint")):
                if set(style) - {"strokeWidth", "shadowDepth", "windowDensity", "tint"}:
                    raise V2Error("invalid_entity", "visualStyle contains unsupported fields")
                for key, low, high in (("strokeWidth", 0.2, 3.0), ("shadowDepth", 0.0, 12.0), ("windowDensity", 0.0, 2.0)):
                    if key in style and (isinstance(style[key], bool) or not isinstance(style[key], (int, float))
                                          or not math.isfinite(style[key]) or not low <= style[key] <= high):
                        raise V2Error("invalid_entity", f"visualStyle.{key} is invalid")
                if "tint" in style and style["tint"] != "" and (not isinstance(style["tint"], str)
                                                                    or not re.fullmatch(r"#[0-9A-Fa-f]{6}", style["tint"])):
                    raise V2Error("invalid_entity", "visualStyle.tint is invalid")
        if not isinstance(nodes, list) or not nodes or not isinstance(edges, list):
            raise V2Error("invalid_entity", "校区节点与边必须为列表")
        node_ids = set()
        for node in nodes:
            if not isinstance(node, dict):
                raise V2Error("invalid_entity", "校园节点格式无效")
            node_id = _text(node.get("id"), "node.id", maximum=128)
            if "modelSpec" in node:
                _workshop_field(node["modelSpec"], "node.modelSpec", dict, 16_384)
                parts = node["modelSpec"].get("parts", [])
                if not isinstance(parts, list) or any(not isinstance(part, dict) for part in parts):
                    raise V2Error("invalid_entity", "node.modelSpec.parts 必须为部件对象数组")
                contract_parts = [part for part in parts if "type" in part]
                if contract_parts:
                    if len(parts) > 20:
                        raise V2Error("invalid_entity", "node.modelSpec.parts 超过数量上限")
                    for part in contract_parts:
                        if set(part) - {"type", "x", "y", "z", "w", "d", "h"} or part.get("type") not in {"box", "gable", "roof", "dome", "wing", "plaza", "bridge"}:
                            raise V2Error("invalid_entity", "node.modelSpec 部件契约无效")
                        for field, low, high in (("x", -22, 22), ("y", -22, 22), ("z", 0, 52), ("w", 1, 25), ("d", 1, 20), ("h", 1, 48)):
                            value = part.get(field)
                            if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not low <= value <= high:
                                raise V2Error("invalid_entity", f"node.modelSpec.{field} 超出范围")
                        if part["z"] > 52 - part["h"]:
                            raise V2Error("invalid_entity", "node.modelSpec.z 与 h 不匹配")
                palette = node["modelSpec"].get("palette")
                if palette is not None:
                    if not isinstance(palette, dict) or set(palette) - {"roof", "facade", "shade"} or any(
                        not isinstance(value, str) or not re.fullmatch(r"#[0-9A-Fa-f]{6}", value)
                        for value in palette.values()
                    ):
                        raise V2Error("invalid_entity", "node.modelSpec.palette 无效")
            if "visualStyle" in node:
                style = node["visualStyle"]
                if not isinstance(style, dict) or set(style) - {"strokeWidth", "shadowDepth", "windowDensity", "tint"}:
                    raise V2Error("invalid_entity", "node.visualStyle 无效")
                for key, low, high in (("strokeWidth", 0.2, 3.0), ("shadowDepth", 0.0, 12.0), ("windowDensity", 0.0, 2.0)):
                    if key in style and (isinstance(style[key], bool) or not isinstance(style[key], (int, float))
                                          or not math.isfinite(style[key]) or not low <= style[key] <= high):
                        raise V2Error("invalid_entity", f"node.visualStyle.{key} 无效")
                if "tint" in style and style["tint"] != "" and (not isinstance(style["tint"], str)
                                                                    or not re.fullmatch(r"#[0-9A-Fa-f]{6}", style["tint"])):
                    raise V2Error("invalid_entity", "node.visualStyle.tint 无效")
            if node_id in node_ids:
                raise V2Error("invalid_entity", "校园节点 ID 重复")
            node_ids.add(node_id)
            if not _is_one_of(node.get("kind"), {"teaching", "dorm", "library", "canteen", "depot"}):
                raise V2Error("invalid_entity", "node.kind 无效")
            for field in ("x", "y", "w", "d", "h"):
                if not isinstance(node.get(field), (int, float)) or isinstance(node.get(field), bool) or not math.isfinite(node[field]):
                    raise V2Error("invalid_entity", f"node.{field} 必须为数字")
            if node["w"] <= 0 or node["d"] <= 0 or node["h"] <= 0:
                raise V2Error("invalid_entity", "node 尺寸必须为正数")
            _text(node.get("name"), "node.name")
            _text(node.get("code"), "node.code")
            _text(node.get("open"), "node.open")
            _text(node.get("peakQueue"), "node.peakQueue")
            aliases = node.get("aliases", [])
            if not isinstance(aliases, list) or any(not isinstance(alias, str) for alias in aliases):
                raise V2Error("invalid_entity", "node.aliases 必须为列表")
            queue = node.get("queueBuckets")
            if queue is not None and (not isinstance(queue, dict) or any(
                not isinstance(value, (int, float)) or isinstance(value, bool) or not math.isfinite(value) or value < 0
                for value in queue.values()
            )):
                raise V2Error("invalid_entity", "node.queueBuckets 格式无效")
        start_node_id, goal_node_id = payload.get("defaultStartNodeId"), payload.get("defaultGoalNodeId")
        if not isinstance(start_node_id, str) or start_node_id not in node_ids or not isinstance(goal_node_id, str) or goal_node_id not in node_ids:
            raise V2Error("invalid_entity", "校区默认起点或终点必须引用现有节点")
        for edge in edges:
            if not isinstance(edge, dict) or not isinstance(edge.get("from"), str) or edge["from"] not in node_ids or not isinstance(edge.get("to"), str) or edge["to"] not in node_ids:
                raise V2Error("invalid_entity", "校园边必须连接现有节点")
            _text(edge.get("id"), "edge.id", maximum=128)
            if not _is_one_of(edge.get("attr"), {"normal", "stairs", "blocked"}):
                raise V2Error("invalid_entity", "校园边 attr 无效")
            for field in ("walkMin",):
                if not isinstance(edge.get(field), (int, float)) or isinstance(edge.get(field), bool) or edge[field] < 0:
                    raise V2Error("invalid_entity", f"edge.{field} 无效")
            if "bikeMin" in edge and (not isinstance(edge["bikeMin"], (int, float)) or isinstance(edge["bikeMin"], bool) or not math.isfinite(edge["bikeMin"]) or edge["bikeMin"] < 0):
                raise V2Error("invalid_entity", "edge.bikeMin 无效")
        schedule = payload.get("periodSchedule")
        if not isinstance(schedule, dict) or not isinstance(schedule.get("periods"), list) or not schedule["periods"]:
            raise V2Error("invalid_entity", "作息 periodSchedule 无效")
        _text(schedule.get("id"), "periodSchedule.id", maximum=128)
        _text(schedule.get("name"), "periodSchedule.name", maximum=128)
        for period in schedule["periods"]:
            if not isinstance(period, dict) or not isinstance(period.get("startTime"), str) or not isinstance(period.get("endTime"), str):
                raise V2Error("invalid_entity", "作息时段必须包含 startTime 与 endTime")
            if _clock_minutes(period["endTime"], "period.endTime") <= _clock_minutes(period["startTime"], "period.startTime"):
                raise V2Error("invalid_entity", "作息时段结束时间必须晚于开始时间")
    elif entity_type == "rest_rules":
        allowed = {
            "id", "campusId", "pressure", "lunchStart", "lunchEnd",
            "quietStart", "quietEnd", "maxConsecutiveBlocks", "maxChunkMin",
            "weekdays", "quietWeekdays", "lunchWeekdays",
        }
        if set(payload) - allowed:
            raise V2Error("invalid_entity", "rest_rules 包含不支持的字段")
        if "id" in payload and payload["id"] != entity_id:
            raise V2Error("invalid_entity", "rest_rules.id 与 entityId 不匹配")
        if "campusId" in payload and payload["campusId"] != campus_id:
            raise V2Error("invalid_entity", "rest_rules.campusId 与 envelope 不匹配")
        if not _is_one_of(payload.get("pressure"), {"relaxed", "balanced", "sprint"}):
            raise V2Error("invalid_entity", "rest_rules.pressure 无效")
        lunch_start = _clock_minutes(payload.get("lunchStart"), "lunchStart")
        lunch_end = _clock_minutes(payload.get("lunchEnd"), "lunchEnd")
        quiet_start = _clock_minutes(payload.get("quietStart"), "quietStart")
        _clock_minutes(payload.get("quietEnd"), "quietEnd")
        lunch_end_for_validation = lunch_end
        if (lunch_start >= 600 and 1 <= lunch_end <= 419
                and lunch_end <= lunch_start):
            lunch_end_for_validation += 720
        if (lunch_end_for_validation <= lunch_start
                or lunch_end_for_validation - lunch_start > 300):
            raise V2Error("invalid_entity", "午休结束时间必须晚于开始时间且不超过 5 小时")
        consecutive = _integer(payload.get("maxConsecutiveBlocks"), "maxConsecutiveBlocks", minimum=1)
        if consecutive > 8:
            raise V2Error("invalid_entity", "maxConsecutiveBlocks 不能超过 8")
        if "maxChunkMin" in payload:
            chunk = _integer(payload["maxChunkMin"], "maxChunkMin", minimum=15)
            if chunk > 180:
                raise V2Error("invalid_entity", "maxChunkMin 必须在 15 至 180 分钟之间")
        for field in ("weekdays", "quietWeekdays", "lunchWeekdays"):
            if field not in payload:
                continue
            weekdays = payload[field]
            if (not isinstance(weekdays, list)
                    or any(type(day) is not int or not 1 <= day <= 7 for day in weekdays)
                    or len(set(weekdays)) != len(weekdays)):
                raise V2Error("invalid_entity", f"{field} 必须为不重复的 1 至 7 星期列表")
    elif entity_type == "course_catalog":
        if entity_id != campus_id or payload.get("campusId") != campus_id:
            raise V2Error("invalid_entity", "course_catalog 的实体与校区 ID 必须一致")
        _text(payload.get("termId"), "termId", maximum=128)
        courses = payload.get("courses")
        if not isinstance(courses, list):
            raise V2Error("invalid_entity", "courses 必须为列表")
        course_ids = set()
        for course in courses:
            if not isinstance(course, dict):
                raise V2Error("invalid_entity", "课程格式无效")
            course_id = _text(course.get("courseId"), "courseId", maximum=128)
            if course_id in course_ids:
                raise V2Error("invalid_entity", "courseId 重复")
            course_ids.add(course_id)
    elif entity_type == "day_override":
        if campus_id is None or payload.get("campusId") != campus_id:
            raise V2Error("invalid_entity", "day_override campusId 不匹配")
        _valid_date(payload.get("date"))
        _text(payload.get("courseKey"), "courseKey", maximum=256)
        if not _is_one_of(payload.get("kind"), {"cancel", "room_change", "online"}):
            raise V2Error("invalid_entity", "day_override kind 无效")
    elif entity_type == "unified_event":
        payload_campus = payload.get("campusId")
        if payload_campus in (None, "") and campus_id is not None:
            payload["campusId"] = campus_id
        elif payload_campus == "" and campus_id is None:
            payload["campusId"] = None
        if payload.get("campusId") != campus_id:
            raise V2Error("invalid_entity", "unified_event campusId 不匹配")
        if _sensitive_event(payload):
            raise V2Error("sensitive_payload", "统一事件含凭据或取件码，脱敏后再同步", status=422)
        if payload.get("id") != entity_id:
            raise V2Error("invalid_entity", "unified_event id 与 entityId 不匹配")
        _text(payload.get("title"), "title", maximum=256)
        if not _is_one_of(payload.get("category"), {"cycle", "ddl", "fixed", "habit", "errand"}):
            raise V2Error("invalid_entity", "unified_event category 无效")
        _integer(payload.get("durationMin"), "durationMin", minimum=1)
        if not _is_one_of(payload.get("priority"), {"HIGH", "MID", "LOW"}):
            raise V2Error("invalid_entity", "unified_event priority 无效")
        credential = payload.get("credential", {})
        if not isinstance(credential, dict) or (credential.get("code") is not None and credential.get("code") != ""):
            raise V2Error("invalid_entity", "credential 必须脱敏")
        if "note" in credential and credential.get("note") is not None and credential.get("note") != "":
            raise V2Error("invalid_entity", "credential 必须脱敏")
        if not _is_one_of(credential.get("kind"), {"pickup", "food", "booking", "plain"}):
            raise V2Error("invalid_entity", "credential.kind 无效")
        if "proposalStatus" in payload and not _is_one_of(payload["proposalStatus"], {"pending", "accepted", "rejected", "applied", "superseded"}):
            raise V2Error("invalid_entity", "proposalStatus 无效")
    elif entity_type == "scheduled_block":
        if payload.get("campusId") in (None, "") and campus_id is not None:
            payload["campusId"] = campus_id
        if campus_id is None or payload.get("campusId") != campus_id:
            raise V2Error("invalid_entity", "scheduled_block campusId 不匹配")
        _valid_date(payload.get("date"))
        start, end = _integer(payload.get("startMin"), "startMin", minimum=0), _integer(payload.get("endMin"), "endMin", minimum=1)
        if end <= start or end > 1440:
            raise V2Error("invalid_entity", "scheduled_block 时间区间无效")
        _integer(payload.get("partIndex"), "partIndex", minimum=1)
        _text(payload.get("source"), "source", maximum=32)
        _text(payload.get("status"), "status", maximum=32)
        _text(payload.get("eventId"), "eventId", maximum=128)
        if payload.get("id") != entity_id or not _is_one_of(payload.get("source"), {"manual", "auto"}) or not _is_one_of(payload.get("status"), {"placed", "bumped", "done"}):
            raise V2Error("invalid_entity", "scheduled_block id、source 或 status 无效")
    elif entity_type == "habit_rule":
        if payload.get("campusId") in (None, "") and campus_id is not None:
            payload["campusId"] = campus_id
        if payload.get("id") != entity_id or payload.get("campusId") != campus_id:
            raise V2Error("invalid_entity", "habit_rule id 或 campusId 无效")
        _text(payload.get("title"), "title", maximum=160)
        _integer(payload.get("durationMin"), "durationMin", minimum=1)
        weekdays = payload.get("weekdays")
        if not isinstance(weekdays, list) or not weekdays or any(type(day) is not int or not 1 <= day <= 7 for day in weekdays) or len(set(weekdays)) != len(weekdays):
            raise V2Error("invalid_entity", "habit_rule weekdays 必须是 1 至 7 的不重复列表")
        if not _is_one_of(payload.get("timePreference"), {"morning", "afternoon", "evening", "any"}):
            raise V2Error("invalid_entity", "habit_rule timePreference 无效")
        if type(payload.get("fixedTime")) is not bool:
            raise V2Error("invalid_entity", "habit_rule fixedTime 必须为布尔值")
        if not _is_one_of(payload.get("status"), {"active", "paused"}):
            raise V2Error("invalid_entity", "habit_rule status 无效")
        start_date = payload.get("startDate")
        end_date = payload.get("endDate")
        if start_date is not None:
            _valid_date(start_date, "startDate")
        if end_date is not None:
            _valid_date(end_date, "endDate")
            if start_date is not None and end_date < start_date:
                raise V2Error("invalid_entity", "habit_rule endDate 早于 startDate")
        notes = _text(payload.get("notes"), "notes", maximum=500, required=False)
        if notes and _SOURCE_SECRET.search(notes):
            raise V2Error("invalid_entity", "habit_rule notes 必须先脱敏凭证")
    elif entity_type == "habit_instance":
        if payload.get("campusId") in (None, "") and campus_id is not None:
            payload["campusId"] = campus_id
        if payload.get("id") != entity_id or payload.get("campusId") != campus_id:
            raise V2Error("invalid_entity", "habit_instance id 或 campusId 无效")
        _text(payload.get("ruleId"), "ruleId", maximum=128)
        _valid_date(payload.get("date"))
        if not _is_one_of(payload.get("status"), {"planned", "done", "skipped"}):
            raise V2Error("invalid_entity", "habit_instance status 无效")
    elif entity_type == "episodic_sample":
        if campus_id is None or payload.get("campusId") != campus_id:
            raise V2Error("invalid_entity", "episodic_sample 必须指定 campusId")
        if payload.get("id") != entity_id or not _is_one_of(payload.get("kind"), {"travel", "handle", "queue", "negotiate", "focus"}):
            raise V2Error("invalid_entity", "episodic_sample id 或 kind 无效")
        if "title" in payload or "rawText" in payload:
            raise V2Error("invalid_entity", "episodic_sample 禁止包含标题或原始正文")
        key = payload.get("taskPrototypeKey")
        if key is not None and (not isinstance(key, str) or not _PROTOTYPE_KEY.fullmatch(key)):
            raise V2Error("invalid_entity", "taskPrototypeKey 必须为脱敏原型键")
        for field in ("expectedMin", "actualMin"):
            value = payload.get(field)
            if not isinstance(value, (int, float)) or isinstance(value, bool) or value < 0:
                raise V2Error("invalid_entity", f"{field} 无效")
    elif entity_type == "l3_memory":
        if not _is_one_of(payload.get("scope"), {"PLANNER", "SUPERVISOR", "MAPPER", "ESTIMATOR"}):
            raise V2Error("invalid_entity", "l3_memory scope 无效或禁止 AUDITOR")
        if payload.get("id") != entity_id:
            raise V2Error("invalid_entity", "l3_memory id 与 entityId 不匹配")
        _text(payload.get("topicKey"), "topicKey", maximum=100)
        text = _text(payload.get("text"), "text", maximum=350)
        if len(text) > 350:
            raise V2Error("invalid_entity", "l3_memory 字段长度超限")
    elif entity_type == "policy_version":
        _text(payload.get("channel", "default"), "channel", maximum=128)
        if not _is_one_of(payload.get("status"), {"stable", "candidate", "rolled_back"}):
            raise V2Error("invalid_entity", "policy_version status 无效")
        for field in ("fixedMetrics", "holdoutMetrics", "thresholds", "checks"):
            value = payload.get(field)
            if value is not None and not isinstance(value, (dict, list)):
                raise V2Error("invalid_entity", f"{field} 结构无效")
        for field in ("fixedMetrics", "holdoutMetrics", "thresholds"):
            if field in payload and not isinstance(payload[field], dict):
                raise V2Error("invalid_entity", f"{field} 必须为对象")
        checks = payload.get("checks", [])
        if checks is None:
            checks = []
        checks = list(checks.values()) if isinstance(checks, dict) else checks
        for check in checks:
            if not isinstance(check, dict) or not _is_one_of(check.get("status"), {"pass", "fail"}):
                raise V2Error("invalid_entity", "checks 每项必须为 pass 或 fail")
            reasons = check.get("reasons", [])
            if not isinstance(reasons, list) or any(not isinstance(reason, str) for reason in reasons):
                raise V2Error("invalid_entity", "checks reasons 必须为文本列表")
        if "integrityHashVerified" in payload and type(payload["integrityHashVerified"]) is not bool:
            raise V2Error("invalid_entity", "integrityHashVerified 必须为布尔值")
        if "integrityHash" in payload:
            value = _text(payload["integrityHash"], "integrityHash", maximum=256)
            if not re.fullmatch(r"[0-9a-f]{64}", value, re.IGNORECASE):
                raise V2Error("invalid_entity", "integrityHash 必须为 SHA-256 十六进制值")
    elif entity_type == "run_summary":
        run_id = _text(payload.get("runId"), "runId", maximum=128)
        if run_id != entity_id:
            raise V2Error("invalid_entity", "run_summary entityId 必须等于 runId")
        if set(payload) - {"runId", "summary", "proposals", "createdAt", "policyVersion", "modelVersion",
                           "kind", "status", "currentStep", "ownerDeviceId", "updatedAt", "public"}:
            raise V2Error("invalid_entity", "run_summary 仅允许保存脱敏摘要字段")
        if "ownerDeviceId" in payload:
            _text(payload["ownerDeviceId"], "ownerDeviceId", maximum=128)
            _valid_timestamp(payload.get("updatedAt"))
            if (not _is_one_of(payload.get("kind"), RUN_KINDS)
                    or not _is_one_of(payload.get("status"), RUN_STATUSES)
                    or payload.get("currentStep") not in RUN_STEPS):
                raise V2Error("invalid_entity", "run_summary 状态无效")
        if "public" in payload and type(payload["public"]) is not bool:
            raise V2Error("invalid_entity", "run_summary public 必须为布尔值")
        _text(payload.get("summary"), "summary", maximum=2000)
        if _SOURCE_SECRET.search(payload["summary"]):
            raise V2Error("sensitive_payload", "run_summary 摘要含明文凭据")
        proposals = payload.get("proposals", [])
        if not isinstance(proposals, list) or len(proposals) > 256:
            raise V2Error("invalid_entity", "proposals 必须为列表")
        for proposal in proposals:
            if not isinstance(proposal, dict) or proposal.get("runId") != run_id:
                raise V2Error("invalid_entity", "proposal runId 不匹配")
            if set(proposal) - {"proposalId", "runId", "status", "kind", "summary"}:
                raise V2Error("invalid_entity", "proposal 仅允许保存脱敏摘要字段")
            _text(proposal.get("proposalId"), "proposalId", maximum=128)
            if "summary" in proposal:
                _text(proposal["summary"], "proposal.summary", maximum=500)
                if _SOURCE_SECRET.search(proposal["summary"]):
                    raise V2Error("sensitive_payload", "proposal 摘要含明文凭据")
            if not _is_one_of(proposal.get("status"), {"pending", "accepted", "rejected", "applied", "superseded"}):
                raise V2Error("invalid_entity", "proposal status 无效")


def validate_v2_envelope(raw: Any, actor_role: str) -> dict[str, Any]:
    if not isinstance(raw, dict):
        raise V2Error("invalid_envelope", "每条 change 必须为对象")
    required = {
        "schemaVersion", "changeId", "entityType", "entityId", "campusId",
        "baseRevision", "revision", "deleted", "updatedAt", "payload",
    }
    if set(raw) != required:
        raise V2Error("invalid_envelope", "V2 change 缺少必需字段")
    if "deviceId" in raw or "actorDeviceId" in raw or "actorRole" in raw:
        raise V2Error("invalid_envelope", "客户端不得自报设备或角色")
    if raw["schemaVersion"] != 2:
        raise V2Error("invalid_envelope", "schemaVersion 必须为 2")
    change_id = _text(raw["changeId"], "changeId", maximum=128)
    entity_type = raw["entityType"]
    if not isinstance(entity_type, str) or entity_type not in ENTITY_TYPES:
        raise V2Error("invalid_entity", "不支持的 V2 实体类型")
    entity_id = _text(raw["entityId"], "entityId", maximum=128)
    campus_id = _text(raw["campusId"], "campusId", maximum=128, required=False)
    base_revision = _integer(raw["baseRevision"], "baseRevision", minimum=0)
    revision = _integer(raw["revision"], "revision", minimum=1)
    if revision != base_revision + 1:
        raise V2Error("invalid_revision", "revision 必须等于 baseRevision + 1")
    if type(raw["deleted"]) is not bool:
        raise V2Error("invalid_envelope", "deleted 必须为布尔值")
    updated_at = _valid_timestamp(raw["updatedAt"])
    payload = dict(raw["payload"]) if isinstance(raw["payload"], dict) else raw["payload"]
    if (
        campus_id is None
        and not raw["deleted"]
        and isinstance(payload, dict)
        and entity_type in {"unified_event", "scheduled_block", "habit_rule", "habit_instance"}
        and isinstance(payload.get("campusId"), str)
        and payload["campusId"].strip()
    ):
        campus_id = _text(payload["campusId"], "campusId", maximum=128)
    if entity_type == "run_summary":
        raise V2Error("read_only", "run_summary 仅由 Run 服务发布", status=403)
    if entity_type == "unified_event" and isinstance(payload, dict) and _sensitive_event(payload):
        raise V2Error("sensitive_payload", "统一事件含凭据或取件码，脱敏后再同步")
    _validate_payload(entity_type, entity_id, campus_id, payload, raw["deleted"])
    if entity_type == "episodic_sample" and actor_role != "mobile":
        raise V2Error("read_only", "episodic_sample 仅允许手机端写入", status=403)
    if entity_type == "policy_version" and actor_role != "desktop":
        raise V2Error("read_only", "policy_version 仅允许桌面管理端写入", status=403)
    if entity_type in IMMUTABLE_TYPES and raw["deleted"]:
        raise V2Error("immutable_entity", f"{entity_type} 不允许修改或删除")
    normalized = {
        "schemaVersion": 2, "changeId": change_id, "entityType": entity_type,
        "entityId": entity_id, "campusId": campus_id,
        "baseRevision": base_revision, "revision": revision,
        "deleted": raw["deleted"], "updatedAt": updated_at, "payload": payload,
    }
    return normalized


def _authorization_row(db, device_id: str) -> dict[str, Any]:
    row = db.execute(
        "SELECT authorization_revision,allow_l2_samples,allow_l3_memory,updated_at "
        "FROM v2_device_authorizations WHERE device_id=?", (device_id,),
    ).fetchone()
    if row is None:
        return {"authorizationRevision": 1, "allowL2Samples": False, "allowL3Memory": False}
    return {
        "authorizationRevision": row["authorization_revision"],
        "allowL2Samples": bool(row["allow_l2_samples"]),
        "allowL3Memory": bool(row["allow_l3_memory"]),
        "allowL3Memory": bool(row["allow_l3_memory"]),
    }


def _device_revisions(db, device_id: str) -> list[dict[str, Any]]:
    rows = db.execute(
        "SELECT entity_type,entity_id,device_applied_revision,applied_at "
        "FROM v2_device_applied_revisions WHERE device_id=? ORDER BY entity_type,entity_id",
        (device_id,),
    ).fetchall()
    return [{
        "entityType": row["entity_type"], "entityId": row["entity_id"],
        "deviceAppliedRevision": row["device_applied_revision"], "appliedAt": row["applied_at"],
    } for row in rows]


def get_v2_sync(store, device_id: str, *, actor_role: str, cursor: int | None, limit: int = 200) -> dict[str, Any]:
    db = store._db
    with store._lock:
        auth = _authorization_row(db, device_id)
        if cursor is None:
            rows = db.execute(
                "SELECT entity_type,entity_id,campus_id,revision,payload_json,deleted,updated_at,"
                "(SELECT change_id FROM v2_change_log log WHERE log.entity_type=v2_entities.entity_type "
                "AND log.entity_id=v2_entities.entity_id AND log.revision=v2_entities.revision "
                "ORDER BY seq DESC LIMIT 1) AS change_id FROM v2_entities ORDER BY entity_type,entity_id"
            ).fetchall()
            max_cursor = db.execute("SELECT COALESCE(MAX(seq),0) FROM v2_change_log").fetchone()[0]
            entities = [
                _envelope_from_row(row) for row in rows
                if _visible_entity(row["entity_type"], auth)
                and (row["entity_type"] != "run_summary" or _visible_summary(
                    json.loads(row["payload_json"] or "null"), device_id, actor_role))
            ]
            return {
                "schemaVersion": 2, "mode": "snapshot", "entities": entities,
                "cursor": max_cursor, "nextCursor": max_cursor, "hasMore": False,
                **auth, "authorization": auth,
                "deviceAppliedRevisions": _device_revisions(db, device_id),
            }

        rows = db.execute(
            "SELECT * FROM v2_change_log WHERE seq>? ORDER BY seq LIMIT ?", (cursor, limit),
        ).fetchall()
        changes = []
        for row in rows:
            if _visible_entity(row["entity_type"], auth):
                envelope = json.loads(row["envelope_json"])
                if row["entity_type"] == "run_summary" and not _visible_summary(
                    envelope["payload"], device_id, actor_role
                ):
                    continue
                changes.append({
                    "cursor": row["seq"], "actorDeviceId": row["actor_device_id"],
                    "envelope": envelope,
                })
        next_cursor = rows[-1]["seq"] if rows else cursor
        has_more = bool(db.execute(
            "SELECT 1 FROM v2_change_log WHERE seq>? LIMIT 1", (next_cursor,),
        ).fetchone())
        return {
            "schemaVersion": 2, "mode": "delta", "changes": changes,
            "nextCursor": next_cursor, "hasMore": has_more,
            **auth, "authorization": auth,
            "deviceAppliedRevisions": _device_revisions(db, device_id),
        }


def _visible_entity(entity_type: str, authorization: dict[str, Any]) -> bool:
    if entity_type == "episodic_sample":
        return authorization["allowL2Samples"]
    if entity_type == "l3_memory":
        return authorization["allowL3Memory"]
    return True


def _visible_summary(payload, device_id, actor_role):
    return actor_role == "desktop" or bool(payload and (
        payload.get("public") is True or payload.get("ownerDeviceId") == device_id
    ))


def _envelope_from_row(row) -> dict[str, Any]:
    return {
        "schemaVersion": 2, "changeId": row["change_id"] if "change_id" in row.keys() else None,
        "entityType": row["entity_type"], "entityId": row["entity_id"],
        "campusId": row["campus_id"], "baseRevision": row["revision"] - 1,
        "revision": row["revision"], "deleted": bool(row["deleted"]),
        "updatedAt": row["updated_at"],
        "payload": None if row["deleted"] else json.loads(row["payload_json"]),
    }


def push_v2_sync(
    store,
    device_id: str,
    *,
    actor_role: str,
    body: dict[str, Any],
    active_device_ids: set[str] | None = None,
) -> dict[str, Any]:
    if not isinstance(body, dict) or body.get("schemaVersion") != 2:
        raise V2Error("invalid_request", "请求 schemaVersion 必须为 2")
    raw_strategy = body.get("conflictStrategy")
    if raw_strategy is None:
        conflict_strategy = "strict"
    elif raw_strategy in {"strict", "lww"}:
        conflict_strategy = raw_strategy
    else:
        raise V2Error("invalid_request", "conflictStrategy 必须为 strict 或 lww")
    changes = body.get("changes", [])
    if not isinstance(changes, list):
        raise V2Error("invalid_request", "changes 必须为列表")
    if len(changes) > MAX_BATCH_CHANGES:
        raise V2Error("request_too_large", "changes 最多允许 100 条", status=413)
    for item in changes:
        try:
            size = len(canonical_json(item).encode("utf-8"))
        except (TypeError, ValueError, UnicodeError):
            raise V2Error("invalid_json", "change 不是有效 JSON") from None
        if size > MAX_CHANGE_BYTES:
            raise V2Error("request_too_large", "单条 change 超过 256 KiB", status=413)
    try:
        request_size = len(canonical_json(body).encode("utf-8"))
    except (TypeError, ValueError, UnicodeError):
        raise V2Error("invalid_json", "请求体不是有效 JSON") from None
    if request_size > MAX_REQUEST_BYTES:
        raise V2Error("request_too_large", "同步请求超过 1 MiB", status=413)

    # Structural errors reject the whole batch before opening a write transaction.
    validated = []
    validation_errors = []
    for raw in changes:
        try:
            envelope = validate_v2_envelope(raw, actor_role)
            validated.append(envelope)
            validation_errors.append(None)
        except V2Error as error:
            if error.code in {"invalid_envelope", "invalid_json"}:
                raise
            validated.append(raw if isinstance(raw, dict) else {})
            validation_errors.append(error)

    db = store._db
    timestamp = now_iso()
    mutated = False
    with store._lock:
        db.execute("BEGIN IMMEDIATE")
        try:
            initial_cursor = db.execute("SELECT COALESCE(MAX(seq),0) FROM v2_change_log").fetchone()[0]
            db.execute("INSERT OR IGNORE INTO v2_device_authorizations(device_id,updated_at) VALUES(?,?)", (device_id, timestamp))
            auth = _authorization_row(db, device_id)
            auth_change = body.get("authorization")
            if auth_change is not None:
                if not isinstance(auth_change, dict) or set(auth_change) != {"expectedRevision", "allowL2Samples", "allowL3Memory"} or type(auth_change.get("expectedRevision")) is not int:
                    raise V2Error("invalid_authorization", "authorization expectedRevision 无效")
                if type(auth_change.get("allowL2Samples")) is not bool or type(auth_change.get("allowL3Memory")) is not bool:
                    raise V2Error("invalid_authorization", "授权开关必须为布尔值")
                if auth_change["expectedRevision"] < 0:
                    raise V2Error("invalid_authorization", "authorization expectedRevision 必须为非负整数")
                if auth_change["expectedRevision"] != auth["authorizationRevision"]:
                    raise V2Error("authorization_conflict", "设备授权版本已变化", status=409, details={"expectedRevision": auth_change["expectedRevision"], "currentRevision": auth["authorizationRevision"]})
                next_auth_revision = auth["authorizationRevision"] + 1
                db.execute(
                    "UPDATE v2_device_authorizations SET authorization_revision=?,allow_l2_samples=?,allow_l3_memory=?,updated_at=? WHERE device_id=?",
                    (next_auth_revision, int(auth_change["allowL2Samples"]), int(auth_change["allowL3Memory"]), timestamp, device_id),
                )
                auth = _authorization_row(db, device_id)

            prior_receipts = _precheck_invalid_change_replays(
                db, device_id, changes, validation_errors, active_device_ids=active_device_ids,
            )
            receipts = _apply_batch(
                db, store, device_id, actor_role, validated, validation_errors, auth, prior_receipts,
                active_device_ids=active_device_ids, conflict_strategy=conflict_strategy,
            )
            _save_ack_cursor(db, device_id, body.get("ackCursor"), timestamp)
            device_receipts = _save_device_revisions(db, device_id, body.get("deviceAppliedRevision", []), body.get("ackCursor"), timestamp)
            proposal_receipts = _save_proposal_receipts(
                db, device_id, body.get("proposalReceipts", []), timestamp, store=store,
            )
            max_cursor = db.execute("SELECT COALESCE(MAX(seq),0) FROM v2_change_log").fetchone()[0]
            db.commit()
            mutated = (
                max_cursor > initial_cursor
                or any(r.get("status") == "applied" for r in receipts)
            )
        except BaseException:
            db.rollback()
            raise
    if mutated:
        store.notify_v2_change()
    return {
        "schemaVersion": 2, "receipts": receipts, "authorization": auth,
        "deviceReceipts": device_receipts, "proposalReceipts": proposal_receipts,
        "cursor": max_cursor,
    }


def _can_replay_prior_change(prior, device_id: str, request_hash: str, active_device_ids: set[str] | None) -> bool:
    if prior["request_hash"] != request_hash:
        return False
    if prior["device_id"] == device_id:
        return True
    return active_device_ids is not None and prior["device_id"] not in active_device_ids


def _precheck_invalid_change_replays(db, device_id, raw_changes, errors, *, active_device_ids=None):
    prior_receipts = {}
    for index, error in enumerate(errors):
        if error is None or error.code == "sensitive_payload":
            continue
        raw = raw_changes[index]
        if not isinstance(raw, dict) or not isinstance(raw.get("changeId"), str):
            continue
        prior = db.execute(
            "SELECT device_id,request_hash,response_json FROM v2_applied_changes WHERE change_id=?",
            (raw["changeId"],),
        ).fetchone()
        if not prior:
            continue
        if not _can_replay_prior_change(prior, device_id, _sha256(raw), active_device_ids):
            raise V2Error("change_id_reused", "changeId 已被不同设备或内容使用", status=409)
        prior_receipts[index] = json.loads(prior["response_json"])
    return prior_receipts


def _apply_batch(db, store, device_id, actor_role, envelopes, errors, auth, prior_receipts, *, active_device_ids=None, conflict_strategy: str = "strict"):
    results = []
    groups: dict[tuple[str, str], list[int]] = {}
    for index, envelope in enumerate(envelopes):
        payload = envelope.get("payload")
        if not isinstance(payload, dict):
            continue
        proposal_id = payload.get("proposalId")
        run_id = payload.get("runId")
        if envelope.get("entityType") == "scheduled_block" and (not proposal_id or not run_id):
            proposal_id, run_id = payload.get("proposalId"), payload.get("runId")
        if proposal_id and run_id and _is_one_of(envelope.get("entityType"), {"unified_event", "scheduled_block"}):
            groups.setdefault((str(proposal_id), str(run_id)), []).append(index)

    consumed = set()
    for indexes in groups.values():
        types = {envelopes[index].get("entityType") for index in indexes}
        if types != {"unified_event", "scheduled_block"} or len(indexes) != 2:
            continue
        group_errors = [errors[index] for index in indexes if errors[index] is not None]
        if group_errors:
            if all(index in prior_receipts for index in indexes):
                for index in indexes:
                    results.append(prior_receipts[index])
                    consumed.add(index)
                continue
            reason = group_errors[0]
            for index in indexes:
                results.append(_rejected(envelopes[index], reason))
                consumed.add(index)
            continue
        db.execute("SAVEPOINT v2_proposal_group")
        try:
            group_results = []
            for index in indexes:
                group_results.append(_apply_one(
                    db, store, device_id, actor_role, envelopes[index], auth,
                    active_device_ids=active_device_ids, conflict_strategy=conflict_strategy,
                ))
            if any(receipt["status"] not in {"applied", "duplicate"} for receipt in group_results):
                raise V2Error("proposal_group_failed", "固定预约原子组中的一项未能写入")
            db.execute("RELEASE v2_proposal_group")
            for index, receipt in zip(indexes, group_results):
                results.append(receipt)
                consumed.add(index)
        except V2Error as error:
            db.execute("ROLLBACK TO v2_proposal_group")
            db.execute("RELEASE v2_proposal_group")
            if error.status == 409:
                raise
            for index in indexes:
                results.append(_rejected(envelopes[index], error))
                consumed.add(index)

    for index, envelope in enumerate(envelopes):
        if index in consumed:
            continue
        if index in prior_receipts:
            results.append(prior_receipts[index])
            continue
        error = errors[index]
        if error is not None:
            results.append(_rejected(envelope, error))
            continue
        try:
            results.append(_apply_one(
                db, store, device_id, actor_role, envelope, auth,
                active_device_ids=active_device_ids, conflict_strategy=conflict_strategy,
            ))
        except V2Error as error:
            if error.status == 409:
                raise
            results.append(_rejected(envelope, error))

    result_by_id = {receipt.get("changeId"): receipt for receipt in results}
    return [
        _receipt_dto(
            envelope,
            result_by_id.get(envelope.get("changeId"),
                             _rejected(envelope, V2Error("rejected", "提案组未能写入"))),
        )
        for envelope in envelopes
    ]


def _receipt_dto(envelope, receipt):
    result = dict(receipt)
    result.update({
        "clientMutationId": envelope.get("changeId"),
        "entityType": envelope.get("entityType"),
        "entityId": envelope.get("entityId"),
    })
    result.setdefault("revision", None)
    result.setdefault("conflictId", None)
    if result.get("status") == "applied":
        result.setdefault("reason", "已应用")
    elif result.get("status") == "duplicate":
        result.setdefault("reason", "该变更已处理")
    elif result.get("status") == "conflict":
        result.setdefault("reason", "实体 revision 已变化，请先解决冲突")
    elif result.get("status") == "rejected":
        result.setdefault("reason", "服务端拒绝该变更：" + str(result.get("message") or "内容未通过校验"))
    return result


def _rejected(envelope: dict[str, Any], error: V2Error) -> dict[str, Any]:
    return {
        "status": "rejected", "changeId": envelope.get("changeId"),
        "code": error.code, "message": str(error),
        "reason": "服务端拒绝该变更：" + str(error),
    }


def _apply_one(db, store, device_id, actor_role, envelope, auth, *, active_device_ids=None, conflict_strategy: str = "strict"):
    entity_type = envelope["entityType"]
    request_hash = _sha256(envelope)
    change_id = envelope["changeId"]
    prior = db.execute("SELECT * FROM v2_applied_changes WHERE change_id=?", (change_id,)).fetchone()
    if prior:
        if not _can_replay_prior_change(prior, device_id, request_hash, active_device_ids):
            raise V2Error("change_id_reused", "changeId 已被不同设备或内容使用", status=409)
        return json.loads(prior["response_json"])

    if entity_type == "episodic_sample" and not auth["allowL2Samples"]:
        raise V2Error("authorization_required", "设备尚未获准上传 L2 样本", status=403)
    if entity_type == "l3_memory" and not auth["allowL3Memory"]:
        raise V2Error("authorization_required", "设备尚未获准上传 L3 记忆", status=403)

    row = db.execute(
        "SELECT * FROM v2_entities WHERE entity_type=? AND entity_id=?",
        (entity_type, envelope["entityId"]),
    ).fetchone()
    current_revision = row["revision"] if row else 0
    current_payload = None if not row or row["payload_json"] is None else json.loads(row["payload_json"])
    if entity_type in IMMUTABLE_TYPES and row:
        if row["deleted"] == 0 and current_payload == envelope["payload"]:
            receipt = {"status": "duplicate", "changeId": change_id, "revision": current_revision}
            db.execute(
                "INSERT INTO v2_applied_changes VALUES(?,?,?,?,?)",
                (change_id, device_id, request_hash, canonical_json(receipt), now_iso()),
            )
            return receipt
        raise V2Error("immutable_conflict", f"{entity_type} 同 ID 内容不同", status=409)

    _check_l3_total(db, entity_type, envelope["entityId"], envelope["payload"], envelope["deleted"])

    is_revision_mismatch = current_revision != envelope["baseRevision"]
    if is_revision_mismatch and conflict_strategy != "lww":
        conflict_id = uuid4().hex
        conflict_timestamp = now_iso()
        db.execute(
            "INSERT INTO v2_conflicts(conflict_id,incoming_change_id,actor_device_id,created_at,entity_type,entity_id,campus_id,expected_revision,current_revision,incoming_payload_json,incoming_deleted,current_payload_json,current_deleted,status,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            (conflict_id, change_id, device_id, conflict_timestamp, entity_type, envelope["entityId"], envelope["campusId"],
             envelope["baseRevision"], current_revision,
             None if envelope["payload"] is None else canonical_json(envelope["payload"]),
             int(envelope["deleted"]), None if current_payload is None else canonical_json(current_payload),
             int(row["deleted"]) if row else 0, "open", conflict_timestamp),
        )
        receipt = {"status": "conflict", "changeId": change_id, "conflictId": conflict_id, "revision": current_revision}
        db.execute("INSERT INTO v2_applied_changes VALUES(?,?,?,?,?)", (change_id, device_id, request_hash, canonical_json(receipt), now_iso()))
        return receipt

    timestamp = envelope["updatedAt"]
    payload_json = None if envelope["deleted"] else canonical_json(envelope["payload"])
    created_at = now_iso()
    prev_payload_json = row["payload_json"] if row else None
    prev_deleted = int(row["deleted"]) if row else 0

    if is_revision_mismatch and conflict_strategy == "lww":
        incoming_wins = True if row is None else (
            _parse_utc_timestamp(timestamp) >= _parse_utc_timestamp(row["updated_at"])
        )
        if not incoming_wins:
            current_cursor = db.execute("SELECT COALESCE(MAX(seq),0) FROM v2_change_log").fetchone()[0]
            history_id = _record_entity_history(
                db,
                seq=current_cursor,
                entity_type=entity_type,
                entity_id=envelope["entityId"],
                campus_id=envelope["campusId"],
                actor_device_id=device_id,
                action="auto_merged_overwritten",
                prev_revision=current_revision,
                new_revision=current_revision,
                prev_payload_json=payload_json,
                prev_deleted=int(envelope["deleted"]),
                new_payload_json=prev_payload_json,
                new_deleted=prev_deleted,
                summary=_history_summary("auto_merged_overwritten", entity_type, envelope["payload"]),
                created_at=created_at,
            )
            receipt = {
                "status": "applied",
                "changeId": change_id,
                "revision": current_revision,
                "cursor": current_cursor,
                "autoMerged": True,
                "historyId": history_id,
            }
            db.execute(
                "INSERT INTO v2_applied_changes VALUES(?,?,?,?,?)",
                (change_id, device_id, request_hash, canonical_json(receipt), created_at),
            )
            return receipt

    revision = current_revision + 1
    db.execute(
        "INSERT INTO v2_entities(entity_type,entity_id,campus_id,revision,payload_json,deleted,updated_at) VALUES(?,?,?,?,?,?,?) "
        "ON CONFLICT(entity_type,entity_id) DO UPDATE SET campus_id=excluded.campus_id,revision=excluded.revision,payload_json=excluded.payload_json,deleted=excluded.deleted,updated_at=excluded.updated_at",
        (entity_type, envelope["entityId"], envelope["campusId"], revision, payload_json, int(envelope["deleted"]), timestamp),
    )
    stored_envelope = {**envelope, "baseRevision": current_revision, "revision": revision}
    cursor = db.execute(
        "INSERT INTO v2_change_log(change_id,actor_device_id,entity_type,entity_id,campus_id,base_revision,revision,deleted,envelope_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
        (change_id, device_id, entity_type, envelope["entityId"], envelope["campusId"], current_revision,
         revision, int(envelope["deleted"]), canonical_json(stored_envelope), created_at),
    ).lastrowid
    if entity_type == "policy_version" and not envelope["deleted"] and envelope["payload"].get("status") == "stable":
        db.execute(
            "INSERT INTO v2_policy_pointers(channel,stable_entity_id,revision,updated_at) VALUES(?,?,?,?) "
            "ON CONFLICT(channel) DO UPDATE SET "
            "previous_stable_id=CASE WHEN stable_entity_id<>excluded.stable_entity_id THEN stable_entity_id ELSE previous_stable_id END,"
            "stable_entity_id=excluded.stable_entity_id,revision=v2_policy_pointers.revision+1,updated_at=excluded.updated_at",
            (str(envelope["payload"].get("channel", "default")), envelope["entityId"], revision, created_at),
        )
    if is_revision_mismatch:
        history_action = "auto_merged"
    elif envelope["deleted"]:
        history_action = "delete"
    elif current_revision == 0:
        history_action = "create"
    else:
        history_action = "update"
    history_payload = envelope["payload"] if not envelope["deleted"] else current_payload
    history_id = _record_entity_history(
        db,
        seq=cursor,
        entity_type=entity_type,
        entity_id=envelope["entityId"],
        campus_id=envelope["campusId"],
        actor_device_id=device_id,
        action=history_action,
        prev_revision=current_revision,
        new_revision=revision,
        prev_payload_json=prev_payload_json,
        prev_deleted=prev_deleted,
        new_payload_json=payload_json,
        new_deleted=int(envelope["deleted"]),
        summary=_history_summary(history_action, entity_type, history_payload),
        created_at=created_at,
    )
    receipt = {"status": "applied", "changeId": change_id, "revision": revision, "cursor": cursor, "historyId": history_id}
    if is_revision_mismatch:
        receipt["autoMerged"] = True
    db.execute("INSERT INTO v2_applied_changes VALUES(?,?,?,?,?)", (change_id, device_id, request_hash, canonical_json(receipt), created_at))
    return receipt


def _save_ack_cursor(db, device_id, requested_cursor, timestamp):
    if requested_cursor is None:
        return
    if type(requested_cursor) is not int or requested_cursor < 0:
        raise V2Error("invalid_cursor", "ackCursor 必须为非负整数")
    maximum = db.execute("SELECT COALESCE(MAX(seq),0) FROM v2_change_log").fetchone()[0]
    if requested_cursor > maximum:
        raise V2Error("invalid_cursor", "ackCursor 超出服务端游标范围")
    db.execute(
        "INSERT INTO v2_device_cursors(device_id,ack_cursor,updated_at) VALUES(?,?,?) "
        "ON CONFLICT(device_id) DO UPDATE SET ack_cursor=MAX(ack_cursor,excluded.ack_cursor),updated_at=excluded.updated_at",
        (device_id, requested_cursor, timestamp),
    )


def _check_l3_total(db, entity_type, entity_id, payload, deleted):
    if entity_type != "l3_memory" or deleted:
        return
    rows = db.execute(
        "SELECT entity_id,payload_json FROM v2_entities WHERE entity_type='l3_memory' AND deleted=0"
    ).fetchall()
    total = 0
    for row in rows:
        if row["entity_id"] == entity_id:
            continue
        try:
            total += len(json.loads(row["payload_json"]).get("text", ""))
        except (TypeError, ValueError, AttributeError):
            continue
    total += len(payload.get("text", ""))
    if total > 350:
        raise V2Error("l3_budget_exceeded", "L3 记忆总字数不能超过 350")


def _save_device_revisions(db, device_id, revisions, requested_cursor, timestamp):
    if not isinstance(revisions, list):
        raise V2Error("invalid_device_revision", "deviceAppliedRevision 必须为列表")
    ack = requested_cursor
    if ack is None:
        row = db.execute("SELECT ack_cursor FROM v2_device_cursors WHERE device_id=?", (device_id,)).fetchone()
        ack = row[0] if row else 0
    receipts = []
    for value in revisions:
        if not isinstance(value, dict):
            raise V2Error("invalid_device_revision", "设备 revision 回报格式无效")
        entity_type = value.get("entityType")
        entity_id = value.get("entityId")
        revision = value.get("deviceAppliedRevision")
        if not isinstance(entity_type, str) or entity_type not in ENTITY_TYPES or not isinstance(entity_id, str) or type(revision) is not int or revision < 0:
            raise V2Error("invalid_device_revision", "设备 revision 回报字段无效")
        row = db.execute("SELECT revision FROM v2_entities WHERE entity_type=? AND entity_id=?", (entity_type, entity_id)).fetchone()
        if row is None or revision > row["revision"]:
            raise V2Error("invalid_device_revision", "设备回报的实体或 revision 不存在")
        change = db.execute("SELECT seq FROM v2_change_log WHERE entity_type=? AND entity_id=? AND revision=?", (entity_type, entity_id, revision)).fetchone() if revision else None
        if revision and (change is None or change["seq"] > ack):
            raise V2Error("invalid_device_revision", "设备回报的 revision 尚未进入可达游标范围")
        db.execute(
            "INSERT INTO v2_device_applied_revisions VALUES(?,?,?,?,?) ON CONFLICT(device_id,entity_type,entity_id) DO UPDATE SET device_applied_revision=MAX(device_applied_revision,excluded.device_applied_revision),applied_at=excluded.applied_at",
            (device_id, entity_type, entity_id, revision, timestamp),
        )
        receipts.append({"entityType": entity_type, "entityId": entity_id, "deviceAppliedRevision": revision})
    return receipts


def _save_proposal_receipts(db, device_id, receipts, timestamp, *, store=None):
    if not isinstance(receipts, list):
        raise V2Error("invalid_proposal_receipt", "proposalReceipts 必须为列表")
    output = []
    run_updates = {}
    for receipt in receipts:
        if not isinstance(receipt, dict):
            raise V2Error("invalid_proposal_receipt", "proposal receipt 格式无效")
        run_id = _text(receipt.get("runId"), "runId", maximum=128)
        proposal_id = _text(receipt.get("proposalId"), "proposalId", maximum=128)
        status = receipt.get("status")
        if not _is_one_of(status, {"pending", "accepted", "rejected", "applied", "superseded"}):
            raise V2Error("invalid_proposal_receipt", "proposal status 无效")
        request_hash = _sha256(receipt)
        prior = db.execute(
            "SELECT * FROM v2_proposal_receipts WHERE device_id=? AND run_id=? AND proposal_id=? AND status=?",
            (device_id, run_id, proposal_id, status),
        ).fetchone()
        if prior and prior["request_hash"] != request_hash:
            raise V2Error("proposal_receipt_conflict", "同一提案状态已有不同回执", status=409)
        if not prior:
            db.execute("INSERT INTO v2_proposal_receipts VALUES(?,?,?,?,?,?,?)", (device_id, run_id, proposal_id, status, request_hash, canonical_json(receipt), timestamp))
        output.append(receipt if not prior else json.loads(prior["receipt_json"]))
        if status != "pending":
            run_updates.setdefault(run_id, {})[proposal_id] = status
    if store is not None:
        for run_id, statuses in run_updates.items():
            _update_run_proposal_statuses(db, store, run_id, statuses)
    return output


def _update_run_proposal_statuses(db, store, run_id, statuses):
    row = db.execute("SELECT * FROM v2_runs WHERE id=?", (run_id,)).fetchone()
    if row is None:
        return
    result = json.loads(row["result_json"]) if row["result_json"] else {}
    if not isinstance(result, dict) or not isinstance(result.get("proposals"), list):
        return
    changed = False
    for proposal in result["proposals"]:
        if not isinstance(proposal, dict):
            continue
        requested_status = statuses.get(proposal.get("proposalId"))
        current_status = proposal.get("status", "pending")
        if requested_status not in {"accepted", "rejected", "applied", "superseded"}:
            continue
        if current_status in {"applied", "rejected", "superseded"} and current_status != requested_status:
            continue
        if current_status != requested_status:
            proposal["status"] = requested_status
            changed = True
    if not changed:
        return

    updated_at = now_iso()
    db.execute(
        "UPDATE v2_runs SET result_json=?,revision=revision+1,updated_at=? WHERE id=?",
        (canonical_json(result), updated_at, run_id),
    )
    summary = {
        "runId": run_id, "kind": row["kind"], "status": row["status"],
        "currentStep": row["current_step"] or "accept",
        "ownerDeviceId": row["owner_device_id"],
        "summary": str(result.get("summary") or "Run proposals were updated")[:2000],
        "proposals": [{
            "proposalId": item["proposalId"], "runId": run_id,
            "status": item.get("status", "pending"),
            "kind": item.get("kind", row["kind"]),
            "summary": str(item.get("summary", ""))[:500],
        } for item in result["proposals"]
          if isinstance(item, dict) and item.get("proposalId")][:256],
        "updatedAt": updated_at,
    }
    current_summary = db.execute(
        "SELECT revision FROM v2_entities WHERE entity_type='run_summary' AND entity_id=?",
        (run_id,),
    ).fetchone()
    write_run_entity(
        store, row["owner_device_id"], "run_summary", run_id, row["campus_id"],
        summary, expected_revision=current_summary["revision"] if current_summary else 0,
    )


def resolve_v2_conflict(store, conflict_id: str, *, actor_device_id: str, actor_role: str, body: dict[str, Any]) -> dict[str, Any]:
    if not isinstance(body, dict) or set(body) - {"expectedRevision", "choice", "mergedPayload"} or type(body.get("expectedRevision")) is not int or body["expectedRevision"] < 0:
        raise V2Error("invalid_resolution", "expectedRevision 必须为整数")
    choice = body.get("choice")
    if not _is_one_of(choice, {"keep_current", "apply_incoming", "use_merged"}):
        raise V2Error("invalid_resolution", "choice 无效")
    if choice == "use_merged" and "mergedPayload" not in body:
        raise V2Error("invalid_resolution", "use_merged 必须提供 mergedPayload")
    if choice != "use_merged" and "mergedPayload" in body:
        raise V2Error("invalid_resolution", "仅 use_merged 可提供 mergedPayload")
    resolution_hash = _sha256(body)
    db = store._db
    resolved_mutated = False
    with store._lock:
        db.execute("BEGIN IMMEDIATE")
        try:
            conflict = db.execute("SELECT * FROM v2_conflicts WHERE conflict_id=?", (conflict_id,)).fetchone()
            if conflict is None:
                raise V2Error("not_found", "冲突不存在", status=404)
            applied = db.execute(
                "SELECT device_id FROM v2_applied_changes WHERE change_id=?",
                (conflict["incoming_change_id"],),
            ).fetchone()
            conflict_actor = conflict["actor_device_id"] or (applied["device_id"] if applied else None)
            if actor_role == "mobile" and conflict_actor != actor_device_id:
                raise V2Error("forbidden", "只能解决由当前设备提交的冲突", status=403)
            if conflict["entity_type"] == "run_summary":
                raise V2Error("read_only", "run_summary 仅由 Run 服务发布", status=403)
            if conflict["entity_type"] == "policy_version" and actor_role != "desktop":
                raise V2Error("read_only", "policy_version 冲突仅允许桌面管理端解决", status=403)
            if conflict["entity_type"] == "l3_memory":
                auth = _authorization_row(db, actor_device_id)
                if not auth["allowL3Memory"]:
                    raise V2Error("authorization_required", "设备尚未获准写入 L3 记忆", status=403)
            if conflict["resolution_hash"] == resolution_hash and conflict["resolution_json"]:
                result = json.loads(conflict["resolution_json"])
                db.commit()
                return result
            if conflict["status"] != "open":
                raise V2Error("conflict_already_resolved", "冲突已解决，不能提交不同决策", status=409)
            entity = db.execute("SELECT * FROM v2_entities WHERE entity_type=? AND entity_id=?", (conflict["entity_type"], conflict["entity_id"])).fetchone()
            current_revision = entity["revision"] if entity else 0
            if body["expectedRevision"] != current_revision:
                current_entity = _envelope_from_row(entity) if entity else None
                raise V2Error("revision_conflict", "冲突实体 revision 已变化", status=409, details={
                    "expectedRevision": body["expectedRevision"], "currentRevision": current_revision,
                    "currentEntity": current_entity,
                })
            revision = current_revision
            change_id = None
            cursor = db.execute("SELECT COALESCE(MAX(seq),0) FROM v2_change_log").fetchone()[0]
            if choice != "keep_current":
                payload = json.loads(conflict["incoming_payload_json"]) if choice == "apply_incoming" and conflict["incoming_payload_json"] else body.get("mergedPayload")
                deleted = bool(conflict["incoming_deleted"]) if choice == "apply_incoming" else False
                if deleted:
                    payload = None
                else:
                    _validate_payload(conflict["entity_type"], conflict["entity_id"], conflict["campus_id"], payload, False)
                _check_l3_total(db, conflict["entity_type"], conflict["entity_id"], payload, deleted)
                revision += 1
                change_id = uuid4().hex
                updated_at = now_iso()
                envelope = {
                    "schemaVersion": 2, "changeId": change_id,
                    "entityType": conflict["entity_type"], "entityId": conflict["entity_id"],
                    "campusId": conflict["campus_id"], "baseRevision": current_revision,
                    "revision": revision, "deleted": deleted, "updatedAt": updated_at,
                    "payload": payload,
                }
                payload_json = None if deleted else canonical_json(payload)
                db.execute(
                    "INSERT INTO v2_entities(entity_type,entity_id,campus_id,revision,payload_json,deleted,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(entity_type,entity_id) DO UPDATE SET campus_id=excluded.campus_id,revision=excluded.revision,payload_json=excluded.payload_json,deleted=excluded.deleted,updated_at=excluded.updated_at",
                    (conflict["entity_type"], conflict["entity_id"], conflict["campus_id"], revision, payload_json, int(deleted), updated_at),
                )
                cursor = db.execute(
                    "INSERT INTO v2_change_log(change_id,actor_device_id,entity_type,entity_id,campus_id,base_revision,revision,deleted,envelope_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    (change_id, actor_device_id, conflict["entity_type"], conflict["entity_id"], conflict["campus_id"], current_revision, revision, int(deleted), canonical_json(envelope), updated_at),
                ).lastrowid
                if conflict["entity_type"] == "policy_version" and not deleted and payload.get("status") == "stable":
                    db.execute(
                        "INSERT INTO v2_policy_pointers(channel,stable_entity_id,revision,updated_at) VALUES(?,?,?,?) "
                        "ON CONFLICT(channel) DO UPDATE SET "
                        "previous_stable_id=CASE WHEN stable_entity_id<>excluded.stable_entity_id THEN stable_entity_id ELSE previous_stable_id END,"
                        "stable_entity_id=excluded.stable_entity_id,revision=v2_policy_pointers.revision+1,updated_at=excluded.updated_at",
                        (str(payload.get("channel", "default")), conflict["entity_id"], revision, updated_at),
                    )
                prev_payload = json.loads(entity["payload_json"]) if entity and entity["payload_json"] else None
                history_action = "delete" if deleted else ("create" if current_revision == 0 else "update")
                _record_entity_history(
                    db,
                    seq=cursor,
                    entity_type=conflict["entity_type"],
                    entity_id=conflict["entity_id"],
                    campus_id=conflict["campus_id"],
                    actor_device_id=actor_device_id,
                    action=history_action,
                    prev_revision=current_revision,
                    new_revision=revision,
                    prev_payload_json=entity["payload_json"] if entity else None,
                    prev_deleted=int(entity["deleted"]) if entity else 0,
                    new_payload_json=payload_json,
                    new_deleted=int(deleted),
                    summary=_history_summary(history_action, conflict["entity_type"], payload if not deleted else prev_payload),
                    created_at=updated_at,
                )
                resolved_mutated = True
            result = {"status": "resolved", "conflictId": conflict_id, "choice": choice,
                      "revision": revision, "changeId": change_id, "cursor": cursor}
            db.execute(
                "UPDATE v2_conflicts SET status='resolved',resolution_hash=?,resolution_json=?,updated_at=? WHERE conflict_id=? AND status='open'",
                (resolution_hash, canonical_json(result), now_iso(), conflict_id),
            )
            db.commit()
        except BaseException:
            db.rollback()
            raise
    if resolved_mutated:
        store.notify_v2_change()
    return result


def write_run_entity(store, actor_device_id, entity_type, entity_id, campus_id, payload,
                     *, expected_revision=None, deleted=False):
    """Publish a validated entity inside the caller's Store write transaction."""
    db = store._db
    if not db.in_transaction:
        raise RuntimeError("Run entity publication requires a write transaction")
    _validate_payload(entity_type, entity_id, campus_id, payload, deleted)
    if len(canonical_json(payload).encode("utf-8")) > MAX_CHANGE_BYTES - 2048:
        raise V2Error("change_too_large", "Run 实体超过同步大小限制", status=413)
    row = db.execute(
        "SELECT revision FROM v2_entities WHERE entity_type=? AND entity_id=?", (entity_type, entity_id)
    ).fetchone()
    revision = row["revision"] if row else 0
    if expected_revision is not None and expected_revision != revision:
        raise V2Error("revision_conflict", "确认时实体版本已变更", status=409,
                      details={"entityType": entity_type, "entityId": entity_id, "currentRevision": revision})
    return _apply_one(db, store, actor_device_id, "desktop", {
        "schemaVersion": 2, "changeId": uuid4().hex, "entityType": entity_type,
        "entityId": entity_id, "campusId": campus_id, "baseRevision": revision,
        "revision": revision + 1, "deleted": deleted, "updatedAt": now_iso(), "payload": payload,
    }, {"authorizationRevision": 1, "allowL2Samples": True, "allowL3Memory": True})


def publish_policy_version(store, actor_device_id: str, *, entity_id: str, campus_id: str | None, payload: dict[str, Any]) -> dict[str, Any]:
    _validate_payload("policy_version", entity_id, campus_id, payload, False)
    with store._lock:
        store._db.execute("BEGIN IMMEDIATE")
        try:
            current = store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='policy_version' AND entity_id=?",
                (entity_id,),
            ).fetchone()
            base_revision = current["revision"] if current else 0
            envelope = {
                "schemaVersion": 2, "changeId": uuid4().hex, "entityType": "policy_version",
                "entityId": entity_id, "campusId": campus_id, "baseRevision": base_revision,
                "revision": base_revision + 1, "deleted": False, "updatedAt": now_iso(), "payload": payload,
            }
            receipt = _apply_one(store._db, store, actor_device_id, "desktop", envelope, {"authorizationRevision": 1, "allowL2Samples": True, "allowL3Memory": True})
            store._db.commit()
        except BaseException:
            store._db.rollback()
            raise
    store.notify_v2_change()
    return receipt


def list_v2_history(
    store,
    device_id: str,
    *,
    actor_role: str,
    limit: int = 20,
    entity_type: str | None = None,
    entity_id: str | None = None,
) -> dict[str, Any]:
    clean_type = entity_type.strip() if isinstance(entity_type, str) and entity_type.strip() else None
    clean_id = entity_id.strip() if isinstance(entity_id, str) and entity_id.strip() else None
    if clean_type is not None and clean_type not in ENTITY_TYPES:
        raise V2Error("invalid_filter", "entityType 无效")
    db = store._db
    with store._lock:
        auth = _authorization_row(db, device_id)
        clauses = []
        params: list[Any] = []
        if clean_type is not None:
            clauses.append("entity_type=?")
            params.append(clean_type)
        if clean_id is not None:
            clauses.append("entity_id=?")
            params.append(clean_id)
        if actor_role == "mobile":
            if not auth["allowL2Samples"]:
                clauses.append("entity_type<>'episodic_sample'")
            if not auth["allowL3Memory"]:
                clauses.append("entity_type<>'l3_memory'")
        where = f"WHERE {' AND '.join(clauses)}" if clauses else ""
        fetch_limit = limit if actor_role == "desktop" else max(limit * 4, limit)
        rows = db.execute(
            f"SELECT * FROM v2_entity_history {where} ORDER BY rowid DESC LIMIT ?",
            (*params, fetch_limit),
        ).fetchall()
    items = []
    for row in rows:
        if actor_role == "mobile":
            if not _visible_entity(row["entity_type"], auth):
                continue
            if row["entity_type"] == "run_summary":
                payload = json.loads(row["new_payload_json"] or row["prev_payload_json"] or "null")
                if not _visible_summary(payload, device_id, actor_role):
                    continue
        items.append({
            "historyId": row["history_id"],
            "seq": row["seq"],
            "entityType": row["entity_type"],
            "entityId": row["entity_id"],
            "campusId": row["campus_id"],
            "actorDeviceId": row["actor_device_id"],
            "action": row["action"],
            "prevRevision": row["prev_revision"],
            "newRevision": row["new_revision"],
            "summary": row["summary"],
            "createdAt": row["created_at"],
            "revertsHistoryId": row["reverts_history_id"],
            "canRollback": _can_rollback_history_row(row, actor_role=actor_role, auth=auth),
        })
        if len(items) >= limit:
            break
    return {"items": items}


def rollback_v2_history(
    store,
    history_id: str,
    *,
    actor_device_id: str,
    actor_role: str,
) -> dict[str, Any]:
    db = store._db
    with store._lock:
        db.execute("BEGIN IMMEDIATE")
        try:
            entry = db.execute(
                "SELECT * FROM v2_entity_history WHERE history_id=?", (history_id,),
            ).fetchone()
            if entry is None:
                raise V2Error("not_found", "历史记录不存在", status=404)
            entity_type = entry["entity_type"]
            entity_id = entry["entity_id"]
            campus_id = entry["campus_id"]
            if entity_type == "run_summary":
                raise V2Error("read_only", "run_summary 仅由 Run 服务发布", status=403)
            if entity_type in IMMUTABLE_TYPES:
                raise V2Error("immutable_entity", f"{entity_type} 不允许回退", status=409)
            if entity_type == "policy_version" and actor_role != "desktop":
                raise V2Error("read_only", "policy_version 仅允许桌面管理端回退", status=403)
            if entity_type == "l3_memory" and actor_role == "mobile":
                auth = _authorization_row(db, actor_device_id)
                if not auth["allowL3Memory"]:
                    raise V2Error("authorization_required", "设备尚未获准写入 L3 记忆", status=403)

            if entry["action"] == "create" or (
                entry["prev_revision"] == 0
                and entry["prev_payload_json"] is None
                and not entry["prev_deleted"]
            ):
                target_deleted = True
                target_payload = None
            else:
                target_deleted = bool(entry["prev_deleted"])
                target_payload = (
                    None
                    if target_deleted or entry["prev_payload_json"] is None
                    else json.loads(entry["prev_payload_json"])
                )

            _validate_payload(entity_type, entity_id, campus_id, target_payload, target_deleted)
            _check_l3_total(db, entity_type, entity_id, target_payload, target_deleted)

            live = db.execute(
                "SELECT * FROM v2_entities WHERE entity_type=? AND entity_id=?",
                (entity_type, entity_id),
            ).fetchone()
            live_revision = live["revision"] if live else 0
            live_payload_json = live["payload_json"] if live else None
            live_deleted = int(live["deleted"]) if live else 0
            live_payload = json.loads(live_payload_json) if live_payload_json else None

            new_revision = live_revision + 1
            change_id = uuid4().hex
            timestamp = now_iso()
            target_payload_json = None if target_deleted else canonical_json(target_payload)

            db.execute(
                "INSERT INTO v2_entities(entity_type,entity_id,campus_id,revision,payload_json,deleted,updated_at) VALUES(?,?,?,?,?,?,?) "
                "ON CONFLICT(entity_type,entity_id) DO UPDATE SET campus_id=excluded.campus_id,revision=excluded.revision,payload_json=excluded.payload_json,deleted=excluded.deleted,updated_at=excluded.updated_at",
                (entity_type, entity_id, campus_id, new_revision, target_payload_json, int(target_deleted), timestamp),
            )
            envelope = {
                "schemaVersion": 2,
                "changeId": change_id,
                "entityType": entity_type,
                "entityId": entity_id,
                "campusId": campus_id,
                "baseRevision": live_revision,
                "revision": new_revision,
                "deleted": target_deleted,
                "updatedAt": timestamp,
                "payload": target_payload,
            }
            cursor = db.execute(
                "INSERT INTO v2_change_log(change_id,actor_device_id,entity_type,entity_id,campus_id,base_revision,revision,deleted,envelope_json,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)",
                (change_id, actor_device_id, entity_type, entity_id, campus_id, live_revision,
                 new_revision, int(target_deleted), canonical_json(envelope), timestamp),
            ).lastrowid
            if entity_type == "policy_version" and not target_deleted and target_payload.get("status") == "stable":
                db.execute(
                    "INSERT INTO v2_policy_pointers(channel,stable_entity_id,revision,updated_at) VALUES(?,?,?,?) "
                    "ON CONFLICT(channel) DO UPDATE SET "
                    "previous_stable_id=CASE WHEN stable_entity_id<>excluded.stable_entity_id THEN stable_entity_id ELSE previous_stable_id END,"
                    "stable_entity_id=excluded.stable_entity_id,revision=v2_policy_pointers.revision+1,updated_at=excluded.updated_at",
                    (str(target_payload.get("channel", "default")), entity_id, new_revision, timestamp),
                )
            summary_payload = target_payload if not target_deleted else live_payload
            new_history_id = _record_entity_history(
                db,
                seq=cursor,
                entity_type=entity_type,
                entity_id=entity_id,
                campus_id=campus_id,
                actor_device_id=actor_device_id,
                action="rollback",
                prev_revision=live_revision,
                new_revision=new_revision,
                prev_payload_json=live_payload_json,
                prev_deleted=live_deleted,
                new_payload_json=target_payload_json,
                new_deleted=int(target_deleted),
                summary=_history_summary("rollback", entity_type, summary_payload),
                reverts_history_id=history_id,
                created_at=timestamp,
            )
            db.commit()
        except BaseException:
            db.rollback()
            raise
    store.notify_v2_change()
    return {
        "status": "applied",
        "entityType": entity_type,
        "entityId": entity_id,
        "revision": new_revision,
        "historyId": new_history_id,
        "cursor": cursor,
    }


def confirm_fixed_appointment(
    store,
    actor_device_id: str,
    *,
    run_id: str,
    proposal_id: str,
    status: str,
    event_payload: dict[str, Any],
    block_payload: dict[str, Any],
    within_transaction: bool = False,
) -> dict[str, Any]:
    if not _is_one_of(status, {"pending", "accepted", "rejected", "applied", "superseded"}):
        raise V2Error("invalid_proposal_receipt", "proposal status 无效")
    request = {
        "runId": run_id, "proposalId": proposal_id, "status": status,
        "event": event_payload, "block": block_payload,
    }
    request_hash = _sha256(request)
    db = store._db
    if within_transaction and not db.in_transaction:
        raise RuntimeError("Fixed appointment requires a write transaction")
    with nullcontext() if within_transaction else store._write():
        prior_receipt = db.execute(
            "SELECT * FROM v2_proposal_receipts WHERE device_id=? AND run_id=? AND proposal_id=? AND status=?",
            (actor_device_id, run_id, proposal_id, status),
        ).fetchone()
        if prior_receipt:
            if prior_receipt["request_hash"] != request_hash:
                raise V2Error("proposal_receipt_conflict", "同一提案状态已有不同回执", status=409)
            result = json.loads(prior_receipt["receipt_json"])
            return result

        existing_group = []
        rows = db.execute(
            "SELECT entity_type,entity_id,payload_json,revision FROM v2_entities "
            "WHERE entity_type IN ('unified_event','scheduled_block') AND deleted=0"
        ).fetchall()
        for row in rows:
            payload = json.loads(row["payload_json"])
            if payload.get("runId") == run_id and payload.get("proposalId") == proposal_id:
                existing_group.append((row, payload))
        event_row = next((item for item in existing_group if item[0]["entity_type"] == "unified_event"), None)
        block_row = next((item for item in existing_group if item[0]["entity_type"] == "scheduled_block"), None)
        if existing_group and (event_row is None or block_row is None):
            raise V2Error("proposal_group_corrupt", "固定预约原子组数据不完整", status=409)

        if event_row and block_row:
            event_id, block_id = event_row[1]["id"], block_row[1]["id"]
            event_revision, block_revision = event_row[0]["revision"], block_row[0]["revision"]
            cursor = db.execute("SELECT COALESCE(MAX(seq),0) FROM v2_change_log").fetchone()[0]
        else:
            event = {**event_payload, "proposalId": proposal_id, "runId": run_id, "proposalStatus": status}
            block = {**block_payload, "proposalId": proposal_id, "runId": run_id}
            event_id = _text(event.get("id"), "event.id", maximum=128)
            block_id = _text(block.get("id"), "block.id", maximum=128)
            event_campus = event.get("campusId")
            block_campus = block.get("campusId")
            _validate_payload("unified_event", event_id, event_campus, event, False)
            _validate_payload("scheduled_block", block_id, block_campus, block, False)
            db.execute("SAVEPOINT v2_fixed_appointment")
            try:
                event_receipt = _apply_one(db, store, actor_device_id, "desktop", {
                    "schemaVersion": 2, "changeId": uuid4().hex, "entityType": "unified_event",
                    "entityId": event_id, "campusId": event_campus, "baseRevision": 0,
                    "revision": 1, "deleted": False, "updatedAt": event.get("updatedAt") or now_iso(),
                    "payload": event,
                }, {"authorizationRevision": 1, "allowL2Samples": True, "allowL3Memory": True})
                block_receipt = _apply_one(db, store, actor_device_id, "desktop", {
                    "schemaVersion": 2, "changeId": uuid4().hex, "entityType": "scheduled_block",
                    "entityId": block_id, "campusId": block_campus, "baseRevision": 0,
                    "revision": 1, "deleted": False, "updatedAt": block.get("updatedAt") or now_iso(),
                    "payload": block,
                }, {"authorizationRevision": 1, "allowL2Samples": True, "allowL3Memory": True})
                if event_receipt["status"] != "applied" or block_receipt["status"] != "applied":
                    raise V2Error("proposal_group_conflict", "固定预约已存在或发生 revision 冲突", status=409)
                db.execute("RELEASE v2_fixed_appointment")
            except BaseException:
                db.execute("ROLLBACK TO v2_fixed_appointment")
                db.execute("RELEASE v2_fixed_appointment")
                raise
            event_revision, block_revision = event_receipt["revision"], block_receipt["revision"]
            cursor = block_receipt["cursor"]

        result = {
            "status": "applied", "runId": run_id, "proposalId": proposal_id,
            "proposalStatus": status, "eventId": event_id, "eventRevision": event_revision,
            "blockId": block_id, "blockRevision": block_revision, "cursor": cursor,
        }
        db.execute(
            "INSERT INTO v2_proposal_receipts VALUES(?,?,?,?,?,?,?)",
            (actor_device_id, run_id, proposal_id, status, request_hash, canonical_json(result), now_iso()),
        )
        return result
