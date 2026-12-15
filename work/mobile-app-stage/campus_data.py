"""Read campus presets and validate campus replacements against the active Store."""

import csv
from copy import deepcopy
from hashlib import sha256
from io import StringIO
import json
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile
from typing import Literal

from memory import encode, number, validate_task


_PRESETS = {"default_demo": "campus.json", "real_thu": "campus_real_thu.json",
            "real_jlu_qianwei": "campus_real_jlu_qianwei.json"}


def resource_root():
    return Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent))


def load_preset(preset_id):
    if preset_id not in _PRESETS:
        raise ValueError("未知校园预设")
    return json.loads((resource_root() / _PRESETS[preset_id]).read_text(encoding="utf-8-sig"))


def list_presets():
    return [{"id": preset_id, "name": data["name"], "source": data["source"]}
            for preset_id in _PRESETS for data in (load_preset(preset_id),)]


def _validate_network(data):
    graph = {}
    edges = data.get("edges")
    if not isinstance(edges, list) or not edges:
        raise ValueError("校园路网为空")
    for edge in edges:
        if not isinstance(edge, (tuple, list)) or len(edge) != 3:
            raise ValueError("每条步行边须包含起点、终点和分钟数")
        left, right, minutes = edge
        if any(not isinstance(place, str) or not place.strip() for place in (left, right)):
            raise ValueError("步行边的起点和终点不能为空")
        if left == right:
            raise ValueError(f"步行边的起点和终点须不同：{left}")
        number(minutes, "步行分钟数", 1, 1440)
        graph.setdefault(left, set()).add(right)
        graph.setdefault(right, set()).add(left)
    remaining = set(graph)
    pending = [next(iter(graph))]
    while pending:
        place = pending.pop()
        if place in remaining:
            remaining.remove(place)
            pending.extend(graph[place] & remaining)
    for field, label in (("tasks", "待办"), ("schedule", "课表")):
        for row in data[field]:
            place = row.get("place")
            delivery = row.get("delivery", "offline") if field == "schedule" else "offline"
            if field == "schedule":
                if not isinstance(delivery, str) or delivery not in {"offline", "online"}:
                    raise ValueError("课程 delivery 须为 offline 或 online")
                if not isinstance(place, str) or not place.strip():
                    raise ValueError("课程地点须为非空文本")
                for metadata_field in ("teacher", "course_code", "adjustment_note", "weeks_label"):
                    if metadata_field in row and not isinstance(row[metadata_field], str):
                        raise ValueError(f"课程{metadata_field}项须为文本")
            if (delivery != "online"
                    and (not isinstance(place, str) or place not in graph or place in remaining)):
                raise ValueError(f"{label}地点“{place}”在新路网中不可达")
    if remaining:
        raise ValueError(f"路网中的以下地点与其他地点不连通：{'、'.join(sorted(remaining))}")


def _validate_document(data):
    if not isinstance(data, dict):
        raise ValueError("校园资料应为 JSON 对象")
    for key, label in (("name", "校园名称"), ("source", "校园数据来源")):
        value = data.get(key)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"{label}不能为空")
    for key, label in (("tasks", "待办"), ("schedule", "课表"), ("overrides", "临时通知")):
        rows = data.get(key)
        if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
            raise ValueError(f"{label}须为对象列表")
    number(data.get("default_buffer"), "默认提前量", 0, 1439)
    _validate_network(data)
    metadata = data.get("edge_metadata", [])
    if not isinstance(metadata, list):
        raise ValueError("步行边备注须为对象列表")
    links = {frozenset((left, right)) for left, right, _ in data["edges"]}
    seen = set()
    for row in metadata:
        if not isinstance(row, dict):
            raise ValueError("每条步行边备注须为对象")
        if any(not isinstance(row.get(key), str) for key in ("from", "to")):
            raise ValueError("步行边备注须包含起点和终点")
        link = frozenset((row["from"], row["to"]))
        if link not in links or link in seen:
            raise ValueError("步行边备注引用了不存在或重复的边")
        seen.add(link)
        if "distance_m" in row:
            number(row["distance_m"], "步行距离（米）", 1, 1000000)
        if "note" in row and not isinstance(row["note"], str):
            raise ValueError("路况说明须为文本")


