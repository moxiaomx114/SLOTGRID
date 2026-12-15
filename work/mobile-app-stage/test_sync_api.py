import asyncio
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from threading import Event
import time

from fastapi.testclient import TestClient

from memory import Store
from sync_api import create_sync_app
from sync_protocol import MAX_PUSH_BYTES, PairingRegistry


class SyncApiTests(unittest.TestCase):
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
        self.client = TestClient(create_sync_app(
            self.store, self.registry,
            intent_handler=lambda text, catalog: {
                "required": ["lunch"], "optional": [], "metadata": {"mode": "rules"},
            },
        ))

    def paired_client(self, name="Phone"):
        code = self.registry.current_code()
        response = self.client.post("/pair/request", json={
            "code": code, "device_name": name,
        })
        self.assertEqual(response.status_code, 202, response.text)
        request_id = response.json()["request_id"]
        self.assertEqual(self.registry.pending_requests()[0]["device_name"], name)
        approved = self.registry.approve(request_id)
        status = self.client.get(f"/pair/status/{request_id}")
        self.assertEqual(status.status_code, 200, status.text)
        self.assertEqual(status.json()["status"], "approved")
        self.assertEqual(status.json()["device_id"], approved["device_id"])
        return TestClient(self.client.app, headers={
            "Authorization": f"Bearer {status.json()['token']}",
        }), approved["device_id"]

    def test_plan_operation_delete_cancels_idempotently_and_checks_revision(self):
        started = Event()
        def blocked_runner(store, trip_id, *, cancel_token):
            started.set()
            while not cancel_token.cancelled:
                time.sleep(0.01)
            return {"status": "cancelled", "reason": cancel_token.reason}
        trip_id = self.store.start("2026-12-02", "教学楼A", 705, [], [])
        app = create_sync_app(self.store, self.registry, trip_runner=blocked_runner)
        self.client = TestClient(app)
        phone, _ = self.paired_client("Planner")
        response = phone.post(f"/trips/{trip_id}/plans", json={"expected_revision": 0})
        self.assertEqual(response.status_code, 202, response.text)
        operation_id = response.json()["operation_id"]
        self.assertTrue(started.wait(1))
        stopped = phone.delete(f"/operations/{operation_id}")
        self.assertEqual(stopped.status_code, 200, stopped.text)
        self.assertEqual(stopped.json()["status"], "cancelled")
        repeated = phone.delete(f"/operations/{operation_id}")
        self.assertEqual(repeated.status_code, 200)
        self.assertEqual(repeated.json()["status"], "cancelled")
        stale = phone.post(f"/trips/{trip_id}/plans", json={"expected_revision": 1})
        self.assertEqual(stale.status_code, 409)

    def test_health_is_public_and_pair_code_requires_desktop_approval(self):
        health = self.client.get("/health")
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json()["status"], "ok")
        self.assertEqual(self.client.get("/sync/snapshot").status_code, 401)

        code = self.registry.current_code()
        request = self.client.post("/pair/request", json={
            "code": code, "device_name": "Pixel 9",
        })
        self.assertEqual(request.status_code, 202)
        request_id = request.json()["request_id"]
        waiting = self.client.get(f"/pair/status/{request_id}").json()
        self.assertEqual(waiting, {"status": "waiting"})
        reused = self.client.post("/pair/request", json={
            "code": code, "device_name": "Second phone",
        })
        self.assertEqual(reused.status_code, 400)

        self.registry.approve(request_id)
        approved = self.client.get(f"/pair/status/{request_id}").json()
        self.assertEqual(approved["status"], "approved")
        self.assertTrue(approved["token"])
        self.assertTrue(approved["device_id"])

        revoke_code = self.registry.current_code()
        second = self.client.post("/pair/request", json={
            "code": revoke_code, "device_name": "Temporary phone",
        }).json()
        second_device = self.registry.approve(second["request_id"])
        self.registry.revoke(second_device["device_id"])
        self.assertEqual(
            self.client.get(f"/pair/status/{second['request_id']}").json(),
            {"status": "rejected"},
        )

    def test_push_is_idempotent_and_pull_uses_server_cursor(self):
        phone, device_id = self.paired_client()
        start_cursor = phone.get("/sync/snapshot").json()["cursor"]
        change = {
            "change_id": "phone-change-1", "device_id": device_id,
            "entity_type": "study_task", "entity_id": "study_phone",
            "base_revision": 0, "revision": 1, "deleted": False,
            "snapshot": {"id": "study_phone", "label": "复习", "place": "教学楼A",
                         "service": 10},
        }
        first = phone.post("/sync/push", json={"changes": [change]})
        repeated = phone.post("/sync/push", json={"changes": [change]})
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json(), repeated.json())
        self.assertEqual(first.json()["results"][0]["status"], "applied")

        pull = phone.get("/sync/pull", params={"cursor": start_cursor, "limit": 100})
        self.assertEqual(pull.status_code, 200, pull.text)
        self.assertEqual(pull.json()["changes"][0]["change_id"], "phone-change-1")
        self.assertEqual(pull.json()["next_cursor"], pull.json()["changes"][0]["seq"])
        snapshot = phone.get("/sync/snapshot").json()
        self.assertGreaterEqual(snapshot["cursor"], pull.json()["next_cursor"])

    def test_canonical_pending_entity_is_accepted_and_materialized(self):
        phone, device_id = self.paired_client()
        change = {
            "change_id": "phone-pending-1", "device_id": device_id,
            "entity_type": "pending", "entity_id": "print",
            "base_revision": 0, "deleted": False,
            "snapshot": {"id": "print", "label": "打印材料", "since": "2026-12-04"},
        }
        response = phone.post("/sync/push", json={"changes": [change]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["results"][0]["status"], "applied")
        self.assertEqual(self.store.pending(), [{
            "id": "print", "label": "打印材料", "since": "2026-12-04",
        }])

    def test_stale_push_returns_conflict_and_preserves_both_snapshots(self):
        phone, device_id = self.paired_client()
        base = {
            "device_id": device_id, "entity_type": "study_task",
            "entity_id": "study_shared", "base_revision": 0,
            "deleted": False,
        }
        current = {
            **base, "change_id": "first", "revision": 1,
            "snapshot": {"id": "study_shared", "label": "desktop", "place": "教学楼A",
                         "service": 10},
        }
        first = phone.post("/sync/push", json={"changes": [current]})
        self.assertEqual(first.status_code, 200, first.text)
        self.assertEqual(first.json()["results"][0]["status"], "applied")
        self.assertIsNotNone(self.store._db.execute(
            "SELECT 1 FROM study_tasks WHERE id='study_shared'",
        ).fetchone())
        stale = {
            **base, "change_id": "stale", "revision": 1,
            "snapshot": {"id": "study_shared", "label": "phone", "place": "教学楼A",
                         "service": 15},
        }
        response = phone.post("/sync/push", json={"changes": [stale]})
        self.assertEqual(response.status_code, 200, response.text)
        result = response.json()["results"][0]
        self.assertEqual(result["status"], "conflict")
        self.assertEqual(result["current_snapshot"]["label"], "desktop")
        self.assertEqual(result["remote_snapshot"]["label"], "phone")
        conflict = phone.get(f"/sync/conflicts/{result['conflict_id']}")
        self.assertEqual(conflict.status_code, 200, conflict.text)
        resolved = phone.post(
            f"/sync/conflicts/{result['conflict_id']}/resolve",
            json={"choice": "keep_incoming"},
        )
        self.assertEqual(resolved.status_code, 200, resolved.text)
        self.assertEqual(resolved.json()["snapshot"]["label"], "phone")
        self.assertEqual(resolved.json()["revision"], 2)

    def test_device_identity_cannot_be_spoofed_and_revocation_rejects_token(self):
        phone, device_id = self.paired_client()
        change = {
            "change_id": "spoof", "device_id": "someone-else",
            "entity_type": "study_task", "entity_id": "study_spoof",
            "base_revision": 0, "revision": 1, "snapshot": {}, "deleted": False,
        }
        rejected = phone.post("/sync/push", json={"changes": [change]})
        self.assertEqual(rejected.status_code, 403)
        self.registry.revoke(device_id)
        denied = phone.get("/sync/snapshot")
        self.assertEqual(denied.status_code, 401)

    def test_device_token_hash_survives_restart_without_listing_the_token(self):
        phone, device_id = self.paired_client("Personal phone")
        token = phone.headers["Authorization"].removeprefix("Bearer ")
        devices = self.registry.list_devices()
        self.assertEqual(devices[0]["device_id"], device_id)
        self.assertNotIn("token", devices[0])

        self.registry.close()
        reopened = PairingRegistry(self.root / "devices.sqlite")
        self.addCleanup(reopened.close)
        self.registry = reopened
        self.assertEqual(reopened.authenticate(token), {"device_id": device_id})

    def test_changes_are_bounded_and_intent_proxy_keeps_input_ephemeral(self):
        phone, _ = self.paired_client()
        too_many = phone.post("/sync/push", json={"changes": [{}] * 101})
        self.assertEqual(too_many.status_code, 422)
        intent = phone.post("/intent/interpret", json={"text": "先吃饭"})
        self.assertEqual(intent.status_code, 200, intent.text)
        self.assertEqual(intent.json()["required"], ["lunch"])

    def test_chunked_push_body_limit_runs_before_json_parsing(self):
        async def invoke_chunked_request(chunks):
            sent = []
            position = 0

            async def receive():
                nonlocal position
                chunk = chunks[position]
                position += 1
                return {
                    "type": "http.request",
                    "body": chunk,
                    "more_body": position < len(chunks),
                }

            async def send(message):
                sent.append(message)

            scope = {
                "type": "http",
                "asgi": {"version": "3.0", "spec_version": "2.3"},
                "http_version": "1.1",
                "method": "POST",
                "scheme": "http",
                "path": "/sync/push",
                "raw_path": b"/sync/push",
                "query_string": b"",
                "root_path": "",
                "headers": [
                    (b"host", b"testserver"),
                    (b"content-type", b"application/json"),
                    (b"transfer-encoding", b"chunked"),
                ],
                "client": ("127.0.0.1", 12345),
                "server": ("testserver", 80),
            }
            await self.client.app(scope, receive, send)
            return sent

        chunks = [b'{"changes":[]}', b" " * MAX_PUSH_BYTES]
        sent = asyncio.run(invoke_chunked_request(chunks))

        response_start = next(message for message in sent if message["type"] == "http.response.start")
        self.assertEqual(response_start["status"], 413)
        declared_oversize = self.client.post(
            "/sync/push", content="{}",
            headers={"content-length": str(MAX_PUSH_BYTES + 1)},
        )
        self.assertEqual(declared_oversize.status_code, 413)

    def test_server_owned_conflict_entities_cannot_be_pushed_by_a_device(self):
        phone, device_id = self.paired_client()
        response = phone.post("/sync/push", json={"changes": [{
            "change_id": "fake-conflict", "device_id": device_id,
            "entity_type": "sync_conflict", "entity_id": "fake",
            "base_revision": 0, "snapshot": {}, "deleted": False,
        }]})

        self.assertEqual(response.status_code, 422)


if __name__ == "__main__":
    unittest.main()
