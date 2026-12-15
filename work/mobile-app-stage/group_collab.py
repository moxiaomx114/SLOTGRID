"""Shared free-time and campus errand coordination for local class schedules."""

from datetime import timedelta

from mobility import effective_edges
from routes import _shortest_walks
from schedule_intelligence import _reference_monday, _week_matches


def _active_courses(courses, current):
    return sorted((row for row in courses
                   if current.isoweekday() in row.get("weekdays", [])
                   and row.get("valid_from", "0001-01-01") <= current.isoformat() <=
                   row.get("valid_to", "9999-12-31")
                   and _week_matches(row, current)),
                  key=lambda row: (row["time"], row.get("end_time", row["time"] + 100)))


def _nodes(catalog):
    return sorted({place for edge in catalog["edges"] for place in edge[:2]})


def _categories(place):
    result = set()
    if any(word in place for word in ("食堂", "餐厅")):
        result.add("meal")
    if any(word in place for word in ("图书", "阅览", "自习", "教学楼", "教室")):
        result.add("study")
    return result


def _graph(store):
    catalog = store.catalog()
    mobility = catalog.get("mobility", {"mode": "walk", "blocked_edges": []})
    edges = effective_edges(catalog["edges"], **mobility)
    graph = {}
    for left, right, minutes in edges:
        graph.setdefault(left, []).append((right, minutes))
        graph.setdefault(right, []).append((left, minutes))
    return catalog, graph


def find_group_windows(store, peer_ids=None, *, reference_date=None, min_minutes=30,
                       purpose="any") -> dict:
    if type(min_minutes) is not int or min_minutes < 0:
        raise ValueError("最短共同空窗须为非负整数")
    if purpose not in {"any", "meal", "study"}:
        raise ValueError("聚会目的须为 any、meal 或 study")
    catalog, graph = _graph(store)
    peers = store.list_peer_schedules()
    selected_ids = ({peer["peer_id"] for peer in peers} if peer_ids is None else set(peer_ids))
    if selected_ids - {peer["peer_id"] for peer in peers}:
        raise ValueError("所选室友编号不存在")
    members = [{"member_id": "self", "name": "本人", "courses": catalog.get("schedule", [])}]
    members.extend({"member_id": peer["peer_id"], "name": peer["name"], "courses": peer["courses"]}
                   for peer in peers if peer["peer_id"] in selected_ids)
    monday = _reference_monday(reference_date)
    buffer_minutes = store.get_buffer()
    places = _nodes(catalog)
    matching = [place for place in places if purpose == "any" or purpose in _categories(place)]
    # A campus without a purpose-matching node still offers the closest available campus node.
    candidates = matching or places
    windows = []
    for offset in range(7):
        current = monday + timedelta(days=offset)
        daily = [_active_courses(member["courses"], current) for member in members]
        boundaries = sorted({480, 1290, *(course["time"] for rows in daily for course in rows),
                             *(course.get("end_time", min(1440, course["time"] + 100))
                               for rows in daily for course in rows)})
        for start, end in zip(boundaries, boundaries[1:]):
            if start >= end or any(any(course["time"] < end and
                                       course.get("end_time", min(1440, course["time"] + 100)) > start
                                       for course in rows) for rows in daily):
                continue
            previous, following = [], []
            for rows in daily:
                previous.append(next((row for row in reversed(rows)
                                      if row.get("end_time", min(1440, row["time"] + 100)) <= start), None))
                following.append(next((row for row in rows if row["time"] >= end), None))
            recommendations = []
            for place in candidates:
                member_rows, arrivals, departures = [], [], []
                for member, prior, next_course in zip(members, previous, following):
                    from_place = prior["place"] if prior else None
                    to_place = next_course["place"] if next_course else None
                    inbound = graph if from_place is not None else {}
                    outbound = graph if to_place is not None else {}
                    walk_in = _shortest_walks(inbound, from_place).get(place) if from_place else 0
                    walk_out = _shortest_walks(outbound, place).get(to_place) if to_place else 0
                    if walk_in is None or walk_out is None:
                        member_rows = []
                        break
                    member_rows.append({
                        "member_id": member["member_id"], "name": member["name"],
                        "from_place": from_place, "to_place": to_place,
                        "walk_to_meeting": walk_in, "walk_from_meeting": walk_out,
                        "walk_minutes": walk_in + walk_out,
                    })
                    arrivals.append(start + walk_in + buffer_minutes)
                    departures.append(end - walk_out - buffer_minutes)
                if not member_rows:
                    continue
                meeting_start, meeting_end = max(arrivals), min(departures)
                net = max(0, meeting_end - meeting_start)
                if net < min_minutes:
                    continue
                walk_times = [row["walk_minutes"] for row in member_rows]
                recommendations.append({
                    "meeting_place": place, "group_net_minutes": net,
                    "max_member_walk": max(walk_times, default=0),
                    "total_member_walk": sum(walk_times), "members": member_rows,
                    "meeting_start": meeting_start, "meeting_end": meeting_end,
                })
            if recommendations:
                best = min(recommendations, key=lambda row: (
                    row["max_member_walk"], row["total_member_walk"],
                    -row["group_net_minutes"], row["meeting_place"]))
                windows.append({
                    "date": current.isoformat(), "weekday": current.isoweekday(),
                    "start": start, "end": end,
                    "start_time": f"{start // 60:02d}:{start % 60:02d}",
                    "end_time": f"{end // 60:02d}:{end % 60:02d}",
                    **best,
                })
    windows.sort(key=lambda row: (row["date"], row["start"], row["meeting_place"]))
    return {"week_start": monday.isoformat(), "week_end": (monday + timedelta(days=6)).isoformat(),
            "purpose": purpose, "members": [{"member_id": row["member_id"], "name": row["name"]}
                                            for row in members], "windows": windows,
            "best": (min(windows, key=lambda row: (
                row["max_member_walk"], row["total_member_walk"],
                -row["group_net_minutes"], row["date"], row["start"]))
                     if windows else None)}


