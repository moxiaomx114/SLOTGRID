import json
from pathlib import Path
import sqlite3
from tempfile import TemporaryDirectory
import unittest

from llm_gateway import LLMGateway, LLMGatewayError
from memory import Store
from multi_agent_v2 import (confirm_agent_run, dispatch_agent, habit_rules_list,
                            audit_schedule, roll_habit_instances, save_habit_rule, undo_plan_batch,
                            update_habit_instance, _normalize_structure,
                            _planner_input, _select_campus_candidates)
from run_engine import RunEngine
from sync_protocol import PairingRegistry
from sync_v2_protocol import write_run_entity


class StubGateway:
    def __init__(self, responses):
        self.responses = list(responses)
        self.requests = []

    def status(self):
        return {"configured": True}

    def call_json(self, system_prompt, user_payload, **_options):
        self.requests.append({"system": system_prompt, "payload": user_payload})
        response = self.responses.pop(0)
        if isinstance(response, Exception):
            raise response
        if callable(response):
            response = response(system_prompt, user_payload, **_options)
        return response, {"model": "test-model"}


class MultiAgentV2Tests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        root = Path(self.temporary.name)
        self.campus_path = root / "campus.json"
        self.campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
        self.store = Store(root / "state.sqlite", self.campus_path)
        self.addCleanup(self.store.close)
        self.engine = RunEngine(self.store, start_worker=False)
        self.addCleanup(self.engine.stop)
        self.registry = PairingRegistry(root / "devices.sqlite")
        self.addCleanup(self.registry.close)
        self.seed()

    def seed(self, *, courses=None):
        campus = {"id": "north", "name": "North", "nodes": [
            {"id": "a", "kind": "teaching", "x": 0, "y": 0, "w": 8, "d": 8, "h": 8,
             "name": "A", "code": "A", "open": "08:00", "peakQueue": "low", "aliases": []},
            {"id": "b", "kind": "library", "x": 20, "y": 0, "w": 8, "d": 8, "h": 8,
             "name": "B", "code": "B", "open": "08:00", "peakQueue": "low", "aliases": []},
        ], "edges": [{"id": "ab", "from": "a", "to": "b", "walkMin": 10, "attr": "normal"}],
            "defaultStartNodeId": "a", "defaultGoalNodeId": "b",
            "periodSchedule": {"id": "day", "name": "Day", "periods": [{"startTime": "08:00", "endTime": "09:00"}]}}
        with self.store._write():
            write_run_entity(self.store, "desktop", "campus_v2", "north", "north", campus, expected_revision=0)
            write_run_entity(self.store, "desktop", "course_catalog", "north", "north",
                             {"campusId": "north", "termId": "term", "courses": courses or []}, expected_revision=0)

    def replace_courses(self, courses):
        with self.store._write():
            row = self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='course_catalog' AND entity_id='north'"
            ).fetchone()
            write_run_entity(self.store, "desktop", "course_catalog", "north", "north",
                             {"campusId": "north", "termId": "term", "courses": courses},
                             expected_revision=row["revision"])

    def responses_for_run(self, *, first_invalid=False, still_invalid=False):
        route = {"intent": "create_tasks", "confidence": 0.96,
                 "clarify_question": "", "summary": "新增一项学习任务"}
        structured = {"tasks": [{"title": "复习微积分", "category": "ddl", "durationMin": 30,
                                 "priority": "HIGH", "deadline": "2026-12-14", "nodeId": "b"}],
                      "habit_rules": []}
        plan_calls = 0
        def plan(_system, payload, **_options):
            nonlocal plan_calls
            gap = payload["gaps"][0]
            plan_calls += 1
            invalid = (plan_calls == 1 and first_invalid) or (plan_calls > 1 and still_invalid)
            start = 0 if invalid else gap["start_min"]
            return {"blocks": [{"date": gap["date"], "gap_id": gap["gap_id"],
                                "start_min": start, "end_min": start + 30,
                                "event_ref": payload["tasks"][0]["event_ref"]}],
                    "rationale": "按空窗安排复习", "tradeoffs": ["优先满足硬截止"]}
        return [route, structured, plan, plan]

    def dispatch_with_gateway(self, gateway, *, text="复习微积分 30 分钟", key=None):
        return dispatch_agent(self.store, self.engine,
                              {"text": text, "date": "2026-12-14", "campus_id": "north",
                               "horizon_days": 7, "pressure": "balanced",
                               "idempotency_key": key or __import__("uuid").uuid4().hex},
                              "desktop", gateway)

    def test_llm_pipeline_passes_memory_free_audit_and_confirms_atomically(self):
        gateway = StubGateway(self.responses_for_run())
        response = dispatch_agent(self.store, self.engine,
                                  {"text": "复习微积分 30 分钟", "date": "2026-12-14",
                                   "campus_id": "north", "horizon_days": 7,
                                   "pressure": "balanced", "idempotency_key": "llm-confirm"},
                                  "desktop", gateway)
        result = response["result"]
        self.assertEqual(response["run"]["status"], "awaiting_confirm")
        self.assertTrue(result["audit"]["passed"])
        self.assertEqual([stage["agent"] for stage in result["stages"][:3]],
                         ["Orchestrator", "Structurer", "Planner"])
        self.assertFalse(result["audit"]["memory_used"])
        confirmed = confirm_agent_run(self.store, self.engine, response["run"]["id"], "desktop")
        self.assertEqual(self.engine.get(response["run"]["id"])["status"], "succeeded")
        self.assertEqual(confirmed["affected_dates"], ["2026-12-14"])
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND deleted=0"
        ).fetchone()[0], 1)
        undone = undo_plan_batch(self.store, confirmed["batchId"], "desktop")
        self.assertEqual(undone["status"], "undone")
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND deleted=0"
        ).fetchone()[0], 0)

    def test_structured_end_date_notes_redaction_and_15_day_slices(self):
        planner_days = []

        def planner(_system, payload, **_options):
            rule = payload["habit_rules"][0]
            self.assertEqual(rule["endDate"], "2027-01-02")
            self.assertIn("[已脱敏凭证]", rule["notes"])
            planner_days.append(payload["horizon_days"])
            blocks = []
            for instance in payload["habit_instances"]:
                gap = next(item for item in payload["gaps"] if item["date"] == instance["date"])
                blocks.append({"date": instance["date"], "gap_id": gap["gap_id"],
                               "start_min": gap["start_min"], "end_min": gap["start_min"] + 30,
                               "event_ref": instance["id"]})
            return {"blocks": blocks, "rationale": "按习惯日期规划", "tradeoffs": []}

        responses = [
            {"intent": "upsert_habit_rule", "confidence": 0.95,
             "clarify_question": "", "summary": "新增长期习惯"},
            {"tasks": [], "habit_rules": [{
                "title": "背单词", "durationMin": 30, "frequency": "daily",
                "weekdays": [1, 2, 3, 4, 5, 6, 7], "timePreference": "afternoon",
                "fixedTime": False, "endDate": "2027-01-02",
                "notes": "下午满课时改到21:00后，验证码 ABCD1234",
            }]},
            planner,
            planner,
        ]
        response = dispatch_agent(self.store, self.engine, {
            "text": "每天背单词，持续20天，下午满课则21:00后安排，验证码 ABCD1234",
            "date": "2026-12-14", "campus_id": "north", "horizon_days": 7,
            "idempotency_key": "habit-20-day-slices",
        }, "desktop", StubGateway(responses))

        self.assertEqual(response["result"]["horizon_days"], 20)
        self.assertEqual(response["result"]["end_date"], "2027-01-02")
        self.assertEqual(planner_days, [14, 6])
        self.assertEqual(len(response["result"]["habit_instances"]), 20)
        self.assertEqual(len(response["result"]["blocks"]), 20)
        self.assertTrue(response["result"]["audit"]["passed"])
        rule = response["result"]["habit_rules"][0]
        self.assertEqual(rule["endDate"], "2027-01-02")
        self.assertNotIn("ABCD1234", rule["notes"])

    def test_natural_deadline_and_evening_fallback_schedule_every_day_and_undo_atomically(self):
        self.replace_courses([{
            "courseId": "afternoon-full", "title": "下午课程", "weekdays": [1, 2, 3, 4, 5, 6, 7],
            "valid_from": "2026-12-14", "valid_to": "2027-01-20",
            "time": 780, "end_time": 1250, "place": "A", "delivery": "offline",
        }])
        response = dispatch_agent(self.store, self.engine, {
            "text": "每天背单词 30 分钟，优先安排在下午，下午满课则改到晚上 21:00 后寝室，到 1月20日",
            "date": "2026-12-14", "campus_id": "north", "horizon_days": 7,
            "idempotency_key": "afternoon-evening-fallback",
        }, "desktop", LLMGateway(Path(self.temporary.name) / "no-llm.json", environ={}))

        result = response["result"]
        expected_days = 38
        self.assertEqual(result["horizon_days"], expected_days)
        self.assertEqual(result["end_date"], "2027-01-20")
        self.assertEqual(len(result["habit_instances"]), expected_days)
        self.assertEqual(len(result["blocks"]), expected_days)
        self.assertEqual(result["habit_rules"][0]["endDate"], "2027-01-20")
        self.assertTrue(result["audit"]["passed"])
        self.assertFalse(result["audit"]["memory_used"])
        self.assertTrue(all(block["start_min"] >= 1260 for block in result["blocks"]))

        confirmed = confirm_agent_run(self.store, self.engine, response["run"]["id"], "desktop")
        self.assertEqual(len(confirmed["affected_dates"]), expected_days)
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND deleted=0"
        ).fetchone()[0], expected_days)
        undone = undo_plan_batch(self.store, confirmed["batchId"], "desktop")
        self.assertEqual(undone["status"], "undone")
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND deleted=0"
        ).fetchone()[0], 0)
        self.assertEqual(self.store._db.execute("SELECT COUNT(*) FROM habit_instances").fetchone()[0], 0)

    def test_140_day_local_fill_keeps_more_than_128_blocks_and_roll_stops_at_end_date(self):
        response = dispatch_agent(self.store, self.engine, {
            "text": "每天背单词 20 分钟，持续140天",
            "date": "2026-12-14", "campus_id": "north", "horizon_days": 7,
            "idempotency_key": "habit-140-day-fill",
        }, "desktop", LLMGateway(Path(self.temporary.name) / "no-llm.json", environ={}))
        result = response["result"]
        self.assertEqual(result["horizon_days"], 140)
        self.assertEqual(len(result["habit_instances"]), 140)
        self.assertEqual(len(result["blocks"]), 140)
        self.assertTrue(result["audit"]["passed"])
        self.assertFalse(result["audit"]["memory_used"])

        confirmed = confirm_agent_run(self.store, self.engine, response["run"]["id"], "desktop")
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND deleted=0"
        ).fetchone()[0], 140)
        undone = undo_plan_batch(self.store, confirmed["batchId"], "desktop")
        self.assertEqual(undone["status"], "undone")
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type='scheduled_block' AND deleted=0"
        ).fetchone()[0], 0)

        saved = save_habit_rule(self.store, "desktop", "north", {
            "title": "期限付き习惯", "durationMin": 15, "frequency": "daily",
            "weekdays": [1, 2, 3, 4, 5, 6, 7], "timePreference": "any",
            "startDate": "2026-12-14", "endDate": "2026-12-20", "notes": "短期复习",
        })
        rolled = roll_habit_instances(self.store, "desktop", "north", "2026-12-14",
                                      365, "2027-12-13")
        self.assertEqual(rolled["count"], 7)
        self.assertTrue(all(item["date"] <= saved["endDate"] for item in rolled["items"]))

    def test_first_audit_failure_gets_one_revision_then_passes(self):
        response = self.dispatch_with_gateway(
            StubGateway(self.responses_for_run(first_invalid=True)), key="revision-pass")
        self.assertEqual(response["run"]["status"], "awaiting_confirm")
        self.assertTrue(response["result"]["audit"]["passed"])
        self.assertTrue(any(stage["agent"] == "Controlled Revision" for stage in response["result"]["stages"]))

    def test_same_day_quiet_hours_only_block_the_configured_morning_interval(self):
        rest_rules = {"lunchStart": 720, "lunchEnd": 795,
                      "quietStart": 60, "quietEnd": 390}
        gap = {"date": "2026-12-14", "gap_id": "quiet-test", "start_min": 0,
               "end_min": 1440, "from_node": None, "to_node": None}
        event = {"id": "quiet-task", "durationMin": 30, "deadlineText": None, "nodeId": None}

        for start in (600, 1260):
            block = {"event_ref": event["id"], "date": gap["date"], "gap_id": gap["gap_id"],
                     "start_min": start, "end_min": start + 30}
            audit = audit_schedule([block], [gap], [event], [], [], [], {}, rest_rules, {})
            self.assertTrue(audit["passed"], audit["errors"])

        early_block = {"event_ref": event["id"], "date": gap["date"], "gap_id": gap["gap_id"],
                       "start_min": 120, "end_min": 150}
        audit = audit_schedule([early_block], [gap], [event], [], [], [], {}, rest_rules, {})
        self.assertIn("QUIET_HOURS_VIOLATION", {item["code"] for item in audit["errors"]})

    def test_now_minute_trims_today_gaps_and_keeps_lunch_and_evening_bounds(self):
        rest_rules = {"id": "north", "campusId": "north", "pressure": "balanced",
                      "lunchStart": "12:00", "lunchEnd": "13:15",
                      "quietStart": "01:00", "quietEnd": "06:30",
                      "maxConsecutiveBlocks": 3}
        with self.store._write():
            write_run_entity(self.store, "desktop", "rest_rules", "north", "north", rest_rules,
                             expected_revision=0)

        response = dispatch_agent(self.store, self.engine, {
            "text": "复习微积分 30 分钟", "date": "2026-12-14", "campus_id": "north",
            "horizon_days": 7, "pressure": "balanced", "now_min": 1042,
            "idempotency_key": "today-now-min-trim",
        }, "desktop", StubGateway(self.responses_for_run()))

        self.assertEqual(response["run"]["status"], "awaiting_confirm")
        self.assertTrue(response["result"]["audit"]["passed"], response["result"]["audit"]["errors"])
        today_gaps = [gap for gap in response["result"]["gaps"] if gap["date"] == "2026-12-14"]
        self.assertTrue(today_gaps)
        self.assertTrue(all(gap["start_min"] >= 1045 for gap in today_gaps), today_gaps)
        self.assertTrue(all(gap["end_min"] <= 1380 for gap in today_gaps), today_gaps)
        self.assertTrue(any(gap["end_min"] == 1380 for gap in today_gaps), today_gaps)
        self.assertTrue(all(block["start_min"] >= 1045 for block in response["result"]["blocks"]))
        self.assertGreaterEqual(response["result"]["free_rest_min"], 0)

    def test_habit_blocks_are_filled_normalized_and_saved_with_display_metadata(self):
        with self.store._write():
            write_run_entity(self.store, "desktop", "rest_rules", "north", "north", {
                "id": "north", "campusId": "north", "lunchStart": "12:00", "lunchEnd": "13:15",
                "quietStart": "01:00", "quietEnd": "06:30", "pressure": "balanced",
                "maxConsecutiveBlocks": 3,
            }, expected_revision=0)

        for mode in ("rule_id", "empty"):
            def planner(_system, payload, selected_mode=mode, **_options):
                instance = payload["habit_instances"][0]
                gap = next(item for item in payload["gaps"] if item["date"] == instance["date"])
                if selected_mode == "empty":
                    return {"blocks": [], "rationale": "", "tradeoffs": []}
                return {"blocks": [{"date": instance["date"], "gap_id": gap["gap_id"],
                                    "start_min": float(gap["start_min"]),
                                    "end_min": float(gap["start_min"] + 30),
                                    "event_ref": instance["ruleId"]}],
                        "rationale": "习惯实例使用规则编号", "tradeoffs": []}

            gateway = StubGateway([
                {"intent": "upsert_habit_rule", "confidence": 0.95, "summary": "新增长期习惯"},
                {"tasks": [], "habit_rules": [{"title": "每天背单词", "durationMin": 30,
                    "frequency": "daily", "weekdays": [1, 2, 3, 4, 5, 6, 7],
                    "timePreference": "any", "fixedTime": False}]},
                planner,
                planner,
            ])
            response = dispatch_agent(self.store, self.engine, {
                "text": "每天背单词30分", "date": "2026-12-14", "campus_id": "north",
                "horizon_days": 7, "pressure": "balanced", "now_min": 1082,
                "idempotency_key": f"habit-block-{mode}",
            }, "desktop", gateway)

            result = response["result"]
            self.assertEqual(response["run"]["status"], "awaiting_confirm")
            self.assertTrue(result["audit"]["passed"], result["audit"]["errors"])
            today_instance = next(item for item in result["habit_instances"]
                                  if item["date"] == "2026-12-14")
            today_blocks = [item for item in result["blocks"]
                            if item["event_ref"] == today_instance["id"]]
            self.assertEqual(len(today_blocks), 1)
            self.assertGreaterEqual(today_blocks[0]["start_min"], 1085)
            planner_payload = next(item["payload"] for item in gateway.requests
                                   if "habit_instances" in item["payload"])
            self.assertEqual(planner_payload["habit_instances"][0]["event_ref"],
                             planner_payload["habit_instances"][0]["id"])

            confirmed = confirm_agent_run(self.store, self.engine, response["run"]["id"], "desktop")
            saved = self.store._db.execute(
                "SELECT payload_json FROM v2_entities WHERE entity_type='scheduled_block' AND deleted=0 "
                "AND json_extract(payload_json, '$.eventId')=?",
                (today_instance["id"],),
            ).fetchone()
            self.assertIsNotNone(saved)
            saved_payload = json.loads(saved["payload_json"])
            self.assertEqual(saved_payload["title"], "每天背单词")
            self.assertEqual(saved_payload["kind"], "habit")
            self.assertEqual(saved_payload["ruleId"], today_instance["ruleId"])
            self.assertEqual(confirmed["run"]["status"], "succeeded")

    def test_existing_habit_rules_are_planned_without_resetting_daily_status(self):
        saved = save_habit_rule(self.store, "desktop", "north", {
            "title": "背单词", "durationMin": 20, "frequency": "daily",
            "weekdays": [1, 2, 3, 4, 5, 6, 7], "timePreference": "any", "startDate": "2026-12-14",
        })
        first_rule_id = saved["id"]

        def planner(_system, payload, **_options):
            gap = payload["gaps"][0]
            blocks = []
            task = payload["tasks"][0]
            blocks.append({"date": gap["date"], "gap_id": gap["gap_id"],
                           "start_min": gap["start_min"], "end_min": gap["start_min"] + 30,
                           "event_ref": task["event_ref"]})
            habit = next(item for item in payload["habit_instances"] if item["date"] == gap["date"])
            blocks.append({"date": gap["date"], "gap_id": gap["gap_id"],
                           "start_min": gap["start_min"] + 30, "end_min": gap["start_min"] + 50,
                           "event_ref": habit["id"]})
            return {"blocks": blocks, "rationale": "保留既有习惯并安排任务", "tradeoffs": []}

        responses = self.responses_for_run()
        responses[2] = planner
        response = self.dispatch_with_gateway(StubGateway(responses), key="existing-habit-plan")
        self.assertEqual(response["run"]["status"], "awaiting_confirm")
        self.assertEqual(response["result"]["habit_rules"], [])
        self.assertEqual(len(response["result"]["habit_instances"]), 7)
        self.assertEqual(response["result"]["habit_instances"][0]["ruleId"], first_rule_id)
        self.assertEqual(response["result"]["stages"][2]["engine"], "llm")

        confirmed = confirm_agent_run(self.store, self.engine, response["run"]["id"], "desktop")
        self.assertEqual(len(confirmed["affected_dates"]), 7)
        update_habit_instance(self.store, "desktop", first_rule_id, "2026-12-14", "done")
        update_habit_instance(self.store, "desktop", first_rule_id, "2026-12-15", "skipped")

        def empty_planner(_system, payload, **_options):
            self.assertEqual({item["date"] for item in payload["habit_instances"]},
                             {"2026-12-16", "2026-12-17", "2026-12-18", "2026-12-19", "2026-12-20"})
            return {"blocks": [], "rationale": "保留已完成与已跳过状态", "tradeoffs": []}

        next_responses = self.responses_for_run()
        next_responses[1] = {"tasks": [], "habit_rules": []}
        next_responses[2] = empty_planner
        next_response = self.dispatch_with_gateway(StubGateway(next_responses), text="规划未来一周",
                                                   key="existing-habit-status")
        self.assertEqual(next_response["run"]["status"], "awaiting_confirm")
        self.assertEqual(len(next_response["result"]["habit_instances"]), 5)

    def test_second_audit_failure_is_blocked_and_writes_no_business_entities(self):
        response = self.dispatch_with_gateway(
            StubGateway(self.responses_for_run(first_invalid=True, still_invalid=True)), key="blocked-run")
        self.assertEqual(response["run"]["status"], "audit_blocked")
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_entities WHERE entity_type IN ('unified_event','scheduled_block') AND deleted=0"
        ).fetchone()[0], 0)

    def test_credentials_are_redacted_before_every_llm_request(self):
        gateway = StubGateway(self.responses_for_run())
        response = self.dispatch_with_gateway(
            gateway, text="取件码：ABCD1234，验证码是 ZXCV5678，复习微积分 30 分钟", key="credential")
        self.assertIn(response["run"]["status"], {"awaiting_confirm", "audit_blocked"})
        serialized = json.dumps(gateway.requests, ensure_ascii=False)
        self.assertNotIn("ABCD1234", serialized)
        self.assertNotIn("ZXCV5678", serialized)
        self.assertTrue(any("[已脱敏凭证]" in request["payload"].get("text", "")
                            for request in gateway.requests if isinstance(request["payload"], dict)))

    def test_missing_key_uses_explicit_local_fallback(self):
        gateway = LLMGateway(Path(self.temporary.name) / "missing-llm.json", environ={})
        response = dispatch_agent(self.store, self.engine,
                                  {"text": "复习微积分 30 分钟", "date": "2026-12-14",
                                   "campus_id": "north", "horizon_days": 7,
                                   "pressure": "relaxed", "idempotency_key": "offline"},
                                  "desktop", gateway)
        self.assertTrue(response["result"]["fallback_reason"])
        self.assertTrue(all(stage["engine"] in {"local_fallback", "deterministic"}
                            for stage in response["result"]["stages"]))

    def test_llm_timeout_falls_back_without_claiming_model_execution(self):
        gateway = StubGateway([LLMGatewayError("LLM 请求超时")])
        response = self.dispatch_with_gateway(gateway, key="timeout-fallback")
        self.assertIn("超时", response["result"]["fallback_reason"])
        self.assertEqual(response["run"]["status"], "awaiting_confirm")
        self.assertIn("local_fallback", {stage["engine"] for stage in response["result"]["stages"]})

    def test_b2_candidates_are_top8_and_structurer_payload_is_compact(self):
        campus = {"nodes": [{"id": f"n{i}", "name": f"Building {i}", "code": f"B{i}",
                              "kind": "teaching", "aliases": [f"alias{i}"],
                              "open": "08:00-22:00", "queueBuckets": {"low": 1}}
                             for i in range(12)]}
        candidates = _select_campus_candidates(campus, "alias11", limit=8)
        self.assertEqual(len(candidates), 8)
        self.assertEqual(candidates[0]["id"], "n11")
        self.assertEqual(set(candidates[0]), {"id", "name", "aliases", "kind", "open", "queue"})

        responses = self.responses_for_run()
        gateway = StubGateway(responses)
        response = self.dispatch_with_gateway(gateway, key="b2-candidate-payload")
        result = response["result"]
        self.assertLessEqual(result["context_audit"]["candidate_count"], 8)
        structurer_payload = next(item["payload"] for item in gateway.requests
                                  if "campus_candidates" in item["payload"])
        self.assertLessEqual(len(structurer_payload["campus_candidates"]), 8)
        self.assertFalse(result["context_audit"]["memory_used"])

    def test_b2_alias_and_hallucinated_node_are_normalized_deterministically(self):
        campus = {"nodes": [{"id": "library-1", "name": "Central Library", "code": "LIB",
                              "kind": "library", "aliases": ["图书馆"]}]}
        data = {"date": "2026-12-14", "campus_id": "north"}
        normalized = _normalize_structure({"tasks": [
            {"title": "去图书馆", "nodeId": "图书馆", "durationMin": 30},
            {"title": "线上会议", "nodeId": "hallucinated", "durationMin": 30},
            {"title": "背单词", "durationMin": 30},
        ], "habit_rules": []}, "b2", data, request_text="线上会议和每天背单词30分钟", campus=campus)
        self.assertEqual(normalized["tasks"][0]["nodeId"], "library-1")
        self.assertIsNone(normalized["tasks"][1]["nodeId"])
        self.assertTrue(normalized["tasks"][1]["unknownNodeRef"])
        self.assertTrue(normalized["tasks"][1]["offlineRequired"])
        self.assertIsNone(normalized["tasks"][2]["nodeId"])
        self.assertFalse(normalized["tasks"][2]["offlineRequired"])

    def test_b2_unknown_offline_location_returns_clarification_and_zero_memory_context(self):
        responses = self.responses_for_run()
        responses[1] = {"tasks": [{"title": "取快递", "durationMin": 30,
                                    "category": "errand", "priority": "MID",
                                    "deadline": "2026-12-14", "placeName": "南门"}],
                        "habit_rules": []}
        response = self.dispatch_with_gateway(StubGateway(responses), text="去南门取快递", key="b2-unknown-offline")
        result = response["result"]
        self.assertEqual(response["run"]["status"], "audit_blocked")
        self.assertIn("UNKNOWN_NODE", {item["code"] for item in result["audit"]["errors"]})
        self.assertIn("OFFLINE_NODE_REQUIRED", {item["code"] for item in result["audit"]["errors"]})
        self.assertTrue(result["clarify_question"])
        self.assertFalse(result["context_audit"]["memory_used"])
        self.assertIn("南门", result["context_audit"]["unknown_nodes"])

    def test_b2_planner_receives_only_referenced_legal_nodes(self):
        campus = {"nodes": [
            {"id": "a", "name": "A", "kind": "teaching", "aliases": [], "open": "08:00-22:00"},
            {"id": "b", "name": "B", "kind": "library", "aliases": [], "open": "08:00-22:00"},
        ]}
        gap = {"gap_id": "g", "date": "2026-12-14", "start_min": 480, "end_min": 600,
               "from_node": None, "to_node": None}
        payload = _planner_input(
            [gap], {}, [{"id": "event-a", "title": "A task", "durationMin": 30,
                        "deadlineText": "2026-12-14", "priority": "MID", "nodeId": "a"}],
            [], [], {"date": "2026-12-14", "horizon_days": 7, "pressure": "balanced"},
            {"lunchStart": 720, "lunchEnd": 780, "quietStart": 0, "quietEnd": 0}, campus)
        self.assertEqual(payload["allowed_node_ids"], ["a"])
        self.assertEqual([item["id"] for item in payload["campus_nodes"]], ["a"])

    def test_b2_auditor_blocks_closed_building_and_preserves_empty_campus_compatibility(self):
        campus = {"nodes": [{"id": "library-1", "name": "Library", "aliases": [],
                              "kind": "library", "openStartMin": 480, "openEndMin": 600}]}
        gap = {"gap_id": "g", "date": "2026-12-14", "start_min": 480, "end_min": 700,
               "from_node": None, "to_node": None}
        event = {"id": "e", "title": "阅读", "durationMin": 30, "deadlineText": "2026-12-14",
                 "nodeId": "library-1", "offlineRequired": False}
        audit = audit_schedule([{"event_ref": "e", "gap_id": "g", "date": "2026-12-14",
                                 "start_min": 600, "end_min": 630}], [gap], [event], [], [], [],
                               campus, {"lunchStart": 720, "lunchEnd": 780,
                                        "quietStart": 0, "quietEnd": 0}, {})
        self.assertIn("BUILDING_CLOSED", {item["code"] for item in audit["errors"]})
        self.assertFalse(audit["memory_used"])
        self.assertTrue(audit_schedule([], [], [], [], [], [], {},
                                       {"lunchStart": 720, "lunchEnd": 780,
                                        "quietStart": 0, "quietEnd": 0}, {})["passed"])

    def test_six_dimension_constraint_normalization_and_hard_audit(self):
        normalized = _normalize_structure({"tasks": [{"id": "a", "title": "报告", "durationMin": 60,
            "earliestStartMin": 540, "latestEndMin": 720, "blockedWeekdays": [1],
            "avoidWindows": [{"date": "2026-12-14", "startMin": 600, "endMin": 630}],
            "splittable": False}, {"id": "b", "title": "快递", "durationMin": 30,
            "category": "errand", "afterEventRef": "a"}], "habit_rules": []}, "r",
            {"date": "2026-12-14", "campus_id": "north"})["tasks"]
        self.assertEqual(normalized[0]["minChunkMin"], 25)
        self.assertEqual(normalized[1]["afterEventRef"], normalized[0]["id"])
        rest = {"lunchStart": 720, "lunchEnd": 780, "quietStart": 0, "quietEnd": 0}
        gap = {"gap_id": "g", "date": "2026-12-14", "start_min": 480, "end_min": 800}
        blocks = [
            {"event_ref": normalized[0]["id"], "gap_id": "g", "date": "2026-12-14", "start_min": 500, "end_min": 530},
            {"event_ref": normalized[0]["id"], "gap_id": "g", "date": "2026-12-14", "start_min": 600, "end_min": 630},
            {"event_ref": normalized[1]["id"], "gap_id": "g", "date": "2026-12-14", "start_min": 540, "end_min": 570},
        ]
        events = [{**normalized[0], "deadlineText": "2026-12-14"}, {**normalized[1], "deadlineText": "2026-12-14"}]
        codes = {item["code"] for item in audit_schedule(blocks, [gap], events, [], [], [], {}, rest, {})["errors"]}
        self.assertTrue({"UNSPLITTABLE_TASK_SPLIT", "TIME_WINDOW_VIOLATION",
                         "AVOID_WINDOW_VIOLATION", "DEPENDENCY_ORDER_VIOLATION"} <= codes, repr(codes))

    def test_clarify_returns_before_structurer_with_options(self):
        gateway = StubGateway([{"intent": "clarify", "confidence": 0.99,
            "clarify_question": "选择删除范围", "clarify_kind": "delete",
            "summary": "需要澄清"}])
        response = self.dispatch_with_gateway(gateway, text="删除", key="clarify-early-return")
        self.assertEqual(len(gateway.requests), 1)
        stages = response["result"]["stages"]
        self.assertEqual(stages[1]["status"], "skipped")
        self.assertEqual(stages[1]["duration_ms"], 0)
        self.assertEqual(stages[2]["status"], "skipped")
        self.assertEqual(stages[3]["status"], "idle")
        self.assertEqual(len(response["result"]["clarify_options"]), 2)

    def test_delete_preview_never_touches_course_catalog_and_undo_restores_entities(self):
        event = {"id": "delete-me", "title": "待办", "category": "cycle", "durationMin": 30,
                 "priority": "MID", "nodeId": None, "campusId": "north", "placeName": "",
                 "deadlineText": "2026-12-14", "deadlineIso": "2026-12-14T23:59:00",
                 "credential": {"kind": "plain", "code": "", "note": ""}, "completed": False}
        with self.store._write():
            write_run_entity(self.store, "desktop", "unified_event", event["id"], "north", event, expected_revision=0)
        before_course = self.store._db.execute(
            "SELECT payload_json FROM v2_entities WHERE entity_type='course_catalog' AND entity_id='north'").fetchone()[0]
        gateway = StubGateway([{"intent": "delete_or_pause", "confidence": 1,
            "action": "delete", "scope": "events", "summary": "删除待办"}])
        response = self.dispatch_with_gateway(gateway, text="删除全部待办", key="delete-preview-atomic")
        preview = response["result"]["delete_preview"]
        self.assertEqual(preview["total_count"], 1)
        committed = confirm_agent_run(self.store, self.engine, response["run"]["id"], "desktop")
        self.assertEqual(committed["run"]["status"], "succeeded")
        undo_plan_batch(self.store, committed["batchId"], "desktop")
        row = self.store._db.execute(
            "SELECT deleted FROM v2_entities WHERE entity_type='unified_event' AND entity_id='delete-me'").fetchone()
        self.assertEqual(row["deleted"], 0)
        after_course = self.store._db.execute(
            "SELECT payload_json FROM v2_entities WHERE entity_type='course_catalog' AND entity_id='north'").fetchone()[0]
        self.assertEqual(before_course, after_course)

    def test_habit_rules_roll_skip_and_cross_date_undo_preserve_rule(self):
        response = dispatch_agent(self.store, self.engine,
                                  {"text": "每天背单词 30 分钟", "date": "2026-12-14",
                                   "campus_id": "north", "horizon_days": 7,
                                   "pressure": "balanced", "idempotency_key": "daily-habit"},
                                  "desktop", LLMGateway(Path(self.temporary.name) / "none.json", environ={}))
        self.assertEqual(response["run"]["status"], "awaiting_confirm")
        self.assertEqual(len(response["result"]["habit_instances"]), 7)
        confirmed = confirm_agent_run(self.store, self.engine, response["run"]["id"], "desktop")
        self.assertEqual(len(confirmed["affected_dates"]), 7)
        self.assertEqual(len(habit_rules_list(self.store, "north")), 1)
        self.assertEqual(self.store._db.execute("SELECT COUNT(*) FROM habit_instances").fetchone()[0], 7)

        undone = undo_plan_batch(self.store, confirmed["batchId"], "desktop")
        self.assertEqual(undone["status"], "undone")
        self.assertEqual(habit_rules_list(self.store, "north"), [])

        response = dispatch_agent(self.store, self.engine,
                                  {"text": "每天背单词 30 分钟", "date": "2026-12-14",
                                   "campus_id": "north", "horizon_days": 7,
                                   "pressure": "balanced", "idempotency_key": "daily-habit-skip"},
                                  "desktop", LLMGateway(Path(self.temporary.name) / "none.json", environ={}))
        confirm_agent_run(self.store, self.engine, response["run"]["id"], "desktop")
        rule = habit_rules_list(self.store, "north")[0]
        rolled = roll_habit_instances(self.store, "desktop", "north", "2026-12-14", 7)
        self.assertEqual(rolled["count"], 0)

        skipped = dispatch_agent(self.store, self.engine,
                                 {"text": "今天跳过背单词", "date": "2026-12-14",
                                  "campus_id": "north", "horizon_days": 7,
                                  "pressure": "balanced", "idempotency_key": "skip-today"},
                                 "desktop", LLMGateway(Path(self.temporary.name) / "none.json", environ={}))
        confirm_agent_run(self.store, self.engine, skipped["run"]["id"], "desktop")
        rule = habit_rules_list(self.store, "north")[0]
        self.assertEqual(rule["title"], "背单词")
        instance = self.store._db.execute(
            "SELECT status FROM habit_instances WHERE rule_id=? AND date='2026-12-14'", (rule["id"],)
        ).fetchone()
        self.assertEqual(instance["status"], "skipped")
        self.assertEqual(habit_rules_list(self.store, "north")[0]["id"], rule["id"])

    def test_existing_v2_runs_and_events_survive_constraint_migration(self):
        root = Path(self.temporary.name)
        legacy_path = root / "legacy.sqlite"
        legacy = sqlite3.connect(legacy_path)
        legacy.executescript("""
            CREATE TABLE v2_runs (
                id TEXT PRIMARY KEY, campus_id TEXT,
                kind TEXT NOT NULL CHECK(kind IN (
                    'weekly_whatif','sandbox_ingest','group_collab','shadow_evolution','benchmark')),
                status TEXT NOT NULL CHECK(status IN (
                    'queued','running','awaiting_confirm','awaiting_handoff','cancelling',
                    'succeeded','failed','stopped','rejected')),
                owner_device_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,
                request_hash TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
                current_step TEXT, input_json TEXT, snapshot_json TEXT,
                snapshot_revisions_json TEXT, result_json TEXT, error_json TEXT,
                cancel_requested_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
                started_at TEXT, finished_at TEXT, UNIQUE(owner_device_id,idempotency_key));
            CREATE TABLE v2_run_events (
                seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT NOT NULL UNIQUE,
                run_id TEXT NOT NULL REFERENCES v2_runs(id) ON DELETE RESTRICT,
                step TEXT NOT NULL, phase TEXT NOT NULL, round_no INTEGER, actor TEXT NOT NULL,
                payload_json TEXT NOT NULL, created_at TEXT NOT NULL);
            INSERT INTO v2_runs(id,campus_id,kind,status,owner_device_id,idempotency_key,request_hash,
                revision,current_step,input_json,snapshot_json,snapshot_revisions_json,created_at,updated_at)
                VALUES('preserved-run','north','benchmark','succeeded','desktop','old-key','hash',
                1,'close','{}','{}','{}','2026-12-01T00:00:00Z','2026-12-01T00:00:00Z');
            INSERT INTO v2_run_events(event_id,run_id,step,phase,actor,payload_json,created_at)
                VALUES('preserved-event','preserved-run','close','succeeded','legacy','{}','2026-12-01T00:00:00Z');
        """)
        legacy.close()
        migrated = Store(legacy_path, self.campus_path)
        try:
            self.assertEqual(migrated._db.execute("SELECT kind FROM v2_runs WHERE id='preserved-run'").fetchone()[0], "benchmark")
            self.assertEqual(migrated._db.execute("SELECT event_id FROM v2_run_events WHERE run_id='preserved-run'").fetchone()[0], "preserved-event")
            self.assertEqual(migrated._db.execute("PRAGMA foreign_key_check").fetchall(), [])
            migrated._db.execute("INSERT INTO v2_runs(id,campus_id,kind,status,owner_device_id,idempotency_key,request_hash,created_at,updated_at) "
                                 "VALUES('new-agent',NULL,'agent_dispatch','audit_blocked','desktop','new-key','hash','now','now')")
        finally:
            migrated.close()


if __name__ == "__main__":
    unittest.main()
