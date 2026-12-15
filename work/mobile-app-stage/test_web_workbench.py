import json
import hashlib
from datetime import datetime, timedelta, timezone
from pathlib import Path
import re
import shutil
from tempfile import TemporaryDirectory
from threading import Event
import unittest
from unittest.mock import Mock, patch

from fastapi.testclient import TestClient

from desktop import Desktop
from memory import Store
from sync_api import create_sync_app
from sync_protocol import PairingRegistry
from workflow import run_trip


ROOT = Path(__file__).parent
DRAFT = {"date": "2026-12-03", "start": "教学楼A", "now": 700,
         "goal": "教学楼B", "class_time": 820, "buffer": 10,
         "required": ["lunch", "print"], "optional": ["parcel"]}


class WebWorkbenchTests(unittest.TestCase):
    def setUp(self):
        directory = TemporaryDirectory(dir=ROOT)
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "campus.json"
        shutil.copyfile(ROOT / "campus.json", self.path)
        self.database = self.path.with_name("personal.sqlite")
        self.store = Store(self.database, self.path)
        self.addCleanup(self.store.close)
        self.registry = PairingRegistry(self.path.with_name("devices.sqlite"))
        self.addCleanup(self.registry.close)
        self.entered = Event()

        def runner(store, trip_id, *, cancel_token, mode="rules", fault=None):
            if mode == "llm-role":
                self.entered.set()
                cancel_token.add_callback(self.entered.clear)
                self.cancelled.wait(3)
                return {"status": "cancelled", "reason": cancel_token.reason}
            return run_trip(store, trip_id, cancel_token=cancel_token, mode=mode, fault=fault)

        self.cancelled = Event()
        self.app = create_sync_app(self.store, self.registry, lambda text, catalog: {
            "required": ["lunch"], "optional": ["print"]}, trip_runner=runner)
        self.client = TestClient(self.app, base_url="https://testserver")

    def bootstrap(self):
        response = self.client.post("/web/session/bootstrap", json={
            "ticket": self.registry.issue_bootstrap_ticket()})
        self.assertEqual(response.status_code, 200)
        return {"X-CSRF-Token": response.json()["csrf_token"]}

    def test_trip_events_return_cursor_pages_with_existing_event_shape(self):
        self.bootstrap()
        trip_id = self.store.start(
            DRAFT["date"], DRAFT["start"], DRAFT["now"], DRAFT["required"], DRAFT["optional"],
            goal=DRAFT["goal"], class_time=DRAFT["class_time"], buffer=DRAFT["buffer"],
        )
        self.store.log(trip_id, "测试角色", "阶段二", {"step": 2})
        self.store.log(trip_id, "测试角色", "阶段三", {"step": 3})
        expected_events = self.store.history(trip_id)

        first_page = self.client.get(f"/web/api/trips/{trip_id}/events", params={"limit": 2})
        self.assertEqual(first_page.status_code, 200, first_page.text)
        first_payload = first_page.json()
        self.assertEqual(first_payload["events"], expected_events[:2])
        self.assertEqual(first_payload["next_cursor"], expected_events[1]["seq"])
        self.assertTrue(first_payload["has_more"])

        second_page = self.client.get(
            f"/web/api/trips/{trip_id}/events",
            params={"after_seq": first_payload["next_cursor"], "limit": 2},
        )
        self.assertEqual(second_page.status_code, 200, second_page.text)
        second_payload = second_page.json()
        self.assertEqual(second_payload["events"], expected_events[2:])
        self.assertEqual(second_payload["next_cursor"], expected_events[-1]["seq"])
        self.assertFalse(second_payload["has_more"])

    def test_trip_events_require_authentication_and_validate_cursor(self):
        path = "/web/api/trips/missing-trip/events"
        self.assertEqual(self.client.get(path).status_code, 401)
        self.bootstrap()

        self.assertEqual(self.client.get(path).status_code, 404)
        for params in ({"after_seq": -1}, {"limit": 0}, {"limit": 1001}):
            with self.subTest(params=params):
                self.assertEqual(self.client.get(path, params=params).status_code, 422)

    def test_root_redirects_to_console_and_legacy_workbench_is_available(self):
        response = self.client.get("/", follow_redirects=False)
        self.assertEqual(response.status_code, 307)
        self.assertEqual(response.headers["location"], "/console/")
        self.assertEqual(self.client.get("/legacy/").status_code, 200)

    def test_static_assets_have_no_emoji_or_credentials(self):
        for path, content in (("/legacy/", "时隙协议 · SLOTGRID 旧版工作台"), ("/legacy/assets/styles.css", "#161616"),
                              ("/legacy/assets/app.js", "/web/api/state")):
            response = self.client.get(path)
            self.assertEqual(response.status_code, 200)
            self.assertIn(content, response.text)
            self.assertEqual(response.headers["x-content-type-options"], "nosniff")
            self.assertIsNone(re.search(r"[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F]", response.text))
            self.assertIsNone(re.search(r"(?i)CAMPUS_\w*API_KEY|\bsk-[a-z0-9]{20,}", response.text))
        for binary_asset in ("/legacy/assets/Saira.ttf", "/legacy/assets/contour-a.svg", "/legacy/assets/contour-b.svg"):
            self.assertEqual(self.client.get(binary_asset).status_code, 200)
        self.assertEqual(self.client.get("/legacy/assets/campus.json").status_code, 404)

    def test_slotgrid_bundle_is_served_from_its_own_path(self):
        for path, content in (
            ("/slotgrid/", "时隙协议 SLOTGRID"),
            ("/slotgrid/js/native-bridge.js", "原生 JSBridge"),
            ("/slotgrid/styles/tokens.css", "--ef-bearing"),
        ):
            response = self.client.get(path)
            self.assertEqual(response.status_code, 200, path)
            self.assertIn(content, response.text)
            self.assertEqual(response.headers["x-content-type-options"], "nosniff")

    def test_slotgrid_csp_allows_dynamic_styles_and_blocks_inline_scripts(self):
        response = self.client.get("/slotgrid/")
        self.assertEqual(response.status_code, 200)
        policy = response.headers.get("content-security-policy", "")
        self.assertIn("script-src 'self'", policy)
        self.assertIn("style-src 'self' 'unsafe-inline'", policy)
        self.assertIn("frame-ancestors 'none'", policy)

    def test_desktop_bootstrap_opens_slotgrid_entry(self):
        desktop = Desktop.__new__(Desktop)
        desktop.sync_runtime = Mock(address="https://192.168.10.2:8765")
        desktop.sync_runtime.registry = None
        desktop.sync_runtime.start.side_effect = lambda: setattr(
            desktop.sync_runtime, "registry", Mock(
                issue_bootstrap_ticket=Mock(return_value="test-ticket")))
        with patch("desktop.webbrowser.open") as open_browser:
            desktop.open_web_workbench()
        desktop.sync_runtime.start.assert_called_once()
        open_browser.assert_called_once_with("https://192.168.10.2:8765/slotgrid/#bootstrap=test-ticket")

    def test_schedule_view_markup_and_assets_keep_local_station_design(self):
        html = self.client.get("/legacy/").text
        scripts = self.client.get("/legacy/assets/app.js").text
        styles = self.client.get("/legacy/assets/styles.css").text
        self.assertIn('data-view="schedule"', html)
        self.assertIn('id="view-schedule"', html)
        self.assertIn('id="trip-date"', html)
        self.assertIn("/web/api/schedule/parse", scripts)
        self.assertIn("/web/api/schedule/apply", scripts)
        self.assertIn("/web/api/schedule/analysis?use_llm=1", scripts)
        self.assertIn('.schedule-window[data-tier="tight"]', styles)
        for content in (html, scripts, styles):
            self.assertIsNone(re.search(r"[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F]", content))
            self.assertIsNone(re.search(r"(?i)CAMPUS_\w*API_KEY|\bsk-[a-z0-9]{20,}", content))
        self.assertIsNone(re.search(r"(?i)(cdn|unpkg|jsdelivr)\.", html + scripts + styles))

    def test_bootstrap_is_local_single_use_and_cookie_writes_require_csrf(self):
        self.assertEqual(self.client.get("/web/api/state").status_code, 401)
        ticket = self.registry.issue_bootstrap_ticket()
        remote = TestClient(self.app, base_url="https://192.168.10.2:8765",
                            client=("192.168.10.5", 1234))
        self.assertEqual(remote.post("/web/session/bootstrap", json={"ticket": ticket},
                                     headers={"Host": "192.168.10.5"}).status_code, 403)
        response = self.client.post("/web/session/bootstrap", json={"ticket": ticket})
        self.assertEqual(response.status_code, 200)
        cookie = response.headers["set-cookie"]
        for attribute in ("HttpOnly", "SameSite=Strict", "Secure"):
            self.assertIn(attribute.lower(), cookie.lower())
        self.assertEqual(self.client.post("/web/session/bootstrap", json={"ticket": ticket}).status_code, 401)
        csrf = response.json()["csrf_token"]
        for headers in ({}, {"X-CSRF-Token": "fake"},
                        {"X-CSRF-Token": csrf, "Origin": "https://evil.example"},
                        {"X-CSRF-Token": csrf, "Origin": "http://testserver"}):
            self.assertEqual(self.client.post("/web/api/intent", json={"text": "吃饭"},
                                              headers=headers).status_code, 403)
        self.assertEqual(self.client.post("/web/api/intent", json={"text": "吃饭"},
                                          headers={"X-CSRF-Token": csrf, "Origin": "https://testserver"}).status_code, 200)
        self.assertEqual(self.client.post("/web/api/logout", headers={"X-CSRF-Token": csrf}).status_code, 200)

    def test_bootstrap_ticket_default_lifetime_is_180_seconds_and_single_use(self):
        issued_at = datetime(2026, 12, 12, tzinfo=timezone.utc)
        with patch("sync_protocol.utc_now", return_value=issued_at):
            ticket = self.registry.issue_bootstrap_ticket()
            ticket_hash = hashlib.sha256(ticket.encode("ascii")).hexdigest()
            self.assertEqual(
                self.registry._bootstrap_tickets[ticket_hash], issued_at + timedelta(seconds=180),
            )
            self.assertIsNotNone(self.registry.redeem_bootstrap_ticket(ticket))
            self.assertIsNone(self.registry.redeem_bootstrap_ticket(ticket))
        with self.assertRaises(ValueError):
            self.registry.issue_bootstrap_ticket(181)
        self.assertEqual(self.client.get("/web/api/state").status_code, 401)

    def test_paired_phone_can_update_rework_poll_and_cancel(self):
        approval = self.client.post("/pair/request", json={"code": self.registry.current_code(),
                                                          "device_name": "手机浏览器"}).json()
        device = self.registry.approve(approval["request_id"])
        token = self.client.get("/pair/status/" + approval["request_id"]).json()["token"]
        bearer = {"Authorization": f"Bearer {token}"}
        self.assertEqual(self.client.get("/web/api/state", headers=bearer).status_code, 200)
        response = self.client.post("/web/session/device", headers=bearer, json={"token": token})
        self.assertEqual(response.status_code, 200)
        csrf = {"X-CSRF-Token": response.json()["csrf_token"]}
        response = self.client.post("/web/api/trips", json=DRAFT, headers=csrf)
        self.assertEqual(response.status_code, 201, response.text)
        trip_id = response.json()["active_trip"]["snapshot"]["trip_id"]
        base = f"/web/api/trips/{trip_id}"
        update = {"expected_revision": 0, "place": DRAFT["start"], "now": 702,
                  "done": [], "queues": {"lunch": 15}}
        response = self.client.post(base + "/progress", json=update, headers=csrf)
        self.assertEqual(response.status_code, 200)
        active = response.json()["active_trip"]
        self.assertEqual(active["snapshot"]["revision"], 1)
        self.assertIn(15, [row["minutes"] for row in active["timeline"] if row["kind"] == "queue"])
        self.assertEqual(self.client.post(base + "/progress", json=update, headers=csrf).status_code, 409)
        response = self.client.post(base + "/replan", headers=csrf, json={
            "expected_revision": 1, "fault": "omit_queue", "wait": True})
        self.assertEqual(response.status_code, 200)
        diff = self.client.get("/web/api/state").json()["rework_diff"]
        self.assertTrue(diff["issues"])
        self.assertIsNotNone(diff["final_candidate"])
        self.assertNotEqual(diff["first_candidate"], diff["final_candidate"])
        response = self.client.post(base + "/replan", headers=csrf, json={
            "expected_revision": 1, "mode": "llm-role"})
        self.assertEqual(response.status_code, 202)
        self.assertTrue(self.entered.wait(1))
        operation = "/web/api/operations/" + response.json()["operation_id"]
        self.assertEqual(self.client.get(operation).json()["status"], "running")
        self.assertEqual(self.client.post(base + "/cancel", headers=csrf).status_code, 200)
        self.assertFalse(self.entered.is_set())
        self.cancelled.set()
        self.assertEqual(self.client.post(base + "/cancel", headers=csrf).status_code, 200)
        self.assertEqual(self.client.post(base + "/close", json={"expected_revision": 1, "carry": ["parcel"]},
                                          headers=csrf).status_code, 200)
        self.registry.revoke(device["device_id"])
        self.assertEqual(self.client.get("/web/api/state").status_code, 401)

    def test_progress_can_skip_tasks_and_preserves_revision_and_carry_semantics(self):
        csrf = self.bootstrap()
        trip_id = self.store.start(
            DRAFT["date"], DRAFT["start"], DRAFT["now"], DRAFT["required"], DRAFT["optional"],
            goal=DRAFT["goal"], class_time=DRAFT["class_time"], buffer=DRAFT["buffer"],
        )
        path = f"/web/api/trips/{trip_id}/progress"
        payload = {
            "expected_revision": 0,
            "place": DRAFT["start"],
            "now": DRAFT["now"] + 1,
            "done": [],
            "queues": {},
            "skipped": ["print"],
        }

        invalid = {**payload, "skipped": ["not-a-task"]}
        rejected = self.client.post(path, headers=csrf, json=invalid)
        self.assertEqual(rejected.status_code, 422, rejected.text)
        self.assertEqual(self.store.snapshot(trip_id)["revision"], 0)

        response = self.client.post(path, headers=csrf, json=payload)
        self.assertEqual(response.status_code, 200, response.text)
        snapshot = self.store.snapshot(trip_id)
        self.assertEqual(snapshot["revision"], 1)
        self.assertEqual(snapshot["skipped"], ["print"])
        self.assertNotIn("print", {task["id"] for task in snapshot["tasks"]})
        progress = next(
            event for event in self.store.history(trip_id)
            if event["detail"].get("skipped") == ["print"]
        )
        self.assertEqual(progress["detail"]["skipped"], ["print"])
        self.assertEqual(self.client.post(path, headers=csrf, json=payload).status_code, 409)

        closed = self.client.post(
            f"/web/api/trips/{trip_id}/close",
            headers=csrf,
            json={"expected_revision": 1, "carry": ["print"]},
        )
        self.assertEqual(closed.status_code, 200, closed.text)
        self.assertIn("print", {task["id"] for task in self.store.pending()})

    def test_presets_import_and_backup_are_safe_across_restart(self):
        from campus_data import list_presets, parse_campus_payload

        self.assertEqual({row["id"] for row in list_presets()}, {"default_demo", "real_thu", "real_jlu_qianwei"})
        original = self.path.read_bytes()
        csrf = self.bootstrap()
        rev = self.client.get("/web/api/state").json()["campus_revision"]
        response = self.client.post("/web/api/campus/preset", json={"preset_id": "real_thu", "expected_revision": rev}, headers=csrf)
        self.assertEqual(response.status_code, 200, response.text)
        campus = response.json()["catalog"]
        rev = response.json()["campus_revision"]
        self.assertEqual(rev, 1)
        self.assertEqual(self.client.post("/web/api/campus/preset", json={"preset_id": "default_demo", "expected_revision": 0}, headers=csrf).status_code, 409)
        self.assertEqual(campus["schedule"][0]["place"], "第三教学楼")
        self.assertGreaterEqual(len(campus["edges"]), 8)
        self.assertEqual(self.path.with_suffix(".json.bak").read_bytes(), original)
        reopened = Store(self.database, self.path)
        self.addCleanup(reopened.close)
        self.assertEqual(reopened.catalog()["name"], campus["name"])
        reopened.close()
        active = self.path.read_bytes()
        self.assertEqual(self.client.post("/web/api/campus/import", headers=csrf, json={
            "fmt": "csv", "content": "from,to,minutes\nA,B,0\n", "expected_revision": rev}).status_code, 422)
        self.assertEqual(self.path.read_bytes(), active)
        self.assertEqual(self.path.with_suffix(".json.bak").read_bytes(), original)
        csv = "from,to,minutes,distance_m,note\n" + "\n".join(
            f"{left},{right},{minutes},156,平路" for left, right, minutes in campus["edges"])
        self.assertEqual(parse_campus_payload(csv, "csv", campus)["edge_metadata"][0]["distance_m"], 156)
        csv_resp = self.client.post("/web/api/campus/import", headers=csrf,
                                    json={"fmt": "csv", "content": csv, "expected_revision": rev})
        self.assertEqual(csv_resp.status_code, 200, csv_resp.text)
        rev = csv_resp.json()["campus_revision"]
        json_resp = self.client.post("/web/api/campus/import", headers=csrf, json={
            "fmt": "json", "content": json.dumps(json.loads(active)), "expected_revision": rev})
        self.assertEqual(json_resp.status_code, 200, json_resp.text)
        rev = json_resp.json()["campus_revision"]
        self.store.add_learning_task("查资料", "李文正馆", 8)
        before = self.path.read_bytes()
        response = self.client.post("/web/api/campus/preset", json={"preset_id": "default_demo", "expected_revision": rev}, headers=csrf)
        self.assertEqual(response.status_code, 422)
        self.assertIn("李文正馆", response.text)
        self.assertEqual(self.path.read_bytes(), before)

    def test_desktop_passes_bootstrap_ticket_in_fragment(self):
        desktop = Desktop.__new__(Desktop)
        desktop.sync_runtime = Mock(address="https://192.168.10.2:8765")
        desktop.sync_runtime.registry = None
        desktop.sync_runtime.start.side_effect = lambda: setattr(
            desktop.sync_runtime, "registry", Mock(
                issue_bootstrap_ticket=Mock(return_value="test-ticket")))
        with patch("desktop.webbrowser.open") as open_browser:
            desktop.open_web_workbench()
        desktop.sync_runtime.start.assert_called_once()
        open_browser.assert_called_once_with("https://192.168.10.2:8765/slotgrid/#bootstrap=test-ticket")


if __name__ == "__main__":
    unittest.main()
