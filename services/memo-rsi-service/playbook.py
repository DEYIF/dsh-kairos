from __future__ import annotations

import json
import uuid
from dataclasses import asdict, dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Literal

from atomic_replace import replace_snapshot

PlaybookSlot = Literal["gate", "agenda", "arbitration", "action"]
SLOTS: tuple[PlaybookSlot, ...] = ("gate", "agenda", "arbitration", "action")


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


@dataclass
class PlaybookRule:
    id: str
    slot: PlaybookSlot
    scope: str
    kind: Literal["tactical", "strategic"]
    text: str
    source: Literal["explicit_feedback", "implicit_reflection"]
    confidence: float = 0.9
    helpfulCount: int = 0
    harmfulCount: int = 0
    evidenceTraceIds: list[str] = field(default_factory=list)
    status: Literal["active", "superseded", "rolled_back"] = "active"
    createdAt: str = field(default_factory=utc_now)
    updatedAt: str = field(default_factory=utc_now)

    def to_dict(self) -> dict[str, Any]:
        return asdict(self)

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "PlaybookRule":
        return cls(**raw)


@dataclass
class PlaybookSnapshot:
    version: int
    parentVersion: int | None
    triggerType: str
    changeSummary: str
    createdAt: str
    rules: list[PlaybookRule]
    regressionReport: dict[str, Any] | None = None

    def render_slot(self, slot: PlaybookSlot) -> str:
        active = [r for r in self.rules if r.slot == slot and r.status == "active"]
        if not active:
            return ""
        return "\n".join(f"- [{r.kind}/{r.id}] {r.text}" for r in active)

    def rendered(self) -> dict[str, str]:
        slots = {s: self.render_slot(s) for s in SLOTS}
        router_parts = []
        for slot_name, title in (("agenda", "议程形成 (Agenda)"), ("arbitration", "仲裁时机 (Arbitration)"), ("action", "行动与渠道 (Action)")):
            if slots[slot_name]:  # type: ignore[index]
                router_parts.append(f"### {title}\n{slots[slot_name]}")  # type: ignore[index]
        return {
            **slots,
            "router": "\n\n".join(router_parts),
        }

    def to_dict(self) -> dict[str, Any]:
        return {
            "version": self.version,
            "parentVersion": self.parentVersion,
            "triggerType": self.triggerType,
            "changeSummary": self.changeSummary,
            "createdAt": self.createdAt,
            "rules": [r.to_dict() for r in self.rules],
            "rendered": self.rendered(),
            **({"regressionReport": self.regressionReport} if self.regressionReport is not None else {}),
        }

    @classmethod
    def from_dict(cls, raw: dict[str, Any]) -> "PlaybookSnapshot":
        return cls(
            version=int(raw["version"]),
            parentVersion=raw.get("parentVersion"),
            triggerType=str(raw.get("triggerType", "init")),
            changeSummary=str(raw.get("changeSummary", "")),
            createdAt=str(raw.get("createdAt", utc_now())),
            rules=[PlaybookRule.from_dict(r) for r in raw.get("rules", [])],
            regressionReport=raw.get("regressionReport"),
        )


class PlaybookStore:
    """Versioned immutable Playbook history with ACE-style slot governance and atomic rollback."""

    def __init__(self, root: Path) -> None:
        self.root = root / "playbook"
        self.root.mkdir(parents=True, exist_ok=True)
        self.state_path = self.root / "history.json"
        self.snapshots: dict[int, PlaybookSnapshot] = {}
        self.active_version: int = 0
        self._load()

    def _load(self) -> None:
        if not self.state_path.is_file():
            v0 = PlaybookSnapshot(
                version=0,
                parentVersion=None,
                triggerType="init",
                changeSummary="Initial empty personal calibration playbook",
                createdAt=utc_now(),
                rules=[],
            )
            self.snapshots = {0: v0}
            self.active_version = 0
            self._save()
            return
        data = json.loads(self.state_path.read_text(encoding="utf-8"))
        self.active_version = int(data["activeVersion"])
        self.snapshots = {int(k): PlaybookSnapshot.from_dict(v) for k, v in data["snapshots"].items()}

    def _save(self) -> None:
        tmp = self.state_path.with_suffix(".tmp")
        payload = {
            "activeVersion": self.active_version,
            "snapshots": {str(k): v.to_dict() for k, v in sorted(self.snapshots.items())},
        }
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        replace_snapshot(tmp, self.state_path)

    def active(self) -> PlaybookSnapshot:
        return self.snapshots[self.active_version]

    def get(self, version: int) -> PlaybookSnapshot | None:
        return self.snapshots.get(version)

    def next_version_number(self) -> int:
        return max(self.snapshots.keys(), default=0) + 1

    def commit_rules(
        self,
        new_rules: list[PlaybookRule],
        trigger_type: str,
        change_summary: str,
        regression_report: dict[str, Any] | None = None,
    ) -> PlaybookSnapshot:
        ver = self.next_version_number()
        snap = PlaybookSnapshot(
            version=ver,
            parentVersion=self.active_version,
            triggerType=trigger_type,
            changeSummary=change_summary,
            createdAt=utc_now(),
            rules=new_rules,
            regressionReport=regression_report,
        )
        self.snapshots[ver] = snap
        self.active_version = ver
        self._save()
        return snap

    def rollback(self, target_version: int, reason: str) -> PlaybookSnapshot:
        if target_version not in self.snapshots:
            raise KeyError(f"Playbook version {target_version} does not exist")
        target = self.snapshots[target_version]
        cloned = [PlaybookRule.from_dict(r.to_dict()) for r in target.rules]
        return self.commit_rules(
            cloned,
            trigger_type="rollback",
            change_summary=f"Rollback to v{target_version}: {reason}",
        )

    @staticmethod
    def new_rule_id(slot: PlaybookSlot) -> str:
        return f"rule_{slot}_{uuid.uuid4().hex[:8]}"
