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


def _write_chime(path: Path) -> None:
    rate = 16000
    t = np.linspace(0, 0.3, int(rate * 0.3), endpoint=False)
    samples = (0.5 * np.sin(2 * math.pi * 2000.0 * t) * 32767.0).astype(np.int16)
    with wave.open(str(path), "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(samples.tobytes())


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
