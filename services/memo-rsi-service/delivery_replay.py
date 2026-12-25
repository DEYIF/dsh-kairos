"""A scoped action comparison. A channel cost is never a negative Gate label."""
from __future__ import annotations

import hashlib
import json
from collections import defaultdict
from datetime import datetime, timezone
from typing import Any

from trace_store import TraceStore, timestamp

# Consistent UTC windows at both ends. No preferred time or task is preselected.
WINDOW_HOURS = 4
HISTORY_SECONDS = 30 * 86400


def _bucket(seconds: float) -> int:
    return datetime.fromtimestamp(seconds, timezone.utc).hour // WINDOW_HOURS


def _score(actor: str, bucket: int, rows: dict[str, set[str]]) -> dict[str, Any]:
    # Compare on distinct labelled actions, not reaction counts. The two
    # channels have different observable outcomes; unlabelled actions are
    # never treated as successful counterfactual deliveries.
    cost = {aid for aid, signs in rows.items() if "interrupted" in signs}
    value = {aid for aid, signs in rows.items() if "text_used" in signs}
    regressions = {aid for aid, signs in rows.items() if signs.intersection({"voice_used", "text_rejected"})}
    supported = len(cost) >= 2 and len(value) >= 2 and not cost.intersection(value)
    def replay(candidate: str) -> dict[str, int]:
        chosen = "voice_used" if candidate == "voice" else "text_used"
        rejected = "interrupted" if candidate == "voice" else "text_rejected"
        return {
            "matchesUse": sum(chosen in signs for signs in rows.values()),
            "matchesFriction": sum(rejected in signs for signs in rows.values()),
        }

    before = replay("voice")
    after = replay("message")
    accepted = (supported and not regressions and after["matchesUse"] > before["matchesUse"]
                and after["matchesFriction"] < before["matchesFriction"])
    fingerprint = json.dumps([actor, bucket, sorted(cost), sorted(value), sorted(regressions)])
    return {
        "actor": actor, "bucket": bucket, "baseline": "voice", "candidate": "message",
        "policyId": hashlib.sha256(fingerprint.encode()).hexdigest()[:24],
        "interruptions": len(cost), "textUsed": len(value), "regressions": len(regressions),
        "accepted": accepted, "selected": "message" if accepted else "voice",
        "before": before, "after": after,
        "reason": "regression" if regressions else "paired_support" if accepted else "insufficient_support",
    }


def candidates(store: TraceStore, actor: str | None = None, at: str | None = None) -> list[dict[str, Any]]:
    try:
        end = timestamp(at) if at else None
        target = _bucket(end) if end is not None else None
    except (TypeError, ValueError, OSError, OverflowError):
        return []
    cases: dict[tuple[str, int], dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))
    for delivery, reaction in store.service_feedback(actor):
        try:
            moment = timestamp(delivery["at"])
            bucket = _bucket(moment)
            when = timestamp(reaction["at"])
        except (KeyError, TypeError, ValueError, OSError, OverflowError):
            continue
        if when < moment or (end is not None and (bucket != target or when > end or end - moment > HISTORY_SECONDS)):
            continue
        channel = delivery["action"]
        status = delivery["status"]
        kind = reaction.get("kind")
        polarity = reaction.get("polarity")
        signals = cases[(delivery["actor"], bucket)][delivery["actionId"]]
        if channel == "voice":
            if status == "interrupted" and kind == "barge_in":
                signals.add("interrupted")
            if status == "played" and kind in ("acknowledged", "material_used") and polarity == "positive":
                signals.add("voice_used")
        elif channel in ("message", "report") and status in ("sent", "delivered"):
            if kind == "material_used" and polarity == "positive":
                signals.add("text_used")
            if kind == "dismissed" and polarity == "negative":
                signals.add("text_rejected")
    return [_score(user, bucket, rows) for (user, bucket), rows in cases.items()]

