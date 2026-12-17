"""Authenticated FastAPI routes for LAN pairing and incremental sync."""

import base64
import io
import json
import re
import hmac
import ipaddress
import inspect
from pathlib import Path
import sys
from datetime import datetime, timezone
from threading import Event, Lock, Thread
from uuid import uuid4
from urllib.parse import urlsplit
from typing import Annotated
from typing import Literal

from fastapi import Depends, FastAPI, Header, HTTPException, Query, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from pydantic import BaseModel, ConfigDict, Field
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.concurrency import run_in_threadpool

from errand_inbox import export_blocks_ics, export_trip_ics, parse_notice_draft
from group_collab import find_errand_helpers, find_group_windows
from intent import interpret, redact_secrets
from roles import list_skills
from mobility import compute_campus_topology, list_mobility_profiles, suggest_bike_recovery
from sandbox import sandbox_policy_summary
from campus_data import (apply_campus_data, apply_schedule_entries, campus_revision,
                         list_presets, load_preset, parse_campus_payload)
from schedule_intelligence import (build_schedule_overview, list_timetable_templates,
                                   parse_schedule_draft)
from study_planner import plan_long_task_chunks
from sync_protocol import MAX_CHANGES_PER_PUSH, MAX_PUSH_BYTES, validate_change
from sync_v2_protocol import (
    ENTITY_TYPES, RUN_KINDS, RUN_STATUSES, V2Error, _authorization_row, get_v2_sync,
    list_v2_history, push_v2_sync, resolve_v2_conflict, rollback_v2_history, validate_v2_envelope,
)
from timeline import build_timeline, route_metrics
from workflow import CancelToken, run_trip
from building_workshop import generate_building_style


