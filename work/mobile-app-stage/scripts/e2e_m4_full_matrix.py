"""M4 full-matrix Android/WebView and isolated-PC E2E driver.

The script exercises the real WebView bridge on one emulator and an isolated
HTTPS server backed by a temporary SQLite database.  It intentionally keeps
all evidence and cleanup local to the requested output directory.
"""

from __future__ import annotations

import argparse
import base64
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


class M4Error(RuntimeError):
    pass


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def sanitize(value):
    """Remove credentials and opaque pairing material before report output."""
    secret_words = ("token", "cookie", "csrf", "ticket", "secret", "key")
    if isinstance(value, dict):
        clean = {}
        for key, item in value.items():
            if any(word in str(key).lower() for word in secret_words):
                clean[key] = "[redacted]"
            else:
                clean[key] = sanitize(item)
        return clean
    if isinstance(value, list):
        return [sanitize(item) for item in value]
    if isinstance(value, str) and ("Bearer " in value or len(value) > 180 and " " not in value):
        return "[redacted]"
    return value


class Cdp:
    def __init__(self, port: int):
        self.port = port
        self.sock = None
        self.command_id = 0

    def connect(self):
        status, pages, _ = http_json(f"http://127.0.0.1:{self.port}/json/list", timeout=3)
        if status != 200 or not pages:
            raise M4Error(f"CDP page unavailable on {self.port}")
        page = next((item for item in pages if item.get("type") == "page"), pages[0])
        websocket_url = page["webSocketDebuggerUrl"]
        host, path = websocket_url.removeprefix("ws://").split("/", 1)
        hostname, ws_port = host.split(":")
        self.sock = socket.create_connection((hostname, int(ws_port)), timeout=10)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        self.sock.sendall((
            f"GET /{path} HTTP/1.1\r\nHost: {host}\r\n"
            f"Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: {key}\r\n"
            "Sec-WebSocket-Version: 13\r\n\r\n"
        ).encode("ascii"))
        response = self._read_headers()
        if b"101" not in response.split(b"\r\n", 1)[0]:
            raise M4Error(f"CDP websocket handshake failed: {response[:120]!r}")

    def close(self):
        if self.sock is not None:
            try:
                self.sock.close()
            finally:
                self.sock = None

    def _read_headers(self):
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
        self.sock.sendall(header + mask + bytes(byte ^ mask[index % 4] for index, byte in enumerate(payload)))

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
            data = bytearray(byte ^ mask[index % 4] for index, byte in enumerate(data))
        opcode = first & 0x0F
        if opcode == 0x9:
            self.sock.sendall(b"\x8a\x00")
            return self._recv_frame()
        if opcode == 0x8:
            raise M4Error("CDP websocket closed")
        return bytes(data).decode("utf-8")

    def evaluate(self, expression: str, *, await_promise=True):
        if self.sock is None:
            raise M4Error("CDP is not connected")
        self.command_id += 1
        command_id = self.command_id
        self._send_text(json.dumps({
            "id": command_id, "method": "Runtime.evaluate",
            "params": {"expression": expression, "awaitPromise": await_promise,
                        "returnByValue": True, "userGesture": True},
        }))
        while True:
            message = json.loads(self._recv_frame())
            if message.get("id") != command_id:
                continue
            result = message.get("result", {})
            if "exceptionDetails" in result:
                raise M4Error(result["exceptionDetails"].get("text", "CDP exception"))
            value = result.get("result", {})
            if value.get("subtype") == "error":
                raise M4Error(value.get("description", "CDP evaluation error"))
            return value.get("value")


_OPENER = urllib.request.build_opener(
    urllib.request.ProxyHandler({}),
    urllib.request.HTTPSHandler(context=ssl._create_unverified_context()),
)


def http_json(url: str, *, method="GET", body=None, headers=None, cookie=None, timeout=8):
    request_headers = {"Accept": "application/json", **(headers or {})}
    if cookie:
        request_headers["Cookie"] = cookie
    payload = None
    if body is not None:
        payload = json.dumps(body, ensure_ascii=False).encode("utf-8")
        request_headers.setdefault("Content-Type", "application/json")
    request = urllib.request.Request(url, data=payload, headers=request_headers, method=method)
    try:
        with _OPENER.open(request, timeout=timeout) as response:
            raw = response.read()
            return response.status, json.loads(raw.decode("utf-8") or "{}"), response.headers
    except urllib.error.HTTPError as error:
        raw = error.read()
        try:
            parsed = json.loads(raw.decode("utf-8") or "{}")
        except json.JSONDecodeError:
            parsed = {"raw": raw.decode("utf-8", errors="replace")}
        return error.code, parsed, error.headers


