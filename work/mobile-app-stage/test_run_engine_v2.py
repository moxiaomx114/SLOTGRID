import tempfile
import json
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from fastapi.testclient import TestClient
from memory import Store
from run_engine import RunEngine
from sync_api import create_sync_app
from sync_protocol import PairingRegistry
from sync_api import create_sync_app
from sync_protocol import PairingRegistry
from sync_v2_protocol import V2Error, write_run_entity
import evolution


class RunStorageTests(unittest.TestCase):
    def test_run_and_sop_tables_exist_on_reopen(self):
        with tempfile.TemporaryDirectory() as directory:
            db = Path(directory) / "runs.sqlite"
            campus = Path(__file__).with_name("campus.json")
            Store(db, campus).close()
            store = Store(db, campus)
            try:
                tables = {row[0] for row in store._db.execute("SELECT name FROM sqlite_master")}
                self.assertIn("v2_runs", tables)
                self.assertIn("v2_run_events", tables)
            finally:
                store.close()

    def test_runs_and_events_survive_store_reopen(self):
        with tempfile.TemporaryDirectory() as directory:
            db = Path(directory) / "runs.sqlite"
            campus = Path(__file__).with_name("campus.json")
            store = Store(db, campus)
            engine = RunEngine(store, start_worker=False)
            run, events, created = engine.create(
                owner_device_id="phone-a", campus_id=None, kind="benchmark",
                idempotency_key="persist", input_data={},
            )
            self.assertTrue(created)
            self.assertEqual(len(events["items"]), 1)
            run_id = run["id"]
            store.close()

            reopened = Store(db, campus)
            try:
                engine = RunEngine(reopened, start_worker=False)
                self.assertEqual(engine.get(run_id)["status"], "queued")
                restored_events = engine.events(run_id, after_seq=0, limit=10)
                self.assertEqual(restored_events["items"][0]["phase"], "accepted")
            finally:
                reopened.close()

    def test_idempotency_is_scoped_to_owner_and_content(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / "runs.sqlite", Path(__file__).with_name("campus.json"))
            self.addCleanup(store.close)
            engine = RunEngine(store, start_worker=False)
            first, _, created = engine.create(
                owner_device_id="phone-a", campus_id=None, kind="benchmark",
                idempotency_key="key", input_data={"option": 1},
            )
            same, _, repeated_created = engine.create(
                owner_device_id="phone-a", campus_id=None, kind="benchmark",
                idempotency_key="key", input_data={"option": 1},
            )
            other_owner, _, other_created = engine.create(
                owner_device_id="phone-b", campus_id=None, kind="benchmark",
                idempotency_key="key", input_data={"option": 2},
            )
            self.assertTrue(created)
            self.assertFalse(repeated_created)
            self.assertEqual(first["id"], same["id"])
            self.assertTrue(other_created)
            self.assertNotEqual(first["id"], other_owner["id"])
            with self.assertRaises(Exception) as raised:
                engine.create(owner_device_id="phone-a", campus_id=None, kind="benchmark",
                              idempotency_key="key", input_data={"option": 2})
            self.assertEqual(getattr(raised.exception, "status", None), 409)
            store.close()

    def test_terminal_transitions_and_stale_revisions_conflict(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / "runs.sqlite", Path(__file__).with_name("campus.json"))
            self.addCleanup(store.close)
            engine = RunEngine(store, start_worker=False)
            run, _, _ = engine.create(owner_device_id="phone-a", campus_id=None,
                                      kind="benchmark", idempotency_key="state", input_data={})
            engine._set_state_locked if False else None
            for terminal in ("succeeded", "failed", "stopped", "rejected"):
                run, _, _ = engine.create(owner_device_id="phone-a", campus_id=None,
                                          kind="benchmark", idempotency_key=terminal, input_data={})
                with store._write():
                    engine._set_state_locked(run["id"], "running", phase="started", step="plan")
                    if terminal == "stopped":
                        engine._set_state_locked(run["id"], "cancelling", phase="cancel_requested")
                    elif terminal == "rejected":
                        engine._set_state_locked(run["id"], "awaiting_confirm", phase="draft_ready")
                    engine._set_state_locked(run["id"], terminal, phase=terminal, step="close")
                with self.assertRaises(Exception) as raised:
                    engine.patch(run["id"], "phone-a", {
                        "expectedRevision": engine.get(run["id"])["revision"], "action": "cancel",
                    })
                self.assertEqual(getattr(raised.exception, "status", None), 409)
                with self.assertRaises(Exception) as stale:
                    engine.patch(run["id"], "phone-a", {"expectedRevision": 1, "action": "cancel"})
                self.assertEqual(getattr(stale.exception, "status", None), 409)
            store.close()

    def test_event_pages_are_strictly_increasing_and_keep_terminal_cursor(self):
        with tempfile.TemporaryDirectory() as directory:
            store = Store(Path(directory) / "runs.sqlite", Path(__file__).with_name("campus.json"))
            self.addCleanup(store.close)
            engine = RunEngine(store, start_worker=False)
            run, _, _ = engine.create(owner_device_id="phone-a", campus_id=None,
                                      kind="benchmark", idempotency_key="pages", input_data={})
            with store._write():
                engine._set_state_locked(run["id"], "running", phase="started", step="plan")
            for index in range(5):
                engine._emit(run["id"], "execute", f"event_{index}")
            cursor = 0
            sequences = []
            while True:
                page = engine.events(run["id"], after_seq=cursor, limit=2)
                sequences.extend(item["seq"] for item in page["items"])
                next_cursor = page["nextAfterSeq"]
                self.assertGreaterEqual(next_cursor, cursor)
                if not page["hasMore"]:
                    self.assertEqual(engine.events(run["id"], after_seq=next_cursor)["nextAfterSeq"], next_cursor)
                    break
                cursor = next_cursor
            self.assertEqual(sequences, sorted(set(sequences)))
            store.close()


