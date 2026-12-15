"""下课顺路办。无参数为桌面；console 为文字界面；demo 使用独立的临时数据。"""

import argparse
from datetime import date
import json
import os
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from intent import interpret
from memory import Store
from workflow import clock, format_card, parse_clock, run_trip


ROOT = Path(__file__).resolve().parent


def default_paths():
    if not getattr(sys, "frozen", False):
        return ROOT / "data" / "personal.sqlite", ROOT / "campus.json"

    executable_dir = Path(sys.executable).parent
    bundle_dir = Path(getattr(sys, "_MEIPASS", executable_dir))
    data_root = Path(os.environ.get("LOCALAPPDATA", Path.home() / "AppData" / "Local"))
    campus_candidates = (executable_dir / "campus.json", bundle_dir / "campus.json")
    campus_path = next((path for path in campus_candidates if path.is_file()), campus_candidates[0])
    return data_root / "下课顺路办" / "data" / "personal.sqlite", campus_path


def ask(title, default=None):
    hint = "" if default is None else f" [{default}]"
    value = input(f"{title}{hint}：").strip()
    return value if value or default is None else str(default)


def choose_ids(question, choices):
    available = {row["id"]: row["label"] for row in choices}
    print("可选编号：" + "，".join(f"{key}={label}" for key, label in available.items()))
    keys = ask(question + "（空格分隔，回车表示无）").split()
    if not set(keys) <= available.keys():
        raise ValueError("包含未知编号")
    return keys


def new_trip(store, catalog):
    trip_date = ask("行程日期", date.today().isoformat())
    labels = {t["id"]: t["label"] for t in catalog["tasks"]}
    places = list(dict.fromkeys(p for left, right, _ in catalog["edges"] for p in (left, right)))
    print("地点：" + "、".join(places))
    start = ask("起点", places[0])
    now = parse_clock(ask("出发时间", "11:45"))
    goal = ask("下节课教室（回车读取课表）") or None
    deadline = ask("上课时间（回车读取课表）")
    margin = ask("本次提前量（分钟，回车用个人默认值）")
    if store.pending():
        print("之前延期：" + "、".join(t["label"] for t in store.pending()))
    phrase = ask("今天要办什么（回车逐项选）")
    draft = None
    confirmed = False
    if phrase:
        try:
            draft = interpret(phrase, catalog)
            for key, tag in (("required", "必办"), ("optional", "可选")):
                print(tag + "：" + ("、".join(labels[k] for k in draft[key]) or "无"))
            confirmed = ask("使用这份草稿？输入 y 确认，回车改选").lower() == "y"
        except ValueError as error:
            print(error)
    if confirmed:
        required, optional = draft["required"], draft["optional"]
    else:
        required = choose_ids("必办事项", catalog["tasks"])
        optional = choose_ids("可选事项", [t for t in catalog["tasks"] if t["id"] not in required])
    trip = store.start(trip_date, start, now, required, optional, goal=goal,
                       class_time=parse_clock(deadline) if deadline else None,
                       buffer=int(margin) if margin else None)
    if draft:
        store.log(trip, "行程管家", "受理草稿", {**draft, "adopted": confirmed})
    return trip


def resume(store, trip):
    while True:
        snap = store.snapshot(trip)
        print(f"\n{snap['date']}　{snap['start']}　{clock(snap['now'])}")
        cmd = ask("1 行程卡　2 更新进度　3 查看日志　4 结束行程　0 返回", "1")
        if cmd == "0":
            return
        if cmd == "3":
            print(json.dumps(store.history(trip), ensure_ascii=False, indent=2))
            continue
        if snap["closed"]:
            print("本次行程已关闭，可查看日志。")
            continue
        if cmd == "4":
            carry = choose_ids("确认延期到下次的事项", snap["tasks"])
            if ask("输入 y 确认关闭").lower() == "y":
                store.close_trip(trip, carry=carry)
                return
            continue
        if cmd == "2":
            place = ask("当前位置", snap["start"])
            now = parse_clock(ask("现在几点", clock(snap["now"])))
            done = choose_ids("刚办完的事项", snap["tasks"])
            wait_for = ask("哪项排队有变化？输入编号（回车跳过）")
            queues = {wait_for: int(ask("预计排队分钟数"))} if wait_for else {}
            store.update(trip, place, now, done, queues)
        if cmd in ("1", "2"):
            print(format_card(store.snapshot(trip), run_trip(store, trip)))


