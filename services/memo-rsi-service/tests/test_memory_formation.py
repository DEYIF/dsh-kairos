from __future__ import annotations

import json
import sys
from dataclasses import replace
from pathlib import Path

import numpy as np

SERVICE_DIR = Path(__file__).resolve().parents[1]
if str(SERVICE_DIR) not in sys.path:
    sys.path.insert(0, str(SERVICE_DIR))

from config import FakeChatBackend, ServiceConfig
import memory_engine
from memory_engine import MemoryEngine


class FixedVectors:
    signature = "test:controlled"

    def __init__(self):
        self.vectors = {}

    def embed(self, texts):
        return np.asarray([self.vectors.get(text, [1.0, 0.0]) for text in texts], dtype=np.float32)


class Extractor:
    def __init__(self):
        self.value = {}
        self.calls = []

    def chat(self, messages, config):
        self.calls.append(messages[-1].text)
        if isinstance(self.value, str):
            return self.value
        return json.dumps(self.value, ensure_ascii=False)


def engine_for(root: Path):
    config = replace(ServiceConfig.from_env(data_dir=root, backend="fake"), prompts_dir=root / "prompts")
    engine = MemoryEngine(config, Extractor(), FakeChatBackend(), FixedVectors())
    # All index builds are explicit; each scenario checks both sides of the swap.
    engine._schedule_rebuild = lambda: None
    return engine


AT = "2026-12-15T08:00:00+08:00"


def source(text, sid="s1", rev="1", room="room-a"):
    return dict(sourceId=sid, revision=rev, conversationId=room, text=text, actor="ou_x", modality="feishu", occurredAt=AT)


def test_no_synthetic_edges_or_vector_bonus(tmp_path):
    engine = engine_for(tmp_path)
    engine.extractor.value = {"rewrite": "下午记得带上证件", "entities": [], "episodic_triples": []}
    engine.upsert_source(source("下午记得带上证件"))
    engine.embedder.vectors.update({"无关": [0, 1], "证件": [0.8, 0.6]})
    assert engine.retrieve_evidence("无关") == []
    engine.rebuild_index()
    assert engine._retriever.store.entity_list == []
    assert engine._retriever.store.events[0]["triples"] == []
    assert engine.retrieve_evidence("无关") == []
    match, = engine.retrieve_evidence("证件")
    assert match["kind"] == "cold_vector"
    assert match["score"] == 0.8


def test_endpoints_are_constrained_even_for_semantic_triples(tmp_path):
    engine = engine_for(tmp_path)
    text = "小明以后下班都得记住带好这张蓝色的卡片"
    engine.extractor.value = {
        "rewrite": text,
        "entities": ["小明", "卡片", "他", "ou_x", "feishu", "说话人", text],
        "episodic_triples": [["他", "带", "卡片"], ["小明", "带", "卡片"], ["ou_x", "记录", text]],
        "semantic_triples": [["小明", "规则", text], ["卡片", "属于", "小明"]],
    }
    engine.upsert_source(source(text), sync_rebuild=True)
    assert engine.active_entities() == ["小明", "卡片"]
    assert set(engine._retriever.nodes) == {"小明", "卡片"}
    assert engine._retriever.store.semantic_triples == [["卡片", "属于", "小明"]]


def test_skip_chatter_defer_unresolved_and_retry_failed_extraction(tmp_path):
    engine = engine_for(tmp_path)
    for text, output, decision in [
        ("哈哈！", {"rewrite": "笑声"}, "ignore"),
        ("那个人呢", {"decision": "defer"}, "defer"),
        ("帮他拿一下", {"decision": "lookup"}, "defer"),
        ("下班后交接", "{bad", "retry"),
    ]:
        engine.extractor.value = output
        result = engine.upsert_source(source(text, text))
        assert result["extracted"]["decision"] == decision
        assert result["hotCount"] == 0
    engine.rebuild_index()
    assert not engine.list_active_memories()
    assert engine.retrieve_evidence("下班后交接") == []
    engine.extractor.value = {"decision": "write", "rewrite": "下班后交接"}
    assert not engine.upsert_source(source("下班后交接", "下班后交接"))["cached"]
    assert [e["sourceId"] for e in engine.retrieve_evidence("下班后交接")] == ["下班后交接"]


