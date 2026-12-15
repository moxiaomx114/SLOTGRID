# -*- coding: utf-8 -*-
"""路线 3 全量旗舰升级（模块 1–5）· 吉林大学前卫南区真实 DeepSeek API 全链路验收。

运行方式：
    python -B run_route3_jlu_live_e2e.py --out evidence-route3-jlu-live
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
    parser = argparse.ArgumentParser(description="路线 3 全量 5 大模块真实 DeepSeek API 验收")
    parser.add_argument("--out", default=str(HERE / "evidence-route3-jlu-live"))
    args = parser.parse_args()

    api_key = os.getenv("CAMPUS_LLM_API_KEY", "").strip()
    if not api_key:
        raise SystemExit("未检测到 CAMPUS_LLM_API_KEY，无法执行真实 DeepSeek API 验收。")
    os.environ.setdefault("CAMPUS_LLM_URL", "https://api.deepseek.com/chat/completions")
    os.environ.setdefault("CAMPUS_LLM_MODEL", "deepseek-chat")

    started = perf_counter()
    steps = []

    with TemporaryDirectory(prefix="jlu-route3-live-") as tmp, ExitStack() as stack:
        tmp_dir = Path(tmp)
        campus_copy = tmp_dir / "campus.json"
        shutil.copyfile(JLU_CAMPUS, campus_copy)
        store = Store(tmp_dir / "personal.sqlite", campus_copy)
        stack.callback(store.close)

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

        def req(method: str, path: str, body=None, headers=None, expect_json=True):
            h = dict(headers or {})
            payload = None
            if body is not None:
                h["Content-Type"] = "application/json"
                payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
            conn.request(method, path, payload, h)
            resp = conn.getresponse()
            raw = resp.read().decode("utf-8")
            if expect_json:
                return resp.status, json.loads(raw) if raw else {}, resp
            return resp.status, raw, resp

        # 0. 本机引导登录
        ticket = runtime.registry.issue_bootstrap_ticket()
        st, boot, resp_boot = req("POST", "/web/session/bootstrap", {"ticket": ticket}, {"Origin": runtime.address})
        assert_true(st == 200, f"bootstrap failed: {st} {boot}")
        cookie = resp_boot.getheader("Set-Cookie").split(";", 1)[0]
        csrf = boot["csrf_token"]
        authed = {"Cookie": cookie, "X-CSRF-Token": csrf, "Origin": runtime.address}

        # =====================================================================
        # 模块 1：真实 DeepSeek 解析快递取件码短信 -> 确认入池 -> 真模型四角色规划 -> 导出 .ics 撤离闹钟
        # =====================================================================
        t0 = perf_counter()
        sms = "【菜鸟驿站】您的包裹已到达吉大南苑店，请凭取件码 3-2-1452 在今日 19:00 前取件！"
        st, parsed_notice, _ = req("POST", "/web/api/inbox/parse", {
            "text": sms, "use_llm": True,
        }, authed)
        assert_true(st == 200, f"inbox parse failed: {st} {parsed_notice}")
        assert_true(parsed_notice["mode"] == "llm", f"预期走真实 LLM 解析取件码，实际: {parsed_notice}")
        draft = parsed_notice["draft"]
        assert_true(draft["code"] == "3-2-1452", f"取件码提取不符: {draft}")
        assert_true(draft["place"] == "南苑菜鸟驿站", f"驿站对齐不符: {draft}")

        st, applied_notice, _ = req("POST", "/web/api/inbox/apply", {
            "kind": draft["kind"],
            "title": draft["title"],
            "place": draft["place"],
            "code": draft["code"],
            "due_date": draft.get("due_date") or "2026-12-07",
            "due_time": draft.get("due_time"),
            "service": draft.get("service") or 5,
            "source_text": sms,
        }, authed)
        assert_true(st == 201, f"inbox apply failed: {st} {applied_notice}")
        notice_id = applied_notice["notice"]["id"]

        # 新建周一午间行程（含刚入池的取件码通知）并走真实 DeepSeek 四角色规划
        st, created, _ = req("POST", "/web/api/trips", {
            "date": "2026-12-07",
            "start": "敬信教学楼",
            "now": 700,
            "goal": "逸夫教学楼",
            "class_time": 810,
            "buffer": 10,
            "required": ["lunch", notice_id],
            "optional": [],
        }, authed)
        assert_true(st == 201, f"create trip with notice failed: {st} {created}")
        trip_id = created["active_trip"]["snapshot"]["trip_id"]

        st, replan, _ = req("POST", f"/web/api/trips/{trip_id}/replan", {
            "expected_revision": 0, "mode": "llm-role", "wait": True,
        }, authed)
        assert_true(st == 200, f"replan llm-role failed: {st} {replan}")
        llm_res = replan["result"]
        snap = replan["state"]["active_trip"]["snapshot"]
        audit_errs = audit(snap, llm_res)
        assert_true(llm_res["status"] == "ok" and not audit_errs, f"audit failed: {llm_res} {audit_errs}")

        # 导出 .ics 撤离闹钟
        st, ics_text, resp_ics = req("GET", f"/web/api/trips/{trip_id}/export.ics", headers=authed, expect_json=False)
        assert_true(st == 200 and "text/calendar" in (resp_ics.getheader("Content-Type") or ""), f"ics export failed: {st}")
        assert_true("BEGIN:VCALENDAR" in ics_text and "BEGIN:VALARM" in ics_text and "3-2-1452" in ics_text,
                    f"ics 缺少关键内容/取件码/VALARM: {ics_text[:400]}")

        steps.append({
            "module": "1_inbox_llm_and_ics_valarm",
            "passed": True,
            "elapsed_ms": round((perf_counter() - t0) * 1000, 2),
            "parse_mode": parsed_notice["mode"],
            "parse_metadata": parsed_notice.get("metadata"),
            "extracted_code": draft["code"],
            "mapped_place": draft["place"],
            "llm_trip_arrival": clock(llm_res["arrival"]),
            "llm_trip_stops": [f"{s['place']}({clock(s['arrival'])}-{clock(s['end'])})" for s in llm_res["stops"]],
            "llm_trip_metrics": llm_res["metrics"],
            "ics_bytes": len(ics_text.encode("utf-8")),
            "ics_has_valarm": "BEGIN:VALARM" in ics_text,
            "ics_has_pickup_code": "3-2-1452" in ics_text,
        })

        # =====================================================================
        # 模块 2 & 3：通行方式（骑行跨区 / 东北雨雪慢行 + 临时封路）+ SVG 拓扑图
        # =====================================================================
        st, bike_resp, _ = req("POST", "/web/api/mobility", {"mode": "bike", "blocked_edges": []}, authed)
        assert_true(st == 200, f"bike mobility failed: {st} {bike_resp}")
        bike_edge = next(e for e in bike_resp["topology"]["edges"]
                         if {e["from"], e["to"]} == {"逸夫教学楼", "李四光楼"})
        assert_true(bike_edge["effective_minutes"] < bike_edge["base_minutes"],
                    f"骑行未加速长边: {bike_edge}")

        st, snow_resp, _ = req("POST", "/web/api/mobility", {
            "mode": "snow", "blocked_edges": [["经信教学楼", "李四光楼"]],
        }, authed)
        assert_true(st == 200, f"snow mobility failed: {st} {snow_resp}")
        snow_edge = next(e for e in snow_resp["topology"]["edges"]
                         if {e["from"], e["to"]} == {"逸夫教学楼", "李四光楼"})
        blocked_edge = next(e for e in snow_resp["topology"]["edges"]
                            if {e["from"], e["to"]} == {"经信教学楼", "李四光楼"})
        assert_true(snow_edge["effective_minutes"] > snow_edge["base_minutes"], f"雨雪未折算慢行: {snow_edge}")
        assert_true(blocked_edge["blocked"] is True, f"封闭边未标记: {blocked_edge}")
        assert_true(len(snow_resp["topology"]["nodes"]) == 9, f"前卫南区 9 节点坐标缺失")

        # 恢复常规步行
        st, walk_resp, _ = req("POST", "/web/api/mobility", {"mode": "walk", "blocked_edges": []}, authed)
        assert_true(st == 200, f"walk reset failed: {st}")

        steps.append({
            "module": "2_3_dynamic_mobility_and_svg_topology",
            "passed": True,
            "yifu_to_lisiguang_base": bike_edge["base_minutes"],
            "yifu_to_lisiguang_bike": bike_edge["effective_minutes"],
            "yifu_to_lisiguang_snow": snow_edge["effective_minutes"],
            "blocked_edge_marked": blocked_edge["blocked"],
            "topology_node_count": len(snow_resp["topology"]["nodes"]),
            "topology_edge_count": len(snow_resp["topology"]["edges"]),
        })

        # =====================================================================
        # 模块 4：室友 3 人“时空双交集”公平汇合点 + 顺路代取快递识别
        # =====================================================================
        peer_a_text = """\
