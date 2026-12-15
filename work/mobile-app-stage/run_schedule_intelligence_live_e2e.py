# -*- coding: utf-8 -*-
"""吉林大学前卫南区（地探学院大一）智能课表解析与全周净空窗统筹 · 真实 DeepSeek API 全链路验收。

运行方式：
    python -B run_schedule_intelligence_live_e2e.py --out evidence-schedule-jlu-live
"""

from __future__ import annotations

import argparse
from contextlib import ExitStack
from datetime import datetime, timezone
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import ssl
from tempfile import TemporaryDirectory
from time import perf_counter

from intent import interpret, redact_secrets
from memory import Store
from routes import audit
from sync_runtime import SyncRuntime
from workflow import clock


HERE = Path(__file__).resolve().parent
JLU_CAMPUS = HERE / "campus_real_jlu_qianwei.json"
SECRET_RE = re.compile(
    r"sk-[A-Za-z0-9_-]{10,}|-----BEGIN (?:RSA )?PRIVATE KEY-----|(?i:Bearer\s+[A-Za-z0-9._~+/-]{16,})"
)

JLU_RAW_SCHEDULE_TEXT = """\
周一 1-2节 高等数学A(一) 经信F1阶
周一 3-4节 思想道德与法治 敬信F2阶
周一 5-6节 程序设计基础(C语言) 逸夫302
周一 7-8节 地球探测专业导论 李四光108
周二 1-2节 大学英语(一) 敬信F3阶
周二 3-4节 线性代数 经信F2阶
周二 5-6节 普通地质学 李四光201
周三 1-2节 高等数学A(一) 经信F1阶
周三 5-6节 普通地质学实验 李四光106
周四 5-6节 高等数学A(一)习题课 经信F1阶
周五 3-4节 普通地质学 李四光201
周五 5-6节 程序设计基础(上机) 逸夫405
"""


def assert_true(cond: bool, msg: str) -> None:
    if not cond:
        raise AssertionError(msg)


def verify_and_save_json(path: Path, payload: dict) -> None:
    cleaned = redact_secrets(payload)
    raw = json.dumps(cleaned, ensure_ascii=False, indent=2) + "\n"
    if SECRET_RE.search(raw):
        raise RuntimeError(f"Secret leak detected before writing {path.name}")
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(raw, encoding="utf-8")