def test_explicit_expectation_keeps_provenance_scope_and_validity(tmp_path):
    engine = engine_for(tmp_path)
    text = "妈妈希望小黎写作业时别玩手机，查单词除外"
    engine.extractor.value = {
        "decision": "write", "rewrite": text,
        "expectations": [{
            "issuer": "妈妈", "recipient": "小黎", "subject": "小黎", "statement": "写作业别玩手机",
            "exceptions": ["查单词"], "validUntil": "2026-12-16T00:00:00+08:00",
            "sourceId": "invented", "revision": "invented",
        }],
    }
    result = engine.upsert_source(source(text))
    saved, = result["extracted"]["expectations"]
    assert saved["sourceId"] == "s1" and saved["revision"] == "1" and saved["occurredAt"] == AT
    assert saved["exceptions"] == ["查单词"]
    for _ in range(2):
        assert engine.retrieve_evidence("写作业", conversation_id="room-a", at=AT)[0]["expectations"] == [saved]
        assert engine.retrieve_evidence("写作业", conversation_id="room-b", at=AT) == []
        assert engine.retrieve_evidence("写作业", at="2026-12-15T17:00:00Z") == []
        assert engine.retrieve_evidence("写作业", at="2026-12-14T17:00:00Z") == []
        engine.rebuild_index()


def test_prompt_revision_retractions_and_restarts_do_not_serve_old_passages(tmp_path):
    engine = engine_for(tmp_path)
    engine.extractor.value = {"rewrite": "周一提交"}
    engine.upsert_source(source("周一提交"), sync_rebuild=True)
    assert engine.upsert_source(source("周一提交"))["cached"]
    engine.config.prompts_dir.mkdir()
    (engine.config.prompts_dir / "memo-extract.md").write_text("rev2", encoding="utf-8")
    assert not engine.upsert_source(source("周一提交"))["cached"]
    engine.extractor.value = {"rewrite": "周二提交"}
    engine.embedder.vectors["周二提交"] = [0, 1]
    engine.upsert_source(source("周二提交", rev="2"))
    for current in [engine, engine_for(tmp_path)]:
        current.embedder.vectors["周二提交"] = [0, 1]
        assert current.retrieve_evidence("周一提交") == []
        assert current.retrieve_evidence("周二提交")[0]["revision"] == "2"
    engine.revoke_source("s1", "cancel")
    engine.upsert_source(source("周二提交", rev="2"), sync_rebuild=True)
    assert engine_for(tmp_path).list_active_memories() == []


def test_lookup_cites_only_prior_same_conversation_and_follows_revocation(tmp_path):
    engine = engine_for(tmp_path)
    for sid, room in [("previous", "room-a"), ("other", "room-b")]:
        engine.extractor.value = {"rewrite": sid}
        engine.upsert_source(source(sid, sid, room=room))
    replies = iter([
        {"decision": "lookup"},
        {"decision": "write", "rewrite": "小方周一退书", "contextIds": ["previous"]},
    ])

    def lookup(messages, config):
        assert "other" not in messages[-1].text
        return json.dumps(next(replies))

    engine.extractor.chat = lookup
    result = engine.upsert_source(source("他周一还", sid="reply"), sync_rebuild=True)
    assert result["extracted"]["contextRevisions"] == {"previous": "1"}
    assert {row["sourceId"] for row in engine.retrieve_evidence("退书", conversation_id="room-a")} == {"previous", "reply"}
    engine.revoke_source("previous", "cancel")
    assert engine.retrieve_evidence("退书", conversation_id="room-a") == []
    assert [row["sourceId"] for row in engine_for(tmp_path).list_active_memories()] == ["other"]


def test_replay_evidence_is_frozen_except_for_tombstones(tmp_path):
    engine = engine_for(tmp_path)
    replay = [{"sourceId": "old", "text": "会议提纲", "contextRevisions": {"prior": "1"}}]
    obs = {"text": "会议", "occurredAt": AT}
    assert engine.observe_and_gate(obs, "", 0, replay_evidence=replay)["decision"] == "CANDIDATE"
    engine.revoke_source("prior", "removed")
    assert engine.observe_and_gate(obs, "", 0, replay_evidence=replay)["decision"] == "SILENT"


def test_old_graph_is_reprojected_without_reextracting_or_keeping_unsafe_edges(tmp_path):
    engine = engine_for(tmp_path)
    engine.extractor.value = {"rewrite": "今日需要归还证件"}
    engine.upsert_source(source("今日需要归还证件"), sync_rebuild=True)
    before = engine._active_index_dir
    ledger = json.loads(engine.ledger_path.read_text(encoding="utf-8"))
    del ledger["formationVersion"]
    ledger["cache"]["s1@1"].update(entities=["ou_x"], episodic_triples=[["ou_x", "记录", "今日需要归还证件"]])
    engine.ledger_path.write_text(json.dumps(ledger), encoding="utf-8")
    restarted = engine_for(tmp_path)
    assert restarted.retrieve_evidence("归还证件")[0]["kind"] == "hot_buffer"
    restarted.rebuild_index()
    assert not restarted.extractor.calls and before.is_dir()
    assert restarted._retriever.store.entity_list == []
    assert restarted.retrieve_evidence("归还证件")[0]["kind"] == "cold_vector"


