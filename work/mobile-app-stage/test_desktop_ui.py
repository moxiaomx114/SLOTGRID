import tempfile
import tkinter as tk
from pathlib import Path
from tkinter import ttk
import unittest
from unittest.mock import patch

from desktop import Desktop, pairing_qr_image
from memory import Store
from routes import plan


def descendants(widget):
    for child in widget.winfo_children():
        yield child
        yield from descendants(child)


class FakeSyncRegistry:
    def __init__(self):
        self.revoked = []

    def current_code(self):
        return "PAIR-CODE"

    def pending_requests(self):
        return [{"request_id": "request-1", "device_name": "Android 手机", "created_at": "22:10"}]

    def list_devices(self):
        return [{"device_id": "device-1", "name": "Android 手机", "last_seen": "22:09", "revoked": False}]

    def revoke(self, device_id):
        self.revoked.append(device_id)


class FakeSyncRuntime:
    address = "192.168.1.10:8765"

    def __init__(self):
        self.registry = FakeSyncRegistry()
        self.started = False

    def start(self):
        self.started = True

    def pairing_payload(self):
        return {
            "base_url": "https://192.168.1.10:8765",
            "code": self.registry.current_code(),
            "fingerprint_sha256": "a" * 64,
        }


class DesktopLayoutTests(unittest.TestCase):
    def setUp(self):
        self.tempdir = tempfile.TemporaryDirectory()
        self.addCleanup(self.tempdir.cleanup)
        self.root = tk.Tk()
        self.root.withdraw()
        self.addCleanup(self._finish_root)
        project = Path(__file__).parent
        self.store = Store(Path(self.tempdir.name) / "layout.sqlite", project / "campus.json")
        self.addCleanup(self.store.close)
        self.long_labels = []
        for index in range(8):
            label = f"长事项{index + 1}" + "程" * 76
            self.long_labels.append(label)
            self.store.add_learning_task(label, "食堂", 5)
        self.task_ids = [task["id"] for task in self.store.catalog()["tasks"]
                         if task["id"].startswith("study_")]
        self.trip = self.store.start(
            "2026-12-03", "教学楼A", 700, self.task_ids, [],
            goal="教学楼B", class_time=900, buffer=10,
        )
        self.desktop = Desktop(self.root, self.store)
        self.root.update_idletasks()

    def _finish_root(self):
        self.root.update()
        self.root.destroy()

    def test_cancelled_plan_is_rendered_and_stop_button_recovers(self):
        from sandbox import ToolCancelled
        self.desktop.trip = self.trip
        def cancel_during_tool(name, snapshot, candidate=None, *, timeout=4, cancel_token=None):
            self.desktop.cancel_active_plan()
            raise ToolCancelled("用户主动停止规划")
        with patch("workflow.call_tool", side_effect=cancel_during_tool):
            self.desktop.replan()
        self.assertEqual(str(self.desktop.trip_status.cget("text")), "已主动停止")
        self.assertIn("可调整条件或重新规划", self.desktop.route_note.cget("text"))
        self.assertEqual(str(self.desktop.stop_replan_button.cget("state")), "disabled")

    def test_sync_service_start_shows_address_and_recoverable_failure(self):
        runtime = FakeSyncRuntime()
        self.desktop.sync_runtime = runtime
        self.desktop.sync_status = tk.StringVar(value="")
        self.desktop.sync_status_label.configure(textvariable=self.desktop.sync_status)

        self.desktop.start_sync_service()

        self.assertTrue(runtime.started)
        self.assertIn(runtime.address, self.desktop.sync_status.get())
        self.assertEqual(self.desktop.sync_service_button.cget("text"), "服务已启动")

        class FailingRuntime(FakeSyncRuntime):
            def start(self):
                raise OSError("端口已被占用")

        self.desktop.sync_runtime = FailingRuntime()
        self.desktop.start_sync_service()
        self.assertIn("端口已被占用", self.desktop.sync_status.get())
        self.assertEqual(self.desktop.sync_service_button.cget("text"), "重试启动")

    def test_pairing_window_uses_runtime_payload_lists_devices_and_revokes_selection(self):
        runtime = FakeSyncRuntime()
        self.desktop.sync_runtime = runtime
        expected_payload = runtime.pairing_payload()

        with patch("desktop.pairing_qr_image", wraps=pairing_qr_image) as render_qr:
            self.desktop.open_pairing_window()

        render_qr.assert_called_once_with(expected_payload)
        self.assertEqual(self.desktop.pairing_code_label.cget("text"), "当前配对码  PAIR-CODE")
        pending_rows = self.desktop.pending_tree.get_children()
        device_rows = self.desktop.devices_tree.get_children()
        self.assertEqual(len(pending_rows), 1)
        self.assertEqual(len(device_rows), 1)
        self.assertEqual(self.desktop.devices_tree.item(device_rows[0], "values"),
                         ("Android 手机", "22:09", "可访问"))

        self.desktop.devices_tree.selection_set(device_rows[0])
        self.desktop.revoke_device()
        self.assertEqual(runtime.registry.revoked, ["device-1"])

    def test_new_task_choices_wrap_long_names_without_truncating_them(self):
        labels = [widget for widget in descendants(self.desktop.choice_frame)
                  if isinstance(widget, ttk.Label)]
        task_label = next(widget for widget in labels if self.long_labels[0] in widget.cget("text"))

        self.assertGreater(int(task_label.cget("wraplength") or 0), 0)
        self.assertIn(self.long_labels[0], task_label.cget("text"))

    def test_progress_rows_wrap_long_names_inside_a_scrollable_view(self):
        self.desktop.resume_active_trip()
        self.root.update_idletasks()
        task_labels = [widget for widget in descendants(self.desktop.task_rows)
                       if isinstance(widget, ttk.Label) and self.long_labels[0] in widget.cget("text")]

        self.assertTrue(task_labels)
        self.assertGreater(int(task_labels[0].cget("wraplength") or 0), 0)
        self.assertIn(self.long_labels[0], task_labels[0].cget("text"))
        self.assertIsNotNone(getattr(self.desktop, "task_canvas", None))
        self.assertGreater(
            int(self.desktop.task_canvas.cget("scrollregion").split()[-1]),
            self.desktop.task_canvas.winfo_height(),
        )

    def test_finish_dialog_keeps_long_names_in_a_bounded_scrollable_window(self):
        self.desktop.resume_active_trip()
        self.desktop.finish_dialog()
        self.root.update_idletasks()
        dialog = next(widget for widget in self.root.winfo_children()
                      if isinstance(widget, tk.Toplevel) and widget.title() == "结束行程")
        canvases = [widget for widget in descendants(dialog) if isinstance(widget, tk.Canvas)]

        self.assertLessEqual(dialog.winfo_reqwidth(), 600)
        self.assertTrue(canvases)
        self.assertGreater(
            int(canvases[0].cget("scrollregion").split()[-1]),
            canvases[0].winfo_height(),
        )

    def test_timeline_places_detail_below_a_wrapped_long_title(self):
        canvas = tk.Canvas(self.root, width=520, height=140)
        desktop = Desktop.__new__(Desktop)
        desktop.timeline_canvas = canvas
        desktop.timeline_segments = [
            {"kind": "learning", "title": self.long_labels[0], "start": 700,
             "end": 705, "minutes": 5, "place": "食堂"},
            {"kind": "buffer", "title": "可调整余量", "start": 705,
             "end": 770, "minutes": 65, "place": "教学楼B"},
        ]

        desktop._draw_timeline()
        self.root.update_idletasks()
        texts = {canvas.itemcget(item, "text"): canvas.bbox(item) for item in canvas.find_all()
                 if canvas.type(item) == "text"}

        self.assertLess(texts[self.long_labels[0]][3], texts["学习 · 5 分钟 · 食堂"][1])
        self.assertLess(texts["学习 · 5 分钟 · 食堂"][3], texts["可调整余量"][1])

    def test_planned_route_note_stays_compact_when_names_are_long(self):
        snapshot = self.store.snapshot(self.trip)
        result = plan(snapshot)
        self.desktop._show_result(snapshot, result)
        self.root.update_idletasks()

        self.assertIn("已安排 8 项", self.desktop.route_note.cget("text"))
        self.assertIn("具体时间见上方路线", self.desktop.route_note.cget("text"))
        self.assertLessEqual(self.desktop.route_note.winfo_reqheight(), 30)

    def test_completion_note_stays_compact_for_a_long_task_name(self):
        self.store.update(self.trip, "教学楼A", 700, [self.task_ids[0]], {})
        self.desktop.load(self.trip)
        self.root.update_idletasks()

        self.assertEqual(self.desktop.route_note.cget("text"), "已确认完成 1 项。")
        self.assertLessEqual(self.desktop.route_note.winfo_reqheight(), 30)

    def test_progress_actions_remain_visible_after_completing_a_long_task(self):
        self.desktop.resume_active_trip()
        self.store.update(self.trip, "教学楼A", 700, [self.task_ids[0]], {})
        self.desktop.load(self.trip)
        self.root.deiconify()
        self.root.update_idletasks()
        self.root.update()
        button_bottom = max(button.winfo_rooty() + button.winfo_height()
                            for button in (self.desktop.end_button,
                                           self.desktop.replan_button,
                                           self.desktop.apply_button))
        window_bottom = self.root.winfo_rooty() + self.root.winfo_height()

        self.assertLessEqual(button_bottom, window_bottom - 4)

    def test_new_trip_pages_retain_values_when_moving_back_and_forward(self):
        self.assertEqual(self.desktop.tabs.select(), str(self.desktop.new))

        self.desktop.origin.set("教学楼A")
        self.desktop._show_step(2)
        self.desktop.sentence.set("复习英语单词十分钟")
        self.desktop._show_step(3)
        self.desktop._show_step(2)

        self.assertEqual(self.desktop.current_step, 2)
        self.assertEqual(self.desktop.origin.get(), "教学楼A")
        self.assertEqual(self.desktop.sentence.get(), "复习英语单词十分钟")

    def test_schedule_tab_parses_draft_and_selected_window_prefills_trip(self):
        self.assertEqual(self.desktop.tabs.tab(self.desktop.schedule, "text"), "课表空窗")
        self.desktop.schedule_text.insert("1.0", "周一 1-2节 高等数学 教学楼A")
        self.desktop.parse_schedule_text()
        self.assertIsNotNone(self.desktop.schedule_draft)
        self.assertIn("解析草稿", self.desktop.schedule_status.get())

        prefill = {"date": "2026-12-07", "start": "教学楼A", "now": 540,
                   "goal": "教学楼B", "class_time": 660, "buffer": 10,
                   "recommended_required": [self.task_ids[0]],
                   "recommended_optional": [self.task_ids[1]]}
        self.desktop.schedule_prefills["window-test"] = prefill
        self.desktop.schedule_window_tree.insert("", "end", iid="window-test",
                                                 values=("周一", "09:00–11:00", "黄金顺路窗",
                                                         "教学楼A → 教学楼B", "5 分钟", "65 分钟"))
        self.desktop.schedule_window_tree.selection_set("window-test")
        self.desktop.arrange_selected_schedule_slot()
        self.assertEqual(self.desktop.tabs.select(), str(self.desktop.new))
        self.assertEqual(self.desktop.date.get(), "2026-12-07")
        self.assertEqual(self.desktop.origin.get(), "教学楼A")
        self.assertEqual(self.desktop.departure.get(), "09:00")
        self.assertEqual(self.desktop.goal.get(), "教学楼B")
        self.assertEqual(self.desktop.start_class.get(), "11:00")
        self.assertEqual(self.desktop.margin.get(), "10")
        self.assertEqual(self.desktop.choices[self.task_ids[0]].get(), "必办")
        self.assertEqual(self.desktop.choices[self.task_ids[1]].get(), "可选")

    def test_active_trip_is_offered_for_explicit_resume_without_switching_tabs(self):
        self.assertEqual(self.desktop.tabs.select(), str(self.desktop.new))
        self.assertEqual(str(self.desktop.resume_button.cget("state")), "normal")
        self.assertEqual(self.desktop.resume_trip_id, self.trip)

    def test_recognition_error_is_visible_and_does_not_silently_change_choices(self):
        previous = {key: value.get() for key, value in self.desktop.choices.items()}
        self.desktop.sentence.set("顺便买杯咖啡")
        with patch("intent.interpret", side_effect=ValueError("请确认“顺便买杯咖啡”指哪件事。")):
            self.desktop.recognize()

        self.assertIn("请确认", self.desktop.recognition_status.cget("text"))
        self.assertEqual({key: value.get() for key, value in self.desktop.choices.items()}, previous)

    def test_preview_does_not_persist_until_confirmation_and_saves_same_route(self):
        self.desktop.date.set("2026-12-03")
        self.desktop.origin.set("教学楼A")
        self.desktop.departure.set("11:50")
        self.desktop.goal.set("")
        self.desktop.start_class.set("")
        self.desktop.margin.set("")
        for value in self.desktop.choices.values():
            value.set("不办")
        trips_before = self.store.list_trips()

        self.desktop.preview_draft()

        self.assertEqual(self.desktop.draft_result["status"], "ok")
        reviewed_result = self.desktop.draft_result
        self.assertEqual(self.store.list_trips(), trips_before)
        self.desktop.create()

        self.assertEqual(len(self.store.list_trips()), len(trips_before) + 1)
        self.assertEqual(self.desktop.current_step, 1)
        self.assertIsNone(self.desktop.draft_result)
        self.assertEqual(str(self.desktop.confirm_draft_button.cget("state")), "disabled")
        trip_id = self.desktop.trip
        restored = self.desktop._saved_result(self.store.snapshot(trip_id))
        self.assertEqual(restored, reviewed_result)

    def test_changed_input_invalidates_preview_before_any_trip_is_saved(self):
        self.desktop.date.set("2026-12-03")
        self.desktop.origin.set("教学楼A")
        self.desktop.departure.set("11:50")
        self.desktop.goal.set("")
        self.desktop.start_class.set("")
        self.desktop.margin.set("")
        for value in self.desktop.choices.values():
            value.set("不办")
        trips_before = self.store.list_trips()
        self.desktop.preview_draft()
        self.assertEqual(self.desktop.draft_result["status"], "ok")

        self.desktop.departure.set("11:55")
        with self.assertRaisesRegex(ValueError, "重新查看路线预演"):
            self.desktop.create()

        self.assertEqual(self.store.list_trips(), trips_before)
        self.assertEqual(str(self.desktop.confirm_draft_button.cget("state")), "disabled")

    def test_unrecognized_phrase_preserves_manual_choices_and_explains_next_action(self):
        previous = {key: value.get() for key, value in self.desktop.choices.items()}
        self.desktop.sentence.set("顺便买杯咖啡")
        with patch("intent.interpret", return_value={"required": [], "optional": []}):
            self.desktop.recognize()

        self.assertIn("没有识别到", self.desktop.recognition_status.cget("text"))
        self.assertIn("手动选择", self.desktop.recognition_status.cget("text"))
        self.assertEqual({key: value.get() for key, value in self.desktop.choices.items()}, previous)

    def test_failed_preview_offers_input_recovery_and_keeps_save_disabled(self):
        self.desktop.date.set("2026-12-03")
        self.desktop.origin.set("教学楼A")
        self.desktop.departure.set("11:50")
        self.desktop.goal.set("")
        self.desktop.start_class.set("")
        self.desktop.margin.set("")
        for value in self.desktop.choices.values():
            value.set("不办")
        with patch("workflow.preview_snapshot", return_value={
            "status": "handoff", "reason": "必办事项赶不上上课时间。", "arrival": None,
            "stops": [], "skipped": [], "advice": [], "metrics": {},
        }):
            self.desktop.preview_draft()

        self.assertEqual(self.desktop.preview_recovery.cget("text"),
                         "必办事项赶不上上课时间。返回修改时间或待办，再重新预演。")
        self.assertEqual(self.desktop.preview_recovery.winfo_manager(), "pack")
        self.assertEqual(str(self.desktop.confirm_draft_button.cget("state")), "disabled")
        self.assertEqual(str(self.desktop.change_time_button.cget("state")), "normal")
        self.assertEqual(str(self.desktop.change_tasks_button.cget("state")), "normal")

    def test_preview_names_the_three_different_arrival_margins(self):
        self.desktop.date.set("2026-12-03")
        self.desktop.origin.set("教学楼A")
        self.desktop.departure.set("11:50")
        self.desktop.goal.set("")
        self.desktop.start_class.set("")
        self.desktop.margin.set("")
        for value in self.desktop.choices.values():
            value.set("不办")
        self.desktop.preview_draft()

        labels = {widget.cget("text") for widget in descendants(self.desktop.preview_page)
                  if isinstance(widget, ttk.Label)}
        self.assertIn("预计到达", labels)
        self.assertIn("最晚到达", labels)
        self.assertIn("预计提前到课", labels)
        self.assertIn("要求提前到课", labels)
        self.assertEqual(self.desktop.preview_recovery.winfo_manager(), "")

    def test_class_source_and_last_departure_are_shown_as_defaults(self):
        self.desktop.date.set("2026-12-03")
        self.desktop.departure.set("11:50")

        self.assertEqual(self.desktop.origin.get(), "教学楼A")
        self.assertIn("示例秋季学期课表", self.desktop.schedule_hint.get())
        self.assertIn("教学楼B", self.desktop.schedule_hint.get())
        self.assertIn("13:00", self.desktop.schedule_hint.get())

    def test_last_confirmed_departure_is_used_as_the_new_default(self):
        prepared = self.store.prepare_trip(
            "2026-12-03", "食堂", 700, [], [], goal="教学楼B", class_time=780, buffer=10)
        from workflow import preview_snapshot
        self.store.commit_prepared(prepared, preview_snapshot(prepared))
        window = tk.Toplevel(self.root)
        self.addCleanup(window.destroy)
        desktop = Desktop(window, self.store)

        self.assertEqual(desktop.origin.get(), "食堂")
        self.assertIn("上次已确认", desktop.origin_hint.get())

    def test_history_selector_uses_readable_trip_details_without_internal_id(self):
        label = next(iter(self.desktop.trip_options))

        self.assertIn("2026-12-03", label)
        self.assertIn("教学楼A → 教学楼B", label)
        self.assertIn("进行中", label)
        self.assertNotIn(self.trip, label)


if __name__ == "__main__":
    unittest.main()
