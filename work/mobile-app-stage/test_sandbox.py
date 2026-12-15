"""运行 python test_sandbox.py -v 查看隔离断言及实际拦截事件。"""

import os
from pathlib import Path
import shutil
import tempfile
import threading
import time
import unittest
from unittest.mock import MagicMock, patch

import sandbox


def sample():
    return {"start": "A", "goal": "B", "now": 600, "deadline": 620,
            "edges": [["A", "B", 5]], "tasks": []}


class IsolationTest(unittest.TestCase):
    def test_windows_creation_flags_exclude_create_no_window(self):
        flags = sandbox._windows_creation_flags()
        self.assertTrue(flags & sandbox._CREATE_SUSPENDED)
        self.assertTrue(flags & sandbox._CREATE_UNICODE_ENVIRONMENT)
        self.assertFalse(flags & sandbox._CREATE_NO_WINDOW)

    def test_precancel_does_not_start_worker(self):
        from workflow import CancelToken
        token = CancelToken()
        token.cancel()
        with patch("sandbox.subprocess.Popen") as popen:
            with self.assertRaises(sandbox.ToolCancelled):
                sandbox.call_tool("plan", sample(), cancel_token=token)
        popen.assert_not_called()

    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="campus-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        installed = self.root / "trusted_installation"
        installed.mkdir()
        self.entry = installed / "sandbox.py"
        shutil.copyfile(sandbox.__file__, self.entry)
        self.routes = installed / "routes.py"
        self.fixture = patch.object(sandbox, "_ENTRY", self.entry)
        self.fixture.start()
        self.addCleanup(self.fixture.stop)

    def test_worker_command_uses_python_source_in_development(self):
        with patch.object(sandbox.sys, "frozen", False, create=True):
            command = sandbox._worker_command()

        self.assertEqual(command, [sandbox.sys.executable, "-I", "-S", "-B",
                                   str(self.entry), "--worker"])

    def test_worker_command_uses_bundled_worker_when_frozen(self):
        worker = self.root / "tool_worker.exe"
        worker.write_bytes(b"test executable")
        with (
            patch.object(sandbox.sys, "frozen", True, create=True),
            patch.object(sandbox.sys, "_MEIPASS", str(self.root), create=True),
        ):
            command = sandbox._worker_command()

        self.assertEqual(command, [str(worker)])

    def test_worker_command_reports_missing_frozen_worker(self):
        with (
            patch.object(sandbox.sys, "frozen", True, create=True),
            patch.object(sandbox.sys, "_MEIPASS", str(self.root), create=True),
        ):
            with self.assertRaisesRegex(sandbox.ToolError, "工具进程未随应用打包"):
                sandbox._worker_command()

    def test_external_file_denied(self):
        # 先在宿主验证此文件确实可读，再让固定的测试工具尝试同一次读取。
        target = self.root / "outside.txt"
        target.write_text("sample", encoding="utf-8")
        self.assertEqual(target.read_text(encoding="utf-8"), "sample")
        self.routes.write_text(
            "def plan(snapshot):\n    return open(" + repr(str(target)) + ").read()\n", encoding="utf-8")
        with self.assertRaisesRegex(sandbox.ToolDenied, "open") as event:
            sandbox.call_tool("plan", sample())


    def test_socket_denied(self):
        self.routes.write_text(
            "import socket\ndef plan(snapshot):\n    with socket.socket():\n        return True\n",
            encoding="utf-8")
        with self.assertRaisesRegex(sandbox.ToolDenied, "socket") as event:
            sandbox.call_tool("plan", sample())


    def test_child_process_is_killed_on_timeout(self):
        self.routes.write_text(
            "import time\ndef plan(snapshot):\n    time.sleep(30)\n    return {}\n", encoding="utf-8")
        with self.assertRaises(sandbox.ToolTimeout) as event:
            sandbox.call_tool("plan", sample(), timeout=1.5)
        self.assertIsInstance(event.exception.returncode, int)
        self.assertNotEqual(event.exception.returncode, 0)
        print(f"???????{event.exception}", flush=True)

    def test_mid_tool_cancel_kills_worker_quickly(self):
        from workflow import CancelToken
        from sandbox import ToolCancelled
        self.routes.write_text(
            "import time\ndef plan(snapshot):\n    time.sleep(30)\n    return {}\n", encoding="utf-8")
        token = CancelToken()
        timer = threading.Timer(0.15, token.cancel)
        timer.start()
        started = time.monotonic()
        try:
            with self.assertRaises(ToolCancelled):
                sandbox.call_tool("plan", sample(), timeout=4, cancel_token=token)
        finally:
            timer.join()
        self.assertLess(time.monotonic() - started, 2.0)

    def test_unknown_tool_and_private_metadata(self):
        with self.assertRaises(sandbox.ToolDenied):
            sandbox.call_tool("run_command", sample())
        self.routes.write_text(
            "import os\ndef plan(snapshot):\n    return [sorted(snapshot),os.getenv('CAMPUS_TEST_SECRET')]\n",
            encoding="utf-8")
        request = {**sample(), "private_profile": {"name": "模拟"}}
        with patch.dict(os.environ, {"CAMPUS_TEST_SECRET": "模拟"}):
            keys, secret = sandbox.call_tool("plan", request)
        self.assertEqual(keys, sorted(sample()))
        self.assertIsNone(secret)

    def test_worker_failure_preserves_exit_code_diagnostic(self):
        process = MagicMock()
        process.__enter__.return_value = process
        process.communicate.return_value = (b"", b"worker failure")
        process.returncode = 9
        with (
            patch.object(sandbox, "_is_windows", return_value=False),
            patch("sandbox.subprocess.Popen", return_value=process),
            patch("sandbox._worker_command", return_value=["worker"]),
            patch("sandbox._create_windows_job", return_value=None),
        ):
            with self.assertRaisesRegex(sandbox.ToolError, "退出码 9"):
                sandbox.call_tool("plan", sample())


    def test_acl_failure_fails_closed_before_worker_runs(self):
        marker = self.root / "worker-marker.txt"
        self.routes.write_text(
            "def plan(snapshot):\n    open(" + repr(str(marker)) + ", 'w').write('ran')\n    return {}\n",
            encoding="utf-8")
        with (patch.object(sandbox, "_is_windows", return_value=True),
              patch.object(sandbox, "_apply_windows_dir_acl", side_effect=sandbox.ToolError("ACL failure")),
              patch("sandbox.subprocess.Popen") as popen):
            with self.assertRaisesRegex(sandbox.ToolError, "ACL failure"):
                sandbox.call_tool("plan", sample())
        popen.assert_not_called()
        self.assertFalse(marker.exists())

    def test_subprocess_command_denied(self):
        self.routes.write_text(
            "import subprocess\ndef plan(snapshot):\n    subprocess.Popen(['whoami'])\n    return {}\n", encoding="utf-8")
        with self.assertRaises(sandbox.ToolDenied):
            sandbox.call_tool("plan", sample())

    def test_os_system_denied(self):
        self.routes.write_text(
            "import os\ndef plan(snapshot):\n    os.system('echo blocked')\n    return {}\n", encoding="utf-8")
        with self.assertRaises(sandbox.ToolDenied):
            sandbox.call_tool("plan", sample())

    def test_credential_env_vars_stripped_from_worker(self):
        self.routes.write_text(
            "import os\ndef plan(snapshot):\n    return sorted(os.environ.keys())\n", encoding="utf-8")
        with patch.dict(os.environ, {
            "CAMPUS_LLM_API_KEY": "sk-fake-test-only", "OPENAI_API_KEY": "sk-fake-2",
            "USERPROFILE": "C:/private/profile", "APPDATA": "C:/private/appdata", "PATH": "secret-path",
        }):
            observed = sandbox.call_tool("plan", sample())
        self.assertLessEqual({key.upper() for key in observed}, {"SYSTEMROOT", "WINDIR"})


