from __future__ import annotations

import json
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


@dataclass
class TraceRecord:
    traceId: str
    observationId: str
    modality: str
    occurredAt: str
    observationText: str
    retrievedEvidence: list[dict[str, Any]]
    decision: str  # "SILENT" | "CANDIDATE"
    playbookVersionAtGate: int
    memoryIndexVersion: int
    candidate: dict[str, Any] | None = None
    gateReason: str = ""
    routerDecision: dict[str, Any] | None = None
    deliveryOutcomes: list[dict[str, Any]] = field(default_factory=list)
    reactions: list[dict[str, Any]] = field(default_factory=list)
    reflected: bool = False
    createdAt: str = field(default_factory=utc_now)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "TraceRecord":
        return cls(**raw)


class TraceStore:
    """Durable decision trace ledger correlating Gate -> Router -> Delivery -> Reactions."""

    def __init__(self, root: Path) -> None:
        self.root = root / "traces"
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "traces.json"
        self.traces: dict[str, TraceRecord] = {}
        self.order: list[str] = []
        self.processed_feedback_ids: dict[str, dict[str, Any]] = {}
        self._load()

    def _load(self) -> None:
        if not self.path.is_file():
            return
        data = json.loads(self.path.read_text(encoding="utf-8"))
        self.order = list(data.get("order", []))
        self.traces = {k: TraceRecord.from_dict(v) for k, v in data.get("traces", {}).items()}
        self.processed_feedback_ids = dict(data.get("feedbackIds", {}))

    def _save(self) -> None:
        tmp = self.path.with_suffix(".tmp")
        payload = {
            "order": self.order[-500:],
            "traces": {k: self.traces[k].to_dict() for k in self.order[-500:] if k in self.traces},
            "feedbackIds": self.processed_feedback_ids,
        }
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.path)

    def create(
        self,
        *,
        observation_id: str,
        modality: str,
        occurred_at: str,
        observation_text: str,
        retrieved_evidence: list[dict[str, Any]],
        decision: str,
        playbook_version: int,
        memory_index_version: int,
        candidate: dict[str, Any] | None = None,
        gate_reason: str = "",
    ) -> TraceRecord:
        trace_id = f"tr_{uuid.uuid4().hex[:12]}"
        rec = TraceRecord(
            traceId=trace_id,
            observationId=observation_id,
            modality=modality,
            occurredAt=occurred_at,
            observationText=observation_text,
            retrievedEvidence=retrieved_evidence,
            decision=decision,
            playbookVersionAtGate=playbook_version,
            memoryIndexVersion=memory_index_version,
            candidate=candidate,
            gateReason=gate_reason,
        )
        self.traces[trace_id] = rec
        self.order.append(trace_id)
        self._save()
        return rec

    def get(self, trace_id: str) -> TraceRecord | None:
        return self.traces.get(trace_id)

    def recent(self, limit: int = 20) -> list[TraceRecord]:
        ids = self.order[-limit:]
        return [self.traces[tid] for tid in reversed(ids) if tid in self.traces]

    def set_router_decision(self, trace_id: str, decision: dict[str, Any]) -> TraceRecord:
        rec = self.traces.get(trace_id)
        if rec is None:
            raise KeyError(f"Unknown traceId: {trace_id}")
        rec.routerDecision = decision
        self._save()
        return rec

    def add_reaction(self, trace_id: str, reaction: dict[str, Any]) -> TraceRecord:
        rec = self.traces.get(trace_id)
        if rec is None:
            raise KeyError(f"Unknown traceId: {trace_id}")
        rec.reactions.append({"at": utc_now(), **reaction})
        self._save()
        return rec

    def match_and_add_reaction(self, reaction: dict[str, Any]) -> str | None:
        outbox_id = reaction.get("outboxId")
        ticket_id = reaction.get("ticketId")
        for tid in reversed(self.order):
            rec = self.traces.get(tid)
            if rec is None or rec.routerDecision is None:
                continue
            rd = rec.routerDecision
            if outbox_id and outbox_id in (rd.get("outboxIds") or []):
                self.add_reaction(tid, reaction)
                return tid
            if ticket_id and rd.get("ticketId") == ticket_id:
                self.add_reaction(tid, reaction)
                return tid
        # Fallback: latest notified/worker_dispatched candidate trace
        for tid in reversed(self.order):
            rec = self.traces.get(tid)
            if rec and rec.decision == "CANDIDATE" and rec.routerDecision and rec.routerDecision.get("outcome") in ("notified", "worker_dispatched"):
                self.add_reaction(tid, reaction)
                return tid
        return None

    def record_delivery_outcome(self, outbox_id: str, outcome: dict[str, Any]) -> str | None:
        for tid in reversed(self.order):
            rec = self.traces.get(tid)
            if rec is None or rec.routerDecision is None:
                continue
            if outbox_id in (rec.routerDecision.get("outboxIds") or []):
                rec.deliveryOutcomes.append({"outboxId": outbox_id, "at": utc_now(), **outcome})
                self._save()
                return tid
        return None

    def unreflected_with_reactions(self) -> list[TraceRecord]:
        return [
            self.traces[tid]
            for tid in self.order
            if tid in self.traces and not self.traces[tid].reflected and self.traces[tid].reactions
        ]

    def mark_reflected(self, trace_ids: list[str]) -> None:
        for tid in trace_ids:
            if tid in self.traces:
                self.traces[tid].reflected = True
        self._save()

    def get_feedback_result(self, feedback_id: str) -> dict[str, Any] | None:
        return self.processed_feedback_ids.get(feedback_id)

    def save_feedback_result(self, feedback_id: str, result: dict[str, Any]) -> None:
        self.processed_feedback_ids[feedback_id] = result
        self._save()
