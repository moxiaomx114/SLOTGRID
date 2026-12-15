"""Persistent V2 Run engine and the fixed seven-step SOP event ledger."""

from __future__ import annotations

import hashlib
import json
import queue
import re
import threading
import os
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from uuid import NAMESPACE_URL, uuid4, uuid5

from sync_v2_protocol import (
    RUN_KINDS, RUN_STATUSES, RUN_STEPS, V2Error, canonical_json, now_iso,
    write_run_entity,
)
from intent import request_chat_json

_TERMINAL = {"succeeded", "failed", "stopped", "rejected", "audit_blocked"}
_TRANSITIONS = {
    "queued": {"running", "cancelling"},
    "running": {"awaiting_confirm", "awaiting_handoff", "succeeded", "failed", "audit_blocked", "cancelling"},
    "awaiting_confirm": {"running", "succeeded", "rejected", "cancelling"},
    "awaiting_handoff": {"running", "succeeded", "rejected", "cancelling"},
    "cancelling": {"stopped"},
    "succeeded": set(), "failed": set(), "stopped": set(), "rejected": set(), "audit_blocked": set(),
}
_PHASE_STEP = {
    "accept": "accept", "accepted": "accept", "plan": "plan", "planning": "plan",
    "execute": "execute", "executing": "execute", "audit": "audit",
    "rework": "rework", "deliver": "deliver", "close": "close",
    "handoff": "deliver", "confirm": "deliver", "cancel": "close",
}


def _sha(value):
    return hashlib.sha256(canonical_json(value).encode("utf-8")).hexdigest()


def _json_load(value, default):
    return default if value is None else json.loads(value)


def _row_run(row):
    return {
        "id": row["id"], "campusId": row["campus_id"], "kind": row["kind"],
        "status": row["status"], "ownerDeviceId": row["owner_device_id"],
        "revision": row["revision"], "currentStep": row["current_step"],
        "createdAt": row["created_at"], "updatedAt": row["updated_at"],
        "startedAt": row["started_at"], "finishedAt": row["finished_at"],
        "result": _json_load(row["result_json"], None),
        "error": _json_load(row["error_json"], None),
    }


def _event_step(step):
    return step if step in RUN_STEPS else "execute"


def _safe_result(result):
    return result if isinstance(result, dict) else {"summary": "Run completed"}


def _execution_error(error):
    if (isinstance(error, V2Error) and error.code == "sandbox_unavailable") or str(error) == "sandbox_unavailable":
        return {
            "code": "sandbox_unavailable",
            "message": "当前电脑没有可用的隔离沙箱，无法安全解析课表文件。",
        }
    return {"code": "run_execution_failed"}


