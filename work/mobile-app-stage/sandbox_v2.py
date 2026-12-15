"""Restricted schedule-file parser used by the V2 sandbox-ingest run."""

import base64
import csv
import json
import os
import re
import subprocess
import sys
import tempfile
from io import BytesIO, StringIO
from pathlib import Path
from xml.etree import ElementTree
from zipfile import BadZipFile, ZipFile

MAX_UPLOAD_BYTES = 4 * 1024 * 1024
MAX_ARCHIVE_BYTES = 8 * 1024 * 1024
MAX_ROWS = 2000
MAX_COLUMNS = 128
MAX_CELL_TEXT = 2048


def _digest_matches(pinned_digest, candidates):
    """Validate an explicit image digest against inspected Docker metadata."""
    if not isinstance(pinned_digest, str) or not re.fullmatch(
        r"sha256:[0-9a-f]{64}", pinned_digest
    ):
        return False
    if not isinstance(candidates, (list, tuple, set)):
        return False
    return any(
        isinstance(candidate, str)
        and (candidate == pinned_digest or candidate.endswith("@" + pinned_digest))
        for candidate in candidates
    )


def probe_sandbox_capabilities(*, run_live_probe=False, pinned_digest=None):
    """Expose the shared sandbox capability report for V2 callers."""
    from sandbox import probe_sandbox_capabilities as probe
    return probe(run_live_probe=run_live_probe, pinned_digest=pinned_digest)


def _decode_xlsx(raw):
    from schedule_intelligence import _normalize_rows

    try:
        archive = ZipFile(BytesIO(raw))
    except (BadZipFile, OSError):
        raise ValueError("invalid_xlsx") from None
    with archive:
        entries = archive.infolist()
        if sum(item.file_size for item in entries) > MAX_ARCHIVE_BYTES:
            raise ValueError("xlsx_uncompressed_limit")
        names = {item.filename for item in entries}
        if "xl/worksheets/sheet1.xml" not in names:
            raise ValueError("xlsx_sheet_missing")
        shared = []
        if "xl/sharedStrings.xml" in names:
            tree = ElementTree.fromstring(archive.read("xl/sharedStrings.xml"))
            for item in tree.findall("{*}si"):
                text = "".join(node.text or "" for node in item.iter()
                                if node.tag.endswith("}t"))
                if len(text) > MAX_CELL_TEXT:
                    raise ValueError("xlsx_cell_text_limit")
                shared.append(text)
        sheet = ElementTree.fromstring(archive.read("xl/worksheets/sheet1.xml"))
        rows = []
        source_numbers = []
        for row in sheet.findall(".//{*}sheetData/{*}row"):
            row_number = int(row.attrib.get("r", len(rows) + 1))
            cells = {}
            for cell in row.findall("{*}c"):
                reference = cell.attrib.get("r", "")
                match = re.match(r"([A-Z]+)", reference)
                if not match:
                    continue
                column = 0
                for letter in match.group(1):
                    column = column * 26 + ord(letter) - 64
                if column > MAX_COLUMNS:
                    raise ValueError("xlsx_column_limit")
                value_node = cell.find("{*}v")
                value = "" if value_node is None or value_node.text is None else value_node.text
                if cell.attrib.get("t") == "s" and value:
                    value = shared[int(value)]
                elif cell.attrib.get("t") == "inlineStr":
                    value = "".join(node.text or "" for node in cell.iter()
                                    if node.tag.endswith("}t"))
                if len(value) > MAX_CELL_TEXT:
                    raise ValueError("xlsx_cell_text_limit")
                cells[column - 1] = value
            if cells:
                if len(rows) >= MAX_ROWS + 1:
                    raise ValueError("xlsx_row_limit")
                rows.append(cells)
                source_numbers.append(row_number)
        if not rows:
            raise ValueError("xlsx_empty")
        width = max(max(row) for row in rows) + 1
        headers = [rows[0].get(index, "") for index in range(width)]
        csv_rows = []
        for row in rows[1:]:
            csv_rows.append([row.get(index, "") for index in range(width)])
        stream = StringIO()
        writer = csv.writer(stream)
        writer.writerow(headers)
        writer.writerows(csv_rows)
        normalized = _normalize_upload_text(stream.getvalue(), "csv")
        source_lines = source_numbers[1:]
        return _decorate_sources(normalized, source_lines)


