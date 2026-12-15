import json
from datetime import date
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

from campus_data import apply_schedule_entries, campus_revision, list_presets
from memory import Store
from schedule_intelligence import (
    SCHEDULE_DIAGNOSIS_PROMPT,
    SCHEDULE_IMPORT_PROMPT,
    analyze_free_windows,
    build_schedule_overview,
    generate_weekly_diagnosis,
    list_timetable_templates,
    parse_schedule_draft,
    recommend_task_slots,
)
from sync_api import create_sync_app
from sync_protocol import PairingRegistry


ROOT = Path(__file__).parent
MONDAY = "2026-12-07"


def sample_catalog():
    return {
        "name": "测试校园",
        "source": "单元测试",
        "edges": [["经信教学楼", "敬信教学楼", 8],
                  ["敬信教学楼", "逸夫教学楼", 7],
                  ["经信教学楼", "逸夫教学楼", 12]],
        "tasks": [
            {"id": "print", "label": "打印材料", "place": "敬信教学楼",
             "service": 6, "queue": 0, "opens": 480, "closes": 1080,
             "priority": 2, "kind": "campus"},
            {"id": "study_review", "label": "复习微积分", "place": "逸夫教学楼",
             "service": 15, "queue": 0, "opens": 480, "closes": 1440,
             "priority": 2, "kind": "learning", "source": "个人学习任务"},
        ],
        "schedule": [
            {"weekdays": [1], "valid_from": "2026-12-01", "valid_to": "2026-12-31",
             "time": 480, "end_time": 540, "place": "经信教学楼", "title": "数学"},
            {"weekdays": [1], "valid_from": "2026-12-01", "valid_to": "2026-12-31",
             "time": 600, "end_time": 660, "place": "逸夫教学楼", "title": "地质学"},
            {"weekdays": [1], "valid_from": "2026-12-01", "valid_to": "2026-12-31",
             "time": 680, "end_time": 740, "place": "逸夫教学楼", "title": "计算机"},
        ],
        "overrides": [],
        "default_buffer": 5,
    }


class ScheduleValidationAndStorageTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory(dir=ROOT)
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "campus.json"
        shutil.copyfile(ROOT / "campus_real_jlu_qianwei.json", self.path)
        self.store = Store(Path(self.directory.name) / "personal.sqlite", self.path)
        self.addCleanup(self.store.close)

    def test_old_schedule_without_optional_fields_remains_compatible(self):
        data = json.loads(self.path.read_text(encoding="utf-8"))
        for course in data["schedule"]:
            course.pop("end_time", None)
            course.pop("title", None)
        catalog = self.store._catalog(data, schedule=data["schedule"], overrides=[])
        self.assertEqual(len(catalog["schedule"]), 17)

    def test_optional_schedule_fields_are_validated(self):
        base = self.store.catalog()
        course = dict(base["schedule"][0])
        for invalid in (course["time"], 1441, True, "580"):
            bad = dict(course, end_time=invalid)
            with self.assertRaises(ValueError):
                self.store._catalog(base, schedule=[bad], overrides=[])
        for field, value in (("title", 8), ("room", None), ("week_parity", "biweekly")):
            bad = dict(course, **{field: value})
            with self.assertRaises(ValueError):
                self.store._catalog(base, schedule=[bad], overrides=[])

    def test_schedule_apply_changes_only_schedule_and_keeps_atomic_backup(self):
        before = json.loads(self.path.read_text(encoding="utf-8"))
        replacement = [{"weekdays": [1], "valid_from": "2026-12-01",
                        "valid_to": "2026-12-31", "time": 480, "end_time": 580,
                        "place": "经信教学楼", "title": "新课程", "week_parity": "all"}]
        result = apply_schedule_entries(self.store, replacement, expected_revision=0)
        after = json.loads(self.path.read_text(encoding="utf-8"))
        self.assertEqual(after["schedule"], replacement)
        self.assertEqual({key: value for key, value in after.items() if key != "schedule"},
                         {key: value for key, value in before.items() if key != "schedule"})
        self.assertEqual(json.loads(self.path.with_suffix(".json.bak").read_text(encoding="utf-8")), before)
        self.assertEqual(campus_revision(self.store), 1)
        self.assertEqual(result["schedule"], replacement)
        with self.assertRaisesRegex(ValueError, "版本已变化"):
            apply_schedule_entries(self.store, replacement, expected_revision=0)
        self.assertEqual({row["id"] for row in list_presets()}, {"default_demo", "real_thu", "real_jlu_qianwei"})