class RunEngine:
    """Serial worker with transactional state changes and owner-scoped idempotency."""

    def __init__(self, store, *, start_worker=True):
        self.store = store
        self._queue = queue.Queue()
        self._tokens = {}
        self._raw_inputs = {}
        self._pending_actions = {}
        self._lock = threading.RLock()
        self._stopping = threading.Event()
        self._thread = None
        self._recover_interrupted()
        if start_worker:
            self.start()

    def start(self):
        with self._lock:
            if self._thread is not None and self._thread.is_alive():
                return
            self._stopping.clear()
            self._thread = threading.Thread(target=self._work, name="slotgrid-run-worker", daemon=True)
            self._thread.start()
            queued = self.store._db.execute(
                "SELECT id FROM v2_runs WHERE status='queued' ORDER BY created_at"
            ).fetchall()
            for row in queued:
                self._queue.put(row["id"])

    def stop(self, timeout=10):
        self._stopping.set()
        with self.store._write():
            rows = self.store._db.execute(
                "SELECT id,status FROM v2_runs WHERE status IN ('queued','running','awaiting_confirm','awaiting_handoff')"
            ).fetchall()
            for row in rows:
                current = row["status"]
                self.store._db.execute(
                    "UPDATE v2_runs SET status='cancelling',revision=revision+1,"
                    "cancel_requested_at=?,updated_at=? WHERE id=?",
                    (now_iso(), now_iso(), row["id"]),
                )
                self._insert_event_locked(row["id"], "close", "cancel_requested",
                                          "run_engine", {"status": "cancelling", "reason": "service_shutdown"})
                self._publish_summary_locked(row["id"])
                if current in {"queued", "awaiting_confirm", "awaiting_handoff"}:
                    self._set_state_locked(row["id"], "stopped", phase="stopped", step="close")
        for token in tuple(self._tokens.values()):
            token.cancel("service_shutdown")
        self._queue.put(None)
        thread = self._thread
        if thread is not None and thread.is_alive():
            thread.join(timeout)
        self._thread = None

    def _recover_interrupted(self):
        with self.store._write():
            rows = self.store._db.execute(
                "SELECT id,status FROM v2_runs WHERE status IN ('running','cancelling')"
            ).fetchall()
            for row in rows:
                self._set_state_locked(
                    row["id"], "stopped" if row["status"] == "cancelling" else "failed",
                    error={"code": "worker_interrupted"}, phase="recovery_failed",
                )

    def _insert_event_locked(self, run_id, step, phase, actor, payload, round_no=None):
        encoded = canonical_json(payload if isinstance(payload, dict) else {})
        cursor = self.store._db.execute(
            "INSERT INTO v2_run_events(event_id,run_id,step,phase,round_no,actor,payload_json,created_at) "
            "VALUES(?,?,?,?,?,?,?,?)",
            (uuid4().hex, run_id, _event_step(step), str(phase)[:96],
             round_no if type(round_no) is int and round_no >= 1 else None,
             str(actor)[:128], encoded, now_iso()),
        )
        return cursor.lastrowid

    def _publish_summary_locked(self, run_id):
        row = self.store._db.execute("SELECT * FROM v2_runs WHERE id=?", (run_id,)).fetchone()
        if row is None:
            return
        result = _json_load(row["result_json"], {})
        proposals = result.get("proposals", []) if isinstance(result, dict) else []
        summary = {
            "runId": run_id, "kind": row["kind"], "status": row["status"],
            "currentStep": row["current_step"] or "accept",
            "ownerDeviceId": row["owner_device_id"],
            "summary": _summary_text(row["kind"], row["status"], result),
            "proposals": [
                {"proposalId": item["proposalId"], "runId": run_id,
                 "status": item.get("status", "pending"),
                 "kind": item.get("kind", row["kind"]),
                 "summary": str(item.get("summary", ""))[:500]}
                for item in proposals if isinstance(item, dict) and item.get("proposalId")
            ][:256],
            "policyVersion": result.get("policyVersion") if isinstance(result, dict) else None,
            "modelVersion": result.get("modelVersion") if isinstance(result, dict) else None,
            "updatedAt": row["updated_at"],
        }
        if summary["policyVersion"] is None:
            summary.pop("policyVersion")
        if summary["modelVersion"] is None:
            summary.pop("modelVersion")
        current = self.store._db.execute(
            "SELECT revision FROM v2_entities WHERE entity_type='run_summary' AND entity_id=?",
            (run_id,),
        ).fetchone()
        write_run_entity(
            self.store, row["owner_device_id"], "run_summary", run_id, row["campus_id"],
            summary, expected_revision=current["revision"] if current else 0,
        )

    def _set_state_locked(self, run_id, status, *, phase, result=None, error=None, step=None):
        row = self.store._db.execute("SELECT * FROM v2_runs WHERE id=?", (run_id,)).fetchone()
        if row is None:
            raise V2Error("not_found", "Run not found", status=404)
        if status not in _TRANSITIONS[row["status"]]:
            raise V2Error("invalid_transition", "Run state transition is not allowed", status=409,
                          details={"status": row["status"], "actionStatus": status})
        updated = now_iso()
        finished = updated if status in _TERMINAL else row["finished_at"]
        start = row["started_at"] or (updated if status == "running" else None)
        self.store._db.execute(
            "UPDATE v2_runs SET status=?,revision=revision+1,current_step=?,result_json=COALESCE(?,result_json),"
            "error_json=?,updated_at=?,started_at=?,finished_at=? WHERE id=? AND revision=?",
            (status, step or row["current_step"] or "accept",
             None if result is None else canonical_json(_safe_result(result)),
             None if error is None else canonical_json(error), updated, start, finished,
             run_id, row["revision"]),
        )
        self._insert_event_locked(run_id, step or row["current_step"] or "close", phase,
                                  "run_engine", {"status": status, **(error or {})})
        self._publish_summary_locked(run_id)
        return self._get_locked(run_id)

    def _get_locked(self, run_id):
        row = self.store._db.execute("SELECT * FROM v2_runs WHERE id=?", (run_id,)).fetchone()
        return None if row is None else _row_run(row)

    def create(self, *, owner_device_id, campus_id, kind, idempotency_key, input_data,
               enqueue=True):
        if not isinstance(owner_device_id, str) or not owner_device_id:
            raise V2Error("invalid_owner", "Owner device ID is required", status=400)
        if kind not in RUN_KINDS:
            raise V2Error("invalid_run", "Run kind is invalid", status=422)
        if not isinstance(idempotency_key, str) or not 1 <= len(idempotency_key) <= 128:
            raise V2Error("invalid_run", "idempotencyKey is invalid", status=422)
        if not isinstance(input_data, dict):
            raise V2Error("invalid_run", "input must be an object", status=422)
        raw_content = None
        persisted_input = dict(input_data)
        hash_input = input_data
        if kind == "agent_dispatch":
            allowed_agent_fields = {"text", "date", "pressure", "horizon_days", "end_date",
                                    "campus_id", "mode", "now_min"}
            if set(input_data) - allowed_agent_fields or not isinstance(input_data.get("text"), str):
                raise V2Error("invalid_run", "agent_dispatch input fields are invalid", status=422)
            from multi_agent_v2 import redact_credentials
            safe_text, _private_credentials = redact_credentials(input_data["text"])
            persisted_input["text"] = safe_text
            hash_input = persisted_input
        if kind == "sandbox_ingest":
            try:
                from sandbox_maintenance import probe_capabilities
                capabilities = probe_capabilities()
            except Exception:
                capabilities = {"activeBackend": "unavailable"}
            if capabilities.get("activeBackend") not in {"docker", "windows-job-acl", "windows_restricted_job"}:
                raise V2Error(
                    "sandbox_unavailable",
                    "当前电脑没有可用的隔离沙箱，请启用 Docker 沙箱或 Windows Job+ACL 隔离能力。",
                    status=503,
                    details=capabilities,
                )
            allowed = {"filename", "contentBase64", "templateId", "validFrom", "validTo"}
            if set(input_data) - allowed or not isinstance(input_data.get("filename"), str) or not isinstance(input_data.get("contentBase64"), str):
                raise V2Error("invalid_run", "sandbox_ingest input is invalid", status=422)
            import base64
            encoded = input_data["contentBase64"]
            if len(encoded) > 4 * 1024 * 1024 * 4 // 3 + 8:
                raise V2Error("request_too_large", "Schedule upload exceeds four MiB", status=413)
            try:
                raw_content = base64.b64decode(encoded, validate=True)
            except (ValueError, TypeError):
                raise V2Error("invalid_run", "Schedule upload encoding is invalid", status=422) from None
            if len(raw_content) > 4 * 1024 * 1024:
                raise V2Error("request_too_large", "Schedule upload exceeds four MiB", status=413)
            persisted_input = {key: input_data[key] for key in ("filename", "templateId", "validFrom", "validTo")
                               if key in input_data}
        request_hash = _sha({"kind": kind, "campusId": campus_id, "input": hash_input})
        with self.store._write():
            prior = self.store._db.execute(
                "SELECT * FROM v2_runs WHERE owner_device_id=? AND idempotency_key=?",
                (owner_device_id, idempotency_key),
            ).fetchone()
            if prior is not None:
                if prior["request_hash"] != request_hash:
                    raise V2Error("idempotency_conflict", "idempotencyKey was used with different content", status=409)
                run = _row_run(prior)
                return run, self.events(run["id"], after_seq=0, limit=100), False
            run_id = uuid4().hex
            timestamp = now_iso()
            snapshot, revisions = self._take_snapshot_locked(campus_id)
            self.store._db.execute(
                "INSERT INTO v2_runs(id,campus_id,kind,status,owner_device_id,idempotency_key,request_hash,"
                "revision,current_step,input_json,snapshot_json,snapshot_revisions_json,created_at,updated_at) "
                "VALUES(?,?,?,'queued',?,?,?,1,'accept',?,?,?,?,?)",
                (run_id, campus_id, kind, owner_device_id, idempotency_key, request_hash,
                 canonical_json(persisted_input), canonical_json(snapshot),
                 canonical_json(revisions), timestamp, timestamp),
            )
            self._insert_event_locked(run_id, "accept", "accepted", owner_device_id,
                                      {"kind": kind, "status": "queued"})
            self._publish_summary_locked(run_id)
        if raw_content is not None:
            self._raw_inputs[run_id] = raw_content
        if enqueue:
            self._queue.put(run_id)
        return self.get(run_id), self.events(run_id, after_seq=0, limit=100), True

    def _take_snapshot_locked(self, campus_id):
        types = ("campus_v2", "course_catalog", "day_override", "unified_event",
                 "scheduled_block", "rest_rules", "episodic_sample", "habit_rule", "habit_instance")
        snapshot, revisions = {}, {}
        if campus_id is None:
            return snapshot, revisions
        for entity_type in types:
            if entity_type == "rest_rules":
                rows = self.store._db.execute(
                    "SELECT entity_id,revision,payload_json FROM v2_entities "
                    "WHERE (campus_id=? OR campus_id IS NULL) AND entity_type=? AND deleted=0",
                    (campus_id, entity_type),
                ).fetchall()
            else:
                rows = self.store._db.execute(
                    "SELECT entity_id,revision,payload_json FROM v2_entities "
                    "WHERE campus_id=? AND entity_type=? AND deleted=0",
                    (campus_id, entity_type),
                ).fetchall()
            snapshot[entity_type] = {
                row["entity_id"]: json.loads(row["payload_json"]) for row in rows
            }
            revisions[entity_type] = {row["entity_id"]: row["revision"] for row in rows}
        return snapshot, revisions

    def _work(self):
        while not self._stopping.is_set():
            run_id = self._queue.get()
            if run_id is None:
                break
            try:
                self._execute(run_id)
            except BaseException as error:
                with self.store._write():
                    row = self.store._db.execute(
                        "SELECT status FROM v2_runs WHERE id=?", (run_id,)
                    ).fetchone()
                    if row and row["status"] == "running":
                        self._set_state_locked(
                            run_id, "failed", phase="failed",
                            error=_execution_error(error), step="close",
                        )
            finally:
                self._raw_inputs.pop(run_id, None)
                self._pending_actions.pop(run_id, None)
                self._tokens.pop(run_id, None)
                self._queue.task_done()

    def _execute(self, run_id):
        action = None
        action_state = None
        with self.store._write():
            row = self.store._db.execute("SELECT status,kind FROM v2_runs WHERE id=?", (run_id,)).fetchone()
            if row is None:
                return
            if row["status"] == "cancelling":
                self._set_state_locked(run_id, "stopped", phase="stopped", step="close")
                return
            pending_action = self._pending_actions.get(run_id)
            if row["status"] == "running" and pending_action is not None:
                action = pending_action
                action_state = "awaiting_handoff" if action["action"] == "handoff_resolve" else "awaiting_confirm"
                owned_row = self.store._db.execute("SELECT * FROM v2_runs WHERE id=?", (run_id,)).fetchone()
            else:
                owned_row = None
            if action is not None:
                pass
            elif row["status"] != "queued":
                return
            else:
                self._set_state_locked(run_id, "running", phase="started", step="plan")
        if action is not None:
            if action["action"] == "handoff_resolve":
                # Handoff resolution only reopens the proposal for a final,
                # revision-checked confirmation.  Keeping this as a separate
                # transition prevents a handoff acknowledgement from writing
                # schedule entities before the user confirms the repaired plan.
                with self.store._write():
                    current = self.store._db.execute(
                        "SELECT status FROM v2_runs WHERE id=?", (run_id,),
                    ).fetchone()
                    if current and current["status"] == "running":
                        self._set_state_locked(
                            run_id, "awaiting_confirm", phase="handoff_resolved",
                            step="deliver",
                        )
                return
            try:
                self._confirm(run_id, owned_row, action)
            except Exception as error:
                with self.store._write():
                    current = self.store._db.execute(
                        "SELECT status FROM v2_runs WHERE id=?", (run_id,),
                    ).fetchone()
                    if current and current["status"] == "running":
                        self._set_state_locked(
                            run_id, action_state, phase="decision_conflict",
                            error={"code": getattr(error, "code", "confirmation_failed")},
                            step="deliver",
                        )
            return
        from workflow import CancelToken
        cancel_token = CancelToken()
        self._tokens[run_id] = cancel_token
        try:
            result, target = self._dispatch(run_id, cancel_token)
            latest = self.get(run_id)
            if latest["status"] == "cancelling" or cancel_token.cancelled:
                target = "stopped"
                result = {"summary": "Run stopped after cancellation", "status": "stopped"}
            with self.store._write():
                current = self.store._db.execute("SELECT status FROM v2_runs WHERE id=?", (run_id,)).fetchone()
                if current and current["status"] == "cancelling":
                    self._set_state_locked(run_id, "stopped", phase="stopped", result=result, step="close")
                elif current and current["status"] == "running":
                    self._set_state_locked(run_id, target, phase=target, result=result,
                                           step="close" if target in _TERMINAL else "deliver")
        except Exception as error:
            with self.store._write():
                current = self.store._db.execute("SELECT status FROM v2_runs WHERE id=?", (run_id,)).fetchone()
                if current and current["status"] == "running":
                    self._set_state_locked(run_id, "failed", phase="failed",
                                           error=_execution_error(error), step="close")
                elif current and current["status"] == "cancelling":
                    self._set_state_locked(run_id, "stopped", phase="stopped", step="close")

    def _emit(self, run_id, step, phase, *, round_no=None, payload=None):
        with self.store._write():
            row = self.store._db.execute("SELECT status FROM v2_runs WHERE id=?", (run_id,)).fetchone()
            if row is None or row["status"] not in {"running", "cancelling"}:
                return
            self._insert_event_locked(run_id, step, phase, "run_engine",
                                      payload or {}, round_no)
            self.store._db.execute(
                "UPDATE v2_runs SET revision=revision+1,current_step=?,updated_at=? WHERE id=?",
                (_event_step(step), now_iso(), run_id),
            )
            self._publish_summary_locked(run_id)

    def _dispatch(self, run_id, cancel_token):
        run = self.get(run_id)
        data = self.get_private_input(run_id)
        snapshot = self._load_json_field(run_id, "snapshot_json")
        if run["kind"] == "weekly_whatif":
            return self._weekly_whatif(run, data, snapshot)
        if run["kind"] == "agent_dispatch":
            from multi_agent_v2 import dispatch_existing_run
            return dispatch_existing_run(run_id, self)
        if run["kind"] == "sandbox_ingest":
            return self._sandbox_ingest(run, data, snapshot, cancel_token)
        if run["kind"] == "group_collab":
            return self._group_collab(run, data, snapshot)
        if run["kind"] == "shadow_evolution":
            return self._shadow_evolution(run, data, snapshot)
        return self._benchmark(run, data, snapshot, cancel_token)

    def _active_policy_parameters(self):
        with self.store._lock:
            pointer = self.store._db.execute(
                "SELECT stable_entity_id FROM v2_policy_pointers WHERE channel='default'"
            ).fetchone()
            if pointer is None:
                return {"version": "baseline", "entityId": None,
                        "parameters": {"queueWarningMarginMin": 0,
                                       "mandatoryQueueInflationMin": 0}}
            row = self.store._db.execute(
                "SELECT payload_json FROM v2_entities WHERE entity_type='policy_version' "
                "AND entity_id=? AND deleted=0", (pointer["stable_entity_id"],)
            ).fetchone()
        payload = json.loads(row["payload_json"]) if row and row["payload_json"] else {}
        parameters = payload.get("candidateParameters", {}) if isinstance(payload, dict) else {}
        return {"version": payload.get("version", pointer["stable_entity_id"]),
                "entityId": pointer["stable_entity_id"],
                "parameters": {"queueWarningMarginMin": parameters.get("queueWarningMarginMin", 0),
                               "mandatoryQueueInflationMin": parameters.get("mandatoryQueueInflationMin", 0)}}

    def get_private_input(self, run_id):
        with self.store._lock:
            row = self.store._db.execute("SELECT input_json FROM v2_runs WHERE id=?", (run_id,)).fetchone()
            data = json.loads(row["input_json"]) if row else {}
        if run_id in self._raw_inputs:
            data["_transientFileBytes"] = self._raw_inputs[run_id]
        return data

    def _load_json_field(self, run_id, field):
        with self.store._lock:
            row = self.store._db.execute(f"SELECT {field} FROM v2_runs WHERE id=?", (run_id,)).fetchone()
            return json.loads(row[field]) if row and row[field] else {}

    def get(self, run_id, *, owner_device_id=None):
        with self.store._lock:
            if owner_device_id is None:
                row = self.store._db.execute("SELECT * FROM v2_runs WHERE id=?", (run_id,)).fetchone()
            else:
                row = self.store._db.execute(
                    "SELECT * FROM v2_runs WHERE id=? AND owner_device_id=?",
                    (run_id, owner_device_id),
                ).fetchone()
            return None if row is None else _row_run(row)

    def events(self, run_id, *, after_seq=0, limit=100, owner_device_id=None):
        if type(after_seq) is not int or after_seq < 0 or type(limit) is not int or not 1 <= limit <= 200:
            raise V2Error("invalid_pagination", "Event pagination is invalid", status=422)
        if owner_device_id is not None and self.get(run_id, owner_device_id=owner_device_id) is None:
            raise V2Error("not_found", "Run not found", status=404)
        with self.store._lock:
            rows = self.store._db.execute(
                "SELECT * FROM v2_run_events WHERE run_id=? AND seq>? ORDER BY seq LIMIT ?",
                (run_id, after_seq, limit + 1),
            ).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        items = [{
            "seq": row["seq"], "eventId": row["event_id"], "step": row["step"],
            "phase": row["phase"], "roundNo": row["round_no"], "actor": row["actor"],
            "payload": json.loads(row["payload_json"]), "createdAt": row["created_at"],
        } for row in rows]
        next_after_seq = items[-1]["seq"] if items else after_seq
        return {"items": items, "afterSeq": after_seq,
                "nextAfterSeq": next_after_seq, "hasMore": has_more}

    def list(self, owner_device_id, *, campus_id=None, kind=None, status=None,
             cursor=None, limit=50):
        if type(limit) is not int or not 1 <= limit <= 100:
            raise V2Error("invalid_pagination", "Run limit must be between 1 and 100", status=422)
        offset = 0
        if cursor:
            try:
                offset = max(0, int(cursor))
            except (ValueError, TypeError):
                raise V2Error("invalid_pagination", "Run cursor is invalid", status=422) from None
        filters, values = ["owner_device_id=?"], [owner_device_id]
        for column, value in (("campus_id", campus_id), ("kind", kind), ("status", status)):
            if value is not None:
                filters.append(f"{column}=?")
                values.append(value)
        with self.store._lock:
            rows = self.store._db.execute(
                "SELECT * FROM v2_runs WHERE " + " AND ".join(filters)
                + " ORDER BY updated_at DESC,id DESC LIMIT ? OFFSET ?",
                (*values, limit + 1, offset),
            ).fetchall()
        has_more = len(rows) > limit
        rows = rows[:limit]
        return {"items": [_row_run(row) for row in rows],
                "nextCursor": str(offset + len(rows)) if has_more else None,
                "hasMore": has_more}

    def patch(self, run_id, owner_device_id, body):
        if not isinstance(body, dict) or set(body) - {
            "expectedRevision", "action", "proposalIds", "decision", "corrections",
            "choice", "expectedRevisions", "round", "observationSamples",
            "recoverySamples",
        }:
            raise V2Error("invalid_action", "Run action fields are invalid", status=422)
        expected = body.get("expectedRevision")
        action = body.get("action")
        if type(expected) is not int or expected < 1:
            raise V2Error("invalid_action", "expectedRevision is required", status=422)
        if action not in {"cancel", "confirm", "reject", "handoff_resolve", "rollback", "observe"}:
            raise V2Error("invalid_action", "Run action is invalid", status=422)
        token = None
        queue_action = False
        immediate_stop = False
        with self.store._write():
            row = self.store._db.execute(
                "SELECT * FROM v2_runs WHERE id=? AND owner_device_id=?",
                (run_id, owner_device_id),
            ).fetchone()
            if row is None:
                raise V2Error("not_found", "Run not found", status=404)
            if row["revision"] != expected:
                raise V2Error("revision_conflict", "Run revision changed", status=409,
                              details={"currentRevision": row["revision"]})
            status = row["status"]
            if status in _TERMINAL:
                raise V2Error("terminal_run", "Terminal Run cannot be changed", status=409)
            if action == "cancel":
                if status not in {"queued", "running", "awaiting_confirm", "awaiting_handoff"}:
                    raise V2Error("invalid_transition", "Run cannot be cancelled from this state", status=409)
                result = None
                if status in {"awaiting_confirm", "awaiting_handoff"}:
                    result = _json_load(row["result_json"], {})
                    if isinstance(result, dict):
                        result["summary"] = "Run proposals were withdrawn"
                        _mark_run_proposals(
                            self.store, owner_device_id, run_id, result,
                            {item.get("proposalId"): "superseded"
                             for item in result.get("proposals", []) if isinstance(item, dict)},
                        )
                self.store._db.execute(
                    "UPDATE v2_runs SET status='cancelling',revision=revision+1,cancel_requested_at=?,"
                    "result_json=COALESCE(?,result_json),"
                    "updated_at=? WHERE id=?",
                    (now_iso(), None if result is None else canonical_json(_safe_result(result)), now_iso(), run_id),
                )
                self._insert_event_locked(run_id, "close", "cancel_requested", owner_device_id,
                                          {"status": "cancelling"})
                self._publish_summary_locked(run_id)
                immediate_stop = status in {"awaiting_confirm", "awaiting_handoff"}
                token = self._tokens.get(run_id)
            elif action == "reject":
                if status not in {"awaiting_confirm", "awaiting_handoff"}:
                    raise V2Error("invalid_transition", "Run is not awaiting a decision", status=409)
                result = _json_load(row["result_json"], {})
                if isinstance(result, dict):
                    result["summary"] = "Run was rejected"
                    _mark_run_proposals(
                        self.store, owner_device_id, run_id, result,
                        {item.get("proposalId"): "rejected"
                         for item in result.get("proposals", []) if isinstance(item, dict)},
                    )
                self._set_state_locked(run_id, "rejected", phase="rejected",
                                       result=result, step="close")
            else:
                expected_status = "awaiting_handoff" if action == "handoff_resolve" else "awaiting_confirm"
                if status != expected_status:
                    raise V2Error("invalid_transition", "Run is not awaiting this decision", status=409)
                if action in {"rollback", "observe"} and row["kind"] != "shadow_evolution":
                    raise V2Error("invalid_action", "Policy observation only applies to shadow evolution", status=422)
                self.store._db.execute(
                    "UPDATE v2_runs SET status='running',revision=revision+1,updated_at=? WHERE id=?",
                    (now_iso(), run_id),
                )
                self._insert_event_locked(run_id, "deliver", "decision_accepted", owner_device_id,
                                          {"action": action})
                self._publish_summary_locked(run_id)
                self._pending_actions[run_id] = dict(body)
                queue_action = True
        if token is not None:
            token.cancel("user_cancelled")
        if immediate_stop:
            with self.store._write():
                current = self.store._db.execute("SELECT status FROM v2_runs WHERE id=?", (run_id,)).fetchone()
                if current and current["status"] == "cancelling":
                    self._set_state_locked(run_id, "stopped", phase="stopped", step="close")
        elif queue_action:
            self._queue.put(run_id)
        return self.get(run_id, owner_device_id=owner_device_id)

    def _weekly_whatif(self, run, data, snapshot):
        self._emit(run["id"], "plan", "weekly_snapshot_loaded",
                   payload={"entityTypes": sorted(snapshot), "campusId": run["campusId"]})
        campus = snapshot.get("campus_v2", {}).get(run["campusId"])
        course_payload = snapshot.get("course_catalog", {}).get(run["campusId"], {})
        if campus is None:
            raise ValueError("campus_v2_missing")
        command_events = _command_event_drafts(
            data.get("commandText"), campus, run["campusId"], run["id"], data.get("startDate"),
        )
        working_snapshot = snapshot
        if command_events:
            working_snapshot = {**snapshot, "unified_event": {
                **snapshot.get("unified_event", {}),
                **{event["id"]: event for event in command_events},
            }}
        schedule = [dict(course) for course in course_payload.get("courses", [])
                    if isinstance(course, dict)]
        for course in schedule:
            course.setdefault("weekdays", [])
            course.setdefault("valid_from", "0001-01-01")
            course.setdefault("valid_to", "9999-12-31")
            course.setdefault("time", 480)
            course.setdefault("end_time", min(1440, course["time"] + 100))
            course.setdefault("place", "")
            course.setdefault("delivery", "offline")
        from schedule_intelligence import analyze_free_windows
        from empirical_estimator import estimate_empirical_duration
        reference = data.get("startDate", date.today().isoformat())
        try:
            selected_date = date.fromisoformat(reference)
        except (ValueError, TypeError):
            raise V2Error("invalid_run", "startDate must use YYYY-MM-DD", status=422) from None
        monday = selected_date - timedelta(days=selected_date.weekday())
        edge_rows = [
            (edge.get("from"), edge.get("to"), edge.get("walkMin", 0))
            for edge in campus.get("edges", []) if isinstance(edge, dict)
        ]
        base_catalog = {"nodes": campus.get("nodes", []), "edges": edge_rows,
                        "schedule": schedule, "tasks": [], "default_buffer": int(data.get("buffer", 0))}
        samples = list(snapshot.get("episodic_sample", {}).values())
        active_policy = self._active_policy_parameters()
        policy_parameters = active_policy["parameters"]
        baseline_days = []
        scenario_days = []
        baseline_windows = []
        scenario_windows = []
        for week_offset in (0, 7):
            analysis = analyze_free_windows(base_catalog, reference_date=(monday + timedelta(days=week_offset)).isoformat())
            baseline_days.extend(analysis["daily_stats"])
            scenario_days.extend(analysis["daily_stats"])
            baseline_windows.extend(analysis["windows"])
            scenario_windows.extend(analysis["windows"])
        baseline_days = [item for item in baseline_days if item["date"] >= reference][:7]
        baseline_windows = [item for item in baseline_windows if item["date"] >= reference]
        baseline_windows = [item for item in baseline_windows if item["date"] <= baseline_days[-1]["date"]] if baseline_days else []
        scenario_days = [dict(item) for item in baseline_days]
        knobs = data.get("counterfactual", {key: data[key] for key in
                      ("snow", "queueSurge", "adHocMeeting", "durationInflation") if key in data})
        if not isinstance(knobs, dict) or set(knobs) - {"snow", "queueSurge", "adHocMeeting", "durationInflation"}:
            raise V2Error("invalid_run", "counterfactual controls are invalid", status=422)
        snow = knobs.get("snow", False)
        surge = knobs.get("queueSurge", False)
        inflation = knobs.get("durationInflation", 0.0)
        if type(snow) is not bool or (type(surge) is not bool and
                (not isinstance(surge, (int, float)) or isinstance(surge, bool) or not 0 <= surge <= 5)):
            raise V2Error("invalid_run", "counterfactual controls are invalid", status=422)
        if not isinstance(inflation, (int, float)) or isinstance(inflation, bool) or not 0 <= inflation <= 2:
            raise V2Error("invalid_run", "durationInflation is invalid", status=422)
        surge_factor = 0.5 if surge is True else float(surge) if surge else 0.0
        for day in scenario_days:
            day["queue_pressure"] = round(surge_factor + (0.25 if snow else 0), 3)
            day["weather"] = "snow" if snow else "normal"
            day["availableMinutes"] = max(0, day["max_window_minutes"] - (20 if snow else 0))
            day["windows"] = [window for window in baseline_windows if window["date"] == day["date"]]
            day["conflictCount"] = sum(1 for window in day["windows"] if window.get("net_minutes", 0) < 0)
            day["peakPressure"] = round(
                min(1.0, (day["class_minutes"] + day["walking_minutes"]) / 720 + day["queue_pressure"]), 3,
            )
        ad_hoc = knobs.get("adHocMeeting")
        if ad_hoc is not None:
            if not isinstance(ad_hoc, dict) or set(ad_hoc) - {"date", "startMin", "endMin", "nodeId"}:
                raise V2Error("invalid_run", "adHocMeeting is invalid", status=422)
            if (ad_hoc.get("date") not in {item["date"] for item in scenario_days}
                    or type(ad_hoc.get("startMin")) is not int
                    or type(ad_hoc.get("endMin")) is not int
                    or not 0 <= ad_hoc["startMin"] < ad_hoc["endMin"] <= 1440):
                raise V2Error("invalid_run", "adHocMeeting interval is invalid", status=422)
            for day in scenario_days:
                if day["date"] == ad_hoc["date"]:
                    overlap = max(0, min(day["max_window_minutes"], ad_hoc["endMin"] - ad_hoc["startMin"]))
                    day["availableMinutes"] = max(0, day["availableMinutes"] - overlap)
                    day["adHocMeeting"] = {"startMin": ad_hoc["startMin"], "endMin": ad_hoc["endMin"]}
        estimates = []
        for event in working_snapshot.get("unified_event", {}).values():
            duration = event.get("durationMin", 0)
            estimate = estimate_empirical_duration(
                campus=campus, samples=samples, mobility_id="walk",
                from_node_id=None, to_node_id=None,
                task_prototype_key=event.get("taskPrototypeKey"),
                baseline_min=(duration + policy_parameters["mandatoryQueueInflationMin"]
                              if event.get("category") == "errand" else duration),
                policy_version=active_policy["version"],
            )
            estimates.append({"eventId": event.get("id"), **estimate})
        self._emit(run["id"], "execute", "round1_draft_created", round_no=1,
                   payload={"proposalCount": len(working_snapshot.get("unified_event", {}))})
        round1, round1_handoff = _schedule_draft(
            working_snapshot, run["campusId"], inflation=0.0,
            days=baseline_days, run_id=run["id"],
            mandatory_queue_inflation_min=policy_parameters["mandatoryQueueInflationMin"],
            queue_warning_margin_min=policy_parameters["queueWarningMarginMin"],
            duration_estimates=estimates)
        self._emit(run["id"], "audit", "round1_audited", round_no=1,
                   payload={"conflictCount": len(round1_handoff)})
        self._emit(run["id"], "rework", "review_rework", round_no=2,
                   payload={"reworkReason": "duration_inflation_and_counterfactual"})
        round2, round2_handoff = _schedule_draft(working_snapshot, run["campusId"],
                                                   inflation=float(inflation), days=scenario_days,
                                                    run_id=run["id"],
                                                    mandatory_queue_inflation_min=policy_parameters["mandatoryQueueInflationMin"],
                                                    queue_warning_margin_min=policy_parameters["queueWarningMarginMin"],
                                                    duration_estimates=estimates)
        cycle_batch = list(data.get("cycleBatch") or [])
        cycle_batch.extend(_command_cycle_batch(data.get("commandText"), command_events, baseline_days))
        cycle_candidates = _cycle_batch_candidates(
            cycle_batch, working_snapshot, run["campusId"], baseline_days, run["id"], snapshot,
        )
        if cycle_candidates:
            round1.extend(cycle_candidates)
            round2.extend(cycle_candidates)
        self._emit(run["id"], "audit", "round2_audited", round_no=2,
                   payload={"conflictCount": len(round2_handoff)})
        diff = _diff_drafts(round1, round2)
        change_by_event = {item["eventId"]: item["changeType"] for item in diff}
        for item in round1:
            item["changeType"] = change_by_event.get(item["eventId"], "unchanged")
        for item in round2:
            item["changeType"] = change_by_event.get(item["eventId"], "unchanged")
        handoff = round1_handoff + round2_handoff
        proposals = [
            {"proposalId": item["proposalId"], "status": "pending",
             "kind": "scheduled_block", "summary": "7-day schedule proposal"}
            for item in round2
        ]
        proposals.extend(
            {"proposalId": item["proposalId"], "status": "pending",
             "kind": "scheduled_block", "summary": "First-round schedule proposal"}
            for item in round1 if item["proposalId"] not in {entry["proposalId"] for entry in proposals}
        )
        target = "awaiting_handoff" if handoff else "awaiting_confirm"
        result = {
            "summary": "Seven-day what-if schedule is ready",
            "days": scenario_days, "baseline": {"days": baseline_days},
            "scenario": {"knobs": knobs, "days": scenario_days},
            "round1": round1, "round2": round2, "changeSummary": diff,
            "selectedRound": "round2", "handoffOptions": handoff[:32],
            "durationEstimate": estimates[:128], "auditCoordinates": handoff[:128],
            "proposals": proposals[:256],
            "newEvents": command_events,
            "cycleBatch": cycle_candidates,
            "activePolicyVersion": active_policy["version"],
            "activePolicyParameters": policy_parameters,
        }
        self._emit(run["id"], "deliver", "draft_delivered",
                   payload={"status": target, "proposalCount": len(proposals)})
        return result, target

    def _sandbox_ingest(self, run, data, snapshot, cancel_token):
        self._emit(run["id"], "execute", "isolated_schedule_parse_started")
        raw = data.pop("_transientFileBytes", None)
        if raw is None:
            raise ValueError("upload_not_available")
        from sandbox_v2 import parse_schedule_in_sandbox
        parsed = parse_schedule_in_sandbox(data["filename"], raw, cancel_token=cancel_token)
        parsed["proposals"] = [
            {"proposalId": _stable_id(run["id"], "course", row["sourceRow"]),
             "status": "pending", "kind": "course_catalog",
             "summary": "Course row ready for review"}
            for row in parsed.get("importable", [])
        ][:256]
        parsed["summary"] = "Schedule import is ready for confirmation"
        self._emit(run["id"], "audit", "schedule_parse_audited",
                   payload={"importableCount": len(parsed.get("importable", [])),
                            "correctionCount": len(parsed.get("needsCorrection", [])),
                            "conflictCount": len(parsed.get("conflicts", []))})
        self._emit(run["id"], "deliver", "import_draft_delivered",
                   payload={"status": "awaiting_confirm"})
        self._save_result(run["id"], parsed)
        return parsed, "awaiting_confirm"

    def _group_collab(self, run, data, snapshot):
        from group_collab import find_anonymous_group_windows
        self._emit(run["id"], "plan", "anonymous_group_windows_started")
        result = find_anonymous_group_windows(data, campus=snapshot.get("campus_v2", {}).get(run["campusId"]))
        best = result.get("best")
        proposals = []
        if best:
            proposal_id = _stable_id(run["id"], "group", best["date"], best["start"])
            result["proposal"] = {**best, "proposalId": proposal_id}
            proposals.append({"proposalId": proposal_id, "status": "pending",
                              "kind": "fixed_appointment", "summary": "Anonymous group window"})
        result["proposals"] = proposals
        result["summary"] = "Anonymous group availability was calculated"
        self._emit(run["id"], "audit", "anonymous_result_audited",
                   payload={"windowCount": len(result.get("windows", []))})
        target = "awaiting_confirm" if best else "succeeded"
        return result, target

    def _shadow_evolution(self, run, data, snapshot):
        self._emit(run["id"], "execute", "shadow_policy_evaluation_started")
        from evolution_v2 import evaluate_observation_window, evaluate_shadow_policy
        samples = list(snapshot.get("episodic_sample", {}).values())
        if data.get("action") in {"observe", "rollback"}:
            active = self._active_policy_parameters()
            policy_entity = active.get("entityId")
            with self.store._lock:
                entity = self.store._db.execute(
                    "SELECT payload_json FROM v2_entities WHERE entity_type='policy_version' AND entity_id=?",
                    (policy_entity,),
                ).fetchone() if policy_entity else None
            active_payload = json.loads(entity["payload_json"]) if entity and entity["payload_json"] else {
                "version": "v1.0.0", "candidateParameters": active["parameters"], "promptAddendum": {}}
            observation_samples = data.get("observationSamples", samples)
            assessment = evaluate_observation_window(
                observation_samples, {"version": active_payload.get("version", active["version"]),
                                      **active["parameters"],
                                      "promptAddendum": active_payload.get("promptAddendum", {})},
                campus=snapshot.get("campus_v2", {}).get(run["campusId"]), reference_samples=samples)
            result = {"summary": "Post-promotion observation window evaluated",
                      "observation": assessment, "observationSamples": observation_samples,
                      "referenceSamples": samples,
                      "activePolicyVersion": active["version"], "checks": [], "proposals": [],
                      "decision": assessment["status"]}
            if assessment["rollbackRecommended"]:
                result["proposals"] = [{"proposalId": _stable_id(run["id"], "observation-rollback"),
                                         "status": "pending", "kind": "policy_version",
                                         "summary": "Degraded observation window requires rollback"}]
            return result, "awaiting_confirm" if result["proposals"] else "succeeded"
        active = self._active_policy_parameters()
        baseline = {"version": active["version"], **active["parameters"]}
        result = evaluate_shadow_policy(samples, candidate=data.get("candidate", baseline),
                                        campus=snapshot.get("campus_v2", {}).get(run["campusId"]),
                                        auto_propose=data.get("autoPropose") is True or "candidate" not in data)
        result["summary"] = "Shadow policy gate completed"
        proposal_id = _stable_id(run["id"], "policy")
        result["proposals"] = ([{"proposalId": proposal_id, "status": "pending",
                                  "kind": "policy_version", "summary": "Policy promotion candidate"}]
                               if all(check["status"] == "pass" for check in result["checks"]) else [])
        result["policyVersion"] = result.get("candidateVersion")
        from sync_v2_protocol import write_run_entity
        candidate_payload = {
            "channel": "default", "status": "candidate", "version": result["candidateVersion"],
            "candidateParameters": result["candidateParameters"],
            "promptAddendum": result.get("promptAddendum", {}),
            "proposalRationale": result.get("proposalRationale"),
            "fixedMetrics": result["fixedMetrics"], "holdoutMetrics": result["holdoutMetrics"],
            "sampleHoldoutMetrics": result.get("sampleHoldoutMetrics", {}),
            "thresholds": result["thresholds"], "checks": result["checks"],
            "integrityHashVerified": result["integrityHashVerified"],
            "integrityHash": result["integrityHash"],
        }
        with self.store._write():
            existing = self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='policy_version' AND entity_id=?",
                (result["candidateVersion"],),
            ).fetchone()
            write_run_entity(self.store, run["ownerDeviceId"], "policy_version",
                             result["candidateVersion"], run["campusId"],
                             candidate_payload,
                             expected_revision=existing["revision"] if existing else 0)
        self._emit(run["id"], "audit", "shadow_gate_completed",
                   payload={"checks": result["checks"]})
        target = "awaiting_confirm" if result["proposals"] else "failed"
        if not result["proposals"]:
            result["decision"] = "rejected"
        return result, target

    def _benchmark(self, run, data, snapshot, cancel_token):
        self._emit(run["id"], "execute", "benchmark_suite_started")
        from benchmark_v2 import run_benchmark_suite
        result = run_benchmark_suite(cancel_token=cancel_token)
        result["summary"] = "Benchmark evidence bundle is ready"
        result["proposals"] = []
        self._emit(run["id"], "audit", "benchmark_evidence_audited",
                   payload={"testCount": len(result.get("tests", []))})
        self._emit(run["id"], "deliver", "benchmark_evidence_delivered",
                   payload={"status": "succeeded"})
        return result, "succeeded"

    def _save_result(self, run_id, result):
        with self.store._write():
            row = self.store._db.execute("SELECT status FROM v2_runs WHERE id=?", (run_id,)).fetchone()
            if row and row["status"] == "running":
                self.store._db.execute("UPDATE v2_runs SET result_json=?,revision=revision+1,updated_at=? WHERE id=?",
                                       (canonical_json(_safe_result(result)), now_iso(), run_id))
                self._publish_summary_locked(run_id)

    def _confirm(self, run_id, row, action):
        result = self._load_json_field(run_id, "result_json")
        kind = row["kind"]
        if action["action"] == "rollback":
            self._rollback_shadow(run_id, row, result, action)
            return
        if action["action"] == "observe":
            if result.get("observation", {}).get("rollbackRecommended"):
                self._rollback_shadow(run_id, row, result, action)
            else:
                self._confirm_shadow(run_id, row, result, action)
            return
        if kind == "weekly_whatif":
            self._confirm_weekly(run_id, row, result, action)
        elif kind == "sandbox_ingest":
            self._confirm_sandbox(run_id, row, result, action)
        elif kind == "group_collab":
            self._confirm_group(run_id, row, result, action)
        elif kind == "shadow_evolution":
            self._confirm_shadow(run_id, row, result, action)
        else:
            raise V2Error("invalid_action", "This Run has no confirmation action", status=409)

    def _confirm_weekly(self, run_id, row, result, action):
        rounds = {"round1": "round1", "round2": "round2"}
        selected_round = action.get("round", result.get("selectedRound", "round2"))
        if selected_round not in rounds:
            raise V2Error("invalid_action", "round must be round1 or round2", status=422)
        allowed_ids = {item["proposalId"] for item in result.get(rounds[selected_round], [])}
        selected_ids = action.get("proposalIds", list(allowed_ids))
        if not isinstance(selected_ids, list) or set(selected_ids) - allowed_ids:
            raise V2Error("invalid_action", "proposalIds do not belong to the selected draft", status=422)
        chosen = [item for item in result[rounds[selected_round]] if item["proposalId"] in set(selected_ids)]
        revisions = self._load_json_field(run_id, "snapshot_revisions_json")
        with self.store._write():
            self._check_revisions(
                row["campus_id"], revisions,
                {"scheduled_block", "unified_event", "rest_rules"},
            )
            selected_event_ids = {item["eventId"] for item in chosen}
            event_receipts = []
            for event in result.get("newEvents", []):
                if event["id"] not in selected_event_ids:
                    continue
                current_event = self.store._db.execute(
                    "SELECT revision FROM v2_entities WHERE entity_type='unified_event' AND entity_id=?",
                    (event["id"],),
                ).fetchone()
                if current_event is None:
                    event_proposal_id = _stable_id(run_id, "event", event["id"])
                    event_payload = {**event, "runId": run_id, "proposalId": event_proposal_id,
                                     "proposalStatus": "applied"}
                    write_run_entity(self.store, row["owner_device_id"], "unified_event",
                                     event["id"], row["campus_id"], event_payload, expected_revision=0)
                    event_receipt = {"eventId": event["id"], "runId": run_id,
                                     "proposalId": event_proposal_id, "status": "applied"}
                    _record_weekly_receipt(self.store, row["owner_device_id"], run_id,
                                           event_proposal_id, event_receipt)
                    event_receipts.append(event_receipt)
            for item in chosen:
                block = item["block"]
                current = self.store._db.execute(
                    "SELECT revision FROM v2_entities WHERE entity_type='scheduled_block' AND entity_id=?",
                    (block["id"],),
                ).fetchone()
                if current:
                    raise V2Error("revision_conflict", "Scheduled block already exists", status=409)
                write_run_entity(self.store, row["owner_device_id"], "scheduled_block",
                                 block["id"], row["campus_id"], block, expected_revision=0)
                block_receipt = {"proposalId": item["proposalId"], "runId": run_id,
                                 "eventId": item["eventId"], "blockId": block["id"],
                                 "status": "applied"}
                _record_weekly_receipt(self.store, row["owner_device_id"], run_id,
                                       item["proposalId"], block_receipt)
                event_receipts.append(block_receipt)
            receipts = event_receipts
            result["receipts"] = receipts
            result["summary"] = "Selected schedule draft was committed"
            first_round_ids = {item["proposalId"] for item in result.get("round1", [])}
            second_round_ids = {item["proposalId"] for item in result.get("round2", [])}
            selected_round_ids = first_round_ids if selected_round == "round1" else second_round_ids
            selected_proposal_ids = {item["proposalId"] for item in chosen}
            _mark_run_proposals(self.store, row["owner_device_id"], run_id, result, {
                item["proposalId"]: (
                    "applied" if item["proposalId"] in selected_proposal_ids
                    else "rejected" if item["proposalId"] in selected_round_ids
                    else "superseded"
                )
                for item in result.get("proposals", []) if isinstance(item, dict)
                and item.get("proposalId")
            })
            self._set_state_locked(run_id, "succeeded", phase="confirmed",
                                   result=result, step="close")

    def _confirm_sandbox(self, run_id, row, result, action):
        expected_revisions = action.get("expectedRevisions")
        if not isinstance(expected_revisions, dict):
            raise V2Error("invalid_action", "expectedRevisions is required", status=422)
        revisions = self._load_json_field(run_id, "snapshot_revisions_json")
        expected_catalog = expected_revisions.get("course_catalog")
        current = revisions.get("course_catalog", {}).get(row["campus_id"], 0)
        if type(expected_catalog) is not int or expected_catalog != current:
            raise V2Error("revision_conflict", "course_catalog revision changed", status=409,
                          details={"expectedRevision": expected_catalog, "currentRevision": current})
        corrections = action.get("corrections", {})
        if not isinstance(corrections, dict):
            raise V2Error("invalid_action", "corrections must be an object", status=422)
        courses = []
        applied_proposals = []
        selected_ids = set(action.get("proposalIds", [item["proposalId"] for item in result.get("proposals", [])]))
        rows = {item["proposalId"]: item for item in result.get("proposals", [])}
        for proposal_id in selected_ids:
            if proposal_id not in rows:
                raise V2Error("invalid_action", "Unknown import proposal", status=422)
            imported = next((item for item in result.get("importable", [])
                             if _stable_id(run_id, "course", item["sourceRow"]) == proposal_id), None)
            if imported is None:
                continue
            course = dict(imported["course"])
            correction = corrections.get(str(imported["sourceRow"]), {})
            if correction:
                if not isinstance(correction, dict) or set(correction) - {"title", "place", "room", "weekdays", "time", "end_time", "valid_from", "valid_to"}:
                    raise V2Error("invalid_action", "Course correction fields are invalid", status=422)
                course.update(correction)
            course["courseId"] = _stable_id(run_id, "course-catalog", imported["sourceRow"])
            courses.append(course)
            applied_proposals.append(proposal_id)
        campus_id = row["campus_id"]
        with self.store._write():
            self._check_revisions(campus_id, revisions, {"course_catalog"})
            existing_row = self.store._db.execute(
                "SELECT revision,payload_json FROM v2_entities WHERE entity_type='course_catalog' AND entity_id=?",
                (campus_id,),
            ).fetchone()
            existing = json.loads(existing_row["payload_json"]) if existing_row else {
                "campusId": campus_id, "termId": "imported", "courses": [],
            }
            existing["courses"] = [*existing.get("courses", []), *courses]
            write_run_entity(self.store, row["owner_device_id"], "course_catalog", campus_id,
                             campus_id, existing, expected_revision=existing_row["revision"] if existing_row else 0)
            result["receipts"] = [{
                "runId": run_id, "proposalId": proposal_id,
                "courseId": course["courseId"], "status": "applied",
            } for proposal_id, course in zip(applied_proposals, courses)]
            result["summary"] = "Confirmed schedule courses were imported"
            _mark_run_proposals(self.store, row["owner_device_id"], run_id, result, {
                item["proposalId"]: (
                    "applied" if item["proposalId"] in applied_proposals else "rejected"
                )
                for item in result.get("proposals", []) if isinstance(item, dict)
                and item.get("proposalId")
            })
            self._set_state_locked(run_id, "succeeded", phase="confirmed", result=result, step="close")

    def _confirm_group(self, run_id, row, result, action):
        from sync_v2_protocol import confirm_fixed_appointment
        proposal_id = (action.get("proposalIds") or [None])[0]
        if not proposal_id or not result.get("proposal") or proposal_id != result["proposal"]["proposalId"]:
            raise V2Error("invalid_action", "A valid group proposalId is required", status=422)
        best = result["proposal"]
        day = best["date"]
        start_min, end_min = best["meeting_start"], best["meeting_end"]
        event_id = _stable_id(run_id, "group-event", proposal_id)
        block_id = _stable_id(run_id, "group-block", proposal_id)
        event = {
            "id": event_id, "title": "小组共同空窗", "category": "fixed",
            "durationMin": end_min - start_min, "priority": "MID",
            "nodeId": best.get("meetingNodeId"), "campusId": row["campus_id"],
            "placeName": best["meetingPlace"],
            "deadlineText": day, "deadlineIso": f"{day}T{end_min // 60:02d}:{end_min % 60:02d}:00",
            "fixedStartMin": start_min, "fixedEndMin": end_min,
            "credential": {"kind": "plain", "code": "", "note": ""},
            "completed": False, "createdAt": now_iso(), "updatedAt": now_iso(),
        }
        block = {
            "id": block_id, "eventId": event_id, "date": day, "gapId": "group",
            "startMin": start_min, "endMin": end_min, "partIndex": 1, "partTotal": 1,
            "status": "placed", "source": "auto", "campusId": row["campus_id"],
            "updatedAt": now_iso(),
        }
        with self.store._write():
            receipt = confirm_fixed_appointment(
                self.store, row["owner_device_id"], run_id=run_id,
                proposal_id=proposal_id, status="accepted", event_payload=event,
                block_payload=block, within_transaction=True,
            )
            result["receipts"] = [receipt]
            result["summary"] = "Group appointment was confirmed"
            _mark_run_proposals(
                self.store, row["owner_device_id"], run_id, result,
                {proposal_id: "accepted"},
            )
            self._set_state_locked(run_id, "succeeded", phase="confirmed", result=result, step="close")

    def _confirm_shadow(self, run_id, row, result, action):
        if result.get("observation"):
            if result["observation"].get("rollbackRecommended"):
                raise V2Error("observation_degraded", "Degraded observation requires rollback", status=409)
            result["summary"] = "Observation window healthy, stable policy retained"
            with self.store._write():
                self._set_state_locked(run_id, "succeeded", phase="observation_healthy", result=result, step="close")
            return
        if not all(check["status"] == "pass" for check in result.get("checks", [])):
            raise V2Error("gate_failed", "Shadow policy did not pass every gate", status=409)
        from sync_v2_protocol import write_run_entity
        proposal_id = result["proposals"][0]["proposalId"]
        version_id = result["candidateVersion"]
        previous_payload = {
            "channel": "default", "status": "stable", "version": "baseline-v1.0.0",
            "candidateParameters": {"queueWarningMarginMin": 0, "mandatoryQueueInflationMin": 0},
            "promptAddendum": {}, "thresholds": result["thresholds"],
        }
        policy = {
            "channel": "default", "status": "stable", "version": version_id,
            "candidateParameters": result["candidateParameters"],
            "promptAddendum": result.get("promptAddendum", {}),
            "proposalRationale": result.get("proposalRationale"),
            "fixedMetrics": result["fixedMetrics"], "holdoutMetrics": result["holdoutMetrics"],
            "sampleHoldoutMetrics": result.get("sampleHoldoutMetrics", {}),
            "thresholds": result["thresholds"], "checks": result["checks"],
            "integrityHashVerified": result["integrityHashVerified"],
            "integrityHash": result["integrityHash"],
        }
        with self.store._write():
            pointer = self.store._db.execute(
                "SELECT stable_entity_id,previous_stable_id,revision FROM v2_policy_pointers WHERE channel='default'"
            ).fetchone()
            if pointer is None:
                write_run_entity(self.store, row["owner_device_id"], "policy_version",
                                 "baseline-v1.0.0", row["campus_id"], previous_payload,
                                 expected_revision=0)
                previous_id = "baseline-v1.0.0"
                pointer = self.store._db.execute(
                    "SELECT stable_entity_id FROM v2_policy_pointers WHERE channel='default'"
                ).fetchone()
            else:
                previous_id = pointer["stable_entity_id"]
            current = self.store._db.execute(
                "SELECT revision FROM v2_entities WHERE entity_type='policy_version' AND entity_id=?",
                (version_id,),
            ).fetchone()
            write_run_entity(self.store, row["owner_device_id"], "policy_version",
                             version_id, row["campus_id"], policy,
                             expected_revision=current["revision"] if current else 0)
            self.store._db.execute(
                "UPDATE v2_policy_pointers SET stable_entity_id=?,previous_stable_id=?,revision=revision+1,updated_at=? "
                "WHERE channel='default'", (version_id, previous_id, now_iso()))
            result["previousStableId"] = previous_id
            result["receipts"] = [{"proposalId": proposal_id, "policyVersion": version_id, "status": "stable"}]
            result["summary"] = "Shadow policy was promoted"
            _mark_run_proposals(self.store, row["owner_device_id"], run_id, result, {proposal_id: "applied"})
            self._set_state_locked(run_id, "succeeded", phase="policy_promoted", result=result, step="close")

    def _rollback_shadow(self, run_id, row, result, action=None):
        from evolution_v2 import evaluate_observation_window
        from sync_v2_protocol import write_run_entity
        action = action or {}
        observation = result.get("observation")
        samples = action.get("observationSamples", result.get("observationSamples", []))
        active = self._active_policy_parameters()
        with self.store._lock:
            current_row = self.store._db.execute(
                "SELECT payload_json FROM v2_entities WHERE entity_type='policy_version' AND entity_id=?",
                (active["entityId"],),
            ).fetchone() if active.get("entityId") else None
        current_policy = json.loads(current_row["payload_json"]) if current_row and current_row["payload_json"] else {
            "version": active["version"], "promptAddendum": {}}
        assessment = observation or evaluate_observation_window(
            samples, {"version": current_policy.get("version", active["version"]),
                     **active["parameters"], "promptAddendum": current_policy.get("promptAddendum", {})},
            reference_samples=[])
        if not assessment.get("rollbackRecommended"):
            raise V2Error("rollback_not_recommended", "Observation window is healthy", status=409)
        with self.store._write():
            pointer = self.store._db.execute(
                "SELECT stable_entity_id,previous_stable_id FROM v2_policy_pointers WHERE channel='default'"
            ).fetchone()
            if pointer is None or not pointer["previous_stable_id"]:
                raise V2Error("rollback_unavailable", "No previous stable policy exists", status=409)
            restored_id = pointer["previous_stable_id"]
            rollback_id = _stable_id(run_id, "rollback", pointer["stable_entity_id"])
            recovery_samples = action.get("recoverySamples", result.get("referenceSamples", []))
            recovery = evaluate_observation_window(
                recovery_samples, {"version": "v1.0.0", "queueWarningMarginMin": 0,
                         "mandatoryQueueInflationMin": 0, "promptAddendum": {}}, reference_samples=[])
            evidence = {"channel": "default", "status": "rolled_back", "version": rollback_id,
                        "rollbackOf": pointer["stable_entity_id"], "restoredPolicyId": restored_id,
                        "observation": assessment, "recoveryMetrics": recovery["metrics"],
                        "checks": result.get("checks", []), "integrityHashVerified": result.get("integrityHashVerified", False),
                        "integrityHash": result.get("integrityHash")}
            if evidence["integrityHash"] is None:
                evidence.pop("integrityHash")
            write_run_entity(self.store, row["owner_device_id"], "policy_version", rollback_id,
                             row["campus_id"], evidence, expected_revision=0)
            self.store._db.execute(
                "UPDATE v2_policy_pointers SET stable_entity_id=?,previous_stable_id=?,revision=revision+1,updated_at=? "
                "WHERE channel='default'", (restored_id, pointer["stable_entity_id"], now_iso()))
            result["observation"] = assessment
            result["rollbackEvidenceId"] = rollback_id
            result["recoveryMetrics"] = recovery["metrics"]
            result["decision"] = "rolled_back"
            result["activePolicyVersion"] = restored_id
            self._set_state_locked(run_id, "succeeded", phase="policy_rolled_back", result=result, step="close")

    def _check_revisions(self, campus_id, revisions, types):
        for entity_type in types:
            expected_entities = revisions.get(entity_type, {})
            if entity_type == "rest_rules":
                current_rows = self.store._db.execute(
                    "SELECT entity_id,revision FROM v2_entities "
                    "WHERE entity_type=? AND (campus_id=? OR campus_id IS NULL) AND deleted=0",
                    (entity_type, campus_id),
                ).fetchall()
            else:
                current_rows = self.store._db.execute(
                    "SELECT entity_id,revision FROM v2_entities "
                    "WHERE entity_type=? AND campus_id=? AND deleted=0",
                    (entity_type, campus_id),
                ).fetchall()
            current_entities = {item["entity_id"]: item["revision"] for item in current_rows}
            for entity_id in set(expected_entities) | set(current_entities):
                expected = expected_entities.get(entity_id, 0)
                current = current_entities.get(entity_id, 0)
                if current != expected:
                    raise V2Error("revision_conflict", "Snapshot revision changed", status=409,
                                  details={"entityType": entity_type, "entityId": entity_id,
                                           "expectedRevision": expected, "currentRevision": current})


