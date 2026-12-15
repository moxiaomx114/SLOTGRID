"""Validation and local pairing state for the personal LAN sync service."""

from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import json
from pathlib import Path
import secrets
import sqlite3
from threading import RLock
from uuid import uuid4


MAX_CHANGE_BYTES = 256 * 1024
MAX_PUSH_BYTES = 1024 * 1024
MAX_CHANGES_PER_PUSH = 100
ALLOWED_ENTITY_TYPES = frozenset({
    "profile", "trip", "trip_event", "study_task", "schedule",
    "schedule_override", "pending", "postponement",
})


def utc_now():
    return datetime.now(timezone.utc)


def validate_change(value, paired_device_id):
    if not isinstance(value, dict):
        raise ValueError("每条同步变更必须是对象")
    required = (
        "change_id", "device_id", "entity_type", "entity_id",
        "base_revision", "snapshot",
    )
    if any(key not in value for key in required):
        raise ValueError("同步变更缺少必需字段")
    for key in ("change_id", "device_id", "entity_type", "entity_id"):
        item = value[key]
        if not isinstance(item, str) or not item or len(item) > 128:
            raise ValueError(f"{key} 必须是 1 至 128 个字符")
        if any(ord(character) < 32 for character in item):
            raise ValueError(f"{key} 不能包含控制字符")
    if value["device_id"] != paired_device_id:
        raise PermissionError("变更设备标识与当前配对设备不一致")
    if value["entity_type"] not in ALLOWED_ENTITY_TYPES:
        raise ValueError("该实体类型不允许通过同步接口写入")
    if type(value["base_revision"]) is not int or value["base_revision"] < 0:
        raise ValueError("基准版本必须为非负整数")
    if "revision" in value and (
        type(value["revision"]) is not int or value["revision"] < 0
    ):
        raise ValueError("实体版本必须为非负整数")
    if "deleted" in value and type(value["deleted"]) is not bool:
        raise ValueError("删除标记必须为布尔值")
    snapshot = value["snapshot"]
    if snapshot is not None and not isinstance(snapshot, dict):
        raise ValueError("实体快照必须为对象或空值")
    try:
        encoded = json.dumps(snapshot, ensure_ascii=False, allow_nan=False).encode("utf-8")
    except (TypeError, ValueError, UnicodeError) as error:
        raise ValueError("实体快照包含无效 JSON 数据") from error
    if len(encoded) > MAX_CHANGE_BYTES:
        raise ValueError("单条同步变更超过大小限制")
    if value.get("deleted", False) and snapshot is not None:
        raise ValueError("删除变更的快照必须为空")
    if not value.get("deleted", False) and snapshot is None:
        raise ValueError("未删除实体必须包含快照")
    return {
        "change_id": value["change_id"],
        "device_id": paired_device_id,
        "entity_type": value["entity_type"],
        "entity_id": value["entity_id"],
        "base_revision": value["base_revision"],
        "snapshot": snapshot,
        "deleted": value.get("deleted", False),
    }