def _normalize_upload_text(content, fmt):
    from schedule_intelligence import (
        _conflicts, _csv_rows, _normalize_rows, _parse_ics, _text_rows,
    )

    if fmt == "csv":
        raw_rows = _csv_rows(content, "jlu_standard")
        source_rows = list(range(2, 2 + len(raw_rows)))
    elif fmt == "txt":
        physical = content.splitlines()
        raw_rows = []
        source_rows = []
        for number, line in enumerate(physical, 1):
            parsed = _text_rows(line, "jlu_standard")
            if parsed:
                raw_rows.extend(parsed)
                source_rows.extend([number] * len(parsed))
    elif fmt == "ics":
        raw_rows = _parse_ics(content)
        source_rows = []
        for number, line in enumerate(content.splitlines(), 1):
            if line.strip().upper() == "BEGIN:VEVENT":
                source_rows.append(number)
        if len(source_rows) != len(raw_rows):
            source_rows = list(range(1, len(raw_rows) + 1))
    else:
        raise ValueError("unsupported_format")

    catalog = {"nodes": [], "edges": []}
    courses, course_source_rows, unmapped_count = [], [], 0
    importable, needs_correction = [], []
    for index, raw in enumerate(raw_rows):
        source_row = source_rows[index] if index < len(source_rows) else index + 1
        try:
            normalized, unmapped = _normalize_rows(
                [raw], catalog, "jlu_standard", "2000-01-01", "2099-12-31", None,
            )
            unmapped_count += len(unmapped)
            course = normalized[0] if normalized else None
        except (ValueError, KeyError, TypeError, IndexError):
            course = None
        if course is None:
            needs_correction.append({
                "sourceRow": source_row, "errorCode": "course_normalization_failed",
                "preview": _preview(raw),
            })
        elif not course.get("title") or not course.get("place"):
            needs_correction.append({
                "sourceRow": source_row, "errorCode": "missing_title_or_place",
                "preview": _preview(raw),
            })
        else:
            course.pop("source", None)
            courses.append(course)
            course_source_rows.append(source_row)
            importable.append({"sourceRow": source_row, "course": course,
                               "preview": _preview(raw)})
    conflicts = _conflicts(courses, set())
    conflict_items = []
    for conflict in conflicts:
        indices = conflict.get("course_indexes", [])
        row_ids = [course_source_rows[index] for index in indices if index < len(course_source_rows)]
        conflict_items.append({
            "sourceRows": row_ids, "errorCode": "overlapping_course",
            "preview": "存在时间重叠，请核对课程时段",
        })
    return {"importable": importable, "needsCorrection": needs_correction,
            "conflicts": conflict_items, "unmappedCount": unmapped_count}


def _preview(raw):
    title = raw.get("title", "") if isinstance(raw, dict) else ""
    place = raw.get("place", "") if isinstance(raw, dict) else ""
    safe_title = re.sub(r"[^\w\u3400-\u9fff .-]", "", str(title))[:48]
    safe_place = re.sub(r"[^\w\u3400-\u9fff .-]", "", str(place))[:32]
    return {"title": safe_title, "place": safe_place}


def _decorate_sources(parsed, source_rows):
    for key in ("importable", "needsCorrection"):
        for item in parsed[key]:
            index = item["sourceRow"] - 2
            if 0 <= index < len(source_rows):
                item["sourceRow"] = source_rows[index]
    return parsed


