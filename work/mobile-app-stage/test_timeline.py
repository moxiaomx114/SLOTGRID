import unittest

from routes import plan
from timeline import build_timeline, route_metrics


def sample_task(task_id="study_vocab", label="背英语单词", place="图书馆", service=10,
                kind="learning", queue=0, opens=0, required=False):
    return {"id": task_id, "label": label, "place": place, "service": service,
            "queue": queue, "opens": opens, "closes": 900, "priority": 2,
            "required": required, "kind": kind}


class TimelineTests(unittest.TestCase):
    def test_route_metrics_distinguish_deadline_margin_from_actual_class_early_time(self):
        snapshot = {"deadline": 740, "class_time": 750, "buffer": 10}
        result = {"status": "ok", "arrival": 733}

        metrics = route_metrics(snapshot, result)

        self.assertEqual(metrics["latest_arrival"], 740)
        self.assertEqual(metrics["adjustable_minutes"], 7)
        self.assertEqual(metrics["actual_class_early_minutes"], 17)
        self.assertEqual(metrics["required_lead_minutes"], 10)

    def snapshot(self, tasks=None):
        return {"start": "教学楼A", "goal": "教学楼B", "now": 700,
                "deadline": 770, "class_time": 780,
                "edges": [["教学楼A", "食堂", 5], ["食堂", "教学楼B", 3],
                          ["教学楼A", "图书馆", 4], ["图书馆", "教学楼B", 3]],
                "tasks": tasks or []}

    def test_learning_task_shows_walk_study_and_arrival_buffer(self):
        snapshot = self.snapshot([sample_task(place="图书馆", service=10)])
        result = plan(snapshot)

        timeline = build_timeline(snapshot, result)

        self.assertEqual(
            [(row["kind"], row["start"], row["end"], row["minutes"]) for row in timeline],
            [("walk", 700, 704, 4), ("learning", 704, 714, 10),
             ("walk", 714, 717, 3), ("buffer", 717, 770, 53),
             ("buffer", 770, 780, 10)],
        )
        self.assertEqual(timeline[1]["title"], "背英语单词")
        self.assertEqual([row["title"] for row in timeline[-2:]], ["可调整余量", "要求提前量"])

    def test_waiting_includes_opening_time_and_queue_separately(self):
        snapshot = self.snapshot([
            sample_task("lunch", "吃午饭", "食堂", service=10, kind="errand",
                        queue=4, opens=710, required=True)
        ])
        timeline = build_timeline(snapshot, plan(snapshot))

        self.assertEqual(
            [(row["kind"], row["start"], row["end"]) for row in timeline],
            [("walk", 700, 705), ("wait", 705, 710), ("queue", 710, 714),
             ("errand", 714, 724), ("walk", 724, 727),
             ("buffer", 727, 770), ("buffer", 770, 780)],
        )

    def test_empty_and_handoff_results_do_not_create_schedule_rows(self):
        snapshot = self.snapshot()
        result = plan(snapshot)
        self.assertEqual(
            [(row["kind"], row["start"], row["end"]) for row in build_timeline(snapshot, result)],
            [("walk", 700, 707), ("buffer", 707, 770), ("buffer", 770, 780)],
        )

        invalid = {**snapshot, "start": ""}
        self.assertEqual(build_timeline(invalid, plan(invalid)), [])


if __name__ == "__main__":
    unittest.main()
