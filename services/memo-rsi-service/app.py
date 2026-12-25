from __future__ import annotations

import os
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, HTTPException
from pydantic import BaseModel, ConfigDict, Field

from audio_cue import classify_audio_cue
from config import FakeChatBackend, FakeEmbeddingBackend, QwenChatBackend, QwenEmbeddingBackend, ServiceConfig
from memory_engine import MemoryEngine
from playbook import PlaybookSlot, PlaybookStore
from replay_gate import ReplayRegressionGate
from rsi_engine import RSIEngine
from trace_store import TraceStore


class SourceUpsertRequest(BaseModel):
    sourceId: str = Field(min_length=1)
    revision: str = "1"
    modality: Literal["feishu", "voice", "vision", "audio_cue"] = "feishu"
    conversationId: str | None = None
    actor: str | None = None
    occurredAt: str
    receivedAt: str | None = None
    text: str = Field(min_length=1)
    metadata: dict[str, Any] = Field(default_factory=dict)
    syncRebuild: bool = False


class SourceRevokeRequest(BaseModel):
    sourceId: str = Field(min_length=1)
    reason: str = Field(min_length=1)
    syncRebuild: bool = False


class ObserveRequest(BaseModel):
    observationId: str = Field(min_length=1)
    modality: Literal["feishu", "voice", "vision", "audio_cue"] = "vision"
    occurredAt: str
    actor: str | None = None
    conversationId: str | None = None
    text: str = Field(min_length=1)
    visualSummary: str | None = None
    audioCue: str | None = None
    recentContext: list[str] = Field(default_factory=list)
    activeSessionHint: str | None = None


class AgentTraceRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    observationId: str = Field(min_length=1)
    modality: Literal["feishu", "voice", "vision", "audio_cue"]
    occurredAt: str = Field(min_length=1)
    text: str = Field(min_length=1)
    owner: str | None = None


class AudioCueRequest(BaseModel):
    observationId: str = Field(min_length=1)
    wavPath: str = Field(min_length=1)
    occurredAt: str
    targetHz: float = 2000.0
    minConfidence: float = 0.65


class FeedbackRequest(BaseModel):
    feedbackId: str = Field(min_length=1)
    actor: str = "owner"
    text: str = Field(min_length=1)
    linkedTraceId: str | None = None
    modality: Literal["feishu", "voice", "vision", "audio_cue"] | None = None
    occurredAt: str
    serviceId: str | None = Field(default=None, min_length=1)
    action: str | None = Field(default=None, min_length=1)
    preference: Literal["keep", "reduce", "pause"] | None = None


class RollbackRequest(BaseModel):
    targetVersion: int = Field(ge=0)
    reason: str = Field(min_length=1)


class TraceScope(BaseModel):
    actor: str | None = None
    serviceId: str | None = None
    action: str | None = None
    actionId: str | None = None
    runId: str | None = None


class TraceDecisionRequest(TraceScope):
    outcome: Literal["queued", "silenced", "deferred", "notified", "worker_dispatched"]
    requestId: str | None = None
    channels: list[str] = Field(default_factory=list)
    sessionId: str | None = None
    playbookVersionAtRouter: int | None = None
    outboxIds: list[str] = Field(default_factory=list)
    ticketId: str | None = None
    rationale: str | None = None


class DeliveryEvent(TraceScope):
    eventId: str | None = Field(default=None, min_length=1)
    at: str | None = None
    ticketId: str | None = None
    playbackId: str | None = None


class DeliveryRequest(DeliveryEvent):
    traceId: str | None = None
    outboxId: str = Field(min_length=1)
    status: str = Field(min_length=1)
    channel: str | None = None
    messageIds: list[str] = Field(default_factory=list)


class TraceReactionRequest(DeliveryEvent):
    kind: Literal["explicit_feedback", "barge_in", "dismissed", "ignored", "acknowledged", "material_used", "post_intervention_observation"]
    polarity: Literal["positive", "negative", "neutral"]
    text: str | None = None
    outboxId: str | None = None
    messageId: str | None = None
    status: str | None = None


