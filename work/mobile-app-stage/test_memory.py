import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from uuid import UUID

from memory import Store
from routes import audit, plan


class MemoryTests(unittest.TestCase):
    def setUp(self):
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.campus = Path(tmp.name) / "campus.json"
        self.catalog = json.loads(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"))
        self.campus.write_text(json.dumps(self.catalog), encoding="utf-8")
        self.db = Path(tmp.name) / "student.sqlite"
        self.store = Store(self.db, self.campus)
        self.addCleanup(self.store.close)

    def start(self, date="2026-12-02"):
        return self.store.start(date, "教学楼A", 705, ["lunch", "print"], ["parcel"])

    def test_progress_is_local_confirmed_pending_and_profile_survive_restart(self):
        trip = self.start()
        self.store.update(trip, "驿站", 747, ["lunch", "print"], {"parcel": 20})
        snap = self.store.snapshot(trip)
        self.assertEqual([(t["id"], t["queue"]) for t in snap["tasks"]], [("parcel", 20)])
        self.store.close_trip(trip, carry=["parcel"])
        self.store.set_buffer(15)
        other = Store(self.db, self.campus)
        self.addCleanup(other.close)
        self.assertEqual(other.pending(), [{"id": "parcel", "label": "取快递", "since": "2026-12-02"}])
        tomorrow = other.start("2026-12-03", "教学楼A", 705, [], ["parcel"])
        second = other.snapshot(tomorrow)
        self.assertEqual((second["class_time"], second["deadline"], second["goal"]), (780, 765, "教学楼B"))
        self.assertEqual((second["done"], second["tasks"][0]["queue"]), ([], 0))
        self.assertEqual(other.snapshot(trip)["deadline"], 770)
        other.update(tomorrow, "驿站", 747, ["parcel"], {})
        self.assertEqual(other.pending(), [])
        self.assertEqual(other.history(trip)[-1]["event"], "关闭")

    def test_migrated_temporary_notice_applies_only_to_its_date(self):
        self.store.close()
        self.catalog["overrides"] = [
            {"date": "2026-12-02", "id": "print", "opens": 780,
             "source": "示例临时公告"}]
        self.campus.write_text(json.dumps(self.catalog), encoding="utf-8")
        self.db = self.db.with_name("override-migration.sqlite")
        self.store = Store(self.db, self.campus)
        self.addCleanup(self.store.close)

        first = self.start()
        second = self.start()
        third = self.start("2026-12-03")
        def opening(trip):
            return next(t["opens"] for t in self.store.snapshot(trip)["tasks"] if t["id"] == "print")
        self.assertEqual([opening(t) for t in [first, second, third]], [780, 780, 540])

    def test_trip_events_have_stable_unique_uuids(self):
        trip = self.start()
        self.store.update(trip, "驿站", 747, [], {})

        events = self.store.history(trip)
        event_ids = [entry["event_uuid"] for entry in events]
        self.assertEqual(len(event_ids), len(set(event_ids)))
        for event_id in event_ids:
            self.assertEqual(UUID(hex=event_id).hex, event_id)

        self.store.close()
        reopened = Store(self.db, self.campus)
        self.addCleanup(reopened.close)
        self.assertEqual([entry["event_uuid"] for entry in reopened.history(trip)], event_ids)

    def test_rejected_update_preserves_state_and_log(self):
        trip = self.start()
        before, events = self.store.snapshot(trip), self.store.history(trip)
        with self.assertRaises(ValueError):
            self.store.update(trip, "驿站", 747, ["print"], {"parcel": -1})
        self.assertEqual(before, self.store.snapshot(trip))
        self.assertEqual(events, self.store.history(trip))
        self.store.close_trip(trip)
        with self.assertRaises(ValueError):
            self.store.update(trip, "驿站", 748, [], {})

    def test_skipped_tasks_leave_the_plan_but_remain_available_for_carry(self):
        trip = self.start()

        self.store.update(trip, "驿站", 747, [], {}, ["print"])

        snapshot = self.store.snapshot(trip)
        self.assertEqual(snapshot["revision"], 1)
        self.assertEqual(snapshot["skipped"], ["print"])
        self.assertEqual({task["id"] for task in snapshot["tasks"]}, {"lunch", "parcel"})
        progress_event = self.store.history(trip)[-1]
        self.assertEqual(progress_event["detail"]["skipped"], ["print"])

        self.store.close_trip(trip, carry=["print"])
        pending = self.store.pending()
        self.assertEqual(len(pending), 1)
        self.assertEqual(pending[0]["id"], "print")
        self.assertEqual(pending[0]["since"], "2026-12-02")

    def test_invalid_skipped_task_preserves_trip_revision_and_events(self):
        trip = self.start()
        before = self.store.snapshot(trip)
        events = self.store.history(trip)

        with self.assertRaises(ValueError):
            self.store.update(trip, "驿站", 747, [], {}, ["not-a-task"])

        self.assertEqual(self.store.snapshot(trip), before)
        self.assertEqual(self.store.history(trip), events)

    def test_no_class_outside_term_needs_an_explicit_destination(self):
        with self.assertRaisesRegex(ValueError, "上课地点和时间"):
            self.start("2027-03-03")
        trip = self.store.start("2027-03-03", "教学楼A", 720, [], [],
                                goal="教学楼B", class_time=780, buffer=5)
        self.assertEqual(self.store.snapshot(trip)["deadline"], 775)

    def test_explicit_class_time_before_now_is_rejected(self):
        with self.assertRaisesRegex(ValueError, "早于当前时间"):
            self.store.start("2026-12-02", "教学楼A", 705, [], [],
                             goal="教学楼B", class_time=660)

    def test_prepare_trip_resolves_schedule_without_creating_trip_or_events(self):
        prepared = self.store.prepare_trip("2026-12-03", "教学楼A", 705, [], [])

        self.assertEqual((prepared["goal"], prepared["class_time"], prepared["deadline"]),
                         ("教学楼B", 780, 770))
        self.assertEqual(prepared["sources"]["schedule"], "示例秋季学期课表")
        self.assertEqual(self.store.list_trips(), [])

    def test_commit_prepared_persists_the_reviewed_result_for_restoration(self):
        prepared = self.store.prepare_trip("2026-12-03", "教学楼A", 705, [], [])
        result = plan(prepared)
        self.assertEqual(audit(prepared, result), [])

        trip = self.store.commit_prepared(prepared, result)
        self.assertEqual(len(self.store.list_trips()), 1)
        self.assertEqual(self.store.snapshot(trip)["goal"], "教学楼B")
        events = self.store.history(trip)
        self.assertEqual(events[-1]["event"], "交付")
        self.assertEqual(events[-1]["detail"]["revision"], 0)
        self.assertEqual(events[-1]["detail"]["result"], result)

        self.store.close()
        reopened = Store(self.db, self.campus)
        self.addCleanup(reopened.close)
        restored = next(item for item in reopened.history(trip) if item["event"] == "交付")
        self.assertEqual(restored["detail"]["result"], result)

    def test_commit_prepared_rejects_a_handoff_without_persisting_it(self):
        prepared = self.store.prepare_trip("2026-12-03", "教学楼A", 705, [], [])

        with self.assertRaisesRegex(ValueError, "审核通过"):
            self.store.commit_prepared(prepared, {
                "status": "handoff", "reason": "时间冲突", "arrival": None,
                "stops": [], "skipped": [], "advice": [],
            })

        self.assertEqual(self.store.list_trips(), [])

    def test_commit_prepared_rejects_duplicates_and_rolls_back_failed_events(self):
        prepared = self.store.prepare_trip("2026-12-03", "教学楼A", 705, [], [])
        result = plan(prepared)
        trip = self.store.commit_prepared(prepared, result)

        with self.assertRaises(ValueError):
            self.store.commit_prepared(prepared, result)
        self.assertEqual([entry["trip_id"] for entry in self.store.list_trips()], [trip])
        self.assertEqual([entry["event"] for entry in self.store.history(trip)], ["交付"])

        another = self.store.prepare_trip("2026-12-03", "教学楼A", 705, [], [])
        with self.assertRaises(ValueError):
            self.store.commit_prepared(another, {"status": "ok", "value": float("nan")})
        self.assertEqual([entry["trip_id"] for entry in self.store.list_trips()], [trip])

    def test_learning_task_is_validated_and_survives_restart(self):
        task_id = self.store.add_learning_task("复习英语单词", "教学楼A", 10)
        task = next(task for task in self.store.catalog()["tasks"] if task["id"] == task_id)
        self.assertEqual((task["label"], task["place"], task["service"], task["kind"]),
                         ("复习英语单词", "教学楼A", 10, "learning"))

        self.store.close()
        reopened = Store(self.db, self.campus)
        self.addCleanup(reopened.close)
        restored = next(task for task in reopened.catalog()["tasks"] if task["id"] == task_id)
        self.assertEqual(restored, task)

    def test_learning_task_rejects_invalid_duration_title_and_place(self):
        for title, place, duration in (("", "教学楼A", 10), ("背单词", "不存在的地点", 10),
                                       ("背单词", "教学楼A", 4), ("背单词", "教学楼A", 21)):
            with self.subTest(title=title, place=place, duration=duration):
                with self.assertRaises(ValueError):
                    self.store.add_learning_task(title, place, duration)

    def test_learning_task_can_be_planned_and_carried_to_next_trip(self):
        task_id = self.store.add_learning_task("背英语单词", "教学楼A", 10)
        trip = self.store.start("2026-12-02", "教学楼A", 705, [], [task_id])
        snapshot = self.store.snapshot(trip)
        task = snapshot["tasks"][0]
        self.assertEqual((task["kind"], task["service"], task["queue"]), ("learning", 10, 0))

        self.store.close_trip(trip, carry=[task_id])
        self.assertEqual([item["id"] for item in self.store.pending()], [task_id])
        tomorrow = self.store.start("2026-12-03", "教学楼A", 705, [], [task_id])
        self.assertEqual(self.store.snapshot(tomorrow)["tasks"][0]["label"], "背英语单词")


if __name__ == "__main__":
    unittest.main()