class Runtime:
    def __init__(self, args):
        self.args = args
        self.out = (ROOT / args.out).resolve() if not Path(args.out).is_absolute() else Path(args.out)
        self.out.mkdir(parents=True, exist_ok=True)
        self.temp_dir = Path(tempfile.mkdtemp(prefix="slotgrid-m4-"))
        self.server = None
        self.ticket = None
        self.cookie = None
        self.csrf = None
        self.cdp = None
        self.cdp_port = None
        self.reverse_added = False
        self.report = {
            "suite": "M4 full matrix dual-end E2E",
            "startedAt": now_iso(), "device": args.device, "port": args.port,
            "cases": [], "evidence": [], "cleanup": {}, "status": "running",
        }

    def adb(self, *args, check=True, binary=False):
        result = subprocess.run([str(ADB), "-s", self.args.device, *args], capture_output=True, check=False)
        if check and result.returncode:
            raise M4Error(f"adb {' '.join(args)} failed: {result.stderr.decode(errors='replace')}")
        return result.stdout if binary else result.stdout.decode("utf-8", errors="replace").strip()

    def eval(self, expression, await_promise=True):
        if not self.cdp:
            raise M4Error("WebView CDP is not ready")
        return self.cdp.evaluate(expression, await_promise=await_promise)

    def screenshot(self, name):
        path = self.out / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(self.adb("exec-out", "screencap", "-p", binary=True))
        relative = path.relative_to(self.out).as_posix()
        self.report["evidence"].append(relative)
        return relative

    def case(self, case_id, title, action):
        item = {"id": case_id, "title": title, "status": "running", "startedAt": now_iso(), "evidence": []}
        started = time.monotonic()
        try:
            result = action() or {}
            item.update(sanitize(result))
            item["status"] = "passed"
        except Exception as error:
            item["status"] = "failed"
            item["error"] = str(error)
        item["elapsedMs"] = round((time.monotonic() - started) * 1000)
        item["finishedAt"] = now_iso()
        self.report["cases"].append(item)
        return item["status"] == "passed"

    def wait_js(self, expression, timeout=8, interval=0.2):
        deadline = time.monotonic() + timeout
        last = None
        while time.monotonic() < deadline:
            try:
                value = self.eval(expression)
                if value:
                    return value
                last = value
            except Exception as error:
                last = str(error)
            time.sleep(interval)
        raise M4Error(f"JS condition timeout ({timeout}s): {expression}; last={last}")

    def db_rows(self, entity_ids):
        path = self.temp_dir / "slotgrid.sqlite3"
        if not path.exists():
            return []
        connection = sqlite3.connect(path)
        try:
            placeholders = ",".join("?" for _ in entity_ids)
            rows = connection.execute(
                f"SELECT entity_id,entity_type,revision,payload_json FROM v2_entities "
                f"WHERE entity_id IN ({placeholders}) AND deleted=0", tuple(entity_ids),
            ).fetchall()
            return [{"entityId": row[0], "entityType": row[1], "revision": row[2],
                     "payload": json.loads(row[3])} for row in rows]
        finally:
            connection.close()


def free_local_port():
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        return int(probe.getsockname()[1])


def start_server(runtime: Runtime):
    output_queue = queue.Queue()
    process = subprocess.Popen(
        [str(PYTHON), "slotgrid_server.py", "--db", str(runtime.temp_dir / "slotgrid.sqlite3"),
         "--campus", str(APP_ROOT / "campus.json"), "--host", "127.0.0.1", "--port", str(runtime.args.port),
         "--print-bootstrap-ticket"], cwd=APP_ROOT, stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL, text=True, encoding="utf-8",
        env={**os.environ, "PYTHONUNBUFFERED": "1"},
    )

    def drain():
        assert process.stdout is not None
        for line in process.stdout:
            output_queue.put(line.strip())

    threading.Thread(target=drain, daemon=True).start()
    deadline = time.monotonic() + 20
    while time.monotonic() < deadline:
        try:
            status, _, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/health", timeout=1)
        except Exception:
            status = 0
        if status == 200:
            break
        if process.poll() is not None:
            raise M4Error(f"isolated server exited with {process.returncode}")
        time.sleep(0.25)
    else:
        raise M4Error("isolated server did not become ready")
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
        raise M4Error("isolated server did not print bootstrap ticket")
    return process, ticket


