import ast
import json
import ssl
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch
from pathlib import Path
from urllib.request import urlopen


class SlotgridServerTests(unittest.TestCase):
    def test_headless_server_has_no_desktop_or_tkinter_import(self):
        source = Path(__file__).with_name("slotgrid_server.py").read_text(encoding="utf-8")
        tree = ast.parse(source)
        imported = set()
        for node in ast.walk(tree):
            if isinstance(node, ast.Import):
                imported.update(alias.name.split(".")[0] for alias in node.names)
            elif isinstance(node, ast.ImportFrom) and node.module:
                imported.add(node.module.split(".")[0])
        self.assertNotIn("tkinter", imported)
        self.assertNotIn("desktop", imported)

    def test_allow_lan_flag_defaults_off_and_accepts_opt_in(self):
        source = Path(__file__).with_name("slotgrid_server.py").read_text(encoding="utf-8")
        namespace = {
            "__name__": "slotgrid_server_cli_test",
            "__file__": str(Path(__file__).with_name("slotgrid_server.py")),
        }
        exec(compile(source, "slotgrid_server.py", "exec"), namespace)
        with patch.object(sys, "argv", ["slotgrid_server.py"]):
            self.assertFalse(namespace["_arguments"]().allow_lan)
        with patch.object(sys, "argv", ["slotgrid_server.py", "--allow-lan"]):
            self.assertTrue(namespace["_arguments"]().allow_lan)

    def test_server_bootstrap_health_and_clean_shutdown(self):
        python = Path(sys.executable)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            database = root / "server.sqlite"
            with socket.socket() as listener:
                listener.bind(("127.0.0.1", 0))
                port = listener.getsockname()[1]
            process_group = getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
            stop_signal = signal.SIGINT
            if sys.platform == "win32" and process_group and hasattr(signal, "CTRL_BREAK_EVENT"):
                stop_signal = signal.CTRL_BREAK_EVENT
            process = subprocess.Popen(
                [str(python), str(Path(__file__).with_name("slotgrid_server.py")),
                 "--db", str(database), "--campus", str(Path(__file__).with_name("campus.json")),
                 "--host", "127.0.0.1", "--port", str(port), "--print-bootstrap-ticket"],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True, encoding="utf-8",
                creationflags=process_group,
            )
            try:
                deadline = time.monotonic() + 20
                ticket = process.stdout.readline().strip()
                self.assertTrue(ticket)
                response = None
                while time.monotonic() < deadline:
                    try:
                        response = urlopen(f"https://127.0.0.1:{port}/health", timeout=1,
                                           context=ssl._create_unverified_context())
                        break
                    except OSError:
                        if process.poll() is not None:
                            break
                        time.sleep(0.1)
                self.assertIsNotNone(response)
                with response:
                    self.assertEqual(response.status, 200)
                    payload = json.load(response)
                self.assertIs(payload["capabilities"]["runsV2"], True)
            finally:
                if process.poll() is None:
                    process.send_signal(stop_signal)
                try:
                    stdout_tail, stderr = process.communicate(timeout=10)
                except subprocess.TimeoutExpired:
                    process.kill()
                    stdout_tail, stderr = process.communicate(timeout=5)
            self.assertEqual(process.returncode, 0, f"stdout={stdout_tail}\nstderr={stderr}")
            self.assertTrue(database.exists())


if __name__ == "__main__":
    unittest.main()
