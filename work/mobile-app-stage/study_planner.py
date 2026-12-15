"""Deadline-aware long-task scheduling across free campus class windows."""

from datetime import date, timedelta

from mobility import effective_edges
from routes import _shortest_walks
from schedule_intelligence import analyze_free_windows


def _clock(minutes):
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def plan_long_task_chunks(store, *, reference_date=None) -> dict:
    catalog = store.catalog()
    tasks = sorted(store.list_long_tasks("open"),
                   key=lambda row: (row["due_date"], -row["priority"], row["created_at"]))
    analysis = analyze_free_windows(catalog, reference_date=reference_date,
                                    buffer=store.get_buffer())
    plan_week_end = analysis["week_end"]
    windows = list(analysis["windows"])
    if tasks:
        last_due = date.fromisoformat(max(task["due_date"] for task in tasks))
        next_week = date.fromisoformat(analysis["week_end"]) + timedelta(days=1)
        while next_week <= last_due:
            next_analysis = analyze_free_windows(catalog, reference_date=next_week,
                                                 buffer=store.get_buffer())
            windows.extend(next_analysis["windows"])
            plan_week_end = next_analysis["week_end"]
            next_week = date.fromisoformat(next_analysis["week_end"]) + timedelta(days=1)
    settings = catalog.get("mobility", {"mode": "walk", "blocked_edges": []})
    graph = {}
    for left, right, minutes in effective_edges(catalog["edges"], **settings):
        graph.setdefault(left, []).append((right, minutes))
        graph.setdefault(right, []).append((left, minutes))
    remaining_by_id = {task["id"]: task["total_minutes"] for task in tasks}
    allocations = []
    windows = [window for window in windows if window["tier"] in {"deep", "golden"}]
    handoff = store.get_buffer() + 5
    windows.sort(key=lambda window: (
        0 if window["tier"] == "deep" else 1, window["date"], window["start"]))
    for window in windows:
        if window["kind"] == "full_day_free":
            origin = destination = ""
        else:
            origin, destination = window["from_place"], window["to_place"]
        cursor = window["start"]
        current_place = origin
        for task in tasks:
            if task["due_date"] < window["date"] or remaining_by_id[task["id"]] == 0:
                continue
            to_task = _shortest_walks(graph, current_place).get(task["place"]) if current_place else 0
            from_task = _shortest_walks(graph, task["place"]).get(destination) if destination else 0
            if to_task is None or from_task is None:
                continue
            first_start = cursor + (to_task if current_place else 0) + 5
            while remaining_by_id[task["id"]] > 0:
                start = max(cursor, first_start)
                available = window["end"] - start - (from_task if destination else 0) - handoff
                remaining = remaining_by_id[task["id"]]
                if available < task["chunk_min"]:
                    break
                minutes = min(task["chunk_max"], remaining, available)
                if remaining - minutes and remaining - minutes < task["chunk_min"]:
                    minutes = remaining - task["chunk_min"]
                if minutes < task["chunk_min"]:
                    break
                end = start + minutes
                remaining_by_id[task["id"]] -= minutes
                allocations.append({
                    "task_id": task["id"], "title": task["title"], "place": task["place"],
                    "date": window["date"], "weekday": window["weekday"],
                    "start": start, "end": end, "start_time": _clock(start), "end_time": _clock(end),
                    "minutes": minutes, "window_tier": window["tier"], "window_id": window["window_id"],
                    "_task": task, "_prefill": window["prefill_trip"],
                    "_trip_out": to_task, "_trip_back": from_task,
                })
                cursor = end
                current_place = task["place"]
                first_start = cursor + 5
    for task in tasks:
        task_allocations = [row for row in allocations if row["task_id"] == task["id"]]
        total = len(task_allocations)
        for index, row in enumerate(task_allocations, 1):
            row["chunk_index"] = index
            row["chunk_total"] = total
            prefill = dict(row.pop("_prefill"))
            row.pop("_trip_out")
            row.pop("_trip_back")
            task = row["_task"]
            prefill.update({
                "date": row["date"], "start": task["place"], "goal": task["place"],
                "now": max(0, row["start"] - 5),
                "class_time": min(1439, row["end"] + 5), "buffer": 0,
                "recommended_required": [], "recommended_optional": [],
            })
            row["prefill_trip"] = prefill
            row.pop("_task")
            row.pop("window_id")
    chunks = sorted(allocations, key=lambda row: (row["date"], row["start"], row["task_id"]))
    unscheduled = []
    for task in tasks:
        gap = remaining_by_id[task["id"]]
        if gap:
            unscheduled.append({
                "task_id": task["id"], "title": task["title"], "unscheduled_minutes": gap,
                "reason": (f"截至 {task['due_date']}，截止日前的深学与黄金空窗扣除往返步行"
                           f"及衔接缓冲后仍缺 {gap} 分钟。"),
            })
    return {"week_start": analysis["week_start"], "week_end": plan_week_end,
            "chunks": chunks, "unscheduled": unscheduled}