def desktop_session(runtime: Runtime):
    status, body, headers = http_json(
        f"https://127.0.0.1:{runtime.args.port}/web/session/bootstrap",
        method="POST", body={"ticket": runtime.ticket},
    )
    if status != 200:
        raise M4Error(f"desktop bootstrap failed: {status} {body}")
    cookies = headers.get_all("Set-Cookie") or []
    cookie = next((item.split(";", 1)[0] for item in cookies if item.startswith("workbench_session=")), None)
    if not cookie:
        raise M4Error("desktop bootstrap did not set session cookie")
    runtime.cookie, runtime.csrf = cookie, body["csrf_token"]


def pairing_request_id(payload):
    requests = payload.get("requests") or []
    return (requests[-1].get("request_id") or requests[-1].get("requestId") or requests[-1].get("id")) if requests else None


def envelope(entity_type, entity_id, campus_id, payload, *, base_revision=0, revision=1, change_id=None):
    return {
        "schemaVersion": 2, "changeId": change_id or f"m4-{entity_type}-{entity_id}",
        "entityType": entity_type, "entityId": entity_id, "campusId": campus_id,
        "baseRevision": base_revision, "revision": revision, "deleted": False,
        "updatedAt": now_iso(), "payload": payload,
    }


def launch_and_connect(runtime: Runtime):
    if runtime.args.device.startswith("emulator-"):
        runtime.adb("shell", "pm", "clear", PACKAGE, check=False)
    runtime.adb("reverse", f"tcp:{runtime.args.port}", f"tcp:{runtime.args.port}")
    runtime.reverse_added = True
    runtime.adb("shell", "monkey", "-p", PACKAGE, "-c", "android.intent.category.LAUNCHER", "1")
    deadline = time.monotonic() + 15
    pid = ""
    while time.monotonic() < deadline:
        pid = runtime.adb("shell", "pidof", PACKAGE, check=False)
        if pid:
            break
        time.sleep(0.25)
    if not pid:
        raise M4Error("application process did not start")
    runtime.cdp_port = free_local_port()
    runtime.adb("forward", f"tcp:{runtime.cdp_port}", f"localabstract:webview_devtools_remote_{pid.split()[0]}")
    deadline = time.monotonic() + 20
    last = None
    while time.monotonic() < deadline:
        try:
            cdp = Cdp(runtime.cdp_port)
            cdp.connect()
            if cdp.evaluate("typeof window.SLOTGRID_NATIVE === 'object'") is True:
                runtime.cdp = cdp
                cdp.evaluate("window.__m4Errors=[];window.addEventListener('error',e=>window.__m4Errors.push(String(e.message||e.error||e)));window.addEventListener('unhandledrejection',e=>window.__m4Errors.push(String(e.reason||e)))")
                return
            cdp.close()
        except Exception as error:
            last = error
        time.sleep(0.4)
    raise M4Error(f"WebView CDP did not become ready: {last}")


