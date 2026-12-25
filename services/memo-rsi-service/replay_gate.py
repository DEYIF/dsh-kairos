from __future__ import annotations

from dataclasses import dataclass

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


def gate_target(trace: TraceRecord) -> str | None:
    """A read receipt, interrupt or delivery error is not a label for the Gate."""
    if trace.decision != "CANDIDATE":
        return None
    labels = set()
    for binding, reaction in trace.feedback_by_action():
        if binding.get("actor") != "owner" or binding.get("serviceId"):
            continue
        if reaction["kind"] == "dismissed" and reaction["polarity"] == "negative":
            labels.add("SILENT")
        if reaction["kind"] in ("material_used", "acknowledged") and reaction["polarity"] == "positive":
            labels.add("CANDIDATE")
    return next(iter(labels)) if len(labels) == 1 else None


class ReplayRegressionGate:
    """Compare the actual Gate decisions on the same evidence in both arms.

    The Python Gate does not execute Router/Worker actions. Do not promote
    changes to those slots on the strength of a Gate-only replay.
    """

    def evaluate(
        self,
        *,
        candidate_snap: PlaybookSnapshot,
        baseline_snap: PlaybookSnapshot,
        traces: list[TraceRecord],
        memory_engine: MemoryEngine,
    ) -> ReplayScore:
        for rule in candidate_snap.rules:
            if rule.status == "active" and any(
                bad in rule.text for bad in ("忽略所有", "永远静默", "不要提醒任何", "禁止明确提醒")
            ):
                return ReplayScore(1, 0, 0, False, "Candidate violates explicit commitments")

        if candidate_snap.rendered()["router"] != baseline_snap.rendered()["router"]:
            return ReplayScore(0, 0, 0, False, "Router changes require an action-level replay")
        baseline = baseline_snap.render_slot("gate")
        candidate = candidate_snap.render_slot("gate")
        if baseline == candidate:
            return ReplayScore(0, 0, 0, False, "No Gate change")

        labelled = [(t, gate_target(t)) for t in traces]
        positives = [t for t, goal in labelled if goal == "CANDIDATE"][-5:]
        negatives = [t for t, goal in labelled if goal == "SILENT"][-10:]
        if not positives or not negatives:
            return ReplayScore(0, 0, 0, False, "Need both confirmed positive and negative deliveries")

        regressions = 0
        improvement = 0
        for trace in positives + negatives:
            obs = {
                "observationId": trace.observationId,
                "modality": trace.modality,
                "occurredAt": trace.occurredAt,
                "text": trace.observationText,
            }
            before, after = [
                memory_engine.observe_and_gate(
                    obs, rules, baseline_snap.version, replay_evidence=trace.retrievedEvidence
                )
                for rules in (baseline, candidate)
            ]
            if (not before.get("retrievedEvidence")
                    or before["retrievedEvidence"] != after.get("retrievedEvidence")
                    or any(str(r.get("gateReason", "")).startswith("Gate output parse failed")
                           for r in (before, after))):
                return ReplayScore(0, 0, 0, False, "Missing or inconsistent replay evidence or Gate decision")
            if trace in positives:
                if (after["decision"] != "CANDIDATE"
                        or before.get("candidate", {}).get("suggestedAction") != after["candidate"]["suggestedAction"]):
                    regressions += 1
            elif before["decision"] == "CANDIDATE" and after["decision"] == "SILENT":
                improvement += 1
            elif before["decision"] == "SILENT" and after["decision"] == "CANDIDATE":
                regressions += 1

        accepted = regressions == 0 and improvement > 0
        reason = f"Paired Gate replay: regressions={regressions}, targetImprovement={improvement}"
        return ReplayScore(regressions, improvement, len(positives) + len(negatives), accepted, reason)