def _parse_request(request):
    filename = request.get("filename")
    encoded = request.get("contentBase64")
    if not isinstance(filename, str) or len(filename) > 255:
        raise ValueError("invalid_filename")
    if not isinstance(encoded, str) or len(encoded) > (MAX_UPLOAD_BYTES * 4 // 3 + 8):
        raise ValueError("upload_limit")
    raw = base64.b64decode(encoded, validate=True)
    if len(raw) > MAX_UPLOAD_BYTES:
        raise ValueError("upload_limit")
    suffix = Path(filename).suffix.lower()
    if suffix == ".xlsx":
        return _decode_xlsx(raw)
    try:
        content = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        raise ValueError("invalid_utf8") from None
    if len(content) > MAX_UPLOAD_BYTES:
        raise ValueError("upload_limit")
    fmt = {".csv": "csv", ".txt": "txt", ".ics": "ics"}.get(suffix)
    if fmt is None:
        raise ValueError("unsupported_format")
    return _normalize_upload_text(content, fmt)


def parse_schedule_in_sandbox(filename, raw_bytes, *, timeout=8, cancel_token=None):
    if len(raw_bytes) > MAX_UPLOAD_BYTES:
        raise ValueError("upload_limit")
    request = {"filename": filename,
               "contentBase64": base64.b64encode(raw_bytes).decode("ascii")}
    encoded_request = json.dumps(request, ensure_ascii=False).encode("utf-8")
    try:
        from sandbox_maintenance import probe_capabilities as maintenance_probe
        maintenance_state = maintenance_probe()
        if maintenance_state.get("activeBackend") in ("unavailable", None):
            backend = "unavailable"
        else:
            from sandbox import probe_sandbox_capabilities
            backend = probe_sandbox_capabilities()["activeBackend"]
    except Exception:
        backend = "unavailable"
    if backend == "docker":
        return _parse_with_docker(encoded_request, timeout, cancel_token)
    if backend not in ("windows-job-acl", "windows_restricted_job"):
        raise ValueError("sandbox_unavailable")
    with tempfile.TemporaryDirectory(prefix="slotgrid-schedule-") as directory:
        if backend == "windows_restricted_job":
            from sandbox import _apply_windows_dir_acl, _run_windows_worker
            _apply_windows_dir_acl(directory)
            command = [sys.executable, "-I", "-S", "-B",
                       str(Path(__file__).resolve()), "--worker"]
            try:
                returncode, output = _run_windows_worker(
                    command, encoded_request, directory, timeout, cancel_token,
                )
            except ValueError:
                raise
            except subprocess.TimeoutExpired:
                raise ValueError("parser_timeout") from None
            except Exception as error:
                if cancel_token is not None and getattr(cancel_token, "cancelled", False):
                    cancel_token.throw_if_cancelled()
                raise ValueError("sandbox_unavailable") from error
            if returncode != 0 or len(output) > 512 * 1024:
                raise ValueError("parser_failed")
            try:
                response = json.loads(output.decode("utf-8"))
            except (ValueError, UnicodeError):
                raise ValueError("parser_failed") from None
            if not response.get("ok"):
                raise ValueError(response.get("error", "parser_failed"))
            return response["result"]

        job = None
        creationflags = getattr(subprocess, "CREATE_NO_WINDOW", 0)
        if os.name == "nt":
            from sandbox import _apply_windows_dir_acl, _create_windows_job, _close_windows_job
            _apply_windows_dir_acl(directory)
        command = [sys.executable, str(Path(__file__).resolve()), "--worker"]
        with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, cwd=directory, close_fds=True,
                              creationflags=creationflags) as process:
            try:
                if os.name == "nt":
                    job = _create_windows_job(process)
                deadline = __import__("time").monotonic() + timeout
                first = True
                while True:
                    if cancel_token is not None:
                        cancel_token.throw_if_cancelled()
                    remaining = deadline - __import__("time").monotonic()
                    if remaining <= 0:
                        raise subprocess.TimeoutExpired(command, timeout)
                    try:
                        output, diagnostic = process.communicate(
                            encoded_request if first else None, timeout=min(0.05, remaining),
                        )
                        break
                    except subprocess.TimeoutExpired:
                        first = False
            except subprocess.TimeoutExpired:
                process.kill()
                process.communicate()
                raise ValueError("parser_timeout") from None
            except Exception:
                process.kill()
                process.communicate()
                raise
            except OSError:
                process.kill()
                process.communicate()
                raise ValueError("sandbox_unavailable") from None
            finally:
                if os.name == "nt":
                    _close_windows_job(job)
            if process.returncode != 0 or len(output) > 512 * 1024:
                del diagnostic
                raise ValueError("parser_failed")
    try:
        response = json.loads(output.decode("utf-8"))
    except (ValueError, UnicodeError):
        raise ValueError("parser_failed") from None
    if not response.get("ok"):
        raise ValueError(response.get("error", "parser_failed"))
    return response["result"]


