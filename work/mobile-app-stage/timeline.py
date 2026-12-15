"""将已审核的校园行程转换为可视时间线片段。"""


def _segment(kind, title, place, start, end):
    if end <= start:
        return None
    return {"kind": kind, "title": title, "place": place,
            "start": start, "end": end, "minutes": end - start}


def route_metrics(snapshot, result):
    """Return distinct arrival, latest-arrival, and class-buffer measurements."""
    class_time = snapshot.get("class_time", snapshot["deadline"])
    required_lead = snapshot.get("buffer", max(0, class_time - snapshot["deadline"]))
    arrival = result.get("arrival") if result.get("status") == "ok" else None
    if type(arrival) is not int:
        return {
            "estimated_arrival": None,
            "latest_arrival": snapshot["deadline"],
            "adjustable_minutes": None,
            "actual_class_early_minutes": None,
            "required_lead_minutes": required_lead,
        }

    return {
        "estimated_arrival": arrival,
        "latest_arrival": snapshot["deadline"],
        "adjustable_minutes": max(0, snapshot["deadline"] - arrival),
        "actual_class_early_minutes": max(0, class_time - arrival),
        "required_lead_minutes": required_lead,
    }


def build_timeline(snapshot, result):
    """展开步行、开门等待、排队、任务及到课余量的起止时刻。"""
    if not isinstance(result, dict) or result.get("status") != "ok":
        return []

    tasks = {task["id"]: task for task in snapshot["tasks"]}
    segments = []
    current = snapshot["now"]

    for stop in result["stops"]:
        task = tasks[stop["id"]]
        walk = _segment("walk", f"步行到{task['place']}", task["place"],
                        current, stop["arrival"])
        if walk:
            segments.append(walk)

        arrival = stop["arrival"]
        open_time = max(arrival, task["opens"])
        waiting = _segment("wait", "等待开放", task["place"], arrival, open_time)
        if waiting:
            segments.append(waiting)

        queue = _segment("queue", "排队等待", task["place"], open_time, stop["begin"])
        if queue:
            segments.append(queue)

        kind = "learning" if task.get("kind") == "learning" else "errand"
        segments.append(_segment(kind, task["label"], task["place"], stop["begin"], stop["end"]))
        current = stop["end"]

    walk = _segment("walk", f"步行到{snapshot['goal']}", snapshot["goal"],
                    current, result["arrival"])
    if walk:
        segments.append(walk)

    adjustable = _segment("buffer", "可调整余量", snapshot["goal"],
                          result["arrival"], snapshot["deadline"])
    if adjustable:
        segments.append(adjustable)

    class_time = snapshot.get("class_time", snapshot["deadline"])
    arrival_buffer = _segment("buffer", "要求提前量", snapshot["goal"],
                              snapshot["deadline"], class_time)
    if arrival_buffer:
        segments.append(arrival_buffer)

    return segments