class ScheduleParsingTests(unittest.TestCase):
    def test_templates_and_chinese_text_parse_and_fuzzy_match(self):
        self.assertEqual({row["id"] for row in list_timetable_templates()},
                         {"jlu_standard", "thu_standard", "generic_cn"})
        result = parse_schedule_draft(
            "周一 1-2节 高等数学A(一) 经信F1阶\n"
            "周四 第3-4节 普通地质学 敬信F2阶",
            catalog=sample_catalog(), valid_from="2026-12-01", valid_to="2026-12-31",
            use_llm=False,
        )
        self.assertEqual(result["mode"], "rules")
        self.assertEqual(result["detected_format"], "text")
        self.assertEqual(result["draft_courses"][0]["time"], 480)
        self.assertEqual(result["draft_courses"][0]["end_time"], 580)
        self.assertEqual(result["draft_courses"][0]["place"], "经信教学楼")
        self.assertEqual(result["draft_courses"][0]["title"], "高等数学A(一)")
        self.assertEqual(result["draft_courses"][1]["place"], "敬信教学楼")

    def test_csv_supports_chinese_and_english_header_variants(self):
        content = "星期,节次,课程名称,地点,单双周\n周二,3-4,线性代数,敬信F2阶,双周"
        result = parse_schedule_draft(content, fmt="csv", catalog=sample_catalog(),
                                      valid_from="2026-12-01", valid_to="2026-12-31")
        course = result["draft_courses"][0]
        self.assertEqual((course["weekdays"], course["time"], course["end_time"]), ([2], 600, 700))
        self.assertEqual(course["week_parity"], "even")
        self.assertEqual(course["place"], "敬信教学楼")
        english = "weekday,period,title,place,room\nFriday,5-6,编程,逸夫302,逸夫302"
        parsed = parse_schedule_draft(english, fmt="csv", catalog=sample_catalog())
        self.assertEqual(parsed["draft_courses"][0]["weekdays"], [5])
        self.assertEqual(parsed["draft_courses"][0]["place"], "逸夫教学楼")

    def test_ics_recurring_event_parses_time_location_and_days(self):
        content = """BEGIN:VCALENDAR
VERSION:2.0
BEGIN:VEVENT
SUMMARY:普通地质学
LOCATION:李四光108
DTSTART:20261207T100000
DTEND:20261207T114000
RRULE:FREQ=WEEKLY;BYDAY=MO,WE
END:VEVENT
END:VCALENDAR"""
        catalog = sample_catalog()
        catalog["edges"] += [["逸夫教学楼", "李四光楼", 10]]
        result = parse_schedule_draft(content, fmt="ics", catalog=catalog,
                                      valid_to="2027-01-31")
        course = result["draft_courses"][0]
        self.assertEqual(course["weekdays"], [1, 3])
        self.assertEqual((course["time"], course["end_time"]), (600, 700))
        self.assertEqual(course["place"], "李四光楼")
        self.assertEqual(course["title"], "普通地质学")

    def test_json_parser_reports_unknown_places_and_conflicting_courses(self):
        payload = {"courses": [
            {"weekdays": [1], "time": 600, "end_time": 700, "place": "经信教学楼", "title": "甲"},
            {"weekdays": [1], "time": 650, "end_time": 720, "place": "未知楼", "title": "乙"},
            {"weekdays": [1], "time": 620, "end_time": 680, "place": "逸夫教学楼",
             "title": "丙", "week_parity": "even"},
        ]}
        result = parse_schedule_draft(json.dumps(payload, ensure_ascii=False), fmt="json",
                                      catalog=sample_catalog(), valid_from="2026-12-01",
                                      valid_to="2026-12-31")
        self.assertEqual(result["detected_format"], "json")
        self.assertEqual(result["unmapped_places"], ["未知楼"])
        self.assertEqual(len(result["conflicts"]), 1)
        self.assertTrue(result["conflicts"][0]["overlap_minutes"] > 0)

    def test_prompt_contracts_are_chinese_and_explicitly_json(self):
        self.assertIn("严格 JSON", SCHEDULE_IMPORT_PROMPT)
        self.assertIn("JSON", SCHEDULE_DIAGNOSIS_PROMPT)
        self.assertIn("不得编造课程", SCHEDULE_DIAGNOSIS_PROMPT)

    def test_llm_parse_success_redacts_input_and_failure_falls_back(self):
        content = "周一 1-2节 高等数学 sk-abcdefghijklmnopqrstuvwxyz 经信F1阶"
        response = {"courses": [{"weekdays": [1], "time": 480, "end_time": 580,
                                 "title": "高等数学", "place": "经信F1阶", "room": "经信F1阶"}]}
        with patch.dict("os.environ", {"CAMPUS_LLM_URL": "http://localhost:1234/v1/chat/completions",
                                        "CAMPUS_LLM_MODEL": "local-test"}, clear=False), \
                patch("schedule_intelligence.request_chat_json", return_value=(response, {"model": "mock"})) as request:
            parsed = parse_schedule_draft(content, catalog=sample_catalog(), use_llm=True)
        self.assertEqual(parsed["mode"], "llm")
        self.assertEqual(parsed["draft_courses"][0]["place"], "经信教学楼")
        self.assertNotIn("sk-abcdefghijklmnopqrstuvwxyz", json.dumps(request.call_args.args[1]))

        with patch.dict("os.environ", {"CAMPUS_LLM_URL": "http://localhost:1234/v1/chat/completions",
                                        "CAMPUS_LLM_MODEL": "local-test"}, clear=False), \
                patch("schedule_intelligence.request_chat_json", side_effect=RuntimeError("offline")):
            fallback = parse_schedule_draft("周一 1-2节 高等数学 经信F1阶",
                                            catalog=sample_catalog(), use_llm=True)
        self.assertEqual(fallback["mode"], "rules")
        self.assertTrue(any("LLM" in warning for warning in fallback["warnings"]))
        self.assertEqual(fallback["draft_courses"][0]["place"], "经信教学楼")


