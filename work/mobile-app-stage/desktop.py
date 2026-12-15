"""下课顺路办的单用户本地桌面入口。"""

import json
import base64
import re
from threading import Thread
import webbrowser
from datetime import date, datetime
import tkinter as tk
from tkinter import messagebox, ttk
from tkinter.scrolledtext import ScrolledText


def clock(minutes):
    return f"{minutes // 60:02}:{minutes % 60:02}"


def minutes(text, title):
    match = re.fullmatch(r"([01]?\d|2[0-3]):([0-5]\d)", text.strip().replace("：", ":"))
    if not match:
        raise ValueError(f"{title}请填 HH:MM，例如 11:45")
    return int(match[1]) * 60 + int(match[2])


def integer(text, title):
    try:
        n = int(text.strip())
    except ValueError:
        raise ValueError(f"{title}请填非负整数") from None
    if not 0 <= n <= 1440:
        raise ValueError(f"{title}须在 0–1440 分钟内")
    return n


def pairing_qr_image(payload):
    import qrcode

    code = qrcode.QRCode(
        error_correction=qrcode.constants.ERROR_CORRECT_M,
        box_size=5,
        border=4,
    )
    code.add_data(payload)
    code.make(fit=True)
    return code.make_image(fill_color="black", back_color="white")


def show_text(widget, text):
    widget.configure(state="normal")
    widget.delete("1.0", tk.END)
    widget.insert("1.0", text)
    widget.configure(state="disabled")


def field(parent, row, title, variable, options=None):
    ttk.Label(parent, text=title).grid(row=row, column=0, sticky="w", padx=(0, 10), pady=3)
    if options is None:
        widget = ttk.Entry(parent, textvariable=variable)
    else:
        widget = ttk.Combobox(parent, textvariable=variable, values=options, state="readonly")
    widget.grid(row=row, column=1, sticky="ew", pady=3)
    parent.columnconfigure(1, weight=1)
    return widget


