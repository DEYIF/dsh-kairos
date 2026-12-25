from __future__ import annotations

import hashlib
import json
import uuid
from copy import deepcopy
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from threading import RLock
from typing import Any

from atomic_replace import replace_snapshot


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


SCOPE_KEYS = ("actor", "serviceId", "action")
DELIVERY_KEYS = ("outboxId", "ticketId", "messageId", "playbackId", "actionId")


def event_key(event: dict[str, Any]) -> str:
    if event.get("eventId"):
        return event["eventId"]
    # A legacy client can retry the same event with a fresh receipt timestamp.
    content = {k: v for k, v in event.items() if k not in ("at", "receivedAt", "eventId")}
    return hashlib.sha256(json.dumps(content, sort_keys=True).encode()).hexdigest()


def scoped_to(record: dict[str, Any], supplied: dict[str, Any]) -> bool:
    return all(not record.get(k) or not supplied.get(k) or record[k] == supplied[k]
               for k in (*SCOPE_KEYS, "actionId", "runId"))


def technical_failure(event: dict[str, Any]) -> bool:
    return (event.get("status") in ("channelGone", "channelIgnored", "offline", "failed", "gone")
            or any(code in str(event.get("text")) for code in ("channelGone", "channelIgnored")))


def scope_key(event: dict[str, Any]) -> str:
    return json.dumps([event.get(k) for k in SCOPE_KEYS])


def timestamp(value: str) -> float:
    dt = datetime.fromisoformat(value)
    if not dt.tzinfo:
        raise ValueError("Feedback timestamp must include an offset")
    return dt.timestamp()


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
    actionBindings: dict[str, dict[str, Any]] = field(default_factory=dict)
    deliveryOutcomes: list[dict[str, Any]] = field(default_factory=list)
    reactions: list[dict[str, Any]] = field(default_factory=list)
    reflected: bool = False
    reflectedCount: int = 0
    createdAt: str = field(default_factory=utc_now)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "TraceRecord":
        rec = cls(**raw)
        if rec.reflected and "reflectedCount" not in raw:
            rec.reflectedCount = len(rec.reactions)
        return rec

    def binding_for(self, event: dict[str, Any]) -> dict[str, Any]:
        return self.actionBindings.get(event.get("actionId"), self.routerDecision or {})

    def matches(self, event: dict[str, Any], *, receipts_only: bool = False) -> bool:
        """Every supplied identifier must resolve to the same delivery."""
        keys = [key for key in DELIVERY_KEYS if event.get(key)]
        if not keys:
            return False
        records = self.deliveryOutcomes if receipts_only else [
            *self.deliveryOutcomes, *self.actionBindings.values(), self.routerDecision or {}
        ]
        for receipt in records:
            decision = self.binding_for(receipt)
            if not scoped_to({**decision, **receipt}, event):
                continue
            if all(
                event[key] == (receipt.get(key) or decision.get(key))
                or (key == "outboxId" and event[key] in (receipt.get("outboxIds") or []))
                or (key == "messageId" and event[key] in (receipt.get("messageIds") or []))
                for key in keys
            ):
                return True
        return False

    def feedback_by_action(self) -> list[tuple[dict[str, Any], dict[str, Any]]]:
        """Only real deliveries with one identifiable recipient/action can teach us."""
        result = []
        for reaction in self.reactions:
            if technical_failure(reaction):
                continue
            outcomes = {}
            for row in self.deliveryOutcomes:
                if row.get("status") not in ("sent", "played", "interrupted", "delivered"):
                    continue
                binding = {**self.binding_for(row), **row}
                if not scoped_to(binding, reaction):
                    continue
                if any(reaction.get(k) and reaction[k] != binding.get(k)
                       for k in ("outboxId", "ticketId", "playbackId", "actionId")):
                    continue
                if reaction.get("messageId") and reaction["messageId"] not in row.get("messageIds", []):
                    continue
                key = (scope_key(binding), binding.get("actionId") or binding["outboxId"])
                outcomes[key] = binding
            if len(outcomes) == 1:
                result.append((next(iter(outcomes.values())), reaction))
        return result


