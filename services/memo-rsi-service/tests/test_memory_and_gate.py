from __future__ import annotations

import sys
from pathlib import Path

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

import config
import pytest
from config import FakeChatBackend, FakeEmbeddingBackend, ServiceConfig, load_prompt
from memory_engine import MemoryEngine, _format_local_time


def test_upsert_hot_cold_rebuild_and_instant_revocation(tmp_path: Path) -> None:
    cfg = ServiceConfig.from_env(data_dir=tmp_path, backend="fake")
    engine = MemoryEngine(cfg, FakeChatBackend(), FakeChatBackend(), FakeEmbeddingBackend())

    # 1. Ingest Feishu history (e.g., weeks ago)
    r1 = engine.upsert_source(
        {
            "sourceId": "feishu:om_old_1",
            "revision": "1",
            "modality": "feishu",
            "actor": "ou_alice",
            "occurredAt": "2026-11-10T09:00:00Z",
            "text": "下次出门去会议室记得带实验室门禁卡和备用钥匙。",
        },
        sync_rebuild=False,
    )
    assert r1["ok"] is True
    assert r1["cached"] is False
    assert r1["hotCount"] == 1

    # Hot buffer retrieves immediately even before cold rebuild
    hot_ev = engine.retrieve_evidence("准备出门拿钥匙")
    assert any(e["sourceId"] == "feishu:om_old_1" for e in hot_ev)

    # 2. Same source+revision hits extraction cache
    r1_again = engine.upsert_source(
        {
            "sourceId": "feishu:om_old_1",
            "revision": "1",
            "modality": "feishu",
            "actor": "ou_alice",
            "occurredAt": "2026-11-10T09:00:00Z",
            "text": "下次出门去会议室记得带实验室门禁卡和备用钥匙。",
        },
        sync_rebuild=True,
    )
    assert r1_again["cached"] is True
    assert r1_again["indexVersion"] >= 1
    assert engine.stats()["hotBufferCount"] == 0  # Cleared into cold index
    entities = engine.stats()["activeEntities"]
    assert "门禁卡" in entities
    assert "钥匙" in entities
    assert "ou_alice" not in entities
    assert "feishu" not in entities

    # 3. Matching observation triggers Gate CANDIDATE with grounded evidenceId
    obs_hit = engine.observe_and_gate(
        {
            "observationId": "obs_door_1",
            "modality": "vision",
            "occurredAt": "2026-12-09T10:00:00Z",
            "text": "用户站在玄关穿鞋准备出门，桌上放着门禁卡和钥匙",
        },
        gate_rules_text="",
        playbook_version=0,
    )
    assert obs_hit["decision"] == "CANDIDATE"
    assert "feishu:om_old_1" in obs_hit["candidate"]["evidenceIds"]

    # 4. Unrelated observation stays SILENT
    obs_miss = engine.observe_and_gate(
        {
            "observationId": "obs_unrelated_1",
            "modality": "vision",
            "occurredAt": "2026-12-09T10:01:00Z",
            "text": "无关画面：窗外在下雨，桌面上空无一物",
        },
        gate_rules_text="",
        playbook_version=0,
    )
    assert obs_miss["decision"] == "SILENT"

    # 5. Revoke source immediately tombstones BEFORE rebuild completes
    engine.revoke_source("feishu:om_old_1", "user retracted", sync_rebuild=False)
    obs_after_revoke = engine.observe_and_gate(
        {
            "observationId": "obs_door_2",
            "modality": "vision",
            "occurredAt": "2026-12-09T10:02:00Z",
            "text": "用户站在玄关穿鞋准备出门，桌上放着门禁卡和钥匙",
        },
        gate_rules_text="",
        playbook_version=0,
    )
    assert obs_after_revoke["decision"] == "SILENT"
    assert obs_after_revoke["retrievedEvidence"] == []

    # 6. Empty index rebuild after last source revoked stays clean
    ver = engine.rebuild_index()
    assert ver >= 2
    assert engine.stats()["activeSourceCount"] == 0
    assert engine.stats()["activeEntities"] == []


def test_format_local_time_respects_timezone(monkeypatch) -> None:
    monkeypatch.setenv("MEMO_RSI_TZ_OFFSET_HOURS", "8")
    assert _format_local_time("2026-12-10T02:06:57.148Z") == "2026-12-10 10:06:57+08:00"


def test_load_prompt_hot_reload_and_fallback(tmp_path: Path) -> None:
    prompts_dir = tmp_path / "prompts"
    prompts_dir.mkdir(parents=True, exist_ok=True)
    assert load_prompt(prompts_dir, "memo-gate", "FALLBACK_GATE") == "FALLBACK_GATE"
    (prompts_dir / "memo-gate.md").write_text("\ufeffGATE_DECISION_JSON: CUSTOM GATE OVERRIDE", encoding="utf-8")
    assert load_prompt(prompts_dir, "memo-gate", "FALLBACK_GATE") == "GATE_DECISION_JSON: CUSTOM GATE OVERRIDE"


@pytest.mark.parametrize("name", ["memo-extract", "memo-gate", "rsi-curator"])
def test_missing_or_invalid_overrides_use_the_shipped_markdown(tmp_path: Path, name: str) -> None:
    default = (SERVICE_DIR.parent.parent / "config" / "prompts" / f"{name}.md").read_text(encoding="utf-8-sig").strip()
    override = tmp_path / f"{name}.md"
    assert load_prompt(tmp_path, name) == default
    override.write_bytes(b"\xff")
    assert load_prompt(tmp_path, name) == default
    override.write_text("custom", encoding="utf-8-sig")
    assert load_prompt(tmp_path, name) == "custom"
    override.write_text("  ", encoding="utf-8")
    assert load_prompt(tmp_path, name) == default


def test_standalone_prompts_can_live_beside_the_service(monkeypatch, tmp_path: Path) -> None:
    monkeypatch.setattr(config, "DEFAULT_PROMPTS_DIR", tmp_path / "missing")
    monkeypatch.setattr(config, "LOCAL_PROMPTS_DIR", tmp_path / "prompts")
    with pytest.raises(FileNotFoundError, match="memo-gate.md"):
        load_prompt(None, "memo-gate")
    config.LOCAL_PROMPTS_DIR.mkdir()
    (config.LOCAL_PROMPTS_DIR / "memo-gate.md").write_text("standalone gate", encoding="utf-8")
    assert load_prompt(None, "memo-gate") == "standalone gate"
