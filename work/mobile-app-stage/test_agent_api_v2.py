from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from course_term import course_term_info
from llm_gateway import LLMGateway
from memory import Store
from run_engine import RunEngine
from sync_api import create_sync_app
from sync_protocol import PairingRegistry
from sync_v2_protocol import write_run_entity


class AgentApiV2Tests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        campus_path = root / "campus.json"
        campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
        self.store = Store(root / "state.sqlite", campus_path)
        self.addCleanup(self.store.close)
        campus = {"id": "north", "name": "North", "nodes": [
            {"id": "a", "kind": "teaching", "x": 0, "y": 0, "w": 8, "d": 8, "h": 8,
             "name": "A", "code": "A", "open": "08:00", "peakQueue": "low", "aliases": []},
        ], "edges": [], "defaultStartNodeId": "a", "defaultGoalNodeId": "a",
            "periodSchedule": {"id": "day", "name": "Day", "periods": [{"startTime": "08:00", "endTime": "09:00"}]}}
        with self.store._write():
            write_run_entity(self.store, "desktop", "campus_v2", "north", "north", campus, expected_revision=0)
            write_run_entity(self.store, "desktop", "course_catalog", "north", "north",
                             {"campusId": "north", "termId": "term", "courses": []}, expected_revision=0)
        self.registry = PairingRegistry(root / "devices.sqlite")
        self.addCleanup(self.registry.close)
        self.engine = RunEngine(self.store, start_worker=False)
        self.addCleanup(self.engine.stop)
        self.gateway = LLMGateway(root / "llm_config.local.json", environ={})
        self.app = create_sync_app(self.store, self.registry, run_engine=self.engine,
                                   llm_gateway=self.gateway)
        self.client = TestClient(self.app)

    def desktop(self):
        session = self.registry.create_web_session()
        return TestClient(self.app, cookies={"workbench_session": session["session_token"]}, headers={
            "x-csrf-token": session["csrf_token"], "origin": "http://testserver",
        })

    def phone(self):
        requested = self.client.post("/pair/request", json={
            "code": self.registry.current_code(), "device_name": "Agent API phone",
        })
        self.registry.approve(requested.json()["request_id"])
        status = self.client.get(f"/pair/status/{requested.json()['request_id']}").json()
        return TestClient(self.app, headers={"Authorization": f"Bearer {status['token']}"})

    def test_llm_status_masks_key_and_config_mutations_are_desktop_only(self):
        self.assertEqual(self.client.get("/api/v2/llm/status").status_code, 401)
        phone = self.phone()
        self.assertEqual(phone.get("/api/v2/llm/status").status_code, 200)
        denied = phone.post("/api/v2/llm/config", json={
            "base_url": "https://relay.example.invalid/v1", "model": "safe-model", "api_key": "phone-key",
        })
        self.assertEqual(denied.status_code, 403)

        desktop = self.desktop()
        saved = desktop.post("/api/v2/llm/config", json={
            "base_url": "https://relay.example.invalid/v1", "model": "safe-model",
            "api_key": "private-key-4321", "timeout_sec": 8,
        })
        self.assertEqual(saved.status_code, 200, saved.text)
        self.assertNotIn("private-key-4321", saved.text)
        status = desktop.get("/api/v2/llm/status").json()
        self.assertEqual(status["key_masked"], "••••4321")
        self.assertNotIn("private-key-4321", status.values())
        with patch.object(self.gateway, "test", return_value={
            "ok": True, "latency_ms": 3.2, "model": "safe-model", "error": "",
        }):
            tested = desktop.post("/api/v2/llm/test", json={})
        self.assertTrue(tested.json()["ok"])

    def test_habit_rules_crud_and_idempotent_roll_endpoint(self):
        desktop = self.desktop()
        created = desktop.post("/api/v2/habit-rules", json={
            "campusId": "north", "title": "跑步", "durationMin": 45,
            "frequency": "weekly", "weekdays": [1, 3, 5],
            "timePreference": "evening", "fixedTime": False,
            "endDate": "2027-01-20", "notes": "下午满课则安排在21:00后，验证码 AB1234",
        })
        self.assertEqual(created.status_code, 200, created.text)
        self.assertEqual(created.json()["item"]["endDate"], "2027-01-20")
        self.assertNotIn("AB1234", created.text)
        self.assertIn("[已脱敏凭证]", created.json()["item"]["notes"])
        rule_id = created.json()["item"]["id"]
        listed = desktop.get("/api/v2/habit-rules?campusId=north").json()["items"]
        self.assertEqual(len(listed), 1)
        rolled = desktop.post("/api/v2/habit-rules/roll", json={
            "campusId": "north", "date": "2026-12-14", "endDate": "2026-12-20",
        })
        self.assertEqual(rolled.status_code, 200, rolled.text)
        self.assertEqual(rolled.json()["count"], 3)
        repeated = desktop.post("/api/v2/habit-rules/roll", json={
            "campusId": "north", "date": "2026-12-14", "days": 7,
        })
        self.assertEqual(repeated.json()["count"], 0)
        done = desktop.patch(f"/api/v2/habit-rules/{rule_id}/instances/2026-12-14", json={"status": "done"})
        skipped = desktop.patch(f"/api/v2/habit-rules/{rule_id}/instances/2026-12-16", json={"status": "skipped"})
        self.assertEqual(done.json()["item"]["status"], "done")
        self.assertEqual(skipped.json()["item"]["status"], "skipped")
        planned = desktop.patch(f"/api/v2/habit-rules/{rule_id}/instances/2026-12-14", json={"status": "planned"})
        self.assertEqual(planned.json()["item"]["status"], "planned")
        unscheduled = desktop.patch(f"/api/v2/habit-rules/{rule_id}/instances/2026-12-15", json={"status": "skipped"})
        self.assertEqual(unscheduled.status_code, 409)
        self.assertEqual(unscheduled.json()["error"]["code"], "habit_not_scheduled")
        instances = desktop.get(f"/api/v2/habit-rules/{rule_id}/instances?from=2026-12-14&to=2026-12-20")
        self.assertEqual(len(instances.json()["items"]), 3)
        self.assertEqual({item["status"] for item in instances.json()["items"]}, {"planned", "skipped"})
        self.assertEqual(desktop.get("/api/v2/habit-rules?campusId=north").json()["items"][0]["weekdays"], [1, 3, 5])
        changed = desktop.patch(f"/api/v2/habit-rules/{rule_id}", json={"durationMin": 60})
        self.assertEqual(changed.status_code, 200, changed.text)
        self.assertEqual(changed.json()["item"]["durationMin"], 60)
        self.assertEqual(changed.json()["item"]["endDate"], "2027-01-20")
        self.assertIn("21:00后", changed.json()["item"]["notes"])
        removed = desktop.delete(f"/api/v2/habit-rules/{rule_id}")
        self.assertEqual(removed.status_code, 200, removed.text)
        self.assertEqual(desktop.get("/api/v2/habit-rules?campusId=north").json()["items"], [])

    def test_horizon_matrix_course_term_metadata_and_full_term_dispatch(self):
        desktop = self.desktop()
        with self.store._write():
            row = self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='course_catalog' AND entity_id='north'"
            ).fetchone()
            write_run_entity(self.store, "desktop", "course_catalog", "north", "north", {
                "campusId": "north", "termId": "term", "courses": [
                    {"courseId": "short", "title": "短课表记录", "weekdays": [1], "valid_from": "2026-12-14",
                     "valid_to": "2027-01-10", "time": 480, "end_time": 540},
                    {"courseId": "open", "title": "占位记录", "weekdays": [2], "valid_from": "2026-12-14",
                     "valid_to": "9999-12-31", "time": 600, "end_time": 660},
                    {"courseId": "latest", "title": "学期末课程", "weekdays": [3], "valid_from": "2026-12-14",
                     "valid_to": "2027-02-01", "time": 720, "end_time": 780},
                ],
            }, expected_revision=row["revision"])

        matrix = desktop.get(
            "/api/v2/horizon/matrix?campus_id=north&start_date=2026-12-14&days=31")
        self.assertEqual(matrix.status_code, 200, matrix.text)
        self.assertEqual(len(matrix.json()["items"]), 31)
        self.assertEqual(matrix.json()["courseTermEndDate"], "2027-02-01")
        self.assertEqual(matrix.json()["courseTermSource"], "course_max_valid_to")
        self.assertEqual(matrix.json()["suggestedTermDays"], 50)
        self.assertEqual(desktop.get(
            "/api/v2/horizon/matrix?campus_id=north&start_date=2026-12-14&days=32"
        ).status_code, 422)

        created = desktop.post("/api/v2/habit-rules", json={
            "campusId": "north", "title": "学期复习", "durationMin": 20,
            "frequency": "daily", "weekdays": [1, 2, 3, 4, 5, 6, 7],
            "timePreference": "any", "fixedTime": False,
        })
        self.assertEqual(created.status_code, 200, created.text)
        rolled = desktop.post("/api/v2/habit-rules/roll", json={
            "campusId": "north", "date": "2026-12-14", "coverCourseTerm": True,
        })
        self.assertEqual(rolled.status_code, 200, rolled.text)
        self.assertEqual(rolled.json()["count"], 50)
        self.assertEqual(desktop.delete(
            f"/api/v2/habit-rules/{created.json()['item']['id']}"
        ).status_code, 200)

        dispatched = desktop.post("/api/v2/agent/dispatch", json={
            "text": "每天背单词 15 分钟", "date": "2026-12-14", "campus_id": "north",
            "horizon_days": 7, "cover_course_term": True,
            "idempotency_key": "cover-course-term-dispatch",
        })
        self.assertEqual(dispatched.status_code, 202, dispatched.text)
        self.assertEqual(dispatched.json()["result"]["horizon_days"], 50)
        self.assertEqual(len(dispatched.json()["result"]["habit_instances"]), 50)

    def test_course_term_defaults_to_140_days_for_only_open_or_past_dates(self):
        info = course_term_info([
            {"valid_to": "9999-12-31"},
            {"valid_to": "2026-12-10"},
            {"valid_to": "not-a-date"},
        ], "2026-12-14")
        self.assertEqual(info["courseTermEndDate"], "2027-05-02")
        self.assertEqual(info["courseTermSource"], "default_term_140d")
        self.assertEqual(info["suggestedTermDays"], 140)

    def test_paired_phone_dispatches_through_shared_gateway_and_confirms(self):
        phone = self.phone()
        dispatched = phone.post("/api/v2/agent/dispatch", json={
            "text": "复习微积分 30 分钟", "date": "2026-12-14", "pressure": "balanced",
            "horizon_days": 7, "campus_id": "north", "mode": "auto",
            "idempotency_key": "paired-agent-run",
        })
        self.assertEqual(dispatched.status_code, 202, dispatched.text)
        body = dispatched.json()
        self.assertEqual(body["run"]["kind"], "agent_dispatch")
        self.assertEqual(body["run"]["status"], "awaiting_confirm")
        self.assertTrue(body["result"]["fallback_reason"])
        self.assertTrue(body["result"]["audit"]["passed"])
        self.assertTrue(body["result"]["auditComparison"]["before"]["passed"])
        summary = phone.get("/api/v2/benchmarks/summary").json()
        self.assertEqual(summary["runCount"], 1)
        self.assertEqual(summary["llmHitRate"], 0)
        self.assertEqual(summary["firstAuditPassRate"], 1)
        self.assertEqual(summary["zeroHardConflictRate"], 1)
        json_evidence = phone.get(f"/api/v2/runs/{body['run']['id']}/evidence?format=json").json()
        self.assertIn("local_fallback", json_evidence["agentEngineTypes"])
        self.assertTrue(json_evidence["agentStages"])
        self.assertTrue(json_evidence["auditComparison"]["afterPassed"])
        markdown_evidence = phone.get(f"/api/v2/runs/{body['run']['id']}/evidence?format=markdown")
        self.assertIn("Agent stages", markdown_evidence.text)
        confirmed = phone.post(f"/api/v2/runs/{body['run']['id']}/confirm", json={})
        self.assertEqual(confirmed.status_code, 200, confirmed.text)
        self.assertEqual(len(confirmed.json()["affected_dates"]), 1)
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND deleted=0"
        ).fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