def _stable_id(*parts):
    return uuid5(NAMESPACE_URL, ":".join(map(str, parts))).hex


def _summary_text(kind, status, result):
    text = result.get("summary") if isinstance(result, dict) else None
    if isinstance(text, str) and text:
        return text[:2000]
    return f"{kind} {status}"


def _command_event_drafts(command_text, campus, campus_id, run_id, reference):
    if command_text is None:
        return []
    if not isinstance(command_text, str) or not command_text.strip() or len(command_text) > 2000:
        raise V2Error("invalid_run", "commandText is invalid", status=422)
    try:
        start = date.fromisoformat(reference or date.today().isoformat())
    except (TypeError, ValueError):
        raise V2Error("invalid_run", "startDate must use YYYY-MM-DD", status=422) from None
    llm_events = _llm_command_event_drafts(command_text, campus, campus_id, run_id, reference)
    if llm_events is not None:
        return llm_events
    clauses = [item.strip() for item in re.split(r"[,，;；。\n]+|\s+and\s+|以及|然后", command_text, flags=re.I) if item.strip()]
    nodes = [node for node in campus.get("nodes", []) if isinstance(node, dict)]
    weekdays = {"monday": 0, "tuesday": 1, "wednesday": 2, "thursday": 3,
                "friday": 4, "saturday": 5, "sunday": 6,
                "周一": 0, "周二": 1, "周三": 2, "周四": 3, "周五": 4, "周六": 5, "周日": 6}
    result = []
    for rank, clause in enumerate(clauses, 1):
        duration_match = re.search(r"(\d{1,3})\s*(?:min|minutes|分钟|分)", clause, flags=re.I)
        duration = max(5, min(480, int(duration_match.group(1)))) if duration_match else 30
        lowered = clause.lower()
        category = "cycle" if any(word in lowered for word in ("run", "每周", "cycle", "习惯", "跑步")) else "ddl"
        if any(word in lowered for word in ("errand", "取", "买", "办")):
            category = "errand"
        if any(word in lowered for word in ("habit", "习惯")):
            category = "habit"
        deadline = start + timedelta(days=6)
        for label, offset in weekdays.items():
            if label in lowered:
                deadline = start + timedelta(days=(offset - start.weekday()) % 7)
                break
        title = re.sub(r"\b\d{1,3}\s*(?:min|minutes)\b|\d{1,3}\s*(?:分钟|分)", "", clause, flags=re.I).strip(" -")
        title = title[:160] or f"Task {rank}"
        node = next((item for item in nodes if any(token and token.lower() in lowered
                     for token in (item.get("name", ""), item.get("code", "")))), None)
        event_id = _stable_id(run_id, "command-event", rank, title)
        result.append({
            "id": event_id, "title": title, "category": category, "durationMin": duration,
            "priority": "HIGH" if rank == 1 else "MID", "nodeId": node.get("id") if node else None,
            "campusId": campus_id, "placeName": node.get("name", "") if node else "",
            "deadlineText": deadline.isoformat(), "deadlineIso": f"{deadline.isoformat()}T23:59:00",
            "credential": {"kind": "plain", "code": "", "note": ""}, "completed": False,
            "orderRank": rank, "createdAt": now_iso(), "updatedAt": now_iso(),
        })
    return result[:32]