def run_suite(runtime: Runtime):
    def case01():
        runtime.server, runtime.ticket = start_server(runtime)
        desktop_session(runtime)
        launch_and_connect(runtime)
        pages = http_json(f"http://127.0.0.1:{runtime.cdp_port}/json/list", timeout=3)[1]
        page = next(item for item in pages if item.get("type") == "page")
        url = page.get("url", "")
        errors = runtime.eval("window.__m4Errors||[]")
        if "file:///android_asset/slotgrid/index.html" not in url:
            raise M4Error(f"unexpected WebView URL: {url}")
        if errors:
            raise M4Error(f"uncaught JS errors during boot: {errors}")
        shot = runtime.screenshot("M4-01-start.png")
        return {"assertions": {"portIsolated": runtime.args.port == 8776, "appStarted": True,
                                "assetUrl": url, "jsErrors": errors}, "evidence": [shot]}

    def case02():
        pages = []
        for page_id in ("trip", "slots", "plan", "setup"):
            runtime.eval(f"window.SLOTGRID.actions.tab({json.dumps(page_id)})")
            runtime.wait_js(f"window.SLOTGRID.state.page==={json.dumps(page_id)}")
            result = runtime.eval("({page:window.SLOTGRID.state.page,scrollWidth:document.documentElement.scrollWidth,width:window.innerWidth})")
            if result["scrollWidth"] > result["width"] + 1:
                raise M4Error(f"horizontal overflow on {page_id}: {result}")
            pages.append(result)
        runtime.eval("window.SLOTGRID.state.openSetup=0;window.SLOTGRID.render()")
        runtime.wait_js("document.querySelector('.setup-fold.is-open [data-toggle=boot-frequency]')!==null")
        controls = runtime.eval("({frequency:!!document.querySelector('[data-toggle=boot-frequency]')&&document.body.textContent.includes('开屏片头频率'),replay:!!document.querySelector('[data-action=replay-boot]')&&!!document.querySelector('[data-action=replay-motion]'),shutter:!!document.querySelector('#theme-shutter')})")
        if not all(controls.values()):
            raise M4Error(f"setup controls missing: {controls}")
        runtime.eval("window.SLOTGRID.actions.theme('night')")
        runtime.wait_js("document.documentElement.dataset.theme==='night'", timeout=5)
        runtime.wait_js("!window.SLOTGRID.shutterRunning?.()", timeout=5)
        runtime.eval("window.SLOTGRID.actions.theme('day')")
        runtime.wait_js("document.documentElement.dataset.theme==='day'", timeout=5)
        runtime.wait_js("!window.SLOTGRID.shutterRunning?.()", timeout=5)
        shot = runtime.screenshot("M4-02-navigation-theme.png")
        return {"assertions": {"pages": pages, "controls": controls, "themeShutter": True}, "evidence": [shot]}

    def case03():
        runtime.eval("window.SLOTGRID.actions.tab('trip')")
        runtime.wait_js("window.SLOTGRID.state.page==='trip'")
        before = runtime.eval("({nodes:document.querySelectorAll('.map-node').length,svg:!!document.querySelector('#screen svg'),mode:window.SLOTGRID.state.mode})")
        runtime.eval("window.SLOTGRID.actions.mode('bike')")
        after = runtime.eval("({nodes:document.querySelectorAll('.map-node').length,mode:window.SLOTGRID.state.mode,errors:window.__m4Errors||[]})")
        if before["nodes"] < 1 or after["mode"] != "bike" or after["errors"]:
            raise M4Error(f"trip topology/mode assertion failed: {before} {after}")
        shot = runtime.screenshot("M4-03-trip-bike.png")
        return {"assertions": {"before": before, "after": after}, "evidence": [shot]}

    def case04():
        runtime.eval("window.SLOTGRID.actions.tab('slots')")
        runtime.wait_js("window.SLOTGRID.state.page==='slots'")
        views = []
        empty = False
        for view in ("today", "week"):
            runtime.eval(f"window.SLOTGRID.actions['slots-view']({json.dumps(view)})")
            runtime.wait_js(f"window.SLOTGRID.state.slotsView==={json.dumps(view)}")
            current = runtime.eval("({view:window.SLOTGRID.state.slotsView,width:document.documentElement.scrollWidth,inner:window.innerWidth,hasGap:document.body.innerText.includes('空窗')||document.body.innerText.includes('空闲')||document.body.innerText.includes('可排')||document.querySelectorAll('.gap,.timeline>*,.period-table').length>0})")
            if current["width"] > current["inner"] + 1:
                raise M4Error(f"slots overflow: {current}")
            if current["hasGap"]:
                empty = True
            views.append(current)
        if not empty:
            raise M4Error(f"slots empty-window content is not rendered: {views}")
        shot = runtime.screenshot("M4-04-slots-week.png")
        return {"assertions": {"views": views, "emptyWindowRendered": empty}, "evidence": [shot]}

    def case05():
        runtime.eval("window.SLOTGRID.actions.tab('plan');window.SLOTGRID.actions['manual-toggle']()")
        runtime.wait_js("!!document.querySelector('#manual-type')")
        runtime.eval("document.querySelector('#manual-title').value='M4 晨读 20 分钟';document.querySelector('#manual-duration').value='20';document.querySelector('#manual-type').value='habit';document.querySelector('#manual-type').dispatchEvent(new Event('change',{bubbles:true}))")
        runtime.wait_js("!document.querySelector('#manual-habit-fields').hidden")
        runtime.eval("document.querySelector('#manual-frequency').value='daily';document.querySelector('#manual-time-preference').value='morning';window.SLOTGRID.actions['manual-add']()")
        runtime.wait_js("document.body.innerText.includes('M4 晨读 20 分钟')", timeout=10)
        state = runtime.eval("({today:document.body.innerText.includes('今日习惯'),pool:document.body.innerText.includes('待排事件池'),habit:document.body.innerText.includes('习惯打卡'),errors:window.__m4Errors||[]})")
        if not all(state[key] for key in ("today", "pool", "habit")) or state["errors"]:
            raise M4Error(f"habit linkage failed: {state}")
        shot = runtime.screenshot("M4-05-habit-linkage.png")
        return {"assertions": state, "evidence": [shot]}

    def case06():
        runtime.eval("window.SLOTGRID.actions.tab('plan')")
        before = runtime.eval("JSON.stringify((window.SLOTGRID.state.courses||window.SLOTGRID.state.courseCatalog||[]))")
        runtime.eval("window.SLOTGRID.actions.review()")
        runtime.wait_js("!!window.SLOTGRID.state.reviewReport", timeout=10)
        result = runtime.eval("({review:window.SLOTGRID.state.reviewReport,course:JSON.stringify((window.SLOTGRID.state.courses||window.SLOTGRID.state.courseCatalog||[])),errors:window.__m4Errors||[]})")
        unchanged = before == result["course"]
        summary = (result.get("review") or {}).get("summary", "")
        if not unchanged or result["errors"] or "复核" not in summary:
            raise M4Error(f"local preview/review protection failed: {result}")
        shot = runtime.screenshot("M4-06-review-protection.png")
        return {"assertions": {"reviewReturned": bool(result["review"]), "reviewSummary": summary,
                                "courseCatalogUnchanged": unchanged, "errors": result["errors"]}, "evidence": [shot]}

    def case07():
        status, pairing, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing", cookie=runtime.cookie)
        if status != 200:
            raise M4Error(f"pairing payload failed: {status} {pairing}")
        payload_text = pairing.get("usbPayload") or pairing.get("lanPayload")
        if not payload_text:
            raise M4Error("no USB pairing payload")
        invalid_payload = json.loads(payload_text)
        invalid_payload["base_url"] = f"https://192.0.2.77:{runtime.args.port}"
        rejected = runtime.eval("(async()=>{try{await window.SLOTGRID_NATIVE.call('pairLanPayload',{payloadText:%s,deviceName:'M4-LAN'});return {ok:true}}catch(e){return {ok:false,error:String(e?.message||e)}}})()" % json.dumps(json.dumps(invalid_payload, separators=(",", ":")), ensure_ascii=False))
        if rejected.get("ok") or ("127.0.0.1" not in rejected.get("error", "") and "USB" not in rejected.get("error", "")):
            raise M4Error(f"LAN payload was not rejected: {rejected}")
        runtime.eval("window.__m4PairPromise=window.SLOTGRID_NATIVE.call('pairLanPayload',{payloadText:%s,deviceName:'M4-USB'})" % json.dumps(payload_text, ensure_ascii=False), await_promise=False)
        request_id = None
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            _, current, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing", cookie=runtime.cookie)
            request_id = pairing_request_id(current)
            if request_id:
                break
            time.sleep(0.25)
        if not request_id:
            raise M4Error("USB pairing request was not received")
        status, approved, _ = http_json(
            f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing/{request_id}/approve", method="POST", body={}, cookie=runtime.cookie,
            headers={"X-CSRF-Token": runtime.csrf, "Origin": f"https://127.0.0.1:{runtime.args.port}"},
        )
        if status != 200:
            raise M4Error(f"pairing approval failed: {status} {approved}")
        pair_result = runtime.eval("(async()=>{try{return {ok:true,value:await window.__m4PairPromise}}catch(e){return {ok:false,error:String(e?.message||e)}}})()")
        if not pair_result.get("ok"):
            raise M4Error(f"USB pairing failed: {pair_result}")
        _, paired_state, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing", cookie=runtime.cookie)
        devices = [item for item in paired_state.get("devices", []) if not item.get("revoked") and not item.get("revoked_at")]
        if not devices:
            raise M4Error("paired device is absent from desktop ledger")
        shot = runtime.screenshot("M4-07-usb-pairing.png")
        return {"assertions": {"lanRejected": True, "usbApproved": True, "activeDeviceCount": len(devices)}, "evidence": [shot]}

    def case08():
        result = runtime.eval("""
        (async()=>{const app=window.SLOTGRID, campusId=app.state?.campus?.id||'', date=app.localTodayIso();
        const event={id:'m4-mobile-event',title:'M4 手机待办',category:'errand',durationMin:30,priority:'MID',campusId,nodeId:null,placeName:'',deadlineText:null,deadlineIso:null,fixedStartMin:null,fixedEndMin:null,credential:{kind:'plain',code:null,note:''},completed:false,aiEstimated:false};
        const saved=await app.nativeCall('upsertEvent',{event});
        const block={id:'m4-mobile-block',eventId:event.id,date,gapId:'m4-gap',startMin:1085,endMin:1115,partIndex:1,partTotal:1,campusId,status:'placed',source:'manual'};
        const blocks=await app.nativeCall('syncDateBlocks',{date,expectedCampusId:campusId,version:1,sessionId:'m4-session',blocks:[block]});
        const sync=await app.nativeCall('syncLanNow'); return {campusId,date,event:saved.event,blocks:blocks.blocks,sync};})()
        """)
        rows = []
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            rows = runtime.db_rows({"m4-mobile-event", "m4-mobile-block"})
            if len(rows) == 2:
                break
            time.sleep(0.3)
        if len(rows) != 2 or any(row["revision"] < 1 for row in rows):
            raise M4Error(f"mobile upload missing or incomplete: {rows}")
        shot = runtime.screenshot("M4-08-mobile-upload.png")
        return {"assertions": {"native": result, "dbEntities": rows, "revisionComplete": True}, "evidence": [shot]}

    def case09():
        campus_id = runtime.eval("window.SLOTGRID.state.campus?.id||''")
        date = runtime.eval("window.SLOTGRID.localTodayIso()")
        event_id, block_id = "m4-pc-event", "m4-pc-block"
        event = {"id": event_id, "title": "M4 PC 下行日程", "category": "errand", "durationMin": 25, "priority": "MID",
                 "campusId": campus_id, "nodeId": None, "placeName": "", "deadlineText": None, "deadlineIso": None,
                 "fixedStartMin": None, "fixedEndMin": None, "credential": {"kind": "plain", "code": None, "note": ""},
                 "completed": False, "aiEstimated": False, "createdAt": now_iso(), "updatedAt": now_iso()}
        block = {"id": block_id, "eventId": event_id, "date": date, "gapId": "m4-pc-gap", "startMin": 1120, "endMin": 1145,
                 "partIndex": 1, "partTotal": 1, "campusId": campus_id, "status": "placed", "source": "manual", "title": event["title"], "kind": "errand"}
        body = {"schemaVersion": 2, "changes": [envelope("unified_event", event_id, campus_id, event), envelope("scheduled_block", block_id, campus_id, block)],
                "ackCursor": 0, "deviceAppliedRevision": [], "proposalReceipts": []}
        status, pushed, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/sync", method="POST", body=body, cookie=runtime.cookie,
                                      headers={"X-CSRF-Token": runtime.csrf, "Origin": f"https://127.0.0.1:{runtime.args.port}"})
        if status != 200:
            raise M4Error(f"PC downlink seed failed: {status} {pushed}")
        runtime.eval("window.SLOTGRID_NATIVE.call('syncLanNow')")
        runtime.eval("window.SLOTGRID.actions.tab('slots');window.SLOTGRID.actions['slots-view']('today')")
        runtime.wait_js("document.body.innerText.includes('M4 PC 下行日程')", timeout=15)
        dom = runtime.eval("({visible:document.body.innerText.includes('M4 PC 下行日程'),width:document.documentElement.scrollWidth,inner:window.innerWidth,errors:window.__m4Errors||[]})")
        if not dom["visible"] or dom["width"] > dom["inner"] + 1 or dom["errors"]:
            raise M4Error(f"downlink render failed: {dom}")
        shot = runtime.screenshot("M4-09-pc-download.png")
        return {"assertions": {"server": pushed, "dom": dom}, "evidence": [shot]}

    def case10():
        campus_id = runtime.eval("window.SLOTGRID.state.campus?.id||''")
        conflict_event = {"id": "m4-conflict-event", "title": "M4 冲突基线", "category": "errand", "durationMin": 10, "priority": "LOW",
                          "campusId": campus_id, "nodeId": None, "placeName": "", "deadlineText": None, "deadlineIso": None,
                          "fixedStartMin": None, "fixedEndMin": None, "credential": {"kind": "plain", "code": None, "note": ""}, "completed": False}
        initial = envelope("unified_event", conflict_event["id"], campus_id, conflict_event)
        body = {"schemaVersion": 2, "changes": [initial], "ackCursor": 0, "deviceAppliedRevision": [], "proposalReceipts": [], "idempotencyKey": "m4-idempotent-1", "mutationId": "m4-idempotent-1"}
        status1, first, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/sync", method="POST", body=body, cookie=runtime.cookie,
                                       headers={"X-CSRF-Token": runtime.csrf, "Origin": f"https://127.0.0.1:{runtime.args.port}"})
        status2, second, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/sync", method="POST", body=body, cookie=runtime.cookie,
                                       headers={"X-CSRF-Token": runtime.csrf, "Origin": f"https://127.0.0.1:{runtime.args.port}"})
        stale = dict(initial)
        stale["changeId"] = "m4-stale-change"
        stale["baseRevision"], stale["revision"] = 0, 1
        stale["payload"] = {**conflict_event, "title": "M4 脏写"}
        status3, conflict, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/sync", method="POST",
                                          body={**body, "changes": [stale], "idempotencyKey": "m4-stale"}, cookie=runtime.cookie,
                                          headers={"X-CSRF-Token": runtime.csrf, "Origin": f"https://127.0.0.1:{runtime.args.port}"})
        receipt = (conflict.get("receipts") or conflict.get("results") or conflict.get("changes") or [{}])[-1]
        conflict_id = receipt.get("conflictId") or conflict.get("conflictId")
        status4, conflict409, _ = http_json(
            f"https://127.0.0.1:{runtime.args.port}/api/v2/conflicts/{conflict_id}", method="PATCH",
            body={"expectedRevision": 0, "choice": "keep_current"}, cookie=runtime.cookie,
            headers={"X-CSRF-Token": runtime.csrf, "Origin": f"https://127.0.0.1:{runtime.args.port}"},
        ) if conflict_id else (0, {}, {})
        rows = runtime.db_rows({conflict_event["id"]})
        if status1 != 200 or status2 != 200 or status3 != 200 or status4 != 409 or len(rows) != 1:
            raise M4Error(f"conflict/idempotency assertion failed: {status1} {status2} {status3} {status4} {first} {second} {conflict} {conflict409} {rows}")
        return {"assertions": {"first": status1, "replay": status2, "conflictReceipt": status3,
                                "staleResolution": status4, "errorCode": conflict409.get("error", {}).get("code"),
                                "singleRecord": len(rows) == 1}}

    def case11():
        _, pairing, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing", cookie=runtime.cookie)
        devices = [item for item in pairing.get("devices", []) if not item.get("revoked") and not item.get("revoked_at")]
        if not devices:
            raise M4Error("no active device to revoke")
        device_id = devices[-1].get("device_id") or devices[-1].get("deviceId")
        status, revoked, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing/devices/{device_id}", method="DELETE", body={}, cookie=runtime.cookie,
                                       headers={"X-CSRF-Token": runtime.csrf, "Origin": f"https://127.0.0.1:{runtime.args.port}"})
        if status != 200:
            raise M4Error(f"revoke failed: {status} {revoked}")
        old_sync = runtime.eval("(async()=>{try{return {ok:true,value:await window.SLOTGRID_NATIVE.call('syncLanNow')}}catch(e){return {ok:false,error:String(e?.message||e)}}})()")
        old_status = old_sync.get("value", {}).get("status") if old_sync.get("ok") else "rejected"
        if old_status not in ("error", "unpaired", "rejected"):
            raise M4Error(f"old token still appears usable: {old_sync}")
        runtime.eval("(async()=>{try{await window.SLOTGRID_NATIVE.call('unpairLan',{});}catch(_){}})()")
        _, current, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing", cookie=runtime.cookie)
        payload_text = current.get("usbPayload") or current.get("lanPayload") or pairing.get("usbPayload") or pairing.get("lanPayload")
        runtime.eval("window.__m4PairErr=null;window.__m4PairPromise=window.SLOTGRID_NATIVE.call('pairLanPayload',{payloadText:%s,deviceName:'M4-USB-repair'}).catch(e=>{window.__m4PairErr=String(e?.message||e);throw e;})" % json.dumps(payload_text, ensure_ascii=False), await_promise=False)
        request_id = None
        deadline = time.monotonic() + 12
        while time.monotonic() < deadline:
            _, state, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing", cookie=runtime.cookie)
            request_id = pairing_request_id(state)
            if request_id:
                break
            err_now = runtime.eval("window.__m4PairErr")
            if err_now:
                raise M4Error(f"re-pair rejected by mobile: {err_now}")
            time.sleep(0.25)
        if not request_id:
            raise M4Error("re-pair request was not received")
        status, approved, _ = http_json(f"https://127.0.0.1:{runtime.args.port}/api/v2/pairing/{request_id}/approve", method="POST", body={}, cookie=runtime.cookie,
                                        headers={"X-CSRF-Token": runtime.csrf, "Origin": f"https://127.0.0.1:{runtime.args.port}"})
        if status != 200:
            raise M4Error(f"re-pair approval failed: {status} {approved}")
        repaired = runtime.eval("(async()=>{try{return {ok:true,value:await window.__m4PairPromise}}catch(e){return {ok:false,error:String(e?.message||e)}}})()")
        if not repaired.get("ok"):
            raise M4Error(f"re-pair failed: {repaired}")
        runtime.eval("window.SLOTGRID_NATIVE.call('syncLanNow')")
        shot = runtime.screenshot("M4-11-repair.png")
        return {"assertions": {"revoked": True, "oldTokenRejected": old_status in ("error", "unpaired", "rejected"), "repaired": True}, "evidence": [shot]}

    cases = [
        ("M4-01", "隔离环境与启动自检", case01), ("M4-02", "四页导航、终末地动效钩子与窄屏零溢出", case02),
        ("M4-03", "01 行程 TRIP 交互验证", case03), ("M4-04", "02 课表 SLOTS 视图切换验证", case04),
        ("M4-05", "03 规划手动录入重复习惯与待排池联动", case05), ("M4-06", "红色预览删除保护与一键只读体检", case06),
        ("M4-07", "USB 配对与 Wi-Fi LAN 强拦截", case07), ("M4-08", "手机上行同步实体与 revision", case08),
        ("M4-09", "PC 下行同步与 UI 渲染", case09), ("M4-10", "409 revision_conflict 与幂等重放", case10),
        ("M4-11", "解绑、重新配对幂等性与隔离清理", case11),
    ]
    for case_id, title, action in cases:
        runtime.case(case_id, title, action)


