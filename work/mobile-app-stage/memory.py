"""本地个人资料、按日期选择的校园事实和行程状态。时间均为当日分钟数。"""

import asyncio
from contextlib import contextmanager
from copy import deepcopy
from datetime import date as Date, datetime, timedelta, timezone
import hashlib
import hmac
import json
import os
from pathlib import Path
import sqlite3
from threading import Lock, RLock
from uuid import UUID, uuid4

from mobility import effective_edges, validate_mobility_settings


def encode(data):
    return json.dumps(data, ensure_ascii=False, allow_nan=False)


def number(value, label, low=0, high=1439):
    if type(value) is not int or not low <= value <= high:
        raise ValueError(f"{label}须为 {low} 至 {high} 的整数")
    return value


def day(value):
    try:
        parsed = Date.fromisoformat(value)
    except (ValueError, TypeError):
        raise ValueError("日期请使用 YYYY-MM-DD") from None
    if parsed.isoformat() != value:
        raise ValueError("日期请使用 YYYY-MM-DD")
    return parsed


def known_place(place, edges):
    if not any(place in (left, right) for left, right, _ in edges):
        raise ValueError(f"路网里找不到地点：{place}")


def task_ids(values, known):
    if not isinstance(values, (list, tuple)) or any(
        not isinstance(key, str) or key not in known for key in values
    ):
        raise ValueError("待办编号不在本次可选范围")
    if len(values) != len(set(values)):
        raise ValueError("待办编号重复")
    return list(values)


def validate_task(item):
    if not isinstance(item.get("label"), str) or not item["label"].strip():
        raise ValueError("校园待办须有名称")
    number(item.get("service"), "办理时长", 1, 1440)
    number(item.get("queue", 0), "排队时长", 0, 1440)
    number(item.get("opens"), "开放时间", 0, 1439)
    number(item.get("closes"), "关闭时间", 0, 1440)
    if item["closes"] < item["opens"]:
        raise ValueError("关闭时间早于开放时间")
    number(item.get("priority", 1), "可选事项优先级", 0, 1000)


def validate_course(course, edges):
    start, end = day(course["valid_from"]), day(course["valid_to"])
    if start > end or not isinstance(course["weekdays"], list):
        raise ValueError("课表生效区间或星期列表无效")
    for weekday in course["weekdays"]:
        number(weekday, "星期", 1, 7)
    delivery = course.get("delivery", "offline")
    if not isinstance(delivery, str) or delivery not in {"offline", "online"}:
        raise ValueError("课程 delivery 须为 offline 或 online")
    if not isinstance(course.get("place"), str) or not course["place"].strip():
        raise ValueError("课程地点须为非空文本")
    if delivery != "online":
        known_place(course["place"], edges)
    course_time = number(course["time"], "上课时间")
    if "end_time" in course:
        end_time = course["end_time"]
        if type(end_time) is not int or not course_time < end_time <= 1440:
            raise ValueError("下课时间须晚于上课时间且不超过 24:00")
    for field in ("title", "room", "teacher", "course_code", "adjustment_note", "weeks_label"):
        if field in course and not isinstance(course[field], str):
            raise ValueError(f"课程{field}须为文本")
    if "term_start" in course and day(course["term_start"]).isoweekday() != 1:
        raise ValueError("课程 term_start 须为周一")
    if "week_parity" in course:
        parity = course["week_parity"]
        if not isinstance(parity, str) or parity not in {"all", "odd", "even"}:
            raise ValueError("课程单双周须为 all、odd 或 even")


def _course_matches_week(course, selected_date):
    parity = course.get("week_parity", "all")
    if parity == "all":
        return True
    term_start = day(course.get("term_start", course["valid_from"]))
    term_monday = term_start - timedelta(days=term_start.isoweekday() - 1)
    selected_monday = selected_date - timedelta(days=selected_date.isoweekday() - 1)
    week_number = (selected_monday - term_monday).days // 7 + 1
    return parity == ("odd" if week_number % 2 else "even")