def _command_cycle_batch(command_text, events, days):
    if not isinstance(command_text, str):
        return []
    lowered = command_text.lower()
    match = re.search(r"(\d+|one|two|three|four|five|six|seven)\s*(?:times?\s*(?:this\s+week|a\s+week|per\s+week)|次(?:每周|本周|一周)?)", lowered)
    if not match:
        return []
    count = match.group(1)
    times = int(count) if count.isdigit() else {"one": 1, "two": 2, "three": 3, "four": 4,
                                                "five": 5, "six": 6, "seven": 7}[count]
    times = max(1, min(7, times))
    start = min(date.fromisoformat(item["date"]) for item in days)
    end = max(date.fromisoformat(item["date"]) for item in days)
    preference = "evening" if any(term in lowered for term in ("evening", "night", "晚上", "晚间")) else "daytime"
    return [{"eventId": event["id"], "range": {"from": start.isoformat(), "to": end.isoformat()},
             "weekdays": [1, 2, 3, 4, 5, 6, 7], "timesPerWeek": times,
             "timePref": preference, "anchorSameTime": True}
            for event in events if event.get("category") in {"cycle", "habit"}]


def _llm_command_event_drafts(command_text, campus, campus_id, run_id, reference):
    if not (os.getenv("CAMPUS_LLM_URL", "").strip() and os.getenv("CAMPUS_LLM_MODEL", "").strip()):
        return None
    try:
        draft, _metadata = request_chat_json(
            "Return JSON with an events array. Each event must have title, category, durationMin, nodeId, deadlineText, orderRank."
            " Categories are ddl, errand, cycle, habit. Do not include credentials or source text.",
            {"commandText": command_text, "campus": [{"id": node.get("id"), "name": node.get("name"), "code": node.get("code")}
                                                       for node in campus.get("nodes", []) if isinstance(node, dict)],
             "campusId": campus_id, "referenceDate": reference}, max_tokens=768,
        )
        events = draft.get("events")
        if not isinstance(events, list):
            return None
        result = []
        for rank, item in enumerate(events[:32], 1):
            if not isinstance(item, dict):
                continue
            title = item.get("title")
            category = item.get("category")
            if not isinstance(title, str) or not title.strip() or category not in {"ddl", "errand", "cycle", "habit"}:
                continue
            duration = item.get("durationMin", 30)
            if isinstance(duration, bool) or not isinstance(duration, (int, float)) or not 1 <= duration <= 480:
                continue
            node_id = item.get("nodeId")
            node = next((node for node in campus.get("nodes", []) if isinstance(node, dict) and node.get("id") == node_id), None)
            deadline = item.get("deadlineText")
            try:
                deadline_date = date.fromisoformat(deadline) if isinstance(deadline, str) else date.fromisoformat(reference or date.today().isoformat())
            except ValueError:
                deadline_date = date.fromisoformat(reference or date.today().isoformat()) + timedelta(days=6)
            event_id = _stable_id(run_id, "command-event", rank, title.strip())
            result.append({"id": event_id, "title": title.strip()[:160], "category": category,
                           "durationMin": int(duration), "priority": "HIGH" if rank == 1 else "MID",
                           "nodeId": node_id if node else None, "campusId": campus_id,
                           "placeName": node.get("name", "") if node else "",
                           "deadlineText": deadline_date.isoformat(), "deadlineIso": f"{deadline_date.isoformat()}T23:59:00",
                           "credential": {"kind": "plain", "code": "", "note": ""}, "completed": False,
                           "orderRank": rank, "createdAt": now_iso(), "updatedAt": now_iso()})
        return result or None
    except (OSError, TimeoutError, ValueError, TypeError, KeyError, IndexError):
        return None


