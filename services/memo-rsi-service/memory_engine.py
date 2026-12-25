from __future__ import annotations

import hashlib
import json
import os
import shutil
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

import numpy as np

from atomic_replace import replace_snapshot
from config import ServiceConfig, VENDOR_MPA, load_prompt
from memory_formation import FORMATION_VERSION, active_expectations, form_memory, timestamp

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
    "1. 只提取明确事实，decision 取 write（证据）、defer（信息不全）、lookup（指代待补查）、ignore（寒暄）。补查时用 contextIds 引用历史 sourceId。\n"
    "2. 输出严格 JSON，不要 Markdown：\n"
    '{"decision":"write","rewrite":"客观摘要","entities":["可跨事件识别的原文实体名"],"episodic_triples":[["实体","关系","实体"]],"semantic_triples":[],'
    '"expectations":[{"issuer":"提出者","recipient":"受话者","subject":"主体","statement":"约定","exceptions":[],"validFrom":null,"validUntil":null}],"contextIds":[]}\n'
    "3. 明确约定即使没有合格实体也可保留。长期关系放 semantic_triples，参与人不明写 null，时限用带时区的 ISO 时间。"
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
        self._build_lock = threading.Lock()
        # Serialize only concurrent writes to the same ID. An older slow extraction
        # cannot overwrite a later edit; unrelated sources can still run in parallel.
        self._source_locks = [threading.Lock() for _ in range(64)]
        self._sources: dict[str, dict[str, Any]] = {}
        self._cache: dict[str, dict[str, Any]] = {}  # f"{sourceId}@{revision}" -> extracted + emb
        self._revoked: dict[str, dict[str, Any]] = {}  # sourceId -> {revokedAt, reason}
        self._hot_ids: list[str] = []
        self._index_version: int = 0
        self._active_index_dir: Path | None = None
        self._previous_index: str | None = None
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
        self._previous_index = data.get("previousIndexDir")
        active_rel = data.get("activeIndexDir")
        if data.get("formationVersion") != FORMATION_VERSION:
            # Legacy entries keep their source IDs and vectors, but their old graph contains
            # synthetic anchors. Reproject locally, with no network/model calls at startup.
            self._previous_index = active_rel
            for sid, src in self._sources.items():
                entry = self._cache.get(f"{sid}@{src['revision']}")
                if entry:
                    entry.update(form_memory(entry, src))
        elif active_rel:
            candidate = self.indexes_root / active_rel
            if candidate.is_dir():
                try:
                    self._load_cold_index(candidate, dict(data.get("passageToSource", {})))
                    self._active_index_dir = candidate
                    self._cold_source_ids = set(data.get("coldSourceIds", []))
                except Exception:
                    self._active_index_dir = None
                    self._retriever = None
        if self._retriever is None:
            self._hot_ids = [sid for sid in self._sources if self._entry(sid)]

    def _save_ledger(self) -> None:
        tmp = self.ledger_path.with_suffix(".tmp")
        payload = {
            "formationVersion": FORMATION_VERSION,
            "previousIndexDir": self._previous_index,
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
        replace_snapshot(tmp, self.ledger_path)

    def _load_cold_index(self, stage_dir: Path, passage_map_raw: dict[str, str]) -> None:
        store = MemoryStore(UID, stage_dir, verify_hashes=True)
        # The adapter computes PPR using NumPy.
        retriever = Retriever(store, self.embedder, RetrievalConfig(mode="fast"))
        self._retriever = retriever
        self._passage_to_source = {int(k): v for k, v in passage_map_raw.items()}

    def _entry(self, sid: str) -> dict[str, Any] | None:
        """Current admissible source, including the provenance of resolved references. Caller holds _lock."""
        src = self._sources.get(sid)
        if not src or sid in self._revoked:
            return None
        entry = self._cache.get(f"{sid}@{src['revision']}")
        if not entry or entry.get("decision") != "write":
            return None
        for dep, rev in entry.get("contextRevisions", {}).items():
            if dep in self._revoked or self._sources.get(dep, {}).get("revision") != rev:
                return None
        return entry

    def _extract_json(self, extract_prompt: str, user_msg: str) -> dict[str, Any]:
        raw = self.extractor.chat(
            [Message(role="system", text=extract_prompt), Message(role="user", text=user_msg)],
            GenerationConfig(max_tokens=900, temperature=0.0),
        )
        try:
            return _parse_json_obj(raw)
        except ValueError:
            return {"decision": "retry"}

    def _extract_once(self, source: dict[str, Any]) -> tuple[dict[str, Any], bool]:
        sid, revision = source["sourceId"], source["revision"]
        actor, modality = source.get("actor") or "未知", source["modality"]
        user_msg = f"[来源={modality} | 发送人={actor} | 时间={source['occurredAt']}]\n{source['text']}"
        prompt = load_prompt(self.config.prompts_dir, "memo-extract", EXTRACT_SYSTEM_PROMPT)
        signature = [FORMATION_VERSION, prompt, self.config.llm_model, self.embedder.signature, source.get("conversationId"), user_msg]
        fingerprint = hashlib.sha256(json.dumps(signature, ensure_ascii=False).encode()).hexdigest()
        with self._lock:
            cached = self._cache.get(f"{sid}@{revision}")
            if cached and cached.get("fingerprint") == fingerprint:
                if cached.get("decision") == "ignore" or self._entry(sid) is cached:
                    return cached, True

        parsed = self._extract_json(prompt, user_msg)
        context = ""
        refs: dict[str, str] = {}
        occurred = timestamp(source["occurredAt"])
        if parsed.get("decision") == "lookup" and source.get("conversationId") and occurred:
            history = [
                row for row in self.list_active_memories(40)
                if row["sourceId"] != sid and row["conversationId"] == source["conversationId"]
                and sid not in row["contextRevisions"]
                and (prior := timestamp(row["occurredAt"])) and prior <= occurred
            ][:5]
            if history:
                lookup = [{"sourceId": r["sourceId"], "actor": r["actor"], "text": r["text"][:400]} for r in history]
                parsed = self._extract_json(prompt, user_msg + "\n同会话历史供指代消解：\n" + json.dumps(lookup, ensure_ascii=False))
                ref_ids = parsed.get("contextIds")
                selected = [r for r in history if isinstance(ref_ids, list) and r["sourceId"] in ref_ids]
                if not selected or len(selected) != len(ref_ids):
                    parsed = {"decision": "defer"}
                else:
                    for row in selected:
                        refs.update(row["contextRevisions"])
                        refs[row["sourceId"]] = row["revision"]
                    context = "\n".join(r["text"][:400] for r in selected)

        entry = form_memory(parsed, source, context)
        entry.update(sourceId=sid, revision=revision, fingerprint=fingerprint, contextRevisions=refs, extractedAt=_utc_now())
        if entry["decision"] == "write":
            entry["embedding"] = l2_normalize(self.embedder.embed([entry["rewrite"]]))[0].tolist()
        return entry, False

    def upsert_source(self, source: dict[str, Any], sync_rebuild: bool = False) -> dict[str, Any]:
        with self._source_locks[hash(source["sourceId"]) % len(self._source_locks)]:
            return self._upsert(source, sync_rebuild)

    def _upsert(self, source: dict[str, Any], sync_rebuild: bool) -> dict[str, Any]:
        source_id = str(source["sourceId"])
        revision = str(source.get("revision") or "1")
        source = {
            **source, "revision": revision, "modality": source.get("modality") or "feishu",
            "occurredAt": source.get("occurredAt") or _utc_now(),
        }
        with self._lock:
            current = self._sources.get(source_id)
            seen_old_revision = (current and current["revision"] != revision
                                 and f"{source_id}@{revision}" in self._cache)
            excluded = source_id in self._revoked or seen_old_revision
        if not excluded:
            extracted, was_cached = self._extract_once(source)
        with self._lock:
            # A replay of a superseded revision or a revoked source cannot resurrect it.
            if excluded or source_id in self._revoked:
                return {
                    "ok": True, "sourceId": source_id, "revision": revision, "cached": False,
                    "hotCount": len(self._hot_ids), "indexVersion": self._index_version,
                    "tombstoned": source_id in self._revoked,
                    "extracted": {"rewrite": "", "entities": [], "expectations": [], "decision": "ignore"},
                }
            needs_index = not was_cached and (source_id in self._cold_source_ids or extracted["decision"] == "write")
            self._cache[f"{source_id}@{revision}"] = extracted
            self._sources[source_id] = source
            if not was_cached:
                self._cold_source_ids.discard(source_id)
            self._hot_ids = [sid for sid in self._hot_ids if self._entry(sid)]
            if self._entry(source_id) and source_id not in self._hot_ids and source_id not in self._cold_source_ids:
                self._hot_ids.append(source_id)
            self._save_ledger()
            hot_count = len(self._hot_ids)
            index_ver = self._index_version

        if sync_rebuild:
            index_ver = self.rebuild_index()
        elif needs_index:
            self._schedule_rebuild()

        return {
            "ok": True,
            "sourceId": source_id,
            "revision": revision,
            "cached": was_cached,
            "hotCount": hot_count,
            "indexVersion": index_ver,
            "extracted": {k: extracted[k] for k in ("rewrite", "entities", "expectations", "decision", "contextRevisions")},
        }

    def revoke_source(self, source_id: str, reason: str, sync_rebuild: bool = False) -> dict[str, Any]:
        with self._lock:
            self._revoked[source_id] = {"revokedAt": _utc_now(), "reason": reason}
            self._hot_ids = [sid for sid in self._hot_ids if self._entry(sid)]
            self._cold_source_ids = {sid for sid in self._cold_source_ids if self._entry(sid)}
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
        # A timer and a manual rebuild can overlap. Only one writer may use index-vN.
        with self._build_lock:
            with self._lock:
                if self._rebuild_timer is not None:
                    self._rebuild_timer.cancel()
                    self._rebuild_timer = None
            return self._build_index()

    def _build_index(self) -> int:
        with self._lock:
            entries = {sid: entry for sid in self._sources if (entry := self._entry(sid))}
            snapshot_sources = {sid: self._sources[sid] for sid in entries}
            next_ver = self._index_version + 1
            if not entries:
                self._index_version = next_ver
                if self._active_index_dir:
                    self._previous_index = self._active_index_dir.name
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
        # Do not merge homonyms across conversations. Keep human labels in the source
        # ledger, disambiguating only colliding graph endpoints.
        scopes: dict[str, set[str]] = {}
        for sid, entry in entries.items():
            for name in entry["entities"]:
                scopes.setdefault(name.casefold(), set()).add(snapshot_sources[sid].get("conversationId") or "")
        entity_set: set[str] = set()
        for idx, sid in enumerate(ordered_ids):
            src = snapshot_sources[sid]
            entry = entries[sid]
            scope = src.get("conversationId") or ""
            suffix = hashlib.sha256(scope.encode()).hexdigest()[:10]
            names = {
                name: f"{name} · {suffix}" if len(scopes[name.casefold()]) > 1 else name
                for name in entry["entities"]
            }
            entity_set.update(names.values())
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
                "entities": list(names.values()),
                "semantic": [[names[a], r, names[b]] for a, r, b in entry["semantic_triples"]],
                "triples": [[names[a], r, names[b]] for a, r, b in entry["episodic_triples"]],
                "ok": True,
            })
            passage_to_source[idx] = sid
            for a, r, b in entry["semantic_triples"]:
                t = [names[a], r, names[b]]
                key = (t[0].lower(), t[1].lower(), t[2].lower())
                if key not in seen_sem:
                    seen_sem.add(key)
                    semantic_triples.append(t)

        passages = [e["rewrite"] for e in events]
        entity_list = sorted(entity_set)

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

        passage_emb = l2_normalize(np.asarray([entries[sid]["embedding"] for sid in ordered_ids], dtype=np.float32))
        empty = np.zeros((0, passage_emb.shape[1]), dtype=np.float32)
        entity_emb = l2_normalize(self.embedder.embed(entity_list)) if entity_list else empty
        sem_texts = [" ".join(t) for t in semantic_triples]
        semantic_emb = l2_normalize(self.embedder.embed(sem_texts)) if sem_texts else empty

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
            if any(self._entry(sid) is not entry for sid, entry in entries.items()):
                shutil.rmtree(stage_dir, ignore_errors=True)
                self._schedule_rebuild()
                return self._index_version
            obsolete = None
            if self._active_index_dir:
                obsolete = self._previous_index
                self._previous_index = self._active_index_dir.name
            self._index_version = next_ver
            self._active_index_dir = stage_dir
            self._retriever = retriever
            self._cold_source_ids = set(snapshot_sources.keys())
            self._passage_to_source = passage_to_source
            # Clear hot buffer items that are now indexed in this cold build
            self._hot_ids = [sid for sid in self._hot_ids if sid not in self._cold_source_ids]
            self._save_ledger()
            if obsolete and obsolete.startswith("index-v") and obsolete[7:].isdigit() and obsolete != stage_dir.name:
                shutil.rmtree(self.indexes_root / obsolete, ignore_errors=True)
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

    def retrieve_evidence(
        self, query: str, top_k: int = 6, *, conversation_id: str | None = None, at: str | None = None,
    ) -> list[dict[str, Any]]:
        if not query.strip() or top_k <= 0:
            return []
        when = timestamp(at) or datetime.now(timezone.utc)
        q_vec = l2_normalize(self.embedder.embed([query]))[0]
        with self._lock:
            sources = dict(self._sources)
            retriever = self._retriever
            passage_map = dict(self._passage_to_source)
            cold_ids = set(self._cold_source_ids)
            entries = {sid: entry for sid in sources if (entry := self._entry(sid))}

        candidates: list[dict[str, Any]] = []

        def consider(sid: str, score: float, kind: str) -> None:
            src = sources[sid]
            entry = entries[sid]
            if conversation_id and src.get("conversationId") not in (None, "", conversation_id):
                return
            occurred = timestamp(src["occurredAt"])
            if occurred and occurred > when:
                return
            expectations = active_expectations(entry, when)
            if entry["expectations"] and not expectations:
                return
            candidates.append({
                "sourceId": sid,
                "revision": src["revision"],
                "conversationId": src.get("conversationId"),
                "contextRevisions": entry.get("contextRevisions", {}),
                "score": round(score, 4),
                "occurredAt": src["occurredAt"],
                "actor": src.get("actor"),
                "modality": src.get("modality"),
                "text": entry["rewrite"],
                "expectations": expectations,
                "kind": kind,
            })

        if retriever is not None:
            # Only genuine one-hop graph matches receive the graph prior. Unthresholded
            # vector top-k here would bypass the admission threshold in the passage path.
            graph_matches: set[int] = set()
            ppr: dict[int, float] = {}
            if all(sid in cold_ids and sid in entries for sid in passage_map.values()):
                res = retriever.retrieve(query, RetrievalConfig(
                    mode="fast", seed_threshold=0.25, semantic_threshold=0.25, passage_vector_topk=0,
                ))
                ppr = self._ppr_scores_nx(retriever, res.seeds)
                graph_matches = {int(p["eid"]) for p in res.passages}
            sims = retriever.store.passage_emb @ q_vec
            for eid, similarity in enumerate(sims.tolist()):
                sid = passage_map.get(eid)
                if sid not in entries or sid not in cold_ids:
                    continue
                graph = eid in graph_matches and similarity < 0.85
                score = (0.85 if graph else similarity) + ppr.get(eid, 0.0)
                if score >= 0.25:
                    consider(sid, score, "cold_graph" if graph else "cold_vector")

        for sid, entry in entries.items():
            if sid in cold_ids:
                continue
            similarity = float(np.dot(np.asarray(entry["embedding"], dtype=np.float32), q_vec))
            if similarity >= 0.25:
                consider(sid, similarity + 0.08, "hot_buffer")

        ranked = sorted(candidates, key=lambda entry: entry["score"], reverse=True)
        with self._lock:
            return [e for e in ranked if self._entry(e["sourceId"]) is entries[e["sourceId"]]][:top_k]

    def revoked_sources(self, source_ids: set[str]) -> set[str]:
        with self._lock:
            return source_ids.intersection(self._revoked)

    def current_evidence(self, rows: list[dict[str, Any]], *, replay: bool = False) -> list[dict[str, Any]]:
        """Recheck the revision and all its references after a potentially slow model call."""
        result = []
        with self._lock:
            for row in rows:
                sid = row.get("sourceId")
                if not sid or sid in self._revoked or self._revoked.keys() & row.get("contextRevisions", {}).keys():
                    continue
                if not replay:
                    entry = self._entry(sid)
                    if not entry or entry["revision"] != row.get("revision"):
                        continue
                result.append(row)
        return result

    def observe_and_gate(
        self, obs: dict[str, Any], gate_rules_text: str, playbook_version: int,
        *, replay_evidence: list[dict[str, Any]] | None = None,
    ) -> dict[str, Any]:
        parts = [str(obs.get("text") or "")]
        if obs.get("visualSummary"):
            parts.append(str(obs["visualSummary"]))
        if obs.get("audioCue"):
            parts.append(str(obs["audioCue"]))
        query = " ".join(p.strip() for p in parts if p.strip())

        evidence = self.current_evidence(replay_evidence if replay_evidence is not None else self.retrieve_evidence(
            query, conversation_id=obs.get("conversationId"), at=obs.get("occurredAt"),
        ), replay=replay_evidence is not None)
        with self._lock:
            index_version = self._index_version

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
            f"- [evidence:{e['sourceId']}] (time={_format_local_time(e.get('occurredAt'))}, actor={e.get('actor', '?')}, score={e.get('score', '?')}): {e['text']}"
            + (f" 约定={json.dumps(e['expectations'], ensure_ascii=False)}" if e.get("expectations") else "")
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
        evidence = self.current_evidence(evidence, replay=replay_evidence is not None)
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
        cited = [str(eid) for eid in (parsed.get("evidenceIds") or []) if str(eid) in valid_ids]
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
        """Recent eligible entity names, preserving recency ordering."""
        if limit <= 0:
            return []
        with self._lock:
            names: dict[str, None] = {}
            for sid in self._recent_ids():
                entry = self._entry(sid)
                if entry:
                    names.update(dict.fromkeys(entry["entities"]))
                if len(names) >= limit:
                    break
            return list(names)[:limit]

    def _recent_ids(self) -> list[str]:
        return sorted(self._sources, key=lambda sid: self._sources[sid]["occurredAt"], reverse=True)

    def list_active_memories(self, limit: int = 40) -> list[dict[str, Any]]:
        """Current admitted passages with their original evidence and provenance."""
        if limit <= 0:
            return []
        with self._lock:
            memories = []
            for sid in self._recent_ids():
                entry = self._entry(sid)
                if not entry:
                    continue
                src = self._sources[sid]
                memories.append({
                    "sourceId": sid,
                    "revision": src["revision"],
                    "modality": src["modality"],
                    "conversationId": src.get("conversationId"),
                    "actor": str(src.get("actor") or ""),
                    "occurredAt": src["occurredAt"],
                    "text": src["text"],
                    "rewrite": entry["rewrite"],
                    "entities": entry["entities"],
                    "decision": entry["decision"],
                    "expectations": entry["expectations"],
                    "contextRevisions": entry.get("contextRevisions", {}),
                    "indexed": sid in self._cold_source_ids,
                })
                if len(memories) >= limit:
                    break
            return memories

    def stats(self) -> dict[str, Any]:
        with self._lock:
            active_count = sum(self._entry(sid) is not None for sid in self._sources)
            hot_count = sum(self._entry(sid) is not None for sid in self._hot_ids)
            revoked_count = len(self._revoked)
            index_ver = self._index_version
        return {
            "memoryIndexVersion": index_ver,
            "activeSourceCount": active_count,
            "hotBufferCount": hot_count,
            "revokedCount": revoked_count,
            "activeEntities": self.active_entities(12),
        }
