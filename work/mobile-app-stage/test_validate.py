import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
import sys

from validate import _run_step, document_gaps, evaluation_gaps, model_provider


class ValidationContractTests(unittest.TestCase):
    def test_complete_project_document_has_no_missing_sections(self):
        content = "\n".join((
            "项目说明与个人贡献", "Skills、提示词与 Tools", "安装、启动、运行与清理",
            "架构、时序与 SOP", "Sandbox 配置、安全测试与限制", "测试指标与基线",
            "完整任务日志与证据", "在线自主改进",
        ))
        self.assertEqual(document_gaps(content), [])

    def test_document_check_names_missing_sections(self):
        self.assertIn("完整任务日志与证据", document_gaps("项目说明与个人贡献"))

    def test_model_provider_identifies_deepseek_and_local_compatible_services(self):
        self.assertEqual(model_provider("https://api.deepseek.com/chat/completions"), "deepseek")
        self.assertEqual(model_provider("http://127.0.0.1:11434/v1/chat/completions"), "openai-compatible")
        self.assertIsNone(model_provider(""))

    def test_evaluation_check_rejects_missing_repeat_or_failed_isolation(self):
        valid = {
            "passed": True,
            "run_count": 3,
            "paired_summary": {"workflow": {"passed": 12, "total": 12}},
            "stability": {"workflow": {"run_count": 3}},
            "other_checks": [{"id": "isolation", "passed": True}],
        }
        self.assertEqual(evaluation_gaps(valid, 3), [])
        invalid = {**valid, "run_count": 1, "other_checks": [{"id": "isolation", "passed": False}]}
        self.assertTrue(evaluation_gaps(invalid, 3))

    def test_timed_out_step_is_recorded_and_returns_failure(self):
        with TemporaryDirectory(prefix="campus-validation-test-") as directory:
            log = Path(directory) / "timeout.txt"
            result = _run_step(
                "sleep", [sys.executable, "-c", "import time; time.sleep(30)"], log, 0.01,
            )
            self.assertFalse(result["passed"])
            self.assertTrue(log.is_file())
            self.assertIn("timeout", log.read_text(encoding="utf-8").lower())

    def test_step_checks_required_and_forbidden_output(self):
        with TemporaryDirectory(prefix="campus-validation-test-") as directory:
            log = Path(directory) / "demo.txt"
            result = _run_step(
                "demo", [sys.executable, "-c", "print('12:40 route ready')"], log, 5,
                expected_text=("12:40",), forbidden_text=("handoff",),
            )
            self.assertTrue(result["passed"])

            failed = _run_step(
                "demo", [sys.executable, "-c", "print('handoff')"], log, 5,
                expected_text=("12:40",), forbidden_text=("handoff",),
            )
            self.assertFalse(failed["passed"])

    def test_step_decodes_legacy_windows_console_output(self):
        with TemporaryDirectory(prefix="campus-validation-test-") as directory:
            log = Path(directory) / "legacy-console.txt"
            result = _run_step(
                "legacy_console",
                [sys.executable, "-c", "import sys; sys.stdout.buffer.write('课程完成'.encode('gbk'))"],
                log, 5, expected_text=("课程完成",), encoding="gbk",
            )
            self.assertTrue(result["passed"])

    def test_step_can_use_mobile_working_directory_and_environment_overrides(self):
        with TemporaryDirectory(prefix="campus-validation-mobile-") as directory:
            root = Path(directory)
            log = root / "mobile.txt"
            result = _run_step(
                "mobile",
                [sys.executable, "-c", "import os; print(os.getcwd()); print(os.getenv('VALIDATION_SENTINEL'))"],
                log,
                5,
                cwd=root,
                env_updates={"VALIDATION_SENTINEL": "clean-env"},
                expected_text=(str(root), "clean-env"),
            )
            self.assertTrue(result["passed"])


if __name__ == "__main__":
    unittest.main()
