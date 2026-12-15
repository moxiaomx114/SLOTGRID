"""校园小路网的确定性规划及独立验算。所有时刻均以当天零点起的分钟数表示。"""

import heapq
from itertools import permutations
from math import inf


MAX_TASKS = 8


def _time(minutes):
    return f"{minutes // 60:02d}:{minutes % 60:02d}"


def _valid_int(value, minimum=0, maximum=None):
    return type(value) is int and value >= minimum and (maximum is None or value <= maximum)


def _name(value):
    return isinstance(value, str) and bool(value.strip())


def _read(snapshot):
    if not isinstance(snapshot, dict):
        raise ValueError("请提供行程信息。")
    if not all(_name(snapshot.get(k)) for k in ("start", "goal")):
        raise ValueError("请确认当前位置及下一节课的地点。")
    if not all(_valid_int(snapshot.get(k), 0, 1440) for k in ("now", "deadline")):
        raise ValueError("请确认当前时刻和当天最晚到达时刻。")
    tasks = snapshot.get("tasks")
    if not isinstance(tasks, list) or len(tasks) > MAX_TASKS:
        raise ValueError(f"一次课间可安排最多 {MAX_TASKS} 件事，请确认或拆分待办。")
    ids = set()
    for task in tasks:
        if not isinstance(task, dict) or not all(_name(task.get(k)) for k in ("id", "label", "place")):
            raise ValueError("请补全每件待办的编号、名称和办理地点。")
        if task["id"] in ids:
            raise ValueError(f"待办编号重复：{task['id']}，请重新确认。")
        ids.add(task["id"])
        if not all(_valid_int(task.get(k)) for k in ("service", "queue", "priority")):
            raise ValueError(f"请确认“{task['label']}”的办理时长、排队估算及优先级。")
        if type(task.get("required")) is not bool:
            raise ValueError(f"请确认“{task['label']}”是否必办。")
        if not all(_valid_int(task.get(k), 0, 1440) for k in ("opens", "closes")) or task["opens"] > task["closes"]:
            raise ValueError(f"请确认“{task['label']}”当天的办理时段。")
    graph = {}
    if not isinstance(snapshot.get("edges"), list):
        raise ValueError("请提供路网。")
    for edge in snapshot["edges"]:
        if not isinstance(edge, (list, tuple)) or len(edge) != 3:
            raise ValueError("步行路段需要起点、终点和分钟数。")
        left, right, walk = edge
        if not _name(left) or not _name(right) or not _valid_int(walk):
            raise ValueError("请确认步行路段的地点及分钟数。")
        graph.setdefault(left, []).append((right, walk))
        graph.setdefault(right, []).append((left, walk))
    places = {snapshot["start"], snapshot["goal"], *(t["place"] for t in tasks)}
    distances = {place: _shortest_walks(graph, place) for place in places}
    return distances


def _shortest_walks(graph, source):
    times = {source: 0}
    queue = [(0, source)]
    while queue:
        elapsed, place = heapq.heappop(queue)
        if elapsed != times[place]:
            continue
        for neighbor, minutes in graph.get(place, []):
            total = elapsed + minutes
            if total < times.get(neighbor, inf):
                times[neighbor] = total
                heapq.heappush(queue, (total, neighbor))
    return times


def _handoff(reason, tasks=()):
    return {"status": "handoff", "reason": reason, "stops": [], "arrival": None,
            "skipped": [t["id"] for t in tasks], "advice": []}