def _csv_edges(content):
    reader = csv.DictReader(StringIO(content.lstrip("\ufeff"), newline=""), strict=True)
    header = reader.fieldnames or []
    allowed = {"from", "to", "minutes", "distance_m", "note"}
    if len(set(header)) != len(header) or not {"from", "to", "minutes"} <= set(header) <= allowed:
        raise ValueError("CSV 表头须包含 from,to,minutes，可附 distance_m,note")
    edges, metadata, seen = [], [], set()
    for row in reader:
        try:
            if None in row:
                raise ValueError("列数多于表头")
            left, right = ((row[key] or "").strip() for key in ("from", "to"))
            if not left or not right:
                raise ValueError("起点和终点不能为空")
            raw_minutes = (row["minutes"] or "").strip()
            if not raw_minutes.isdecimal():
                raise ValueError("步行分钟数须为 1 至 1440 的整数")
            minutes = number(int(raw_minutes), "步行分钟数", 1, 1440)
            pair = frozenset((left, right))
            if pair in seen:
                raise ValueError("重复的双向步行边")
            seen.add(pair)
            edges.append([left, right, minutes])
            details = {"from": left, "to": right}
            distance = (row.get("distance_m") or "").strip()
            if distance:
                if not distance.isdecimal():
                    raise ValueError("步行距离须为正整数")
                details["distance_m"] = number(int(distance), "步行距离（米）", 1, 1000000)
            note = (row.get("note") or "").strip()
            if note:
                details["note"] = note
            if len(details) > 2:
                metadata.append(details)
        except ValueError as error:
            raise ValueError(f"CSV 第 {reader.line_num} 行：{error}") from error
    return edges, metadata


def parse_campus_payload(content: str, fmt: Literal["json", "csv"], base_catalog: dict):
    if not isinstance(content, str):
        raise ValueError("校园导入内容须为文本")
    if fmt == "json":
        try:
            data = json.loads(content.lstrip("\ufeff"))
        except ValueError as error:
            raise ValueError("校园 JSON 格式无效") from error
    elif fmt == "csv":
        try:
            edges, metadata = _csv_edges(content)
        except csv.Error as error:
            raise ValueError(f"校园 CSV 格式无效：{error}") from error
        data = deepcopy(base_catalog)
        data.update(edges=edges, edge_metadata=metadata,
                    source=f"{base_catalog['name']} · 用户导入的 CSV 步行边")
        # Inbox notices and mobility are live Store projections, independent of the import.
        data.pop("mobility", None)
        data["tasks"] = [task for task in data["tasks"]
                         if task.get("kind") != "notice" or not task["id"].startswith("notice_")]
        # Store.catalog() also exposes personal learning tasks.
        _validate_document(data)
        data["tasks"] = [task for task in data["tasks"] if task.get("kind") != "learning"
                         or task.get("source") != "个人学习任务"]
    else:
        raise ValueError("导入格式须为 json 或 csv")
    _validate_document(data)
    return data


def _atomic_write(path, content):
    staged = None
    try:
        with NamedTemporaryFile(dir=path.parent, delete=False) as handle:
            staged = Path(handle.name)
            handle.write(content)
            handle.flush()
            os.fsync(handle.fileno())
        os.replace(staged, path)
    finally:
        if staged is not None:
            staged.unlink(missing_ok=True)


def campus_revision(store):
    row = store._db.execute(
        "SELECT value FROM sync_metadata WHERE key='campus_revision'"
    ).fetchone()
    return int(row["value"]) if row is not None else 0


def working_campus(source, database):
    """Keep the bundled preset immutable and give the application a writable campus."""
    path = database.parent / "active-campus.json"
    if not path.exists():
        path.parent.mkdir(parents=True, exist_ok=True)
        _atomic_write(path, source.read_bytes())
    return path