class RunEngineV2ScenarioTests(unittest.TestCase):
    """End-to-end coverage for the five desktop Run workflows."""

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.campus = root / "campus.json"
        self.campus.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
        self.store = Store(root / "runs.sqlite", self.campus)
        self.addCleanup(self.store.close)
        self.engine = RunEngine(self.store, start_worker=True)
        self.addCleanup(self.engine.stop)
        self.registry = PairingRegistry(root / "devices.sqlite")
        self.addCleanup(self.registry.close)
        self.app = create_sync_app(self.store, self.registry, run_engine=self.engine)
        self.client = TestClient(self.app)

    def paired_client(self, name):
        requested = self.client.post("/pair/request", json={
            "code": self.registry.current_code(), "device_name": name,
        })
        request_id = requested.json()["request_id"]
        self.registry.approve(request_id)
        approved = self.client.get(f"/pair/status/{request_id}").json()
        return TestClient(self.app, headers={"Authorization": f"Bearer {approved['token']}"})

    def desktop_client(self):
        session = self.registry.create_web_session()
        return TestClient(self.app, cookies={"workbench_session": session["session_token"]},
                          headers={"x-csrf-token": session["csrf_token"],
                                   "origin": "http://testserver"})

    @staticmethod
    def campus_entity(campus_id="north"):
        nodes = [
            {"id": "a", "kind": "teaching", "x": 0, "y": 0, "w": 10, "d": 10, "h": 10,
             "name": "A", "code": "A", "open": "08:00", "peakQueue": "low", "aliases": []},
            {"id": "b", "kind": "library", "x": 20, "y": 0, "w": 10, "d": 10, "h": 10,
             "name": "B", "code": "B", "open": "08:00", "peakQueue": "low", "aliases": []},
        ]
        return {"id": campus_id, "name": "North Campus", "nodes": nodes, "edges": [
            {"id": "ab", "from": "a", "to": "b", "walkMin": 5, "attr": "normal"},
        ], "defaultStartNodeId": "a", "defaultGoalNodeId": "b",
                "periodSchedule": {"id": "day", "name": "Day", "periods": [
                    {"startTime": "08:00", "endTime": "09:00"}]}}

    def seed(self, *, courses=None, events=None, samples=None, campus_id="north"):
        with self.store._write():
            write_run_entity(self.store, "desktop", "campus_v2", campus_id, campus_id,
                             self.campus_entity(campus_id), expected_revision=0)
            write_run_entity(self.store, "desktop", "course_catalog", campus_id, campus_id,
                             {"campusId": campus_id, "termId": "term", "courses": courses or []},
                             expected_revision=0)
            for event in events or []:
                write_run_entity(self.store, "desktop", "unified_event", event["id"], campus_id,
                                 event, expected_revision=0)
            for sample in samples or []:
                write_run_entity(self.store, "desktop", "episodic_sample", sample["id"], campus_id,
                                 sample, expected_revision=0)

    def wait_for(self, run_id, statuses, timeout=5):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            run = self.engine.get(run_id)
            if run["status"] in statuses:
                return run
            time.sleep(0.02)
        self.fail(f"Run did not reach {statuses}: {self.engine.get(run_id)}")

    def test_owner_isolation_and_desktop_run_summary_visibility(self):
        phone_a, phone_b = self.paired_client("A"), self.paired_client("B")
        run_response = phone_a.post("/api/v2/runs", json={
            "schemaVersion": 2, "kind": "benchmark", "campusId": "north",
            "idempotencyKey": "owner", "input": {},
        })
        self.assertEqual(run_response.status_code, 202, run_response.text)
        run = run_response.json()["run"]
        self.assertEqual(phone_b.get("/api/v2/runs").json()["items"], [])
        self.assertEqual(phone_b.get(f"/api/v2/runs/{run['id']}").status_code, 404)
        phone_b_sync = phone_b.get("/api/v2/sync")
        self.assertEqual(phone_b_sync.status_code, 200)
        self.assertNotIn(run["id"], {item["entityId"] for item in phone_b_sync.json()["entities"]})
        self.assertIn(run["id"], {item["entityId"] for item in phone_a.get("/api/v2/sync").json()["entities"]})
        desktop = self.desktop_client()
        self.assertIn(run["id"], {item["entityId"] for item in desktop.get("/api/v2/sync").json()["entities"]})
        summary = self.store._db.execute(
            "SELECT payload_json FROM v2_entities WHERE entity_type='run_summary' AND entity_id=?",
            (run["id"],)).fetchone()
        self.assertIsNotNone(summary)
        self.assertEqual(json.loads(summary["payload_json"])["ownerDeviceId"], run["ownerDeviceId"])

    def test_campus_v2_workshop_fields_roundtrip_and_validation(self):
        phone = self.paired_client("Workshop")
        campus = self.campus_entity()
        campus["buildingPresets"] = [{"id": "classic", "name": "Classic", "color": "#abc"}]
        campus["visualStyle"] = {"palette": "warm", "grid": 1}
        campus["nodes"][0]["modelSpec"] = {"parts": [{"kind": "box", "height": 4}]}

        def envelope(change_id, value):
            return {"schemaVersion": 2, "changeId": change_id, "entityType": "campus_v2",
                    "entityId": "north", "campusId": "north", "baseRevision": 0,
                    "revision": 1, "deleted": False, "updatedAt": "2026-12-11T08:00:00Z",
                    "payload": value}

        pushed = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [envelope("workshop", campus)]})
        self.assertEqual(pushed.status_code, 200, pushed.text)
        snapshot = phone.get("/api/v2/sync").json()
        received = next(item["payload"] for item in snapshot["entities"] if item["entityType"] == "campus_v2")
        self.assertEqual(received["buildingPresets"], campus["buildingPresets"])
        self.assertEqual(received["visualStyle"], campus["visualStyle"])
        self.assertEqual(received["nodes"][0]["modelSpec"], campus["nodes"][0]["modelSpec"])
        for index, invalid in enumerate(({**campus, "buildingPresets": ["bad"]},
                {**campus, "nodes": [{**campus["nodes"][0], "modelSpec": {"parts": ["bad"]}}, campus["nodes"][1]]})):
            rejected = phone.post("/api/v2/sync", json={"schemaVersion": 2,
                "changes": [envelope(f"invalid-workshop-{index}", invalid)]})
            self.assertEqual(rejected.status_code, 422)
            self.assertEqual(rejected.json()["error"]["code"], "invalid_entity")
            self.assertEqual(self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='campus_v2' AND entity_id='north'"
            ).fetchone()[0], 1)

    def test_weekly_whatif_rounds_knobs_handoff_then_atomic_confirm(self):
        event = {"id": "evt", "title": "Study", "category": "cycle", "durationMin": 30,
                 "priority": "MID", "nodeId": "a", "campusId": "north", "placeName": "A",
                 "deadlineText": "2026-12-20", "deadlineIso": None,
                 "credential": {"kind": "plain", "code": "", "note": ""}, "completed": False,
                 "createdAt": "2026-12-10T08:00:00Z", "updatedAt": "2026-12-10T08:00:00Z"}
        campus_before = self.campus.read_bytes()
        self.seed(events=[event])
        rules = {"pressure": "balanced", "lunchStart": "12:00", "lunchEnd": "13:15",
                 "quietStart": "23:00", "quietEnd": "06:30", "maxConsecutiveBlocks": 3}
        with self.store._write():
            write_run_entity(self.store, "desktop", "rest_rules", "north", "north", rules,
                             expected_revision=0)
        original_read_text = Path.read_text

        def forbid_campus_read(path, *args, **kwargs):
            if path == self.campus:
                raise AssertionError("weekly_whatif must use v2_entities snapshots")
            return original_read_text(path, *args, **kwargs)

        with patch.object(Path, "read_text", forbid_campus_read):
            base, _, _ = self.engine.create(owner_device_id="phone-a", campus_id="north", kind="weekly_whatif",
                                            idempotency_key="base", input_data={"startDate": "2026-12-07"})
            base = self.wait_for(base["id"], {"awaiting_confirm"})
        scenario, _, _ = self.engine.create(owner_device_id="phone-a", campus_id="north", kind="weekly_whatif",
                                            idempotency_key="scenario", input_data={
                                                "startDate": "2026-12-07", "counterfactual": {
                                                    "snow": True, "queueSurge": True,
                                                    "adHocMeeting": {"date": "2026-12-07", "startMin": 480, "endMin": 540},
                                                    "durationInflation": 0.25,
                                                }})
        scenario = self.wait_for(scenario["id"], {"awaiting_confirm", "awaiting_handoff"})
        result = scenario["result"]
        self.assertEqual(len(result["days"]), 7)
        self.assertEqual(self.campus.read_bytes(), campus_before)
        events = self.engine.events(base["id"])["items"]
        snapshot_event = next(item for item in events if item["phase"] == "weekly_snapshot_loaded")
        self.assertIn("campus_v2", snapshot_event["payload"]["entityTypes"])
        self.assertIn("course_catalog", snapshot_event["payload"]["entityTypes"])
        self.assertIn("rest_rules", snapshot_event["payload"]["entityTypes"])
        self.assertIn("north", self.engine._load_json_field(
            scenario["id"], "snapshot_revisions_json")["rest_rules"])
        self.assertNotEqual(result["days"], base["result"]["days"])
        self.assertTrue(result["round1"])
        self.assertTrue(result["round2"])
        self.assertGreaterEqual(result["round2"][0]["block"]["startMin"], 540)
        self.assertIn(result["changeSummary"][0]["changeType"], {"added", "moved", "removed", "unchanged"})
        from run_engine import _diff_drafts
        block = {"date": "2026-12-07", "startMin": 480}
        draft = lambda event_id, date_, start: [{"eventId": event_id,
            "block": {"date": date_, "startMin": start}}]
        changes = {item["eventId"]: item["changeType"] for item in _diff_drafts(
            draft("move", "2026-12-07", 480) + draft("remove", "2026-12-07", 500)
            + draft("same", "2026-12-07", 520),
            draft("move", "2026-12-08", 480) + draft("same", "2026-12-07", 520)
            + draft("add", "2026-12-07", 540))}
        self.assertEqual(set(changes.values()), {"added", "moved", "removed", "unchanged"})
        chosen = result["round2"][0]["proposalId"]
        done = self.engine.patch(scenario["id"], "phone-a", {"expectedRevision": scenario["revision"],
                                  "action": "confirm", "round": "round2", "proposalIds": [chosen]})
        done = self.wait_for(done["id"], {"succeeded"})
        self.assertEqual(done["result"]["receipts"][0]["runId"], done["id"])
        self.assertEqual(done["result"]["receipts"][0]["proposalId"], chosen)
        self.assertNotIn("pending", {item["status"] for item in done["result"]["proposals"]})
        summary = json.loads(self.store._db.execute(
            "SELECT payload_json FROM v2_entities WHERE entity_type='run_summary' AND entity_id=?",
            (done["id"],),
        ).fetchone()[0])
        self.assertEqual(
            {item["proposalId"]: item["status"] for item in summary["proposals"]},
            {item["proposalId"]: item["status"] for item in done["result"]["proposals"]},
        )
        self.assertTrue(self.store._db.execute(
            "SELECT 1 FROM v2_proposal_receipts WHERE run_id=? AND proposal_id=? AND status='applied'",
            (done["id"], chosen),
        ).fetchone())
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND payload_json LIKE ?",
            (f"%{done['id']}%",)).fetchone()[0], 1)
        handoff_event = {**event, "id": "huge", "durationMin": 1000}
        handoff_event["campusId"] = "north-handoff"
        self.seed(events=[handoff_event], campus_id="north-handoff")
        overloaded, _, _ = self.engine.create(owner_device_id="phone-a", campus_id="north-handoff", kind="weekly_whatif",
                                              idempotency_key="handoff", input_data={"startDate": "2026-12-07"})
        overloaded = self.wait_for(overloaded["id"], {"awaiting_handoff"})
        resolved = self.engine.patch(overloaded["id"], "phone-a", {
            "expectedRevision": overloaded["revision"], "action": "handoff_resolve",
        })
        resolved = self.wait_for(resolved["id"], {"awaiting_confirm"})
        self.assertEqual(resolved["status"], "awaiting_confirm")
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND payload_json LIKE ?",
            (f"%{overloaded['id']}%",)).fetchone()[0], 0)
        confirmed = self.engine.patch(resolved["id"], "phone-a", {
            "expectedRevision": resolved["revision"], "action": "confirm", "round": "round1",
            "proposalIds": [],
        })
        confirmed = self.wait_for(confirmed["id"], {"succeeded"})
        self.assertEqual(confirmed["result"]["receipts"], [])

    def test_rest_rules_are_versioned_and_ad_hoc_meetings_occupy_schedule_time(self):
        self.seed()
        rules = {
            "pressure": "balanced", "lunchStart": "12:00", "lunchEnd": "13:15",
            "quietStart": "21:00", "quietEnd": "07:00", "maxConsecutiveBlocks": 3,
            "weekdays": [1],
        }
        with self.store._write():
            write_run_entity(self.store, "desktop", "rest_rules", "north", "north", rules,
                             expected_revision=0)
        with self.store._lock:
            snapshot, revisions = self.engine._take_snapshot_locked("north")
        self.assertEqual(snapshot["rest_rules"]["north"], rules)
        self.assertEqual(revisions["rest_rules"]["north"], 1)

        events = {
            f"event-{index}": {"id": f"event-{index}", "title": "Study",
                               "category": "cycle", "durationMin": 30,
                               "priority": "MID", "orderRank": index}
            for index in range(4)
        }
        schedule_snapshot = {
            **snapshot,
            "unified_event": events,
            "course_catalog": {"north": {"courses": []}},
            "scheduled_block": {},
        }
        from run_engine import _schedule_draft
        blocks, handoff = _schedule_draft(
            schedule_snapshot, "north", inflation=0, days=[{
                "date": "2026-12-07", "max_window_minutes": 600,
                "adHocMeeting": {"startMin": 480, "endMin": 540},
            }], run_id="rest-run",
        )
        self.assertEqual(len(blocks), 4)
        self.assertEqual(handoff, [])
        scheduled = sorted((item["block"] for item in blocks), key=lambda item: item["startMin"])
        self.assertGreaterEqual(scheduled[0]["startMin"], 540)
        self.assertTrue(all(block["endMin"] <= 720 or block["startMin"] >= 795
                            for block in scheduled))
        self.assertGreaterEqual(scheduled[3]["startMin"], scheduled[2]["endMin"] + 15)

        phone_rules_snapshot = {
            "rest_rules": {"north": {**rules, "lunchEnd": "01:15", "quietEnd": "23:00"}},
            "course_catalog": {"north": {"courses": [{
                "courseId": "morning-course", "weekdays": [1], "time": 480, "end_time": 750,
            }]}},
            "scheduled_block": {}, "unified_event": {"after-lunch": {
                "id": "after-lunch", "title": "Study", "category": "cycle",
                "durationMin": 30, "priority": "MID",
            }},
        }
        lunch_blocks, _ = _schedule_draft(
            phone_rules_snapshot, "north", inflation=0,
            days=[{"date": "2026-12-07", "max_window_minutes": 600}], run_id="lunch-run",
        )
        self.assertGreaterEqual(lunch_blocks[0]["block"]["startMin"], 795)

        with self.store._write():
            write_run_entity(
                self.store, "desktop", "rest_rules", "north", "north",
                {**rules, "maxConsecutiveBlocks": 2}, expected_revision=1,
            )
        with self.assertRaises(V2Error) as conflict:
            self.engine._check_revisions("north", revisions, {"rest_rules"})
        self.assertEqual(conflict.exception.code, "revision_conflict")

    def test_client_proposal_receipts_and_run_rejection_update_run_summary(self):
        receipt_engine = RunEngine(self.store, start_worker=False)
        self.addCleanup(receipt_engine.stop)
        run, _, _ = receipt_engine.create(
            owner_device_id="proposal-owner", campus_id=None, kind="benchmark",
            idempotency_key="proposal-status", input_data={},
        )
        proposals = [
            {"proposalId": "p-accepted", "status": "pending", "kind": "benchmark", "summary": "accepted"},
            {"proposalId": "p-rejected", "status": "pending", "kind": "benchmark", "summary": "rejected"},
            {"proposalId": "p-withdrawn", "status": "pending", "kind": "benchmark", "summary": "withdrawn"},
        ]
        with self.store._write():
            receipt_engine._set_state_locked(run["id"], "running", phase="started", step="plan")
            receipt_engine._set_state_locked(
                run["id"], "awaiting_confirm", phase="draft_ready",
                result={"summary": "Review proposals", "proposals": proposals}, step="deliver",
            )
        phone = self.paired_client("Receipt phone")
        receipts = [
            {"runId": run["id"], "proposalId": "p-accepted", "status": "accepted"},
            {"runId": run["id"], "proposalId": "p-rejected", "status": "rejected"},
            {"runId": run["id"], "proposalId": "p-withdrawn", "status": "superseded"},
        ]
        response = phone.post("/api/v2/sync", json={
            "schemaVersion": 2, "proposalReceipts": receipts,
        })
        self.assertEqual(response.status_code, 200, response.text)
        current = receipt_engine.get(run["id"])
        status_by_id = {item["proposalId"]: item["status"] for item in current["result"]["proposals"]}
        self.assertEqual(status_by_id, {
            "p-accepted": "accepted", "p-rejected": "rejected", "p-withdrawn": "superseded",
        })
        summary = json.loads(self.store._db.execute(
            "SELECT payload_json FROM v2_entities WHERE entity_type='run_summary' AND entity_id=?",
            (run["id"],),
        ).fetchone()[0])
        self.assertEqual(
            {item["proposalId"]: item["status"] for item in summary["proposals"]}, status_by_id,
        )

        rejected_run = receipt_engine.patch(run["id"], "proposal-owner", {
            "expectedRevision": current["revision"], "action": "reject",
        })
        self.assertEqual(rejected_run["status"], "rejected")
        self.assertEqual({item["status"] for item in rejected_run["result"]["proposals"]}, {"rejected"})
        saved = self.store._db.execute(
            "SELECT COUNT(DISTINCT proposal_id) FROM v2_proposal_receipts WHERE run_id=? AND status='rejected'",
            (run["id"],),
        ).fetchone()[0]
        self.assertEqual(saved, 3)

    def test_cancelling_pending_proposals_marks_them_superseded(self):
        receipt_engine = RunEngine(self.store, start_worker=False)
        self.addCleanup(receipt_engine.stop)
        run, _, _ = receipt_engine.create(
            owner_device_id="withdraw-owner", campus_id=None, kind="benchmark",
            idempotency_key="withdraw-proposals", input_data={},
        )
        proposal = {"proposalId": "withdraw-me", "status": "pending",
                    "kind": "benchmark", "summary": "Withdraw this proposal"}
        with self.store._write():
            receipt_engine._set_state_locked(run["id"], "running", phase="started", step="plan")
            receipt_engine._set_state_locked(
                run["id"], "awaiting_confirm", phase="draft_ready",
                result={"summary": "Review proposal", "proposals": [proposal]}, step="deliver",
            )
        awaiting = receipt_engine.get(run["id"])
        stopped = receipt_engine.patch(run["id"], "withdraw-owner", {
            "expectedRevision": awaiting["revision"], "action": "cancel",
        })
        self.assertEqual(stopped["status"], "stopped")
        self.assertEqual(stopped["result"]["proposals"][0]["status"], "superseded")
        summary = json.loads(self.store._db.execute(
            "SELECT payload_json FROM v2_entities WHERE entity_type='run_summary' AND entity_id=?",
            (run["id"],),
        ).fetchone()[0])
        self.assertEqual(summary["status"], "stopped")
        self.assertEqual(summary["proposals"][0]["status"], "superseded")
        self.assertTrue(self.store._db.execute(
            "SELECT 1 FROM v2_proposal_receipts "
            "WHERE run_id=? AND proposal_id='withdraw-me' AND status='superseded'",
            (run["id"],),
        ).fetchone())

    def test_sandbox_unavailable_error_code_survives_run_execution(self):
        with patch.object(self.engine, "_dispatch", side_effect=ValueError("sandbox_unavailable")):
            run, _, _ = self.engine.create(
                owner_device_id="phone-a", campus_id=None, kind="benchmark",
                idempotency_key="sandbox-unavailable-preserved", input_data={},
            )
            failed = self.wait_for(run["id"], {"failed"})
        self.assertEqual(failed["error"]["code"], "sandbox_unavailable")
        self.assertIn("隔离沙箱", failed["error"]["message"])

    def test_group_collab_anonymous_fields_and_idempotent_fixed_receipt(self):
        from group_collab import find_anonymous_group_windows
        self.seed()
        anonymous_request = {"members": [{"memberKey": "a", "busyRanges": []},
                                         {"memberKey": "b", "busyRanges": []}],
                             "referenceDate": "2026-12-07", "minMinutes": 30}
        for sensitive in ("name", "courseName", "credential"):
            request = {**anonymous_request, "members": [{**anonymous_request["members"][0],
                        sensitive: "private"}, anonymous_request["members"][1]]}
            with self.subTest(sensitive=sensitive), self.assertRaisesRegex(ValueError, "anonymous_sensitive_field"):
                find_anonymous_group_windows(request, campus=self.campus_entity())
        run, _, _ = self.engine.create(owner_device_id="phone-a", campus_id="north", kind="group_collab",
                                       idempotency_key="group", input_data=anonymous_request)
        run = self.wait_for(run["id"], {"awaiting_confirm"})
        self.assertGreater(len(run["result"]["windows"]), 0)
        proposal = run["result"]["proposal"]["proposalId"]
        from sync_v2_protocol import confirm_fixed_appointment
        with patch("sync_v2_protocol.confirm_fixed_appointment", wraps=confirm_fixed_appointment) as confirm:
            done = self.engine.patch(run["id"], "phone-a", {"expectedRevision": run["revision"], "action": "confirm", "proposalIds": [proposal]})
            done = self.wait_for(done["id"], {"succeeded"})
        call = confirm.call_args.kwargs.copy()
        call.pop("within_transaction", None)
        replay = confirm_fixed_appointment(self.store, "phone-a", **call)
        self.assertEqual(replay, done["result"]["receipts"][0])
        replay = self.engine._load_json_field(run["id"], "result_json")["receipts"][0]
        self.assertEqual(replay["proposalId"], proposal)
        self.assertEqual(self.store._db.execute("SELECT COUNT(*) FROM v2_entities WHERE entity_type IN ('unified_event','scheduled_block')").fetchone()[0], 2)
        self.assertEqual(self.store._db.execute("SELECT COUNT(*) FROM v2_proposal_receipts").fetchone()[0], 1)

    def test_shadow_evolution_integrity_checks_promotion_and_rollback(self):
        poor_samples = [{"id": f"bad{i}", "kind": "travel", "campusId": "north-fail",
                         "expectedMin": 10, "actualMin": 100, "taskPrototypeKey": "travel-route"}
                        for i in range(3)]
        self.seed(samples=poor_samples, campus_id="north-fail")
        failed, _, _ = self.engine.create(owner_device_id="phone-a", campus_id="north-fail",
                                          kind="shadow_evolution", idempotency_key="shadow-fail", input_data={})
        failed = self.wait_for(failed["id"], {"failed"})
        self.assertTrue(any(check["status"] == "fail" for check in failed["result"]["checks"]))
        samples = [{"id": f"s{i}", "kind": "travel", "campusId": "north", "expectedMin": 10,
                    "actualMin": 10, "taskPrototypeKey": "travel-route"} for i in range(3)]
        self.seed(samples=samples)
        before = evolution._integrity_hash()
        run, _, _ = self.engine.create(owner_device_id="phone-a", campus_id="north", kind="shadow_evolution",
                                       idempotency_key="shadow", input_data={})
        run = self.wait_for(run["id"], {"awaiting_confirm", "failed"})
        self.assertEqual(evolution._integrity_hash(), evolution.HOLDOUT_INTEGRITY_SHA256)
        self.assertEqual(before, evolution.HOLDOUT_INTEGRITY_SHA256)
        self.assertEqual(len(run["result"]["checks"]), 4)
        self.assertEqual({check["name"] for check in run["result"]["checks"]},
                         {"constraint_quality", "latency", "cost", "security"})
        if run["status"] == "awaiting_confirm":
            done = self.engine.patch(run["id"], "phone-a", {"expectedRevision": run["revision"], "action": "confirm"})
            done = self.wait_for(done["id"], {"succeeded"})
            pointer = self.store._db.execute("SELECT stable_entity_id FROM v2_policy_pointers WHERE channel='default'").fetchone()
            self.assertEqual(pointer["stable_entity_id"], run["result"]["candidateVersion"])
            next_run, _, _ = self.engine.create(owner_device_id="phone-a", campus_id="north",
                                                kind="shadow_evolution", idempotency_key="shadow-next", input_data={
                                                    "candidate": {"version": "v2.1.0"},
                                                })
            next_run = self.wait_for(next_run["id"], {"awaiting_confirm"})
            next_done = self.engine.patch(next_run["id"], "phone-a", {
                "expectedRevision": next_run["revision"], "action": "confirm",
            })
            self.wait_for(next_done["id"], {"succeeded"})
            pointer = self.store._db.execute("SELECT stable_entity_id,previous_stable_id FROM v2_policy_pointers WHERE channel='default'").fetchone()
            self.assertEqual(pointer["stable_entity_id"], next_run["result"]["candidateVersion"])
            self.assertEqual(pointer["previous_stable_id"], run["result"]["candidateVersion"])
            rollback_run, _, _ = self.engine.create(owner_device_id="phone-a", campus_id="north",
                                                    kind="shadow_evolution", idempotency_key="shadow-rollback", input_data={})
            rollback_run = self.wait_for(rollback_run["id"], {"awaiting_confirm"})
            rolled_back = self.engine.patch(rollback_run["id"], "phone-a", {
                "expectedRevision": rollback_run["revision"], "action": "rollback",
            })
            rolled_back = self.wait_for(rolled_back["id"], {"succeeded"})
            evidence = self.store._db.execute(
                "SELECT payload_json FROM v2_entities WHERE entity_type='policy_version' AND entity_id=?",
                (rolled_back["result"]["rollbackEvidenceId"],)).fetchone()
            self.assertIsNotNone(json.loads(evidence["payload_json"])["rollbackOf"])
            pointer = self.store._db.execute("SELECT stable_entity_id FROM v2_policy_pointers WHERE channel='default'").fetchone()
            self.assertEqual(pointer["stable_entity_id"], run["result"]["candidateVersion"])

    def test_benchmark_evidence_is_redacted_and_owner_scoped(self):
        import os
        phone_a, phone_b = self.paired_client("Evidence A"), self.paired_client("Evidence B")
        with patch.dict(os.environ, {"CAMPUS_LLM_URL": "", "CAMPUS_LLM_MODEL": ""}):
            response = phone_a.post("/api/v2/runs", json={"schemaVersion": 2, "kind": "benchmark",
                "idempotencyKey": "evidence", "input": {"privateText": "secret"}})
            self.assertEqual(response.status_code, 202, response.text)
            run = self.wait_for(response.json()["run"]["id"], {"succeeded"})
        self.assertTrue(all(item["status"] == "pass" for item in run["result"]["tests"]))
        self.assertEqual({item["name"] for item in run["result"]["tests"]}, {
            "normal", "boundary_invalid", "fault_rework_stop_handoff", "sandbox_three_blocks"})
        self.assertEqual(run["result"]["baselineComparison"]["single_agent"]["status"], "unavailable")
        from benchmark_v2 import render_run_evidence
        evidence = render_run_evidence(run, self.engine.events(run["id"])["items"], "json")
        self.assertNotIn("credential", evidence.lower())
        json_response = phone_a.get(f"/api/v2/runs/{run['id']}/evidence?format=json")
        markdown_response = phone_a.get(f"/api/v2/runs/{run['id']}/evidence?format=markdown")
        self.assertEqual(json_response.status_code, 200)
        self.assertEqual(markdown_response.status_code, 200)
        self.assertNotIn("privateText", json_response.text)
        self.assertNotIn("secret", markdown_response.text)
        self.assertEqual(phone_b.get(f"/api/v2/runs/{run['id']}/evidence?format=json").status_code, 404)


if __name__ == "__main__":
    unittest.main()