def find_errand_helpers(store, peer_ids=None, *, task_place, weekday=None,
                        reference_date=None) -> list[dict]:
    catalog, graph = _graph(store)
    if task_place not in _nodes(catalog):
        raise ValueError("代取地点不在当前路网中")
    if weekday is not None and (type(weekday) is not int or not 1 <= weekday <= 7):
        raise ValueError("星期须为 1 至 7 的整数")
    peers = store.list_peer_schedules()
    selected_ids = ({peer["peer_id"] for peer in peers} if peer_ids is None else set(peer_ids))
    if selected_ids - {peer["peer_id"] for peer in peers}:
        raise ValueError("所选室友编号不存在")
    monday = _reference_monday(reference_date)
    buffer_minutes = store.get_buffer()
    rows = []
    for peer in peers:
        if peer["peer_id"] not in selected_ids:
            continue
        for offset in range(7):
            current = monday + timedelta(days=offset)
            if weekday is not None and current.isoweekday() != weekday:
                continue
            courses = _active_courses(peer["courses"], current)
            for prior, following in zip(courses, courses[1:]):
                direct = _shortest_walks(graph, prior["place"]).get(following["place"])
                via_task = _shortest_walks(graph, prior["place"]).get(task_place)
                onward = _shortest_walks(graph, task_place).get(following["place"])
                if direct is None or via_task is None or onward is None:
                    continue
                gap = following["time"] - prior.get("end_time", min(1440, prior["time"] + 100))
                detour = max(0, via_task + onward - direct)
                slack = max(0, gap - via_task - onward - buffer_minutes)
                rows.append({
                    "peer_id": peer["peer_id"], "name": peer["name"],
                    "date": current.isoformat(), "weekday": current.isoweekday(),
                    "from_place": prior["place"], "to_place": following["place"],
                    "task_place": task_place, "start": prior.get("end_time", prior["time"] + 100),
                    "end": following["time"], "direct_minutes": direct,
                    "detour_minutes": detour, "net_minutes_after": slack,
                    "reason": (f"{peer['name']}周{current.isoweekday()}课间从{prior['place']}前往"
                               f"{following['place']}，顺路经过{task_place}仅绕行增加{detour}分钟，"
                               f"往返代取后仍有{slack}分钟课间余量。"),
                })
    return sorted(rows, key=lambda row: (
        row["detour_minutes"], -row["net_minutes_after"], row["date"], row["start"], row["name"]))

