import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import tkinter as tk
import unittest
from datetime import date, timedelta
from unittest.mock import patch

from fastapi.testclient import TestClient

import group_collab
import study_planner
from desktop import Desktop
from campus_data import apply_schedule_entries, campus_revision
from errand_inbox import export_blocks_ics
from memory import Store
from routes import plan
from sync_api import create_sync_app
from sync_protocol import PairingRegistry


ROOT = Path(__file__).parent
MONDAY = "2026-12-07"
A, B, FOOD, LIBRARY, PARCEL = "教学楼A", "教学楼B", "食堂", "图书馆", "驿站"


def course(place, start, end, weekdays=(1,), **kwargs):
    return {"place": place, "time": start, "end_time": end, "weekdays": list(weekdays),
            "valid_from": "2026-09-07", "valid_to": "2027-01-15", **kwargs}


class Route3Batch2Tests(unittest.TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "campus.json"
        self.campus = {
            "name": "测试校园", "source": "本地测试", "default_buffer": 10,
            "tasks": [], "overrides": [],
            "edges": [[A, FOOD, 5], [FOOD, LIBRARY, 2], [LIBRARY, B, 5],
                      [FOOD, PARCEL, 4], [PARCEL, B, 8]],
            "schedule": [course(A, 480, 600), course(B, 710, 1290)],
        }
        self.path.write_text(json.dumps(self.campus, ensure_ascii=False), encoding="utf-8")
        self.db = self.path.with_suffix(".sqlite")
        self.store = Store(self.db, self.path)
        self.addCleanup(self.store.close)

    def test_records_persist_with_existing_database_and_validate(self):
        peer = self.store.upsert_peer_schedule("  小王  ", [course(A, 500, 570)])
        updated = self.store.upsert_peer_schedule("小吴", [], peer_id=peer["peer_id"])
        self.assertEqual(updated["name"], "小吴")
        task = self.store.add_long_task("复习", LIBRARY, 80, MONDAY)
        second = Store(self.db, self.path)
        self.addCleanup(second.close)
        self.assertEqual(second.list_peer_schedules(), [updated])
        self.assertEqual(second.list_long_tasks(), [task])
        self.assertEqual(len(second.catalog()["schedule"]), 2)
        self.assertTrue(second.complete_long_task(task["id"]))
        self.assertFalse(second.complete_long_task(task["id"]))
        self.assertEqual(second.list_long_tasks(), [])
        self.assertEqual(second.list_long_tasks("done")[0]["id"], task["id"])
        self.assertTrue(second.delete_long_task(task["id"]))
        self.assertTrue(second.delete_peer_schedule(peer["peer_id"]))
        self.assertFalse(second.delete_peer_schedule(peer["peer_id"]))
        for values in (
            {"total_minutes": 19}, {"total_minutes": 601}, {"total_minutes": True},
            {"place": "未知楼"}, {"due_date": "2026-02-29"}, {"due_date": "20261207"},
            {"chunk_min": 14}, {"chunk_min": 70}, {"chunk_max": 181},
        ):
            with self.subTest(values=values), self.assertRaises(ValueError):
                second.add_long_task(**({"title": "练习", "place": B, "total_minutes": 30,
                                         "due_date": MONDAY} | values))
        with self.assertRaises(ValueError):
            second.upsert_peer_schedule("小王", [course("未知楼", 500, 570)])

    def add_group(self):
        first = self.store.upsert_peer_schedule("小王", [course(B, 500, 605), course(A, 695, 1290)])
        second = self.store.upsert_peer_schedule("小陈", [course(A, 480, 590), course(A, 705, 1290)])
        return [first["peer_id"], second["peer_id"]]

    def test_group_actual_intersection_minimax_and_purpose(self):
        peers = self.add_group()
        for purpose, place in (("any", A), ("meal", FOOD), ("study", A)):
            with self.subTest(purpose=purpose):
                result = group_collab.find_group_windows(
                    self.store, peers, reference_date="2026-12-09", purpose=purpose)
                self.assertEqual((result["week_start"], result["week_end"]), (MONDAY, "2026-12-13"))
                window = next(row for row in result["windows"] if row["date"] == MONDAY)
                self.assertEqual((window["start"], window["end"]), (605, 695))
                self.assertEqual(window["meeting_place"], place)
                self.assertEqual(len(window["members"]), 3)
                self.assertEqual(window["max_member_walk"], 12 if purpose != "meal" else 12)
                self.assertEqual(window["total_member_walk"], 24 if purpose != "meal" else 34)
                self.assertEqual(window["group_net_minutes"], 46 if purpose != "meal" else 56)
                self.assertEqual(window["meeting_start"], 627 if purpose != "meal" else 622)
                self.assertEqual(window["meeting_end"], 673 if purpose != "meal" else 678)
        with self.assertRaises(ValueError):
            group_collab.find_group_windows(self.store, ["missing"], reference_date=MONDAY)

    def test_group_mobility_and_unreachable_meeting_places(self):
        peers = self.add_group()
        available = []
        for mode in ("walk", "bike", "snow"):
            self.store.set_mobility_settings(mode)
            windows = group_collab.find_group_windows(
                self.store, peers, reference_date=MONDAY, purpose="meal")["windows"]
            available.append(next(row for row in windows if row["date"] == MONDAY)["group_net_minutes"])
        self.assertGreater(available[1], available[0])
        self.assertLess(available[2], available[0])
        self.store.set_mobility_settings("walk", [[A, FOOD]])
        windows = group_collab.find_group_windows(
            self.store, peers, reference_date=MONDAY)["windows"]
        self.assertFalse(any(row["date"] == MONDAY for row in windows))

    def test_helpers_use_real_detour_and_net_slack_order(self):
        ids = self.add_group()
        rows = group_collab.find_errand_helpers(
            self.store, ids, task_place=PARCEL, weekday=1, reference_date=MONDAY)
        self.assertEqual([(row["name"], row["detour_minutes"], row["net_minutes_after"])
                          for row in rows], [("小王", 5, 63), ("小陈", 18, 87)])
        self.assertIn("绕行增加5分钟", rows[0]["reason"])
        self.assertEqual(group_collab.find_errand_helpers(
            self.store, ids, task_place=PARCEL, weekday=2, reference_date=MONDAY), [])
        self.store.set_mobility_settings("snow", [[FOOD, PARCEL], [PARCEL, B]])
        self.assertEqual(group_collab.find_errand_helpers(
            self.store, ids, task_place=PARCEL, reference_date=MONDAY), [])

    def test_edf_priority_split_buffers_and_calendar(self):
        later = self.store.add_long_task("晚截止", B, 30, "2026-12-08", priority=9)
        lower = self.store.add_long_task("低优先", LIBRARY, 30, MONDAY, priority=1)
        higher = self.store.add_long_task("论文", LIBRARY, 70, MONDAY, chunk_max=40, priority=4)
        result = study_planner.plan_long_task_chunks(self.store, reference_date=MONDAY)
        chunks = result["chunks"]
        self.assertEqual([row["task_id"] for row in chunks], [higher["id"], higher["id"], later["id"]])
        self.assertEqual([row["minutes"] for row in chunks], [40, 30, 30])
        self.assertEqual(chunks[0]["start"], 612)
        self.assertGreaterEqual(chunks[1]["start"] - chunks[0]["end"], 5)
        self.assertLessEqual(chunks[1]["end"] + 5 + 5 + 10, 710)
        self.assertEqual([(row["chunk_index"], row["chunk_total"]) for row in chunks],
                         [(1, 2), (2, 2), (1, 1)])
        self.assertEqual([(row["task_id"], row["unscheduled_minutes"]) for row in result["unscheduled"]],
                         [(lower["id"], 30)])
        self.assertEqual(chunks[0]["prefill_trip"]["goal"], LIBRARY)
        calendar = export_blocks_ics(chunks)
        self.assertEqual(calendar.count("BEGIN:VEVENT"), 3)
        self.assertEqual(calendar.count("TRIGGER:-PT5M"), 3)
        self.assertIn("DTSTART:20261207T101200", calendar)
        self.assertIn("LOCATION:图书馆", calendar)

    def test_study_plan_changes_with_mobility_and_closures(self):
        task = self.store.add_long_task("读文献", LIBRARY, 70, MONDAY, chunk_max=40)
        self.store.set_mobility_settings("bike")
        bike = study_planner.plan_long_task_chunks(self.store, reference_date=MONDAY)
        self.assertEqual(bike["chunks"][0]["start"], 609)
        self.assertFalse(bike["unscheduled"])
        self.store.set_mobility_settings("snow")
        snow = study_planner.plan_long_task_chunks(self.store, reference_date=MONDAY)
        self.assertEqual(snow["chunks"][0]["start"], 615)
        self.assertGreater(snow["unscheduled"][0]["unscheduled_minutes"], 0)
        self.store.set_mobility_settings("walk", [[FOOD, LIBRARY], [LIBRARY, B]])
        closed = study_planner.plan_long_task_chunks(self.store, reference_date=MONDAY)
        self.assertFalse(closed["chunks"])
        self.assertEqual(closed["unscheduled"][0]["task_id"], task["id"])
        self.assertEqual(closed["unscheduled"][0]["unscheduled_minutes"], 70)

    def test_study_plan_rolls_through_future_deadline_weeks(self):
        apply_schedule_entries(self.store, [
            course(A, 480, 600, weekdays=tuple(range(1, 8))),
            course(B, 710, 1290, weekdays=tuple(range(1, 8))),
        ], expected_revision=campus_revision(self.store))
        task = self.store.add_long_task("期末项目", LIBRARY, 500, "2026-12-15",
                                        chunk_max=60, priority=3)
        result = study_planner.plan_long_task_chunks(self.store, reference_date=MONDAY)
        dates = {chunk["date"] for chunk in result["chunks"]}
        self.assertIn("2026-12-15", dates)
        self.assertEqual(result["week_end"], "2026-12-20")
        self.assertEqual(sum(chunk["minutes"] for chunk in result["chunks"]), 500)
        self.assertFalse(result["unscheduled"])
        self.assertEqual({chunk["task_id"] for chunk in result["chunks"]}, {task["id"]})

    def test_web_auth_csrf_validation_and_closed_loop(self):
        registry = PairingRegistry(self.path.with_name("devices.sqlite"))
        self.addCleanup(registry.close)

        def runner(store, trip_id, **_):
            snapshot = store.snapshot(trip_id)
            result = plan(snapshot)
            store.log(trip_id, "行程管家", "交付", {"revision": snapshot["revision"], "result": result})
            return result

        client = TestClient(create_sync_app(self.store, registry, trip_runner=runner),
                            base_url="https://testserver")
        self.addCleanup(client.close)
        base = "/web/api"
        writes = [("POST", "/peers", {"name": "小王", "courses": [course(B, 490, 595)]}),
                  ("DELETE", "/peers/missing", None),
                  ("POST", "/group/analyze", {"reference_date": MONDAY}),
                  ("POST", "/long-tasks", {"title": "复习", "place": LIBRARY,
                                          "total_minutes": 60, "due_date": MONDAY}),
                  ("DELETE", "/long-tasks/missing", None)]
        for method, path, body in writes:
            self.assertEqual(client.request(method, base + path, json=body).status_code, 401)
        self.assertEqual(client.get(base + "/long-tasks/plan").status_code, 401)
        ticket = client.post("/web/session/bootstrap", json={"ticket": registry.issue_bootstrap_ticket()})
        csrf = {"X-CSRF-Token": ticket.json()["csrf_token"]}
        for method, path, body in writes:
            self.assertEqual(client.request(method, base + path, json=body).status_code, 403)
            self.assertEqual(client.request(method, base + path, json=body, headers={
                **csrf, "Origin": "https://example.net"}).status_code, 403)
        for path, body in (("/peers", {"name": "小王", "courses": [{}]}),
                           ("/peers", {"name": "小王", "raw_text": "周一 1-2节 课 未知楼"}),
                           ("/peers", {"name": "小王", "courses": [], "raw_text": "课表"}),
                           ("/group/analyze", {"task_place": "不存在"}),
                           ("/group/analyze", {"reference_date": "2026-02-30"}),
                           ("/group/analyze", {"peer_ids": ["unknown"]}),
                           ("/long-tasks", {**writes[3][2], "chunk_min": 80}),
                           ("/long-tasks", {**writes[3][2], "total_minutes": "60"})):
            with self.subTest(path=path, body=body):
                self.assertEqual(client.post(base + path, headers=csrf, json=body).status_code, 422)
        self.assertEqual(client.get(base + "/long-tasks/plan?reference_date=bad").status_code, 422)
        peers = []
        for payload in (writes[0][2], {"name": "小陈", "raw_text": "周一 1-2节 数学 教学楼A",
                                       "template_id": "jlu_standard"}):
            response = client.post(base + "/peers", headers=csrf, json=payload)
            self.assertEqual(response.status_code, 201, response.text)
            peers.append(response.json()["peer"])
        self.assertEqual(peers[1]["courses"][0]["place"], A)
        response = client.post(base + "/group/analyze", headers=csrf, json={
            "peer_ids": [peers[0]["peer_id"]], "purpose": "meal",
            "task_place": PARCEL, "reference_date": MONDAY})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertTrue(response.json()["group_windows"]["windows"])
        self.assertIn("errand_helpers", response.json())
        response = client.post(base + "/long-tasks", headers=csrf, json=writes[3][2])
        self.assertEqual(response.status_code, 201, response.text)
        task = response.json()["long_task"]
        state = client.get(base + "/state")
        self.assertEqual({row["peer_id"] for row in state.json()["peers"]},
                         {row["peer_id"] for row in peers})
        self.assertEqual(state.json()["long_tasks"], [task])
        self.assertIn("chunks", state.json()["long_task_plan"])
        chunks = client.get(base + f"/long-tasks/plan?date={MONDAY}").json()["chunks"]
        self.assertTrue(chunks)
        export = client.post(base + "/calendar/export.ics", headers=csrf, json={"blocks": chunks})
        self.assertEqual(export.status_code, 200, export.text)
        self.assertTrue(export.headers["content-type"].startswith("text/calendar"))
        self.assertIn("SUMMARY:复习", export.text)
        prefill = chunks[0]["prefill_trip"]
        trip = client.post(base + "/trips", headers=csrf, json={
            key: prefill[key] for key in ("date", "start", "now", "goal", "class_time", "buffer")
        } | {"required": [], "optional": []})
        self.assertEqual(trip.status_code, 201, trip.text)
        self.assertEqual(trip.json()["active_trip"]["result"]["status"], "ok")
        for path in ("/peers/" + peers[0]["peer_id"], "/long-tasks/" + task["id"]):
            self.assertEqual(client.delete(base + path, headers=csrf).status_code, 200)
            self.assertEqual(client.delete(base + path, headers=csrf).status_code, 404)

    def test_desktop_mobility_notice_summary_and_trip_calendar(self):
        tomorrow = (date.today() + timedelta(days=1)).isoformat()
        self.store.add_long_task("论文图表", LIBRARY, 60, tomorrow)
        trip_id = self.store.start(MONDAY, A, 600, [], [], goal=B, class_time=710)
        root = tk.Tk()
        root.withdraw()
        self.addCleanup(root.destroy)
        desktop = Desktop(root, self.store)
        desktop.schedule_mobility_choice.set("骑行跨区")
        desktop.change_schedule_mobility()
        self.assertEqual(self.store.get_mobility_settings()["mode"], "bike")
        self.assertEqual(self.store.snapshot(trip_id)["edges"][0][2], 2)
        self.assertIn("待办通知 0", desktop.schedule_batch2_summary.get())
        self.assertIn("论文图表", desktop.schedule_batch2_summary.get())
        notice_dialog = desktop.open_schedule_notice_dialog()
        self.assertTrue(notice_dialog.winfo_exists())
        desktop.schedule_notice_text.insert("1.0", "菜鸟取件码 A-12-308 到驿站取件")
        desktop.parse_schedule_notice()
        self.assertFalse(self.store.list_inbox_notices())
        desktop.apply_schedule_notice()
        self.assertEqual(self.store.list_inbox_notices()[0]["code"], "A-12-308")
        self.assertIn("待办通知 1", desktop.schedule_batch2_summary.get())
        trip = self.store.snapshot(trip_id)
        result = plan(trip)
        self.store.log(trip["trip_id"], "行程管家", "交付",
                       {"revision": trip["revision"], "result": result})
        calendar_path = self.path.with_suffix(".ics")
        with patch("tkinter.filedialog.asksaveasfilename", return_value=str(calendar_path)):
            desktop.export_schedule_trip_calendar()
        self.assertIn(b"BEGIN:VCALENDAR\r\n", calendar_path.read_bytes())

    def test_web_assets_and_packaging(self):
        html, css, js = ((ROOT / "web_workbench" / name).read_text(encoding="utf-8")
                         for name in ("index.html", "styles.css", "app.js"))
        for label in ("长时作业自动拆块", "室友时空协同与顺路代取", "导出学习日历 .ics",
                      "计算时空交集与代取"):
            self.assertIn(label, html)
        self.assertIn("此分块排程", js)
        self.assertIsNone(re.search(r"[\U0001F300-\U0001FAFF\u2600-\u27BF\uFE0F]", html + css + js))
        self.assertIsNone(re.search(r"(?i)(cdn\.|unpkg|jsdelivr|linear-gradient)", html + css + js))
        self.assertIsNone(re.search(r'(?i)\b(?:src|href)=["\']https?://', html))
        lint = subprocess.run(["node", "--check", str(ROOT / "web_workbench" / "app.js")],
                              capture_output=True, text=True)
        self.assertEqual(lint.returncode, 0, lint.stderr)
        spec = (ROOT / "下课顺路办-局域网同步.spec").read_text(encoding="utf-8")
        for name in ("errand_inbox", "mobility", "group_collab", "study_planner"):
            self.assertIn(f'"{name}"', spec)


if __name__ == "__main__":
    unittest.main()
