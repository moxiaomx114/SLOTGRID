import json
from datetime import datetime, timezone
import sqlite3
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from fastapi.testclient import TestClient

from memory import Store
from sync_api import create_sync_app
from sync_protocol import PairingRegistry
from sync_v2_protocol import confirm_fixed_appointment, publish_policy_version
from sandbox_maintenance import probe_capabilities


class SyncV2Tests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.campus = self.root / "campus.json"
        self.campus.write_text(
            Path(__file__).with_name("campus.json").read_text(encoding="utf-8"),
            encoding="utf-8",
        )
        self.store = Store(self.root / "sync.sqlite", self.campus)
        self.addCleanup(self.store.close)
        self.registry = PairingRegistry(self.root / "devices.sqlite")
        self.addCleanup(self.registry.close)
        self.app = create_sync_app(self.store, self.registry)
        self.client = TestClient(self.app)

    def paired_client(self):
        requested = self.client.post("/pair/request", json={
            "code": self.registry.current_code(), "device_name": "Phone",
        })
        request_id = requested.json()["request_id"]
        self.registry.approve(request_id)
        approved = self.client.get(f"/pair/status/{request_id}").json()
        return TestClient(self.app, headers={
            "Authorization": f"Bearer {approved['token']}",
        }), approved["device_id"]

    def desktop_client(self):
        session = self.registry.create_web_session()
        return TestClient(self.app, cookies={
            "workbench_session": session["session_token"],
        }, headers={"x-csrf-token": session["csrf_token"]}), session["device_id"]

    @staticmethod
    def envelope(change_id, entity_type, entity_id, campus_id, payload, *, base=0, deleted=False):
        return {
            "schemaVersion": 2,
            "changeId": change_id,
            "entityType": entity_type,
            "entityId": entity_id,
            "campusId": campus_id,
            "baseRevision": base,
            "revision": base + 1,
            "deleted": deleted,
            "updatedAt": "2026-12-10T08:00:00.000Z",
            "payload": None if deleted else payload,
        }

    def test_v2_tables_are_independent_and_health_advertises_capabilities(self):
        tables = {row["name"] for row in self.store._db.execute(
            "SELECT name FROM sqlite_master WHERE type='table'"
        )}
        self.assertTrue({
            "sync_entities", "change_log", "applied_changes", "sync_conflicts",
            "v2_entities", "v2_change_log", "v2_applied_changes", "v2_conflicts",
            "v2_device_authorizations", "v2_device_cursors", "v2_device_applied_revisions",
            "v2_proposal_receipts", "v2_policy_pointers",
        }.issubset(tables))
        health = self.client.get("/health").json()
        self.assertEqual(health["api_version"], 1)
        self.assertEqual(health["protocolVersion"], 2)
        sandbox_state = probe_capabilities()
        self.assertEqual(health["capabilities"], {
            "syncV1": True, "syncV2": True, "maxBatchChanges": 100,
            "maxChangeBytes": 262144, "maxRequestBytes": 1048576,
            "cursorIncremental": True, "expectedRevisionConflicts": True,
            "deviceAppliedRevision": True, "proposalReceipts": True,
            "runsV2": True,
            "sandbox": {key: sandbox_state[key] for key in ("activeBackend", "windows", "docker")},
            "maintenance": sandbox_state["maintenance"],
            "evidenceExport": {"json": True, "markdown": True},
        })

    def test_v2_sync_requires_pairing_and_returns_snapshot_for_paired_device(self):
        unauthorized = self.client.get("/api/v2/sync")
        self.assertEqual(unauthorized.status_code, 401)
        self.assertEqual(unauthorized.json()["error"]["code"], "unauthorized")
        phone, _ = self.paired_client()
        response = phone.get("/api/v2/sync")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["mode"], "snapshot")
        self.assertEqual(response.json()["schemaVersion"], 2)

    def test_l2_authorization_and_change_idempotency(self):
        phone, device_id = self.paired_client()
        sample = {"id": "sample-1", "kind": "travel", "campusId": "north",
                  "mobilityId": "walk", "expectedMin": 10, "actualMin": 12,
                  "isIncident": False, "isOutlier": False, "recordedAt": "2026-12-10T08:00:00Z",
                  "taskPrototypeKey": "travel-route"}
        envelope = self.envelope("change-l2-1", "episodic_sample", "sample-1", "north", sample)
        denied = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [envelope]})
        self.assertEqual(denied.status_code, 200, denied.text)
        self.assertEqual(denied.json()["receipts"][0]["status"], "rejected")

        authorized = phone.post("/api/v2/sync", json={
            "schemaVersion": 2,
            "authorization": {"expectedRevision": 1, "allowL2Samples": True, "allowL3Memory": False},
        })
        self.assertEqual(authorized.status_code, 200, authorized.text)
        first = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [envelope]})
        self.assertEqual(first.json()["receipts"][0]["status"], "applied")
        second = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [envelope]})
        self.assertEqual(second.json()["receipts"][0]["status"], "applied")
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_change_log WHERE change_id='change-l2-1'"
        ).fetchone()[0], 1)
        self.assertEqual(self.store._db.execute(
            "SELECT authorization_revision FROM v2_device_authorizations WHERE device_id=?",
            (device_id,),
        ).fetchone()[0], 2)

    def test_sensitive_unified_event_is_rejected_without_persisting_source_text(self):
        phone, _ = self.paired_client()
        desktop, _ = self.desktop_client()
        payload = {"id": "event-1", "title": "取快递", "category": "errand", "durationMin": 10,
                   "priority": "MID", "campusId": "north", "nodeId": "depot", "placeName": "驿站",
                   "deadlineText": None, "deadlineIso": None,
                   "credential": {"kind": "pickup", "code": "A12345", "note": "柜门密码 9988"},
                   "completed": False, "sourceRef": "notice", "createdAt": "2026-12-10T08:00:00Z",
                   "updatedAt": "2026-12-10T08:00:00Z"}
        change = self.envelope("secret-change", "unified_event", "event-1", "north", payload)
        response = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [change]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["receipts"][0]["status"], "rejected")
        raw = self.store._db.execute("SELECT payload_json FROM v2_entities").fetchall()
        self.assertFalse(raw)
        self.assertNotIn("9988", json.dumps(raw))
        sanitized = {**payload, "credential": {"kind": "pickup", "code": None}, "sourceRef": "notice-1"}
        accepted = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [
            self.envelope("clean-event", "unified_event", "event-1", "north", sanitized),
        ]})
        self.assertEqual(accepted.json()["receipts"][0]["status"], "applied")
        desktop_event = next(item for item in desktop.get("/api/v2/sync").json()["entities"]
                             if item["entityType"] == "unified_event")
        self.assertEqual(desktop_event["revision"], 1)
        self.assertIsNone(desktop_event["payload"]["credential"]["code"])

    def test_empty_v2_store_accepts_first_real_campus_and_returns_stable_receipts(self):
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='campus_v2'"
        ).fetchone()[0], 0)
        phone, _ = self.paired_client()
        campus = {
            "id": "new-campus", "name": "新校区",
            "nodes": [{"id": "a", "kind": "teaching", "x": 0, "y": 0,
                       "w": 10, "d": 10, "h": 10, "name": "教学楼",
                       "code": "T1", "open": "08:00", "peakQueue": "low", "aliases": []}],
            "edges": [], "defaultStartNodeId": "a", "defaultGoalNodeId": "a",
            "periodSchedule": {"id": "day", "name": "日间", "periods": [
                {"startTime": "08:00", "endTime": "09:00"},
            ]},
        }
        change = self.envelope("first-campus", "campus_v2", "new-campus", "new-campus", campus)
        response = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [change]})
        self.assertEqual(response.status_code, 200, response.text)
        receipt = response.json()["receipts"][0]
        self.assertEqual(receipt["status"], "applied")
        self.assertEqual(receipt["clientMutationId"], "first-campus")
        self.assertEqual(receipt["entityType"], "campus_v2")
        self.assertEqual(receipt["entityId"], "new-campus")
        self.assertEqual(receipt["reason"], "已应用")
        self.assertIsNone(receipt["conflictId"])
        self.assertEqual(receipt["revision"], 1)

    def test_rest_rules_contract_and_weekday_lunch_validation(self):
        phone, _ = self.paired_client()
        rules = {
            "pressure": "balanced", "lunchStart": "12:00", "lunchEnd": "13:15",
            "quietStart": "23:00", "quietEnd": "06:30", "maxConsecutiveBlocks": 3,
            "maxChunkMin": 60, "weekdays": [1, 2, 3, 4, 5],
        }
        accepted = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [
            self.envelope("rules-valid", "rest_rules", "north", "north", rules),
        ]})
        self.assertEqual(accepted.status_code, 200, accepted.text)
        receipt = accepted.json()["receipts"][0]
        self.assertEqual(receipt["status"], "applied")
        self.assertTrue({"clientMutationId", "entityType", "entityId", "status",
                         "revision", "conflictId", "reason"}.issubset(receipt))

        phone_lunch = {**rules, "lunchEnd": "01:15", "quietEnd": "23:00"}
        normalized_phone_rules = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [
            self.envelope("rules-phone-lunch", "rest_rules", "north-lunch", "north", phone_lunch),
        ]})
        self.assertEqual(normalized_phone_rules.json()["receipts"][0]["status"], "applied")

        invalid = {**rules, "lunchEnd": "11:59", "weekdays": [1, 1]}
        rejected = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [
            self.envelope("rules-invalid", "rest_rules", "north", "north", invalid),
        ]})
        self.assertEqual(rejected.status_code, 200, rejected.text)
        rejection = rejected.json()["receipts"][0]
        self.assertEqual(rejection["status"], "rejected")
        self.assertEqual(rejection["clientMutationId"], "rules-invalid")
        self.assertTrue(rejection["reason"].startswith("服务端拒绝该变更："))
        self.assertEqual(self.store._db.execute(
            "SELECT revision FROM v2_entities WHERE entity_type='rest_rules' AND entity_id='north'"
        ).fetchone()[0], 1)

    def test_conflict_resolution_uses_latest_revision_and_replay_precedes_revision_check(self):
        phone, device_id = self.paired_client()
        desktop, _ = self.desktop_client()
        base = self.envelope("desktop-course", "course_catalog", "north", "north", {
            "campusId": "north", "termId": "fall-2026", "courses": [
                {"courseId": "math", "title": "数学"},
            ],
        })
        self.assertEqual(desktop.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [base]}).status_code, 200)
        incoming = self.envelope("phone-course", "course_catalog", "north", "north", {
            "campusId": "north", "termId": "fall-2026", "courses": [
                {"courseId": "math", "title": "高等数学"},
            ],
        })
        conflict = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [incoming]}).json()["receipts"][0]
        self.assertEqual(conflict["status"], "conflict")
        conflict_id = conflict["conflictId"]
        listed = phone.get("/api/v2/conflicts").json()["items"]
        self.assertEqual(len(listed), 1)
        conflict_dto = listed[0]
        self.assertEqual(conflict_dto["conflictId"], conflict_id)
        self.assertEqual(conflict_dto["actorDeviceId"], device_id)
        self.assertEqual(conflict_dto["status"], "open")
        self.assertIsNotNone(conflict_dto["createdAt"])
        for field in ("conflictId", "entityType", "entityId", "currentRevision",
                      "currentPayload", "incomingPayload", "incomingDeleted", "status",
                      "actorDeviceId", "createdAt"):
            self.assertIn(field, conflict_dto)
        stale = phone.patch(f"/api/v2/conflicts/{conflict_id}", json={
            "expectedRevision": 0, "choice": "apply_incoming",
        })
        self.assertEqual(stale.status_code, 409)
        self.assertEqual(stale.json()["error"]["details"]["currentRevision"], 1)
        resolved_body = {"expectedRevision": 1, "choice": "apply_incoming"}
        resolved = phone.patch(f"/api/v2/conflicts/{conflict_id}", json=resolved_body)
        self.assertEqual(resolved.status_code, 200, resolved.text)
        replay = phone.patch(f"/api/v2/conflicts/{conflict_id}", json=resolved_body)
        self.assertEqual(replay.json(), resolved.json())
        different_choice = phone.patch(f"/api/v2/conflicts/{conflict_id}", json={
            "expectedRevision": 2, "choice": "keep_current",
        })
        self.assertEqual(different_choice.status_code, 409)
        self.assertEqual(different_choice.json()["error"]["code"], "conflict_already_resolved")

    def test_ledger_requires_web_session_and_returns_aggregate_sync_state(self):
        phone, device_id = self.paired_client()
        course = self.envelope("ledger-course", "course_catalog", "north", "north", {
            "campusId": "north", "termId": "fall-2026", "courses": [],
        })
        pushed = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [course]})
        cursor = pushed.json()["cursor"]
        phone.post("/api/v2/sync", json={
            "schemaVersion": 2, "ackCursor": cursor,
            "deviceAppliedRevision": [{
                "entityType": "course_catalog", "entityId": "north", "deviceAppliedRevision": 1,
            }],
        })
        conflict = self.envelope("ledger-conflict", "course_catalog", "north", "north", {
            "campusId": "north", "termId": "spring-2027", "courses": [],
        })
        phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [conflict]})
        desktop_session = self.registry.create_web_session()
        self.store._db.execute(
            "INSERT INTO v2_device_authorizations(device_id,authorization_revision,allow_l2_samples,allow_l3_memory,updated_at) "
            "VALUES(?,2,1,1,?)",
            (self.store.device_id, "2026-12-12T00:00:00Z"),
        )
        tunnel_path = self.root / "usb_tunnel_status.json"
        tunnel_path.write_text(json.dumps({
            "port": 8765, "adbAvailable": True, "onlineDevices": ["phone"],
            "boundDevices": ["phone"], "updatedAt": datetime.now(timezone.utc).isoformat(),
        }), encoding="utf-8")
        app = create_sync_app(self.store, self.registry, runtime_info={
            "usb_base_url": "https://127.0.0.1:8765",
            "lan_base_url": "https://192.168.1.2:8765",
            "fingerprint_sha256": "ab" * 32,
        })
        with TestClient(app, cookies={"workbench_session": desktop_session["session_token"]}) as desktop:
            self.assertEqual(desktop.get("/api/v2/sync/ledger").status_code, 200)
            ledger = desktop.get("/api/v2/sync/ledger").json()
        phone_denied = phone.get("/api/v2/sync/ledger")
        self.assertEqual(phone_denied.status_code, 403)
        self.assertEqual(ledger["openConflictCount"], 1)
        self.assertEqual(ledger["authorization"], {
            "allowL2Samples": True, "allowL3Memory": True, "revision": 2,
        })
        device = next(item for item in ledger["devices"] if item["deviceId"] == device_id)
        self.assertEqual(device["name"], "Phone")
        self.assertFalse(device["revoked"])
        self.assertEqual(device["appliedRevisions"]["course_catalog"]["maxRevision"], 1)
        self.assertEqual(ledger["entitiesByType"]["course_catalog"]["activeCount"], 1)
        self.assertIn("l2_sample", ledger["entitiesByType"])
        self.assertEqual(ledger["pairingUrls"]["usbBaseUrl"], "https://127.0.0.1:8765")
        self.assertEqual(ledger["pairingUrls"]["fingerprintSha256"], "ab" * 32)
        self.assertFalse(ledger["usbTunnel"]["stale"])
        self.assertNotIn("courses", json.dumps(ledger))

    def test_proposal_receipts_are_returned_and_persisted(self):
        phone, device_id = self.paired_client()
        receipt = {"runId": "pending-run", "proposalId": "proposal-1", "status": "accepted"}
        first = phone.post("/api/v2/sync", json={
            "schemaVersion": 2, "proposalReceipts": [receipt],
        })
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json()["proposalReceipts"], [receipt])
        stored = self.store._db.execute(
            "SELECT status,receipt_json FROM v2_proposal_receipts WHERE device_id=? AND run_id=?",
            (device_id, "pending-run"),
        ).fetchone()
        self.assertEqual(stored["status"], "accepted")
        self.assertEqual(json.loads(stored["receipt_json"]), receipt)
        replay = phone.post("/api/v2/sync", json={
            "schemaVersion": 2, "proposalReceipts": [receipt],
        })
        self.assertEqual(replay.json()["proposalReceipts"], [receipt])

    def test_legacy_v2_conflict_schema_migrates_actor_and_created_timestamp(self):
        legacy_path = self.root / "legacy-v2.sqlite"
        connection = sqlite3.connect(legacy_path)
        connection.executescript("""
            CREATE TABLE v2_applied_changes (
                change_id TEXT PRIMARY KEY, device_id TEXT NOT NULL,
                request_hash TEXT NOT NULL, response_json TEXT NOT NULL,
                created_at TEXT NOT NULL);
            CREATE TABLE v2_conflicts (
                conflict_id TEXT PRIMARY KEY, incoming_change_id TEXT NOT NULL UNIQUE,
                entity_type TEXT NOT NULL, entity_id TEXT NOT NULL, campus_id TEXT,
                expected_revision INTEGER NOT NULL, current_revision INTEGER NOT NULL,
                incoming_payload_json TEXT, incoming_deleted INTEGER NOT NULL DEFAULT 0,
                current_payload_json TEXT, current_deleted INTEGER NOT NULL DEFAULT 0,
                status TEXT NOT NULL, resolution_hash TEXT, resolution_json TEXT,
                updated_at TEXT NOT NULL);
            INSERT INTO v2_applied_changes VALUES(
                'legacy-change','legacy-phone','hash','{}','2026-12-12T00:00:00Z');
            INSERT INTO v2_conflicts VALUES(
                'legacy-conflict','legacy-change','course_catalog','north','north',0,1,
                '{}',0,'{}',0,'open',NULL,NULL,'2026-12-12T00:00:00Z');
        """)
        connection.close()
        legacy_store = Store(legacy_path, self.campus)
        self.addCleanup(legacy_store.close)
        columns = {row["name"] for row in legacy_store._db.execute(
            "PRAGMA table_info(v2_conflicts)"
        )}
        self.assertIn("actor_device_id", columns)
        self.assertIn("created_at", columns)
        migrated = legacy_store._db.execute(
            "SELECT actor_device_id,created_at FROM v2_conflicts WHERE conflict_id='legacy-conflict'"
        ).fetchone()
        self.assertEqual(migrated["actor_device_id"], "legacy-phone")
        self.assertEqual(migrated["created_at"], "2026-12-12T00:00:00Z")

    def test_desktop_policy_and_fixed_booking_helpers_are_idempotent(self):
        _, actor_id = self.desktop_client()
        policy = {"channel": "empirical-v1", "status": "stable", "integrityHashVerified": True,
                  "integrityHash": "a" * 64, "fixedMetrics": {}, "holdoutMetrics": {},
                  "thresholds": {}, "checks": []}
        first_policy = publish_policy_version(self.store, actor_id, entity_id="policy-1", campus_id=None, payload=policy)
        second_policy = publish_policy_version(self.store, actor_id, entity_id="policy-1", campus_id=None, payload=policy)
        self.assertEqual(first_policy["revision"], 1)
        self.assertEqual(second_policy["revision"], 2)
        pointer = self.store._db.execute("SELECT stable_entity_id,revision FROM v2_policy_pointers WHERE channel='empirical-v1'").fetchone()
        self.assertEqual(tuple(pointer), ("policy-1", 2))

        event = {"id": "event-booking", "title": "取件", "category": "fixed", "durationMin": 20,
                 "priority": "HIGH", "nodeId": "depot", "campusId": "north", "placeName": "驿站",
                 "deadlineText": None, "deadlineIso": None, "credential": {"kind": "pickup", "code": None},
                 "completed": False, "sourceRef": "notice-1", "createdAt": "2026-12-10T08:00:00Z",
                 "updatedAt": "2026-12-10T08:00:00Z"}
        block = {"id": "block-booking", "eventId": "event-booking", "date": "2026-12-10",
                 "startMin": 600, "endMin": 620, "partIndex": 1, "partTotal": 1,
                 "status": "placed", "campusId": "north", "source": "manual",
                 "updatedAt": "2026-12-10T08:00:00Z"}
        first = confirm_fixed_appointment(self.store, actor_id, run_id="run-1", proposal_id="proposal-1",
                                          status="accepted", event_payload=event, block_payload=block)
        replay = confirm_fixed_appointment(self.store, actor_id, run_id="run-1", proposal_id="proposal-1",
                                           status="accepted", event_payload=event, block_payload=block)
        self.assertEqual(first, replay)
        self.assertEqual(self.store._db.execute("SELECT COUNT(*) FROM v2_entities WHERE entity_type IN ('unified_event','scheduled_block')").fetchone()[0], 2)

    def test_course_catalog_day_override_and_device_applied_revisions_round_trip(self):
        phone, device_id = self.paired_client()
        desktop, _ = self.desktop_client()
        course = self.envelope("course-1", "course_catalog", "north", "north", {
            "campusId": "north", "termId": "fall-2026", "courses": [
                {"courseId": "stable-math", "title": "数学", "weekdays": [1], "time": 480},
            ],
        })
        override = self.envelope("override-1", "day_override", "ov-1", "north", {
            "campusId": "north", "date": "2026-12-11", "courseKey": "stable-math",
            "kind": "online",
        })
        pushed = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [course, override]})
        self.assertEqual([item["status"] for item in pushed.json()["receipts"]], ["applied", "applied"])
        cursor = pushed.json()["cursor"]
        response = phone.post("/api/v2/sync", json={
            "schemaVersion": 2, "ackCursor": cursor,
            "deviceAppliedRevision": [
                {"entityType": "course_catalog", "entityId": "north", "deviceAppliedRevision": 1},
                {"entityType": "day_override", "entityId": "ov-1", "deviceAppliedRevision": 1},
            ],
        })
        self.assertEqual(response.status_code, 200, response.text)
        snapshot = desktop.get("/api/v2/sync").json()
        self.assertEqual({item["entityType"] for item in snapshot["entities"]}, {"course_catalog", "day_override"})
        device_snapshot = phone.get("/api/v2/sync").json()
        revisions = {(item["entityType"], item["entityId"]): item["deviceAppliedRevision"]
                     for item in device_snapshot["deviceAppliedRevisions"]}
        self.assertEqual(revisions[("course_catalog", "north")], 1)
        self.assertEqual(revisions[("day_override", "ov-1")], 1)
        self.assertEqual(self.registry.authenticate(phone.headers["Authorization"].split()[1])["device_id"], device_id)

    def test_policy_is_readable_by_phone_but_mobile_writes_are_rejected(self):
        phone, _ = self.paired_client()
        _, desktop_id = self.desktop_client()
        publish_policy_version(self.store, desktop_id, entity_id="policy-stable", campus_id=None, payload={
            "channel": "empirical-v1", "status": "stable", "fixedMetrics": {},
            "holdoutMetrics": {}, "thresholds": {}, "checks": [],
            "integrityHashVerified": True, "integrityHash": "b" * 64,
        })
        snapshot = phone.get("/api/v2/sync").json()
        self.assertTrue(any(entity["entityType"] == "policy_version" for entity in snapshot["entities"]))
        policy = self.envelope("phone-policy", "policy_version", "policy-phone", None, {
            "channel": "empirical-v1", "status": "candidate",
        })
        rejected = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [policy]})
        self.assertEqual(rejected.json()["receipts"][0]["status"], "rejected")
        self.assertEqual(rejected.json()["receipts"][0]["code"], "read_only")

    def test_l3_authorization_is_independent_and_auditor_scope_is_rejected(self):
        phone, device_id = self.paired_client()
        def memory(change_id, entity_id, scope):
            return self.envelope(change_id, "l3_memory", entity_id, None, {
                "id": entity_id, "scope": scope, "topicKey": "route-preference", "text": "偏好走主路",
            })
        denied = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [memory("l3-denied", "l3-denied", "PLANNER")]})
        self.assertEqual(denied.json()["receipts"][0]["code"], "authorization_required")
        enabled = phone.post("/api/v2/sync", json={"schemaVersion": 2, "authorization": {
            "expectedRevision": 1, "allowL2Samples": False, "allowL3Memory": True,
        }})
        self.assertEqual(enabled.status_code, 200)
        auditor = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [memory("l3-auditor", "l3-auditor", "AUDITOR")]})
        self.assertEqual(auditor.json()["receipts"][0]["status"], "rejected")
        accepted = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [memory("l3-planner", "l3-planner", "PLANNER")]})
        self.assertEqual(accepted.json()["receipts"][0]["status"], "applied")
        over_budget = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [
            self.envelope("l3-too-long", "l3_memory", "l3-too-long", None, {
                "id": "l3-too-long", "scope": "ESTIMATOR", "topicKey": "large-summary", "text": "x" * 346,
            }),
        ]})
        self.assertEqual(over_budget.json()["receipts"][0]["code"], "l3_budget_exceeded")
        auth = self.store._db.execute("SELECT allow_l2_samples,allow_l3_memory FROM v2_device_authorizations WHERE device_id=?", (device_id,)).fetchone()
        self.assertEqual(tuple(auth), (0, 1))

    def test_filtered_delta_cursor_advances_past_hidden_l2_changes(self):
        phone, _ = self.paired_client()
        phone.post("/api/v2/sync", json={"schemaVersion": 2, "authorization": {
            "expectedRevision": 1, "allowL2Samples": True, "allowL3Memory": False,
        }})
        sample = {"id": "filter-sample", "kind": "travel", "campusId": "north", "mobilityId": "walk",
                  "expectedMin": 10, "actualMin": 11, "isIncident": False, "isOutlier": False,
                  "recordedAt": "2026-12-10T08:00:00Z"}
        phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [
            self.envelope("filter-change", "episodic_sample", "filter-sample", "north", sample),
        ]})
        phone.post("/api/v2/sync", json={"schemaVersion": 2, "authorization": {
            "expectedRevision": 2, "allowL2Samples": False, "allowL3Memory": False,
        }})
        delta = phone.get("/api/v2/sync?cursor=0&limit=20").json()
        self.assertEqual(delta["changes"], [])
        self.assertEqual(delta["nextCursor"], 1)

    def test_change_id_reuse_returns_v2_409(self):
        phone, _ = self.paired_client()
        payload = {"campusId": "north", "termId": "fall", "courses": [{"courseId": "math"}]}
        first = self.envelope("reused-change", "course_catalog", "north", "north", payload)
        self.assertEqual(phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [first]}).status_code, 200)
        changed = {**first, "payload": {**payload, "termId": "spring", "courses": [{}]}}
        response = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [changed]})
        self.assertEqual(response.status_code, 409)
        self.assertEqual(response.json()["error"]["code"], "change_id_reused")

    def test_proposal_event_and_block_are_atomic_within_a_push(self):
        phone, _ = self.paired_client()
        event = {"id": "atomic-event", "title": "固定预约", "category": "fixed", "durationMin": 30,
                 "priority": "HIGH", "nodeId": "depot", "campusId": "north", "placeName": "驿站",
                 "deadlineText": None, "deadlineIso": None, "credential": {"kind": "plain", "code": None},
                 "completed": False, "sourceRef": "booking", "proposalId": "proposal-atomic",
                 "runId": "run-atomic", "proposalStatus": "accepted",
                 "createdAt": "2026-12-10T08:00:00Z", "updatedAt": "2026-12-10T08:00:00Z"}
        block = {"id": "atomic-block", "eventId": "atomic-event", "date": "2026-12-10",
                 "startMin": 600, "endMin": 630, "partIndex": 1, "partTotal": 1,
                 "status": "placed", "campusId": "north", "source": "manual",
                 "proposalId": "proposal-atomic", "runId": "run-atomic",
                 "updatedAt": "2026-12-10T08:00:00Z"}
        valid = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [
            self.envelope("atomic-event-change", "unified_event", "atomic-event", "north", event),
            self.envelope("atomic-block-change", "scheduled_block", "atomic-block", "north", block),
        ]})
        self.assertEqual([receipt["status"] for receipt in valid.json()["receipts"]], ["applied", "applied"])

        failed_event = {**event, "id": "failed-event", "proposalId": "proposal-failed", "runId": "run-failed"}
        failed_block = {**block, "id": "failed-block", "eventId": "failed-event",
                        "proposalId": "proposal-failed", "runId": "run-failed", "status": "invalid"}
        rejected = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [
            self.envelope("failed-event-change", "unified_event", "failed-event", "north", failed_event),
            self.envelope("failed-block-change", "scheduled_block", "failed-block", "north", failed_block),
        ]})
        self.assertEqual([receipt["status"] for receipt in rejected.json()["receipts"]], ["rejected", "rejected"])
        self.assertIsNone(self.store._db.execute(
            "SELECT 1 FROM v2_entities WHERE entity_type='unified_event' AND entity_id='failed-event'"
        ).fetchone())


if __name__ == "__main__":
    unittest.main()