def _comparison(root: Path, selective: bool, corrected: bool, monkeypatch):
    """Ablate only the two admission changes, keeping vector inputs, scope and timestamps fixed."""
    if not corrected:
        original_config = memory_engine.RetrievalConfig

        def old_config(**kwargs):
            return original_config(**{**kwargs, "passage_vector_topk": 2})

        monkeypatch.setattr(memory_engine, "RetrievalConfig", old_config)

    if not selective:
        def old_write(parsed, src, context):
            text = parsed["rewrite"]
            edges = parsed.get("episodic_triples") or [[src["actor"], "记录", text]]
            return dict(decision="write", rewrite=text, entities=list({x for a, _, b in edges for x in (a, b)}),
                        episodic_triples=edges, semantic_triples=[], expectations=[])

        monkeypatch.setattr(memory_engine, "form_memory", old_write)

    engine = engine_for(root)
    vectors = np.eye(32, dtype=np.float32)
    engine.embedder.embed = lambda texts: np.asarray([engine.embedder.vectors.get(t, vectors[-1]) for t in texts])
    queries = []

    def case(label, query, sentence, expected, **extra):
        idx = len(queries)
        engine.embedder.vectors[query] = vectors[idx]
        engine.embedder.vectors[sentence] = vectors[idx]
        engine.extractor.value = {"rewrite": sentence, **extra}
        engine.upsert_source(source(sentence, label))
        queries.append((query, label if expected else None))

    # 6 empty probes: three chatter matches, three unrelated observations.
    for i, text in enumerate(["哈哈", "谢谢", "你好"]):
        case(f"greeting{i}", text, text, False, decision="ignore")
    for i, query in enumerate(["海边有浪", "画面全黑", "天晴了"]):
        engine.embedder.vectors[query] = vectors[len(queries)]
        queries.append((query, None))

    # 6 references: two incomplete, four same-name records in two conversations.
    for i, text in enumerate(["他还没来", "帮她拿这个"]):
        case(f"unknown{i}", text, text, False, decision="defer")
    for i, name in enumerate(["小方", "小黎", "小李", "小姜"]):
        sentence = f"{name}归还物品"
        row = {"entities": [name, "物品"], "episodic_triples": [[name, "归还", "物品"]]}
        case(f"person{i}", f"{name}的任务", sentence, True, **row)
        engine.upsert_source(source(sentence, f"other{i}", room="room-b"))

    # 6 commitments without any accepted named entity.
    for i, text in enumerate(["明天送件", "周一来取", "今晚交表", "月底结清", "周六见面", "下周回访"]):
        case(f"promise{i}", text[-2:], text, True, expectations=[{"statement": text}])

    # 6 changes: three revised schedules and three revoked sources.
    for i, text in enumerate(["验收", "排练", "归档"]):
        sid = f"changed{i}"
        case(sid, text, f"周一{text}", True)
        corrected_text = f"周三{text}"
        engine.extractor.value = {"rewrite": corrected_text}
        engine.embedder.vectors[corrected_text] = engine.embedder.vectors[text]
        engine.upsert_source(source(corrected_text, sid, rev="2"))
    for i, text in enumerate(["交接", "合练", "取货"]):
        case(f"revoked{i}", text, text, False)
        engine.revoke_source(f"revoked{i}", "withdrawn")
    assert len(queries) == 24

    metrics = {}
    for layer in ("hot", "cold"):
        if layer == "cold":
            engine.rebuild_index()
        hits = false_empty = leaks = wrong_person = 0
        for query, expected in queries:
            results = engine.retrieve_evidence(query, at=AT, conversation_id="room-a")
            if expected:
                hits += any(e["sourceId"] == expected for e in results)
            else:
                false_empty += bool(results)
            leaks += sum(e["sourceId"].startswith("revoked") or
                         (e["sourceId"].startswith("changed") and e["revision"] != "2") for e in results)
            wrong_person += sum(e["sourceId"].startswith("other") for e in results)
        assert hits == 13 and leaks == 0 and wrong_person == 0
        metrics[layer] = {"recall_successes": hits, "false_empty": false_empty}
    nodes = engine._retriever.store.entity_list
    assert len([node for node in nodes if node.startswith("小方 · ")]) == 2
    metrics["nodes_per_100_sources"] = round(100 * len(nodes) / len(engine._sources), 1)
    return metrics


def test_24_query_hot_cold_ablation(tmp_path, monkeypatch):
    scores = {}
    for selective in (False, True):
        for corrected in (False, True):
            with monkeypatch.context() as patch:
                name = f"selective={selective}, corrected={corrected}"
                scores[selective, corrected] = _comparison(tmp_path / f"{selective}-{corrected}", selective, corrected, patch)
                print(name, scores[selective, corrected])
    assert scores[True, True]["hot"]["false_empty"] == 0
    assert scores[True, True]["cold"]["false_empty"] == 0
    assert scores[False, True]["cold"]["false_empty"] > 0
    assert scores[True, False]["cold"]["false_empty"] > 0
    assert scores[True, True]["nodes_per_100_sources"] < scores[False, False]["nodes_per_100_sources"]
