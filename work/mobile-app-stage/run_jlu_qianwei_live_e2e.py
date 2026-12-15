# -*- coding: utf-8 -*-
"""吉林大学前卫南区（地球探测科学与技术学院大一学生）真实课表与真实 DeepSeek API 全链路端到端测试。

运行方式：
    python -B run_jlu_qianwei_live_e2e.py --out evidence-jlu-qianwei
"""

from __future__ import annotations

import argparse
from contextlib import ExitStack
from copy import deepcopy
from datetime import datetime, timezone
import http.client
import json
import os
from pathlib import Path
import re
import shutil
import ssl
from tempfile import TemporaryDirectory
from threading import Thread
from time import perf_counter, sleep

from campus_data import apply_campus_data, campus_revision, parse_campus_payload
from evaluate import single_llm
from intent import interpret, redact_secrets
from memory import Store
from routes import audit, plan
from sync_protocol import PairingRegistry
from sync_runtime import SyncRuntime
from workflow import CancelToken, clock, format_card, run_trip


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
    parser = argparse.ArgumentParser(description="吉林大学前卫南区地探大一真实 API 全链路测试")
    parser.add_argument("--out", default=str(HERE / "evidence-jlu-qianwei"), help="证据输出目录")
    args = parser.parse_args()

    api_key = os.getenv("CAMPUS_LLM_API_KEY", "").strip()
    if not api_key:
        raise SystemExit("未检测到 CAMPUS_LLM_API_KEY，无法执行真实 DeepSeek API 测试。")
    os.environ.setdefault("CAMPUS_LLM_URL", "https://api.deepseek.com/chat/completions")
    os.environ.setdefault("CAMPUS_LLM_MODEL", "deepseek-chat")

    started_all = perf_counter()
    results = []
    task_logs = {}

    with TemporaryDirectory(prefix="jlu-qianwei-e2e-") as tmp, ExitStack() as stack:
        tmp_dir = Path(tmp)
        campus_copy = tmp_dir / "campus.json"
        shutil.copyfile(JLU_CAMPUS, campus_copy)
        db_path = tmp_dir / "personal.sqlite"
        store = Store(db_path, campus_copy)
        stack.callback(store.close)

        # 添加一条前卫南区大一真实学习微任务：在鼎新图书馆复习 C 语言指针 10 分钟
        study_id = store.add_learning_task("复习C语言指针", "鼎新图书馆", 10)
        catalog = store.catalog()

        # =====================================================================
        # Case 1: 真实 DeepSeek API 自然语言待办受理（正常多事项 + 歧义追问）
        # =====================================================================
        t0 = perf_counter()
        utterance_ok = "刚上完敬信楼思修，午饭必须去莘子园吃，下午逸夫楼上机前还要打印材料，有空顺便去南苑驿站取快递。"
        draft_ok = interpret(utterance_ok, catalog)
        assert_true(draft_ok["metadata"]["mode"] == "llm", f"预期走 llm 模式，实际 {draft_ok['metadata']}")
        assert_true(set(draft_ok["required"]) == {"lunch", "print"}, f"required 不符: {draft_ok}")
        assert_true(draft_ok["optional"] == ["parcel"], f"optional 不符: {draft_ok}")

        utterance_amb = "午饭必须吃，快递今天先不拿了，打印材料或者复习C语言指针二选一？"
        clarification_msg = ""
        try:
            interpret(utterance_amb, catalog)
            raise AssertionError("歧义二选一输入本应触发追问，却被静默放行")
        except ValueError as err:
            clarification_msg = str(err)
            assert_true("需要你确认：" in clarification_msg, f"未返回澄清追问: {clarification_msg}")

        results.append({
            "case": "1_real_llm_intent",
            "title": "自然语言待办受理（正常分类 + 歧义追问）",
            "passed": True,
            "elapsed_ms": round((perf_counter() - t0) * 1000, 2),
            "normal_input": utterance_ok,
            "normal_draft": draft_ok,
            "ambiguous_input": utterance_amb,
            "clarification": clarification_msg,
        })

        # =====================================================================
        # Case 2: 周一午休（自动匹配下一节课 13:30 逸夫教学楼 C 语言）
        #         四角色 llm-role vs 规则多级 workflow vs 同模型单智能体 single_llm
        # =====================================================================
        trip_mon = store.start(
            "2026-12-07",  # 周一
            "敬信教学楼",   # 第3-4节《思想道德与法治》11:40 下课
            700,           # 11:40
            required=["lunch", "print"],
            optional=["parcel", study_id],
            # goal 和 class_time 留空，验证自动匹配周一第5-6节 13:30 逸夫教学楼
        )
        snap_mon = store.snapshot(trip_mon)
        assert_true(snap_mon["goal"] == "逸夫教学楼", f"课表自动匹配地点错误: {snap_mon['goal']}")
        assert_true(snap_mon["class_time"] == 810, f"课表自动匹配时刻错误: {snap_mon['class_time']}")
        assert_true(snap_mon["deadline"] == 800, f"最晚到达计算错误: {snap_mon['deadline']}")

        # 确定性参考答案（独立 routes.plan 计算）
        oracle_mon = plan(snap_mon)
        assert_true(oracle_mon["status"] == "ok", f"周一午休理论可行，但 oracle={oracle_mon}")
        assert_true(not audit(snap_mon, oracle_mon), "oracle 未通过独立 audit")

        # 规则多级
        res_rules_mon = run_trip(store, trip_mon, mode="rules")
        # 真实 DeepSeek 四角色（独立镜像库，避免事件交叉）
        mirror_db = tmp_dir / "mirror_mon.sqlite"
        mirror_store = Store(mirror_db, campus_copy)
        mirror_closed = False

        def close_mirror():
            if not mirror_closed:
                mirror_store.close()

        stack.callback(close_mirror)
        mirror_study = mirror_store.add_learning_task("复习C语言指针", "鼎新图书馆", 10)
        # 保持学习任务 ID 与主库不同也没关系，snapshot 独立自洽
        trip_mon_llm = mirror_store.start(
            "2026-12-07", "敬信教学楼", 700,
            required=["lunch", "print"], optional=["parcel", mirror_study],
        )
        snap_mon_llm = mirror_store.snapshot(trip_mon_llm)
        oracle_mon_llm = plan(snap_mon_llm)
        res_llm_mon = run_trip(mirror_store, trip_mon_llm, mode="llm-role")
        llm_mon_audit = audit(snap_mon_llm, res_llm_mon)
        assert_true(res_llm_mon["status"] == "ok", f"周一 llm-role 未通过: {res_llm_mon}")
        assert_true(not llm_mon_audit, f"周一 llm-role 审核失败: {llm_mon_audit}")
        assert_true(res_llm_mon["arrival"] == oracle_mon_llm["arrival"],
                    f"周一 arrival 不一致: llm={res_llm_mon['arrival']} oracle={oracle_mon_llm['arrival']}")

        # 同模型单智能体基线对比
        res_single_mon, single_mon_metrics = single_llm(deepcopy(snap_mon_llm))
        single_mon_audit = audit(snap_mon_llm, res_single_mon)
        single_mon_ok = (
            res_single_mon.get("status") == oracle_mon_llm["status"]
            and res_single_mon.get("arrival") == oracle_mon_llm["arrival"]
            and not single_mon_audit
        )

        task_logs["2_monday_lunch_llm_role"] = mirror_store.history(trip_mon_llm)
        results.append({
            "case": "2_monday_lunch_auto_schedule_and_baseline",
            "title": "周一午休自动匹配 13:30 逸夫教学楼 C 语言（四角色真模型 vs 单智能体对比）",
            "passed": True,
            "matched_schedule": snap_mon_llm["sources"]["schedule"],
            "route_window": f"11:40 敬信教学楼 -> 最晚 {clock(snap_mon_llm['deadline'])} 到 {snap_mon_llm['goal']}（上课 {clock(snap_mon_llm['class_time'])}）",
            "oracle": oracle_mon_llm,
            "rules_workflow": {
                "status": res_rules_mon["status"],
                "arrival": clock(res_rules_mon["arrival"]),
                "metrics": res_rules_mon["metrics"],
            },
            "llm_workflow": {
                "status": res_llm_mon["status"],
                "arrival": clock(res_llm_mon["arrival"]),
                "stops": [f"{s['place']}({clock(s['arrival'])}-{clock(s['end'])})" for s in res_llm_mon["stops"]],
                "skipped": res_llm_mon["skipped"],
                "audit_errors": llm_mon_audit,
                "metrics": res_llm_mon["metrics"],
                "card": format_card(snap_mon_llm, res_llm_mon),
            },
            "single_llm_baseline": {
                "passed_strict_judge": single_mon_ok,
                "status": res_single_mon.get("status"),
                "arrival": res_single_mon.get("arrival"),
                "audit_errors": single_mon_audit,
                "metrics": single_mon_metrics,
            },
        })

        # =====================================================================
        # Case 3: 周一午高峰途中排队突发重排（南苑菜鸟驿站排队暴增至 35 分钟）
        # =====================================================================
        mirror_store.update(
            trip_mon_llm,
            place="南苑菜鸟驿站",
            now=758,  # 12:38
            done=["lunch", "print"],
            queues={"parcel": 35},
        )
        snap_delay = mirror_store.snapshot(trip_mon_llm)
        oracle_delay = plan(snap_delay)
        res_llm_delay = run_trip(mirror_store, trip_mon_llm, mode="llm-role")
        delay_audit = audit(snap_delay, res_llm_delay)
        assert_true(res_llm_delay["status"] == "ok", f"途中重排失败: {res_llm_delay}")
        assert_true(not delay_audit, f"途中重排审核错误: {delay_audit}")
        assert_true("parcel" in res_llm_delay["skipped"], f"未暂缓超长排队快递: {res_llm_delay}")
        assert_true(res_llm_delay["arrival"] == oracle_delay["arrival"],
                    f"途中重排到达时间不一致: {res_llm_delay['arrival']} vs {oracle_delay['arrival']}")
        assert_true(all(a in res_llm_delay["advice"] for a in oracle_delay["advice"]),
                    f"未完整保留确定性决策建议: {res_llm_delay['advice']} vs {oracle_delay['advice']}")
        assert_true("12:51" in " ".join(res_llm_delay["advice"]) and "12:46" in " ".join(res_llm_delay["advice"]),
                    f"缺少精确撤离/开始决策时刻 12:51 / 12:46: {res_llm_delay['advice']}")

        # 同模型单智能体基线对比（途中重排）
        res_single_delay, single_delay_metrics = single_llm(deepcopy(snap_delay))
        single_delay_audit = audit(snap_delay, res_single_delay)
        single_delay_ok = (
            res_single_delay.get("status") == oracle_delay["status"]
            and res_single_delay.get("arrival") == oracle_delay["arrival"]
            and not single_delay_audit
            and "12:51" in " ".join(res_single_delay.get("advice") or [])
            and "12:46" in " ".join(res_single_delay.get("advice") or [])
        )

        task_logs["3_monday_queue_spike_replan"] = mirror_store.history(trip_mon_llm)
        results.append({
            "case": "3_monday_queue_spike_replan",
            "title": "周一 12:38 南苑菜鸟驿站突发排队 35 分钟重排（四角色真模型 vs 单智能体）",
            "passed": True,
            "llm_workflow": {
                "status": res_llm_delay["status"],
                "arrival": clock(res_llm_delay["arrival"]),
                "stops": [f"{s['place']}({clock(s['arrival'])}-{clock(s['end'])})" for s in res_llm_delay["stops"]],
                "skipped": res_llm_delay["skipped"],
                "advice": res_llm_delay["advice"],
                "audit_errors": delay_audit,
                "metrics": res_llm_delay["metrics"],
                "card": format_card(snap_delay, res_llm_delay),
            },
            "single_llm_baseline": {
                "passed_strict_judge": single_delay_ok,
                "status": res_single_delay.get("status"),
                "arrival": res_single_delay.get("arrival"),
                "audit_errors": single_delay_audit,
                "metrics": single_delay_metrics,
            },
        })

        # =====================================================================
        # Case 4: 周二上午 20 分钟大课间（09:40 敬信 -> 10:00 经信《线性代数》）
        #         触发 overrides 打印高峰排队 10 分钟 -> 必办不可行诚实转人工
        # =====================================================================
        trip_tue = mirror_store.start(
            "2026-12-08",  # 周二，触发 overrides: print queue=10
            "敬信教学楼",   # 第1-2节《大学英语(一)》09:40 下课
            580,           # 09:40
            required=["print"],
            optional=[],
            buffer=5,      # 最晚 09:55 到经信教学楼
        )
        snap_tue = mirror_store.snapshot(trip_tue)
        assert_true(snap_tue["goal"] == "经信教学楼" and snap_tue["class_time"] == 600,
                    f"周二大课间自动匹配失败: {snap_tue['goal']} {snap_tue['class_time']}")
        assert_true(snap_tue["tasks"][0]["queue"] == 10, f"周二 overrides 未生效: {snap_tue['tasks']}")

        res_llm_tue = run_trip(mirror_store, trip_tue, mode="llm-role")
        tue_audit = audit(snap_tue, res_llm_tue)
        assert_true(res_llm_tue["status"] == "handoff", f"周二必办不可行应转人工，实际: {res_llm_tue}")
        assert_true(not tue_audit, f"周二转人工审核未通过: {tue_audit}")
        assert_true(res_llm_tue["arrival"] is None and res_llm_tue["skipped"] == ["print"],
                    f"周二转人工字段不符: {res_llm_tue}")

        task_logs["4_tuesday_20min_break_infeasible"] = mirror_store.history(trip_tue)
        results.append({
            "case": "4_tuesday_20min_break_infeasible",
            "title": "周二 09:40–10:00 20分钟大课间 + overrides 排队高峰必办冲突转人工",
            "passed": True,
            "matched_schedule": snap_tue["sources"]["schedule"],
            "override_source": snap_tue["sources"]["tasks"]["print"],
            "llm_workflow": {
                "status": res_llm_tue["status"],
                "reason": res_llm_tue["reason"],
                "skipped": res_llm_tue["skipped"],
                "audit_errors": tue_audit,
                "metrics": res_llm_tue["metrics"],
            },
        })

        # =====================================================================
        # Case 5: 周三午休故障注入（fault="omit_queue"）-> 审核一票否决退回 -> 返工通过
        # =====================================================================
        trip_wed = mirror_store.start(
            "2026-12-09",  # 周三
            "逸夫教学楼",   # 第3-4节《计算机与信息技术基础》11:40 下课
            700,           # 11:40
            required=["lunch", "print"],
            optional=["parcel"],
            # 自动匹配 13:30 李四光楼《普通地质学(标本实验)》
        )
        snap_wed = mirror_store.snapshot(trip_wed)
        assert_true(snap_wed["goal"] == "李四光楼" and snap_wed["class_time"] == 810,
                    f"周三自动匹配课表失败: {snap_wed['goal']} {snap_wed['class_time']}")
        oracle_wed = plan(snap_wed)
        res_llm_wed = run_trip(mirror_store, trip_wed, mode="llm-role", fault="omit_queue")
        wed_audit = audit(snap_wed, res_llm_wed)
        wed_events = mirror_store.history(trip_wed)
        wed_event_names = [e["event"] for e in wed_events]

        assert_true(res_llm_wed["status"] == "ok", f"周三返工未通过: {res_llm_wed}")
        assert_true(not wed_audit, f"周三返工审核错误: {wed_audit}")
        assert_true(res_llm_wed["arrival"] == oracle_wed["arrival"],
                    f"周三到达时刻不符: {res_llm_wed['arrival']} vs {oracle_wed['arrival']}")
        assert_true("审核退回" in wed_event_names and "要求返工" in wed_event_names and "审核通过" in wed_event_names,
                    f"周三缺少退回返工闭环事件: {wed_event_names}")

        task_logs["5_wednesday_fault_rework"] = wed_events
        results.append({
            "case": "5_wednesday_fault_rework",
            "title": "周三午休 逸夫教学楼 -> 李四光楼 故障注入审核退回与返工修复闭环",
            "passed": True,
            "matched_schedule": snap_wed["sources"]["schedule"],
            "event_chain": wed_event_names,
            "llm_workflow": {
                "status": res_llm_wed["status"],
                "arrival": clock(res_llm_wed["arrival"]),
                "stops": [f"{s['place']}({clock(s['arrival'])}-{clock(s['end'])})" for s in res_llm_wed["stops"]],
                "skipped": res_llm_wed["skipped"],
                "audit_errors": wed_audit,
                "metrics": res_llm_wed["metrics"],
            },
        })

        # =====================================================================
        # Case 6: 主动停止 CancelToken + 跨日记忆持久化 + 实时 HTTPS 工作台导入前卫南区
        # =====================================================================
        # 6A: CancelToken 预取消 & 运行中取消
        cancel_token = CancelToken()
        cancel_token.cancel("地探大一学生临时决定改去湖畔餐厅，主动停止规划")
        res_cancelled = run_trip(mirror_store, trip_wed, mode="llm-role", cancel_token=cancel_token)
        assert_true(res_cancelled["status"] == "cancelled", f"取消状态异常: {res_cancelled}")

        # 6B: 跨日记忆持久化与队列隔离
        mirror_store.close_trip(trip_mon_llm, carry=["parcel"])
        mirror_store.close()
        mirror_closed = True
        reopened = Store(mirror_db, campus_copy)
        stack.callback(reopened.close)
        pending_next_day = reopened.pending()
        assert_true(any(p["id"] == "parcel" and p["since"] == "2026-12-07" for p in pending_next_day),
                    f"跨日延期未持久化: {pending_next_day}")
        # 新开周四行程确认菜鸟驿站队列回到基准 6 分钟，未被周一 35 分钟污染
        trip_thu = reopened.start("2026-12-10", "敬信教学楼", 700, required=["lunch"], optional=["parcel"])
        snap_thu = reopened.snapshot(trip_thu)
        parcel_thu = next(t for t in snap_thu["tasks"] if t["id"] == "parcel")
        assert_true(parcel_thu["queue"] == 6, f"跨日队列被污染: {parcel_thu}")
        assert_true(snap_thu["goal"] == "经信教学楼" and "高等数学" in snap_thu["sources"]["schedule"],
                    f"周四自动匹配课表异常: {snap_thu['sources']['schedule']}")
        # 跨日验证已完成，无需重复手动关闭 store/reopened（交由 ExitStack 统一关闭）

        # 6C: 实时 HTTPS 双模 Web 工作台动态导入吉林大学前卫南区 JSON 并通过 Web API 走真模型规划
        web_dir = tmp_dir / "web_https"
        web_dir.mkdir()
        web_campus = web_dir / "campus.json"
        shutil.copyfile(HERE / "campus.json", web_campus)
        web_store = Store(web_dir / "personal.sqlite", web_campus)
        stack.callback(web_store.close)
        runtime = SyncRuntime(
            web_store, web_dir / "sync",
            host="127.0.0.1", port=0, intent_handler=interpret,
        )
        runtime.start()
        try:
            host_port = runtime.address.replace("https://", "")
            host_str, port_str = host_port.split(":")
            ssl_ctx = ssl._create_unverified_context()
            conn = http.client.HTTPSConnection(host_str, int(port_str), timeout=45, context=ssl_ctx)

            # 1) 换取本机引导票据 Cookie + CSRF
            ticket = runtime.registry.issue_bootstrap_ticket()
            conn.request("POST", "/web/session/bootstrap",
                         json.dumps({"ticket": ticket}).encode("utf-8"),
                         {"Content-Type": "application/json", "Origin": runtime.address})
            r_boot = conn.getresponse()
            boot_body = json.loads(r_boot.read().decode("utf-8"))
            assert_true(r_boot.status == 200, f"bootstrap 失败: {r_boot.status}")
            cookie_header = r_boot.getheader("Set-Cookie").split(";", 1)[0]
            csrf_token = boot_body["csrf_token"]
            authed_headers = {
                "Content-Type": "application/json",
                "Cookie": cookie_header,
                "X-CSRF-Token": csrf_token,
                "Origin": runtime.address,
            }

            # 2) 通过 /web/api/campus/import 导入吉林大学前卫南区完整 JSON
            jlu_raw = JLU_CAMPUS.read_text(encoding="utf-8")
            conn.request("POST", "/web/api/campus/import",
                         json.dumps({"fmt": "json", "content": jlu_raw, "expected_revision": 0}).encode("utf-8"),
                         authed_headers)
            r_imp = conn.getresponse()
            imp_body = json.loads(r_imp.read().decode("utf-8"))
            assert_true(r_imp.status == 200, f"导入吉林大学前卫南区失败: {r_imp.status} {imp_body}")
            assert_true("吉林大学前卫南区" in imp_body["catalog"]["name"], f"导入名称不符: {imp_body['catalog']['name']}")

            # 3) 通过 /web/api/intent 调真实 DeepSeek 受理自然语言待办
            conn.request("POST", "/web/api/intent",
                         json.dumps({"text": "周五下完李四光楼普通地质学，午饭必须吃，有空取个快递"}).encode("utf-8"),
                         authed_headers)
            r_int = conn.getresponse()
            int_body = json.loads(r_int.read().decode("utf-8"))
            assert_true(r_int.status == 200 and int_body["required"] == ["lunch"] and int_body["optional"] == ["parcel"],
                        f"HTTPS Web 真实意图识别异常: {r_int.status} {int_body}")

            # 4) 通过 /web/api/trips 创建周五午休行程（李四光楼 11:40 -> 13:30 逸夫教学楼 C 语言上机）
            #    并紧接着通过 /web/api/trips/{trip_id}/replan (mode="llm-role", wait=True) 触发真实 DeepSeek 四角色规划
            conn.request("POST", "/web/api/trips",
                         json.dumps({
                             "date": "2026-12-11",  # 周五
                             "start": "李四光楼",
                             "now": 700,
                             "goal": "逸夫教学楼",
                             "class_time": 810,
                             "buffer": 10,
                             "required": int_body["required"],
                             "optional": int_body["optional"],
                         }).encode("utf-8"),
                         authed_headers)
            r_trip = conn.getresponse()
            trip_body = json.loads(r_trip.read().decode("utf-8"))
            assert_true(r_trip.status == 201, f"HTTPS 新建周五行程失败: {r_trip.status} {trip_body}")
            fri_id = trip_body["active_trip"]["snapshot"]["trip_id"]

            conn.request("POST", f"/web/api/trips/{fri_id}/replan",
                         json.dumps({
                             "expected_revision": 0,
                             "mode": "llm-role",
                             "wait": True,
                         }).encode("utf-8"),
                         authed_headers)
            r_replan = conn.getresponse()
            replan_body = json.loads(r_replan.read().decode("utf-8"))
            assert_true(r_replan.status == 200, f"HTTPS 周五真模型规划失败: {r_replan.status} {replan_body}")
            active_fri = replan_body["state"]["active_trip"]
            fri_llm_result = replan_body["result"]
            assert_true(active_fri["snapshot"]["goal"] == "逸夫教学楼" and fri_llm_result["status"] == "ok",
                        f"HTTPS 周五真模型规划异常: {replan_body}")
            active_fri["result"] = fri_llm_result
            conn.close()
        finally:
            runtime.stop()

        results.append({
            "case": "6_cancel_persistence_and_https_workbench_import",
            "title": "CancelToken 主动停止 + 跨日记忆持久化 + 实时 HTTPS 工作台导入前卫南区并真模型规划周五午休",
            "passed": True,
            "cancel_status": res_cancelled["status"],
            "cross_day_pending": pending_next_day,
            "thursday_parcel_queue_reset": parcel_thu["queue"],
            "https_imported_campus": imp_body["catalog"]["name"],
            "https_campus_revision": imp_body["campus_revision"],
            "https_friday_intent": int_body,
            "https_friday_result": {
                "goal": active_fri["snapshot"]["goal"],
                "schedule_source": active_fri["snapshot"]["sources"]["schedule"],
                "status": active_fri["result"]["status"],
                "arrival": clock(active_fri["result"]["arrival"]),
                "stops": [f"{s['place']}({clock(s['arrival'])}-{clock(s['end'])})" for s in active_fri["result"]["stops"]],
                "metrics": active_fri["result"]["metrics"],
            },
        })

    # 汇总统计
    total_prompt = 0
    total_completion = 0
    total_cost = 0.0
    total_model_calls = 0

    def acc(m):
        nonlocal total_prompt, total_completion, total_cost, total_model_calls
        if not isinstance(m, dict):
            return
        total_prompt += int(m.get("prompt_tokens", 0) or 0)
        total_completion += int(m.get("completion_tokens", 0) or 0)
        total_cost += float(m.get("cost", m.get("cost_usd", 0)) or 0.0)
        total_model_calls += int(m.get("model_calls", 0) or 0)

    for row in results:
        for key in ("llm_workflow", "single_llm_baseline", "https_friday_result"):
            if key in row and isinstance(row[key], dict):
                acc(row[key].get("metrics"))
        if "normal_draft" in row:
            u = row["normal_draft"].get("metadata", {})
            total_model_calls += 1
            total_prompt += int(u.get("input_tokens", 0) or 0)
            total_completion += int(u.get("output_tokens", 0) or 0)

    summary = {
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "campus": "吉林大学前卫南区（中心校区 · 地球探测科学与技术学院大一）",
        "model": os.environ["CAMPUS_LLM_MODEL"],
        "endpoint": os.environ["CAMPUS_LLM_URL"],
        "passed": all(r["passed"] for r in results),
        "cases_passed": sum(1 for r in results if r["passed"]),
        "cases_total": len(results),
        "total_elapsed_ms": round((perf_counter() - started_all) * 1000, 2),
        "total_model_calls_tracked": total_model_calls,
        "total_prompt_tokens": total_prompt,
        "total_completion_tokens": total_completion,
        "total_cost_usd_est": round(total_cost, 6),
        "cases": results,
    }

    out_dir = Path(args.out)
    verify_and_save_json(out_dir / "report.json", summary)
    verify_and_save_json(out_dir / "task-log.json", task_logs)

    print(json.dumps({
        "passed": summary["passed"],
        "cases": f"{summary['cases_passed']}/{summary['cases_total']}",
        "total_elapsed_ms": summary["total_elapsed_ms"],
        "total_model_calls_tracked": summary["total_model_calls_tracked"],
        "total_prompt_tokens": summary["total_prompt_tokens"],
        "total_completion_tokens": summary["total_completion_tokens"],
        "total_cost_usd_est": summary["total_cost_usd_est"],
        "report_path": str(out_dir / "report.json"),
    }, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
