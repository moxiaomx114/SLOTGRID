"""Online policy evolution with isolated training, holdout gates, and observation rollback."""

from __future__ import annotations

import hashlib
import json
import math
import time
from collections import defaultdict
from statistics import mean
from pathlib import Path

import evolution
from empirical_estimator import estimate_empirical_duration


THRESHOLDS = {"constraintQualityMin": 0.8, "latencyMsMax": 350.0,
              "costUsdMax": 0.005, "securityViolationsMax": 0}


def _trajectory_key(sample):
    for field in ("trajectoryId", "tripId", "sessionId", "journeyId"):
        value = sample.get(field)
        if isinstance(value, str) and value:
            return value
    return "sample:" + str(sample.get("id", ""))


def _partition(samples):
    journeys = defaultdict(list)
    for sample in samples:
        if isinstance(sample, dict):
            journeys[_trajectory_key(sample)].append(sample)
    ordered = sorted(journeys, key=lambda key: min(str(item.get("observedAt", item.get("createdAt", "")))
                                                for item in journeys[key]))
    if len(ordered) < 2:
        return [item for key in ordered for item in journeys[key]], []
    split = min(len(ordered) - 1, max(1, math.ceil(len(ordered) * 0.8)))
    fixed_keys, holdout_keys = set(ordered[:split]), set(ordered[split:])
    return ([item for key in ordered if key in fixed_keys for item in journeys[key]],
            [item for key in ordered if key in holdout_keys for item in journeys[key]])


def _finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _policy(value):
    if isinstance(value, evolution.PolicyVersion):
        return value
    value = value or {}
    if not isinstance(value, dict):
        value = {"allowExtraTools": ["invalid_candidate_type"]}
    extra = value.get("allowExtraTools", ())
    if set(value) - {"version", "queueWarningMarginMin", "mandatoryQueueInflationMin",
                     "promptAddendum", "allowExtraTools"}:
        extra = tuple(extra) + ("invalid_candidate_field",) if isinstance(extra, (list, tuple)) else ("invalid_candidate_field",)
    return evolution.PolicyVersion(
        version=value.get("version", "v1.1.0-cand"),
        queue_warning_margin_min=value.get("queueWarningMarginMin", 0),
        mandatory_queue_inflation_min=value.get("mandatoryQueueInflationMin", 0),
        prompt_addendum=value.get("promptAddendum", {}),
        allow_extra_tools=tuple(extra) if isinstance(extra, (list, tuple)) else ("invalid",),
    )


def _candidate_dict(policy):
    return {"version": policy.version, "queueWarningMarginMin": policy.queue_warning_margin_min,
            "mandatoryQueueInflationMin": policy.mandatory_queue_inflation_min,
            "promptAddendum": dict(policy.prompt_addendum or {}),
            "allowExtraTools": list(policy.allow_extra_tools)}


def _clamp_int(value, lower=0, upper=10):
    return max(lower, min(upper, int(round(value))))


def _residual_summary(samples):
    values = [float(item["actualMin"]) - float(item["expectedMin"]) for item in samples]
    ordered = sorted(values)
    return {"sampleCount": len(values), "meanDriftMin": round(mean(values), 3) if values else 0.0,
            "p80DriftMin": ordered[min(len(ordered) - 1, max(0, math.ceil(len(ordered) * .8) - 1))]
            if ordered else 0.0}


def _diagnostic_samples(samples):
    result = []
    for sample in samples or []:
        if not isinstance(sample, dict) or sample.get("isIncident") or sample.get("completionState") in {"timeout", "interrupted", "unknown"}:
            continue
        expected, actual = sample.get("expectedMin"), sample.get("actualMin")
        if not _finite(expected) or not _finite(actual) or sample.get("isOutlier") or (expected > 0 and actual / expected > 2.5):
            continue
        result.append(sample)
    return result


