from pathlib import Path
import re
import shutil
import subprocess
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from errand_inbox import export_blocks_ics, export_trip_ics, parse_notice_draft
from memory import Store
from mobility import compute_campus_topology, effective_edges
from routes import plan
from schedule_intelligence import analyze_free_windows, build_schedule_overview
from sync_api import create_sync_app
from sync_protocol import PairingRegistry


ROOT = Path(__file__).parent
DATE = "2026-12-07"


class Route3Batch1Tests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        path = Path(temp.name) / "campus.json"
        shutil.copyfile(ROOT / "campus.json", path)
        self.store = Store(path.with_name("personal.sqlite"), path)
        self.addCleanup(self.store.close)

    def test_notice_rules_parse_carriers_and_course_deadlines(self):
        catalog = self.store.catalog()
        for carrier, code in (("菜鸟", "3-2-1452"), ("丰巢", "A-12-308"),
                              ("顺丰", "654321"), ("中通", "12345678"), ("京东", "543210")):
            with self.subTest(carrier=carrier):
                result = parse_notice_draft(f"【{carrier}】请凭取件码 {code} 到驿站取件",
                                            catalog=catalog, use_llm=False)
                self.assertEqual((result["draft"]["code"], result["draft"]["place"]), (code, "驿站"))
                self.assertEqual(result["mode"], "rules")
        notice = parse_notice_draft("请在2026年12月10日 17:30前到教学楼A交实验报告",
                                   catalog=catalog, use_llm=False)["draft"]
        self.assertIn("实验报告", notice["title"])
        self.assertEqual((notice["place"], notice["due_date"], notice["due_time"]),
                         ("教学楼A", "2026-12-10", 1050))
        real = {"edges": [["南苑菜鸟驿站", "经信教学楼", 8]]}
        draft = parse_notice_draft("菜鸟南苑店：取件码 654321", catalog=real, use_llm=False)
        self.assertEqual(draft["draft"]["place"], "南苑菜鸟驿站")

    def test_llm_tuple_and_failure_are_handled(self):
        response = {"kind": "course", "title": "领教材", "place": "教学楼A",
                    "code": "", "due_date": DATE, "due_time": 900, "service": 5}
        catalog = self.store.catalog()
        with patch("errand_inbox._llm_configured", return_value=True), patch(
                "errand_inbox.request_chat_json", return_value=(response, {"prompt_tokens": 20})) as call:
            parsed = parse_notice_draft("到教学楼A领教材", catalog=catalog)
        self.assertEqual(parsed["mode"], "llm")
        self.assertEqual(parsed["metadata"]["prompt_tokens"], 20)
        self.assertIn("教学楼A", call.call_args.args[1]["known_places"])
        with patch("errand_inbox._llm_configured", return_value=True), patch(
                "errand_inbox.request_chat_json", side_effect=ValueError("offline")):
            parsed = parse_notice_draft("菜鸟取件码 654321 到驿站取件", catalog=catalog)
        self.assertEqual(parsed["mode"], "rules")
        self.assertTrue(parsed["warnings"])
        self.assertEqual(parsed["draft"]["code"], "654321")

    def test_notice_pool_and_trip_completion(self):
        notice = self.store.add_inbox_notice("parcel", "取快递", "驿站", code="3-2-1452")
        key = notice["id"]
        task = next(item for item in self.store.catalog()["tasks"] if item["id"] == key)
        self.assertEqual((task["kind"], task["code"], task["queue"]), ("notice", "3-2-1452", 5))
        trip = self.store.start(DATE, "教学楼A", 600, [key], [], goal="教学楼B", class_time=750)
        self.store.update(trip, "驿站", 640, [key], {})
        self.assertEqual(self.store.list_inbox_notices(), [])
        self.assertEqual(self.store.list_inbox_notices("done")[0]["id"], key)
        self.assertNotIn(key, {item["id"] for item in self.store.catalog()["tasks"]})
        self.assertFalse(self.store.complete_inbox_notice(key))
        self.assertTrue(self.store.delete_inbox_notice(key))

    def test_calendar_events_have_folded_lines_and_alarms(self):
        notice = self.store.add_inbox_notice("parcel", "取快递", "驿站", code="A-12-308")
        snapshot = self.store.prepare_trip(DATE, "教学楼A", 600, [notice["id"]], [],
                                           goal="教学楼B", class_time=750)
        result = plan(snapshot)
        result["advice"].append("从驿站最晚 11:15 离开；请准时。")
        value = export_trip_ics(snapshot, result)
        self.assertTrue(value.startswith("BEGIN:VCALENDAR\r\n"))
        self.assertTrue(value.endswith("END:VCALENDAR\r\n"))
        self.assertNotIn("\n", value.replace("\r\n", ""))
        self.assertTrue(all(len(line.encode("utf-8")) <= 75 for line in value.split("\r\n")))
        unfolded = value.replace("\r\n ", "")
        self.assertIn("A-12-308", unfolded)
        self.assertIn("DTSTART:20261207T111500", unfolded)
        self.assertIn("TRIGGER:-PT3M", value)
        self.assertGreaterEqual(value.count("BEGIN:VALARM"), 2)
        blocks = export_blocks_ics([{"date": DATE, "start": 540, "end": 575,
                                     "title": "复习,数学", "place": "教学楼A"}])
        self.assertIn("SUMMARY:复习\\,数学\r\n", blocks)
        self.assertIn("DTEND:20261207T093500\r\n", blocks)
        self.assertIn("TRIGGER:-PT5M", blocks)

    def test_mobility_changes_plan_and_gap_tiers(self):
        catalog = self.store.catalog()
        edges = catalog["edges"]
        self.assertEqual(effective_edges(edges), edges)
        self.assertEqual(effective_edges([["A", "B", 3], ["B", "C", 10]], mode="bike"),
                         [["A", "B", 3], ["B", "C", 4]])
        self.assertEqual(effective_edges([["A", "B", 10]], mode="snow"), [["A", "B", 14]])
        catalog["schedule"] = [
            {"weekdays": [1], "valid_from": DATE, "valid_to": DATE,
             "time": 480, "end_time": 540, "place": "教学楼A"},
            {"weekdays": [1], "valid_from": DATE, "valid_to": DATE,
             "time": 578, "end_time": 630, "place": "教学楼B"},
        ]
        def between(mobility):
            analysis = analyze_free_windows(catalog, reference_date=DATE, buffer=0, mobility=mobility)
            return next(row for row in analysis["windows"] if row["kind"] == "between_classes")
        self.assertEqual(between({"mode": "walk"})["tier"], "quick")
        self.assertEqual(between({"mode": "bike"})["tier"], "golden")
        self.assertEqual(between({"mode": "snow"})["tier"], "tight")
        self.store.set_mobility_settings("bike")
        snapshot = self.store.prepare_trip(DATE, "教学楼A", 600, [], [], goal="教学楼B", class_time=720)
        self.assertEqual(plan(snapshot)["arrival"], 611)
        self.store.set_mobility_settings("walk", [["教学楼A", "食堂"]])
        snapshot = self.store.prepare_trip(DATE, "教学楼A", 600, [], [], goal="教学楼B", class_time=720)
        self.assertEqual(plan(snapshot)["status"], "handoff")
        self.assertIsNone(between(self.store.get_mobility_settings())["commute_minutes"])
        self.assertIn("analysis", build_schedule_overview(self.store, reference_date=DATE))

    def test_topology_expands_route_and_marks_closure(self):
        catalog = self.store.catalog()
        snapshot = self.store.prepare_trip(DATE, "教学楼A", 600, ["parcel"], [],
                                           goal="教学楼B", class_time=750)
        result = plan(snapshot)
        topology = compute_campus_topology(catalog, active_trip={"snapshot": snapshot, "result": result})
        self.assertEqual(topology["route_path"], ["教学楼A", "食堂", "打印店", "驿站", "教学楼B"])
        self.assertTrue(all(edge["highlighted"] for edge in topology["edges"]))
        self.assertEqual(len({(node["x"], node["y"]) for node in topology["nodes"]}), 5)
        self.assertTrue(all(0 <= node["x"] <= 640 and 0 <= node["y"] <= 360 for node in topology["nodes"]))
        self.assertEqual(next(node for node in topology["nodes"] if node["id"] == "驿站")["stop_order"], 1)
        closed = compute_campus_topology(catalog, mobility={"mode": "bike", "blocked_edges": [["食堂", "教学楼A"]]})
        self.assertTrue(closed["edges"][0]["blocked"])
        self.assertIsNone(closed["edges"][0]["effective_minutes"])

    def test_web_auth_validation_mobility_and_inbox_calendar(self):
        registry = PairingRegistry(self.store.campus_path.with_name("devices.sqlite"))
        self.addCleanup(registry.close)

        def runner(store, trip_id, **_):
            result = plan(store.snapshot(trip_id))
            store.log(trip_id, "行程管家", "交付",
                      {"revision": store.snapshot(trip_id)["revision"], "result": result})
            return result

        client = TestClient(create_sync_app(self.store, registry, trip_runner=runner), base_url="https://testserver")
        base = "/web/api"
        mobility = base + "/mobility"
        inbox = base + "/inbox"
        export = base + "/calendar/export.ics"
        self.assertEqual(client.post(mobility, json={"mode": "walk"}).status_code, 401)
        response = client.post("/web/session/bootstrap", json={"ticket": registry.issue_bootstrap_ticket()})
        csrf = {"X-CSRF-Token": response.json()["csrf_token"]}
        self.assertEqual(client.post(inbox + "/parse", json={"text": "快递"}).status_code, 403)
        self.assertEqual(client.post(export, json={"blocks": []}).status_code, 403)
        self.assertEqual(client.post(mobility, headers=csrf, json={"mode": "car"}).status_code, 422)
        self.assertEqual(client.post(mobility, headers=csrf, json={
            "mode": "walk", "blocked_edges": [row[:2] for row in self.store.catalog()["edges"]]}).status_code, 422)
        parsed = client.post(inbox + "/parse", headers=csrf, json={
            "text": "菜鸟取件码 A-12-308 到驿站取件", "use_llm": False})
        self.assertEqual(parsed.status_code, 200, parsed.text)
        self.assertEqual(self.store.list_inbox_notices(), [])
        added = client.post(inbox + "/apply", headers=csrf, json=parsed.json()["draft"])
        self.assertIn(added.status_code, (200, 201), added.text)
        state = client.get(base + "/state").json()
        self.assertIn("topology", state)
        key = state["inbox_notices"][0]["id"]
        trip = client.post(base + "/trips", headers=csrf, json={
            "date": DATE, "start": "教学楼A", "now": 600, "goal": "教学楼B",
            "class_time": 750, "required": [key], "optional": []}).json()["active_trip"]
        current = client.post(mobility, headers=csrf, json={"mode": "bike"}).json()
        self.assertEqual(current["mobility"]["mode"], "bike")
        self.assertLess(current["active_trip"]["result"]["arrival"], trip["result"]["arrival"])
        attachment = client.get(base + "/trips/" + trip["snapshot"]["trip_id"] + "/export.ics")
        self.assertEqual(attachment.status_code, 200)
        self.assertIn("text/calendar", attachment.headers["content-type"])
        self.assertIn("attachment", attachment.headers["content-disposition"])
        self.assertIn("A-12-308", attachment.text.replace("\r\n ", ""))
        self.assertEqual(client.post(export, headers=csrf, json={"blocks": [{"date": "invalid"}]}).status_code, 422)
        self.assertEqual(client.post(export, headers=csrf, json={"blocks": [
            {"date": DATE, "start": 540, "end": 570, "title": "复习", "place": "教学楼A"}]}).status_code, 200)
        self.assertEqual(client.delete(inbox + "/" + key).status_code, 403)
        self.assertEqual(client.delete(inbox + "/" + key, headers=csrf).status_code, 200)
        self.assertEqual(client.delete(inbox + "/" + key, headers=csrf).status_code, 404)

    def test_web_assets_use_native_svg_and_keep_existing_constraints(self):
        html, css, js = ((ROOT / "web_workbench" / name).read_text(encoding="utf-8")
                         for name in ("index.html", "styles.css", "app.js"))
        self.assertIn("<svg", html)
        self.assertIn("createElementNS", js)
        self.assertIn("stroke-dasharray", css)
        self.assertIn("/web/api/inbox/apply", js)
        self.assertIsNone(re.search(r"[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F]", html + css + js))
        self.assertIsNone(re.search(r"(?i)(cdn\.|unpkg|jsdelivr|linear-gradient)", html + css + js))
        if shutil.which("node"):
            result = subprocess.run(["node", "--check", str(ROOT / "web_workbench" / "app.js")],
                                    capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