class TraceStore:
    """Durable decision trace ledger correlating Gate -> Router -> Delivery -> Reactions."""

    def __init__(self, root: Path) -> None:
        self.root = root / "traces"
        self.root.mkdir(parents=True, exist_ok=True)
        self.path = self.root / "traces.json"
        self.traces: dict[str, TraceRecord] = {}
        self.order: list[str] = []
        self.processed_feedback_ids: dict[str, dict[str, Any]] = {}
        self.pending_reactions: dict[str, dict[str, Any]] = {}
        self.pending_deliveries: dict[str, dict[str, Any]] = {}
        self.preferences: dict[str, dict[str, Any]] = {}
        self._lock = RLock()
        self._load()

    def _load(self) -> None:
        if not self.path.is_file():
            return
        data = json.loads(self.path.read_text(encoding="utf-8"))
        self.order = list(data.get("order", []))
        self.traces = {k: TraceRecord.from_dict(v) for k, v in data.get("traces", {}).items()}
        self.processed_feedback_ids = dict(data.get("feedbackIds", {}))
        self.pending_reactions = dict(data.get("pendingReactions", {}))
        self.pending_deliveries = dict(data.get("pendingDeliveries", {}))
        self.preferences = dict(data.get("preferences", {}))

    def _save(self) -> None:
        tmp = self.path.with_suffix(".tmp")
        payload = {
            "order": self.order,
            "traces": {k: self.traces[k].to_dict() for k in self.order if k in self.traces},
            "feedbackIds": self.processed_feedback_ids,
            "pendingReactions": self.pending_reactions,
            "pendingDeliveries": self.pending_deliveries,
            "preferences": self.preferences,
        }
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        replace_snapshot(tmp, self.path)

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
        with self._lock:
            self.traces[trace_id] = rec
            self.order.append(trace_id)
            # A burst of silent camera observations must not discard the
            # delivery mappings needed for delayed feedback.
            if len(self.order) > 500:
                retained = [k for k in self.order[:-500] if self.traces[k].deliveryOutcomes][-500:]
                self.order = retained + self.order[-500:]
                self.traces = {k: self.traces[k] for k in self.order}
            self._save()
        return rec

    def get(self, trace_id: str) -> TraceRecord | None:
        return self.traces.get(trace_id)

    def recent(self, limit: int = 20) -> list[TraceRecord]:
        with self._lock:
            return [deepcopy(self.traces[tid]) for tid in reversed(self.order[-limit:]) if tid in self.traces]

    def set_router_decision(self, trace_id: str, decision: dict[str, Any]) -> TraceRecord:
        with self._lock:
            rec = self.traces[trace_id]
            previous = rec.binding_for(decision)
            if not scoped_to(previous, decision):
                raise ValueError("Cannot change a trace's action or recipient")
            merged = {**previous, **decision, "outboxIds": list(dict.fromkeys(
                (previous.get("outboxIds") or []) + (decision.get("outboxIds") or [])
            ))}
            if decision.get("actionId"):
                rec.actionBindings[decision["actionId"]] = merged
                rec.routerDecision = {"outcome": decision["outcome"]}
            else:
                rec.routerDecision = merged
            self._reconcile()
            self._save()
            return rec

    def _match(self, event: dict[str, Any]) -> TraceRecord | None:
        # For service reactions, wait for the actual receipt even if the
        # queued intent already contains the action ID.
        receipts_only = bool(event.get("actionId") and event.get("kind") != "explicit_feedback")
        hits = [t for t in self.traces.values() if t.matches(event, receipts_only=receipts_only)]
        return hits[0] if len(hits) == 1 else None

    @staticmethod
    def _retain(pending: dict[str, dict[str, Any]], event: dict[str, Any]) -> None:
        pending.setdefault(event_key(event), {**event, "receivedAt": utc_now()})
        if len(pending) > 500:
            pending.pop(next(iter(pending)))

    @staticmethod
    def _append(rec: TraceRecord, event: dict[str, Any], *, delivery: bool = False) -> None:
        rows = rec.deliveryOutcomes if delivery else rec.reactions
        key = event_key(event)
        if any(event_key(item) == key for item in rows):
            return
        now = utc_now()
        row = {"at": now, "receivedAt": now, **event, "eventId": key}
        if not delivery:
            if technical_failure(row):
                row["polarity"] = "neutral"
            rec.reflected = False
        rows.append(row)

    def _reconcile(self) -> None:
        # Channel completion can precede the Router's decision, and a user
        # reaction can arrive before the channel has returned the message ID.
        for delivery, pending in ((True, self.pending_deliveries), (False, self.pending_reactions)):
            for key, event in list(pending.items()):
                match = self._match({"outboxId": event["outboxId"]} if delivery else event)
                if (match and scoped_to(match.binding_for(event), event)
                        and event.get("traceId", match.traceId) == match.traceId):
                    self._append(match, event, delivery=delivery)
                    del pending[key]

    def add_reaction(self, trace_id: str, reaction: dict[str, Any]) -> TraceRecord:
        with self._lock:
            rec = self.traces[trace_id]
            if not scoped_to(rec.binding_for(reaction), reaction):
                raise ValueError("Reaction does not match the trace or delivery")
            if any(reaction.get(k) for k in DELIVERY_KEYS) and self._match(reaction) is not rec:
                # A known action may be linked before its outbox receipt arrives.
                if not reaction.get("actionId") or not rec.matches({"actionId": reaction["actionId"]}):
                    raise ValueError("Reaction does not match the trace or delivery")
                self._retain(self.pending_reactions, {**reaction, "traceId": trace_id})
            else:
                self._append(rec, reaction)
            self._save()
            return rec

    def match_and_add_reaction(self, reaction: dict[str, Any]) -> str | None:
        with self._lock:
            rec = self._match(reaction)
            if rec is not None:
                self._append(rec, reaction)
            elif any(reaction.get(k) for k in DELIVERY_KEYS):
                self._retain(self.pending_reactions, reaction)
            self._save()
            return rec.traceId if rec else None

    def record_delivery_outcome(self, outbox_id: str, outcome: dict[str, Any]) -> str | None:
        with self._lock:
            event = {**outcome, "outboxId": outbox_id}
            trace_id = event.pop("traceId", None)
            owners = [t for t in self.traces.values() if t.matches({"outboxId": outbox_id})]
            if trace_id:
                rec = self.traces[trace_id]
                if any(owner is not rec for owner in owners):
                    raise ValueError("Outbox ID is already bound to another trace")
            else:
                rec = owners[0] if len(owners) == 1 else None
            if rec is None:
                self._retain(self.pending_deliveries, event)
            elif (not scoped_to(rec.binding_for(event), event)
                  or any(not scoped_to(row, event) for row in rec.deliveryOutcomes
                         if row.get("outboxId") == outbox_id)):
                raise ValueError("Receipt does not match the trace action or recipient")
            else:
                self._append(rec, event, delivery=True)
                self._reconcile()
            self._save()
            return rec.traceId if rec else None

    def unreflected_with_reactions(self) -> list[TraceRecord]:
        with self._lock:
            pending = []
            for rec in self.traces.values():
                if len(rec.reactions) > rec.reflectedCount:
                    snapshot = deepcopy(rec)
                    snapshot.reactions = snapshot.reactions[rec.reflectedCount:]
                    pending.append(snapshot)
            return pending

    def mark_reflected(self, trace_ids: list[str], snapshots: list[TraceRecord] | None = None) -> None:
        with self._lock:
            counts = {t.traceId: t.reflectedCount + len(t.reactions) for t in snapshots or []}
            for tid in trace_ids:
                if tid in self.traces:
                    rec = self.traces[tid]
                    rec.reflectedCount = max(rec.reflectedCount, counts.get(tid, len(rec.reactions)))
                    rec.reflected = rec.reflectedCount == len(rec.reactions)
            self._save()

    def get_feedback_result(self, feedback_id: str) -> dict[str, Any] | None:
        return self.processed_feedback_ids.get(feedback_id)

    def service_feedback(self, actor: str | None = None) -> list[tuple[dict, dict]]:
        """Read an atomic projection without copying observations or conversation history."""
        examples = []
        with self._lock:
            for rec in self.traces.values():
                for binding, reaction in rec.feedback_by_action():
                    if actor is not None and binding.get("actor") != actor:
                        continue
                    action_id = binding.get("actionId")
                    if (not action_id or not all(binding.get(k) for k in SCOPE_KEYS)
                            or action_id not in rec.actionBindings
                            or reaction.get("actionId") != action_id
                            or any(binding[k] != rec.actionBindings[action_id].get(k) for k in SCOPE_KEYS)):
                        continue
                    if any(d.get("actionId") == action_id and d.get("status") in ("cancelled", "withdrawn")
                           for d in rec.deliveryOutcomes):
                        continue
                    examples.append(({k: binding.get(k) for k in ("actionId", "actor", "action", "status", "at")},
                                     {k: reaction.get(k) for k in ("kind", "polarity", "at")}))
        return examples

    def set_preference(self, feedback: dict[str, Any]) -> None:
        with self._lock:
            key = scope_key(feedback)
            prior = self.preferences.get(key)
            at = timestamp(feedback["occurredAt"])
            if prior is None or timestamp(prior["occurredAt"]) < at:
                self.preferences[key] = dict(feedback)
                self._save()

    def preference(self, actor: str, service_id: str, action: str) -> dict[str, Any]:
        scope = {"actor": actor, "serviceId": service_id, "action": action}
        key = scope_key(scope)
        used: set[str] = set()
        interruptions: set[str] = set()
        with self._lock:
            override = self.preferences.get(key, {}).get("preference")
            for rec in self.traces.values():
                for binding, reaction in rec.feedback_by_action():
                    if scope_key(binding) != key:
                        continue
                    action_id = binding.get("actionId") or binding["outboxId"]
                    if reaction["kind"] == "material_used" and reaction["polarity"] == "positive":
                        used.add(action_id)
                    if reaction["kind"] == "barge_in" and (
                        binding["status"] == "interrupted" or reaction["polarity"] == "negative"
                    ):
                        interruptions.add(action_id)
        # One interruption only stops this playback. Report repeated friction
        # independently of adoption; neither signal can override an explicit stop.
        return {
            **scope,
            "used": len(used),
            "interruptions": len(interruptions),
            "recommendation": override or ("reduce" if len(interruptions) >= 2 else "keep"),
        }

    def save_feedback_result(self, feedback_id: str, result: dict[str, Any]) -> None:
        with self._lock:
            self.processed_feedback_ids[feedback_id] = result
            self._save()
