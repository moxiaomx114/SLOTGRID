import copy
import unittest

from routes import audit, plan


def sample():
    def task(task_id, label, place, duration, required):
        return {"id": task_id, "label": label, "place": place, "service": duration,
                "opens": 600, "closes": 840, "queue": 0, "required": required, "priority": 1}
    return {"start": "A", "goal": "B", "now": 705, "deadline": 770,
            "edges": [["A", "食堂", 5], ["食堂", "打印店", 6], ["打印店", "驿站", 5], ["驿站", "B", 8]],
            "tasks": [task("meal", "午饭", "食堂", 20, True), task("print", "打印", "打印店", 6, True),
                      task("parcel", "取件", "驿站", 5, False)]}


class RouteChecks(unittest.TestCase):
    def test_noon_itinerary_and_changed_queue(self):
        snapshot = sample()
        result = plan(snapshot)
        self.assertEqual([s["end"] for s in result["stops"]], [730, 742, 752])
        self.assertEqual(result["arrival"], 760)
        self.assertEqual(audit(snapshot, result), [])

        snapshot.update(start="驿站", now=747, tasks=snapshot["tasks"][2:])
        snapshot["tasks"][0]["queue"] = 20
        changed = plan(snapshot)
        self.assertEqual((changed["skipped"], changed["arrival"]), (["parcel"], 755))
        self.assertIn("12:42", "".join(changed["advice"]))
        self.assertIn("12:37", "".join(changed["advice"]))
        self.assertEqual(audit(snapshot, changed), [])

    def test_return_for_rework_when_new_fact_invalidates_candidate(self):
        snapshot = sample()
        before = plan(snapshot)
        snapshot["tasks"][2]["queue"] = 20
        errors = audit(snapshot, before)
        self.assertTrue(any("排队 20 分钟" in err for err in errors))
        self.assertTrue(any("晚于要求" in err for err in errors))
        self.assertEqual(audit(snapshot, plan(snapshot)), [])

    def test_required_closing_time_and_disconnected_paths(self):
        snapshot = sample()
        snapshot["tasks"][1]["closes"] = 710
        handoff = plan(snapshot)
        self.assertEqual(handoff["status"], "handoff")
        self.assertIn("打印", handoff["reason"])
        self.assertEqual(audit(snapshot, handoff), [])
        self.assertTrue(audit(sample(), handoff))
        snapshot["edges"] = []
        self.assertIn("可达路径", plan(snapshot)["reason"])

    def test_required_times_opening_and_bounds(self):
        snapshot = sample()
        snapshot["tasks"][0]["opens"] = 715
        candidate = plan(snapshot)
        self.assertEqual(candidate["stops"][0]["begin"], 715)
        self.assertEqual(audit(snapshot, candidate), [])
        corrupted = copy.deepcopy(candidate)
        corrupted["stops"][0]["arrival"] = True
        self.assertTrue(audit(snapshot, corrupted))
        corrupted["stops"] = []
        self.assertTrue(any("漏掉必办" in err for err in audit(snapshot, corrupted)))
        snapshot["tasks"][0]["service"] = -1
        self.assertEqual(plan(snapshot)["status"], "handoff")

    def test_invalid_snapshot_handoff_rejects_embedded_timeline(self):
        snapshot = sample()
        snapshot["start"] = ""
        reason = "请确认当前位置及下一节课的地点。"
        malformed = {"status": "handoff", "reason": reason,
                     "arrival": 600, "stops": [{"id": "meal"}]}
        self.assertTrue(any("清除不可交付的时间表" in issue
                            for issue in audit(snapshot, malformed)))

        valid = {"status": "handoff", "reason": reason,
                 "arrival": None, "stops": []}
        self.assertEqual(audit(snapshot, valid), [])


if __name__ == "__main__":
    unittest.main()