def console(store):
    print("下课顺路办 · 个人行程\n" + store.catalog()["source"])
    while True:
        try:
            cmd = ask("\n1 新建行程　2 打开历史行程　3 修改默认提前量　0 退出")
            if cmd == "0":
                return
            if cmd == "1":
                trip = new_trip(store, store.catalog())
                print(format_card(store.snapshot(trip), run_trip(store, trip)))
                resume(store, trip)
            elif cmd == "2":
                trips = store.list_trips()
                if not trips:
                    print("还没有行程。")
                    continue
                for i, trip in enumerate(trips, 1):
                    print(i, trip["date"], trip["start"], "→", trip["goal"],
                          "已关闭" if trip["closed"] else "进行中")
                index = int(ask("序号", "1"))
                if not 1 <= index <= len(trips):
                    raise ValueError("序号超出范围")
                resume(store, trips[index-1]["trip_id"])
            elif cmd == "3":
                store.set_buffer(int(ask("默认提前到课的分钟数", store.get_buffer())))
        except ValueError as error:
            print(f"请确认：{error}")
        except (EOFError, KeyboardInterrupt):
            return


def demo(store):
    trip = store.start("2026-12-02", "教学楼A", 705, ["lunch", "print"], ["parcel"])
    print("【示例 1】午间行程")
    print(format_card(store.snapshot(trip), run_trip(store, trip)))
    store.update(trip, "驿站", 747, ["lunch", "print"], {"parcel": 20})
    print("\n【示例 2】12:27 到驿站，刚得知要排 20 分钟")
    print(format_card(store.snapshot(trip), run_trip(store, trip)))
    store.close_trip(trip, carry=["parcel"])
    print("\n确认延期到下次：" + "、".join(t["label"] for t in store.pending()))


def start_desktop(tk, run, store, sync_runtime=None):
    try:
        run(store, sync_runtime)
    except tk.TclError as error:
        if os.name != "nt" or "init.tcl" not in str(error):
            raise
        # 某些 Windows 映射目录在 Tcl 规范化路径时丢失一节，用原生长路径重试。
        root = Path(sys.base_prefix) / "tcl"
        locations = {"TCL_LIBRARY": root / f"tcl{tk.TclVersion}",
                     "TK_LIBRARY": root / f"tk{tk.TkVersion}"}
        if any(key in os.environ or not path.is_dir() for key, path in locations.items()):
            raise
        for key, path in locations.items():
            os.environ[key] = "//?/" + path.as_posix()
        try:
            run(store, sync_runtime)
        finally:
            for key in locations:
                del os.environ[key]


def main():
    parser = argparse.ArgumentParser(description="下课顺路办 · 校园课间规划")
    parser.add_argument("mode", choices=["desktop", "console", "demo"], default="desktop", nargs="?")
    parser.add_argument("--db", type=Path)
    parser.add_argument("--campus", type=Path)
    args = parser.parse_args()
    if args.mode == "demo":
        with TemporaryDirectory() as directory:
            store = Store(Path(directory) / "demo.sqlite", ROOT / "campus.json")
            try:
                demo(store)
            finally:
                store.close()
        return
    default_db, default_campus = default_paths()
    database = args.db or default_db
    campus = args.campus or default_campus
    if campus.resolve() == default_campus.resolve():
        from campus_data import working_campus

        store = Store(database, working_campus(campus, database), campus_source=campus)
    else:
        store = Store(database, campus)
    try:
        if args.mode == "desktop":
            from sync_runtime import SyncRuntime

            sync_runtime = SyncRuntime(store, database.parent / "sync")
            try:
                import tkinter as tk
                from desktop import run
            except ImportError as error:
                print(f"桌面组件不可用，改用文字界面。{error}")
            else:
                try:
                    start_desktop(tk, run, store, sync_runtime)
                    return
                except tk.TclError as error:
                    print(f"桌面窗口未能启动，改用文字界面。{error}")
        console(store)
    finally:
        store.close()


if __name__ == "__main__":
    main()
