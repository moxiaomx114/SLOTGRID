"""Deterministic and optional LLM-backed 2.5D building blueprint generation."""

from __future__ import annotations

import math
import os
import re

from intent import request_chat_json

PART_TYPES = frozenset({"box", "gable", "roof", "dome", "wing", "plaza", "bridge"})
_COLOR = re.compile(r"^#[0-9A-Fa-f]{6}$")
_STYLE_DEFAULTS = {"strokeWidth": 1.2, "shadowDepth": 4.0, "windowDensity": 0.8, "tint": ""}
_PALETTE_DEFAULTS = {"roof": "#31343A", "facade": "#D9D7CE", "shade": "#8B8F98"}


def _number(value, low, high, name, *, integer=False):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        raise ValueError(f"{name} must be a finite number")
    if value < low or value > high:
        raise ValueError(f"{name} is outside the allowed range")
    return int(value) if integer else round(float(value), 3)


def _color(value, name, *, empty=False):
    if empty and value == "":
        return ""
    if not isinstance(value, str) or not _COLOR.fullmatch(value):
        raise ValueError(f"{name} must be a #RRGGBB color")
    return value.upper()


def clean_visual_style(raw):
    raw = {} if raw is None else raw
    if not isinstance(raw, dict):
        raise ValueError("visualStyle must be an object")
    if set(raw) - set(_STYLE_DEFAULTS):
        raise ValueError("visualStyle contains unsupported fields")
    value = dict(_STYLE_DEFAULTS)
    if "strokeWidth" in raw:
        value["strokeWidth"] = _number(raw["strokeWidth"], 0.2, 3.0, "strokeWidth")
    if "shadowDepth" in raw:
        value["shadowDepth"] = _number(raw["shadowDepth"], 0.0, 12.0, "shadowDepth")
    if "windowDensity" in raw:
        value["windowDensity"] = _number(raw["windowDensity"], 0.0, 2.0, "windowDensity")
    if "tint" in raw:
        value["tint"] = _color(raw["tint"], "tint", empty=True)
    return value


def _part(raw):
    if not isinstance(raw, dict) or set(raw) - {"type", "x", "y", "z", "w", "d", "h"}:
        raise ValueError("modelSpec.parts contains an invalid part")
    if raw.get("type") not in PART_TYPES:
        raise ValueError("modelSpec part type is invalid")
    height = _number(raw.get("h"), 1, 48, "part.h", integer=True)
    return {
        "type": raw["type"],
        "x": _number(raw.get("x"), -22, 22, "part.x"),
        "y": _number(raw.get("y"), -22, 22, "part.y"),
        "z": _number(raw.get("z"), 0, 52 - height, "part.z"),
        "w": _number(raw.get("w"), 1, 25, "part.w"),
        "d": _number(raw.get("d"), 1, 20, "part.d"),
        "h": height,
    }


def clean_model_spec(raw):
    if not isinstance(raw, dict):
        raise ValueError("modelSpec must be an object")
    if set(raw) - {"palette", "parts"}:
        raise ValueError("modelSpec contains unsupported fields")
    parts = raw.get("parts")
    if not isinstance(parts, list) or not 1 <= len(parts) <= 20:
        raise ValueError("modelSpec.parts must contain one to twenty parts")
    palette = dict(_PALETTE_DEFAULTS)
    if "palette" in raw:
        source = raw["palette"]
        if not isinstance(source, dict) or set(source) - set(palette):
            raise ValueError("modelSpec.palette is invalid")
        for key in palette:
            if key in source:
                palette[key] = _color(source[key], f"palette.{key}")
    return {"palette": palette, "parts": [_part(item) for item in parts]}


def _base(value):
    value = {} if value is None else value
    if not isinstance(value, dict) or set(value) - {"w", "d", "h"}:
        raise ValueError("baseFootprint is invalid")
    return {
        "w": _number(value.get("w", 12), 1, 25, "baseFootprint.w", integer=True),
        "d": _number(value.get("d", 10), 1, 20, "baseFootprint.d", integer=True),
        "h": _number(value.get("h", 8), 1, 48, "baseFootprint.h", integer=True),
    }


def _piece(kind, x, y, z, w, d, h):
    return {"type": kind, "x": x, "y": y, "z": z, "w": w, "d": d, "h": h}


