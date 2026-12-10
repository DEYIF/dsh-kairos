from __future__ import annotations

import json
import math
import os
import shutil
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np

from config import ServiceConfig, VENDOR_MPA, load_prompt

import sys

if VENDOR_MPA.is_dir() and str(VENDOR_MPA) not in sys.path:
    sys.path.insert(0, str(VENDOR_MPA))

from memoproagent.backends.base import ChatBackend, EmbeddingBackend, GenerationConfig, Message, l2_normalize  # noqa: E402
from memoproagent.memory.retrieval import RetrievalConfig, Retriever  # noqa: E402
from memoproagent.memory.store import MANIFEST_SCHEMA, MemoryStore, sha256_file  # noqa: E402

UID = "kairos_owner"

EXTRACT_SYSTEM_PROMPT = (
    "EXTRACT_MEMORY_JSON: 你是一个严谨的多模态记忆抽取器。请将输入的用户历史（飞书消息/语音转写/观察记录）抽取为客观结构化 JSON。\n"
    "要求：\n"
    "1. 只提取文本里明确出现的事实、人物、物品、约定、未闭环事项或偏好；禁止编造。\n"
    "2. 输出严格 JSON，不要 Markdown：\n"
    '{"rewrite":"一句客观中文摘要","entities":["关键实体/人物/物品"],"episodic_triples":[["主体","关系/动作","客体"]],"semantic_triples":[["主体","长期偏好或开放事项","内容"]]}\n'
    "3. 如果没有长期价值（如纯寒暄“好的”“哈哈”），semantic_triples 留空数组。"
)

GATE_SYSTEM_PROMPT = (
    "GATE_DECISION_JSON: 你是主动式个人助手 MemoProAgent 的介入判断门控（Gate）。\n"
    "你会收到用户当前的现场观察（视觉/语音/飞书/提示音）以及从长期记忆图谱召回的历史证据（每条带 [evidence:sourceId]）。\n"
    "你的唯一职责：判断当前观察 + 召回证据是否**真正值得现在主动介入**，还是保持静默（SILENT）。\n"
    "严格原则：\n"
    "1. 如果没有真正未闭环的事项、约束、承诺或准备需求，或者当前时机与【个人策略 Gate 规则】冲突，必须输出 SILENT。\n"
    "2. 如果值得介入，输出 CANDIDATE，并只在 evidenceIds 中引用实际依赖且出现在输入里的 sourceId。\n"
    "3. 建议动作 suggestedAction：需要产出文档/材料/提纲时选 prepare_material；纯提醒选 notify；身份或事实不确定需要确认时选 clarify。\n"
    "4. 输出严格 JSON，不要 Markdown：\n"
    '{"decision":"SILENT|CANDIDATE","intent":"简短意图","summary":"一句话说明为什么此时介入","urgency":"low|medium|high","suggestedAction":"notify|prepare_material|clarify","evidenceIds":["sourceId"],"rationale":"判断依据"}'
)


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _parse_json_obj(raw: str) -> dict[str, Any]:
    text = raw.strip()
    if text.startswith("```"):
        lines = text.splitlines()
        if lines and lines[0].startswith("```"):
            lines = lines[1:]
        if lines and lines[-1].strip() == "```":
            lines = lines[:-1]
        text = "\n".join(lines).strip()
    start = text.find("{")
    end = text.rfind("}")
    if start >= 0 and end > start:
        return json.loads(text[start : end + 1])
    raise ValueError(f"Expected JSON object, got: {raw[:200]!r}")


