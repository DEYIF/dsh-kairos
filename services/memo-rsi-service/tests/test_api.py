from __future__ import annotations

import io
import math
import sys
import wave
from pathlib import Path

import numpy as np
from fastapi.testclient import TestClient

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from app import create_app
from config import ServiceConfig


def test_model_key_stays_out_of_config_repr(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("MEMO_RSI_API_KEY", "  fixture-value  ")
    config = ServiceConfig.from_env(data_dir=tmp_path, backend="fake")
    assert config.api_key == "fixture-value"
    assert "fixture-value" not in repr(config)


def test_model_key_fallback_is_scoped_to_the_provider(tmp_path: Path, monkeypatch) -> None:
    for name in ("MEMO_RSI_API_KEY", "KAIROS_VLM_API_KEY", "QWEN_API_KEY", "DASHSCOPE_API_KEY",
                 "MEMO_RSI_LLM_BASE_URL", "MEMO_RSI_BACKEND"):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv("OPENAI_API_KEY", "fixture-openai")
    default = ServiceConfig.from_env(data_dir=tmp_path)
    assert not default.api_key and default.backend == "fake"
    monkeypatch.setenv("DASHSCOPE_API_KEY", "fixture-qwen")
    assert ServiceConfig.from_env(data_dir=tmp_path).api_key == "fixture-qwen"
    monkeypatch.setenv("MEMO_RSI_LLM_BASE_URL", "https://api.openai.com/v1")
    assert ServiceConfig.from_env(data_dir=tmp_path).api_key == "fixture-openai"
    monkeypatch.delenv("OPENAI_API_KEY")
    assert not ServiceConfig.from_env(data_dir=tmp_path).api_key
    monkeypatch.setenv("OPENAI_API_KEY", "fixture-openai")
    for url in ("http://api.openai.com/v1", "https://api.openai.com.example.invalid/v1",
                "https://dashscope.aliyuncs.com:8443/v1", "https://compatible.invalid/v1"):
        monkeypatch.setenv("MEMO_RSI_LLM_BASE_URL", url)
        assert not ServiceConfig.from_env(data_dir=tmp_path).api_key
    monkeypatch.setenv("MEMO_RSI_API_KEY", "fixture-override")
    assert ServiceConfig.from_env(data_dir=tmp_path).api_key == "fixture-override"


def _write_chime(path: Path) -> None:
    rate = 16000
    t = np.linspace(0, 0.3, int(rate * 0.3), endpoint=False)
    samples = (0.5 * np.sin(2 * math.pi * 2000.0 * t) * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(samples.tobytes())


def test_agent_trace_rejects_revoked_observations_before_writing(tmp_path: Path) -> None:
    app = create_app(ServiceConfig.from_env(data_dir=tmp_path, backend="fake"))
    client = TestClient(app)
    revoked = {"sourceId": "feishu:withdrawn", "reason": "withdrawn", "syncRebuild": True}
    assert client.post("/sources/revoke", json=revoked).status_code == 200
    response = client.post("/traces/agent", json={
        "observationId": revoked["sourceId"], "occurredAt": "2026-12-09T10:00:00Z",
        "modality": "feishu", "text": "This observation is no longer available.",
    })
    assert response.status_code == 409
    assert not app.state.rt.traces.recent()


def test_agent_trace_records_observations_and_links_delivery_without_a_planner(tmp_path: Path) -> None:
    cfg = ServiceConfig.from_env(data_dir=tmp_path, backend="fake")
    app = create_app(cfg)
    client = TestClient(app)
    observation = {
        "observationId": "obs_a", "occurredAt": "2026-12-09T10:00:00Z",
        "modality": "feishu", "text": "The delivery window has changed.",
    }
    assert client.post("/services/discover", json={}).status_code == 404
    assert client.post("/traces/agent", json={**observation, "changes": []}).status_code == 422
    assert not app.state.rt.traces.recent()
    response = client.post("/traces/agent", json=observation)
    assert response.status_code == 200
    assert set(response.json()) == {"traceId"}
    tid = response.json()["traceId"]
    trace = app.state.rt.traces.get(tid)
    assert (trace.observationId, trace.modality, trace.occurredAt, trace.observationText) == (
        "obs_a", "feishu", observation["occurredAt"], observation["text"])
    assert trace.decision == "OBSERVED" and not trace.retrievedEvidence
    assert trace.candidate is None and trace.routerDecision is None
    scope = {"actor": "owner", "serviceId": "service", "actionId": "a", "action": "message", "runId": "run"}
    assert client.post(f"/traces/{tid}/decision", json={**scope, "outcome": "queued"}).status_code == 200
    receipt = {**scope, "traceId": tid, "outboxId": "box", "status": "sent"}
    assert client.post("/traces/delivery", json=receipt).json()["matchedTraceId"] == tid
    signal = {**scope, "outboxId": "box", "kind": "acknowledged", "polarity": "positive"}
    assert client.post("/traces/reaction-by-delivery", json=signal).json()["matchedTraceId"] == tid
    restored = create_app(cfg).state.rt.traces.get(tid)
    assert len(restored.deliveryOutcomes) == len(restored.reactions) == 1


def test_end_to_end_http_api(tmp_path: Path) -> None:
    cfg = ServiceConfig.from_env(data_dir=tmp_path, backend="fake")
    app = create_app(cfg)
    client = TestClient(app)

    assert client.get("/health").json()["ok"] is True

    up = client.post(
        "/sources/upsert",
        json={
            "sourceId": "feishu:om_100",
            "revision": "1",
            "modality": "feishu",
            "actor": "ou_lead",
            "occurredAt": "2026-11-01T08:00:00Z",
            "text": "听到提示音后记得去玄关拿钥匙并准备项目评审会报告。",
            "syncRebuild": True,
        },
    )
    assert up.status_code == 200
    assert up.json()["indexVersion"] >= 1

    # Audio cue triggers MemoProAgent retrieval + Gate
    wav_path = tmp_path / "chime.wav"
    _write_chime(wav_path)
    cue_res = client.post(
        "/observe/audio-cue",
        json={"observationId": "obs_cue_1", "wavPath": str(wav_path), "occurredAt": "2026-12-09T10:00:00Z"},
    )
    assert cue_res.status_code == 200
    cue_json = cue_res.json()
    assert cue_json["matched"] is True
    assert cue_json["decision"] == "CANDIDATE"
    trace_id = cue_json["traceId"]

    # Record router decision & overview
    dec = client.post(
        f"/traces/{trace_id}/decision",
        json={"outcome": "worker_dispatched", "ticketId": "tk_99", "outboxIds": ["out_1"]},
    )
    assert dec.status_code == 200

    # Explicit feedback bumps playbook v0 -> v1
    fb = client.post(
        "/rsi/feedback",
        json={
            "feedbackId": "fb_http_1",
            "actor": "ou_owner",
            "text": "以后这类提醒只发我飞书私聊",
            "linkedTraceId": trace_id,
            "occurredAt": "2026-12-09T10:05:00Z",
        },
    )
    assert fb.status_code == 200
    assert fb.json()["playbookVersion"] == 1

    ov = client.get("/overview").json()
    assert ov["playbook"]["version"] == 1
    assert len(ov["recentTraces"]) == 1
    memories = ov["activeMemories"]
    assert len(memories) == 1
    assert memories[0]["sourceId"] == "feishu:om_100"
    assert "钥匙" in memories[0]["entities"]
    assert "ou_lead" not in memories[0]["entities"]

    # Record implicit post-intervention observation and ensure slow reflection accepts it cleanly
    react = client.post(
        f"/traces/{trace_id}/reaction",
        json={
            "kind": "post_intervention_observation",
            "polarity": "neutral",
            "text": "介入后 12s 现场变化：用户已拿起备用钥匙准备出门",
        },
    )
    assert react.status_code == 200
    refl = client.post("/rsi/reflect")
    assert refl.status_code == 200
    assert "介入后现场" in str(refl.json()["diagnosedPatterns"])

    rev = client.post("/sources/revoke", json={"sourceId": "feishu:om_100", "reason": "test revoke"})
    assert rev.status_code == 200
    assert client.get("/overview").json()["activeMemories"] == []


def test_receipts_and_feedback_are_scoped_per_recipient_and_action(tmp_path: Path) -> None:
    cfg = ServiceConfig.from_env(data_dir=tmp_path, backend="fake")
    app = create_app(cfg)
    client = TestClient(app)
    trace = app.state.rt.traces.create(
        observation_id="obs_1", modality="vision", occurred_at="2026-12-15T10:00:00Z",
        observation_text="test", retrieved_evidence=[], decision="CANDIDATE", playbook_version=0,
        memory_index_version=1, candidate={"changes": []},
    )
    path = f"/traces/{trace.traceId}"
    child = {"actor": "child", "serviceId": "activity", "action": "voice"}
    parent = {**child, "actor": "parent", "action": "report"}
    voice = {**child, "actionId": "a"}
    report = {**parent, "actionId": "b"}

    for scope in (voice, report):
        assert client.post(path + "/decision", json={**scope, "outcome": "queued"}).status_code == 200
    assert not trace.deliveryOutcomes
    interrupt = {**voice, "eventId": "barge-a", "outboxId": "out_a", "kind": "barge_in", "polarity": "neutral"}
    assert client.post(path + "/reaction", json=interrupt).status_code == 200
    assert not trace.reactions
    for _ in range(2):
        for scope, oid, status in ((voice, "out_a", "interrupted"), (report, "out_b", "sent")):
            receipt = {**scope, "traceId": trace.traceId, "outboxId": oid, "status": status,
                       "messageIds": ["text", "file"] if oid == "out_b" else []}
            assert client.post("/traces/delivery", json=receipt).json()["matchedTraceId"] == trace.traceId
    assert len(trace.deliveryOutcomes) == 2
    assert len(trace.reactions) == 1
    assert client.post(path + "/reaction", json={**interrupt, "actor": "other"}).status_code == 409
    assert not client.post("/rsi/reflect").json()["promoted"]
    for mid in ("text", "file"):
        react = {**report, "messageId": mid, "kind": "material_used", "polarity": "positive"}
        assert client.post("/traces/reaction-by-delivery", json=react).json()["matchedTraceId"] == trace.traceId
    late = client.post("/rsi/reflect").json()
    assert not late["promoted"]
    assert late["scopedPreferences"] == [{**parent, "used": 1, "interruptions": 0, "recommendation": "keep"}]
    assert client.get("/rsi/preferences", params=child).json() == {
        **child, "used": 0, "interruptions": 1, "recommendation": "keep"
    }

    feedback = {
        **child, "linkedTraceId": trace.traceId, "feedbackId": "stop", "occurredAt": "2026-12-15T11:00:00Z",
        "preference": "pause", "text": "以后别播报了",
    }
    assert client.post("/rsi/feedback", json=feedback).json()["changedSlots"] == []
    assert client.post("/rsi/feedback", json=feedback).json()["duplicate"]
    earlier = {**feedback, "feedbackId": "early", "preference": "keep", "occurredAt": "2026-12-15T18:59:59+08:00"}
    assert client.post("/rsi/feedback", json=earlier).status_code == 200
    restored = TestClient(create_app(cfg))
    assert restored.get("/rsi/preferences", params=child).json()["recommendation"] == "pause"
    assert restored.get("/rsi/preferences", params=parent).json()["recommendation"] == "keep"
    assert restored.get("/rsi/preferences", params={**child, "action": "report"}).json()["recommendation"] == "keep"
    assert restored.get("/playbook/active").json()["version"] == 0
