import asyncio
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from app import ServiceRuntime
from config import ServiceConfig

NOW = "2026-12-22T13:08:00Z"
OWNER = "ou_operator"


def runtime(path):
    return ServiceRuntime(ServiceConfig.from_env(data_dir=path, backend="fake"))


def event(rt, number, action="voice", status="interrupted", kind="barge_in", actor=OWNER):
    at = f"2026-12-21T13:{number:02}:00Z"
    trace = rt.traces.create(
        observation_id=f"obs-{number}", modality="vision", occurred_at=at,
        observation_text="test", retrieved_evidence=[], decision="CANDIDATE",
        playbook_version=0, memory_index_version=1,
    )
    scope = {"actor": actor, "action": action, "serviceId": "old-" + action,
             "actionId": f"action-{number}", "runId": f"run-{number}"}
    rt.traces.set_router_decision(trace.traceId, {**scope, "outcome": "queued"})
    oid = f"out-{number}"
    rt.traces.record_delivery_outcome(oid, {**scope, "traceId": trace.traceId, "status": status, "at": at})
    if kind:
        reaction = {**scope, "kind": kind, "at": at, "outboxId": oid,
                    "polarity": "positive" if kind == "material_used" else "neutral"}
        for suffix in ["a", "b"]:
            rt.traces.add_reaction(trace.traceId, {**reaction, "eventId": oid + suffix})


def test_personal_channel_policy_from_linked_actions(tmp_path):
    rt = runtime(tmp_path)
    for n in (1, 2):
        event(rt, n)
    for n in (3, 4):
        event(rt, n, "report", "sent", "material_used")
    summary = asyncio.run(rt.rsi.run_slow_reflection())
    print(json.dumps(summary, ensure_ascii=False))
    assert not summary["promoted"]
    assert summary.get("deliveryCandidates"), "scoped reactions have no action-level replay or promotion"
    policy = rt.rsi.delivery_policy(OWNER, NOW)
    assert policy["accepted"] and policy["candidate"] == "message"
    assert policy["interruptions"] == policy["textUsed"] == 2
    assert policy == runtime(tmp_path).rsi.delivery_policy(OWNER, NOW)


@pytest.mark.parametrize("status,kind,actor", [
    ("interrupted", None, OWNER),                  # no user reaction
    ("failed", "barge_in", OWNER),               # technical failure
    ("cancelled", "barge_in", OWNER),            # system cancellation
    ("sent", "barge_in", OWNER),                 # no device receipt
    ("interrupted", "barge_in", "ou_other"),     # another user
])
def test_one_interruption_and_duplicates_are_weak(tmp_path, status, kind, actor):
    rt = runtime(tmp_path)
    event(rt, 1)
    event(rt, 2, status=status, kind=kind, actor=actor)
    for n in (3, 4):
        event(rt, n, "message", "sent", "material_used")
    result = rt.rsi.delivery_policy(OWNER, NOW)
    assert not result["accepted"] and result["interruptions"] == 1


@pytest.mark.parametrize("status,kind", [
    ("sent", None), ("sent", "ignored"), ("failed", "material_used"), ("cancelled", "material_used"),
])
def test_unopened_or_undelivered_text_does_not_establish_use(tmp_path, status, kind):
    rt = runtime(tmp_path)
    for n in (1, 2):
        event(rt, n)
    for n in (3, 4):
        event(rt, n, "report", status, kind)
    result = rt.rsi.delivery_policy(OWNER, NOW)
    assert result["textUsed"] == 0 and not result["accepted"]


def test_contradictory_feedback_rolls_back_and_context_must_match(tmp_path):
    rt = runtime(tmp_path)
    for n in (1, 2):
        event(rt, n)
    for n in (3, 4):
        event(rt, n, "report", "sent", "material_used")
    assert rt.rsi.delivery_policy(OWNER, NOW)["selected"] == "message"
    assert rt.rsi.delivery_policy("ou_other", NOW) is None
    assert rt.rsi.delivery_policy(OWNER, "2026-12-22T03:08:00Z") is None
    assert rt.rsi.delivery_policy(OWNER, "2026-12-21T13:00:00Z") is None
    assert rt.rsi.delivery_policy(OWNER, "2027-01-22T13:08:00Z") is None
    event(rt, 5, "voice", "played", "material_used")
    result = rt.rsi.delivery_policy(OWNER, NOW)
    print(json.dumps({"rollback": result}))
    assert not result["accepted"] and result["regressions"] == 1 and result["selected"] == "voice"


if __name__ == "__main__":
    # Optional Vitest integration. Use synthetic action receipts and a disposable
    # sidecar. The new task and all its evidence remain in the Host harness.
    from tempfile import TemporaryDirectory
    with TemporaryDirectory(prefix="kairos-compare-") as directory:
        rt = runtime(Path(directory))
        before = rt.rsi.delivery_policy(OWNER, NOW)
        for n in (1, 2):
            event(rt, n)
        for n in (3, 4):
            event(rt, n, "report", "sent", "material_used")
        after = rt.rsi.delivery_policy(OWNER, NOW)
        event(rt, 5, "voice", "played", "material_used")
        rollback = rt.rsi.delivery_policy(OWNER, NOW)
        print(json.dumps([before, before, after, rollback]))


def test_decision_endpoint_returns_policy_separately_from_planning(tmp_path):
    from unittest.mock import Mock
    from fastapi.testclient import TestClient
    from app import create_app
    app = create_app(ServiceConfig.from_env(data_dir=tmp_path, backend="fake"))
    rt = app.state.rt
    for n in (1, 2):
        event(rt, n)
    for n in (3, 4):
        event(rt, n, "report", "sent", "material_used")
    rt.memory.retrieve_evidence = Mock(side_effect=AssertionError("unexpected retrieval"))
    rt.memory.extractor = rt.memory.gate_chat = Mock(spec=["chat", "chat_json"])
    client = TestClient(app)
    observation = {"observationId": "next", "occurredAt": NOW, "modality": "vision", "text": "new context"}
    response = client.post("/traces/agent", json={"owner": OWNER, **observation})
    assert response.status_code == 200
    data = response.json()
    assert set(data) == {"traceId", "deliveryPolicy"}
    assert data["deliveryPolicy"]["accepted"] and data["deliveryPolicy"]["selected"] == "message"
    assert rt.traces.get(data["traceId"]).candidate is None
    assert "deliveryPolicy" not in client.post("/traces/agent", json={**observation, "observationId": "unbound"}).json()
    rt.memory.retrieve_evidence.assert_not_called()
    assert rt.memory.extractor.mock_calls == []

