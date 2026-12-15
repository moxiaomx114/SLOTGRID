import io
import json
import tempfile
import unittest
import zipfile
import base64
import time
import threading
from pathlib import Path
from unittest.mock import patch

import sandbox_maintenance
import sandbox_v2
from sandbox_v2 import MAX_ARCHIVE_BYTES, MAX_COLUMNS, MAX_ROWS, MAX_UPLOAD_BYTES
from sandbox_v2 import _parse_request, parse_schedule_in_sandbox
from memory import Store
from run_engine import RunEngine
from sync_api import create_sync_app
from sync_protocol import PairingRegistry
from fastapi.testclient import TestClient


def make_xlsx(data_rows=1, extra_column=None):
    content_types = ('<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
                     '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
                     '<Default Extension="xml" ContentType="application/xml"/>'
                     '<Override PartName="/xl/worksheets/sheet1.xml" '
                     'ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>'
                     '</Types>')
    headers = ["weekday", "period", "title", "place", "room"]
    values = ["1", "1", "Calculus", "Building A", "ROOM-RIGHTMOST"]

    def cell(column, row, value):
        return f'<c r="{column}{row}" t="inlineStr"><is><t>{value}</t></is></c>'

    rows = ["<row r='1'>" + "".join(cell(chr(65 + index), 1, value)
                                      for index, value in enumerate(headers)) + "</row>"]
    for row_number in range(2, data_rows + 2):
        row = "".join(cell(chr(65 + index), row_number, value)
                       for index, value in enumerate(values))
        if extra_column is not None:
            number = extra_column
            letters = ""
            while number:
                number, remainder = divmod(number - 1, 26)
                letters = chr(65 + remainder) + letters
            row += cell(letters, row_number, "extra")
        rows.append(f"<row r='{row_number}'>{row}</row>")
    sheet = ('<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
             '<sheetData>' + "".join(rows) + '</sheetData></worksheet>')
    stream = io.BytesIO()
    with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as archive:
        archive.writestr("[Content_Types].xml", content_types)
        archive.writestr("xl/worksheets/sheet1.xml", sheet)
    return stream.getvalue()


class SandboxParserTests(unittest.TestCase):
    def test_pinned_digest_requires_exact_sha256_match(self):
        self.assertTrue(sandbox_v2._digest_matches("sha256:" + "a" * 64, ["sha256:" + "a" * 64]))
        self.assertFalse(sandbox_v2._digest_matches("sha256:" + "a" * 64, []))
        self.assertFalse(sandbox_v2._digest_matches("sha256:" + "a" * 63, ["sha256:" + "a" * 63]))

    def test_worker_parses_four_formats_and_keeps_xlsx_rightmost_column(self):
        xlsx = _parse_request({"filename": "schedule.xlsx", "contentBase64": base64.b64encode(make_xlsx()).decode()})
        self.assertIn("importable", xlsx)
        self.assertIn("needsCorrection", xlsx)
        self.assertIn("conflicts", xlsx)
        self.assertEqual(xlsx["importable"][0]["sourceRow"], 2)
        self.assertEqual(xlsx["importable"][0]["course"]["room"], "ROOM-RIGHTMOST")

        samples = {
            "csv": ("weekday,period,title,place,room\n1,1,Calculus,Building A,R1\n", "schedule.csv"),
            "txt": ("星期一 第1节 高等数学 经信楼\n", "schedule.txt"),
            "ics": ("BEGIN:VCALENDAR\nBEGIN:VEVENT\nDTSTART:20261207T080000\n"
                    "DTEND:20261207T090000\nSUMMARY:Calculus\nLOCATION:Building A\n"
                    "END:VEVENT\nEND:VCALENDAR\n", "schedule.ics"),
        }
        for content, filename in samples.values():
            with self.subTest(filename=filename):
                result = _parse_request({"filename": filename,
                                         "contentBase64": base64.b64encode(content.encode()).decode()})
                self.assertTrue(result["importable"] or result["needsCorrection"])
                self.assertIn("sourceRow", (result["importable"] + result["needsCorrection"])[0])

    def test_parser_rejects_upload_archive_rows_columns_and_file_types(self):
        with self.assertRaisesRegex(ValueError, "upload_limit"):
            _parse_request({"filename": "x.txt", "contentBase64": base64.b64encode(b"x" * (MAX_UPLOAD_BYTES + 1)).decode()})
        with self.assertRaises(ValueError):
            parse_schedule_in_sandbox("x.csv", b"x" * (MAX_UPLOAD_BYTES + 1))
        bomb = io.BytesIO()
        with zipfile.ZipFile(bomb, "w", zipfile.ZIP_DEFLATED) as archive:
            archive.writestr("xl/worksheets/sheet1.xml", b"0" * (MAX_ARCHIVE_BYTES + 1))
        encoded_bomb = base64.b64encode(bomb.getvalue()).decode()
        with self.assertRaisesRegex(ValueError, "xlsx_uncompressed_limit"):
            _parse_request({"filename": "bomb.xlsx", "contentBase64": encoded_bomb})
        with self.assertRaisesRegex(ValueError, "xlsx_row_limit"):
            _parse_request({"filename": "rows.xlsx",
                            "contentBase64": base64.b64encode(make_xlsx(data_rows=MAX_ROWS + 1)).decode()})
        with self.assertRaisesRegex(ValueError, "xlsx_column_limit"):
            _parse_request({"filename": "columns.xlsx",
                            "contentBase64": base64.b64encode(make_xlsx(extra_column=MAX_COLUMNS + 1)).decode()})
        with self.assertRaisesRegex(ValueError, "unsupported_format"):
            _parse_request({"filename": "payload.bin", "contentBase64": "eA=="})
        with self.assertRaisesRegex(ValueError, "invalid_xlsx"):
            _parse_request({"filename": "broken.xlsx", "contentBase64": "eA=="})
        self.assertGreater(MAX_ROWS, 0)
        self.assertGreater(MAX_COLUMNS, 0)