class ScheduleAnalysisTests(unittest.TestCase):
    def test_free_windows_use_route_distance_buffer_and_four_tiers(self):
        catalog = sample_catalog()
        catalog["schedule"] = [
            {"weekdays": [1], "valid_from": "2026-12-01", "valid_to": "2026-12-31",
             "time": 480, "end_time": 540, "place": "经信教学楼", "title": "数学"},
            {"weekdays": [1], "valid_from": "2026-12-01", "valid_to": "2026-12-31",
             "time": 545, "end_time": 570, "place": "敬信教学楼", "title": "英语"},
            {"weekdays": [1], "valid_from": "2026-12-01", "valid_to": "2026-12-31",
             "time": 590, "end_time": 620, "place": "经信教学楼", "title": "地质"},
            {"weekdays": [1], "valid_from": "2026-12-01", "valid_to": "2026-12-31",
             "time": 640, "end_time": 660, "place": "经信教学楼", "title": "实验"},
            {"weekdays": [1], "valid_from": "2026-12-01", "valid_to": "2026-12-31",
             "time": 700, "end_time": 760, "place": "经信教学楼", "title": "计算机"},
        ]
        analysis = analyze_free_windows(catalog, reference_date=MONDAY, buffer=5)
        monday = [row for row in analysis["windows"] if row["date"] == MONDAY]
        first_gap = next(row for row in monday if row["start"] == 540 and row["end"] == 545)
        self.assertEqual(first_gap["commute_minutes"], 8)
        self.assertEqual(first_gap["net_minutes"], -8)
        self.assertEqual(first_gap["tier"], "tight")
        self.assertEqual({row["tier"] for row in analysis["windows"]},
                         {"tight", "quick", "golden", "deep"})
        self.assertEqual(len(analysis["daily_stats"]), 7)
        self.assertIn("class_periods", analysis["daily_stats"][0])

    def test_weekly_windows_respect_dates_and_week_parity(self):
        catalog = sample_catalog()
        catalog["schedule"] = [{"weekdays": [1], "valid_from": "2026-12-01",
                                "valid_to": "2026-12-31", "time": 600, "end_time": 660,
                                "place": "经信教学楼", "week_parity": "odd"}]
        odd_week = analyze_free_windows(catalog, reference_date="2026-12-07")
        even_week = analyze_free_windows(catalog, reference_date="2026-12-14")
        self.assertEqual(odd_week["daily_stats"][0]["class_count"], 1)
        self.assertEqual(even_week["daily_stats"][0]["class_count"], 0)

    def test_recommendations_rank_pending_and_compute_detour(self):
        catalog = sample_catalog()
        catalog["schedule"] = [{"weekdays": [1], "valid_from": "2026-12-01",
                                "valid_to": "2026-12-31", "time": 480, "end_time": 540,
                                "place": "经信教学楼", "title": "数学"},
                               {"weekdays": [1], "valid_from": "2026-12-01",
                                "valid_to": "2026-12-31", "time": 600, "end_time": 660,
                                "place": "逸夫教学楼", "title": "地质"}]
        analysis = analyze_free_windows(catalog, reference_date=MONDAY, buffer=5)
        slots = recommend_task_slots(analysis, catalog, pending_items=[
            {"id": "print", "label": "积压打印", "since": "2026-12-01"},
        ])
        self.assertTrue(slots)
        self.assertTrue(slots[0]["is_pending"])
        self.assertEqual(slots[0]["detour_minutes"], 3)
        self.assertIn("detour_minutes", slots[0])
        self.assertEqual(set(slots[0]["prefill_trip"]), {
            "date", "start", "now", "goal", "class_time", "buffer",
            "recommended_required", "recommended_optional"})
        self.assertTrue(any(row["task_id"] == "study_review" for row in slots))
        self.assertIn("积压打印可在", slots[0]["reason"])

    def test_diagnosis_rules_llm_and_overview(self):
        catalog = sample_catalog()
        analysis = analyze_free_windows(catalog, reference_date=MONDAY)
        rules = generate_weekly_diagnosis(analysis, [], use_llm=False)
        self.assertEqual(rules["mode"], "rules")
        for key in ("heavy_days", "off_peak_tips", "study_anchors", "pending_strategy"):
            self.assertIn(key, rules)
        response = {"summary": "本周课表可按空窗安排。", "highlights": ["周一课程较集中。"]}
        with patch.dict("os.environ", {"CAMPUS_LLM_URL": "http://localhost:1234/v1/chat/completions",
                                        "CAMPUS_LLM_MODEL": "local-test"}, clear=False), \
                patch("schedule_intelligence.request_chat_json", return_value=(response, {"model": "mock", "latency_ms": 1})):
            deep = generate_weekly_diagnosis(analysis, [], use_llm=True)
        self.assertEqual(deep["mode"], "llm")
        self.assertEqual(deep["summary"], response["summary"])
        with patch.dict("os.environ", {"CAMPUS_LLM_URL": "http://localhost:1234/v1/chat/completions",
                                        "CAMPUS_LLM_MODEL": "local-test"}, clear=False), \
                patch("schedule_intelligence.request_chat_json", side_effect=ValueError("offline")):
            fallback = generate_weekly_diagnosis(analysis, [], use_llm=True)
        self.assertEqual(fallback["mode"], "rules")
        overview = build_schedule_overview(_FakeStore(catalog), reference_date=MONDAY)
        self.assertIn("analysis", overview)
        self.assertIn("recommendations", overview)
        self.assertIn("room_switch_alerts", overview)
        self.assertIn("trust_check", overview)
        self.assertEqual(overview["diagnosis"]["mode"], "rules")


