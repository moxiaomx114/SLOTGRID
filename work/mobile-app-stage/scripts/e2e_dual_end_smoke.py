"""M1 baseline smoke for the isolated PC and Android emulator sync path.

The driver deliberately talks only to an isolated 8776 server and to
emulator-5554. It uses the WebView CDP bridge so the exercised operations
still pass through the native application and the real WebView state.
"""

from __future__ import annotations

import argparse
import base64
import hashlib
import json
import os
import queue
import re
import shutil
import socket
import sqlite3
import ssl
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
APP_ROOT = ROOT / "work" / "mobile-app-stage"
PYTHON = ROOT / "work" / "api-test-venv" / "Scripts" / "python.exe"
ADB = Path(r"D:\AndroidDev\sdk\platform-tools\adb.exe")
PACKAGE = "com.jlu.campuserrands"
DEVICE = "emulator-5554"
PORT = 8776


class SmokeError(RuntimeError):
    pass


def run_adb(*args: str, check: bool = True, binary: bool = False):
    result = subprocess.run(
        [str(ADB), "-s", DEVICE, *args],
        check=False,
        capture_output=True,
    )
    if check and result.returncode:
        raise SmokeError(f"adb {' '.join(args)} failed: {result.stderr.decode(errors='replace')}")
    return result.stdout if binary else result.stdout.decode("utf-8", errors="replace").strip()


def free_local_port() -> int:
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def http_json(url: str, *, method: str = "GET", body=None, headers=None, cookie=None, timeout=8):
    request_headers = {"Accept": "application/json", **(headers or {})}
    if cookie:
        request_headers["Cookie"] = cookie
    payload = None
    if body is not None:
        payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        request_headers.setdefault("Content-Type", "application/json")
    request = urllib.request.Request(url, data=payload, headers=request_headers, method=method)
    try:
        with urllib.request.urlopen(request, context=ssl._create_unverified_context(), timeout=timeout) as response:
            raw = response.read()
            return response.status, json.loads(raw.decode("utf-8") or "{}"), response.headers
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            parsed = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            parsed = {"raw": raw.decode("utf-8", errors="replace")}
        return error.code, parsed, error.headers