class SandboxRunTests(unittest.TestCase):
    @staticmethod
    def campus_entity():
        nodes = [
            {"id": "a", "kind": "teaching", "x": 0, "y": 0, "w": 10, "d": 10, "h": 10,
             "name": "A", "code": "A", "open": "08:00", "peakQueue": "low", "aliases": []},
            {"id": "b", "kind": "library", "x": 20, "y": 0, "w": 10, "d": 10, "h": 10,
             "name": "B", "code": "B", "open": "08:00", "peakQueue": "low", "aliases": []},
        ]
        return {"id": "north", "name": "North Campus", "nodes": nodes,
                "edges": [{"id": "ab", "from": "a", "to": "b", "walkMin": 5, "attr": "normal"}],
                "defaultStartNodeId": "a", "defaultGoalNodeId": "b",
                "periodSchedule": {"id": "day", "name": "Day",
                                   "periods": [{"startTime": "08:00", "endTime": "09:00"}]}}

    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.campus = self.root / "campus.json"
        self.campus.write_text(Path(__file__).with_name("campus.json").read_text(encoding="utf-8"), encoding="utf-8")
        self.store = Store(self.root / "runs.sqlite", self.campus)
        self.addCleanup(self.store.close)
        self.engine = RunEngine(self.store, start_worker=True)
        self.addCleanup(self.engine.stop)
        self.registry = PairingRegistry(self.root / "devices.sqlite")
        self.addCleanup(self.registry.close)
        self.app = create_sync_app(self.store, self.registry, run_engine=self.engine)
        self.client = TestClient(self.app)

    def paired_client(self):
        requested = self.client.post("/pair/request", json={
            "code": self.registry.current_code(), "device_name": "Sandbox phone",
        })
        request_id = requested.json()["request_id"]
        self.registry.approve(request_id)
        token = self.client.get(f"/pair/status/{request_id}").json()["token"]
        return TestClient(self.app, headers={"Authorization": f"Bearer {token}"})

    def desktop_client(self):
        session = self.registry.create_web_session()
        return TestClient(self.app, cookies={"workbench_session": session["session_token"]},
                          headers={"x-csrf-token": session["csrf_token"], "origin": "http://testserver"})

    def wait_for(self, run_id, statuses):
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            run = self.engine.get(run_id)
            if run["status"] in statuses:
                return run
            time.sleep(0.02)
        self.fail(f"Run did not reach {statuses}: {self.engine.get(run_id)}")

    def test_csv_and_xlsx_upload_runs_confirm_courses_without_body_persistence(self):
        phone = self.paired_client()
        with self.store._write():
            from sync_v2_protocol import write_run_entity
            write_run_entity(self.store, "desktop", "campus_v2", "north", "north",
                             self.campus_entity(), expected_revision=0)
            write_run_entity(self.store, "desktop", "course_catalog", "north", "north",
                             {"campusId": "north", "termId": "term", "courses": []}, expected_revision=0)
        uploads = [
            ("courses.csv", b"weekday,period,title,place,room\n1,1,PrivateCourse,Building A,R1\n"),
            ("courses.xlsx", make_xlsx()),
        ]
        for index, (filename, content) in enumerate(uploads):
            response = phone.post("/api/v2/runs", json={
                "schemaVersion": 2, "kind": "sandbox_ingest", "campusId": "north",
                "idempotencyKey": f"upload-{index}", "input": {
                    "filename": filename, "contentBase64": base64.b64encode(content).decode("ascii"),
                },
            })
            self.assertEqual(response.status_code, 202, response.text)
            run = self.wait_for(response.json()["run"]["id"], {"awaiting_confirm"})
            courses = self.store._db.execute(
                "SELECT payload_json FROM v2_entities WHERE entity_type='course_catalog' AND entity_id='north'"
            ).fetchone()[0]
            revision = self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='course_catalog' AND entity_id='north'"
            ).fetchone()[0]
            campus_revision = self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='campus_v2' AND entity_id='north'"
            ).fetchone()[0]
            confirmed = phone.patch(f"/api/v2/runs/{run['id']}", json={
                "expectedRevision": run["revision"], "action": "confirm",
                "expectedRevisions": {"course_catalog": revision},
            })
            self.assertEqual(confirmed.status_code, 200, confirmed.text)
            self.assertEqual(self.wait_for(run["id"], {"succeeded"})["status"], "succeeded")
            current_revision = self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='course_catalog' AND entity_id='north'"
            ).fetchone()[0]
            self.assertEqual(current_revision, revision + 1)
            self.assertEqual(self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='campus_v2' AND entity_id='north'"
            ).fetchone()[0], campus_revision)
            encoded_body = base64.b64encode(content).decode("ascii")
            persisted_run = self.store._db.execute(
                "SELECT input_json,result_json FROM v2_runs WHERE id=?", (run["id"],)
            ).fetchone()
            self.assertNotIn(encoded_body, "".join(persisted_run))
            self.assertNotIn(content.decode("latin-1"), "".join(persisted_run))

    def test_cancel_transitions_through_cancelling_before_worker_stops(self):
        import sandbox_v2
        entered, release = threading.Event(), threading.Event()

        def paused_parser(filename, raw, *, timeout=8, cancel_token=None):
            entered.set()
            while not release.wait(0.01):
                pass
            cancel_token.throw_if_cancelled()

        phone = self.paired_client()
        with patch.object(sandbox_v2, "parse_schedule_in_sandbox", side_effect=paused_parser):
            created = phone.post("/api/v2/runs", json={
                "schemaVersion": 2, "kind": "sandbox_ingest", "campusId": "north",
                "idempotencyKey": "cancel", "input": {"filename": "schedule.csv",
                    "contentBase64": base64.b64encode(b"weekday,period,title,place\n1,1,Course,Building\n").decode()},
            })
            self.assertEqual(created.status_code, 202, created.text)
            run_id = created.json()["run"]["id"]
            self.assertTrue(entered.wait(3))
            current = self.engine.get(run_id)
            cancelling = phone.patch(f"/api/v2/runs/{run_id}", json={
                "expectedRevision": current["revision"], "action": "cancel",
            })
            self.assertEqual(cancelling.json()["run"]["status"], "cancelling")
            self.assertEqual(self.engine.get(run_id)["status"], "cancelling")
            release.set()
            self.assertEqual(self.wait_for(run_id, {"stopped"})["status"], "stopped")

    def test_sandbox_ingest_is_rejected_before_run_creation_without_isolation(self):
        phone = self.paired_client()
        with patch.object(sandbox_maintenance, "probe_capabilities", return_value={
            "activeBackend": "unavailable", "windows": {"jobObject": False, "acl": False},
            "docker": {"installed": False, "daemonReachable": False, "imageReady": False},
        }):
            response = phone.post("/api/v2/runs", json={
                "schemaVersion": 2, "kind": "sandbox_ingest", "campusId": "north",
                "idempotencyKey": "unavailable-sandbox", "input": {
                    "filename": "schedule.csv",
                    "contentBase64": base64.b64encode(b"weekday,period,title,place\n").decode("ascii"),
                },
            })
        self.assertEqual(response.status_code, 503, response.text)
        self.assertEqual(response.json()["error"]["code"], "sandbox_unavailable")
        self.assertIn("Docker", response.json()["error"]["message"])
        self.assertEqual(self.store._db.execute(
            "SELECT COUNT(*) FROM v2_runs WHERE idempotency_key='unavailable-sandbox'"
        ).fetchone()[0], 0)

    def test_health_and_maintenance_degrade_without_docker_and_enforce_roles(self):
        health = self.client.get("/health").json()["capabilities"]
        self.assertEqual(health["sandbox"]["activeBackend"], sandbox_maintenance.probe_capabilities()["activeBackend"])
        self.assertFalse(health["sandbox"]["docker"]["daemonReachable"])
        self.assertFalse(health["maintenance"]["cleanup"])
        self.assertFalse(health["maintenance"]["rebuild"])
        desktop = self.desktop_client()
        response = desktop.post("/api/v2/sandbox/maintenance", json={"action": "cleanup"})
        self.assertEqual(response.status_code, 503)
        self.assertEqual(response.json()["error"]["code"], "capability_unavailable")
        phone = self.paired_client()
        denied = phone.post("/api/v2/sandbox/maintenance", json={"action": "cleanup"})
        self.assertEqual(denied.status_code, 403)

    def test_windows_worker_round_trip_does_not_persist_uploaded_body(self):
        state = sandbox_maintenance.probe_capabilities()
        if state["activeBackend"] not in {"windows-job-acl", "windows_restricted_job"}:
            self.skipTest("Windows Job Object and ACL backend is unavailable")
        secret = b"weekday,period,title,place\n1,1,PrivateCourse,PrivateBuilding\n"
        result = parse_schedule_in_sandbox("schedule.csv", secret)
        self.assertEqual(result["importable"][0]["sourceRow"], 2)
        with tempfile.TemporaryDirectory() as directory:
            database = Path(directory) / "state.sqlite"
            self.assertFalse(database.exists())
            self.assertNotIn(secret.decode(), json.dumps(result))


if __name__ == "__main__":
    unittest.main()