def _parse_with_docker(encoded_request, timeout, cancel_token):
    import time
    import uuid
    from sandbox_maintenance import IMAGE
    docker = __import__("shutil").which("docker")
    if not docker:
        raise ValueError("sandbox_unavailable")
    name = "slotgrid-sandbox-" + uuid.uuid4().hex[:20]
    pinned_digest = os.environ.get("SLOTGRID_SANDBOX_PINNED_DIGEST")
    if pinned_digest is not None and not re.fullmatch(r"sha256:[0-9a-f]{64}", pinned_digest):
        raise ValueError("sandbox_image_digest_invalid")
    if pinned_digest is not None:
        from sandbox import _probe_docker
        docker_state = _probe_docker(pinned_digest)
        if not docker_state["available"]:
            raise ValueError("sandbox_image_digest_mismatch")
    image = f"{IMAGE}@{pinned_digest}" if pinned_digest else IMAGE
    command = [docker, "run", "--rm", "--name", name, "-i", "--network", "none",
               "--read-only", "--memory", "256m", "--cpus", "0.5", "--pids-limit", "64",
               "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
               "--label", "com.slotgrid.sandbox=worker", "--user", "65532:65532", image]
    with subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, close_fds=True) as process:
        try:
            deadline = time.monotonic() + timeout
            first = True
            while True:
                if cancel_token is not None and cancel_token.cancelled:
                    subprocess.run([docker, "kill", name], capture_output=True, timeout=3, check=False)
                    process.kill()
                    process.communicate()
                    raise ValueError("parser_cancelled")
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    subprocess.run([docker, "kill", name], capture_output=True, timeout=3, check=False)
                    process.kill()
                    process.communicate()
                    raise ValueError("parser_timeout")
                try:
                    output, diagnostic = process.communicate(
                        encoded_request if first else None, timeout=min(0.05, remaining),
                    )
                    break
                except subprocess.TimeoutExpired:
                    first = False
        except OSError:
            process.kill()
            process.communicate()
            raise ValueError("sandbox_unavailable") from None
    if process.returncode != 0 or len(output) > 512 * 1024:
        del diagnostic
        raise ValueError("parser_failed")
    try:
        response = json.loads(output.decode("utf-8"))
    except (ValueError, UnicodeError):
        raise ValueError("parser_failed") from None
    if not response.get("ok"):
        raise ValueError(response.get("error", "parser_failed"))
    return response["result"]


def _worker():
    output_file = None
    try:
        sys.path.insert(0, str(Path(__file__).resolve().parent))
        import schedule_intelligence
        import sandbox
        # Preload lazy stdlib codecs/modules needed by CSV/ICS/XLSX parsing
        # before the worker audit hook denies further file opens.
        import csv  # noqa: F401
        import encodings.ascii  # noqa: F401
        import encodings.cp437  # noqa: F401
        import encodings.latin_1  # noqa: F401
        import encodings.utf_8_sig  # noqa: F401
        import xml.etree.ElementTree  # noqa: F401
        import zipfile  # noqa: F401
        import zlib  # noqa: F401
        input_path = None
        output_path = None
        if "--worker-input" in sys.argv:
            input_path = Path(sys.argv[sys.argv.index("--worker-input") + 1])
        if "--worker-output" in sys.argv:
            output_path = Path(sys.argv[sys.argv.index("--worker-output") + 1])
        request_bytes = input_path.read_bytes() if input_path else sys.stdin.buffer.read(MAX_UPLOAD_BYTES * 2)
        output_file = output_path.open("wb") if output_path else None
        sys.addaudithook(sandbox._restrict)
        request = json.loads(request_bytes.decode("utf-8"))
        result = _parse_request(request)
        response = json.dumps({"ok": True, "result": result},
                              ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if output_file:
            output_file.write(response)
            output_file.close()
        else:
            sys.stdout.buffer.write(response)
    except Exception as error:
        code = str(error)[:80] if isinstance(error, ValueError) else "parser_failed"
        response = json.dumps({"ok": False, "error": code},
                              ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        if output_file is not None and not output_file.closed:
            output_file.write(response)
            output_file.close()
        elif "--worker-output" in sys.argv:
            Path(sys.argv[sys.argv.index("--worker-output") + 1]).write_bytes(response)
        else:
            sys.stdout.buffer.write(response)


if __name__ == "__main__" and "--worker" in sys.argv[1:]:
    _worker()