class ServiceRuntime:
    def __init__(self, config: ServiceConfig) -> None:
        self.config = config
        if config.backend == "fake":
            extractor = FakeChatBackend()
            gate_chat = FakeChatBackend()
            rsi_chat = FakeChatBackend()
            embedder = FakeEmbeddingBackend()
        else:
            extractor = QwenChatBackend(config.llm_base_url, config.api_key, config.llm_model)
            gate_chat = QwenChatBackend(config.llm_base_url, config.api_key, config.gate_model)
            rsi_chat = QwenChatBackend(config.llm_base_url, config.api_key, config.llm_model)
            embedder = QwenEmbeddingBackend(config.llm_base_url, config.api_key, config.embed_model)

        self.memory = MemoryEngine(config, extractor, gate_chat, embedder)
        self.playbook = PlaybookStore(config.data_dir)
        self.traces = TraceStore(config.data_dir)
        self.replay_gate = ReplayRegressionGate()
        self.rsi = RSIEngine(
            config=config,
            chat_backend=rsi_chat,
            playbook_store=self.playbook,
            trace_store=self.traces,
            memory_engine=self.memory,
            replay_gate=self.replay_gate,
        )


def create_app(config: ServiceConfig | None = None) -> FastAPI:
    cfg = config or ServiceConfig.from_env()
    rt = ServiceRuntime(cfg)

    @asynccontextmanager
    async def lifespan(_app: FastAPI):
        yield

    app = FastAPI(title="Kairos MemoProAgent + RSI Sidecar", lifespan=lifespan)
    app.state.rt = rt

    @app.get("/health")
    def health() -> dict[str, Any]:
        stats = rt.memory.stats()
        return {
            "ok": True,
            "backend": cfg.backend,
            "indexVersion": stats["memoryIndexVersion"],
            "playbookVersion": rt.playbook.active().version,
            "activeSources": stats["activeSourceCount"],
        }

    @app.post("/sources/upsert")
    def sources_upsert(req: SourceUpsertRequest) -> dict[str, Any]:
        return rt.memory.upsert_source(req.model_dump(), sync_rebuild=req.syncRebuild)

    @app.post("/sources/revoke")
    def sources_revoke(req: SourceRevokeRequest) -> dict[str, Any]:
        return rt.memory.revoke_source(req.sourceId, req.reason, sync_rebuild=req.syncRebuild)

    @app.post("/sources/rebuild")
    def sources_rebuild() -> dict[str, Any]:
        ver = rt.memory.rebuild_index()
        return {"ok": True, "indexVersion": ver}

    @app.post("/observe")
    def observe(req: ObserveRequest) -> dict[str, Any]:
        snap = rt.playbook.active()
        gate_res = rt.memory.observe_and_gate(req.model_dump(), snap.render_slot("gate"), snap.version)
        trace = rt.traces.create(
            observation_id=req.observationId,
            modality=req.modality,
            occurred_at=req.occurredAt,
            observation_text=req.text,
            retrieved_evidence=gate_res["retrievedEvidence"],
            decision=gate_res["decision"],
            playbook_version=snap.version,
            memory_index_version=gate_res["memoryIndexVersion"],
            candidate=gate_res.get("candidate"),
            gate_reason=gate_res.get("gateReason", ""),
        )
        return {"traceId": trace.traceId, **gate_res}

    @app.post("/observe/audio-cue")
    def observe_audio_cue(req: AudioCueRequest) -> dict[str, Any]:
        path = Path(req.wavPath)
        if not path.is_file():
            raise HTTPException(status_code=404, detail="WAV file not found")
        match = classify_audio_cue(path.read_bytes(), target_hz=req.targetHz, min_confidence=req.minConfidence)
        if match is None:
            return {"matched": False, "cue": None}
        snap = rt.playbook.active()
        obs_payload = {
            "observationId": req.observationId,
            "modality": "audio_cue",
            "occurredAt": req.occurredAt,
            "text": f"检测到环境提示音 ({match.cue}, {match.dominant_hz}Hz, 置信度 {match.confidence})",
            "audioCue": match.cue,
        }
        gate_res = rt.memory.observe_and_gate(obs_payload, snap.render_slot("gate"), snap.version)
        trace = rt.traces.create(
            observation_id=req.observationId,
            modality="audio_cue",
            occurred_at=req.occurredAt,
            observation_text=obs_payload["text"],
            retrieved_evidence=gate_res["retrievedEvidence"],
            decision=gate_res["decision"],
            playbook_version=snap.version,
            memory_index_version=gate_res["memoryIndexVersion"],
            candidate=gate_res.get("candidate"),
            gate_reason=gate_res.get("gateReason", ""),
        )
        return {"matched": True, "cueMatch": match.__dict__, "traceId": trace.traceId, **gate_res}

    @app.get("/playbook/active")
    def playbook_active() -> dict[str, Any]:
        return rt.playbook.active().to_dict()

    @app.post("/playbook/rollback")
    def playbook_rollback(req: RollbackRequest) -> dict[str, Any]:
        try:
            snap = rt.playbook.rollback(req.targetVersion, req.reason)
            return snap.to_dict()
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err)) from err

    @app.post("/rsi/feedback")
    async def rsi_feedback(req: FeedbackRequest) -> dict[str, Any]:
        try:
            return await rt.rsi.apply_explicit_feedback(req.model_dump(exclude_none=True))
        except ValueError as err:
            raise HTTPException(status_code=422, detail=str(err)) from err

    @app.get("/rsi/preferences")
    def preferences(actor: str, serviceId: str, action: str) -> dict[str, Any]:
        return rt.traces.preference(actor, serviceId, action)

    @app.post("/rsi/reflect")
    async def rsi_reflect() -> dict[str, Any]:
        return await rt.rsi.run_slow_reflection()

    @app.post("/traces/agent")
    def agent_trace(req: AgentTraceRequest) -> dict[str, Any]:
        if rt.memory.revoked_sources({req.observationId}):
            raise HTTPException(status_code=409, detail="Observation was revoked")
        trace = rt.traces.create(
            observation_id=req.observationId, modality=req.modality, occurred_at=req.occurredAt,
            observation_text=req.text, retrieved_evidence=[], decision="OBSERVED",
            playbook_version=rt.playbook.active().version, memory_index_version=rt.memory.stats()["memoryIndexVersion"],
        )
        response: dict[str, Any] = {"traceId": trace.traceId}
        if req.owner and (policy := rt.rsi.delivery_policy(req.owner, req.occurredAt)):
            response["deliveryPolicy"] = policy
        return response

    @app.post("/traces/{trace_id}/decision")
    def trace_decision(trace_id: str, req: TraceDecisionRequest) -> dict[str, Any]:
        try:
            rec = rt.traces.set_router_decision(trace_id, req.model_dump(exclude_none=True))
            return {"ok": True, "traceId": rec.traceId}
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err)) from err
        except ValueError as err:
            raise HTTPException(status_code=409, detail=str(err)) from err

    @app.post("/traces/delivery")
    def trace_delivery(req: DeliveryRequest) -> dict[str, Any]:
        try:
            matched = rt.traces.record_delivery_outcome(req.outboxId, req.model_dump(exclude_none=True))
            return {"ok": True, "matchedTraceId": matched}
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err)) from err
        except ValueError as err:
            raise HTTPException(status_code=409, detail=str(err)) from err

    @app.post("/traces/{trace_id}/reaction")
    def trace_reaction(trace_id: str, req: TraceReactionRequest) -> dict[str, Any]:
        try:
            rec = rt.traces.add_reaction(trace_id, req.model_dump(exclude_none=True))
            return {"ok": True, "traceId": rec.traceId}
        except KeyError as err:
            raise HTTPException(status_code=404, detail=str(err)) from err
        except ValueError as err:
            raise HTTPException(status_code=409, detail=str(err)) from err

    @app.post("/traces/reaction-by-delivery")
    def trace_reaction_by_delivery(req: TraceReactionRequest) -> dict[str, Any]:
        matched = rt.traces.match_and_add_reaction(req.model_dump(exclude_none=True))
        return {"ok": True, "matchedTraceId": matched}

    @app.get("/overview")
    def overview() -> dict[str, Any]:
        stats = rt.memory.stats()
        snap = rt.playbook.active()
        recent = [
            {
                "traceId": t.traceId,
                "modality": t.modality,
                "occurredAt": t.occurredAt,
                "decision": t.decision,
                "routerOutcome": (t.routerDecision or {}).get("outcome"),
                "deliveryOutcomes": t.deliveryOutcomes,
                "reactions": t.reactions,
            }
            for t in rt.traces.recent(15)
        ]
        return {
            "healthy": True,
            **stats,
            "activeMemories": rt.memory.list_active_memories(40),
            "playbook": snap.to_dict(),
            "recentTraces": recent,
        }

    return app


app = create_app() if os.environ.get("MEMO_RSI_SKIP_DEFAULT_APP") != "1" else None
