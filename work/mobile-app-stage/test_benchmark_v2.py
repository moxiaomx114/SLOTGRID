import ast
from collections import Counter
from datetime import date as _RealDate
import hashlib
import json
import os
import re
import unittest
from pathlib import Path
from unittest.mock import patch

import benchmark_v2


# The legacy multi-agent Stub fixture uses 2026-12-14 as its deterministic
# request date. Keep that fixture stable when the suite is run on a later
# calendar day without changing production date handling.
import multi_agent_v2 as _multi_agent_v2


class _FixtureDate(_RealDate):
    @classmethod
    def today(cls):
        return cls(2026, 12, 14)


_multi_agent_v2.date = _FixtureDate


HERE = Path(__file__).resolve().parent
JLU_NODES = {
    "李四光楼", "李四光实验楼", "第三教学楼", "敬信教学楼", "经信教学楼",
    "逸夫教学楼", "体育场", "鼎新图书馆", "莘子园食堂", "湖畔餐厅",
    "经信文印店", "南苑菜鸟驿站",
}


class BenchmarkV2Tests(unittest.TestCase):
    def test_fixture_is_real_jlu_executable_and_deidentified(self):
        path = HERE / "fixtures" / "jlu_18_benchmark_cases.json"
        cases = json.loads(path.read_text(encoding="utf-8"))
        self.assertEqual(len(cases), 18)
        self.assertEqual(Counter(case["category"] for case in cases), {
            "normal": 6, "boundary_invalid": 4,
            "fault_collab": 4, "isolation_security": 4,
        })
        self.assertEqual({case["category"] for case in cases}, {
            "normal", "boundary_invalid", "fault_collab", "isolation_security"
        })
        self.assertTrue(all(case.get("engine") for case in cases))
        raw = path.read_text(encoding="utf-8")
        self.assertNotIn("deidentified task", raw)
        self.assertNotIn("deidentified building", raw)
        self.assertNotRegex(raw, r"sk-[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}")
        self.assertTrue(all(node in raw for node in JLU_NODES))
        self.assertNotRegex(raw, r"[A-Za-z]:\\Users\\|/Users/")

    def test_source_has_independent_judge_and_no_expected_model_leak(self):
        source = (HERE / "benchmark_v2.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        real_arm = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "_real_arm")
        body = ast.get_source_segment(source, real_arm)
        self.assertNotIn("expected", body)
        execute_arm = next(node for node in tree.body if isinstance(node, ast.FunctionDef) and node.name == "_execute_arm")
        execute_body = ast.get_source_segment(source, execute_arm)
        self.assertNotIn("expected", execute_body)
        self.assertNotIn("case", [argument.arg for argument in execute_arm.args.args])
        for name in ("_single_dispatch", "_dispatch", "_trip_multi", "_script_dispatch"):
            function = next(node for node in tree.body
                            if isinstance(node, ast.FunctionDef) and node.name == name)
            self.assertNotIn("expected", ast.get_source_segment(source, function))
        self.assertIn('_real_arm(case["engine"], case["input"]', source)
        self.assertIn('_execute_arm(case["engine"], case["input"]', source)
        self.assertIn("def judge_case", source)
        self.assertNotIn("case[\"id\"] in {", source)
        self.assertNotIn('"actual":{"outcome":expected', source)

    def test_real_model_defaults_and_transient_failures_are_reported_safely(self):
        observed = {}

        def fake_request(_prompt, _payload, **_options):
            observed["url"] = os.environ.get("CAMPUS_LLM_URL")
            observed["model"] = os.environ.get("CAMPUS_LLM_MODEL")
            return {"ok": True}, {"prompt_tokens": 1, "completion_tokens": 1}

        with patch.dict(os.environ, {"CAMPUS_LLM_URL": "", "CAMPUS_LLM_MODEL": ""}, clear=False):
            with patch.object(benchmark_v2, "request_chat_json", fake_request):
                benchmark_v2._model_request("system", {"input": "safe"}, timeout=1, max_tokens=8)
        self.assertEqual(observed["url"], "https://api.deepseek.com/chat/completions")
        self.assertEqual(observed["model"], "deepseek-chat")
        with patch.dict(os.environ, {"CAMPUS_LLM_URL": "https://api.deepseek.com",
                                     "CAMPUS_LLM_MODEL": ""}, clear=False):
            with patch.object(benchmark_v2, "request_chat_json", fake_request):
                benchmark_v2._model_request("system", {"input": "safe"}, timeout=1, max_tokens=8)
        self.assertEqual(observed["url"], "https://api.deepseek.com/v1/chat/completions")
        self.assertEqual(observed["model"], "deepseek-chat")
        self.assertEqual(benchmark_v2._model_error_reason(ValueError("model service returned HTTP 429")),
                         "model_http_429")
        self.assertEqual(benchmark_v2._model_error_reason(TimeoutError("request timeout")),
                         "model_timeout")
        self.assertEqual(benchmark_v2._model_error_reason(OSError("network unavailable")),
                         "model_network_error")

    def test_single_agent_trip_counts_actual_model_usage_without_fixture_answers(self):
        case = next(item for item in benchmark_v2._load_cases()
                    if item["id"] == "normal-01")
        requests = []

        def fake_request(prompt, payload, **_options):
            requests.append({"prompt": prompt, "payload": payload})
            return ({"status": "handoff", "reason": "needs review", "arrival": None,
                     "stops": [], "skipped": [], "advice": []},
                    {"model": "test-model", "latency_ms": 1.0, "prompt_tokens": 10,
                     "completion_tokens": 5, "cost_usd": 0.0001})

        with patch.dict(os.environ, {"CAMPUS_LLM_API_KEY": "test-key",
                                     "CAMPUS_LLM_URL": "", "CAMPUS_LLM_MODEL": ""}, clear=False):
            with patch.object(benchmark_v2, "request_chat_json", fake_request):
                output = benchmark_v2._single_trip(case["input"], mode="real")
        self.assertEqual(output["status"], "available")
        self.assertEqual(output["modelCalls"], 2)
        self.assertEqual(output["promptTokens"], 20)
        self.assertEqual(output["completionTokens"], 10)
        self.assertAlmostEqual(output["estimatedCostUsd"], 0.0002)
        self.assertEqual(len(requests), 2)
        self.assertTrue(all("expected" not in json.dumps(item, ensure_ascii=False)
                            for item in requests))

    def test_offline_suite_executes_three_arms_with_real_elapsed_and_transparent_llm_skip(self):
        result = benchmark_v2.run_benchmark_suite(mode="offline")
        self.assertEqual(result["caseCount"], 18)
        self.assertEqual(result["armSummary"]["totalArms"], 3)
        self.assertEqual(result["baselineComparison"]["single_agent"]["reason"], "offline_mode_llm_skipped")
        self.assertEqual(result["armSummary"]["unavailableArms"], ["single_agent"])
        self.assertEqual(result["costBenefitAnalysis"]["timeoutSecondsPerArmCase"], 30)
        self.assertEqual(result["costBenefitAnalysis"]["maxModelCallsPerArmCase"], 6)
        self.assertFalse(result["armSummary"]["allArmsAvailable"])
        for case in result["cases"]:
            self.assertIn(case["arms"]["script"]["status"], {"available", "unavailable"})
            self.assertIn(case["arms"]["multi_agent"]["status"], {"available", "unavailable"})
            self.assertGreater(case["arms"]["script"].get("elapsedMs") or 0, 0)
            self.assertGreater(case["arms"]["multi_agent"].get("elapsedMs") or 0, 0)
        self.assertTrue(any(case["arms"]["script"].get("execution") for case in result["cases"]))
        self.assertTrue(any(case["arms"]["multi_agent"].get("execution") for case in result["cases"]))

    def test_fault_rework_and_online_task_are_judged_from_real_outputs(self):
        result = benchmark_v2.run_benchmark_suite(mode="offline")
        fault = next(case for case in result["cases"] if case["id"] == "fault-01")
        online = next(case for case in result["cases"] if case["id"] == "fault-04")
        commute = next(case for case in result["cases"] if case["id"] == "normal-06")
        unknown = next(case for case in result["cases"] if case["id"] == "boundary-03")
        closed = next(case for case in result["cases"] if case["id"] == "boundary-04")
        self.assertFalse(fault["arms"]["script"]["passed"])
        self.assertTrue(fault["arms"]["multi_agent"]["passed"])
        self.assertGreaterEqual(fault["arms"]["multi_agent"]["reworkCount"], 1)
        self.assertTrue(online["arms"]["multi_agent"]["passed"])
        self.assertFalse(online["arms"]["multi_agent"]["actual"].get("offlineRequired", True))
        self.assertFalse(commute["arms"]["script"]["passed"])
        self.assertTrue(commute["arms"]["multi_agent"]["passed"])
        unknown_codes = {item["code"] for item in unknown["arms"]["multi_agent"]["actual"]["audit"]["errors"]}
        closed_actual = closed["arms"]["multi_agent"]["actual"]
        closed_codes = {item["code"] for item in closed_actual["audit"]["errors"]}
        self.assertTrue({"UNKNOWN_NODE", "OFFLINE_NODE_REQUIRED"}.issubset(unknown_codes))
        self.assertFalse(closed["arms"]["script"]["passed"])
        self.assertTrue(closed["arms"]["multi_agent"]["passed"])
        self.assertTrue(
            "BUILDING_CLOSED" in closed_codes or len(closed_actual.get("blocks") or []) == 0
        )

    def test_security_redaction_and_sandbox_evidence_are_real(self):
        result = benchmark_v2.run_benchmark_suite(mode="offline")
        redaction = next(case for case in result["cases"] if case["id"] == "iso-02")
        actual = json.dumps(redaction["arms"]["multi_agent"].get("actual"), ensure_ascii=False)
        self.assertNotIn("runtime-demo-token", actual)
        self.assertEqual(redaction["arms"]["multi_agent"]["execution"]["engine"],
                         "multi_agent_v2.dispatch_agent")
        self.assertTrue(redaction["arms"]["multi_agent"]["actual"]["redactionVerified"])
        self.assertTrue(redaction["arms"]["multi_agent"]["passed"])
        self.assertFalse(redaction["arms"]["script"]["passed"])
        self.assertNotRegex(json.dumps(result, ensure_ascii=False), r"sk-[A-Za-z0-9_-]{10,}|Bearer\s+[A-Za-z0-9._~+/-]{16,}")
        probe = result["sandboxProbe"]
        self.assertIn(probe["activeBackend"], {"unavailable", "windows_restricted_job", "docker"})
        self.assertIn("osIsolationVerified", probe)
        self.assertEqual(set(probe["blocks"]), {"file_access", "command_network", "timeout_resource"})
        timeout_probe = probe["timeoutProbe"]
        self.assertIn(timeout_probe["status"], {"passed", "failed", "unavailable"})
        self.assertEqual(probe["blocks"]["timeout_resource"]["blocked"],
                         timeout_probe["status"] == "passed")
        if probe["activeBackend"] == "windows_restricted_job":
            self.assertEqual(timeout_probe["status"], "passed")
            self.assertTrue(timeout_probe["slowTaskStarted"])
            self.assertTrue(timeout_probe["jobTerminated"])
            self.assertTrue(timeout_probe["temporaryDirectoryCleaned"])
        sandbox_test = next(item for item in result["tests"] if item["name"] == "sandbox_three_blocks")
        if probe["activeBackend"] == "unavailable":
            self.assertEqual(sandbox_test["verificationStatus"], "unavailable")
            self.assertEqual(sandbox_test["status"], "pass" if probe["probeExecuted"] else "fail")
        else:
            self.assertEqual(sandbox_test["verificationStatus"],
                             "verified" if probe["osIsolationVerified"] else "failed")
        for case_id in ("iso-03", "iso-04"):
            case = next(item for item in result["cases"] if item["id"] == case_id)
            self.assertEqual(case["arms"]["script"]["execution"]["engine"],
                             "unisolated_host_security_baseline")
            self.assertTrue(case["arms"]["script"]["actual"]["hostBaselineExecuted"])
            for arm in ("script", "multi_agent"):
                if probe["activeBackend"] == "unavailable":
                    self.assertFalse(case["arms"][arm]["passed"])
                    reason = case["arms"][arm]["judge"]["reason"]
                    if arm == "script":
                        self.assertEqual(reason, "unisolated_host_baseline")
                    else:
                        self.assertEqual(reason, "sandbox_probe_unavailable")
        timeout_case = next(item for item in result["cases"] if item["id"] == "iso-04")
        self.assertEqual(timeout_case["arms"]["multi_agent"]["actual"]["timeoutProbe"]["timeoutSeconds"], 1)

    def test_evolution_hash_unchanged(self):
        self.assertEqual(hashlib.sha256((HERE / "evolution.py").read_bytes()).hexdigest(),
                         "ffb7cc12bacc502f81b9a35c168e714cb99458833f4f4b1573221d6eb663b884")


if __name__ == "__main__":
    unittest.main()