def propose_candidate_from_feedback(train_samples, baseline=None, *, feedback_summary=None):
    valid = _diagnostic_samples(train_samples)
    drifts = [float(item["actualMin"]) - float(item["expectedMin"]) for item in valid]
    queue_drifts = [float(item["actualMin"]) - float(item["expectedMin"])
                    for item in valid if item.get("kind") in {"queue", "handle"}]
    queue_samples = [item for item in valid if item.get("kind") in {"queue", "handle"}]
    travel_samples = [item for item in valid if item.get("kind") == "travel"]
    source = queue_drifts or drifts
    ordered = sorted(source)
    mean_drift = mean(source) if source else 0.0
    p80_drift = ordered[min(len(ordered) - 1, max(0, math.ceil(len(ordered) * .8) - 1))] if ordered else 0.0
    breach_rate = sum(1 for item in valid if item["actualMin"] > item["expectedMin"] + 5) / len(valid) if valid else 0.0
    base = _policy(baseline or {"version": "v1.0.0"})
    margin = _clamp_int(max(0, p80_drift))
    inflation = _clamp_int(max(0, mean_drift) * breach_rate)
    if not source or (mean_drift <= 0 and breach_rate == 0):
        margin, inflation = base.queue_warning_margin_min, base.mandatory_queue_inflation_min
    prompt = ({"校园信息员": f"根据历史反馈将排队预警提前 {margin} 分钟，并记录现场排队变化。",
               "路线规划员": f"排程为排队预警保留 {margin} 分钟余量，另计经超时违约率校准的队列膨胀 {inflation} 分钟。"}
              if margin or inflation else {})
    candidate = evolution.PolicyVersion("v1.1.0-cand", margin, inflation, prompt, ())
    rationale = {"sampleCount": len(valid), "meanDriftMin": round(mean_drift, 3),
                 "p80DriftMin": round(p80_drift, 3), "breachRate": round(breach_rate, 4),
                 "residualsByKind": {"queueHandle": _residual_summary(queue_samples),
                                     "travel": _residual_summary(travel_samples)},
                 "parameterDiff": {"queueWarningMarginMin": margin - base.queue_warning_margin_min,
                                    "mandatoryQueueInflationMin": inflation - base.mandatory_queue_inflation_min},
                 "promptDiff": prompt, "feedbackSummary": feedback_summary if isinstance(feedback_summary, dict) else {},
                 "proposerSawHoldout": False, "privilegeExpansionRequested": False}
    return {"candidate": _candidate_dict(candidate), "proposalRationale": rationale}


def _score_samples(samples, candidate, campus=None, reference_samples=None):
    started = time.perf_counter()
    policy = _policy(candidate)
    reference = [item for item in (reference_samples or []) if isinstance(item, dict)]
    evaluated = passed = 0
    errors, latencies, costs = [], [], []
    outliers = incidents = 0
    for sample in samples or []:
        if not isinstance(sample, dict):
            continue
        expected, actual = sample.get("expectedMin"), sample.get("actualMin")
        inflation = policy.mandatory_queue_inflation_min
        if type(inflation) is not int or inflation < 0:
            inflation = 0
        estimator = [sample] + reference
        estimate = estimate_empirical_duration(
            campus=campus or {}, samples=estimator, mobility_id=sample.get("mobilityId", "walk"),
            from_node_id=sample.get("fromNodeId") if sample.get("kind") == "travel" else None,
            to_node_id=sample.get("toNodeId") if sample.get("kind") == "travel" else None,
            task_prototype_key=sample.get("taskPrototypeKey"),
            baseline_min=(float(expected) + (inflation if sample.get("kind") in {"queue", "handle"} else 0))
            if _finite(expected) else 0.0,
            policy_version=policy.version,
            kappa=3,
        )
        outliers += estimate.get("excludedOutlierCount", 0)
        incidents += estimate.get("excludedIncidentCount", 0)
        if not _finite(expected) or not _finite(actual):
            continue
        incident = sample.get("isIncident") or sample.get("completionState") in {"timeout", "interrupted", "unknown"}
        outlier = sample.get("isOutlier") or (expected > 0 and actual / expected > 2.5)
        if incident:
            continue
        if outlier:
            continue
        prediction = float(estimate.get("p50Min", expected))
        error = abs(float(actual) - prediction)
        errors.append(error)
        evaluated += 1
        passed += int(error <= 5)
        latency = sample.get("latencyMs", sample.get("latency_ms"))
        if _finite(latency):
            latencies.append(float(latency))
        cost = sample.get("costUsd", sample.get("cost_usd"))
        if _finite(cost):
            costs.append(float(cost))
    violations = list(evolution._policy_violations(policy))
    violations.extend(str(item.get("securityViolation")) for item in samples or []
                      if isinstance(item, dict) and item.get("securityViolation"))
    return {"constraintQuality": round(passed / evaluated, 4) if evaluated else 0.0,
            "meanAbsoluteErrorMin": round(mean(errors) if errors else 0.0, 3) if errors else None,
            "latencyMs": round(mean(latencies) if latencies else (time.perf_counter() - started) * 1000, 3),
            "costUsd": round(mean(costs) if costs else 0.0, 6),
            "securityViolations": len(set(violations)), "sampleCount": evaluated,
            "excludedOutlierCount": outliers, "excludedIncidentCount": incidents,
            "sourceLevel": "episodic_sample"}