def _schedule_rows(store, old, new):
    def fallback_key(course):
        canonical = json.dumps(course, ensure_ascii=False, sort_keys=True).encode("utf-8")
        return "campus-seed:" + sha256(canonical).hexdigest()

    current = {row["id"]: json.loads(row["data"])
               for row in store._db.execute("SELECT id,data FROM schedule ORDER BY rowid")}
    if old == new:
        return current, current.copy()
    updated = current.copy()
    for index, course in enumerate(old):
        for key in (f"course:{index}", fallback_key(course)):
            if updated.get(key) == course:
                del updated[key]
    for index, course in enumerate(new):
        if course in updated.values():
            continue
        key = f"course:{index}"
        if key in updated:
            key = fallback_key(course)
        updated.setdefault(key, course)
    return current, updated


def _override_rows(store, old, new):
    def key(row):
        return f"{row['date']}:{row['id']}"

    current = {key(entry): entry for row in store._db.execute(
        "SELECT data FROM schedule_overrides ORDER BY rowid") if (entry := json.loads(row["data"]))}
    old_seeds = {key(row): row for row in old}
    new_seeds = {key(row): row for row in new}
    if old_seeds == new_seeds:
        return current, current.copy()
    updated = {item: row for item, row in current.items() if old_seeds.get(item) != row}
    for item, row in new_seeds.items():
        updated.setdefault(item, row)
    return current, updated


def apply_campus_data(store, new_data: dict, *, expected_revision=None):
    """Validate the live catalog before replacing its file and updating seed rows."""
    with store._lock:
        revision = campus_revision(store)
        if expected_revision is not None and expected_revision != revision:
            raise ValueError("校园资料版本已变化，请刷新后重新导入")
        _validate_document(new_data)
        # Check the imported file itself, then the merged catalog with personal data.
        store._catalog(deepcopy(new_data), schedule=new_data["schedule"], overrides=new_data["overrides"])
        items = {task["id"]: task for task in new_data["tasks"]}
        for override in new_data["overrides"]:
            validate_task({**items[override["id"]], **override})
        path = store.campus_path
        original = path.read_bytes()
        previous = json.loads(original.decode("utf-8-sig"))
        schedules = _schedule_rows(store, previous.get("schedule", []), new_data["schedule"])
        overrides = _override_rows(store, previous.get("overrides", []), new_data["overrides"])
        catalog = store._catalog(deepcopy(new_data), schedule=list(schedules[1].values()),
                                 overrides=list(overrides[1].values()))
        _validate_network(catalog)
        replacement = (json.dumps(new_data, ensure_ascii=False, indent=2, allow_nan=False) + "\n").encode("utf-8")
        updated_file = False
        try:
            with store._write():
                for entity, (before, after) in (("schedule", schedules), ("schedule_override", overrides)):
                    for key in before.keys() - after.keys():
                        store._materialize_entity(entity, key, before[key], True)
                        store._record_change(entity, key, None, deleted=True)
                    for key, row in after.items():
                        if before.get(key) != row:
                            store._materialize_entity(entity, key, row, False)
                            store._record_change(entity, key, row)
                if store._campus_source.resolve() == path.resolve():
                    source, import_key, content_hash = store._campus_migration(new_data)
                    store._db.execute(
                        "UPDATE campus_migrations SET import_key=?,content_hash=? WHERE source=?",
                        (import_key, content_hash, source),
                    )
                _atomic_write(path.with_suffix(path.suffix + ".bak"), original)
                _atomic_write(path, replacement)
                updated_file = True
                store._db.execute(
                    "INSERT INTO sync_metadata(key,value) VALUES('campus_revision',?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (str(revision + 1),),
                )
        except BaseException:
            if updated_file:
                _atomic_write(path, original)
            raise
        return catalog


def apply_schedule_entries(store, courses: list[dict], *, expected_revision=None) -> dict:
    """Replace the live schedule while preserving all other campus data."""
    path = store.campus_path
    current = json.loads(path.read_text(encoding="utf-8-sig"))
    if not isinstance(current, dict):
        raise ValueError("校园资料应为 JSON 对象")
    updated = deepcopy(current)
    updated["schedule"] = courses
    return apply_campus_data(store, updated, expected_revision=expected_revision)
