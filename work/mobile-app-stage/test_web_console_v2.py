import ast
import json
import re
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
from sync_v2_protocol import write_run_entity


class WebConsoleV2Tests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = Path(self.tmp.name)
        self.campus_path = root / "campus.json"
        self.campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
        self.store = Store(root / "state.sqlite", self.campus_path)
        self.addCleanup(self.store.close)
        self.registry = PairingRegistry(root / "devices.sqlite")
        self.addCleanup(self.registry.close)
        self.engine = RunEngine(self.store)
        self.addCleanup(self.engine.stop)
        self.client = TestClient(create_sync_app(self.store, self.registry, run_engine=self.engine))

    def desktop(self):
        session = self.registry.create_web_session()
        return TestClient(self.client.app, cookies={"workbench_session": session["session_token"]}, headers={
            "x-csrf-token": session["csrf_token"], "origin": "http://testserver",
        })

    def phone(self):
        req = self.client.post("/pair/request", json={"code": self.registry.current_code(), "device_name": "Phone"})
        self.registry.approve(req.json()["request_id"])
        approved = self.client.get(f"/pair/status/{req.json()['request_id']}").json()
        return TestClient(self.client.app, headers={"Authorization": f"Bearer {approved['token']}"})

    @staticmethod
    def campus_entity(campus_id="north"):
        return {"id": campus_id, "name": "North Campus", "nodes": [
            {"id": "a", "kind": "teaching", "x": 0, "y": 0, "w": 10, "d": 10, "h": 10,
             "name": "A", "code": "A", "open": "08:00", "peakQueue": "low", "aliases": []},
            {"id": "b", "kind": "library", "x": 20, "y": 0, "w": 10, "d": 10, "h": 10,
             "name": "B", "code": "B", "open": "08:00", "peakQueue": "low", "aliases": []},
        ], "edges": [{"id": "ab", "from": "a", "to": "b", "walkMin": 5, "attr": "normal"}],
        "defaultStartNodeId": "a", "defaultGoalNodeId": "b",
        "periodSchedule": {"id": "day", "name": "Day", "periods": [{"startTime": "08:00", "endTime": "09:00"}]}}

    def seed_v2(self):
        with self.store._write():
            campus = self.campus_entity()
            write_run_entity(self.store, "desktop", "campus_v2", "north", "north", campus, expected_revision=0)
            write_run_entity(self.store, "desktop", "course_catalog", "north", "north", {"campusId": "north", "termId": "term", "courses": []}, expected_revision=0)

    def test_console_static_route_has_csp_and_no_inline_script(self):
        self.assertEqual(self.client.app.title, "时隙协议 SLOTGRID 双端同步服务")
        home = self.client.get("/", follow_redirects=False)
        self.assertEqual(home.status_code, 307)
        self.assertEqual(home.headers["location"], "/console/")
        response = self.client.get("/console/")
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers.get("content-security-policy"),
                         "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'")
        self.assertEqual(response.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(response.headers.get("referrer-policy"), "no-referrer")
        self.assertNotRegex(response.text, r"<script(?![^>]+src=)[^>]*>")
        self.assertEqual(self.client.get("/console", follow_redirects=False).status_code, 307)
        static_sources = [path.read_text(encoding="utf-8") for path in Path("web_console").rglob("*") if path.is_file()]
        combined = "\n".join(static_sources)
        for label in ("SLOTGRID v2.9.0", "L1 / AGENT COMMAND", "L2 / HORIZON MATRIX",
                      "L3 / CAMPUS TOPOLOGY", "L4 / BLACKBOX &amp; BENCHMARK", "L5 / SYNC WORKSHOP", "默认校区"):
            self.assertIn(label, combined)
        self.assertIn("USB 数据线直连（推荐 · 免 Wi-Fi）", combined)
        self.assertNotRegex(combined, r"https?://(?!www\.w3\.org)|www\.(?!w3\.org)")
        self.assertNotIn("\ufffd", combined)
        self.assertFalse(any("\U0001F300" <= character <= "\U0001FAFF" for character in combined))

    def test_bootstrap_alias_cleans_ticket_into_desktop_cookie(self):
        ticket = self.registry.issue_bootstrap_ticket()
        response = self.client.post("/web/api/bootstrap", json={"ticket": ticket})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["csrf_token"])
        self.assertIn("workbench_session", response.cookies)

    def test_existing_desktop_cookie_restores_csrf_state(self):
        session = self.registry.create_web_session()
        desktop = TestClient(self.client.app, cookies={"workbench_session": session["session_token"]})
        response = desktop.get("/web/api/state")
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["csrf_token"], session["csrf_token"])
        self.assertEqual(response.headers.get("cache-control"), "no-store")

    def test_console_js_and_api_keep_the_phase_one_v2_contract(self):
        console = Path("web_console/js/console.js").read_text(encoding="utf-8")
        api = Path("web_console/js/api.js").read_text(encoding="utf-8")
        sync_view = Path("web_console/js/views/sync_workshop.js").read_text(encoding="utf-8")
        horizon = Path("web_console/js/views/horizon.js").read_text(encoding="utf-8")
        self.assertIn('restoreSession()', console)
        self.assertIn('cleanTicketHash()', console)
        self.assertIn('showView(route.view, { preserveHash: Boolean(route.ticket) })', console)
        self.assertIn('history.replaceState(null, "", `${location.pathname}${location.search}#${view}`)', console)
        self.assertIn('credentials: "include"', api)
        self.assertIn('request("/web/api/state", { cache: "no-store" })', api)
        self.assertIn('body?.error?.message || body?.detail', api)
        self.assertIn('request("/api/v2/sync/ledger"', api)
        self.assertIn('"campus_v2", "course_catalog", "unified_event", "scheduled_block", "day_override", "rest_rules", "episodic_sample", "l3_memory"', sync_view)
        self.assertIn('receipt.clientMutationId ?? receipt.changeId', sync_view)
        self.assertIn('receipt.status !== "applied" && receipt.status !== "duplicate"', sync_view)
        self.assertIn('item.currentPayload', sync_view)
        self.assertIn('item.incomingPayload', sync_view)
        self.assertIn('incomingDeleted', sync_view)
        self.assertIn('"use_merged"', sync_view)
        self.assertIn('(await health()).capabilities?.sandbox', sync_view)
        self.assertIn('function localCalendarDate', horizon)
        self.assertIn('response?.proposalReceipts', horizon)

    def test_console_js_includes_realtime_wait_lww_northup_and_history_contract(self):
        api = Path("web_console/js/api.js").read_text(encoding="utf-8")
        console = Path("web_console/js/console.js").read_text(encoding="utf-8")
        topology = Path("web_console/js/views/campus_topology.js").read_text(encoding="utf-8")
        sync_view = Path("web_console/js/views/sync_workshop.js").read_text(encoding="utf-8")
        horizon = Path("web_console/js/views/horizon.js").read_text(encoding="utf-8")
        self.assertIn('export async function waitSync', api)
        self.assertIn('/api/v2/sync/wait?', api)
        self.assertIn('export async function historyV2', api)
        self.assertIn('/api/v2/history', api)
        self.assertIn('export async function rollbackHistoryV2', api)
        self.assertIn('conflictStrategy', api)
        self.assertIn('AbortController', console)
        self.assertIn('visibilitychange', console)
        self.assertIn('slotgrid:v2-sync', console)
        self.assertIn('(x - centerX) * unit, (y - centerY - z) * unit', topology)
        self.assertNotIn('((x - centerX) - (y - centerY)) * unit', topology)
        self.assertIn('isHydrating', topology)
        self.assertIn('800', topology)
        self.assertIn('data-topology-undo', topology)
        self.assertIn('data-topology-history-panel', topology)
        self.assertIn('removeEventListener("slotgrid:v2-sync"', topology)
        self.assertIn('最近 20 步跨端变更历史', sync_view)
        self.assertIn('回退到此前', sync_view)
        self.assertIn('removeEventListener("slotgrid:v2-sync"', sync_view)
        self.assertIn('removeEventListener("slotgrid:v2-sync"', horizon)

    def test_horizon_matrix_aggregates_courses_tasks_habits_and_batches(self):
        self.seed_v2()
        with self.store._write():
            write_run_entity(self.store, "desktop", "course_catalog", "north", "north", {
                "campusId": "north", "termId": "term", "courses": [{
                    "courseId": "math", "title": "微积分", "weekdays": [1],
                    "valid_from": "2026-12-01", "valid_to": "2026-12-31",
                    "time": 540, "end_time": 600, "place": "A",
                }],
            }, expected_revision=1)
            event = {"id": "task-1", "title": "实验报告", "category": "ddl", "durationMin": 60,
                     "priority": "MID", "nodeId": "a", "campusId": "north", "placeName": "A",
                     "deadlineText": "2026-12-07", "deadlineIso": None,
                     "credential": {"kind": "plain", "code": "", "note": ""}, "completed": False}
            write_run_entity(self.store, "desktop", "unified_event", "task-1", "north", event, expected_revision=0)
            block = {"id": "block-1", "eventId": "task-1", "date": "2026-12-07",
                     "startMin": 660, "endMin": 720, "partIndex": 1,
                     "source": "auto", "status": "placed", "campusId": "north"}
            write_run_entity(self.store, "desktop", "scheduled_block", "block-1", "north", block, expected_revision=0)
            rule = {"id": "habit-1", "campusId": "north", "title": "背单词", "durationMin": 20,
                    "weekdays": [1], "timePreference": "evening", "fixedTime": False, "status": "active"}
            write_run_entity(self.store, "desktop", "habit_rule", "habit-1", "north", rule, expected_revision=0)
            instance = {"id": "habit-instance-1", "ruleId": "habit-1", "campusId": "north",
                        "date": "2026-12-07", "status": "done"}
            write_run_entity(self.store, "desktop", "habit_instance", "habit-instance-1", "north", instance, expected_revision=0)
            self.store._db.execute(
                "INSERT INTO plan_batches(batch_id,run_id,owner_device_id,campus_id,affected_dates_json,status,created_at) "
                "VALUES('batch-1','run-1',?,'north','[\"2026-12-07\",\"2026-12-08\"]','applied','2026-12-07T09:00:00Z')",
                (self.store.device_id,),
            )
            self.store._db.execute(
                "INSERT INTO plan_batch_entities(batch_id,entity_type,entity_id,before_json,after_json) "
                "VALUES('batch-1','scheduled_block','block-1',NULL,'{}')"
            )
        desktop = self.desktop()
        response = desktop.get("/api/v2/horizon/matrix?campus_id=north&start_date=2026-12-07&days=14")
        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertEqual(body["endDate"], "2026-12-20")
        first_day = body["items"][0]
        self.assertEqual([item["title"] for item in first_day["blocks"]], ["微积分", "实验报告"])
        self.assertEqual(first_day["habitInstances"][0]["status"], "done")
        self.assertEqual(body["recentBatches"][0]["affectedDates"], ["2026-12-07", "2026-12-08"])
        self.assertEqual(body["recentBatches"][0]["blockCount"], 1)
        self.assertEqual(self.client.get("/api/v2/horizon/matrix?campus_id=north&start_date=2026-12-07").status_code, 401)
        invalid = desktop.get("/api/v2/horizon/matrix?campus_id=north&start_date=2026-02-30&days=7")
        self.assertEqual(invalid.status_code, 422)

    def test_benchmark_summary_requires_session_and_exports_deterministic_metrics(self):
        from benchmark_v2 import benchmark_summary, render_benchmark_summary

        desktop = self.desktop()
        self.assertEqual(self.client.get("/api/v2/benchmarks/summary").status_code, 401)
        summary_response = desktop.get("/api/v2/benchmarks/summary")
        self.assertEqual(summary_response.status_code, 200, summary_response.text)
        summary = summary_response.json()
        self.assertEqual(summary["runCount"], 0)
        self.assertEqual(summary["deterministicSample"]["name"], "builtin_route_audit")
        self.assertIn(summary["deterministicSample"]["status"], {"pass", "fail"})
        markdown = desktop.get("/api/v2/benchmarks/summary?format=markdown")
        self.assertEqual(markdown.status_code, 200)
        self.assertIn("多级智能体基准证据", markdown.text)
        self.assertIn("LLM 命中率", render_benchmark_summary(benchmark_summary(self.store, "desktop"), "markdown"))
        self.assertEqual(desktop.get("/api/v2/benchmarks/summary?format=html").status_code, 422)

    def test_topology_updates_use_v2_sync_revision_and_ledger(self):
        self.seed_v2()
        campus = self.campus_entity()
        campus["nodes"][0]["x"] = 42
        envelope = {"schemaVersion": 2, "changeId": "topology-edit", "entityType": "campus_v2",
                    "entityId": "north", "campusId": "north", "baseRevision": 1, "revision": 2,
                    "deleted": False, "updatedAt": "2026-12-13T00:00:00Z", "payload": campus}
        response = self.desktop().post("/api/v2/sync", json={"schemaVersion": 2, "changes": [envelope]})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.json()["receipts"][0]["status"], "applied")
        stored = self.store._db.execute(
            "SELECT revision,payload_json FROM v2_entities WHERE entity_type='campus_v2' AND entity_id='north'"
        ).fetchone()
        self.assertEqual(stored["revision"], 2)
        self.assertEqual(json.loads(stored["payload_json"])["nodes"][0]["x"], 42)
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_change_log WHERE entity_type='campus_v2' AND entity_id='north'"
        ).fetchone()[0], 2)

    def test_pairing_api_returns_offline_usb_and_lan_qr_payloads(self):
        app = create_sync_app(self.store, self.registry, runtime_info={
            "usb_base_url": "https://127.0.0.1:8765",
            "lan_base_url": "https://192.168.10.24:8765",
            "fingerprint_sha256": "ab" * 32,
            "allow_lan": True,
        })
        session = self.registry.create_web_session()
        desktop = TestClient(app, cookies={"workbench_session": session["session_token"]})
        response = desktop.get("/api/v2/pairing")
        self.assertEqual(response.status_code, 200)
        body = response.json()
        self.assertEqual(body["usbBaseUrl"], "https://127.0.0.1:8765")
        self.assertEqual(body["lanBaseUrl"], "https://192.168.10.24:8765")
        self.assertEqual(body["fingerprintSha256"], "ab" * 32)
        self.assertTrue(body["allowLan"])
        for mode, base_url in (("usb", body["usbBaseUrl"]), ("lan", body["lanBaseUrl"])):
            payload = json.loads(body[f"{mode}Payload"])
            self.assertEqual(payload, {
                "base_url": base_url,
                "code": body["pairingCode"],
                "fingerprint_sha256": "ab" * 32,
            })
            self.assertTrue(body[f"{mode}QrDataUrl"].startswith("data:image/png;base64,"))
            import base64
            import io
            from PIL import Image
            encoded = body[f"{mode}QrDataUrl"].split(",", 1)[1]
            image = Image.open(io.BytesIO(base64.b64decode(encoded)))
            self.assertEqual(image.format, "PNG")
            self.assertGreater(image.width, 1)

    def test_pairing_api_without_runtime_info_omits_qr_safely(self):
        state = self.desktop().get("/api/v2/pairing").json()
        self.assertEqual(state["usbBaseUrl"], "")
        self.assertEqual(state["usbPayload"], "")
        self.assertFalse(state["allowLan"])
        self.assertEqual(state["usbQrDataUrl"], "")

    def test_desktop_pairing_console_actions_require_session(self):
        desktop = self.desktop()
        phone = self.phone()
        self.assertEqual(phone.get("/api/v2/pairing").status_code, 403)
        pairing_state = desktop.get("/api/v2/pairing")
        self.assertEqual(pairing_state.status_code, 200, pairing_state.text)
        request = self.client.post("/pair/request", json={
            "code": pairing_state.json()["pairingCode"], "device_name": "Console test device",
        })
        self.assertEqual(request.status_code, 202)
        waiting_id = request.json()["request_id"]
        self.assertIn(waiting_id, {item["request_id"] for item in desktop.get("/api/v2/pairing").json()["requests"]})
        approved = desktop.post(f"/api/v2/pairing/{waiting_id}/approve", json={})
        self.assertEqual(approved.status_code, 200, approved.text)
        device_id = approved.json()["device"]["device_id"]
        active_delete = desktop.delete(f"/api/v2/pairing/devices/{device_id}/delete")
        self.assertEqual(active_delete.status_code, 409, active_delete.text)
        revoked = desktop.delete(f"/api/v2/pairing/devices/{device_id}")
        self.assertEqual(revoked.status_code, 200, revoked.text)
        deleted = desktop.delete(f"/api/v2/pairing/devices/{device_id}/delete")
        self.assertEqual(deleted.status_code, 200, deleted.text)
        devices = desktop.get("/api/v2/pairing").json()["devices"]
        self.assertNotIn(device_id, {device["device_id"] for device in devices})

    def test_building_style_generate_is_desktop_only_and_contract_clean(self):
        payload = {"description": "dome observatory with twin wings", "styleMode": "custom",
                   "visualStyle": {"strokeWidth": 2.4, "shadowDepth": 7, "windowDensity": 1.2, "tint": "#FFAA00"},
                   "baseFootprint": {"w": 16, "d": 12, "h": 10}}
        desktop = self.desktop()
        generated = desktop.post("/api/v2/buildings/style-generate", json=payload)
        self.assertEqual(generated.status_code, 200, generated.text)
        body = generated.json()
        self.assertEqual(body["source"], "deterministic")
        self.assertLessEqual(len(body["modelSpec"]["parts"]), 20)
        for part in body["modelSpec"]["parts"]:
            self.assertIn(part["type"], {"box", "gable", "roof", "dome", "wing", "plaza", "bridge"})
            self.assertGreaterEqual(part["x"], -22)
            self.assertLessEqual(part["x"], 22)
            self.assertLessEqual(part["z"] + part["h"], 52)
        boundary = desktop.post("/api/v2/buildings/style-generate", json={**payload,
            "description": "宿舍穹顶高塔实验楼工业风", "baseFootprint": {"w": 18, "d": 12, "h": 48}})
        self.assertEqual(boundary.status_code, 200, boundary.text)
        self.assertLessEqual(len(boundary.json()["modelSpec"]["parts"]), 20)
        with patch.dict("os.environ", {"CAMPUS_LLM_URL": "http://127.0.0.1:1234/v1/chat/completions", "CAMPUS_LLM_MODEL": "test-model"}), \
                patch("building_workshop.request_chat_json", return_value=({
                    "modelSpec": {"parts": [{"type": "box", "x": 0, "y": 0, "z": 0, "w": 8, "d": 6, "h": 8}]},
                    "visualStyle": {"strokeWidth": 1.5, "shadowDepth": 2, "windowDensity": 0.5, "tint": ""},
                }, {"model": "test-model"})):
            llm = desktop.post("/api/v2/buildings/style-generate", json=payload)
        self.assertEqual(llm.status_code, 200, llm.text)
        self.assertEqual(llm.json()["source"], "llm")
        campus = self.campus_entity()
        campus["visualStyle"] = body["visualStyle"]
        campus["buildingPresets"] = [{"id": "dome", "name": "Dome", "modelSpec": body["modelSpec"]}]
        campus["nodes"][0]["modelSpec"] = body["modelSpec"]
        campus["nodes"][0]["visualStyle"] = body["visualStyle"]
        envelope = {"schemaVersion": 2, "changeId": "workshop-roundtrip", "entityType": "campus_v2",
                    "entityId": "north", "campusId": "north", "baseRevision": 0, "revision": 1,
                    "deleted": False, "updatedAt": "2026-12-12T00:00:00Z", "payload": campus}
        phone = self.phone()
        pushed = phone.post("/api/v2/sync", json={"schemaVersion": 2, "changes": [envelope]})
        self.assertEqual(pushed.status_code, 200, pushed.text)
        received = next(item["payload"] for item in phone.get("/api/v2/sync").json()["entities"]
                        if item["entityType"] == "campus_v2")
        self.assertEqual(received["buildingPresets"], campus["buildingPresets"])
        self.assertEqual(received["visualStyle"], campus["visualStyle"])
        self.assertEqual(received["nodes"][0]["modelSpec"], campus["nodes"][0]["modelSpec"])
        phone = self.phone()
        self.assertEqual(phone.post("/api/v2/buildings/style-generate", json=payload).status_code, 403)

    def test_command_text_and_cycle_batch_confirm_writes_events_and_blocks(self):
        self.seed_v2()
        engine = self.engine
        run, _, _ = engine.create(owner_device_id="desktop", campus_id="north", kind="weekly_whatif",
                                  idempotency_key="console-command", input_data={
                                      "startDate": "2026-12-07",
                                      "commandText": "Wednesday submit calculus assignment 60 minutes, run three times this week 45 minutes",
                                      "cycleBatch": [{"eventId": "missing", "range": {"from": "2026-12-07", "to": "2026-12-13"}, "weekdays": [1, 3, 5], "timesPerWeek": 3, "timePref": "evening", "anchorSameTime": True}],
                                  })
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and engine.get(run["id"])["status"] not in {"awaiting_confirm", "awaiting_handoff", "failed"}:
            time.sleep(0.02)
        result = engine.get(run["id"])
        self.assertIn(result["status"], {"awaiting_confirm", "awaiting_handoff"})
        self.assertTrue(result["result"]["newEvents"])
        self.assertIn("round1", result["result"])
        chosen = [item["proposalId"] for item in result["result"]["round2"]]
        confirmed = engine.patch(run["id"], "desktop", {"expectedRevision": result["revision"], "action": "confirm", "proposalIds": chosen, "round": "round2"})
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and confirmed["status"] == "running":
            time.sleep(0.02)
            confirmed = engine.get(run["id"])
        self.assertEqual(confirmed["status"], "succeeded")
        self.assertGreater(self.store._db.execute("SELECT COUNT(*) FROM v2_entities WHERE entity_type='unified_event'").fetchone()[0], 0)

    def test_server_source_has_console_dir_and_no_tkinter(self):
        source = Path(__file__).with_name("slotgrid_server.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        imported = {alias.name.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.Import) for alias in node.names}
        imported.update(node.module.split(".")[0] for node in ast.walk(tree) if isinstance(node, ast.ImportFrom) and node.module)
        self.assertNotIn("tkinter", imported)
        self.assertIn("console-dir", source)

    def test_cycle_batch_respects_weekly_limit_timetable_and_manual_blocks(self):
        campus_id = "north"
        campus = self.campus_entity(campus_id)
        event = {"id": "run-cycle", "title": "Running", "category": "cycle", "durationMin": 45,
                 "priority": "MID", "nodeId": "a", "campusId": campus_id, "placeName": "A",
                 "deadlineText": "2026-12-13", "deadlineIso": None,
                 "credential": {"kind": "plain", "code": "", "note": ""}, "completed": False,
                 "createdAt": "2026-12-01T08:00:00Z", "updatedAt": "2026-12-01T08:00:00Z"}
        with self.store._write():
            write_run_entity(self.store, "desktop", "campus_v2", campus_id, campus_id, campus, expected_revision=0)
            write_run_entity(self.store, "desktop", "course_catalog", campus_id, campus_id, {
                "campusId": campus_id, "termId": "term", "courses": [{"courseId": "lab", "title": "Lab",
                    "weekdays": [1], "valid_from": "2026-12-07", "valid_to": "2026-12-07",
                    "time": 1080, "end_time": 1140}]}, expected_revision=0)
            write_run_entity(self.store, "desktop", "unified_event", event["id"], campus_id, event, expected_revision=0)
            manual = {"id": "manual-tue", "eventId": "manual-task", "date": "2026-12-08",
                      "gapId": "manual", "startMin": 1080, "endMin": 1140, "partIndex": 1,
                      "partTotal": 1, "status": "placed", "source": "manual", "campusId": campus_id,
                      "updatedAt": "2026-12-01T08:00:00Z"}
            write_run_entity(self.store, "desktop", "scheduled_block", manual["id"], campus_id, manual, expected_revision=0)
        run, _, _ = self.engine.create(owner_device_id="desktop", campus_id=campus_id, kind="weekly_whatif",
                                       idempotency_key="cycle-weekly-limit", input_data={
                                           "startDate": "2026-12-07", "cycleBatch": [{
                                               "eventId": event["id"], "range": {"from": "2026-12-07", "to": "2026-12-13"},
                                               "weekdays": [1, 2, 3, 4, 5], "timesPerWeek": 2,
                                               "timePref": "evening", "anchorSameTime": True,
                                           }]})
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            current = self.engine.get(run["id"])
            if current["status"] not in {"queued", "running"}:
                break
            time.sleep(0.02)
        self.assertIn(current["status"], {"awaiting_confirm", "awaiting_handoff"})
        proposals = current["result"]["cycleBatch"]
        self.assertEqual(len(proposals), 2)
        self.assertTrue(all(not (block["startMin"] < 780 and block["endMin"] > 720)
                            for block in [item["block"] for item in proposals]))
        self.assertTrue(all(not (item["block"]["date"] == "2026-12-07"
                                 and item["block"]["startMin"] < 1140
                                 and item["block"]["endMin"] > 1080) for item in proposals))
        selected = [item["proposalId"] for item in current["result"]["round2"]]
        current = self.engine.patch(run["id"], "desktop", {"expectedRevision": current["revision"],
            "action": "confirm", "proposalIds": selected, "round": "round2"})
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline and current["status"] == "running":
            time.sleep(0.02)
            current = self.engine.get(run["id"])
        self.assertEqual(current["status"], "succeeded")
        self.assertEqual(self.store._db.execute("SELECT COUNT(*) FROM v2_proposal_receipts WHERE run_id=?",
                                                (run["id"],)).fetchone()[0],
                         len(current["result"]["proposals"]))
        self.assertNotIn("pending", {item["status"] for item in current["result"]["proposals"]})
        self.assertEqual(self.store._db.execute("SELECT revision FROM v2_entities WHERE entity_id='manual-tue'").fetchone()[0], 1)


if __name__ == "__main__":
    unittest.main()