class _FakeStore:
    def __init__(self, catalog):
        self._catalog = catalog

    def catalog(self):
        return self._catalog

    def get_buffer(self):
        return self._catalog["default_buffer"]

    def pending(self):
        return []


class ScheduleApiTests(unittest.TestCase):
    def setUp(self):
        self.directory = TemporaryDirectory(dir=ROOT)
        self.addCleanup(self.directory.cleanup)
        self.path = Path(self.directory.name) / "campus.json"
        shutil.copyfile(ROOT / "campus_real_jlu_qianwei.json", self.path)
        self.store = Store(Path(self.directory.name) / "personal.sqlite", self.path)
        self.addCleanup(self.store.close)
        self.registry = PairingRegistry(Path(self.directory.name) / "devices.sqlite")
        self.addCleanup(self.registry.close)
        self.client = TestClient(create_sync_app(self.store, self.registry), base_url="https://testserver")

    def test_api_auth_csrf_conflict_validation_and_state_contract(self):
        self.assertEqual(self.client.get("/web/api/schedule/analysis").status_code, 401)
        self.assertEqual(self.client.post("/web/api/schedule/parse", json={"content": ""}).status_code, 401)
        ticket = self.registry.issue_bootstrap_ticket()
        bootstrap = self.client.post("/web/session/bootstrap", json={"ticket": ticket})
        csrf = {"X-CSRF-Token": bootstrap.json()["csrf_token"]}
        state = self.client.get("/web/api/state")
        self.assertEqual(state.status_code, 200)
        self.assertIn("schedule_overview", state.json())
        self.assertIn("timetable_templates", state.json())
        parsed = self.client.post("/web/api/schedule/parse", headers=csrf, json={
            "content": "周一 1-2节 高等数学 经信F1阶", "fmt": "text",
            "valid_from": "2026-12-01", "valid_to": "2026-12-31", "use_llm": False})
        self.assertEqual(parsed.status_code, 200, parsed.text)
        self.assertEqual(parsed.json()["draft_courses"][0]["place"], "经信教学楼")
        no_csrf = self.client.post("/web/api/schedule/apply", json={"courses": [], "expected_revision": 0})
        self.assertEqual(no_csrf.status_code, 403)
        stale = self.client.post("/web/api/schedule/apply", headers=csrf, json={
            "courses": [], "expected_revision": 1})
        self.assertEqual(stale.status_code, 409)
        invalid = self.client.post("/web/api/schedule/apply", headers=csrf, json={
            "courses": [{"weekdays": [1], "valid_from": "2026-12-01",
                         "valid_to": "2026-12-31", "time": 480, "end_time": 400,
                         "place": "经信教学楼"}], "expected_revision": 0})
        self.assertEqual(invalid.status_code, 422)
        applied = self.client.post("/web/api/schedule/apply", headers=csrf, json={
            "courses": [{"weekdays": [1], "valid_from": "2026-12-01",
                         "valid_to": "2026-12-31", "time": 480, "end_time": 580,
                         "place": "经信教学楼", "title": "数学"}], "expected_revision": 0})
        self.assertEqual(applied.status_code, 200, applied.text)
        self.assertEqual(applied.json()["campus_revision"], 1)
        self.assertIn("schedule_overview", applied.json())
        self.assertEqual(self.client.get("/web/api/schedule/analysis?date=2026-12-07").status_code, 200)


if __name__ == "__main__":
    unittest.main()
