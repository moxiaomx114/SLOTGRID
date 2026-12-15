import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch
from threading import Timer
from time import monotonic, sleep

from memory import Store
from workflow import CancelToken, preview_snapshot, run_trip


class WorkflowConcurrencyTests(unittest.TestCase):
    def test_llm_role_omit_queue_is_rejected_then_replanned_successfully(self):
        with TemporaryDirectory(prefix="campus-llm-rework-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "驿站", 747, ["lunch", "print"], ["parcel"])
                store.update(trip, "驿站", 747, ["lunch", "print"], {"parcel": 20})
                responses = [
                    {"decision": "delegate_plan", "target_role": "路线规划员", "instruction": "plan", "summary": "ok"},
                    {"ready": True, "risk_tasks": [], "brief": "ok"},
                    {"use_plan_tool": True, "note": "ok", "supplemental_advice": []},
                    {"verdict": "rework", "issues": ["排队时间错误"], "review_note": "rework"},
                    {"use_plan_tool": True, "note": "ok", "supplemental_advice": []},
                    {"verdict": "pass", "issues": [], "review_note": "ok"},
                ]
                def request(*args, **kwargs):
                    return responses.pop(0), {"prompt_tokens": 1, "completion_tokens": 1, "cost_usd": 0, "latency_ms": 1}
                def tool(name, context, candidate=None, **kwargs):
                    from routes import audit, plan
                    return plan(context) if name == "plan" else audit(context, candidate)
                with patch("workflow.request_chat_json", side_effect=request), patch("workflow.call_tool", side_effect=tool):
                    result = run_trip(store, trip, fault="omit_queue", mode="llm-role")
                self.assertEqual(result["status"], "ok")
                events = [row["event"] for row in store.history(trip)]
                self.assertIn("固定测试故障", events)
                self.assertIn("审核退回", events)
                self.assertIn("要求返工", events)
                self.assertIn("审核通过", events)
            finally:
                store.close()

    def test_llm_role_delivers_valid_plan_and_records_sop_stages(self):
        with TemporaryDirectory(prefix="campus-llm-success-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, [], [])
                candidate = {"status": "ok", "reason": "ok", "arrival": 760, "stops": [], "skipped": [], "advice": []}
                responses = [
                    {"decision": "delegate_plan", "target_role": "路线规划员", "instruction": "plan", "summary": "ok"},
                    {"ready": True, "risk_tasks": [], "brief": "ok"},
                    {"use_plan_tool": True, "note": "ok", "supplemental_advice": []},
                    {"verdict": "pass", "issues": [], "review_note": "ok"},
                ]
                def request(*args, **kwargs):
                    value = responses.pop(0)
                    return value, {"prompt_tokens": 1, "completion_tokens": 1, "cost_usd": 0, "latency_ms": 1}
                def tool(name, context, candidate_arg=None, **kwargs):
                    return candidate if name == "plan" else []
                with patch("workflow.request_chat_json", side_effect=request), patch("workflow.call_tool", side_effect=tool):
                    result = run_trip(store, trip, mode="llm-role")
                self.assertEqual(result["status"], "ok")
                events = [(row["role"], row["event"]) for row in store.history(trip)]
                for expected_event in ("回传有效约束", "委派路线规划", "工具调用", "回传候选", "委派审核", "审核通过", "交付"):
                    self.assertIn(expected_event, [event for _, event in events])
            finally:
                store.close()

    def test_llm_role_keeps_infeasible_candidate_when_audit_is_empty(self):
        with TemporaryDirectory(prefix="campus-llm-infeasible-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "驿站", 747, ["parcel"], [])
                store.update(trip, "驿站", 747, [], {"parcel": 20})
                candidate = {"status": "handoff", "reason": "没有可行必办路线", "arrival": None,
                             "stops": [], "skipped": ["parcel"], "advice": []}
                responses = [
                    {"decision": "delegate_plan", "target_role": "路线规划员", "instruction": "plan", "summary": "ok"},
                    {"ready": True, "risk_tasks": [], "brief": "ok"},
                    {"use_plan_tool": True, "note": "ok", "supplemental_advice": []},
                    {"verdict": "pass", "issues": [], "review_note": "ok"},
                ]
                def request(*args, **kwargs):
                    return responses.pop(0), {"prompt_tokens": 1, "completion_tokens": 1, "cost_usd": 0, "latency_ms": 1}
                def tool(name, context, candidate_arg=None, **kwargs):
                    return candidate if name == "plan" else []
                with patch("workflow.request_chat_json", side_effect=request), patch("workflow.call_tool", side_effect=tool):
                    result = run_trip(store, trip, mode="llm-role")
                self.assertEqual(result["status"], "handoff")
                self.assertEqual(result["skipped"], ["parcel"])
                self.assertEqual(result["reason"], candidate["reason"])
            finally:
                store.close()

    def test_llm_role_keeps_infeasible_candidate_when_reviewer_says_handoff(self):
        with TemporaryDirectory(prefix="campus-llm-infeasible-review-handoff-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "驿站", 747, ["parcel"], [])
                store.update(trip, "驿站", 747, [], {"parcel": 20})
                candidate = {"status": "handoff", "reason": "无可行必办路线", "arrival": None,
                             "stops": [], "skipped": ["parcel"], "advice": []}
                responses = [
                    {"decision": "delegate_plan", "target_role": "路线规划员", "instruction": "plan", "summary": "ok"},
                    {"ready": True, "risk_tasks": [], "brief": "ok"},
                    {"use_plan_tool": True, "note": "ok", "supplemental_advice": []},
                    {"verdict": "handoff", "issues": [], "review_note": "manual review"},
                ]
                def request(*args, **kwargs):
                    return responses.pop(0), {"prompt_tokens": 1, "completion_tokens": 1, "cost_usd": 0, "latency_ms": 1}
                def tool(name, context, candidate_arg=None, **kwargs):
                    return candidate if name == "plan" else []
                with patch("workflow.request_chat_json", side_effect=request), patch("workflow.call_tool", side_effect=tool):
                    result = run_trip(store, trip, mode="llm-role")
                self.assertEqual(result["status"], "handoff")
                self.assertEqual(result["skipped"], ["parcel"])
                self.assertEqual(result["reason"], candidate["reason"])
            finally:
                store.close()

    def test_llm_role_host_vetoes_auditor_pass_when_deterministic_audit_fails(self):
        with TemporaryDirectory(prefix="campus-llm-veto-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, [], [])
                candidate = {"status": "ok", "reason": "ok", "arrival": 760, "stops": [], "skipped": [], "advice": []}
                responses = [
                    {"decision": "delegate_plan", "target_role": "路线规划员", "instruction": "plan", "summary": "ok"},
                    {"ready": True, "risk_tasks": [], "brief": "ok"},
                    {"use_plan_tool": True, "note": "ok", "supplemental_advice": []},
                    {"verdict": "pass", "issues": [], "review_note": "ok"},
                    {"use_plan_tool": True, "note": "ok", "supplemental_advice": []},
                    {"verdict": "pass", "issues": [], "review_note": "ok"},
                ]
                def request(*args, **kwargs):
                    return responses.pop(0), {"prompt_tokens": 1, "completion_tokens": 1, "cost_usd": 0, "latency_ms": 1}
                def tool(name, context, candidate_arg=None, **kwargs):
                    return candidate if name == "plan" else ["deterministic error"]
                with patch("workflow.request_chat_json", side_effect=request), patch("workflow.call_tool", side_effect=tool):
                    result = run_trip(store, trip, mode="llm-role")
                self.assertEqual(result["status"], "handoff")
                events = [row["event"] for row in store.history(trip)]
                self.assertIn("审核退回", events)
                self.assertIn("要求返工", events)
            finally:
                store.close()

    def test_llm_role_model_failure_hands_off_without_rules_fallback(self):
        with TemporaryDirectory(prefix="campus-llm-failure-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, [], [])
                with patch("workflow.request_chat_json", side_effect=ValueError("invalid JSON")) as request:
                    result = run_trip(store, trip, mode="llm-role")
                self.assertEqual(result["status"], "handoff")
                self.assertEqual(request.call_count, 1)
                events = [row["event"] for row in store.history(trip)]
                self.assertIn("模型错误", events)
            finally:
                store.close()

    def test_precancel_stops_without_tool_call_and_records_event(self):
        with TemporaryDirectory(prefix="campus-workflow-cancel-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, [], [])
                token = CancelToken()
                token.cancel()
                with patch("workflow.call_tool") as tool:
                    result = run_trip(store, trip, cancel_token=token)
                self.assertEqual(result["status"], "cancelled")
                tool.assert_not_called()
                self.assertIn("主动停止", [row["event"] for row in store.history(trip)])
            finally:
                store.close()

    def test_mid_tool_cancel_does_not_retry_or_continue(self):
        with TemporaryDirectory(prefix="campus-workflow-mid-cancel-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, [], [])
                token = CancelToken()
                timer = Timer(0.15, token.cancel)
                timer.start()
                calls = []
                def blocked(name, context, candidate=None, *, timeout=4, cancel_token=None):
                    calls.append(name)
                    while not cancel_token.cancelled:
                        sleep(0.01)
                    from sandbox import ToolCancelled
                    raise ToolCancelled(cancel_token.reason)
                started = monotonic()
                with patch("workflow.call_tool", side_effect=blocked):
                    result = run_trip(store, trip, cancel_token=token)
                timer.join()
                self.assertEqual(result["status"], "cancelled")
                self.assertEqual(calls, ["plan"])
                self.assertLess(monotonic() - started, 2.0)
            finally:
                store.close()

    def test_cancel_after_audit_prevents_delivery(self):
        with TemporaryDirectory(prefix="campus-workflow-audit-cancel-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, [], [])
                token = CancelToken()
                def tool(name, context, candidate=None, *, timeout=4, cancel_token=None):
                    if name == "plan":
                        return {"status": "ok", "arrival": 760, "stops": [], "skipped": [], "advice": []}
                    token.cancel()
                    return []
                with patch("workflow.call_tool", side_effect=tool):
                    result = run_trip(store, trip, cancel_token=token)
                self.assertEqual(result["status"], "cancelled")
                events = [row["event"] for row in store.history(trip)]
                self.assertNotIn("交付", events)
                self.assertEqual(events[-1], "主动停止")
            finally:
                store.close()

    def test_cancel_after_revision_advance_logs_stale_without_overwriting_trip(self):
        with TemporaryDirectory(prefix="campus-workflow-stale-cancel-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, [], [])
                token = CancelToken()
                def tool(name, context, candidate=None, *, timeout=4, cancel_token=None):
                    store.update(trip, "教学楼A", 706, [], {})
                    token.cancel()
                    from sandbox import ToolCancelled
                    raise ToolCancelled(token.reason)
                with patch("workflow.call_tool", side_effect=tool):
                    result = run_trip(store, trip, cancel_token=token)
                self.assertEqual(result["status"], "cancelled")
                self.assertEqual(store.snapshot(trip)["revision"], 1)
                stop = next(row for row in reversed(store.history(trip)) if row["event"] == "主动停止")
                self.assertTrue(stop["detail"]["stale_revision"])
            finally:
                store.close()

    def test_preview_snapshot_runs_planner_and_auditor_without_store_writes(self):
        with TemporaryDirectory(prefix="campus-preview-test-") as directory:
            root = Path(directory)
            campus = json.loads(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"))
            campus_path = root / "campus.json"
            campus_path.write_text(json.dumps(campus), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                prepared = store.prepare_trip("2026-12-03", "教学楼A", 705, [], [])
                result = preview_snapshot(prepared)

                self.assertEqual(result["status"], "ok")
                self.assertGreater(result["metrics"]["tool_calls"], 0)
                self.assertEqual(store.list_trips(), [])
            finally:
                store.close()

    def test_update_during_audit_prevents_stale_candidate_delivery(self):
        with TemporaryDirectory(prefix="campus-workflow-test-") as directory:
            root = Path(directory)
            campus = json.loads(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"))
            campus_path = root / "campus.json"
            campus_path.write_text(json.dumps(campus), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, ["lunch", "print"], ["parcel"])

                def call_tool(name, context, candidate=None, *, timeout=4):
                    if name == "plan":
                        store.update(trip, "教学楼A", 706, [], {})
                        return {"status": "ok", "arrival": 760, "stops": [], "skipped": [], "advice": []}
                    return []

                with patch("workflow.call_tool", side_effect=call_tool):
                    result = run_trip(store, trip)

                self.assertEqual(result["status"], "handoff")
                self.assertIn("行程信息已更新", result["reason"])
                events = [entry["event"] for entry in store.history(trip)]
                self.assertNotIn("交付", events)
                self.assertEqual(events[-1], "转人工")
            finally:
                store.close()


if __name__ == "__main__":
    unittest.main()
