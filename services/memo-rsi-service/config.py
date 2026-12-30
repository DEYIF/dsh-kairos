from __future__ import annotations

import hashlib
import math
import os
import sys
from dataclasses import dataclass, field
from pathlib import Path
from typing import Sequence
from urllib.parse import urlsplit

import numpy as np

VENDOR_MPA = Path(__file__).resolve().parent / "vendor" / "Memo-Pro-Agent"
if VENDOR_MPA.is_dir() and str(VENDOR_MPA) not in sys.path:
    sys.path.insert(0, str(VENDOR_MPA))

from memoproagent.backends.base import GenerationConfig, Message, l2_normalize  # noqa: E402


SERVICE_DIR = Path(__file__).resolve().parent
LOCAL_PROMPTS_DIR = SERVICE_DIR / "prompts"
DEFAULT_PROMPTS_DIR = (
    SERVICE_DIR.parent.parent / "config" / "prompts" if SERVICE_DIR.parent.name == "services" else LOCAL_PROMPTS_DIR
)
DEFAULT_LLM_BASE_URL = "https://maas.qianwenaiapi.com/compatible-mode/v1"
QWEN_HOSTS = {
    "maas.qianwenaiapi.com", "dashscope.aliyuncs.com", "dashscope-intl.aliyuncs.com", "dashscope-us.aliyuncs.com",
}


def resolve_api_key(base_url: str) -> str:
    # An explicit service key also supports custom OpenAI-compatible endpoints.
    # Never reuse another provider's ambient credentials for such endpoints.
    explicit = os.environ.get("MEMO_RSI_API_KEY", "").strip()
    if explicit:
        return explicit
    endpoint = urlsplit(base_url)
    if endpoint.scheme != "https" or endpoint.username is not None or endpoint.port not in (None, 443):
        return ""
    if endpoint.hostname == "api.openai.com":
        return os.environ.get("OPENAI_API_KEY", "").strip()
    if endpoint.hostname not in QWEN_HOSTS:
        return ""
    for name in ("KAIROS_VLM_API_KEY", "QWEN_API_KEY", "DASHSCOPE_API_KEY"):
        val = os.environ.get(name, "").strip()
        if val:
            return val
    return ""


def load_prompt(prompts_dir: Path | None, name: str, fallback: str | None = None) -> str:
    """Prefer editable overrides, then the shipped Markdown. Respect explicit legacy fallbacks."""
    roots = (prompts_dir,) if fallback is not None else (prompts_dir, DEFAULT_PROMPTS_DIR, LOCAL_PROMPTS_DIR)
    for root in dict.fromkeys(roots):
        if root is None:
            continue
        try:
            text = (root / f"{name}.md").read_text(encoding="utf-8-sig").strip()
        except (OSError, UnicodeError):
            continue
        if text:
            return text
    if fallback is not None:
        return fallback
    raise FileNotFoundError(f"Missing {name}.md. Install config/prompts or set MEMO_RSI_PROMPTS_DIR.")


@dataclass(frozen=True)
class ServiceConfig:
    data_dir: Path
    backend: str  # "qwen" | "fake"
    llm_base_url: str
    llm_model: str
    gate_model: str
    embed_model: str
    api_key: str = field(repr=False)
    prompts_dir: Path = DEFAULT_PROMPTS_DIR
    host: str = "127.0.0.1"
    port: int = 8795
    rebuild_debounce_seconds: float = 0.25

    @classmethod
    def from_env(cls, data_dir: Path | None = None, backend: str | None = None) -> "ServiceConfig":
        raw_dir = data_dir or Path(os.environ.get("MEMO_RSI_DATA_DIR", "./data/memo-rsi")).expanduser()
        raw_prompts = os.environ.get("MEMO_RSI_PROMPTS_DIR", "").strip()
        prompts_dir = Path(raw_prompts).expanduser().resolve() if raw_prompts else DEFAULT_PROMPTS_DIR
        base_url = os.environ.get("MEMO_RSI_LLM_BASE_URL", DEFAULT_LLM_BASE_URL).strip().rstrip("/")
        api_key = resolve_api_key(base_url)
        chosen_backend = (backend or os.environ.get("MEMO_RSI_BACKEND") or ("qwen" if api_key else "fake")).strip().lower()
        return cls(
            data_dir=raw_dir.resolve(),
            backend=chosen_backend,
            llm_base_url=base_url,
            llm_model=os.environ.get("MEMO_RSI_LLM_MODEL", "qwen4-35b-a3b").strip(),
            gate_model=os.environ.get("MEMO_RSI_GATE_MODEL", "qwen3.8-flash").strip(),
            embed_model=os.environ.get("MEMO_RSI_EMBED_MODEL", "qwen3.7-text-embedding-flash").strip(),
            api_key=api_key,
            prompts_dir=prompts_dir,
            host=os.environ.get("MEMO_RSI_HOST", "127.0.0.1").strip(),
            port=int(os.environ.get("MEMO_RSI_PORT", "8795")),
            rebuild_debounce_seconds=float(os.environ.get("MEMO_RSI_REBUILD_DEBOUNCE", "0.25")),
        )


