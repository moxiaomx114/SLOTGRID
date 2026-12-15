import base64
from datetime import date
from io import BytesIO
from pathlib import Path
import json
from tempfile import TemporaryDirectory
import unittest
from zipfile import ZIP_DEFLATED, ZipFile

from campus_data import _validate_network, list_presets, load_preset
from memory import Store
from sync_api import ScheduleParseWebRequest
from schedule_intelligence import (
    analyze_free_windows,
    detect_room_switch_alerts,
    evaluate_schedule_trust,
    parse_schedule_draft,
    parse_schedule_xlsx_bytes,
)


ROOT = Path(__file__).parent


def minimal_xlsx():
    files = {
        "xl/sharedStrings.xml": """<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>星期</t></si><si><t>开始节</t></si><si><t>结束节</t></si><si><t>课程</t></si><si><t>地点</t></si><si><t>周次</t></si><si><t>教师</t></si><si><t>课程号</t></si><si><t>调课说明</t></si><si><t>周一</t></si><si><t>地质学基础实验</t></si><si><t>前卫-李四光实验楼-348</t></si><si><t>5-10,13-15</t></si><si><t>王老师</t></si><si><t>GEO101</t></si><si><t>实验室调整</t></si></sst>""",
        "xl/worksheets/sheet1.xml": """<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="s"><v>2</v></c><c r="D1" t="s"><v>3</v></c><c r="E1" t="s"><v>4</v></c><c r="F1" t="s"><v>5</v></c><c r="G1" t="s"><v>6</v></c><c r="H1" t="s"><v>7</v></c><c r="I1" t="s"><v>8</v></c></row><row r="2"><c r="A2" t="s"><v>9</v></c><c r="B2"><v>9</v></c><c r="C2"><v>11</v></c><c r="D2" t="s"><v>10</v></c><c r="E2" t="s"><v>11</v></c><c r="F2" t="s"><v>12</v></c><c r="G2" t="s"><v>13</v></c><c r="H2" t="s"><v>14</v></c><c r="I2" t="s"><v>15</v></c></row></sheetData></worksheet>""",
    }
    stream = BytesIO()
    with ZipFile(stream, "w", ZIP_DEFLATED) as archive:
        for path, content in files.items():
            archive.writestr(path, content)
    return stream.getvalue()


class RealJluPresetTests(unittest.TestCase):
    def test_builtin_preset_has_twelve_connected_places_and_estimated_edge_metadata(self):
        self.assertIn("real_jlu_qianwei", {row["id"] for row in list_presets()})
        catalog = load_preset("real_jlu_qianwei")
        places = {place for edge in catalog["edges"] for place in edge[:2]}
        self.assertEqual(len(places), 12)
        self.assertTrue({"第三教学楼", "体育场", "李四光实验楼"} <= places)
        _validate_network(catalog)
        self.assertTrue(all("distance_m" in edge and "note" in edge
                            for edge in catalog["edge_metadata"]))
        self.assertIn("未作现场秒表实测", catalog["source"])
        measured_estimates = {(row["from"], row["to"]): row["distance_m"]
                              for row in catalog["edge_metadata"]}
        self.assertEqual(measured_estimates[("李四光楼", "李四光实验楼")], 140)
        self.assertEqual(measured_estimates[("体育场", "南苑菜鸟驿站")], 310)


class RealJluScheduleParsingTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.catalog = load_preset("real_jlu_qianwei")

    def test_csv_expands_discrete_week_ranges_and_keeps_registrar_metadata(self):
        content = (
            "星期,开始节,结束节,课程,地点,周次,教师,课程号,调课说明\n"
            "周一,9,11,地质学基础实验,前卫-李四光实验楼-348,\"5-10,13-15\",王老师,GEO101,实验室调整\n"
            "周一,9,11,地质学基础实验,403实验室,11-12,李老师,GEO101,调课至新实验室\n"
            "周一,9,11,地质学基础实验,线上教学-前卫,3-4,赵老师,GEO101,\n"
        )
        result = parse_schedule_draft(content, fmt="csv", catalog=self.catalog,
                                      term_start="2026-09-07", use_llm=False)
        courses = result["draft_courses"]
        self.assertEqual(result["conflicts"], [])
        self.assertEqual(result["unmapped_places"], [])
        self.assertEqual([(course["valid_from"], course["valid_to"]) for course in courses], [
            ("2026-10-05", "2026-11-15"), ("2026-11-30", "2026-12-20"),
            ("2026-11-16", "2026-11-29"), ("2026-09-21", "2026-10-04"),
        ])
        self.assertEqual((courses[0]["time"], courses[0]["end_time"]), (1110, 1265))
        self.assertEqual((courses[0]["teacher"], courses[0]["course_code"],
                          courses[0]["adjustment_note"], courses[0]["weeks_label"]),
                         ("王老师", "GEO101", "实验室调整", "5-10,13-15"))
        self.assertEqual(courses[0]["place"], "李四光实验楼")
        self.assertEqual(courses[0]["room"], "348")
        self.assertEqual(courses[2]["room"], "403")
        self.assertEqual(courses[3]["delivery"], "online")

    def test_ics_non_recurring_event_is_valid_for_its_exact_day(self):
        content = """BEGIN:VCALENDAR
BEGIN:VEVENT
SUMMARY:地质学
LOCATION:前卫-李四光楼-202
DTSTART;TZID=Asia/Shanghai:20261020T183000
DTEND;TZID=Asia/Shanghai:20261020T210500
DESCRIPTION:教师：王老师；周次：第7周
END:VEVENT
BEGIN:VEVENT
SUMMARY:物理学
LOCATION:前卫-第三教学楼-第一阶梯
DTSTART;TZID=Asia/Shanghai:20261103T183000
DTEND;TZID=Asia/Shanghai:20261103T210500
END:VEVENT
END:VCALENDAR"""
        result = parse_schedule_draft(content, fmt="ics", catalog=self.catalog,
                                      use_llm=False)
        self.assertEqual(result["conflicts"], [])
        self.assertEqual([course["valid_from"] for course in result["draft_courses"]],
                         ["2026-10-20", "2026-11-03"])
        self.assertEqual([course["weekdays"] for course in result["draft_courses"]], [[2], [2]])
        self.assertEqual(result["draft_courses"][0]["teacher"], "王老师")

    def test_xlsx_is_parsed_from_bytes_and_base64(self):
        raw = minimal_xlsx()
        result = parse_schedule_xlsx_bytes(raw, catalog=self.catalog,
                                           term_start="2026-09-07", use_llm=False)
        encoded = base64.b64encode(raw).decode("ascii")
        request = ScheduleParseWebRequest(content=encoded, fmt="xlsx", term_start="2026-09-07")
        self.assertEqual((request.fmt, request.term_start), ("xlsx", "2026-09-07"))
        from_base64 = parse_schedule_draft(encoded, fmt="xlsx", catalog=self.catalog,
                                           term_start="2026-09-07", use_llm=False)
        self.assertEqual(result["draft_courses"], from_base64["draft_courses"])
        self.assertEqual(result["draft_courses"][0]["time"], 1110)
        self.assertEqual(result["draft_courses"][0]["end_time"], 1265)

    def test_odd_week_range_uses_inferred_monday_and_reports_trust_review(self):
        content = "星期,开始节,结束节,课程,地点,周次\n周一,9,11,地质学,李四光楼,6-14(单)"
        result = parse_schedule_draft(content, fmt="csv", catalog=self.catalog,
                                      valid_from="2026-09-09", use_llm=False)
        course = result["draft_courses"][0]
        self.assertEqual((course["valid_from"], course["valid_to"]),
                         ("2026-10-19", "2026-12-06"))
        self.assertEqual(course["week_parity"], "odd")
        self.assertEqual(course["term_start"], "2026-09-07")
        self.assertTrue(result["trust_check"]["term_start_inferred"])
        self.assertEqual(result["trust_check"]["trust_level"], "review_required")

    def test_real_jlu_location_aliases_split_rooms_without_unmapped_places(self):
        locations = [
            ("前卫-李四光楼-202（医学优先）", "李四光楼", "202"),
            ("地质学基础实验室139", "李四光实验楼", "139"),
            ("前卫-第三教学楼-第一阶梯", "第三教学楼", "第一阶梯"),
            ("前卫-敬信教学楼-E区107", "敬信教学楼", "107"),
            ("前卫-体育场-篮球场", "体育场", "篮球场"),
        ]
        payload = {"courses": [
            {"weekdays": [weekday], "time": 600, "end_time": 660,
             "title": f"课程{weekday}", "place": location}
            for weekday, (location, _, _) in enumerate(locations, start=1)
        ]}
        result = parse_schedule_draft(json.dumps(payload, ensure_ascii=False), fmt="json",
                                      catalog=self.catalog, valid_from="2026-12-01",
                                      valid_to="2026-12-31", use_llm=False)
        self.assertEqual(result["unmapped_places"], [])
        self.assertEqual([(course["place"], course["room"]) for course in result["draft_courses"]],
                         [(place, room) for _, place, room in locations])

    def test_online_course_has_zero_commute_and_room_switch_trust_alerts(self):
        courses = [
            {"title": "地质学", "weekdays": [1], "valid_from": "2026-12-07",
             "valid_to": "2026-12-13", "time": 600, "end_time": 660,
             "place": "李四光楼", "room": "206", "delivery": "offline"},
            {"title": "地质学", "weekdays": [1], "valid_from": "2026-12-14",
             "valid_to": "2026-12-20", "time": 600, "end_time": 660,
             "place": "线上教学", "room": "线上教学-前卫", "delivery": "online",
             "adjustment_note": "临时改线上"},
            {"title": "地质学", "weekdays": [1], "valid_from": "2026-12-21",
             "valid_to": "2026-12-27", "time": 600, "end_time": 660,
             "place": "李四光实验楼", "room": "403", "delivery": "offline"},
            {"title": "实验课", "weekdays": [1], "valid_from": "2026-12-14",
             "valid_to": "2026-12-20", "time": 700, "end_time": 760,
             "place": "体育场", "room": "A场", "delivery": "offline"},
        ]
        path = ROOT / "campus_real_jlu_qianwei.json"
        store = Store(":memory:", path)
        self.addCleanup(store.close)
        store._catalog(schedule=courses, overrides=[])
        catalog = store.catalog()
        catalog["schedule"] = courses
        analysis = analyze_free_windows(catalog, reference_date="2026-12-14")
        between = next(row for row in analysis["windows"]
                       if row["date"] == "2026-12-14" and row["kind"] == "between_classes")
        self.assertEqual(between["commute_minutes"], 0)
        self.assertIn("前后含线上课", between["online_note"])
        alerts = detect_room_switch_alerts(courses, reference_date="2026-12-14")
        self.assertTrue(alerts)
        trust = evaluate_schedule_trust({"draft_courses": courses, "unmapped_places": [],
                                         "conflicts": []})
        self.assertEqual(trust["trust_level"], "review_required")
        self.assertEqual(trust["adjustment_notes"], ["临时改线上"])

    def test_online_course_can_be_saved_and_used_as_physical_trip_destination(self):
        source = json.loads((ROOT / "campus_real_jlu_qianwei.json").read_text(encoding="utf-8"))
        source["schedule"] = [{"weekdays": [1], "valid_from": "2026-12-14",
                               "valid_to": "2026-12-20", "time": 1110,
                               "end_time": 1265, "title": "网课", "place": "线上教学",
                               "delivery": "online"}]
        with TemporaryDirectory(dir=ROOT) as directory:
            path = Path(directory) / "campus.json"
            path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            store = Store(Path(directory) / "store.sqlite", path)
            trip = store.prepare_trip("2026-12-14", "李四光楼", 1000, [], [])
            self.assertNotIn("线上教学", {place for edge in store.catalog()["edges"]
                                           for place in edge[:2]})
            store.close()
        self.assertEqual(trip["goal"], "李四光楼")
        self.assertIn("线上课，无需跨楼步行", trip["sources"]["schedule"])

    def test_prepare_trip_respects_term_week_parity(self):
        source = json.loads((ROOT / "campus_real_jlu_qianwei.json").read_text(encoding="utf-8"))
        source["schedule"] = [
            {"weekdays": [1], "valid_from": "2026-09-07", "valid_to": "2026-12-31",
             "term_start": "2026-09-07", "week_parity": "odd", "time": 600,
             "end_time": 660, "title": "奇数周课程", "place": "李四光楼"},
            {"weekdays": [1], "valid_from": "2026-09-07", "valid_to": "2026-12-31",
             "term_start": "2026-09-07", "week_parity": "even", "time": 650,
             "end_time": 710, "title": "偶数周课程", "place": "敬信教学楼"},
        ]
        with TemporaryDirectory(dir=ROOT) as directory:
            path = Path(directory) / "campus.json"
            path.write_text(json.dumps(source, ensure_ascii=False), encoding="utf-8")
            store = Store(Path(directory) / "store.sqlite", path)
            trip = store.prepare_trip("2026-09-14", "李四光楼", 500, [], [])
            store.close()
        self.assertEqual(trip["class_time"], 650)


if __name__ == "__main__":
    unittest.main()