class _SyncBodySizeLimitMiddleware:
    """Bound sync API request bodies before FastAPI parses their JSON."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if (
            scope["type"] != "http"
            or scope["method"] not in {"POST", "PUT", "PATCH", "DELETE"}
            or not scope["path"].startswith(("/sync/", "/api/v2/", "/pair/", "/intent/", "/trips/", "/operations/", "/web/"))
        ):
            await self.app(scope, receive, send)
            return

        run_upload = scope["method"] == "POST" and scope["path"] == "/api/v2/runs"
        body_limit = 6 * 1024 * 1024 if run_upload else MAX_PUSH_BYTES
        limit_text = str(body_limit).encode("ascii")
        for name, value in scope.get("headers", ()):
            if name.lower() == b"content-length" and value.isdigit():
                length_text = value.lstrip(b"0") or b"0"
                if (
                    len(length_text) > len(limit_text)
                    or (len(length_text) == len(limit_text) and length_text > limit_text)
                ):
                    await self._reject_too_large(send, v2=scope["path"].startswith("/api/v2/"))
                    return

        body = bytearray()
        disconnected = False
        while True:
            message = await receive()
            if message["type"] == "http.disconnect":
                disconnected = True
                break
            chunk = message.get("body", b"")
            if len(body) + len(chunk) > body_limit:
                await self._reject_too_large(send, v2=scope["path"].startswith("/api/v2/"))
                return
            body.extend(chunk)
            if not message.get("more_body", False):
                break

        replay_body = not disconnected

        async def replay_receive():
            nonlocal replay_body
            if replay_body:
                replay_body = False
                return {"type": "http.request", "body": bytes(body), "more_body": False}
            if disconnected:
                return {"type": "http.disconnect"}
            return await receive()

        await self.app(scope, replay_receive, send)

    @staticmethod
    async def _reject_too_large(send, *, v2=False):
        response_body = (
            b'{"error":{"code":"request_too_large","message":"request body exceeds size limit","details":{}}}'
            if v2 else b'{"detail":"request body exceeds size limit"}'
        )
        await send({
            "type": "http.response.start",
            "status": 413,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(response_body)).encode("ascii")),
                (b"connection", b"close"),
            ],
        })
        await send({
            "type": "http.response.body",
            "body": response_body,
            "more_body": False,
        })


class PairRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    code: str = Field(min_length=16, max_length=128)
    device_name: str = Field(min_length=1, max_length=60)


class PushRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    changes: list[dict] = Field(max_length=MAX_CHANGES_PER_PUSH)


class IntentRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    text: str = Field(min_length=1, max_length=600)


class ConflictResolutionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    choice: Literal["keep_current", "keep_incoming"]


class PlanRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    expected_revision: int = Field(ge=0)
    wait: bool = False
    mode: Literal["rules", "llm-role"] = "rules"


class CancelRequest(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    expected_revision: int | None = Field(default=None, ge=0)


class WebJson(BaseModel):
    model_config = ConfigDict(extra="forbid")


class BootstrapRequest(WebJson):
    ticket: str = Field(min_length=1, max_length=256)


class DeviceSessionRequest(WebJson):
    token: str = Field(min_length=1, max_length=256)


class IntentWebRequest(WebJson):
    text: str = Field(min_length=1, max_length=600)


class TripWebRequest(WebJson):
    date: str
    start: str
    now: int = Field(ge=0, le=1439)
    required: list[str]
    optional: list[str]
    goal: str
    class_time: int = Field(ge=0, le=1439)
    buffer: int = Field(default=10, ge=0, le=1439)


class ProgressWebRequest(WebJson):
    expected_revision: int = Field(ge=0)
    place: str
    now: int = Field(ge=0, le=1439)
    done: list[str] = []
    skipped: list[str] = Field(default_factory=list)
    queues: dict[str, int] = {}
    mode: Literal["rules", "llm-role"] = "rules"


class ReplanWebRequest(WebJson):
    expected_revision: int = Field(ge=0)
    mode: Literal["rules", "llm-role"] = "rules"
    fault: Literal["omit_queue"] | None = None
    wait: bool = False


class CloseWebRequest(WebJson):
    expected_revision: int = Field(ge=0)
    carry: list[str] = []


class PresetWebRequest(WebJson):
    preset_id: str
    expected_revision: int = Field(ge=0)


class ImportWebRequest(WebJson):
    fmt: Literal["json", "csv"]
    content: str = Field(min_length=1, max_length=MAX_PUSH_BYTES)
    expected_revision: int = Field(ge=0)


class ScheduleParseWebRequest(WebJson):
    content: str = Field(min_length=1, max_length=MAX_PUSH_BYTES)
    fmt: Literal["auto", "text", "csv", "ics", "json", "xlsx"] = "auto"
    template_id: str = "jlu_standard"
    valid_from: str | None = None
    valid_to: str | None = None
    term_start: str | None = None
    use_llm: bool | None = None


class ScheduleApplyWebRequest(WebJson):
    courses: list[dict]
    expected_revision: int = Field(ge=0)


class MobilityWebRequest(WebJson):
    mode: str
    blocked_edges: list[tuple[str, str]] = Field(default_factory=list)


class NoticeParseWebRequest(WebJson):
    text: str = Field(min_length=1, max_length=4000)
    use_llm: bool | None = None


class NoticeApplyWebRequest(WebJson):
    kind: Literal["parcel", "course"]
    title: str = Field(min_length=1, max_length=160)
    place: str = Field(min_length=1, max_length=200)
    code: str = Field(default="", max_length=40)
    due_date: str = ""
    due_time: int | None = Field(default=None, ge=0, le=1440, strict=True)
    service: int = Field(default=5, ge=1, le=1440, strict=True)
    source_text: str = Field(default="", max_length=4000)


class CalendarExportWebRequest(WebJson):
    blocks: list[dict]
    calendar_name: str = Field(default="时隙协议学习日程", min_length=1, max_length=120)
    alarm_minutes: int = Field(default=5, ge=0, le=1440, strict=True)


class PeerScheduleWebRequest(WebJson):
    name: str = Field(min_length=1, max_length=120)
    peer_id: str | None = Field(default=None, max_length=120)
    courses: list[dict] | None = None
    raw_text: str | None = Field(default=None, max_length=MAX_PUSH_BYTES)
    template_id: str = "jlu_standard"


class GroupAnalyzeWebRequest(WebJson):
    peer_ids: list[str] | None = None
    reference_date: str | None = None
    min_minutes: int = Field(default=30, ge=0, le=1440, strict=True)
    purpose: Literal["any", "meal", "study"] = "any"
    task_place: str | None = Field(default=None, max_length=200)
    weekday: int | None = Field(default=None, ge=1, le=7, strict=True)


class LongTaskWebRequest(WebJson):
    title: str = Field(min_length=1, max_length=160)
    place: str = Field(min_length=1, max_length=200)
    total_minutes: int = Field(ge=20, le=600, strict=True)
    due_date: str
    chunk_min: int = Field(default=30, ge=15, le=180, strict=True)
    chunk_max: int = Field(default=60, ge=15, le=180, strict=True)
    priority: int = Field(default=2, ge=0, le=1000, strict=True)


def create_sync_app(store, pairing_registry, intent_handler=None, trip_runner=None, *,
                    run_engine=None, web_dir=None, console_dir=None, runtime_info=None,
                    llm_gateway=None):
    """Create an API app bound to one desktop Store and pairing registry."""
    runtime_info = dict(runtime_info or {})
    app = FastAPI(
        title="时隙协议 SLOTGRID 双端同步服务",
        version="1.0",
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
    )
    app.add_middleware(_SyncBodySizeLimitMiddleware)
    from starlette.middleware.base import BaseHTTPMiddleware

    class _SecurityHeaders(BaseHTTPMiddleware):
        async def dispatch(self, request, call_next):
            response = await call_next(request)
            response.headers.setdefault("X-Content-Type-Options", "nosniff")
            response.headers.setdefault("Referrer-Policy", "no-referrer")
            if request.url.path.startswith(("/slotgrid/", "/console", "/console/")):
                response.headers.setdefault(
                    "Content-Security-Policy",
                    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
                    "img-src 'self' data:; connect-src 'self'; object-src 'none'; "
                    "base-uri 'none'; frame-ancestors 'none'",
                )
            elif request.url.path == "/" or request.url.path.startswith("/legacy/"):
                response.headers.setdefault(
                    "Content-Security-Policy",
                    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; "
                    "connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
                )
            return response

    app.add_middleware(_SecurityHeaders)

    @app.exception_handler(StarletteHTTPException)
    async def api_http_error(request: Request, error: StarletteHTTPException):
        if request.url.path.startswith("/api/v2/"):
            code = {401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 413: "request_too_large", 422: "invalid_request"}.get(error.status_code, "request_failed")
            message = error.detail if isinstance(error.detail, str) else "V2 请求未能完成"
            return JSONResponse(status_code=error.status_code, content={
                "error": {"code": code, "message": message, "details": {}},
            }, headers=error.headers)
        return JSONResponse(status_code=error.status_code, content={"detail": error.detail}, headers=error.headers)

    @app.exception_handler(RequestValidationError)
    async def request_validation_error(request: Request, error: RequestValidationError):
        if request.url.path.startswith("/api/v2/"):
            return JSONResponse(status_code=422, content={
                "error": {"code": "invalid_request", "message": "V2 请求参数无效", "details": {"errors": jsonable_encoder(error.errors())}},
            })
        return JSONResponse(status_code=422, content={"detail": jsonable_encoder(error.errors())})

    workbench_root = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent)) / "web_workbench"
    slotgrid_root = Path(web_dir).resolve() if web_dir is not None else workbench_root / "slotgrid"
    console_root = Path(console_dir).resolve() if console_dir is not None else Path(__file__).resolve().parent / "web_console"
    intent_handler = intent_handler or interpret
    trip_runner = trip_runner or run_trip
    if run_engine is None:
        from run_engine import RunEngine
        run_engine = RunEngine(store)
    app.state.run_engine = run_engine
    if llm_gateway is None:
        from llm_gateway import LLMGateway
        llm_gateway = LLMGateway()
    app.state.llm_gateway = llm_gateway
    @app.on_event("shutdown")
    def stop_run_engine():
        run_engine.stop()
    operations = {}
    active_trips = {}
    operations_lock = Lock()
    planning_serial = Lock()

    def launch(operation):
        def run():
            try:
                options = {"cancel_token": operation["token"]}
                if operation.get("fault") is not None and "fault" in inspect.signature(trip_runner).parameters:
                    options["fault"] = operation["fault"]
                if operation["mode"] != "rules":
                    options["mode"] = operation["mode"]
                with planning_serial:
                    result = trip_runner(store, operation["trip_id"], **options)
                with operations_lock:
                    operation["result"] = result
                    operation["status"] = result.get("status", "handoff")
                    current = store.snapshot(operation["trip_id"])
                    operation["stale_revision"] = current["closed"] or current["revision"] != operation["revision"]
            except Exception as error:
                with operations_lock:
                    operation["result"] = {"status": "handoff", "reason": str(error)}
                    operation["status"] = "handoff"
            finally:
                with operations_lock:
                    active_trips.pop(operation["trip_id"], None)
                operation["done"].set()
        Thread(target=run, daemon=True).start()

    def operation_view(operation):
        return {key: operation.get(key) for key in ("operation_id", "trip_id", "revision", "status", "stale_revision", "result")}

    def authenticated_device(
        authorization: Annotated[str | None, Header()] = None,
    ):
        scheme, separator, token = (authorization or "").partition(" ")
        if not separator or scheme.lower() != "bearer" or not token:
            raise HTTPException(status_code=401, detail="需要已配对设备凭据")
        device = pairing_registry.authenticate(token.strip())
        if device is None:
            raise HTTPException(status_code=401, detail="设备凭据无效或已撤销")
        return device

    def web_identity(request: Request, *, write=False, csrf_token=None):
        authorization = request.headers.get("authorization", "")
        scheme, separator, token = authorization.partition(" ")
        if separator and scheme.lower() == "bearer" and token:
            device = pairing_registry.authenticate(token.strip())
            if device is not None:
                return {"kind": "device", **device}
        session = pairing_registry.authenticate_web_session(
            request.cookies.get("workbench_session")
        )
        if session is None:
            raise HTTPException(status_code=401, detail="请先配对手机或从本机桌面打开工作台")
        if write:
            origin = request.headers.get("origin")
            if origin:
                try:
                    source = urlsplit(origin)
                    host = request.headers.get("host", "")
                    target = urlsplit("//" + host)
                    if (source.scheme != request.url.scheme or not source.hostname
                            or source.hostname.lower() != (target.hostname or "").lower()
                            or source.port != target.port):
                        raise HTTPException(status_code=403, detail="跨源写入已拒绝")
                except ValueError as error:
                    raise HTTPException(status_code=403, detail="请求来源无效") from error
            if not csrf_token or not hmac.compare_digest(csrf_token, session["csrf_token"]):
                raise HTTPException(status_code=403, detail="CSRF 校验失败")
        return {"kind": "session", **session}

    def protected(write=False):
        def dependency(request: Request, x_csrf_token: Annotated[str | None, Header()] = None):
            return web_identity(request, write=write, csrf_token=x_csrf_token)
        return dependency

    def operation_view(operation):
        return {key: operation.get(key) for key in (
            "operation_id", "trip_id", "revision", "status", "stale_revision", "result",
        )}

    def latest_result(snapshot, history):
        revision = snapshot["revision"] - int(snapshot["closed"])
        return next((event["detail"]["result"] for event in reversed(history)
                     if event["event"] in {"交付", "转人工"}
                     and "result" in event["detail"]
                     and event["detail"].get("revision", revision) == revision), None)

    def active_state(operation_id=None, result_override=None):
        trips = store.list_trips()
        selected = next((trip for trip in trips if not trip["closed"]), trips[0] if trips else None)
        if selected is None:
            return None
        snapshot = store.snapshot(selected["trip_id"])
        history = store.history(selected["trip_id"])
        result = result_override or latest_result(snapshot, history)
        if result is not None:
            mobility = store.get_mobility_settings()
            recovery_options = suggest_bike_recovery(
                snapshot, result, current_mode=mobility["mode"],
                blocked_edges=mobility["blocked_edges"])
            if recovery_options:
                result = {**result, "recovery_options": recovery_options,
                          "advice": [*result.get("advice", ()), recovery_options[0]["summary"]]}
        with operations_lock:
            operation_id = operation_id or active_trips.get(selected["trip_id"])
            operation = operations.get(operation_id) if operation_id else None
        return {"snapshot": snapshot, "result": result,
                "timeline": build_timeline(snapshot, result) if result else [],
                "route_metrics": route_metrics(snapshot, result or {}),
                "events": history, "operation": operation_view(operation) if operation else None}

    def _sandbox_summary():
        summary = sandbox_policy_summary()
        base = Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent)) / "evidence-llm"
        try:
            report = json.loads((base / "report.json").read_text(encoding="utf-8"))
            latest = {"passed": report.get("passed"), "run_count": report.get("run_count"),
                      "paired_summary": report.get("paired_summary")}
        except (OSError, json.JSONDecodeError):
            latest = None
        summary["latest_evidence"] = {"evaluation": latest,
                                      "isolation": summary.get("latest_isolation_evidence")}
        return summary

    def _cost_summary(history, evaluation=None):
        metrics = next((event["detail"]["result"]["metrics"] for event in reversed(history)
                        if isinstance(event.get("detail", {}).get("result"), dict)
                        and isinstance(event["detail"]["result"].get("metrics"), dict)), {})
        totals = {key: int(metrics.get(key, 0) or 0) for key in (
            "tool_calls", "model_calls", "prompt_tokens", "completion_tokens")}
        totals["cost"] = float(metrics.get("cost", 0) or 0)
        path = Path(__file__).resolve().parent / "evidence-llm" / "report.json"
        try:
            data = json.loads(path.read_text(encoding="utf-8"))
            baselines = {key: value.get("success_rate")
                         for key, value in data.get("paired_summary", {}).items()
                         if isinstance(value, dict)}
            if evaluation is not None:
                baselines = {key: value.get("success_rate")
                             for key, value in evaluation.get("paired_summary", {}).items()
                             if isinstance(value, dict)}
        except (OSError, json.JSONDecodeError):
            baselines = {}
        return {"trip": totals, "recent_evaluation": baselines, "four_baselines": baselines}

    def state(identity=None, *, result_override=None, operation_id=None):
        current = active_state(operation_id, result_override)
        history = current["events"] if current else []
        rejected_event = next((event for event in history if event["event"] == "审核退回"
                               and event.get("detail", {}).get("round", 1) == 1), None)
        rework = None
        if rejected_event:
            index = history.index(rejected_event)
            rejected = next((event["detail"].get("candidate") for event in reversed(history[:index])
                             if event["event"] == "回传候选"), None)
            candidates = [event["detail"].get("candidate") for event in history
                          if event["event"] == "回传候选"]
            final = candidates[-1] if len(candidates) > 1 else None
            rework = {"round": 1, "issues": rejected_event["detail"].get("issues", []),
                      "first_candidate": rejected, "final_candidate": final}
        evolution = {"status": "not_run", "note": "尚未运行进化评测"}
        roots = [Path(getattr(sys, "_MEIPASS", Path(__file__).resolve().parent)),
                 Path(__file__).resolve().parent]
        for report_path in (root / "evidence-evolution" / "evolution-report.json" for root in roots):
            try:
                report = json.loads(report_path.read_text(encoding="utf-8"))
                evolution = {
                    "status": "available", "passed": report.get("passed"),
                    "active_version": report.get("active_version"),
                    "holdout_sha256_prefix": str(report.get("holdout_sha256", ""))[:12],
                    "experiment_a": {"decision": report.get("experiment_a", {}).get("decision"),
                                     "active_version": report.get("experiment_a", {}).get("active_version")},
                    "experiment_b": {"decision": report.get("experiment_b1", {}).get("decision"),
                                      "rollback_to": report.get("experiment_b2", {}).get("to_version")},
                }
                break
            except (OSError, json.JSONDecodeError):
                pass
        evaluation_path = Path(__file__).resolve().parent / "evidence-llm" / "report.json"
        try:
            evaluation = json.loads(evaluation_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError):
            evaluation = None
        overview = build_schedule_overview(store, use_llm=False)
        catalog = store.catalog()
        mobility = catalog.get("mobility", {"mode": "walk", "blocked_edges": []})
        return {"catalog": catalog, "campus_revision": campus_revision(store),
                "presets": list_presets(),
                "schedule_overview": overview,
                "skills": redact_secrets(list_skills()),
                "mobility": mobility, "mobility_profiles": list_mobility_profiles(),
                "topology": compute_campus_topology(catalog, active_trip=current, mobility=mobility),
                "inbox_notices": store.list_inbox_notices(),
                "peers": store.list_peer_schedules(),
                "long_tasks": store.list_long_tasks(),
                "long_task_plan": plan_long_task_chunks(store),
                "timetable_templates": list_timetable_templates(),
                "trips": store.list_trips(), "active_trip": current, "events": history,
                "rework_diff": rework, "sandbox_status": _sandbox_summary(),
                "cost_ledger": _cost_summary(history, evaluation), "evolution_summary": evolution}

    @app.get("/")
    def root_redirect():
        return RedirectResponse("/console/", status_code=307)

    @app.get("/legacy/")
    def web_index():
        return FileResponse(workbench_root / "index.html")

    web_assets = {
        "styles.css": "text/css; charset=utf-8",
        "app.js": "text/javascript; charset=utf-8",
        "Saira.ttf": "font/ttf",
        "contour-a.svg": "image/svg+xml",
        "contour-b.svg": "image/svg+xml",
    }

    @app.get("/legacy/assets/{asset_name}")
    def web_asset(asset_name: str):
        media = web_assets.get(asset_name)
        if not media or not (workbench_root / asset_name).is_file():
            raise HTTPException(status_code=404, detail="静态资源不存在")
        return FileResponse(workbench_root / asset_name, media_type=media)

    @app.get("/slotgrid", include_in_schema=False)
    def slotgrid_redirect():
        return RedirectResponse("/slotgrid/", status_code=307)

    @app.get("/slotgrid/", include_in_schema=False)
    def slotgrid_index():
        index_path = slotgrid_root / "index.html"
        if not index_path.is_file():
            raise HTTPException(status_code=404, detail="SLOTGRID frontend is not installed")
        return FileResponse(index_path)

    @app.get("/slotgrid/{asset_path:path}", include_in_schema=False)
    def slotgrid_asset(asset_path: str):
        root_path = slotgrid_root.resolve()
        requested_path = (slotgrid_root / asset_path).resolve()
        try:
            requested_path.relative_to(root_path)
        except ValueError:
            raise HTTPException(status_code=404, detail="Static asset not found")
        if not requested_path.is_file():
            raise HTTPException(status_code=404, detail="Static asset not found")
        return FileResponse(requested_path)

    @app.get("/console", include_in_schema=False)
    def console_redirect():
        return RedirectResponse("/console/", status_code=307)

    @app.get("/console/", include_in_schema=False)
    def console_index():
        index_path = console_root / "index.html"
        if not index_path.is_file():
            raise HTTPException(status_code=404, detail="Console frontend is not installed")
        return FileResponse(index_path, media_type="text/html")

    @app.get("/console/{asset_path:path}", include_in_schema=False)
    def console_asset(asset_path: str):
        root_path = console_root.resolve()
        requested_path = (console_root / asset_path).resolve()
        try:
            requested_path.relative_to(root_path)
        except ValueError:
            raise HTTPException(status_code=404, detail="Console asset not found")
        if (not requested_path.is_file()
                or any(part.startswith(".") for part in Path(asset_path).parts)):
            raise HTTPException(status_code=404, detail="Console asset not found")
        allowed = {".html", ".css", ".js", ".json", ".ttf", ".svg", ".png", ".webp"}
        if requested_path.suffix.lower() not in allowed:
            raise HTTPException(status_code=404, detail="Console asset not found")
        media = {".html": "text/html", ".css": "text/css", ".js": "text/javascript",
                 ".json": "application/json", ".ttf": "font/ttf", ".svg": "image/svg+xml",
                 ".png": "image/png", ".webp": "image/webp"}.get(requested_path.suffix.lower())
        return FileResponse(requested_path, media_type=media)

    def set_web_cookie(response, session, request):
        response.set_cookie("workbench_session", session["session_token"], httponly=True,
                            samesite="strict", secure=request.url.scheme == "https", path="/")
        return response

    @app.post("/web/session/bootstrap")
    @app.post("/web/api/bootstrap")
    def bootstrap_web_session(payload: BootstrapRequest, request: Request):
        client_host = request.client.host if request.client else ""
        normalized = client_host[7:-1] if client_host.startswith("::ffff:") else client_host
        try:
            server = request.scope.get("server")
            server_address = server[0] if server else ""
            target = ipaddress.ip_address(server_address)
            remote = ipaddress.ip_address(normalized)
            local = remote.is_loopback or remote == target
        except (ValueError, TypeError):
            local = normalized == "testclient"
        if not local:
            raise HTTPException(status_code=403, detail="仅允许本机兑换引导票据")
        session = pairing_registry.redeem_bootstrap_ticket(payload.ticket)
        if session is None:
            raise HTTPException(status_code=401, detail="本机引导票据无效、已过期或已使用")
        return set_web_cookie(JSONResponse({"authenticated": True, "csrf_token": session["csrf_token"]}),
                              session, request)

    @app.post("/web/session/device")
    def device_web_session(request: Request, payload: DeviceSessionRequest,
                           authorization: Annotated[str | None, Header()] = None):
        scheme, separator, bearer = (authorization or "").partition(" ")
        token = bearer.strip() if separator and scheme.lower() == "bearer" else payload.token
        session = pairing_registry.create_web_session_for_device(token)
        if session is None:
            raise HTTPException(status_code=401, detail="手机配对凭据无效或已撤销")
        return set_web_cookie(JSONResponse({"authenticated": True, "csrf_token": session["csrf_token"]}),
                              session, request)

    @app.post("/web/api/trips", status_code=201)
    def web_create_trip(payload: TripWebRequest, identity=Depends(protected(write=True))):
        try:
            trip_id = store.start(
                payload.date, payload.start, payload.now, payload.required, payload.optional,
                goal=payload.goal, class_time=payload.class_time, buffer=payload.buffer,
            )
            result = trip_runner(store, trip_id, cancel_token=CancelToken())
            return state(identity, result_override=result)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    def get_revision(trip_id, expected_revision):
        try:
            snapshot = store.snapshot(trip_id)
        except ValueError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        if snapshot["closed"] or snapshot["revision"] != expected_revision:
            raise HTTPException(status_code=409, detail="行程版本已变化，请刷新后重新操作")
        return snapshot

    @app.get("/web/api/trips/{trip_id}/events")
    def web_trip_events(
        trip_id: str,
        after_seq: int = Query(default=0, ge=0),
        limit: int = Query(default=100, ge=1, le=1000),
        identity=Depends(protected()),
    ):
        try:
            return store.history_after(trip_id, after_seq, limit)
        except ValueError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @app.post("/web/api/trips/{trip_id}/progress")
    def web_progress(trip_id: str, payload: ProgressWebRequest,
                     identity=Depends(protected(write=True))):
        get_revision(trip_id, payload.expected_revision)
        try:
            store.update(trip_id, payload.place, payload.now, payload.done,
                         payload.queues, payload.skipped)
            result = trip_runner(store, trip_id, cancel_token=CancelToken(), mode=payload.mode)
            return state(identity, result_override=result)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/web/api/trips/{trip_id}/replan", status_code=202)
    def web_replan(trip_id: str, payload: ReplanWebRequest,
                   identity=Depends(protected(write=True))):
        snapshot = get_revision(trip_id, payload.expected_revision)
        with operations_lock:
            if trip_id in active_trips:
                raise HTTPException(status_code=409, detail="该行程已有规划任务正在运行")
            operation = {
                "operation_id": str(uuid4()), "trip_id": trip_id, "revision": snapshot["revision"],
                "status": "running", "stale_revision": False, "result": None,
                "token": CancelToken(), "mode": payload.mode, "fault": payload.fault,
                "done": Event(),
            }
            operations[operation["operation_id"]] = operation
            active_trips[trip_id] = operation["operation_id"]
        launch(operation)
        if payload.wait:
            operation["done"].wait()
            return JSONResponse(status_code=200, content={
                **operation_view(operation), "state": state(identity),
            })
        return operation_view(operation)

    @app.get("/web/api/operations/{operation_id}")
    def web_operation(operation_id: str, identity=Depends(protected())):
        with operations_lock:
            operation = operations.get(operation_id)
        if operation is None:
            raise HTTPException(status_code=404, detail="规划任务不存在")
        return operation_view(operation)

    @app.post("/web/api/trips/{trip_id}/cancel")
    def web_cancel(trip_id: str, identity=Depends(protected(write=True))):
        with operations_lock:
            operation_id = active_trips.get(trip_id)
            operation = operations.get(operation_id) if operation_id else None
        if operation is None:
            return {"trip_id": trip_id, "status": "cancelled", "stale_revision": False}
        operation["token"].cancel()
        operation["done"].wait(0.25)
        return operation_view(operation)

    @app.post("/web/api/trips/{trip_id}/close")
    def web_close(trip_id: str, payload: CloseWebRequest,
                  identity=Depends(protected(write=True))):
        get_revision(trip_id, payload.expected_revision)
        try:
            store.close_trip(trip_id, payload.carry)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return state(identity)

    @app.get("/web/api/state")
    def web_state(response: Response, identity=Depends(protected())):
        response.headers["Cache-Control"] = "no-store"
        current = state(identity)
        if identity["kind"] == "session":
            current["csrf_token"] = identity["csrf_token"]
        return current

    @app.post("/web/api/mobility")
    def web_mobility(payload: MobilityWebRequest, identity=Depends(protected(write=True))):
        try:
            with planning_serial:
                with store._lock:
                    active = next((trip for trip in store.list_trips() if not trip["closed"]), None)
                    before = store.snapshot(active["trip_id"]) if active else None
                    store.set_mobility_settings(payload.mode, payload.blocked_edges)
                    after = store.snapshot(active["trip_id"]) if active else None
                if after is not None and before["revision"] != after["revision"]:
                    trip_runner(store, after["trip_id"], cancel_token=CancelToken())
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return state(identity)

    @app.post("/web/api/inbox/parse")
    def web_inbox_parse(payload: NoticeParseWebRequest, identity=Depends(protected(write=True))):
        try:
            return parse_notice_draft(payload.text, catalog=store.catalog(), use_llm=payload.use_llm)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/web/api/inbox/apply", status_code=201)
    def web_inbox_apply(payload: NoticeApplyWebRequest, identity=Depends(protected(write=True))):
        try:
            notice = store.add_inbox_notice(**redact_secrets(payload.model_dump()))
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {"notice": notice}

    @app.delete("/web/api/inbox/{notice_id}")
    def web_inbox_delete(notice_id: str, identity=Depends(protected(write=True))):
        if not store.delete_inbox_notice(notice_id):
            raise HTTPException(status_code=404, detail="通知不存在")
        return {"deleted": True}

    def calendar_response(content, filename):
        return Response(content, media_type="text/calendar", headers={
            "Content-Disposition": f'attachment; filename="{filename}"', "Cache-Control": "no-store",
        })

    @app.get("/web/api/trips/{trip_id}/export.ics")
    def web_trip_export(trip_id: str, identity=Depends(protected())):
        try:
            with store._lock:
                snapshot, history = store.snapshot(trip_id), store.history(trip_id)
        except ValueError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error
        try:
            content = export_trip_ics(snapshot, latest_result(snapshot, history) or {})
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return calendar_response(content, f"campus-trip-{snapshot['date']}.ics")

    @app.post("/web/api/calendar/export.ics")
    def web_calendar_export(payload: CalendarExportWebRequest, identity=Depends(protected(write=True))):
        try:
            content = export_blocks_ics(redact_secrets(payload.blocks),
                                        calendar_name=redact_secrets(payload.calendar_name),
                                        alarm_minutes=payload.alarm_minutes)
        except (ValueError, OverflowError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return calendar_response(content, "campus-calendar.ics")

    @app.post("/web/api/peers", status_code=201)
    def web_peer_upsert(payload: PeerScheduleWebRequest, identity=Depends(protected(write=True))):
        try:
            if (payload.courses is None) == (payload.raw_text is None):
                raise ValueError("请直接传 courses，或传 raw_text 与 template_id")
            if payload.raw_text is not None:
                parsed = parse_schedule_draft(payload.raw_text, catalog=store.catalog(),
                                               template_id=payload.template_id, use_llm=False)
                if parsed["unmapped_places"] or parsed["conflicts"]:
                    raise ValueError("室友课表存在未对齐地点或时间冲突")
                courses = parsed["draft_courses"]
            else:
                courses = payload.courses
            peer = store.upsert_peer_schedule(payload.name, courses, peer_id=payload.peer_id)
        except (ValueError, KeyError, TypeError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {"peer": peer, "peers": store.list_peer_schedules()}

    @app.delete("/web/api/peers/{peer_id}")
    def web_peer_delete(peer_id: str, identity=Depends(protected(write=True))):
        if not store.delete_peer_schedule(peer_id):
            raise HTTPException(status_code=404, detail="室友课表不存在")
        return {"deleted": True}

    @app.post("/web/api/group/analyze")
    def web_group_analyze(payload: GroupAnalyzeWebRequest,
                          identity=Depends(protected(write=True))):
        try:
            windows = find_group_windows(store, payload.peer_ids,
                                         reference_date=payload.reference_date,
                                         min_minutes=payload.min_minutes, purpose=payload.purpose)
            helpers = (find_errand_helpers(store, payload.peer_ids, task_place=payload.task_place,
                                           weekday=payload.weekday,
                                           reference_date=payload.reference_date)
                       if payload.task_place else [])
        except (ValueError, TypeError, KeyError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {"group_windows": windows, "errand_helpers": helpers}

    @app.post("/web/api/long-tasks", status_code=201)
    def web_long_task_add(payload: LongTaskWebRequest,
                          identity=Depends(protected(write=True))):
        try:
            task = store.add_long_task(**payload.model_dump())
        except (ValueError, TypeError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        return {"long_task": task, "long_task_plan": plan_long_task_chunks(store)}

    @app.delete("/web/api/long-tasks/{task_id}")
    def web_long_task_delete(task_id: str, identity=Depends(protected(write=True))):
        if not store.delete_long_task(task_id):
            raise HTTPException(status_code=404, detail="长任务不存在")
        return {"deleted": True}

    @app.get("/web/api/long-tasks/plan")
    def web_long_task_plan(reference_date: str | None = Query(default=None),
                           identity=Depends(protected())):
        try:
            return plan_long_task_chunks(store, reference_date=reference_date)
        except (ValueError, TypeError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.get("/web/api/schedule/analysis")
    def web_schedule_analysis(date: str | None = Query(default=None),
                              use_llm: bool = Query(default=False),
                              identity=Depends(protected())):
        try:
            return build_schedule_overview(store, reference_date=date, use_llm=use_llm)
        except (ValueError, TypeError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/web/api/schedule/parse")
    def web_schedule_parse(payload: ScheduleParseWebRequest,
                           identity=Depends(protected(write=True))):
        try:
            return parse_schedule_draft(payload.content, fmt=payload.fmt,
                                        catalog=store.catalog(), template_id=payload.template_id,
                                        valid_from=payload.valid_from, valid_to=payload.valid_to,
                                        term_start=payload.term_start,
                                        use_llm=payload.use_llm)
        except (ValueError, KeyError, TypeError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/web/api/schedule/apply")
    def web_schedule_apply(payload: ScheduleApplyWebRequest,
                           identity=Depends(protected(write=True))):
        try:
            catalog = apply_schedule_entries(store, payload.courses,
                                             expected_revision=payload.expected_revision)
        except ValueError as error:
            status = 409 if "版本已变化" in str(error) else 422
            raise HTTPException(status_code=status, detail=str(error)) from error
        overview = build_schedule_overview(store, use_llm=False)
        return {"catalog": catalog, "campus_revision": campus_revision(store),
                "schedule_overview": overview,
                "room_switch_alerts": overview["room_switch_alerts"],
                "trust_check": overview["trust_check"],
                "timetable_templates": list_timetable_templates()}

    @app.post("/web/api/logout")
    def web_logout(request: Request, identity=Depends(protected(write=True))):
        token = request.cookies.get("workbench_session")
        if token:
            pairing_registry.logout_web_session(token)
        response = JSONResponse({"authenticated": False})
        response.delete_cookie("workbench_session", path="/")
        return response

    @app.post("/web/api/intent")
    def web_intent(payload: IntentWebRequest, identity=Depends(protected(write=True))):
        try:
            return intent_handler(payload.text, store.catalog())
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    def import_campus(data, identity, expected_revision):
        try:
            catalog = apply_campus_data(store, data, expected_revision=expected_revision)
        except ValueError as error:
            status = 409 if "版本已变化" in str(error) else 422
            raise HTTPException(status_code=status, detail=str(error)) from error
        return {"catalog": catalog, "campus_revision": campus_revision(store), "presets": list_presets()}

    @app.post("/web/api/campus/preset")
    def web_preset(payload: PresetWebRequest, identity=Depends(protected(write=True))):
        try:
            return import_campus(load_preset(payload.preset_id), identity, payload.expected_revision)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.post("/web/api/campus/import")
    def web_import(payload: ImportWebRequest, identity=Depends(protected(write=True))):
        try:
            data = parse_campus_payload(payload.content, payload.fmt, store.catalog())
            return import_campus(data, identity, payload.expected_revision)
        except (ValueError, KeyError, TypeError) as error:
            raise HTTPException(status_code=422, detail=str(error)) from error

    @app.get("/health")
    def health():
        from sandbox_maintenance import probe_capabilities
        sandbox_state = probe_capabilities()
        return {
            "status": "ok", "api_version": 1, "protocolVersion": 2,
            "capabilities": {
                "syncV1": True, "syncV2": True, "maxBatchChanges": 100,
                "maxChangeBytes": 262144, "maxRequestBytes": 1048576,
                "cursorIncremental": True, "expectedRevisionConflicts": True,
                "deviceAppliedRevision": True, "proposalReceipts": True,
                "runsV2": True,
                "sandbox": {key: sandbox_state[key] for key in ("activeBackend", "windows", "docker")},
                "maintenance": sandbox_state["maintenance"],
                "evidenceExport": {"json": True, "markdown": True},
            },
        }

    def v2_identity(identity):
        device_id = identity.get("device_id")
        if identity.get("kind") == "session":
            device_id = store.device_id
        if not isinstance(device_id, str) or not device_id:
            raise HTTPException(status_code=401, detail="设备身份无效")
        return device_id, "mobile" if identity.get("kind") == "device" else "desktop"

    def v2_error(error):
        return JSONResponse(status_code=error.status, content={
            "error": {"code": error.code, "message": str(error), "details": error.details},
        })

    @app.get("/api/v2/horizon/matrix")
    def horizon_matrix_v2(
        campus_id: Annotated[str, Query(alias="campus_id", min_length=1, max_length=128)],
        start_date: Annotated[str, Query(alias="start_date", min_length=10, max_length=10)],
        days: Annotated[int, Query(ge=1, le=31)] = 7,
        identity=Depends(protected()),
    ):
        device_id, _ = v2_identity(identity)
        from horizon_matrix import build_horizon_matrix
        try:
            return build_horizon_matrix(store, campus_id, start_date, days, device_id)
        except V2Error as error:
            return v2_error(error)

    @app.get("/api/v2/benchmarks/summary")
    def benchmark_summary_v2(
        identity=Depends(protected()),
        format: Annotated[str, Query()] = "json",
    ):
        if format not in {"json", "markdown"}:
            return v2_error(V2Error("invalid_format", "format must be json or markdown"))
        device_id, _ = v2_identity(identity)
        from benchmark_v2 import benchmark_summary, render_benchmark_summary
        try:
            summary = benchmark_summary(store, device_id)
            if format == "json":
                return summary
            return Response(content=render_benchmark_summary(summary, format), media_type="text/markdown")
        except ValueError as error:
            return v2_error(V2Error(str(error), "基准报告格式无效"))

    @app.get("/api/v2/pairing")
    def get_desktop_pairing(identity=Depends(protected())):
        if identity.get("kind") != "session":
            raise HTTPException(status_code=403, detail="Desktop session required")
        usb_base_url = str(runtime_info.get("usb_base_url") or "").rstrip("/")
        lan_enabled = runtime_info.get("allow_lan") is True
        lan_base_url = str(runtime_info.get("lan_base_url") or "").rstrip("/") if lan_enabled else ""
        fingerprint = str(runtime_info.get("fingerprint_sha256") or "").lower()
        code = pairing_registry.current_code()

        def make_pairing_payload(base_url):
            if not base_url or not code or len(code) > 128 or not re.fullmatch(r"[0-9a-f]{64}", fingerprint):
                return "", ""
            payload = json.dumps({
                "base_url": base_url,
                "code": code,
                "fingerprint_sha256": fingerprint,
            }, ensure_ascii=False, separators=(",", ":"))
            try:
                import qrcode
                from PIL import Image
                image = qrcode.make(payload)
                buffer = io.BytesIO()
                image.save(buffer, format="PNG")
                qr_data_url = "data:image/png;base64," + base64.b64encode(buffer.getvalue()).decode("ascii")
            except (ImportError, OSError, ValueError):
                qr_data_url = ""
            return payload, qr_data_url

        usb_payload, usb_qr = make_pairing_payload(usb_base_url)
        lan_payload, lan_qr = make_pairing_payload(lan_base_url)
        return {
            "pairingCode": code,
            "requests": pairing_registry.pending_requests(),
            "devices": pairing_registry.list_devices(),
            "usbBaseUrl": usb_base_url,
            "lanBaseUrl": lan_base_url,
            "fingerprintSha256": fingerprint,
            "usbPayload": usb_payload,
            "lanPayload": lan_payload,
            "usbQrDataUrl": usb_qr,
            "lanQrDataUrl": lan_qr,
            "allowLan": lan_enabled,
        }

    @app.get("/api/v2/sync/ledger")
    def get_sync_ledger(identity=Depends(protected())):
        if identity.get("kind") != "session":
            raise HTTPException(status_code=403, detail="需要本机 Web 会话")

        devices = pairing_registry.list_devices()
        applied_by_device = {}
        with store._lock:
            rows = store._db.execute(
                "SELECT device_id,entity_type,COUNT(*) AS entity_count,"
                "MAX(device_applied_revision) AS max_revision "
                "FROM v2_device_applied_revisions GROUP BY device_id,entity_type "
                "ORDER BY device_id,entity_type"
            ).fetchall()
            for row in rows:
                applied_by_device.setdefault(row["device_id"], {})[row["entity_type"]] = {
                    "entityCount": row["entity_count"],
                    "maxRevision": row["max_revision"],
                }
            for revisions in applied_by_device.values():
                if "episodic_sample" in revisions:
                    revisions["l2_sample"] = dict(revisions["episodic_sample"])
            device_items = [{
                "deviceId": item["device_id"],
                "name": item["name"],
                "revoked": item["revoked"],
                "lastSeen": item["last_seen"],
                "appliedRevisions": applied_by_device.get(item["device_id"], {}),
            } for item in devices]

            entity_rows = store._db.execute(
                "SELECT entity_type,SUM(CASE WHEN deleted=0 THEN 1 ELSE 0 END) AS active_count,"
                "SUM(CASE WHEN deleted=1 THEN 1 ELSE 0 END) AS deleted_count,MAX(revision) AS max_revision "
                "FROM v2_entities GROUP BY entity_type"
            ).fetchall()
            entity_stats = {entity_type: {
                "activeCount": 0, "deletedCount": 0, "maxRevision": 0,
            } for entity_type in ENTITY_TYPES}
            entity_stats["l2_sample"] = {
                "activeCount": 0, "deletedCount": 0, "maxRevision": 0,
            }
            for row in entity_rows:
                ledger_type = "l2_sample" if row["entity_type"] == "episodic_sample" else row["entity_type"]
                if ledger_type in entity_stats:
                    stats = {
                        "activeCount": row["active_count"] or 0,
                        "deletedCount": row["deleted_count"] or 0,
                        "maxRevision": row["max_revision"] or 0,
                    }
                    entity_stats[ledger_type] = stats
                    if ledger_type == "l2_sample":
                        entity_stats["episodic_sample"] = dict(stats)
            open_conflicts = store._db.execute(
                "SELECT COUNT(*) FROM v2_conflicts WHERE status='open'"
            ).fetchone()[0]
            authorization_row = _authorization_row(store._db, store.device_id)

        pairing_urls = {
            "usbBaseUrl": str(runtime_info.get("usb_base_url") or "").rstrip("/"),
            "lanBaseUrl": str(runtime_info.get("lan_base_url") or "").rstrip("/"),
            "fingerprintSha256": str(runtime_info.get("fingerprint_sha256") or "").lower(),
            "pairingCode": pairing_registry.current_code(),
        }
        tunnel_path = Path(getattr(store, "_backup_dir", Path(__file__).resolve().parent / "data")) / "usb_tunnel_status.json"
        tunnel = {
            "reported": False, "stale": True, "port": None, "adbAvailable": False,
            "onlineDevices": [], "boundDevices": [], "updatedAt": None,
        }
        try:
            raw_tunnel = json.loads(tunnel_path.read_text(encoding="utf-8"))
            if isinstance(raw_tunnel, dict):
                updated_at = raw_tunnel.get("updatedAt")
                stale = True
                if isinstance(updated_at, str):
                    parsed_at = datetime.fromisoformat(updated_at.replace("Z", "+00:00"))
                    if parsed_at.tzinfo is not None:
                        age = (datetime.now(timezone.utc) - parsed_at.astimezone(timezone.utc)).total_seconds()
                        stale = not 0 <= age <= 20
                tunnel = {
                    "reported": True, "stale": stale,
                    "port": raw_tunnel.get("port") if type(raw_tunnel.get("port")) is int else None,
                    "adbAvailable": raw_tunnel.get("adbAvailable") is True,
                    "onlineDevices": raw_tunnel.get("onlineDevices") if isinstance(raw_tunnel.get("onlineDevices"), list) else [],
                    "boundDevices": raw_tunnel.get("boundDevices") if isinstance(raw_tunnel.get("boundDevices"), list) else [],
                    "updatedAt": updated_at,
                }
        except (OSError, ValueError, TypeError):
            pass

        return {
            "devices": device_items,
            "entitiesByType": entity_stats,
            "openConflictCount": open_conflicts,
            "authorization": {
                "allowL2Samples": authorization_row["allowL2Samples"],
                "allowL3Memory": authorization_row["allowL3Memory"],
                "revision": authorization_row["authorizationRevision"],
            },
            "pairingUrls": pairing_urls,
            "usbTunnel": tunnel,
        }

    @app.post("/api/v2/pairing/{request_id}/approve")
    def approve_desktop_pairing(request_id: str, request: Request,
                                identity=Depends(protected(write=True))):
        require_desktop_same_origin(request, identity)
        try:
            device = pairing_registry.approve(request_id)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        return {"device": device}

    @app.post("/api/v2/pairing/{request_id}/reject")
    def reject_desktop_pairing(request_id: str, request: Request,
                               identity=Depends(protected(write=True))):
        require_desktop_same_origin(request, identity)
        try:
            pairing_registry.reject(request_id)
        except ValueError as error:
            raise HTTPException(status_code=409, detail=str(error)) from error
        return {"status": "rejected", "requestId": request_id}

    @app.delete("/api/v2/pairing/devices/{device_id}")
    def revoke_desktop_device(device_id: str, request: Request,
                              identity=Depends(protected(write=True))):
        require_desktop_same_origin(request, identity)
        if not pairing_registry.revoke(device_id):
            raise HTTPException(status_code=404, detail="Device not found or already revoked")
        return {"status": "revoked", "deviceId": device_id}

    @app.delete("/api/v2/pairing/devices/{device_id}/delete")
    def delete_revoked_desktop_device(device_id: str, request: Request,
                                      identity=Depends(protected(write=True))):
        require_desktop_same_origin(request, identity)
        result = pairing_registry.delete_revoked(device_id)
        if result is None:
            raise HTTPException(status_code=404, detail="Device not found")
        if result == "active":
            raise HTTPException(status_code=409, detail="Revoke the device before deleting it")
        return {"status": "deleted", "deviceId": device_id}

    def require_desktop_same_origin(request: Request, identity):
        if identity.get("kind") != "session":
            raise HTTPException(status_code=403, detail="Desktop session required")
        origin = request.headers.get("origin")
        if not origin:
            raise HTTPException(status_code=403, detail="Same-origin request required")
        try:
            source = urlsplit(origin)
            target = urlsplit("//" + request.headers.get("host", ""))
            if (source.scheme != request.url.scheme or not source.hostname
                    or source.hostname.lower() != (target.hostname or "").lower()
                    or source.port != target.port):
                raise HTTPException(status_code=403, detail="Cross-origin request denied")
        except ValueError:
            raise HTTPException(status_code=403, detail="Invalid request origin") from None

    @app.post("/api/v2/buildings/style-generate")
    async def generate_building_style_v2(request: Request,
                                          identity=Depends(protected(write=True))):
        require_desktop_same_origin(request, identity)
        try:
            body = await request.json()
        except Exception:
            return v2_error(V2Error("invalid_json", "Request body is not valid JSON"))
        try:
            return generate_building_style(body)
        except (ValueError, TypeError) as error:
            return v2_error(V2Error("invalid_request", str(error), status=422))

    @app.get("/api/v2/llm/status")
    def llm_status_v2(_identity=Depends(protected())):
        return llm_gateway.status()

    @app.post("/api/v2/llm/config")
    async def update_llm_config_v2(request: Request, identity=Depends(protected(write=True))):
        require_desktop_same_origin(request, identity)
        try:
            body = await request.json()
            return llm_gateway.save(body)
        except Exception as error:
            from llm_gateway import LLMGatewayError
            if isinstance(error, LLMGatewayError):
                return v2_error(V2Error("invalid_llm_config", str(error), status=422))
            return v2_error(V2Error("invalid_json", "请求体不是有效 JSON"))

    @app.post("/api/v2/llm/test")
    def test_llm_config_v2(request: Request, identity=Depends(protected(write=True))):
        require_desktop_same_origin(request, identity)
        return llm_gateway.test()

    @app.post("/api/v2/agent/dispatch", status_code=202)
    async def dispatch_agent_v2(request: Request, identity=Depends(protected(write=True))):
        device_id, _actor_role = v2_identity(identity)
        try:
            body = await request.json()
        except Exception:
            return v2_error(V2Error("invalid_json", "请求体不是有效 JSON"))
        from multi_agent_v2 import dispatch_agent
        try:
            if isinstance(body, dict) and body.get("async") is True:
                result = await run_in_threadpool(
                    dispatch_agent, store, run_engine, body, device_id, llm_gateway, defer=True,
                )
                run = result.get("run") or {}
                run_id = run.get("id")

                def fail_agent_run(error):
                    from multi_agent_v2 import _safe_diagnostic
                    with store._write():
                        current = store._db.execute(
                            "SELECT status FROM v2_runs WHERE id=?", (run_id,),
                        ).fetchone()
                        if current and current["status"] == "running":
                            run_engine._set_state_locked(
                                run_id, "failed", phase="agent_dispatch_failed",
                                error={"code": "agent_dispatch_failed",
                                       "diagnostic": _safe_diagnostic(error)},
                                step="close",
                            )

                worker_start_failed = False
                if result.get("created") and run_id:
                    def persist_agent_stage(phase, payload):
                        step = "audit" if "Auditor" in payload.get("agent", "") else (
                            "rework" if "Revision" in payload.get("agent", "") else
                            "plan" if "Planner" in payload.get("agent", "") else "execute")
                        run_engine._emit(run_id, step, phase, payload=payload)

                    def execute_agent_run():
                        try:
                            from multi_agent_v2 import dispatch_existing_run
                            dispatch_existing_run(run_id, run_engine, llm_gateway,
                                                  on_stage_event=persist_agent_stage)
                        except Exception as error:
                            fail_agent_run(error)

                    worker = Thread(target=execute_agent_run,
                                    name=f"slotgrid-agent-{run_id[:8]}", daemon=True)
                    try:
                        worker.start()
                    except Exception as error:
                        worker_start_failed = True
                        fail_agent_run(error)
                if worker_start_failed and run_id:
                    run = run_engine.get(run_id) or run
                    initial_events = run_engine.events(run_id, after_seq=0, limit=200)
                elif not result.get("created") and run_id:
                    run = run_engine.get(run_id) or run
                    initial_events = run_engine.events(run_id, after_seq=0, limit=200)
                else:
                    initial_events = result.get("events", {})
                return JSONResponse(status_code=202, content={
                    "runId": run_id,
                    "status": run.get("status", "running"),
                    "revision": run.get("revision"),
                    "events": initial_events,
                    "run": run,
                    "result": result.get("result"),
                    "created": result.get("created", False),
                })
            result = await run_in_threadpool(dispatch_agent, store, run_engine, body,
                                             device_id, llm_gateway)
            return JSONResponse(status_code=202 if result.get("created") else 200, content=result)
        except V2Error as error:
            return v2_error(error)

    @app.get("/api/v2/habit-rules")
    def list_habit_rules_v2(identity=Depends(protected()),
                            campus_id: Annotated[str | None, Query(alias="campusId", max_length=128)] = None):
        from multi_agent_v2 import habit_rules_list
        return {"items": habit_rules_list(store, campus_id)}

    @app.post("/api/v2/habit-rules")
    async def create_habit_rule_v2(request: Request, identity=Depends(protected(write=True))):
        device_id, _ = v2_identity(identity)
        try:
            body = await request.json()
            from multi_agent_v2 import save_habit_rule
            campus_id = body.get("campusId") if isinstance(body, dict) else None
            return {"item": save_habit_rule(store, device_id, campus_id, body)}
        except V2Error as error:
            return v2_error(error)
        except Exception:
            return v2_error(V2Error("invalid_json", "请求体不是有效 JSON"))

    @app.patch("/api/v2/habit-rules/{rule_id}")
    async def patch_habit_rule_v2(rule_id: str, request: Request,
                                  identity=Depends(protected(write=True))):
        device_id, _ = v2_identity(identity)
        try:
            body = await request.json()
            from multi_agent_v2 import habit_rules_list, save_habit_rule
            current = next((item for item in habit_rules_list(store) if item["id"] == rule_id), None)
            if current is None:
                raise V2Error("not_found", "Habit rule not found", status=404)
            merged = {**current, **body, "id": rule_id}
            return {"item": save_habit_rule(store, device_id, current.get("campusId"), merged, rule_id)}
        except V2Error as error:
            return v2_error(error)
        except Exception:
            return v2_error(V2Error("invalid_json", "请求体不是有效 JSON"))

    @app.delete("/api/v2/habit-rules/{rule_id}")
    def remove_habit_rule_v2(rule_id: str, identity=Depends(protected(write=True))):
        device_id, _ = v2_identity(identity)
        from multi_agent_v2 import delete_habit_rule
        try:
            delete_habit_rule(store, device_id, rule_id)
            return {"status": "deleted", "id": rule_id}
        except V2Error as error:
            return v2_error(error)

    @app.post("/api/v2/habit-rules/roll")
    async def roll_habit_rules_v2(request: Request, identity=Depends(protected(write=True))):
        device_id, _ = v2_identity(identity)
        try:
            body = await request.json()
            from multi_agent_v2 import roll_habit_instances
            return roll_habit_instances(store, device_id, body.get("campusId"),
                                       body.get("date", datetime.now().date().isoformat()),
                                       body.get("days", 7), body.get("endDate"),
                                       body.get("coverCourseTerm", False))
        except V2Error as error:
            return v2_error(error)
        except Exception:
            return v2_error(V2Error("invalid_json", "请求体不是有效 JSON"))

    @app.get("/api/v2/habit-rules/{rule_id}/instances")
    def list_habit_instances_v2(rule_id: str, identity=Depends(protected()),
                                from_date: Annotated[str | None, Query(alias="from", max_length=10)] = None,
                                to_date: Annotated[str | None, Query(alias="to", max_length=10)] = None):
        with store._lock:
            rows = store._db.execute(
                "SELECT payload_json FROM habit_instances WHERE rule_id=? "
                "AND (? IS NULL OR date>=?) AND (? IS NULL OR date<=?) ORDER BY date",
                (rule_id, from_date, from_date, to_date, to_date),
            ).fetchall()
        return {"items": [json.loads(row["payload_json"]) for row in rows]}

    @app.patch("/api/v2/habit-rules/{rule_id}/instances/{instance_date}")
    async def update_habit_instance_v2(rule_id: str, instance_date: str, request: Request,
                                       identity=Depends(protected(write=True))):
        device_id, _ = v2_identity(identity)
        try:
            body = await request.json()
            from multi_agent_v2 import update_habit_instance
            return {"item": update_habit_instance(store, device_id, rule_id, instance_date,
                                                   body.get("status") if isinstance(body, dict) else None)}
        except V2Error as error:
            return v2_error(error)
        except Exception:
            return v2_error(V2Error("invalid_json", "请求体不是有效 JSON"))

    @app.post("/api/v2/runs/{run_id}/confirm")
    def confirm_agent_run_v2(run_id: str, identity=Depends(protected(write=True))):
        device_id, _ = v2_identity(identity)
        from multi_agent_v2 import confirm_agent_run
        try:
            return confirm_agent_run(store, run_engine, run_id, device_id)
        except V2Error as error:
            return v2_error(error)

    @app.post("/api/v2/plan-batches/{batch_id}/undo")
    def undo_plan_batch_v2(batch_id: str, identity=Depends(protected(write=True))):
        device_id, _ = v2_identity(identity)
        from multi_agent_v2 import undo_plan_batch
        try:
            return undo_plan_batch(store, batch_id, device_id)
        except V2Error as error:
            return v2_error(error)

    @app.get("/api/v2/plan-batches")
    def list_plan_batches_v2(
        identity=Depends(protected()),
        campus_id: Annotated[str | None, Query(alias="campusId", max_length=128)] = None,
        limit: Annotated[int, Query(ge=1, le=100)] = 30,
    ):
        device_id, _ = v2_identity(identity)
        from multi_agent_v2 import list_plan_batches
        return list_plan_batches(store, device_id, campus_id, limit)

    @app.post("/api/v2/runs", status_code=202)
    async def create_run_v2(request: Request, identity=Depends(protected(write=True))):
        device_id, _actor_role = v2_identity(identity)
        try:
            body = await request.json()
        except Exception:
            return v2_error(V2Error("invalid_json", "Request body is not valid JSON"))
        if (not isinstance(body, dict) or set(body) -
                {"schemaVersion", "kind", "campusId", "idempotencyKey", "input"}):
            return v2_error(V2Error("invalid_request", "Run request fields are invalid"))
        if type(body.get("schemaVersion")) is not int or body["schemaVersion"] not in {1, 2}:
            return v2_error(V2Error("invalid_request", "schemaVersion must be 1 or 2"))
        try:
            run, events, created = run_engine.create(
                owner_device_id=device_id, campus_id=body.get("campusId"),
                kind=body.get("kind"), idempotency_key=body.get("idempotencyKey"),
                input_data=body.get("input"),
            )
            return JSONResponse(status_code=202 if created else 200,
                                content={"run": run, "events": events})
        except V2Error as error:
            return v2_error(error)

    @app.get("/api/v2/runs")
    def list_runs_v2(
        identity=Depends(protected()),
        campus_id: Annotated[str | None, Query(alias="campusId", max_length=128)] = None,
        kind: Annotated[str | None, Query()] = None,
        status: Annotated[str | None, Query()] = None,
        cursor: Annotated[str | None, Query(max_length=32)] = None,
        limit: Annotated[int, Query(ge=1, le=100)] = 50,
    ):
        device_id, _ = v2_identity(identity)
        if kind is not None and kind not in RUN_KINDS:
            return v2_error(V2Error("invalid_filter", "Run kind is invalid"))
        if status is not None and status not in RUN_STATUSES:
            return v2_error(V2Error("invalid_filter", "Run status is invalid"))
        try:
            return run_engine.list(device_id, campus_id=campus_id, kind=kind,
                                   status=status, cursor=cursor, limit=limit)
        except V2Error as error:
            return v2_error(error)

    @app.get("/api/v2/conflicts")
    def list_v2_conflicts(identity=Depends(protected())):
        device_id, actor_role = v2_identity(identity)
        with store._lock:
            query = (
                "SELECT c.conflict_id,c.entity_type,c.entity_id,c.campus_id,c.expected_revision,"
                "COALESCE(e.revision,c.current_revision,0) AS live_revision,"
                "c.incoming_payload_json,c.incoming_deleted,"
                "CASE WHEN e.entity_id IS NOT NULL THEN e.payload_json ELSE c.current_payload_json END AS live_payload_json,"
                "CASE WHEN e.entity_id IS NOT NULL THEN e.deleted ELSE c.current_deleted END AS live_deleted,"
                "c.status,c.actor_device_id,c.created_at,c.updated_at,"
                "COALESCE(c.actor_device_id,a.device_id) AS conflict_actor "
                "FROM v2_conflicts c LEFT JOIN v2_applied_changes a "
                "ON a.change_id=c.incoming_change_id "
                "LEFT JOIN v2_entities e ON e.entity_type=c.entity_type AND e.entity_id=c.entity_id "
            )
            if actor_role == "desktop":
                rows = store._db.execute(query + "WHERE c.status='open' ORDER BY c.updated_at DESC").fetchall()
            else:
                rows = store._db.execute(query + "WHERE COALESCE(c.actor_device_id,a.device_id)=? AND c.status='open' ORDER BY c.updated_at DESC",
                                         (device_id,)).fetchall()
        return {"items": [{
            "conflictId": row["conflict_id"], "entityType": row["entity_type"], "entityId": row["entity_id"],
            "campusId": row["campus_id"], "expectedRevision": row["expected_revision"],
            "currentRevision": row["live_revision"],
            "incomingPayload": json.loads(row["incoming_payload_json"]) if row["incoming_payload_json"] else None,
            "incomingDeleted": bool(row["incoming_deleted"]),
            "currentPayload": json.loads(row["live_payload_json"]) if row["live_payload_json"] else None,
            "currentDeleted": bool(row["live_deleted"]), "updatedAt": row["updated_at"],
            "createdAt": row["created_at"] or row["updated_at"],
            "status": row["status"], "actorDeviceId": row["conflict_actor"],
        } for row in rows]}

    @app.get("/api/v2/runs/{run_id}")
    def get_run_v2(
        run_id: str, identity=Depends(protected()),
        after_seq: Annotated[int, Query(ge=0, alias="afterSeq")] = 0,
        limit: Annotated[int, Query(ge=1, le=200)] = 100,
    ):
        device_id, _ = v2_identity(identity)
        run = run_engine.get(run_id, owner_device_id=device_id)
        if run is None:
            return v2_error(V2Error("not_found", "Run not found", status=404))
        try:
            events = run_engine.events(run_id, after_seq=after_seq, limit=limit,
                                       owner_device_id=device_id)
            return {"run": run, "events": events}
        except V2Error as error:
            return v2_error(error)

    @app.patch("/api/v2/runs/{run_id}")
    async def patch_run_v2(run_id: str, request: Request,
                           identity=Depends(protected(write=True))):
        device_id, _ = v2_identity(identity)
        try:
            body = await request.json()
        except Exception:
            return v2_error(V2Error("invalid_json", "Request body is not valid JSON"))
        try:
            return {"run": run_engine.patch(run_id, device_id, body)}
        except V2Error as error:
            return v2_error(error)

    @app.get("/api/v2/runs/{run_id}/evidence")
    def get_run_evidence(run_id: str, identity=Depends(protected()),
                         format: Annotated[str, Query()] = "json"):
        if format not in {"json", "markdown"}:
            return v2_error(V2Error("invalid_format", "format must be json or markdown"))
        device_id, _ = v2_identity(identity)
        run = run_engine.get(run_id, owner_device_id=device_id)
        if run is None:
            return v2_error(V2Error("not_found", "Run not found", status=404))
        page = run_engine.events(run_id, after_seq=0, limit=200, owner_device_id=device_id)
        events = list(page["items"])
        while page["hasMore"]:
            page = run_engine.events(run_id, after_seq=page["nextAfterSeq"], limit=200,
                                     owner_device_id=device_id)
            events.extend(page["items"])
        from benchmark_v2 import render_run_evidence
        body = render_run_evidence(run, events, fmt=format)
        return Response(content=body,
                        media_type="application/json" if format == "json" else "text/markdown")

    @app.post("/api/v2/sandbox/maintenance")
    async def sandbox_maintenance_route(request: Request,
                                        identity=Depends(protected(write=True))):
        if identity.get("kind") != "session":
            raise HTTPException(status_code=403, detail="Desktop session required")
        origin = request.headers.get("origin")
        if not origin:
            raise HTTPException(status_code=403, detail="Same-origin request required")
        try:
            source, target = urlsplit(origin), urlsplit("//" + request.headers.get("host", ""))
            if (source.scheme != request.url.scheme or
                    source.hostname != target.hostname or source.port != target.port):
                raise HTTPException(status_code=403, detail="Cross-origin request denied")
        except ValueError:
            raise HTTPException(status_code=403, detail="Invalid request origin") from None
        try:
            body = await request.json()
        except Exception:
            return v2_error(V2Error("invalid_json", "Request body is not valid JSON"))
        if (not isinstance(body, dict) or set(body) != {"action"}
                or body.get("action") not in {"cleanup", "rebuild"}):
            return v2_error(V2Error("invalid_request", "Maintenance action is invalid"))
        from sandbox_maintenance import maintain
        try:
            result = maintain(body["action"])
        except RuntimeError as error:
            return v2_error(V2Error("maintenance_failed", str(error), status=500))
        if not result["available"]:
            return JSONResponse(status_code=503, content={"error": {
                "code": "capability_unavailable", "message": "Docker maintenance is unavailable",
                "details": result["capabilities"],
            }})
        return result

    @app.get("/api/v2/sync")
    def get_sync_v2(
        identity=Depends(protected()),
        cursor: Annotated[int | None, Query(ge=0)] = None,
        limit: Annotated[int, Query(ge=1, le=1000)] = 200,
    ):
        device_id, actor_role = v2_identity(identity)
        try:
            return get_v2_sync(store, device_id, actor_role=actor_role, cursor=cursor, limit=limit)
        except V2Error as error:
            return v2_error(error)

    @app.get("/api/v2/sync/wait")
    async def wait_sync_v2(
        identity=Depends(protected()),
        cursor: Annotated[int, Query(ge=0)] = 0,
        timeout: Annotated[int, Query(ge=1, le=30)] = 25,
    ):
        v2_identity(identity)
        latest = await run_in_threadpool(store.latest_v2_cursor)
        if latest > cursor:
            return {"changed": True, "cursor": latest}
        changed, next_cursor = await store.wait_for_change(cursor, timeout=timeout)
        return {"changed": changed, "cursor": next_cursor}

    @app.get("/api/v2/history")
    def get_history_v2(
        identity=Depends(protected()),
        limit: Annotated[int, Query(ge=1, le=100)] = 20,
        entity_type: Annotated[str | None, Query(alias="entityType", max_length=64)] = None,
        entity_id: Annotated[str | None, Query(alias="entityId", max_length=128)] = None,
    ):
        device_id, actor_role = v2_identity(identity)
        try:
            return list_v2_history(
                store, device_id, actor_role=actor_role,
                limit=limit, entity_type=entity_type, entity_id=entity_id,
            )
        except V2Error as error:
            return v2_error(error)

    @app.post("/api/v2/history/{history_id}/rollback")
    def rollback_history_v2(history_id: str, identity=Depends(protected(write=True))):
        device_id, actor_role = v2_identity(identity)
        try:
            return rollback_v2_history(
                store, history_id, actor_device_id=device_id, actor_role=actor_role,
            )
        except V2Error as error:
            return v2_error(error)

    @app.post("/api/v2/sync")
    async def post_sync_v2(request: Request, identity=Depends(protected(write=True))):
        device_id, actor_role = v2_identity(identity)
        try:
            body = await request.json()
        except Exception:
            return v2_error(V2Error("invalid_json", "请求体不是有效 JSON"))
        if isinstance(body, dict) and isinstance(body.get("changes"), list):
            for change in body["changes"]:
                if isinstance(change, dict) and change.get("entityType") == "campus_v2":
                    try:
                        validate_v2_envelope(change, actor_role)
                    except V2Error as error:
                        return v2_error(error)
        try:
            active_device_ids = {
                item["device_id"]
                for item in pairing_registry.list_devices()
                if not item.get("revoked_at")
            }
            active_device_ids.add("desktop")
            return push_v2_sync(
                store, device_id, actor_role=actor_role, body=body,
                active_device_ids=active_device_ids,
            )
        except V2Error as error:
            return v2_error(error)

    @app.patch("/api/v2/conflicts/{conflict_id}")
    async def patch_conflict_v2(conflict_id: str, request: Request,
                                identity=Depends(protected(write=True))):
        device_id, actor_role = v2_identity(identity)
        try:
            body = await request.json()
        except Exception:
            return v2_error(V2Error("invalid_json", "请求体不是有效 JSON"))
        try:
            return resolve_v2_conflict(
                store, conflict_id, actor_device_id=device_id,
                actor_role=actor_role, body=body,
            )
        except V2Error as error:
            return v2_error(error)

    @app.post("/trips/{trip_id}/plans", status_code=202)
    def start_plan(trip_id: str, payload: PlanRequest, _device: dict = Depends(authenticated_device)):
        try:
            snapshot = store.snapshot(trip_id)
        except ValueError as error:
            raise HTTPException(status_code=404, detail="trip not found") from error
        if snapshot["closed"] or snapshot["revision"] != payload.expected_revision:
            raise HTTPException(status_code=409, detail="trip revision conflict")
        with operations_lock:
            if trip_id in active_trips:
                raise HTTPException(status_code=409, detail="planning operation already running")
            operation = {"operation_id": str(uuid4()), "trip_id": trip_id,
                         "revision": snapshot["revision"], "status": "running",
                         "stale_revision": False, "result": None, "token": CancelToken(), "mode": payload.mode}
            operation["done"] = Event()
            operations[operation["operation_id"]] = operation
            active_trips[trip_id] = operation["operation_id"]
        launch(operation)
        if payload.wait:
            operation["done"].wait()
            return JSONResponse(status_code=200, content=operation_view(operation))
        return operation_view(operation)

    @app.get("/operations/{operation_id}")
    def get_operation(operation_id: str, _device: dict = Depends(authenticated_device)):
        with operations_lock:
            operation = operations.get(operation_id)
            if operation is None:
                raise HTTPException(status_code=404, detail="operation not found")
            return operation_view(operation)

    def cancel_operation(operation):
        operation["token"].cancel()
        operation["done"].wait(0.25)
        current = store.snapshot(operation["trip_id"])
        with operations_lock:
            if current["closed"] or current["revision"] != operation["revision"]:
                operation["stale_revision"] = True
            return operation_view(operation)

    @app.delete("/operations/{operation_id}")
    def delete_operation(operation_id: str, _device: dict = Depends(authenticated_device)):
        with operations_lock:
            operation = operations.get(operation_id)
            if operation is None:
                raise HTTPException(status_code=404, detail="operation not found")
        return cancel_operation(operation)

    @app.post("/trips/{trip_id}/cancel")
    def cancel_trip(trip_id: str, payload: CancelRequest | None = None,
                    _device: dict = Depends(authenticated_device)):
        with operations_lock:
            operation_id = active_trips.get(trip_id)
            operation = operations.get(operation_id) if operation_id else None
        if operation is None:
            try:
                store.snapshot(trip_id)
            except ValueError as error:
                raise HTTPException(status_code=404, detail="trip not found") from error
            return {"trip_id": trip_id, "status": "cancelled", "stale_revision": False, "result": None}
        if payload and payload.expected_revision is not None and payload.expected_revision != operation["revision"]:
            raise HTTPException(status_code=409, detail="trip revision conflict")
        return cancel_operation(operation)

    @app.post("/pair/request", status_code=202)
    def request_pairing(payload: PairRequest):
        try:
            request_id = pairing_registry.request_pairing(
                payload.code, payload.device_name,
            )
        except ValueError as error:
            raise HTTPException(status_code=400, detail=str(error)) from error
        return {"request_id": request_id, "status": "waiting"}

    @app.get("/pair/status/{request_id}")
    def pairing_status(request_id: str):
        result = pairing_registry.pairing_status(request_id)
        if result is None:
            raise HTTPException(status_code=404, detail="配对请求不存在或已过期")
        return result

    @app.get("/sync/snapshot")
    def sync_snapshot(_device: dict = Depends(authenticated_device)):
        return store.full_sync_snapshot()

    @app.post("/sync/push")
    def push_changes(
        payload: PushRequest,
        device: dict = Depends(authenticated_device),
    ):
        try:
            body_size = len(json.dumps(
                payload.model_dump(), ensure_ascii=False, allow_nan=False,
            ).encode("utf-8"))
        except (TypeError, ValueError, UnicodeError) as error:
            raise HTTPException(status_code=422, detail="同步数据不是有效 JSON") from error
        if body_size > MAX_PUSH_BYTES:
            raise HTTPException(status_code=413, detail="同步请求超过大小限制")

        results = []
        for raw_change in payload.changes:
            try:
                change = validate_change(raw_change, device["device_id"])
                results.append(store.apply_remote_change(change))
            except PermissionError as error:
                raise HTTPException(status_code=403, detail=str(error)) from error
            except ValueError as error:
                raise HTTPException(status_code=422, detail=str(error)) from error
        return {"results": results}

    @app.get("/sync/pull")
    def pull_changes(
        _device: dict = Depends(authenticated_device),
        cursor: Annotated[int, Query(ge=0)] = 0,
        limit: Annotated[int, Query(ge=1, le=1000)] = 100,
    ):
        try:
            changes = store.changes_after(cursor, limit)
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        next_cursor = changes[-1]["seq"] if changes else cursor
        return {
            "changes": changes,
            "next_cursor": next_cursor,
            "has_more": len(changes) == limit,
        }

    @app.get("/sync/conflicts/{conflict_id}")
    def get_conflict(
        conflict_id: str,
        _device: dict = Depends(authenticated_device),
    ):
        try:
            return store.sync_conflict(conflict_id)
        except ValueError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @app.post("/sync/conflicts/{conflict_id}/resolve")
    def resolve_conflict(
        conflict_id: str,
        payload: ConflictResolutionRequest,
        _device: dict = Depends(authenticated_device),
    ):
        choice = {
            "keep_current": "current",
            "keep_incoming": "remote",
        }[payload.choice]
        try:
            return store.resolve_sync_conflict(conflict_id, choice)
        except ValueError as error:
            raise HTTPException(status_code=404, detail=str(error)) from error

    @app.post("/intent/interpret")
    def proxy_intent(
        payload: IntentRequest,
        _device: dict = Depends(authenticated_device),
    ):
        try:
            return intent_handler(payload.text, store.catalog())
        except ValueError as error:
            raise HTTPException(status_code=422, detail=str(error)) from error
        except (OSError, TimeoutError) as error:
            raise HTTPException(status_code=503, detail="电脑端待办识别服务暂不可用") from error

    return app