def _conflict_reason(snapshot, dist):
    tasks = [t for t in snapshot["tasks"] if t["required"]]
    start, goal = snapshot["start"], snapshot["goal"]
    direct = dist[start].get(goal, inf)
    if direct == inf:
        return f"路网中缺少从{start}到{goal}的可达路径，请核对步行路段。"
    if snapshot["now"] + direct > snapshot["deadline"]:
        return f"直接走到{goal}也要到 {_time(snapshot['now'] + direct)}，晚于 {_time(snapshot['deadline'])}。请确认到达要求。"
    for task in tasks:
        place = task["place"]
        if place not in dist[start] or goal not in dist[place]:
            return f"缺少经过{place}的步行连接，无法核实必办事项“{task['label']}”。"
        soonest = max(snapshot["now"] + dist[start][place], task["opens"]) + task["queue"] + task["service"]
        if soonest > task["closes"]:
            return f"“{task['label']}”最早 {_time(soonest)} 办完，超过 {_time(task['closes'])} 关闭时刻。请确认是否延后。"
        if soonest + dist[place][goal] > snapshot["deadline"]:
            return f"仅完成“{task['label']}”也要 {_time(soonest + dist[place][goal])} 才到课。请确认该事项或到达要求。"
    names = "、".join(f"{t['label']}（{_time(t['opens'])}–{_time(t['closes'])}）" for t in tasks)
    return f"必办事项 {names} 无法兼顾，并在 {_time(snapshot['deadline'])} 前到达{goal}。请决定调整哪一项。"


def _advice(snapshot, dist, stops, skipped):
    by_id = {t["id"]: t for t in snapshot["tasks"]}
    goal = snapshot["goal"]
    next_place, latest_arrival = goal, snapshot["deadline"]
    instructions = []
    for stop in reversed(stops):
        task = by_id[stop["id"]]
        latest_end = min(task["closes"], latest_arrival - dist[task["place"]][next_place])
        latest_begin = latest_end - task["service"]
        instructions.append(f"{task['label']}：最晚 {_time(latest_begin)} 开始办理，{_time(latest_end)} 办完离开。")
        latest_arrival = latest_begin - task["queue"]
        next_place = task["place"]
    instructions.reverse()
    start = snapshot["start"]
    leave = latest_arrival - dist[start][next_place]
    for task_id in skipped:
        task = by_id[task_id]
        if task["place"] == start:
            latest_begin = min(leave, task["closes"]) - task["service"]
            instructions.append(f"建议推迟{task['label']}。从{start}最晚 {_time(leave)} 离开；"
                                f"如要办理，最晚 {_time(latest_begin)} 开始。预计需排队 {task['queue']} 分钟。")
        else:
            instructions.append(f"本次暂缓{task['label']}，优先满足已选事项及到课时限。")
    return instructions


def plan(snapshot):
    """在小规模路网中搜索可行日程，优先保留必办和高优先级可选事项。"""
    try:
        dist = _read(snapshot)
    except ValueError as error:
        return _handoff(str(error))
    tasks = snapshot["tasks"]
    goal, deadline = snapshot["goal"], snapshot["deadline"]
    required = {t["id"] for t in tasks if t["required"]}
    best_score, best_stops, best_arrival = None, [], None
    # 每个（已办集合，当前位置）只保留最早离开时刻；早到可以等待开门。
    earliest = {}

    def search(place, minute, done, stops, priority):
        nonlocal best_score, best_stops, best_arrival
        key = (done, place)
        if minute >= earliest.get(key, inf):
            return
        earliest[key] = minute
        arrival = minute + dist[place].get(goal, inf)
        if arrival > deadline:
            return
        if required.issubset(done):
            score = (priority, len(done), -arrival)
            if best_score is None or score > best_score:
                best_score, best_stops, best_arrival = score, stops, arrival
        for task in tasks:
            task_id, target = task["id"], task["place"]
            if task_id in done:
                continue
            at = minute + dist[place].get(target, inf)
            begin = max(at, task["opens"]) + task["queue"]
            end = begin + task["service"]
            if end <= task["closes"]:
                stop = {"id": task_id, "place": target, "arrival": at, "begin": begin, "end": end}
                gain = 0 if task["required"] else task["priority"]
                search(target, end, done | {task_id}, stops + [stop], priority + gain)

    search(snapshot["start"], snapshot["now"], frozenset(), [], 0)
    if best_score is None:
        return _handoff(_conflict_reason(snapshot, dist), tasks)
    selected = {stop["id"] for stop in best_stops}
    skipped = [t["id"] for t in tasks if t["id"] not in selected]
    return {"status": "ok", "reason": "可按预计耗时完成所选事项并准时到达。",
            "stops": best_stops, "arrival": best_arrival, "skipped": skipped,
            "advice": _advice(snapshot, dist, best_stops, skipped)}


