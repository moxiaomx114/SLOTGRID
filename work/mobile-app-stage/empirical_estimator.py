"""Deterministic empirical-v1 duration estimates shared with the mobile client."""

from __future__ import annotations

import math
from typing import Any


def _round6(value: float) -> float:
    return math.floor(value * 1_000_000 + 0.5) / 1_000_000


def _campus_baseline(
    campus: dict[str, Any],
    from_node_id: str | None,
    to_node_id: str | None,
    mobility_id: str,
) -> float:
    if not from_node_id or not to_node_id or from_node_id == to_node_id:
        return 0.0

    edges = campus.get("edges", [])
    best = {from_node_id: 0.0}
    queue = [(0.0, from_node_id)]
    while queue:
        queue.sort(key=lambda item: item[0])
        minutes, node_id = queue.pop(0)
        if node_id == to_node_id:
            return minutes
        for edge in edges:
            if edge.get("attr") == "blocked" or (
                edge.get("attr") == "stairs" and mobility_id in {"bike", "ebike"}
            ):
                continue
            if edge.get("from") == node_id:
                next_node = edge.get("to")
            elif edge.get("to") == node_id:
                next_node = edge.get("from")
            else:
                next_node = None
            if not next_node:
                continue

            walk_min = _number_or_zero(edge.get("walkMin"))
            edge_minutes = (
                walk_min
                if mobility_id in {"walk", "snow"}
                else _number_or_zero(edge.get("bikeMin")) or walk_min * 4.8 / 13.5
            )
            candidate = minutes + edge_minutes
            if candidate < best.get(next_node, math.inf):
                best[next_node] = candidate
                queue.append((candidate, next_node))
    return 0.0


def _number_or_zero(value: Any) -> float:
    try:
        number = float(value)
    except (TypeError, ValueError):
        return 0.0
    return number if math.isfinite(number) else 0.0


def _valid_samples(samples: list[dict[str, Any]]) -> list[dict[str, Any]]:
    valid, _, _ = _filter_samples(samples)
    return valid


def _filter_samples(samples: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int, int]:
    valid = []
    excluded_outliers = 0
    excluded_incidents = 0
    for sample in samples or []:
        if not isinstance(sample, dict):
            continue
        incident = sample.get("isIncident") or sample.get("completionState") in {
            "timeout", "interrupted", "unknown",
        }
        expected = sample.get("expectedMin")
        actual = sample.get("actualMin")
        outlier = bool(sample.get("isOutlier")) or (
            _is_finite_number(expected) and _is_finite_number(actual)
            and expected > 0 and actual / expected > 2.5
        )
        if outlier:
            excluded_outliers += 1
        if incident:
            excluded_incidents += 1
        if incident:
            continue
        if not _is_finite_number(expected) or not _is_finite_number(actual):
            continue
        if outlier:
            continue
        valid.append(sample)
    return valid, excluded_outliers, excluded_incidents


def _is_finite_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _quantile(values: list[float], percentile: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, math.ceil(percentile * len(ordered)) - 1)
    return ordered[index]


def estimate_empirical_duration(
    *,
    campus: dict[str, Any],
    samples: list[dict[str, Any]],
    mobility_id: str,
    from_node_id: str | None = None,
    to_node_id: str | None = None,
    task_prototype_key: str | None = None,
    environment: str | None = None,
    policy_version: str | None = None,
    baseline_min: float | None = None,
    kappa: float | None = None,
) -> dict[str, Any]:
    del environment
    model_version = f"empirical-v1:{policy_version}" if policy_version else "empirical-v1"
    baseline = max(
        0.0,
        baseline_min
        if baseline_min is not None
        else _campus_baseline(campus, from_node_id, to_node_id, mobility_id),
    )
    valid, excluded_outliers, excluded_incidents = _filter_samples(samples)
    if from_node_id and to_node_id:
        matching = [
            sample for sample in valid
            if sample.get("mobilityId") == mobility_id
            and sample.get("kind") == "travel"
            and sample.get("fromNodeId") == from_node_id
            and sample.get("toNodeId") == to_node_id
        ]
    else:
        matching = [
            sample for sample in valid
            if sample.get("mobilityId") == mobility_id
            and bool(task_prototype_key)
            and sample.get("taskPrototypeKey") == task_prototype_key
        ]
    route_samples = [sample for sample in matching if sample.get("kind") == "travel"]
    task_samples = [sample for sample in matching if sample.get("kind") != "travel"]
    selected = route_samples or task_samples

    if not selected or baseline <= 0:
        reason = "no-valid-matching-samples" if baseline > 0 else "no-baseline-route"
        uncertainty = 1.0 if baseline > 0 else None
        return {
            "p50Min": _round6(baseline),
            "p80Min": _round6(baseline),
            "p90Min": _round6(baseline),
            "rawCount": 0,
            "effectiveCount": 0,
            "uncertainty": uncertainty,
            "sourceLevel": "baseline",
            "fallbackReason": reason,
            "modelVersion": model_version,
            "excludedOutlierCount": excluded_outliers,
            "excludedIncidentCount": excluded_incidents,
        }

    residuals = [
        sample["actualMin"] / max(0.5, sample["expectedMin"])
        for sample in selected
    ]
    effective_count = len(residuals)
    shrink_weight = effective_count / (effective_count + max(0.1, kappa if kappa is not None else 3))

    def estimate(percentile: float) -> float:
        return _round6(baseline * (1 + shrink_weight * (_quantile(residuals, percentile) - 1)))

    return {
        "p50Min": estimate(0.5),
        "p80Min": estimate(0.8),
        "p90Min": estimate(0.9),
        "rawCount": len(selected),
        "effectiveCount": effective_count,
        "uncertainty": _round6(1 / math.sqrt(effective_count)),
        "sourceLevel": "route" if route_samples else "task" if task_samples else "mobility",
        "fallbackReason": None,
        "modelVersion": model_version,
        "excludedOutlierCount": excluded_outliers,
        "excludedIncidentCount": excluded_incidents,
    }
