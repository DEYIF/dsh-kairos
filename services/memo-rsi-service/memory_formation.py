"""Decide which source content can become a passage, an expectation or a graph edge."""
from __future__ import annotations

import re
from datetime import datetime, timezone
from typing import Any


FORMATION_VERSION = 2
_KINDS = {"person", "role", "object", "place", "project", "activity", "topic"}
_GENERIC = {
    "我", "你", "您", "他", "她", "它", "他们", "我们", "你们", "大家", "对方", "用户",
    "某人", "某个", "这个", "那个", "这里", "那里", "说话人", "说话者", "发送人", "来源",
    "未知", "未知用户", "设备", "时间", "人物", "物品", "事务", "助手", "系统", "语音",
    "unknown", "none", "null", "user", "assistant", "system", "feishu", "vision", "voice", "audio_cue",
}
_CHATTER = re.compile(r"(?:哈{2,}|呵{2,}|嗯+|你好|早安|晚安|嗨|谢谢|多谢|hello|hi)[\s~！!。…，,？?]*", re.I)


def timestamp(value: Any) -> datetime | None:
    if not isinstance(value, str):
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return dt.astimezone(timezone.utc) if dt.tzinfo else None
    except (ValueError, OverflowError):
        return None


def active_expectations(entry: dict[str, Any], when: datetime) -> list[dict[str, Any]]:
    result = []
    for item in entry.get("expectations", []):
        start, end = timestamp(item["validFrom"]), timestamp(item["validUntil"])
        if (start is None or start <= when) and (end is None or when < end):
            result.append(item)
    return result


def _string(value: Any) -> str:
    return value.strip() if isinstance(value, str) else ""


def _items(value: Any) -> list[Any]:
    return value if isinstance(value, list) else []


def _expectations(parsed: dict[str, Any], source: dict[str, Any]) -> list[dict[str, Any]]:
    result = []
    for item in _items(parsed.get("expectations")):
        if not isinstance(item, dict) or not (statement := _string(item.get("statement"))):
            continue
        result.append({
            **{key: source[key] for key in ("sourceId", "revision", "occurredAt")},
            **{key: _string(item.get(key)) or None for key in ("issuer", "recipient", "subject")},
            "statement": statement,
            "exceptions": [value.strip() for value in _items(item.get("exceptions")) if _string(value)],
            **{key: item[key] if timestamp(item.get(key)) else None for key in ("validFrom", "validUntil")},
        })
    return result


def _entities(parsed: dict[str, Any], source: dict[str, Any], rewrite: str, context: str) -> list[str]:
    # Legacy extractors return strings. Do not let the source envelope seed the graph.
    blocked = {_string(source.get(key)).casefold() for key in ("actor", "modality", "sourceId", "conversationId")}
    if len(rewrite) > 10:
        blocked.add(rewrite.casefold())
    evidence = f"{source['text']}\n{context}".casefold()
    names = []
    for entity in _items(parsed.get("entities")):
        if isinstance(entity, dict):
            if _string(entity.get("kind")) not in _KINDS:
                continue
            entity = entity.get("name")
        name = _string(entity)
        key = name.casefold()
        if not key or key in blocked or key in _GENERIC or key not in evidence:
            continue
        if key.startswith(("ou_", "oc_", "om_", "esp32-", "esp32_")) or key.isdecimal():
            continue
        if len(name) > 40 or len(name.split()) > 5 or re.search(r"[\r\n。！？：，；、!?;]", name):
            continue
        names.append(name)
        blocked.add(key)
    return names


def _edges(rows: Any, entities: list[str]) -> list[list[str]]:
    edges = []
    for row in _items(rows):
        if not isinstance(row, list) or len(row) != 3:
            continue
        a, relation, b = map(_string, row)
        if relation and a in entities and b in entities and a != b:
            edges.append([a, relation, b])
    return edges


def form_memory(parsed: dict[str, Any], source: dict[str, Any], context: str = "") -> dict[str, Any]:
    """Keep evidence separate from the optional graph projection. No fabricated anchors."""
    text = source["text"].strip()
    decision = parsed.get("decision", "write" if parsed.get("rewrite") or parsed.get("expectations") else "retry")
    if not text or (_CHATTER.fullmatch(text) and not parsed.get("expectations")):
        decision = "ignore"
    if decision == "lookup":
        decision = "defer"
    if decision not in ("write", "defer", "ignore"):
        decision = "retry"
    rewrite = _string(parsed.get("rewrite")) or text[:280]
    if rewrite.startswith("[来源=") and "]\n" in rewrite:
        rewrite = rewrite.split("]\n", 1)[1].strip() or text[:280]
    names = _entities(parsed, source, rewrite, context) if decision == "write" else []
    return {
        "decision": decision,
        "rewrite": rewrite if decision == "write" else "",
        "entities": names,
        "episodic_triples": _edges(parsed.get("episodic_triples"), names),
        "semantic_triples": _edges(parsed.get("semantic_triples"), names),
        "expectations": _expectations(parsed, source) if decision == "write" else [],
    }