class Store:
    def __init__(self, db_path, campus_path, *, campus_source=None):
        self.campus_path = Path(campus_path)
        self._campus_source = Path(campus_source) if campus_source is not None else self.campus_path
        self._backup_dir = (
            Path(db_path).parent if str(db_path) != ":memory:" else self.campus_path.parent
        )
        self._lock = RLock()
        self._change_lock = Lock()
        self._v2_waiters: set[tuple[asyncio.AbstractEventLoop, asyncio.Event]] = set()
        self._closed = False
        if str(db_path) != ":memory:":
            Path(db_path).parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(db_path, check_same_thread=False, isolation_level=None)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA foreign_keys = ON")
        try:
            self._db.executescript("""
                CREATE TABLE IF NOT EXISTS profile (
                    key TEXT PRIMARY KEY, value INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS trips (
                    id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS events (
                    seq INTEGER PRIMARY KEY, event_uuid TEXT UNIQUE,
                    trip TEXT NOT NULL REFERENCES trips(id), at TEXT NOT NULL,
                    role TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS events_by_trip ON events(trip, seq);
                CREATE TABLE IF NOT EXISTS pending (
                    id TEXT PRIMARY KEY, label TEXT NOT NULL, since TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS study_tasks (
                    id TEXT PRIMARY KEY, label TEXT NOT NULL, place TEXT NOT NULL,
                    service INTEGER NOT NULL);
                CREATE TABLE IF NOT EXISTS inbox_notices (
                    id TEXT PRIMARY KEY, kind TEXT NOT NULL, title TEXT NOT NULL,
                    place TEXT NOT NULL, code TEXT NOT NULL, due_date TEXT NOT NULL,
                    due_time INTEGER, service INTEGER NOT NULL, source_text TEXT NOT NULL,
                    status TEXT NOT NULL, created_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS peer_schedules (
                    peer_id TEXT PRIMARY KEY, name TEXT NOT NULL, courses_json TEXT NOT NULL,
                    updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS long_tasks (
                    id TEXT PRIMARY KEY, title TEXT NOT NULL, place TEXT NOT NULL,
                    total_minutes INTEGER NOT NULL, chunk_min INTEGER NOT NULL,
                    chunk_max INTEGER NOT NULL, due_date TEXT NOT NULL, priority INTEGER NOT NULL,
                    status TEXT NOT NULL, created_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS schedule (
                    id TEXT PRIMARY KEY, data TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS schedule_overrides (
                    date TEXT NOT NULL, task_id TEXT NOT NULL, data TEXT NOT NULL,
                    PRIMARY KEY(date, task_id));
                CREATE TABLE IF NOT EXISTS campus_migrations (
                    source TEXT PRIMARY KEY, import_key TEXT NOT NULL,
                    content_hash TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS sync_metadata (
                    key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS sync_entities (
                    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
                    revision INTEGER NOT NULL, snapshot TEXT NOT NULL,
                    deleted INTEGER NOT NULL DEFAULT 0,
                    PRIMARY KEY(entity_type, entity_id));
                CREATE TABLE IF NOT EXISTS change_log (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT,
                    change_id TEXT NOT NULL UNIQUE, device_id TEXT NOT NULL,
                    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
                    base_revision INTEGER NOT NULL, revision INTEGER NOT NULL,
                    snapshot TEXT NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS applied_changes (
                    change_id TEXT PRIMARY KEY, result TEXT NOT NULL,
                    request_hash TEXT);
                CREATE TABLE IF NOT EXISTS sync_conflicts (
                    conflict_id TEXT PRIMARY KEY, incoming_change_id TEXT NOT NULL UNIQUE,
                    device_id TEXT NOT NULL, entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
                    base_revision INTEGER NOT NULL, current_revision INTEGER NOT NULL,
                    current_snapshot TEXT, remote_snapshot TEXT NOT NULL,
                    current_deleted INTEGER NOT NULL DEFAULT 0,
                    remote_deleted INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL, resolution_result TEXT);
                CREATE TABLE IF NOT EXISTS v2_entities (
                    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
                    campus_id TEXT, revision INTEGER NOT NULL, payload_json TEXT,
                    deleted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL,
                    PRIMARY KEY(entity_type, entity_id));
                CREATE INDEX IF NOT EXISTS v2_entities_by_campus_type
                    ON v2_entities(campus_id, entity_type);
                CREATE TABLE IF NOT EXISTS v2_change_log (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, change_id TEXT NOT NULL UNIQUE,
                    actor_device_id TEXT NOT NULL, entity_type TEXT NOT NULL,
                    entity_id TEXT NOT NULL, campus_id TEXT, base_revision INTEGER NOT NULL,
                    revision INTEGER NOT NULL, deleted INTEGER NOT NULL DEFAULT 0,
                    envelope_json TEXT NOT NULL, created_at TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS v2_change_log_by_entity
                    ON v2_change_log(entity_type, entity_id, seq);
                CREATE TABLE IF NOT EXISTS v2_applied_changes (
                    change_id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
                    request_hash TEXT NOT NULL, response_json TEXT NOT NULL,
                    created_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS v2_conflicts (
                    conflict_id TEXT PRIMARY KEY, incoming_change_id TEXT NOT NULL UNIQUE,
                    actor_device_id TEXT, created_at TEXT,
                    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, campus_id TEXT,
                    expected_revision INTEGER NOT NULL, current_revision INTEGER NOT NULL,
                    incoming_payload_json TEXT, incoming_deleted INTEGER NOT NULL DEFAULT 0,
                    current_payload_json TEXT, current_deleted INTEGER NOT NULL DEFAULT 0,
                    status TEXT NOT NULL, resolution_hash TEXT, resolution_json TEXT,
                    updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS v2_device_authorizations (
                    device_id TEXT PRIMARY KEY,
                    authorization_revision INTEGER NOT NULL DEFAULT 1,
                    allow_l2_samples INTEGER NOT NULL DEFAULT 0,
                    allow_l3_memory INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS v2_device_cursors (
                    device_id TEXT PRIMARY KEY, ack_cursor INTEGER NOT NULL DEFAULT 0,
                    updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS v2_device_applied_revisions (
                    device_id TEXT NOT NULL, entity_type TEXT NOT NULL,
                    entity_id TEXT NOT NULL, device_applied_revision INTEGER NOT NULL,
                    applied_at TEXT NOT NULL,
                    PRIMARY KEY(device_id, entity_type, entity_id));
                CREATE TABLE IF NOT EXISTS v2_proposal_receipts (
                    device_id TEXT NOT NULL, run_id TEXT NOT NULL,
                    proposal_id TEXT NOT NULL, status TEXT NOT NULL,
                    request_hash TEXT NOT NULL, receipt_json TEXT NOT NULL,
                    created_at TEXT NOT NULL,
                    UNIQUE(device_id, run_id, proposal_id, status));
                CREATE TABLE IF NOT EXISTS v2_policy_pointers (
                    channel TEXT PRIMARY KEY, stable_entity_id TEXT NOT NULL,
                    revision INTEGER NOT NULL, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS v2_entity_history (
                    history_id TEXT PRIMARY KEY,
                    seq INTEGER NOT NULL,
                    entity_type TEXT NOT NULL,
                    entity_id TEXT NOT NULL,
                    campus_id TEXT,
                    actor_device_id TEXT NOT NULL,
                    action TEXT NOT NULL,
                    prev_revision INTEGER NOT NULL,
                    new_revision INTEGER NOT NULL,
                    prev_payload_json TEXT,
                    prev_deleted INTEGER NOT NULL DEFAULT 0,
                    new_payload_json TEXT,
                    new_deleted INTEGER NOT NULL DEFAULT 0,
                    reverts_history_id TEXT,
                    batch_id TEXT,
                    summary TEXT NOT NULL,
                    created_at TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS v2_entity_history_by_seq
                    ON v2_entity_history(seq DESC, created_at DESC);
                CREATE INDEX IF NOT EXISTS v2_entity_history_by_entity
                    ON v2_entity_history(entity_type, entity_id, seq DESC);
                CREATE TABLE IF NOT EXISTS habit_rules (
                    id TEXT PRIMARY KEY, campus_id TEXT, title TEXT NOT NULL,
                    rule_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
                    deleted INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS habit_instances (
                    rule_id TEXT NOT NULL, date TEXT NOT NULL, campus_id TEXT,
                    instance_id TEXT NOT NULL UNIQUE, status TEXT NOT NULL,
                    payload_json TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
                    updated_at TEXT NOT NULL, PRIMARY KEY(rule_id, date));
                CREATE TABLE IF NOT EXISTS plan_batches (
                    batch_id TEXT PRIMARY KEY, run_id TEXT NOT NULL UNIQUE,
                    owner_device_id TEXT NOT NULL, campus_id TEXT,
                    affected_dates_json TEXT NOT NULL, status TEXT NOT NULL,
                    created_at TEXT NOT NULL, undone_at TEXT);
                CREATE TABLE IF NOT EXISTS plan_batch_entities (
                    batch_id TEXT NOT NULL REFERENCES plan_batches(batch_id) ON DELETE RESTRICT,
                    entity_type TEXT NOT NULL, entity_id TEXT NOT NULL,
                    before_json TEXT, after_json TEXT NOT NULL,
                    PRIMARY KEY(batch_id, entity_type, entity_id));
                CREATE TABLE IF NOT EXISTS v2_runs (
                    id TEXT PRIMARY KEY, campus_id TEXT,
                    kind TEXT NOT NULL CHECK(kind IN (
                        'weekly_whatif','sandbox_ingest','group_collab','shadow_evolution','benchmark','agent_dispatch')),
                    status TEXT NOT NULL CHECK(status IN (
                        'queued','running','awaiting_confirm','awaiting_handoff','cancelling',
                        'succeeded','failed','stopped','rejected','audit_blocked')),
                    owner_device_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
                    request_hash TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
                    current_step TEXT, input_json TEXT, snapshot_json TEXT,
                    snapshot_revisions_json TEXT, result_json TEXT, error_json TEXT,
                    cancel_requested_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    started_at TEXT, finished_at TEXT, UNIQUE(owner_device_id, idempotency_key));
                CREATE INDEX IF NOT EXISTS v2_runs_by_owner
                    ON v2_runs(owner_device_id, updated_at DESC);
                CREATE INDEX IF NOT EXISTS v2_runs_by_campus_status
                    ON v2_runs(campus_id, status, updated_at DESC);
                CREATE TABLE IF NOT EXISTS v2_run_events (
                    seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
                    run_id TEXT NOT NULL REFERENCES v2_runs(id) ON DELETE RESTRICT,
                    step TEXT NOT NULL CHECK(step IN (
                        'accept','plan','execute','audit','rework','deliver','close')),
                    phase TEXT NOT NULL, round_no INTEGER, actor TEXT NOT NULL,
                    payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
                CREATE INDEX IF NOT EXISTS v2_run_events_by_run ON v2_run_events(run_id, seq);
            """)
            self._migrate_v2_run_constraints()
            with self._write():
                pointer_columns = {
                    row["name"] for row in self._db.execute("PRAGMA table_info(v2_policy_pointers)")
                }
                if "previous_stable_id" not in pointer_columns:
                    self._db.execute("ALTER TABLE v2_policy_pointers ADD COLUMN previous_stable_id TEXT")
                v2_conflict_columns = {
                    row["name"] for row in self._db.execute("PRAGMA table_info(v2_conflicts)")
                }
                if "actor_device_id" not in v2_conflict_columns:
                    self._db.execute("ALTER TABLE v2_conflicts ADD COLUMN actor_device_id TEXT")
                if "created_at" not in v2_conflict_columns:
                    self._db.execute("ALTER TABLE v2_conflicts ADD COLUMN created_at TEXT")
                self._db.execute(
                    "UPDATE v2_conflicts SET actor_device_id=COALESCE(actor_device_id, "
                    "(SELECT device_id FROM v2_applied_changes "
                    " WHERE change_id=v2_conflicts.incoming_change_id), "
                    "(SELECT actor_device_id FROM v2_change_log "
                    " WHERE change_id=v2_conflicts.incoming_change_id)) "
                    "WHERE actor_device_id IS NULL"
                )
                self._db.execute(
                    "UPDATE v2_conflicts SET created_at=updated_at "
                    "WHERE created_at IS NULL OR created_at=''"
                )
            conflict_columns = {
                row["name"] for row in self._db.execute("PRAGMA table_info(sync_conflicts)")
            }
            if "current_deleted" not in conflict_columns:
                self._db.execute(
                    "ALTER TABLE sync_conflicts ADD COLUMN current_deleted INTEGER NOT NULL DEFAULT 0"
                )
            if "remote_deleted" not in conflict_columns:
                self._db.execute(
                    "ALTER TABLE sync_conflicts ADD COLUMN remote_deleted INTEGER NOT NULL DEFAULT 0"
                )
            if "resolution_result" not in conflict_columns:
                self._db.execute("ALTER TABLE sync_conflicts ADD COLUMN resolution_result TEXT")
            columns = {row["name"] for row in self._db.execute("PRAGMA table_info(events)")}
            if "event_uuid" not in columns:
                self._db.execute("ALTER TABLE events ADD COLUMN event_uuid TEXT")
            receipt_columns = {
                row["name"] for row in self._db.execute("PRAGMA table_info(applied_changes)")
            }
            if "request_hash" not in receipt_columns:
                self._db.execute("ALTER TABLE applied_changes ADD COLUMN request_hash TEXT")
            for row in self._db.execute("SELECT seq FROM events WHERE event_uuid IS NULL"):
                self._db.execute("UPDATE events SET event_uuid=? WHERE seq=?", (uuid4().hex, row["seq"]))
            self._db.execute("CREATE UNIQUE INDEX IF NOT EXISTS events_by_uuid ON events(event_uuid)")
            row = self._db.execute(
                "SELECT value FROM sync_metadata WHERE key='device_id'"
            ).fetchone()
            self.device_id = row["value"] if row else uuid4().hex
            if row is None:
                self._db.execute("INSERT INTO sync_metadata(key,value) VALUES('device_id',?)",
                                 (self.device_id,))
            self._bootstrap_sync_state()
            self._migrate_personal_data()
        except BaseException:
            self._db.close()
            raise

    def _migrate_v2_run_constraints(self):
        row = self._db.execute(
            "SELECT sql FROM sqlite_master WHERE type='table' AND name='v2_runs'"
        ).fetchone()
        sql = row["sql"] if row else ""
        if "agent_dispatch" in sql and "audit_blocked" in sql:
            return
        self._db.execute("PRAGMA foreign_keys=OFF")
        try:
            self._db.execute("BEGIN IMMEDIATE")
            self._db.execute("DROP TABLE IF EXISTS v2_runs_migrating")
            self._db.execute("""
                CREATE TABLE v2_runs_migrating (
                    id TEXT PRIMARY KEY, campus_id TEXT,
                    kind TEXT NOT NULL CHECK(kind IN (
                        'weekly_whatif','sandbox_ingest','group_collab','shadow_evolution','benchmark','agent_dispatch')),
                    status TEXT NOT NULL CHECK(status IN (
                        'queued','running','awaiting_confirm','awaiting_handoff','cancelling',
                        'succeeded','failed','stopped','rejected','audit_blocked')),
                    owner_device_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
                    request_hash TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
                    current_step TEXT, input_json TEXT, snapshot_json TEXT,
                    snapshot_revisions_json TEXT, result_json TEXT, error_json TEXT,
                    cancel_requested_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                    started_at TEXT, finished_at TEXT, UNIQUE(owner_device_id, idempotency_key))
            """)
            self._db.execute(
                "INSERT INTO v2_runs_migrating SELECT * FROM v2_runs"
            )
            self._db.execute("DROP INDEX IF EXISTS v2_runs_by_owner")
            self._db.execute("DROP INDEX IF EXISTS v2_runs_by_campus_status")
            self._db.execute("DROP TABLE v2_runs")
            self._db.execute("ALTER TABLE v2_runs_migrating RENAME TO v2_runs")
            self._db.execute("CREATE INDEX v2_runs_by_owner ON v2_runs(owner_device_id, updated_at DESC)")
            self._db.execute("CREATE INDEX v2_runs_by_campus_status ON v2_runs(campus_id, status, updated_at DESC)")
            self._db.commit()
        except BaseException:
            self._db.rollback()
            raise
        finally:
            self._db.execute("PRAGMA foreign_keys=ON")

    def close(self):
        with self._lock:
            self._closed = True
            self._db.close()
        self.notify_v2_change()

    def latest_v2_cursor(self) -> int:
        with self._lock:
            if self._closed:
                return 0
            row = self._db.execute("SELECT COALESCE(MAX(seq),0) FROM v2_change_log").fetchone()
            return int(row[0]) if row else 0

    def notify_v2_change(self) -> None:
        with self._change_lock:
            waiters = list(self._v2_waiters)
        for loop, event in waiters:
            try:
                if not loop.is_closed():
                    loop.call_soon_threadsafe(event.set)
            except RuntimeError:
                pass

    async def wait_for_change(self, cursor: int, timeout: float = 25.0) -> tuple[bool, int]:
        loop = asyncio.get_running_loop()
        event = asyncio.Event()
        waiter = (loop, event)
        deadline = loop.time() + max(0.0, float(timeout))
        with self._change_lock:
            self._v2_waiters.add(waiter)
        try:
            while True:
                if self._closed:
                    return False, 0
                latest = await asyncio.to_thread(self.latest_v2_cursor)
                if latest > cursor:
                    return True, latest
                remaining = deadline - loop.time()
                if remaining <= 0:
                    return False, latest
                event.clear()
                latest = await asyncio.to_thread(self.latest_v2_cursor)
                if latest > cursor or self._closed:
                    return (latest > cursor and not self._closed), latest
                try:
                    await asyncio.wait_for(event.wait(), timeout=remaining)
                except asyncio.TimeoutError:
                    latest = await asyncio.to_thread(self.latest_v2_cursor)
                    return latest > cursor, latest
        finally:
            with self._change_lock:
                self._v2_waiters.discard(waiter)

    @contextmanager
    def _write(self):
        committed = False
        with self._lock:
            self._db.execute("BEGIN IMMEDIATE")
            try:
                yield
                self._db.commit()
                committed = True
            except BaseException:
                self._db.rollback()
                raise
        if committed:
            self.notify_v2_change()

    def _record_change(self, entity_type, entity_id, snapshot, *, deleted=False):
        current = self._db.execute(
            "SELECT revision FROM sync_entities WHERE entity_type=? AND entity_id=?",
            (entity_type, entity_id),
        ).fetchone()
        base_revision = 0 if current is None else current["revision"]
        revision = base_revision + 1
        encoded = encode(snapshot)
        self._db.execute(
            "INSERT INTO sync_entities(entity_type,entity_id,revision,snapshot,deleted) "
            "VALUES(?,?,?,?,?) ON CONFLICT(entity_type,entity_id) DO UPDATE SET "
            "revision=excluded.revision,snapshot=excluded.snapshot,deleted=excluded.deleted",
            (entity_type, entity_id, revision, encoded, int(deleted)),
        )
        self._db.execute(
            "INSERT INTO change_log(change_id,device_id,entity_type,entity_id,base_revision,"
            "revision,snapshot,deleted,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            (uuid4().hex, self.device_id, entity_type, entity_id, base_revision, revision,
             encoded, int(deleted), datetime.now(timezone.utc).isoformat()),
        )

    def _bootstrap_sync_state(self):
        if self._db.execute(
            "SELECT 1 FROM sync_metadata WHERE key='sync_bootstrapped'"
        ).fetchone():
            return
        with self._write():
            profile = self._db.execute(
                "SELECT value FROM profile WHERE key='buffer'"
            ).fetchone()
            if profile is not None:
                self._record_change("profile", "personal", {"buffer": profile["value"]})
            for row in self._db.execute("SELECT id,label,place,service FROM study_tasks"):
                self._record_change("study_task", row["id"], dict(row))
            for row in self._db.execute("SELECT id,data FROM trips"):
                self._record_change("trip", row["id"], json.loads(row["data"]))
            for row in self._db.execute("SELECT * FROM pending"):
                self._record_change("pending", row["id"], dict(row))
            visible_events = {"行程受理", "交付", "进度更新", "关闭", "冲突解决"}
            for row in self._db.execute("SELECT * FROM events ORDER BY seq"):
                if row["event"] in visible_events:
                    snapshot = dict(
                        event_uuid=row["event_uuid"], trip_id=row["trip"], at=row["at"],
                        role=row["role"], event=row["event"], detail=json.loads(row["detail"]),
                    )
                    self._record_change("trip_event", row["event_uuid"], snapshot)
            for row in self._db.execute("SELECT id,data FROM schedule ORDER BY rowid"):
                self._record_change("schedule", row["id"], json.loads(row["data"]))
            for row in self._db.execute(
                "SELECT date,task_id,data FROM schedule_overrides ORDER BY rowid"
            ):
                self._record_change(
                    "schedule_override", f"{row['date']}:{row['task_id']}",
                    json.loads(row["data"]),
                )
            self._db.execute(
                "INSERT INTO sync_metadata(key,value) VALUES('sync_bootstrapped','1')"
            )

    def _campus_migration(self, data):
        source = os.path.normcase(str(self._campus_source.resolve()))
        personal = {"schedule": data.get("schedule", []), "overrides": data.get("overrides", [])}
        normalized = json.dumps(personal, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        personal_hash = hashlib.sha256(normalized.encode("utf-8")).hexdigest()
        import_key = hashlib.sha256(f"{source}\0{personal_hash}".encode("utf-8")).hexdigest()
        return source, import_key, personal_hash

    def _migrate_personal_data(self):
        source = os.path.normcase(str(self._campus_source.resolve()))
        existing = self._db.execute(
            "SELECT import_key,content_hash FROM campus_migrations WHERE source=?", (source,)
        ).fetchone()
        backup = self.campus_path.with_suffix(self.campus_path.suffix + ".bak")
        raw = self.campus_path.read_bytes()
        content_hash = hashlib.sha256(raw).hexdigest()
        backup = self._backup_dir / f"{self.campus_path.name}.{content_hash}.bak"
        if not backup.exists():
            backup.write_bytes(raw)
        data = json.loads(raw.decode("utf-8-sig"))
        if not isinstance(data, dict):
            raise ValueError("校园个人资料导入冲突(conflict)：JSON 应为对象")
        _, import_key, personal_hash = self._campus_migration(data)
        if existing is not None:
            if existing["content_hash"] != personal_hash:
                raise ValueError("校园个人资料导入冲突(conflict)：源文件内容已变化")
            if existing["import_key"] != import_key:
                raise ValueError("校园个人资料导入冲突(conflict)：导入键不匹配")
            return
        schedule = data.get("schedule", [])
        overrides = data.get("overrides", [])
        if not isinstance(schedule, list) or not isinstance(overrides, list):
            raise ValueError("校园个人资料导入冲突(conflict)：课表和日期调整必须为列表")
        try:
            with self._write():
                for index, course in enumerate(schedule):
                    if not isinstance(course, dict):
                        raise ValueError("校园个人资料导入冲突(conflict)：课表项目必须为对象")
                    course_id = f"course:{index}"
                    self._db.execute("INSERT INTO schedule(id,data) VALUES(?,?)",
                                     (course_id, encode(course)))
                    self._record_change("schedule", course_id, course)
                for entry in overrides:
                    if not isinstance(entry, dict):
                        raise ValueError("校园个人资料导入冲突(conflict)：日期调整必须为对象")
                    date_value, task_id = entry["date"], entry["id"]
                    self._db.execute(
                        "INSERT INTO schedule_overrides(date,task_id,data) VALUES(?,?,?)",
                        (date_value, task_id, encode(entry)),
                    )
                    self._record_change(
                        "schedule_override", f"{date_value}:{task_id}", entry,
                    )
                self._db.execute(
                    "INSERT INTO campus_migrations(source,import_key,content_hash) VALUES(?,?,?)",
                    (source, import_key, personal_hash),
                )
        except sqlite3.IntegrityError as exc:
            raise ValueError("校园个人资料导入冲突(conflict)：重复课表或日期调整") from exc

    def catalog(self):
        with self._lock:
            return self._catalog()

    def _catalog(self, data=None, *, schedule=None, overrides=None):
        try:
            if data is None:
                data = json.loads(self.campus_path.read_text(encoding="utf-8-sig"))
            if not isinstance(data, dict):
                raise ValueError("校园资料应为 JSON 对象")
            edges = data["edges"]
            if not isinstance(edges, list) or not edges:
                raise ValueError("校园路网为空")
            for left, right, minutes in edges:
                if any(not isinstance(p, str) or not p.strip() for p in (left, right)):
                    raise ValueError("路网边缺少地点名称")
                number(minutes, "步行分钟数", 1, 1440)
            with self._lock:
                personal_tasks = self._db.execute(
                    "SELECT id,label,place,service FROM study_tasks ORDER BY rowid"
                ).fetchall()
            data["tasks"] = list(data["tasks"])
            data["tasks"].extend(
                {"id": row["id"], "label": row["label"], "place": row["place"],
                 "service": row["service"], "queue": 0, "opens": 0, "closes": 1440,
                 "priority": 2, "kind": "learning", "source": "个人学习任务"}
                for row in personal_tasks
            )
            with self._lock:
                data["schedule"] = schedule if schedule is not None else [
                    json.loads(row["data"]) for row in self._db.execute(
                        "SELECT data FROM schedule ORDER BY rowid"
                    )
                ]
                data["overrides"] = overrides if overrides is not None else [
                    json.loads(row["data"]) for row in self._db.execute(
                        "SELECT data FROM schedule_overrides ORDER BY rowid"
                    )
                ]
            ids = set()
            for item in data["tasks"]:
                key = item["id"]
                if not isinstance(key, str) or not key.strip() or key in ids:
                    raise ValueError("校园待办编号为空或重复")
                ids.add(key)
                known_place(item["place"], edges)
                validate_task(item)
            number(data["default_buffer"], "默认提前量", 0, 1439)
            for course in data.get("schedule", []):
                validate_course(course, edges)
            seen = set()
            for entry in data.get("overrides", []):
                day(entry["date"])
                pair = (entry["date"], entry["id"])
                if entry["id"] not in ids or pair in seen or not entry.get("source"):
                    raise ValueError("临时通知应有唯一日期与待办、可识别来源")
                seen.add(pair)
                if set(entry) - {"date", "id", "source", "opens", "closes", "service", "queue"}:
                    raise ValueError("临时通知包含未知字段")
            places = {place for left, right, _ in edges for place in (left, right)}
            for notice in self.list_inbox_notices():
                if notice["place"] not in places or notice["id"] in ids:
                    continue
                code = notice["code"]
                data["tasks"].append({
                    "id": notice["id"], "label": f"{notice['title']}（取件码 {code}）" if code else notice["title"],
                    "place": notice["place"], "service": notice["service"], "kind": "notice",
                    "notice_kind": notice["kind"], "code": code, "due_date": notice["due_date"],
                    "queue": 5 if notice["kind"] == "parcel" else 2, "opens": 480,
                    "closes": notice["due_time"] if notice["due_time"] is not None else 1200,
                    "priority": 3,
                })
            mobility = self._mobility_for_edges(edges)
            data.pop("mobility", None)
            if mobility["mode"] != "walk" or mobility["blocked_edges"]:
                data["mobility"] = mobility
            return data
        except (OSError, KeyError, TypeError, ValueError) as exc:
            raise ValueError(f"校园资料读取失败：{exc}") from exc

    def add_inbox_notice(self, kind, title, place, *, code="", due_date="", due_time=None,
                         service=5, source_text=""):
        if kind not in ("parcel", "course"):
            raise ValueError("通知类型无效")
        for value, label, limit, required in ((title, "标题", 160, True), (place, "地点", 200, True),
                                               (code, "取件码", 40, False),
                                               (source_text, "原通知", 4000, False)):
            if not isinstance(value, str) or len(value) > limit or (required and not value.strip()):
                raise ValueError(f"通知{label}无效")
        if due_date != "":
            day(due_date)
        if due_time is not None:
            number(due_time, "截止时间", 0, 1440)
        number(service, "办理时长", 1, 1440)
        notice = dict(id="notice_" + uuid4().hex, kind=kind, title=title.strip(), place=place.strip(),
                      code=code.strip(), due_date=due_date, due_time=due_time, service=service,
                      source_text=source_text, status="open", created_at=datetime.now(timezone.utc).isoformat())
        with self._write():
            self._db.execute(
                "INSERT INTO inbox_notices VALUES(:id,:kind,:title,:place,:code,:due_date,:due_time,"
                ":service,:source_text,:status,:created_at)", notice,
            )
        return notice

    def list_inbox_notices(self, status="open"):
        with self._lock:
            return [dict(row) for row in self._db.execute(
                "SELECT * FROM inbox_notices WHERE status=? ORDER BY rowid DESC", (status,),
            )]

    def complete_inbox_notice(self, notice_id):
        with self._write():
            return bool(self._db.execute(
                "UPDATE inbox_notices SET status='done' WHERE id=? AND status='open'", (notice_id,),
            ).rowcount)

    def delete_inbox_notice(self, notice_id):
        with self._write():
            return bool(self._db.execute("DELETE FROM inbox_notices WHERE id=?", (notice_id,)).rowcount)

    def upsert_peer_schedule(self, name, courses, *, peer_id=None) -> dict:
        if not isinstance(name, str) or not name.strip() or len(name.strip()) > 120:
            raise ValueError("室友姓名须为 1 至 120 个字符")
        if not isinstance(courses, list):
            raise ValueError("室友课表须为课程列表")
        if peer_id is None:
            peer_id = "peer_" + uuid4().hex
        elif not isinstance(peer_id, str) or not peer_id.strip() or len(peer_id) > 120:
            raise ValueError("室友编号无效")
        name = name.strip()
        with self._write():
            edges = self._catalog()["edges"]
            for course in courses:
                if not isinstance(course, dict) or not {"place", "time", "weekdays",
                                                        "valid_from", "valid_to"} <= course.keys():
                    raise ValueError("室友课程缺少地点、起始时间、星期或生效日期")
                if not course["weekdays"]:
                    raise ValueError("室友课程须至少有一个上课日")
                validate_course(course, edges)
            try:
                courses_json = encode(courses)
            except (TypeError, ValueError):
                raise ValueError("室友课程须为有效 JSON") from None
            updated_at = datetime.now(timezone.utc).isoformat()
            self._db.execute(
                "INSERT INTO peer_schedules VALUES(?,?,?,?) ON CONFLICT(peer_id) DO UPDATE SET "
                "name=excluded.name, courses_json=excluded.courses_json, updated_at=excluded.updated_at",
                (peer_id, name, courses_json, updated_at),
            )
        return dict(peer_id=peer_id, name=name, courses=json.loads(courses_json), updated_at=updated_at)

    def list_peer_schedules(self) -> list[dict]:
        with self._lock:
            return [dict(peer_id=row["peer_id"], name=row["name"], courses=json.loads(row["courses_json"]),
                         updated_at=row["updated_at"])
                    for row in self._db.execute("SELECT * FROM peer_schedules ORDER BY rowid")]

    def delete_peer_schedule(self, peer_id) -> bool:
        with self._write():
            return bool(self._db.execute("DELETE FROM peer_schedules WHERE peer_id=?", (peer_id,)).rowcount)

    def add_long_task(self, title, place, total_minutes, due_date, *,
                      chunk_min=30, chunk_max=60, priority=2) -> dict:
        if not isinstance(title, str) or not title.strip() or len(title.strip()) > 160:
            raise ValueError("长任务名称须为 1 至 160 个字符")
        if not isinstance(place, str) or not place.strip():
            raise ValueError("长任务须指定地点")
        number(total_minutes, "总时长", 20, 600)
        number(chunk_min, "最短分块时长", 15, 180)
        number(chunk_max, "最长分块时长", chunk_min, 180)
        number(priority, "优先级", 0, 1000)
        day(due_date)
        task = dict(id="long_" + uuid4().hex, title=title.strip(), place=place.strip(),
                    total_minutes=total_minutes, chunk_min=chunk_min, chunk_max=chunk_max,
                    due_date=due_date, priority=priority, status="open",
                    created_at=datetime.now(timezone.utc).isoformat())
        with self._write():
            known_place(task["place"], self._catalog()["edges"])
            self._db.execute(
                "INSERT INTO long_tasks VALUES(:id,:title,:place,:total_minutes,:chunk_min,:chunk_max,"
                ":due_date,:priority,:status,:created_at)", task,
            )
        return task

    def list_long_tasks(self, status="open") -> list[dict]:
        with self._lock:
            return [dict(row) for row in self._db.execute(
                "SELECT * FROM long_tasks WHERE status=? ORDER BY due_date, priority DESC, rowid", (status,),
            )]

    def complete_long_task(self, task_id) -> bool:
        with self._write():
            return bool(self._db.execute(
                "UPDATE long_tasks SET status='done' WHERE id=? AND status='open'", (task_id,),
            ).rowcount)

    def delete_long_task(self, task_id) -> bool:
        with self._write():
            return bool(self._db.execute("DELETE FROM long_tasks WHERE id=?", (task_id,)).rowcount)

    def _mobility_for_edges(self, edges):
        row = self._db.execute("SELECT value FROM sync_metadata WHERE key='mobility'").fetchone()
        if row is None:
            return {"mode": "walk", "blocked_edges": []}
        settings = json.loads(row["value"])
        links = {tuple(sorted((left, right))) for left, right, _ in edges}
        blocked = [pair for pair in settings["blocked_edges"] if tuple(pair) in links]
        # A campus import can remove roads or replace the network entirely.
        settings["blocked_edges"] = blocked if len(blocked) < len(links) else []
        return settings

    def get_mobility_settings(self):
        return self.catalog().get("mobility", {"mode": "walk", "blocked_edges": []})

    def set_mobility_settings(self, mode, blocked_edges=()):
        with self._write():
            edges = self._catalog()["edges"]
            settings = validate_mobility_settings(edges, mode, blocked_edges)
            self._db.execute(
                "INSERT INTO sync_metadata(key,value) VALUES('mobility',?) "
                "ON CONFLICT(key) DO UPDATE SET value=excluded.value", (encode(settings),),
            )
            # Reweight the current trip from its original network so repeated changes do not compound.
            active = next((trip for trip in self.list_trips() if not trip["closed"]), None)
            if active:
                trip = self._load(active["trip_id"])
                base = trip.get("mobility_base_edges", trip["edges"])
                rerouted = effective_edges(base, **self._mobility_for_edges(base))
                if rerouted != trip["edges"]:
                    if rerouted == base:
                        trip.pop("mobility_base_edges", None)
                    else:
                        trip["mobility_base_edges"] = base
                    trip.update(edges=rerouted, revision=trip["revision"] + 1)
                    self._save(trip)
                    self._record_change("trip", trip["trip_id"], trip)
        return settings

    def add_learning_task(self, label, place, minutes):
        if not isinstance(label, str) or not label.strip() or len(label.strip()) > 80:
            raise ValueError("学习任务名称须为 1 至 80 个字符")
        if not isinstance(place, str) or not place.strip():
            raise ValueError("请选择学习地点")
        number(minutes, "学习时长", 5, 20)
        data = self.catalog()
        known_place(place, data["edges"])
        task_id = "study_" + uuid4().hex
        with self._write():
            self._db.execute(
                "INSERT INTO study_tasks(id,label,place,service) VALUES(?,?,?,?)",
                (task_id, label.strip(), place, minutes),
            )
            self._record_change("study_task", task_id, {
                "id": task_id, "label": label.strip(), "place": place, "service": minutes,
            })
        return task_id

    def _profile_buffer(self, default):
        row = self._db.execute("SELECT value FROM profile WHERE key = 'buffer'").fetchone()
        return default if row is None else row["value"]

    def get_buffer(self):
        with self._lock:
            return self._profile_buffer(self.catalog()["default_buffer"])

    def set_buffer(self, minutes):
        number(minutes, "个人提前量")
        with self._write():
            self._db.execute(
                "INSERT INTO profile VALUES('buffer',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                (minutes,),
            )
            self._record_change("profile", "personal", {"buffer": minutes})

    def _load(self, trip_id):
        row = self._db.execute("SELECT data FROM trips WHERE id=?", (trip_id,)).fetchone()
        if row is None:
            raise ValueError("未找到该行程")
        return json.loads(row["data"])

    def _save(self, trip):
        self._db.execute("UPDATE trips SET data=? WHERE id=?", (encode(trip), trip["trip_id"]))

    def _event(self, trip_id, role, event, detail):
        event_uuid = uuid4().hex
        at = datetime.now(timezone.utc).isoformat()
        encoded_detail = encode(detail)
        self._db.execute(
            "INSERT INTO events(event_uuid,trip,at,role,event,detail) VALUES(?,?,?,?,?,?)",
            (event_uuid, trip_id, at, role, event, encoded_detail),
        )
        if event in {"行程受理", "交付", "进度更新", "关闭", "冲突解决"}:
            self._record_change("trip_event", event_uuid, {
                "event_uuid": event_uuid, "trip_id": trip_id, "at": at,
                "role": role, "event": event, "detail": detail,
            })

    def prepare_trip(self, date, start, now, required, optional, *, goal=None,
                     class_time=None, buffer=None):
        today = day(date)
        number(now, "出发时间")
        data = self.catalog()
        known_place(start, data["edges"])
        library = {item["id"]: item for item in data["tasks"]}
        required = task_ids(required, library)
        optional = task_ids(optional, library)
        if set(required) & set(optional):
            raise ValueError("同一事项不能同时标记为必办和可选")
        schedule_source = "本次明确指定"
        if goal is None or class_time is None:
            courses = [c for c in data.get("schedule", [])
                       if c["valid_from"] <= date <= c["valid_to"]
                       and today.isoweekday() in c["weekdays"] and c["time"] >= now
                       and _course_matches_week(c, today)
                       and (goal is None or goal == c["place"])
                       and (class_time is None or class_time == c["time"])]
            if not courses:
                raise ValueError("没有匹配的下一节课，请填写上课地点和时间")
            course = min(courses, key=lambda c: c["time"])
            if len({c["place"] for c in courses if c["time"] == course["time"]}) > 1:
                raise ValueError("课表在该时刻列出了多个教室，请确认上课地点")
            online = course.get("delivery", "offline") == "online"
            physical_places = {place for edge in data["edges"] for place in edge[:2]}
            goal, class_time = (start if online and goal not in physical_places
                                else course["place"]), course["time"]
            schedule_source = str(course.get("source", "学期课表"))
            if online:
                schedule_source += "（线上课，无需跨楼步行）"
        known_place(goal, data["edges"])
        number(class_time, "上课时间")
        if class_time < now:
            raise ValueError("下一节课时间早于当前时间，请确认上课时间")
        overrides = {o["id"]: o for o in data.get("overrides", []) if o["date"] == date}
        tasks = []
        sources = {}
        for key in required + optional:
            item = dict(library[key])
            entry = overrides.get(key, {})
            item.update((k, v) for k, v in entry.items() if k in {"opens", "closes", "queue", "service"})
            if item.get("kind") == "notice" and item.get("due_date") and date > item["due_date"]:
                item["closes"] = 0
            if item.get("kind") == "notice":
                # A deadline before opening leaves a zero-length window for the planner.
                item["opens"] = min(item["opens"], item["closes"])
            validate_task(item)
            item.setdefault("priority", 1)
            item.setdefault("queue", 0)
            item["required"] = key in required
            tasks.append(item)
            sources[key] = entry.get("source", item.get("source", data.get("source", "校园资料")))
        with self._lock:
            margin = self._profile_buffer(data["default_buffer"]) if buffer is None else buffer
        number(margin, "提前量", 0, class_time)
        base = data["edges"]
        edges = effective_edges(base, **data.get("mobility", {}))
        mobility_snapshot = {"mobility_base_edges": base} if edges != base else {}
        return dict(trip_id=uuid4().hex, date=date, start=start, now=now, goal=goal,
                    deadline=class_time-margin, class_time=class_time, buffer=margin,
                    edges=edges, tasks=tasks, done=[], skipped=[], closed=False, revision=0,
                    sources={"schedule": schedule_source, "tasks": sources}, **mobility_snapshot)

    def _insert_prepared(self, prepared):
        trip = deepcopy(prepared)
        trip["all_tasks"] = trip.pop("tasks")
        self._db.execute("INSERT INTO trips VALUES(?,?)", (trip["trip_id"], encode(trip)))

    def start(self, date, start, now, required, optional, *, goal=None, class_time=None, buffer=None):
        with self._lock:
            prepared = self.prepare_trip(date, start, now, required, optional, goal=goal,
                                        class_time=class_time, buffer=buffer)
            trip_id = prepared["trip_id"]
            required = [task["id"] for task in prepared["tasks"] if task["required"]]
            optional = [task["id"] for task in prepared["tasks"] if not task["required"]]
            with self._write():
                self._insert_prepared(prepared)
                self._event(trip_id, "行程管家", "行程受理",
                            dict(date=prepared["date"], start=prepared["start"],
                                 now=prepared["now"], required=required, optional=optional,
                                 goal=prepared["goal"], deadline=prepared["deadline"]))
                self._record_change("trip", trip_id, self._load(trip_id))
        return trip_id

    def commit_prepared(self, prepared, result):
        if not isinstance(result, dict) or result.get("status") != "ok":
            raise ValueError("仅能交付审核通过的行程结果")
        if not isinstance(prepared, dict):
            raise ValueError("行程快照无效")
        trip_id = prepared.get("trip_id")
        if not isinstance(trip_id, str) or not trip_id:
            raise ValueError("行程快照缺少编号")
        with self._write():
            exists = self._db.execute("SELECT 1 FROM trips WHERE id=?", (trip_id,)).fetchone()
            if exists is not None:
                raise ValueError("行程编号已存在")
            self._insert_prepared(prepared)
            self._event(trip_id, "行程管家", "交付",
                        {"revision": 0, "result": deepcopy(result)})
            self._record_change("trip", trip_id, self._load(trip_id))
        return trip_id

    def snapshot(self, trip_id):
        with self._lock:
            trip = self._load(trip_id)
        trip.setdefault("skipped", [])
        excluded = set(trip["done"]) | set(trip["skipped"])
        trip["tasks"] = [t for t in trip.pop("all_tasks") if t["id"] not in excluded]
        return trip

    def update(self, trip_id, place, now, done, queues, skipped=()):
        number(now, "当前时间")
        if not isinstance(queues, dict):
            raise ValueError("排队更新须使用待办编号到分钟数的映射")
        with self._write():
            trip = self._load(trip_id)
            if trip["closed"]:
                raise ValueError("行程已关闭")
            if now < trip["now"]:
                raise ValueError("进度更新时间不能早于本次行程的当前时间")
            known_place(place, trip.get("mobility_base_edges", trip["edges"]))
            ids = {t["id"] for t in trip["all_tasks"]}
            done = task_ids(done, ids)
            completed = list(dict.fromkeys(trip["done"] + done))
            skipped = task_ids(skipped, ids)
            if set(skipped) & set(completed):
                raise ValueError("已完成事项不能跳过")
            previous_skipped = task_ids(trip.get("skipped", []), ids)
            completed_set = set(completed)
            skipped_all = [key for key in dict.fromkeys(previous_skipped + skipped)
                           if key not in completed_set]
            task_ids(list(queues), ids - completed_set - set(skipped_all))
            for key, minutes in queues.items():
                number(minutes, "排队时长", 0, 1440)
            for item in trip["all_tasks"]:
                if item["id"] in queues:
                    item["queue"] = queues[item["id"]]
                    trip["sources"]["tasks"][item["id"]] = "本次行程现场更新"
            trip.update(start=place, now=now, done=completed, skipped=skipped_all,
                        revision=trip["revision"] + 1)
            self._save(trip)
            completed_pending = self._db.execute(
                "SELECT id,label,since FROM pending WHERE id IN (%s) AND since<=?" %
                ",".join("?" for _ in done), (*done, trip["date"]),
            ).fetchall() if done else []
            self._db.executemany("DELETE FROM pending WHERE id=? AND since<=?",
                                 [(key, trip["date"]) for key in done])
            self._db.executemany("UPDATE inbox_notices SET status='done' WHERE id=? AND status='open'",
                                 [(key,) for key in done])
            for pending in completed_pending:
                self._record_change("pending", pending["id"], None, deleted=True)
            self._event(trip_id, "行程管家", "进度更新",
                        dict(place=place, now=now, done=done, queues=queues, skipped=skipped))
            self._record_change("trip", trip_id, trip)

    def log(self, trip_id, role, event, detail):
        with self._write():
            self._load(trip_id)
            self._event(trip_id, role, event, detail)

    def history(self, trip_id):
        with self._lock:
            self._load(trip_id)
            rows = self._db.execute("SELECT * FROM events WHERE trip=? ORDER BY seq", (trip_id,)).fetchall()
        return [dict(seq=r["seq"], event_uuid=r["event_uuid"], at=r["at"],
                     role=r["role"], event=r["event"],
                     detail=json.loads(r["detail"])) for r in rows]

    def history_after(self, trip_id, after_seq, limit):
        if type(after_seq) is not int or after_seq < 0:
            raise ValueError("事件游标必须为非负整数")
        if type(limit) is not int or not 1 <= limit <= 1000:
            raise ValueError("事件页大小必须为 1 到 1000")
        with self._lock:
            self._load(trip_id)
            rows = self._db.execute(
                "SELECT * FROM events WHERE trip=? AND seq>? ORDER BY seq LIMIT ?",
                (trip_id, after_seq, limit + 1),
            ).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        events = [dict(seq=row["seq"], event_uuid=row["event_uuid"], at=row["at"],
                       role=row["role"], event=row["event"],
                       detail=json.loads(row["detail"])) for row in rows]
        return {
            "events": events,
            "next_cursor": events[-1]["seq"] if events else after_seq,
            "has_more": has_more,
        }

    def close_trip(self, trip_id, carry=()):
        with self._write():
            trip = self._load(trip_id)
            remaining = {t["id"]: t for t in trip["all_tasks"] if t["id"] not in trip["done"]}
            carry = task_ids(carry, remaining)
            if trip["closed"]:
                if sorted(carry) != sorted(trip.get("carry", [])):
                    raise ValueError("行程已按先前确认的待办关闭")
                return
            for key in carry:
                self._db.execute(
                    "INSERT INTO pending VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET "
                    "label=excluded.label,since=excluded.since WHERE pending.since<=excluded.since",
                    (key, remaining[key]["label"], trip["date"]),
                )
                row = self._db.execute(
                    "SELECT id,label,since FROM pending WHERE id=?", (key,)
                ).fetchone()
                self._record_change("pending", key, {
                    "id": row["id"], "label": row["label"], "since": row["since"],
                })
            trip.update(closed=True, carry=carry, revision=trip["revision"] + 1)
            self._save(trip)
            self._event(trip_id, "行程管家", "关闭", {"carry": carry})
            self._record_change("trip", trip_id, trip)

    def pending(self):
        with self._lock:
            return [dict(r) for r in self._db.execute("SELECT * FROM pending ORDER BY since,id")]

    def list_trips(self):
        with self._lock:
            trips = [json.loads(r["data"]) for r in self._db.execute("SELECT data FROM trips ORDER BY rowid DESC")]
        keys = ("trip_id", "date", "start", "now", "goal", "closed")
        return [{k: trip[k] for k in keys} for trip in trips]

    def changes_after(self, cursor, limit=100):
        if type(cursor) is not int or cursor < 0:
            raise ValueError("同步游标必须为非负整数")
        if type(limit) is not int or not 1 <= limit <= 1000:
            raise ValueError("变更页大小必须为 1 到 1000")
        with self._lock:
            rows = self._db.execute(
                "SELECT * FROM change_log WHERE seq>? ORDER BY seq LIMIT ?",
                (cursor, limit),
            ).fetchall()
        return [{
            "seq": row["seq"], "change_id": row["change_id"],
            "device_id": row["device_id"], "entity_type": row["entity_type"],
            "entity_id": row["entity_id"], "base_revision": row["base_revision"],
            "revision": row["revision"], "snapshot": json.loads(row["snapshot"]),
            "deleted": bool(row["deleted"]), "created_at": row["created_at"],
        } for row in rows]

    def full_sync_snapshot(self):
        with self._lock:
            self._db.execute("BEGIN")
            try:
                rows = self._db.execute(
                    "SELECT entity_type,entity_id,revision,snapshot,deleted "
                    "FROM sync_entities ORDER BY entity_type,entity_id"
                ).fetchall()
                cursor = self._db.execute(
                    "SELECT COALESCE(MAX(seq),0) FROM change_log"
                ).fetchone()[0]
                self._db.commit()
            except BaseException:
                self._db.rollback()
                raise
        return {
            "entities": [{
                "entity_type": row["entity_type"], "entity_id": row["entity_id"],
                "revision": row["revision"], "snapshot": json.loads(row["snapshot"]),
                "deleted": bool(row["deleted"]),
            } for row in rows],
            "cursor": cursor,
        }

    def _validate_remote_entity(self, entity_type, entity_id, snapshot, deleted):
        supported_types = {
            "profile", "trip", "pending", "postponement", "study_task",
            "schedule", "schedule_override", "trip_event",
        }
        if entity_type not in supported_types:
            raise ValueError("不支持的同步实体类型")
        if entity_type == "profile" and entity_id != "personal":
            raise ValueError("个人设置实体 ID 无效")
        if entity_type == "trip_event":
            try:
                UUID(entity_id)
            except (TypeError, ValueError):
                raise ValueError("行程事件 UUID 无效") from None
        if entity_type == "schedule_override" and deleted and snapshot is None:
            date_value, separator, task_id = entity_id.partition(":")
            if not separator:
                raise ValueError("日期调整实体 ID 无效")
            day(date_value)
            catalog = self.catalog()
            if task_id not in {task["id"] for task in catalog["tasks"]}:
                raise ValueError("日期调整事项无效")
            return
        if deleted and snapshot is None:
            return
        if not isinstance(snapshot, dict):
            raise ValueError("同步实体快照必须为对象")

        if entity_type == "profile":
            if entity_id != "personal" or set(snapshot) != {"buffer"}:
                raise ValueError("个人设置快照无效")
            number(snapshot["buffer"], "个人提前量")
            return

        catalog = self.catalog()
        if entity_type in {"study_task", "pending", "postponement", "schedule_override"}:
            task_ids_in_catalog = {task["id"] for task in catalog["tasks"]}

        if entity_type == "study_task":
            if snapshot.get("id") != entity_id:
                raise ValueError("学习任务 ID 与实体 ID 不匹配")
            existing_personal = self._db.execute(
                "SELECT 1 FROM study_tasks WHERE id=?", (entity_id,)
            ).fetchone()
            if entity_id in task_ids_in_catalog and existing_personal is None:
                raise ValueError("学习任务 ID 与现有任务冲突")
            if not isinstance(snapshot.get("label"), str) or not snapshot["label"].strip():
                raise ValueError("学习任务名称无效")
            if not isinstance(snapshot.get("place"), str) or not snapshot["place"].strip():
                raise ValueError("学习任务地点无效")
            known_place(snapshot["place"], catalog["edges"])
            number(snapshot.get("service"), "学习时长", 5, 20)
            return

        if entity_type in {"pending", "postponement"}:
            if snapshot.get("id") != entity_id:
                raise ValueError("延期事项 ID 与实体 ID 不匹配")
            if not isinstance(snapshot.get("label"), str) or not snapshot["label"].strip():
                raise ValueError("延期事项名称无效")
            day(snapshot.get("since"))
            return

        if entity_type == "schedule":
            if not isinstance(snapshot.get("weekdays"), list):
                raise ValueError("课表星期必须为列表")
            start, end = day(snapshot.get("valid_from")), day(snapshot.get("valid_to"))
            if start > end:
                raise ValueError("课表有效日期范围无效")
            for weekday in snapshot["weekdays"]:
                number(weekday, "星期", 1, 7)
            number(snapshot.get("time"), "上课时间")
            known_place(snapshot.get("place"), catalog["edges"])
            if "source" in snapshot and (
                not isinstance(snapshot["source"], str) or not snapshot["source"].strip()
            ):
                raise ValueError("课表来源无效")
            return

        if entity_type == "schedule_override":
            day(snapshot.get("date"))
            task_id = snapshot.get("id")
            if task_id not in task_ids_in_catalog or not snapshot.get("source"):
                raise ValueError("日期调整事项或来源无效")
            if not isinstance(snapshot["source"], str) or not snapshot["source"].strip():
                raise ValueError("日期调整来源无效")
            if entity_id != f"{snapshot['date']}:{task_id}":
                raise ValueError("日期调整 ID 与实体 ID 不匹配")
            allowed = {"date", "id", "source", "opens", "closes", "service", "queue"}
            if set(snapshot) - allowed:
                raise ValueError("日期调整包含未知字段")
            for key, high in (("opens", 1439), ("closes", 1440),
                              ("service", 1440), ("queue", 1440)):
                if key in snapshot:
                    number(snapshot[key], key, 0 if key != "service" else 1, high)
            return

        if entity_type == "trip":
            required = {
                "trip_id", "date", "start", "now", "goal", "deadline", "class_time",
                "buffer", "edges", "all_tasks", "done", "closed", "revision", "sources",
            }
            if not required <= set(snapshot) or snapshot["trip_id"] != entity_id:
                raise ValueError("行程快照字段或 ID 无效")
            day(snapshot["date"])
            for key in ("now", "deadline", "class_time", "buffer"):
                number(snapshot[key], key, 0, 1439 if key != "deadline" else 1439)
            effective = snapshot["edges"]
            edges = snapshot.get("mobility_base_edges", effective)
            networks = [(edges, 1440)]
            if "mobility_base_edges" in snapshot:
                networks.append((effective, 1944))
            for network, limit in networks:
                if not isinstance(network, list) or not network:
                    raise ValueError("行程路网无效")
                for edge in network:
                    if not isinstance(edge, (list, tuple)) or len(edge) != 3:
                        raise ValueError("行程路网边无效")
                    left, right, minutes = edge
                    if any(not isinstance(place, str) or not place.strip() for place in (left, right)):
                        raise ValueError("行程路网地点无效")
                    number(minutes, "步行分钟", 1, limit)
            base_links = {(left, right) for left, right, _ in edges}
            if any((left, right) not in base_links for left, right, _ in effective):
                raise ValueError("有效路段必须属于原始路网")
            known_place(snapshot["start"], edges)
            known_place(snapshot["goal"], edges)
            if not isinstance(snapshot["all_tasks"], list):
                raise ValueError("行程任务必须为列表")
            task_map = {}
            for item in snapshot["all_tasks"]:
                if not isinstance(item, dict):
                    raise ValueError("行程任务快照无效")
                validate_task(item)
                known_place(item.get("place"), edges)
                if not isinstance(item.get("id"), str) or item["id"] in task_map:
                    raise ValueError("行程任务 ID 无效或重复")
                task_map[item["id"]] = item
            task_ids(snapshot["done"], task_map)
            if type(snapshot["closed"]) is not bool:
                raise ValueError("行程关闭状态无效")
            if type(snapshot["revision"]) is not int or snapshot["revision"] < 0:
                raise ValueError("行程版本无效")
            if not isinstance(snapshot["sources"], dict):
                raise ValueError("行程来源无效")
            return

        if entity_type == "trip_event":
            if snapshot.get("event_uuid") != entity_id:
                raise ValueError("行程事件 UUID 与实体 ID 不匹配")
            try:
                UUID(snapshot["event_uuid"])
                datetime.fromisoformat(snapshot["at"])
            except (KeyError, TypeError, ValueError):
                raise ValueError("行程事件标识或时间无效") from None
            if snapshot.get("event") not in {"行程受理", "交付", "进度更新", "关闭", "冲突解决"}:
                raise ValueError("行程事件类型不允许同步")
            if not isinstance(snapshot.get("trip_id"), str) or not snapshot["trip_id"]:
                raise ValueError("行程事件缺少行程 ID")
            if not isinstance(snapshot.get("role"), str) or not snapshot["role"].strip():
                raise ValueError("行程事件角色无效")
            encode(snapshot.get("detail"))
            return

        raise ValueError("不支持的同步实体类型")

    def _materialize_entity(self, entity_type, entity_id, snapshot, deleted):
        if entity_type == "profile":
            if deleted:
                self._db.execute("DELETE FROM profile WHERE key='buffer'")
            else:
                self._db.execute(
                    "INSERT INTO profile(key,value) VALUES('buffer',?) "
                    "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    (snapshot["buffer"],),
                )
        elif entity_type == "trip":
            if deleted:
                self._db.execute("DELETE FROM events WHERE trip=?", (entity_id,))
                self._db.execute("DELETE FROM trips WHERE id=?", (entity_id,))
            else:
                self._db.execute(
                    "INSERT INTO trips(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET "
                    "data=excluded.data",
                    (entity_id, encode(snapshot)),
                )
        elif entity_type == "trip_event":
            if deleted:
                self._db.execute("DELETE FROM events WHERE event_uuid=?", (entity_id,))
            else:
                if self._db.execute("SELECT 1 FROM trips WHERE id=?", (snapshot["trip_id"],)).fetchone() is None:
                    raise ValueError("行程事件所引用的行程尚未同步")
                self._db.execute(
                    "INSERT INTO events(event_uuid,trip,at,role,event,detail) VALUES(?,?,?,?,?,?) "
                    "ON CONFLICT(event_uuid) DO UPDATE SET trip=excluded.trip,at=excluded.at,"
                    "role=excluded.role,event=excluded.event,detail=excluded.detail",
                    (entity_id, snapshot["trip_id"], snapshot["at"], snapshot["role"],
                     snapshot["event"], encode(snapshot["detail"])),
                )
        elif entity_type in {"pending", "postponement"}:
            if deleted:
                self._db.execute("DELETE FROM pending WHERE id=?", (entity_id,))
            else:
                self._db.execute(
                    "INSERT INTO pending(id,label,since) VALUES(?,?,?) "
                    "ON CONFLICT(id) DO UPDATE SET label=excluded.label,since=excluded.since",
                    (entity_id, snapshot["label"], snapshot["since"]),
                )
        elif entity_type == "study_task":
            if deleted:
                overrides = self._db.execute(
                    "SELECT date FROM schedule_overrides WHERE task_id=?",
                    (entity_id,),
                ).fetchall()
                for row in overrides:
                    override_id = f"{row['date']}:{entity_id}"
                    self._db.execute(
                        "DELETE FROM schedule_overrides WHERE date=? AND task_id=?",
                        (row["date"], entity_id),
                    )
                    self._record_change(
                        "schedule_override", override_id, None, deleted=True,
                    )
                self._db.execute("DELETE FROM study_tasks WHERE id=?", (entity_id,))
            else:
                self._db.execute(
                    "INSERT INTO study_tasks(id,label,place,service) VALUES(?,?,?,?) "
                    "ON CONFLICT(id) DO UPDATE SET label=excluded.label,place=excluded.place,"
                    "service=excluded.service",
                    (entity_id, snapshot["label"], snapshot["place"], snapshot["service"]),
                )
        elif entity_type == "schedule":
            if deleted:
                self._db.execute("DELETE FROM schedule WHERE id=?", (entity_id,))
            else:
                self._db.execute(
                    "INSERT INTO schedule(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET "
                    "data=excluded.data",
                    (entity_id, encode(snapshot)),
                )
        elif entity_type == "schedule_override":
            override = snapshot
            if deleted and override is None:
                date_value, _, task_id = entity_id.partition(":")
            else:
                date_value, task_id = override["date"], override["id"]
            if deleted:
                self._db.execute(
                    "DELETE FROM schedule_overrides WHERE date=? AND task_id=?",
                    (date_value, task_id),
                )
            else:
                self._db.execute(
                    "INSERT INTO schedule_overrides(date,task_id,data) VALUES(?,?,?) "
                    "ON CONFLICT(date,task_id) DO UPDATE SET data=excluded.data",
                    (date_value, task_id, encode(override)),
                )

    def apply_remote_change(self, change):
        if not isinstance(change, dict):
            raise ValueError("同步变更必须为对象")
        required = ("change_id", "device_id", "entity_type", "entity_id",
                    "base_revision", "snapshot")
        if any(key not in change for key in required):
            raise ValueError("同步变更缺少必需字段")
        if any(not isinstance(change[key], str) or not change[key] for key in required[:4]):
            raise ValueError("同步变更标识必须为非空文本")
        base_revision = change["base_revision"]
        if type(base_revision) is not int or base_revision < 0:
            raise ValueError("同步基准版本必须为非负整数")
        deleted = change.get("deleted", False)
        if type(deleted) is not bool:
            raise ValueError("同步删除标记必须为布尔值")
        remote_snapshot = encode(change["snapshot"])
        change_id = change["change_id"]
        request_fingerprint = hashlib.sha256(json.dumps(
            {
                "device_id": change["device_id"],
                "entity_type": change["entity_type"],
                "entity_id": change["entity_id"],
                "base_revision": base_revision,
                "snapshot": change["snapshot"],
                "deleted": deleted,
            },
            ensure_ascii=False,
            allow_nan=False,
            sort_keys=True,
            separators=(",", ":"),
        ).encode("utf-8")).hexdigest()
        entity_type = "pending" if change["entity_type"] == "postponement" else change["entity_type"]
        entity_id = change["entity_id"]

        with self._write():
            receipt = self._db.execute(
                "SELECT result,request_hash FROM applied_changes WHERE change_id=?", (change_id,)
            ).fetchone()
            if receipt is not None:
                if receipt["request_hash"] is not None and not hmac.compare_digest(
                    receipt["request_hash"], request_fingerprint,
                ):
                    raise ValueError("同步变更编号已用于不同内容")
                return json.loads(receipt["result"])

            self._validate_remote_entity(entity_type, entity_id, change["snapshot"], deleted)

            current = self._db.execute(
                "SELECT revision,snapshot,deleted FROM sync_entities WHERE entity_type=? AND entity_id=?",
                (entity_type, entity_id),
            ).fetchone()
            current_revision = 0 if current is None else current["revision"]
            if base_revision == current_revision:
                revision = current_revision + 1
                self._materialize_entity(entity_type, entity_id, change["snapshot"], deleted)
                self._db.execute(
                    "INSERT INTO sync_entities(entity_type,entity_id,revision,snapshot,deleted) "
                    "VALUES(?,?,?,?,?) ON CONFLICT(entity_type,entity_id) DO UPDATE SET "
                    "revision=excluded.revision,snapshot=excluded.snapshot,deleted=excluded.deleted",
                    (entity_type, entity_id, revision,
                     remote_snapshot, int(deleted)),
                )
                created_at = datetime.now(timezone.utc).isoformat()
                cursor = self._db.execute(
                    "INSERT INTO change_log(change_id,device_id,entity_type,entity_id,"
                    "base_revision,revision,snapshot,deleted,created_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (change_id, change["device_id"], entity_type,
                     entity_id, current_revision, revision, remote_snapshot,
                     int(deleted), created_at),
                ).lastrowid
                result = {"status": "applied", "change_id": change_id,
                          "revision": revision, "seq": cursor}
            else:
                conflict_id = uuid4().hex
                current_snapshot = None if current is None else current["snapshot"]
                created_at = datetime.now(timezone.utc).isoformat()
                self._db.execute(
                    "INSERT INTO sync_conflicts(conflict_id,incoming_change_id,device_id,"
                    "entity_type,entity_id,base_revision,current_revision,current_snapshot,"
                    "remote_snapshot,current_deleted,remote_deleted,created_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                    (conflict_id, change_id, change["device_id"], entity_type,
                     entity_id, base_revision, current_revision, current_snapshot,
                     remote_snapshot, int(False if current is None else current["deleted"]),
                     int(deleted), created_at),
                )
                conflict_snapshot = encode({
                    "conflict_id": conflict_id, "change_id": change_id,
                    "device_id": change["device_id"], "entity_type": entity_type,
                    "entity_id": entity_id, "base_revision": base_revision,
                    "current_revision": current_revision,
                    "current_snapshot": None if current_snapshot is None else json.loads(current_snapshot),
                    "remote_snapshot": json.loads(remote_snapshot),
                    "current_deleted": False if current is None else bool(current["deleted"]),
                    "remote_deleted": deleted,
                })
                cursor = self._db.execute(
                    "INSERT INTO change_log(change_id,device_id,entity_type,entity_id,"
                    "base_revision,revision,snapshot,deleted,created_at) "
                    "VALUES(?,?,?,?,?,?,?,?,?)",
                    (uuid4().hex, self.device_id, "sync_conflict", conflict_id,
                     0, 1, conflict_snapshot, 0, created_at),
                ).lastrowid
                self._db.execute(
                    "INSERT INTO sync_entities(entity_type,entity_id,revision,snapshot,deleted) "
                    "VALUES('sync_conflict',?,?,?,0)",
                    (conflict_id, 1, conflict_snapshot),
                )
                result = {
                    "status": "conflict", "change_id": change_id,
                    "conflict_id": conflict_id, "seq": cursor,
                    "base_revision": base_revision, "current_revision": current_revision,
                    "current_snapshot": None if current_snapshot is None else json.loads(current_snapshot),
                    "remote_snapshot": json.loads(remote_snapshot),
                    "current_deleted": False if current is None else bool(current["deleted"]),
                    "remote_deleted": deleted,
                }
            self._db.execute(
                "INSERT INTO applied_changes(change_id,result,request_hash) VALUES(?,?,?)",
                (change_id, encode(result), request_fingerprint),
            )
        return result

    def sync_conflict(self, conflict_id):
        with self._lock:
            row = self._db.execute(
                "SELECT * FROM sync_conflicts WHERE conflict_id=?", (conflict_id,)
            ).fetchone()
        if row is None:
            raise ValueError("未找到该同步冲突")
        return {
            "conflict_id": row["conflict_id"], "change_id": row["incoming_change_id"],
            "device_id": row["device_id"], "entity_type": row["entity_type"],
            "entity_id": row["entity_id"], "base_revision": row["base_revision"],
            "current_revision": row["current_revision"],
            "current_snapshot": None if row["current_snapshot"] is None
            else json.loads(row["current_snapshot"]),
            "remote_snapshot": json.loads(row["remote_snapshot"]),
            "current_deleted": bool(row["current_deleted"]),
            "remote_deleted": bool(row["remote_deleted"]),
            "created_at": row["created_at"],
        }

    def resolve_sync_conflict(self, conflict_id, choice):
        if not isinstance(choice, str) or choice not in {"current", "remote"}:
            raise ValueError("冲突解决选项必须为 current 或 remote")
        with self._write():
            conflict = self._db.execute(
                "SELECT * FROM sync_conflicts WHERE conflict_id=?", (conflict_id,)
            ).fetchone()
            if conflict is None:
                raise ValueError("未找到该同步冲突")
            if conflict["resolution_result"] is not None:
                return json.loads(conflict["resolution_result"])

            if choice == "current":
                selected = None if conflict["current_snapshot"] is None else json.loads(
                    conflict["current_snapshot"]
                )
                deleted = bool(conflict["current_deleted"]) or selected is None
            else:
                selected = json.loads(conflict["remote_snapshot"])
                deleted = bool(conflict["remote_deleted"])
            entity_type, entity_id = conflict["entity_type"], conflict["entity_id"]
            self._validate_remote_entity(entity_type, entity_id, selected, deleted)

            current = self._db.execute(
                "SELECT revision FROM sync_entities WHERE entity_type=? AND entity_id=?",
                (entity_type, entity_id),
            ).fetchone()
            base_revision = 0 if current is None else current["revision"]
            revision = base_revision + 1
            encoded = encode(selected)
            self._materialize_entity(entity_type, entity_id, selected, deleted)
            self._db.execute(
                "INSERT INTO sync_entities(entity_type,entity_id,revision,snapshot,deleted) "
                "VALUES(?,?,?,?,?) ON CONFLICT(entity_type,entity_id) DO UPDATE SET "
                "revision=excluded.revision,snapshot=excluded.snapshot,deleted=excluded.deleted",
                (entity_type, entity_id, revision, encoded, int(deleted)),
            )
            created_at = datetime.now(timezone.utc).isoformat()
            change_id = uuid4().hex
            cursor = self._db.execute(
                "INSERT INTO change_log(change_id,device_id,entity_type,entity_id,"
                "base_revision,revision,snapshot,deleted,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
                (change_id, self.device_id, entity_type, entity_id, base_revision, revision,
                 encoded, int(deleted), created_at),
            ).lastrowid
            result = {
                "status": "resolved", "conflict_id": conflict_id, "choice": choice,
                "entity_type": entity_type, "entity_id": entity_id,
                "revision": revision, "seq": cursor, "change_id": change_id,
                "snapshot": selected, "deleted": deleted,
            }
            conflict_state = {
                "conflict_id": conflict_id, "resolution": choice,
                "entity_type": entity_type, "entity_id": entity_id,
                "revision": revision, "resolved_at": created_at,
            }
            self._record_change("sync_conflict", conflict_id, conflict_state, deleted=True)
            self._db.execute(
                "UPDATE sync_conflicts SET resolution_result=? WHERE conflict_id=?",
                (encode(result), conflict_id),
            )
        return result
