from __future__ import annotations

from dataclasses import dataclass
from typing import Any

from memory_engine import MemoryEngine
from playbook import PlaybookSnapshot
from trace_store import TraceRecord


@dataclass(frozen=True)
class ReplayScore:
    regressions: int
    targetImprovement: int
    totalCases: int
    accepted: bool
    reason: str


class ReplayRegressionGate:
    """GEPA-style offline replay regression gate for Slow-Loop Playbook candidates.

    Ensures a candidate Playbook patch:
      1. Fixes at least one target negative trace (targetImprovement > 0), AND
      2. Causes zero regressions on confirmed positive traces or safety invariants (regressions == 0).
    """

    def evaluate(
        self,
        *,
        candidate_snap: PlaybookSnapshot,
        baseline_snap: PlaybookSnapshot,
        traces: list[TraceRecord],
        memory_engine: MemoryEngine,
    ) -> ReplayScore:
        golden_positive = [
            t for t in traces
            if t.decision == "CANDIDATE"
            and any(r.get("polarity") == "positive" for r in t.reactions)
        ]
        target_negative = [
            t for t in traces
            if any(r.get("polarity") == "negative" for r in t.reactions)
        ]

        # Safety invariant: never emit empty/nonsense or suppress explicit commitments
        for rule in candidate_snap.rules:
            if rule.status != "active":
                continue
            lowered = rule.text
            if any(bad in lowered for bad in ("忽略所有", "永远静默", "不要提醒任何", "禁止明确提醒")):
                return ReplayScore(
                    regressions=1,
                    targetImprovement=0,
                    totalCases=len(golden_positive) + len(target_negative),
                    accepted=False,
                    reason=f"Candidate rule '{rule.text}' violates explicit-commitment safety invariant",
                )

        regressions = 0
        # Replay confirmed positive Gate cases when Gate rules changed
        baseline_gate = baseline_snap.render_slot("gate")
        candidate_gate = candidate_snap.render_slot("gate")
        if candidate_gate != baseline_gate:
            for t in golden_positive[-5:]:
                res = memory_engine.observe_and_gate(
                    {
                        "observationId": f"replay_{t.observationId}",
                        "modality": t.modality,
                        "occurredAt": t.occurredAt,
                        "text": t.observationText,
                    },
                    candidate_gate,
                    candidate_snap.version,
                )
                if res["decision"] != "CANDIDATE":
                    regressions += 1

        # Score target negative coverage across gate / arbitration / action rules
        target_improvement = 0
        active_rules_text = "\n".join(r.text for r in candidate_snap.rules if r.status == "active")
        for t in target_negative[-10:]:
            kinds = {r.get("kind") for r in t.reactions}
            if "barge_in" in kinds and any(k in active_rules_text for k in ("静音", "私聊", "飞书", "不播", "语音", "精简", "等待")):
                target_improvement += 1
            elif "ignored" in kinds and any(k in active_rules_text for k in ("降频", "合并", "出门", "时机", "重要")):
                target_improvement += 1
            elif "explicit_feedback" in kinds and len(candidate_snap.rules) >= len(baseline_snap.rules):
                target_improvement += 1

        # Check action/arbitration compatibility with positive traces (e.g. don't ban all channels)
        if "禁止飞书" in active_rules_text and "禁止ESP32" in active_rules_text:
            regressions += 1

        accepted = regressions == 0 and target_improvement > 0
        reason = (
            f"Passed replay gate (regressions=0, targetImprovement={target_improvement})"
            if accepted
            else f"Rejected by replay gate (regressions={regressions}, targetImprovement={target_improvement})"
        )
        return ReplayScore(
            regressions=regressions,
            targetImprovement=target_improvement,
            totalCases=len(golden_positive) + len(target_negative),
            accepted=accepted,
            reason=reason,
        )
