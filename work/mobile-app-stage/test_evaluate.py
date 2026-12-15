import unittest
from pathlib import Path
import json
from tempfile import TemporaryDirectory
from unittest.mock import patch

from evaluate import judge, main, paired_case, single_llm, stability_summary, summary
from memory import Store


class EvaluationStabilityTests(unittest.TestCase):
    def test_stability_summary_reports_rate_and_latency_range(self):
        runs = [
            {"workflow": {"success_rate": 1.0, "mean_elapsed_ms": 100}},
            {"workflow": {"success_rate": 0.75, "mean_elapsed_ms": 180}},
            {"workflow": {"success_rate": 1.0, "mean_elapsed_ms": 120}},
        ]
        self.assertEqual(stability_summary(runs, "workflow"), {
            "run_count": 3,
            "success_rate_min": 0.75,
            "success_rate_max": 1.0,
            "mean_elapsed_median_ms": 120,
            "mean_elapsed_min_ms": 100,
            "mean_elapsed_max_ms": 180,
        })

    def test_stability_summary_rejects_no_runs(self):
        with self.assertRaises(ValueError):
            stability_summary([], "workflow")

    def test_single_llm_repairs_a_malformed_first_response_with_complete_schema(self):
        snapshot = {"edges": [], "tasks": [], "deadline": 800}
        valid = {"status": "handoff", "reason": "manual", "arrival": None, "stops": [], "skipped": [], "advice": []}
        responses = [ValueError("bad json"), (valid, {"latency_ms": 2, "prompt_tokens": 3, "completion_tokens": 4, "cost_usd": 0.1}),
                     (valid, {"latency_ms": 2, "prompt_tokens": 3, "completion_tokens": 4, "cost_usd": 0.1})]
        prompts = []
        def request(prompt, payload, **kwargs):
            prompts.append(prompt)
            response = responses.pop(0)
            if isinstance(response, Exception):
                raise response
            return response
        with patch("evaluate.request_chat_json", side_effect=request):
            result, metrics = single_llm(snapshot)
        self.assertEqual(result, valid)
        self.assertEqual(metrics["model_calls"], 3)
        self.assertIn("id 字符串", prompts[1])
        self.assertIn("双向步行边", prompts[0])
        self.assertNotIn("plan 工具结果", " ".join(prompts))

    def test_judge_handles_malformed_stop_and_string_list_fields(self):
        with TemporaryDirectory(prefix="campus-evaluate-malformed-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, ["lunch"], [])
                snapshot = store.snapshot(trip)
                result = {"status": "ok", "arrival": 760, "stops": [{"place": "食堂"}],
                          "skipped": [7], "advice": [None]}
                quality = judge(snapshot, result, {"status": "ok", "arrival": 760, "order": [], "skipped": []})
                self.assertFalse(quality["passed"])
                self.assertFalse(quality["checks"]["audit"])
                self.assertTrue(quality["audit_errors"])
            finally:
                store.close()

    def test_summary_only_counts_rows_with_requested_group(self):
        rows = [
            {"llm_workflow": {"quality": {"passed": True, "audit_errors": [], "feasible_optional_count": 1},
                              "metrics": {"elapsed_ms": 10, "tool_calls": 1, "model_calls": 2, "cost": 0}}},
            {"workflow": {"quality": {"passed": True, "audit_errors": [], "feasible_optional_count": 1},
                           "metrics": {"elapsed_ms": 8, "tool_calls": 1, "model_calls": 0, "cost": 0}}},
        ]
        result = summary(rows, "llm_workflow")
        self.assertEqual((result["total"], result["passed"], result["success_rate"]), (1, 1, 1.0))
        self.assertEqual(stability_summary([{"llm_workflow": result}], "llm_workflow")["run_count"], 1)

    def test_paired_case_uses_an_independent_trip_for_llm_workflow(self):
        with TemporaryDirectory(prefix="campus-evaluate-isolation-") as directory:
            root = Path(directory)
            campus_path = root / "campus.json"
            campus_path.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "personal.sqlite", campus_path)
            try:
                trip = store.start("2026-12-02", "教学楼A", 705, ["lunch", "print"], ["parcel"])
                store.update(trip, "驿站", 747, ["lunch", "print"], {"parcel": 20})
                calls = []
                result = {"status": "ok", "reason": "ok", "arrival": 760, "stops": [], "skipped": [], "advice": [],
                          "metrics": {"elapsed_ms": 1, "tool_calls": 0, "model_calls": 0, "cost": 0}}
                def run(mock_store, mock_trip, **kwargs):
                    calls.append((mock_store, mock_trip, kwargs.get("mode", "rules"), mock_store.snapshot(mock_trip)))
                    return result
                logs = {}
                with patch("evaluate.call_tool", return_value=result), patch("evaluate.run_trip", side_effect=run), \
                        patch("evaluate.single_llm", return_value=(result, result["metrics"])):
                    paired_case(store, trip, "normal", "test", {"status": "ok", "arrival": 760, "order": [], "skipped": []},
                                llm=True, logs=logs)
                self.assertIsNot(calls[0][0], calls[1][0])
                self.assertNotEqual(calls[0][1], calls[1][1])
                self.assertEqual(calls[1][2], "llm-role")
                self.assertEqual(calls[1][3]["done"], ["lunch", "print"])
                self.assertEqual(calls[1][3]["tasks"][0]["queue"], 20)
                self.assertIn("llm:normal:1", logs)
            finally:
                store.close()

    def test_llm_runs_below_runs_produces_partial_model_summaries(self):
        cases_by_run = {1: ["normal", "delay", "infeasible", "planner_fault"],
                        2: ["normal", "delay", "infeasible", "planner_fault"]}
        def fake_experiment(db_path, *, llm, run_number):
            rows, logs = [], {}
            metric = {"elapsed_ms": 1, "tool_calls": 1, "model_calls": 0, "cost": 0}
            quality = {"passed": True, "audit_errors": [], "feasible_optional_count": 0}
            for case_id in cases_by_run[run_number]:
                task_id = f"{case_id}-{run_number}"
                row = {"id": case_id, "task_id": task_id,
                       "workflow": {"quality": quality, "metrics": metric},
                       "script": {"quality": quality, "metrics": metric}}
                workflow_events = (["审核退回", "要求返工", "审核通过", "交付", "关闭"] if case_id == "planner_fault"
                                   else ["转人工", "关闭"] if case_id == "infeasible" else [])
                logs[task_id] = [{"event": event} for event in workflow_events]
                if llm:
                    llm_id = f"llm:{case_id}:{run_number}"
                    row["llm_task_id"] = llm_id
                    row["llm_workflow"] = {"quality": quality, "metrics": metric}
                    row["single_llm"] = {"quality": quality, "metrics": metric}
                    logs[llm_id] = [{"event": event} for event in workflow_events]
                rows.append(row)
            memory = {"passed": True, "id": "memory", "task_id": f"memory-{run_number}"}
            return rows, memory, logs

        with TemporaryDirectory(prefix="campus-evaluate-cli-") as directory:
            output = Path(directory) / "out"
            isolation = type("Isolation", (), {"returncode": 0, "stdout": "ok"})()
            args = ["evaluate.py", "--out", str(output), "--runs", "2", "--llm", "--llm-runs", "1"]
            with patch("evaluate.sys.argv", args), patch("evaluate.experiment", side_effect=fake_experiment), \
                    patch("evaluate.subprocess.run", return_value=isolation):
                self.assertEqual(main(), 0)
            report = json.loads((output / "report.json").read_text(encoding="utf-8"))
            self.assertEqual(report["paired_summary"]["workflow"]["total"], 8)
            self.assertEqual(report["paired_summary"]["llm_workflow"]["total"], 4)
            self.assertEqual(report["stability"]["llm_workflow"]["run_count"], 1)
            self.assertTrue(report["llm_workflow_transitions"]["rework"]["passed"])


if __name__ == "__main__":
    unittest.main()
