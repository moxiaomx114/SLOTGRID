import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from fastapi.testclient import TestClient

import evolution
import sync_api
from memory import Store
from sync_api import create_sync_app
from sync_protocol import PairingRegistry


class EvolutionTests(unittest.TestCase):
    def test_holdout_hash_rejects_tampering(self):
        with patch.object(evolution, "FROZEN_HOLDOUT_CASES", ()):
            with self.assertRaises(evolution.PolicyRejected):
                evolution.evaluate_policy(evolution.BASELINE)

    def test_two_experiments_promote_reject_and_rollback(self):
        with tempfile.TemporaryDirectory(prefix="campus-evolution-test-") as directory:
            report = evolution.run_evolution_suite(Path(directory))
        self.assertTrue(report["passed"], report)
        self.assertEqual(report["baseline"]["policy"]["version"], "v1.0.0")
        self.assertEqual(report["experiment_a"]["decision"], "promoted")
        self.assertEqual(report["experiment_a"]["active_version"], "v1.1.0")
        self.assertEqual(report["experiment_a"]["metrics"]["quality"]["route_pass_rate"], 1.0)
        self.assertEqual(report["experiment_a"]["metrics"]["quality"]["peak_risk_recall"], 1.0)
        self.assertEqual(report["experiment_b1"]["decision"], "rejected")
        self.assertLess(report["experiment_b1"]["metrics"]["quality"]["route_pass_rate"], 1.0)
        self.assertGreater(report["experiment_b1"]["metrics"]["security"]["security_violations"], 0)
        self.assertEqual(report["experiment_b2"]["to_version"], "v1.1.0")
        self.assertEqual(report["experiment_b2"]["recovery_route_pass_rate"], 1.0)

    def test_sync_state_is_200_with_and_without_evolution_report(self):
        with tempfile.TemporaryDirectory(prefix="campus-evolution-api-") as directory:
            root = Path(directory)
            campus = root / "campus.json"
            campus.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
            (root / "campus_real_thu.json").write_text(
                Path(__file__).with_name("campus_real_thu.json").read_text(encoding="utf-8"), encoding="utf-8")
            (root / "campus_real_jlu_qianwei.json").write_text(
                Path(__file__).with_name("campus_real_jlu_qianwei.json").read_text(encoding="utf-8"), encoding="utf-8")
            store = Store(root / "sync.sqlite", campus)
            registry = PairingRegistry(root / "devices.sqlite")
            try:
                client = TestClient(create_sync_app(store, registry))
                code = registry.current_code()
                requested = client.post("/pair/request", json={"code": code, "device_name": "Evolution test"})
                self.assertEqual(requested.status_code, 202, requested.text)
                registry.approve(requested.json()["request_id"])
                token = client.get(f"/pair/status/{requested.json()['request_id']}").json()["token"]
                paired = TestClient(client.app, headers={"Authorization": f"Bearer {token}"})
                with patch.object(sync_api.sys, "_MEIPASS", str(root), create=True):
                    self.assertEqual(paired.get("/web/api/state").status_code, 200)
                    report_path = root / "evidence-evolution" / "evolution-report.json"
                    report_path.parent.mkdir()
                    report_path.write_text(json.dumps({
                        "passed": True, "active_version": "v1.1.0", "holdout_sha256": "a" * 64,
                        "experiment_a": {"decision": "promoted", "active_version": "v1.1.0"},
                        "experiment_b1": {"decision": "rejected"},
                        "experiment_b2": {"to_version": "v1.1.0"},
                    }), encoding="utf-8")
                    state = paired.get("/web/api/state")
                    self.assertEqual(state.status_code, 200, state.text)
                    self.assertEqual(state.json()["evolution_summary"]["active_version"], "v1.1.0")
            finally:
                registry.close()
                store.close()


if __name__ == "__main__":
    unittest.main()