def _cycle_batch_candidates(cycle_batch, snapshot, campus_id, days, run_id, full_snapshot=None):
    if cycle_batch is None:
        return []
    if not isinstance(cycle_batch, list) or len(cycle_batch) > 32:
        raise V2Error("invalid_run", "cycleBatch is invalid", status=422)
    events = snapshot.get("unified_event", {})
    full_snapshot = full_snapshot or snapshot
    schedule = [course for course in full_snapshot.get("course_catalog", {}).get(campus_id, {}).get("courses", [])
                if isinstance(course, dict)]
    blocks = [block for block in full_snapshot.get("scheduled_block", {}).values()
              if isinstance(block, dict) and block.get("status", "placed") in {"placed", "done"}]
    occupied = {}
    for day in days:
        current = date.fromisoformat(day["date"])
        ranges = []
        for course in schedule:
            if current.isoweekday() in course.get("weekdays", []):
                if course.get("valid_from", "0001-01-01") <= day["date"] <= course.get("valid_to", "9999-12-31"):
                    ranges.append((int(course.get("time", 0)), int(course.get("end_time", 1440))))
        for block in blocks:
            if block.get("date") == day["date"]:
                ranges.append((int(block.get("startMin", 0)), int(block.get("endMin", 0))))
        occupied[day["date"]] = ranges
    result = []
    dates = {item["date"]: item for item in days}
    for item in cycle_batch:
        if not isinstance(item, dict) or set(item) - {"eventId", "range", "weekdays", "timesPerWeek", "timePref", "anchorSameTime"}:
            raise V2Error("invalid_run", "cycleBatch item is invalid", status=422)
        event = events.get(item.get("eventId"))
        if event is None or event.get("completed") or event.get("category") not in {"cycle", "habit"}:
            continue
        interval = item.get("range") or {}
        if not isinstance(interval, dict) or set(interval) - {"from", "to"}:
            raise V2Error("invalid_run", "cycleBatch range is invalid", status=422)
        try:
            first = date.fromisoformat(interval.get("from"))
            last = date.fromisoformat(interval.get("to"))
        except (TypeError, ValueError):
            raise V2Error("invalid_run", "cycleBatch range is invalid", status=422) from None
        weekdays = item.get("weekdays", [])
        if not isinstance(weekdays, list) or any(type(value) is not int or not 1 <= value <= 7 for value in weekdays):
            raise V2Error("invalid_run", "cycleBatch weekdays are invalid", status=422)
        times = item.get("timesPerWeek", len(weekdays) or 1)
        if type(times) is not int or not 1 <= times <= 7:
            raise V2Error("invalid_run", "cycleBatch timesPerWeek is invalid", status=422)
        if item.get("timePref", "") not in {"morning", "daytime", "evening", "night", ""}:
            raise V2Error("invalid_run", "cycleBatch timePref is invalid", status=422)
        if "anchorSameTime" in item and type(item["anchorSameTime"]) is not bool:
            raise V2Error("invalid_run", "cycleBatch anchorSameTime is invalid", status=422)
        preferred = 1080 if item.get("timePref") in {"evening", "night"} else 600
        anchors = [block.get("startMin") for block in blocks if block.get("eventId") == event["id"]]
        if item.get("anchorSameTime") and anchors:
            preferred = anchors[0]
        by_week = {}
        for day in sorted(dates.values(), key=lambda value: value["date"]):
            current = date.fromisoformat(day["date"])
            if not first <= current <= last or (weekdays and current.isoweekday() not in weekdays):
                continue
            week_key = current.isocalendar()[:2]
            if by_week.get(week_key, 0) >= times:
                continue
            duration = max(1, int(event.get("durationMin", 30)))
            windows = day.get("windows") or [{"start": 480, "end": 1290}]
            candidate_starts = []
            for window in windows:
                lower = max(480, int(window.get("start", 480)))
                upper = min(1290, int(window.get("end", 1290)))
                if upper - lower < duration:
                    continue
                tier = window.get("tier", "deep")
                candidate_starts.extend((value, tier, upper) for value in range(lower, upper - duration + 1, 30))
            tier_rank = {"deep": 0, "steady": 1, "light": 2, "micro": 3}
            candidate_starts.sort(key=lambda candidate: (tier_rank.get(candidate[1], 2),
                                                          abs(candidate[0] - preferred), candidate[0]))
            chosen = next(((value, tier) for value, tier, upper in candidate_starts
                           if value + duration <= upper and value + duration <= 1290
                           and not (value < 810 and value + duration > 720)
                           and not any(value < end and value + duration > begin
                                       for begin, end in occupied[day["date"]])), None)
            if chosen is None:
                continue
            start, selected_tier = chosen
            proposal_id = _stable_id(run_id, "cycle", event["id"], day["date"], start)
            block = {"id": _stable_id("block", proposal_id), "eventId": event["id"],
                     "date": day["date"], "gapId": f"{day['date']}-{start}",
                     "startMin": start, "endMin": start + duration, "partIndex": 1, "partTotal": 1,
                     "status": "placed", "source": "auto", "campusId": campus_id,
                     "updatedAt": now_iso(), "proposalId": proposal_id, "runId": run_id,
                     "cycle": True, "scheduleTier": selected_tier}
            result.append({"proposalId": proposal_id, "eventId": event["id"], "changeType": "added", "block": block})
            occupied[day["date"]].append((start, start + duration))
            by_week[week_key] = by_week.get(week_key, 0) + 1
    return result[:128]