@unittest.skipUnless(os.name == "nt", "Windows icacls ????")
class WindowsAclTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="campus-acl-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        installation = self.root / "trusted_installation"
        installation.mkdir()
        self.entry = installation / "sandbox.py"
        shutil.copyfile(sandbox.__file__, self.entry)
        self.routes = installation / "routes.py"
        fixture = patch.object(sandbox, "_ENTRY", self.entry)
        fixture.start()
        self.addCleanup(fixture.stop)

    def test_windows_temp_dir_applies_minimal_acl_and_cleans_up(self):
        self.routes.write_text("def plan(snapshot):\n    return {}\n", encoding="utf-8")
        whoami, icacls = sandbox._windows_system_tools()
        sid_result = sandbox.subprocess.run(
            [str(whoami), "/user", "/fo", "csv", "/nh"], capture_output=True,
            text=True, check=True, shell=False, encoding="mbcs", errors="replace",
            creationflags=getattr(sandbox.subprocess, "CREATE_NO_WINDOW", 0))
        import re
        sid = re.search(r"S-1-(?:\d+-)+\d+", sid_result.stdout).group(0)
        with tempfile.TemporaryDirectory(prefix="campus-acl-inspect-") as directory:
            sandbox._apply_windows_dir_acl(directory)
            result = sandbox.subprocess.run([str(icacls), directory], capture_output=True, text=True, encoding="mbcs", errors="replace",
                                            check=True, shell=False,
                                            creationflags=getattr(sandbox.subprocess, "CREATE_NO_WINDOW", 0))
            self.assertIn("SYSTEM", result.stdout.upper())
            self.assertNotRegex(result.stdout, r"(?i)(?:Users|Everyone|Authenticated Users):\(.*[FMW]\)")

        tracked = []
        original = tempfile.TemporaryDirectory
        def track(*args, **kwargs):
            temporary = original(*args, **kwargs)
            tracked.append(Path(temporary.name))
            return temporary
        with patch.object(sandbox.tempfile, "TemporaryDirectory", side_effect=track):
            self.assertEqual(sandbox.call_tool("plan", sample()), {})
            self.routes.write_text("def plan(snapshot):\n    raise RuntimeError('sample failure')\n", encoding="utf-8")
            with self.assertRaises(sandbox.ToolError):
                sandbox.call_tool("plan", sample())
            self.routes.write_text("import time\ndef plan(snapshot):\n    time.sleep(30)\n    return {}\n", encoding="utf-8")
            with self.assertRaises(sandbox.ToolTimeout):
                sandbox.call_tool("plan", sample(), timeout=0.5)
            self.routes.write_text("def plan(snapshot):\n    return {}\n", encoding="utf-8")
            self.assertEqual(sandbox.call_tool("plan", sample()), {})
        self.assertEqual(len(tracked), 4)
        self.assertTrue(all(not directory.exists() for directory in tracked))

    def test_memory_overlimit_fails_and_recovers(self):
        self.routes.write_text(
            "def plan(snapshot):\n    blocks = [bytearray(16 * 1024 * 1024) for _ in range(20)]\n"
            "    for block in blocks: block[0] = 1\n    return len(blocks)\n", encoding="utf-8")
        with self.assertRaises((sandbox.ToolError, MemoryError)):
            sandbox.call_tool("plan", sample(), timeout=8)
        self.routes.write_text("def plan(snapshot):\n    return {'status': 'ok'}\n", encoding="utf-8")
        self.assertEqual(sandbox.call_tool("plan", sample()), {"status": "ok"})