class QwenChatBackend:
    """OpenAI-compatible ChatBackend targeting DashScope/Qwen."""

    def __init__(self, base_url: str, api_key: str, model: str) -> None:
        from openai import OpenAI

        if not api_key:
            raise RuntimeError("Qwen API key missing (set MEMO_RSI_API_KEY, DASHSCOPE_API_KEY, or KAIROS_VLM_API_KEY)")
        self.client = OpenAI(base_url=base_url, api_key=api_key, timeout=60.0)
        self.model = model

    def chat(self, messages: Sequence[Message], config: GenerationConfig | None = None) -> str:
        cfg = config or GenerationConfig()
        payload = [m.to_openai() for m in messages]
        kwargs: dict[str, object] = {
            "model": self.model,
            "messages": payload,
            "temperature": cfg.temperature,
            "max_tokens": cfg.max_tokens,
        }
        if os.environ.get("MEMO_RSI_ENABLE_THINKING", "").strip() != "1":
            kwargs["extra_body"] = {"enable_thinking": False}
        try:
            resp = self.client.chat.completions.create(**kwargs)  # type: ignore[arg-type]
        except Exception as exc:
            # Retry without extra_body if the upstream gateway rejects provider-specific parameters.
            if "extra_body" in kwargs and ("400" in str(exc) or exc.__class__.__name__ == "BadRequestError"):
                kwargs.pop("extra_body", None)
                resp = self.client.chat.completions.create(**kwargs)  # type: ignore[arg-type]
            else:
                raise
        return (resp.choices[0].message.content or "").strip()


class QwenEmbeddingBackend:
    """OpenAI-compatible EmbeddingBackend targeting Qwen text-embedding-v3."""

    def __init__(self, base_url: str, api_key: str, model: str) -> None:
        from openai import OpenAI

        if not api_key:
            raise RuntimeError("Qwen API key missing for embeddings")
        self.client = OpenAI(base_url=base_url, api_key=api_key, timeout=60.0)
        self.model = model
        self.signature = f"qwen:{model}"

    def embed(self, texts: Sequence[str]) -> np.ndarray:
        items = [t if t.strip() else " " for t in texts]
        if not items:
            return np.zeros((0, 1024), dtype=np.float32)
        vectors: list[list[float]] = []
        # DashScope compatible-mode batch limit is 10 items per call for text-embedding-v3.
        for i in range(0, len(items), 10):
            batch = items[i : i + 10]
            resp = self.client.embeddings.create(model=self.model, input=batch)
            ordered = sorted(resp.data, key=lambda d: d.index)
            vectors.extend(item.embedding for item in ordered)
        arr = np.asarray(vectors, dtype=np.float32)
        return l2_normalize(arr)


def _char_ngrams(text: str) -> list[str]:
    cleaned = "".join(ch.lower() for ch in text if not ch.isspace())
    if not cleaned:
        return ["_empty_"]
    grams: list[str] = []
    for n in (1, 2, 3):
        if len(cleaned) >= n:
            for i in range(len(cleaned) - n + 1):
                grams.append(cleaned[i : i + n])
    return grams or [cleaned]


