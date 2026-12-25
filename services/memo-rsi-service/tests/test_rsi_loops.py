from __future__ import annotations

import asyncio
import io
import math
import sys
import wave
from pathlib import Path

import numpy as np

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from audio_cue import classify_audio_cue
from config import FakeChatBackend, FakeEmbeddingBackend, ServiceConfig
from memory_engine import MemoryEngine
from playbook import PlaybookRule, PlaybookSnapshot, PlaybookStore
from replay_gate import ReplayRegressionGate
from rsi_engine import RSIEngine
from trace_store import TraceStore


def _make_tone_wav(freq_hz: float, amplitude: float = 0.5, rate: int = 16000, duration: float = 0.4) -> bytes:
    t = np.linspace(0, duration, int(rate * duration), endpoint=False)
    samples = (amplitude * np.sin(2 * math.pi * freq_hz * t) * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(rate)
        wf.writeframes(samples.tobytes())
    return buf.getvalue()


def test_fast_loop_multislot_feedback_conflict_merge_and_rollback(tmp_path: Path) -> None:
    async def run() -> None:
        cfg = ServiceConfig.from_env(data_dir=tmp_path, backend="fake")
        mem = MemoryEngine(cfg, FakeChatBackend(), FakeChatBackend(), FakeEmbeddingBackend())
        mem.upsert_source(
            {
                "sourceId": "feishu:om_keys",
                "revision": "1",
                "modality": "feishu",
                "actor": "ou_owner",
                "occurredAt": "2026-11-15T08:00:00Z",
                "text": "记得带备用钥匙，放在桌面盒子里。",
            },
            sync_rebuild=True,
        )

        pb = PlaybookStore(cfg.data_dir)
        traces = TraceStore(cfg.data_dir)
        gate = ReplayRegressionGate()
        rsi = RSIEngine(
            config=cfg,
            chat_backend=FakeChatBackend(),
            playbook_store=pb,
            trace_store=traces,
            memory_engine=mem,
            replay_gate=gate,
        )

        v0 = pb.active()
        res_before = mem.observe_and_gate(
            {"observationId": "obs_desk_1", "modality": "vision", "occurredAt": "2026-12-09T08:00:00Z", "text": "桌面上放钥匙"},
            v0.render_slot("gate"),
            v0.version,
        )
        assert res_before["decision"] == "CANDIDATE"

        fb = await rsi.apply_explicit_feedback(
            {
                "feedbackId": "fb_1",
                "actor": "ou_owner",
                "text": "以后准备出门时才创建带钥匙提醒，而且别用音箱播，直接发我的飞书私聊。",
                "occurredAt": "2026-12-09T08:05:00Z",
            }
        )
        assert fb["playbookVersion"] == 1
        assert set(fb["changedSlots"]) >= {"gate", "agenda", "action"}

        fb_dup = await rsi.apply_explicit_feedback(
            {
                "feedbackId": "fb_1",
                "actor": "ou_owner",
                "text": "以后准备出门时才创建带钥匙提醒，而且别用音箱播，直接发我的飞书私聊。",
                "occurredAt": "2026-12-09T08:05:00Z",
            }
        )
        assert fb_dup["duplicate"] is True
        assert pb.active().version == 1

        v1 = pb.active()
        res_desk_v1 = mem.observe_and_gate(
            {"observationId": "obs_desk_2", "modality": "vision", "occurredAt": "2026-12-09T09:00:00Z", "text": "桌面上放钥匙"},
            v1.render_slot("gate"),
            v1.version,
        )
        assert res_desk_v1["decision"] == "SILENT"

        res_door_v1 = mem.observe_and_gate(
            {"observationId": "obs_door_1", "modality": "vision", "occurredAt": "2026-12-09T09:05:00Z", "text": "用户准备出门站在玄关拿包"},
            v1.render_slot("gate"),
            v1.version,
        )
        assert res_door_v1["decision"] == "CANDIDATE"

        pb.rollback(0, "test rollback")
        v_rolled = pb.active()
        res_desk_rolled = mem.observe_and_gate(
            {"observationId": "obs_desk_3", "modality": "vision", "occurredAt": "2026-12-09T09:10:00Z", "text": "桌面上放钥匙"},
            v_rolled.render_slot("gate"),
            v_rolled.version,
        )
        assert res_desk_rolled["decision"] == "CANDIDATE"

    asyncio.run(run())


def test_slow_loop_reflection_with_replay_gate_promotion_and_rejection(tmp_path: Path) -> None:
    async def run() -> None:
        cfg = ServiceConfig.from_env(data_dir=tmp_path, backend="fake")
        mem = MemoryEngine(cfg, FakeChatBackend(), FakeChatBackend(), FakeEmbeddingBackend())
        mem.upsert_source(
            {
                "sourceId": "feishu:om_meet",
                "revision": "1",
                "modality": "feishu",
                "actor": "ou_lead",
                "occurredAt": "2026-11-20T09:00:00Z",
                "text": "15:00开项目评审会，记得提前准备材料提纲。",
            },
            sync_rebuild=True,
        )

        pb = PlaybookStore(cfg.data_dir)
        traces = TraceStore(cfg.data_dir)
        gate = ReplayRegressionGate()
        rsi = RSIEngine(
            config=cfg,
            chat_backend=FakeChatBackend(),
            playbook_store=pb,
            trace_store=traces,
            memory_engine=mem,
            replay_gate=gate,
        )

        t_pos = traces.create(
            observation_id="obs_pos_1",
            modality="feishu",
            occurred_at="2026-12-08T09:00:00Z",
            observation_text="准备开项目评审会，查看材料",
            retrieved_evidence=[{"sourceId": "feishu:om_meet", "text": "15:00开项目评审会，记得提前准备材料提纲。"}],
            decision="CANDIDATE",
            playbook_version=0,
            memory_index_version=1,
            candidate={"intent": "prep", "evidenceIds": ["feishu:om_meet"]},
        )
        traces.set_router_decision(t_pos.traceId, {"outcome": "worker_dispatched", "ticketId": "tk_1"})
        traces.add_reaction(t_pos.traceId, {"kind": "material_used", "polarity": "positive"})

        t_neg = traces.create(
            observation_id="obs_neg_1",
            modality="vision",
            occurred_at="2026-12-09T10:00:00Z",
            observation_text="桌上放着钥匙",
            retrieved_evidence=[{"sourceId": "feishu:om_meet", "text": "..."}],
            decision="CANDIDATE",
            playbook_version=0,
            memory_index_version=1,
            candidate={"intent": "remind", "evidenceIds": ["feishu:om_meet"]},
        )
        traces.set_router_decision(t_neg.traceId, {"outcome": "notified", "outboxIds": ["out_esp_1"]})
        matched = traces.match_and_add_reaction({"kind": "barge_in", "polarity": "negative", "outboxId": "out_esp_1"})
        assert matched == t_neg.traceId

        report = await rsi.run_slow_reflection()
        # A single barge-in with no receipt cannot change every user's channel.
        assert report["promoted"] is False
        assert report["toVersion"] == 0
        assert pb.active().render_slot("action") == ""

        traces.record_delivery_outcome("out_esp_1", {"actor": "owner", "status": "played"})
        traces.record_delivery_outcome("out_doc_1", {
            "traceId": t_pos.traceId, "actor": "owner", "status": "sent", "ticketId": "tk_1"
        })
        traces.add_reaction(t_neg.traceId, {"kind": "dismissed", "polarity": "negative"})
        # The proposal must change actual decisions under frozen evidence.
        rsi._curate_patch = lambda *args, **kw: {
            "summary": "wait for leaving",
            "rules": [{"slot": "gate", "text": "仅准备出门时才提醒钥匙"}],
        }
        promoted = await rsi.run_slow_reflection()
        assert promoted["promoted"] is True
        assert promoted["toVersion"] == 1
        assert promoted["candidateScores"][0]["regressions"] == 0
        assert promoted["candidateScores"][0]["targetImprovement"] == 1
        assert pb.active().render_slot("action") == ""
        assert "准备出门" in pb.active().render_slot("gate")

        bad_snap = PlaybookSnapshot(
            version=99,
            parentVersion=1,
            triggerType="slow_reflection",
            changeSummary="bad",
            createdAt="2026-12-09T11:00:00Z",
            rules=[
                PlaybookRule(
                    id="bad_1",
                    slot="gate",
                    scope="owner",
                    kind="strategic",
                    text="永远静默，禁止明确提醒",
                    source="implicit_reflection",
                )
            ],
        )
        bad_score = gate.evaluate(
            candidate_snap=bad_snap,
            baseline_snap=pb.active(),
            traces=list(traces.traces.values()),
            memory_engine=mem,
        )
        assert bad_score.accepted is False
        assert bad_score.regressions >= 1

    asyncio.run(run())


def test_audio_cue_classifier_distinguishes_chime_from_noise() -> None:
    chime = _make_tone_wav(2000.0, amplitude=0.4)
    match = classify_audio_cue(chime, target_hz=2000.0, min_confidence=0.65)
    assert match is not None
    assert match.cue == "environmental_chime"
    assert match.confidence >= 0.65

    rng = np.random.default_rng(42)
    noise_samples = (0.05 * rng.standard_normal(6400) * 32767.0).astype(np.int16)
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(16000)
        wf.writeframes(noise_samples.tobytes())
    assert classify_audio_cue(buf.getvalue(), target_hz=2000.0, min_confidence=0.65) is None


def test_identical_and_keyword_only_replays_cannot_be_promoted(tmp_path: Path) -> None:
    store = TraceStore(tmp_path)
    pb = PlaybookStore(tmp_path)
    trace = store.create(
        observation_id="sample", modality="vision", occurred_at="2026-12-15T12:00:00Z",
        observation_text="test", retrieved_evidence=[], decision="CANDIDATE",
        playbook_version=0, memory_index_version=0,
    )
    store.add_reaction(trace.traceId, {"kind": "ignored", "polarity": "negative"})
    rule = PlaybookRule("old", "action", "owner", "tactical", "重要事项保持原渠道", "explicit_feedback")
    baseline = pb.commit_rules([rule], "fast_explicit", "baseline")
    unrelated = PlaybookRule("new", "action", "owner", "tactical", "改用简短的落款", "implicit_reflection")
    candidate = pb.commit_rules([rule, unrelated], "slow_reflection", "unrelated")
    for proposal in (baseline, candidate):
        score = ReplayRegressionGate().evaluate(
            candidate_snap=proposal, baseline_snap=baseline, traces=[trace], memory_engine=None
        )
        assert not score.accepted
        assert score.targetImprovement == 0


def test_reaction_reconciliation_after_restart_and_late_feedback(tmp_path: Path) -> None:
    store = TraceStore(tmp_path)
    ids = [
        store.create(
            observation_id=str(i), modality="vision", occurred_at="2026-12-15T12:00:00Z",
            observation_text="scene", retrieved_evidence=[], decision="CANDIDATE",
            playbook_version=0, memory_index_version=0,
        ).traceId
        for i in range(2)
    ]
    store.set_router_decision(ids[1], {"outcome": "notified", "outboxIds": ["other"]})
    early = {"eventId": "adopt-1", "kind": "material_used", "polarity": "positive", "messageId": "doc"}
    assert store.match_and_add_reaction(early) is None
    assert store.match_and_add_reaction(early) is None
    assert store.record_delivery_outcome("m", {"status": "sent", "messageIds": ["doc"]}) is None
    store = TraceStore(tmp_path)
    store.set_router_decision(ids[0], {"outcome": "queued", "outboxIds": ["m"], "ticketId": "tk"})
    assert store.match_and_add_reaction({**early, "ticketId": "different"}) is None
    assert store.match_and_add_reaction(early) == ids[0]
    assert len(store.get(ids[0]).reactions) == 1
    assert store.get(ids[1]).reactions == []
    snap = store.unreflected_with_reactions()
    late = {"eventId": "ack", "polarity": "positive", "kind": "acknowledged", "ticketId": "tk"}
    assert store.match_and_add_reaction(late) == ids[0]
    store.mark_reflected(ids[:1], snap)
    assert [r["eventId"] for r in store.unreflected_with_reactions()[0].reactions] == ["ack"]
    store.mark_reflected(ids[:1])
    assert not store.unreflected_with_reactions()
    assert store.match_and_add_reaction({**late, "eventId": "ack2"}) == ids[0]
    assert len(TraceStore(tmp_path).unreflected_with_reactions()[0].reactions) == 1


def test_channel_failures_and_ambiguous_ids_cannot_assign_blame(tmp_path: Path) -> None:
    store = TraceStore(tmp_path)
    for i in range(2):
        rec = store.create(
            observation_id=str(i), modality="vision", occurred_at="2026-12-15T12:00:00Z",
            observation_text="scene", retrieved_evidence=[], decision="CANDIDATE",
            playbook_version=0, memory_index_version=0,
        )
        store.set_router_decision(rec.traceId, {"outcome": "notified", "outboxIds": ["shared", str(i)]})
    failure = {"kind": "ignored", "polarity": "negative", "text": "Outbox settled as channelGone"}
    assert store.match_and_add_reaction({**failure, "outboxId": "shared"}) is None
    assert store.match_and_add_reaction({**failure, "outboxId": "unrelated"}) is None
    assert all(not t.reactions for t in store.recent())
    assert store.match_and_add_reaction({**failure, "outboxId": "1"}) == rec.traceId
    assert rec.reactions[0]["polarity"] == "neutral"