class Cdp:
    def __init__(self, port: int):
        self.port = port
        self.sock = None
        self.command_id = 0

    def connect(self):
        status, pages, _ = http_json(f"http://127.0.0.1:{self.port}/json/list", timeout=3)
        if status != 200 or not pages:
            raise SmokeError(f"CDP page unavailable on {self.port}")
        websocket_url = pages[0]["webSocketDebuggerUrl"]
        host, path = websocket_url.removeprefix("ws://").split("/", 1)
        hostname, ws_port = host.split(":")
        self.sock = socket.create_connection((hostname, int(ws_port)), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        handshake = (
            f"GET /{path} HTTP/1.1\r\nHost: {host}\r\n"
            f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii")
        self.sock.sendall(handshake)
        response = self._read_http_headers()
        if b"101" not in response.split(b"\r\n", 1)[0]:
            raise SmokeError(f"CDP websocket handshake failed: {response[:120]!r}")

    def close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            finally:
                self.sock = None

    def _read_http_headers(self):
        data = bytearray()
        while b"\r\n\r\n" not in data:
            chunk = self.sock.recv(4096)
            if not chunk:
                break
            data.extend(chunk)
        return bytes(data)

    def _send_text(self, text: str):
        payload = text.encode("utf-8")
        mask = os.urandom(4)
        length = len(payload)
        if length < 126:
            header = bytes([0x81, 0x80 | length])
        elif length < 65536:
            header = bytes([0x81, 0x80 | 126]) + struct.pack("!H", length)
        else:
            header = bytes([0x81, 0x80 | 127]) + struct.pack("!Q", length)
        self.sock.sendall(header + mask + bytes(value ^ mask[index % 4] for index, value in enumerate(payload)))

    def _recv_frame(self):
        first, second = self.sock.recv(2)
        length = second & 0x7F
        if length == 126:
            length = struct.unpack("!H", self.sock.recv(2))[0]
        elif length == 127:
            length = struct.unpack("!Q", self.sock.recv(8))[0]
        masked = bool(second & 0x80)
        mask = self.sock.recv(4) if masked else b""
        data = bytearray()
        while len(data) < length:
            data.extend(self.sock.recv(length - len(data)))
        if masked:
            data = bytearray(value ^ mask[index % 4] for index, value in enumerate(data))
        opcode = first & 0x0F
        if opcode == 0x9:
            self.sock.sendall(b"\x8a\x00")
            return self._recv_frame()
        if opcode == 0x8:
            raise SmokeError("CDP websocket closed")
        return bytes(data).decode("utf-8")

    def evaluate(self, expression: str, *, await_promise=True):
        if self.sock is None:
            raise SmokeError("CDP is not connected")
        self.command_id += 1
        command_id = self.command_id
        self._send_text(json.dumps({
            "id": command_id,
            "method": "Runtime.evaluate",
            "params": {
                "expression": expression,
                "awaitPromise": await_promise,
                "returnByValue": True,
                "userGesture": True,
            },
        }))
        while True:
            message = json.loads(self._recv_frame())
            if message.get("id") != command_id:
                continue
            if "exceptionDetails" in message.get("result", {}):
                detail = message["result"]["exceptionDetails"]
                raise SmokeError(detail.get("text") or json.dumps(detail, ensure_ascii=False))
            result = message.get("result", {}).get("result", {})
            if result.get("subtype") == "error":
                raise SmokeError(result.get("description", "CDP evaluation error"))
            return result.get("value")


def wait_for_page(port: int, timeout: float = 20) -> Cdp:
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            cdp = Cdp(port)
            cdp.connect()
            if cdp.evaluate("typeof window.SLOTGRID_NATIVE === 'object'") is True:
                return cdp
            cdp.close()
        except Exception as error:
            last = error
        time.sleep(0.4)
    raise SmokeError(f"WebView CDP did not become ready: {last}")


def take_screenshot(path: Path):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(run_adb("exec-out", "screencap", "-p", binary=True))


def dismiss_cling():
    run_adb("shell", "uiautomator", "dump", "/sdcard/m1-window.xml", check=False)
    xml = run_adb("shell", "cat", "/sdcard/m1-window.xml", check=False)
    match = re.search(r'text="GOT IT"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"', xml)
    if match:
        x1, y1, x2, y2 = (int(item) for item in match.groups())
        run_adb("shell", "input", "tap", str((x1 + x2) // 2), str((y1 + y2) // 2))


def start_server(temp_dir: Path):
    output_queue = queue.Queue()
    process = subprocess.Popen(
        [str(PYTHON), "slotgrid_server.py", "--db", str(temp_dir / "slotgrid.sqlite3"),
         "--campus", str(APP_ROOT / "campus.json"), "--host", "127.0.0.1", "--port", str(PORT),
         "--print-bootstrap-ticket"],
        cwd=APP_ROOT,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        text=True,
        encoding="utf-8",
        env={**os.environ, "PYTHONUNBUFFERED": "1"},
    )

    def drain():
        assert process.stdout is not None
        for line in process.stdout:
            output_queue.put(line.strip())

    threading.Thread(target=drain, daemon=True).start()
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        status, _, _ = http_json(f"https://127.0.0.1:{PORT}/health", timeout=1)
        if status == 200:
            break
        if process.poll() is not None:
            raise SmokeError(f"isolated server exited with {process.returncode}")
        time.sleep(0.25)
    else:
        raise SmokeError("isolated server did not become ready")
    ticket = None
    while time.monotonic() < deadline + 5:
        try:
            line = output_queue.get(timeout=0.25)
        except queue.Empty:
            continue
        if line and not line.startswith("INFO:"):
            ticket = line
            break
    if not ticket:
        raise SmokeError("isolated server did not print bootstrap ticket")
    return process, ticket


def desktop_session(ticket: str):
    status, body, headers = http_json(
        f"https://127.0.0.1:{PORT}/web/session/bootstrap",
        method="POST", body={"ticket": ticket},
    )
    if status != 200:
        raise SmokeError(f"desktop bootstrap failed: {status} {body}")
    cookies = headers.get_all("Set-Cookie") or []
    cookie = next((item.split(";", 1)[0] for item in cookies if item.startswith("workbench_session=")), None)
    if not cookie:
        raise SmokeError("desktop bootstrap did not set session cookie")
    return cookie, body["csrf_token"]


def pairing_request_id(payload):
    requests = payload.get("requests") or []
    if not requests:
        return None
    item = requests[-1]
    return item.get("request_id") or item.get("requestId") or item.get("id")


def wait_db_entities(db_path: Path, entity_ids: set[str], timeout=40):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            connection = sqlite3.connect(db_path)
            rows = connection.execute(
                "SELECT entity_id, entity_type, payload_json FROM v2_entities WHERE entity_id IN ({}) AND deleted=0".format(
                    ",".join("?" for _ in entity_ids)
                ), tuple(entity_ids),
            ).fetchall()
            connection.close()
            if {row[0] for row in rows} == entity_ids:
                return [{"entityId": row[0], "entityType": row[1], "payload": json.loads(row[2])} for row in rows]
        except sqlite3.Error:
            pass
        time.sleep(0.3)
    return []


def now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def envelope(entity_type, entity_id, campus_id, payload):
    return {
        "schemaVersion": 2,
        "changeId": f"m1-{entity_type}-{entity_id}",
        "entityType": entity_type,
        "entityId": entity_id,
        "campusId": campus_id,
        "baseRevision": 0,
        "revision": 1,
        "deleted": False,
        "updatedAt": now_iso(),
        "payload": payload,
    }


def run_smoke(clear_app=True):
    evidence = ROOT / "outputs" / "evidence" / "m1-baseline"
    evidence.mkdir(parents=True, exist_ok=True)
    started = time.monotonic()
    report = {"suite": "M1 dual-end baseline smoke", "device": DEVICE, "port": PORT, "links": {}, "evidence": []}
    temp_dir = Path(tempfile.mkdtemp(prefix="slotgrid-m1-"))
    server = None
    cdp = None
    cdp_port = None
    reverse_added = False
    try:
        server, ticket = start_server(temp_dir)
        run_adb("reverse", f"tcp:{PORT}", f"tcp:{PORT}")
        reverse_added = True
        if clear_app:
            run_adb("shell", "pm", "clear", PACKAGE)
        run_adb("shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1")
        time.sleep(1)
        dismiss_cling()
        pid = run_adb("shell", "pidof", PACKAGE)
        if not pid:
            raise SmokeError("application process did not start")
        cdp_port = free_local_port()
        run_adb("forward", f"tcp:{cdp_port}", f"localabstract:webview_devtools_remote_{pid.split()[0]}")
        cdp = wait_for_page(cdp_port)
        take_screenshot(evidence / "m1-start.png")
        report["evidence"].append("m1-start.png")

        cookie, csrf = desktop_session(ticket)
        status, pairing, _ = http_json(f"https://127.0.0.1:{PORT}/api/v2/pairing", cookie=cookie)
        if status != 200:
            raise SmokeError(f"pairing payload failed: {status} {pairing}")
        payload_text = pairing.get("usbPayload") or pairing.get("lanPayload")
        if not payload_text:
            raise SmokeError("isolated server did not provide a loopback pairing payload")
        started_link = time.monotonic()
        cdp.evaluate("window.__m1PairPromise = window.SLOTGRID_NATIVE.call('pairLanPayload', {payloadText: %s, deviceName: 'M1模拟器'})" % json.dumps(payload_text, ensure_ascii=False), await_promise=False)
        request_id = None
        while time.monotonic() - started_link < 20:
            _, current, _ = http_json(f"https://127.0.0.1:{PORT}/api/v2/pairing", cookie=cookie)
            request_id = pairing_request_id(current)
            if request_id:
                break
            time.sleep(0.25)
        if not request_id:
            raise SmokeError("phone pairing request was not received")
        status, approved, _ = http_json(
            f"https://127.0.0.1:{PORT}/api/v2/pairing/{request_id}/approve",
            method="POST", body={}, cookie=cookie,
            headers={"X-CSRF-Token": csrf, "Origin": f"https://127.0.0.1:{PORT}"},
        )
        if status != 200:
            raise SmokeError(f"desktop approval failed: {status} {approved}")
        pair_result = cdp.evaluate("(async()=>{try{return {ok:true,value:await window.__m1PairPromise}}catch(e){return {ok:false,error:String(e?.message||e)}}})()")
        if not pair_result.get("ok"):
            raise SmokeError(f"phone pairing failed: {pair_result}")
        sync_result = cdp.evaluate("window.SLOTGRID_NATIVE.call('syncLanNow')")
        if sync_result.get("status") == "syncing":
            report.setdefault("observations", []).append(
                "syncLanNow returned status=syncing immediately after its awaited call, while server-side pairing and later state were successful"
            )
        _, paired_state, _ = http_json(f"https://127.0.0.1:{PORT}/api/v2/pairing", cookie=cookie)
        invalid_payload = json.loads(payload_text)
        invalid_payload["base_url"] = f"https://192.168.1.77:{PORT}"
        invalid = cdp.evaluate("(async()=>{try{await window.SLOTGRID_NATIVE.call('pairLanPayload',{payloadText:%s,deviceName:'invalid'});return {ok:true}}catch(e){return {ok:false,error:String(e?.message||e)}}})()" % json.dumps(json.dumps(invalid_payload, separators=(",", ":")), ensure_ascii=False))
        if invalid.get("ok") or "127.0.0.1" not in invalid.get("error", "") and "USB" not in invalid.get("error", ""):
            raise SmokeError(f"illegal LAN payload was not rejected: {invalid}")
        take_screenshot(evidence / "m1-link1-paired.png")
        report["evidence"].append("m1-link1-paired.png")
        report["links"]["usb_pairing_and_lan_rejection"] = {
            "status": "passed", "elapsed_ms": round((time.monotonic() - started_link) * 1000),
            "request_id": request_id, "sync": sync_result, "devices": paired_state.get("devices", []),
            "invalid_payload": invalid,
        }

        started_link = time.monotonic()
        chain2 = cdp.evaluate("""
        (async()=>{
          const app=window.SLOTGRID;
          const campusId=app.state?.campus?.id||'';
          const date=app.localTodayIso();
          const event={id:'m1-mobile-event',title:'M1 手机上行事件',category:'errand',durationMin:30,priority:'MID',campusId,nodeId:null,placeName:'',deadlineText:null,deadlineIso:null,fixedStartMin:null,fixedEndMin:null,credential:{kind:'plain',code:null,note:''},completed:false,aiEstimated:false};
          const saved=await app.nativeCall('upsertEvent',{event});
          const block={id:'m1-mobile-block',eventId:event.id,date,gapId:'m1-mobile-gap',startMin:1085,endMin:1115,partIndex:1,partTotal:1,campusId,status:'placed',source:'manual'};
          const blocks=await app.nativeCall('syncDateBlocks',{date,expectedCampusId:campusId,version:1,sessionId:'m1-mobile-session',blocks:[block]});
          const sync=await app.nativeCall('syncLanNow');
          return {campusId,date,event:saved.event,blocks:blocks.blocks,sync};
        })()
        """)
        entity_rows = wait_db_entities(temp_dir / "slotgrid.sqlite3", {"m1-mobile-event", "m1-mobile-block"})
        if len(entity_rows) != 2:
            raise SmokeError(f"mobile upload did not reach isolated DB: {entity_rows}")
        take_screenshot(evidence / "m1-link2-mobile-upload.png")
        report["evidence"].append("m1-link2-mobile-upload.png")
        report["links"]["mobile_to_pc_upload"] = {
            "status": "passed", "elapsed_ms": round((time.monotonic() - started_link) * 1000),
            "native_result": chain2, "db_entities": entity_rows,
        }
        if chain2.get("sync", {}).get("status") == "syncing":
            report.setdefault("observations", []).append(
                "syncLanNow upload response retained status=syncing even though both V2 entities were present in the isolated PC database"
            )

        campus_id = chain2["campusId"]
        date = chain2["date"]
        pc_event_id = "m1-pc-event"
        pc_block_id = "m1-pc-block"
        pc_event = {"id": pc_event_id, "title": "M1 PC 下行事件", "category": "errand", "durationMin": 25,
                    "priority": "MID", "campusId": campus_id, "nodeId": None, "placeName": "",
                    "deadlineText": None, "deadlineIso": None, "fixedStartMin": None, "fixedEndMin": None,
                    "credential": {"kind": "plain", "code": None, "note": ""}, "completed": False,
                    "aiEstimated": False, "createdAt": now_iso(), "updatedAt": now_iso()}
        pc_block = {"id": pc_block_id, "eventId": pc_event_id, "date": date, "gapId": "m1-pc-gap",
                    "startMin": 1120, "endMin": 1145, "partIndex": 1, "partTotal": 1,
                    "campusId": campus_id, "status": "placed", "source": "manual", "title": pc_event["title"],
                    "kind": "errand", "updatedAt": now_iso()}
        started_link = time.monotonic()
        status, pc_push, _ = http_json(
            f"https://127.0.0.1:{PORT}/api/v2/sync", method="POST",
            body={"schemaVersion": 2, "changes": [
                envelope("unified_event", pc_event_id, campus_id, pc_event),
                envelope("scheduled_block", pc_block_id, campus_id, pc_block),
            ], "ackCursor": 0, "deviceAppliedRevision": [], "proposalReceipts": []},
            cookie=cookie, headers={"X-CSRF-Token": csrf, "Origin": f"https://127.0.0.1:{PORT}"},
        )
        if status != 200:
            raise SmokeError(f"PC downlink seed failed: {status} {pc_push}")
        cdp.evaluate("window.SLOTGRID_NATIVE.call('syncLanNow')")
        state = cdp.evaluate("JSON.stringify({page:window.SLOTGRID.state.page,events:window.SLOTGRID.state.events.filter(e=>e.id==='m1-pc-event'),placed:window.SLOTGRID.state.placed.filter(b=>b.id==='m1-pc-block'||b.eventId==='m1-pc-event')})")
        state = json.loads(state)
        cdp.evaluate("window.SLOTGRID.actions.tab('slots')")
        time.sleep(0.4)
        dom = cdp.evaluate("JSON.stringify({page:window.SLOTGRID.state.page,visible:document.body.innerText.includes('M1 PC 下行事件'),body:document.body.innerText.slice(0,1200)})")
        dom = json.loads(dom)
        if not state["events"] or not state["placed"] or not dom["visible"]:
            raise SmokeError(f"PC downlink not visible in WebView: {state} {dom}")
        take_screenshot(evidence / "m1-link3-pc-download.png")
        report["evidence"].append("m1-link3-pc-download.png")
        report["links"]["pc_to_mobile_download"] = {
            "status": "passed", "elapsed_ms": round((time.monotonic() - started_link) * 1000),
            "server_push": pc_push, "webview_state": state, "dom": dom,
        }
        report["status"] = "passed"
    except Exception as error:
        report["status"] = "failed"
        report["error"] = str(error)
        raise
    finally:
        report["elapsed_ms"] = round((time.monotonic() - started) * 1000)
        report["temp_data_dir"] = str(temp_dir)
        (evidence / "m1_smoke_report.json").write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        if cdp is not None:
            cdp.close()
        if cdp_port is not None:
            run_adb("forward", "--remove", f"tcp:{cdp_port}", check=False)
        if reverse_added:
            run_adb("reverse", "--remove", f"tcp:{PORT}", check=False)
        if server is not None and server.poll() is None:
            server.terminate()
            try:
                server.wait(timeout=8)
            except subprocess.TimeoutExpired:
                server.kill()
        for _ in range(20):
            try:
                shutil.rmtree(temp_dir)
                break
            except FileNotFoundError:
                break
            except OSError:
                time.sleep(0.25)
        else:
            shutil.rmtree(temp_dir, ignore_errors=True)


def main():
    parser = argparse.ArgumentParser(description="SLOTGRID M1 isolated dual-end baseline smoke")
    parser.add_argument("--no-clear", action="store_true", help="keep emulator application data")
    args = parser.parse_args()
    try:
        run_smoke(clear_app=not args.no_clear)
    except Exception as error:
        print(json.dumps({"status": "failed", "error": str(error)}, ensure_ascii=False))
        raise SystemExit(1)
    print("M1 baseline smoke passed")


if __name__ == "__main__":
    main()