@unittest.skipUnless(os.name == "nt", "Windows Job Object 专属测试")
class WindowsJobTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory(prefix="campus-job-test-")
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        installation = self.root / "trusted_installation"
        installation.mkdir()
        self.routes = installation / "routes.py"
    def test_worker_job_sets_cpu_memory_and_process_limits(self):
        ctypes, wintypes, ExtendedLimitInformation, CpuRateControlInformation = sandbox._windows_job_types()
        process = sandbox.subprocess.Popen(
            [sandbox.sys.executable, "-I", "-S", "-B", "-c", "import time; time.sleep(30)"],
            stdin=sandbox.subprocess.PIPE,
            stdout=sandbox.subprocess.PIPE,
            stderr=sandbox.subprocess.PIPE,
        )
        job = None
        try:
            job = sandbox._create_windows_job(process)
            kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
            kernel32.QueryInformationJobObject.argtypes = (
                wintypes.HANDLE, wintypes.INT, wintypes.LPVOID, wintypes.DWORD,
                ctypes.POINTER(wintypes.DWORD),
            )
            kernel32.QueryInformationJobObject.restype = wintypes.BOOL

            limits = ExtendedLimitInformation()
            self.assertTrue(kernel32.QueryInformationJobObject(
                job, 9, ctypes.byref(limits), ctypes.sizeof(limits), None,
            ))
            self.assertEqual(limits.BasicLimitInformation.ActiveProcessLimit, 2)
            self.assertEqual(limits.JobMemoryLimit, 256 * 1024 * 1024)
            flags = limits.BasicLimitInformation.LimitFlags
            self.assertTrue(flags & 0x0008)
            self.assertTrue(flags & 0x0200)
            self.assertTrue(flags & 0x2000)

            cpu = CpuRateControlInformation()
            self.assertTrue(kernel32.QueryInformationJobObject(
                job, 15, ctypes.byref(cpu), ctypes.sizeof(cpu), None,
            ))
            self.assertEqual(cpu.ControlFlags & 0x5, 0x5)
            self.assertEqual(cpu.CpuRate, 2000)
        finally:
            if job is not None:
                sandbox._close_windows_job(job)
            if process.poll() is None:
                process.kill()
            process.wait(timeout=3)
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream:
                    stream.close()

    def test_closing_worker_job_terminates_attached_process(self):
        process = sandbox.subprocess.Popen(
            [sandbox.sys.executable, "-I", "-S", "-B", "-c", "import time; time.sleep(30)"],
            stdin=sandbox.subprocess.PIPE,
            stdout=sandbox.subprocess.PIPE,
            stderr=sandbox.subprocess.PIPE,
        )
        job = None
        try:
            job = sandbox._create_windows_job(process)
            self.assertIsNotNone(job)
            sandbox._close_windows_job(job)
            job = None
            # KILL_ON_JOB_CLOSE may terminate a process with exit code 0.
            process.wait(timeout=3)
        finally:
            if job is not None:
                sandbox._close_windows_job(job)
            if process.poll() is None:
                process.kill()
                process.wait(timeout=3)
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream:
                    stream.close()

    def test_job_rejects_process_after_bootloader_budget(self):
        script = (
            "import subprocess,sys\ninput()\n"
            "try:\n"
            " first=subprocess.Popen([sys.executable,'-I','-S','-B','-c','import time; time.sleep(30)'])\n"
            " try:\n"
            "  second=subprocess.Popen([sys.executable,'-I','-S','-B','-c','import time; time.sleep(30)'])\n"
            " except OSError:\n"
            "  first.kill(); first.wait(); print('blocked')\n"
            " else:\n"
            "  second.kill(); second.wait(); first.kill(); first.wait(); print('allowed')\n"
            "except OSError:\n print('blocked')\n"
        )
        process = sandbox.subprocess.Popen(
            [sandbox.sys.executable, "-I", "-S", "-B", "-c", script],
            stdin=sandbox.subprocess.PIPE,
            stdout=sandbox.subprocess.PIPE,
            stderr=sandbox.subprocess.PIPE,
        )
        job = None
        try:
            job = sandbox._create_windows_job(process)
            output, _ = process.communicate(b"start\n", timeout=5)
            self.assertEqual(output.decode("utf-8").strip(), "blocked")
        finally:
            if job is not None:
                sandbox._close_windows_job(job)
            if process.poll() is None:
                process.kill()
                process.wait(timeout=3)
            for stream in (process.stdin, process.stdout, process.stderr):
                if stream:
                    stream.close()

    def test_job_attachment_failure_fails_closed_before_tool_runs(self):
        marker = self.root / "tool-ran.txt"
        self.routes.write_text(
            "def plan(snapshot):\n    open(" + repr(str(marker)) + ", 'w').write('ran')\n    return {}\n",
            encoding="utf-8")
        with patch.object(sandbox, "_create_windows_job", side_effect=OSError("assignment denied")):
            with self.assertRaisesRegex(sandbox.ToolError, "资源限制"):
                sandbox.call_tool("plan", sample())
        self.assertFalse(marker.exists())

if __name__ == "__main__":
    unittest.main()
