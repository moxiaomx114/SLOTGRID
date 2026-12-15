import json
import hashlib
from copy import deepcopy
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest
from uuid import uuid4

from memory import Store


class SyncPersistenceTests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.campus = self.root / "campus.json"
        self.campus.write_text(
            Path(__file__).with_name("campus.json").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        self.db = self.root / "student.sqlite"
        self.store = Store(self.db, self.campus)
        self.addCleanup(self.store.close)

    def test_desktop_mutations_increment_entity_revisions_and_change_ids(self):
        self.store.set_buffer(12)
        self.store.set_buffer(15)
        trip = self.store.start(
            "2026-12-02", "教学楼A", 705, [], [], goal="教学楼B", class_time=780,
        )
        self.store.update(trip, "驿站", 747, [], {})

        changes = self.store.changes_after(0)
        profile_changes = [change for change in changes if change["entity_type"] == "profile"]
        trip_changes = [change for change in changes if change["entity_type"] == "trip"]
        self.assertEqual(
            [(change["base_revision"], change["revision"]) for change in profile_changes],
            [(0, 1), (1, 2)],
        )
        self.assertEqual(
            [(change["base_revision"], change["revision"]) for change in trip_changes],
            [(0, 1), (1, 2)],
        )
        change_ids = [change["change_id"] for change in changes]
        self.assertEqual(len(change_ids), len(set(change_ids)))
        self.assertTrue(all(change["device_id"] == self.store.device_id for change in changes))

    def test_business_write_and_change_log_roll_back_together(self):
        self.store._db.execute("""
            CREATE TRIGGER reject_task_change BEFORE INSERT ON change_log
            WHEN NEW.entity_type = 'study_task'
            BEGIN SELECT RAISE(ABORT, 'test failure'); END
        """)

        with self.assertRaises(sqlite3.IntegrityError):
            self.store.add_learning_task("复习英语", "教学楼A", 10)

        self.assertFalse(any(task["id"].startswith("study_")
                             for task in self.store.catalog()["tasks"]))
        self.assertFalse(any(change["entity_type"] == "study_task"
                             for change in self.store.changes_after(0)))

    def test_existing_desktop_database_is_bootstrapped_for_sync(self):
        legacy_db = self.root / "legacy.sqlite"
        connection = sqlite3.connect(legacy_db)
        connection.executescript("""
            CREATE TABLE profile (key TEXT PRIMARY KEY, value INTEGER NOT NULL);
            CREATE TABLE trips (id TEXT PRIMARY KEY, data TEXT NOT NULL);
            CREATE TABLE events (
                seq INTEGER PRIMARY KEY, trip TEXT NOT NULL, at TEXT NOT NULL,
                role TEXT NOT NULL, event TEXT NOT NULL, detail TEXT NOT NULL);
            CREATE TABLE pending (
                id TEXT PRIMARY KEY, label TEXT NOT NULL, since TEXT NOT NULL);
            CREATE TABLE study_tasks (
                id TEXT PRIMARY KEY, label TEXT NOT NULL, place TEXT NOT NULL,
                service INTEGER NOT NULL);
        """)
        trip = {
            "trip_id": "legacy-trip", "date": "2026-12-02", "start": "教学楼A",
            "now": 705, "goal": "教学楼B", "closed": False, "revision": 2,
            "all_tasks": [], "done": [],
        }
        connection.execute("INSERT INTO profile VALUES('buffer', 12)")
        connection.execute("INSERT INTO trips VALUES(?,?)", ("legacy-trip", json.dumps(trip)))
        connection.execute(
            "INSERT INTO events VALUES(1,?,?,?,?,?)",
            ("legacy-trip", "2026-12-02T00:00:00+00:00", "行程管家", "进度更新", "{}"),
        )
        connection.commit()
        connection.close()

        migrated = Store(legacy_db, self.campus)
        self.addCleanup(migrated.close)
        snapshot = migrated.full_sync_snapshot()
        entities = {(entity["entity_type"], entity["entity_id"]): entity
                    for entity in snapshot["entities"]}
        self.assertEqual(entities[("trip", "legacy-trip")]["snapshot"], trip)
        self.assertEqual(entities[("profile", "personal")]["snapshot"], {"buffer": 12})
        event = migrated.history("legacy-trip")[0]
        self.assertTrue(event["event_uuid"])
        self.assertTrue(any(change["entity_type"] == "trip_event"
                            and change["entity_id"] == event["event_uuid"]
                            for change in migrated.changes_after(0)))

    def test_personal_schedule_migration_is_backed_up_and_idempotent(self):
        campus = json.loads(self.campus.read_text(encoding="utf-8"))
        campus["schedule"] = [{
            "weekdays": [1, 3], "valid_from": "2026-09-01", "valid_to": "2027-01-15",
            "time": 810, "place": "教学楼B", "source": "个人课表",
        }]
        campus["overrides"] = [{
            "date": "2026-12-02", "id": "print", "opens": 780,
            "source": "日期调整",
        }]
        original = json.dumps(campus, ensure_ascii=False).encode("utf-8")
        self.campus.write_bytes(original)
        self.db = self.root / "database" / "migration.sqlite"

        first = Store(self.db, self.campus)
        first_catalog = first.catalog()
        first_change_count = len(first.changes_after(0))
        backup = self.db.parent / f"campus.json.{hashlib.sha256(original).hexdigest()}.bak"
        self.assertEqual(backup.read_bytes(), original)
        first.close()

        reopened = Store(self.db, self.campus)
        self.addCleanup(reopened.close)
        restored = reopened.catalog()
        self.assertEqual(restored["schedule"], first_catalog["schedule"])
        self.assertEqual(restored["overrides"], first_catalog["overrides"])
        self.assertEqual(len(reopened.changes_after(0)), first_change_count)

    def test_changed_source_conflicts_and_failed_migration_rolls_back(self):
        campus = json.loads(self.campus.read_text(encoding="utf-8"))
        campus["schedule"] = [{
            "weekdays": [1], "valid_from": "2026-09-01", "valid_to": "2027-01-15",
            "time": 810, "place": "教学楼B", "source": "个人课表",
        }]
        campus["overrides"] = [
            {"date": "2026-12-02", "id": "print", "opens": 780, "source": "调整一"},
            {"date": "2026-12-02", "id": "print", "opens": 800, "source": "调整二"},
        ]
        original = json.dumps(campus, ensure_ascii=False).encode("utf-8")
        self.campus.write_bytes(original)
        self.db = self.root / "rollback.sqlite"

        with self.assertRaisesRegex(ValueError, "conflict"):
            Store(self.db, self.campus)

        backup = self.root / f"campus.json.{hashlib.sha256(original).hexdigest()}.bak"
        self.assertEqual(backup.read_bytes(), original)
        self.assertEqual(self.campus.read_bytes(), original)
        connection = sqlite3.connect(self.db)
        try:
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM schedule").fetchone()[0], 0)
            self.assertEqual(connection.execute("SELECT COUNT(*) FROM change_log").fetchone()[0], 0)
        finally:
            connection.close()

        campus["overrides"] = campus["overrides"][:1]
        self.campus.write_text(json.dumps(campus, ensure_ascii=False), encoding="utf-8")
        recovered = Store(self.db, self.campus)
        self.addCleanup(recovered.close)
        self.assertEqual(len(recovered.catalog()["schedule"]), 1)
        self.assertEqual(len(recovered.catalog()["overrides"]), 1)

        recovered.close()
        recovered_source = json.dumps(campus, ensure_ascii=False).encode("utf-8")
        recovered_backup = self.root / (
            f"campus.json.{hashlib.sha256(recovered_source).hexdigest()}.bak"
        )
        self.assertEqual(recovered_backup.read_bytes(), recovered_source)
        campus["schedule"][0]["time"] = 820
        changed = json.dumps(campus, ensure_ascii=False).encode("utf-8")
        self.campus.write_bytes(changed)
        with self.assertRaisesRegex(ValueError, "conflict"):
            Store(self.db, self.campus)
        self.assertEqual(self.campus.read_bytes(), changed)
        changed_backup = self.root / f"campus.json.{hashlib.sha256(changed).hexdigest()}.bak"
        self.assertEqual(changed_backup.read_bytes(), changed)
        self.assertEqual(recovered_backup.read_bytes(), recovered_source)

    def test_malformed_campus_json_is_backed_up_before_rejection(self):
        malformed = b'{"schedule": ['
        self.campus.write_bytes(malformed)
        db = self.root / "malformed.sqlite"

        with self.assertRaises(ValueError):
            Store(db, self.campus)

        backup = self.root / f"campus.json.{hashlib.sha256(malformed).hexdigest()}.bak"
        self.assertEqual(backup.read_bytes(), malformed)

    def test_full_snapshot_and_cursor_leave_later_changes_after_cursor(self):
        trip = self.store.start(
            "2026-12-02", "教学楼A", 705, [], [], goal="教学楼B", class_time=780,
        )
        initial = self.store.full_sync_snapshot()
        initial_trip = next(entity for entity in initial["entities"]
                            if entity["entity_type"] == "trip" and entity["entity_id"] == trip)
        self.assertEqual(initial_trip["snapshot"]["now"], 705)

        self.store.update(trip, "驿站", 747, [], {})
        changes = self.store.changes_after(initial["cursor"])
        trip_change = next(change for change in changes if change["entity_type"] == "trip")
        self.assertEqual(trip_change["snapshot"]["now"], 747)
        self.assertGreater(trip_change["seq"], initial["cursor"])
        self.assertEqual(self.store.full_sync_snapshot()["cursor"],
                         self.store.changes_after(0)[-1]["seq"])

    def test_remote_change_is_applied_once_with_a_server_revision(self):
        change = {
            "change_id": "remote-change-1", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": "study_remote",
            "base_revision": 0,
            "snapshot": {"id": "study_remote", "label": "复习", "place": "教学楼A",
                         "service": 10},
            "deleted": False,
        }

        first = self.store.apply_remote_change(change)
        repeated = self.store.apply_remote_change(change)
        changed_retry = {
            **change,
            "snapshot": {**change["snapshot"], "service": 15},
        }
        with self.assertRaisesRegex(ValueError, "已用于不同内容"):
            self.store.apply_remote_change(changed_retry)

        self.assertEqual(first, repeated)
        self.assertEqual(first["status"], "applied")
        self.assertEqual(first["revision"], 1)
        latest = self.store.full_sync_snapshot()
        entity = next(entity for entity in latest["entities"]
                      if entity["entity_id"] == "study_remote")
        self.assertEqual(entity["revision"], 1)
        self.assertEqual(entity["snapshot"], change["snapshot"])
        self.assertEqual(len([row for row in self.store.changes_after(0)
                              if row["change_id"] == "remote-change-1"]), 1)

    def test_remote_business_state_and_receipt_roll_back_as_one_transaction(self):
        self.store._db.execute("""
            CREATE TRIGGER reject_remote_receipt BEFORE INSERT ON applied_changes
            WHEN NEW.change_id = 'remote-rollback'
            BEGIN SELECT RAISE(ABORT, 'test failure'); END
        """)
        change = {
            "change_id": "remote-rollback", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": "study_rollback",
            "base_revision": 0,
            "snapshot": {"id": "study_rollback", "label": "复习", "place": "教学楼A",
                         "service": 10},
            "deleted": False,
        }

        with self.assertRaises(sqlite3.IntegrityError):
            self.store.apply_remote_change(change)

        self.assertFalse(any(entity["entity_id"] == "study_rollback"
                             for entity in self.store.full_sync_snapshot()["entities"]))
        self.assertFalse(any(row["change_id"] == "remote-rollback"
                             for row in self.store.changes_after(0)))

    def test_stale_remote_change_records_both_snapshots_without_overwrite(self):
        initial = {
            "change_id": "remote-change-1", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": "study_shared",
            "base_revision": 0,
            "snapshot": {"id": "study_shared", "label": "原本", "place": "教学楼A",
                         "service": 10},
            "deleted": False,
        }
        self.store.apply_remote_change(initial)
        changed = {
            **initial, "change_id": "remote-change-2", "base_revision": 0,
            "snapshot": {"id": "study_shared", "label": "手机修改", "place": "教学楼A",
                         "service": 12},
        }

        result = self.store.apply_remote_change(changed)
        repeated = self.store.apply_remote_change(changed)

        self.assertEqual(result["status"], "conflict")
        self.assertEqual(result, repeated)
        self.assertEqual(result["current_snapshot"], initial["snapshot"])
        self.assertEqual(result["remote_snapshot"], changed["snapshot"])
        entity = next(entity for entity in self.store.full_sync_snapshot()["entities"]
                      if entity["entity_id"] == "study_shared")
        self.assertEqual(entity["snapshot"], initial["snapshot"])
        conflict = self.store.sync_conflict(result["conflict_id"])
        self.assertEqual(conflict["current_snapshot"], initial["snapshot"])
        self.assertEqual(conflict["remote_snapshot"], changed["snapshot"])

    def test_remote_personal_entities_are_visible_through_store_apis(self):
        changes = [
            ("profile", "personal", {"buffer": 14}),
            ("study_task", "study_phone", {
                "id": "study_phone", "label": "手机新增任务", "place": "教学楼A",
                "service": 10,
            }),
            ("postponement", "parcel", {
                "id": "parcel", "label": "取快递", "since": "2026-12-02",
            }),
            ("schedule", "course:phone", {
                "weekdays": [1, 3], "valid_from": "2026-09-01",
                "valid_to": "2027-01-15", "time": 810, "place": "教学楼B",
                "source": "手机课表",
            }),
            ("schedule_override", "2026-12-02:print", {
                "date": "2026-12-02", "id": "print", "opens": 780,
                "source": "手机日期调整",
            }),
        ]
        for index, (entity_type, entity_id, snapshot) in enumerate(changes):
            self.store.apply_remote_change({
                "change_id": f"phone-change-{index}", "device_id": "phone-1",
                "entity_type": entity_type, "entity_id": entity_id,
                "base_revision": 0, "snapshot": snapshot,
            })

        catalog = self.store.catalog()
        task = next(item for item in catalog["tasks"] if item["id"] == "study_phone")
        self.assertEqual((task["label"], task["place"], task["service"]),
                         ("手机新增任务", "教学楼A", 10))
        self.assertEqual(self.store.get_buffer(), 14)
        self.assertEqual(self.store.pending(), [{
            "id": "parcel", "label": "取快递", "since": "2026-12-02",
        }])
        self.assertEqual(next(course for course in catalog["schedule"]
                              if course.get("source") == "手机课表")["time"], 810)
        self.assertEqual(catalog["overrides"], [changes[-1][2]])

    def test_remote_trip_and_curated_event_are_visible_in_history(self):
        prepared = self.store.prepare_trip(
            "2026-12-02", "教学楼A", 705, [], [], goal="教学楼B", class_time=780,
        )
        trip = deepcopy(prepared)
        trip["trip_id"] = "phone-trip"
        trip["all_tasks"] = trip.pop("tasks")
        self.store.apply_remote_change({
            "change_id": "phone-trip-change", "device_id": "phone-1",
            "entity_type": "trip", "entity_id": "phone-trip",
            "base_revision": 0, "snapshot": trip,
        })
        event_uuid = uuid4().hex
        event = {
            "event_uuid": event_uuid, "trip_id": "phone-trip",
            "at": "2026-12-02T12:00:00+00:00", "role": "行程管家",
            "event": "行程受理", "detail": {"date": "2026-12-02"},
        }

        self.store.apply_remote_change({
            "change_id": "phone-event-change", "device_id": "phone-1",
            "entity_type": "trip_event", "entity_id": event_uuid,
            "base_revision": 0, "snapshot": event,
        })

        self.assertEqual(self.store.snapshot("phone-trip")["trip_id"], "phone-trip")
        self.assertEqual(self.store.list_trips()[0]["trip_id"], "phone-trip")
        self.assertEqual(self.store.history("phone-trip")[0]["event_uuid"], event_uuid)

    def test_entity_conflict_can_be_resolved_to_remote_snapshot_once(self):
        current = {
            "change_id": "phone-change-1", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": "study_resolve",
            "base_revision": 0,
            "snapshot": {"id": "study_resolve", "label": "当前版本", "place": "教学楼A",
                         "service": 10},
        }
        self.store.apply_remote_change(current)
        stale = {
            **current, "change_id": "phone-change-2", "base_revision": 0,
            "snapshot": {"id": "study_resolve", "label": "手机版本", "place": "教学楼A",
                         "service": 12},
        }
        conflict = self.store.apply_remote_change(stale)

        result = self.store.resolve_sync_conflict(conflict["conflict_id"], "remote")
        repeated = self.store.resolve_sync_conflict(conflict["conflict_id"], "remote")

        self.assertEqual(result, repeated)
        self.assertEqual(result["status"], "resolved")
        self.assertEqual(result["revision"], 2)
        task = next(task for task in self.store.catalog()["tasks"]
                    if task["id"] == "study_resolve")
        self.assertEqual((task["label"], task["service"]), ("手机版本", 12))
        resolution_change = self.store.changes_after(result["seq"] - 1)[0]
        self.assertEqual((resolution_change["base_revision"], resolution_change["revision"]),
                         (1, 2))

    def test_invalid_remote_snapshot_is_rejected_before_sync_state_changes(self):
        change = {
            "change_id": "phone-invalid", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": "study_invalid",
            "base_revision": 0,
            "snapshot": {"id": "study_invalid", "label": "坏地点", "place": "不存在",
                         "service": 10},
        }

        with self.assertRaises(ValueError):
            self.store.apply_remote_change(change)

        self.assertFalse(any(entity["entity_id"] == "study_invalid"
                             for entity in self.store.full_sync_snapshot()["entities"]))
        self.assertFalse(any(row["change_id"] == "phone-invalid"
                             for row in self.store.changes_after(0)))

    def test_remote_tombstone_removes_task_from_catalog_but_remains_in_snapshot(self):
        task = {
            "id": "study_deleted", "label": "稍后删除", "place": "教学楼A",
            "service": 10,
        }
        self.store.apply_remote_change({
            "change_id": "phone-create", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": task["id"],
            "base_revision": 0, "snapshot": task,
        })

        self.store.apply_remote_change({
            "change_id": "phone-delete", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": task["id"],
            "base_revision": 1, "snapshot": task, "deleted": True,
        })

        self.assertFalse(any(item["id"] == task["id"]
                             for item in self.store.catalog()["tasks"]))
        tombstone = next(entity for entity in self.store.full_sync_snapshot()["entities"]
                         if entity["entity_type"] == "study_task"
                         and entity["entity_id"] == task["id"])
        self.assertTrue(tombstone["deleted"])

    def test_remote_task_deletion_tombstones_dependent_date_overrides(self):
        task = {
            "id": "study_with_override", "label": "有日期调整的任务",
            "place": "教学楼A", "service": 10,
        }
        self.store.apply_remote_change({
            "change_id": "phone-task-create", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": task["id"],
            "base_revision": 0, "snapshot": task,
        })
        override = {
            "date": "2026-12-02", "id": task["id"], "opens": 700,
            "source": "手机日期调整",
        }
        self.store.apply_remote_change({
            "change_id": "phone-override-create", "device_id": "phone-1",
            "entity_type": "schedule_override",
            "entity_id": "2026-12-02:study_with_override",
            "base_revision": 0, "snapshot": override,
        })

        self.store.apply_remote_change({
            "change_id": "phone-task-delete", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": task["id"],
            "base_revision": 1, "snapshot": task, "deleted": True,
        })

        catalog = self.store.catalog()
        self.assertFalse(any(item["id"] == task["id"] for item in catalog["tasks"]))
        self.assertFalse(any(item["id"] == task["id"] for item in catalog["overrides"]))
        tombstone = next(entity for entity in self.store.full_sync_snapshot()["entities"]
                         if entity["entity_type"] == "schedule_override"
                         and entity["entity_id"] == "2026-12-02:study_with_override")
        self.assertTrue(tombstone["deleted"])

    def test_entity_conflict_can_keep_current_snapshot(self):
        current = {
            "change_id": "phone-current-1", "device_id": "phone-1",
            "entity_type": "study_task", "entity_id": "study_keep",
            "base_revision": 0,
            "snapshot": {"id": "study_keep", "label": "保留版本", "place": "教学楼A",
                         "service": 10},
        }
        self.store.apply_remote_change(current)
        conflict = self.store.apply_remote_change({
            **current, "change_id": "phone-current-2", "base_revision": 0,
            "snapshot": {"id": "study_keep", "label": "另一个版本", "place": "教学楼A",
                         "service": 12},
        })

        result = self.store.resolve_sync_conflict(conflict["conflict_id"], "current")

        task = next(item for item in self.store.catalog()["tasks"]
                    if item["id"] == "study_keep")
        self.assertEqual((task["label"], task["service"]), ("保留版本", 10))
        self.assertEqual(result["revision"], 2)


if __name__ == "__main__":
    unittest.main()