def _record_proposal_status(store, device_id, run_id, proposal_id, status):
    receipt = {"runId": run_id, "proposalId": proposal_id, "status": status}
    request_hash = _sha(receipt)
    prior = store._db.execute(
        "SELECT 1 FROM v2_proposal_receipts "
        "WHERE device_id=? AND run_id=? AND proposal_id=? AND status=?",
        (device_id, run_id, proposal_id, status),
    ).fetchone()
    if prior is None:
        store._db.execute(
            "INSERT INTO v2_proposal_receipts VALUES(?,?,?,?,?,?,?)",
            (device_id, run_id, proposal_id, status, request_hash,
             canonical_json(receipt), now_iso()),
        )


def _mark_run_proposals(store, device_id, run_id, result, statuses):
    proposals = result.get("proposals", [])
    if not isinstance(proposals, list):
        return
    for proposal in proposals:
        if not isinstance(proposal, dict):
            continue
        proposal_id = proposal.get("proposalId")
        status = statuses.get(proposal_id)
        if status not in {"accepted", "rejected", "applied", "superseded"}:
            continue
        proposal["status"] = status
        _record_proposal_status(store, device_id, run_id, proposal_id, status)


def _record_weekly_receipt(store, device_id, run_id, proposal_id, receipt):
    request_hash = _sha({"runId": run_id, "proposalId": proposal_id, "receipt": receipt})
    prior = store._db.execute(
        "SELECT 1 FROM v2_proposal_receipts "
        "WHERE device_id=? AND run_id=? AND proposal_id=? AND status='applied'",
        (device_id, run_id, proposal_id),
    ).fetchone()
    if prior is None:
        store._db.execute(
            "INSERT INTO v2_proposal_receipts VALUES(?,?,?,?,?,?,?)",
            (device_id, run_id, proposal_id, "applied", request_hash,
             canonical_json(receipt), now_iso()),
        )