def cleanup(runtime: Runtime):
    cleanup = {"reverseRemoved": False, "forwardRemoved": False, "serverStopped": False, "tempRemoved": False}
    if runtime.cdp:
        runtime.cdp.close()
    if runtime.cdp_port is not None:
        runtime.adb("forward", "--remove", f"tcp:{runtime.cdp_port}", check=False)
        cleanup["forwardRemoved"] = True
    if runtime.reverse_added:
        runtime.adb("reverse", "--remove", f"tcp:{runtime.args.port}", check=False)
        cleanup["reverseRemoved"] = True
    if runtime.server is not None and runtime.server.poll() is None:
        runtime.server.terminate()
        try:
            runtime.server.wait(timeout=8)
        except subprocess.TimeoutExpired:
            runtime.server.kill()
    cleanup["serverStopped"] = runtime.server is None or runtime.server.poll() is not None
    for _ in range(20):
        try:
            shutil.rmtree(runtime.temp_dir)
            break
        except FileNotFoundError:
            break
        except OSError:
            time.sleep(0.25)
    cleanup["tempRemoved"] = not runtime.temp_dir.exists()
    runtime.report["cleanup"] = cleanup


def main():
    parser = argparse.ArgumentParser(description="SLOTGRID M4 full matrix isolated E2E")
    parser.add_argument("--device", default="emulator-5554")
    parser.add_argument("--port", type=int, default=8776)
    parser.add_argument("--out", default="outputs/evidence/m4-e2e")
    args = parser.parse_args()
    runtime = Runtime(args)
    error = None
    try:
        if args.port != 8776:
            raise M4Error("M4 isolation contract requires port 8776")
        run_suite(runtime)
    except Exception as exc:
        error = str(exc)
        runtime.report["fatalError"] = error
    finally:
        try:
            cleanup(runtime)
        except Exception as exc:
            runtime.report["cleanupError"] = str(exc)
        passed = sum(item.get("status") == "passed" for item in runtime.report["cases"])
        runtime.report["passedCases"] = passed
        runtime.report["failedCases"] = len(runtime.report["cases"]) - passed
        runtime.report["status"] = "passed" if not error and runtime.report["failedCases"] == 0 else "failed"
        runtime.report["finishedAt"] = now_iso()
        report_path = runtime.out / "m4_report.json"
        report_path.write_text(json.dumps(sanitize(runtime.report), ensure_ascii=False, indent=2), encoding="utf-8")
    if error or runtime.report["failedCases"] > 0:
        print(json.dumps({"status": "failed", "passed": runtime.report["passedCases"],
                          "failed": runtime.report["failedCases"], "error": error,
                          "report": str(runtime.out / "m4_report.json")}, ensure_ascii=False))
        raise SystemExit(1)
    print(json.dumps({"status": "passed", "cases": len(runtime.report["cases"]), "report": str(runtime.out / 'm4_report.json')}, ensure_ascii=False))


if __name__ == "__main__":
    main()
