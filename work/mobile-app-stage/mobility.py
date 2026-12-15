"""Campus travel settings and deterministic topology for the workbench."""

from math import ceil, sqrt
from copy import deepcopy

import routes
from routes import _shortest_walks


MOBILITY_PROFILES = {
    "walk": {"id": "walk", "name": "常规步行", "factor": 1.0, "min_minutes": 1, "queue_delta": 0},
    "bike": {"id": "bike", "name": "骑行跨区", "factor": 0.45, "min_minutes": 2,
             "short_threshold": 3, "queue_delta": 0},
    "snow": {"id": "snow", "name": "雨雪慢行", "factor": 1.35, "min_minutes": 1, "queue_delta": 3},
}


def list_mobility_profiles():
    return [dict(profile) for profile in MOBILITY_PROFILES.values()]


def _link(left, right):
    return tuple(sorted((left, right)))


def validate_mobility_settings(edges, mode, blocked_edges):
    if not isinstance(mode, str) or mode not in MOBILITY_PROFILES:
        raise ValueError("未知通行方式")
    if not isinstance(blocked_edges, (list, tuple)):
        raise ValueError("封闭路段须为起止地点列表")
    known = {_link(left, right) for left, right, _ in edges}
    blocked = set()
    for pair in blocked_edges:
        if (not isinstance(pair, (list, tuple)) or len(pair) != 2
                or not all(isinstance(place, str) for place in pair) or _link(*pair) not in known):
            raise ValueError("封闭路段必须引用当前校园的步行边")
        blocked.add(_link(*pair))
    if known and blocked == known:
        raise ValueError("至少保留一条可通行路段")
    return {"mode": mode, "blocked_edges": [list(pair) for pair in sorted(blocked)]}


def effective_edges(edges, *, mode="walk", blocked_edges=()) -> list[list]:
    if not isinstance(mode, str) or mode not in MOBILITY_PROFILES:
        raise ValueError("未知通行方式")
    profile = MOBILITY_PROFILES[mode]
    blocked = {_link(*pair) for pair in blocked_edges}
    adjusted = []
    for left, right, minutes in edges:
        if _link(left, right) in blocked:
            continue
        if mode == "bike" and minutes > profile["short_threshold"]:
            minutes = max(profile["min_minutes"], round(minutes * profile["factor"]))
        elif mode == "snow":
            minutes = ceil(minutes * 135 / 100)
        adjusted.append([left, right, minutes])
    return adjusted


def suggest_bike_recovery(snapshot, result, *, current_mode="walk", blocked_edges=()) -> list[dict]:
    """Suggest an independently audited bike plan when the current mode falls short."""
    if (current_mode == "bike" or not snapshot.get("edges")
            or not (result.get("status") == "handoff" or result.get("skipped"))):
        return []
    base_edges = snapshot.get("mobility_base_edges", snapshot["edges"])
    bike_snapshot = deepcopy(snapshot)
    bike_snapshot["edges"] = effective_edges(base_edges, mode="bike",
                                               blocked_edges=blocked_edges)
    bike_plan = routes.plan(bike_snapshot)
    if bike_plan.get("status") != "ok" or routes.audit(bike_snapshot, bike_plan):
        return []

    if result.get("status") == "handoff":
        task_names = {task["id"]: task.get("label", task["id"])
                      for task in snapshot.get("tasks", ())}
        recovered_names = [task_names.get(stop["id"], stop["id"])
                           for stop in bike_plan.get("stops", ())]
        walk_snapshot = deepcopy(snapshot)
        walk_snapshot["edges"] = effective_edges(base_edges, mode="walk",
                                                  blocked_edges=blocked_edges)
        relaxed_deadline = (snapshot["now"] + sum(edge[2] for edge in base_edges)
                            + sum(task.get("queue", 0) + task.get("service", 0)
                                  for task in snapshot.get("tasks", ())) + 1)
        walk_snapshot["deadline"] = min(1440, max(snapshot["deadline"], relaxed_deadline))
        walk_plan = routes.plan(walk_snapshot)
        saved_minutes = (walk_plan["arrival"] - bike_plan["arrival"]
                         if walk_plan.get("status") == "ok"
                         and not routes.audit(walk_snapshot, walk_plan) else 0)
        return [{
            "kind": "bike_rescue_handoff", "suggested_mode": "bike",
            "arrival": bike_plan["arrival"],
            "arrival_clock": f"{bike_plan['arrival'] // 60:02d}:{bike_plan['arrival'] % 60:02d}",
            "saved_minutes": max(0, saved_minutes),
            "recovered_tasks": recovered_names,
            "summary": f"步行无法准时，若改骑行跨区预计 {bike_plan['arrival'] // 60:02d}:{bike_plan['arrival'] % 60:02d} 到教室，可准时完成必办事项。",
        }]
    if result.get("status") == "ok":
        recovered = set(result.get("skipped", ())) - set(bike_plan.get("skipped", ()))
        saved = result.get("arrival", 0) - bike_plan.get("arrival", 0)
        if recovered or saved >= 5:
            task_names = {task["id"]: task.get("label", task["id"])
                          for task in snapshot.get("tasks", ())}
            recovered_names = [task_names.get(task_id, task_id) for task_id in sorted(recovered)]
            return [{
                "kind": "bike_rescue_optional", "suggested_mode": "bike",
                "arrival": bike_plan["arrival"],
                "arrival_clock": f"{bike_plan['arrival'] // 60:02d}:{bike_plan['arrival'] % 60:02d}",
                "saved_minutes": saved, "recovered_tasks": recovered_names,
                "summary": f"改骑行可提前到课 {saved} 分钟" +
                           (f"，并顺带完成{'、'.join(recovered_names)}。" if recovered_names else "。"),
            }]
    return []