class Desktop:
    def __init__(self, root, store, sync_runtime=None):
        self.root, self.store = root, store
        self.sync_runtime = sync_runtime
        self._pairing_window = None
        self._pairing_after_id = None
        self._poll_after_id = None
        self._active_cancel_token = None
        self._pending_rows = {}
        self._device_rows = {}
        self.catalog = store.catalog()
        self.items = {t["id"]: t for t in self.catalog["tasks"]}
        self.places = list(dict.fromkeys(v for a, b, _ in self.catalog["edges"] for v in (a, b)))
        self.trip = None
        self.trip_options = {}
        self.results = {}
        self.intent_draft = None
        self.draft_snapshot = None
        self.draft_result = None
        self.draft_signature = None
        self.resume_trip_id = None
        root.title("课间顺行 · GAPROUTE")
        root.geometry("1020x790")
        root.minsize(920, 700)
        self._style(root)
        main = ttk.Frame(root, padding=(18, 16))
        main.pack(fill="both", expand=True)
        masthead = ttk.Frame(main, style="Masthead.TFrame", padding=(16, 12))
        masthead.pack(fill="x", pady=(0, 12))
        ttk.Frame(masthead, width=4, style="AccentRule.TFrame").pack(
            side="left", fill="y", padx=(0, 13))
        heading = ttk.Frame(masthead, style="Masthead.TFrame")
        heading.pack(side="left", fill="x", expand=True)
        ttk.Label(heading, text="课间顺行 · GAPROUTE", style="MastheadTitle.TLabel").pack(anchor="w")
        ttk.Label(heading, text="把要办的事排进课间路线，途中更新后自动重排。",
                  style="MastheadSubtitle.TLabel").pack(anchor="w", pady=(2, 0))
        self.header_workbench_button = ttk.Button(
            masthead, text="打开双模可观测工作台", command=self.open_web_workbench,
        )
        self.header_workbench_button.pack(side="right")
        if self.sync_runtime is None:
            self.header_workbench_button.configure(state="disabled")
        self.tabs = ttk.Notebook(main)
        self.tabs.pack(fill="both", expand=True)
        self.new, self.current, self.profile = [ttk.Frame(self.tabs, padding=12) for _ in range(3)]
        self.schedule = ttk.Frame(self.tabs, padding=12)
        for tab, label in [(self.new, "安排课间"), (self.current, "我的计划"),
                           (self.profile, "个人记忆"), (self.schedule, "课表空窗")]:
            self.tabs.add(tab, text=label)
        self._new_tab()
        self._current_tab()
        self._profile_tab()
        self._schedule_tab()
        self.refresh()
        root.protocol("WM_DELETE_WINDOW", self.close_window)
        if self.sync_runtime is not None:
            self.sync_status = tk.StringVar(value="正在启动局域网同步…")
            self.sync_status_label.configure(textvariable=self.sync_status)
            self.start_sync_service()

    @staticmethod
    def _style(root):
        style = ttk.Style(root)
        if "clam" in style.theme_names():
            style.theme_use("clam")
        background = "#F2F6F8"
        surface = "#FFFFFF"
        ink = "#182E3C"
        muted = "#5C707D"
        navy = "#112B3A"
        accent = "#0C8F87"
        accent_hover = "#08766F"
        border = "#D8E2E8"

        root.configure(background=background)
        style.configure(".", font=("Microsoft YaHei UI", 10), foreground=ink)
        style.configure("TFrame", background=background)
        style.configure("TLabel", background=background, foreground=ink)
        style.configure("Secondary.TLabel", foreground=muted)
        style.configure("Section.TLabel", foreground=navy,
                        font=("Microsoft YaHei UI", 10, "bold"))
        style.configure("Masthead.TFrame", background=navy)
        style.configure("AccentRule.TFrame", background="#36C2B4")
        style.configure("MastheadTitle.TLabel", background=navy, foreground="#FFFFFF",
                        font=("Microsoft YaHei UI", 19, "bold"))
        style.configure("MastheadSubtitle.TLabel", background=navy, foreground="#BDD0D8",
                        font=("Microsoft YaHei UI", 9))
        style.configure("Panel.TLabelframe", background=surface, bordercolor=border,
                        padding=(10, 8), relief="solid")
        style.configure("Panel.TLabelframe.Label", background=surface, foreground=navy,
                        font=("Microsoft YaHei UI", 10, "bold"))
        style.configure("Panel.TFrame", background=surface)
        style.configure("PanelText.TLabel", background=surface, foreground=ink)
        style.configure("PanelMuted.TLabel", background=surface, foreground=muted)
        style.configure("Summary.TFrame", background="#E7F2F3")
        style.configure("SummaryLabel.TLabel", background="#E7F2F3", foreground=muted,
                        font=("Microsoft YaHei UI", 9))
        style.configure("SummaryValue.TLabel", background="#E7F2F3", foreground=navy,
                        font=("Microsoft YaHei UI", 22, "bold"))
        style.configure("SummaryWarning.TLabel", background="#E7F2F3", foreground="#B65338",
                        font=("Microsoft YaHei UI", 18, "bold"))
        style.configure("SummarySecondary.TLabel", background="#E7F2F3", foreground="#395563",
                        font=("Microsoft YaHei UI", 9))
        style.configure("SummaryMetric.TLabel", background="#E7F2F3", foreground=navy,
                        font=("Microsoft YaHei UI", 12, "bold"))
        style.configure("SummaryStatus.TLabel", background="#D7EAE9", foreground="#17645F",
                        padding=(8, 3), font=("Microsoft YaHei UI", 9, "bold"))
        style.configure("Recovery.TLabel", background="#F8ECE7", foreground="#8E3F2B",
                        padding=(9, 7), font=("Microsoft YaHei UI", 9, "bold"))
        style.configure("TRadiobutton", background=surface, foreground=ink, padding=(2, 1))
        style.map("TRadiobutton", foreground=[("selected", accent)])
        style.configure("TCheckbutton", background=surface, foreground=ink, padding=(2, 1))
        style.map("TCheckbutton", foreground=[("selected", accent)])
        style.configure("TNotebook", background=background, borderwidth=0, tabmargins=(0, 0, 0, 0))
        style.configure("TNotebook.Tab", padding=(16, 8), background="#E4EBEF",
                        foreground="#4D6471")
        style.map("TNotebook.Tab", background=[("selected", surface), ("active", "#DCE7EC")],
                  foreground=[("selected", accent), ("active", navy)])
        style.configure("TButton", padding=(11, 6), background="#E5EDF1",
                        foreground=navy, bordercolor=border)
        style.map("TButton", background=[("active", "#D8E5EA"), ("disabled", "#EEF2F4")],
                  foreground=[("disabled", "#93A2A9")])
        style.configure("Accent.TButton", padding=(14, 7), background=accent,
                        foreground="#FFFFFF", bordercolor=accent,
                        font=("Microsoft YaHei UI", 10, "bold"))
        style.map("Accent.TButton", background=[("active", accent_hover), ("disabled", "#A8C7C5")],
                  foreground=[("active", "#FFFFFF"), ("disabled", "#F5FAFA")])
        style.configure("TEntry", padding=6, fieldbackground=surface, bordercolor=border)
        style.map("TEntry", bordercolor=[("focus", accent)])
        style.configure("TCombobox", padding=5, fieldbackground=surface, bordercolor=border)
        style.map("TCombobox", fieldbackground=[("readonly", surface)],
                  bordercolor=[("focus", accent)], foreground=[("readonly", ink)])

    def button(self, parent, title, fn):
        def invoke():
            try:
                fn()
            except (ValueError, OSError, RuntimeError) as exc:
                messagebox.showerror("操作未完成", str(exc), parent=self.root)
        return ttk.Button(parent, text=title, command=invoke)

    def _new_tab(self):
        self.date = tk.StringVar(value=date.today().isoformat())
        previous_trips = self.store.list_trips()
        previous_origin = self._last_confirmed_departure(previous_trips)
        self.origin = tk.StringVar(value=previous_origin or self.places[0])
        self.departure = tk.StringVar(value=datetime.now().strftime("%H:%M"))
        self.goal, self.start_class, self.margin = [tk.StringVar() for _ in range(3)]
        self.sentence = tk.StringVar(value="先吃午饭，打印材料，快递有空再拿")
        self.planning_mode = tk.StringVar(value="rules")
        self.current_step = 1
        self.step_pages = [ttk.Frame(self.new) for _ in range(3)]
        self.step_heading = ttk.Label(self.new, text="1　时间与地点", style="Section.TLabel")
        self.step_heading.pack(anchor="w", pady=(0, 8))

        info_page, tasks_page, self.preview_page = self.step_pages
        info = ttk.LabelFrame(info_page, text="这段课间", style="Panel.TLabelframe")
        info.pack(fill="x")
        cols = [ttk.Frame(info), ttk.Frame(info)]
        for i, col in enumerate(cols):
            info.columnconfigure(i, weight=1, uniform="fields")
            col.grid(row=0, column=i, padx=6, sticky="ew")
        field(cols[0], 0, "日期", self.date)
        field(cols[0], 1, "出发时间", self.departure)
        field(cols[0], 2, "出发地点", self.origin, self.places)
        field(cols[1], 0, "上课地点", self.goal, [""] + self.places)
        field(cols[1], 1, "上课时间", self.start_class)
        field(cols[1], 2, "提前分钟", self.margin)
        self.schedule_hint = tk.StringVar()
        self.origin_hint = tk.StringVar(
            value="默认出发地点取自上次已确认的行程。" if previous_origin else "请选择当前所在地点。")
        ttk.Label(info, textvariable=self.origin_hint,
                  style="Secondary.TLabel", wraplength=760).grid(
                      row=2, column=0, columnspan=2, sticky="w", padx=6, pady=(3, 0))
        ttk.Label(info, textvariable=self.schedule_hint,
                  style="Secondary.TLabel", wraplength=760).grid(
                      row=3, column=0, columnspan=2, sticky="w", padx=6, pady=(3, 2))
        for variable in (self.date, self.departure, self.goal, self.start_class):
            variable.trace_add("write", lambda *_: self._update_schedule_hint())
        self._update_schedule_hint()
        self.resume_button = self.button(info_page, "继续未完成的行程", self.resume_active_trip)
        self.resume_button.pack(anchor="w", pady=(10, 0))
        self.resume_button.configure(state="disabled")
        self.step_one_next = self.button(info_page, "下一步：选择待办", lambda: self._show_step(2))
        self.step_one_next.configure(style="Accent.TButton")
        self.step_one_next.pack(anchor="e", pady=(12, 0))

        box = ttk.LabelFrame(tasks_page, text="选择要办的事", style="Panel.TLabelframe")
        box.pack(fill="both", expand=True)
        top = ttk.Frame(box)
        top.pack(fill="x", pady=(1, 7))
        ttk.Entry(top, textvariable=self.sentence).pack(side="left", fill="x", expand=True)
        self.button(top, "识别待办", self.recognize).pack(side="left", padx=(8, 0))
        self.recognition_status = ttk.Label(box, text="可以输入一句话识别，也可以直接手动选择。",
                                            style="PanelMuted.TLabel", wraplength=760)
        self.recognition_status.pack(anchor="w", pady=(0, 6))
        choose = ttk.Frame(box)
        choose.pack(fill="both", expand=True)
        self.choice_canvas = tk.Canvas(choose, height=220, background="#FFFFFF",
                                       highlightthickness=0, borderwidth=0)
        scrollbar = ttk.Scrollbar(choose, orient="vertical", command=self.choice_canvas.yview)
        self.choice_canvas.configure(yscrollcommand=scrollbar.set)
        self.choice_canvas.pack(side="left", fill="both", expand=True)
        scrollbar.pack(side="right", fill="y")
        self.choice_frame = ttk.Frame(self.choice_canvas)
        self.choice_window = self.choice_canvas.create_window((0, 0), window=self.choice_frame, anchor="nw")
        self.choice_frame.bind("<Configure>", lambda _: self.choice_canvas.configure(
            scrollregion=self.choice_canvas.bbox("all")))
        self.choice_canvas.bind("<Configure>", lambda event: self.choice_canvas.itemconfigure(
            self.choice_window, width=event.width))
        self.choices = {}
        self._render_task_choices()

        actions = ttk.Frame(tasks_page)
        actions.pack(fill="x", pady=(2, 0))
        self.button(actions, "新建学习微任务", self.add_learning_dialog).pack(side="left")
        self.button(actions, "上一步：时间与地点", lambda: self._show_step(1)).pack(side="right")
        self.preview_button = self.button(actions, "查看路线预演", self.start_preview_async)
        self.preview_button.configure(style="Accent.TButton")
        self.preview_button.pack(side="right", padx=(0, 8))
        self.mode_choice = ttk.Combobox(actions, textvariable=self.planning_mode, values=("rules", "llm-role"),
                                        state="readonly", width=12)
        self.mode_choice.pack(side="right", padx=(0, 8))
        self.stop_preview_button = self.button(actions, "停止规划", self.cancel_active_plan)
        self.stop_preview_button.configure(state="disabled")
        self.stop_preview_button.pack(side="right", padx=(0, 8))

        preview_box = ttk.LabelFrame(self.preview_page, text="路线预演", style="Panel.TLabelframe")
        preview_box.pack(fill="both", expand=True)
        self.preview_status = ttk.Label(preview_box, text="先选择待办，再查看经过审核的路线。",
                                        style="SummaryStatus.TLabel")
        self.preview_status.pack(anchor="w", pady=(0, 8))
        metric_row = ttk.Frame(preview_box, style="Panel.TFrame")
        metric_row.pack(fill="x", pady=(0, 8))
        self.preview_metrics = {}
        metric_specs = (("estimated_arrival", "预计到达"),
                        ("latest_arrival", "最晚到达"),
                        ("adjustable_minutes", "可调整余量"),
                        ("actual_class_early_minutes", "预计提前到课"),
                        ("required_lead_minutes", "要求提前到课"))
        for index, (key, title) in enumerate(metric_specs):
            metric = ttk.Frame(metric_row, style="Summary.TFrame", padding=(9, 7))
            metric.grid(row=0, column=index, sticky="nsew", padx=(0 if index == 0 else 6, 0))
            metric_row.columnconfigure(index, weight=1, uniform="preview_metrics")
            ttk.Label(metric, text=title, style="SummaryLabel.TLabel").pack(anchor="w")
            value = ttk.Label(metric, text="—", style="SummaryMetric.TLabel")
            value.pack(anchor="w", pady=(3, 0))
            self.preview_metrics[key] = value
        self.preview_summary = ttk.Label(preview_box, text="",
                                         style="PanelText.TLabel", wraplength=800)
        self.preview_summary.pack(anchor="w", fill="x", pady=(0, 5))
        timeline_frame = ttk.Frame(preview_box, style="Panel.TFrame")
        timeline_frame.pack(fill="both", expand=True)
        self.preview_timeline_canvas = tk.Canvas(timeline_frame, height=230, background="#FFFFFF",
                                                 highlightthickness=0, borderwidth=0)
        preview_scroll = ttk.Scrollbar(timeline_frame, orient="vertical",
                                       command=self.preview_timeline_canvas.yview)
        self.preview_timeline_canvas.configure(yscrollcommand=preview_scroll.set)
        self.preview_timeline_canvas.pack(side="left", fill="both", expand=True)
        preview_scroll.pack(side="right", fill="y")
        self.preview_timeline_segments = []
        self.preview_timeline_canvas.bind(
            "<Configure>", lambda _: self._draw_preview_timeline())
        self.preview_recovery = ttk.Label(
            self.preview_page, text="", style="Recovery.TLabel", wraplength=760)
        self.preview_recovery.pack(anchor="w", fill="x", pady=(8, 0))
        self.preview_recovery.pack_forget()
        recovery_actions = ttk.Frame(self.preview_page)
        recovery_actions.pack(fill="x", pady=(8, 0))
        self.change_time_button = self.button(
            recovery_actions, "修改时间与地点", lambda: self._show_step(1))
        self.change_time_button.pack(side="left")
        self.change_tasks_button = self.button(
            recovery_actions, "修改待办", lambda: self._show_step(2))
        self.change_tasks_button.pack(side="left", padx=(8, 0))
        self.button(recovery_actions, "返回待办", lambda: self._show_step(2)).pack(side="left", padx=(8, 0))
        self.confirm_draft_button = self.button(
            recovery_actions, "确认并保存行程", self.create)
        self.confirm_draft_button.configure(style="Accent.TButton", state="disabled")
        self.confirm_draft_button.pack(side="right")
        self.button(recovery_actions, "上一步：选择待办", lambda: self._show_step(2)).pack(
            side="right", padx=(0, 8))

        self._show_step(1)
        self._draft_traces = []
        self._watch_draft_inputs()

    def _show_step(self, step):
        if step not in (1, 2, 3):
            raise ValueError("行程安排步骤无效")
        for page in self.step_pages:
            page.pack_forget()
        self.current_step = step
        self.step_pages[step - 1].pack(fill="both", expand=True)
        titles = {1: "1　时间与地点", 2: "2　选择待办", 3: "3　查看路线"}
        self.step_heading.configure(text=titles[step])
        if step == 3:
            self._draw_preview_timeline()

    def _last_confirmed_departure(self, trips):
        for trip in trips:
            for entry in reversed(self.store.history(trip["trip_id"])):
                result = entry["detail"].get("result") if isinstance(entry["detail"], dict) else None
                if entry["event"] == "交付" and isinstance(result, dict) and result.get("status") == "ok":
                    return trip["start"]
        return None

    def resume_active_trip(self):
        if self.resume_trip_id is None:
            return
        self.load(self.resume_trip_id)
        self.tabs.select(self.current)

    def _draft_input_changed(self, *_):
        if self.draft_signature is not None and self.draft_signature != self._input_signature():
            self._invalidate_preview()
            self.preview_status.configure(text="输入已变化，请重新查看路线预演。")
            self.preview_recovery.configure(
                text="上一条路线预演已作废，请重新查看路线后再保存。")
            self.preview_recovery.pack(anchor="w", fill="x", pady=(8, 0))

    def _render_task_choices(self):
        previous = self.choices
        self.catalog = self.store.catalog()
        self.items = {task["id"]: task for task in self.catalog["tasks"]}
        self.choices = {}
        for child in self.choice_frame.winfo_children():
            child.destroy()

        sections = (("校园跑腿", [t for t in self.items.values() if t.get("kind") != "learning"]),
                    ("学习微任务", [t for t in self.items.values() if t.get("kind") == "learning"]))
        for column, (title, tasks) in enumerate(sections):
            group = ttk.LabelFrame(self.choice_frame, text=title, style="Panel.TLabelframe")
            group.grid(row=0, column=column, sticky="nsew", padx=(0 if column == 0 else 8, 4), pady=4)
            self.choice_frame.columnconfigure(column, weight=1, uniform="task_groups")
            if not tasks:
                ttk.Label(group, text="新建 5–20 分钟的学习事项后会出现在这里。",
                          style="PanelMuted.TLabel", wraplength=300).grid(
                              row=0, column=0, sticky="w", pady=4)
            for row_index, item in enumerate(tasks):
                key = item["id"]
                default = previous[key].get() if key in previous else (
                    "必办" if key in ("lunch", "print") else "可选" if key == "parcel" else "不办")
                value = tk.StringVar(value=default)
                self.choices[key] = value
                row = ttk.Frame(group, style="Panel.TFrame")
                row.grid(row=row_index, column=0, sticky="ew", pady=2)
                group.columnconfigure(0, weight=1)
                duration = f" · {item['service']} 分钟"
                ttk.Label(row, text=f"{item['label']} · {item['place']}{duration}",
                          width=20, wraplength=220, anchor="w", justify="left",
                          style="PanelText.TLabel").pack(side="left", fill="x", expand=True, anchor="w")
                for option in ("必办", "可选", "不办"):
                    ttk.Radiobutton(row, text=option, value=option, variable=value).pack(
                        side="left", padx=(3, 0))
        if hasattr(self, "_draft_traces"):
            self._watch_draft_inputs()

    def _watch_draft_inputs(self):
        for variable, trace_id in self._draft_traces:
            variable.trace_remove("write", trace_id)
        self._draft_traces.clear()
        watched_inputs = (self.date, self.origin, self.departure, self.goal,
                          self.start_class, self.margin, self.sentence, *self.choices.values())
        for variable in watched_inputs:
            trace_id = variable.trace_add("write", self._draft_input_changed)
            self._draft_traces.append((variable, trace_id))

    def add_learning_dialog(self):
        win = tk.Toplevel(self.root)
        win.title("新建学习微任务")
        win.geometry("420x270")
        win.transient(self.root)
        box = ttk.Frame(win, padding=18)
        box.pack(fill="both", expand=True)
        ttk.Label(box, text="学习任务", font=("Microsoft YaHei UI", 14, "bold")).grid(
            row=0, column=0, columnspan=2, sticky="w", pady=(0, 10))
        label = tk.StringVar()
        place = tk.StringVar(value=self.places[0])
        duration = tk.StringVar(value="10")
        field(box, 1, "任务名称", label)
        field(box, 2, "学习地点", place, self.places)
        ttk.Label(box, text="预计时长", style="Secondary.TLabel").grid(
            row=3, column=0, sticky="w", padx=(0, 10), pady=3)
        ttk.Spinbox(box, from_=5, to=20, increment=5, textvariable=duration, width=8).grid(
            row=3, column=1, sticky="w", pady=3)
        ttk.Label(box, text="每项 5–20 分钟，创建后可加入课间计划。",
                  style="Secondary.TLabel").grid(row=4, column=0, columnspan=2,
                                                  sticky="w", pady=(6, 12))

        def save():
            try:
                task_id = self.store.add_learning_task(label.get(), place.get(), integer(duration.get(), "学习时长"))
            except ValueError as error:
                messagebox.showerror("无法保存", str(error), parent=win)
                return
            self._render_task_choices()
            self.choices[task_id].set("可选")
            self.sentence.set(label.get().strip())
            win.destroy()

        save_button = self.button(box, "保存学习任务", save)
        save_button.configure(style="Accent.TButton")
        save_button.grid(row=5, column=0, sticky="w")
        ttk.Button(box, text="取消", command=win.destroy).grid(row=5, column=1, sticky="e")
        win.grab_set()

    def _update_schedule_hint(self):
        if self.goal.get().strip() and self.start_class.get().strip():
            self.schedule_hint.set("按你填写的上课地点和时间核算到课要求。")
            return
        try:
            selected_date = date.fromisoformat(self.date.get().strip())
            departure = minutes(self.departure.get(), "出发时间")
            requested_time = minutes(self.start_class.get(), "上课时间") if self.start_class.get().strip() else None
        except ValueError:
            self.schedule_hint.set("填写有效日期和出发时间后，可查看匹配的课表来源。")
            return

        candidates = [course for course in self.catalog.get("schedule", [])
                      if course["valid_from"] <= selected_date.isoformat() <= course["valid_to"]
                      and selected_date.isoweekday() in course["weekdays"]
                      and course["time"] >= departure
                      and (not self.goal.get().strip() or course["place"] == self.goal.get().strip())
                      and (requested_time is None or course["time"] == requested_time)]
        if not candidates:
            self.schedule_hint.set("没有匹配的下一节课，请填写上课地点和时间。")
            return
        course = min(candidates, key=lambda item: item["time"])
        same_time_places = {item["place"] for item in candidates if item["time"] == course["time"]}
        source = course.get("source", "学期课表")
        if len(same_time_places) > 1:
            self.schedule_hint.set(f"{source}在 {clock(course['time'])} 有多个教室，请填写地点确认。")
            return
        self.schedule_hint.set(
            f"将使用{source}：{course['place']}，{clock(course['time'])}。提前量留空时使用个人设置。")

    def revise_current_plan(self):
        if self.trip is None:
            raise ValueError("先选择要调整的行程")
        snapshot = self.store.snapshot(self.trip)
        self.date.set(snapshot["date"])
        self.origin.set(snapshot["start"])
        self.departure.set(clock(snapshot["now"]))
        self.goal.set(snapshot["goal"])
        self.start_class.set(clock(snapshot.get("class_time", snapshot["deadline"])))
        self.margin.set(str(snapshot.get("buffer", 0)))
        for value in self.choices.values():
            value.set("不办")
        for task in snapshot["tasks"]:
            if task["id"] in self.choices:
                self.choices[task["id"]].set("必办" if task["required"] else "可选")
        self.intent_draft = None
        self.recognition_status.configure(
            text="已带入当前地点、时间和未完成事项。调整后查看新路线预演。")
        self._invalidate_preview()
        self.tabs.select(self.new)
        self._show_step(1)

    def _current_tab(self):
        head = ttk.Frame(self.current)
        head.pack(fill="x")
        ttk.Label(head, text="当前行程", style="Section.TLabel").pack(side="left", padx=(0, 10))
        self.selected = tk.StringVar()
        self.selector = ttk.Combobox(head, state="readonly", textvariable=self.selected)
        self.selector.pack(side="left", fill="x", expand=True)
        self.selector.bind("<<ComboboxSelected>>", lambda _: self.load(self.trip_options[self.selected.get()]))
        self.button(head, "查看日志", self.logs).pack(side="left", padx=(8, 0))
        summary = ttk.Frame(self.current, style="Summary.TFrame", padding=(13, 9))
        summary.pack(fill="x", pady=(9, 7))
        primary = ttk.Frame(summary, style="Summary.TFrame")
        primary.pack(side="left", fill="x", expand=True)
        ttk.Label(primary, text="预计到达", style="SummaryLabel.TLabel").pack(anchor="w")
        self.summary = ttk.Label(primary, text="—", style="SummaryValue.TLabel")
        self.summary.pack(anchor="w")
        self.summary_context = ttk.Label(primary, text="创建行程后显示抵达地点。",
                                         style="SummarySecondary.TLabel", wraplength=340)
        self.summary_context.pack(anchor="w")

        metrics = ttk.Frame(summary, style="Summary.TFrame")
        metrics.pack(side="right", padx=(12, 0))
        self.trip_status = ttk.Label(metrics, text="等待行程", style="SummaryStatus.TLabel")
        self.trip_status.grid(row=0, column=0, columnspan=3, sticky="e", pady=(0, 6))
        ttk.Label(metrics, text="最晚到达", style="SummaryLabel.TLabel").grid(
            row=1, column=0, sticky="w", padx=(0, 16))
        ttk.Label(metrics, text="可调整余量", style="SummaryLabel.TLabel").grid(
            row=1, column=1, sticky="w", padx=(0, 16))
        ttk.Label(metrics, text="预计提前到课", style="SummaryLabel.TLabel").grid(
            row=1, column=2, sticky="w")
        self.latest_arrival_value = ttk.Label(metrics, text="—", style="SummaryMetric.TLabel")
        self.latest_arrival_value.grid(row=2, column=0, sticky="w", padx=(0, 16))
        self.remaining_value = ttk.Label(metrics, text="—", style="SummaryMetric.TLabel")
        self.remaining_value.grid(row=2, column=1, sticky="w", padx=(0, 16))
        self.class_buffer_value = ttk.Label(metrics, text="—", style="SummaryMetric.TLabel")
        self.class_buffer_value.grid(row=2, column=2, sticky="w")
        ttk.Label(metrics, text="要求提前到课", style="SummaryLabel.TLabel").grid(
            row=3, column=0, sticky="w", pady=(5, 0))
        self.required_lead_value = ttk.Label(metrics, text="—", style="SummaryMetric.TLabel")
        self.required_lead_value.grid(row=4, column=0, sticky="w")

        self.reason = ttk.Label(self.current, text="", style="Secondary.TLabel", wraplength=850)
        self.reason.pack(fill="x", anchor="w", pady=(0, 3))
        timeline_box = ttk.Frame(self.current, style="Panel.TFrame", padding=(6, 4))
        timeline_box.pack(fill="both", expand=True, pady=(2, 6))
        self.timeline_canvas = tk.Canvas(timeline_box, height=115, background="#FFFFFF",
                                         highlightthickness=0, borderwidth=0)
        timeline_scroll = ttk.Scrollbar(timeline_box, orient="vertical",
                                        command=self.timeline_canvas.yview)
        self.timeline_canvas.configure(yscrollcommand=timeline_scroll.set)
        self.timeline_canvas.pack(side="left", fill="both", expand=True, padx=(10, 0), pady=6)
        timeline_scroll.pack(side="right", fill="y", padx=(0, 6), pady=6)
        self.timeline_canvas.bind("<Configure>", self._resize_timeline)
        self.timeline_segments = []
        self.timeline_width = 0
        self.route_note = ttk.Label(self.current, text="", style="Secondary.TLabel", wraplength=850)
        self.route_note.pack(fill="x", anchor="w", pady=(0, 4))
        self.current_recovery = ttk.Frame(self.current, style="Panel.TFrame", padding=(8, 5))
        self.current_recovery_note = ttk.Label(
            self.current_recovery, text="", style="Recovery.TLabel", wraplength=650)
        self.current_recovery_note.pack(side="left", fill="x", expand=True)
        self.revise_current_button = self.button(
            self.current_recovery, "用当前进度调整下一版计划", self.revise_current_plan)
        self.revise_current_button.pack(side="right", padx=(8, 0))
        update = ttk.LabelFrame(self.current, text="途中进度", style="Panel.TLabelframe")
        update.pack(fill="x", pady=(0, 2))
        self.place, self.time = tk.StringVar(), tk.StringVar()
        location_fields = ttk.Frame(update, style="Panel.TFrame")
        location_fields.pack(fill="x")
        location = ttk.Frame(location_fields, style="Panel.TFrame")
        location.grid(row=0, column=0, sticky="ew", padx=(0, 12))
        current_time = ttk.Frame(location_fields, style="Panel.TFrame")
        current_time.grid(row=0, column=1, sticky="ew")
        location_fields.columnconfigure(0, weight=1, uniform="progress_fields")
        location_fields.columnconfigure(1, weight=1, uniform="progress_fields")
        field(location, 0, "现在的位置", self.place, self.places)
        field(current_time, 0, "现在的时间", self.time)
        task_list = ttk.Frame(update, style="Panel.TFrame")
        task_list.pack(fill="x", pady=(5, 0))
        self.task_canvas = tk.Canvas(task_list, height=132, background="#FFFFFF",
                                     highlightthickness=0, borderwidth=0)
        task_scroll = ttk.Scrollbar(task_list, orient="vertical", command=self.task_canvas.yview)
        self.task_canvas.configure(yscrollcommand=task_scroll.set)
        self.task_canvas.pack(side="left", fill="x", expand=True)
        task_scroll.pack(side="right", fill="y")
        self.task_rows = ttk.Frame(self.task_canvas, style="Panel.TFrame")
        self.task_window = self.task_canvas.create_window((0, 0), window=self.task_rows, anchor="nw")
        self.task_rows.bind("<Configure>", lambda _: self.task_canvas.configure(
            scrollregion=self.task_canvas.bbox("all")))
        self.task_canvas.bind("<Configure>", self._resize_task_rows)
        self.task_canvas.bind("<MouseWheel>", self._scroll_task_rows)
        self.task_labels = {}
        self.done, self.queues = {}, {}
        actions = ttk.Frame(self.current)
        actions.pack(fill="x", pady=(5, 0))
        self.apply_button = self.button(actions, "保存进度并重排", self.record_progress)
        self.apply_button.configure(style="Accent.TButton")
        self.replan_button = self.button(actions, "重新规划", self.start_replan_async)
        self.end_button = self.button(actions, "结束行程…", self.finish_dialog)
        self.end_button.pack(side="left")
        self.apply_button.pack(side="right")
        self.replan_button.pack(side="right", padx=(0, 7))
        self.stop_replan_button = self.button(actions, "停止规划", self.cancel_active_plan)
        self.stop_replan_button.configure(state="disabled")
        self.stop_replan_button.pack(side="right", padx=(0, 7))
        for btn in (self.apply_button, self.replan_button, self.end_button):
            btn.configure(state="disabled")

    def _resize_timeline(self, event):
        if abs(event.width - self.timeline_width) > 8:
            self.timeline_width = event.width
            self._draw_timeline()

    def _resize_task_rows(self, event):
        self.task_canvas.itemconfigure(self.task_window, width=event.width)
        wraplength = max(220, event.width - 190)
        for label in self.task_labels.values():
            label.configure(wraplength=wraplength)

    def _scroll_task_rows(self, event):
        self.task_canvas.yview_scroll(-int(event.delta / 120), "units")

    def _draw_timeline(self):
        self._draw_timeline_on(self.timeline_canvas, self.timeline_segments)

    def _draw_preview_timeline(self):
        self._draw_timeline_on(self.preview_timeline_canvas, self.preview_timeline_segments)

    def _draw_timeline_on(self, canvas, segments):
        canvas.delete("all")
        width = max(canvas.winfo_width(), 720)
        if not segments:
            canvas.create_text(24, 25, anchor="nw", text="创建行程后，步行、事项、排队与到课余量会按时间顺序显示。",
                               fill="#5C707D", font=("Microsoft YaHei UI", 10))
            canvas.configure(scrollregion=(0, 0, width, 64))
            return

        colors = {"walk": "#8497A2", "wait": "#C18139", "queue": "#C86B45",
                  "errand": "#0C8F87", "learning": "#5D78A0", "buffer": "#557E74"}
        labels = {"walk": "步行", "wait": "等候", "queue": "排队", "errand": "跑腿",
                  "learning": "学习", "buffer": "余量"}
        top = 16
        rail_x = 24
        text_width = max(160, width - 340)
        marker_positions = []
        y = top
        for segment in segments:
            color = colors[segment["kind"]]
            canvas.create_oval(rail_x - 5, y + 3, rail_x + 5, y + 13,
                               fill=color, outline="")
            marker_positions.append(y + 8)
            period = f"{clock(segment['start'])}–{clock(segment['end'])}"
            canvas.create_text(46, y, anchor="nw", text=period,
                               fill="#274354", font=("Microsoft YaHei UI", 10, "bold"))
            title = canvas.create_text(164, y, anchor="nw", text=segment["title"],
                                       fill="#182E3C", font=("Microsoft YaHei UI", 10, "bold"),
                                       width=text_width)
            title_box = canvas.bbox(title)
            title_height = title_box[3] - title_box[1]
            detail_y = y + max(22, title_height + 4)
            detail = f"{labels[segment['kind']]} · {segment['minutes']} 分钟 · {segment['place']}"
            detail_item = canvas.create_text(164, detail_y, anchor="nw", text=detail,
                                             fill=color, font=("Microsoft YaHei UI", 9),
                                             width=text_width)
            detail_box = canvas.bbox(detail_item)
            y = max(y + 52, detail_box[3] + 8)
        for previous, current in zip(marker_positions, marker_positions[1:]):
            line = canvas.create_line(rail_x, previous, rail_x, current,
                                      fill="#C9D8DE", width=2)
            canvas.tag_lower(line)
        height = max(64, y + 8)
        canvas.configure(scrollregion=(0, 0, width, height))

    def draw_timeline(self, segments):
        self.timeline_segments = segments
        self._draw_timeline()

    def _profile_tab(self):
        self.pref = tk.StringVar(value=str(self.store.get_buffer()))
        box = ttk.LabelFrame(self.profile, text="个人设置", style="Panel.TLabelframe")
        box.pack(fill="x")
        field(box, 0, "平时提前几分钟到教室", self.pref)
        self.button(box, "保存个人设置", self.save_pref).grid(row=0, column=2, padx=6)
        pending = ttk.LabelFrame(self.profile, text="已确认延期的事项", style="Panel.TLabelframe")
        pending.pack(fill="x", pady=(10, 0))
        self.backlog = ttk.Label(pending, style="PanelText.TLabel", wraplength=640)
        self.backlog.pack(anchor="w")
        ttk.Label(pending, text="在新行程里选中待办，完成后会从清单移除。",
                  style="PanelMuted.TLabel", wraplength=640).pack(anchor="w", pady=(5, 0))
        sync = ttk.LabelFrame(self.profile, text="手机与电脑同步", style="Panel.TLabelframe")
        sync.pack(fill="x", pady=(10, 0))
        self.sync_status_label = ttk.Label(
            sync, text="同步服务未启动", style="PanelText.TLabel", wraplength=640,
        )
        self.sync_status_label.pack(anchor="w", pady=(0, 7))
        actions = ttk.Frame(sync, style="Panel.TFrame")
        actions.pack(fill="x")
        self.sync_service_button = self.button(actions, "启动同步服务", self.start_sync_service)
        self.sync_service_button.pack(side="left")
        self.pairing_button = self.button(actions, "管理手机设备", self.open_pairing_window)
        self.pairing_button.pack(side="left", padx=(7, 0))
        self.workbench_button = self.button(actions, "打开双模可观测工作台", self.open_web_workbench)
        self.workbench_button.pack(side="left", padx=(7, 0))
        if self.sync_runtime is None:
            self.sync_service_button.configure(state="disabled")
            self.pairing_button.configure(state="disabled")
            self.workbench_button.configure(state="disabled")

    def _schedule_tab(self):
        from schedule_intelligence import list_timetable_templates

        self.schedule_overview = None
        self.schedule_draft = None
        self.schedule_prefills = {}
        controls = ttk.Frame(self.schedule)
        controls.pack(fill="x", pady=(0, 7))
        self.schedule_template = tk.StringVar(value="jlu_standard")
        ttk.Label(controls, text="作息模板").pack(side="left", padx=(0, 5))
        self.schedule_template_choice = ttk.Combobox(
            controls, textvariable=self.schedule_template,
            values=tuple(row["id"] for row in list_timetable_templates()),
            state="readonly", width=18)
        self.schedule_template_choice.pack(side="left")
        from mobility import list_mobility_profiles
        self.schedule_mobility_mode = tk.StringVar(value="walk")
        self.schedule_mobility_choice = ttk.Combobox(
            controls, textvariable=self.schedule_mobility_mode,
            values=tuple(profile["name"] for profile in list_mobility_profiles()),
            state="readonly", width=12)
        self.schedule_mobility_choice.pack(side="left", padx=(7, 0))
        self.schedule_mobility_choice.bind("<<ComboboxSelected>>",
                                           lambda _: self.change_schedule_mobility())
        self.button(controls, "粘贴取件码/通知入池", self.open_schedule_notice_dialog).pack(side="left", padx=5)
        self.button(controls, "导出当前行程 .ics 闹钟",
                    self.export_schedule_trip_calendar).pack(side="left", padx=5)
        self.schedule_template_choice.bind(
            "<<ComboboxSelected>>", lambda _: self._invalidate_schedule_draft())
        self.button(controls, "刷新全周分析", self.refresh_schedule_analysis).pack(side="left", padx=5)
        self.button(controls, "导入课表文件", self.load_schedule_file).pack(side="left", padx=5)
        self.button(controls, "解析课表草稿", self.parse_schedule_text).pack(side="left", padx=5)
        self.schedule_apply_button = self.button(controls, "确认写入课表", self.apply_schedule_draft)
        self.schedule_apply_button.pack(side="left", padx=5)
        self.schedule_status = tk.StringVar(value="粘贴课表文本后解析，核对摘要与冲突再确认写入。")
        ttk.Label(self.schedule, textvariable=self.schedule_status, style="Secondary.TLabel",
                  wraplength=850).pack(fill="x", anchor="w", pady=(0, 5))
        self.schedule_text = ScrolledText(self.schedule, height=4, wrap="word",
                                          font=("Microsoft YaHei UI", 9))
        self.schedule_text.pack(fill="x", pady=(0, 8))
        self.schedule_text.edit_modified(False)
        self.schedule_text.bind("<<Modified>>", self._schedule_text_changed)

        content = ttk.Panedwindow(self.schedule, orient="horizontal")
        content.pack(fill="both", expand=True)
        left = ttk.LabelFrame(content, text="全周净可用空窗", style="Panel.TLabelframe")
        right = ttk.Frame(content)
        content.add(left, weight=3)
        content.add(right, weight=2)
        window_columns = ("weekday", "time", "tier", "places", "walk", "net")
        self.schedule_window_tree = ttk.Treeview(left, columns=window_columns,
                                                 show="headings", height=14, selectmode="browse")
        labels = {"weekday": "星期", "time": "时段", "tier": "分级", "places": "起止楼栋",
                  "walk": "步行", "net": "净余量"}
        widths = {"weekday": 58, "time": 110, "tier": 110, "places": 205, "walk": 70, "net": 75}
        for column in window_columns:
            self.schedule_window_tree.heading(column, text=labels[column])
            self.schedule_window_tree.column(column, width=widths[column], minwidth=45,
                                             stretch=column == "places", anchor="w")
        self.schedule_window_tree.pack(fill="both", expand=True, padx=5, pady=5)

        recommendations = ttk.LabelFrame(right, text="待办最佳空窗", style="Panel.TLabelframe")
        recommendations.pack(fill="both", expand=True)
        self.schedule_recommendation_tree = ttk.Treeview(
            recommendations, columns=("task", "slot", "detour", "remaining"),
            show="headings", height=7, selectmode="browse")
        for column, title, width in (("task", "事项", 140), ("slot", "星期与时段", 150),
                                     ("detour", "绕行", 65), ("remaining", "余量", 65)):
            self.schedule_recommendation_tree.heading(column, text=title)
            self.schedule_recommendation_tree.column(column, width=width, minwidth=45,
                                                     stretch=column == "task", anchor="w")
        self.schedule_recommendation_tree.pack(fill="both", expand=True, padx=5, pady=5)
        self.schedule_recommendation_reason = tk.StringVar(value="选择推荐项查看安排理由。")
        ttk.Label(recommendations, textvariable=self.schedule_recommendation_reason,
                  style="PanelMuted.TLabel", wraplength=420, justify="left").pack(
                      fill="x", padx=6, pady=(0, 5))
        self.schedule_recommendation_details = {}
        self.schedule_window_tree.bind(
            "<<TreeviewSelect>>", lambda _: self.schedule_recommendation_tree.selection_remove(
                *self.schedule_recommendation_tree.selection()))
        self.schedule_recommendation_tree.bind(
            "<<TreeviewSelect>>", lambda _: self.schedule_window_tree.selection_remove(
                *self.schedule_window_tree.selection()))
        self.schedule_recommendation_tree.bind(
            "<<TreeviewSelect>>", self._show_schedule_recommendation_reason, add="+")
        self.schedule_diagnosis = tk.StringVar(value="全周体检摘要加载中。")
        self.schedule_room_alerts = tk.StringVar(value="")
        self.schedule_format = "auto"
        ttk.Label(right, textvariable=self.schedule_room_alerts, style="PanelMuted.TLabel",
                  wraplength=330, justify="left").pack(fill="x", padx=8, pady=4)
        ttk.Label(right, textvariable=self.schedule_diagnosis, style="PanelMuted.TLabel",
                  wraplength=420, justify="left").pack(fill="x", pady=(8, 0))
        self.schedule_batch2_summary = tk.StringVar(value="")
        ttk.Label(right, textvariable=self.schedule_batch2_summary, style="PanelMuted.TLabel",
                  wraplength=420, justify="left").pack(fill="x", pady=(8, 0))
        self.schedule_arrange_button = self.button(
            self.schedule, "用选中空窗安排课间", self.arrange_selected_schedule_slot)
        self.schedule_arrange_button.configure(style="Accent.TButton")
        self.schedule_arrange_button.pack(fill="x", pady=(8, 0))
        self.refresh_schedule_analysis()

    def refresh_schedule_analysis(self):
        from schedule_intelligence import build_schedule_overview

        self.catalog = self.store.catalog()
        modes = {"walk": "常规步行", "bike": "骑行跨区", "snow": "雨雪慢行"}
        self.schedule_mobility_mode.set(modes[self.store.get_mobility_settings()["mode"]])
        self.schedule_overview = build_schedule_overview(self.store, use_llm=False)
        analysis = self.schedule_overview["analysis"]
        self.schedule_prefills.clear()
        for item in self.schedule_window_tree.get_children():
            self.schedule_window_tree.delete(item)
        for item in self.schedule_recommendation_tree.get_children():
            self.schedule_recommendation_tree.delete(item)
        self.schedule_recommendation_details.clear()
        for window in analysis["windows"]:
            window_id = window["window_id"]
            label = "全天空闲" if window["kind"] == "full_day_free" else window["tier_label"]
            places = ("未指定地点" if window["kind"] == "full_day_free" else
                      f"{window['from_place'] or '未指定'} → {window['to_place'] or '未指定'}")
            self.schedule_window_tree.insert(
                "", "end", iid=window_id,
                values=(f"周{window['weekday']}",
                        "全天" if window["kind"] == "full_day_free" else
                        f"{window['start_time']}–{window['end_time']}", label, places,
                        f"{window['commute_minutes']} 分钟", f"{window['net_minutes']} 分钟"))
            self.schedule_prefills[window_id] = window["prefill_trip"]
        for index, recommendation in enumerate(self.schedule_overview["recommendations"]):
            key = f"recommendation-{index}"
            label = ("跨日积压 · " if recommendation["is_pending"] else "") + recommendation["label"]
            self.schedule_recommendation_tree.insert(
                "", "end", iid=key,
                values=(label, f"周{recommendation['weekday']} " + "–".join(
                    clock(value) for value in recommendation["time_range"]),
                    f"+{recommendation['detour_minutes']} 分钟",
                    f"{recommendation['net_minutes_after']} 分钟"))
            self.schedule_prefills[key] = recommendation["prefill_trip"]
            self.schedule_recommendation_details[key] = recommendation
        diagnosis = self.schedule_overview["diagnosis"]
        alerts = self.schedule_overview.get("room_switch_alerts", [])
        self.schedule_room_alerts.set("本周→下周换教室与线上预警\n" + "\n".join(
            f"{alert['title']} 周{alert['weekday']} {clock(alert['time'])}："
            f"{'线上' if alert.get('current_delivery') == 'online' else (alert.get('current_place', '') + ' ' + alert.get('current_room', '')).strip()} → "
            f"{'线上' if alert.get('next_delivery') == 'online' else (alert.get('next_place', '') + ' ' + alert.get('next_room', '')).strip()}"
            for alert in alerts) if alerts else "本周没有检测到下周教室或线上状态变化。")
        heavy = "、".join(f"周{day}" for day in diagnosis["heavy_days"]) or "无"
        tips = "；".join(diagnosis["off_peak_tips"][:2])
        self.schedule_diagnosis.set(
            f"{diagnosis.get('headline', '本周课表体检')}（规则诊断）\n{diagnosis['summary']}\n"
            f"满课高压日：{heavy}\n错峰建议：{tips}\n"
            f"主干课复习锚点：{len(diagnosis['study_anchors'])} 个")
        self.schedule_status.set(
            f"本周 {len(analysis['windows'])} 个空窗 · {len(self.schedule_overview['recommendations'])} 条待办与学习建议")
        from study_planner import plan_long_task_chunks
        batch_plan = plan_long_task_chunks(self.store)
        open_tasks = self.store.list_long_tasks()
        gaps = sum(row["unscheduled_minutes"] for row in batch_plan["unscheduled"])
        notices = len(self.store.list_inbox_notices())
        chunks = len(batch_plan["chunks"])
        task_names = "、".join(task["title"] for task in open_tasks[:3]) or "暂无待办长任务"
        self.schedule_batch2_summary.set(
            f"长任务自动拆块：{chunks} 个学习分块 · {len(open_tasks)} 项待办（{task_names}）" +
            (f" · 截止缺口 {gaps} 分钟" if gaps else " · 无截止缺口") +
            f"\n待办通知 {notices} 项 · 当前 {modes[self.store.get_mobility_settings()['mode']]}通行")

    def change_schedule_mobility(self):
        modes = {"常规步行": "walk", "骑行跨区": "bike", "雨雪慢行": "snow"}
        mode = modes[self.schedule_mobility_mode.get()]
        current = self.store.get_mobility_settings()
        self.store.set_mobility_settings(mode, current["blocked_edges"])
        self.refresh_schedule_analysis()
        self.schedule_status.set("通行方式已切换，并重新计算全周空窗与长任务拆块。")

    def open_schedule_notice_dialog(self):
        import tkinter as tk
        from tkinter.scrolledtext import ScrolledText

        dialog = tk.Toplevel(self.root)
        dialog.title("取件码/通知快速入池")
        dialog.transient(self.root)
        dialog.geometry("510x300")
        self.schedule_notice_dialog = dialog
        ttk.Label(dialog, text="粘贴快递短信或课程群通知").pack(anchor="w", padx=12, pady=(12, 3))
        self.schedule_notice_text = ScrolledText(dialog, height=5, wrap="word")
        self.schedule_notice_text.pack(fill="x", padx=12)
        self.schedule_notice_status = tk.StringVar(value="解析草稿后确认写入通知待办池。")
        ttk.Label(dialog, textvariable=self.schedule_notice_status, wraplength=470).pack(
            fill="x", padx=12, pady=6)
        actions = ttk.Frame(dialog)
        actions.pack(fill="x", padx=12, pady=6)
        self.button(actions, "解析通知草稿", self.parse_schedule_notice).pack(side="left")
        self.button(actions, "确认入池", self.apply_schedule_notice).pack(side="left", padx=8)
        return dialog

    def parse_schedule_notice(self):
        from errand_inbox import parse_notice_draft

        text = self.schedule_notice_text.get("1.0", "end-1c")
        result = parse_notice_draft(text, catalog=self.store.catalog(), use_llm=False)
        self.schedule_notice_draft = result["draft"]
        self.schedule_notice_status.set(
            "已解析：" + self.schedule_notice_draft["title"] + " · " +
            self.schedule_notice_draft["place"] +
            ("；地点需要核对：" + result["unmapped_place"] if result["unmapped_place"] else ""))
        return result

    def apply_schedule_notice(self):
        if not getattr(self, "schedule_notice_draft", None):
            self.parse_schedule_notice()
        notice = self.store.add_inbox_notice(**self.schedule_notice_draft)
        self.schedule_notice_draft = None
        self.schedule_notice_status.set("通知已加入课间待办，编号 " + notice["id"])
        self.refresh_schedule_analysis()
        return notice

    def export_schedule_trip_calendar(self):
        from tkinter import filedialog
        from errand_inbox import export_trip_ics

        trip = next((row for row in self.store.list_trips() if not row["closed"]), None)
        if trip is None:
            trip = next(iter(self.store.list_trips()), None)
        if trip is None:
            raise ValueError("请先创建一条行程，再导出撤离闹钟日历。")
        snapshot = self.store.snapshot(trip["trip_id"])
        result = self._saved_result(snapshot)
        if result is None:
            raise ValueError("当前行程尚无已规划结果，请先完成路线规划。")
        path = filedialog.asksaveasfilename(
            parent=self.root, title="导出行程闹钟日历",
            defaultextension=".ics", filetypes=(("日历文件", "*.ics"),))
        if not path:
            return
        from pathlib import Path
        Path(path).write_bytes(export_trip_ics(snapshot, result).encode("utf-8"))
        self.schedule_status.set("当前行程撤离闹钟已导出：" + path)

    def load_schedule_file(self):
        from tkinter import filedialog

        path = filedialog.askopenfilename(
            parent=self.root, title="导入课表文件",
            filetypes=(("课表文件", "*.txt *.csv *.ics *.json *.xlsx"), ("所有文件", "*.*")))
        if not path:
            return
        if path.lower().endswith(".xlsx"):
            with open(path, "rb") as source:
                content = base64.b64encode(source.read()).decode("ascii")
            self.schedule_format = "xlsx"
        else:
            with open(path, encoding="utf-8-sig") as source:
                content = source.read()
            self.schedule_format = "auto"
        self.schedule_text.delete("1.0", tk.END)
        self.schedule_text.insert("1.0", content)
        self.schedule_text.edit_modified(False)
        self.schedule_status.set(f"已载入课表文件 {path}，请解析并核对草稿。")

    def _schedule_text_changed(self, _event=None):
        if self.schedule_text.edit_modified():
            self.schedule_text.edit_modified(False)
            self.schedule_format = "auto"
            self._invalidate_schedule_draft()

    def _invalidate_schedule_draft(self):
        if self.schedule_draft is None:
            return
        self.schedule_draft = None
        self.schedule_apply_button.configure(state="disabled")
        self.schedule_status.set("课表文本或作息模板已变化，请重新解析草稿。")

    def _show_schedule_recommendation_reason(self, _event=None):
        selected = self.schedule_recommendation_tree.selection()
        recommendation = self.schedule_recommendation_details.get(selected[0]) if selected else None
        self.schedule_recommendation_reason.set(
            recommendation["reason"] if recommendation else "选择推荐项查看安排理由。")

    def parse_schedule_text(self):
        from schedule_intelligence import parse_schedule_draft

        self.schedule_draft = parse_schedule_draft(
            self.schedule_text.get("1.0", "end-1c"), catalog=self.store.catalog(),
            fmt=self.schedule_format, template_id=self.schedule_template.get(), use_llm=False)
        self.schedule_text.edit_modified(False)
        draft = self.schedule_draft
        warnings = list(draft["warnings"])
        if draft["conflicts"]:
            warnings.append(f"发现 {len(draft['conflicts'])} 组时间冲突")
        if draft["unmapped_places"]:
            warnings.append("未对齐地点：" + "、".join(draft["unmapped_places"]))
        self.schedule_status.set(
            f"解析草稿：{len(draft['draft_courses'])} 门课程。" +
            ("；".join(warnings) if warnings else "未发现冲突或未对齐地点，请确认后写入。"))
        self.schedule_apply_button.configure(
            state="normal" if draft["draft_courses"] and not draft["conflicts"]
            and not draft["unmapped_places"] else "disabled")
        return draft

    def apply_schedule_draft(self):
        from campus_data import apply_schedule_entries, campus_revision

        if not self.schedule_draft or not self.schedule_draft["draft_courses"]:
            raise ValueError("请先解析课表草稿")
        if self.schedule_draft["conflicts"] or self.schedule_draft["unmapped_places"]:
            raise ValueError("请先处理时间冲突与未对齐地点")
        apply_schedule_entries(self.store, self.schedule_draft["draft_courses"],
                               expected_revision=campus_revision(self.store))
        self.schedule_draft = None
        self.catalog = self.store.catalog()
        self.items = {task["id"]: task for task in self.catalog["tasks"]}
        self.places = list(dict.fromkeys(place for edge in self.catalog["edges"] for place in edge[:2]))
        self._render_task_choices()
        self.refresh_schedule_analysis()
        self.schedule_status.set("课表已确认写入，备份与全周分析已更新。")
        self.schedule_apply_button.configure(state="disabled")

    def arrange_selected_schedule_slot(self):
        selected = self.schedule_recommendation_tree.selection()
        if selected:
            slot_id = selected[0]
            recommendation = self.schedule_recommendation_details.get(slot_id)
            if recommendation:
                self.schedule_recommendation_reason.set(recommendation["reason"])
        else:
            selected = self.schedule_window_tree.selection()
            if not selected:
                self.schedule_status.set("请先选择一个空窗或待辦推荐。")
                return
            slot_id = selected[0]
        prefill = self.schedule_prefills.get(slot_id)
        if prefill is None:
            self.schedule_status.set("所选空窗已失效，请刷新全周分析。")
            return
        if not prefill.get("start") or not prefill.get("goal"):
            self.tabs.select(self.new)
            self._show_step(1)
            self.origin.set("")
            self.goal.set("")
            self.start_class.set("")
            self.schedule_hint.set("全天空闲没有下一节课地点，请补选出发地点与目标地点后继续。")
            self.schedule_status.set("已打开安排课间，请补选出发地点与目标地点。")
            return
        self.date.set(prefill["date"])
        self.origin.set(prefill["start"])
        self.departure.set(clock(prefill["now"]))
        self.goal.set(prefill["goal"])
        self.start_class.set(clock(prefill["class_time"]))
        self.margin.set(str(prefill["buffer"]))
        required = set(prefill.get("recommended_required", []))
        optional = set(prefill.get("recommended_optional", []))
        for task_id, choice in self.choices.items():
            choice.set("必办" if task_id in required else "可选" if task_id in optional else "不办")
        self.tabs.select(self.new)
        self._show_step(1)
        self.schedule_hint.set("已按推荐空窗预填，请确认时间、地点与待办后继续。")

    def refresh(self):
        trips = self.store.list_trips()
        self.trip_options = {}
        for index, trip in enumerate(trips, 1):
            label = (f"{trip['date']}　{trip['start']} → {trip['goal']}　"
                     f"{'已结束' if trip['closed'] else '进行中'}")
            label += "　最近记录" if index == 1 else f"　较早记录 {index}"
            self.trip_options[label] = trip["trip_id"]
        self.selector.configure(values=list(self.trip_options))
        self.selected.set(next((name for name, tid in self.trip_options.items() if tid == self.trip), ""))
        active_trip = next((trip for trip in trips if not trip["closed"]), None)
        self.resume_trip_id = active_trip["trip_id"] if active_trip else None
        if self.resume_trip_id:
            self.resume_button.configure(state="normal", text="继续未完成的行程")
        else:
            self.resume_button.configure(state="disabled", text="没有未完成的行程")
        pending = self.store.pending()
        self.backlog.configure(text="\n".join(f"{p['label']}　自 {p['since']}" for p in pending) or "暂无延期事项")

    def recognize(self):
        from intent import interpret
        try:
            result = interpret(self.sentence.get(), self.catalog)
        except (ValueError, OSError, RuntimeError) as error:
            self.intent_draft = None
            self.recognition_status.configure(
                text=f"暂未识别，请手动选择或修改描述。{error}")
            self._invalidate_preview()
            return
        if not result.get("required") and not result.get("optional"):
            self.intent_draft = None
            self.recognition_status.configure(
                text="没有识别到目录中的事项，请手动选择必办、可选或不办。")
            self._invalidate_preview()
            return
        self.intent_draft = (self.sentence.get(), result)
        for key, value in self.choices.items():
            value.set("必办" if key in result["required"] else "可选" if key in result["optional"] else "不办")
        count = len(result["required"]) + len(result["optional"])
        self.recognition_status.configure(
            text=f"已识别 {count} 项草稿，请核对下方分类后再查看路线。")
        self._invalidate_preview()

    def _input_signature(self):
        return (self.date.get().strip(), self.origin.get(), self.departure.get().strip(),
                self.goal.get().strip(), self.start_class.get().strip(), self.margin.get().strip(),
                self.sentence.get(), tuple((key, value.get()) for key, value in self.choices.items()))

    def _invalidate_preview(self):
        self.draft_snapshot = None
        self.draft_result = None
        self.draft_signature = None
        self.confirm_draft_button.configure(state="disabled")
        self.preview_status.configure(text="尚无有效路线预演。")
        self.preview_recovery.configure(text="")
        self.preview_recovery.pack_forget()
        self.preview_summary.configure(text="")
        for value in self.preview_metrics.values():
            value.configure(text="—")
        self.preview_timeline_segments = []
        self._draw_preview_timeline()

    def preview_draft(self):
        from timeline import build_timeline, route_metrics
        from workflow import preview_snapshot

        try:
            class_time = minutes(self.start_class.get(), "上课时间") if self.start_class.get().strip() else None
            margin = integer(self.margin.get(), "提前量") if self.margin.get().strip() else None
            selected = [key for key, value in self.choices.items()
                        if value.get() in ("必办", "可选")]
            if len(selected) > 8:
                raise ValueError("一次课间最多选择 8 件事，请把其余事项留到下一次。")
            snapshot = self.store.prepare_trip(
                self.date.get().strip(), self.origin.get(), minutes(self.departure.get(), "出发时间"),
                [key for key, value in self.choices.items() if value.get() == "必办"],
                [key for key, value in self.choices.items() if value.get() == "可选"],
                goal=self.goal.get().strip() or None, class_time=class_time, buffer=margin)
            from workflow import CancelToken
            self._active_cancel_token = CancelToken()
            self.stop_preview_button.configure(state="normal")
            try:
                result = preview_snapshot(snapshot, cancel_token=self._active_cancel_token,
                                          **({"mode": self.planning_mode.get()} if self.planning_mode.get() != "rules" else {}))
            finally:
                self._active_cancel_token = None
                self.stop_preview_button.configure(state="disabled")
        except (ValueError, OSError, RuntimeError) as error:
            self.draft_snapshot = None
            self.draft_result = None
            self.draft_signature = None
            self.confirm_draft_button.configure(state="disabled")
            self.preview_status.configure(text="还不能生成路线")
            self.preview_recovery.configure(
                text=f"{error}返回修改时间或待办，再重新预演。")
            self.preview_recovery.pack(anchor="w", fill="x", pady=(8, 0))
            self._show_step(3)
            return

        self.draft_snapshot = snapshot
        self.draft_result = result
        self.draft_signature = self._input_signature()
        self._show_step(3)
        if result["status"] != "ok":
            self.confirm_draft_button.configure(state="disabled")
            self.preview_status.configure(text="路线需要调整")
            self.preview_recovery.configure(
                text=f"{result['reason']}返回修改时间或待办，再重新预演。")
            self.preview_recovery.pack(anchor="w", fill="x", pady=(8, 0))
            self.preview_summary.configure(text="没有可确认的路线。")
            for value in self.preview_metrics.values():
                value.configure(text="—")
            self.preview_timeline_segments = []
            self._draw_preview_timeline()
            return

        metrics = route_metrics(snapshot, result)
        self.preview_status.configure(text="路线已通过审核，可以确认保存。")
        self.preview_recovery.configure(text="")
        self.preview_recovery.pack_forget()
        for key, value in metrics.items():
            rendered = clock(value) if key in ("estimated_arrival", "latest_arrival") and value is not None else (
                f"{value} 分钟" if value is not None else "—")
            self.preview_metrics[key].configure(text=rendered)
        self.preview_summary.configure(
            text=f"{snapshot['start']} 出发，前往 {snapshot['goal']}。"
                 f"已安排 {len(result['stops'])} 项，暂缓 {len(result['skipped'])} 项。"
                 "时间按当前校园资料估算。")
        self.preview_timeline_segments = build_timeline(snapshot, result)
        self._draw_preview_timeline()
        self.confirm_draft_button.configure(state="normal")

    def create(self):
        if self.draft_result is None or self.draft_snapshot is None:
            if self.preview_status.cget("text") == "输入已变化，请重新查看路线预演。":
                raise ValueError("输入已变化，请重新查看路线预演后再保存。")
            raise ValueError("请先查看路线预演，通过审核后再确认保存。")
        if self.draft_signature != self._input_signature():
            self._invalidate_preview()
            raise ValueError("输入已变化，请重新查看路线预演后再保存。")
        if self.draft_result.get("status") != "ok":
            raise ValueError("路线尚未通过审核，请修改输入后重新预演。")

        trip = self.store.commit_prepared(self.draft_snapshot, self.draft_result)
        self.results[(trip, self.draft_snapshot["revision"])] = self.draft_result
        self._invalidate_preview()
        self._show_step(1)
        self.intent_draft = None
        self.load(trip)
        self.tabs.select(self.current)

    def load(self, trip):
        snap = self.store.snapshot(trip)
        self.trip = trip
        self.refresh()
        self.place.set(snap["start"])
        self.time.set(clock(snap["now"]))
        self.current_recovery.pack_forget()
        for child in self.task_rows.winfo_children():
            child.destroy()
        self.done, self.queues = {}, {}
        self.task_rows.columnconfigure(0, weight=1)
        self.task_labels = {}
        for index, task in enumerate(snap["tasks"]):
            key = task["id"]
            self.done[key] = tk.BooleanVar()
            self.queues[key] = tk.StringVar(value=str(task["queue"]))
            task_fields = ttk.Frame(self.task_rows, style="Panel.TFrame")
            task_fields.grid(row=index, column=0, sticky="ew", pady=2)
            task_fields.columnconfigure(1, weight=1)
            complete = ttk.Checkbutton(task_fields, text="完成", variable=self.done[key])
            complete.grid(row=0, column=0, sticky="w", padx=(0, 5))
            label = ttk.Label(task_fields, text=task["label"], style="PanelText.TLabel",
                              anchor="w", justify="left",
                              wraplength=max(220, self.task_canvas.winfo_width() - 190))
            label.grid(row=0, column=1, sticky="ew", padx=(0, 8))
            self.task_labels[key] = label
            queue_label = ttk.Label(task_fields, text="排队")
            queue_label.grid(row=0, column=2, sticky="e", padx=(0, 3))
            queue_entry = ttk.Entry(task_fields, width=4, textvariable=self.queues[key])
            queue_entry.grid(row=0, column=3, sticky="e")
            minutes_label = ttk.Label(task_fields, text="分")
            minutes_label.grid(row=0, column=4, sticky="w", padx=(3, 0))
            for widget in (task_fields, complete, label, queue_label, queue_entry, minutes_label):
                widget.bind("<MouseWheel>", self._scroll_task_rows)
        for btn in (self.apply_button, self.replan_button, self.end_button):
            btn.configure(state="disabled" if snap["closed"] else "normal")
        result = self._saved_result(snap)
        if result is None:
            self.summary.configure(text="待规划", style="SummaryValue.TLabel")
            self.summary_context.configure(
                text=f"从 {snap['start']} 出发，需在 {clock(snap['deadline'])} 前到达 {snap['goal']}。")
            self.remaining_value.configure(text="—")
            self.class_buffer_value.configure(text="—")
            self.latest_arrival_value.configure(text=clock(snap["deadline"]))
            self.required_lead_value.configure(text=f"{snap.get('buffer', 0)} 分钟")
            self.trip_status.configure(text="行程待规划")
            self.reason.configure(text="")
            self.route_note.configure(text="")
            self.draw_timeline([])
        else:
            self._show_result(snap, result)
        if snap["done"]:
            self.route_note.configure(text=f"已确认完成 {len(snap['done'])} 项。")
        if snap["closed"]:
            self.trip_status.configure(text="本次行程已结束")

    def _saved_result(self, snapshot):
        revision = snapshot["revision"] - int(snapshot["closed"])
        cached = self.results.get((snapshot["trip_id"], revision))
        if cached is not None:
            return cached
        for entry in reversed(self.store.history(snapshot["trip_id"])):
            if entry["event"] == "进度更新":
                break
            detail = entry["detail"]
            if (entry["event"] == "主动停止" and isinstance(detail, dict)
                    and detail.get("revision") == revision):
                result = {"status": "cancelled", "reason": detail.get("reason", "用户主动停止规划"),
                          "arrival": None, "stops": [], "skipped": [], "advice": [],
                          "metrics": detail.get("metrics", {})}
                self.results[(snapshot["trip_id"], revision)] = result
                return result
            if (entry["event"] in ("交付", "转人工", "主动停止") and isinstance(detail, dict)
                    and detail.get("revision") == revision and isinstance(detail.get("result"), dict)):
                result = detail["result"]
                self.results[(snapshot["trip_id"], revision)] = result
                return result
        return None

    def _show_result(self, snapshot, result):
        from timeline import build_timeline, route_metrics

        self.reason.configure(text="")
        if result.get("status") == "cancelled":
            self.summary.configure(text="已主动停止", style="SummaryWarning.TLabel")
            self.trip_status.configure(text="已主动停止")
            self.reason.configure(text=result.get("reason", "用户主动停止规划"))
            self.summary_context.configure(text="本次规划已停止")
            self.remaining_value.configure(text="—")
            self.class_buffer_value.configure(text="—")
            self.route_note.configure(text="已主动停止本次规划，可调整条件或重新规划")
            self.draw_timeline([])
            self.current_recovery_note.configure(text="已主动停止本次规划，可调整条件或重新规划")
            self.current_recovery.pack(fill="x", pady=(0, 4))
            return
        self.trip_status.configure(text="已更新路线")
        metrics = route_metrics(snapshot, result)
        self.latest_arrival_value.configure(text=clock(metrics["latest_arrival"]))
        self.required_lead_value.configure(text=f"{metrics['required_lead_minutes']} 分钟")
        if result["status"] == "handoff":
            self.summary.configure(text="需调整后再规划", style="SummaryWarning.TLabel")
            self.summary_context.configure(
                text=f"从 {snapshot['start']} 出发，计划到达 {snapshot['goal']}。")
            self.remaining_value.configure(text="—")
            self.class_buffer_value.configure(text="—")
            self.trip_status.configure(text="路线需调整")
            self.reason.configure(text=result["reason"])
            self.route_note.configure(text="调整当前位置、时间或必办事项后，可以重新规划。")
            self.draw_timeline([])
            self.current_recovery_note.configure(
                text="当前条件下没有可行路线。可带入当前进度，调整上课时间或未完成事项后重新预演。")
            self.current_recovery.pack(fill="x", pady=(0, 4))
            return

        self.summary.configure(text=clock(result["arrival"]), style="SummaryValue.TLabel")
        self.summary_context.configure(text=f"预计到达 {snapshot['goal']}")
        self.remaining_value.configure(text=f"{metrics['adjustable_minutes']} 分钟")
        self.class_buffer_value.configure(text=f"{metrics['actual_class_early_minutes']} 分钟")
        self.trip_status.configure(text="路线已规划")
        self.draw_timeline(build_timeline(snapshot, result))
        self.current_recovery.pack_forget()

        planned_count = len(result["stops"])
        skipped_count = len(result["skipped"])
        if skipped_count:
            note = f"已安排 {planned_count} 项，暂缓 {skipped_count} 项，详情见“查看日志”。"
        else:
            note = f"已安排 {planned_count} 项，具体时间见上方路线。"
        self.route_note.configure(text=note)

    def replan(self):
        from workflow import run_trip
        snap = self.store.snapshot(self.trip)
        if snap["closed"]:
            raise ValueError("该行程已结束")
        self.root.configure(cursor="watch")
        self.root.update_idletasks()
        from workflow import CancelToken
        self._active_cancel_token = CancelToken()
        self.stop_replan_button.configure(state="normal")
        try:
            result = run_trip(self.store, self.trip, cancel_token=self._active_cancel_token,
                              **({"mode": self.planning_mode.get()} if self.planning_mode.get() != "rules" else {}))
            self.results[(self.trip, snap["revision"])] = result
        finally:
            self._active_cancel_token = None
            self.stop_replan_button.configure(state="disabled")
            self.root.configure(cursor="")
            self.load(self.trip)

    def cancel_active_plan(self):
        if self._active_cancel_token is not None:
            self._active_cancel_token.cancel()

    def start_replan_async(self):
        from workflow import CancelToken, run_trip
        snapshot = self.store.snapshot(self.trip)
        token = CancelToken()
        self._active_cancel_token = token
        self.stop_replan_button.configure(state="normal")
        self.replan_button.configure(state="disabled")
        state = {"done": False, "result": None, "error": None}
        def worker():
            try:
                state["result"] = run_trip(self.store, self.trip, cancel_token=token,
                                            **({"mode": self.planning_mode.get()} if self.planning_mode.get() != "rules" else {}))
            except Exception as error:
                state["error"] = error
            finally:
                state["done"] = True
        Thread(target=worker, daemon=True).start()
        def poll():
            if not state["done"]:
                self._poll_after_id = self.root.after(40, poll)
                return
            self._poll_after_id = None
            current = self.store.snapshot(self.trip)
            if state["error"] is None and current["revision"] == snapshot["revision"]:
                self.results[(self.trip, snapshot["revision"])] = state["result"]
                self._show_result(current, state["result"])
            self._active_cancel_token = None
            self.stop_replan_button.configure(state="disabled")
            self.replan_button.configure(state="normal")
        self._poll_after_id = self.root.after(40, poll)

    def start_preview_async(self):
        # Snapshot preparation is kept on the Tk thread before background planning.
        from timeline import build_timeline, route_metrics
        from workflow import CancelToken, preview_snapshot
        snapshot = self.store.prepare_trip(
            self.date.get().strip(), self.origin.get(), minutes(self.departure.get(), "出发时间"),
            [key for key, value in self.choices.items() if value.get() == "必办"],
            [key for key, value in self.choices.items() if value.get() == "可选"],
            goal=self.goal.get().strip() or None,
            class_time=minutes(self.start_class.get(), "上课时间") if self.start_class.get().strip() else None,
            buffer=integer(self.margin.get(), "提前量") if self.margin.get().strip() else None)
        input_signature = self._input_signature()
        token = CancelToken()
        self._active_cancel_token = token
        self.stop_preview_button.configure(state="normal")
        self.preview_button.configure(state="disabled")
        state = {"done": False, "result": None, "error": None}
        def worker():
            try:
                state["result"] = preview_snapshot(snapshot, cancel_token=token,
                                                    **({"mode": self.planning_mode.get()} if self.planning_mode.get() != "rules" else {}))
            except Exception as error:
                state["error"] = error
            finally:
                state["done"] = True
        Thread(target=worker, daemon=True).start()
        def poll():
            if not state["done"]:
                self._poll_after_id = self.root.after(40, poll)
                return
            self._poll_after_id = None
            result = state["result"]
            if state["error"] is None and self._input_signature() == input_signature:
                self.draft_snapshot, self.draft_result = snapshot, result
                self.draft_signature = input_signature
                self._show_step(3)
                if result["status"] == "cancelled":
                    self.preview_status.configure(text="已主动停止")
                    self.preview_recovery.configure(text="已主动停止本次规划，可调整条件或重新规划")
                    self.preview_recovery.pack(anchor="w", fill="x", pady=(8, 0))
                    self.preview_timeline_segments = []
                    self._draw_preview_timeline()
                elif result["status"] == "ok":
                    for key, value in route_metrics(snapshot, result).items():
                        if key in self.preview_metrics:
                            self.preview_metrics[key].configure(text=str(value))
                    self.preview_timeline_segments = build_timeline(snapshot, result)
                    self._draw_preview_timeline()
                    self.confirm_draft_button.configure(state="normal")
            self._active_cancel_token = None
            self.stop_preview_button.configure(state="disabled")
            self.preview_button.configure(state="normal")
        self._poll_after_id = self.root.after(40, poll)

    def record_progress(self):
        done = [key for key, var in self.done.items() if var.get()]
        queues = {key: integer(var.get(), "排队时长") for key, var in self.queues.items()
                  if var.get().strip() and key not in done}
        self.store.update(self.trip, self.place.get(), minutes(self.time.get(), "进度时间"), done, queues)
        self.load(self.trip)
        self.replan()

    def save_pref(self):
        self.store.set_buffer(integer(self.pref.get(), "个人提前量"))
        messagebox.showinfo("已保存", "下次新建行程时将使用这个提前量。", parent=self.root)

    def finish_dialog(self):
        trip = self.trip
        snap = self.store.snapshot(trip)
        win = tk.Toplevel(self.root)
        win.title("结束行程")
        win.geometry("560x500")
        win.minsize(460, 320)
        box = ttk.Frame(win, padding=12)
        box.pack(fill="both", expand=True)
        ttk.Label(box, text="勾选要带到下一次的待办，然后确认结束。").pack(anchor="w", pady=4)
        task_list = ttk.Frame(box)
        task_list.pack(fill="both", expand=True, pady=(4, 8))
        canvas = tk.Canvas(task_list, height=370, background="#FFFFFF",
                           highlightthickness=0, borderwidth=0)
        scrollbar = ttk.Scrollbar(task_list, orient="vertical", command=canvas.yview)
        canvas.configure(yscrollcommand=scrollbar.set)
        canvas.pack(side="left", fill="both", expand=True)
        scrollbar.pack(side="right", fill="y")
        task_rows = ttk.Frame(canvas, style="Panel.TFrame")
        task_window = canvas.create_window((0, 0), window=task_rows, anchor="nw")
        task_rows.bind("<Configure>", lambda _: canvas.configure(scrollregion=canvas.bbox("all")))
        canvas.bind("<Configure>", lambda event: canvas.itemconfigure(task_window, width=event.width))
        carry = {}
        for index, task in enumerate(snap["tasks"]):
            var = tk.BooleanVar()
            carry[task["id"]] = var
            task_row = ttk.Frame(task_rows, style="Panel.TFrame")
            task_row.grid(row=index, column=0, sticky="ew", pady=3)
            task_row.columnconfigure(1, weight=1)
            ttk.Checkbutton(task_row, text="带到下次", variable=var).grid(
                row=0, column=0, sticky="w", padx=(2, 8))
            ttk.Label(task_row, text=task["label"], style="PanelText.TLabel",
                      anchor="w", justify="left", wraplength=400).grid(
                          row=0, column=1, sticky="ew")
        task_rows.columnconfigure(0, weight=1)
        def finish():
            self.store.close_trip(trip, [k for k, v in carry.items() if v.get()])
            win.destroy()
            self.load(trip)
        actions = ttk.Frame(box)
        actions.pack(fill="x")
        self.button(actions, "确认结束", finish).pack(side="left", pady=4)
        ttk.Button(actions, text="返回", command=win.destroy).pack(side="left", padx=6)
        win.transient(self.root)
        win.grab_set()

    def logs(self):
        if self.trip is None:
            raise ValueError("先选择要查看的行程")
        win = tk.Toplevel(self.root)
        win.title(f"任务日志 · {self.trip[:8]}")
        view = ScrolledText(win, width=90, height=28, wrap="word")
        view.pack(fill="both", expand=True)
        lines = [f"{e['seq']}　{e['role']}　{e['event']}\n{json.dumps(e['detail'], ensure_ascii=False)}"
                 for e in self.store.history(self.trip)]
        show_text(view, "\n\n".join(lines))

    def start_sync_service(self):
        if self.sync_runtime is None:
            return
        try:
            self.sync_runtime.start()
        except (OSError, RuntimeError, ValueError, ImportError) as error:
            self.sync_status.set(f"同步服务未启动 · {error}")
            self.sync_service_button.configure(state="normal", text="重试启动")
            return
        self.sync_status.set(
            f"等待手机连接 · {self.sync_runtime.address} · 请在同一 Wi-Fi 下配对"
        )
        self.sync_service_button.configure(state="disabled", text="服务已启动")

    def open_web_workbench(self):
        if self.sync_runtime is None:
            return
        try:
            if self.sync_runtime.registry is None:
                try:
                    self.sync_runtime.start()
                except (OSError, RuntimeError, ValueError, ImportError):
                    self.sync_runtime.host = "127.0.0.1"
                    self.sync_runtime.start()
            ticket = self.sync_runtime.registry.issue_bootstrap_ticket()
            webbrowser.open(f"{self.sync_runtime.address}/slotgrid/#bootstrap={ticket}")
        except (OSError, RuntimeError, ValueError, ImportError) as error:
            self.sync_status.set(f"工作台未能启动：{error}")

    def open_pairing_window(self):
        if self.sync_runtime is None:
            return
        if self.sync_runtime.registry is None:
            self.start_sync_service()
        if self.sync_runtime.registry is None:
            return
        if self._pairing_window is not None and self._pairing_window.winfo_exists():
            self._pairing_window.lift()
            return

        from PIL import ImageTk

        window = tk.Toplevel(self.root)
        self._pairing_window = window
        window.title("管理手机设备")
        window.geometry("700x610")
        window.minsize(620, 520)
        window.transient(self.root)
        panel = ttk.Frame(window, padding=16)
        panel.pack(fill="both", expand=True)
        ttk.Label(panel, text="让手机和电脑连接同一 Wi-Fi，再扫描二维码。",
                  style="Section.TLabel").pack(anchor="w")
        ttk.Label(panel, text="二维码只用于这次配对。桌面端确认后，手机才会获得访问凭据。若连接失败，请检查 Windows 防火墙，并确认 Wi-Fi 未隔离设备间通信。",
                  style="Secondary.TLabel", wraplength=640).pack(anchor="w", pady=(3, 8))
        payload = self.sync_runtime.pairing_payload()
        qr_image = pairing_qr_image(payload)
        self._pairing_photo = ImageTk.PhotoImage(qr_image)
        self.pairing_qr_label = ttk.Label(panel, image=self._pairing_photo)
        self.pairing_qr_label.pack(anchor="w")
        self._pairing_code = self.sync_runtime.registry.current_code()
        self.browser_pairing_url = tk.StringVar(
            value=f"{self.sync_runtime.address}/#pair={self._pairing_code}"
        )
        ttk.Label(panel, text="手机浏览器免安装地址", style="Section.TLabel").pack(anchor="w", pady=(8, 0))
        ttk.Entry(panel, textvariable=self.browser_pairing_url, state="readonly").pack(fill="x", pady=(3, 5))
        self.pairing_code_label = ttk.Label(
            panel, text=f"当前配对码  {self._pairing_code}",
            style="PanelText.TLabel",
        )
        self.pairing_code_label.pack(anchor="w", pady=(4, 10))
        ttk.Label(panel, text="等待确认的手机", style="Section.TLabel").pack(anchor="w")
        self.pending_tree = ttk.Treeview(
            panel, columns=("name", "created"), show="headings", height=4,
        )
        self.pending_tree.heading("name", text="设备名称")
        self.pending_tree.heading("created", text="发起时间")
        self.pending_tree.column("name", width=220)
        self.pending_tree.column("created", width=180)
        self.pending_tree.pack(fill="x", pady=(4, 5))
        buttons = ttk.Frame(panel)
        buttons.pack(fill="x")
        self.button(buttons, "确认配对", self.approve_pairing).pack(side="left")
        self.button(buttons, "拒绝", self.reject_pairing).pack(side="left", padx=(6, 0))
        self.button(buttons, "生成新二维码", self.rotate_pairing_code).pack(side="right")
        ttk.Label(panel, text="已配对设备", style="Section.TLabel").pack(anchor="w", pady=(12, 0))
        self.devices_tree = ttk.Treeview(
            panel, columns=("name", "last_seen", "state"), show="headings", height=5,
        )
        for column, title, width in (
            ("name", "设备名称", 220), ("last_seen", "最近同步", 180), ("state", "状态", 90),
        ):
            self.devices_tree.heading(column, text=title)
            self.devices_tree.column(column, width=width)
        self.devices_tree.pack(fill="x", pady=(4, 5))
        self.button(panel, "撤销选中设备", self.revoke_device).pack(anchor="e")
        window.protocol("WM_DELETE_WINDOW", self.close_pairing_window)
        self.refresh_pairing_window()

    def refresh_pairing_window(self):
        if self._pairing_after_id is not None:
            try:
                self._pairing_window.after_cancel(self._pairing_after_id)
            except tk.TclError:
                pass
            self._pairing_after_id = None
        if self.sync_runtime is None or self.sync_runtime.registry is None:
            return
        if self._pairing_window is None or not self._pairing_window.winfo_exists():
            return
        current_code = self.sync_runtime.registry.current_code()
        if current_code != self._pairing_code:
            self._pairing_code = current_code
            self.pairing_code_label.configure(text=f"当前配对码  {current_code}")
            self.browser_pairing_url.set(
                f"{self.sync_runtime.address}/#pair={current_code}"
            )
            self.render_pairing_qr()
        for row in self.pending_tree.get_children():
            self.pending_tree.delete(row)
        self._pending_rows.clear()
        for request in self.sync_runtime.registry.pending_requests():
            row = self.pending_tree.insert(
                "", "end", values=(request["device_name"], request["created_at"]),
            )
            self._pending_rows[row] = request["request_id"]
        for row in self.devices_tree.get_children():
            self.devices_tree.delete(row)
        self._device_rows.clear()
        for device in self.sync_runtime.registry.list_devices():
            row = self.devices_tree.insert("", "end", values=(
                device["name"], device["last_seen"] or "尚未同步",
                "已撤销" if device["revoked"] else "可访问",
            ))
            self._device_rows[row] = device["device_id"]
        self._pairing_after_id = self._pairing_window.after(1500, self.refresh_pairing_window)

    def approve_pairing(self):
        selected = self.pending_tree.selection()
        if not selected:
            return
        request_id = self._pending_rows.get(selected[0])
        if request_id:
            self.sync_runtime.registry.approve(request_id)
            self.refresh_pairing_window()

    def reject_pairing(self):
        selected = self.pending_tree.selection()
        if not selected:
            return
        request_id = self._pending_rows.get(selected[0])
        if request_id:
            self.sync_runtime.registry.reject(request_id)
            self.refresh_pairing_window()

    def revoke_device(self):
        selected = self.devices_tree.selection()
        if not selected:
            return
        device_id = self._device_rows.get(selected[0])
        if device_id:
            self.sync_runtime.registry.revoke(device_id)
            self.refresh_pairing_window()

    def rotate_pairing_code(self):
        self._pairing_code = self.sync_runtime.registry.rotate_code()
        self.pairing_code_label.configure(
            text=f"当前配对码  {self._pairing_code}"
        )
        self.browser_pairing_url.set(
            f"{self.sync_runtime.address}/#pair={self._pairing_code}"
        )
        self.render_pairing_qr()
        self.refresh_pairing_window()

    def render_pairing_qr(self):
        from PIL import ImageTk

        image = pairing_qr_image(self.sync_runtime.pairing_payload())
        self._pairing_photo = ImageTk.PhotoImage(image)
        self.pairing_qr_label.configure(image=self._pairing_photo)

    def close_pairing_window(self):
        if self._pairing_after_id is not None:
            if self._pairing_window is not None:
                self._pairing_window.after_cancel(self._pairing_after_id)
            self._pairing_after_id = None
        if self._pairing_window is not None:
            self._pairing_window.destroy()
        self._pairing_window = None
        self._pairing_photo = None

    def close_window(self):
        self.cancel_active_plan()
        for after_id in (self._pairing_after_id, self._poll_after_id):
            if after_id is not None:
                try:
                    self.root.after_cancel(after_id)
                except tk.TclError:
                    pass
        self._pairing_after_id = self._poll_after_id = None
        if self.sync_runtime is not None:
            self.sync_runtime.stop()
        self.root.destroy()

def run(store, sync_runtime=None):
    root = tk.Tk()
    Desktop(root, store, sync_runtime)
    try:
        root.mainloop()
    finally:
        if sync_runtime is not None:
            sync_runtime.stop()