def find_anonymous_group_windows(request, *, campus, reference_date=None, min_minutes=30):
    """Find common windows using ephemeral member keys and anonymous busy intervals."""
    import heapq
    import re
    from datetime import date, timedelta

    if not isinstance(request, dict):
        raise ValueError("anonymous_request_invalid")
    _reject_sensitive_keys(request)
    if set(request) - {"members", "referenceDate", "minMinutes", "purpose"}:
        raise ValueError("anonymous_request_fields_invalid")
    members = request.get("members")
    if not isinstance(members, list) or not 2 <= len(members) <= 32:
        raise ValueError("anonymous_members_invalid")
    if type(min_minutes) is not int or min_minutes < 0:
        raise ValueError("anonymous_min_minutes_invalid")
    normalized = []
    seen_keys = set()
    for member in members:
        if not isinstance(member, dict) or set(member) - {"memberKey", "busyRanges", "nodeId"}:
            raise ValueError("anonymous_member_fields_invalid")
        key = member.get("memberKey")
        if not isinstance(key, str) or not 1 <= len(key) <= 64 or not re.fullmatch(r"[A-Za-z0-9_-]+", key):
            raise ValueError("anonymous_member_key_invalid")
        if key in seen_keys:
            raise ValueError("anonymous_member_key_duplicate")
        seen_keys.add(key)
        node_id = member.get("nodeId")
        if node_id is not None and (not isinstance(node_id, str) or len(node_id) > 128):
            raise ValueError("anonymous_node_invalid")
        ranges = member.get("busyRanges", [])
        if not isinstance(ranges, list) or len(ranges) > 512:
            raise ValueError("anonymous_busy_ranges_invalid")
        safe_ranges = []
        for item in ranges:
            if not isinstance(item, dict) or set(item) - {"date", "startMin", "endMin"}:
                raise ValueError("anonymous_busy_range_fields_invalid")
            try:
                parsed_date = date.fromisoformat(item["date"])
            except (ValueError, TypeError, KeyError):
                raise ValueError("anonymous_busy_date_invalid") from None
            start, end = item.get("startMin"), item.get("endMin")
            if type(start) is not int or type(end) is not int or not 0 <= start < end <= 1440:
                raise ValueError("anonymous_busy_interval_invalid")
            safe_ranges.append((parsed_date.isoformat(), start, end))
        normalized.append({"key": key, "nodeId": node_id, "busy": safe_ranges})

    campus_nodes = {item["id"]: item for item in campus.get("nodes", [])}
    if not campus_nodes:
        raise ValueError("campus_nodes_missing")
    if any(member["nodeId"] and member["nodeId"] not in campus_nodes for member in normalized):
        raise ValueError("anonymous_node_unknown")
    edges = {}
    for edge in campus.get("edges", []):
        if edge.get("attr") == "blocked":
            continue
        left, right = edge.get("from"), edge.get("to")
        minutes = max(0, int(edge.get("walkMin", 0)))
        edges.setdefault(left, []).append((right, minutes))
        edges.setdefault(right, []).append((left, minutes))

    def distances(origin):
        if origin is None:
            return {node_id: 0 for node_id in campus_nodes}
        result = {origin: 0}
        pending = [(0, origin)]
        while pending:
            cost, current = heapq.heappop(pending)
            if cost != result[current]:
                continue
            for neighbor, weight in edges.get(current, []):
                next_cost = cost + weight
                if next_cost < result.get(neighbor, 10**9):
                    result[neighbor] = next_cost
                    heapq.heappush(pending, (next_cost, neighbor))
        return result

    start_day = reference_date or request.get("referenceDate") or date.today().isoformat()
    try:
        first_day = date.fromisoformat(start_day)
    except (ValueError, TypeError):
        raise ValueError("anonymous_reference_date_invalid") from None
    horizon = (first_day - timedelta(days=first_day.weekday()))
    windows = []
    for offset in range(14):
        current = horizon + timedelta(days=offset)
        if current < first_day:
            continue
        boundaries = {480, 1290}
        for member in normalized:
            for busy_date, start, end in member["busy"]:
                if busy_date == current.isoformat():
                    boundaries.update((max(480, start), min(1290, end)))
        ordered = sorted(boundaries)
        for left, right in zip(ordered, ordered[1:]):
            if left >= right:
                continue
            if any(busy_date == current.isoformat() and start < right and end > left
                   for member in normalized for busy_date, start, end in member["busy"]):
                continue
            if right - left < min_minutes:
                continue
            choices = []
            for node_id, node in campus_nodes.items():
                travel = [distances(member["nodeId"]).get(node_id) for member in normalized]
                if any(value is None for value in travel):
                    continue
                choices.append((max(travel, default=0), sum(travel), node_id, node))
            if not choices:
                continue
            maximum_walk, total_walk, node_id, node = min(choices)
            helpers = []
            for member in normalized:
                travel = distances(member["nodeId"]).get(node_id)
                if travel is not None and travel <= maximum_walk:
                    helpers.append({"memberKey": member["key"], "nodeId": node_id,
                                    "detourMinutes": max(0, total_walk - travel)})
            windows.append({
                "date": current.isoformat(), "start": left, "end": right,
                "startTime": f"{left // 60:02d}:{left % 60:02d}",
                "endTime": f"{right // 60:02d}:{right % 60:02d}",
                "meetingNodeId": node_id, "meetingPlace": node.get("name", node_id),
                "memberCount": len(normalized), "maxWalkMinutes": maximum_walk,
                "totalWalkMinutes": total_walk, "errandCandidates": helpers,
            })
    windows.sort(key=lambda item: (item["date"], item["start"], item["maxWalkMinutes"],
                                   item["totalWalkMinutes"], item["meetingNodeId"]))
    best = min(windows, key=lambda item: (-item["end"] + item["start"],
                                          item["maxWalkMinutes"], item["totalWalkMinutes"],
                                          item["date"], item["start"])) if windows else None
    if best:
        best["meeting_start"] = best["start"]
        best["meeting_end"] = best["end"]
    return {"week_start": horizon.isoformat(),
            "week_end": (horizon + timedelta(days=13)).isoformat(),
            "memberCount": len(normalized), "windows": windows, "best": best}


def _reject_sensitive_keys(value):
    forbidden = {"name", "courseName", "course_name", "credential", "token", "password",
                 "email", "phone", "studentId", "student_id", "rawText"}
    if isinstance(value, dict):
        if any(str(key) in forbidden for key in value):
            raise ValueError("anonymous_sensitive_field")
        for item in value.values():
            _reject_sensitive_keys(item)
    elif isinstance(value, list):
        for item in value:
            _reject_sensitive_keys(item)