def _schedule_draft(snapshot, campus_id, *, inflation, days, run_id,
                    mandatory_queue_inflation_min=0, queue_warning_margin_min=0,
                    duration_estimates=None):
    courses = [course for course in snapshot.get("course_catalog", {}).get(campus_id, {}).get("courses", [])
               if isinstance(course, dict)]
    busy = {}
    for course in courses:
        for day in days:
            if day["date"] in {day.get("date")} and date.fromisoformat(day["date"]).isoweekday() in course.get("weekdays", []):
                start = int(course.get("time", 0))
                end = int(course.get("end_time", min(1440, start + 100)))
                busy.setdefault(day["date"], []).append((start, end, course.get("courseId", "course")))
    for block in snapshot.get("scheduled_block", {}).values():
        if block.get("status", "placed") == "placed":
            busy.setdefault(block.get("date"), []).append(
                (block.get("startMin", 0), block.get("endMin", 0), block.get("id", "block")))

    def clock_minute(value):
        if not isinstance(value, str) or not re.fullmatch(r"(?:[01]\d|2[0-3]):[0-5]\d", value):
            return None
        hours, minutes = value.split(":")
        return int(hours) * 60 + int(minutes)

    rules_by_id = snapshot.get("rest_rules", {})
    rest_rules = rules_by_id.get(campus_id)
    if rest_rules is None:
        rest_rules = next((item for item in rules_by_id.values()
                           if item.get("campusId") == campus_id), None)
    if rest_rules is None and len(rules_by_id) == 1:
        rest_rules = next(iter(rules_by_id.values()))
    rest_rules = rest_rules or {
        "pressure": "balanced", "lunchStart": "12:00", "lunchEnd": "13:15",
        "quietStart": "23:00", "quietEnd": "06:30", "maxConsecutiveBlocks": 3,
    }
    global_weekdays = rest_rules.get("weekdays", list(range(1, 8)))
    lunch_weekdays = rest_rules.get("lunchWeekdays", global_weekdays)
    quiet_weekdays = rest_rules.get("quietWeekdays", global_weekdays)
    lunch_start = clock_minute(rest_rules.get("lunchStart"))
    lunch_end = clock_minute(rest_rules.get("lunchEnd"))
    if (lunch_start is not None and lunch_end is not None
            and lunch_start >= 600 and 1 <= lunch_end <= 419 and lunch_end <= lunch_start):
        lunch_end += 720
    quiet_start = clock_minute(rest_rules.get("quietStart"))
    quiet_end = clock_minute(rest_rules.get("quietEnd"))
    max_consecutive = rest_rules.get("maxConsecutiveBlocks", 3)
    if type(max_consecutive) is not int or not 1 <= max_consecutive <= 8:
        max_consecutive = 3

    for day in days:
        day_date = day["date"]
        weekday = date.fromisoformat(day_date).isoweekday()
        if (lunch_start is not None and lunch_end is not None and lunch_end > lunch_start
                and weekday in lunch_weekdays):
            busy.setdefault(day_date, []).append((lunch_start, lunch_end, "lunch"))
        if quiet_start is not None and quiet_end is not None:
            if quiet_start < quiet_end and weekday in quiet_weekdays:
                busy.setdefault(day_date, []).append((quiet_start, quiet_end, "quiet"))
            elif quiet_start > quiet_end:
                if weekday in quiet_weekdays:
                    busy.setdefault(day_date, []).append((quiet_start, 1440, "quiet"))
                previous_weekday = (weekday - 2) % 7 + 1
                if previous_weekday in quiet_weekdays:
                    busy.setdefault(day_date, []).append((0, quiet_end, "quiet"))
        meeting = day.get("adHocMeeting")
        if (isinstance(meeting, dict) and type(meeting.get("startMin")) is int
                and type(meeting.get("endMin")) is int
                and 0 <= meeting["startMin"] < meeting["endMin"] <= 1440):
            busy.setdefault(day_date, []).append(
                (meeting["startMin"], meeting["endMin"], "adHocMeeting"))

    events = [event for event in snapshot.get("unified_event", {}).values()
              if not event.get("completed") and event.get("category") not in {"fixed"}]
    events.sort(key=lambda item: (item.get("orderRank", 1_000_000),
                                  {"HIGH": 0, "MID": 1, "LOW": 2}.get(item.get("priority"), 1),
                                  item.get("deadlineText") or "9999", item.get("id", "")))
    blocks, handoff = [], []
    estimate_by_event = {item.get("eventId"): item for item in duration_estimates or []
                         if isinstance(item, dict)}
    planned_counts, planned_ends = {}, {}
    for event in events[:64]:
        estimate = estimate_by_event.get(event.get("id"), {})
        estimated_duration = estimate.get("p80Min")
        duration = (max(1, int(round(estimated_duration))) if isinstance(estimated_duration, (int, float))
                    and not isinstance(estimated_duration, bool)
                    else max(1, int(round(event.get("durationMin", 30) * (1 + inflation)))))
        if event.get("category") == "errand" and estimated_duration is None:
            duration += max(0, int(mandatory_queue_inflation_min))
        placed = None
        for day in days:
            day_date = day["date"]
            intervals = sorted(busy.get(day_date, []))
            cursor = max(480, int(day.get("max_window_minutes", 600) and 480))
            if event.get("category") == "errand":
                cursor += max(0, int(queue_warning_margin_min))
            previous_count = planned_counts.get(day_date, 0)
            previous_end = planned_ends.get(day_date)
            if previous_count >= max_consecutive and previous_end is not None:
                cursor = max(cursor, previous_end + 15)
            for start, end, _ in intervals:
                if start - cursor >= duration:
                    placed = (day_date, cursor, cursor + duration)
                    break
                cursor = max(cursor, end)
            if placed is None and 1290 - cursor >= duration:
                placed = (day_date, cursor, cursor + duration)
            if placed:
                break
        if placed is None:
            handoff.append({"eventId": event.get("id"), "reasonCode": "no_feasible_window",
                            "durationMin": duration})
            continue
        day_date, start, end = placed
        busy.setdefault(day_date, []).append((start, end, event.get("id", "event")))
        previous_count = planned_counts.get(day_date, 0)
        previous_end = planned_ends.get(day_date)
        if previous_end is not None and start - previous_end >= 15:
            previous_count = 0
        if previous_count >= max_consecutive:
            previous_count = 0
        planned_counts[day_date] = previous_count + 1
        planned_ends[day_date] = end
        proposal_id = _stable_id(run_id, "scheduled", event.get("id"), day_date, start)
        block = {
            "id": _stable_id("block", proposal_id), "eventId": event.get("id"),
            "date": day_date, "gapId": f"{day_date}-{start}",
            "startMin": start, "endMin": end, "partIndex": 1, "partTotal": 1,
            "status": "placed", "source": "auto", "campusId": campus_id,
            "updatedAt": now_iso(), "proposalId": proposal_id, "runId": run_id,
        }
        blocks.append({"proposalId": proposal_id, "eventId": event.get("id"),
                       "changeType": "added", "block": block})
    return blocks, handoff


def _diff_drafts(round1, round2):
    first = {item["eventId"]: item for item in round1}
    second = {item["eventId"]: item for item in round2}
    changes = []
    for event_id in sorted(set(first) | set(second)):
        left, right = first.get(event_id), second.get(event_id)
        if left and right:
            same = left["block"]["date"] == right["block"]["date"] and left["block"]["startMin"] == right["block"]["startMin"]
            change = "unchanged" if same else "moved"
        else:
            change = "removed" if left else "added"
        changes.append({"eventId": event_id, "changeType": change,
                        "round1": left["block"] if left else None,
                        "round2": right["block"] if right else None})
    return changes