周一 3-4节 普通地质学 李四光201
周一 5-6节 高等数学A(一) 经信F1阶
"""
        peer_b_text = """\
周一 3-4节 大学英语(一) 敬信F2阶
周一 5-6节 程序设计基础(C语言) 逸夫302
"""
        st, pa, _ = req("POST", "/web/api/peers", {
            "name": "室友张同学", "raw_text": peer_a_text, "template_id": "jlu_standard",
        }, authed)
        assert_true(st == 201, f"add peer A failed: {st} {pa}")
        st, pb, _ = req("POST", "/web/api/peers", {
            "name": "室友李同学", "raw_text": peer_b_text, "template_id": "jlu_standard",
        }, authed)
        assert_true(st == 201, f"add peer B failed: {st} {pb}")

        st, grp, _ = req("POST", "/web/api/group/analyze", {
            "reference_date": "2026-12-07",
            "min_minutes": 30,
            "purpose": "meal",
            "task_place": "南苑菜鸟驿站",
            "weekday": 1,
        }, authed)
        assert_true(st == 200, f"group analyze failed: {st} {grp}")
        g_windows = grp["group_windows"]["windows"]
        helpers = grp["errand_helpers"]
        assert_true(len(g_windows) >= 1, f"未算出 3 人共同空窗: {grp}")
        assert_true(len(helpers) >= 1, f"未算出顺路代取室友: {grp}")
        best_meet = g_windows[0]
        best_helper = helpers[0]

        steps.append({
            "module": "4_group_spacetime_and_errand_helpers",
            "passed": True,
            "group_window_count": len(g_windows),
            "best_meeting": {
                "weekday": best_meet["weekday"],
                "time_range": [clock(best_meet["start"]), clock(best_meet["end"])],
                "meeting_place": best_meet["meeting_place"],
                "group_net_minutes": best_meet["group_net_minutes"],
                "max_member_walk": best_meet["max_member_walk"],
                "total_member_walk": best_meet["total_member_walk"],
            },
            "best_errand_helper": {
                "name": best_helper["name"],
                "weekday": best_helper["weekday"],
                "detour_minutes": best_helper["detour_minutes"],
                "reason": best_helper["reason"],
            },
        })

        # =====================================================================
        # 模块 5：90 分钟《C 语言指针编程大作业》自动拆块 + 导出学习日历 .ics
        # =====================================================================
        st, lt, _ = req("POST", "/web/api/long-tasks", {
            "title": "C语言指针编程大作业",
            "place": "鼎新图书馆",
            "total_minutes": 90,
            "due_date": "2026-12-11",
            "chunk_min": 30,
            "chunk_max": 45,
            "priority": 3,
        }, authed)
        assert_true(st == 201, f"add long task failed: {st} {lt}")
        st, plan_resp, _ = req("GET", "/web/api/long-tasks/plan?reference_date=2026-12-07", headers=authed)
        assert_true(st == 200, f"long task plan failed: {st} {plan_resp}")
        chunks = plan_resp["chunks"]
        assert_true(len(chunks) >= 2 and sum(c["minutes"] for c in chunks) == 90 and not plan_resp["unscheduled"],
                    f"90 分钟拆块异常: {plan_resp}")

        st, study_ics, resp_sics = req("POST", "/web/api/calendar/export.ics", {
            "blocks": chunks, "calendar_name": "吉大地探大一学习分块", "alarm_minutes": 5,
        }, authed, expect_json=False)
        assert_true(st == 200 and "BEGIN:VCALENDAR" in study_ics and "BEGIN:VALARM" in study_ics
                    and "C语言指针编程大作业" in study_ics,
                    f"学习分块 .ics 导出异常: {st} {study_ics[:300]}")

        steps.append({
            "module": "5_long_task_auto_chunking_and_ics",
            "passed": True,
            "chunk_count": len(chunks),
            "scheduled_minutes": sum(c["minutes"] for c in chunks),
            "unscheduled": plan_resp["unscheduled"],
            "chunks_summary": [
                f"{c['date']} {c['start_time']}-{c['end_time']} ({c['minutes']}m @ {c['place']} [{c['window_tier']}])"
                for c in chunks
            ],
            "study_ics_bytes": len(study_ics.encode("utf-8")),
        })

    # 汇总真实 API 消耗
    total_prompt = 0
    total_completion = 0
    total_cost = 0.0
    m1_parse = (steps[0].get("parse_metadata") or {})
    m1_trip = (steps[0].get("llm_trip_metrics") or {})
    for m in (m1_parse, m1_trip):
        total_prompt += int(m.get("prompt_tokens", 0) or 0)
        total_completion += int(m.get("completion_tokens", 0) or 0)
        total_cost += float(m.get("cost_usd", m.get("cost", 0)) or 0.0)

    summary = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "campus": "吉林大学前卫南区（中心校区 · 地球探测科学与技术学院大一）",
        "model": os.environ["CAMPUS_LLM_MODEL"],
        "passed": all(s["passed"] for s in steps),
        "modules_passed": f"{sum(1 for s in steps if s['passed'])}/{len(steps)}",
        "total_elapsed_ms": round((perf_counter() - started) * 1000, 2),
        "total_prompt_tokens": total_prompt,
        "total_completion_tokens": total_completion,
        "total_cost_usd_est": round(total_cost, 6),
        "steps": steps,
    }
    out_dir = Path(args.out)
    verify_and_save_json(out_dir / "report.json", summary)
    print(json.dumps({
        "passed": summary["passed"],
        "modules_passed": summary["modules_passed"],
        "total_elapsed_ms": summary["total_elapsed_ms"],
        "total_prompt_tokens": summary["total_prompt_tokens"],
        "total_completion_tokens": summary["total_completion_tokens"],
        "total_cost_usd_est": summary["total_cost_usd_est"],
        "report_path": str(out_dir / "report.json"),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