def _kind(place):
    for kind, terms in (
        ("classroom", ("教学楼", "教室", "实验楼", "学院")),
        ("food", ("食堂", "餐厅")),
        ("parcel", ("驿站", "快递", "丰巢")),
        ("study", ("图书", "阅览", "自习")),
        ("service", ("打印", "文印", "商店")),
    ):
        if any(term in place for term in terms):
            return kind
    return "place"


def _planned_path(edges, waypoints):
    graph = {}
    for left, right, minutes in edges:
        graph.setdefault(left, []).append((right, minutes))
        graph.setdefault(right, []).append((left, minutes))
    if not waypoints:
        return []
    path = [waypoints[0]]
    for origin, target in zip(waypoints, waypoints[1:]):
        distances = _shortest_walks(graph, origin)
        if target not in distances:
            return []
        segment = []
        while target != origin:
            segment.append(target)
            target = min(neighbor for neighbor, minutes in graph[target]
                         if distances.get(neighbor, -1) + minutes == distances[target]
                         and neighbor in distances)
        path.extend(reversed(segment))
    return path


def compute_campus_topology(catalog, *, active_trip=None, mobility=None) -> dict:
    settings = mobility if mobility is not None else catalog.get("mobility", {})
    base = catalog["edges"]
    blocked = {_link(*pair) for pair in settings.get("blocked_edges", ())}
    effective = effective_edges(base, mode=settings.get("mode", "walk"),
                                blocked_edges=settings.get("blocked_edges", ()))
    weights = {}
    for left, right, minutes in effective:
        key = _link(left, right)
        weights[key] = min(weights.get(key, minutes), minutes)
    trip = active_trip or {}
    snapshot = trip.get("snapshot", {})
    result = trip.get("result") or {}
    start, goal = snapshot.get("start"), snapshot.get("goal")
    stops = result.get("stops", []) if result.get("status") == "ok" else []
    order = {}
    for index, stop in enumerate(stops, 1):
        order.setdefault(stop["place"], index)
    route_path = []
    if result.get("status") == "ok" and start and goal:
        # A previously planned route retains its original weights until it is replanned.
        route_path = _planned_path(snapshot.get("edges", effective), [start, *(
            stop["place"] for stop in stops), goal])
        if any(_link(left, right) not in weights for left, right in zip(route_path, route_path[1:])):
            route_path = []
    highlighted = {_link(left, right) for left, right in zip(route_path, route_path[1:])}
    places = sorted({place for left, right, _ in base for place in (left, right)},
                    key=lambda place: (_kind(place), place))
    columns = min(5, max(1, ceil(sqrt(len(places) * 1.6))))
    rows = max(1, ceil(len(places) / columns))
    nodes = []
    for index, place in enumerate(places):
        row, column = divmod(index, columns)
        count = min(columns, len(places) - row * columns)
        x = round((column + 0.5) * 640 / count, 2)
        y = round(26 + (row + 0.5) * 298 / rows, 2)
        nodes.append({"id": place, "x": x, "y": y, "kind": _kind(place),
                      "is_start": place == start, "is_goal": place == goal,
                      "stop_order": order.get(place)})
    edges = [{"from": left, "to": right, "base_minutes": minutes,
              "effective_minutes": None if _link(left, right) in blocked else effective_edges(
                  [(left, right, minutes)], mode=settings.get("mode", "walk"))[0][2],
              "blocked": _link(left, right) in blocked, "highlighted": _link(left, right) in highlighted}
             for left, right, minutes in base]
    return {"width": 640, "height": 360, "nodes": nodes, "edges": edges, "route_path": route_path}