class FakeEmbeddingBackend:
    """Deterministic character n-gram hashing embedder for offline tests (Chinese + English)."""

    def __init__(self, dim: int = 128) -> None:
        self.dim = dim
        self.signature = f"fake:ngram:{dim}"

    def embed(self, texts: Sequence[str]) -> np.ndarray:
        if not texts:
            return np.zeros((0, self.dim), dtype=np.float32)
        mat = np.zeros((len(texts), self.dim), dtype=np.float32)
        for row, text in enumerate(texts):
            for gram in _char_ngrams(text):
                digest = hashlib.blake2b(gram.encode("utf-8"), digest_size=4).digest()
                idx = int.from_bytes(digest, "little") % self.dim
                mat[row, idx] += 1.0 + 0.3 * len(gram)
            norm = math.sqrt(float(np.dot(mat[row], mat[row])))
            if norm > 0:
                mat[row] /= norm
        return mat


class FakeChatBackend:
    """Deterministic local chat backend used when MEMO_RSI_BACKEND=fake."""

    def chat(self, messages: Sequence[Message], config: GenerationConfig | None = None) -> str:  # noqa: ARG002
        system = next((m.text for m in messages if m.role == "system"), "")
        user = next((m.text for m in messages if m.role == "user"), "")
        if "EXTRACT_MEMORY_JSON" in system:
            import json
            import re

            text = user.strip()
            entities = []
            for kw in ("钥匙", "门禁卡", "评审会", "报告", "材料", "伞", "雨伞", "药", "笔记本", "ESP32", "会议", "合同", "护照"):
                if kw.lower() in text.lower():
                    entities.append(kw)
            if not entities:
                words = re.findall(r"[\u4e00-\u9fff]{2,4}|[A-Za-z0-9_-]{3,}", text)
                entities = list(dict.fromkeys(words[:4])) or ["事务"]
            triples = [[entities[0], "需要/关注", text[:80]]]
            if len(entities) > 1:
                triples.append([entities[0], "关联", entities[1]])
            return json.dumps(
                {
                    "rewrite": text[:280],
                    "entities": entities,
                    "episodic_triples": triples,
                    "semantic_triples": [[entities[0], "长期偏好/开放事项", text[:80]]] if any(
                        m in text for m in ("别忘", "记得", "以后", "每次", "需要", "准备", "带")
                    ) else [],
                },
                ensure_ascii=False,
            )
        if "GATE_DECISION_JSON" in system:
            import json

            # Parse playbooks injected in system prompt for deterministic testing of Gate evolution.
            require_leaving = "出门时才" in system or "准备出门" in system
            no_door_context = ("放钥匙" in user or "桌上" in user) and ("出门" not in user and "玄关" not in user and "离开" not in user and "门" not in user)
            if require_leaving and no_door_context:
                return json.dumps(
                    {
                        "decision": "SILENT",
                        "intent": "",
                        "summary": "",
                        "urgency": "low",
                        "suggestedAction": "notify",
                        "evidenceIds": [],
                        "rationale": "Gate rule requires waiting until user is leaving.",
                    },
                    ensure_ascii=False,
                )
            # Extract evidence IDs and current observation line separately
            import re

            obs_section = user.split("检索到的历史证据:", 1)[0]
            ids = re.findall(r"\[evidence:([^\]]+)\]", user)
            if not ids or ("无关" in obs_section and not any(k in obs_section for k in ("钥匙", "评审", "报告", "材料", "伞", "药", "玄关", "出门", "提示音"))):
                return json.dumps(
                    {
                        "decision": "SILENT",
                        "intent": "",
                        "summary": "",
                        "urgency": "low",
                        "suggestedAction": "notify",
                        "evidenceIds": [],
                        "rationale": "No actionable open loop matched.",
                    },
                    ensure_ascii=False,
                )
            action = "prepare_material" if any(k in user for k in ("报告", "评审", "材料", "提纲")) else "notify"
            return json.dumps(
                {
                    "decision": "CANDIDATE",
                    "intent": "基于历史记忆的主动提醒或材料准备",
                    "summary": "当前观察命中历史未闭环事项，建议及时介入。",
                    "urgency": "medium",
                    "suggestedAction": action,
                    "evidenceIds": ids[:3],
                    "rationale": "Retrieved grounded open-loop evidence matches current observation.",
                },
                ensure_ascii=False,
            )
        return "FACT: none"
