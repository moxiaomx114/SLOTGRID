import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

from llm_gateway import LLMGateway


class LLMGatewayTests(unittest.TestCase):
    def setUp(self):
        self.temporary = TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.path = Path(self.temporary.name) / "llm_config.local.json"

    def test_environment_compatibility_and_key_masking(self):
        gateway = LLMGateway(self.path, environ={
            "SLOTGRID_LLM_BASE_URL": "https://relay.example.invalid/v1",
            "SLOTGRID_LLM_MODEL": "custom-model",
            "SLOTGRID_LLM_API_KEY": "secret-value-1234",
        })
        status = gateway.status()
        self.assertTrue(status["configured"])
        self.assertEqual(status["source"], "env")
        self.assertEqual(status["model"], "custom-model")
        self.assertEqual(status["key_masked"], "••••1234")
        self.assertNotIn("secret-value-1234", json.dumps(status))

    def test_local_config_overrides_environment_and_accepts_custom_endpoint(self):
        gateway = LLMGateway(self.path, environ={
            "SLOTGRID_LLM_BASE_URL": "https://old.example.invalid/v1",
            "SLOTGRID_LLM_MODEL": "old-model",
            "SLOTGRID_LLM_API_KEY": "old-secret",
        })
        status = gateway.save({"base_url": "https://gateway.example.net/compatible/v1",
                               "model": "new-model", "api_key": "new-secret-value",
                               "timeout_sec": 9})
        self.assertTrue(status["configured"])
        self.assertEqual(status["base_url"], "https://gateway.example.net/compatible/v1")
        self.assertEqual(status["model"], "new-model")
        self.assertEqual(status["source"], "local")
        self.assertNotIn("new-secret-value", json.dumps(status))
        self.assertEqual(json.loads(self.path.read_text(encoding="utf-8"))["api_key"], "new-secret-value")
        self.assertNotIn("old-secret", self.path.read_text(encoding="utf-8"))

    def test_blank_key_update_preserves_current_local_key_and_test_reports_model(self):
        gateway = LLMGateway(self.path, environ={})
        gateway.save({"base_url": "http://127.0.0.1:9000/v1", "model": "local-model",
                      "api_key": "preserved-key"})
        status = gateway.save({"base_url": "http://127.0.0.1:9000/v1", "model": "local-model"})
        self.assertEqual(status["key_masked"], "••••-key")
        with patch.object(gateway, "call_json", return_value=({"ok": True}, {"model": "local-model"})):
            tested = gateway.test()
        self.assertTrue(tested["ok"])
        self.assertEqual(tested["model"], "local-model")

    def test_clear_removes_local_file_and_falls_back_to_environment(self):
        gateway = LLMGateway(self.path, environ={
            "CAMPUS_LLM_URL": "https://compat.example.invalid/v1",
            "CAMPUS_LLM_MODEL": "compat-model",
            "DEEPSEEK_API_KEY": "compat-key",
        })
        gateway.save({"base_url": "https://local.example.invalid/v1", "model": "local",
                      "api_key": "local-key"})
        status = gateway.save({"clear": True})
        self.assertFalse(self.path.exists())
        self.assertEqual(status["source"], "env")
        self.assertEqual(status["model"], "compat-model")
        self.assertNotIn("compat-key", json.dumps(status))


if __name__ == "__main__":
    unittest.main()
