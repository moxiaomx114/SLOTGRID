"""Read-only week matrix aggregation for the desktop V2 console."""

from __future__ import annotations

import json
from datetime import date, timedelta

from course_term import course_term_info
from sync_v2_protocol import V2Error


def build_horizon_matrix(store, campus_id: str, start_date: str, days: int = 7,
                         owner_device_id: str | None = None) -> dict:
    try:
        start = date.fromisoformat(start_date)
        if start.isoformat() != start_date:
            raise ValueError
    except (TypeError, ValueError):
        raise V2Error("invalid_date", "start_date 必须使用 YYYY-MM-DD") from None
    if not isinstance(campus_id, str) or not campus_id or len(campus_id) > 128:
        raise V2Error("invalid_campus", "campus_id 无效")
    if type(days) is not int or not 1 <= days <= 31:
        raise V2Error("invalid_days", "days 必须为 1 至 31")

    end = start + timedelta(days=days - 1)
    with store._lock:
        def entity(entity_type):
            rows = store._db.execute(
                "SELECT entity_id,payload_json FROM v2_entities "
                "WHERE entity_type=? AND campus_id=? AND deleted=0",
                (entity_type, campus_id),
            ).fetchall()
            return {row["entity_id"]: json.loads(row["payload_json"])
                    for row in rows if row["payload_json"]}

        campus = entity("campus_v2").get(campus_id, {})
        catalog = entity("course_catalog").get(campus_id, {})
        courses = catalog.get("courses", []) if isinstance(catalog, dict) else []
        blocks_by_id = entity("scheduled_block")
        events = entity("unified_event")
        rules = entity("habit_rule")
        instances = entity("habit_instance")
        overrides = entity("day_override")
        if owner_device_id:
            batches = store._db.execute(
                "SELECT b.batch_id,b.run_id,b.affected_dates_json,b.status,b.created_at, "
                "(SELECT COUNT(*) FROM plan_batch_entities e WHERE e.batch_id=b.batch_id "
                "AND e.entity_type='scheduled_block') AS block_count,r.kind "
                "FROM plan_batches b LEFT JOIN v2_runs r ON r.id=b.run_id "
                "WHERE b.campus_id=? AND b.owner_device_id=? "
                "ORDER BY b.created_at DESC LIMIT 20", (campus_id, owner_device_id),
            ).fetchall()
        else:
            batches = []

    term_info = course_term_info(courses, start_date)

    schedule = []
    for course in courses:
        if not isinstance(course, dict):
            continue
        row = dict(course)
        row.setdefault("weekdays", [])
        row.setdefault("valid_from", "0001-01-01")
        row.setdefault("valid_to", "9999-12-31")
        row.setdefault("time", 480)
        row.setdefault("end_time", min(1440, int(row["time"]) + 100))
        row.setdefault("place", "")
        row.setdefault("delivery", "offline")
        schedule.append(row)

    days_out = []
    for offset in range(days):
        current = start + timedelta(days=offset)
        current_text = current.isoformat()
        weekday = current.isoweekday()
        day_courses = [course for course in schedule
                       if weekday in course["weekdays"]
                       and course["valid_from"] <= current_text <= course["valid_to"]
                       and _course_week_matches(course, current)]
        effective_courses = []
        for course in day_courses:
            course_key = f"{course.get('title', '').strip()}|{weekday}|{course.get('time', 0)}"
            matching_overrides = [item for item in overrides.values()
                                  if item.get("date") == current_text and item.get("courseKey") == course_key]
            override = max(matching_overrides, key=lambda item: item.get("updatedAt", ""), default=None)
            if override and override.get("kind") == "cancel":
                continue
            effective = dict(course)
            if override and override.get("kind") == "room_change":
                effective["place"] = override.get("newPlace", effective.get("place", ""))
            if override and override.get("kind") == "online":
                effective["delivery"] = "online"
            effective_courses.append(effective)
        day_courses = effective_courses
        day_blocks = [dict(block) for block in blocks_by_id.values()
                      if block.get("date") == current_text and block.get("status") in {"placed", "done"}]
        day_instances = []
        for rule in rules.values():
            if (rule.get("status", "active") != "active"
                    or weekday not in rule.get("weekdays", [])
                    or current_text < rule.get("startDate", "0001-01-01")
                    or (rule.get("endDate") and current_text > rule["endDate"])
                    or current_text in rule.get("exceptions", [])):
                continue
            found = next((item for item in instances.values()
                          if item.get("ruleId") == rule.get("id") and item.get("date") == current_text), None)
            day_instances.append({
                "id": found.get("id") if found else f"{rule.get('id')}:{current_text}",
                "ruleId": rule.get("id"), "title": rule.get("title", "习惯"),
                "date": current_text, "status": found.get("status", "planned") if found else "planned",
                "durationMin": rule.get("durationMin", 0),
                "timePreference": rule.get("timePreference", "any"),
                "fixedTime": bool(rule.get("fixedTime", False)),
                "endDate": rule.get("endDate"), "notes": rule.get("notes", ""),
            })

        matrix_blocks = []
        for course in day_courses:
            matrix_blocks.append({
                "id": course.get("courseId", f"course:{course.get('title', '')}:{course.get('time', 0)}"),
                "kind": "course", "title": course.get("title", "课程"),
                "startMin": int(course["time"]), "endMin": int(course["end_time"]),
                "nodeId": course.get("nodeId"), "place": course.get("place", ""), "status": "fixed",
            })
        for block in day_blocks:
            linked = events.get(block.get("eventId"), {})
            instance = instances.get(block.get("eventId"), {})
            rule = rules.get(block.get("ruleId") or instance.get("ruleId"), {})
            matrix_blocks.append({
                "id": block.get("id"),
                "kind": block.get("kind") or ("habit" if instance or rule else "task"),
                "title": linked.get("title") or instance.get("title") or rule.get("title")
                    or block.get("title") or block.get("eventId", "排程任务"),
                "startMin": int(block.get("startMin", 0)), "endMin": int(block.get("endMin", 0)),
                "nodeId": linked.get("nodeId"), "eventId": block.get("eventId"),
                "status": block.get("status", "placed"), "source": block.get("source", "auto"),
            })
        matrix_blocks.sort(key=lambda block: (block["startMin"], block["endMin"], block["kind"]))
        occupied = sorted((max(480, block["startMin"]), min(1290, block["endMin"]))
                          for block in matrix_blocks
                          if min(1290, block["endMin"]) > max(480, block["startMin"]))
        free_spans = []
        cursor = 480
        for block_start, block_end in occupied:
            if block_start > cursor:
                free_spans.append((cursor, block_start))
            cursor = max(cursor, block_end)
        if cursor < 1290:
            free_spans.append((cursor, 1290))
        days_out.append({
            "date": current_text, "weekday": weekday, "blocks": matrix_blocks,
            "habitInstances": day_instances,
            "free": {"minutes": sum(end_min - start_min for start_min, end_min in free_spans),
                     "maxWindowMinutes": max((end_min - start_min for start_min, end_min in free_spans), default=0),
                     "windows": [{"startMin": first, "endMin": last} for first, last in free_spans]},
        })

    recent_batches = []
    for row in batches:
        recent_batches.append({"batchId": row["batch_id"], "runId": row["run_id"],
                              "affectedDates": json.loads(row["affected_dates_json"]),
                              "status": row["status"], "createdAt": row["created_at"],
                              "blockCount": row["block_count"], "source": row["kind"] or "agent_dispatch"})

    return {"campusId": campus_id, "campusName": campus.get("name", ""),
            "startDate": start_date, "days": days,
            "endDate": end.isoformat(), **term_info,
            "items": days_out, "recentBatches": recent_batches}


def _course_week_matches(course, selected):
    parity = course.get("week_parity", "all")
    if parity == "all":
        return True
    try:
        term_start = date.fromisoformat(course.get("term_start", course["valid_from"]))
    except (TypeError, ValueError):
        return True
    selected_monday = selected - timedelta(days=selected.isoweekday() - 1)
    term_monday = term_start - timedelta(days=term_start.isoweekday() - 1)
    week_number = (selected_monday - term_monday).days // 7 + 1
    return parity == ("odd" if week_number % 2 else "even")