def _required_fit(snapshot, dist):
    # 审核主动停止时只枚举必办顺序；可选事项不能让不可行的必办任务变得可行。
    required = [t for t in snapshot["tasks"] if t["required"]]
    for order in permutations(required):
        place, minute = snapshot["start"], snapshot["now"]
        for task in order:
            minute += dist[place].get(task["place"], inf)
            minute = max(task["opens"], minute) + task["queue"] + task["service"]
            place = task["place"]
            if minute > min(task["closes"], snapshot["deadline"]):
                break
        else:
            if minute + dist[place].get(snapshot["goal"], inf) <= snapshot["deadline"]:
                return True
    return False


def audit(snapshot, candidate):
    """使用原始有效约束重算，不依赖规划器的时间表或搜索结果。空列表表示通过。"""
    if not isinstance(candidate, dict) or candidate.get("status") not in ("ok", "handoff"):
        return ["候选缺少合法状态。"]
    try:
        dist = _read(snapshot)
    except ValueError as error:
        if candidate["status"] == "handoff" and candidate.get("reason") == str(error):
            if candidate.get("arrival") is None and candidate.get("stops") == []:
                return []
            return ["请明确接管原因，并清除不可交付的时间表。"]
        return [str(error)]
    if candidate["status"] == "handoff":
        if _required_fit(snapshot, dist):
            return ["复核发现一条满足必办事项与到达时限的路线，请重新规划。"]
        if not candidate.get("reason") or candidate.get("arrival") is not None or candidate.get("stops") != []:
            return ["请明确接管原因，并清除不可交付的时间表。"]
        return []
    stops = candidate.get("stops")
    if not isinstance(stops, list):
        return ["缺少候选站点列表。"]
    by_id = {t["id"]: t for t in snapshot["tasks"]}
    seen = set()
    errors = []
    place, minute = snapshot["start"], snapshot["now"]
    for stop in stops:
        if not isinstance(stop, dict) or not _name(stop.get("id")) or stop["id"] not in by_id:
            return ["候选包含无法识别的事项。"]
        task = by_id[stop["id"]]
        if task["id"] in seen:
            return [f"“{task['label']}”被重复安排。"]
        seen.add(task["id"])
        if stop.get("place") != task["place"]:
            return [f"“{task['label']}”的地点与资料不符。"]
        walk = dist[place].get(task["place"], inf)
        if walk == inf:
            return [f"缺少从{place}到{task['place']}的有效步行连接。"]
        at = minute + walk
        begin = max(at, task["opens"]) + task["queue"]
        end = begin + task["service"]
        expected = {"arrival": at, "begin": begin, "end": end}
        if any(not _valid_int(stop.get(k)) or stop[k] != v for k, v in expected.items()):
            errors.append(f"“{task['label']}”时间不符；计入步行、开门、排队 {task['queue']} 分钟和办理后，"
                          f"应 {_time(at)} 到达、{_time(begin)} 开始、{_time(end)} 办完。")
        if end > task["closes"]:
            errors.append(f"“{task['label']}”预计 {_time(end)} 办完，超过 {_time(task['closes'])} 关闭时刻。")
        place, minute = task["place"], end
    omitted = set(by_id) - seen
    missing = [by_id[tid]["label"] for tid in by_id if tid in omitted and by_id[tid]["required"]]
    if missing:
        errors.append("漏掉必办事项：" + "、".join(missing))
    skipped = candidate.get("skipped")
    if not isinstance(skipped, list) or not all(_name(tid) for tid in skipped) or sorted(skipped) != sorted(omitted):
        errors.append("暂缓清单与实际行程不一致。")
    final = minute + dist[place].get(snapshot["goal"], inf)
    if final == inf:
        errors.append("末站到教室缺少有效步行连接。")
    else:
        if not _valid_int(candidate.get("arrival")) or candidate["arrival"] != final:
            errors.append(f"终点到达时刻应为 {_time(final)}。")
        if final > snapshot["deadline"]:
            errors.append(f"预计 {_time(final)} 到达，晚于要求 {_time(snapshot['deadline'])}。")
    return errors