def main() -> None:
    parser = argparse.ArgumentParser(description="智能课表与全周净空窗真实 DeepSeek API 端到端验收")
    parser.add_argument("--out", default=str(HERE / "evidence-schedule-jlu-live"))
    args = parser.parse_args()

    api_key = os.getenv("CAMPUS_LLM_API_KEY", "").strip()
    if not api_key:
        raise SystemExit("未检测到 CAMPUS_LLM_API_KEY，无法执行真实 DeepSeek API 验收。")
    os.environ.setdefault("CAMPUS_LLM_URL", "https://api.deepseek.com/chat/completions")
    os.environ.setdefault("CAMPUS_LLM_MODEL", "deepseek-chat")

    started = perf_counter()
    report_steps = []

    with TemporaryDirectory(prefix="jlu-schedule-live-") as tmp, ExitStack() as stack:
        tmp_dir = Path(tmp)
        campus_copy = tmp_dir / "campus.json"
        # 起点先载入前卫南区路网（清空原课表，验证完全靠 LLM 从教务原始文本无感导入！）
        base_jlu = json.loads(JLU_CAMPUS.read_text(encoding="utf-8"))
        base_jlu["schedule"] = []
        campus_copy.write_text(json.dumps(base_jlu, ensure_ascii=False, indent=2), encoding="utf-8")

        store = Store(tmp_dir / "personal.sqlite", campus_copy)
        stack.callback(store.close)

        # 构造一条跨日积压待办（周一未取成的快递）+ 一条学习微任务（鼎新图书馆复习 C 语言指针）
        t_seed = store.start(
            "2026-12-07", "敬信教学楼", 700,
            required=["lunch"], optional=["parcel"],
            goal="逸夫教学楼", class_time=810, buffer=10,
        )
        store.close_trip(t_seed, carry=["parcel"])
        study_id = store.add_learning_task("复习C语言指针", "鼎新图书馆", 10)

        runtime = SyncRuntime(
            store, tmp_dir / "sync",
            host="127.0.0.1", port=0, intent_handler=interpret,
        )
        runtime.start()
        stack.callback(runtime.stop)

        host_port = runtime.address.replace("https://", "")
        host_str, port_str = host_port.split(":")
        ssl_ctx = ssl._create_unverified_context()
        conn = http.client.HTTPSConnection(host_str, int(port_str), timeout=60, context=ssl_ctx)
        stack.callback(conn.close)

        def req(method: str, path: str, body=None, headers=None):
            h = dict(headers or {})
            payload = None
            if body is not None:
                h["Content-Type"] = "application/json"
                payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            conn.request(method, path, payload, h)
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8")
            return resp.status, json.loads(raw) if raw else {}, resp

        # 0. 本机引导票据换 Cookie + CSRF
        ticket = runtime.registry.issue_bootstrap_ticket()
        st, boot, resp_boot = req("POST", "/web/session/bootstrap", {"ticket": ticket}, {"Origin": runtime.address})
        assert_true(st == 200, f"bootstrap failed: {st} {boot}")
        cookie = resp_boot.getheader("Set-Cookie").split(";", 1)[0]
        csrf = boot["csrf_token"]
        authed = {"Cookie": cookie, "X-CSRF-Token": csrf, "Origin": runtime.address}

        # =====================================================================
        # Step 1: 真实 DeepSeek API 解析非结构化吉林大学前卫南区教务课表文本
        # =====================================================================
        t0 = perf_counter()
        st, parsed, _ = req("POST", "/web/api/schedule/parse", {
            "content": JLU_RAW_SCHEDULE_TEXT,
            "fmt": "text",
            "template_id": "jlu_standard",
            "valid_from": "2026-09-01",
            "valid_to": "2027-01-15",
            "use_llm": True,
        }, authed)
        assert_true(st == 200, f"parse failed: {st} {parsed}")
        assert_true(parsed["mode"] == "llm", f"预期走真实 LLM 解析，实际 mode={parsed['mode']} warnings={parsed.get('warnings')}")
        assert_true(len(parsed["draft_courses"]) == 12, f"预期解析出 12 门课，实际 {len(parsed['draft_courses'])}: {parsed}")
        assert_true(not parsed["unmapped_places"], f"存在未对齐楼栋: {parsed['unmapped_places']}")
        assert_true(not parsed["conflicts"], f"存在意外课程冲突: {parsed['conflicts']}")
        report_steps.append({
            "step": "1_llm_schedule_parse",
            "passed": True,
            "elapsed_ms": round((perf_counter() - t0) * 1000, 2),
            "mode": parsed["mode"],
            "course_count": len(parsed["draft_courses"]),
            "unmapped_places": parsed["unmapped_places"],
            "conflicts": parsed["conflicts"],
            "metadata": parsed.get("metadata"),
            "sample_courses": parsed["draft_courses"][:4],
        })

        # =====================================================================
        # Step 2: 确认原子落库课表 + 409 版本乐观锁防脏写验证
        # =====================================================================
        st, applied, _ = req("POST", "/web/api/schedule/apply", {
            "courses": parsed["draft_courses"],
            "expected_revision": 0,
        }, authed)
        assert_true(st == 200, f"apply failed: {st} {applied}")
        assert_true(applied["campus_revision"] == 1, f"revision 未递增: {applied['campus_revision']}")
        # 过期 revision 必须报 409
        st_409, _, _ = req("POST", "/web/api/schedule/apply", {
            "courses": parsed["draft_courses"],
            "expected_revision": 0,
        }, authed)
        assert_true(st_409 == 409, f"过期版本预期 409，实际 {st_409}")
        report_steps.append({
            "step": "2_atomic_apply_and_409_guard",
            "passed": True,
            "campus_revision": applied["campus_revision"],
            "stale_revision_status": st_409,
        })

        # =====================================================================
        # Step 3 & 4: 四级净空窗分析 + 跨日待办/微任务最佳配对 + 真实 DeepSeek 周体检简报
        # =====================================================================
        t0 = perf_counter()
        st, overview, _ = req("GET", "/web/api/schedule/analysis?date=2026-12-07&use_llm=true", headers=authed)
        assert_true(st == 200, f"analysis failed: {st} {overview}")
        analysis = overview["analysis"]
        recs = overview["recommendations"]
        diag = overview["diagnosis"]

        tiers = {w["tier"] for w in analysis["windows"]}
        assert_true({"tight", "golden", "deep"} <= tiers, f"空窗分级不全: {tiers}")
        assert_true(len(recs) >= 3, f"推荐槽位过少: {len(recs)}")
        assert_true(recs[0]["is_pending"] is True and recs[0]["task_id"] == "parcel",
                    f"跨日积压快递应排在推荐首位: {recs[:3]}")
        assert_true(any(r["task_id"] == study_id for r in recs), "缺少个人学习微任务推荐")
        assert_true(diag["mode"] == "llm", f"预期走真实 LLM 周体检，实际 mode={diag['mode']} warning={diag.get('warning')}")
        assert_true(diag["heavy_days"] == [1, 2], f"周一/周二满课高压日事实不符: {diag['heavy_days']}")
        report_steps.append({
            "step": "3_4_windows_recommendations_and_llm_diagnosis",
            "passed": True,
            "elapsed_ms": round((perf_counter() - t0) * 1000, 2),
            "window_count": len(analysis["windows"]),
            "tiers_observed": sorted(tiers),
            "daily_stats": analysis["daily_stats"],
            "top_3_recommendations": recs[:3],
            "diagnosis": diag,
        })

        # =====================================================================
        # Step 5: 点空窗/推荐卡一键排程闭环 -> 走真实 DeepSeek 四角色规划并 0 错交付
        # =====================================================================
        top_rec = recs[0]
        pf = top_rec["prefill_trip"]
        st, created, _ = req("POST", "/web/api/trips", {
            "date": pf["date"],
            "start": pf["start"],
            "now": pf["now"],
            "goal": pf["goal"],
            "class_time": pf["class_time"],
            "buffer": pf["buffer"],
            "required": pf["recommended_required"],
            "optional": pf["recommended_optional"],
        }, authed)
        assert_true(st == 201, f"一键从推荐卡新建行程失败: {st} {created}")
        trip_id = created["active_trip"]["snapshot"]["trip_id"]
        t0 = perf_counter()
        st, replan, _ = req("POST", f"/web/api/trips/{trip_id}/replan", {
            "expected_revision": 0,
            "mode": "llm-role",
            "wait": True,
        }, authed)
        assert_true(st == 200, f"一键排程后真模型规划失败: {st} {replan}")
        res_llm = replan["result"]
        snap = replan["state"]["active_trip"]["snapshot"]
        audit_errors = audit(snap, res_llm)
        assert_true(res_llm["status"] == "ok" and not audit_errors,
                    f"真模型规划未通过确定性 audit: status={res_llm.get('status')} errors={audit_errors}")
        report_steps.append({
            "step": "5_one_click_prefill_to_llm_role_plan",
            "passed": True,
            "elapsed_ms": round((perf_counter() - t0) * 1000, 2),
            "source_recommendation": {
                "task_id": top_rec["task_id"],
                "label": top_rec["label"],
                "weekday": top_rec["weekday"],
                "detour_minutes": top_rec["detour_minutes"],
                "reason": top_rec["reason"],
            },
            "prefill_trip": pf,
            "llm_result": {
                "status": res_llm["status"],
                "arrival": clock(res_llm["arrival"]),
                "stops": [f"{s['place']}({clock(s['arrival'])}-{clock(s['end'])})" for s in res_llm["stops"]],
                "audit_errors": audit_errors,
                "metrics": res_llm["metrics"],
            },
        })

    # 汇总真实 API 消耗
    total_prompt = 0
    total_completion = 0
    total_cost = 0.0
    for m in (
        (report_steps[0].get("metadata") or {}).get("llm") or {},
        report_steps[2]["diagnosis"].get("metadata") or {},
        report_steps[3]["llm_result"].get("metrics") or {},
    ):
        total_prompt += int(m.get("prompt_tokens", 0) or 0)
        total_completion += int(m.get("completion_tokens", 0) or 0)
        total_cost += float(m.get("cost_usd", m.get("cost", 0)) or 0.0)

    summary = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "campus": "吉林大学前卫南区（中心校区 · 地球探测科学与技术学院大一）",
        "model": os.environ["CAMPUS_LLM_MODEL"],
        "passed": all(s["passed"] for s in report_steps),
        "steps_passed": sum(1 for s in report_steps if s["passed"]),
        "steps_total": len(report_steps),
        "total_elapsed_ms": round((perf_counter() - started) * 1000, 2),
        "total_prompt_tokens": total_prompt,
        "total_completion_tokens": total_completion,
        "total_cost_usd_est": round(total_cost, 6),
        "steps": report_steps,
    }
    out_dir = Path(args.out)
    verify_and_save_json(out_dir / "report.json", summary)
    print(json.dumps({
        "passed": summary["passed"],
        "steps": f"{summary['steps_passed']}/{summary['steps_total']}",
        "total_elapsed_ms": summary["total_elapsed_ms"],
        "total_prompt_tokens": summary["total_prompt_tokens"],
        "total_completion_tokens": summary["total_completion_tokens"],
        "total_cost_usd_est": summary["total_cost_usd_est"],
        "parse_mode": report_steps[0]["mode"],
        "diagnosis_mode": report_steps[2]["diagnosis"]["mode"],
        "one_click_arrival": report_steps[3]["llm_result"]["arrival"],
        "report_path": str(out_dir / "report.json"),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
