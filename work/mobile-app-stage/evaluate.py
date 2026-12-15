"""在临时个人数据库上复现固定案例。运行 python evaluate.py --out evidence"""

import argparse
from copy import deepcopy
from datetime import datetime, timezone
import json
import os
from pathlib import Path
from statistics import mean, median
import subprocess
import sys
from tempfile import TemporaryDirectory
from time import perf_counter

from memory import Store
from routes import audit
from sandbox import call_tool
from workflow import run_trip
from intent import request_chat_json, redact_secrets


HERE = Path(__file__).resolve().parent
MINUTE = "当天零时后的分钟数；760=12:40，755=12:35，770=12:50"


def save_json(path, obj):
    path.write_text(json.dumps(obj, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")


def judge(snapshot, result, expected):
    """计分阶段重新读取原始事实；把手算标准答案和逐站复核结果同时保留。"""
    errors = list(audit(snapshot, result))
    result = result if isinstance(result, dict) else {}
    stops = result.get("stops")
    if not isinstance(stops, list):
        errors.append("候选站点必须是对象数组。")
    elif any(not isinstance(stop, dict) or not isinstance(stop.get("id"), str) for stop in stops):
        errors.append("候选站点必须包含字符串事项编号。")
    ids = [stop["id"] for stop in stops
           if isinstance(stops, list) and isinstance(stop, dict) and isinstance(stop.get("id"), str)] \
        if isinstance(stops, list) else []
    skipped = result.get("skipped")
    if not isinstance(skipped, list) or not all(isinstance(item, str) for item in skipped):
        errors.append("暂缓事项必须是字符串数组。")
        skipped = []
    advice = result.get("advice")
    if not isinstance(advice, list) or not all(isinstance(item, str) for item in advice):
        errors.append("建议必须是字符串数组。")
        advice = []
    checks = {
        "status": result.get("status") == expected["status"],
        "arrival": result.get("arrival") == expected["arrival"],
        "order": ids == expected["order"],
        "skipped": sorted(skipped) == sorted(expected["skipped"]),
        "audit": not errors,
    }
    if expected.get("decision_times"):
        checks["decision_times"] = all(t in " ".join(advice) for t in expected["decision_times"])
    optional = {t["id"] for t in snapshot["tasks"] if not t["required"]}
    return {"passed": all(checks.values()), "checks": checks, "audit_errors": errors,
            "feasible_optional_count": len(set(ids) & optional) if not errors else 0}


def single_llm(base_input):
    """Two-call single-agent baseline using the same configured model endpoint."""
    schema = ('严格 JSON 对象，字段为 status（"ok" 或 "handoff"）、reason（字符串）、arrival（整数或 null）、'
              'stops（对象数组，每项含 id 字符串、place 字符串、arrival/begin/end 整数）、'
              'skipped（字符串数组）、advice（字符串数组）。')
    rules = ("依据输入事实独立规划，不使用工具结果。edges 是双向步行边，任务字段包括 opens、closes、queue、service、"
             "required、priority。路线须计入步行时间、开放时间、排队和办理时长，并在 deadline 前抵达目标。"
             "保留必办任务，无法安全规划时 status 使用 handoff 并在 skipped 保留未安排任务编号。")
    metrics = {"elapsed_ms": 0, "tool_calls": 0, "model_calls": 0, "prompt_tokens": 0,
               "completion_tokens": 0, "cost": 0}

    def request_valid(prompt, payload):
        for attempt in range(2):
            try:
                metrics["model_calls"] += 1
                value, meta = request_chat_json(prompt, payload, timeout=45, max_tokens=512)
                if not isinstance(value, dict) or not isinstance(value.get("status"), str):
                    raise ValueError("行程 JSON 缺少合法字段")
                metrics["prompt_tokens"] += meta["prompt_tokens"]
                metrics["completion_tokens"] += meta["completion_tokens"]
                metrics["cost"] += meta["cost_usd"]
                metrics["elapsed_ms"] += meta["latency_ms"]
                return value
            except Exception:
                if attempt == 0:
                    prompt = "修复上一条响应并严格输出完整 JSON。" + schema
                    payload = {"original_input": payload, "format_error": "输出无法解析或缺少必需字段"}
        return None

    draft = request_valid(f"你是单智能体校园路线规划器。{rules} 输出完整行程。{schema}", {"base_input": base_input})
    if draft is None:
        revised = None
    else:
        revised = request_valid(f"你是单智能体。自检草稿及全部约束，必要时修正。{rules} {schema}",
                                {"base_input": base_input, "draft": draft})
    if revised is None:
        revised = {"status": "handoff", "reason": "模型未能输出可解析的行程 JSON。", "arrival": None,
                   "stops": [], "skipped": [task["id"] for task in base_input.get("tasks", [])], "advice": []}
    metrics["cost"] = round(metrics["cost"], 6)
    return revised, metrics


def paired_case(store, trip, case, scenario, expected, fault=None, llm=False, logs=None, run_number=1):
    snapshot = store.snapshot(trip)
    base_input = deepcopy(snapshot)
    if fault == "omit_queue":
        for task in base_input["tasks"]:
            task["queue"] = 0

    began = perf_counter()
    baseline = call_tool("plan", base_input)
    baseline_metrics = {"elapsed_ms": round((perf_counter() - began) * 1000, 2),
                        "tool_calls": 1, "model_calls": 0, "cost": 0, "rounds": 1}
    full = run_trip(store, trip, fault=fault)
    row = {"id": case, "scenario": scenario, "task_id": trip, "input": snapshot,
           "fault": fault, "expected": expected}
    for group, result, metrics in [("workflow", full, full["metrics"]),
                                   ("script", baseline, baseline_metrics)]:
        actual = {k: result[k] for k in ("status", "reason", "arrival", "stops", "skipped", "advice")}
        row[group] = {"actual": actual, "quality": judge(snapshot, actual, expected), "metrics": metrics}
    if llm:
        llm_task_id = f"llm:{case}:{run_number}"
        with TemporaryDirectory(prefix="campus-llm-workflow-") as directory:
            llm_store = Store(Path(directory) / "llm.sqlite", HERE / "campus.json")
            try:
                source_trip = store._load(trip)
                source_tasks = source_trip["all_tasks"]
                required = [task["id"] for task in source_tasks if task["required"]]
                optional = [task["id"] for task in source_tasks if not task["required"]]
                llm_trip = llm_store.start(snapshot["date"], snapshot["start"], snapshot["now"], required, optional,
                                           goal=snapshot["goal"], class_time=snapshot["deadline"] + snapshot["buffer"],
                                           buffer=snapshot["buffer"])
                queues = {task["id"]: task["queue"] for task in snapshot["tasks"]}
                if queues or snapshot["done"]:
                    llm_store.update(llm_trip, snapshot["start"], snapshot["now"], snapshot["done"], queues)
                model_result = run_trip(llm_store, llm_trip, fault=fault, mode="llm-role")
                llm_store.close_trip(llm_trip)
                if logs is not None:
                    logs[llm_task_id] = llm_store.history(llm_trip)
            finally:
                llm_store.close()
        actual = {k: model_result[k] for k in ("status", "reason", "arrival", "stops", "skipped", "advice")}
        row["llm_task_id"] = llm_task_id
        row["llm_workflow"] = {"actual": actual, "quality": judge(snapshot, actual, expected), "metrics": model_result["metrics"]}
        single_result, single_metrics = single_llm(base_input)
        single_actual = {k: single_result.get(k) for k in ("status", "reason", "arrival", "stops", "skipped", "advice")}
        row["single_llm"] = {"actual": single_actual, "quality": judge(snapshot, single_actual, expected), "metrics": single_metrics}
    return row


def summary(rows, group):
    outputs = [row[group] for row in rows if group in row]
    if not outputs:
        raise ValueError(f"没有可汇总的 {group} 评测结果。")
    metrics = [output["metrics"] for output in outputs]
    quality = [output["quality"] for output in outputs]
    passed = sum(item["passed"] for item in quality)
    return {"passed": passed, "total": len(outputs), "success_rate": passed / len(outputs),
            "audit_error_messages": sum(len(item["audit_errors"]) for item in quality),
            "feasible_optional_count": sum(item["feasible_optional_count"] for item in quality),
            "mean_elapsed_ms": round(mean(m["elapsed_ms"] for m in metrics), 2),
            "tool_calls": sum(m["tool_calls"] for m in metrics),
            "model_calls": sum(m["model_calls"] for m in metrics),
            "prompt_tokens": sum(m.get("prompt_tokens", 0) for m in metrics),
            "completion_tokens": sum(m.get("completion_tokens", 0) for m in metrics),
            "api_cost": round(sum(m["cost"] for m in metrics), 6),
            "api_cost_unit_prices_usd_per_million": {"input": 0.27, "output": 1.10}}


def stability_summary(run_summaries, group):
    if not run_summaries:
        raise ValueError("至少需要一次评测运行。")
    runs = [row[group] for row in run_summaries]
    success_rates = [row["success_rate"] for row in runs]
    elapsed = [row["mean_elapsed_ms"] for row in runs]
    return {
        "run_count": len(runs),
        "success_rate_min": min(success_rates),
        "success_rate_max": max(success_rates),
        "mean_elapsed_median_ms": round(median(elapsed), 2),
        "mean_elapsed_min_ms": round(min(elapsed), 2),
        "mean_elapsed_max_ms": round(max(elapsed), 2),
    }


def explain_transitions(trip, logs, expected):
    events = [entry["event"] for entry in logs[trip]]
    selected = [name for name in events if name in expected]
    return {"task_id": trip, "expected": expected, "actual": selected, "passed": selected == expected}


def noon(store, required=("lunch", "print"), optional=("parcel",)):
    return store.start("2026-12-02", "教学楼A", 705, list(required), list(optional))


def experiment(db_path, llm=False, run_number=1):
    rows, logs = [], {}
    campus = HERE / "campus.json"
    expected_delay = {"status": "ok", "arrival": 755, "order": [], "skipped": ["parcel"],
                      "decision_times": ["12:42", "12:37"]}
    store = Store(db_path, campus)
    try:
        trip = noon(store)
        rows.append(paired_case(store, trip, "normal", "11:45 出发，午饭打印必办，取件可选。",
                                {"status": "ok", "arrival": 760, "order": ["lunch", "print", "parcel"],
                                 "skipped": []}, llm=llm, logs=logs, run_number=run_number))
        store.update(trip, "驿站", 747, ["lunch", "print"], {"parcel": 20})
        rows.append(paired_case(store, trip, "delay", "12:27 已完成午饭打印；驿站需再排队 20 分钟。",
                                expected_delay, llm=llm, logs=logs, run_number=run_number))
        store.close_trip(trip, carry=["parcel"])
        logs[trip] = store.history(trip)
        store.set_buffer(15)
    finally:
        store.close()

    # 重启后，个人偏好和已确认的待办仍应可查；新行程的排队时长从校园资料读取。
    store = Store(db_path, campus)
    try:
        pending = store.pending()
        next_trip = store.start("2026-12-03", "教学楼A", 705, [], [item["id"] for item in pending])
        tomorrow = store.snapshot(next_trip)
        memory_actual = {"pending": [item["id"] for item in pending], "deadline": tomorrow["deadline"],
                         "done": tomorrow["done"], "queues": {t["id"]: t["queue"] for t in tomorrow["tasks"]},
                         "schedule_source": tomorrow["sources"]["schedule"]}
        memory_expected = {"pending": ["parcel"], "deadline": 765, "done": [], "queues": {"parcel": 0},
                           "schedule_source": "示例秋季学期课表"}
        memory = {"id": "memory", "task_id": next_trip,
                  "input": "前一天确认延期取件、记录排队 20 分钟，保存个人提前量 15 分钟；关闭 SQLite 后重启。",
                  "check": "逐项比较次日待办、课表来源、个人提前量换算的截止时间、已完成项和排队时长。",
                  "expected": memory_expected, "actual": memory_actual, "passed": memory_actual == memory_expected}
        store.close_trip(next_trip)
        logs[next_trip] = store.history(next_trip)
        store.set_buffer(10)

        blocked = noon(store, ("parcel",), ())
        store.update(blocked, "驿站", 747, [], {"parcel": 20})
        rows.append(paired_case(store, blocked, "infeasible", "12:27 到驿站，取件必办；12:50 前抵达教室。",
                                {"status": "handoff", "arrival": None, "order": [], "skipped": ["parcel"]},
                                llm=llm, logs=logs, run_number=run_number))
        store.close_trip(blocked)
        logs[blocked] = store.history(blocked)

        failure = noon(store)
        store.update(failure, "驿站", 747, ["lunch", "print"], {"parcel": 20})
        rows.append(paired_case(store, failure, "planner_fault",
                                "两组首次规划都注入相同故障：忽略已知排队时间。",
                                expected_delay, "omit_queue", llm=llm, logs=logs, run_number=run_number))
        store.close_trip(failure)
        logs[failure] = store.history(failure)
    finally:
        store.close()
    return rows, memory, logs


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=HERE / "evidence", help="报告与日志目录")
    parser.add_argument("--runs", type=int, default=1, help="固定案例重复次数，范围 1 至 10")
    parser.add_argument("--llm", action="store_true", help="启用四角色与单智能体同预算模型评测")
    parser.add_argument("--llm-runs", type=int, help="模型评测重复次数，默认等于 --runs")
    args = parser.parse_args()
    if not 1 <= args.runs <= 10:
        parser.error("--runs 必须在 1 至 10 之间。")
    llm_runs = args.llm_runs if args.llm_runs is not None else args.runs
    if not 1 <= llm_runs <= 10:
        parser.error("--llm-runs 必须在 1 至 10 之间。")
    out = args.out
    out.mkdir(exist_ok=True, parents=True)
    cases, memories, logs, run_summaries, isolation_output = [], [], {}, [], []
    isolation_results = []
    if args.llm and llm_runs > args.runs:
        parser.error("--llm-runs 不能大于 --runs")
    for run_number in range(1, args.runs + 1):
        with TemporaryDirectory(prefix="campus-evaluation-") as directory:
            run_cases, memory, run_logs = experiment(Path(directory) / "personal.sqlite",
                                                       llm=args.llm and run_number <= llm_runs,
                                                       run_number=run_number)
        for case in run_cases:
            case["run"] = run_number
        memory["run"] = run_number
        cases.extend(run_cases)
        memories.append(memory)
        logs.update(run_logs)
        groups = ("workflow", "llm_workflow", "single_llm", "script") if args.llm and run_number <= llm_runs else ("workflow", "script")
        run_summary = {group: summary(run_cases, group) for group in groups}
        run_summaries.append(run_summary)

        isolation = subprocess.run(
            [sys.executable, "-B", "test_sandbox.py", "-v"], cwd=HERE, stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT, env={**os.environ, "PYTHONIOENCODING": "utf-8"},
            encoding="utf-8", timeout=30, check=False,
        )
        isolation_results.append(isolation.returncode == 0)
        isolation_output.append(f"=== RUN {run_number} ===\n{isolation.stdout}")

    isolation_passed = all(isolation_results)
    sandbox_case = {
        "id": "isolation", "runs": args.runs,
        "input": "仓内可信测试夹具单独发起越界读取、套接字创建、Job Object 资源限制和慢工具调用。",
        "expected": "阻断文件及网络访问，限制 Windows worker 的活动进程、内存和 CPU；超时后终止并回收进程。",
        "check": "每次运行都通过 test_sandbox.py 的隔离断言；所有退出码为 0 表示通过。",
        "actual_exit_codes": [0 if passed else 1 for passed in isolation_results],
        "passed": isolation_passed, "transcript": "isolation.txt",
    }
    groups = ("workflow", "llm_workflow", "single_llm", "script") if args.llm else ("workflow", "script")
    totals = {k: summary(cases, k) for k in groups}
    stability = {group: stability_summary([item for item in run_summaries if group in item], group) for group in groups}
    by_id = {case["id"]: case["task_id"] for case in cases}
    cooperation = {
        "rework": explain_transitions(by_id["planner_fault"], logs,
                                      ["审核退回", "要求返工", "审核通过", "交付", "关闭"]),
        "handoff": explain_transitions(by_id["infeasible"], logs, ["转人工", "关闭"]),
    }
    llm_cooperation = {}
    if args.llm:
        llm_by_case = {case["id"]: case.get("llm_task_id") for case in cases if case.get("llm_task_id")}
        llm_cooperation = {
            "rework": explain_transitions(llm_by_case["planner_fault"], logs,
                                          ["审核退回", "要求返工", "审核通过", "交付", "关闭"]),
            "handoff": explain_transitions(llm_by_case["infeasible"], logs, ["转人工", "关闭"]),
        }
    ok = (totals["workflow"]["passed"] == len(cases) and all(item["passed"] for item in memories)
          and sandbox_case["passed"]
          and all(record["passed"] for record in cooperation.values())
          and (not args.llm or totals["llm_workflow"]["passed"] == totals["llm_workflow"]["total"])
          and all(record["passed"] for record in llm_cooperation.values()))
    report = {
        "generated_at_utc": datetime.now(timezone.utc).isoformat(), "passed": ok,
        "data_source": "campus.json（虚构校园固定数据）", "time_format": MINUTE,
        "design": "四个成对的路线案例用相同事实和固定答案。脚本直接调用一次同一规划工具；工作流另行审核、返工。两组用同一独立审核规则与手算答案计分，计分在被测过程外进行。",
        "scope": f"桌面离线测试，固定成对案例重复 {args.runs} 次。耗时含子进程开销；工具调用计数仅算发给工具代理的请求。零模型调用及零 API 费用不含电脑本地运行成本。虚构校园样本只展示行为，无法估计真实校园成功概率。",
        "score_rule": "状态、到达时刻、站点顺序、跳过事项、指定决策时刻均须匹配且独立审核无误。正确转交人工视为通过。feasible_optional_count 仅统计复核可行交付中的可选事项。",
        "run_count": args.runs, "paired_summary": totals, "stability": stability,
        "run_summaries": run_summaries, "paired_cases": cases,
        "other_checks": [*memories, sandbox_case], "workflow_transitions": cooperation,
        "llm_workflow_transitions": llm_cooperation,
        "full_task_log": "task-log.json",
    }
    save_json(out / "task-log.json", redact_secrets(logs))
    (out / "isolation.txt").write_text("\n".join(isolation_output), encoding="utf-8")
    save_json(out / "report.json", report)
    for group, result in totals.items():
        print(f"{group}: {result['passed']}/{result['total']}，均时 {result['mean_elapsed_ms']} ms，工具调用 {result['tool_calls']}")
        print(f"  每轮均时中位数 {stability[group]['mean_elapsed_median_ms']} ms，"
              f"范围 {stability[group]['mean_elapsed_min_ms']}-{stability[group]['mean_elapsed_max_ms']} ms")
    print(f"跨日记忆 {all(item['passed'] for item in memories)}，隔离 {sandbox_case['passed']}，证据目录 {out}")
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
