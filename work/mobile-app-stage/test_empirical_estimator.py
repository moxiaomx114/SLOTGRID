import json
from pathlib import Path
import unittest

from empirical_estimator import estimate_empirical_duration


class EmpiricalEstimatorVectorsTest(unittest.TestCase):
    def test_shared_vectors_match_exactly(self):
        vectors = json.loads(
            (Path(__file__).parent / "testdata" / "empirical-estimator-v1.json").read_text(
                encoding="utf-8"
            )
        )
        for vector in vectors:
            with self.subTest(vector=vector["name"]):
                inputs = vector["input"]
                result = estimate_empirical_duration(
                    campus=inputs["campus"],
                    samples=inputs["samples"],
                    mobility_id=inputs["mobilityId"],
                    from_node_id=inputs.get("fromNodeId"),
                    to_node_id=inputs.get("toNodeId"),
                    task_prototype_key=inputs.get("taskPrototypeKey"),
                    environment=inputs.get("environment"),
                    policy_version=inputs.get("policyVersion"),
                    baseline_min=inputs.get("baselineMin"),
                    kappa=inputs.get("kappa"),
                )
                self.assertEqual(result, vector["expected"])


if __name__ == "__main__":
    unittest.main()