class PairingRegistry:
    """Persist paired-device token hashes and hold short-lived QR requests."""

    def __init__(self, db_path, *, code_lifetime_seconds=600, request_lifetime_seconds=300):
        self.db_path = Path(db_path)
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.code_lifetime = timedelta(seconds=code_lifetime_seconds)
        self.request_lifetime = timedelta(seconds=request_lifetime_seconds)
        self._lock = RLock()
        self._db = sqlite3.connect(self.db_path, check_same_thread=False)
        self._db.row_factory = sqlite3.Row
        self._db.execute("PRAGMA journal_mode = WAL")
        self._db.execute("""
            CREATE TABLE IF NOT EXISTS paired_devices (
                device_id TEXT PRIMARY KEY,
                name TEXT NOT NULL,
                token_hash TEXT NOT NULL UNIQUE,
                created_at TEXT NOT NULL,
                last_seen TEXT,
                revoked_at TEXT
            )
        """)
        self._db.commit()
        self._requests = {}
        self._bootstrap_tickets = {}
        self._web_sessions = {}
        self._pairing_code = None
        self._pairing_expires = None
        self.rotate_code()

    def close(self):
        with self._lock:
            self._db.close()

    def issue_bootstrap_ticket(self, lifetime_seconds=180):
        if type(lifetime_seconds) is not int or not 1 <= lifetime_seconds <= 180:
            raise ValueError("本机引导票据有效期须为 1 至 180 秒")
        ticket = secrets.token_urlsafe(32)
        now = utc_now()
        with self._lock:
            self._expire_bootstrap_tickets(now)
            self._bootstrap_tickets[hashlib.sha256(ticket.encode("ascii")).hexdigest()] = (
                now + timedelta(seconds=lifetime_seconds)
            )
        return ticket

    def redeem_bootstrap_ticket(self, ticket):
        if not isinstance(ticket, str) or len(ticket) > 256:
            return None
        hashed = hashlib.sha256(ticket.encode("utf-8")).hexdigest()
        now = utc_now()
        with self._lock:
            expires = self._bootstrap_tickets.pop(hashed, None)
            if expires is None or expires <= now:
                self._expire_bootstrap_tickets(now)
                return None
        session = self.create_web_session()
        session["device_id"] = None
        return session

    def create_web_session(self, label="Web Workbench"):
        session_token = secrets.token_urlsafe(32)
        csrf_token = secrets.token_urlsafe(32)
        device_id = uuid4().hex
        session_hash = hashlib.sha256(session_token.encode("ascii")).hexdigest()
        with self._lock:
            self._web_sessions[session_hash] = {
                "device_id": device_id, "label": label, "csrf_token": csrf_token,
                "device_token_hash": None,
            }
        return {"session_token": session_token, "csrf_token": csrf_token,
                "device_id": device_id}

    def authenticate_web_session(self, session_token):
        if not isinstance(session_token, str) or not session_token or len(session_token) > 256:
            return None
        session_hash = hashlib.sha256(session_token.encode("utf-8")).hexdigest()
        with self._lock:
            session = self._web_sessions.get(session_hash)
            if session is None:
                return None
            if session["device_token_hash"] is not None:
                row = self._db.execute(
                    "SELECT revoked_at FROM paired_devices WHERE device_id=? AND token_hash=?",
                    (session["device_id"], session["device_token_hash"]),
                ).fetchone()
                if row is None or row["revoked_at"] is not None:
                    del self._web_sessions[session_hash]
                    return None
            return {key: value for key, value in session.items() if key != "device_token_hash"}

    def logout_web_session(self, session_token):
        if not isinstance(session_token, str) or len(session_token) > 256:
            return False
        hashed = hashlib.sha256(session_token.encode("utf-8")).hexdigest()
        with self._lock:
            return self._web_sessions.pop(hashed, None) is not None

    def create_web_session_for_device(self, token):
        device = self.authenticate(token)
        if device is None:
            return None
        session = self.create_web_session("Phone Browser")
        session_hash = hashlib.sha256(session["session_token"].encode("ascii")).hexdigest()
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        with self._lock:
            self._web_sessions[session_hash].update(
                device_id=device["device_id"], device_token_hash=token_hash,
            )
        return session

    def _expire_bootstrap_tickets(self, now=None):
        now = now or utc_now()
        for ticket in [key for key, expires in self._bootstrap_tickets.items() if expires <= now]:
            del self._bootstrap_tickets[ticket]

    def current_code(self):
        with self._lock:
            if self._pairing_code is None or self._pairing_expires <= utc_now():
                return self.rotate_code()
            return self._pairing_code

    def rotate_code(self):
        with self._lock:
            self._pairing_code = secrets.token_urlsafe(24)
            self._pairing_expires = utc_now() + self.code_lifetime
            return self._pairing_code

    def request_pairing(self, code, device_name):
        if not isinstance(code, str) or not isinstance(device_name, str):
            raise ValueError("配对码和设备名称必须为文本")
        name = device_name.strip()
        if not name or len(name) > 60 or any(ord(character) < 32 for character in name):
            raise ValueError("设备名称须为 1 至 60 个字符")
        with self._lock:
            if (self._pairing_code is None or self._pairing_expires <= utc_now()
                    or not hmac.compare_digest(code, self._pairing_code)):
                raise ValueError("配对码无效、已过期或已使用")
            self._pairing_code = None
            request_id = uuid4().hex
            self._requests[request_id] = {
                "request_id": request_id,
                "device_name": name,
                "status": "waiting",
                "created_at": utc_now(),
                "expires_at": utc_now() + self.request_lifetime,
                "device_id": None,
                "token": None,
            }
            return request_id

    def pending_requests(self):
        with self._lock:
            self._expire_requests()
            return [{
                "request_id": request["request_id"],
                "device_name": request["device_name"],
                "created_at": request["created_at"].isoformat(),
            } for request in self._requests.values() if request["status"] == "waiting"]

    def approve(self, request_id):
        with self._lock:
            self._expire_requests()
            request = self._requests.get(request_id)
            if request is None or request["status"] != "waiting":
                raise ValueError("配对请求不存在、已处理或已过期")
            token = secrets.token_urlsafe(32)
            device_id = uuid4().hex
            created_at = utc_now().isoformat()
            token_hash = hashlib.sha256(token.encode("ascii")).hexdigest()
            with self._db:
                self._db.execute(
                    "INSERT INTO paired_devices(device_id,name,token_hash,created_at) "
                    "VALUES(?,?,?,?)",
                    (device_id, request["device_name"], token_hash, created_at),
                )
            request.update(status="approved", device_id=device_id, token=token)
            return {"device_id": device_id, "name": request["device_name"]}

    def reject(self, request_id):
        with self._lock:
            self._expire_requests()
            request = self._requests.get(request_id)
            if request is None or request["status"] != "waiting":
                raise ValueError("配对请求不存在、已处理或已过期")
            request.update(status="rejected", token=None)

    def pairing_status(self, request_id):
        with self._lock:
            self._expire_requests()
            request = self._requests.get(request_id)
            if request is None:
                return None
            if request["status"] == "approved":
                token_hash = hashlib.sha256(request["token"].encode("ascii")).hexdigest()
                device = self._db.execute(
                    "SELECT revoked_at FROM paired_devices WHERE device_id=? AND token_hash=?",
                    (request["device_id"], token_hash),
                ).fetchone()
                if device is None or device["revoked_at"] is not None:
                    request.update(status="rejected", token=None)
                    return {"status": "rejected"}
                return {
                    "status": "approved", "device_id": request["device_id"],
                    "token": request["token"],
                }
            return {"status": request["status"]}

    def list_devices(self):
        with self._lock:
            rows = self._db.execute(
                "SELECT device_id,name,created_at,last_seen,revoked_at "
                "FROM paired_devices ORDER BY created_at DESC"
            ).fetchall()
            return [{
                "device_id": row["device_id"], "name": row["name"],
                "created_at": row["created_at"], "last_seen": row["last_seen"],
                "revoked": row["revoked_at"] is not None,
            } for row in rows]

    def revoke(self, device_id):
        with self._lock, self._db:
            result = self._db.execute(
                "UPDATE paired_devices SET revoked_at=? "
                "WHERE device_id=? AND revoked_at IS NULL",
                (utc_now().isoformat(), device_id),
            )
            return result.rowcount == 1

    def delete_revoked(self, device_id):
        with self._lock, self._db:
            row = self._db.execute(
                "SELECT revoked_at FROM paired_devices WHERE device_id=?", (device_id,),
            ).fetchone()
            if row is None:
                return None
            if row["revoked_at"] is None:
                return "active"
            self._db.execute("DELETE FROM paired_devices WHERE device_id=?", (device_id,))
            return "deleted"

    def authenticate(self, token):
        if not isinstance(token, str) or not token or len(token) > 256:
            return None
        token_hash = hashlib.sha256(token.encode("utf-8")).hexdigest()
        with self._lock:
            row = self._db.execute(
                "SELECT device_id,token_hash FROM paired_devices "
                "WHERE token_hash=? AND revoked_at IS NULL", (token_hash,),
            ).fetchone()
            if row is None or not hmac.compare_digest(row["token_hash"], token_hash):
                return None
            self._db.execute(
                "UPDATE paired_devices SET last_seen=? WHERE device_id=?",
                (utc_now().isoformat(), row["device_id"]),
            )
            self._db.commit()
            return {"device_id": row["device_id"]}

    def _expire_requests(self):
        now = utc_now()
        expired_ids = [
            request_id for request_id, request in self._requests.items()
            if request["expires_at"] <= now
        ]
        for request_id in expired_ids:
            del self._requests[request_id]