def deterministic_blueprint(description, footprint, visual_style):
    text = description.lower()
    w, d, h = footprint["w"], footprint["d"], footprint["h"]
    addon_height = max(1, 52 - h)
    parts = [_piece("box", 0, 0, 0, w, d, h)]
    if any(term in text for term in ("dome", "observatory", "穹顶", "天文台")):
        parts.extend([_piece("dome", 0, 0, h, min(w, 14), min(d, 14), min(addon_height, 16, max(3, h // 2))),
                      _piece("plaza", 0, d // 2 + 3, 0, min(20, w + 4), 4, 1)])
    if any(term in text for term in ("library", "图书馆")):
        parts.extend([_piece("gable", 0, 0, h, w, d, min(addon_height, 10, h // 2 + 2)),
                      _piece("plaza", 0, d // 2 + 3, 0, min(20, w + 4), 4, 1)])
    if any(term in text for term in ("auditorium", "阶梯礼堂")):
        parts.extend([_piece("gable", 0, 0, h, w, d, min(addon_height, 12, h)),
                      _piece("plaza", 0, d // 2 + 3, 0, min(20, w + 6), 5, 1)])
    if any(term in text for term in ("twin wings", "双翼", "wing")):
        wing_w = max(3, min(8, w // 2))
        parts.extend([_piece("wing", -(w // 2 + wing_w // 2), 0, 1, wing_w, d, max(2, h - 2)),
                      _piece("wing", w // 2 + wing_w // 2, 0, 1, wing_w, d, max(2, h - 2))])
    if any(term in text for term in ("dorm", "宿舍")):
        wing_w = max(3, min(8, w // 2))
        parts.extend([_piece("wing", -(w // 2 + wing_w // 2), 0, 1, wing_w, d, max(2, h - 2)),
                      _piece("wing", w // 2 + wing_w // 2, 0, 1, wing_w, d, max(2, h - 2)),
                      _piece("bridge", 0, 0, max(1, h // 2), 3, 3, 2)])
    if any(term in text for term in ("laboratory", "experimental building", "实验楼")):
        parts.extend([_piece("box", 0, 0, h, max(4, w - 2), max(4, d - 2), min(addon_height, 4)),
                      _piece("bridge", 0, d // 2 + 3, max(1, h // 2), min(18, w + 2), 2, 2)])
    if any(term in text for term in ("corridor", "bridge", "连廊")):
        parts.append(_piece("bridge", 0, d // 2 + 4, max(1, h // 2), min(18, w + 4), 3, 3))
    if any(term in text for term in ("tower", "高塔")):
        parts.append(_piece("box", 0, 0, h, max(3, w // 3), max(3, d // 3), min(addon_height, max(6, h))))
    if any(term in text for term in ("sports", "体育馆")):
        parts.extend([_piece("roof", 0, 0, h, min(25, w + 4), min(20, d + 4), min(4, addon_height)),
                      _piece("plaza", 0, d // 2 + 4, 0, min(22, w + 8), 5, 1)])
    if any(term in text for term in ("station", "驿站")):
        parts.append(_piece("roof", 0, 0, h, min(25, w + 2), min(20, d + 2), min(3, addon_height)))
    if any(term in text for term in ("square", "广场")):
        parts.append(_piece("plaza", 0, d // 2 + 3, 0, min(22, w + 8), 6, 1))
    if any(term in text for term in ("industrial", "工业风")):
        parts.extend([_piece("bridge", 0, -d // 2 - 3, max(1, h // 2), min(18, w + 2), 2, 2),
                      _piece("roof", 0, 0, h, min(25, w + 2), min(20, d + 2), min(2, addon_height))])
    return {"modelSpec": clean_model_spec({"palette": _PALETTE_DEFAULTS, "parts": parts[:20]}),
            "visualStyle": visual_style, "source": "deterministic"}


def generate_building_style(payload):
    if not isinstance(payload, dict):
        raise ValueError("request body must be an object")
    allowed = {"description", "styleMode", "visualStyle", "baseFootprint", "presetName"}
    if set(payload) - allowed:
        raise ValueError("request contains unsupported fields")
    description = payload.get("description")
    if not isinstance(description, str) or not 1 <= len(description.strip()) <= 600:
        raise ValueError("description must be a non-empty string")
    if payload.get("styleMode") not in {"match_existing", "custom"}:
        raise ValueError("styleMode is invalid")
    if ("visualStyle" in payload and payload["visualStyle"] is None) or (
        "baseFootprint" in payload and payload["baseFootprint"] is None
    ):
        raise ValueError("visualStyle and baseFootprint must be objects when provided")
    if "presetName" in payload and (not isinstance(payload["presetName"], str) or len(payload["presetName"]) > 120):
        raise ValueError("presetName is invalid")
    visual_style = clean_visual_style(payload.get("visualStyle"))
    footprint = _base(payload.get("baseFootprint"))
    if os.getenv("CAMPUS_LLM_URL", "").strip() and os.getenv("CAMPUS_LLM_MODEL", "").strip():
        try:
            draft, metadata = request_chat_json(
                "Return a strict SLOTGRID 2.5D building blueprint with modelSpec and visualStyle only.",
                {"description": description, "styleMode": payload["styleMode"], "baseFootprint": footprint,
                 "visualStyle": visual_style}, max_tokens=768,
            )
            if set(draft) - {"modelSpec", "visualStyle"}:
                raise ValueError("model returned unsupported building fields")
            result = {"modelSpec": clean_model_spec(draft.get("modelSpec")),
                      "visualStyle": clean_visual_style(draft.get("visualStyle", visual_style)),
                      "source": "llm", "metadata": metadata}
            if "presetName" in payload:
                result["presetName"] = payload["presetName"]
            return result
        except (OSError, TimeoutError, ValueError, TypeError, KeyError):
            pass
    result = deterministic_blueprint(description, footprint, visual_style)
    if "presetName" in payload:
        result["presetName"] = payload["presetName"]
    return result


__all__ = ["clean_model_spec", "clean_visual_style", "generate_building_style"]