def _format_local_time(iso_str: str | None) -> str:
    if not iso_str:
        return "?"
    try:
        dt = datetime.fromisoformat(iso_str.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        offset_env = os.environ.get("MEMO_RSI_TZ_OFFSET_HOURS", "").strip()
        if offset_env:
            tz = timezone(timedelta(hours=float(offset_env)))
        else:
            tz = datetime.now().astimezone().tzinfo or timezone.utc
        return dt.astimezone(tz).isoformat(sep=" ", timespec="seconds")
    except Exception:
        return str(iso_str)


def _days_ago(occurred_at: str) -> float:
    try:
        dt = datetime.fromisoformat(occurred_at.replace("Z", "+00:00"))
        delta = (datetime.now(timezone.utc) - dt).total_seconds() / 86400.0
        return max(0.0, round(delta, 3))
    except Exception:
        return 0.0


class MemoryEngine:
    """MemoProAgent runtime adapter with incremental extraction cache, Hot Buffer, Cold Graph atomic swap, and instant tombstones."""

    def __init__(
        self,
        config: ServiceConfig,
        extractor: ChatBackend,
        gate_chat: ChatBackend,
        embedder: EmbeddingBackend,
    ) -> None:
        self.config = config
        self.extractor = extractor
        self.gate_chat = gate_chat
        self.embedder = embedder
        self.root = config.data_dir / "memory"
        self.root.mkdir(parents=True, exist_ok=True)
        self.ledger_path = self.root / "ledger.json"
        self.indexes_root = self.root / "indexes"
        self.indexes_root.mkdir(parents=True, exist_ok=True)

        self._lock = threading.RLock()
        self._sources: dict[str, dict[str, Any]] = {}
        self._cache: dict[str, dict[str, Any]] = {}  # f"{sourceId}@{revision}" -> extracted + emb
        self._revoked: dict[str, dict[str, Any]] = {}  # sourceId -> {revokedAt, reason}
        self._hot_ids: list[str] = []
        self._index_version: int = 0
        self._active_index_dir: Path | None = None
        self._retriever: Retriever | None = None
        self._cold_source_ids: set[str] = set()
        self._passage_to_source: dict[int, str] = {}
        self._rebuild_timer: threading.Timer | None = None
        self._load_ledger()

    def _load_ledger(self) -> None:
        if not self.ledger_path.is_file():
            return
        data = json.loads(self.ledger_path.read_text(encoding="utf-8"))
        self._sources = dict(data.get("sources", {}))
        self._cache = dict(data.get("cache", {}))
        self._revoked = dict(data.get("revoked", {}))
        self._hot_ids = list(data.get("hotIds", []))
        self._index_version = int(data.get("indexVersion", 0))
        active_rel = data.get("activeIndexDir")
        if active_rel:
            candidate = self.indexes_root / active_rel
            if candidate.is_dir():
                try:
                    self._load_cold_index(candidate, dict(data.get("passageToSource", {})))
                    self._active_index_dir = candidate
                    self._cold_source_ids = set(data.get("coldSourceIds", []))
                except Exception:
                    self._active_index_dir = None
                    self._retriever = None

    def _save_ledger(self) -> None:
        tmp = self.ledger_path.with_suffix(".tmp")
        payload = {
            "sources": self._sources,
            "cache": self._cache,
            "revoked": self._revoked,
            "hotIds": self._hot_ids,
            "indexVersion": self._index_version,
            "activeIndexDir": self._active_index_dir.name if self._active_index_dir else None,
            "coldSourceIds": sorted(self._cold_source_ids),
            "passageToSource": {str(k): v for k, v in self._passage_to_source.items()},
        }
        tmp.write_text(json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8")
        tmp.replace(self.ledger_path)

    def _load_cold_index(self, stage_dir: Path, passage_map_raw: dict[str, str]) -> None:
        store = MemoryStore(UID, stage_dir, verify_hashes=True)
        # Always use fast mode inside MemoProAgent's Retriever (PPR handled via NetworkX below if igraph absent)
        retriever = Retriever(store, self.embedder, RetrievalConfig(mode="fast"))
        self._retriever = retriever
        self._passage_to_source = {int(k): v for k, v in passage_map_raw.items()}

    def _extract_once(self, source_id: str, revision: str, text: str, actor: str, modality: str, occurred_at: str) -> tuple[dict[str, Any], bool]:
        cache_key = f"{source_id}@{revision}"
        with self._lock:
            cached = self._cache.get(cache_key)
            if cached is not None:
                return cached, True

        user_msg = f"[来源={modality} | 发送人={actor or '未知'} | 时间={occurred_at}]\n{text}"
        extract_prompt = load_prompt(self.config.prompts_dir, "memo-extract", EXTRACT_SYSTEM_PROMPT)
        raw = self.extractor.chat(
            [Message(role="system", text=extract_prompt), Message(role="user", text=user_msg)],
            GenerationConfig(max_tokens=400, temperature=0.0),
        )
        try:
            parsed = _parse_json_obj(raw)
        except Exception:
            parsed = {"rewrite": text[:280], "entities": [], "episodic_triples": [], "semantic_triples": []}

        rewrite = str(parsed.get("rewrite") or text[:280]).strip()
        entities = [str(e).strip() for e in (parsed.get("entities") or []) if str(e).strip()]
        episodic = [
            [str(x).strip() for x in t]
            for t in (parsed.get("episodic_triples") or [])
            if isinstance(t, list) and len(t) == 3 and all(str(x).strip() for x in t)
        ]
        semantic = [
            [str(x).strip() for x in t]
            for t in (parsed.get("semantic_triples") or [])
            if isinstance(t, list) and len(t) == 3 and all(str(x).strip() for x in t)
        ]
        # Ensure at least one entity/triple for non-empty rewrite so retrieval always has anchors
        if not episodic and rewrite:
            anchor = entities[0] if entities else (actor or modality)
            episodic = [[anchor, "记录", rewrite[:120]]]
            if anchor not in entities:
                entities.append(anchor)

        vec = self.embedder.embed([rewrite])[0].tolist()
        entry = {
            "sourceId": source_id,
            "revision": revision,
            "rewrite": rewrite,
            "entities": entities,
            "episodic_triples": episodic,
            "semantic_triples": semantic,
            "embedding": vec,
            "extractedAt": _utc_now(),
        }
        with self._lock:
            self._cache[cache_key] = entry
            self._save_ledger()
        return entry, False

    def upsert_source(self, source: dict[str, Any], sync_rebuild: bool = False) -> dict[str, Any]:
        source_id = str(source["sourceId"])
        revision = str(source.get("revision") or "1")
        text = str(source["text"])
        actor = str(source.get("actor") or "")
        modality = str(source.get("modality") or "feishu")
        occurred_at = str(source.get("occurredAt") or _utc_now())

        extracted, was_cached = self._extract_once(source_id, revision, text, actor, modality, occurred_at)
        with self._lock:
            self._revoked.pop(source_id, None)
            self._sources[source_id] = {**source, "revision": revision, "occurredAt": occurred_at}
            if source_id not in self._hot_ids:
                self._hot_ids.append(source_id)
            self._save_ledger()
            hot_count = len(self._hot_ids)
            index_ver = self._index_version

        if sync_rebuild:
            index_ver = self.rebuild_index()
        else:
            self._schedule_rebuild()

        return {
            "ok": True,
            "sourceId": source_id,
            "revision": revision,
            "cached": was_cached,
            "hotCount": hot_count,
            "indexVersion": index_ver,
            "extracted": {"rewrite": extracted["rewrite"], "entities": extracted["entities"]},
        }

    def revoke_source(self, source_id: str, reason: str, sync_rebuild: bool = False) -> dict[str, Any]:
        with self._lock:
            self._revoked[source_id] = {"revokedAt": _utc_now(), "reason": reason}
            self._hot_ids = [sid for sid in self._hot_ids if sid != source_id]
            self._save_ledger()
            index_ver = self._index_version
        if sync_rebuild:
            index_ver = self.rebuild_index()
        else:
            self._schedule_rebuild()
        return {
            "ok": True,
            "sourceId": source_id,
            "tombstoned": True,
            "indexVersion": index_ver,
        }

    def _schedule_rebuild(self) -> None:
        with self._lock:
            if self._rebuild_timer is not None:
                self._rebuild_timer.cancel()
            timer = threading.Timer(self.config.rebuild_debounce_seconds, self.rebuild_index)
            timer.daemon = True
            self._rebuild_timer = timer
            timer.start()

    def rebuild_index(self) -> int:
        with self._lock:
            snapshot_sources = {
                sid: dict(src)
                for sid, src in self._sources.items()
                if sid not in self._revoked
            }
            snapshot_cache = dict(self._cache)
            snapshot_revoked = set(self._revoked.keys())
            next_ver = self._index_version + 1

        if not snapshot_sources:
            with self._lock:
                self._index_version = next_ver
                self._active_index_dir = None
                self._retriever = None
                self._cold_source_ids = set()
                self._passage_to_source = {}
                self._save_ledger()
                return self._index_version

        stage_dir = self.indexes_root / f"index-v{next_ver}"
        if stage_dir.exists():
            shutil.rmtree(stage_dir, ignore_errors=True)
        stage_dir.mkdir(parents=True, exist_ok=True)

        events: list[dict[str, Any]] = []
        semantic_triples: list[list[str]] = []
        seen_sem: set[tuple[str, str, str]] = set()
        passage_to_source: dict[int, str] = {}

        ordered_ids = sorted(snapshot_sources.keys(), key=lambda sid: str(snapshot_sources[sid].get("occurredAt", "")))
        for idx, sid in enumerate(ordered_ids):
            src = snapshot_sources[sid]
            rev = str(src.get("revision") or "1")
            entry = snapshot_cache.get(f"{sid}@{rev}")
            if entry is None:
                continue
            occurred_at = str(src.get("occurredAt") or _utc_now())
            events.append({
                "idx": idx,
                "day": occurred_at[:10],
                "start": occurred_at[11:19] if len(occurred_at) >= 19 else "00:00:00",
                "end": occurred_at[11:19] if len(occurred_at) >= 19 else "00:00:00",
                "episode_id": sid,
                "title": src.get("modality", "feishu"),
                "n_caps": 1,
                "cids": [sid],
                "days_ago": _days_ago(occurred_at),
                "rewrite": entry["rewrite"],
                "triples": entry["episodic_triples"],
                "ok": True,
            })
            passage_to_source[idx] = sid
            for t in entry.get("semantic_triples", []):
                key = (t[0].lower(), t[1].lower(), t[2].lower())
                if key not in seen_sem:
                    seen_sem.add(key)
                    semantic_triples.append(t)

        if not events:
            shutil.rmtree(stage_dir, ignore_errors=True)
            with self._lock:
                self._index_version = next_ver
                self._active_index_dir = None
                self._retriever = None
                self._cold_source_ids = set()
                self._passage_to_source = {}
                self._save_ledger()
                return self._index_version

        passages = [e["rewrite"] for e in events]
        entity_set: set[str] = set()
        for e in events:
            for s, _, o in e["triples"]:
                if s.strip():
                    entity_set.add(s.strip())
                if o.strip():
                    entity_set.add(o.strip())
        entity_list = sorted(entity_set) or ["memo"]

        # Write Contract B files compatible with memoproagent.memory.store.MemoryStore
        from memoproagent.memory.store import MemoryPaths

        paths = MemoryPaths.for_uid(stage_dir, UID)
        episodic_payload = {
            "history": UID,
            "gap_s": 0,
            "n_captions": len(events),
            "n_events": len(events),
            "n_triples": sum(len(e["triples"]) for e in events),
            "n_failed_events": 0,
            "events": events,
        }
        paths.episodic.write_text(json.dumps(episodic_payload, ensure_ascii=False, indent=2), encoding="utf-8")
        paths.semantic.write_text(json.dumps({"uid": UID, "n_semantic": len(semantic_triples), "triples": semantic_triples}, ensure_ascii=False, indent=2), encoding="utf-8")
        paths.passages.write_text(json.dumps(passages, ensure_ascii=False, indent=2), encoding="utf-8")
        paths.entity_list.write_text(json.dumps(entity_list, ensure_ascii=False, indent=2), encoding="utf-8")

        entity_emb = l2_normalize(self.embedder.embed(entity_list))
        sem_texts = [" ".join(t) for t in semantic_triples]
        semantic_emb = l2_normalize(self.embedder.embed(sem_texts)) if sem_texts else np.zeros((0, entity_emb.shape[1]), dtype=np.float32)
        passage_emb = l2_normalize(np.asarray([snapshot_cache[f"{passage_to_source[e['idx']]}@{snapshot_sources[passage_to_source[e['idx']]]['revision']}"]["embedding"] for e in events], dtype=np.float32))

        np.save(paths.entity_emb, entity_emb)
        np.save(paths.semantic_emb, semantic_emb)
        np.save(paths.passage_emb, passage_emb)

        manifest = {
            "schema": MANIFEST_SCHEMA,
            "uid": UID,
            "embedding_signature": self.embedder.signature,
            "counts": {
                "events": len(events),
                "triples": episodic_payload["n_triples"],
                "failed_events": 0,
                "entities": len(entity_list),
                "semantic": len(semantic_triples),
                "passages": len(passages),
            },
            "sha256": {
                p.name: sha256_file(p)
                for p in (paths.episodic, paths.semantic, paths.passages, paths.entity_list, paths.entity_emb, paths.semantic_emb, paths.passage_emb)
            },
        }
        paths.manifest.write_text(json.dumps(manifest, ensure_ascii=False, indent=2), encoding="utf-8")

        # Validate stage load via MemoProAgent's MemoryStore + Retriever before commit
        store = MemoryStore(UID, stage_dir, verify_hashes=True)
        retriever = Retriever(store, self.embedder, RetrievalConfig(mode="fast"))

        with self._lock:
            # Guard against out-of-order completion or newly revoked sources during build
            newly_revoked = set(self._revoked.keys()) - snapshot_revoked
            if newly_revoked & set(snapshot_sources.keys()):
                shutil.rmtree(stage_dir, ignore_errors=True)
                self._schedule_rebuild()
                return self._index_version
            if next_ver <= self._index_version:
                shutil.rmtree(stage_dir, ignore_errors=True)
                return self._index_version
            old_dir = self._active_index_dir
            self._index_version = next_ver
            self._active_index_dir = stage_dir
            self._retriever = retriever
            self._cold_source_ids = set(snapshot_sources.keys())
            self._passage_to_source = passage_to_source
            # Clear hot buffer items that are now indexed in this cold build
            self._hot_ids = [sid for sid in self._hot_ids if sid not in self._cold_source_ids]
            self._save_ledger()
            if old_dir and old_dir != stage_dir and old_dir.exists():
                shutil.rmtree(old_dir, ignore_errors=True)
            return self._index_version

    def _ppr_scores_nx(self, retriever: Retriever, seeds: list[tuple[str, float]]) -> dict[int, float]:
        """Pure-NumPy Personalized PageRank over MemoProAgent's graph (zero scipy/igraph C-extension required)."""
        if not seeds or not retriever.edges or not retriever.nodes:
            return {}
        n = len(retriever.nodes)
        adj = np.zeros((n, n), dtype=np.float32)
        for (u, v), w in retriever.edges.items():
            adj[u, v] += float(w)
            adj[v, u] += float(w)
        col_sum = adj.sum(axis=0)
        nonzero = col_sum > 0
        if not np.any(nonzero):
            return {}
        trans = np.zeros_like(adj)
        trans[:, nonzero] = adj[:, nonzero] / col_sum[nonzero]
        p = np.zeros(n, dtype=np.float32)
        for name, score in seeds:
            nid = retriever.node_id.get(name.lower())
            if nid is not None:
                p[nid] += max(0.0, float(score))
        if float(p.sum()) <= 0.0:
            return {}
        p /= float(p.sum())
        alpha = 0.5
        vec = p.copy()
        for _ in range(20):
            vec = (1.0 - alpha) * (trans @ vec) + alpha * p
        event_scores: dict[int, float] = {}
        for eid, node_ids in retriever.event_nodes.items():
            if node_ids:
                event_scores[eid] = float(sum(vec[nid] for nid in node_ids))
        return event_scores

    def retrieve_evidence(self, query: str, top_k: int = 6) -> list[dict[str, Any]]:
        q_vec = l2_normalize(self.embedder.embed([query]))[0]
        candidates: dict[str, dict[str, Any]] = {}

        with self._lock:
            revoked = set(self._revoked.keys())
            sources = dict(self._sources)
            cache = dict(self._cache)
            retriever = self._retriever
            passage_map = dict(self._passage_to_source)
            hot_ids = list(self._hot_ids)

        # 1. Cold graph retrieval (MemoProAgent Retriever + NetworkX PPR + direct passage similarity)
        if retriever is not None:
            res = retriever.retrieve(query, RetrievalConfig(mode="fast", seed_threshold=0.25, semantic_threshold=0.25))
            ppr_scores = self._ppr_scores_nx(retriever, res.seeds)
            for p in res.passages:
                eid = int(p.get("eid", -1))
                sid = passage_map.get(eid)
                if not sid or sid in revoked or sid not in sources:
                    continue
                src = sources[sid]
                candidates[sid] = {
                    "sourceId": sid,
                    "score": round(0.85 + float(ppr_scores.get(eid, 0.0)), 4),
                    "occurredAt": src.get("occurredAt"),
                    "actor": src.get("actor"),
                    "modality": src.get("modality"),
                    "text": str(p.get("passage") or src.get("text") or ""),
                    "kind": "cold_graph",
                }
            # Direct vector fallback across cold passages for Chinese phrasing diversity
            if retriever.store.passage_emb is not None and len(retriever.store.passage_emb) > 0:
                sims = retriever.store.passage_emb @ q_vec
                for eid, sim in enumerate(sims.tolist()):
                    sid = passage_map.get(eid)
                    if not sid or sid in revoked or sid not in sources:
                        continue
                    score = float(sim) + float(ppr_scores.get(eid, 0.0))
                    if score < 0.25:
                        continue
                    prev = candidates.get(sid)
                    if prev is None or score > prev["score"]:
                        src = sources[sid]
                        candidates[sid] = {
                            "sourceId": sid,
                            "score": round(score, 4),
                            "occurredAt": src.get("occurredAt"),
                            "actor": src.get("actor"),
                            "modality": src.get("modality"),
                            "text": str(retriever.store.passages[eid]),
                            "kind": "cold_vector",
                        }

        # 2. Hot Buffer retrieval (sub-second availability before batch rebuild completes)
        for sid in hot_ids:
            if sid in revoked or sid not in sources:
                continue
            src = sources[sid]
            rev = str(src.get("revision") or "1")
            entry = cache.get(f"{sid}@{rev}")
            if not entry:
                continue
            vec = np.asarray(entry["embedding"], dtype=np.float32)
            sim = float(np.dot(vec, q_vec))
            # Mild recency boost for hot buffer items
            score = sim + 0.08
            if score < 0.22:
                continue
            prev = candidates.get(sid)
            if prev is None or score > prev["score"]:
                candidates[sid] = {
                    "sourceId": sid,
                    "score": round(score, 4),
                    "occurredAt": src.get("occurredAt"),
                    "actor": src.get("actor"),
                    "modality": src.get("modality"),
                    "text": entry["rewrite"],
                    "kind": "hot_buffer",
                }

        ranked = sorted(candidates.values(), key=lambda x: x["score"], reverse=True)
        return ranked[:top_k]

    def observe_and_gate(self, obs: dict[str, Any], gate_rules_text: str, playbook_version: int) -> dict[str, Any]:
        parts = [str(obs.get("text") or "")]
        if obs.get("visualSummary"):
            parts.append(str(obs["visualSummary"]))
        if obs.get("audioCue"):
            parts.append(str(obs["audioCue"]))
        query = " ".join(p.strip() for p in parts if p.strip())

        evidence = self.retrieve_evidence(query, top_k=6)
        with self._lock:
            revoked = set(self._revoked.keys())
            index_version = self._index_version

        evidence = [e for e in evidence if e["sourceId"] not in revoked]
        if not evidence:
            return {
                "decision": "SILENT",
                "memoryIndexVersion": index_version,
                "playbookVersion": playbook_version,
                "retrievedEvidence": [],
                "gateReason": "No relevant non-revoked memory retrieved",
            }

        system_prompt = load_prompt(self.config.prompts_dir, "memo-gate", GATE_SYSTEM_PROMPT)
        if gate_rules_text.strip():
            system_prompt += f"\n\n## 当前生效的个人策略 Gate 规则 (Playbook v{playbook_version})\n{gate_rules_text.strip()}"

        ev_lines = [
            f"- [evidence:{e['sourceId']}] (time={_format_local_time(e.get('occurredAt'))}, actor={e.get('actor', '?')}, score={e['score']}): {e['text']}"
            for e in evidence
        ]
        user_prompt = (
            f"当前观察 (modality={obs.get('modality')}, localTime={_format_local_time(obs.get('occurredAt'))}):\n{query}\n\n"
            f"检索到的历史证据:\n" + "\n".join(ev_lines)
        )
        raw = self.gate_chat.chat(
            [Message(role="system", text=system_prompt), Message(role="user", text=user_prompt)],
            GenerationConfig(max_tokens=320, temperature=0.0),
        )
        valid_ids = {e["sourceId"] for e in evidence}
        try:
            parsed = _parse_json_obj(raw)
        except Exception as err:
            return {
                "decision": "SILENT",
                "memoryIndexVersion": index_version,
                "playbookVersion": playbook_version,
                "retrievedEvidence": evidence,
                "gateReason": f"Gate output parse failed: {err}",
            }

        decision = str(parsed.get("decision") or "SILENT").upper()
        cited = [str(eid) for eid in (parsed.get("evidenceIds") or []) if str(eid) in valid_ids and str(eid) not in revoked]
        if decision != "CANDIDATE" or not cited:
            return {
                "decision": "SILENT",
                "memoryIndexVersion": index_version,
                "playbookVersion": playbook_version,
                "retrievedEvidence": evidence,
                "gateReason": str(parsed.get("rationale") or "Gate abstained or cited no valid evidence"),
            }

        urgency = str(parsed.get("urgency") or "medium").lower()
        if urgency not in ("low", "medium", "high"):
            urgency = "medium"
        action = str(parsed.get("suggestedAction") or "notify")
        if action not in ("notify", "prepare_material", "clarify"):
            action = "notify"

        return {
            "decision": "CANDIDATE",
            "memoryIndexVersion": index_version,
            "playbookVersion": playbook_version,
            "retrievedEvidence": evidence,
            "candidate": {
                "intent": str(parsed.get("intent") or "主动介入"),
                "summary": str(parsed.get("summary") or ""),
                "urgency": urgency,
                "suggestedAction": action,
                "evidenceIds": cited,
                "rationale": str(parsed.get("rationale") or ""),
            },
            "gateReason": str(parsed.get("rationale") or ""),
        }

    def active_entities(self, limit: int = 12) -> list[str]:
        """Return deduplicated recent entities from active non-revoked memory sources."""
        if limit <= 0:
            return []
        with self._lock:
            active_items = [
                (sid, src)
                for sid, src in self._sources.items()
                if sid not in self._revoked
            ]
            active_items.sort(key=lambda item: str(item[1].get("occurredAt") or ""), reverse=True)
            result: list[str] = []
            seen: set[str] = set()
            for sid, src in active_items:
                rev = str(src.get("revision") or "1")
                entry = self._cache.get(f"{sid}@{rev}")
                if not entry:
                    continue
                actor = str(src.get("actor") or "").strip()
                modality = str(src.get("modality") or "").strip()
                for raw in entry.get("entities") or []:
                    ent = str(raw).strip()
                    if not ent or ent in seen:
                        continue
                    if ent.startswith("ou_") or ent.startswith("oc_"):
                        continue
                    if ent == actor or ent == modality:
                        continue
                    seen.add(ent)
                    result.append(ent)
                    if len(result) >= limit:
                        return result
            return result

    def list_active_memories(self, limit: int = 40) -> list[dict[str, Any]]:
        """Return active non-revoked memories with rewrite, entities, and cold index status."""
        if limit <= 0:
            return []
        with self._lock:
            active_items = [
                (sid, src)
                for sid, src in self._sources.items()
                if sid not in self._revoked
            ]
            active_items.sort(key=lambda item: str(item[1].get("occurredAt") or ""), reverse=True)
            memories: list[dict[str, Any]] = []
            for sid, src in active_items[:limit]:
                rev = str(src.get("revision") or "1")
                entry = self._cache.get(f"{sid}@{rev}")
                actor = str(src.get("actor") or "").strip()
                modality = str(src.get("modality") or "unknown").strip()
                entities = [
                    str(e).strip()
                    for e in (entry.get("entities") or [])
                    if str(e).strip()
                    and not str(e).strip().startswith(("ou_", "oc_"))
                    and str(e).strip() != actor
                    and str(e).strip() != modality
                ] if entry else []
                memories.append(
                    {
                        "sourceId": sid,
                        "modality": modality,
                        "actor": actor,
                        "occurredAt": str(src.get("occurredAt") or ""),
                        "text": str(src.get("text") or ""),
                        "rewrite": str(entry.get("rewrite") or src.get("text") or "") if entry else str(src.get("text") or ""),
                        "entities": entities,
                        "indexed": sid in self._cold_source_ids,
                    }
                )
            return memories

    def stats(self) -> dict[str, Any]:
        with self._lock:
            active_count = len([sid for sid in self._sources if sid not in self._revoked])
            hot_count = len(self._hot_ids)
            revoked_count = len(self._revoked)
            index_ver = self._index_version
        return {
            "memoryIndexVersion": index_ver,
            "activeSourceCount": active_count,
            "hotBufferCount": hot_count,
            "revokedCount": revoked_count,
            "activeEntities": self.active_entities(12),
        }