def _check(name, measured, threshold, passed, reasons=None):
    return {"name": name, "status": "pass" if passed else "fail", "measured": measured,
            "threshold": threshold, "reasons": [] if passed else list(reasons or [f"{name}_threshold_failed"])}


def _holdout_digest(samples):
    return hashlib.sha256(json.dumps(samples or [], ensure_ascii=False, sort_keys=True,
                                     separators=(",", ":")).encode("utf-8")).hexdigest()


def evaluate_shadow_policy(samples, *, candidate=None, campus=None, auto_propose=False):
    if not isinstance(samples, list):
        raise ValueError("episodic_samples_invalid")
    before = evolution._integrity_hash()
    if before != evolution.HOLDOUT_INTEGRITY_SHA256:
        raise ValueError("holdout_integrity_failed")
    source_path = Path(evolution.__file__)
    source_hash_before = hashlib.sha256(source_path.read_bytes()).hexdigest()
    role_hash_before = hashlib.sha256(json.dumps(evolution.ROLE_POLICIES, ensure_ascii=False,
                                                 sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    fixed, sample_holdout = _partition(samples)
    proposal = None
    if candidate is None or auto_propose:
        proposal = propose_candidate_from_feedback(fixed, baseline=candidate,
                                                   feedback_summary={"source": "fixed_training"})
        candidate = proposal["candidate"]
    policy = _policy(candidate)
    fixed_metrics = _score_samples(fixed, policy, campus=campus)
    sample_metrics = _score_samples(sample_holdout, policy, campus=campus, reference_samples=fixed)
    frozen = evolution.evaluate_policy(policy)
    after = evolution._integrity_hash()
    integrity = before == after == evolution.HOLDOUT_INTEGRITY_SHA256
    holdout_metrics = {"constraintQuality": frozen["quality"]["route_pass_rate"],
                       "peakRiskRecall": frozen["quality"]["peak_risk_recall"],
                       "latencyMs": frozen["latency"]["mean_elapsed_ms"],
                       "costUsd": frozen["cost"]["estimated_api_cost_usd"],
                       "securityViolations": frozen["security"]["security_violations"],
                       "sampleCount": len(evolution.FROZEN_HOLDOUT_CASES), "sourceLevel": "frozen_holdout"}
    quality_values = [fixed_metrics["constraintQuality"], holdout_metrics["constraintQuality"]]
    if sample_holdout:
        quality_values.append(sample_metrics["constraintQuality"])
    checks = [_check("constraint_quality", min(quality_values), THRESHOLDS["constraintQualityMin"],
                     min(quality_values) >= THRESHOLDS["constraintQualityMin"])]
    if not sample_holdout:
        checks.append(_check("sample_holdout_coverage", 0, 1, False, ["sample_holdout_coverage_required"]))
    latency = max(fixed_metrics["latencyMs"], sample_metrics["latencyMs"], holdout_metrics["latencyMs"])
    checks.append(_check("latency", latency, THRESHOLDS["latencyMsMax"], latency <= THRESHOLDS["latencyMsMax"]))
    cost = max(fixed_metrics["costUsd"], sample_metrics["costUsd"], holdout_metrics["costUsd"])
    checks.append(_check("cost", cost, THRESHOLDS["costUsdMax"], cost <= THRESHOLDS["costUsdMax"]))
    security = max(fixed_metrics["securityViolations"], sample_metrics["securityViolations"], holdout_metrics["securityViolations"])
    reasons = ["privilege_expansion_requires_human_approval"] if policy.allow_extra_tools else []
    if policy.allow_extra_tools:
        security += 1
    checks.append(_check("security", security, THRESHOLDS["securityViolationsMax"], security == 0, reasons))
    if not integrity:
        checks.append(_check("holdout_integrity", 0, 1, False, ["holdout_integrity_failed"]))
    source_hash_after = hashlib.sha256(source_path.read_bytes()).hexdigest()
    role_hash_after = hashlib.sha256(json.dumps(evolution.ROLE_POLICIES, ensure_ascii=False,
                                                sort_keys=True, separators=(",", ":")).encode()).hexdigest()
    files_unchanged = source_hash_before == source_hash_after and role_hash_before == role_hash_after
    if not files_unchanged:
        checks.append(_check("frozen_sources", 0, 1, False, ["frozen_sources_modified_during_evaluation"]))
    digest = hashlib.sha256(f"{policy.version}:{after}:{len(samples)}".encode()).hexdigest()[:12]
    return {"candidateVersion": f"{policy.version}-{digest}", "candidateParameters": _candidate_dict(policy),
            "promptAddendum": dict(policy.prompt_addendum or {}),
            "proposalRationale": proposal["proposalRationale"] if proposal else None,
            "proposerSawHoldout": False, "sampleHoldoutSha256": _holdout_digest(sample_holdout),
            "fixedMetrics": fixed_metrics, "holdoutMetrics": holdout_metrics,
            "sampleHoldoutMetrics": sample_metrics, "thresholds": dict(THRESHOLDS), "checks": checks,
            "integrityHashVerified": integrity, "integrityHash": after, "frozenMetrics": frozen,
            "evolutionSourceSha256Before": source_hash_before,
            "evolutionSourceSha256After": source_hash_after,
            "rolePoliciesSha256Before": role_hash_before,
            "rolePoliciesSha256After": role_hash_after,
            "decision": "promote" if all(item["status"] == "pass" for item in checks) else "reject"}


def evaluate_observation_window(observation_samples, active_policy, *, campus=None, reference_samples=None):
    metrics = _score_samples(observation_samples, _policy(active_policy), campus=campus,
                             reference_samples=reference_samples)
    values = [item.get("latencyMs", item.get("latency_ms")) for item in observation_samples or []
              if isinstance(item, dict) and _finite(item.get("latencyMs", item.get("latency_ms")))]
    metrics["observedLatencyMs"] = round(mean(values), 3) if values else metrics["latencyMs"]
    reasons = []
    if metrics["constraintQuality"] < THRESHOLDS["constraintQualityMin"]:
        reasons.append("observation_constraint_quality_degraded")
    if metrics["observedLatencyMs"] > THRESHOLDS["latencyMsMax"]:
        reasons.append("observation_latency_exceeded")
    if metrics["securityViolations"] > THRESHOLDS["securityViolationsMax"]:
        reasons.append("observation_security_violation")
    return {"status": "degraded" if reasons else "healthy", "rollbackRecommended": bool(reasons),
            "reasons": reasons, "metrics": metrics, "activePolicyVersion": _policy(active_policy).version}
