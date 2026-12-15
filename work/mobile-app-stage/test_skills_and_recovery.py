import base64
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZipFile
from io import BytesIO

import mobility
import roles
from routes import audit, plan
from memory import Store
from sync_api import create_sync_app
from sync_protocol import PairingRegistry
from fastapi.testclient import TestClient
from workflow import preview_snapshot, run_trip


class SkillRegistryTests(unittest.TestCase):
    def test_registry_contains_ten_complete_skills(self):
        skills = roles.list_skills()
        self.assertEqual(len(skills), 10)
        self.assertEqual({skill["id"] for skill in skills}, {skill["id"] for skill in roles.SKILL_REGISTRY})
        required = {"id", "name", "tier", "role", "tools", "inputs", "outputs", "guardrail", "prompt"}
        self.assertTrue(all(required <= set(skill) for skill in skills))
        self.assertTrue(all(skill["prompt"].strip() and re.search(r"[\u4e00-\u9fff]", skill["prompt"])
                            for skill in skills))
        self.assertTrue(all(set(skill["tools"]) <= {"plan", "audit"} for skill in skills))
        self.assertTrue(all(skill["guardrail"].strip() for skill in skills))


class BikeRecoveryTests(unittest.TestCase):
    def test_bike_plan_recovers_walk_handoff_and_passes_audit(self):
        snapshot = {
            "start": "宿舍", "goal": "教学楼", "now": 600, "deadline": 615,
            "tasks": [], "edges": [["宿舍", "教学楼", 20]],
        }
        walk_result = plan(snapshot)
        self.assertEqual(walk_result["status"], "handoff")
        options = mobility.suggest_bike_recovery(snapshot, walk_result)
        self.assertEqual(len(options), 1)
        self.assertEqual(options[0]["kind"], "bike_rescue_handoff")
        self.assertEqual(options[0]["saved_minutes"], 11)
        bike_snapshot = {**snapshot, "edges": mobility.effective_edges(snapshot["edges"], mode="bike")}
        self.assertEqual(audit(bike_snapshot, plan(bike_snapshot)), [])

    def test_preview_snapshot_preserves_handoff_and_adds_recovery_option(self):
        snapshot = {
            "start": "起点", "goal": "教室", "now": 600, "deadline": 615,
            "tasks": [], "edges": [["起点", "教室", 20]], "closed": False,
            "revision": 0, "done": [], "sources": {},
        }
        result = preview_snapshot(snapshot)
        self.assertEqual(result["status"], "handoff")
        self.assertIsNone(result["arrival"])
        self.assertEqual(result["recovery_options"][0]["suggested_mode"], "bike")

    def test_bike_plan_recovers_optional_task_and_reports_saved_time(self):
        snapshot = {
            "start": "起点", "goal": "教室", "now": 600, "deadline": 640,
            "tasks": [{"id": "pickup", "label": "取件", "place": "驿站",
                       "opens": 0, "closes": 610, "queue": 0, "service": 1,
                       "required": False, "priority": 1}],
            "edges": [["起点", "驿站", 16], ["驿站", "教室", 16]],
        }
        walk_result = plan(snapshot)
        self.assertIn("pickup", walk_result["skipped"])
        options = mobility.suggest_bike_recovery(snapshot, walk_result)
        self.assertEqual(options[0]["kind"], "bike_rescue_optional")
        self.assertEqual(options[0]["recovered_tasks"], ["取件"])
        self.assertEqual(options[0]["saved_minutes"], 17)

    def test_run_trip_adds_recovery_without_changing_original_handoff(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            catalog = json.loads(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"))
            catalog.update({"edges": [["起点", "教室", 20]], "tasks": [], "schedule": [], "overrides": []})
            campus_path = root / "campus.json"
            campus_path.write_text(json.dumps(catalog, ensure_ascii=False), encoding="utf-8")
            store = Store(root / "store.sqlite", campus_path)
            try:
                trip_id = store.start("2026-12-06", "起点", 600, [], [], goal="教室", class_time=615, buffer=0)
                result = run_trip(store, trip_id)
                self.assertEqual(result["status"], "handoff")
                self.assertEqual(result["arrival"], None)
                self.assertEqual(result["stops"], [])
                self.assertEqual(result["skipped"], [])
                self.assertEqual(result["recovery_options"][0]["kind"], "bike_rescue_handoff")
                self.assertTrue(any("骑行跨区" in advice for advice in result["advice"]))
            finally:
                store.close()


class WebAndAssetTests(unittest.TestCase):
    def test_state_exposes_ten_skills_and_xlsx_parse_accepts_base64_term_start(self):
        with TemporaryDirectory() as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "store.sqlite", campus_path)
            registry = PairingRegistry(root / "devices.sqlite")
            try:
                client = TestClient(create_sync_app(store, registry), base_url="https://testserver")
                ticket = registry.issue_bootstrap_ticket()
                session = client.post("/web/session/bootstrap", json={"ticket": ticket})
                csrf = {"X-CSRF-Token": session.json()["csrf_token"]}
                self.assertEqual(len(client.get("/web/api/state").json()["skills"]), 10)
                sheet = '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1">' + "".join(
                    f'<c r="{col}1" t="inlineStr"><is><t>{value}</t></is></c>'
                    for col, value in zip("ABCDE", ["课程", "地点", "星期", "开始节", "结束节"])) + '</row><row r="2">' + "".join(
                    f'<c r="{col}2" t="inlineStr"><is><t>{value}</t></is></c>'
                    for col, value in zip("ABCDE", ["数学", "教学楼A", "周一", "1", "2"])) + '</row></sheetData></worksheet>'
                binary = BytesIO()
                with ZipFile(binary, "w") as archive:
                    archive.writestr("xl/worksheets/sheet1.xml", sheet)
                response = client.post("/web/api/schedule/parse", headers=csrf, json={
                    "content": base64.b64encode(binary.getvalue()).decode("ascii"),
                    "fmt": "xlsx", "term_start": "2026-09-07", "use_llm": False,
                })
                self.assertEqual(response.status_code, 200, response.text)
                self.assertEqual(response.json()["detected_format"], "xlsx")
                self.assertIn("trust_check", response.json())
            finally:
                store.close()
                registry.close()

    def test_web_assets_have_no_emoji_or_cdn_and_javascript_parses(self):
        root = Path(__file__).with_name("web_workbench")
        html = (root / "index.html").read_text(encoding="utf-8")
        css = (root / "styles.css").read_text(encoding="utf-8")
        js = (root / "app.js").read_text(encoding="utf-8")
        for asset in (html, css, js):
            self.assertNotRegex(asset, r"[\U0001F300-\U0001FAFF]")
            self.assertNotRegex(asset, r"https?://(?:[^\"']+\.)?(?:googleapis|jsdelivr|cdnjs|unpkg)\.")
        subprocess.run(["node", "--check", str(root / "app.js")], check=True, capture_output=True, text=True)


if __name__ == "__main__":
    unittest.main()
